/**
 * Consultation housekeeping, every 5 s inside the API process. The in-process timers in
 * services/consult.js are the fast path; this loop makes everything survive restarts and lost timers:
 *   ring timeouts → missed · calls that never connected → failed · due minutes → charged
 *   parties gone longer than the grace → ended (network) · unfinished settlements → retried
 *   astrologers whose app disconnected > 60 s → offline
 */
import { env } from "../config/env.js";
import { dbReady, transactionsSupported } from "../config/db.js";
import { Astrologer, ConsultSession } from "../models/index.js";
import { broadcastPresence, chargeDue, closeSession, hasTimer, recoverOnBoot, settle } from "../services/consult.js";
import { runQueueJob } from "../services/consultQueue.js";
import { getConsultSettings } from "../services/consultSettings.js";
import { logger } from "../utils/logger.js";

const EVERY_MS = 5_000;
export const PRESENCE_GRACE_MS = 60_000;
let timer = null;
let running = false;
let booted = false;

const each = async (list, fn, label) => {
  for (const x of list) {
    try {
      await fn(x);
    } catch (err) {
      logger.error({ err, id: String(x._id), step: label }, "Consultation job step failed");
    }
  }
};

export async function runConsultJobOnce() {
  if (running || !dbReady() || !transactionsSupported()) return;
  running = true;
  try {
    if (!booted) {
      await recoverOnBoot();
      booted = true;
    }
    const cfg = await getConsultSettings();
    const now = Date.now();

    await each(await ConsultSession.find({ status: "requested", expiresAt: { $lte: new Date(now) } }, { _id: 1 }).limit(200).lean(), (s) => closeSession(s._id, { requestedStatus: "missed", endReason: "timeout", endedBy: "system", where: { status: "requested" } }), "ring-timeout");

    await each(
      await ConsultSession.find({ status: "active", startedAt: null, acceptedAt: { $lte: new Date(now - cfg.callConnectTimeoutSec * 1000) } }, { _id: 1 }).limit(200).lean(),
      (s) => closeSession(s._id, { endReason: "timeout", endedBy: "system", endNote: "Call did not connect", where: { status: "active", startedAt: null } }),
      "connect-timeout",
    );

    const graceAgo = new Date(now - cfg.disconnectGraceSec * 1000);
    await each(
      await ConsultSession.find({ status: "active", $or: [{ "gone.user": { $lte: graceAgo } }, { "gone.astrologer": { $lte: graceAgo } }] }, { _id: 1, gone: 1 }).limit(200).lean(),
      (s) =>
        closeSession(s._id, {
          endReason: "network",
          endedBy: "system",
          endNote: s.gone?.astrologer && (!s.gone?.user || s.gone.astrologer <= s.gone.user) ? "Astrologer disconnected" : "Devotee disconnected",
          // re-checked atomically: a side that reconnected meanwhile keeps the session alive
          where: { status: "active", $or: [{ "gone.user": { $lte: graceAgo } }, { "gone.astrologer": { $lte: graceAgo } }] },
        }),
      "network",
    );

    const live = await ConsultSession.find({ status: "active", startedAt: { $ne: null } }, { _id: 1, startedAt: 1, minutesBilled: 1 }).limit(1000).lean();
    await each(
      live.filter((s) => !hasTimer(s._id) || new Date(s.startedAt).getTime() + (s.minutesBilled ?? 0) * env.consultMinuteMs <= now),
      (s) => chargeDue(s._id),
      "billing",
    );

    await each(await ConsultSession.find({ status: "ended", settled: false, endedAt: { $lte: new Date(now - 10_000) } }, { _id: 1 }).limit(100).lean(), (s) => settle(s._id), "settle");

    const stale = await Astrologer.find({ "presence.online": true, "presence.goneAt": { $lte: new Date(now - PRESENCE_GRACE_MS) } }, { _id: 1 }).limit(500).lean();
    await each(
      stale,
      async (a) => {
        const r = await Astrologer.updateOne({ _id: a._id, "presence.goneAt": { $lte: new Date(now - PRESENCE_GRACE_MS) } }, { $set: { "presence.online": false, "presence.chat": false, "presence.audio": false, "presence.video": false, "presence.lastSeenAt": new Date() }, $unset: { "presence.goneAt": 1 } });
        if (r.modifiedCount) await broadcastPresence(a._id);
      },
      "presence",
    );

    // waiting lists: serve free astrologers, close lists of offline ones, drop devotees away too long
    await runQueueJob(now).catch((err) => logger.error({ err }, "Waiting list job failed"));
  } catch (err) {
    logger.error({ err }, "Consultation job failed");
  } finally {
    running = false;
  }
}

export function startConsultJobs() {
  if (timer) return;
  setTimeout(runConsultJobOnce, 1_000).unref();
  timer = setInterval(runConsultJobOnce, EVERY_MS);
  timer.unref();
}

export function stopConsultJobs() {
  if (timer) clearInterval(timer);
  timer = null;
}
