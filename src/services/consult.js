/**
 * Consultation engine (ASTROLOGER_CONSULT_PROMPT.md §2, §6). The server is the only authority on
 * status, time and money; clients only display what is emitted from here.
 *
 *   requested ──accept──▶ active ──(chat: at once · calls: both joined)──▶ billing … ──▶ ended
 *       │                    └── call never connected ──▶ failed (no charge)
 *       └── reject / cancel / ring timeout ──▶ rejected / cancelled / missed (no charge)
 *
 * Rules that keep it from breaking:
 *  - every transition is a conditional update on the current status (double clicks, two devices and
 *    the background job can race safely; the loser just sees "already done");
 *  - each billed minute is one transaction: session.minutesBilled n-1 → n AND the wallet debit with
 *    key session:<id>:min:<n> — a minute can never be charged twice or charged without being counted;
 *  - settlement (refund, earning, stats) runs once, guarded by `settled`, and is retried by the job;
 *  - in-process timers make it punctual, the job (consultJobs.js) makes it restart-safe.
 */
import { env } from "../config/env.js";
import { Astrologer, AstrologerReview, ChatMessage, ConsultSession, ConsultWait, nextCode } from "../models/index.js";
import { emit, room } from "../realtime/hub.js";
import { ApiError } from "../utils/ApiError.js";
import { logger } from "../utils/logger.js";
import { channelFor } from "./agora.js";
import { notifyAstro } from "./astroNotify.js";
import { queueChanged, serveQueue } from "./consultQueue.js";
import { getConsultSettings } from "./consultSettings.js";
import * as V from "./consultViews.js";
import { notifyUser } from "./notify.js";
import { applyEntry, InsufficientBalance, move, userBalance, withTx } from "./wallet.js";

const minuteMs = () => env.consultMinuteMs;
const unitSec = () => env.consultMinuteMs / 1000;
const sid = (id) => String(id);

/* ───────── timers (punctuality only; the job is the safety net) ───────── */
const timers = new Map();

function schedule(id, at, fn) {
  clearTimer(id);
  const t = setTimeout(
    () => {
      timers.delete(sid(id));
      fn().catch((err) => logger.error({ err, sessionId: sid(id) }, "Consultation timer failed"));
    },
    Math.min(Math.max(0, at - Date.now()), 2 ** 31 - 1),
  );
  t.unref?.();
  timers.set(sid(id), t);
}

function clearTimer(id) {
  const t = timers.get(sid(id));
  if (t) clearTimeout(t);
  timers.delete(sid(id));
}

export const hasTimer = (id) => timers.has(sid(id));
export function clearAllTimers() {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}

/* ───────── presence ───────── */
export async function broadcastPresence(astrologerId) {
  const a = await Astrologer.findById(astrologerId, { presence: 1, status: 1, deletedAt: 1 }).lean();
  if (a) emit(room.presence, "presence:update", { astrologerId: sid(a._id), presence: V.presenceView(a) });
}

/**
 * Sets `presence.busy` (live session) and `presence.ringing` (request not answered yet) from the
 * astrologer's open session, so the flags can never drift from the sessions themselves.
 */
export async function syncBusy(astrologerId) {
  const open = await ConsultSession.findOne({ astrologer: astrologerId, open: true }, { status: 1 }).lean();
  await Astrologer.updateOne({ _id: astrologerId }, { $set: { "presence.busy": open?.status === "active", "presence.ringing": open?.status === "requested" } });
  broadcastPresence(astrologerId).catch(() => {});
}

/* ───────── chat system messages ───────── */
export async function systemMessage(s, text) {
  if (s.channel !== "chat") return;
  try {
    const m = await ChatMessage.create({ session: s._id, from: "system", type: "system", text });
    const view = V.messageView(m);
    emit(room.user(s.user), "chat:message", { sessionId: sid(s._id), message: view });
    emit(room.astro(s.astrologer), "chat:message", { sessionId: sid(s._id), message: view });
  } catch (err) {
    logger.warn({ err: err.message, sessionId: sid(s._id) }, "System message failed");
  }
}

const minutesText = (sec) => {
  const m = Math.max(1, Math.round(sec / unitSec()));
  return `${m} minute${m === 1 ? "" : "s"}`;
};

/* ═════════ 1. Request ═════════ */

/** Devotee asks for a consultation. Returns the created session document. */
export async function requestConsult({ user, astrologerId, channel, intake }) {
  const cfg = await getConsultSettings();
  if (!cfg.consultationsEnabled) throw ApiError.unavailable("Consultations are paused right now. Please try again later.", { code: "CONSULT_DISABLED" });

  const a = await Astrologer.findOne({ _id: astrologerId, deletedAt: null }).lean();
  if (!a || a.status !== "Active") throw ApiError.notFound("Astrologer not found");
  const name = V.displayName(a);
  const ch = a.channels?.[channel];
  if (!ch?.enabled || !(ch.rate > 0)) throw ApiError.badRequest("This astrologer does not offer this type of consultation", { code: "CHANNEL_OFF" });
  const p = V.presenceView(a);
  if (!p.online || !p[channel]) throw ApiError.conflict(`${name} is offline right now. Please choose another astrologer.`, { code: "ASTROLOGER_OFFLINE" });
  const canWait = !!cfg.waitlistEnabled;
  // devotees already in the waiting list go first: nobody can skip the line while it is being served
  // (devotees whose site is closed keep their place but do not block a free astrologer)
  if (p.busy || (await ConsultWait.exists({ astrologer: a._id, $or: [{ status: "called" }, { status: "waiting", goneAt: null }] })))
    throw ApiError.conflict(canWait ? `${name} is in another consultation. You can join the waiting list.` : `${name} is in another consultation. Please try again in a few minutes.`, { code: "ASTROLOGER_BUSY", details: { canWait, waitMin: p.waitMin } });
  const mine = await ConsultWait.findOne({ user: user._id, open: true }, { astrologer: 1 }).lean();
  if (mine) throw ApiError.conflict("You are in a waiting list. Leave it first to start another consultation.", { code: "IN_WAITLIST" });

  return createRequest({ a, userId: user._id, userName: V.firstName(user.name || intake.name), channel, intake, cfg });
}

/**
 * Creates the ringing request and alerts the astrologer. Used for direct requests and for the next
 * devotee of a waiting list. Throws LOW_BALANCE / SESSION_OPEN / ASTROLOGER_BUSY.
 */
export async function createRequest({ a, userId, userName, channel, intake, cfg }) {
  const name = V.displayName(a);
  const rate = a.channels[channel].rate;
  const balance = await userBalance(userId);
  const need = rate * cfg.minMinutesToStart;
  if (balance < need)
    throw new ApiError(409, `You need at least ₹${need} (${cfg.minMinutesToStart} min) in your wallet to start`, { code: "LOW_BALANCE", details: { need, balance, shortBy: need - balance, rate } });

  const now = Date.now();
  const doc = new ConsultSession({
    code: await nextCode("CS"),
    user: userId,
    astrologer: a._id,
    channel,
    status: "requested",
    open: true,
    rate,
    commissionPercent: a.commissionPercent ?? cfg.defaultCommissionPercent,
    intake,
    userName: userName || "Devotee",
    requestedAt: new Date(now),
    expiresAt: new Date(now + cfg.ringTimeoutSec * 1000),
  });
  if (channel !== "chat") doc.agoraChannel = channelFor(doc._id);
  try {
    await doc.save();
  } catch (err) {
    if (err?.code === 11000 && err.keyPattern?.user) throw ApiError.conflict("You already have a consultation in progress", { code: "SESSION_OPEN" });
    if (err?.code === 11000 && err.keyPattern?.astrologer) throw ApiError.conflict(`${name} is taking another request. Please try again in a minute.`, { code: "ASTROLOGER_BUSY", details: { canWait: !!cfg.waitlistEnabled } });
    throw err;
  }

  schedule(doc._id, doc.expiresAt.getTime(), () => closeSession(doc._id, { requestedStatus: "missed", endReason: "timeout", endedBy: "system", where: { status: "requested" } }));
  await syncBusy(a._id); // everyone now sees the astrologer as busy while it rings
  queueChanged(a._id);
  const repeat = !!(await ConsultSession.exists({ user: userId, astrologer: a._id, status: "ended" }));
  emit(room.astro(a._id), "consult:incoming", V.incomingView(doc, { maxMinutes: Math.floor(balance / rate), repeat }));
  return doc;
}

/* ═════════ 2. Accept ═════════ */

export async function acceptConsult(astrologerId, id) {
  const now = new Date();
  const s = await ConsultSession.findOneAndUpdate({ _id: id, astrologer: astrologerId, status: "requested", expiresAt: { $gt: now } }, { $set: { status: "active", acceptedAt: now } }, { new: true });
  if (!s) {
    const x = await ConsultSession.findOne({ _id: id, astrologer: astrologerId }, { status: 1, expiresAt: 1 }).lean();
    if (!x) throw ApiError.notFound("Request not found");
    if (x.status === "requested") await closeSession(id, { requestedStatus: "missed", endReason: "timeout", endedBy: "system", where: { status: "requested" } });
    throw ApiError.conflict(x.status === "cancelled" ? "The devotee cancelled this request" : "This request is no longer available", { code: "REQUEST_GONE" });
  }
  clearTimer(id);
  await syncBusy(astrologerId);
  queueChanged(astrologerId);
  emit(room.user(s.user), "consult:accepted", { sessionId: sid(s._id) });
  emit(room.astro(astrologerId), "consult:accepted", { sessionId: sid(s._id) }); // closes the modal on the astrologer's other devices

  if (s.channel === "chat") {
    await startBilling(s._id);
  } else {
    const cfg = await getConsultSettings();
    schedule(s._id, now.getTime() + cfg.callConnectTimeoutSec * 1000, () => checkConnect(s._id));
  }
  return ConsultSession.findById(s._id).lean();
}

/** Calls: give up if both sides did not join in time (no charge). */
async function checkConnect(id) {
  const cfg = await getConsultSettings();
  const s = await ConsultSession.findById(id, { status: 1, startedAt: 1, acceptedAt: 1 }).lean();
  if (!s || s.status !== "active" || s.startedAt) return;
  if (Date.now() - new Date(s.acceptedAt).getTime() >= cfg.callConnectTimeoutSec * 1000 - 50) await closeSession(id, { endReason: "timeout", endedBy: "system", endNote: "Call did not connect", where: { status: "active", startedAt: null } });
  else schedule(id, new Date(s.acceptedAt).getTime() + cfg.callConnectTimeoutSec * 1000, () => checkConnect(id));
}

/** Audio/video: a side reports it joined the Agora channel. Billing starts when both have. */
export async function callJoined(side, partyId, id) {
  const partyField = side === "user" ? "user" : "astrologer";
  const field = `joined.${side}`;
  let s = await ConsultSession.findOneAndUpdate({ _id: id, [partyField]: partyId, status: "active", channel: { $ne: "chat" }, [field]: null }, { $set: { [field]: new Date() } }, { new: true }).lean();
  if (!s) s = await ConsultSession.findOne({ _id: id, [partyField]: partyId }).lean();
  if (!s || s.status !== "active" || s.channel === "chat") return null;
  if (s.joined?.user && s.joined?.astrologer && !s.startedAt) await startBilling(s._id);
  return s;
}

/* ═════════ 3. Billing ═════════ */

async function startBilling(id) {
  const s = await ConsultSession.findOneAndUpdate({ _id: id, status: "active", startedAt: null }, { $set: { startedAt: new Date() } }, { new: true }).lean();
  if (!s) return;
  clearTimer(id);
  await chargeDue(id); // minute 1 is charged at the start
  const fresh = await ConsultSession.findById(id).lean();
  if (fresh?.status !== "active") return; // could not pay minute 1
  const balance = await userBalance(fresh.user);
  const remaining = V.remainingSec(fresh, balance);
  const payload = { sessionId: sid(id), startedAt: fresh.startedAt.toISOString(), remainingSec: remaining };
  emit(room.user(fresh.user), "session:started", { ...payload, rate: fresh.rate, maxMinutes: Math.floor(remaining / unitSec()) });
  emit(room.astro(fresh.astrologer), "session:started", { ...payload, rate: fresh.rate, maxMinutes: Math.floor(remaining / unitSec()) });
  queueChanged(fresh.astrologer);
  await systemMessage(fresh, "Consultation started");
}

/**
 * Charges every minute that is due (normally one) and schedules the next.
 * Safe to call from timers, the job and several places at once.
 */
export async function chargeDue(id) {
  for (let guard = 0; guard < 500; guard++) {
    const s = await ConsultSession.findById(id).lean();
    if (!s || s.status !== "active" || !s.startedAt) return;
    const billed = s.minutesBilled ?? 0;
    const n = billed + 1;
    const dueAt = new Date(s.startedAt).getTime() + billed * minuteMs();
    if (dueAt > Date.now()) {
      schedule(id, dueAt, () => chargeDue(id));
      return;
    }

    let r;
    try {
      r = await withTx(async (tx) => {
        const u = await ConsultSession.findOneAndUpdate({ _id: id, status: "active", minutesBilled: billed }, { $set: { minutesBilled: n }, $inc: { amountCharged: s.rate } }, { new: true, session: tx, lean: true });
        if (!u) return null; // ended or billed by someone else meanwhile
        const e = await applyEntry(tx, { ownerType: "User", owner: s.user, type: "debit", reason: "consult_charge", amount: s.rate, key: `session:${sid(id)}:min:${n}`, session: s._id, note: `${s.code} · minute ${n}` });
        return { s: u, balance: e.balance };
      });
    } catch (err) {
      if (err instanceof InsufficientBalance) {
        await closeSession(id, { endReason: "low_balance", endedBy: "system" });
        return;
      }
      throw err;
    }
    if (r) await afterCharge(r.s, r.balance);
  }
  logger.error({ sessionId: sid(id) }, "chargeDue loop guard hit");
}

async function afterCharge(s, balance) {
  const cfg = await getConsultSettings();
  const remaining = V.remainingSec(s, balance);
  const id = sid(s._id);
  const amount = (s.amountCharged ?? 0) - (s.refunded ?? 0);
  emit(room.user(s.user), "session:tick", { sessionId: id, elapsedSec: V.durationSec(s), minutesBilled: s.minutesBilled, amount, remainingSec: remaining, balance });
  emit(room.user(s.user), "wallet:updated", { balance });
  emit(room.astro(s.astrologer), "session:tick", { sessionId: id, elapsedSec: V.durationSec(s), minutesBilled: s.minutesBilled, remainingSec: remaining, earningSoFar: V.earningOf(amount, s.commissionPercent) });
  queueChanged(s.astrologer); // wait estimates move with every minute

  if (remaining <= cfg.lowBalanceWarnMinutes * unitSec() && !s.lowBalanceAt) {
    const marked = await ConsultSession.updateOne({ _id: s._id, lowBalanceAt: null }, { $set: { lowBalanceAt: new Date() } });
    if (marked.modifiedCount) {
      emit(room.user(s.user), "session:low_balance", { sessionId: id, remainingSec: remaining });
      emit(room.astro(s.astrologer), "session:low_balance", { sessionId: id, remainingSec: remaining });
      await systemMessage(s, `About ${minutesText(remaining)} left — the devotee can recharge to continue`);
    }
  }
}

/** Called after any credit to a devotee wallet: tells the room and extends a live session. */
export async function onWalletCredited(userId, balance) {
  emit(room.user(userId), "wallet:updated", { balance });
  // a waiting devotee's longer budget pushes back the estimates of those behind them
  const w = await ConsultWait.findOne({ user: userId, open: true }, { astrologer: 1 }).lean();
  if (w) queueChanged(w.astrologer);
  const s = await ConsultSession.findOne({ user: userId, status: "active", startedAt: { $ne: null } }).lean();
  if (!s) return;
  const cfg = await getConsultSettings();
  const remaining = V.remainingSec(s, balance);
  if (s.lowBalanceAt && remaining > cfg.lowBalanceWarnMinutes * unitSec()) await ConsultSession.updateOne({ _id: s._id }, { $unset: { lowBalanceAt: 1 } });
  emit(room.user(s.user), "session:extended", { sessionId: sid(s._id), remainingSec: remaining, balance });
  emit(room.astro(s.astrologer), "session:extended", { sessionId: sid(s._id), remainingSec: remaining });
  queueChanged(s.astrologer);
  await systemMessage(s, `Wallet recharged · ${minutesText(remaining)} available`);
}

/* ═════════ 4. Ending ═════════ */

/**
 * Closes a session from whatever open state it is in (idempotent; returns null if already closed).
 *  active + started → ended · active, not started → failed · requested → `requestedStatus`.
 */
export async function closeSession(id, { endReason, endedBy, endNote, requestedStatus = "cancelled", at, where = {} } = {}) {
  const base = { endedAt: at ?? new Date(), endedBy, ...(endReason ? { endReason } : {}), ...(endNote ? { endNote: String(endNote).slice(0, 300) } : {}) };
  const attempts = [
    [{ status: "active", startedAt: { $ne: null } }, "ended", "active"],
    [{ status: "active", startedAt: null }, "failed", "active"],
    [{ status: "requested" }, requestedStatus, "requested"],
  ];
  for (const [filter, status, prev] of attempts) {
    const s = await ConsultSession.findOneAndUpdate({ $and: [{ _id: id }, filter, where] }, { $set: { ...base, status }, $unset: { open: 1 } }, { new: true }).lean();
    if (s) {
      clearTimer(id);
      await afterClose(s, prev).catch((err) => logger.error({ err, sessionId: sid(id) }, "After-close processing failed"));
      return s;
    }
  }
  return null;
}

async function afterClose(s, prev) {
  await syncBusy(s.astrologer);
  // the astrologer is free: ring the next devotee in the waiting list (if any)
  serveQueue(s.astrologer).catch((err) => logger.error({ err, astrologerId: sid(s.astrologer) }, "Waiting list step failed"));
  let final = s;
  if (s.status === "ended") {
    try {
      final = (await settle(s._id)) ?? s;
    } catch (err) {
      logger.error({ err, sessionId: sid(s._id) }, "Settlement failed — the job will retry");
    }
  }
  const id = sid(s._id);
  const u = room.user(s.user);
  const a = room.astro(s.astrologer);

  if (prev === "requested") {
    if (final.status === "missed") {
      emit(u, "consult:missed", { sessionId: id });
      emit(a, "consult:cancelled", { sessionId: id, reason: "missed" });
      notifyAstro(s.astrologer, { kind: "session", title: "Missed request", body: `You missed a ${s.channel} request from ${s.userName}.`, link: "/sessions" });
    } else if (final.status === "rejected") {
      emit(u, "consult:rejected", { sessionId: id });
      emit(a, "consult:cancelled", { sessionId: id, reason: "cancelled" });
    } else {
      emit(u, "consult:cancelled", { sessionId: id });
      emit(a, "consult:cancelled", { sessionId: id, reason: "cancelled" });
    }
    return;
  }

  emit(u, "session:ended", { sessionId: id, reason: final.endReason, endedBy: final.endedBy, summary: V.userSummary(final) });
  emit(a, "session:ended", { sessionId: id, reason: final.endReason, endedBy: final.endedBy, summary: V.astroSummary(final) });
  if (final.status === "ended") {
    const sum = V.userSummary(final);
    const body = sum.refunded && sum.amount === 0 ? `${final.code}: the astrologer left early, so the full amount was refunded to your wallet.` : `${final.code}: ${final.minutesBilled} min · ₹${sum.amount} paid from your wallet.`;
    notifyUser(final.user, { title: "Consultation completed", body, kind: "consult", link: "/account/consultations" });
  }
}

/**
 * Money and stats after an ended session. Runs once (guarded by `settled`); every wallet move has
 * its own idempotency key, so a crash half-way is completed by the next run without double paying.
 */
export async function settle(id) {
  const s = await ConsultSession.findById(id).lean();
  if (!s || s.status !== "ended" || s.settled) return s;
  const cfg = await getConsultSettings();
  const charged = s.amountCharged ?? 0;
  let refunded = s.refunded ?? 0;

  // the astrologer ended or dropped within the first minute → devotee gets everything back
  const liveMs = s.startedAt ? new Date(s.endedAt) - new Date(s.startedAt) : 0;
  const astroDropped = s.endReason === "network" && !!s.gone?.astrologer && (!s.gone?.user || new Date(s.gone.astrologer) <= new Date(s.gone.user));
  const astroFault = s.endedBy === "astrologer" || s.endReason === "suspended" || astroDropped;
  if (astroFault && charged > refunded && liveMs < cfg.astrologerEarlyDropRefundSec * 1000) {
    const amt = charged - refunded;
    const r = await move({ ownerType: "User", owner: s.user, type: "credit", reason: "consult_refund", amount: amt, key: `session:${sid(id)}:refund:early`, session: s._id, note: `${s.code} · astrologer left early — full refund` });
    refunded = charged;
    onWalletCredited(s.user, r.balance).catch(() => {});
  }

  const net = charged - refunded;
  const earning = V.earningOf(net, s.commissionPercent);
  if (earning > 0)
    await move({ ownerType: "Astrologer", owner: s.astrologer, type: "credit", reason: "earning", amount: earning, key: `session:${sid(id)}:earning`, session: s._id, note: `${s.code} · ${s.minutesBilled} min ${s.channel}`, inc: { "earnings.lifetime": earning } });

  return withTx(async (tx) => {
    const u = await ConsultSession.findOneAndUpdate({ _id: id, status: "ended", settled: false }, { $set: { settled: true, refunded, astrologerEarning: earning, platformEarning: net - earning } }, { new: true, session: tx, lean: true });
    if (!u) return ConsultSession.findById(id).session(tx).lean();
    await Astrologer.updateOne({ _id: s.astrologer }, { $inc: { "stats.sessions": 1, "stats.minutes": s.minutesBilled ?? 0 } }, { session: tx });
    return u;
  });
}

/* ═════════ 5. Connection tracking (network drops) ═════════ */

const other = (side, s) => (side === "user" ? room.astro(s.astrologer) : room.user(s.user));

/** A party lost its last socket: start the disconnect grace for its active session. */
export async function markGone(side, partyId) {
  const s = await ConsultSession.findOneAndUpdate({ [side === "user" ? "user" : "astrologer"]: partyId, status: "active", [`gone.${side}`]: null }, { $set: { [`gone.${side}`]: new Date() } }, { new: true }).lean();
  if (!s) return;
  const cfg = await getConsultSettings();
  emit(other(side, s), "peer:status", { sessionId: sid(s._id), who: side, online: false, graceEndsAt: new Date(new Date(s.gone[side]).getTime() + cfg.disconnectGraceSec * 1000).toISOString() });
}

/** A party is connected again. */
export async function markBack(side, partyId) {
  const s = await ConsultSession.findOneAndUpdate({ [side === "user" ? "user" : "astrologer"]: partyId, status: "active", [`gone.${side}`]: { $ne: null } }, { $unset: { [`gone.${side}`]: 1 } }, { new: true }).lean();
  if (s) emit(other(side, s), "peer:status", { sessionId: sid(s._id), who: side, online: true });
}

/* ═════════ 6. Admin actions ═════════ */

/** Full or partial refund of an ended consultation to the devotee's wallet, reversing the astrologer's share. */
export async function refundSession(id, { amount, reason, by }) {
  const s = await ConsultSession.findById(id).lean();
  if (!s) throw ApiError.notFound("Consultation not found");
  if (s.status !== "ended") throw ApiError.badRequest("Only completed consultations can be refunded");
  if (!s.settled) throw ApiError.conflict("This consultation is still being settled. Try again in a minute.");
  const refundable = (s.amountCharged ?? 0) - (s.refunded ?? 0);
  if (refundable <= 0) throw ApiError.badRequest("This consultation has already been refunded in full");
  const amt = amount ?? refundable;
  if (!Number.isInteger(amt) || amt < 1 || amt > refundable) throw ApiError.badRequest(`Refund must be between ₹1 and ₹${refundable}`);

  const res = await withTx(async (tx) => {
    const u = await ConsultSession.findOneAndUpdate({ _id: id, settled: true, refunded: s.refunded ?? 0 }, { $inc: { refunded: amt } }, { new: true, session: tx, lean: true });
    if (!u) throw ApiError.conflict("This consultation was just refunded. Refresh and check before trying again.");
    const credit = await applyEntry(tx, { ownerType: "User", owner: s.user, type: "credit", reason: "consult_refund", amount: amt, key: `session:${sid(id)}:refund:${u.refunded}`, session: s._id, note: `${s.code} · ${reason}`, by });
    const owed = Math.max(0, (u.astrologerEarning ?? 0) - (u.earningReversed ?? 0));
    const a = await Astrologer.findById(s.astrologer, { "earnings.available": 1 }).session(tx).lean();
    const reversal = Math.min(V.earningOf(amt, s.commissionPercent), owed, a?.earnings?.available ?? 0);
    if (reversal > 0)
      await applyEntry(tx, { ownerType: "Astrologer", owner: s.astrologer, type: "debit", reason: "earning_reversal", amount: reversal, key: `session:${sid(id)}:reversal:${u.refunded}`, session: s._id, note: `${s.code} · refunded to devotee`, by, inc: { "earnings.lifetime": -reversal } });
    await ConsultSession.updateOne({ _id: id }, { $inc: { earningReversed: reversal, platformEarning: -(amt - reversal) } }, { session: tx });
    return { balance: credit.balance, reversal };
  });

  onWalletCredited(s.user, res.balance).catch(() => {});
  notifyUser(s.user, { title: "Consultation refund", body: `₹${amt} for ${s.code} was added back to your wallet.`, kind: "wallet", link: "/wallet" });
  if (res.reversal > 0) notifyAstro(s.astrologer, { kind: "session", title: "Earning adjusted", body: `₹${res.reversal} was reversed for ${s.code} after a refund to the devotee.`, link: "/earnings" });
  return { refunded: amt, reversal: res.reversal };
}

/* ═════════ 7. Reviews ═════════ */

/** Recomputes the public rating from approved reviews. */
export async function recomputeRating(astrologerId) {
  const [r] = await AstrologerReview.aggregate([{ $match: { astrologer: astrologerId, status: "Approved" } }, { $group: { _id: null, avg: { $avg: "$rating" }, n: { $sum: 1 } } }]);
  await Astrologer.updateOne({ _id: astrologerId }, { $set: { "stats.ratingAvg": r ? Math.round(r.avg * 10) / 10 : 0, "stats.ratingCount": r?.n ?? 0 } });
}

/* ═════════ 8. Restart recovery ═════════ */

/**
 * After a restart nobody is connected yet: start the disconnect grace for both sides of every active
 * session, end sessions whose paid time ran out long ago (no charge for the downtime), and give
 * online astrologers a grace period to reconnect.
 */
export async function recoverOnBoot() {
  const cfg = await getConsultSettings();
  const now = new Date();
  const active = await ConsultSession.find({ status: "active" }).lean();
  for (const s of active) {
    try {
      if (s.startedAt) {
        const paidUntil = new Date(new Date(s.startedAt).getTime() + (s.minutesBilled ?? 0) * minuteMs());
        if (now - paidUntil > cfg.disconnectGraceSec * 1000) {
          await closeSession(s._id, { endReason: "network", endedBy: "system", endNote: "Server restart", at: paidUntil });
          continue;
        }
      }
      await ConsultSession.updateOne({ _id: s._id, "gone.user": null }, { $set: { "gone.user": now } });
      await ConsultSession.updateOne({ _id: s._id, "gone.astrologer": null }, { $set: { "gone.astrologer": now } });
    } catch (err) {
      logger.error({ err, sessionId: sid(s._id) }, "Boot recovery failed for session");
    }
  }
  await Astrologer.updateMany({ "presence.online": true, "presence.goneAt": null }, { $set: { "presence.goneAt": now } });
  // busy / ringing flags from the sessions themselves
  const open = await ConsultSession.find({ open: true }, { astrologer: 1 }).lean();
  const flagged = await Astrologer.find({ $or: [{ "presence.busy": true }, { "presence.ringing": true }] }, { _id: 1 }).lean();
  for (const id of new Set([...open, ...flagged].map((x) => sid(x.astrologer ?? x._id)))) await syncBusy(id).catch(() => {});
}
