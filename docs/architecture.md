# System architecture

## Goals

- Let a guest pay by Thai PromptPay QR and start one LumaBooth session without an attendant.
- Attribute every order, payment, fee, and session to a booth ID, without a four-booth limit.
- Keep Stripe secret keys on the server and the LumaBooth API password on its Windows machine.
- Make webhook retries, bridge reconnects, and duplicate requests safe.

## Components

### Central service

- Admin dashboard and authenticated admin API.
- Booth registry: stable ID, display name, active/disabled state, last heartbeat, software/config status.
- Offer catalog with server-controlled amount, currency, and LumaBooth mode. The kiosk never supplies an arbitrary amount or mode.
- Orders and payment ledger. Stripe Checkout Session ID and PaymentIntent ID are unique; order records include booth ID and offer ID.
- Stripe webhook endpoint on public HTTPS. Verify the signature against the unmodified request body. Process event IDs idempotently. A payment is eligible for fulfillment only after Stripe reports it paid/succeeded and the amount, currency, account, and metadata match the stored order.
- Durable command queue/outbox. A paid order creates at most one `start_session` command for its assigned booth.

### Windows booth bridge

- Runs as a background service on each booth PC and holds that booth's credential locally.
- Serves the kiosk UI on loopback, creates orders through the authenticated central API, and polls/claims only commands addressed to its booth.
- Calls LumaBooth on `localhost`; never exposes the LumaBooth API password to the browser or central service.
- Sends authenticated heartbeat and session lifecycle events to the central service.
- Reports a clear recoverable error if LumaBooth is offline, not on the start screen, or does not accept the requested mode. A paid order remains visible for safe retry/reconciliation and is never silently marked as a successful session.

### LumaBooth integration

- Enable the API in **Settings → General → API** and configure an unpredictable API password.
- Configure URL triggers for `session_start` and `session_end` to the local bridge. Triggers are for lifecycle reporting; only the verified Stripe payment flow may issue the start command.
- Keep LumaBooth on its start screen underneath the kiosk. Do not rely on a customer return URL or a button press as payment proof.

## Initial data model

- `booths`: ID, name, status, token hash, software version, heartbeat timestamps.
- `offers`: ID, label, amount in satang, currency (THB), LumaBooth mode, enabled state.
- `orders`: ID, booth ID, offer ID, fixed amount/currency, Stripe IDs, payment state, fulfillment state, timestamps.
- `stripe_events`: unique event ID, type, processed timestamp, result.
- `sessions`: order ID, booth ID, LumaBooth mode, start/end events, outcome and error details.
- `balance_transactions`: optional Stripe fee/net fields, fetched separately from gross revenue.

All money is stored as integer satang. Gross paid sales and Stripe fees/net are separate dashboard measures; session counts are not used as a proxy for revenue.

## Dashboard scope

- Summary cards: gross paid revenue, transaction count, paid sessions, payment failures/expiry, and online booths.
- Booth comparison: each registered booth, including newly added ones, with gross revenue, fees/net when available, order count, session count, and last heartbeat.
- Orders table: timestamp, booth, offer, amount, payment state, session state, and Stripe reference.
- Filters: date range, booth, and status. Exportable CSV can follow after core reconciliation is stable.
- Admin access is separate from kiosk and device access. Kiosk tokens cannot call admin endpoints.

## Delivery sequence

1. Build the central service, schema/migrations, booth/offer administration, and dashboard using test data.
2. Add Stripe test-mode Checkout and signature-verified, idempotent webhook processing.
3. Build the Windows bridge and local kiosk, then verify one booth end to end in Stripe test mode.
4. Test retries, QR expiry, duplicate webhook delivery, bridge/network outage, LumaBooth unavailable, and session completion before enabling live payments.
5. Register the other three booths and confirm per-booth reporting. Adding future booths is a registry operation, not a code change.
6. Enable live mode only after test-mode reconciliation and an operator-reviewed rollout.

## Deployment boundary

Stripe must reach a stable public HTTPS webhook. The central service belongs on a hosted server; booth PCs connect outbound over HTTPS, so venue router port forwarding is unnecessary. The bridge and kiosk run locally so a payment confirmation can trigger LumaBooth even if the browser closes. If the internet is unavailable, the kiosk must pause new payments rather than accept an unverified offline QR.

## Open implementation inputs

- Confirm the exact LumaBooth for Windows version on the booth PCs and that API access is present.
- Decide the initial offers/prices and which mode each offer starts.
- Choose the hosted server/domain for the HTTPS central service.
- Stripe test keys and webhook signing secret will be configured as deployment secrets, never committed.
