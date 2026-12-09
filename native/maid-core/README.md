# `PbMaidCore` (Phase B — Nikon MAID Type0003)

Thin C ABI used by `pb-camera-daemon` when `PB_CAMERA_BACKEND=maid`.

## Rules (strict)

- **Do not** redistribute Nikon `S-SDKD5000` / `Type0003.md3` in OTA without license review (keep gitignored).
- **Do not** hard-cut digiCam until Phase C soak on LobFon.
- Webcam / Canon paths unchanged (Canon waits Phase D EDSDK).

## Build on the Windows booth (x64)

1. Place licensed SDK at repo `S-SDKD5000-011BF-ALLIN/` (or set `PB_MAID_SDK`).
2. Install VS Build Tools (C++ x64). **CRT:** prefer app-local `runtime-x64/` (see below) so the booth does not need a separate VC++ Redistributable install.
3. Close digiCamControl / `pb-camera-daemon` (exclusive USB).
4. Camera USB = **PTP**.
5. Run:

```powershell
# Once on any Windows+VS machine (then commit DLLs for OTA all-in-one):
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\harvest-msvc-runtime-x64.ps1

powershell -NoProfile -ExecutionPolicy Bypass -File .\native\maid-core\build.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\native\camera-daemon\build.ps1 -Platform x64
```

`build.ps1` copies `runtime-x64\*.dll` next to `PbMaidCore.dll` (and auto-harvests from VS Redist if the folder is empty).

6. Point env (`.env.agent`):

```
PB_CAMERA_BACKEND=maid
PB_MAID_DIR=C:\photobooth-payments\native\maid-core\bin
PB_CAMERA_MAID_RUNTIME=0
PB_CAMERA_DIGICAM_FALLBACK=1
```

7. One-shot field kit (preferred on booth):

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\smoke-nikon-maid-field-soak.ps1 -Build -StartDaemon -Live
```

8. Confirm report `data\bridge\maid-soak-report.json` + `/health` (`nativeReady`, `phase=B_maid_capture_harden`) before setting `PB_CAMERA_MAID_RUNTIME=1` (keep `DIGICAM_FALLBACK=1`).

## Capture path

`pb_maid_capture_jpeg` after `CapStart(Capture)`:

1. Poll source `Children` for a new DRAM item ID
2. `AddChild` item → Image data object → `DataProc` + `Acquire` (in-memory File/JPEG)
3. Fallback: `CurrentPreviewID` + `GetPreviewImageNormal` (strip 32-byte header)
4. `DeleteDramImage` + `RemoveChild` to free camera DRAM

Camera should be set to **JPEG** (or JPEG+NEF); NEF-only may only yield the preview fallback.

## API

See [`pb_maid_api.h`](pb_maid_api.h). Sources compile Nikon `Function.cpp` / `CallBack.cpp` **from the local SDK path** (not copied into this repo).
