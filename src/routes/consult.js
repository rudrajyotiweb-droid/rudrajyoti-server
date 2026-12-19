/**
 * Consultation add-on — public listing and devotee endpoints (ASTROLOGER_CONSULT_PROMPT.md §5).
 *   Public:  GET /astrologers, /astrologers/presence, /astrologers/:slug, /astrologers/:slug/reviews, /consult/config
 *   Devotee: /wallet*, /consult*  (requireUser)
 */
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { env } from "../config/env.js";
import { Astrologer, AstrologerReview, ChatMessage, ConsultSession, nextCode, WalletRecharge, WalletTxn } from "../models/index.js";
import { requireUser } from "../middleware/auth.js";
import { paymentLimiter } from "../middleware/security.js";
import { validate, zId, zIdParam, zPage, zSlug } from "../middleware/validate.js";
import { rtcToken } from "../services/agora.js";
import { closeSession, recomputeRating, requestConsult } from "../services/consult.js";
import { joinWait, leaveWait, myWait } from "../services/consultQueue.js";
import { guardRefine } from "../services/textGuard.js";
import { chatUpload, saveChatImage } from "../services/consultMedia.js";
import { getConsultSettings, publicConsultConfig, rechargeQuote } from "../services/consultSettings.js";
import * as V from "../services/consultViews.js";
import { startPayment } from "../services/payments.js";
import { userBalance } from "../services/wallet.js";
import { ApiError } from "../utils/ApiError.js";
import { escapeRegex, pageMeta, paging } from "../utils/helpers.js";

const r = Router();
const pub = Router();

const cache = (seconds) => (_req, res, next) => {
  res.setHeader("Cache-Control", `public, max-age=${seconds}, stale-while-revalidate=${seconds * 4}`);
  next();
};
const noStore = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
};

const visible = () => ({ status: "Active", deletedAt: null, ...(env.isProd ? { isDemo: { $ne: true } } : {}) });
const reviewVisible = () => ({ status: "Approved", ...(env.isProd ? { isDemo: { $ne: true } } : {}) });
const LIST_FIELDS = "slug name displayName gender photo shortBio skills languages experienceYears city verified featured channels stats presence status deletedAt sortOrder";
const minRate = (c) => Math.min(...Object.values(c.rates), Infinity);

/* ═════════ Public ═════════ */

pub.get("/consult/config", cache(30), async (_req, res) => res.json({ data: await publicConsultConfig() }));

pub.get(
  "/astrologers",
  cache(15),
  validate({
    query: zPage.extend({
      skill: z.string().trim().max(40).optional(),
      language: z.string().trim().max(40).optional(),
      channel: z.enum(["chat", "audio", "video"]).optional(),
      online: z.enum(["true", "false", "1", "0"]).optional(),
      featured: z.enum(["true", "false", "1", "0"]).optional(),
      sort: z.enum(["popular", "rating", "price_asc", "price_desc", "experience"]).optional(),
    }),
  }),
  async (req, res) => {
    const q = req.valid.query;
    const f = visible();
    if (q.q) {
      const rx = new RegExp(escapeRegex(q.q), "i");
      f.$or = [{ name: rx }, { displayName: rx }, { skills: rx }, { languages: rx }, { city: rx }];
    }
    if (q.skill) f.skills = q.skill;
    if (q.language) f.languages = q.language;
    if (q.channel) f[`channels.${q.channel}.enabled`] = true;
    if (q.online === "true" || q.online === "1") f["presence.online"] = true;
    if (q.featured === "true" || q.featured === "1") f.featured = true;

    // the roster is small (tens to a few hundred), so sorting by computed fields happens in memory
    const cards = (await Astrologer.find(f, LIST_FIELDS).limit(1000).lean()).map((a) => ({ card: V.astrologerCard(a), sortOrder: a.sortOrder ?? 0 }));
    const avail = (c) => (c.presence.online ? (c.presence.busy ? 1 : 2) : 0);
    const by = {
      popular: (a, b) => avail(b.card) - avail(a.card) || Number(b.card.featured) - Number(a.card.featured) || a.sortOrder - b.sortOrder || b.card.sessions - a.card.sessions,
      rating: (a, b) => (b.card.ratingCount >= 3 ? b.card.ratingAvg : 0) - (a.card.ratingCount >= 3 ? a.card.ratingAvg : 0) || b.card.ratingCount - a.card.ratingCount,
      price_asc: (a, b) => minRate(a.card) - minRate(b.card),
      price_desc: (a, b) => minRate(b.card) - minRate(a.card),
      experience: (a, b) => b.card.experienceYears - a.card.experienceYears,
    }[q.sort ?? "popular"];
    cards.sort(by);
    const pg = paging(q, { max: 60, def: 24 });
    res.json({ data: cards.slice(pg.skip, pg.skip + pg.limit).map((x) => x.card), meta: pageMeta(cards.length, pg) });
  },
);

/** Live presence of every visible astrologer: { [id]: Presence } (the listing refreshes from sockets after this). */
pub.get("/astrologers/presence", noStore, async (_req, res) => {
  const list = await Astrologer.find(visible(), { presence: 1, status: 1, deletedAt: 1 }).limit(1000).lean();
  res.json({ data: Object.fromEntries(list.map((a) => [String(a._id), V.presenceView(a)])) });
});

pub.get("/astrologers/:slug", cache(15), validate({ params: z.object({ slug: zSlug }) }), async (req, res) => {
  const a = await Astrologer.findOne({ slug: req.valid.params.slug, ...visible() }, `${LIST_FIELDS} about`).lean();
  if (!a) throw ApiError.notFound("Astrologer not found");
  const rf = { astrologer: a._id, ...reviewVisible() };
  const [reviews, reviewsTotal] = await Promise.all([AstrologerReview.find(rf).sort({ createdAt: -1 }).limit(10).lean(), AstrologerReview.countDocuments(rf)]);
  res.json({ data: { ...V.astrologerCard(a), about: a.about || "", reviews: reviews.map(V.publicReview), reviewsTotal, minutes: a.stats?.minutes ?? 0 } });
});

pub.get("/astrologers/:slug/reviews", cache(30), validate({ params: z.object({ slug: zSlug }), query: zPage }), async (req, res) => {
  const a = await Astrologer.findOne({ slug: req.valid.params.slug, ...visible() }, { _id: 1 }).lean();
  if (!a) throw ApiError.notFound("Astrologer not found");
  const pg = paging(req.valid.query, { max: 30, def: 10 });
  const rf = { astrologer: a._id, ...reviewVisible() };
  const [list, total] = await Promise.all([AstrologerReview.find(rf).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(), AstrologerReview.countDocuments(rf)]);
  res.json({ data: list.map(V.publicReview), meta: pageMeta(total, pg) });
});

/* ═════════ Devotee ═════════ */

r.use(requireUser, noStore);

const perUser = (limit, windowMs, message) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req) => `u:${req.user._id}`,
    skip: () => env.NODE_ENV === "test", // the simulator opens dozens of sessions per devotee
    handler: (_req, res) => res.status(429).json({ error: { code: "RATE_LIMITED", message } }),
  });
const startLimiter = perUser(12, 10 * 60_000, "Too many consultation requests. Please wait a few minutes.");
const uploadLimiter = perUser(30, 10 * 60_000, "Too many images. Please wait a little.");

/* ───────── Wallet ───────── */
r.get("/wallet", async (req, res) => res.json({ data: { balance: await userBalance(req.user._id) } }));

r.get("/wallet/txns", validate({ query: zPage }), async (req, res) => {
  const pg = paging(req.valid.query, { max: 100, def: 30 });
  const f = { ownerType: "User", owner: req.user._id };
  // One row per consultation: its per-minute charges are summed (devotees asked "with whom, and how much in total").
  // Every other ledger entry (recharge, bonus, refund, adjustment) stays its own row.
  const key = { $cond: [{ $and: [{ $eq: ["$reason", "consult_charge"] }, { $ne: [{ $ifNull: ["$session", null] }, null] }] }, { s: "$session" }, { t: "$_id" }] };
  const [groups, counted] = await Promise.all([
    WalletTxn.aggregate([
      { $match: f },
      { $sort: { createdAt: 1, _id: 1 } },
      { $group: { _id: key, first: { $first: "$$ROOT" }, last: { $last: "$$ROOT" }, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
      { $sort: { "last.createdAt": -1, "last._id": -1 } },
      { $skip: pg.skip },
      { $limit: pg.limit },
    ]),
    WalletTxn.aggregate([{ $match: f }, { $group: { _id: key } }, { $count: "n" }]),
  ]);
  const sessionIds = [...new Set(groups.map((g) => g.last.session).filter(Boolean).map(String))];
  const sessions = new Map((await ConsultSession.find({ _id: { $in: sessionIds } }, { code: 1, channel: 1, rate: 1, astrologer: 1 }).lean()).map((s) => [String(s._id), s]));
  const astroIds = [...new Set([...sessions.values()].map((s) => String(s.astrologer)))];
  const astrologers = new Map((await Astrologer.find({ _id: { $in: astroIds } }, { name: 1, displayName: 1, slug: 1 }).lean()).map((a) => [String(a._id), a]));
  res.json({ data: groups.map((g) => V.userTxnGroupView(g, sessions, astrologers)), meta: pageMeta(counted[0]?.n ?? 0, pg) });
});

// only same-site relative paths ("/astrologers/x?consult=chat"), never "//evil.com" or "https://…"
const zReturnTo = z
  .string()
  .trim()
  .max(200)
  .regex(/^\/(?![/\\])[A-Za-z0-9/_\-?=&.%]*$/, "Invalid return path")
  .optional();

async function guardRechargeSpam(userId) {
  const n = await WalletRecharge.countDocuments({ user: userId, status: "Pending Payment", createdAt: { $gte: new Date(Date.now() - 3_600_000) } });
  if (n >= 10) throw ApiError.tooMany("Too many unfinished recharges. Please complete one or wait before trying again.");
}

r.post("/wallet/recharge", paymentLimiter, validate({ body: z.object({ amount: z.number().int("Enter a whole rupee amount"), returnTo: zReturnTo }) }), async (req, res) => {
  const cfg = await getConsultSettings();
  const { amount, returnTo } = req.valid.body;
  if (amount < cfg.customRechargeMin || amount > cfg.customRechargeMax) throw ApiError.badRequest(`Recharge between ₹${cfg.customRechargeMin} and ₹${cfg.customRechargeMax.toLocaleString("en-IN")}`);
  await guardRechargeSpam(req.user._id);
  const quote = rechargeQuote(cfg, amount);
  const doc = await WalletRecharge.create({ code: await nextCode("WR"), user: req.user._id, customerName: req.user.name, ...quote, returnTo: returnTo ?? "" });
  const checkout = await startPayment({ kind: "Wallet", refType: "WalletRecharge", doc, user: req.user });
  res.status(201).json({ data: { code: doc.code, ...quote, checkout } });
});

r.post("/wallet/recharge/retry", paymentLimiter, validate({ body: z.object({ code: z.string().trim().max(40) }) }), async (req, res) => {
  const doc = await WalletRecharge.findOne({ code: req.valid.body.code, user: req.user._id });
  if (!doc) throw ApiError.notFound("Recharge not found");
  if (doc.status === "Paid") throw ApiError.badRequest("This recharge is already paid");
  doc.status = "Pending Payment";
  await doc.save();
  const checkout = await startPayment({ kind: "Wallet", refType: "WalletRecharge", doc, user: req.user });
  res.json({ data: { code: doc.code, amount: doc.amount, bonus: doc.bonus, gst: doc.gst, payable: doc.payable, checkout } });
});

/* ───────── Consultations ───────── */
const zDate = z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((d) => !Number.isNaN(Date.parse(d)) && Date.parse(d) <= Date.now() && d >= "1900-01-01", "Enter a valid date of birth"), z.literal("")]);
const zIntake = z.object({
  name: z.string().trim().min(2, "Enter the name").max(80).superRefine(guardRefine),
  gender: z.enum(["Male", "Female", "Other", ""]).default(""),
  dob: zDate.default(""),
  tob: z.union([z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM"), z.literal("")]).default(""),
  tobUnknown: z.boolean().default(false),
  pob: z.string().trim().max(120).superRefine(guardRefine).default(""),
  concern: z.string().trim().max(500).superRefine(guardRefine).default(""),
  familyMemberId: zId.optional(),
});

async function ownSession(req, projection) {
  const s = await ConsultSession.findOne({ _id: req.valid.params.id, user: req.user._id }, projection).lean();
  if (!s) throw ApiError.notFound("Consultation not found");
  return s;
}

async function roomView(s, userId, { withMessages = true } = {}) {
  const [astrologer, balance, messages, review, cfg] = await Promise.all([
    Astrologer.findById(s.astrologer, "slug name displayName photo skills gender").lean(),
    userBalance(userId),
    withMessages && s.channel === "chat" ? ChatMessage.find({ session: s._id }).sort({ createdAt: -1 }).limit(200).lean() : [],
    s.review ? AstrologerReview.findById(s.review).lean() : null,
    getConsultSettings(),
  ]);
  return V.userSessionView(s, { astrologer, balance, messages: messages.reverse(), review, graceSec: cfg.disconnectGraceSec });
}

r.post("/consult", startLimiter, validate({ body: z.object({ astrologerId: zId, channel: z.enum(["chat", "audio", "video"]), intake: zIntake }) }), async (req, res) => {
  const { astrologerId, channel, intake } = req.valid.body;
  if (intake.familyMemberId && !req.user.family.id(intake.familyMemberId)) throw ApiError.badRequest("Family member not found");
  if (intake.tobUnknown) intake.tob = "";
  const s = await requestConsult({ user: req.user, astrologerId, channel, intake });
  res.status(201).json({ data: await roomView(s.toObject(), req.user._id, { withMessages: false }) });
});

/** The ringing or live consultation (floating "Return" bar). */
r.get("/consult/active", async (req, res) => {
  const s = await ConsultSession.findOne({ user: req.user._id, open: true }).lean();
  if (!s) return res.json({ data: null });
  const a = await Astrologer.findById(s.astrologer, "slug name displayName photo skills gender").lean();
  res.json({ data: { id: String(s._id), status: s.status, channel: s.channel, astrologer: { id: String(s.astrologer), slug: a?.slug ?? "", name: V.displayName(a), photo: a?.photo ?? "", skills: a?.skills ?? [], gender: a?.gender ?? "Male" }, startedAt: s.startedAt?.toISOString(), serverNow: Date.now() } });
});

/** Intake of the devotee's last consultation, to prefill the form. */
r.get("/consult/last-intake", async (req, res) => {
  const s = await ConsultSession.findOne({ user: req.user._id }, { intake: 1 }).sort({ createdAt: -1 }).lean();
  res.json({ data: s ? V.intakeView(s.intake) : null });
});

r.get("/consult/history", validate({ query: zPage }), async (req, res) => {
  const pg = paging(req.valid.query, { max: 50, def: 20 });
  const f = { user: req.user._id };
  const [list, total] = await Promise.all([ConsultSession.find(f).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(), ConsultSession.countDocuments(f)]);
  const astros = new Map((await Astrologer.find({ _id: { $in: [...new Set(list.map((s) => String(s.astrologer)))] } }, "slug name displayName photo skills gender").lean()).map((a) => [String(a._id), a]));
  const reviews = new Map((await AstrologerReview.find({ session: { $in: list.map((s) => s._id) } }).lean()).map((x) => [String(x.session), x]));
  const withChat = new Set((await ChatMessage.distinct("session", { session: { $in: list.filter((s) => s.channel === "chat").map((s) => s._id) }, from: { $ne: "system" } })).map(String));
  const data = list.map((s) => {
    const { messages: _m, intake: _i, remainingSec: _r, balance: _b, lowBalance: _l, peerOnline: _p, peerGraceEndsAt: _g, serverNow: _n, connected: _c, ...rest } = V.userSessionView(s, { astrologer: astros.get(String(s.astrologer)), review: reviews.get(String(s._id)) });
    return { ...rest, durationSec: V.durationSec(s), hasTranscript: withChat.has(String(s._id)) };
  });
  res.json({ data, meta: pageMeta(total, pg) });
});

/* ───────── Waiting list ───────── */
const zJoin = z.object({ astrologerId: zId, channel: z.enum(["chat", "audio", "video"]), intake: zIntake });

/** The devotee's place in a waiting list (null when not waiting). */
r.get("/consult/wait", async (req, res) => res.json({ data: await myWait(req.user._id) }));

/** Joins a busy astrologer's waiting list → { wait }; if they are free it starts at once → { session }. */
r.post("/consult/wait", startLimiter, validate({ body: zJoin }), async (req, res) => {
  const { astrologerId, channel, intake } = req.valid.body;
  if (intake.familyMemberId && !req.user.family.id(intake.familyMemberId)) throw ApiError.badRequest("Family member not found");
  if (intake.tobUnknown) intake.tob = "";
  const out = await joinWait({ user: req.user, astrologerId, channel, intake });
  if (out.session) return res.status(201).json({ data: { session: await roomView(out.session.toObject(), req.user._id, { withMessages: false }) } });
  res.status(201).json({ data: { wait: out.wait } });
});

r.post("/consult/wait/:id/leave", validate({ params: zIdParam }), async (req, res) => {
  await leaveWait(req.user._id, req.valid.params.id);
  res.json({ data: { ok: true } });
});

r.get("/consult/:id", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req);
  res.json({ data: await roomView(s, req.user._id) });
});

r.get("/consult/:id/messages", validate({ params: zIdParam, query: z.object({ before: zId.optional(), limit: z.coerce.number().int().min(1).max(200).optional() }) }), async (req, res) => {
  const s = await ownSession(req, { _id: 1 });
  const f = { session: s._id };
  if (req.valid.query.before) {
    const b = await ChatMessage.findOne({ _id: req.valid.query.before, session: s._id }, { createdAt: 1 }).lean();
    if (b) f.createdAt = { $lt: b.createdAt };
  }
  const list = await ChatMessage.find(f).sort({ createdAt: -1 }).limit(req.valid.query.limit ?? 100).lean();
  res.json({ data: list.reverse().map(V.messageFor("user")) });
});

r.post("/consult/:id/cancel", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req, { status: 1 });
  if (s.status === "active") throw ApiError.badRequest("This consultation has started. Use End instead.");
  if (s.status === "requested") await closeSession(s._id, { requestedStatus: "cancelled", endReason: "user_ended", endedBy: "user", where: { status: "requested" } });
  res.json({ data: { ok: true } });
});

r.post("/consult/:id/end", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req, { status: 1 });
  if (["requested", "active"].includes(s.status)) await closeSession(s._id, { requestedStatus: "cancelled", endReason: "user_ended", endedBy: "user" });
  const fresh = await ConsultSession.findById(s._id).lean();
  res.json({ data: await roomView(fresh, req.user._id, { withMessages: false }) });
});

r.post("/consult/:id/media", uploadLimiter, validate({ params: zIdParam }), chatUpload.single("file"), async (req, res) => {
  const s = await ownSession(req, { status: 1, channel: 1, startedAt: 1 });
  if (s.channel !== "chat" || s.status !== "active" || !s.startedAt) throw ApiError.conflict("Images can be shared only during a live chat", { code: "NOT_LIVE" });
  res.status(201).json({ data: await saveChatImage(req.file, s._id, "user") });
});

r.get("/consult/:id/rtc-token", validate({ params: zIdParam }), async (req, res) => {
  const s = await ownSession(req);
  if (s.channel === "chat") throw ApiError.badRequest("This is a chat consultation");
  if (s.status !== "active") throw ApiError.conflict("This call is not active", { code: "NOT_LIVE" });
  const cfg = await getConsultSettings();
  const ttl = s.startedAt ? V.remainingSec(s, await userBalance(req.user._id)) + 120 : cfg.callConnectTimeoutSec + 30;
  res.json({ data: rtcToken(String(s._id), "user", ttl) });
});

r.post("/consult/:id/review", validate({ params: zIdParam, body: z.object({ rating: z.number().int().min(1, "Please choose a rating").max(5), text: z.string().trim().max(1000).superRefine(guardRefine).default("") }) }), async (req, res) => {
  const s = await ownSession(req);
  if (s.status !== "ended" || !(s.minutesBilled > 0)) throw ApiError.badRequest("You can review only completed consultations");
  const { rating, text } = req.valid.body;
  const prev = await AstrologerReview.findOne({ session: s._id }).lean();
  const review = await AstrologerReview.findOneAndUpdate(
    { session: s._id },
    { $set: { rating, text, status: "Pending" }, $setOnInsert: { session: s._id, sessionCode: s.code, channel: s.channel, user: req.user._id, userName: req.user.name || s.userName, astrologer: s.astrologer } },
    { upsert: true, new: true, runValidators: true },
  ).lean();
  if (!s.review) await ConsultSession.updateOne({ _id: s._id }, { $set: { review: review._id } });
  if (prev?.status === "Approved") await recomputeRating(s.astrologer); // edited reviews go back to moderation
  res.json({ data: { rating: review.rating, text: review.text, status: "Pending" } });
});

export { pub as consultPublicRouter };
export default r;
