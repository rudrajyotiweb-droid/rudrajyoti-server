/**
 * Ledger for devotee wallets and astrologer earnings.
 *
 * Every balance change is ONE MongoDB transaction that:
 *   1. returns the existing entry if the idempotency `key` was already applied (safe to retry anything),
 *   2. moves the balance with a conditional $inc (a debit can never take a balance below zero),
 *   3. writes the WalletTxn row with the resulting balance.
 * Callers that must change other documents atomically with the money (e.g. billing a minute also
 * updates the session) pass their own transaction session to `applyEntry()`.
 */
import mongoose from "mongoose";
import { transactionsSupported } from "../config/db.js";
import { Astrologer, User, WalletTxn } from "../models/index.js";
import { ApiError } from "../utils/ApiError.js";

const OWNERS = {
  User: { model: () => User, path: "wallet.balance" },
  Astrologer: { model: () => Astrologer, path: "earnings.available" },
};

const getPath = (obj, path) => path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);

export class InsufficientBalance extends ApiError {
  constructor(message = "Your wallet balance is too low") {
    super(409, message, { code: "INSUFFICIENT_BALANCE" });
  }
}

/** Runs `fn(session)` inside a transaction, retrying transient errors (write conflicts, failovers). */
export async function withTx(fn) {
  if (!transactionsSupported()) throw ApiError.unavailable("Wallet is temporarily unavailable. Please try again later.", { code: "WALLET_UNAVAILABLE" });
  const s = await mongoose.startSession();
  try {
    let out;
    await s.withTransaction(
      async () => {
        out = await fn(s);
      },
      { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" },
    );
    return out;
  } finally {
    await s.endSession();
  }
}

/**
 * Applies one ledger entry inside an existing transaction.
 * entry: { ownerType, owner, type, reason, amount, key, note?, by?, session?, recharge?, payout?, inc? }
 *   inc = extra $inc on the owner document (e.g. { "earnings.lifetime": 50 }).
 * Returns { txn, balance, duplicate }.
 */
export async function applyEntry(s, entry) {
  const { ownerType, owner, type, reason, key } = entry;
  const amount = entry.amount;
  const cfg = OWNERS[ownerType];
  if (!cfg) throw new Error(`Unknown wallet owner type ${ownerType}`);
  if (!Number.isInteger(amount) || amount <= 0) throw new Error(`Wallet amount must be a positive whole number (got ${amount})`);
  if (!key) throw new Error("Wallet entry needs an idempotency key");

  const existing = await WalletTxn.findOne({ key }).session(s).lean();
  if (existing) return { txn: existing, balance: existing.balanceAfter, duplicate: true };

  const delta = type === "debit" ? -amount : amount;
  const filter = { _id: owner };
  if (type === "debit") filter[cfg.path] = { $gte: amount };
  const doc = await cfg
    .model()
    .findOneAndUpdate(filter, { $inc: { [cfg.path]: delta, ...(entry.inc ?? {}) } }, { new: true, session: s, projection: { [cfg.path]: 1 }, lean: true });
  if (!doc) {
    if (type === "debit") throw new InsufficientBalance();
    throw ApiError.notFound(`${ownerType === "User" ? "Devotee" : "Astrologer"} not found`);
  }
  const balance = getPath(doc, cfg.path) ?? 0;
  const [txn] = await WalletTxn.create(
    [
      {
        ownerType,
        owner,
        type,
        reason,
        amount,
        balanceAfter: balance,
        session: entry.session,
        recharge: entry.recharge,
        payout: entry.payout,
        note: String(entry.note ?? "").slice(0, 300),
        by: entry.by ?? "system",
        key,
      },
    ],
    { session: s },
  );
  return { txn: txn.toObject(), balance, duplicate: false };
}

/** One entry in its own transaction. Idempotent by `key`. */
export const move = (entry) => withTx((s) => applyEntry(s, entry));

export async function userBalance(userId) {
  const u = await User.findById(userId, { "wallet.balance": 1 }).lean();
  return u?.wallet?.balance ?? 0;
}
