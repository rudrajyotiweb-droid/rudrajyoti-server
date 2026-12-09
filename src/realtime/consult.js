/**
 * Socket events for consultations (ASTROLOGER_CONSULT_PROMPT.md §6). State changes that matter
 * (accept, end, cancel) go through REST; sockets carry chat, typing, read receipts and call joins.
 * Every handler validates its payload, checks that the socket's verified identity is a party of the
 * session, is rate-limited, and answers through the ack as { ...result } or { error: { code, message } }.
 */
import { z } from "zod";
import { ChatMessage, ConsultSession } from "../models/index.js";
import { cleanText } from "../services/chatSafety.js";
import { PhoneSplitGuard, textProblem, MESSAGES } from "../services/textGuard.js";

// remembers digits at the end of each sender’s recent messages so a number split over messages is refused too
const splitGuard = new PhoneSplitGuard();
import { callJoined, markBack } from "../services/consult.js";
import { chatMediaKey } from "../services/consultMedia.js";
import { getConsultSettings } from "../services/consultSettings.js";
import { messageFor, messageView } from "../services/consultViews.js";
import { ApiError } from "../utils/ApiError.js";
import { logger } from "../utils/logger.js";
import { emit, room } from "./hub.js";

const zId = z.string().regex(/^[a-f\d]{24}$/i, "Invalid session");
const zSession = z.object({ sessionId: zId });

/** Per-socket sliding-window limits: [max events, window ms]. */
const LIMITS = {
  "session:join": [20, 10_000],
  "session:leave": [20, 10_000],
  "chat:send": [12, 10_000],
  "chat:typing": [10, 5_000],
  "chat:read": [30, 10_000],
  "call:joined": [10, 10_000],
  "call:left": [10, 10_000],
};

function allowed(socket, ev) {
  const [max, win] = LIMITS[ev] ?? [20, 10_000];
  const now = Date.now();
  const hits = (socket.data.hits ??= {});
  const list = (hits[ev] = (hits[ev] ?? []).filter((t) => now - t < win));
  if (list.length >= max) {
    // a client hammering the server is disconnected
    socket.data.strikes = (socket.data.strikes ?? 0) + 1;
    if (socket.data.strikes > 20) socket.disconnect(true);
    return false;
  }
  list.push(now);
  return true;
}

const side = (socket) => (socket.data.role === "user" ? "user" : "astrologer");
const otherRoom = (s, mySide) => (mySide === "user" ? room.astro(s.astrologer) : room.user(s.user));

/** Loads the session and checks that this socket belongs to one of its two parties. */
async function party(socket, sessionId, projection) {
  const s = await ConsultSession.findById(sessionId, projection).lean();
  const me = socket.data.id;
  if (!s || (socket.data.role === "user" ? String(s.user) !== me : String(s.astrologer) !== me)) throw ApiError.notFound("Consultation not found");
  return s;
}

/** Light cache for high-frequency events (typing) so they do not hit the database each time. */
const partyCache = new Map();
async function cachedParty(socket, sessionId) {
  const k = `${socket.data.role}:${socket.data.id}:${sessionId}`;
  const hit = partyCache.get(k);
  if (hit && Date.now() - hit.at < 10_000) return hit.s;
  const s = await party(socket, sessionId, { user: 1, astrologer: 1, status: 1 });
  partyCache.set(k, { s, at: Date.now() });
  if (partyCache.size > 5000) partyCache.delete(partyCache.keys().next().value);
  return s;
}

function handle(socket, ev, schema, fn) {
  socket.on(ev, async (payload, ack) => {
    const reply = typeof ack === "function" ? ack : () => {};
    if (socket.data.role !== "user" && socket.data.role !== "astro") return reply({ error: { code: "UNAUTHORIZED", message: "Please sign in" } });
    if (!allowed(socket, ev)) return reply({ error: { code: "RATE_LIMITED", message: "You are sending too fast. Please slow down." } });
    const parsed = schema.safeParse(payload ?? {});
    if (!parsed.success) return reply({ error: { code: "VALIDATION_ERROR", message: parsed.error.issues[0]?.message ?? "Invalid data" } });
    try {
      reply((await fn(parsed.data)) ?? { ok: true });
    } catch (err) {
      if (err instanceof ApiError) return reply({ error: { code: err.code, message: err.message } });
      logger.error({ err, ev }, "Socket handler failed");
      reply({ error: { code: "INTERNAL_ERROR", message: "Something went wrong. Please try again." } });
    }
  });
}

export function registerConsultHandlers(socket) {
  /** Join (or re-join after reconnect) the session room; answers with the current status. */
  handle(socket, "session:join", zSession, async ({ sessionId }) => {
    const s = await party(socket, sessionId, { user: 1, astrologer: 1, status: 1 });
    socket.join(room.session(sessionId));
    if (s.status === "active") {
      await markBack(side(socket), socket.data.id);
      emit(otherRoom(s, side(socket)), "peer:status", { sessionId, who: side(socket), online: true, inRoom: true });
    }
    return { ok: true, status: s.status, serverNow: Date.now() };
  });

  /** Left the room screen without ending: the session (and its clock) keeps running; they can come back. */
  handle(socket, "session:leave", zSession, async ({ sessionId }) => {
    const s = await party(socket, sessionId, { user: 1, astrologer: 1, status: 1 });
    socket.leave(room.session(sessionId));
    if (s.status === "active") emit(otherRoom(s, side(socket)), "peer:status", { sessionId, who: side(socket), online: true, inRoom: false });
  });

  handle(
    socket,
    "chat:send",
    z.object({
      sessionId: zId,
      clientId: z.string().trim().min(6).max(64).regex(/^[A-Za-z0-9_-]+$/, "Invalid client id"),
      type: z.enum(["text", "image"]),
      text: z.string().max(4000).optional(),
      media: z.string().max(600).optional(),
    }),
    async ({ sessionId, clientId, type, text, media }) => {
      const mySide = side(socket);
      const s = await party(socket, sessionId, { user: 1, astrologer: 1, status: 1, startedAt: 1, channel: 1 });
      if (s.channel !== "chat") throw ApiError.badRequest("Chat is not available in a call");
      if (s.status !== "active" || !s.startedAt) throw ApiError.conflict("This consultation is not live", { code: "NOT_LIVE" });

      // the same clientId (retry after a lost ack) returns the first message instead of a duplicate
      const dupe = await ChatMessage.findOne({ session: s._id, clientId }).lean();
      if (dupe) return { message: messageFor(mySide)(dupe) };

      const cfg = await getConsultSettings();
      const body = cleanText(text, type === "image" ? 500 : 2000);
      // phone numbers and abuse are always refused; emails/links/other apps when the admin setting is on
      const guardKey = `${sessionId}:${mySide}`;
      const problem = textProblem(body, { contacts: cfg.maskContactsInChat });
      if (problem) throw ApiError.badRequest(problem.message, { code: problem.code });
      if (splitGuard.check(guardKey, body)) throw ApiError.badRequest(MESSAGES.PHONE_BLOCKED, { code: "PHONE_BLOCKED" });
      let key;
      if (type === "image") {
        key = await chatMediaKey(media, sessionId);
        if (!key) throw ApiError.badRequest("Image not found. Please upload it again.");
      } else if (!body) throw ApiError.badRequest("Message is empty");

      let m;
      try {
        m = await ChatMessage.create({ session: s._id, from: mySide, type, text: body, media: key, clientId });
      } catch (err) {
        if (err?.code !== 11000) throw err;
        m = await ChatMessage.findOne({ session: s._id, clientId }).lean();
      }
      splitGuard.remember(guardKey, body);
      const view = messageView(m);
      emit(room.user(s.user), "chat:message", { sessionId, message: view });
      emit(room.astro(s.astrologer), "chat:message", { sessionId, message: view });
      return { message: messageFor(mySide)(m) };
    },
  );

  handle(socket, "chat:typing", z.object({ sessionId: zId, typing: z.boolean().optional() }), async ({ sessionId, typing }) => {
    const s = await cachedParty(socket, sessionId);
    if (s.status === "active") emit(otherRoom(s, side(socket)), "chat:typing", { sessionId, typing: typing ?? true });
  });

  handle(socket, "chat:read", z.object({ sessionId: zId, upTo: zId }), async ({ sessionId, upTo }) => {
    const mySide = side(socket);
    const s = await party(socket, sessionId, { user: 1, astrologer: 1 });
    const last = await ChatMessage.findOne({ _id: upTo, session: s._id }, { createdAt: 1 }).lean();
    if (!last) return { ok: true };
    const theirs = mySide === "user" ? "astrologer" : "user";
    const r = await ChatMessage.updateMany({ session: s._id, from: theirs, readAt: null, createdAt: { $lte: last.createdAt } }, { $set: { readAt: new Date() } });
    if (r.modifiedCount) emit(otherRoom(s, mySide), "chat:read", { sessionId, upTo });
  });

  handle(socket, "call:joined", zSession, async ({ sessionId }) => {
    const s = await callJoined(side(socket), socket.data.id, sessionId);
    if (!s) throw ApiError.conflict("This call is not active", { code: "NOT_LIVE" });
  });

  handle(socket, "call:left", zSession, async ({ sessionId }) => {
    const s = await party(socket, sessionId, { user: 1, astrologer: 1, status: 1 });
    // leaving the media channel is not ending: the session ends through REST, the grace job or low balance
    if (s.status === "active") emit(otherRoom(s, side(socket)), "peer:status", { sessionId, who: side(socket), online: true, inCall: false });
  });
}
