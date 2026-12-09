# System Architecture

> **Architectural debt queue (post-camera):** see [`docs/ARCHITECTURAL_DEBT_TH.md`](./ARCHITECTURAL_DEBT_TH.md). Do not hard-cut digiCam or large dual-journey refactors until Phase A–B camera soak is done. MAID capture harden (item/DRAM JPEG acquire) is in code (`phase=B_maid_capture_harden`); field soak still required before `MAID_RUNTIME=1`. This diagram may lag Beam / `:5514` gates — prefer kiosk-and-hardware + the debt doc for cutover truth.

## Overview

`photobooth-payments` is a multi-booth, self-service photobooth platform replacing third-party booth software (such as LumaBooth) with an integrated **Paywall + Kiosk Capture Studio + Silent Printing + Branded Download Portal + Remote Admin Dashboard**.

The platform is split into two deployment tiers:

1. **Central Service (VPS + Docker Compose + Caddy behind Cloudflare HTTPS)**
   - Express 5 API + SQLite (`better-sqlite3`, WAL mode) + PromptPay QR via **Stripe PaymentIntents** or **Beam Checkout Charges** (`QR_PROMPT_PAY`), selected globally (`payment_provider` setting) + signed webhooks
   - Multi-booth Admin Dashboard (`web/admin/`, React + Vite + TypeScript -> `dist/admin/`)
   - Self-hosted media store (`/app/data/media`) + Branded Guest Download Portal (`/d/:downloadToken`)
   - Email delivery service (SMTP / Resend) and scheduled media retention & pending-order cleanup
2. **Windows Booth PC (`src/bridge/` + `Chromium --kiosk`)**
   - Lightweight local Node.js bridge (`127.0.0.1:8181`, zero SQLite/native C++ dependencies)
   - Full-screen touch Kiosk SPA (`web/kiosk/`, React + Vite + TypeScript -> `dist/kiosk/`)
   - Hybrid camera engine (WebRTC/UVC/HDMI Capture Card primary + optional USB DSLR adapter via `digiCamControl` / CLI)
   - Silent Windows photo printer dispatcher + local asset cache & persistent upload retry queue

---

## Deployment Topology

```
Guest Phone ──(PromptPay QR)──► Stripe ──(Signed Webhook HTTPS)──┐
Guest Phone ──(Download QR)───► Cloudflare Proxy (Full Strict) ◄─┤
                                       │                         │
                                       ▼                         │
                          VPS: Caddy (Origin CA TLS)             │
                                       │                         │
                                       ▼                         │
                     Central Service (Docker :8080) ◄────────────┘
                     ├── SQLite WAL (/app/data/photobooth.sqlite)
                     ├── Media Volume (/app/data/media)
                     ├── Admin SPA (dist/admin)
                     └── Download Portal (/d/:downloadToken)
                                       ▲
                    Outbound HTTPS + Bearer BOOTH_TOKEN
                                       │
                     Windows Booth PC (1..N booths)
                     ├── Local Bridge (127.0.0.1:8181)
                     │   ├── Asset & Retry Cache
                     │   ├── DSLR USB Adapter (127.0.0.1:5513)
                     │   └── Silent Windows Printer
                     └── Chromium --kiosk (dist/kiosk + WebRTC Cameras)
```

- **Cloudflare HTTPS (`Full (Strict)`)**: Cloudflare terminates public TLS and connects over HTTPS to Caddy using a mounted Cloudflare Origin CA certificate (`certs/origin.pem`, `certs/origin.key`). Express trusts the Caddy proxy hop and keys rate limiting on `CF-Connecting-IP`.
- **No venue port forwarding**: Booth PCs connect outbound to the Central Service over HTTPS; no inbound ports are opened at venues.

---

## Data Model (SQLite `PRAGMA user_version` Migrations)

All monetary amounts are stored as integer THB **satang** (`100 THB = 10000`). All timestamps are UTC ISO-8601 strings. Current schema: **`PRAGMA user_version = 10`**.

- `booths`: `id`, `name`, `token_hash` (SHA-256), `enabled`, `config_json` (per-booth theme/welcome/promo/guide/camera/print overrides — Admin saves **delta** `configOverride` vs global via `computeBoothConfigOverride`, never freezes full `effectiveConfig`), `status_json` (hardware/tunnel/Doctor blob — **deep-merged** via `mergeBoothStatus` / `writeBoothStatus`, never full-replaced; Admin UI SSOT surfaces `tunnelError` / `sshdError` / `lastSshdHeal` separately via `BoothHardwareStatus` + `CfTunnelBadge`), `last_seen_at`, `created_at`
- `admin_audit_log` (v9): append-only privileged Admin actions (`booth.create` / `update` / `rotate_token` / `remote_command`)
- `global_settings`: key-value defaults for global branding, extra print defaults, retention days, email settings
- `frame_categories`: `id`, `name`, `description`, `price_satang`, `extra_print_enabled`, `extra_print_price_satang`, `max_extra_prints`, `sort_order`, `enabled`, `created_at`
- `frames`: `id`, `category_id`, `name`, `overlay_path`, `thumbnail_path`, `canvas_width`, `canvas_height`, `slots_json`, `booth_ids_json`, `enabled`, `sort_order`, `created_at`
- `vouchers`: `id`, `code` (UNIQUE uppercase), `discount_type` (`free` | `fixed` | `percent`), `discount_value`, `max_uses`, `used_count`, `valid_from`, `valid_until`, `enabled`, `created_at`
- `tickets`: `id`, `code` (UNIQUE), `category_id` (nullable = any), `extra_prints`, `note`, `status` (`unused` | `redeemed` | `revoked`), `redeemed_order_id`, `redeemed_at`, `expires_at`, `created_at`
- `orders`: `id`, `booth_id`, `category_id`, `frame_id`, `base_amount`, `extra_prints`, `extra_print_amount`, `discount_amount`, `amount`, `currency` (`thb`), `payment_method` (`promptpay` | `voucher_free` | `ticket`), `payment_provider` (`stripe` | `beam` | `none`, migration **v10**), `voucher_id`, `ticket_id`, `payment_intent_id` (UNIQUE — Stripe PI id **or** Beam `chargeId`), `payment_status` (`pending` | `paid` | `failed` | `expired` | `refunded` | `paid_after_cancel`), `fulfillment_status` (`waiting_payment` | `ready` | `capturing` | `completed` | `failed` | `not_started`), `created_at`, `paid_at`, `started_at`, `completed_at`, `error`
- `beam_events`: webhook idempotency for Beam (`id` = `eventType:chargeId`, migration **v10**)
- `global_settings.payment_provider`: `{ provider, beamMerchantId, beamApiKey, beamWebhookSecret, beamApiBaseUrl, updatedAt, updatedBy }` — Admin Super Admin only; GET never returns plaintext secrets
- `sessions`: `id`, `order_id` (UNIQUE), `booth_id`, `frame_id`, `download_token` (UNIQUE 128-bit base64url), `composite_path`, `gif_path`, `photos_json`, `print_copies`, `print_status`, `filter_used`, `created_at`, `completed_at`, `expires_at`
- `email_deliveries`: `id`, `session_id`, `recipient_email`, `status`, `error`, `sent_at`
- `stripe_events`: `id` (UNIQUE), `type`, `outcome`, `received_at`

---

## Payment & Fulfillment State Machine

### 3 Payment Methods
1. **PromptPay QR (Inline)** — global provider `stripe` (default) or `beam` via Admin `/api/admin/payment-provider`:
   - Booth calls `POST /api/booths/:boothId/orders` with `{ frameId, extraPrints, voucherCode? }`.
   - Server computes final `amount` (`>= 1000` satang) then creates a provider charge and returns the same Kiosk QR contract (`qr.imageUrlPng` / `qr.data`) — never `window.open`.
   - **Stripe:** confirmed `PaymentIntent` (`payment_method_types: ['promptpay']`) → webhook `POST /webhooks/stripe`.
   - **Beam:** `POST /api/v1/charges` with `QR_PROMPT_PAY` → `ENCODED_IMAGE` → webhook `POST /webhooks/beam` (`X-Beam-Signature` HMAC-SHA256 over raw body).
   - Paid webhooks verify amount/currency/(metadata|referenceId) → `pending -> paid`, `waiting_payment -> ready`. If already `expired`/`failed`, mark `paid_after_cancel`.
   - Cancel: Stripe `paymentIntents.cancel`; Beam expires locally after live status check (QR TTL via `expiryTime`).
2. **100% Free Voucher**:
   - Atomically increments `vouchers.used_count` (verifying `enabled = 1`, date window, and `used_count < max_uses`) and creates an order directly in `payment_status = 'paid'`, `fulfillment_status = 'ready'`, `payment_method = 'voucher_free'`.
3. **Cashier Ticket QR**:
   - Atomically transitions `tickets.status` from `unused` to `redeemed` (verifying expiry and optional `category_id`) and creates an order directly in `payment_status = 'paid'`, `fulfillment_status = 'ready'`, `payment_method = 'ticket'`.

### Fulfillment Transitions (Enforced in SQL)
- `waiting_payment` -> `ready` (on verified payment/redemption) or `not_started` (on expired/failed)
- `ready` -> `capturing` -> `completed` | `failed`
- `failed` -> `ready` (only via Admin manual retry)
- `completed` is terminal and can never be overwritten.

---

## Security Model

- **Admin Auth**: `POST /api/admin/login` verifies `ADMIN_TOKEN` via `timingSafeEqual(sha256(input), sha256(ADMIN_TOKEN))` and issues an `HttpOnly; Secure; SameSite=Strict` session cookie (with optional Bearer support for automated scripts).
- **Booth Auth**: `Authorization: Bearer <BOOTH_TOKEN>` checked against `booths.token_hash` (SHA-256) with `enabled = 1`. Tokens are shown once at creation or rotation and never stored in plaintext.
- **HTTP Hardening**: `CSP` (Admin allows Google Fonts + Cloudflare Insights beacon; theme boot is same-origin `/theme-boot.js` — no `script-src 'unsafe-inline'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on `/api/*`, rate limiting per `CF-Connecting-IP` / IP, and strict JSON error handling.
- **Local Bridge Isolation**: Listens only on `127.0.0.1:8181`, validates `Host` header against DNS rebinding, enforces loopback-only DSLR URLs, and never exposes `BOOTH_TOKEN` to the browser.
