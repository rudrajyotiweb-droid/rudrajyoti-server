/**
 * Chat hygiene for consultations:
 *  - cleanText(): strips control and bidi-override characters (no invisible spoofing), trims, limits blank lines;
 *  - maskContacts(): legacy masker (chat now refuses contacts outright – see textGuard.js);
 *  - stripImageMetadata(): removes EXIF/XMP (GPS location, device) from JPEG, PNG and WebP photos.
 * Rendering is always as plain text in the apps (React escapes it), so no HTML is ever interpreted.
 */

// C0/C1 controls except \t \n, plus bidi overrides/isolates and zero-width joiners used for spoofing
const BAD_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

export function cleanText(raw, max = 2000) {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(BAD_CHARS, "")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim()
    .slice(0, max);
}

const MASK = "•••";
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const URL = /\b(?:https?:\/\/|www\.)[^\s]+/gi;
const DOMAIN = /\b[a-z0-9][a-z0-9-]{1,62}\.(?:com|in|net|org|co|io|me|app|xyz|info|link|ly|site|online|live|store|biz|us|uk)\b(?:\/[^\s]*)?/gi;
// Indian mobile numbers, optionally +91 / 0 prefixed, digits may be split by spaces or dashes.
// Birth dates/times ("12-05-1990 10:30") do not match because they do not start with 6–9 + 9 more digits.
const PHONE = /(?:\+?\s?9\s?1[\s-]*|\b0)?(?<!\d)[6-9](?:[\s-]?\d){9}(?!\d)/g;
// handles like "wa.me/…", "t.me/…", "@username" with social keywords
const SOCIAL = /\b(?:wa\.me|t\.me|telegram\.me|instagram\.com|fb\.me)\/\S+/gi;

export function maskContacts(text) {
  return String(text).replace(SOCIAL, MASK).replace(EMAIL, MASK).replace(URL, MASK).replace(DOMAIN, MASK).replace(PHONE, MASK);
}

/* ───────── image metadata ───────── */

function stripJpeg(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return buf;
  const parts = [buf.subarray(0, 2)];
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return buf; // malformed → keep original
    const marker = buf[i + 1];
    if (marker === 0xda) {
      parts.push(buf.subarray(i)); // start of scan: the rest is image data
      return Buffer.concat(parts);
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      parts.push(buf.subarray(i, i + 2));
      i += 2;
      continue;
    }
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return buf;
    // drop APP1 (EXIF/XMP), APP13 (IPTC/Photoshop) and comments; keep APP0 (JFIF), APP2 (ICC colour) etc.
    if (!(marker === 0xe1 || marker === 0xed || marker === 0xfe)) parts.push(buf.subarray(i, i + 2 + len));
    i += 2 + len;
  }
  return buf;
}

function stripPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) return buf;
  const parts = [buf.subarray(0, 8)];
  let i = 8;
  const drop = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"]);
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString("latin1", i + 4, i + 8);
    const end = i + 12 + len;
    if (end > buf.length) return buf;
    if (!drop.has(type)) parts.push(buf.subarray(i, end));
    i = end;
    if (type === "IEND") break;
  }
  return Buffer.concat(parts);
}

function stripWebp(buf) {
  if (buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WEBP") return buf;
  const chunks = [];
  let i = 12;
  while (i + 8 <= buf.length) {
    const type = buf.toString("latin1", i, i + 4);
    const len = buf.readUInt32LE(i + 4);
    const end = i + 8 + len + (len % 2);
    if (end > buf.length + 1) return buf;
    if (type !== "EXIF" && type !== "XMP ") chunks.push(Buffer.from(buf.subarray(i, Math.min(end, buf.length))));
    i = end;
  }
  // clear the EXIF (0x08) and XMP (0x04) flags in VP8X
  const vp8x = chunks.find((c) => c.toString("latin1", 0, 4) === "VP8X");
  if (vp8x) vp8x[8] &= ~0x0c;
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length + 4, 4);
  head.write("WEBP", 8, "latin1");
  return Buffer.concat([head, body]);
}

/** type = sniffed content type. Never throws; returns the original bytes if the file looks unusual. */
export function stripImageMetadata(buf, type) {
  try {
    if (type === "image/jpeg") return stripJpeg(buf);
    if (type === "image/png") return stripPng(buf);
    if (type === "image/webp") return stripWebp(buf);
  } catch {
    /* keep original */
  }
  return buf;
}
