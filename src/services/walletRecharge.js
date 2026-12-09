/**
 * Wallet recharge side effects, called by services/payments.js when a "Wallet" payment is
 * captured or fails. Kept free of payments.js imports (no import cycle).
 *
 * Credit = recharge amount (+ bonus) in ONE transaction with the status change Pending → Paid,
 * keyed recharge:<id> / recharge:<id>:bonus, so duplicate callbacks, verify calls and the
 * reconcile job can never credit twice.
 */
import { transactionsSupported } from "../config/db.js";
import { Payment, WalletRecharge } from "../models/index.js";
import { ApiError } from "../utils/ApiError.js";
import { logger } from "../utils/logger.js";
import { onWalletCredited } from "./consult.js";
import { notifyUser } from "./notify.js";
import { applyEntry, move, withTx } from "./wallet.js";

export async function creditRecharge(payment) {
  const out = await withTx(async (tx) => {
    const r = await WalletRecharge.findOneAndUpdate({ _id: payment.ref, status: { $ne: "Paid" } }, { $set: { status: "Paid", creditedAt: new Date(), payment: payment._id } }, { new: true, session: tx, lean: true });
    if (!r) return null; // already credited
    let e = await applyEntry(tx, { ownerType: "User", owner: r.user, type: "credit", reason: "recharge", amount: r.amount, key: `recharge:${r._id}`, recharge: r._id, note: `Recharge ${r.code} · ${payment.provider === "mock" ? "Test payment" : "PayU"}` });
    if (r.bonus > 0) e = await applyEntry(tx, { ownerType: "User", owner: r.user, type: "credit", reason: "bonus", amount: r.bonus, key: `recharge:${r._id}:bonus`, recharge: r._id, note: `Bonus on ${r.code}` });
    return { r, balance: e.balance };
  });
  if (!out) return;
  notifyUser(out.r.user, { title: "Wallet recharged", body: `₹${out.r.amount + out.r.bonus} was added to your wallet (${out.r.code}).`, kind: "wallet", link: "/wallet" });
  await onWalletCredited(out.r.user, out.balance).catch((err) => logger.warn({ err: err.message }, "Wallet credit follow-up failed"));
}

export async function failRecharge(payment) {
  await WalletRecharge.updateOne({ _id: payment.ref, status: "Pending Payment", payment: payment._id }, { $set: { status: "Failed" } });
}

/**
 * Before a recharge payment is refunded to the bank, take the credited money back out of the wallet.
 * Only full refunds are allowed, and only while the devotee still has the balance.
 * Returns an undo function used when the gateway refund fails.
 */
export async function reverseRechargeForRefund(payment, amount, attemptId) {
  const r = await WalletRecharge.findById(payment.ref).lean();
  if (!r) throw ApiError.notFound("Recharge not found");
  if (r.status !== "Paid") return async () => {}; // never credited → nothing to take back
  if (amount !== payment.amount) throw ApiError.badRequest("Wallet recharges can only be refunded in full");
  const total = r.amount + (r.bonus ?? 0);
  const key = `recharge:${r._id}:refund:${attemptId}`;
  const e = await move({ ownerType: "User", owner: r.user, type: "debit", reason: "admin_adjust", amount: total, key, recharge: r._id, note: `Recharge ${r.code} refunded to the bank` }).catch((err) => {
    if (err?.code === "INSUFFICIENT_BALANCE") throw ApiError.conflict(`The devotee has already used part of this recharge (₹${total} needed in the wallet), so it cannot be refunded to the bank. Adjust the wallet instead.`, { code: "INSUFFICIENT_BALANCE" });
    throw err;
  });
  onWalletCredited(r.user, e.balance).catch(() => {});
  return async () => {
    const back = await move({ ownerType: "User", owner: r.user, type: "credit", reason: "admin_adjust", amount: total, key: `${key}:undo`, recharge: r._id, note: `Bank refund for ${r.code} failed — balance restored` });
    onWalletCredited(r.user, back.balance).catch(() => {});
  };
}

/** Safety net for the reconcile job: captured payments whose recharge was never credited. */
export async function reconcileRecharges() {
  if (!transactionsSupported()) return;
  const stuck = await WalletRecharge.find({ status: { $ne: "Paid" }, updatedAt: { $lte: new Date(Date.now() - 2 * 60_000) }, payment: { $ne: null } }).limit(50).lean();
  for (const r of stuck) {
    const p = await Payment.findOne({ refType: "WalletRecharge", ref: r._id, status: { $in: ["Captured", "Partially refunded"] } });
    if (!p) continue;
    try {
      await creditRecharge(p);
      logger.warn({ code: r.code }, "Recharge credited by the reconcile job");
    } catch (err) {
      logger.error({ err: err.message, code: r.code }, "Recharge reconcile failed");
    }
  }
}

/** PayU reported a pending refund as failed later: put the money back in the wallet (once per refund). */
export async function restoreAfterFailedRefund(payment, refId) {
  const r = await WalletRecharge.findById(payment.ref).lean();
  if (!r || r.status !== "Paid") return;
  const e = await move({ ownerType: "User", owner: r.user, type: "credit", reason: "admin_adjust", amount: r.amount + (r.bonus ?? 0), key: `recharge:${r._id}:refund-failed:${refId}`, recharge: r._id, note: `Bank refund for ${r.code} failed — balance restored` });
  onWalletCredited(r.user, e.balance).catch(() => {});
}
