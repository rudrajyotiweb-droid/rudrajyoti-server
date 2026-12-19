/**
 * Response shapes for the consultation add-on. Each audience has its own view so that private
 * fields can never leak by accident:
 *  - public / devotee views never contain an astrologer's phone, email, PAN, payout or earnings;
 *  - astrologer views never contain a devotee's phone, email or surname;
 *  - only admin views contain contact details.
 */
import { env } from "../config/env.js";
import { sign } from "./secrets.js";

const unitSec = () => env.consultMinuteMs / 1000;
const iso = (d) => (d ? new Date(d).toISOString() : undefined);

/* ───────── media ───────── */
const SIX_H = 6 * 3600;
/** Signed, expiring link for a private chat image. Stable for ~6-12 h so browsers can cache it. */
export function privateMediaUrl(key) {
  if (!key) return undefined;
  const exp = (Math.floor(Date.now() / 1000 / SIX_H) + 2) * SIX_H;
  return `/media/${key}?e=${exp}&s=${sign(`${key}|${exp}`)}`;
}

/* ───────── astrologers ───────── */
export const displayName = (a) => a?.displayName || a?.name || "";

/**
 * Public presence. `busy` covers a live session AND a ringing request; `waiting` is the length of the
 * waiting list and `waitMin` the estimated wait (minutes) for someone joining it now.
 */
export const presenceView = (a, now = Date.now()) => {
  const p = a?.presence ?? {};
  const online = !!p.online && a?.status === "Active" && !a?.deletedAt;
  const busy = online && (!!p.busy || !!p.ringing);
  const waiting = online ? (p.waiting ?? 0) : 0;
  const out = { online, busy, chat: online && !!p.chat, audio: online && !!p.audio, video: online && !!p.video, waiting };
  if ((busy || waiting > 0) && p.freeAt) out.waitMin = Math.max(1, Math.ceil((new Date(p.freeAt).getTime() - now) / 60_000));
  return out;
};

const rates = (a) => {
  const out = {};
  for (const c of ["chat", "audio", "video"]) if (a.channels?.[c]?.enabled && a.channels[c].rate > 0) out[c] = a.channels[c].rate;
  return out;
};

/** Listing card (public). */
export const astrologerCard = (a) => ({
  id: String(a._id),
  slug: a.slug,
  name: displayName(a),
  gender: a.gender,
  photo: a.photo || "",
  shortBio: a.shortBio || "",
  skills: a.skills ?? [],
  languages: a.languages ?? [],
  experienceYears: a.experienceYears ?? 0,
  city: a.city || "",
  verified: !!a.verified,
  featured: !!a.featured,
  rates: rates(a),
  ratingAvg: Math.round((a.stats?.ratingAvg ?? 0) * 10) / 10,
  ratingCount: a.stats?.ratingCount ?? 0,
  sessions: a.stats?.sessions ?? 0,
  presence: presenceView(a),
});

export const publicReview = (r) => ({ id: String(r._id), name: firstName(r.userName) || "Devotee", rating: r.rating, text: r.text, channel: r.channel, at: iso(r.createdAt), reply: r.reply?.text || undefined });

/** The astrologer's own profile (astrologer app). */
export const astroMe = (a) => ({
  id: String(a._id),
  name: a.name,
  displayName: displayName(a),
  slug: a.slug,
  photo: a.photo || "",
  phone: a.phone,
  email: a.email || "",
  gender: a.gender,
  shortBio: a.shortBio || "",
  about: a.about || "",
  skills: a.skills ?? [],
  languages: a.languages ?? [],
  experienceYears: a.experienceYears ?? 0,
  city: a.city || "",
  verified: !!a.verified,
  channels: channelsView(a),
  commissionPercent: a.commissionPercent,
  mustChangePassword: !!a.mustChangePassword,
  payout: payoutView(a.payout),
  stats: statsView(a),
  earnings: { available: a.earnings?.available ?? 0, lifetime: a.earnings?.lifetime ?? 0, paidOut: a.earnings?.paidOut ?? 0, pending: a.earnings?.pending ?? 0 },
});

export const channelsView = (a) => ({
  chat: { enabled: !!a.channels?.chat?.enabled, rate: a.channels?.chat?.rate ?? 0 },
  audio: { enabled: !!a.channels?.audio?.enabled, rate: a.channels?.audio?.rate ?? 0 },
  video: { enabled: !!a.channels?.video?.enabled, rate: a.channels?.video?.rate ?? 0 },
});

export const payoutView = (p = {}) => ({
  method: p.method ?? "bank",
  accountName: p.accountName ?? "",
  bankName: p.bankName ?? "",
  accountNoLast4: p.accountNoLast4 ?? "",
  ifsc: p.ifsc ?? "",
  upiId: p.upiId ?? "",
});

const statsView = (a) => ({ ratingAvg: Math.round((a.stats?.ratingAvg ?? 0) * 10) / 10, ratingCount: a.stats?.ratingCount ?? 0, sessions: a.stats?.sessions ?? 0, minutes: a.stats?.minutes ?? 0 });

/** Full record for the admin editor. */
export const adminAstrologer = (a) => ({
  ...astroMe(a),
  presence: { ...presenceView(a), lastSeenAt: iso(a.presence?.lastSeenAt) ?? "" },
  status: a.status,
  featured: !!a.featured,
  sortOrder: a.sortOrder ?? 0,
  pan: a.pan || "",
  lastLoginAt: iso(a.lastLoginAt),
  createdAt: iso(a.createdAt),
});

/* ───────── sessions ───────── */
export const firstName = (n) => String(n ?? "").trim().split(/\s+/)[0] ?? "";

export const intakeView = (i = {}) => ({ name: i.name ?? "", gender: i.gender ?? "", dob: i.dob ?? "", tob: i.tobUnknown ? "" : (i.tob ?? ""), tobUnknown: !!i.tobUnknown, pob: i.pob ?? "", concern: i.concern ?? "" });

export const messageView = (m) => ({
  id: String(m._id),
  clientId: m.clientId || undefined,
  from: m.from,
  type: m.type,
  text: m.text ?? "",
  media: m.media ? privateMediaUrl(m.media) : undefined,
  at: iso(m.createdAt),
  readAt: iso(m.readAt),
});

/** Message as seen by one side: own messages carry a delivery status. */
export const messageFor = (side) => (m) => {
  const v = messageView(m);
  if (m.from === side) v.status = m.readAt ? "read" : "sent";
  return v;
};

export const durationSec = (s) => (s.startedAt ? Math.max(0, Math.round(((s.endedAt ? new Date(s.endedAt) : new Date()) - new Date(s.startedAt)) / 1000)) : 0);

/** Seconds the session can still run: the paid part of the current minute + whole minutes the wallet can pay. */
export function remainingSec(s, balance, now = Date.now()) {
  const u = unitSec();
  const afford = Math.floor(Math.max(0, balance) / s.rate) * u;
  if (!s.startedAt) return afford;
  const paidUntil = new Date(s.startedAt).getTime() + (s.minutesBilled ?? 0) * u * 1000;
  return Math.max(0, Math.round((paidUntil - now) / 1000)) + afford;
}

export const earningOf = (amount, commissionPercent) => Math.floor((Math.max(0, amount) * (100 - commissionPercent)) / 100);

const wasLive = (s) => !!s.startedAt;

export function userSummary(s) {
  const failed = s.status === "failed";
  return {
    durationSec: durationSec(s),
    minutesBilled: s.minutesBilled ?? 0,
    amount: Math.max(0, (s.amountCharged ?? 0) - (s.refunded ?? 0)),
    refunded: (s.refunded ?? 0) > 0,
    endReason: failed ? "failed" : s.endReason === "timeout" || s.endReason === "suspended" ? "admin" : (s.endReason ?? "user_ended"),
  };
}

export function astroSummary(s) {
  const gross = Math.max(0, (s.amountCharged ?? 0) - (s.refunded ?? 0));
  return {
    durationSec: durationSec(s),
    minutesBilled: s.minutesBilled ?? 0,
    gross,
    earning: s.settled ? Math.max(0, (s.astrologerEarning ?? 0) - (s.earningReversed ?? 0)) : earningOf(gross, s.commissionPercent),
    endReason: s.endReason ?? (s.status === "failed" ? "network" : "user_ended"),
    refunded: (s.refunded ?? 0) > 0,
  };
}

const closedAfterStart = (s) => !["requested", "active"].includes(s.status) && (wasLive(s) || s.status === "failed" || s.status === "ended");

/** Devotee room bootstrap / history detail. */
export function userSessionView(s, { astrologer, balance = 0, messages = [], review, graceSec = 90 } = {}) {
  return {
    id: String(s._id),
    code: s.code,
    channel: s.channel,
    status: s.status,
    rate: s.rate,
    astrologer: astrologer
      ? { id: String(astrologer._id), slug: astrologer.slug, name: displayName(astrologer), photo: astrologer.photo || "", skills: astrologer.skills ?? [], gender: astrologer.gender }
      : { id: String(s.astrologer), slug: "", name: "Astrologer", photo: "", skills: [], gender: "Male" },
    intake: intakeView(s.intake),
    requestedAt: iso(s.requestedAt),
    expiresAt: iso(s.expiresAt),
    startedAt: iso(s.startedAt),
    endedAt: iso(s.endedAt),
    minutesBilled: s.minutesBilled ?? 0,
    amount: Math.max(0, (s.amountCharged ?? 0) - (s.refunded ?? 0)),
    remainingSec: s.status === "active" ? remainingSec(s, balance) : 0,
    balance,
    lowBalance: s.status === "active" && !!s.lowBalanceAt,
    peerOnline: !s.gone?.astrologer,
    peerGraceEndsAt: s.status === "active" && s.gone?.astrologer ? iso(new Date(new Date(s.gone.astrologer).getTime() + graceSec * 1000)) : undefined,
    serverNow: Date.now(),
    connected: !!s.startedAt,
    messages: messages.map(messageFor("user")),
    summary: closedAfterStart(s) ? userSummary(s) : undefined,
    review: review ? { rating: review.rating, text: review.text, status: review.status === "Hidden" ? "Pending" : review.status } : undefined,
  };
}

/** Astrologer live room. `userBalance` is used only to compute the remaining time — never sent. */
export function astroSessionView(s, { userBalance = 0, messages = [], repeat = false, graceSec = 90 } = {}) {
  return {
    id: String(s._id),
    code: s.code,
    channel: s.channel,
    status: s.status,
    rate: s.rate,
    commissionPercent: s.commissionPercent,
    userName: s.userName || "Devotee",
    intake: intakeView(s.intake),
    repeat,
    startedAt: iso(s.startedAt),
    endedAt: iso(s.endedAt),
    minutesBilled: s.minutesBilled ?? 0,
    remainingSec: s.status === "active" ? remainingSec(s, userBalance) : 0,
    earningSoFar: earningOf((s.amountCharged ?? 0) - (s.refunded ?? 0), s.commissionPercent),
    lowBalance: s.status === "active" && !!s.lowBalanceAt,
    peerOnline: !s.gone?.user,
    peerGraceEndsAt: s.status === "active" && s.gone?.user ? iso(new Date(new Date(s.gone.user).getTime() + graceSec * 1000)) : undefined,
    serverNow: Date.now(),
    messages: messages.map(messageFor("astrologer")),
    summary: closedAfterStart(s) ? astroSummary(s) : undefined,
  };
}

/** Astrologer history row. */
export const astroSessionItem = (s) => {
  const sum = astroSummary(s);
  return {
    id: String(s._id),
    code: s.code,
    channel: s.channel,
    status: s.status,
    userName: s.userName || "Devotee",
    rate: s.rate,
    requestedAt: iso(s.requestedAt),
    startedAt: iso(s.startedAt),
    endedAt: iso(s.endedAt),
    durationSec: sum.durationSec,
    minutesBilled: sum.minutesBilled,
    gross: sum.gross,
    earning: s.status === "ended" ? sum.earning : 0,
    endReason: s.endReason,
    rating: s.review?.rating,
  };
};

/** Incoming request for the astrologer's modal. */
export const incomingView = (s, { maxMinutes, repeat }) => ({
  sessionId: String(s._id),
  code: s.code,
  channel: s.channel,
  rate: s.rate,
  userName: s.userName || "Devotee",
  intake: intakeView(s.intake),
  maxMinutes,
  requestedAt: iso(s.requestedAt),
  expiresAt: iso(s.expiresAt),
  repeat: !!repeat,
});

/** A devotee's place in a waiting list. */
export const waitView = (w, { astrologer, position, total }) => ({
  id: String(w._id),
  status: w.status,
  channel: w.channel,
  astrologer: astrologer
    ? { id: String(astrologer._id), slug: astrologer.slug, name: displayName(astrologer), photo: astrologer.photo || "", skills: astrologer.skills ?? [], gender: astrologer.gender, rate: astrologer.channels?.[w.channel]?.rate ?? 0 }
    : { id: String(w.astrologer), slug: "", name: "Astrologer", photo: "", skills: [], gender: "Male", rate: 0 },
  position,
  total,
  joinedAt: iso(w.createdAt),
  etaAt: iso(w.etaAt),
  serverNow: Date.now(),
});

/** Waiting list row for the astrologer (first name only). */
export const queueItem = (w, position) => ({ id: String(w._id), position, userName: w.userName || "Devotee", channel: w.channel, joinedAt: iso(w.createdAt), etaAt: iso(w.etaAt), away: !!w.goneAt });

/** Admin table row (populated user + astrologer). */
export const adminSessionRow = (s) => ({
  id: String(s._id),
  code: s.code,
  user: { id: String(s.user?._id ?? s.user), name: s.user?.name || s.intake?.name || "Devotee", phone: s.user?.phone ?? "" },
  astrologer: { id: String(s.astrologer?._id ?? s.astrologer), name: displayName(s.astrologer) || "Astrologer", photo: s.astrologer?.photo ?? "" },
  channel: s.channel,
  status: s.status,
  rate: s.rate,
  commissionPercent: s.commissionPercent,
  intake: intakeView(s.intake),
  requestedAt: iso(s.requestedAt),
  startedAt: iso(s.startedAt),
  endedAt: iso(s.endedAt),
  endedBy: s.endedBy,
  endReason: s.endReason,
  durationSec: durationSec(s),
  minutesBilled: s.minutesBilled ?? 0,
  amountCharged: s.amountCharged ?? 0,
  refunded: s.refunded ?? 0,
  astrologerEarning: Math.max(0, (s.astrologerEarning ?? 0) - (s.earningReversed ?? 0)),
  platformEarning: s.platformEarning ?? 0,
  rating: s.review?.rating,
});

/* ───────── ledger ───────── */
const USER_REASON = { recharge: "recharge", bonus: "bonus", consult_charge: "consultation", consult_refund: "refund", admin_adjust: "adjustment" };

/** Devotee wallet history (simplified reasons). */
export const userTxnView = (t) => ({
  id: String(t._id),
  type: t.type,
  reason: USER_REASON[t.reason] ?? "adjustment",
  amount: t.amount,
  balanceAfter: t.balanceAfter,
  at: iso(t.createdAt),
  note: t.note ?? "",
  sessionId: t.session ? String(t.session) : undefined,
});

/**
 * Devotee wallet history row from the grouped ledger (`/wallet/txns`): all per-minute charges of one
 * consultation arrive as one row `{ first, last, amount, count }`; other entries have count 1.
 * `sessions` / `astrologers` are lookup maps by id; `consult` says with whom and how it was charged.
 */
export function userTxnGroupView(g, sessions, astrologers) {
  const last = g.last;
  const s = last.session ? sessions.get(String(last.session)) : undefined;
  const a = s ? astrologers.get(String(s.astrologer)) : undefined;
  const charge = last.reason === "consult_charge";
  return {
    ...userTxnView(last),
    id: charge && s ? `cs_${String(s._id)}` : String(last._id),
    amount: g.amount,
    at: iso(last.createdAt),
    firstAt: iso(g.first.createdAt),
    minutes: charge ? g.count : undefined,
    consult: s
      ? { code: s.code, channel: s.channel, rate: s.rate, astrologer: { name: displayName(a) || "Astrologer", slug: a?.slug ?? "" } }
      : undefined,
  };
}

export const txnView = (t) => ({ id: String(t._id), type: t.type, reason: t.reason, amount: t.amount, balanceAfter: t.balanceAfter, at: iso(t.createdAt), note: t.note ?? "", ref: t.session ? String(t.session) : t.payout ? String(t.payout) : t.recharge ? String(t.recharge) : undefined });
