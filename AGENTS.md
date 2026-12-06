# Repository Rules & Engineering Handbook (`photobooth-payments`)

This repository implements an all-in-one, multi-booth self-service photobooth platform (inspired by Boothlab v3.0):

- **Central Service (`src/server/`)**: Node.js 22 (ESM), Express 5, SQLite (`better-sqlite3`, WAL mode), Stripe PaymentIntents (Thai PromptPay), self-hosted media storage (`/app/data/media`), Branded Download Portal (`/d/:token`), and SMTP/Resend email delivery. Deployed on a VPS via Docker Compose + Caddy behind Cloudflare HTTPS (`Full (Strict)`).
- **Admin Dashboard (`web/admin/`)**: React + Vite (TypeScript) SPA compiled to `dist/admin/` and served by the Central Service.
- **Windows Booth Bridge (`src/bridge/`)**: Lightweight Node.js loopback service (`127.0.0.1:8181`) with **zero native SQLite/C++ dependencies**, handling local asset caching, readiness preflight, optional USB DSLR capture (`digiCamControl` / CLI), silent Windows photo printing, and resilient media upload/retry queues.
- **Kiosk Studio (`web/kiosk/`)**: React + Vite (TypeScript) full-screen touch SPA compiled to `dist/kiosk/` and served locally by the Booth Bridge for `Chromium --kiosk`.

---

## Non-Negotiable Invariants

### 1. Payment & Money Integrity
- **Integer satang only**: Every monetary value in DB, API, and calculations is an integer in THB satang (`100 THB = 10000`). Never use floating-point baht arithmetic on the server.
- **Server-calculated pricing**: The kiosk sends only `frameId`, `extraPrints`, and optional `voucherCode` / `ticketCode`. The server computes `base_amount + extra_print_amount - discount_amount` from authoritative DB rows.
- **Signed webhook is the single source of truth for PromptPay**: Never trust client-side payment callbacks. Verify Stripe signatures on the unmodified raw body (`express.raw()`). Validate amount, currency (`thb`), `order_id`, and `booth_id` metadata.
- **Never swallow paid-after-cancel**: If a `payment_intent.succeeded` webhook updates `0` rows because the order was already marked `expired` or `failed`, flag the order as `paid_after_cancel` and log a high-severity alert — never silently ignore and return `200` without recording the anomaly.
- **Atomic voucher & ticket redemption**: Vouchers (`free`, `fixed`, `percent`) and single-use cashier tickets MUST be validated and incremented/redeemed inside a single SQLite `db.transaction(...)` with `WHERE` guards preventing double redemption.
- **Strict state machine**: Fulfillment transitions are enforced in SQL `WHERE` clauses. A `completed` order must never regress to `capturing`, `ready`, or `failed`.

### 2. Security & Secret Boundaries
- **Secret isolation**:
  - `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `ADMIN_TOKEN`, and SMTP/Resend keys live **only on the Central Server** (never on booth PCs, never in frontend bundles, never committed to git).
  - Booth PCs hold only their own single-booth `BOOTH_TOKEN` (stored as SHA-256 hash on the server) and optional local camera/printer settings.
- **Auth hardening**:
  - Compare `ADMIN_TOKEN` by hashing both sides (`sha256`) before `crypto.timingSafeEqual` so token length never leaks via timing.
  - Enforce minimum secret entropy (`ADMIN_TOKEN >= 32 chars`) and `https://` for `PUBLIC_BASE_URL` and `CENTRAL_API_URL` in production.
  - Admin web sessions use `HttpOnly; Secure; SameSite=Strict` cookies (never store master `ADMIN_TOKEN` in `localStorage` or `sessionStorage`).
  - Send `Cache-Control: no-store` on all `/api/*` responses (especially one-time booth token creation/rotation).
- **Proxy & network hygiene**:
  - Central Express app disables `x-powered-by`, sets security headers (`CSP`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`), applies rate limiting keyed on trusted `CF-Connecting-IP` behind Caddy/Cloudflare, and returns JSON for all API errors (never HTML stack traces).
  - Booth Bridge binds strictly to `127.0.0.1`, validates the `Host` header against DNS rebinding, and rejects non-loopback DSLR camera endpoints.
  - Guest download tokens must be at least 128-bit cryptographically random (`crypto.randomBytes(16).toString('base64url')`).

### 3. Kiosk & Hardware Reliability
- **Inline PromptPay QR only**: Display Stripe PromptPay QR directly inside the Kiosk UI. Never open external browser popups (`window.open`) or redirect the kiosk away from `http://127.0.0.1:8181`.
- **Preflight readiness before payment**: Block new orders on the Kiosk if the Central Server is unreachable, a session is already active, or the configured camera/printer is unavailable.
- **No infinite hangs or deadlocks**:
  - Every outbound `fetch()` on the Booth Bridge MUST set `AbortSignal.timeout(...)`.
  - Session media uploads and completion reports MUST use a persistent local retry queue so transient venue internet drops never lose guest photos.
  - Kiosk polling must remain active through payment and fulfillment terminal states, and always provide a safe recovery/reset path back to the Welcome screen.
- **Zero native C++ addons on Windows booths**: Keep `src/bridge/` independent of `better-sqlite3` and `stripe` so booth PCs install cleanly without Visual Studio Build Tools.

### 4. Database, Timezone & Operations
- **SQLite discipline**: Always enable `journal_mode = WAL`, `foreign_keys = ON`, and `busy_timeout = 5000`. Use `PRAGMA user_version` migrations for all schema changes. Add `CHECK` constraints on status enums and partial indexes for hot polling queries.
- **No write-on-every-read**: Update `booths.last_seen_at` via heartbeat or throttled updates (at most once per 15–30 seconds), not on every GET/poll request.
- **Graceful shutdown**: Both Central Server and Booth Bridge must handle `SIGTERM` and `SIGINT`, close HTTP listeners, stop background timers, and call `db.close()`. `compose.yaml` must set `init: true`.
- **Thailand local time (UTC+7) in reporting**: Store all timestamps in UTC ISO-8601 in SQLite, but Admin Dashboard date pickers must compute default dates in local time (`UTC+7`) and inclusive end-of-day bounds (`T23:59:59.999` or `< nextDay`), aggregating paid revenue by `paid_at`.

### 5. Git, Release & Deployment Gate (Strict)
- **Require explicit user confirmation**: NEVER run `git commit`, `git push`, server deployment (`rsync`/`ssh`/`docker compose`), or OTA release publishing (`npm run release:publish`) until the user explicitly confirms right before execution. Stop after local implementation and verification, summarize the changes, and wait for approval.

### 6. Collaborative Dev & AI Continuity Protocol (Mandatory for All Devs & AI Agents)
- **Always pull first**: Before modifying any code, check `git status`, fetch `origin`, and run `git pull --ff-only origin main` (if clean; never discard uncommitted work). Read `docs/CHANGELOG_AND_ROADMAP_TH.md` to understand current production state, DB migration version, and open roadmap items.
- **Test every new/changed function**: Every new function, endpoint, middleware, DB migration, Bridge proxy, or bug fix MUST include thorough automated tests in `tests/*.test.mjs` covering happy paths, validation errors, security/multi-tenant RBAC isolation, money/state invariants, and edge cases. For UI changes, verify Desktop + Mobile (`390×844`) in a headless browser with 0 console/network errors.
- **Always update Markdown docs**: Update `docs/CHANGELOG_AND_ROADMAP_TH.md` (Changelog, Current Status, and Future Roadmap) on every change, and keep relevant technical docs (`docs/DEPLOYMENT_AND_OPERATIONS_TH.md`, `docs/ANALYTICS_MOBILE_UX_AND_PERFORMANCE_TH.md`, `docs/architecture.md`, `docs/kiosk-and-hardware.md`) strictly in sync with code.
- **Full quality gate**: Always run `npm run format && npm run check` (ESLint, Prettier, `tsc --noEmit`, `npm test`, `npm run build`) and pass 100% before concluding.

---

## Code Organization & Quality Standards

- **Modules**: Use ES Modules (`"type": "module"`) on Node.js `>= 22.5` and TypeScript strict mode (`strict: true`) inside `web/`.
- **Testability**: Export `createApp({ db, stripe, mailer, config })` in `src/server/app.mjs` so tests inject in-memory SQLite (`:memory:`) and mock Stripe/mailer clients without network calls.
- **Verification before finishing any change**:
  - Run `npm test` (Node built-in `node:test`) covering all touched server logic, webhooks, pricing, vouchers/tickets, auth, and download portal.
  - Run `npm run build` (TypeScript check + Vite build for `web/admin` and `web/kiosk`).
  - Never commit `.env`, `.env.agent`, `*.sqlite*`, `certs/*.key`, or captured guest media.
