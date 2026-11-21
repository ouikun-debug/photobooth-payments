# Photo Booth Payments

Payment and session orchestration for LumaBooth for Windows. The system is designed for multiple booths: each booth has a stable ID, its own device credential, and independently attributed payments and sessions.

## Planned flow

1. The local kiosk shows the selected booth's offers and creates a Stripe Checkout Session in THB with PromptPay enabled.
2. Stripe's signed webhook marks the order paid. Browser return URLs never grant a session.
3. The Windows bridge claims the one-time paid order and calls the local LumaBooth API.
4. LumaBooth triggers report session start/end to the bridge, which updates the central record.
5. The admin dashboard reports gross paid revenue, sessions, payment outcomes, and booth connectivity, with date and booth filters.

## Current status

This repository was empty at project start. The architecture and implementation sequence are documented in [`docs/architecture.md`](docs/architecture.md). Live payments require Stripe test credentials and a public HTTPS deployment; do not put live credentials in source control.

## Run the central service

Requires Node.js 22.5 or later. Copy `.env.example` to `.env`, set the secrets and public HTTPS base URL, install dependencies with `npm install`, then run `npm start`. The dashboard is served at `/` and asks for the `ADMIN_TOKEN` configured in the environment. Persist the `DATABASE_PATH` volume when hosting the service.

In Stripe test mode, enable PromptPay and register `https://YOUR_DOMAIN/webhooks/stripe` for `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, and `checkout.session.expired`. Store the generated signing secret as `STRIPE_WEBHOOK_SECRET`.

The dashboard can register booths and offers. It displays a newly created booth token once; store it in that machine's local bridge configuration. Do not send the token to the kiosk page.

## Run a Windows booth bridge

Copy `.env.agent.example` to `.env.agent` on each Windows booth and fill in that booth's ID, one-time provisioned token, and LumaBooth API password. Install the dependencies and run `npm run start:agent`. Open `http://127.0.0.1:8181` as the booth kiosk. In LumaBooth, enable API under **Settings → General → API**, then configure a URL trigger to `http://127.0.0.1:8181/luma-trigger`. The central service must be publicly reachable using HTTPS; each bridge connects outbound. Keep Stripe keys off the booth PCs.

## Compatibility

The Windows bridge requires LumaBooth for Windows v8 or later with its API enabled under **Settings → General → API**. Session start commands require LumaBooth to be on its start screen and the requested booth mode to be enabled.
