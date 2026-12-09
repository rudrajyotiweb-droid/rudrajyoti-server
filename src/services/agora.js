/**
 * Agora RTC tokens for audio/video consultations (ASTROLOGER_CONSULT_PROMPT.md §7).
 * The App Certificate never leaves the server. A token is valid for one channel and one uid only,
 * so a devotee cannot join any other consultation with it. Channel = cs_<sessionId>; uid devotee = 1, astrologer = 2.
 */
import agoraToken from "agora-token";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";

const { RtcTokenBuilder, RtcRole } = agoraToken;

export const UID = { user: 1, astrologer: 2 };
export const channelFor = (sessionId) => `cs_${sessionId}`;

/** ttlSec is clamped to 60 s … 1 h; clients renew on `token-privilege-will-expire`. */
export function rtcToken(sessionId, side, ttlSec) {
  if (!env.agoraEnabled) throw ApiError.unavailable("Audio and video calls are not configured yet", { code: "AGORA_NOT_CONFIGURED" });
  const ttl = Math.max(60, Math.min(3600, Math.round(ttlSec)));
  const channel = channelFor(sessionId);
  const uid = UID[side];
  const token = RtcTokenBuilder.buildTokenWithUid(env.AGORA_APP_ID, env.AGORA_APP_CERTIFICATE, channel, uid, RtcRole.PUBLISHER, ttl, ttl);
  return { appId: env.AGORA_APP_ID, channel, uid, token, expiresAt: new Date(Date.now() + ttl * 1000).toISOString() };
}
