/**
 * Socket.IO handshake auth: `io(API_URL, { auth: { token } })`.
 * A devotee access token → role "user"; an astrologer token → role "astro"; no token → "guest"
 * (presence updates only). A bad or expired token is rejected so the app can refresh and retry.
 */
import { Astrologer, User } from "../models/index.js";
import { verifyAstro, verifyUserAccess } from "../services/tokens.js";

const reject = (code, message) => {
  const e = new Error(message);
  e.data = { code };
  return e;
};

const tryVerify = (fn, token) => {
  try {
    return fn(token);
  } catch (err) {
    return err?.name === "TokenExpiredError" ? "expired" : null;
  }
};

export async function socketAuth(socket, next) {
  try {
    const token = socket.handshake.auth?.token;
    if (!token) {
      socket.data = { role: "guest" };
      return next();
    }
    if (typeof token !== "string" || token.length > 2000) return next(reject("INVALID_TOKEN", "Invalid session"));

    const u = tryVerify(verifyUserAccess, token);
    if (u && u !== "expired") {
      const user = await User.findById(u.sub, { status: 1, deletedAt: 1 }).lean();
      if (!user || user.deletedAt || user.status !== "Active") return next(reject("INVALID_TOKEN", "Account not available"));
      socket.data = { role: "user", id: String(user._id) };
      return next();
    }

    const a = tryVerify(verifyAstro, token);
    if (a && a !== "expired") {
      const astro = await Astrologer.findById(a.sub, { status: 1, deletedAt: 1, tokenVersion: 1 }).lean();
      if (!astro || astro.deletedAt || astro.status !== "Active" || (astro.tokenVersion ?? 0) !== (a.v ?? 0)) return next(reject("INVALID_TOKEN", "Session expired, please sign in again"));
      socket.data = { role: "astro", id: String(astro._id) };
      return next();
    }

    return next(reject(u === "expired" || a === "expired" ? "TOKEN_EXPIRED" : "INVALID_TOKEN", "Session expired, please sign in again"));
  } catch {
    return next(reject("UNAVAILABLE", "Service temporarily unavailable"));
  }
}
