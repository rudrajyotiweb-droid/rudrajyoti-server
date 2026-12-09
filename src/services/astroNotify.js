/** In-app notifications for astrologers (stored + pushed live). Never throws. */
import { AstroNotification } from "../models/index.js";
import { emit, room } from "../realtime/hub.js";
import { logger } from "../utils/logger.js";

export const astroNotificationView = (n) => ({ id: String(n._id), kind: n.kind, title: n.title, body: n.body, at: n.createdAt, read: !!n.read, link: n.link || undefined });

export async function notifyAstro(astrologerId, { kind = "system", title, body = "", link }) {
  try {
    const n = await AstroNotification.create({ astrologer: astrologerId, kind, title, body, link });
    emit(room.astro(astrologerId), "notification", astroNotificationView(n));
  } catch (err) {
    logger.error({ err: err.message, astrologerId, title }, "Failed to create astrologer notification");
  }
}
