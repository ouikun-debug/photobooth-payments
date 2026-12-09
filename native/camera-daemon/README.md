# `pb-camera-daemon` (headless DSLR)

Loopback HTTP daemon (`http://127.0.0.1:5514`) that drives USB DSLRs **without** opening `CameraControl.exe` WPF windows.

## Backends (Phases A–D)

| `PB_CAMERA_BACKEND` | Status | Notes |
|---|---|---|
| **`digicam_devices` (default)** | Production | Loads digiCam `CameraControl.Devices.dll` via reflection (Nikon MAID + Canon EDSDK inside DCC). **x86** build. |
| **`maid`** | Phase B runtime (gated) | When `PbMaidCore.dll` + `Type0003.md3` are in `PB_MAID_DIR` (see `native/maid-core/`), uses `MaidCameraSession` (STA LV JPEG). **`nativeReady=true` only after USB connect**. Bridge **ignores** until `PB_CAMERA_MAID_RUNTIME=1`. Missing DLL → `NativeGatedSession` (`nativeReady=false`). |
| **`edsdk`** | Gated scaffold (Phase D) | Looks for EDSDK under `PB_EDSDK_DIR`; **`nativeReady=false`** until licensed SDK + soak. Bridge ignores until `PB_CAMERA_EDSDK_RUNTIME=1`. |

**Strict cutover:** keep `PB_CAMERA_DIGICAM_FALLBACK=1` (default). Do **not** set `PB_CAMERA_ALLOW_HARD_CUT=1` with fallback `0` until the matching brand has field soak (Phase C Nikon / Phase D Canon). Webcam (`cameraMode=webrtc`) never uses this daemon.

`auto` as backend name maps to **`digicam_devices`** (no silent native switch).

## Runtime dependency (default backend)

Uses the booth’s installed digiCamControl tree:

- `CameraControl.Devices.dll` (wraps Nikon MAID + Canon EDSDK)
- Sibling native modules (`EDSDK.dll`, Nikon `.md3`, etc.)

Set `DCC_DIR` to override the default `C:\Program Files (x86)\digiCamControl`.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/health` | JSON readiness / `backend` / `nativeReady` / camera list / LV stats |
| `POST` | `/liveview/start` | Start Live View (RAM JPEG pump) |
| `POST` | `/liveview/stop` | Stop Live View |
| `GET` | `/liveview.jpg` | Latest JPEG (`X-Frame-Seq`) or `204` |
| `POST` | `/capture?mode=Capture\|CaptureNoAf` | Raw JPEG body |

Idle Live View auto-stops after ~10s with no HTTP readers.

## Build (Windows booth or CI)

```powershell
# Default production (digiCam Devices.dll) — x86
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\camera-daemon\build.ps1

# x64 only when experimenting with gated MAID Type0003.md3 (do not mix with x86 DCC)
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\camera-daemon\build.ps1 -Platform x64
```

Produces `native/camera-daemon/bin/pb-camera-daemon.exe` (gitignored `*.exe`). The Windows OTA pack ships **sources + `build.ps1`**; bootstrap compiles on first use when an exe is missing.

## Phase A → B (Nikon D5000)

On the booth PC (not macOS):

```powershell
# Phase A: official Type0003 sample
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\smoke-nikon-maid-phase-a.ps1

# Phase B: build thin C ABI + x64 daemon, then field LV
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\maid-core\build.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\camera-daemon\build.ps1 -Platform x64
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\smoke-nikon-maid-phase-b.ps1
```

Or one-shot field kit (build + optional Live HTTP):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\smoke-nikon-maid-field-soak.ps1 -Build -StartDaemon -Live
```

Set `PB_CAMERA_BACKEND=maid` and `PB_MAID_DIR=...\native\maid-core\bin`. Keep `PB_CAMERA_DIGICAM_FALLBACK=1`. Only after LV+capture soak: `PB_CAMERA_MAID_RUNTIME=1`. Capture uses item/DRAM JPEG acquire (`v1.2.44+`); digiCam remains fallback until Phase C.

## Nikon `S-SDKD5000-011BF-ALLIN/`

Reference / compile input for `native/maid-core` (MAID Type0003 docs + x64 binaries). **Do not** redistribute in OTA without license review. After `maid-core\build.ps1`, point `PB_MAID_DIR` at `native\maid-core\bin` (contains `PbMaidCore.dll` + copied `Type0003.md3`).

## Nikon Image SDK `SDK-252/` (NkImg)

Not used. That tree is Nikon’s **Image** SDK (NEF/color processing), not USB Live View/capture.

## Canon EDSDK (Phase D)

Obtain Canon EDSDK under license; set `PB_EDSDK_DIR`. Scaffold reports `backend=edsdk` + `nativeReady=false` until LV/capture is implemented and soaked. Until then Canon booths keep digiCam.
