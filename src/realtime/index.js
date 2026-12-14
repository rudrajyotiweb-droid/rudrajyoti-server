/**
 * Socket.IO server for consultations, attached to the existing HTTP server (path /socket.io).
 * v1 runs as one Node process; for several instances add @socket.io/redis-adapter and keep billing in
 * the job only (see DECISIONS.md).
 */
import { Server } from "socket.io";
import { env } from "../config/env.js";
import { Astrologer, ConsultSession, User } from "../models/index.js";
import { broadcastPresence, markBack, markGone } from "../services/consult.js";
import { waitBack, waitGone } from "../services/consultQueue.js";
import { incomingView } from "../services/consultViews.js";
import { logger } from "../utils/logger.js";
import { socketAuth } from "./auth.js";
import { registerConsultHandlers } from "./consult.js";
import { room, roomSize, setIo } from "./hub.js";

const MAX_SOCKETS_PER_IDENTITY = 8;

export function attachRealtime(httpServer) {
  const allowed = new Set(env.corsOrigins);
  const io = new Server(httpServer, {
    path: "/socket.io",
    cors: {
      origin(origin, cb) {
        cb(null, !origin || env.corsAllowAll || allowed.has(origin.replace(/\/+$/, "")));
      },
      credentials: false,
    },
    maxHttpBufferSize: 64 * 1024, // chat text only; images go through REST uploads
    pingInterval: 20_000,
    pingTimeout: 20_000,
    connectTimeout: 15_000,
    serveClient: false,
  });

  io.use(socketAuth);
  io.on("connection", (socket) => onConnection(socket).catch((err) => logger.error({ err }, "Socket connection setup failed")));
  setIo(io);
  logger.info("Realtime (Socket.IO) ready on /socket.io");
  return io;
}

async function onConnection(socket) {
  const { role, id } = socket.data;
  // clock sync (all roles): clients measure their offset from the server clock for accurate timers
  socket.on("time:sync", (_p, ack) => typeof ack === "function" && ack({ now: Date.now() }));

  if (role === "guest") {
    socket.join(room.presence);
    return;
  }

  const own = role === "user" ? room.user(id) : room.astro(id);
  if (roomSize(own) >= MAX_SOCKETS_PER_IDENTITY) {
    socket.emit("error:limit", { message: "Too many open windows. Close some and try again." });
    socket.disconnect(true);
    return;
  }
  socket.join(own);
  registerConsultHandlers(socket);

  socket.on("disconnect", () => {
    // the socket has already left its rooms here
    setTimeout(() => onLeave(role, id).catch((err) => logger.warn({ err: err.message }, "Disconnect handling failed")), 250).unref?.();
  });

  if (role === "user") {
    socket.join(room.presence);
    await markBack("user", id);
    await waitBack(id);
    return;
  }

  // astrologer: cancel the offline grace, mark the session peer back, re-deliver ringing requests
  await Astrologer.updateOne({ _id: id }, { $set: { "presence.lastSeenAt": new Date() }, $unset: { "presence.goneAt": 1 } });
  await markBack("astrologer", id);
  const ringing = await ConsultSession.find({ astrologer: id, status: "requested", expiresAt: { $gt: new Date() } }).lean();
  for (const s of ringing) {
    const u = await User.findById(s.user, { "wallet.balance": 1 }).lean();
    const repeat = !!(await ConsultSession.exists({ user: s.user, astrologer: id, status: "ended" }));
    socket.emit("consult:incoming", incomingView(s, { maxMinutes: Math.floor((u?.wallet?.balance ?? 0) / s.rate), repeat }));
  }
}

async function onLeave(role, id) {
  if (role === "user") {
    if (roomSize(room.user(id)) === 0) {
      await markGone("user", id);
      await waitGone(id);
    }
    return;
  }
  if (roomSize(room.astro(id)) > 0) return;
  // last astrologer socket gone: offline after the grace (jobs/consult.js) unless they come back
  await Astrologer.updateOne({ _id: id, "presence.online": true }, { $set: { "presence.goneAt": new Date(), "presence.lastSeenAt": new Date() } });
  await markGone("astrologer", id);
  broadcastPresence(id).catch(() => {});
}
