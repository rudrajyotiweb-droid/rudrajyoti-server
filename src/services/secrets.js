/**
 * Small crypto helpers for the consultation add-on.
 *  - encrypt()/decrypt(): AES-256-GCM for data at rest (astrologer bank account numbers).
 *  - sign()/verifySig(): HMAC for short-lived private media links (chat images).
 *  - tempPassword(): readable random passwords for new astrologer accounts.
 */
import crypto from "node:crypto";
import { env } from "../config/env.js";

const KEY = env.dataKey;
const SIGN_KEY = crypto.createHmac("sha256", KEY).update("rudrajyoti:sign").digest();

export function encrypt(plain) {
  if (!plain) return "";
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const enc = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return `v1.${iv.toString("base64url")}.${c.getAuthTag().toString("base64url")}.${enc.toString("base64url")}`;
}

/** Returns "" when the value is empty or cannot be decrypted (wrong key / tampered). */
export function decrypt(token) {
  try {
    const [v, iv, tag, data] = String(token ?? "").split(".");
    if (v !== "v1" || !iv || !tag || !data) return "";
    const d = crypto.createDecipheriv("aes-256-gcm", KEY, Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
  } catch {
    return "";
  }
}

export const sign = (value) => crypto.createHmac("sha256", SIGN_KEY).update(String(value)).digest("base64url");

export function verifySig(value, sig) {
  const a = Buffer.from(sign(value));
  const b = Buffer.from(String(sig ?? ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789";
export function tempPassword(len = 10) {
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  // guarantee a digit so it passes the password rules
  return out.slice(0, -1) + String(crypto.randomInt(2, 10));
}
