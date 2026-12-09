# Rudra Jyoti — Backend API

Express 5 + MongoDB (Mongoose) API for the devotee site (`client-site`) and the admin panel (`admin-site`).
Phone OTP via **Message Central**, payments via **PayU**, images and videos stored **in MongoDB (GridFS)**.

## Run

```bash
pnpm install
cp .env.example .env      # fill in the values (a working .env for this project already exists)
pnpm seed                 # upload client-site images to the DB + insert the catalog + first super admin
pnpm dev                  # http://localhost:5000  (auto-restarts on file changes)
pnpm start                # production
```

Health check: `GET /health` → `{ status: "ok", db: "connected" }`.

| Script | What it does |
|---|---|
| `pnpm seed` | Idempotent. Inserts what is missing; never overwrites edits made in the admin. |
| `pnpm seed:fresh` | Wipes **catalog & content** (pujas, temples, products, banners, pages, coupons, settings…) and reseeds. Users, bookings, orders and payments are kept. |
| `pnpm seed:dates` | Moves the seeded demo pujas & chadhavas to upcoming dates again and reopens the auto-closed ones (`-- --shift 0` = exact seed offsets; default is 3 days later). Nothing else is touched. |
| `pnpm create-admin -- --email a@b.in --password "…" --name "Admin"` | Reset the admin password (or create the admin account) from the command line, e.g. if the password is forgotten. |

First admin login: `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` from `.env`. **Change the password** after the first sign-in (Admin → Settings → My account) and turn on 2FA there.

## Going live: Message Central + PayU

Both run in a safe test mode until you add keys (production refuses to start in test mode):

| Feature | Test mode (`.env`) | Live |
|---|---|---|
| OTP | `OTP_PROVIDER=console` — the OTP is `OTP_DEV_CODE` (default `123456`) and is printed in the server log | `OTP_PROVIDER=messagecentral` + `MESSAGE_CENTRAL_CUSTOMER_ID`, `MESSAGE_CENTRAL_PASSWORD` (plain password; it is Base64-encoded for you). `MESSAGE_CENTRAL_FLOW_TYPE=SMS` or `WHATSAPP`. |
| Payments | `PAYMENT_PROVIDER=mock` — the site shows a "TEST MODE" confirm dialog instead of a gateway | `PAYMENT_PROVIDER=payu` + `PAYU_KEY`, `PAYU_SALT` (Salt **version 1**) and `PAYU_MODE` (`test` → test.payu.in, `production` → secure.payu.in; test and live keys are different). |

PayU flow (Hosted Checkout): checkout returns signed form fields (SHA-512 hash; the salt never leaves the server) → the browser POSTs them to PayU's `_payment` page → PayU posts the result to `/api/v1/payments/payu/callback` (used as both `surl` and `furl`; the reverse hash is checked) → the API asks PayU's **`verify_payment` API** (the source of truth) and checks the amount before marking anything paid, then redirects the devotee to the site's `/payment/status` page. A background job every 5 minutes re-checks payments that never got a callback (closed tab, lost network), expires abandoned ones after 3 hours, and polls pending refunds. Refunds use `cancel_refund_transaction`. `API_PUBLIC_URL` must be the public HTTPS URL of this API so PayU can reach the callback, and `CLIENT_URL` must be the website so the devotee is sent back to it.

## Environment

Every variable is documented in `.env.example` and validated at start-up (`src/config/env.js`); a missing or invalid value stops the server with a readable message instead of failing later. Generate secrets with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

MongoDB Atlas: allow the server's IP in **Network Access**, otherwise the API exits with "Could not connect to MongoDB".

## API overview (`/api/v1`)

Responses are `{ data, meta? }`; errors are `{ error: { code, message, details? } }` with a proper HTTP status.

**Public** — `GET /site`, `/home`, `/pujas`, `/pujas/:slug`, `/chadhava`, `/chadhava/:slug`, `/temples`, `/temples/:slug`, `/categories`, `/products`, `/products/:slug`, `/addons`, `/reviews`, `/faqs`, `/pages/:slug`, `/posts`, `/search?q=`; `POST /contact`, `POST /events` (anonymous funnel/traffic counters).

**Auth (devotee)** — `POST /auth/otp/send`, `/auth/otp/verify` → access token (15 min) + rotating refresh token (30 days), `POST /auth/refresh`, `/auth/logout`, `GET /auth/me`.

**Account** — profile, family, addresses, wishlist, bookings, orders (cancel / return), notifications, support tickets, reviews (only after a performed puja / delivered order).

**Checkout** — `POST /checkout/coupon`, `/checkout/puja`, `/checkout/chadhava`, `/checkout/order` (online or COD), `/checkout/retry`. Prices, coupons, stock and shipping are always computed on the server.

**Payments** — `POST /payments/verify`, `GET /payments/:orderId`, `POST /payments/payu/callback`, `POST /payments/mock/complete` (test mode only).

**Admin** (`/admin`, JWT, every change written to the audit log) — auth + TOTP 2FA, dashboard, alerts, counts, reports, CRUD for pujas (duplicate, cancel-with-refunds, master video), chadhava, temples, add-ons, categories, products (+ stock adjustments & inventory log), bookings (status, bulk status, cancel + refund, per-booking video), orders (status flow, AWB, bulk), payments (sync, full/partial refunds), customers (block, notes), coupons, banners (+ reorder), reviews, tickets, pages, posts, FAQs, home page config, settings, push/in-app campaigns, media library uploads.

**Media** — `GET /media/<key>` streams images and videos from GridFS with ETag, caching and HTTP Range (video seeking).

## Astrologer consultations (chat · audio · video · wallet)

Add-on described in `../ASTROLOGER_CONSULT_PROMPT.md`; design choices in `DECISIONS.md` (C-B1 … C-B18).

| Script | What it does |
|---|---|
| `pnpm consult:sim` | End-to-end test on a throw-away **in-memory** MongoDB (your database is never touched): recharge → chat → per-minute billing → low balance → recharge mid-session → settlement → refunds → payouts, calls, timeouts, races, network drops, restart recovery, authorization, ledger invariant. First run downloads a MongoDB binary (~1 min). |
| `pnpm seed:consult` | Development only: 8 demo astrologers (login `9000000010` … `9000000017`, password `Jyotish@2026`). `-- --phone 98xxxxxxxx` gives that devotee ₹500; `-- --remove` deletes the demo astrologers. |

**Needs:** a MongoDB **replica set** (every Atlas cluster is one) because wallet moves use transactions; WebSockets on the API host (Socket.IO falls back to long-polling on a single instance); HTTPS on the sites for camera/microphone; `ASTROLOGER_URL`, `JWT_ASTRO_SECRET`, `DATA_ENC_KEY` and the Agora keys in `.env` (see `.env.example`). Create the Agora project in **Secured mode (App ID + App Certificate)**.

**Public** — `GET /astrologers?q&skill&language&channel&online&sort&page`, `/astrologers/presence`, `/astrologers/:slug`, `/astrologers/:slug/reviews`, `/consult/config`.

**Devotee** (Bearer devotee token) — `GET /wallet`, `/wallet/txns`; `POST /wallet/recharge { amount, returnTo? }` (returns the same `checkout` as other payments; `/payments/:orderId` then includes `wallet { credited, balance, returnTo }`), `/wallet/recharge/retry`; `POST /consult { astrologerId, channel, intake }`, `GET /consult/active`, `/consult/last-intake`, `/consult/history`, `/consult/:id`, `/consult/:id/messages?before`; `POST /consult/:id/cancel`, `/consult/:id/end`, `/consult/:id/media` (multipart `file`), `GET /consult/:id/rtc-token`, `POST /consult/:id/review`.

**Astrologer** (`/astro`, Bearer astrologer token) — `POST /auth/login { identifier, password }`, `/auth/change-password`, `/auth/logout`; `GET/PATCH /me`, `GET /settings`, `GET/POST /presence`, `GET /dashboard`, `/sessions`, `/sessions/:id`, `/consult/active`, `/consult/:id`, `POST /consult/:id/accept|reject|end`, `GET /consult/:id/messages`, `POST /consult/:id/media`, `GET /consult/:id/rtc-token`, `GET /earnings`, `/earnings/txns`, `GET/POST /payouts`, `GET /reviews`, `POST /reviews/:id/reply`, `GET /notifications`, `POST /notifications/read-all`.

**Admin** — `/admin/astrologers` (CRUD, `reset-password` → temp password shown once, `suspend`, `activate`, `:id/sessions`, `:id/reviews`), `/admin/consult/sessions` (+ `live`, `:id`, `:id/force-end`, `:id/refund`), `/admin/consult/dashboard`, `/admin/consult/reports`, `/admin/wallets` (+ `:id/txns`, `:id/adjust`), `/admin/wallet-recharges`, `/admin/payouts` (+ `approve|pay|reject`), `/admin/astrologer-reviews`, `GET/PUT /admin/settings/consultation`. `/admin/counts` also returns `liveSessions`, `payouts`, `astroReviews`.

**Socket.IO** (`/socket.io`, `io(API_URL, { auth: { token } })`, devotee or astrologer token; no token = presence only). Client → server with ack (`{ …result }` or `{ error: { code, message } }`): `session:join`, `chat:send { sessionId, clientId, type, text?, media? }`, `chat:typing`, `chat:read { sessionId, upTo }`, `call:joined`, `call:left`. Server → client: `consult:incoming` (astrologer), `consult:accepted|rejected|missed|cancelled`, `session:started|tick|low_balance|extended|ended`, `peer:status`, `chat:message|typing|read`, `presence:update`, `wallet:updated`, `notification` (astrologer). A connect error with `data.code = "TOKEN_EXPIRED"` means: refresh the token and reconnect.

## Reliability & security

- Fails fast on bad config; retries the DB connection; graceful shutdown on SIGINT/SIGTERM; `unhandledRejection` is logged instead of crashing; returns 503 while the DB is down.
- One central error handler maps validation, duplicate-key, cast, upload-size, JWT and DB errors to clean responses — stack traces never reach clients in production.
- Every input is validated with zod; `$`/`.` keys are stripped from bodies (NoSQL injection); helmet, CORS allow-list, compression and rate limits (global, auth, OTP, payments, contact).
- OTP: 30 s resend cooldown, 5 sends/hour and 5 attempts per code, per phone.
- Payments: idempotent state transitions (conditional updates), amount verification, atomic stock reservation with release on failure/expiry, atomic refund guard against double refunds.
- Admin: bcrypt passwords, lockout after 5 failed logins, optional TOTP 2FA, token revocation on password/role change.
- Uploads: type detected from file bytes (not the browser's claim), size limits from `.env`.

## Structure

```
src/server.js           start-up, DB connect, graceful shutdown
src/app.js              middleware stack, /health, /media, /api/v1
src/config/             env validation, MongoDB connection
src/models/             Mongoose schemas (user, admin, catalog, commerce, content)
src/routes/             public, auth, account, checkout, payments, admin/*
src/services/           messageCentral, otp, payu, payments, pricing, media (GridFS), settings, notify, audit, tokens
src/jobs/reconcile.js   payment reconciliation, booking auto-close at cutoff, refund status polling
src/seed/               data.json (extracted from client-site/src/data) + seed.js
src/scripts/            createAdmin.js
```
