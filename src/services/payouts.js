/**
 * Astrologer payouts (ASTROLOGER_CONSULT_PROMPT.md §2.7).
 *   request  → earnings.available −amount, pending +amount  (ledger "payout")
 *   approve  → status only
 *   pay      → pending −amount, paidOut +amount (UTR recorded)
 *   reject   → amount returned to available       (ledger "payout_reversal")
 * One payout in progress per astrologer (unique partial index). Every step is a conditional
 * update inside a transaction, so double clicks cannot pay or refund twice.
 */
import { Astrologer, nextCode, Payout } from "../models/index.js";
import { ApiError } from "../utils/ApiError.js";
import { notifyAstro } from "./astroNotify.js";
import { getConsultSettings } from "./consultSettings.js";
import { applyEntry, withTx } from "./wallet.js";

export const methodText = (d = {}) => (d.method === "upi" ? `UPI · ${d.upiId}` : `${d.bankName || "Bank"} ••••${d.accountNoLast4 || "----"}`);

export async function requestPayout(astrologerId, amount) {
  const cfg = await getConsultSettings();
  if (!Number.isInteger(amount) || amount < cfg.minPayout) throw ApiError.badRequest(`Minimum payout is ₹${cfg.minPayout}`);
  const a = await Astrologer.findById(astrologerId).select("+payout.accountNoEnc").lean();
  if (!a) throw ApiError.notFound("Account not found");
  const p = a.payout ?? {};
  const ready = p.method === "upi" ? !!p.upiId : !!(p.accountNoEnc && p.ifsc && p.accountName);
  if (!ready) throw ApiError.badRequest("Your payout details are not set up yet. Please contact Rudra Jyoti to add your bank or UPI details.", { code: "PAYOUT_DETAILS_MISSING" });
  if (amount > (a.earnings?.available ?? 0)) throw ApiError.badRequest(`You can withdraw up to ₹${a.earnings?.available ?? 0}`);

  const code = await nextCode("PO");
  try {
    return await withTx(async (tx) => {
      const [po] = await Payout.create(
        [{ code, astrologer: a._id, amount, open: true, details: { method: p.method, accountName: p.accountName, bankName: p.bankName, accountNoLast4: p.accountNoLast4, ifsc: p.ifsc, upiId: p.upiId }, accountNoEnc: p.accountNoEnc }],
        { session: tx },
      );
      await applyEntry(tx, { ownerType: "Astrologer", owner: a._id, type: "debit", reason: "payout", amount, key: `payout:${po._id}`, payout: po._id, note: `${code} · ${methodText(p)}`, inc: { "earnings.pending": amount } });
      return po.toObject();
    });
  } catch (err) {
    if (err?.code === 11000) throw ApiError.conflict("You already have a payout in progress", { code: "PAYOUT_OPEN" });
    if (err?.code === "INSUFFICIENT_BALANCE") throw ApiError.badRequest("Your available earnings are lower than this amount");
    throw err;
  }
}

export async function approvePayout(id, by) {
  const po = await Payout.findOneAndUpdate({ _id: id, status: "Requested" }, { $set: { status: "Approved", processedBy: by } }, { new: true }).lean();
  if (!po) throw ApiError.conflict("Only requested payouts can be approved");
  notifyAstro(po.astrologer, { kind: "payout", title: "Payout approved", body: `Your payout ${po.code} of ₹${po.amount} is approved and will be transferred soon.`, link: "/earnings" });
  return po;
}

export async function payPayout(id, { utr, paidAt, note }, by) {
  const po = await withTx(async (tx) => {
    const p = await Payout.findOneAndUpdate(
      { _id: id, status: { $in: ["Requested", "Approved"] } },
      { $set: { status: "Paid", utr, paidAt: paidAt ?? new Date(), note, processedBy: by }, $unset: { open: 1 } },
      { new: true, session: tx, lean: true },
    );
    if (!p) throw ApiError.conflict("This payout is already closed");
    await Astrologer.updateOne({ _id: p.astrologer }, { $inc: { "earnings.pending": -p.amount, "earnings.paidOut": p.amount } }, { session: tx });
    return p;
  });
  notifyAstro(po.astrologer, { kind: "payout", title: "Payout sent", body: `₹${po.amount} was transferred for ${po.code}. Reference: ${po.utr}.`, link: "/earnings" });
  return po;
}

export async function rejectPayout(id, reason, by) {
  const po = await withTx(async (tx) => {
    const p = await Payout.findOneAndUpdate({ _id: id, status: { $in: ["Requested", "Approved"] } }, { $set: { status: "Rejected", rejectReason: reason, processedBy: by }, $unset: { open: 1 } }, { new: true, session: tx, lean: true });
    if (!p) throw ApiError.conflict("This payout is already closed");
    await applyEntry(tx, { ownerType: "Astrologer", owner: p.astrologer, type: "credit", reason: "payout_reversal", amount: p.amount, key: `payout:${p._id}:reversal`, payout: p._id, note: `${p.code} rejected · ${reason}`, by, inc: { "earnings.pending": -p.amount } });
    return p;
  });
  notifyAstro(po.astrologer, { kind: "payout", title: "Payout not processed", body: `${po.code} was rejected: ${reason}. ₹${po.amount} is back in your available earnings.`, link: "/earnings" });
  return po;
}
