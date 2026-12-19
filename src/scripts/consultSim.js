/**
 * `pnpm consult:sim` — end-to-end test of the consultation add-on against a REAL API instance
 * running on a throw-away in-memory MongoDB replica set (your Atlas database is never touched).
 *
 * It drives devotees, astrologers and the admin through REST + Socket.IO and checks the money:
 * recharge → chat → billing per minute → low balance → recharge mid-session → end → settlement →
 * refunds → payouts, plus calls, timeouts, races, network drops, restarts and authorization.
 * A billing "minute" is shortened to 1.5 s (CONSULT_MINUTE_MS, test only).
 */
import assert from "node:assert/strict";
import http from "node:http";
import { MongoMemoryReplSet } from "mongodb-memory-server";

const MINUTE_MS = 1500;
const replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
Object.assign(process.env, {
  NODE_ENV: "test",
  MONGODB_URI: replSet.getUri("rjsim"),
  PAYMENT_PROVIDER: "mock",
  OTP_PROVIDER: "console",
  OTP_DEV_CODE: "123456",
  OTP_LENGTH: "6",
  LOG_LEVEL: process.env.SIM_LOG ?? "fatal",
  CONSULT_MINUTE_MS: String(MINUTE_MS),
  AGORA_APP_ID: "0123456789abcdef0123456789abcdef",
  AGORA_APP_CERTIFICATE: "fedcba9876543210fedcba9876543210",
  JWT_ACCESS_SECRET: "sim-access-secret-0123456789-0123456789-abcdef",
  JWT_REFRESH_SECRET: "sim-refresh-secret-0123456789-0123456789-abcdef",
  JWT_ADMIN_SECRET: "sim-admin-secret-0123456789-0123456789-abcdefg",
  JWT_ASTRO_SECRET: "sim-astro-secret-0123456789-0123456789-abcdefg",
});

const { io: ioc } = await import("socket.io-client");
const bcrypt = (await import("bcryptjs")).default;
const { connectDB, disconnectDB } = await import("../config/db.js");
const { createApp } = await import("../app.js");
const { attachRealtime } = await import("../realtime/index.js");
const { runConsultJobOnce } = await import("../jobs/consult.js");
const { clearAllTimers, recoverOnBoot } = await import("../services/consult.js");
const { DEFAULT_CONSULT, saveConsultSettings } = await import("../services/consultSettings.js");
const M = await import("../models/index.js");

await connectDB();
await Promise.all(Object.values(M).filter((x) => x?.syncIndexes && x.modelName).map((m) => m.syncIndexes()));
const server = http.createServer(createApp());
const io = attachRealtime(server);
await new Promise((r) => server.listen(0, r));
const BASE = `http://127.0.0.1:${server.address().port}`;

/* ───────── helpers ───────── */
let passed = 0;
const failures = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`  \x1b[32m✔\x1b[0m ${name} \x1b[2m(${Date.now() - t0} ms)\x1b[0m`);
  } catch (err) {
    failures.push(name);
    console.log(`  \x1b[31m✘ ${name}\x1b[0m\n    ${err?.stack?.split("\n").slice(0, 4).join("\n    ")}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const units = (n) => sleep(n * MINUTE_MS);

async function api(method, path, { token, body, form } = {}) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${BASE}/api/v1${path}`, { method, headers, body: form ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  const json = await res.json().catch(() => null);
  return { status: res.status, data: json?.data, meta: json?.meta, error: json?.error };
}
const ok = (r, status = 200) => {
  assert.equal(r.status, status, `expected ${status}, got ${r.status}: ${JSON.stringify(r.error)}`);
  return r.data;
};

function connect(token) {
  return new Promise((resolve, reject) => {
    const s = ioc(BASE, { path: "/socket.io", auth: token ? { token } : {}, transports: ["websocket"], reconnection: false, forceNew: true });
    s.events = [];
    s.onAny((ev, p) => s.events.push([ev, p]));
    s.once("connect", () => resolve(s));
    s.once("connect_error", (e) => reject(e));
  });
}
function waitFor(sock, ev, pred = () => true, ms = 10_000) {
  const seen = sock.events.find(([e, p]) => e === ev && pred(p) && !p?.__used);
  if (seen) {
    if (seen[1] && typeof seen[1] === "object") seen[1].__used = true;
    return Promise.resolve(seen[1]);
  }
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      sock.off(ev, h);
      reject(new Error(`timeout waiting for ${ev}`));
    }, ms);
    const h = (p) => {
      if (!pred(p)) return;
      clearTimeout(t);
      sock.off(ev, h);
      if (p && typeof p === "object") p.__used = true;
      resolve(p);
    };
    sock.on(ev, h);
  });
}
const send = (sock, ev, payload) => sock.timeout(5000).emitWithAck(ev, payload);
const forSession = (id) => (p) => p?.sessionId === id;
const acked = (a) => {
  assert.ok(a && !a.error, `socket error: ${JSON.stringify(a?.error)}`);
  return a;
};

async function devotee(phone, name) {
  ok(await api("POST", "/auth/otp/send", { body: { phone } }));
  return ok(await api("POST", "/auth/otp/verify", { body: { phone, code: "123456", name } })).accessToken;
}
const balanceOf = async (token) => ok(await api("GET", "/wallet", { token })).balance;
const sessionDoc = (id) => M.ConsultSession.findById(id).lean();
const astroAvail = async (id) => (await M.Astrologer.findById(id).lean()).earnings;

async function recharge(token, amount) {
  const r = ok(await api("POST", "/wallet/recharge", { token, body: { amount } }), 201);
  ok(await api("POST", "/payments/mock/complete", { token, body: { orderId: r.checkout.orderId, success: true } }));
  return r;
}

const INTAKE = { name: "Riya Sen", gender: "Female", dob: "1994-03-21", tob: "06:45", tobUnknown: false, pob: "Kolkata", concern: "Career" };
async function startChat(token, astroId, channel = "chat") {
  return ok(await api("POST", "/consult", { token, body: { astrologerId: astroId, channel, intake: INTAKE } }), 201);
}

/* ───────── setup ───────── */
console.log("\nConsultation simulator — in-memory MongoDB, 1 billing minute = 1.5 s\n");
const SETTINGS = { ...DEFAULT_CONSULT, minMinutesToStart: 2, ringTimeoutSec: 3, lowBalanceWarnMinutes: 1, disconnectGraceSec: 3, astrologerEarlyDropRefundSec: 2, callConnectTimeoutSec: 3, minPayout: 10 };
await saveConsultSettings(SETTINGS);
await M.Admin.create({ email: "admin@sim.test", name: "Sim Admin", passwordHash: await bcrypt.hash("Admin-Pass-123", 12), role: "super_admin" });
const ADMIN = ok(await api("POST", "/admin/auth/login", { body: { email: "admin@sim.test", password: "Admin-Pass-123" } })).token;

const astroInput = (name, phone, ch) => ({
  name,
  phone,
  email: `${phone}@astro.test`,
  skills: ["Vedic"],
  languages: ["Bengali"],
  experienceYears: 8,
  channels: { chat: { enabled: true, rate: ch[0] }, audio: { enabled: ch[1] > 0, rate: ch[1] }, video: { enabled: ch[2] > 0, rate: ch[2] } },
  commissionPercent: 40,
  verified: true,
});

let A, B, aTok, aSock, U1, U2, U3, u1Sock, u2Sock, u3Sock, mainSession;

await test("admin creates astrologers; temp password shown once; must change it", async () => {
  const ra = ok(await api("POST", "/admin/astrologers", { token: ADMIN, body: astroInput("Pandit Arun Sharma", "9811111111", [10, 20, 30]) }), 201);
  const rb = ok(await api("POST", "/admin/astrologers", { token: ADMIN, body: astroInput("Acharya Bina", "9822222222", [5, 0, 0]) }), 201);
  A = ra.astrologer;
  B = rb.astrologer;
  assert.ok(ra.tempPassword.length >= 10);
  assert.equal(A.slug, "pandit-arun-sharma");
  const raw = await M.Astrologer.findById(A.id).select("+passwordHash").lean();
  assert.ok(raw.passwordHash.startsWith("$2"), "password stored as bcrypt hash");

  const bad = await api("POST", "/astro/auth/login", { body: { identifier: "9811111111", password: "wrong-pass-1" } });
  assert.equal(bad.status, 401);
  const login = ok(await api("POST", "/astro/auth/login", { body: { identifier: "+91 98111 11111", password: ra.tempPassword } }));
  assert.equal(login.me.mustChangePassword, true);
  assert.equal((await api("GET", "/astro/presence", { token: login.token })).error.code, "MUST_CHANGE_PASSWORD");
  const ch = ok(await api("POST", "/astro/auth/change-password", { token: login.token, body: { current: ra.tempPassword, next: "Jyotish2026" } }));
  assert.equal((await api("GET", "/astro/me", { token: login.token })).status, 401, "old token revoked after password change");
  aTok = ch.token;

  const lb = ok(await api("POST", "/astro/auth/login", { body: { identifier: "9822222222@astro.test", password: rb.tempPassword } }));
  B.token = ok(await api("POST", "/astro/auth/change-password", { token: lb.token, body: { current: rb.tempPassword, next: "Bina2026x" } })).token;
});

await test("astrologer goes online over a socket; listing shows presence without contact details", async () => {
  aSock = await connect(aTok);
  const guest = await connect(null);
  const p = ok(await api("POST", "/astro/presence", { token: aTok, body: { online: true, chat: true, audio: true, video: true } }));
  assert.deepEqual(p, { online: true, busy: false, chat: true, audio: true, video: true, waiting: 0 });
  const upd = await waitFor(guest, "presence:update", (x) => x.astrologerId === A.id);
  assert.equal(upd.presence.online, true);
  guest.disconnect();
  const list = await api("GET", "/astrologers?online=true");
  ok(list);
  const card = list.data.find((x) => x.id === A.id);
  assert.deepEqual(card.rates, { chat: 10, audio: 20, video: 30 });
  const prof = ok(await api("GET", `/astrologers/${A.slug}`));
  const json = JSON.stringify(prof);
  for (const secret of ["9811111111", "@astro.test", '"commissionPercent"', '"earnings"', '"payout"', '"pan"', '"phone"', '"email"']) assert.ok(!json.includes(secret), `public profile leaks ${secret}`);
  B.sock = await connect(B.token);
  ok(await api("POST", "/astro/presence", { token: B.token, body: { online: true, chat: true } }));
});

await test("devotees sign in; consult refused when the wallet is short", async () => {
  [U1, U2, U3] = await Promise.all([devotee("9900000001", "Riya Sen"), devotee("9900000002", "Mallory"), devotee("9900000003", "Tapas Roy")]);
  [u1Sock, u2Sock, u3Sock] = await Promise.all([connect(U1), connect(U2), connect(U3)]);
  const r = await api("POST", "/consult", { token: U1, body: { astrologerId: A.id, channel: "chat", intake: INTAKE } });
  assert.equal(r.status, 409);
  assert.equal(r.error.code, "LOW_BALANCE");
  assert.equal(r.error.details.need, 20);
});

await test("recharge via payment credits amount + bonus exactly once (GST on top)", async () => {
  const r = await recharge(U1, 1000);
  assert.deepEqual([r.amount, r.bonus, r.gst, r.payable], [1000, 50, 180, 1180]);
  assert.equal(await balanceOf(U1), 1050);
  const again = await api("POST", "/payments/mock/complete", { token: U1, body: { orderId: r.checkout.orderId, success: true } });
  ok(again);
  const status = ok(await api("GET", `/payments/${r.checkout.orderId}`, { token: U1 }));
  assert.equal(status.wallet.balance, 1050);
  assert.equal(await balanceOf(U1), 1050, "duplicate callback must not credit twice");
  const custom = ok(await api("POST", "/wallet/recharge", { token: U1, body: { amount: 73 } }), 201);
  assert.deepEqual([custom.bonus, custom.gst, custom.payable], [0, 13, 86]);
  ok(await api("POST", "/payments/mock/complete", { token: U1, body: { orderId: custom.checkout.orderId, success: false } }));
  assert.equal(await balanceOf(U1), 1050, "failed payment credits nothing");
  assert.equal((await api("POST", "/wallet/recharge", { token: U1, body: { amount: 10 } })).status, 400);
  assert.equal((await api("POST", "/wallet/recharge", { token: U1, body: { amount: 100, returnTo: "//evil.com" } })).status, 422);
});

await test("chat: request → ring → accept → minute 1 charged at start", async () => {
  const s = await startChat(U1, A.id);
  mainSession = s.id;
  const inc = await waitFor(aSock, "consult:incoming", (x) => x.sessionId === s.id);
  assert.equal(inc.userName, "Riya");
  assert.equal(inc.maxMinutes, 105);
  assert.ok(!JSON.stringify(inc).includes("9900000001"), "devotee phone never reaches the astrologer");
  const second = await api("POST", "/consult", { token: U1, body: { astrologerId: B.id, channel: "chat", intake: INTAKE } });
  assert.equal(second.error.code, "SESSION_OPEN", "one open consultation per devotee");
  const busy = await api("POST", "/consult", { token: U3, body: { astrologerId: A.id, channel: "chat", intake: INTAKE } });
  assert.equal(busy.status, 409);

  const live = ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  assert.equal(live.status, "active");
  await waitFor(u1Sock, "consult:accepted", forSession(s.id));
  await waitFor(u1Sock, "session:started", forSession(s.id));
  assert.equal(await balanceOf(U1), 1040);
  ok(await api("GET", `/consult/${s.id}`, { token: U1 }));
  const pres = ok(await api("GET", "/astrologers/presence"));
  assert.equal(pres[A.id].busy, true);
});

await test("chat messages: phone/contact refused, dedupe by clientId, typing, read receipts", async () => {
  acked(await send(u1Sock, "session:join", { sessionId: mainSession }));
  acked(await send(aSock, "session:join", { sessionId: mainSession }));
  // text guard (DECISIONS C-B20): phone numbers and contacts are refused, never masked
  const phone = await send(u1Sock, "chat:send", { sessionId: mainSession, clientId: "cli-phone1", type: "text", text: "Namaste! call me on 98300 12345" });
  assert.equal(phone.error?.code, "PHONE_BLOCKED");
  const mail = await send(u1Sock, "chat:send", { sessionId: mainSession, clientId: "cli-mail01", type: "text", text: "mail me at me@x.com" });
  assert.equal(mail.error?.code, "CONTACT_BLOCKED");
  assert.equal(await M.ChatMessage.countDocuments({ session: mainSession, clientId: { $in: ["cli-phone1", "cli-mail01"] } }), 0, "refused messages are not stored");
  const m1 = acked(await send(u1Sock, "chat:send", { sessionId: mainSession, clientId: "cli-000001", type: "text", text: "Namaste! Born 21-03-1994 06:45" }));
  assert.ok(m1.message.text.includes("21-03-1994 06:45"), "birth details are not treated as a phone number");
  const again = await send(u1Sock, "chat:send", { sessionId: mainSession, clientId: "cli-000001", type: "text", text: "dup" });
  assert.equal(again.message.id, m1.message.id, "retry with same clientId returns the same message");
  const got = await waitFor(aSock, "chat:message", (x) => x.message.id === m1.message.id);
  assert.equal(got.message.from, "user");
  await send(aSock, "chat:typing", { sessionId: mainSession, typing: true });
  await waitFor(u1Sock, "chat:typing", forSession(mainSession));
  const reply = await send(aSock, "chat:send", { sessionId: mainSession, clientId: "ast-000001", type: "text", text: "Namaste Riya, <script>alert(1)</script> tell me more" });
  assert.equal(reply.message.text, "Namaste Riya, <script>alert(1)</script> tell me more", "stored as plain text (apps render as text)");
  await send(u1Sock, "chat:read", { sessionId: mainSession, upTo: reply.message.id });
  await waitFor(aSock, "chat:read", forSession(mainSession));
  assert.ok((await M.ChatMessage.findById(reply.message.id).lean()).readAt);
  const count = await M.ChatMessage.countDocuments({ session: mainSession, clientId: "cli-000001" });
  assert.equal(count, 1);
});

await test("authorization: other devotees/astrologers cannot see or touch the session", async () => {
  assert.equal((await api("GET", `/consult/${mainSession}`, { token: U2 })).status, 404);
  assert.equal((await api("POST", `/consult/${mainSession}/end`, { token: U2 })).status, 404);
  assert.equal((await api("GET", `/consult/${mainSession}/messages`, { token: U2 })).status, 404);
  assert.equal((await api("GET", `/astro/consult/${mainSession}`, { token: B.token })).status, 404);
  assert.equal((await api("POST", `/astro/consult/${mainSession}/end`, { token: B.token })).status, 404);
  const hijack = await send(u2Sock, "chat:send", { sessionId: mainSession, clientId: "evil-00001", type: "text", text: "hi" });
  assert.equal(hijack.error.code, "NOT_FOUND");
  const join = await send(u2Sock, "session:join", { sessionId: mainSession });
  assert.equal(join.error.code, "NOT_FOUND");
  assert.equal((await api("GET", "/astro/me", { token: U1 })).status, 401, "devotee token is not an astrologer token");
  assert.equal((await api("GET", "/admin/astrologers", { token: aTok })).status, 401, "astrologer token is not an admin token");
  await assert.rejects(connect("garbage.token.value"), /Session expired|Invalid/);
  assert.ok(!u2Sock.events.some(([e, p]) => p?.sessionId === mainSession), "no events of other people's sessions leak");
});

await test("billing: one debit per started minute; user end settles the astrologer's 60% share", async () => {
  await units(2.2);
  const s = await sessionDoc(mainSession);
  assert.ok(s.minutesBilled >= 3, `billed ${s.minutesBilled}`);
  const end = ok(await api("POST", `/consult/${mainSession}/end`, { token: U1 }));
  assert.equal(end.status, "ended");
  const ended = await waitFor(aSock, "session:ended", forSession(mainSession));
  const fin = await sessionDoc(mainSession);
  assert.equal(fin.settled, true);
  assert.equal(fin.amountCharged, fin.minutesBilled * 10);
  assert.equal(await balanceOf(U1), 1050 - fin.amountCharged);
  assert.equal(fin.astrologerEarning, Math.floor(fin.amountCharged * 0.6));
  assert.equal(fin.platformEarning, fin.amountCharged - fin.astrologerEarning);
  assert.equal(ended.summary.earning, fin.astrologerEarning);
  assert.equal((await astroAvail(A.id)).available, fin.astrologerEarning);
  assert.equal(await M.WalletTxn.countDocuments({ session: mainSession, reason: "consult_charge" }), fin.minutesBilled);
  const pres = ok(await api("GET", "/astrologers/presence"));
  assert.equal(pres[A.id].busy, false);
  ok(await api("POST", `/consult/${mainSession}/end`, { token: U1 }), 200); // idempotent
  assert.equal((await astroAvail(A.id)).available, fin.astrologerEarning, "ending twice pays once");
});

await test("low balance: warning, recharge mid-session extends, then ends at zero (never negative)", async () => {
  await recharge(U3, 50);
  assert.equal(await balanceOf(U3), 50);
  const s = await startChat(U3, A.id);
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  await waitFor(u3Sock, "session:started", forSession(s.id));
  await units(1.3);
  await recharge(U3, 50);
  const ext = await waitFor(u3Sock, "session:extended", forSession(s.id));
  assert.ok(ext.remainingSec > 0);
  await waitFor(u3Sock, "session:low_balance", forSession(s.id), 20_000);
  await waitFor(aSock, "session:low_balance", forSession(s.id), 5_000);
  const ended = await waitFor(u3Sock, "session:ended", forSession(s.id), 20_000);
  assert.equal(ended.summary.endReason, "low_balance");
  const fin = await sessionDoc(s.id);
  assert.equal(fin.endReason, "low_balance");
  assert.equal(fin.amountCharged, 100);
  assert.equal(await balanceOf(U3), 0);
  assert.equal(await M.WalletTxn.countDocuments({ balanceAfter: { $lt: 0 } }), 0);
});

await test("ring timeout → missed, reject → rejected, cancel → cancelled; nothing charged", async () => {
  const before = await balanceOf(U1);
  const a = await startChat(U1, A.id);
  await waitFor(u1Sock, "consult:missed", forSession(a.id), 8000);
  await waitFor(aSock, "consult:cancelled", (x) => x.sessionId === a.id && x.reason === "missed");
  assert.equal((await sessionDoc(a.id)).status, "missed");
  assert.equal((await api("POST", `/astro/consult/${a.id}/accept`, { token: aTok })).status, 409, "cannot accept after the ring timed out");

  const b = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${b.id}/reject`, { token: aTok }));
  await waitFor(u1Sock, "consult:rejected", forSession(b.id));

  const c = await startChat(U1, A.id);
  ok(await api("POST", `/consult/${c.id}/cancel`, { token: U1 }));
  await waitFor(aSock, "consult:cancelled", (x) => x.sessionId === c.id && x.reason === "cancelled");
  assert.equal((await api("POST", `/astro/consult/${c.id}/accept`, { token: aTok })).status, 409, "cannot accept after cancel");
  assert.equal(await balanceOf(U1), before);
});

await test("races: double accept → one wins; both end at once → settled once", async () => {
  const s = await startChat(U1, A.id);
  const [r1, r2] = await Promise.all([api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }), api("POST", `/astro/consult/${s.id}/accept`, { token: aTok })]);
  assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
  await units(1.6); // past the early-drop window
  await Promise.all([api("POST", `/consult/${s.id}/end`, { token: U1 }), api("POST", `/astro/consult/${s.id}/end`, { token: aTok })]);
  const fin = await sessionDoc(s.id);
  assert.equal(fin.status, "ended");
  assert.equal(await M.WalletTxn.countDocuments({ session: s.id, reason: "earning" }), fin.astrologerEarning > 0 ? 1 : 0);
});

await test("astrologer ends within the first seconds → devotee refunded in full, no earning", async () => {
  const before = await balanceOf(U1);
  const availBefore = (await astroAvail(A.id)).available;
  const s = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  await waitFor(u1Sock, "session:started", forSession(s.id));
  ok(await api("POST", `/astro/consult/${s.id}/end`, { token: aTok }));
  const ended = await waitFor(u1Sock, "session:ended", forSession(s.id));
  assert.equal(ended.summary.refunded, true);
  assert.equal(ended.summary.amount, 0);
  assert.equal(await balanceOf(U1), before);
  assert.equal((await astroAvail(A.id)).available, availBefore);
});

await test("admin refund: partial, reverses the astrologer share; cannot over-refund (even concurrently)", async () => {
  const s0 = await sessionDoc(mainSession);
  const u0 = await balanceOf(U1);
  const a0 = (await astroAvail(A.id)).available;
  const row = ok(await api("POST", `/admin/consult/sessions/${mainSession}/refund`, { token: ADMIN, body: { amount: 10, reason: "Call quality complaint" } }));
  assert.equal(row.refunded, 10);
  assert.equal(await balanceOf(U1), u0 + 10);
  assert.equal((await astroAvail(A.id)).available, a0 - 6);
  const rest = s0.amountCharged - 10;
  const [x, y] = await Promise.all([
    api("POST", `/admin/consult/sessions/${mainSession}/refund`, { token: ADMIN, body: { amount: rest, reason: "Full refund" } }),
    api("POST", `/admin/consult/sessions/${mainSession}/refund`, { token: ADMIN, body: { amount: rest, reason: "Full refund" } }),
  ]);
  assert.deepEqual([x.status, y.status].sort(), [200, 409]);
  assert.equal((await api("POST", `/admin/consult/sessions/${mainSession}/refund`, { token: ADMIN, body: { amount: 1, reason: "more" } })).status, 400);
  assert.equal(await balanceOf(U1), u0 + s0.amountCharged);
});

await test("payouts: details required → request → one at a time → approve → paid; reject returns money", async () => {
  // earn something first
  const s = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  await units(2.5);
  ok(await api("POST", `/consult/${s.id}/end`, { token: U1 }));
  const avail = (await astroAvail(A.id)).available;
  assert.ok(avail >= 20, `available ${avail}`);
  assert.equal((await api("POST", "/astro/payouts", { token: aTok, body: { amount: 10 } })).error.code, "PAYOUT_DETAILS_MISSING");
  ok(await api("PATCH", `/admin/astrologers/${A.id}`, { token: ADMIN, body: { payout: { method: "bank", accountName: "Arun Sharma", bankName: "SBI", accountNo: "123456789012", ifsc: "SBIN0001234" } } }));
  const raw = await M.Astrologer.findById(A.id).select("+payout.accountNoEnc").lean();
  assert.ok(raw.payout.accountNoEnc.startsWith("v1.") && !raw.payout.accountNoEnc.includes("123456789012"), "account number encrypted at rest");
  assert.equal((await api("GET", "/astro/me", { token: aTok })).data.payout.accountNoLast4, "9012");
  const p = ok(await api("POST", "/astro/payouts", { token: aTok, body: { amount: 10 } }), 201);
  assert.equal(p.earnings.pending, 10);
  assert.equal((await api("POST", "/astro/payouts", { token: aTok, body: { amount: 5 } })).status, 400);
  assert.equal((await api("POST", "/astro/payouts", { token: aTok, body: { amount: 10 } })).error.code, "PAYOUT_OPEN");
  const list = ok(await api("GET", "/admin/payouts?status=Requested", { token: ADMIN }));
  assert.equal(list[0].accountNo, "123456789012");
  ok(await api("POST", `/admin/payouts/${p.payout.id}/approve`, { token: ADMIN }));
  const [pay1, pay2] = await Promise.all([api("POST", `/admin/payouts/${p.payout.id}/pay`, { token: ADMIN, body: { utr: "UTR123456" } }), api("POST", `/admin/payouts/${p.payout.id}/pay`, { token: ADMIN, body: { utr: "UTR123456" } })]);
  assert.deepEqual([pay1.status, pay2.status].sort(), [200, 409]);
  let e = await astroAvail(A.id);
  assert.deepEqual([e.available, e.pending, e.paidOut], [avail - 10, 0, 10]);
  const p2 = ok(await api("POST", "/astro/payouts", { token: aTok, body: { amount: 10 } }), 201);
  ok(await api("POST", `/admin/payouts/${p2.payout.id}/reject`, { token: ADMIN, body: { reason: "Bank details mismatch" } }));
  e = await astroAvail(A.id);
  assert.deepEqual([e.available, e.pending], [avail - 10, 0]);
  await waitFor(aSock, "notification", (n) => n.kind === "payout" && n.title === "Payout not processed");
});

await test("audio call: tokens only for the two parties; no join in time → failed, no charge", async () => {
  const before = await balanceOf(U1);
  const s = await startChat(U1, A.id, "audio");
  assert.equal((await api("GET", `/consult/${s.id}/rtc-token`, { token: U1 })).status, 409, "no token while ringing");
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  const t = ok(await api("GET", `/consult/${s.id}/rtc-token`, { token: U1 }));
  assert.equal(t.channel, `cs_${s.id}`);
  assert.equal(t.uid, 1);
  assert.equal(ok(await api("GET", `/astro/consult/${s.id}/rtc-token`, { token: aTok })).uid, 2);
  assert.equal((await api("GET", `/consult/${s.id}/rtc-token`, { token: U2 })).status, 404);
  await send(u1Sock, "call:joined", { sessionId: s.id });
  const ended = await waitFor(u1Sock, "session:ended", forSession(s.id), 8000);
  assert.equal(ended.summary.endReason, "failed");
  assert.equal((await sessionDoc(s.id)).status, "failed");
  assert.equal(await balanceOf(U1), before);
});

await test("video call: billing starts only when both joined", async () => {
  const before = await balanceOf(U1);
  const s = await startChat(U1, A.id, "video");
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  await send(u1Sock, "call:joined", { sessionId: s.id });
  await sleep(300);
  assert.equal(await balanceOf(U1), before, "not charged until both joined");
  await send(aSock, "call:joined", { sessionId: s.id });
  await waitFor(u1Sock, "session:started", forSession(s.id));
  assert.equal(await balanceOf(U1), before - 30);
  const chat = await send(u1Sock, "chat:send", { sessionId: s.id, clientId: "vid-000001", type: "text", text: "hi" });
  assert.ok(chat.error, "no chat inside a call session");
  await units(1.5);
  ok(await api("POST", `/consult/${s.id}/end`, { token: U1 }));
  const fin = await sessionDoc(s.id);
  assert.equal(await balanceOf(U1), before - fin.amountCharged);
  assert.equal(fin.amountCharged, fin.minutesBilled * 30);
});

await test("network drop: devotee disconnects longer than the grace → ended (network)", async () => {
  const s = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  await waitFor(u1Sock, "session:started", forSession(s.id));
  u1Sock.disconnect();
  await waitFor(aSock, "peer:status", (x) => x.sessionId === s.id && x.online === false);
  await sleep(3300);
  await runConsultJobOnce();
  const fin = await sessionDoc(s.id);
  assert.equal(fin.status, "ended");
  assert.equal(fin.endReason, "network");
  u1Sock = await connect(U1);
});

await test("short drop: reconnect within the grace keeps the session alive", async () => {
  const s = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  await waitFor(u1Sock, "session:started", forSession(s.id));
  u1Sock.disconnect();
  await sleep(1200);
  u1Sock = await connect(U1);
  await waitFor(aSock, "peer:status", (x) => x.sessionId === s.id && x.online === true);
  await sleep(2500);
  await runConsultJobOnce();
  assert.equal((await sessionDoc(s.id)).status, "active");
  mainSession = s.id;
});

await test("restart mid-session: lost timers are recovered by the job; billing continues exactly", async () => {
  const s0 = await sessionDoc(mainSession);
  clearAllTimers(); // what a process restart loses
  await recoverOnBoot();
  acked(await send(u1Sock, "session:join", { sessionId: mainSession }));
  acked(await send(aSock, "session:join", { sessionId: mainSession }));
  await units(1.4);
  await runConsultJobOnce();
  const s1 = await sessionDoc(mainSession);
  assert.ok(s1.minutesBilled > s0.minutesBilled, "billing resumed");
  assert.equal(s1.status, "active");
  const due = Math.floor((Date.now() - new Date(s1.startedAt)) / MINUTE_MS) + 1;
  assert.ok(Math.abs(s1.minutesBilled - due) <= 1, `billed ${s1.minutesBilled}, due ${due}`);
  ok(await api("POST", `/consult/${mainSession}/end`, { token: U1 }));
});

await test("chat image: metadata stripped, private signed URL, cannot reuse another session's file", async () => {
  const s = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  const png = makePng();
  const form = new FormData();
  form.append("file", new Blob([png], { type: "image/png" }), "kundli.png");
  const up = ok(await api("POST", `/consult/${s.id}/media`, { token: U1, form }), 201);
  assert.ok(up.url.startsWith(`/media/private/consult/${s.id}/`));
  const img = await fetch(`${BASE}${up.url}`);
  assert.equal(img.status, 200);
  const bytes = Buffer.from(await img.arrayBuffer());
  assert.ok(!bytes.includes(Buffer.from("GPS secret")), "PNG text metadata removed");
  assert.equal((await fetch(`${BASE}/media/${up.key}`)).status, 404, "unsigned URL refused");
  assert.equal((await fetch(`${BASE}${up.url.replace(/s=[^&]+/, "s=forged")}`)).status, 404, "forged signature refused");
  const msg = await send(u1Sock, "chat:send", { sessionId: s.id, clientId: "img-000001", type: "image", media: up.url });
  assert.equal(msg.message.type, "image");
  const svg = new FormData();
  svg.append("file", new Blob([Buffer.from("<svg onload=alert(1)>")], { type: "image/svg+xml" }), "x.svg");
  assert.equal((await api("POST", `/consult/${s.id}/media`, { token: U1, form: svg })).status, 400);
  ok(await api("POST", `/consult/${s.id}/end`, { token: U1 }));
  const s2 = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${s2.id}/accept`, { token: aTok }));
  const steal = await send(u1Sock, "chat:send", { sessionId: s2.id, clientId: "img-000002", type: "image", media: up.url });
  assert.ok(steal.error, "files are bound to their session");
  ok(await api("POST", `/consult/${s2.id}/end`, { token: U1 }));
});

await test("waiting list: busy while ringing, queue in order with estimates, turns ring automatically", async () => {
  const [W1, W2, W3] = await Promise.all([devotee("9900000021", "Asha Das"), devotee("9900000022", "Bikram Pal"), devotee("9900000023", "Chandra Roy")]);
  const [w1s, w2s, w3s] = await Promise.all([connect(W1), connect(W2), connect(W3)]);
  await Promise.all([recharge(W1, 100), recharge(W2, 100), recharge(W3, 100)]);
  const guest = await connect(null);
  const join = (token, astrologerId = B.id) => api("POST", "/consult/wait", { token, body: { astrologerId, channel: "chat", intake: INTAKE } });

  // a ringing request already shows the astrologer as busy to everyone
  const s1 = await startChat(W1, B.id);
  const upd = await waitFor(guest, "presence:update", (x) => x.astrologerId === B.id && x.presence.busy);
  assert.equal(upd.presence.busy, true);
  assert.equal(ok(await api("GET", "/astrologers/presence"))[B.id].busy, true, "busy while ringing");
  const direct = await api("POST", "/consult", { token: W2, body: { astrologerId: B.id, channel: "chat", intake: INTAKE } });
  assert.equal(direct.error.code, "ASTROLOGER_BUSY");
  assert.equal(direct.error.details.canWait, true);

  // join in order; each devotee knows their place and an estimate
  const j2 = ok(await join(W2), 201).wait;
  assert.deepEqual([j2.position, j2.total, j2.astrologer.id], [1, 1, B.id]);
  assert.ok(Date.parse(j2.etaAt) >= Date.now() - 1000);
  const j3 = ok(await join(W3), 201).wait;
  assert.deepEqual([j3.position, j3.total], [2, 2]);
  assert.ok(Date.parse(j3.etaAt) > Date.parse(j2.etaAt), "the second in line waits longer");
  assert.equal(ok(await join(W2), 201).wait.id, j2.id, "joining twice keeps the same place");
  assert.equal((await api("POST", "/consult", { token: W2, body: { astrologerId: A.id, channel: "chat", intake: INTAKE } })).error.code, "IN_WAITLIST");
  const pub = ok(await api("GET", "/astrologers/presence"))[B.id];
  assert.equal(pub.waiting, 2);
  assert.ok(pub.waitMin >= 1, "listing shows the estimated wait");
  assert.deepEqual(ok(await api("GET", "/astro/queue", { token: B.token })).map((x) => [x.position, x.userName]), [[1, "Bikram"], [2, "Chandra"]]);
  const mine = ok(await api("GET", "/consult/wait", { token: W3 }));
  assert.equal(mine.position, 2);
  assert.ok(!JSON.stringify(mine).includes("9822222222"), "no astrologer contact details");

  // the session ends → the first in line is rung automatically, the next moves up
  ok(await api("POST", `/astro/consult/${s1.id}/accept`, { token: B.token }));
  await units(1);
  ok(await api("POST", `/consult/${s1.id}/end`, { token: W1 }));
  const turn2 = await waitFor(w2s, "wait:turn", (x) => x.waitId === j2.id);
  await waitFor(B.sock, "consult:incoming", (x) => x.sessionId === turn2.sessionId);
  const s2 = await sessionDoc(turn2.sessionId);
  assert.equal(s2.status, "requested");
  assert.equal(String(s2.user), String((await M.ConsultWait.findById(j2.id).lean()).user));
  await waitFor(w3s, "wait:update", (x) => x.waitId === j3.id && x.position === 1);
  assert.equal(ok(await api("GET", "/consult/wait", { token: W2 })), null, "W2 is no longer waiting: their request rings");

  // nobody can skip the line while it rings
  assert.equal((await api("POST", "/consult", { token: W1, body: { astrologerId: B.id, channel: "chat", intake: INTAKE } })).error.code, "ASTROLOGER_BUSY");

  // a declined turn moves on to the next devotee
  ok(await api("POST", `/astro/consult/${turn2.sessionId}/reject`, { token: B.token }));
  const turn3 = await waitFor(w3s, "wait:turn", (x) => x.waitId === j3.id);

  // leaving: W1 queues behind W3's ringing request, then leaves
  const j1 = ok(await join(W1), 201).wait;
  assert.equal(j1.position, 1);
  ok(await api("POST", `/consult/wait/${j1.id}/leave`, { token: W1 }));
  await waitFor(w1s, "wait:ended", (x) => x.waitId === j1.id && x.reason === "left");
  assert.equal(ok(await api("GET", "/astrologers/presence"))[B.id].waiting, 0);

  // a devotee whose site is closed keeps the place but is skipped; the astrologer going offline closes the list
  const j1b = ok(await join(W1), 201).wait;
  const j2b = ok(await join(W2), 201).wait;
  w1s.disconnect();
  await sleep(600);
  ok(await api("POST", `/consult/${turn3.sessionId}/cancel`, { token: W3 }));
  const turn2b = await waitFor(w2s, "wait:turn", (x) => x.waitId === j2b.id);
  assert.equal((await M.ConsultWait.findById(j1b.id).lean()).status, "waiting", "the away devotee keeps the place");
  const j3b = ok(await join(W3), 201).wait;
  ok(await api("POST", "/astro/presence", { token: B.token, body: { online: false } }));
  await waitFor(w3s, "wait:ended", (x) => x.waitId === j3b.id && x.reason === "offline");
  assert.equal((await M.ConsultWait.findById(j1b.id).lean()).endReason, "offline");
  await sleep(3500); // W2's request is missed (ring timeout) while offline
  assert.equal((await sessionDoc(turn2b.sessionId)).status, "missed");
  ok(await api("POST", "/astro/presence", { token: B.token, body: { online: true, chat: true } }));
  const free = ok(await api("GET", "/astrologers/presence"))[B.id];
  assert.deepEqual([free.busy, free.waiting, free.waitMin], [false, 0, undefined]);

  // safety net: a queued devotee of a free astrologer (event lost, restart) is rung by the job
  const lost = await M.ConsultWait.create({ user: (await M.ConsultWait.findById(j2b.id).lean()).user, astrologer: B.id, channel: "chat", intake: INTAKE, userName: "Bikram", status: "waiting", open: true });
  await runConsultJobOnce();
  const turnJob = await waitFor(w2s, "wait:turn", (x) => x.waitId === String(lost._id));
  ok(await api("POST", `/consult/${turnJob.sessionId}/cancel`, { token: W2 }));
  for (const s of [w2s, w3s, guest]) s.disconnect();
});

await test("admin suspend during a live session: session ends, astrologer signed out and hidden", async () => {
  const s = await startChat(U1, A.id);
  ok(await api("POST", `/astro/consult/${s.id}/accept`, { token: aTok }));
  await waitFor(u1Sock, "session:started", forSession(s.id));
  await units(1.5);
  ok(await api("POST", `/admin/astrologers/${A.id}/suspend`, { token: ADMIN }));
  const fin = await sessionDoc(s.id);
  assert.equal(fin.status, "ended");
  assert.equal(fin.endReason, "suspended");
  assert.equal((await api("GET", "/astro/me", { token: aTok })).status, 401);
  assert.equal((await api("GET", `/astrologers/${A.slug}`)).status, 404);
  await sleep(200);
  assert.equal(aSock.connected, false, "socket disconnected");
  ok(await api("POST", `/admin/astrologers/${A.id}/activate`, { token: ADMIN }));
  aTok = ok(await api("POST", "/astro/auth/login", { body: { identifier: "9811111111", password: "Jyotish2026" } })).token;
  aSock = await connect(aTok);
});

await test("reviews: only after a completed consultation; moderation updates the rating", async () => {
  const done = await M.ConsultSession.findOne({ user: { $exists: true }, status: "ended", minutesBilled: { $gt: 0 } }).sort({ createdAt: 1 }).lean();
  const u1 = await M.User.findOne({ phone: "9900000001" }).lean();
  assert.equal(String(done.user), String(u1._id));
  const missed = await M.ConsultSession.findOne({ status: "missed" }).lean();
  assert.equal((await api("POST", `/consult/${missed._id}/review`, { token: U1, body: { rating: 5 } })).status, 400);
  ok(await api("POST", `/consult/${done._id}/review`, { token: U1, body: { rating: 4, text: "Very helpful" } }));
  const list = ok(await api("GET", "/admin/astrologer-reviews?status=Pending", { token: ADMIN }));
  ok(await api("PATCH", `/admin/astrologer-reviews/${list[0].id}`, { token: ADMIN, body: { status: "Approved" } }));
  const prof = ok(await api("GET", `/astrologers/${A.slug}`));
  assert.equal(prof.reviewsTotal, 1);
  assert.equal(prof.ratingCount, 1);
  assert.equal(prof.reviews[0].name, "Riya");
  ok(await api("POST", `/astro/reviews/${list[0].id}/reply`, { token: aTok, body: { text: "Thank you!" } }));
});

await test("admin wallet adjust: credit, debit, never below zero; audit + dashboards", async () => {
  const u2 = await M.User.findOne({ phone: "9900000002" }).lean();
  ok(await api("POST", `/admin/wallets/${u2._id}/adjust`, { token: ADMIN, body: { type: "credit", amount: 25, reason: "Goodwill credit", requestId: "req-goodwill-1" } }));
  ok(await api("POST", `/admin/wallets/${u2._id}/adjust`, { token: ADMIN, body: { type: "credit", amount: 25, reason: "Goodwill credit", requestId: "req-goodwill-1" } }));
  assert.equal(await balanceOf(U2), 25, "same requestId applied once");
  assert.equal((await api("POST", `/admin/wallets/${u2._id}/adjust`, { token: ADMIN, body: { type: "debit", amount: 26, reason: "Correction" } })).status, 400);
  ok(await api("POST", `/admin/wallets/${u2._id}/adjust`, { token: ADMIN, body: { type: "debit", amount: 25, reason: "Correction" } }));
  assert.equal(await balanceOf(U2), 0);
  assert.ok((await M.AuditLog.countDocuments({ action: /Wallet/ })) >= 2);
  const dash = ok(await api("GET", "/admin/consult/dashboard", { token: ADMIN }));
  assert.ok(dash.minutesToday > 0 && dash.revenueToday > 0);
  const rep = ok(await api("GET", "/admin/consult/reports?days=7", { token: ADMIN }));
  assert.equal(rep.daily.length, 7);
  assert.equal(rep.totals.gross, rep.totals.astrologerShare + rep.totals.platformShare);
  const counts = ok(await api("GET", "/admin/counts", { token: ADMIN }));
  assert.ok("liveSessions" in counts && "payouts" in counts && "bookings" in counts);
  ok(await api("GET", "/admin/wallets", { token: ADMIN }));
  ok(await api("GET", "/admin/wallet-recharges", { token: ADMIN }));
  const detail = ok(await api("GET", `/admin/consult/sessions/${mainSession}`, { token: ADMIN }));
  assert.ok(detail.timeline.length >= 3 && detail.ledger.length > 0);
  ok(await api("GET", "/admin/dashboard", { token: ADMIN }));
});

await test("history, transcripts and wallet ledger for both sides", async () => {
  const h = await api("GET", "/consult/history", { token: U1 });
  ok(h);
  assert.ok(h.data.length >= 10);
  assert.ok(h.data.some((x) => x.hasTranscript));
  const tx = ok(await api("GET", "/wallet/txns?limit=100", { token: U1 }));
  assert.ok(tx.every((t) => ["recharge", "bonus", "consultation", "refund", "adjustment"].includes(t.reason)));
  // per-minute charges are grouped: one row per consultation, with whom and minutes × rate
  const charges = tx.filter((t) => t.reason === "consultation");
  assert.ok(charges.length > 0);
  assert.equal(new Set(charges.map((t) => t.sessionId)).size, charges.length, "one row per consultation");
  for (const t of charges) {
    assert.ok(t.consult?.astrologer?.name, "row names the astrologer");
    assert.equal(t.amount, t.minutes * t.consult.rate, "total = minutes × rate");
  }
  ok(await api("GET", "/astro/sessions", { token: aTok }));
  ok(await api("GET", "/astro/dashboard", { token: aTok }));
  const earn = ok(await api("GET", "/astro/earnings", { token: aTok }));
  assert.ok(earn.txns.length > 0);
  ok(await api("GET", "/consult/config"));
  ok(await api("GET", "/consult/active", { token: U1 }));
});

await test("ledger invariant: every balance equals the sum of its ledger entries", async () => {
  const sums = await M.WalletTxn.aggregate([{ $group: { _id: { t: "$ownerType", o: "$owner" }, net: { $sum: { $cond: [{ $eq: ["$type", "credit"] }, "$amount", { $multiply: ["$amount", -1] }] } } } }]);
  for (const s of sums) {
    const doc = s._id.t === "User" ? await M.User.findById(s._id.o).lean() : await M.Astrologer.findById(s._id.o).lean();
    const bal = s._id.t === "User" ? (doc.wallet?.balance ?? 0) : doc.earnings.available;
    assert.equal(bal, s.net, `${s._id.t} ${s._id.o}: balance ${bal} ≠ ledger ${s.net}`);
  }
  const ended = await M.ConsultSession.find({ status: "ended" }).lean();
  for (const s of ended) {
    const charged = await M.WalletTxn.aggregate([{ $match: { session: s._id, reason: "consult_charge" } }, { $group: { _id: null, a: { $sum: "$amount" } } }]);
    assert.equal(charged[0]?.a ?? 0, s.amountCharged, `${s.code} charges`);
    assert.equal(s.settled, true, `${s.code} settled`);
  }
  assert.equal(await M.ConsultSession.countDocuments({ open: true }), 0, "no session left open");
});

await test("existing site still works (health, site, pujas, store, admin login)", async () => {
  assert.equal((await fetch(`${BASE}/health`)).status, 200);
  ok(await api("GET", "/site"));
  ok(await api("GET", "/pujas"));
  ok(await api("GET", "/products"));
  ok(await api("GET", "/admin/auth/me", { token: ADMIN }));
});

/* ───────── done ───────── */
for (const s of [aSock, B.sock, u1Sock, u2Sock, u3Sock]) s?.disconnect();
clearAllTimers();
await new Promise((r) => io.close(() => r()));
await disconnectDB();
await replSet.stop();
console.log(`\n${passed} passed, ${failures.length} failed${failures.length ? `:\n  - ${failures.join("\n  - ")}` : ""}\n`);
process.exit(failures.length ? 1 : 0);

/** 1×1 PNG with a tEXt chunk that must be stripped. */
function makePng() {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("tEXt", Buffer.from("Comment\0GPS secret", "latin1")), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}
