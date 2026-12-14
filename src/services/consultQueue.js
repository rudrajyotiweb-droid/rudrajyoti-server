/**
 * Waiting list: devotees queue for a busy astrologer and are rung in turn, first come first served.
 *
 *   join ──▶ waiting ──(astrologer free, devotee connected)──▶ called ──▶ normal request (rings) …
 *              │
 *              └── leave / astrologer offline / too long / low balance ──▶ left | removed
 *
 * - One open entry per devotee (unique index), and a devotee in a waiting list cannot start another
 *   consultation; while anyone is queued, direct requests to that astrologer are refused (no skipping).
 * - Turns are taken only when the astrologer has no open session (unique index on sessions), so two
 *   devotees can never be rung at once. `serveQueue` is safe to call from anywhere, any number of times.
 * - Estimates: the current session's likely remaining time, then for each devotee ahead
 *   min(their wallet's minutes, the astrologer's typical session) + a short changeover.
 *   Recomputed on every change and every billed minute; devotees get `wait:update` with an absolute
 *   `etaAt`, so their screen counts down 5 min → 3 min → 1 min by itself between updates.
 * - The job (jobs/consult.js) is the safety net: free astrologers with a queue, offline astrologers,
 *   devotees who disconnected or waited too long.
 */
import { env } from "../config/env.js";
import { Astrologer, ConsultSession, ConsultWait } from "../models/index.js";
import { emit, room, roomSize } from "../realtime/hub.js";
import { ApiError } from "../utils/ApiError.js";
import { logger } from "../utils/logger.js";
import { broadcastPresence, createRequest, requestConsult } from "./consult.js";
import { getConsultSettings } from "./consultSettings.js";
import * as V from "./consultViews.js";
import { notifyUser } from "./notify.js";
import { userBalance } from "./wallet.js";

const unitSec = () => env.consultMinuteMs / 1000;
const sid = (id) => String(id);
/** Ring + accept + connect between two consultations. */
const CHANGEOVER_SEC = 30;
/** A devotee whose site stays disconnected this long leaves the list. */
export const WAIT_AWAY_MS = 5 * 60_000;
const ASTRO_FIELDS = "slug name displayName photo skills gender channels";

/* ───────── estimates ───────── */

/** The astrologer's typical consultation length (seconds): their own average once they have a few. */
function typicalSec(a, cfg) {
  const n = a.stats?.sessions ?? 0;
  const avgMin = n >= 3 ? (a.stats?.minutes ?? 0) / n : (cfg.typicalSessionMin ?? 10);
  return Math.min(45, Math.max(2, avgMin)) * unitSec();
}

/** How much longer the astrologer's open session is likely to take (seconds). */
async function openLeftSec(s, typical) {
  const balance = await userBalance(s.user);
  if (s.status === "active" && s.startedAt) {
    const paid = V.remainingSec(s, balance); // can never run longer than the wallet allows
    return Math.min(paid, Math.max(unitSec(), typical - V.durationSec(s)));
  }
  const afford = Math.floor(balance / s.rate) * unitSec();
  const ring = s.status === "requested" ? Math.max(0, (new Date(s.expiresAt).getTime() - Date.now()) / 1000) / 2 : 0;
  return ring + Math.min(typical, afford);
}

const position = (w) => ConsultWait.countDocuments({ astrologer: w.astrologer, status: "waiting", $or: [{ createdAt: { $lt: w.createdAt } }, { createdAt: w.createdAt, _id: { $lte: w._id } }] });

/**
 * Recomputes every estimate of an astrologer's list, tells each devotee their place and time, and
 * updates the public presence (`waiting`, `freeAt` → `waitMin`) and the astrologer's queue count.
 */
export async function refreshQueue(astrologerId) {
  const [a, cfg] = await Promise.all([Astrologer.findById(astrologerId, { stats: 1, channels: 1, presence: 1 }).lean(), getConsultSettings()]);
  if (!a) return;
  const typical = typicalSec(a, cfg);
  const now = Date.now();
  let t = now;
  const open = await ConsultSession.findOne({ astrologer: a._id, open: true }).lean();
  if (open) t += (await openLeftSec(open, typical)) * 1000;

  const list = await ConsultWait.find({ astrologer: a._id, status: "waiting" }).sort({ createdAt: 1, _id: 1 }).lean();
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    const etaAt = new Date(Math.max(now, t));
    await ConsultWait.updateOne({ _id: w._id, status: "waiting" }, { $set: { etaAt } });
    emit(room.user(w.user), "wait:update", { waitId: sid(w._id), position: i + 1, total: list.length, etaAt: etaAt.toISOString() });
    const rate = a.channels?.[w.channel]?.rate || 1;
    const afford = Math.floor((await userBalance(w.user)) / rate) * unitSec();
    t += (Math.min(typical, afford) + CHANGEOVER_SEC) * 1000;
  }

  // public count = devotees on the site now (those away keep their place but do not make the astrologer look busy)
  const present = list.filter((w) => !w.goneAt).length;
  const update = open || present ? { $set: { "presence.waiting": present, "presence.freeAt": new Date(t) } } : { $set: { "presence.waiting": 0 }, $unset: { "presence.freeAt": 1 } };
  await Astrologer.updateOne({ _id: a._id }, update);
  emit(room.astro(a._id), "queue:update", { waiting: present });
  broadcastPresence(a._id).catch(() => {});
}

/** Fire-and-forget refresh; calls that arrive while one runs are folded into one more run. */
const refreshing = new Map(); // astrologerId → "running" | "again"
export function queueChanged(astrologerId) {
  const k = sid(astrologerId);
  if (refreshing.has(k)) return void refreshing.set(k, "again");
  refreshing.set(k, "running");
  (async () => {
    try {
      do {
        refreshing.set(k, "running");
        await refreshQueue(k);
      } while (refreshing.get(k) === "again");
    } catch (err) {
      logger.warn({ err: err.message, astrologerId: k }, "Waiting list refresh failed");
    } finally {
      refreshing.delete(k);
    }
  })();
}

/* ───────── leaving ───────── */

const END_TEXT = {
  offline: (n) => `${n} went offline, so the waiting list was closed. You were not charged.`,
  low_balance: (n) => `It was your turn with ${n}, but your wallet balance was too low. Recharge and try again.`,
  unavailable: (n) => `${n} stopped taking this type of consultation, so you were taken off the waiting list.`,
  expired: (n) => `You were taken off ${n}'s waiting list after waiting too long. Please try again.`,
  disconnected: (n) => `You left ${n}'s waiting list because the site was closed for a while.`,
  disabled: () => "Consultations are paused right now, so the waiting list was closed.",
  busy_elsewhere: (n) => `Your turn with ${n} came while you were in another consultation.`,
  left: (n) => `You left ${n}'s waiting list.`,
};

/** Takes an entry off its list (idempotent). Returns the closed entry, or null if it was already closed. */
export async function endWait(waitId, reason, { refresh = true } = {}) {
  const w = await ConsultWait.findOneAndUpdate({ _id: waitId, status: { $in: ["waiting", "called"] } }, { $set: { status: reason === "left" ? "left" : "removed", endReason: reason, endedAt: new Date() }, $unset: { open: 1 } }, { new: true }).lean();
  if (!w) return null;
  const a = await Astrologer.findById(w.astrologer, { name: 1, displayName: 1, slug: 1 }).lean();
  const message = (END_TEXT[reason] ?? END_TEXT.left)(V.displayName(a) || "The astrologer");
  emit(room.user(w.user), "wait:ended", { waitId: sid(w._id), reason, message });
  if (reason !== "left") notifyUser(w.user, { title: "Waiting list", body: message, kind: "consult", link: a?.slug ? `/astrologers/${a.slug}` : "/astrologers" });
  if (refresh) queueChanged(w.astrologer);
  return w;
}

async function endAll(astrologerId, reason) {
  const list = await ConsultWait.find({ astrologer: astrologerId, status: "waiting" }, { _id: 1 }).lean();
  for (const w of list) await endWait(w._id, reason, { refresh: false });
  return list.length;
}

/* ───────── turns ───────── */

/**
 * If the astrologer is free, rings the first connected devotee of the list; if the astrologer is
 * offline (or consultations are paused) the list is closed. Always ends with a refresh.
 */
const serving = new Map();
export function serveQueue(astrologerId) {
  const k = sid(astrologerId);
  if (serving.has(k)) {
    serving.set(k, "again");
    return Promise.resolve();
  }
  serving.set(k, "running");
  return (async () => {
    try {
      do {
        serving.set(k, "running");
        await serveOnce(k);
      } while (serving.get(k) === "again");
    } finally {
      serving.delete(k);
    }
  })();
}

async function serveOnce(astrologerId) {
  const cfg = await getConsultSettings();
  for (let guard = 0; guard < 25; guard++) {
    if (!(await ConsultWait.exists({ astrologer: astrologerId, status: "waiting" }))) break;
    const a = await Astrologer.findById(astrologerId).lean();
    if (!a) return;
    const p = V.presenceView(a);
    if (!p.online || !cfg.consultationsEnabled || !cfg.waitlistEnabled) {
      await endAll(a._id, !p.online ? "offline" : "disabled");
      break;
    }
    if (await ConsultSession.exists({ astrologer: a._id, open: true })) break; // still busy: their turn comes when it closes

    // first devotee who is still on the site (those away keep their place for a few minutes)
    const w = await ConsultWait.findOne({ astrologer: a._id, status: "waiting", goneAt: null }).sort({ createdAt: 1, _id: 1 }).lean();
    if (!w) break;
    const ch = a.channels?.[w.channel];
    if (!ch?.enabled || !(ch.rate > 0) || !p[w.channel]) {
      await endWait(w._id, "unavailable", { refresh: false });
      continue;
    }
    const claimed = await ConsultWait.findOneAndUpdate({ _id: w._id, status: "waiting" }, { $set: { status: "called" } }, { new: true }).lean();
    if (!claimed) continue;
    try {
      const s = await createRequest({ a, userId: w.user, userName: w.userName, channel: w.channel, intake: w.intake, cfg });
      await ConsultWait.updateOne({ _id: w._id }, { $set: { session: s._id, endedAt: new Date() }, $unset: { open: 1 } });
      emit(room.user(w.user), "wait:turn", { waitId: sid(w._id), sessionId: sid(s._id) });
      notifyUser(w.user, { title: "It's your turn", body: `${V.displayName(a)} is being requested for you now. Open the site to connect.`, kind: "consult", link: `/astrologers/${a.slug}` });
      break;
    } catch (err) {
      if (err?.code === "ASTROLOGER_BUSY") {
        // someone got in first (only possible in a race): keep the place and wait for the next turn
        await ConsultWait.updateOne({ _id: w._id, status: "called" }, { $set: { status: "waiting" } });
        break;
      }
      await endWait(w._id, err?.code === "LOW_BALANCE" ? "low_balance" : err?.code === "SESSION_OPEN" ? "busy_elsewhere" : "unavailable", { refresh: false });
      if (!["LOW_BALANCE", "SESSION_OPEN"].includes(err?.code)) logger.error({ err, waitId: sid(w._id) }, "Could not call the next devotee");
    }
  }
  await refreshQueue(astrologerId);
}

/* ───────── devotee actions ───────── */

/** The devotee's current place in a waiting list, or null. */
export async function myWait(userId) {
  const w = await ConsultWait.findOne({ user: userId, open: true }).lean();
  if (!w) return null;
  if (w.status === "called") return null; // their request is ringing: the consultation itself is shown
  const [astrologer, pos, total] = await Promise.all([Astrologer.findById(w.astrologer, ASTRO_FIELDS).lean(), position(w), ConsultWait.countDocuments({ astrologer: w.astrologer, status: "waiting" })]);
  return V.waitView(w, { astrologer, position: pos, total });
}

/**
 * Joins the astrologer's waiting list. If the astrologer turns out to be free with nobody waiting,
 * the consultation is requested right away instead. Returns { wait } or { session }.
 */
export async function joinWait({ user, astrologerId, channel, intake }) {
  const cfg = await getConsultSettings();
  if (!cfg.consultationsEnabled) throw ApiError.unavailable("Consultations are paused right now. Please try again later.", { code: "CONSULT_DISABLED" });
  if (!cfg.waitlistEnabled) throw ApiError.badRequest("The waiting list is not available right now", { code: "WAITLIST_OFF" });

  const a = await Astrologer.findOne({ _id: astrologerId, deletedAt: null }).lean();
  if (!a || a.status !== "Active") throw ApiError.notFound("Astrologer not found");
  const name = V.displayName(a);
  const ch = a.channels?.[channel];
  if (!ch?.enabled || !(ch.rate > 0)) throw ApiError.badRequest("This astrologer does not offer this type of consultation", { code: "CHANNEL_OFF" });
  const p = V.presenceView(a);
  if (!p.online || !p[channel]) throw ApiError.conflict(`${name} is offline right now. Please choose another astrologer.`, { code: "ASTROLOGER_OFFLINE" });

  const mine = await ConsultWait.findOne({ user: user._id, open: true }).lean();
  if (mine && sid(mine.astrologer) === sid(a._id)) return { wait: await myWait(user._id) }; // double tap
  if (mine) throw ApiError.conflict("You are already in another astrologer's waiting list. Leave it first.", { code: "IN_WAITLIST" });
  if (await ConsultSession.exists({ user: user._id, open: true })) throw ApiError.conflict("You already have a consultation in progress", { code: "SESSION_OPEN" });

  // free and nobody waiting: no need to queue
  const queued = await ConsultWait.countDocuments({ astrologer: a._id, status: { $in: ["waiting", "called"] } });
  const ahead = await ConsultWait.countDocuments({ astrologer: a._id, $or: [{ status: "called" }, { status: "waiting", goneAt: null }] });
  if (!p.busy && ahead === 0 && !(await ConsultSession.exists({ astrologer: a._id, open: true }))) {
    try {
      return { session: await requestConsult({ user, astrologerId, channel, intake }) };
    } catch (err) {
      if (err?.code !== "ASTROLOGER_BUSY") throw err; // became busy just now: queue below
    }
  }

  const balance = await userBalance(user._id);
  const need = ch.rate * cfg.minMinutesToStart;
  if (balance < need) throw new ApiError(409, `You need at least ₹${need} (${cfg.minMinutesToStart} min) in your wallet to join the waiting list`, { code: "LOW_BALANCE", details: { need, balance, shortBy: need - balance, rate: ch.rate } });
  if (queued >= cfg.waitlistMax) throw ApiError.conflict(`${name}'s waiting list is full. Please try again a little later or choose another astrologer.`, { code: "WAITLIST_FULL" });

  try {
    await ConsultWait.create({ user: user._id, astrologer: a._id, channel, intake, userName: V.firstName(user.name || intake.name) || "Devotee", status: "waiting", open: true, goneAt: roomSize(room.user(user._id)) ? undefined : new Date() });
  } catch (err) {
    if (err?.code === 11000) throw ApiError.conflict("You are already in a waiting list", { code: "IN_WAITLIST" });
    throw err;
  }
  await refreshQueue(a._id);
  // the astrologer may have become free in between
  if (!(await ConsultSession.exists({ astrologer: a._id, open: true }))) await serveQueue(a._id);
  return { wait: await myWait(user._id) };
}

export async function leaveWait(userId, waitId) {
  const w = await ConsultWait.findOne({ _id: waitId, user: userId }, { status: 1 }).lean();
  if (!w) throw ApiError.notFound("Waiting list entry not found");
  const ended = await endWait(w._id, "left", { refresh: false });
  if (ended) await refreshQueue(ended.astrologer); // the answer already reflects the shorter list
}

/** The astrologer's own list (first names only). */
export async function astroQueue(astrologerId) {
  const list = await ConsultWait.find({ astrologer: astrologerId, status: "waiting" }).sort({ createdAt: 1, _id: 1 }).lean();
  return list.map((w, i) => V.queueItem(w, i + 1));
}

/* ───────── connection tracking ───────── */

/** The devotee's last socket dropped: they keep their place but are skipped until they are back. */
export async function waitGone(userId) {
  const w = await ConsultWait.findOneAndUpdate({ user: userId, status: "waiting", goneAt: null }, { $set: { goneAt: new Date() } }, { new: true }).lean();
  if (w) queueChanged(w.astrologer);
}

/** The devotee is back on the site: if the astrologer is free it may be their turn now. */
export async function waitBack(userId) {
  const w = await ConsultWait.findOneAndUpdate({ user: userId, status: "waiting", goneAt: { $ne: null } }, { $unset: { goneAt: 1 } }, { new: true }).lean();
  if (w) await serveQueue(w.astrologer);
}

/* ───────── job (every 5 s) ───────── */

export async function runQueueJob(now = Date.now()) {
  const cfg = await getConsultSettings();
  const away = await ConsultWait.find({ status: "waiting", goneAt: { $lte: new Date(now - WAIT_AWAY_MS) } }, { _id: 1 }).limit(200).lean();
  for (const w of away) await endWait(w._id, "disconnected");
  const old = await ConsultWait.find({ status: "waiting", createdAt: { $lte: new Date(now - cfg.waitMaxMinutes * 60_000) } }, { _id: 1 }).limit(200).lean();
  for (const w of old) await endWait(w._id, "expired");
  // a turn that was claimed but never got its request (crash in between) goes back to waiting
  await ConsultWait.updateMany({ status: "called", session: null, updatedAt: { $lte: new Date(now - 60_000) } }, { $set: { status: "waiting" } });

  // lists whose astrologer is free or gone: serve or close them (covers lost events and restarts)
  const ids = await ConsultWait.distinct("astrologer", { status: "waiting" });
  for (const id of ids) {
    try {
      const [a, open] = await Promise.all([Astrologer.findById(id, { presence: 1, status: 1, deletedAt: 1 }).lean(), ConsultSession.exists({ astrologer: id, open: true })]);
      if (!open || !V.presenceView(a).online) await serveQueue(id);
    } catch (err) {
      logger.error({ err, astrologerId: sid(id) }, "Waiting list job step failed");
    }
  }
}
