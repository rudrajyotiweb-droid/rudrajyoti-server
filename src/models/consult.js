/**
 * Astrologer consultation add-on (ASTROLOGER_CONSULT_PROMPT.md §4).
 * Money is whole rupees. Every balance change has exactly one WalletTxn whose unique `key`
 * makes the change idempotent (see services/wallet.js).
 */
import { Schema, model, sub } from "./base.js";

export const CHANNELS = ["chat", "audio", "video"];
export const SESSION_STATUSES = ["requested", "active", "ended", "rejected", "missed", "cancelled", "failed"];
export const OPEN_STATUSES = ["requested", "active"];
export const END_REASONS = ["user_ended", "astrologer_ended", "low_balance", "network", "timeout", "admin", "suspended"];
export const TXN_REASONS = ["recharge", "bonus", "consult_charge", "consult_refund", "earning", "earning_reversal", "payout", "payout_reversal", "admin_adjust"];

const ChannelCfg = sub({ enabled: { type: Boolean, default: false }, rate: { type: Number, default: 0, min: 0, max: 100_000 } });
const int = { validator: Number.isInteger, message: "{PATH} must be a whole number" };

/* ───────── Astrologer ───────── */
const astrologerSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 80 },
    displayName: { type: String, trim: true, maxlength: 80, default: "" },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    photo: { type: String, default: "" },
    gender: { type: String, enum: ["Male", "Female", "Other"], default: "Male" },
    shortBio: { type: String, trim: true, maxlength: 200, default: "" },
    about: { type: String, trim: true, maxlength: 5000, default: "" },
    skills: { type: [String], default: [] },
    languages: { type: [String], default: [] },
    experienceYears: { type: Number, min: 0, max: 80, default: 0 },
    city: { type: String, trim: true, maxlength: 60, default: "" },

    phone: { type: String, required: true, unique: true, match: /^[6-9]\d{9}$/ },
    email: { type: String, trim: true, lowercase: true, maxlength: 120 }, // unique when present (partial index below)
    passwordHash: { type: String, required: true, select: false },
    mustChangePassword: { type: Boolean, default: true },
    tokenVersion: { type: Number, default: 0 },
    failedLogins: { type: Number, default: 0 },
    lockUntil: Date,
    lastLoginAt: Date,

    channels: {
      type: sub({ chat: { type: ChannelCfg, default: () => ({}) }, audio: { type: ChannelCfg, default: () => ({}) }, video: { type: ChannelCfg, default: () => ({}) } }),
      default: () => ({}),
    },
    commissionPercent: { type: Number, min: 0, max: 100, default: 40 },

    // denormalised for the listing; `goneAt` = when the last socket dropped (cleared on reconnect)
    presence: {
      type: sub({
        online: { type: Boolean, default: false },
        chat: { type: Boolean, default: false },
        audio: { type: Boolean, default: false },
        video: { type: Boolean, default: false },
        busy: { type: Boolean, default: false },
        /** a request is ringing (not accepted yet); shown to devotees as busy */
        ringing: { type: Boolean, default: false },
        /** devotees in the waiting list, and when the last of them is expected to start (services/consultQueue.js) */
        waiting: { type: Number, default: 0 },
        freeAt: Date,
        lastSeenAt: Date,
        goneAt: Date,
      }),
      default: () => ({}),
    },
    stats: {
      type: sub({ ratingAvg: { type: Number, default: 0 }, ratingCount: { type: Number, default: 0 }, sessions: { type: Number, default: 0 }, minutes: { type: Number, default: 0 } }),
      default: () => ({}),
    },
    // `available` is the astrologer's ledger balance (services/wallet.js); `pending` = payouts in progress
    earnings: {
      type: sub({
        available: { type: Number, default: 0, min: 0, validate: int },
        lifetime: { type: Number, default: 0 },
        paidOut: { type: Number, default: 0 },
        pending: { type: Number, default: 0 },
      }),
      default: () => ({}),
    },
    payout: {
      type: sub({
        method: { type: String, enum: ["bank", "upi"], default: "bank" },
        accountName: { type: String, trim: true, maxlength: 80, default: "" },
        bankName: { type: String, trim: true, maxlength: 80, default: "" },
        accountNoLast4: { type: String, default: "" },
        accountNoEnc: { type: String, default: "", select: false }, // AES-256-GCM (services/secrets.js)
        ifsc: { type: String, trim: true, uppercase: true, maxlength: 11, default: "" },
        upiId: { type: String, trim: true, maxlength: 80, default: "" },
      }),
      default: () => ({}),
    },
    pan: { type: String, trim: true, uppercase: true, maxlength: 10, default: "" },

    status: { type: String, enum: ["Active", "Suspended"], default: "Active", index: true },
    verified: { type: Boolean, default: false },
    featured: { type: Boolean, default: false },
    sortOrder: { type: Number, default: 0 },
    isDemo: { type: Boolean, default: false },
    deletedAt: Date,
  },
  { timestamps: true },
);
astrologerSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: "string", $gt: "" } } });
astrologerSchema.index({ status: 1, deletedAt: 1, "presence.online": -1, sortOrder: 1 });
export const Astrologer = model("Astrologer", astrologerSchema);

/* ───────── Ledger (devotee wallets AND astrologer earnings) ───────── */
const walletTxnSchema = new Schema(
  {
    ownerType: { type: String, enum: ["User", "Astrologer"], required: true },
    owner: { type: Schema.Types.ObjectId, required: true, refPath: "ownerType" },
    type: { type: String, enum: ["credit", "debit"], required: true },
    reason: { type: String, enum: TXN_REASONS, required: true },
    amount: { type: Number, required: true, min: 1, validate: int },
    balanceAfter: { type: Number, required: true, min: 0 },
    session: { type: Schema.Types.ObjectId, ref: "ConsultSession" },
    recharge: { type: Schema.Types.ObjectId, ref: "WalletRecharge" },
    payout: { type: Schema.Types.ObjectId, ref: "Payout" },
    note: { type: String, maxlength: 300, default: "" },
    by: { type: String, default: "system" }, // "system" | admin id
    key: { type: String, required: true, unique: true }, // idempotency
  },
  { timestamps: true },
);
walletTxnSchema.index({ ownerType: 1, owner: 1, createdAt: -1 });
walletTxnSchema.index({ session: 1 });
export const WalletTxn = model("WalletTxn", walletTxnSchema);

/* ───────── Wallet recharge (paid through PayU like any other order) ───────── */
const walletRechargeSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    customerName: String,
    amount: { type: Number, required: true, min: 1, validate: int },
    bonus: { type: Number, default: 0, min: 0, validate: int },
    gst: { type: Number, default: 0, min: 0, validate: int },
    payable: { type: Number, required: true, min: 1, validate: int },
    status: { type: String, enum: ["Pending Payment", "Paid", "Failed"], default: "Pending Payment", index: true },
    payment: { type: Schema.Types.ObjectId, ref: "Payment" },
    returnTo: { type: String, maxlength: 200, default: "" }, // where the site sends the devotee after paying
    creditedAt: Date,
  },
  { timestamps: true },
);
walletRechargeSchema.index({ createdAt: -1 });
export const WalletRecharge = model("WalletRecharge", walletRechargeSchema);

/* ───────── Consultation session ───────── */
const Intake = sub({
  name: { type: String, trim: true, maxlength: 80, default: "" },
  gender: { type: String, trim: true, maxlength: 10, default: "" },
  dob: { type: String, trim: true, maxlength: 10, default: "" },
  tob: { type: String, trim: true, maxlength: 5, default: "" },
  tobUnknown: { type: Boolean, default: false },
  pob: { type: String, trim: true, maxlength: 120, default: "" },
  concern: { type: String, trim: true, maxlength: 500, default: "" },
  familyMemberId: String,
});
const Sides = sub({ user: Date, astrologer: Date });

const consultSessionSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    astrologer: { type: Schema.Types.ObjectId, ref: "Astrologer", required: true, index: true },
    channel: { type: String, enum: CHANNELS, required: true },
    status: { type: String, enum: SESSION_STATUSES, default: "requested", index: true },
    /** true while requested/active; unset afterwards. Backs the "one open session per side" unique indexes. */
    open: { type: Boolean },
    rate: { type: Number, required: true, min: 1 },
    commissionPercent: { type: Number, required: true, min: 0, max: 100 },
    intake: { type: Intake, default: () => ({}) },
    userName: { type: String, default: "" }, // first name shown to the astrologer

    requestedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true }, // ring timeout
    acceptedAt: Date,
    startedAt: Date, // billing start (chat: accept, calls: both joined)
    endedAt: Date,
    endedBy: { type: String, enum: ["user", "astrologer", "system", "admin"] },
    endReason: { type: String, enum: END_REASONS },
    endNote: { type: String, maxlength: 300 },

    joined: { type: Sides, default: () => ({}) }, // calls: reported Agora join
    gone: { type: Sides, default: () => ({}) }, // when a side lost its last socket (cleared on reconnect)
    lowBalanceAt: Date, // warning sent for the current balance (cleared on recharge)

    minutesBilled: { type: Number, default: 0 },
    amountCharged: { type: Number, default: 0 },
    refunded: { type: Number, default: 0 },
    astrologerEarning: { type: Number, default: 0 },
    earningReversed: { type: Number, default: 0 },
    platformEarning: { type: Number, default: 0 },
    settled: { type: Boolean, default: false }, // settlement finished (re-run by the job when false)
    agoraChannel: String,
    review: { type: Schema.Types.ObjectId, ref: "AstrologerReview" },
  },
  { timestamps: true },
);
consultSessionSchema.index({ user: 1 }, { unique: true, partialFilterExpression: { open: true }, name: "one_open_per_user" });
consultSessionSchema.index({ astrologer: 1 }, { unique: true, partialFilterExpression: { open: true }, name: "one_open_per_astrologer" });
consultSessionSchema.index({ status: 1, settled: 1 });
consultSessionSchema.index({ user: 1, createdAt: -1 });
consultSessionSchema.index({ astrologer: 1, createdAt: -1 });
consultSessionSchema.index({ createdAt: -1 });
export const ConsultSession = model("ConsultSession", consultSessionSchema);

/* ───────── Waiting list (devotees queued for a busy astrologer, first come first served) ───────── */
export const WAIT_END_REASONS = ["left", "offline", "low_balance", "unavailable", "expired", "disconnected", "disabled", "busy_elsewhere"];
const consultWaitSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    astrologer: { type: Schema.Types.ObjectId, ref: "Astrologer", required: true },
    channel: { type: String, enum: CHANNELS, required: true },
    intake: { type: Intake, default: () => ({}) },
    userName: { type: String, default: "" },
    /** waiting → called (a consultation request was created for them) | left | removed */
    status: { type: String, enum: ["waiting", "called", "left", "removed"], default: "waiting" },
    /** true while waiting/called; unset afterwards. Backs "one waiting list per devotee". */
    open: { type: Boolean },
    etaAt: Date, // estimated start of their turn (recomputed on every queue change)
    goneAt: Date, // when the devotee's last socket dropped (cleared on reconnect); skipped while set
    session: { type: Schema.Types.ObjectId, ref: "ConsultSession" },
    endReason: { type: String, enum: WAIT_END_REASONS },
    endedAt: Date,
  },
  { timestamps: true },
);
consultWaitSchema.index({ user: 1 }, { unique: true, partialFilterExpression: { open: true }, name: "one_wait_per_user" });
consultWaitSchema.index({ astrologer: 1, status: 1, createdAt: 1 });
consultWaitSchema.index({ status: 1, goneAt: 1 });
export const ConsultWait = model("ConsultWait", consultWaitSchema);

/* ───────── Chat ───────── */
const chatMessageSchema = new Schema(
  {
    session: { type: Schema.Types.ObjectId, ref: "ConsultSession", required: true },
    from: { type: String, enum: ["user", "astrologer", "system"], required: true },
    type: { type: String, enum: ["text", "image", "system"], required: true },
    text: { type: String, maxlength: 2000, default: "" },
    media: { type: String, maxlength: 300 }, // private media key (signed per viewer)
    clientId: { type: String, maxlength: 64 },
    readAt: Date,
  },
  { timestamps: true },
);
chatMessageSchema.index({ session: 1, createdAt: 1 });
chatMessageSchema.index({ session: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: "string" } } });
export const ChatMessage = model("ChatMessage", chatMessageSchema);

/* ───────── Reviews ───────── */
const astrologerReviewSchema = new Schema(
  {
    session: { type: Schema.Types.ObjectId, ref: "ConsultSession", required: true, unique: true },
    sessionCode: String,
    channel: { type: String, enum: CHANNELS },
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    userName: { type: String, default: "" },
    astrologer: { type: Schema.Types.ObjectId, ref: "Astrologer", required: true, index: true },
    rating: { type: Number, required: true, min: 1, max: 5, validate: int },
    text: { type: String, trim: true, maxlength: 1000, default: "" },
    status: { type: String, enum: ["Pending", "Approved", "Hidden"], default: "Pending", index: true },
    reply: sub({ text: { type: String, maxlength: 1000 }, at: Date }),
    isDemo: { type: Boolean, default: false },
  },
  { timestamps: true },
);
astrologerReviewSchema.index({ astrologer: 1, status: 1, createdAt: -1 });
export const AstrologerReview = model("AstrologerReview", astrologerReviewSchema);

/* ───────── Payouts ───────── */
const payoutSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    astrologer: { type: Schema.Types.ObjectId, ref: "Astrologer", required: true, index: true },
    amount: { type: Number, required: true, min: 1, validate: int },
    details: sub({ method: String, accountName: String, bankName: String, accountNoLast4: String, ifsc: String, upiId: String }),
    accountNoEnc: { type: String, select: false }, // snapshot for the transfer
    status: { type: String, enum: ["Requested", "Approved", "Paid", "Rejected"], default: "Requested", index: true },
    open: { type: Boolean }, // true while Requested/Approved
    utr: { type: String, trim: true, maxlength: 60 },
    paidAt: Date,
    note: { type: String, maxlength: 300 },
    rejectReason: { type: String, maxlength: 300 },
    processedBy: String,
  },
  { timestamps: true },
);
payoutSchema.index({ createdAt: -1 });
// at most one payout in progress per astrologer
payoutSchema.index({ astrologer: 1 }, { unique: true, partialFilterExpression: { open: true }, name: "one_open_payout" });
export const Payout = model("Payout", payoutSchema);

/* ───────── Astrologer in-app notifications ───────── */
const astroNotificationSchema = new Schema(
  {
    astrologer: { type: Schema.Types.ObjectId, ref: "Astrologer", required: true },
    kind: { type: String, enum: ["payout", "review", "session", "system"], default: "system" },
    title: { type: String, required: true, maxlength: 200 },
    body: { type: String, maxlength: 1000, default: "" },
    link: String,
    read: { type: Boolean, default: false },
  },
  { timestamps: true },
);
astroNotificationSchema.index({ astrologer: 1, createdAt: -1 });
astroNotificationSchema.index({ createdAt: 1 }, { expireAfterSeconds: 90 * 86_400 });
export const AstroNotification = model("AstroNotification", astroNotificationSchema);
