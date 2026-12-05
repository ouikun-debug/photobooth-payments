# Photo Booth Payments & Self-Service Studio

All-in-one, multi-booth self-service photobooth platform (inspired by Boothlab v3.0) with inline Thai PromptPay QR payments, vouchers, cashier tickets, remote branding & frame management, hybrid camera capture with per-photo retake and filters, silent Windows printing, and a self-hosted branded QR/email download portal.

## Architecture Overview

- **Central Service (`src/server/`)**: Node.js 22 (ESM), Express 5, SQLite (`better-sqlite3` WAL), Stripe PromptPay PaymentIntents + signed webhooks, self-hosted media storage (`/app/data/media`), Branded Download Portal (`/d/:token`), and SMTP/Resend email delivery.
- **Admin Dashboard (`web/admin/`)**: React + Vite (TypeScript) SPA for multi-booth revenue analytics, remote kiosk branding (background, logo, colors, start button, promo popup, tutorial), frame category/overlay slot management, vouchers, and printable cashier tickets.
- **Windows Booth Bridge (`src/bridge/`)**: Lightweight Node.js loopback service (`127.0.0.1:8181`) with zero native SQLite dependencies, local asset caching, readiness preflight, optional USB DSLR adapter (`digiCamControl` / CLI), silent Windows printing, and persistent media upload retry queue.
- **Kiosk Studio (`web/kiosk/`)**: React + Vite (TypeScript) full-screen touch SPA for `Chromium --kiosk` covering Welcome -> Tutorial -> Frame & Extra Print Picker -> 3-Way Paywall (Inline PromptPay QR / Voucher / Ticket Scan) -> Multi-Camera Capture -> Per-Photo Retake & Filters -> Auto-Print & Branded QR/Email Sharing.

See [`AGENTS.md`](AGENTS.md) for repository rules and engineering invariants, [`docs/architecture.md`](docs/architecture.md) for system design and data model, and [`docs/kiosk-and-hardware.md`](docs/kiosk-and-hardware.md) for kiosk UX, camera, and printer details.

## Requirements

- **Node.js `>= 22.5`** (for native `--env-file`, `node:test`, and `AbortSignal.timeout`)
- **Central Server**: Docker + Docker Compose on a VPS behind **Cloudflare HTTPS (`Full (Strict)`)** with Caddy reverse proxy
- **Stripe**: Test/Live secret key and webhook signing secret registered for `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled`, and `charge.refunded`
- **Windows Booth PC**: Windows 10/11, Node.js `>= 22.5`, Chromium/Chrome (`--kiosk`), Webcam or HDMI Capture Card (and optionally `digiCamControl` for USB DSLR) + Windows photo printer

## Quick Start (Current Baseline)

1. Copy `.env.example` to `.env` and fill in `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, a strong `ADMIN_TOKEN` (>= 32 chars), and your HTTPS `PUBLIC_BASE_URL`.
2. Start the central service with Docker Compose:
   ```bash
   docker compose up -d --build
   ```
3. On each Windows booth PC, copy `.env.agent.example` to `.env.agent`, enter the booth's ID and one-time provisioned `BOOTH_TOKEN`, and start the local bridge.
4. Keep `.env`, `.env.agent`, `*.sqlite*`, and TLS private keys out of source control.
