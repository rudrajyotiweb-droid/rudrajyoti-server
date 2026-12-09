import crypto from "node:crypto";
import dotenv from "dotenv";
import { z } from "zod";

dotenv.config({ quiet: true });

const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const csv = z
  .string()
  .optional()
  .transform((v) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : []));

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    PORT: z.coerce.number().int().positive().default(5000),
    API_PUBLIC_URL: z.string().url().default("http://localhost:5000"),
    CLIENT_URL: z.string().url(),
    ADMIN_URL: z.string().url(),
    // Astrologer app (consultation add-on): CORS + links
    ASTROLOGER_URL: z.string().url().default("http://localhost:5175"),
    CORS_EXTRA_ORIGINS: csv,
    // testing only: accept requests and sockets from ANY origin (no cookies are used, tokens are Bearer)
    CORS_ALLOW_ALL: bool.default("false"),

    MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),

    JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
    JWT_REFRESH_SECRET: z.string().min(32, "JWT_REFRESH_SECRET must be at least 32 characters"),
    JWT_ADMIN_SECRET: z.string().min(32, "JWT_ADMIN_SECRET must be at least 32 characters"),
    JWT_ACCESS_TTL: z.string().default("15m"),
    JWT_ADMIN_TTL: z.string().default("8h"),
    REFRESH_TTL_DAYS: z.coerce.number().int().positive().default(30),
    // Astrologer app tokens. Required in production; in development it is derived from JWT_ADMIN_SECRET when empty.
    JWT_ASTRO_SECRET: z.string().optional().default(""),
    JWT_ASTRO_TTL: z.string().default("12h"),
    // AES-256 key (base64, 32 bytes) for astrologer bank account numbers. Required in production.
    DATA_ENC_KEY: z.string().optional().default(""),

    // Agora RTC (audio / video consultations). Empty = calls show "not configured"; chat still works.
    AGORA_APP_ID: z.string().trim().optional().default(""),
    AGORA_APP_CERTIFICATE: z.string().trim().optional().default(""),
    // Test-only: length of a billing "minute" in ms (lets the simulator run quickly). Ignored in production.
    CONSULT_MINUTE_MS: z.coerce.number().int().min(1000).max(60_000).optional(),

    OTP_PROVIDER: z.enum(["messagecentral", "console"]).default("console"),
    OTP_LENGTH: z.coerce.number().int().min(4).max(8).default(6),
    OTP_DEV_CODE: z.string().regex(/^\d{4,8}$/).default("123456"),
    MESSAGE_CENTRAL_CUSTOMER_ID: z.string().optional().default(""),
    MESSAGE_CENTRAL_PASSWORD: z.string().optional().default(""),
    MESSAGE_CENTRAL_EMAIL: z.string().optional().default(""),
    MESSAGE_CENTRAL_COUNTRY_CODE: z.string().regex(/^\d{1,4}$/).default("91"),
    MESSAGE_CENTRAL_FLOW_TYPE: z.enum(["SMS", "WHATSAPP"]).default("SMS"),

    PAYMENT_PROVIDER: z.enum(["payu", "mock"]).default("mock"),
    PAYU_MODE: z.enum(["test", "production"]).default("test"),
    PAYU_KEY: z.string().trim().optional().default(""),
    PAYU_SALT: z.string().trim().optional().default(""),
    // used when a devotee has no email on file (PayU requires one)
    PAYU_DEFAULT_EMAIL: z.string().email().default("payments@rudrajyoti.in"),

    MAX_IMAGE_MB: z.coerce.number().positive().default(8),
    MAX_VIDEO_MB: z.coerce.number().positive().default(80),

    SEED_ASSETS_DIR: z.string().default("../client-site/public/assets"),
    SEED_ADMIN_EMAIL: z.string().email().default("admin@rudrajyoti.in"),
    SEED_ADMIN_PASSWORD: z.string().optional().default(""),
    SEED_ADMIN_NAME: z.string().default("Super Admin"),

    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),
    TRUST_PROXY: bool.optional(),
  })
  .superRefine((e, ctx) => {
    const prod = e.NODE_ENV === "production";
    if (e.OTP_PROVIDER === "messagecentral" && (!e.MESSAGE_CENTRAL_CUSTOMER_ID || !e.MESSAGE_CENTRAL_PASSWORD))
      ctx.addIssue({ code: "custom", path: ["MESSAGE_CENTRAL_CUSTOMER_ID"], message: "MESSAGE_CENTRAL_CUSTOMER_ID and MESSAGE_CENTRAL_PASSWORD are required when OTP_PROVIDER=messagecentral" });
    if (e.PAYMENT_PROVIDER === "payu" && (!e.PAYU_KEY || !e.PAYU_SALT))
      ctx.addIssue({ code: "custom", path: ["PAYU_KEY"], message: "PAYU_KEY and PAYU_SALT are required when PAYMENT_PROVIDER=payu" });
    if (prod && e.OTP_PROVIDER === "console") ctx.addIssue({ code: "custom", path: ["OTP_PROVIDER"], message: "OTP_PROVIDER=console is not allowed in production" });
    if (e.JWT_ASTRO_SECRET && e.JWT_ASTRO_SECRET.length < 32) ctx.addIssue({ code: "custom", path: ["JWT_ASTRO_SECRET"], message: "JWT_ASTRO_SECRET must be at least 32 characters" });
    if (prod && !e.JWT_ASTRO_SECRET) ctx.addIssue({ code: "custom", path: ["JWT_ASTRO_SECRET"], message: "JWT_ASTRO_SECRET is required in production" });
    if (e.JWT_ASTRO_SECRET && [e.JWT_ACCESS_SECRET, e.JWT_REFRESH_SECRET, e.JWT_ADMIN_SECRET].includes(e.JWT_ASTRO_SECRET))
      ctx.addIssue({ code: "custom", path: ["JWT_ASTRO_SECRET"], message: "JWT_ASTRO_SECRET must be different from the other JWT secrets" });
    if (e.DATA_ENC_KEY && Buffer.from(e.DATA_ENC_KEY, "base64").length !== 32) ctx.addIssue({ code: "custom", path: ["DATA_ENC_KEY"], message: "DATA_ENC_KEY must be 32 random bytes in base64" });
    if (prod && !e.DATA_ENC_KEY) ctx.addIssue({ code: "custom", path: ["DATA_ENC_KEY"], message: "DATA_ENC_KEY is required in production" });
    if (!!e.AGORA_APP_ID !== !!e.AGORA_APP_CERTIFICATE) ctx.addIssue({ code: "custom", path: ["AGORA_APP_ID"], message: "Set both AGORA_APP_ID and AGORA_APP_CERTIFICATE (or neither)" });
    if (prod && e.PAYMENT_PROVIDER === "mock") ctx.addIssue({ code: "custom", path: ["PAYMENT_PROVIDER"], message: "PAYMENT_PROVIDER=mock is not allowed in production" });
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  // Fail fast with a readable list instead of crashing later with an obscure error
  console.error("\n✖ Invalid environment configuration:\n");
  for (const issue of parsed.error.issues) console.error(`  • ${issue.path.join(".") || "env"}: ${issue.message}`);
  console.error("\nCopy .env.example to .env and fill in the values.\n");
  process.exit(1);
}

const e = parsed.data;

/** "https://site.in" → also "https://www.site.in" (and the reverse), so the site works on both. Not for localhost/IPs. */
const withWww = (u) => {
  const url = u.replace(/\/+$/, "");
  const m = url.match(/^(https?:\/\/)(www\.)?([^/:]+)(:\d+)?$/i);
  if (!m || !m[3].includes(".") || /^[\d.]+$/.test(m[3])) return [url];
  return [url, `${m[1]}${m[2] ? "" : "www."}${m[3]}${m[4] ?? ""}`];
};

/** Dev-only fallback keys derived from an existing secret, so an older .env keeps working. Production requires real values. */
const derive = (label, len = 48) => crypto.createHmac("sha256", e.JWT_ADMIN_SECRET).update(`rudrajyoti:${label}`).digest().subarray(0, len);

export const env = {
  ...e,
  JWT_ASTRO_SECRET: e.JWT_ASTRO_SECRET || derive("astro-jwt").toString("base64url"),
  dataKey: e.DATA_ENC_KEY ? Buffer.from(e.DATA_ENC_KEY, "base64") : derive("data-enc", 32),
  agoraEnabled: !!(e.AGORA_APP_ID && e.AGORA_APP_CERTIFICATE),
  consultMinuteMs: e.NODE_ENV !== "production" && e.CONSULT_MINUTE_MS ? e.CONSULT_MINUTE_MS : 60_000,
  isProd: e.NODE_ENV === "production",
  isDev: e.NODE_ENV === "development",
  trustProxy: e.TRUST_PROXY ?? e.NODE_ENV === "production",
  corsAllowAll: e.CORS_ALLOW_ALL,
  corsOrigins: [...new Set([...withWww(e.CLIENT_URL), ...withWww(e.ADMIN_URL), ...withWww(e.ASTROLOGER_URL), ...e.CORS_EXTRA_ORIGINS.map((u) => u.replace(/\/+$/, ""))])],
};
