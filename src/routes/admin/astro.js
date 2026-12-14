/**
 * Admin — Astrology section (ASTROLOGER_CONSULT_PROMPT.md §5 "Admin"). Every change is audited.
 */
import bcrypt from "bcryptjs";
import { Router } from "express";
import { z } from "zod";
import { Astrologer, AstrologerReview, ChatMessage, ConsultSession, Payout, User, WalletRecharge, WalletTxn } from "../../models/index.js";
import { allow } from "../../middleware/auth.js";
import { validate, zIdParam, zPage, zPhone, zSlug } from "../../middleware/validate.js";
import { audit } from "../../services/audit.js";
import { broadcastPresence, closeSession, onWalletCredited, recomputeRating, refundSession } from "../../services/consult.js";
import { DEFAULT_CONSULT, getConsultSettings, saveConsultSettings } from "../../services/consultSettings.js";
import * as V from "../../services/consultViews.js";
import { notifyUser } from "../../services/notify.js";
import { approvePayout, payPayout, rejectPayout } from "../../services/payouts.js";
import { decrypt, encrypt, tempPassword } from "../../services/secrets.js";
import { move } from "../../services/wallet.js";
import { disconnectRoom, room } from "../../realtime/hub.js";
import { ApiError } from "../../utils/ApiError.js";
import { escapeRegex, pageMeta, paging, randomToken, slugify } from "../../utils/helpers.js";

const r = Router();
r.use(allow("operations", "support"));

const DAY = 86_400_000;
const IST = 330 * 60_000;
const istStart = (d = Date.now()) => new Date(Math.floor((d + IST) / DAY) * DAY - IST);
const dateRange = (field, from, to) => (from || to ? { [field]: { ...(from ? { $gte: new Date(`${from}T00:00:00+05:30`) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999+05:30`) } : {}) } } : {});

/* ═════════ Astrologers ═════════ */

const zRate = z.number().int("Rates are whole rupees").min(0).max(10_000);
const zChannel = z.object({ enabled: z.boolean(), rate: zRate }).refine((c) => !c.enabled || c.rate >= 1, "Enabled channels need a rate of at least ₹1/min");
const zMediaUrl = z.union([z.string().trim().max(1000).regex(/^(\/media\/[A-Za-z0-9/_.\-%]+|https:\/\/[^\s"'<>]+)$/, "Upload the photo again"), z.literal("")]);
const zTags = z.array(z.string().trim().min(1).max(40)).max(20);

const astroBody = z.object({
  name: z.string().trim().min(2, "Enter the name").max(80),
  displayName: z.string().trim().max(80).default(""),
  slug: z.union([zSlug, z.literal("")]).default(""),
  photo: zMediaUrl.default(""),
  gender: z.enum(["Male", "Female", "Other"]).default("Male"),
  shortBio: z.string().trim().max(200).default(""),
  about: z.string().trim().max(5000).default(""),
  skills: zTags.default([]),
  languages: zTags.default([]),
  experienceYears: z.number().int().min(0).max(80).default(0),
  city: z.string().trim().max(60).default(""),
  phone: zPhone,
  email: z.union([z.string().trim().toLowerCase().email("Enter a valid email").max(120), z.literal("")]).default(""),
  channels: z.object({ chat: zChannel, audio: zChannel, video: zChannel }),
  commissionPercent: z.number().int().min(0).max(100),
  status: z.enum(["Active", "Suspended"]).default("Active"),
  verified: z.boolean().default(false),
  featured: z.boolean().default(false),
  sortOrder: z.number().int().min(-10_000).max(10_000).default(0),
  pan: z.union([z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, "Enter a valid PAN"), z.literal("")]).default(""),
  payout: z
    .object({
      method: z.enum(["bank", "upi"]),
      accountName: z.string().trim().max(80).default(""),
      bankName: z.string().trim().max(80).default(""),
      accountNoLast4: z.string().optional(), // display only, ignored
      accountNo: z.union([z.string().trim().regex(/^\d{6,18}$/, "Account number must be 6–18 digits"), z.literal("")]).optional(),
      ifsc: z.union([z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "Enter a valid IFSC"), z.literal("")]).default(""),
      upiId: z.union([z.string().trim().regex(/^[A-Za-z0-9._-]{2,256}@[A-Za-z]{2,64}$/, "Enter a valid UPI ID"), z.literal("")]).default(""),
    })
    .default({ method: "bank" }),
});

function applyPayout(doc, p) {
  if (!p) return;
  const { accountNo, accountNoLast4: _ignored, ...rest } = p;
  void _ignored;
  doc.set("payout.method", rest.method);
  for (const k of ["accountName", "bankName", "ifsc", "upiId"]) if (rest[k] !== undefined) doc.set(`payout.${k}`, rest[k]);
  if (accountNo !== undefined) {
    doc.set("payout.accountNoEnc", accountNo ? encrypt(accountNo) : "");
    doc.set("payout.accountNoLast4", accountNo ? accountNo.slice(-4) : "");
  }
}

/** Keeps presence consistent with the admin's channel switches. */
function clampPresence(doc) {
  for (const c of ["chat", "audio", "video"]) if (!doc.channels?.[c]?.enabled) doc.set(`presence.${c}`, false);
  if (!doc.presence?.chat && !doc.presence?.audio && !doc.presence?.video) doc.set("presence.online", false);
}

async function uniqueSlug(base, exceptId) {
  const root = slugify(base) || `astrologer-${randomToken(3).toLowerCase()}`;
  for (let i = 0; i < 50; i++) {
    const slug = i ? `${root}-${i + 1}` : root;
    if (!(await Astrologer.exists({ slug, ...(exceptId ? { _id: { $ne: exceptId } } : {}) }))) return slug;
  }
  return `${root}-${randomToken(4).toLowerCase()}`;
}

/** Suspend / delete: offline at once, open session ended, every device signed out. */
async function takeOffline(a, endReason) {
  a.set({ "presence.online": false, "presence.chat": false, "presence.audio": false, "presence.video": false, tokenVersion: (a.tokenVersion ?? 0) + 1 });
  await a.save();
  const open = await ConsultSession.findOne({ astrologer: a._id, open: true }, { _id: 1 }).lean();
  if (open) await closeSession(open._id, { endReason, endedBy: "admin", requestedStatus: "cancelled" });
  disconnectRoom(room.astro(a._id));
  broadcastPresence(a._id).catch(() => {});
}

const loadAstro = async (id, select) => {
  const a = await Astrologer.findOne({ _id: id, deletedAt: null }).select(select ?? "");
  if (!a) throw ApiError.notFound("Astrologer not found");
  return a;
};

r.get("/astrologers", validate({ query: zPage.extend({ status: z.enum(["Active", "Suspended"]).optional(), online: z.enum(["true", "false"]).optional() }) }), async (req, res) => {
  const q = req.valid.query;
  const f = { deletedAt: null };
  if (q.status) f.status = q.status;
  if (q.online === "true") f["presence.online"] = true;
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), "i");
    f.$or = [{ name: rx }, { displayName: rx }, { phone: rx }, { email: rx }, { skills: rx }, { city: rx }];
  }
  const pg = paging(q, { max: 500, def: 200 });
  const [list, total] = await Promise.all([Astrologer.find(f).sort({ sortOrder: 1, createdAt: -1 }).skip(pg.skip).limit(pg.limit).lean(), Astrologer.countDocuments(f)]);
  res.json({ data: list.map(V.adminAstrologer), meta: pageMeta(total, pg) });
});

r.post("/astrologers", validate({ body: astroBody }), async (req, res) => {
  const b = req.valid.body;
  const temp = tempPassword();
  const a = new Astrologer({ ...b, payout: undefined, slug: await uniqueSlug(b.slug || b.displayName || b.name), email: b.email || undefined, passwordHash: await bcrypt.hash(temp, 12), mustChangePassword: true });
  applyPayout(a, b.payout);
  clampPresence(a);
  await a.save();
  await audit(req, "Created astrologer", `${a.name} (${a.phone})`);
  // the temporary password is shown once to the admin and never stored in plain text
  res.status(201).json({ data: { astrologer: V.adminAstrologer(a), tempPassword: temp } });
});

r.get("/astrologers/:id", validate({ params: zIdParam }), async (req, res) => res.json({ data: V.adminAstrologer(await loadAstro(req.valid.params.id)) }));

r.patch("/astrologers/:id", validate({ params: zIdParam, body: astroBody.partial() }), async (req, res) => {
  const a = await loadAstro(req.valid.params.id);
  const { payout, slug, status, email, ...rest } = req.valid.body;
  a.set(rest);
  if (email !== undefined) a.email = email || undefined;
  if (slug !== undefined && slug !== a.slug) a.slug = await uniqueSlug(slug || a.displayName || a.name, a._id);
  applyPayout(a, payout);
  clampPresence(a);
  const suspend = status === "Suspended" && a.status !== "Suspended";
  if (status) a.status = status;
  await a.save();
  if (suspend) await takeOffline(a, "suspended");
  else broadcastPresence(a._id).catch(() => {});
  await audit(req, "Updated astrologer", a.name, { fields: Object.keys(req.valid.body).map((k) => (k === "payout" ? "payout(details)" : k)) });
  res.json({ data: V.adminAstrologer(a) });
});

r.delete("/astrologers/:id", validate({ params: zIdParam }), async (req, res) => {
  const a = await loadAstro(req.valid.params.id);
  a.set({ deletedAt: new Date(), status: "Suspended" });
  await takeOffline(a, "suspended");
  await audit(req, "Deleted astrologer", a.name);
  res.json({ data: { ok: true } });
});

r.post("/astrologers/:id/reset-password", validate({ params: zIdParam }), async (req, res) => {
  const a = await loadAstro(req.valid.params.id);
  const temp = tempPassword();
  a.set({ passwordHash: await bcrypt.hash(temp, 12), mustChangePassword: true, tokenVersion: (a.tokenVersion ?? 0) + 1, failedLogins: 0, lockUntil: undefined });
  a.set({ "presence.online": false, "presence.chat": false, "presence.audio": false, "presence.video": false });
  await a.save();
  disconnectRoom(room.astro(a._id));
  broadcastPresence(a._id).catch(() => {});
  await audit(req, "Reset astrologer password", a.name);
  res.json({ data: { tempPassword: temp } });
});

r.post("/astrologers/:id/suspend", validate({ params: zIdParam }), async (req, res) => {
  const a = await loadAstro(req.valid.params.id);
  a.status = "Suspended";
  await takeOffline(a, "suspended");
  await audit(req, "Suspended astrologer", a.name);
  res.json({ data: V.adminAstrologer(a) });
});

r.post("/astrologers/:id/activate", validate({ params: zIdParam }), async (req, res) => {
  const a = await loadAstro(req.valid.params.id);
  a.status = "Active";
  await a.save();
  await audit(req, "Activated astrologer", a.name);
  res.json({ data: V.adminAstrologer(a) });
});

r.get("/astrologers/:id/sessions", validate({ params: zIdParam }), async (req, res) => {
  const list = await ConsultSession.find({ astrologer: req.valid.params.id }).sort({ createdAt: -1 }).limit(20).populate("user", "name phone").populate("astrologer", "name displayName photo").populate("review", "rating").lean();
  res.json({ data: list.map(V.adminSessionRow) });
});

r.get("/astrologers/:id/reviews", validate({ params: zIdParam }), async (req, res) => {
  const list = await AstrologerReview.find({ astrologer: req.valid.params.id }).sort({ createdAt: -1 }).limit(10).populate("astrologer", "name displayName photo").lean();
  res.json({ data: list.map(reviewRow) });
});

/* ═════════ Consultations ═════════ */

const sessionPop = (q) => q.populate("user", "name phone").populate("astrologer", "name displayName photo").populate("review", "rating");

r.get(
  "/consult/sessions",
  validate({
    query: zPage.extend({
      status: z.enum(["requested", "active", "ended", "rejected", "missed", "cancelled", "failed"]).optional(),
      channel: z.enum(["chat", "audio", "video"]).optional(),
      astrologer: z.string().regex(/^[a-f\d]{24}$/i).optional(),
      user: z.string().regex(/^[a-f\d]{24}$/i).optional(),
      from: z.string().date().optional(),
      to: z.string().date().optional(),
    }),
  }),
  async (req, res) => {
    const q = req.valid.query;
    const f = { ...dateRange("requestedAt", q.from, q.to) };
    for (const k of ["status", "channel", "astrologer", "user"]) if (q[k]) f[k] = q[k];
    if (q.q) f.code = new RegExp(`^${escapeRegex(q.q.toUpperCase())}`);
    const pg = paging(q, { max: 5000, def: 50 });
    const [list, total] = await Promise.all([sessionPop(ConsultSession.find(f).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit)).lean(), ConsultSession.countDocuments(f)]);
    res.json({ data: list.map(V.adminSessionRow), meta: pageMeta(total, pg) });
  },
);

r.get("/consult/sessions/live", async (_req, res) => {
  const list = await sessionPop(ConsultSession.find({ status: { $in: ["requested", "active"] } }).sort({ createdAt: -1 }).limit(200)).lean();
  res.json({ data: list.map(V.adminSessionRow) });
});

r.get("/consult/sessions/:id", validate({ params: zIdParam }), async (req, res) => {
  const s = await sessionPop(ConsultSession.findById(req.valid.params.id)).lean();
  if (!s) throw ApiError.notFound("Consultation not found");
  const [messages, ledger, review] = await Promise.all([
    ChatMessage.find({ session: s._id }).sort({ createdAt: 1 }).limit(5000).lean(),
    WalletTxn.find({ session: s._id }).sort({ createdAt: 1 }).lean(),
    AstrologerReview.findOne({ session: s._id }).lean(),
  ]);
  const timeline = [
    [s.requestedAt, "Requested"],
    [s.acceptedAt, "Accepted"],
    [s.joined?.user, "Devotee joined the call"],
    [s.joined?.astrologer, "Astrologer joined the call"],
    [s.startedAt, "Billing started"],
    [s.lowBalanceAt, "Low balance warning"],
    [s.endedAt, `${s.status[0].toUpperCase()}${s.status.slice(1)}${s.endNote ? ` — ${s.endNote}` : ""}`],
  ]
    .filter(([at]) => at)
    .map(([at, label]) => ({ at, label }))
    .sort((a, b) => new Date(a.at) - new Date(b.at));
  res.json({
    data: {
      ...V.adminSessionRow(s),
      messages: messages.map(V.messageView),
      ledger: ledger.map((t) => ({ ...V.txnView(t), owner: t.ownerType === "User" ? "Devotee" : "Astrologer" })),
      timeline,
      review: review ? { rating: review.rating, text: review.text, status: review.status } : undefined,
    },
  });
});

r.post("/consult/sessions/:id/force-end", validate({ params: zIdParam, body: z.object({ reason: z.string().trim().min(3, "Enter a reason").max(300) }) }), async (req, res) => {
  const s = await ConsultSession.findById(req.valid.params.id, { code: 1, status: 1 }).lean();
  if (!s) throw ApiError.notFound("Consultation not found");
  const closed = await closeSession(s._id, { endReason: "admin", endedBy: "admin", endNote: req.valid.body.reason, requestedStatus: "cancelled" });
  if (!closed) throw ApiError.badRequest("This consultation has already ended");
  await audit(req, "Force-ended consultation", s.code, { reason: req.valid.body.reason });
  res.json({ data: V.adminSessionRow(await sessionPop(ConsultSession.findById(s._id)).lean()) });
});

r.post("/consult/sessions/:id/refund", validate({ params: zIdParam, body: z.object({ amount: z.number().int().positive().optional(), reason: z.string().trim().min(3, "Enter a reason").max(300) }) }), async (req, res) => {
  const out = await refundSession(req.valid.params.id, { amount: req.valid.body.amount, reason: req.valid.body.reason, by: String(req.admin._id) });
  const s = await sessionPop(ConsultSession.findById(req.valid.params.id)).lean();
  await audit(req, `Refunded consultation ₹${out.refunded}`, s.code, { reason: req.valid.body.reason, reversal: out.reversal });
  res.json({ data: V.adminSessionRow(s) });
});

/* ═════════ Wallets ═════════ */

r.get("/wallets", validate({ query: zPage }), async (req, res) => {
  const q = req.valid.query;
  const match = { ownerType: "User" };
  if (q.q) {
    const rx = new RegExp(escapeRegex(q.q), "i");
    const digits = q.q.replace(/\D/g, "");
    const ids = await User.find({ $or: [{ name: rx }, ...(digits.length >= 3 ? [{ phone: new RegExp(escapeRegex(digits)) }] : [])] }, { _id: 1 }).limit(500).lean();
    match.owner = { $in: ids.map((u) => u._id) };
  }
  const pg = paging(q, { max: 200, def: 50 });
  const [agg] = await WalletTxn.aggregate([
    { $match: match },
    {
      $group: {
        _id: "$owner",
        lifetimeRecharge: { $sum: { $cond: [{ $in: ["$reason", ["recharge", "bonus"]] }, "$amount", 0] } },
        charged: { $sum: { $cond: [{ $eq: ["$reason", "consult_charge"] }, "$amount", 0] } },
        refunded: { $sum: { $cond: [{ $eq: ["$reason", "consult_refund"] }, "$amount", 0] } },
        last: { $max: "$createdAt" },
      },
    },
    { $sort: { last: -1 } },
    { $facet: { rows: [{ $skip: pg.skip }, { $limit: pg.limit }], total: [{ $count: "n" }] } },
  ]);
  const rows = agg?.rows ?? [];
  const ids = rows.map((x) => x._id);
  const [users, counts] = await Promise.all([User.find({ _id: { $in: ids } }, { name: 1, phone: 1, "wallet.balance": 1 }).lean(), ConsultSession.aggregate([{ $match: { user: { $in: ids }, status: "ended" } }, { $group: { _id: "$user", n: { $sum: 1 } } }])]);
  const um = new Map(users.map((u) => [String(u._id), u]));
  const cm = new Map(counts.map((c) => [String(c._id), c.n]));
  res.json({
    data: rows.map((x) => {
      const u = um.get(String(x._id));
      return { id: String(x._id), name: u?.name || "Devotee", phone: u?.phone ?? "", balance: u?.wallet?.balance ?? 0, lifetimeRecharge: x.lifetimeRecharge, spent: x.charged - x.refunded, sessions: cm.get(String(x._id)) ?? 0, lastActivity: x.last };
    }),
    meta: pageMeta(agg?.total?.[0]?.n ?? 0, pg),
  });
});

r.get("/wallets/:id/txns", validate({ params: zIdParam, query: zPage }), async (req, res) => {
  const pg = paging(req.valid.query, { max: 500, def: 100 });
  const f = { ownerType: "User", owner: req.valid.params.id };
  const [list, total] = await Promise.all([WalletTxn.find(f).sort({ createdAt: -1, _id: -1 }).skip(pg.skip).limit(pg.limit).lean(), WalletTxn.countDocuments(f)]);
  res.json({ data: list.map(V.txnView), meta: pageMeta(total, pg) });
});

r.post(
  "/wallets/:id/adjust",
  allow(),
  validate({
    params: zIdParam,
    body: z.object({ type: z.enum(["credit", "debit"]), amount: z.number().int().min(1).max(100_000), reason: z.string().trim().min(3, "Enter a reason").max(200), requestId: z.string().trim().regex(/^[A-Za-z0-9_-]{8,64}$/).optional() }),
  }),
  async (req, res) => {
    const { type, amount, reason, requestId } = req.valid.body;
    const user = await User.findById(req.valid.params.id, { name: 1, phone: 1 }).lean();
    if (!user) throw ApiError.notFound("Devotee not found");
    const out = await move({ ownerType: "User", owner: user._id, type, reason: "admin_adjust", amount, key: `admin:${req.admin._id}:${requestId ?? randomToken(12)}`, note: reason, by: String(req.admin._id) }).catch((err) => {
      if (err?.code === "INSUFFICIENT_BALANCE") throw ApiError.badRequest("The wallet balance is lower than this amount");
      throw err;
    });
    if (!out.duplicate) {
      await audit(req, `Wallet ${type} ₹${amount}`, `${user.name || "Devotee"} (${user.phone})`, { reason });
      notifyUser(user._id, { title: type === "credit" ? "Wallet credited" : "Wallet adjusted", body: `₹${amount} was ${type === "credit" ? "added to" : "deducted from"} your wallet: ${reason}`, kind: "wallet", link: "/wallet" });
    }
    if (type === "credit") onWalletCredited(user._id, out.balance).catch(() => {});
    res.json({ data: { balance: out.balance, txn: V.txnView(out.txn) } });
  },
);

r.get("/wallet-recharges", validate({ query: zPage.extend({ status: z.enum(["Pending Payment", "Paid", "Failed"]).optional(), from: z.string().date().optional(), to: z.string().date().optional() }) }), async (req, res) => {
  const q = req.valid.query;
  const f = { ...dateRange("createdAt", q.from, q.to) };
  if (q.status) f.status = q.status;
  if (q.q) f.code = new RegExp(`^${escapeRegex(q.q.toUpperCase())}`);
  const pg = paging(q, { max: 500, def: 50 });
  const [list, total] = await Promise.all([WalletRecharge.find(f).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("user", "name").populate("payment", "txnId orderId").lean(), WalletRecharge.countDocuments(f)]);
  res.json({
    data: list.map((x) => ({ id: String(x._id), code: x.code, user: { id: String(x.user?._id ?? x.user), name: x.user?.name || x.customerName || "Devotee" }, amount: x.amount, bonus: x.bonus, gst: x.gst, payable: x.payable, status: x.status, txnId: x.payment?.txnId, orderId: x.payment?.orderId, at: x.createdAt })),
    meta: pageMeta(total, pg),
  });
});

/* ═════════ Payouts ═════════ */

const payoutRow = (p) => ({
  id: String(p._id),
  code: p.code,
  astrologer: { id: String(p.astrologer?._id ?? p.astrologer), name: V.displayName(p.astrologer) || "Astrologer", photo: p.astrologer?.photo ?? "" },
  amount: p.amount,
  details: V.payoutView(p.details),
  accountNo: p.details?.method === "bank" ? decrypt(p.accountNoEnc) || undefined : undefined,
  status: p.status,
  utr: p.utr || undefined,
  paidAt: p.paidAt,
  rejectReason: p.rejectReason || undefined,
  note: p.note || undefined,
  requestedAt: p.createdAt,
});

r.get("/payouts", validate({ query: zPage.extend({ status: z.enum(["Requested", "Approved", "Paid", "Rejected"]).optional() }) }), async (req, res) => {
  const q = req.valid.query;
  const f = q.status ? { status: q.status } : {};
  const pg = paging(q, { max: 500, def: 100 });
  const [list, total] = await Promise.all([Payout.find(f).select("+accountNoEnc").sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("astrologer", "name displayName photo").lean(), Payout.countDocuments(f)]);
  res.json({ data: list.map(payoutRow), meta: pageMeta(total, pg) });
});

const reloadPayout = async (id) => payoutRow(await Payout.findById(id).select("+accountNoEnc").populate("astrologer", "name displayName photo").lean());

r.post("/payouts/:id/approve", allow(), validate({ params: zIdParam }), async (req, res) => {
  const po = await approvePayout(req.valid.params.id, req.admin.name);
  await audit(req, "Approved payout", po.code, { amount: po.amount });
  res.json({ data: await reloadPayout(po._id) });
});

r.post(
  "/payouts/:id/pay",
  allow(),
  validate({ params: zIdParam, body: z.object({ utr: z.string().trim().min(4, "Enter the UTR / reference").max(60), paidAt: z.string().datetime({ offset: true }).or(z.string().date()).optional(), note: z.string().trim().max(300).optional() }) }),
  async (req, res) => {
    const b = req.valid.body;
    const paidAt = b.paidAt ? new Date(b.paidAt) : new Date();
    if (Number.isNaN(paidAt.getTime()) || paidAt > new Date(Date.now() + DAY)) throw ApiError.badRequest("Enter a valid payment date");
    const po = await payPayout(req.valid.params.id, { utr: b.utr, paidAt, note: b.note }, req.admin.name);
    await audit(req, "Marked payout paid", po.code, { amount: po.amount, utr: b.utr });
    res.json({ data: await reloadPayout(po._id) });
  },
);

r.post("/payouts/:id/reject", allow(), validate({ params: zIdParam, body: z.object({ reason: z.string().trim().min(3, "Enter a reason").max(300) }) }), async (req, res) => {
  const po = await rejectPayout(req.valid.params.id, req.valid.body.reason, req.admin.name);
  await audit(req, "Rejected payout", po.code, { reason: req.valid.body.reason });
  res.json({ data: await reloadPayout(po._id) });
});

/* ═════════ Astrologer reviews ═════════ */

function reviewRow(x) {
  return {
    id: String(x._id),
    sessionCode: x.sessionCode,
    user: x.userName || "Devotee",
    astrologer: { id: String(x.astrologer?._id ?? x.astrologer), name: V.displayName(x.astrologer) || "Astrologer", photo: x.astrologer?.photo ?? "" },
    channel: x.channel,
    rating: x.rating,
    text: x.text,
    status: x.status,
    reply: x.reply?.text || undefined,
    at: x.createdAt,
  };
}

r.get("/astrologer-reviews", validate({ query: zPage.extend({ status: z.enum(["Pending", "Approved", "Hidden"]).optional() }) }), async (req, res) => {
  const q = req.valid.query;
  const f = q.status ? { status: q.status } : {};
  const pg = paging(q, { max: 500, def: 100 });
  const [list, total] = await Promise.all([AstrologerReview.find(f).sort({ createdAt: -1 }).skip(pg.skip).limit(pg.limit).populate("astrologer", "name displayName photo").lean(), AstrologerReview.countDocuments(f)]);
  res.json({ data: list.map(reviewRow), meta: pageMeta(total, pg) });
});

r.patch("/astrologer-reviews/:id", validate({ params: zIdParam, body: z.object({ status: z.enum(["Pending", "Approved", "Hidden"]).optional(), reply: z.string().trim().max(1000).optional() }) }), async (req, res) => {
  const x = await AstrologerReview.findById(req.valid.params.id);
  if (!x) throw ApiError.notFound("Review not found");
  const { status, reply } = req.valid.body;
  if (status) x.status = status;
  if (reply !== undefined) x.reply = reply ? { text: reply, at: new Date() } : undefined;
  await x.save();
  if (status) await recomputeRating(x.astrologer);
  await audit(req, `Review ${status ? status.toLowerCase() : "updated"}`, x.sessionCode);
  res.json({ data: reviewRow(await AstrologerReview.findById(x._id).populate("astrologer", "name displayName photo").lean()) });
});

/* ═════════ Settings ═════════ */

const zPack = z.object({ amount: z.number().int().min(1).max(100_000), bonusPercent: z.number().int().min(0).max(100), popular: z.boolean() });
const settingsBody = z
  .object({
    consultationsEnabled: z.boolean(),
    minMinutesToStart: z.number().int().min(1).max(60),
    ringTimeoutSec: z.number().int().min(15).max(300),
    lowBalanceWarnMinutes: z.number().int().min(1).max(10),
    disconnectGraceSec: z.number().int().min(15).max(600),
    astrologerEarlyDropRefundSec: z.number().int().min(0).max(600),
    callConnectTimeoutSec: z.number().int().min(15).max(180).default(DEFAULT_CONSULT.callConnectTimeoutSec),
    rechargePacks: z.array(zPack).min(1, "Add at least one recharge pack").max(12),
    customRechargeMin: z.number().int().min(1).max(100_000),
    customRechargeMax: z.number().int().min(1).max(1_000_000),
    gstOnRechargePercent: z.number().int().min(0).max(28),
    defaultCommissionPercent: z.number().int().min(0).max(100),
    minPayout: z.number().int().min(1).max(1_000_000),
    chatImageMaxMB: z.number().int().min(1).max(10),
    maskContactsInChat: z.boolean(),
    waitlistEnabled: z.boolean().default(DEFAULT_CONSULT.waitlistEnabled),
    waitlistMax: z.number().int().min(1).max(50).default(DEFAULT_CONSULT.waitlistMax),
    waitMaxMinutes: z.number().int().min(5).max(240).default(DEFAULT_CONSULT.waitMaxMinutes),
    typicalSessionMin: z.number().int().min(2).max(60).default(DEFAULT_CONSULT.typicalSessionMin),
  })
  .refine((s) => s.customRechargeMin <= s.customRechargeMax, { message: "Minimum recharge must be lower than the maximum", path: ["customRechargeMin"] })
  .refine((s) => s.rechargePacks.every((p) => p.amount >= s.customRechargeMin && p.amount <= s.customRechargeMax), { message: "Every pack must be within the custom recharge range", path: ["rechargePacks"] })
  .refine((s) => new Set(s.rechargePacks.map((p) => p.amount)).size === s.rechargePacks.length, { message: "Two packs have the same amount", path: ["rechargePacks"] });

r.get("/settings/consultation", async (_req, res) => res.json({ data: await getConsultSettings() }));

r.put("/settings/consultation", allow(), validate({ body: settingsBody }), async (req, res) => {
  const value = await saveConsultSettings(req.valid.body);
  await audit(req, "Updated consultation settings", "", { enabled: value.consultationsEnabled });
  res.json({ data: await getConsultSettings() });
});

/* ═════════ Dashboard & reports ═════════ */

async function chargeTotals(from, to) {
  const rows = await WalletTxn.aggregate([
    { $match: { ownerType: "User", reason: { $in: ["consult_charge", "consult_refund"] }, createdAt: { $gte: from, $lt: to } } },
    { $group: { _id: "$reason", amount: { $sum: "$amount" }, n: { $sum: 1 } } },
  ]);
  const get = (k) => rows.find((x) => x._id === k) ?? { amount: 0, n: 0 };
  return { revenue: get("consult_charge").amount - get("consult_refund").amount, minutes: get("consult_charge").n };
}

r.get("/consult/dashboard", async (_req, res) => {
  const today = istStart();
  const now = new Date();
  const [t, y, live, ringing, online, total, rech, payouts, reviews] = await Promise.all([
    chargeTotals(today, now),
    chargeTotals(new Date(today.getTime() - DAY), today),
    ConsultSession.countDocuments({ status: "active" }),
    ConsultSession.countDocuments({ status: "requested" }),
    Astrologer.countDocuments({ deletedAt: null, status: "Active", "presence.online": true }),
    Astrologer.countDocuments({ deletedAt: null }),
    WalletRecharge.aggregate([{ $match: { status: "Paid", creditedAt: { $gte: today } } }, { $group: { _id: null, n: { $sum: 1 }, amount: { $sum: "$amount" } } }]),
    Payout.aggregate([{ $match: { status: { $in: ["Requested", "Approved"] } } }, { $group: { _id: null, n: { $sum: 1 }, amount: { $sum: "$amount" } } }]),
    AstrologerReview.countDocuments({ status: "Pending" }),
  ]);
  res.json({
    data: {
      liveSessions: live,
      ringing,
      onlineAstrologers: online,
      totalAstrologers: total,
      revenueToday: t.revenue,
      revenueChange: y.revenue ? Math.round(((t.revenue - y.revenue) / y.revenue) * 1000) / 10 : t.revenue ? 100 : 0,
      minutesToday: t.minutes,
      rechargesToday: rech[0]?.n ?? 0,
      rechargeAmountToday: rech[0]?.amount ?? 0,
      pendingPayouts: payouts[0]?.n ?? 0,
      pendingPayoutAmount: payouts[0]?.amount ?? 0,
      pendingReviews: reviews,
    },
  });
});

r.get("/consult/reports", validate({ query: z.object({ days: z.coerce.number().int().min(1).max(365).optional(), from: z.string().date().optional(), to: z.string().date().optional() }) }), async (req, res) => {
  const q = req.valid.query;
  const end = q.to ? new Date(`${q.to}T23:59:59.999+05:30`) : new Date();
  const start = q.from ? new Date(`${q.from}T00:00:00+05:30`) : new Date(istStart().getTime() - ((q.days ?? 30) - 1) * DAY);
  const range = { $gte: start, $lte: end };
  const net = { $subtract: ["$amountCharged", "$refunded"] };
  const [daily, totals, byChannel, top, recharges, missed] = await Promise.all([
    ConsultSession.aggregate([{ $match: { status: "ended", endedAt: range } }, { $group: { _id: { d: { $dateToString: { format: "%Y-%m-%d", date: "$endedAt", timezone: "+05:30" } }, c: "$channel" }, amount: { $sum: net } } }]),
    ConsultSession.aggregate([
      { $match: { status: "ended", endedAt: range } },
      { $group: { _id: null, gross: { $sum: net }, astro: { $sum: { $subtract: ["$astrologerEarning", "$earningReversed"] } }, platform: { $sum: "$platformEarning" }, refunds: { $sum: "$refunded" }, minutes: { $sum: "$minutesBilled" }, sessions: { $sum: 1 } } },
    ]),
    ConsultSession.aggregate([{ $match: { status: "ended", endedAt: range } }, { $group: { _id: "$channel", amount: { $sum: net }, minutes: { $sum: "$minutesBilled" }, sessions: { $sum: 1 } } }]),
    ConsultSession.aggregate([{ $match: { status: "ended", endedAt: range } }, { $group: { _id: "$astrologer", amount: { $sum: net }, minutes: { $sum: "$minutesBilled" } } }, { $sort: { amount: -1 } }, { $limit: 10 }]),
    WalletRecharge.aggregate([{ $match: { status: "Paid", creditedAt: range } }, { $group: { _id: null, amount: { $sum: "$amount" } } }]),
    ConsultSession.countDocuments({ status: "missed", requestedAt: range }),
  ]);
  const astros = new Map((await Astrologer.find({ _id: { $in: top.map((x) => x._id) } }, "name displayName stats").lean()).map((a) => [String(a._id), a]));
  const dm = new Map(daily.map((x) => [`${x._id.d}|${x._id.c}`, x.amount]));
  const days = Math.min(366, Math.max(1, Math.round((istStart(end.getTime()) - istStart(start.getTime())) / DAY) + 1));
  const t = totals[0] ?? {};
  res.json({
    data: {
      daily: Array.from({ length: days }, (_, i) => {
        const key = new Date(istStart(start.getTime()).getTime() + i * DAY + IST).toISOString().slice(0, 10);
        return { day: new Date(`${key}T00:00:00+05:30`).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" }), chat: dm.get(`${key}|chat`) ?? 0, audio: dm.get(`${key}|audio`) ?? 0, video: dm.get(`${key}|video`) ?? 0 };
      }),
      totals: { gross: t.gross ?? 0, astrologerShare: t.astro ?? 0, platformShare: t.platform ?? 0, refunds: t.refunds ?? 0, minutes: t.minutes ?? 0, sessions: t.sessions ?? 0, recharges: recharges[0]?.amount ?? 0, missed },
      byChannel: ["chat", "audio", "video"].map((c) => {
        const x = byChannel.find((b) => b._id === c);
        return { channel: c, amount: x?.amount ?? 0, minutes: x?.minutes ?? 0, sessions: x?.sessions ?? 0 };
      }),
      topAstrologers: top.map((x) => {
        const a = astros.get(String(x._id));
        return { id: String(x._id), name: V.displayName(a) || "Astrologer", amount: x.amount, minutes: x.minutes, rating: a?.stats?.ratingAvg ?? 0 };
      }),
    },
  });
});

export default r;
