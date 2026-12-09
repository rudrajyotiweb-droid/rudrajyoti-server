/**
 * Chat images: stored privately (key "private/consult/<sessionId>/<random>.<ext>") and only reachable
 * through signed, expiring links. Metadata (GPS, device) is stripped before saving.
 */
import mongoose from "mongoose";
import multer from "multer";
import { ApiError } from "../utils/ApiError.js";
import { randomToken } from "../utils/helpers.js";
import { stripImageMetadata } from "./chatSafety.js";
import { getConsultSettings } from "./consultSettings.js";
import { privateMediaUrl } from "./consultViews.js";
import { putFile, sniff } from "./media.js";

const MB = 1024 * 1024;
const EXT = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

/** Hard cap for the multipart parser; the admin setting (≤ this) is checked after. */
export const chatUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * MB, files: 1, fields: 5 } });

export async function saveChatImage(file, sessionId, side) {
  if (!file?.buffer?.length) throw ApiError.badRequest("No image uploaded");
  const cfg = await getConsultSettings();
  if (file.buffer.length > cfg.chatImageMaxMB * MB) throw new ApiError(413, `Image is larger than ${cfg.chatImageMaxMB} MB`);
  const type = sniff(file.buffer);
  if (!EXT[type]) throw ApiError.badRequest("Only JPG, PNG or WebP images can be shared");
  const key = `private/consult/${sessionId}/${randomToken(18)}.${EXT[type]}`;
  await putFile(key, stripImageMetadata(file.buffer, type), type, { kind: "image", session: String(sessionId), side });
  return { key, url: privateMediaUrl(key) };
}

/**
 * Accepts what the app sends back in chat:send (the signed URL, absolute or relative, or the key)
 * and returns the key — only if it belongs to this session and the file exists.
 */
export async function chatMediaKey(media, sessionId) {
  let path = String(media ?? "").trim();
  if (!path || path.length > 600) return null;
  const at = path.indexOf("/media/");
  if (at >= 0) path = path.slice(at + 7);
  path = path.split("?")[0].split("#")[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  const prefix = `private/consult/${sessionId}/`;
  if (!path.startsWith(prefix) || !/^[A-Za-z0-9/_.-]+$/.test(path) || path.includes("..")) return null;
  const exists = await mongoose.connection.db.collection("media.files").findOne({ filename: path }, { projection: { _id: 1 } });
  return exists ? path : null;
}
