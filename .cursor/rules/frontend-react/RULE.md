---
description: React + Vite TypeScript standards for Admin Dashboard and Kiosk Studio SPAs
globs: web/**/*.{ts,tsx}
alwaysApply: false
---

# React + Vite (TypeScript) Frontend Rules

## Shared Standards
- TypeScript `strict: true`; share API contract types in `web/shared/`.
- Format THB currency from integer satang (`amountSatang / 100`) via `Intl.NumberFormat('th-TH', { style: 'currency', currency: 'THB' })`.
- Never store `ADMIN_TOKEN` or `BOOTH_TOKEN` in `localStorage` or `sessionStorage`. Admin auth uses HttpOnly session cookies with `credentials: 'include'`.
- Disable submit/action buttons while async requests are in flight to prevent double-clicks and duplicate orders.

## Kiosk Studio (`web/kiosk/`)
- **No external popups or redirects**: Render Stripe PromptPay QR inline inside the Kiosk UI; never use `window.open` or navigate away from `127.0.0.1:8181`.
- **Polling lifecycle**: Never stop polling solely on `payment_status === 'paid'` if fulfillment is still pending. Always provide a timeout/recovery path back to the Welcome screen.
- **Touch-first UI**: Large hit targets (>= 48px), clear Thai copy, idle reset timer on confirmation/error/result screens, and maintenance overlay when `/api/readiness` reports not ready.
- **Capture & Editing**: Support multi-camera switching, per-slot retake without restarting the whole session, and non-destructive filter preview baked into final Canvas/GIF export.

## Admin Dashboard (`web/admin/`)
- **UTC+7 local date ranges**: Compute default `from`/`to` dates using local calendar dates (never `new Date().toISOString().slice(0, 10)`), and include end-of-day milliseconds (`T23:59:59.999` or `< nextDay`).
- Avoid `window.alert()`; render inline error banners and confirmation modals (especially for one-time booth tokens with a Copy button).
