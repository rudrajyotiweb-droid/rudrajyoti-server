/**
 * Text guard for consultations (chat, intake, reviews, astrologer profile).
 *
 *  - Phone numbers are ALWAYS refused. The scan normalises every way people try to sneak one through:
 *    Bengali/Devanagari/other Indic and full-width digits, number words in English/Hindi/Bengali (roman and
 *    native script, incl. "double nine"), separators of any kind ("98.76-54/32 10", "9 8 7 …"), O/l look-alikes
 *    next to digits ("98O0"), and – for chat – numbers split over consecutive messages (see PhoneSplitGuard).
 *    Valid dates and times (birth details!) are cut out first so "15/08/1992 07:45" never looks like a number.
 *  - Abusive language (English, Hindi, Bengali – roman and native script, leetspeak, f*ck, f u c k, fuuuck).
 *  - Emails, links and app hand-offs (WhatsApp/Telegram/…) – refused when the admin setting is on.
 *
 * Everything is refused (not masked) so the sender sees a clear message and nothing reaches the other side.
 */

/* ───────── normalisation ───────── */

// first code point of each Unicode decimal-digit block we care about (0–9 follow contiguously)
const DIGIT_ZEROS = [0x0660, 0x06f0, 0x07c0, 0x0966, 0x09e6, 0x0a66, 0x0ae6, 0x0b66, 0x0be6, 0x0c66, 0x0ce6, 0x0d66, 0x0de6, 0x0e50, 0x0ed0, 0x0f20, 0x1040, 0x17e0, 0x1810, 0xff10];

const nf = (s) => String(s ?? "").normalize("NFKC").toLowerCase();

function asciiDigits(s) {
  // keycap emoji (9️⃣) and variation selectors would otherwise split a run
  return s.replace(/[︀-️⃣]/g, "").replace(/\p{Nd}/gu, (c) => {
    const cp = c.codePointAt(0);
    if (cp <= 0x39) return c;
    for (const z of DIGIT_ZEROS) if (cp >= z && cp < z + 10) return String(cp - z);
    return c;
  });
}

const words = (list) => list.map((w) => nf(w));

/* ───────── phone numbers ───────── */

const NUM_WORDS = new Map();
const addNums = (digit, list) => words(list).forEach((w) => NUM_WORDS.set(w, String(digit)));
addNums(0, ["zero", "oh", "o", "shunya", "shoonya", "sunya", "shunyo", "shunno", "sunno", "shunyo", "শূন্য", "শুন্য", "শূণ্য", "शून्य", "सुन्न", "शुन्य"]);
addNums(1, ["one", "won", "ek", "aek", "এক", "एक"]);
addNums(2, ["two", "do", "dui", "doo", "দুই", "দু", "दो"]);
addNums(3, ["three", "teen", "tin", "tiin", "তিন", "तीन"]);
addNums(4, ["four", "char", "chaar", "চার", "चार"]);
addNums(5, ["five", "panch", "paanch", "pach", "পাঁচ", "পাচ", "पांच", "पाँच"]);
addNums(6, ["six", "chhe", "chhah", "chah", "che", "chhey", "choy", "chhoy", "chhoe", "chhoi", "ছয়", "ছয়", "ছ", "छह", "छः", "छे", "छै"]);
addNums(7, ["seven", "saat", "sat", "shat", "সাত", "सात"]);
addNums(8, ["eight", "aath", "aat", "ath", "আট", "आठ"]);
addNums(9, ["nine", "niner", "nau", "nao", "noy", "noi", "নয়", "নয়", "নয়", "नौ"]);
const TENS = new Map([["twenty", "2"], ["thirty", "3"], ["forty", "4"], ["fourty", "4"], ["fifty", "5"], ["sixty", "6"], ["seventy", "7"], ["eighty", "8"], ["ninety", "9"]]);
const MULTI = new Map(words(["double", "dubble", "dabal", "dobol", "ডাবল", "डबल"]).map((w) => [w, 2]).concat(words(["triple", "tripple", "ট্রিপল", "ट्रिपल"]).map((w) => [w, 3])));

const BREAK = " ¤ "; // "¤" is a symbol, not a separator: see tokenizer

/** Replace genuine dates and times with a hard break so birth details never join into a "number". */
function cutDatesTimes(s) {
  const okDM = (a, b) => (a >= 1 && a <= 31 && b >= 1 && b <= 12) || (b >= 1 && b <= 31 && a >= 1 && a <= 12);
  return s
    .replace(/(?<!\d)(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})(?!\d)/g, (m, y, mo, d) => (+y >= 1900 && +y <= 2099 && +mo >= 1 && +mo <= 12 && +d >= 1 && +d <= 31 ? BREAK : m))
    .replace(/(?<!\d)(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})(?!\d)/g, (m, a, b, y) => (okDM(+a, +b) && (y.length === 2 || (+y >= 1900 && +y <= 2099)) ? BREAK : m))
    .replace(/(?<!\d)(\d{1,2}):(\d{2})(?::(\d{2}))?(?!\d)/g, (m, h, mi, se) => (+h <= 23 && +mi <= 59 && (se == null || +se <= 59) ? BREAK : m))
    .replace(/(?<!\d)(\d{1,2})\.(\d{2})(?=\s*(?:am|pm|a\.m|p\.m))/g, (m, h, mi) => (+h <= 12 && +mi <= 59 ? BREAK : m));
}

/** O/o and l/I/| right next to digits are almost always obfuscated 0 and 1 ("98O0", "9l23"). */
function lookAlikes(s) {
  let prev;
  do {
    prev = s;
    s = s.replace(/(?<=\d[\s.-]?)[oO](?![a-z])|(?<![a-z])[oO](?=[\s.-]?\d)/g, "0").replace(/(?<=\d[\s.-]?)[lI|](?![a-z])|(?<![a-z])[lI|](?=[\s.-]?\d)/g, "1");
  } while (s !== prev);
  return s;
}

/**
 * Splits (normalised) text into "digit runs": digits / number words joined by any separators (spaces, punctuation, emoji),
 * broken only by ordinary words or a date/time. Returns { runs: [{ digits, atStart, atEnd }] }.
 */
function digitRuns(s) {
  const runs = [];
  let cur = null;
  let mult = 1;
  let tens = null;
  let sawContent = false; // anything before the current run that was not a separator
  const push = (d) => {
    if (!cur) cur = { digits: "", atStart: !sawContent, atEnd: false };
    if (tens) {
      // "ninety eight" → 98, "ninety" alone → 90
      cur.digits += /^[1-9]$/.test(d) ? tens + d : tens + "0" + d;
      tens = null;
      return;
    }
    cur.digits += d[0].repeat(mult) + d.slice(1);
    mult = 1;
  };
  const flushTens = () => {
    if (tens) {
      if (!cur) cur = { digits: "", atStart: !sawContent, atEnd: false };
      cur.digits += tens + "0";
      tens = null;
    }
  };
  const end = () => {
    flushTens();
    if (cur) runs.push(cur);
    cur = null;
    mult = 1;
    sawContent = true;
  };
  for (const [, num, word] of s.matchAll(/(\d+)|([\p{L}\p{M}]+)|[^\d\p{L}\p{M}]/gsu)) {
    if (num) push(num);
    else if (word) {
      if (NUM_WORDS.has(word)) push(NUM_WORDS.get(word));
      else if (MULTI.has(word)) mult = MULTI.get(word);
      else if (TENS.has(word)) {
        flushTens();
        tens = TENS.get(word);
      } else end();
    }
    // anything else (space, punctuation, emoji…) is a separator
  }
  flushTens();
  if (cur) {
    cur.atEnd = true;
    runs.push(cur);
  }
  return runs;
}

// Indian mobile (10 digits from 6–9) anywhere in a run, or an 11-digit 0-prefixed landline/mobile
const PHONE_IN_DIGITS = /[6-9]\d{9}|0[1-9]\d{9}/;
const hasPhoneDigits = (d) => PHONE_IN_DIGITS.test(d);

function scanRuns(text) {
  // dates/times became "¤" breaks; each piece is scanned on its own
  const pieces = cutDatesTimes(lookAlikes(asciiDigits(nf(text)))).split("¤");
  const all = [];
  pieces.forEach((p, i) => {
    const runs = digitRuns(p);
    runs.forEach((r) => {
      if (i > 0) r.atStart = false;
      if (i < pieces.length - 1) r.atEnd = false;
      all.push(r);
    });
  });
  return all;
}

export function containsPhone(text) {
  return scanRuns(text).some((r) => hasPhoneDigits(r.digits));
}

/**
 * Remembers the trailing digits each sender left at the end of their last messages, so
 * "98765" + "43210" (or one digit per message) is refused too. In-memory, per session+side, 5 minutes.
 */
export class PhoneSplitGuard {
  constructor({ ttlMs = 5 * 60_000, keep = 16 } = {}) {
    this.ttl = ttlMs;
    this.keep = keep;
    this.map = new Map();
  }
  /** Returns true if this message (alone or joined with the sender's previous ones) contains a phone. */
  check(key, text) {
    const runs = scanRuns(text);
    if (runs.some((r) => hasPhoneDigits(r.digits))) return true;
    const prev = this.map.get(key);
    const tail = prev && Date.now() - prev.at < this.ttl ? prev.digits : "";
    const first = runs[0];
    if (tail && first?.atStart && hasPhoneDigits(tail + first.digits)) return true;
    return false;
  }
  /** Call after the message was accepted. */
  remember(key, text) {
    const runs = scanRuns(text);
    const prev = this.map.get(key);
    const tail = prev && Date.now() - prev.at < this.ttl ? prev.digits : "";
    const last = runs.at(-1);
    let digits = "";
    if (last?.atEnd) digits = runs.length === 1 && last.atStart ? tail + last.digits : last.digits;
    if (digits) this.map.set(key, { digits: digits.slice(-this.keep), at: Date.now() });
    else this.map.delete(key);
    if (this.map.size > 5000) for (const [k, v] of this.map) if (Date.now() - v.at > this.ttl) this.map.delete(k);
  }
  forget(prefix) {
    for (const k of this.map.keys()) if (k.startsWith(prefix)) this.map.delete(k);
  }
}

/* ───────── emails, links, app hand-offs ───────── */

const EMAIL = /[\p{L}0-9._%+-]+\s*(?:@|\(at\)|\[at\]|\sat\s)\s*[\p{L}0-9-]+\s*(?:\.|\(dot\)|\[dot\]|\sdot\s)\s*(?:com|in|net|org|co|me|io)\b/iu;
const URL = /\b(?:https?:\/\/|www\.)\S+/i;
const DOMAIN = /\b[a-z0-9][a-z0-9-]{1,62}\s?\.\s?(?:com|in|net|org|co|io|me|app|xyz|info|link|ly|site|online|live|store|biz|us|uk)\b/i;
const SOCIAL = /\b(?:wa\.me|t\.me|telegram\.me|instagram\.com|fb\.me|fb\.com)\b/i;
const APP_WORDS = words([
  "whatsapp", "whatsap", "watsapp", "watsap", "whtsapp", "whtsap", "watsup", "whatsup", "wtsapp", "whatapp", "telegram", "instagram", "insta", "snapchat", "gmail", "hotmail", "yahoo", "skype", "imo", "messenger",
  "হোয়াটসঅ্যাপ", "হোয়াটসঅ্যাপ", "হোয়াটস্যাপ", "হোয়াটসআপ", "টেলিগ্রাম", "ইনস্টাগ্রাম", "জিমেইল",
  "व्हाट्सएप", "व्हाट्सऐप", "वॉट्सऐप", "वाट्सएप", "टेलीग्राम", "इंस्टाग्राम", "जीमेल",
]);
const CONTACT_PHRASES = words([
  "phone number", "phone no", "phone nambar", "ph no", "mobile number", "mobile no", "mobile nambar", "mob no", "contact number", "contact no", "personal number", "whatsapp number", "whatsapp no", "email id", "mail id",
  "ফোন নম্বর", "ফোন নাম্বার", "ফোন নং", "মোবাইল নম্বর", "মোবাইল নাম্বার", "মোবাইল নং",
  "फोन नंबर", "फ़ोन नंबर", "मोबाइल नंबर", "फोन नम्बर", "मोबाइल नम्बर",
]);

export function containsContact(text) {
  const s = nf(text);
  if (EMAIL.test(s) || URL.test(s) || DOMAIN.test(s) || SOCIAL.test(s)) return true;
  const flat = ` ${s.replace(/[^\p{L}\p{M}\p{Nd}]+/gu, " ").trim()} `;
  if (CONTACT_PHRASES.some((p) => flat.includes(` ${p.replace(/[^\p{L}\p{M}\p{Nd}]+/gu, " ")} `))) return true;
  for (const t of s.match(/[\p{L}\p{M}]+/gu) || []) if (APP_WORDS.includes(t)) return true;
  return false;
}

/* ───────── abusive language ───────── */

// matched as whole words only (short or ambiguous)
const EXACT = new Set(words([
  "ass", "arse", "arsehole", "dick", "dicks", "cock", "cocks", "shit", "shits", "shitty", "tits", "titty", "wtf", "stfu", "mf", "mfs", "mc", "bc", "bsdk", "bkl", "mkc", "tmkc", "mkb", "bhosdk", "bhsdk",
  "saala", "sala", "saale", "shala", "shalar", "salar", "magi", "maagi", "magir", "khanki", "chut", "choot", "chooth", "lund", "loda", "lauda", "lawda", "lavda", "lodu", "laude", "lawde", "lavde", "gaand", "gand", "gandu", "gaandu",
  "kamina", "kamine", "kameena", "kameene", "kaminey", "kutiya", "jhant", "jhaant", "jhatu", "jhaatu", "chodu", "suorer", "shuorer", "shuyorer", "shuor", "harami", "haramkhor", "randi", "randwa", "bhadwa", "bhadwe", "bhadva", "chinal", "chhinal",
  "চুত", "গুদ", "পোঁদ", "বাল", "ধোন", "বাঁড়া", "শালা", "শালার", "মাগি", "মাগী", "মাগীর", "মাগির", "খানকি", "খানকির", "খানকী", "হারামি", "হারামী", "বেশ্যা", "জারজ", "চোদনা", "চুদব", "চুদে", "চুদি", "চুদির", "চুদিরভাই", "শুয়োর", "শুয়োরের", "শুওরের",
  "साला", "साले", "साली", "लंड", "लण्ड", "गांड", "गाँड", "गांडू", "गाँडू", "चूत", "रंडी", "रण्डी", "हरामी", "कमीना", "कमीने", "कुतिया", "भड़वा", "भडवा", "छिनाल", "चोदू", "झांटू", "झाटू",
]));
// matched anywhere inside a word (long and unambiguous)
const ANY = words([
  "fuck", "fuk", "fuq", "phuck", "fck", "motherf", "cunt", "bitch", "biatch", "whore", "slut", "pussy", "bastard", "asshole", "arsehole", "dickhead", "bullshit", "horseshit", "dumbass", "jackass", "nigger", "nigga", "faggot", "retard",
  "chutiy", "chutia", "chootiy", "chutiye", "madarch", "maderch", "madarc", "behench", "bhench", "benchod", "bhosd", "bhosad", "bokachod", "bokachoda", "chudai", "chodon", "chudir", "haramzad", "haramjad", "haramkhor", "randibaaz", "khankir", "khankimagi", "chutmarani", "chudmarani",
  "চুতিয়া", "বোকাচোদ", "মাদারচোদ", "বোকাচুদ", "চুতমারানি", "হারামজাদা", "হারামখোর", "চোদাচুদি",
  "चूतिया", "चुतिया", "चूतिये", "चुतिये", "मादरचोद", "बहनचोद", "बहनचोद", "भेनचोद", "बेहनचोद", "भोसड", "भोसड़", "हरामज़ादा", "हरामजादा", "हरामखोर", "लौड़", "लौड", "लोड़ा", "चुदाई",
]);
const PHRASES = words([
  "teri maa ki", "teri ma ki", "teri maa ka", "teri behen ki", "teri bhen ki", "tor maa ke", "tor ma ke", "tor mayer", "tor maayer", "tor mar", "tor baper", "maa chod", "ma chod", "maa ki chut", "son of a bitch",
  "kuttar bachcha", "kuttar bacha", "kutte ki aulad", "kutte ka bachcha", "kutte ka baccha", "suar ki aulad", "suar ka bachcha", "suorer bachcha", "shuorer bacha",
  "তোর মায়ের", "তোর মাকে", "তোর বাপের", "কুত্তার বাচ্চা", "শুয়োরের বাচ্চা", "শুয়োরের বাচ্চা",
  "तेरी माँ की", "तेरी मां की", "तेरी बहन की", "कुत्ते की औलाद", "कुत्ते का बच्चा", "सूअर की औलाद",
]);
const STAR_TARGETS = words(["fuck", "fucker", "fucking", "bitch", "cunt", "shit", "chutiya", "madarchod", "bhenchod", "behenchod", "bhosdike", "bokachoda", "asshole", "bastard", "whore", "pussy", "harami", "haramzada"]);
const LEET = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b", "@": "a", $: "s", "!": "i" };
const squeeze = (w) => w.replace(/(.)\1+/gu, "$1");
const EXACT_SQ = new Set([...EXACT].map(squeeze).filter((w) => [...w].length >= 4));
const ANY_SQ = ANY.map(squeeze).filter((w) => [...w].length >= 4);

function abuseWord(t) {
  const v3 = t.replace(/(.)\1{2,}/gu, "$1$1"); // fuuuuck → fuuck, assss → ass
  const sq = squeeze(t);
  if (EXACT.has(t) || EXACT.has(v3) || EXACT_SQ.has(sq)) return true;
  if (ANY.some((a) => t.includes(a) || v3.includes(a)) || ANY_SQ.some((a) => sq.includes(a))) return true;
  if (t.includes("*") && [...t.replace(/\*/g, "")].length >= 2) {
    // f*ck, f**k, b*tch, ch*tiya: each "*" run hides 1–3 letters
    const body = t.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, "\\p{L}{1,3}");
    const whole = new RegExp(`^${body}$`, "u");
    const start = new RegExp(`^${body}`, "u");
    if ([...EXACT].some((w) => whole.test(w)) || STAR_TARGETS.some((w) => start.test(w))) return true;
  }
  return false;
}

export function containsAbuse(text) {
  let s = nf(text);
  // leetspeak only inside words that also have letters (keeps "5 minutes" intact – harmless either way)
  s = s.replace(/[\p{L}\p{M}0-9@$!*]+/gu, (w) => (/\p{L}/u.test(w) ? w.replace(/[0-9@$!]/g, (c) => LEET[c] ?? c) : w));
  // "f u c k", "f.u.c.k", "b-i-t-c-h" → joined
  s = s.replace(/(?<![\p{L}\p{M}])(?:\p{L}[\s._\-]+){2,}\p{L}(?![\p{L}\p{M}])/gu, (m) => ` ${m.replace(/[\s._\-]+/g, "")} `);
  const flat = ` ${s.replace(/[^\p{L}\p{M}*]+/gu, " ").replace(/\s+/g, " ").trim()} `;
  if (PHRASES.some((p) => flat.includes(` ${p} `) || flat.includes(` ${p}`))) return true;
  for (const t of flat.trim().split(" ")) if (t && abuseWord(t)) return true;
  return false;
}

/* ───────── one call for routes ───────── */

export const MESSAGES = {
  PHONE_BLOCKED: "Phone numbers can't be shared here. Please keep the conversation on RudraJyoti.",
  CONTACT_BLOCKED: "Emails, links and other apps can't be shared here. Please keep the conversation on RudraJyoti.",
  ABUSIVE: "Please keep it respectful — abusive words aren't allowed.",
};

/** Returns { code, message } for the first problem, or null. */
export function textProblem(text, { contacts = true } = {}) {
  if (!text) return null;
  if (containsPhone(text)) return { code: "PHONE_BLOCKED", message: MESSAGES.PHONE_BLOCKED };
  if (contacts && containsContact(text)) return { code: "CONTACT_BLOCKED", message: MESSAGES.CONTACT_BLOCKED };
  if (containsAbuse(text)) return { code: "ABUSIVE", message: MESSAGES.ABUSIVE };
  return null;
}

/** zod helper: z.string().superRefine(guardRefine) */
export function guardRefine(value, ctx) {
  const p = textProblem(value);
  if (p) ctx.addIssue({ code: "custom", message: p.message, params: { guard: p.code } });
}
