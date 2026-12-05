---
description: Backend security, SQLite, and Stripe PromptPay webhook rules for src/server
globs: src/server/**/*.mjs
alwaysApply: false
---

# Central Server & Payment Rules

## SQLite & Concurrency
- Always enable `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, and `PRAGMA busy_timeout = 5000`.
- Manage schema changes exclusively with `PRAGMA user_version` migrations and `CHECK` constraints on `payment_status` / `fulfillment_status`.
- Never execute `UPDATE booths SET last_seen_at` on every read/poll request; update in `heartbeat` or throttle to >= 15s.
- Export `createApp({ db, stripe, mailer, config })` separately from `index.mjs` so tests inject `:memory:` SQLite and mock Stripe.

## Stripe Webhooks & State Machine
- Mount `/webhooks/stripe` with `express.raw({ type: 'application/json' })` before `express.json()`.
- Deduplicate `event.id` in `stripe_events` inside the same `db.transaction()` as the order update.
- Guard against paid-after-cancel loss:

```js
// GOOD: detect 0-row update instead of silently returning 200
const res = updatePaidStmt.run(paymentIntentId, now(), order.id);
if (res.changes === 0 && order.payment_status !== 'paid') {
  flagPaidAfterCancelStmt.run(paymentIntentId, now(), order.id);
  console.error('ALERT: payment succeeded after cancel/expiry', { orderId: order.id });
}
```

- Enforce valid fulfillment transitions in SQL `WHERE` clauses (`completed` is terminal and must never regress).
- Validate vouchers and tickets inside a single atomic `db.transaction()` preventing double redemption.

## Auth, Proxy & Error Handling
- Hash both inputs with `sha256` before `crypto.timingSafeEqual` for `ADMIN_TOKEN`; issue `HttpOnly; Secure; SameSite=Strict` admin session cookies.
- Set `app.disable('x-powered-by')`, `app.set('trust proxy', 1)`, `Cache-Control: no-store` on `/api/*`, security headers (`CSP`, `X-Frame-Options: DENY`, `nosniff`), and rate limits keyed on trusted `CF-Connecting-IP`.
- Validate all date/ID query params (return `400 JSON`, never `500 HTML`) and attach a global JSON Express error handler.
- Handle `SIGTERM`/`SIGINT` cleanly (`server.close()` + `db.close()`).
