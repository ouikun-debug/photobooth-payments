---
description: Core architecture, security boundaries, and money invariants for photobooth-payments
alwaysApply: true
---

# Core Repository Rules

## Architecture Boundaries
- **Central Service (`src/server/`)**: Node.js 22 ESM, Express 5, SQLite (`better-sqlite3` WAL), Stripe PromptPay PaymentIntents, self-hosted media (`/app/data/media`), Branded Download Portal (`/d/:token`), SMTP/Resend email. Deployed via Docker + Caddy behind Cloudflare HTTPS (`Full (Strict)`).
- **Windows Booth Bridge (`src/bridge/`)**: Loopback (`127.0.0.1:8181`) Node service with **zero `better-sqlite3` or `stripe` dependencies**; serves built Kiosk SPA, caches remote assets, bridges DSLR USB (`digiCamControl`), prints silently, and queues uploads.
- **Frontends (`web/admin/`, `web/kiosk/`)**: React + Vite + TypeScript (`strict: true`), compiled to static `dist/admin` and `dist/kiosk`.

## Non-Negotiable Invariants
- **Money**: Store and calculate all amounts as integer THB **satang** (`100 THB = 10000`). Never accept client-supplied prices or discounts.
- **Payment truth**: Only Stripe signed webhooks (`express.raw()`), atomically redeemed 100% free vouchers, or atomically redeemed single-use cashier tickets may mark an order `paid` / `ready`.
- **Secrets**: Keep Stripe, Admin, SMTP/Resend secrets strictly on Central Server; never place them on booth PCs, in frontend bundles, or in git.
- **No silent errors**: Never swallow `catch {}` on payments, webhooks, prints, or uploads. Log structured errors and surface recoverable states.
- **Verification**: Run `npm test` and `npm run build` before finishing implementation tasks.
