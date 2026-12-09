# Kiosk Flow & Windows Booth Hardware Guide

> Post-camera architectural debt queue (dual journeys, MAID cutover, Beam gaps): [`ARCHITECTURAL_DEBT_TH.md`](./ARCHITECTURAL_DEBT_TH.md).

## 7-Screen Kiosk Studio Flow (`web/kiosk/`)

The Kiosk runs in full-screen `Chromium --kiosk` pointing to `http://127.0.0.1:8181` (served by the local Booth Bridge). All visual branding, colors, logo, background, promo banner, tutorial steps, frames, and prices are pulled from the Central Service and cached locally.

### B2B theme `lobfon` (Figma page `02 — Customer Kiosk`)

When `kioskUi.themePreset === 'lobfon'`, the Kiosk uses dedicated LOB FON screens (`web/kiosk/src/lobfon/*` + CaptureStudio `variant="lobfon"`) inside `LobfonShell` (brand bar, 4-step numbered stepper, cloud motif, tagline, page `01/10`–`10/10`) instead of the Gen Z 2-column chrome:

1. Welcome → 2. Howto → 3. Category → 4. Frame+qty → 5. Payment → paid interstitial → 6. Countdown → 7. Capture → 8. Review → 9. Printing → 10. Result  

Payment/capture/print APIs are unchanged. Other presets keep the original 7-screen Gen Z flow.

### Cafe theme `between-takes` (Between Sun & Moon / BETWEEN TAKES)

Skin-only preset on the **Gen Z 7-screen flow** (not a lobfon-style parallel journey). Tokens: paper cream `#f3eee4`, ink `#161616`, single cobalt accent `#0047ab`, Space Grotesk display. Welcome shows brand-first `BETWEEN TAKES` + cafe line + `KHON KAEN` star when `themePreset === 'between-takes'`.

**Booth setup (Admin):**
1. Booths → แบรนด์ & สี → choose preset **BETWEEN TAKES** → Save (sets cream/ink/cobalt branding).
2. Set `tutorial.enabled: false` for a short path (welcome → frame → pay → capture → review → result).
3. Printer `paperProfile: 2x6` for single film strips.
4. Frames → New → pick layout preset **`2x6 BETWEEN TAKES (3 ช่องฟิล์ม)`** (`2x6-between-takes-3cut`, canvas `600×1800`, 3 shots).
5. Upload overlay from repo [`assets/frames/between-takes-2x6-overlay.png`](../assets/frames/between-takes-2x6-overlay.png) (cream + title + moon marks + footer; photo holes transparent). Sample mock: [`web/kiosk/public/between-takes/strip-preview.png`](../web/kiosk/public/between-takes/strip-preview.png). Regenerate overlay with `node scripts/generate-between-takes-overlay.mjs`.

1. **Welcome Screen**
   - Displays remote-configured background image/color, logo, brand colors, and customizable Start button (label, color, position).
   - Optional auto-showing Promotional Pop-up Banner.
   - Polls `GET /api/readiness`; if internet/Central Server is down, camera is unavailable, or printer is faulted (when printing is enabled), shows a clear maintenance overlay and pauses new payments.
2. **User Guide / Tutorial (Optional)**
   - Shown only when enabled in booth config; displays configurable step cards with a Skip / Next button.
3. **Frame Category, Frame & Extra Print Selection**
   - Category tabs with per-category base pricing (THB).
   - Frame thumbnail grid showing slot layout; optional Extra Print stepper (`0` to `max_extra_prints`) dynamically updating total price.
4. **3-Way Paywall**
   - **PromptPay QR**: Renders Stripe PromptPay QR directly inside the screen with countdown timer, cancel button, and double-tap protection. Polls order status continuously until `paid` (never freezes or opens popup tabs).
   - **Voucher Code**: Touch keypad / input calling `/api/vouchers/preview` for live discount preview. 100% free vouchers start immediately; partial vouchers update the PromptPay QR amount.
   - **Ticket QR Scan**: Uses kiosk camera (`BarcodeDetector` / `jsQR`) or USB keyboard-wedge barcode scanner to redeem a single-use cashier ticket.
5. **Photo Capture Studio**
   - Live camera preview with configurable countdown (e.g., 3s / 5s) and screen flash effect.
   - Multi-camera support: guests can switch camera angles or enable automatic camera rotation per shot.
   - Captures high-res photo for each frame slot plus short burst frames for animated GIF / Live clip generation.
6. **Review, Per-Photo Retake & Filters**
   - Previews all captured photos inside the chosen frame.
   - Tapping any individual slot re-shoots **only that slot** without restarting the session.
   - Filter presets (Normal, B&W, Warm Film, Soft Pastel, Cool Tone, High Contrast) preview live and bake into final render.
7. **Result, Auto-Print & Branded QR / Email Sharing**
   - Composites final high-resolution framed PNG and animated GIF.
   - Dispatches silent print (`POST /api/print` with `copies = 1 + extraPrints`) automatically when printing is enabled.
   - Uploads media via bridge (`POST /api/sessions`) with local retry queue.
   - Displays the **Branded Download QR Code** (`https://PUBLIC_BASE_URL/d/:downloadToken`) + optional Email input + idle countdown reset back to Welcome Screen.

---

## Hybrid Camera Architecture

The Booth Bridge + Kiosk support three configurable camera modes (`cameraMode` in booth config):

- `webrtc` **(Default / Recommended)**:
  - Uses browser `navigator.mediaDevices.enumerateDevices()` and `getUserMedia()` for USB webcams, Sony/Canon/Nikon via HDMI Capture Cards, or virtual webcam utilities.
  - Supports instant multi-camera switching, smooth 60fps live preview, and burst capture for GIFs with zero vendor SDK issues.
- `dslr` **(Recommended for Nikon & Canon USB DSLRs, including Nikon D5000)**:
  - Drives a USB-tethered Canon/Nikon DSLR through the local bridge (`src/bridge/camera-dslr.mjs` + `src/bridge/liveview-ws.mjs`) without needing Webcam Utility drivers or HDMI Capture Cards.
  - **Provider selection (`DSLR_PROVIDER=auto|headless|digicamcontrol`, default `auto`)** — Senior failover design:
    - **Headless first (`pb-camera-daemon` on `http://127.0.0.1:5514`)**: small .NET Framework 4.8 x86 process under `native/camera-daemon/` that loads digiCamControl’s `CameraControl.Devices.dll` (Nikon MAID + Canon EDSDK) via reflection — **no WPF / no `CameraControl.exe` windows**. Endpoints: `/health`, `POST /liveview/start|stop`, `GET /liveview.jpg`, `POST /capture`. Windows bootstrap builds the exe with `csc` when missing, stops `CameraControl.exe` to free USB, starts the daemon Hidden, retries `/health` up to ~12s, and **kills the daemon + restores digiCam** if health never comes up.
    - **Live re-probe (not sticky)**: Bridge `createPreferredDslrAdapter` re-checks `:5514` on readiness/capture; headless death fails over to digicam; digicam upgrades to headless when the daemon appears later (Live View fanout remounts).
    - **Diagnostics SSOT**: Doctor / scorecard / heartbeat `hardwareInventory.cameras.dslrProvider` + Admin/Local Setup show **headless :5514** vs **digiCam :5513** (digiCam check soft-warns while headless is up).
    - **Kill switch**: set `DSLR_PROVIDER=digicamcontrol` on a booth to skip the daemon entirely.
    - digiCamControl must still be **installed** on the booth (DLL + native EDSDK/Nikon modules) while cutover gates are closed. `PB_CAMERA_BACKEND=maid` can load Phase B `MaidCameraSession` via local `PbMaidCore.dll` (`native/maid-core/`, built against gitignored S-SDK). `/health` sets **`nativeReady=true` only when a Nikon source connects** and reports `phase=B_maid_capture_harden` (item/DRAM JPEG acquire + preview fallback); Bridge (`camera-native-policy.mjs`) still **refuses** maid/edsdk unless `PB_CAMERA_MAID_RUNTIME=1` / `PB_CAMERA_EDSDK_RUNTIME=1`. Default `PB_CAMERA_DIGICAM_FALLBACK=1` — do not hard-cut digiCam until Phase C (Nikon) / Phase D (Canon). Webcam `webrtc` is unaffected. Set camera quality to **JPEG** (or JPEG+NEF) so full Acquire returns print-quality JPEG; NEF-only uses `GetPreviewImageNormal`.
    - Nikon `S-SDKD5000-011BF-ALLIN/` + smokes `scripts/smoke-nikon-maid-phase-a.ps1` / `phase-b.ps1` / **`smoke-nikon-maid-field-soak.ps1`** (one-shot `-Build -StartDaemon -Live`) — SDK stays gitignored; OTA packs `native/maid-core` sources + smoke scripts (booth builds `PbMaidCore.dll` against local S-SDK). **Booth must copy the licensed S-SDK tree manually** (USB/scp) before `-Build` can produce `PbMaidCore.dll` / `Type0003.md3`. **MSVC CRT:** app-local `native/maid-core/runtime-x64/` (`harvest-msvc-runtime-x64.ps1`) copied beside `PbMaidCore.dll` so booths need not install VC++ Redistributable separately. Local `SDK-252/` (Nikon **Image** / NkImg SDK) is unused for tether — gitignored, not in OTA.
    - Field soak evidence writes `data/bridge/maid-soak-report.json`. Kit uses PS 5.1-safe `Start-Process -FilePath` and omits empty `-MaidBinDir`. Without MAID DLL it starts daemon as `digicam_devices` so `/health` still answers. Only after Live PASS: set `PB_CAMERA_MAID_RUNTIME=1` (keep `DIGICAM_FALLBACK=1`). Phase C hard-cut is separate.
    - **Local Setup → ปรับแสงกล้อง DSLR**: ISO / shutter / aperture / EV / white balance via `GET|PUT /api/local/camera/settings` (digiCam `CMD=Set` หรือ headless `/settings`). ค่าถูก persist ใน `.env.agent` (`DSLR_ISO`, `DSLR_SHUTTER_SPEED`, …) และ best-effort apply ตอนบันทึกตั้งค่า **ตอน Bridge start** (`createCameraSettingsApplyScheduler`: retry 4.5s→60s) **หลังสลับ digiCam↔headless** (`onProviderChange`) **และก่อน LV/capture ครั้งแรกของรอบออเดอร์** (`ensureSessionApply`). API ส่ง `lastApply`; UI แจ้งเมื่อค่าบันทึก ≠ ค่าบนกล้อง — ตั้งโหมดกล้องเป็น Manual/A ก่อนส่งค่า
  - **Real-Time Anti-Stutter Live View Pipeline**:
    - Persistent HTTP Keep-Alive + `TCP_NODELAY` adaptive frame pumper with duplicate-frame skip (`src/bridge/camera-dslr.mjs` / `camera-dslr-headless.mjs`).
    - Zero-dependency loopback Binary WebSocket (`/ws/camera/liveview`) with backpressure drop-oldest (`writableLength > 0`) plus MJPEG fallback (`/api/camera/liveview.mjpg`).
    - Off-main-thread `createImageBitmap` decoding and 60Hz VSync `<canvas>` painting (`DslrLiveViewCanvas.tsx`), holding the last sharp frame during shutter clicks and automatically re-opening Live View post-capture (essential for Nikon D5000).
    - digiCam fallback only: after `LiveViewWnd_Show`, Bridge cloaks the digiCamControl Win32 **"Live view - …"** window (`CameraControl.exe`): `ShowWindow(SW_HIDE)` + off-screen `SetWindowPos` + `WS_EX_TOOLWINDOW`, plus a ~3.2s burst cloak watcher (~40ms) and periodic re-cloak while the LV pump runs — without calling `LiveViewWnd_Hide` while viewers are connected (that would stop `/liveview.jpg`). Kiosk restores Chromium focus if CameraControl stole it. Headless mode needs no cloak.
    - Capture Studio gates the 3-2-1 countdown on `DslrLiveViewCanvas` `onFirstFrame` (4s max wait), paints Live View full-bleed over a dark `#0b0d12` stage (no brand-blue letterbox), keeps last frame + shutter flash (`animation-fill-mode: forwards` so white never sticks opaque) + captured preview cross-fade between shots, and shows a **saving / finishing spinner** while `POST /api/camera/capture` resolves and before handoff to review (LobFon review strip also spins while the composite builds).
    - **Field note — digiCam window before first shoot:** Bootstrap may start `CameraControl.exe /minimized` **once** when `pb-camera-daemon` (`:5514`) is unhealthy and `DSLR_PROVIDER` is not strict `headless`. Bridge never spawns digiCam; later shots reuse the same process (plus LV cloak). If digiCam still pops on a booth that should be headless, check `http://127.0.0.1:5514/health` and readiness `dslrProvider`.
    - Full-resolution shutter capture sends `/?CMD=LiveView_Capture` (or `LiveView_CaptureNoAf` with automatic fallback to `LiveView_Capture`) whenever Live View is active (`/?CMD=Capture` / `CaptureNoAf` when idle), filters `lastcaptured` placeholders (`?`, `-`, `none`), retries `/image/<filename>` until a valid JPEG is written, and falls back to `/preview.jpg` (never `/image/preview.jpg`) if full-res remains unavailable.
  - **Recommended Camera Settings (Nikon & Canon)**: JPG only (not RAW), AF-S (or fixed Manual Focus + `CaptureNoAf`), Single Shot drive mode, clean/formatted SD card (< 100 files), USB PTP mode, Wi-Fi OFF, direct motherboard USB port, and Windows USB Selective Suspend disabled.
- `hybrid`:
  - Uses WebRTC webcam/HDMI feed for smooth live view + countdown, and fires the DSLR shutter via `POST /api/camera/capture` for high-resolution still frames.

---

## Silent Windows Printing (`src/bridge/printer.mjs`)

- Configured per booth via `printEnabled`, `printerName`, and `paperProfile` (`2x6` / `4x6`).
- Receives the rendered composite PNG and `copies` count (`1 + extraPrints`), formats to target print dimensions/DPI, and sends directly to the Windows Print Spooler without OS print dialogs.
- Reports print outcome (`printed` / `skipped` / `failed`) back to the Central Service so failures are visible in the Admin Dashboard.

---

## Resilience & Local Caching

- **Asset Cache**: Booth config, branding images, categories, and frame PNG overlays are cached on local disk (`BRIDGE_DATA_DIR/cache`) so the Kiosk remains responsive even on slow venue Wi-Fi.
- **Upload & Status Retry Queue**: If the venue internet drops right after capture, the bridge persists the session payload and media files locally (`BRIDGE_DATA_DIR/queue`) and retries with exponential backoff until the Central Service confirms receipt.
- **No Native C++ Build on Booth PCs**: `src/bridge/` has its own `package.json` without `better-sqlite3` or `stripe`, requiring only Node.js `>= 22.5` on Windows.
- **Safe-Idle Central OTA & Emergency Maintenance**:
  - Kiosk reports its active screen via `GET /api/readiness?screen=<screen>`, so the Bridge knows when the booth is truly idle (`welcome` and no `activeOrderId`) before running `scripts/windows-bootstrap.ps1 -Action Update -NonInteractive`.
  - `AUTO_OTA_UPDATE=true` is enabled by default for central fleet pushes/rollbacks (with local opt-out via `AUTO_OTA_UPDATE=false`, overridable only by Super Admin Emergency Push while idle).
  - Progress (`downloading`, `verifying`, `restarting`, `rolled_back`, `failed`, `succeeded`) is reported back to Central via `/api/booths/:id/releases/status` and `/releases/ack`, and `Invoke-StartKiosk` always relaunches Kiosk after both updates and automatic rollbacks.
  - Central Emergency Maintenance (`maintenance.paused`) propagates via heartbeat to display the maintenance overlay on `welcome` and blocks new PromptPay orders server-side (`503 payments_paused`) without interrupting active guest sessions.

---

## Automated Hardware Diagnostics & Camera-Conflict Detection (`src/bridge/diagnostics.mjs`)

Designed so non-technical operators never need to open PowerShell or Device Manager to debug cameras or printers:

- **What it scans (read-only)**:
  - **Webcams / Video Capture Devices** (Windows `Camera` PnP class / macOS `SPCameraDataType`)
  - **USB DSLR / Imaging Devices** (Windows `Image`/`WPD` class — detects Canon/Nikon/Sony cameras plugged via USB even before a Webcam driver is installed)
  - **Browser Cameras** (`navigator.mediaDevices.enumerateDevices()` labels sent on manual scan from Kiosk Local Setup Modal)
  - **Physical vs Virtual Printers** (separates real photo printers like DNP/Hiti/Canon SELPHY/Epson from `Microsoft Print to PDF`, `Fax`, `OneNote`, `XPS`)
  - **Conflicting Apps Holding Camera Handles**: Detects `EOSUtility`, `digiCamControl`/`CameraControl` (flagged in `webrtc` mode, allowed in `dslr`/`hybrid` mode), `OBS`, `Zoom`, `Teams`, `WindowsCamera`, `ImagingEdge`, `Lightroom`, `CaptureOne`, etc.
- **When it runs & logs automatically**:
  - Every Bridge startup (including right after every OTA update, tagged with `bridgeVersion`)
  - Every 15 minutes while idle (logs a new `system/hardware_scan` entry whenever attached devices or conflicting processes change)
  - Automatically whenever Kiosk reports `camera_lost`, `camera_error`, or `dslr_capture_failed`
  - On-demand via the 1-Click **"สแกนกล้อง & เครื่องพิมพ์ทั้งหมด"** button (`POST /api/local/diagnostics/scan`, PIN-protected)
- **Where operators see it**:
  - **Kiosk Local Setup Modal → Section 4**: Summary metrics, plain-Thai diagnosis with actionable `fixHint`, device lists, and daily JSONL local log viewer (`BRIDGE_DATA_DIR/logs/booth-YYYY-MM-DD.jsonl`).
  - **Admin Dashboard → แจ้งเตือน & Log → ฮาร์ดแวร์ & กล้อง**: Live fleet view synced via `POST /api/booths/:boothId/heartbeat` (`status_json.hardwareInventory`), plus historical `hardware_scan` entries in Event Logs and automatic `camera_in_use_conflict` / `camera_recovered` alerts.

---

## Future Platform Notes (P3 research — not implemented)

Full tier definitions live in [`docs/CHANGELOG_AND_ROADMAP_TH.md`](CHANGELOG_AND_ROADMAP_TH.md) under **Low-Cost Booth Hardware Tiers**. Summary for implementers:

### Recommended today (zero code rewrite)
- **Tier A1**: Compact Windows Mini PC + portable USB-C/HDMI touch monitor (11–14") for 24/7 booths — tablet-like footprint without battery swelling; full `digiCamControl` DSLR + Windows silent dye-sub print + existing OTA/OpenSSH.
- **Tier A2**: Used Windows tablet (e.g. Surface Go / Surface Pro) + powered USB-C hub for portable/event booths — same Windows Bridge/Kiosk stack.

### Primary future non-Windows track (if approved later)
- **Tier B**: Linux Mini PC / Raspberry Pi 5 with **`libgphoto2`** (DSLR PTP / live-view) and **`CUPS`/`Gutenprint`** (silent print via `lp`, partially stubbed in `src/bridge/printer.mjs`). Prefer this over Android for Node 22 + Chromium `--kiosk` + OpenSSH + `cloudflared` reuse.

### Explicit non-goals near-term
- **Standalone Android Bridge port**: not recommended (24/7 battery swelling, Doze/process kills, dual-platform cost, weak silent dye-sub). If Android is used later, prefer **thin-client UI** over LAN to a Local Hub (Mini PC/Pi) that holds Bridge + printers + `BOOTH_TOKEN`.
- **ESP32**: accessory only (shutter GPIO, LED, sensors over UART/USB) — never a Booth PC / Bridge replacement.

### Invariants that any future platform must keep (`AGENTS.md`)
- Booth Bridge binds **loopback only** (`127.0.0.1`) and is the **only** place that holds `BOOTH_TOKEN` (never in the kiosk/browser bundle).
- DSLR / camera-adapter URLs must remain **loopback-only** (`127.0.0.1`) — today `pb-camera-daemon` at `:5514` and digiCamControl at `:5513`; a future `gphoto2` adapter must still sit behind the same loopback boundary.
- Production **OTA**, **OpenSSH healing**, **remote remediation**, and **silent Windows `PrintDocument`** remain **`win32`-only** until an explicit P3 Linux track is approved and shipped.
