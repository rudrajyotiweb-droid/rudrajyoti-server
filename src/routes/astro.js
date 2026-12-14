/**
 * Astrologer app API (`/api/v1/astro/*`, ASTROLOGER_CONSULT_PROMPT.md §5).
 * Login: phone or email + password (bcrypt, lockout). Token: JWT_ASTRO_SECRET with tokenVersion,
 * so a password reset or suspension signs the astrologer out everywhere at once.
 */
import bcrypt from "bcryptjs";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { Astrologer, AstroNotification, AstrologerReview, ChatMessage, ConsultSession, Payout, WalletTxn } from "../models/index.js";
import { requireAstrologer, requirePasswordChanged } from "../middleware/auth.js";
import { authLimiter } from "../middleware/security.js";
import { validate, zIdParam, zPage } from "../middleware/validate.js";
import { rtcToken } from "../services/agora.js";
import { astroNotificationView } from "../services/astroNotify.js";
import { acceptConsult, broadcastPresence, closeSession } from "../services/consult.js";
import { astroQueue, serveQueue } from "../services/consultQueue.js";
import { guardRefine } from "../services/textGuard.js";
import { chatUpload, saveChatImage } from "../services/consultMedia.js";
import { astroAppSettings, getConsultSettings } from "../services/consultSettings.js";
import * as V from "../services/consultViews.js";
import { methodText, requestPayout } from "../services/payouts.js";
import { signAstro } from "../services/tokens.js";
import { userBalance } from "../services/wallet.js";
import { roomSize, room, disconnectRoom } from "../realtime/hub.js";
import { ApiError } from "../utils/ApiError.js";
import { normalizePhone, pageMeta, paging } from "../utils/helpers.js";

const r = Router();
const MAX_FAILS = 5;
const LOCK_MIN = 15;
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", 12);
const DAY = 86_400_000;
const IST = 330 * 60_000;

const noStore = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};
r.use(noStore);

export const zAstroPassword = z
  .string()
  .min(8, "Password must be at least 8 characters")
  .max(128)
  .refine((p) => /[A-Za-z]/.test(p) && /\d/.test(p), "Use letters and at least one number");

/* ═════════ Auth ═════════ */

r.post("/auth/login", authLimiter, validate({ body: z.object({ identifier: z.string().trim().min(3, "Enter your mobile number or email").max(120), password: z.string().min(1, "Enter your password").max(128) }) }), async (req, res) => {
  const { identifier, password } = req.valid.body;
  const phone = normalizePhone(identifier);
  const query = phone ? { phone } : { email: identifier.toLowerCase() };
  const a = await Astrologer.findOne({ ...query, deletedAt: null }).select("+passwordHash");
  const generic = ApiError.unauthorized("Mobile number/email or password is incorrect", { code: "BAD_CREDENTIALS" });
  if (!a) {
    await bcrypt.compare(password, DUMMY_HASH); // equal timing for unknown accounts
    throw generic;
  }
  if (a.lockUntil && a.lockUntil > new Date()) throw ApiError.tooMany(`Too many failed attempts. Try again after ${Math.ceil((a.lockUntil - Date.now()) / 60000)} minutes.`, { code: "LOCKED" });
  if (!(await bcrypt.compare(password, a.passwordHash))) {
    const fails = (a.failedLogins ?? 0) + 1;
    await Astrologer.updateOne({ _id: a._id }, fails >= MAX_FAILS ? { $set: { failedLogins: 0, lockUntil: new Date(Date.now() + LOCK_MIN * 60_000) } } : { $set: { failedLogins: fails } });
    throw generic;
  }
  if (a.status !== "Active") throw ApiError.forbidden("Your account is suspended. Please contact Rudra Jyoti.", { code: "SUSPENDED" });
  await Astrologer.updateOne({ _id: a._id }, { $set: { failedLogins: 0, lastLoginAt: new Date() }, $unset: { lockUntil: 1 } });
  res.json({ data: { token: signAstro(a), me: V.astroMe(a) } });
});

r.use(requireAstrologer);

r.get("/me", (req, res) => res.json({ data: V.astroMe(req.astro) }));
r.get("/settings", async (_req, res) => res.json({ data: await astroAppSettings() }));

r.post("/auth/change-password", authLimiter, validate({ body: z.object({ current: z.string().min(1).max(128), next: zAstroPassword }) }), async (req, res) => {
  const a = await Astrologer.findById(req.astro._id).select("+passwordHash");
  if (!(await bcrypt.compare(req.valid.body.current, a.passwordHash))) throw ApiError.badRequest("Current password is incorrect", { code: "BAD_PASSWORD" });
  if (req.valid.body.next === req.valid.body.current) throw ApiError.badRequest("Choose a password different from the current one");
  if (req.valid.body.next.includes(a.phone)) throw ApiError.badRequest("Do not use your mobile number in the password");
  a.passwordHash = await bcrypt.hash(req.valid.body.next, 12);
  a.mustChangePassword = false;
  a.tokenVersion = (a.tokenVersion ?? 0) + 1; // other devices are signed out
  await a.save();
  disconnectRoom(room.astro(a._id));
  res.json({ data: { token: signAstro(a), me: V.astroMe(a) } });
});

/** Goes offline and ends this device's session token use (the JWT itself expires on its own). */
r.post("/auth/logout", async (req, res) => {
  await Astrologer.updateOne({ _id: req.astro._id }, { $set: { "presence.online": false, "presence.chat": false, "presence.audio": false, "presence.video": false, "presence.lastSeenAt": new Date() } });
  broadcastPresence(req.astro._id).catch(() => {});
  serveQueue(req.astro._id).catch(() => {}); // offline: the waiting list is closed
  res.json({ data: { ok: true } });
});

r.patch(
  "/me",
  validate({ body: z.object({ shortBio: z.string().trim().max(200).superRefine(guardRefine).optional(), about: z.string().trim().max(5000).superRefine(guardRefine).optional(), languages: z.array(z.string().trim().min(2).max(40)).max(12).optional() }) }),
  async (req, res) => {
    req.astro.set(req.valid.body);
    await req.astro.save();
    res.json({ data: V.astroMe(req.astro) });
  },
);

/* ═════════ Everything below needs the temporary password changed ═════════ */
r.use(requirePasswordChanged);

const presenceOf = (a) => ({ ...V.presenceView(a), busy: !!a.presence?.busy });

r.get("/presence", (req, res) => res.json({ data: presenceOf(req.astro) }));

r.post("/presence", validate({ body: z.object({ online: z.boolean(), chat: z.boolean().default(false), audio: z.boolean().default(false), video: z.boolean().default(false) }) }), async (req, res) => {
  const a = req.astro;
  const b = req.valid.body;
  const next = { chat: b.online && b.chat && !!a.channels?.chat?.enabled, audio: b.online && b.audio && !!a.channels?.audio?.enabled, video: b.online && b.video && !!a.channels?.video?.enabled };
  if (b.online && !next.chat && !next.audio && !next.video) throw ApiError.badRequest("Turn on at least one of Chat, Audio or Video");
  const set = { "presence.online": b.online, "presence.chat": next.chat, "presence.audio": next.audio, "presence.video": next.video, "presence.lastSeenAt": new Date() };
  // online without an open app connection gets the normal 60 s grace to connect, then goes offline
  const update = b.online && roomSize(room.astro(a._id)) === 0 ? { $set: { ...set, "presence.goneAt": new Date() } } : { $set: set, $unset: { "presence.goneAt": 1 } };
  const fresh = await Astrologer.findByIdAndUpdate(a._id, update, { new: true }).lean();
  broadcastPresence(a._id).catch(() => {});
  serveQueue(a._id).catch(() => {}); // offline → list closed; channel switched off → those devotees told
  res.json({ data: presenceOf(fresh) });
});

/** Devotees waiting for this astrologer, in order (first names only). */
r.get("/queue", async (req, res) => res.json({ data: await astroQueue(req.astro._id) }));

/* ───────── Dashboard ───────── */
r.get("/dashboard", async (req, res) => {
  const id = req.astro._id;
  const istToday = new Date(Math.floor((Date.now() + IST) / DAY) * DAY - IST);
  const from = new Date(istToday.getTime() - 29 * DAY);
  const [ended, asked, missedToday, recent] = await Promise.all([
    ConsultSession.find({ astrologer: id, status: "ended", endedAt: { $gte: from } }, { endedAt: 1, minutesBilled: 1, astrologerEarning: 1, earningReversed: 1, amountCharged: 1, refunded: 1, commissionPercent: 1, settled: 1 }).lean(),
    ConsultSession.aggregate([{ $match: { astrologer: id, requestedAt: { $gte: from }, status: { $ne: "cancelled" } } }, { $group: { _id: { $in: ["$status", ["active", "ended", "failed"]] }, n: { $sum: 1 } } }]),
    ConsultSession.countDocuments({ astrologer: id, status: "missed", requestedAt: { $gte: istToday } }),
    ConsultSession.find({ astrologer: id }).sort({ createdAt: -1 }).limit(6).populate({ path: "review", select: "rating", match: { status: "Approved" } }).lean(),
  ]);
  const earnOf = (s) => V.astroSummary(s).earning;
  const since = (t) => {
    const l = ended.filter((s) => s.endedAt >= t);
    return { earnings: l.reduce((a, s) => a + earnOf(s), 0), minutes: l.reduce((a, s) => a + (s.minutesBilled ?? 0), 0), sessions: l.length };
  };
  const yes = asked.find((x) => x._id === true)?.n ?? 0;
  const all = asked.reduce((t, x) => t + x.n, 0);
  const series = Array.from({ length: 14 }, (_, i) => {
    const d0 = new Date(istToday.getTime() - (13 - i) * DAY);
    const l = ended.filter((s) => s.endedAt >= d0 && s.endedAt < new Date(d0.getTime() + DAY));
    return { day: d0.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" }), earnings: l.reduce((a, s) => a + earnOf(s), 0), minutes: l.reduce((a, s) => a + (s.minutesBilled ?? 0), 0) };
  });
  res.json({
    data: {
      periods: { today: since(istToday), week: since(new Date(istToday.getTime() - 6 * DAY)), month: since(from) },
      missedToday,
      acceptanceRate: all ? Math.round((yes / all) * 100) : 100,
      series,
      recent: recent.map(V.astroSessionItem),
    },
  });
});

/* ───────── Sessions ───────── */
const zSessionFilter = zPage.extend({
  status: z.enum(["requested", "active", "ended", "rejected", "missed", "cancelled", "failed"]).optional(),
  channel: z.enum(["chat", "audio", "video"]).optional(),
  from: z.string().date().optional(),
  to: z.string().date().optional(),
});

r.get("/sessions", validate({ query: zSessionFilter }), async (req, res) => {
  const q = req.valid.query;
  const f = { astrologer: req.astro._id };
  if (q.status) f.status = q.status;
  if (q.channel) f.channel = q.channel;
  if (q.from || q.to) f.requestedAt = { ...(q.from ? { $gte: new Date(`${q.from}T00:00:00+05:30`) } : {}), ...(q.to ? { $lte: new Date(`${q.to}T23:59:59.999+05:30`) } : {}) };
  const pg = paging(q, { max: 100, def: 30 });
  const [list, total] = await Promise.all([ConsultSession.find(f).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate({ path: "review", select: "rating", match: { status: "Approved" } }).lean(), ConsultSession.countDocuments(f)]);
  res.json({ data: list.map(V.astroSessionItem), meta: pageMeta(total, pg) });
});

async function ownSession(req, projection) {
  const s = await ConsultSession.findOne({ _id: req.valid.params.id, astrologer: req.astro._id }, projection).lean();
  if (!s) throw ApiError.notFound("Session not found");
  return s;
}

r.get("/sessions/:id", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req);
  const [messages, review] = await Promise.all([s.channel === "chat" ? ChatMessage.find({ session: s._id }).sort({ createdAt: 1 }).limit(1000).lean() : [], s.review ? AstrologerReview.findById(s.review).lean() : null]);
  const item = V.astroSessionItem({ ...s, review: review && review.status === "Approved" ? review : undefined });
  res.json({ data: { ...item, intake: V.intakeView(s.intake), commissionPercent: s.commissionPercent, messages: messages.map(V.messageFor("astrologer")), review: review?.status === "Approved" ? { rating: review.rating, text: review.text } : undefined } });
});

/* ───────── Live consultation ───────── */
async function liveView(s) {
  const [balance, messages, repeat, cfg] = await Promise.all([
    userBalance(s.user),
    s.channel === "chat" ? ChatMessage.find({ session: s._id }).sort({ createdAt: -1 }).limit(200).lean() : [],
    ConsultSession.exists({ user: s.user, astrologer: s.astrologer, status: "ended", _id: { $ne: s._id } }),
    getConsultSettings(),
  ]);
  return V.astroSessionView(s, { userBalance: balance, messages: messages.reverse(), repeat: !!repeat, graceSec: cfg.disconnectGraceSec });
}

r.get("/consult/active", async (req, res) => {
  const s = await ConsultSession.findOne({ astrologer: req.astro._id, status: "active" }, { _id: 1 }).lean();
  res.json({ data: s ? String(s._id) : null });
});

r.get("/consult/:id", validate({ params: zIdParam }), async (req, res) => res.json({ data: await liveView(await ownSession(req)) }));

r.post("/consult/:id/accept", validate({ params: zIdParam }), async (req, res) => {
  await ownSession(req, { _id: 1 });
  const s = await acceptConsult(req.astro._id, req.valid.params.id);
  res.json({ data: await liveView(s) });
});

r.post("/consult/:id/reject", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req, { status: 1 });
  if (s.status === "requested") await closeSession(s._id, { requestedStatus: "rejected", endReason: "astrologer_ended", endedBy: "astrologer", where: { status: "requested" } });
  res.json({ data: { ok: true } });
});

r.post("/consult/:id/end", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req, { status: 1 });
  if (s.status === "requested") throw ApiError.badRequest("Accept or decline the request instead");
  if (s.status === "active") await closeSession(s._id, { endReason: "astrologer_ended", endedBy: "astrologer" });
  res.json({ data: await liveView(await ConsultSession.findById(s._id).lean()) });
});

r.get("/consult/:id/messages", validate({ params: zIdParam, query: z.object({ before: z.string().regex(/^[a-f\d]{24}$/i).optional(), limit: z.coerce.number().int().min(1).max(200).optional() }) }), async (req, res) => {
  const s = await ownSession(req, { _id: 1 });
  const f = { session: s._id };
  if (req.valid.query.before) {
    const b = await ChatMessage.findOne({ _id: req.valid.query.before, session: s._id }, { createdAt: 1 }).lean();
    if (b) f.createdAt = { $lt: b.createdAt };
  }
  const list = await ChatMessage.find(f).sort({ createdAt: -1 }).limit(req.valid.query.limit ?? 100).lean();
  res.json({ data: list.reverse().map(V.messageFor("astrologer")) });
});

const uploadLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 40, standardHeaders: "draft-8", legacyHeaders: false, keyGenerator: (req) => `a:${req.astro._id}`, handler: (_q, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many images. Please wait a little." } }) });

r.post("/consult/:id/media", uploadLimiter, validate({ params: zIdParam }), chatUpload.single("file"), async (req, res) => {
  const s = await ownSession(req, { status: 1, channel: 1, startedAt: 1 });
  if (s.channel !== "chat" || s.status !== "active" || !s.startedAt) throw ApiError.conflict("Images can be shared only during a live chat", { code: "NOT_LIVE" });
  res.status(201).json({ data: await saveChatImage(req.file, s._id, "astrologer") });
});

r.get("/consult/:id/rtc-token", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req);
  if (s.channel === "chat") throw ApiError.badRequest("This is a chat consultation");
  if (s.status !== "active") throw ApiError.conflict("This call is not active", { code: "NOT_LIVE" });
  const cfg = await getConsultSettings();
  const ttl = s.startedAt ? V.remainingSec(s, await userBalance(s.user)) + 120 : cfg.callConnectTimeoutSec + 30;
  res.json({ data: rtcToken(String(s._id), "astrologer", ttl) });
});

/* ───────── Earnings & payouts ───────── */
const EARNING_REASONS = ["earning", "earning_reversal", "payout", "payout_reversal"];
const earningTxn = (t) => ({ id: String(t._id), type: t.type, reason: EARNING_REASONS.includes(t.reason) ? t.reason : "earning", amount: t.amount, balanceAfter: t.balanceAfter, at: t.createdAt, note: t.note ?? "" });
const payoutItem = (p) => ({ id: String(p._id), code: p.code, amount: p.amount, status: p.status, method: methodText(p.details), requestedAt: p.createdAt, utr: p.utr || undefined, paidAt: p.paidAt, rejectReason: p.rejectReason || undefined });

r.get("/earnings", async (req, res) => {
  const txns = await WalletTxn.find({ ownerType: "Astrologer", owner: req.astro._id }).sort({ createdAt: -1, _id: -1 }).limit(50).lean();
  const me = V.astroMe(req.astro);
  res.json({ data: { earnings: me.earnings, txns: txns.map(earningTxn), payout: me.payout } });
});

r.get("/earnings/txns", validate({ query: zPage }), async (req, res) => {
  const pg = paging(req.valid.query, { max: 100, def: 50 });
  const f = { ownerType: "Astrologer", owner: req.astro._id };
  const [list, total] = await Promise.all([WalletTxn.find(f).sort({ createdAt: -1, _id: -1 }).skip(pg.skip).limit(pg.limit).lean(), WalletTxn.countDocuments(f)]);
  res.json({ data: list.map(earningTxn), meta: pageMeta(total, pg) });
});

r.get("/payouts", async (req, res) => {
  const list = await Payout.find({ astrologer: req.astro._id }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ data: list.map(payoutItem) });
});

const payoutLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false, keyGenerator: (req) => `a:${req.astro._id}`, handler: (_q, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many payout requests. Please try again later." } }) });

r.post("/payouts", payoutLimiter, validate({ body: z.object({ amount: z.number().int("Enter a whole rupee amount").positive() }) }), async (req, res) => {
  const po = await requestPayout(req.astro._id, req.valid.body.amount);
  const fresh = await Astrologer.findById(req.astro._id).lean();
  res.status(201).json({ data: { payout: payoutItem(po), earnings: V.astroMe(fresh).earnings } });
});

/* ───────── Reviews ───────── */
const reviewItem = (x) => ({ id: String(x._id), sessionCode: x.sessionCode, userName: V.firstName(x.userName) || "Devotee", channel: x.channel, rating: x.rating, text: x.text, reply: x.reply?.text || undefined, at: x.createdAt });

r.get("/reviews", async (req, res) => {
  const list = await AstrologerReview.find({ astrologer: req.astro._id, status: "Approved" }).sort({ createdAt: -1 }).limit(200).lean();
  res.json({ data: list.map(reviewItem) });
});

r.post("/reviews/:id/reply", validate({ params: zIdParam, body: z.object({ text: z.string().trim().min(2, "Write a reply").max(1000).superRefine(guardRefine) }) }), async (req, res) => {
  const x = await AstrologerReview.findOneAndUpdate({ _id: req.valid.params.id, astrologer: req.astro._id, status: "Approved" }, { $set: { reply: { text: req.valid.body.text, at: new Date() } } }, { new: true }).lean();
  if (!x) throw ApiError.notFound("Review not found");
  res.json({ data: reviewItem(x) });
});

/* ───────── Notifications ───────── */
r.get("/notifications", async (req, res) => {
  const list = await AstroNotification.find({ astrologer: req.astro._id }).sort({ createdAt: -1 }).limit(100).lean();
  res.json({ data: list.map(astroNotificationView) });
});

r.post("/notifications/read-all", async (req, res) => {
  await AstroNotification.updateMany({ astrologer: req.astro._id, read: false }, { $set: { read: true } });
  res.json({ data: { ok: true } });
});

export default r;
