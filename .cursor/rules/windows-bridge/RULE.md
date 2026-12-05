---
description: Windows booth bridge reliability, hardware safety, and loopback security rules
globs: src/bridge/**/*.mjs
alwaysApply: false
---

# Windows Booth Bridge Rules

## Dependency & Runtime Boundaries
- Keep `src/bridge/` completely free of `better-sqlite3` and `stripe` so Windows booths install with Node.js >= 22.5 and no C++ build tools.
- Never expose `BOOTH_TOKEN` to the kiosk browser; proxy authenticated central requests server-side only.

## Loopback Security
- Bind HTTP listener strictly to `127.0.0.1` (never `0.0.0.0`).
- Validate the `Host` header (`127.0.0.1:<port>` / `localhost:<port>`) to block DNS rebinding attacks.
- Reject non-loopback `DSLR_API_URL` values and never log credentials in URLs or error output.

## Network Resilience & Hardware
- Every outbound `fetch()` to Central Server or local DSLR server MUST specify `AbortSignal.timeout(...)`:

```js
// GOOD: bounded timeout prevents 5-minute hang on venue Wi-Fi blackhole
const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(10_000) });
```

- Persist failed session uploads and completion reports to a local disk retry queue; never drop captured guest photos on transient network errors.
- Always expose `GET /api/readiness` checking central connectivity, active session lock, camera availability, and printer status.
- Clear active session locks in `finally`/timeout paths so a camera or printer failure can never permanently deadlock the booth.
- Handle `SIGTERM`/`SIGINT` cleanly by stopping background loops before exit.
