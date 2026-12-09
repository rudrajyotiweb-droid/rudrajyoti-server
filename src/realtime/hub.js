/**
 * Thin handle on the Socket.IO server so services can emit without importing the socket layer.
 * Every emit is a no-op until realtime/index.js has attached the server (e.g. in scripts).
 *
 * Rooms: user:<id> (all of a devotee's sockets), astro:<id> (all of an astrologer's sockets),
 * session:<id> (both parties while in a consultation), presence (listing pages).
 * Private data is only ever sent to user:/astro: rooms, which a socket can join only through
 * its verified token.
 */
let io = null;

export const setIo = (server) => {
  io = server;
};

export const room = {
  user: (id) => `user:${id}`,
  astro: (id) => `astro:${id}`,
  session: (id) => `session:${id}`,
  presence: "presence",
};

export function emit(target, event, payload) {
  // every payload carries the server clock so clients can show exact elapsed / remaining time
  if (io) io.to(target).emit(event, payload && typeof payload === "object" && !Array.isArray(payload) ? { ...payload, serverNow: Date.now() } : payload);
}

/** Number of sockets in a room on this instance (v1 runs a single instance; see DECISIONS.md C-B11). */
export function roomSize(target) {
  return io?.sockets.adapter.rooms.get(target)?.size ?? 0;
}

export function disconnectRoom(target) {
  if (io) io.in(target).disconnectSockets(true);
}
