# `pb-camera-daemon` (headless DSLR)

Loopback HTTP daemon (`http://127.0.0.1:5514`) that drives Nikon/Canon USB cameras **without** opening `CameraControl.exe` WPF windows.

## Runtime dependency

Uses the booth’s installed digiCamControl tree:

- `CameraControl.Devices.dll` (wraps Nikon MAID + Canon EDSDK)
- Sibling native modules (`EDSDK.dll`, Nikon `.md3`, etc.)

Set `DCC_DIR` to override the default `C:\Program Files (x86)\digiCamControl`.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/health` | JSON readiness / camera list / LV stats |
| `POST` | `/liveview/start` | Start Live View (RAM JPEG pump) |
| `POST` | `/liveview/stop` | Stop Live View |
| `GET` | `/liveview.jpg` | Latest JPEG (`X-Frame-Seq`) or `204` |
| `POST` | `/capture?mode=Capture\|CaptureNoAf` | Raw JPEG body |

Idle Live View auto-stops after ~10s with no HTTP readers.

## Build (Windows booth or CI)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\camera-daemon\build.ps1
```

Produces `native/camera-daemon/bin/pb-camera-daemon.exe` (gitignored `*.exe`). The Windows OTA pack ships **sources + `build.ps1`**; bootstrap compiles on first use when an exe is missing.

## Nikon `S-SDKD5000-011BF-ALLIN/`

Reference / field validation only (MAID Type0003 docs + x64 samples). **Do not** redistribute or bind those binaries in this daemon — bitness and license differ from the digiCamControl x86 host path.

## Nikon Image SDK `SDK-252/` (NkImg)

Not used. That tree is Nikon’s **Image** SDK (NEF/color processing), not USB Live View/capture. Runtime tether stays on digiCamControl `Devices.dll`. Keep local copies gitignored — do not pack into OTA.
