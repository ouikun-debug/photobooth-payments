# Photo Booth Payments & Self-Service Studio

All-in-one, multi-booth self-service photobooth platform (inspired by Boothlab v3.0) with inline Thai PromptPay QR payments, vouchers, cashier tickets, remote branding & frame management, hybrid camera capture with per-photo retake and filters, silent Windows printing, and a self-hosted branded QR/email download portal.

## Architecture Overview

- **Central Service (`src/server/`)**: Node.js 22 (ESM), Express 5, SQLite (`better-sqlite3` WAL), Stripe PromptPay PaymentIntents + signed webhooks, self-hosted media storage (`/app/data/media`), Branded Download Portal (`/d/:token`), and SMTP/Resend email delivery.
- **Admin Dashboard (`web/admin/`)**: React + Vite (TypeScript) SPA for multi-booth revenue analytics, remote kiosk branding (background, logo, colors, start button, promo popup, tutorial), visual frame category/slot overlay management, vouchers, and printable cashier tickets.
- **Windows Booth Bridge (`src/bridge/`)**: Lightweight Node.js loopback service (`127.0.0.1:8181`) with **zero native SQLite/C++ dependencies**, local asset caching, readiness preflight, optional USB DSLR adapter (`digiCamControl` / CLI), silent Windows printing, and persistent media upload retry queue.
- **Kiosk Studio (`web/kiosk/`)**: React + Vite (TypeScript) full-screen touch SPA for `Chromium --kiosk` covering Welcome -> Tutorial -> Frame & Extra Print Picker -> 3-Way Paywall (Inline PromptPay QR / Voucher / Ticket Scan) -> Multi-Camera Capture -> Per-Photo Retake & Filters -> Auto-Print & Branded QR/Email Sharing.

See [`AGENTS.md`](AGENTS.md) for repository rules and invariants, [`docs/architecture.md`](docs/architecture.md) for system design and data model, [`docs/kiosk-and-hardware.md`](docs/kiosk-and-hardware.md) for kiosk flow, hybrid camera, and printer details, and [`docs/DEPLOYMENT_AND_OPERATIONS_TH.md`](docs/DEPLOYMENT_AND_OPERATIONS_TH.md) for the complete Thai deployment & operations handbook (`photobooth.betweensunandmoon.coffee`, VPS `bsm`, and Windows multi-booth setup).

## Requirements & Tooling

- **Node.js `>= 22.5`** (run `nvm use` — pinned in [`.nvmrc`](.nvmrc))
- **Code quality**: ESLint 9 (`eslint.config.mjs`), Prettier (`.prettierrc`), EditorConfig (`.editorconfig`), TypeScript strict mode (`web/tsconfig.json`), and `node:test` automated tests (`tests/`).
- Run all checks at once:
  ```bash
  npm run check
  ```

## Central Service Deployment (VPS Docker + Caddy + Cloudflare HTTPS)

1. Copy `.env.example` to `.env` and fill in `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `ADMIN_TOKEN` (>= 32 random chars), `PUBLIC_DOMAIN`, and `PUBLIC_BASE_URL` (`https://...`).
2. In Stripe Dashboard, enable **PromptPay** and register `https://YOUR_DOMAIN/webhooks/stripe` for:
   - `payment_intent.succeeded`
   - `payment_intent.payment_failed`
   - `payment_intent.canceled`
   - `charge.refunded`
3. In Cloudflare Dashboard -> **SSL/TLS -> Origin Server**, create a 15-year Origin Certificate and save it on the VPS at `./certs/origin.pem` and `./certs/origin.key`. Set Cloudflare SSL mode to **Full (strict)**.
4. Start the Central Service + Caddy reverse proxy:
   ```bash
   docker compose --profile vps up -d --build
   ```
   For local development without Caddy/TLS, run `docker compose up -d --build` (binds `127.0.0.1:8080`).

## Windows Booth Setup (Bridge + Fullscreen Kiosk)

1. Install Node.js 22 on the Windows booth PC.
2. Copy `.env.agent.example` to `.env.agent` and configure `CENTRAL_API_URL` (`https://...`), `BOOTH_ID`, and the one-time `BOOTH_TOKEN` created from the Admin Dashboard.
3. Install lightweight bridge dependencies (no C++ compiler required):
   ```powershell
   npm --prefix src/bridge install
   ```
4. Build or copy `dist/kiosk/` (`npm run build:kiosk`).
5. Launch the Booth Bridge + fullscreen Kiosk browser:
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\scripts\start-kiosk.ps1
   ```
