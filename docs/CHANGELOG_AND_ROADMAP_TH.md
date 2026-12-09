# สถานะระบบปัจจุบัน, ประวัติการแก้ไข และแผนพัฒนาในอนาคต (`photobooth-payments`)

> **ข้อบังคับสำหรับ Dev และ AI ทุกคน (ดูรายละเอียดเต็มใน `.cursor/rules/dev-workflow-and-docs.mdc` และ `AGENTS.md`)**
> 1. **ต้อง `git pull` จาก `origin main` ก่อนเริ่มแก้ไขทุกครั้ง**
> 2. **ต้องเขียน Automated Test (`tests/*.test.mjs`) ครอบคลุมทุกฟังก์ชัน/API/ฟีเจอร์ที่เพิ่มหรือแก้ไข และรัน `npm run format && npm run check` ให้ผ่าน 100%**
> 3. **ต้องอัปเดตไฟล์นี้ (`docs/CHANGELOG_AND_ROADMAP_TH.md`) และเอกสาร `.md` ที่เกี่ยวข้องทุกครั้งที่มีการแก้ไข**
> 4. **ห้าม `git commit` / `git push` / Deploy VPS / Publish OTA เองโดยไม่ได้รับการยืนยันจากผู้ใช้**

---

## 1. สถานะระบบปัจจุบัน (Current System Status)

อัปเดตล่าสุด: **9 ธันวาคม 2026 (UTC+7)**

| รายการ | สถานะปัจจุบัน | รายละเอียด |
|---|---|---|
| **Production URL (Central & Admin)** | 🟢 **Live & Healthy** | `https://photobooth.betweensunandmoon.coffee/` (`HTTP/2 200`, `{"ok":true,"db":"ok"}`) |
| **VPS Host & Container** | 🟢 **Running** | Host `bsm` (`2.31.148.2`), Docker container `photobooth-payments-payments-1` หลัง `bsm-costing-nginx-1` + Cloudflare Full (Strict) |
| **เวอร์ชันแอป / Git Commit บน Production** | 🟢 **Central `v1.2.50` (`9ce6cdd`)** / Booth OTA **`v1.2.50`** | exposure retry + provider-switch + session preflight |
| **SQLite Schema Version** | **`PRAGMA user_version = 10`** | v10: `orders.payment_provider` + `beam_events` + `payment_provider` settings |
| **Automated Test Suite** | 🟢 **`v1.2.50`** | + ensureSessionApply / lastApply |
| **Admin SPA Performance (Live Verified)** | 🟢 **Verified on Production** | ตรวจสดบน `https://photobooth.betweensunandmoon.coffee/` แล้ว: Nginx (`photobooth.conf`) + Cloudflare ส่ง `content-encoding: br` (ไฟล์แรก `index-*.js` เหลือ **12.3 KB over the wire**), `cache-control: public, max-age=31536000, immutable` บน `/assets/*`, `no-cache` บน `/`, `cross-origin-opener-policy: same-origin`, `strict-transport-security: max-age=31536000; includeSubDomains` |
| **Mobile / iPhone UX (`390×844`)** | 🟢 **Hybrid Native-feel** | iOS Bottom Tab Bar + More Sheet, 3-Step Frame Wizard Stepper, Booths Sub-tabs + Sticky Save Bar, ความยาวหน้าลดลง 58–78%, ไม่มี horizontal overflow |
| **Windows Booth OTA Release** | 🟢 **`v1.2.50` (`0d9a1aef-…`)** | stable sha256 `a6585f18…`; exposure reliability |
| **B2B theme `between-takes`** | 🟢 **`v1.2.43`** | ครีมฟิล์ม + หมึก + cobalt cobalt บน Gen Z flow |
| **B2B หลบฝน Kiosk Theme (`lobfon`)** | 🟢 **`v1.2.41` prep cues** | ก่อนเปิดกล้องใช้ข้อความ Gen Z แทนเลข 3-2-1 |

---

## 2. ประวัติการแก้ไข (Change History / Changelog)

### 2026-12-09 — `v1.2.50` Exposure apply retry + provider-switch + session preflight
**บทบาท:** Senior Dev + UX — ปิดช่องว่าง one-shot 4.5s, failover หัวกล้อง, และรีเซ็ตค่าระหว่างรอบแขก (ยังไม่ hard-cut digiCam)
- **`createCameraSettingsApplyScheduler`:** retry 4.5s→12s→25s→45s→60s; debounce re-apply หลัง digiCam↔headless; `ensureSessionApply` ก่อน LV/capture ครั้งแรกของรอบ
- **`createPreferredDslrAdapter`:** `onProviderChange` เมื่อสลับ provider จริง
- **Bridge:** mark session ตอนสร้าง/start ออเดอร์; MJPEG + WS `beforeSubscribe` + `POST /api/camera/capture`
- **API/UI:** `lastApply` บน `GET|PUT /api/local/camera/settings` + แจ้ง drift ใน Local Setup
- **Tests:** scheduler + session once-per-window + provider-change hook
- **Database Migration:** ไม่มี
- **Central:** Live `v1.2.50` / `9ce6cdd`
- **Windows OTA:** `id=0d9a1aef-3dda-45e6-9156-ea3606806ac2`, channel `stable`, commit `9ce6cdd`, sha256 `a6585f18f4d053813e3eee4ee8aca833f2398ee386011077acd87e571671b026`

### 2026-12-09 — docs: mark `v1.2.50` Central + Windows OTA published
- **Central:** `v1.2.50` / commit `9ce6cdd` (`/health` ok)
- **OTA Live:** `id=0d9a1aef-3dda-45e6-9156-ea3606806ac2`, channel `stable`, sha256 `a6585f18f4d053813e3eee4ee8aca833f2398ee386011077acd87e571671b026`

### 2026-12-09 — `v1.2.49` Apply saved DSLR exposure on Bridge start
**บทบาท:** UX/UI + Senior Dev — ค่า Local Setup ไม่หายหลังรีบูตตู้ (ยังไม่ hard-cut digiCam)
- **`camera-settings.mjs`:** `hasAnyConfiguredCameraSettings` + `applyConfiguredCameraSettingsBestEffort`
- **Bridge:** หลัง listen ~4.5s apply `DSLR_*` จาก `.env.agent` → digiCam/headless; telemetry `camera_settings_applied` / `_failed`
- **Tests:** `camera-settings.test.mjs`
- **Database Migration:** ไม่มี
- **Central:** Live `v1.2.49` / `e92de3a`
- **Windows OTA:** `id=07279fa5-7f5b-4255-b743-46a9ed879c19`, channel `stable`, commit `e92de3a`, sha256 `ce3a4f733c9832d6f041fea9a8b7c0ed96de47d6c8d926b0480a82acd6c070c0`

### 2026-12-09 — docs: mark `v1.2.49` Central + Windows OTA published
- **Central:** `v1.2.49` / commit `e92de3a` (`/health` ok)
- **OTA Live:** `id=07279fa5-7f5b-4255-b743-46a9ed879c19`, channel `stable`, sha256 `ce3a4f733c9832d6f041fea9a8b7c0ed96de47d6c8d926b0480a82acd6c070c0`

### 2026-12-09 — `v1.2.48` Diagnostics SSOT: `dslrProvider` headless :5514 vs digiCam :5513
**บทบาท:** Senior Dev + Software Manager — triage หน้างานไม่เข้าใจผิดว่ามีแค่ digiCam (ไม่ hard-cut)
- **Scorecard:** `evaluateDiagnosticScorecard` เพิ่ม `pb_camera_daemon_5514` + provider-aware mismatch; digiCam 5513 เป็น warn เมื่อ headless พร้อม
- **Doctor (`windows-bootstrap.ps1`):** probe `/health` ที่ 5514 แล้ว derive effective provider
- **Heartbeat / Central:** คง `cameras.dslrProvider` ใน inventory + `hardwareHealth.dslrProvider`
- **UI:** Local Setup + Admin Alerts แสดงเส้นทาง DSLR; ข้อความ test-dslr แยก headless/digiCam
- **Tests:** headless-primary scorecard + inventory persist (118)
- **Database Migration:** ไม่มี
- **Central:** Live `v1.2.48` / `925ff9b`
- **Windows OTA:** `id=62978f46-b15a-4012-8c2f-a8f0cc1fa39a`, channel `stable`, commit `925ff9b`, sha256 `75a19f7b7c6b09c654b5294ec0b4d51209e9b0f70af0dd915e9a32527446b710`

### 2026-12-09 — docs: mark `v1.2.48` Central + Windows OTA published
- **Central:** `v1.2.48` / commit `925ff9b` (`/health` ok)
- **OTA Live:** `id=62978f46-b15a-4012-8c2f-a8f0cc1fa39a`, channel `stable`, sha256 `75a19f7b7c6b09c654b5294ec0b4d51209e9b0f70af0dd915e9a32527446b710`

### 2026-12-09 — `v1.2.47` Admin CSP fix + app-local MSVC CRT harvest
**บทบาท:** Senior Dev + Software Manager — ปิด CSP console บน Admin + เส้นทาง all-in-one CRT สำหรับ MAID
- **Central CSP:** อนุญาต Google Fonts + Cloudflare Insights; theme boot → `/theme-boot.js` (ไม่เปิด `script-src 'unsafe-inline'`)
- **MSVC CRT:** `harvest-msvc-runtime-x64.ps1` → `runtime-x64/`; `build.ps1` copy คู่ `PbMaidCore.dll`; Phase A รับ app-local
- **หมายเหตุ:** DLL จริงยังต้อง harvest บน Windows+VS แล้ว commit ภายหลัง — รอบนี้ส่งสคริปต์/README ใน OTA
- **Tests:** CSP asserts + CRT harvest contracts (118)
- **Database Migration:** ไม่มี
- **Central:** Live `v1.2.47` / `1dd9095`
- **Windows OTA:** `id=93e3e587-1c17-446c-b1df-540184d3adde`, channel `stable`, commit `1dd9095`, sha256 `2883ada23f7ea44efde505afc68d7ff5e8809eaac61029d0af08248edc6a80f4`

### 2026-12-09 — docs: mark `v1.2.47` Central + Windows OTA published
- **Central:** `v1.2.47` / commit `1dd9095` (`/health` ok)
- **OTA Live:** `id=93e3e587-1c17-446c-b1df-540184d3adde`, channel `stable`, sha256 `2883ada23f7ea44efde505afc68d7ff5e8809eaac61029d0af08248edc6a80f4`

### 2026-12-09 — `v1.2.46` Local Setup camera exposure + field-soak PS5.1 fixes
**บทบาท:** UX/UI + Senior Dev — ช่างปรับแสงจากตู้ + แก้ soak kit จากรันบนบูธจริง โดยไม่ hard-cut digiCam
- **Kiosk:** แผง «ปรับแสงกล้อง DSLR» ใน `LocalSetupModal` (ISO / shutter / aperture / EV / WB) + live preview
- **Bridge:** `GET|PUT /api/local/camera/settings` · `camera-settings.mjs` · digiCam `CMD=Set` · headless `/settings`
- **Daemon:** `CameraWorker` PropertyValue reflection สำหรับ exposure
- **Persist:** `DSLR_ISO` / `DSLR_SHUTTER_SPEED` / `DSLR_APERTURE` / `DSLR_EXPOSURE_COMP` / `DSLR_WHITE_BALANCE`
- **Field soak:** `Start-Process -FilePath`; ไม่ส่ง `-MaidBinDir` ว่าง; S-SDK blocker; VC++ + `vcruntime140.dll`; soft-start `digicam_devices` ถ้าไม่มี MAID DLL
- **Tests:** `camera-settings.test.mjs` + `camera-native-policy.test.mjs`
- **Database Migration:** ไม่มี
- **Central deploy:** ไม่รอบนี้ (ยัง `v1.2.43`)
- **Windows OTA:** `id=2111b973-7f82-4f0c-9098-23a290621d82`, channel `stable`, commit `7a6e3a4`, sha256 `af8be29a14d8c56d04f7fce89300388425496f6aad016a3acda2316a81506789`

### 2026-12-09 — docs: mark `v1.2.46` Windows OTA published
- **OTA Live:** `id=2111b973-7f82-4f0c-9098-23a290621d82`, channel `stable`, commit `7a6e3a4`, sha256 `af8be29a14d8c56d04f7fce89300388425496f6aad016a3acda2316a81506789`
- **Central:** ไม่ redeploy (ยัง `v1.2.43`)

### 2026-12-09 — docs: mark `v1.2.45` Windows OTA published
- **OTA Live:** `id=46108aaa-1988-4d70-bf28-52cc7f35836e`, channel `stable`, commit `66d52cc`, sha256 `94c2cbdbc9b39aa333845dd1032138fbb81d2ebd95ff767a8d6de0dad3fac405`
- **Central:** ไม่ redeploy (ยัง `v1.2.43`)

### 2026-12-09 — `v1.2.45` Phase A/B field soak kit (one-shot script + OTA pack)
**บทบาท:** Software Manager + Senior Dev — ปิดช่องว่าง “รันบนบูธยังไง” โดยไม่ hard-cut digiCam
- **OTA:** `id=46108aaa-1988-4d70-bf28-52cc7f35836e`, channel `stable`, commit `66d52cc`, sha256 `94c2cbdbc9b39aa333845dd1032138fbb81d2ebd95ff767a8d6de0dad3fac405`
- **ใหม่:** `scripts/smoke-nikon-maid-field-soak.ps1` (`-Build` / `-StartDaemon` / `-Live` / `-WriteEnvMaidBackend`) — ห้ามเปิด hard-cut; RUNTIME คง 0 จนกว่าจะแก้ `.env.agent` เองหลัง PASS
- **Evidence:** `data/bridge/maid-soak-report.json`
- **OTA pack:** รวม smoke A/B/field-soak + `native/maid-core` sources (ไม่ใส่ Nikon `.md3`/DLL จาก S-SDK)
- **Docs:** `kiosk-and-hardware.md`, `ARCHITECTURAL_DEBT_TH.md`, daemon README, `.env.agent.example`
- **Tests:** 112 (+ field-kit contract)
- **Database Migration:** ไม่มี
- **Central deploy:** ไม่รอบนี้

### 2026-12-09 — docs: mark `v1.2.44` Windows OTA published
- **OTA Live:** `id=5f6141ce-0183-4cbb-997d-8e679f9ba770`, channel `stable`, commit `4409bfa`, sha256 `7e4411d450c0dcf48fed8c27adaecd377746763676aee82870311998c3e8c7df`
- **Central:** ไม่ redeploy (ยัง `v1.2.43` / `c6afe90`)

### 2026-12-09 — `v1.2.44` Phase B capture harden (MAID item/DRAM JPEG)
**บทบาท:** Senior Dev — ปิด `item acquire TODO` ใน `PbMaidCore` โดยไม่ hard-cut digiCam
- **OTA:** `id=5f6141ce-0183-4cbb-997d-8e679f9ba770`, channel `stable`, commit `4409bfa`, sha256 `7e4411d450c0dcf48fed8c27adaecd377746763676aee82870311998c3e8c7df`
- **`native/maid-core/pb_maid_api.cpp`**: หลัง `CapStart(Capture)` → poll Children → `AddChild` item → `DataProc`+`Acquire` (JPEG ในหน่วยความจำ) → fallback `CurrentPreviewID`+`GetPreviewImageNormal` (ตัด header 32 ไบต์) → `DeleteDramImage`
- **Daemon health:** `phase=B_maid_capture_harden` ใน `MaidCameraSession`
- **Smokes/tests:** `smoke-nikon-maid-phase-b.ps1` ตรวจ source contract; `tests/camera-native-policy.test.mjs` (+1 → 111)
- **Gates คงเดิม:** `PB_CAMERA_MAID_RUNTIME` default OFF; `DIGICAM_FALLBACK=1` — ต้อง field soak + rebuild DLL บนบูธก่อนเปิด runtime
- **Docs:** `ARCHITECTURAL_DEBT_TH.md` (park refactor จนกว่ากล้องปิด)
- **Database Migration:** ไม่มี
- **Central deploy:** ไม่รอบนี้ (health ยัง `1.2.43`)

### 2026-12-09 — จดหนี้สถาปัตย์ไว้ทำหลังกล้อง (`ARCHITECTURAL_DEBT_TH.md`)
**บทบาท:** Software Manager — park งาน refactor/เงิน/docs จนกว่างานกล้องปิด
- **เอกสารใหม่:** [`docs/ARCHITECTURAL_DEBT_TH.md`](./ARCHITECTURAL_DEBT_TH.md) — คิว P0–P3, แผนที่ theme/DSLR/payment dual paths, DoD
- **กติกา:** อย่า hard-cut digiCam / อย่าลุย dual-journey ใหญ่ก่อน Phase A–B soak + MAID capture harden
- **Database Migration:** ไม่มี
- **Deploy:** ไม่ต้อง (docs only)

### 2026-12-09 — `v1.2.43` BETWEEN TAKES theme + กรอบแถบฟิล์ม (OTA + Central Live)
**บทบาท:** UX/UI + Senior Dev — คาเฟ่ Between Sun & Moon บน flow Gen Z หลัก
- **OTA:** `id=ad51d23a-0fa1-46e4-a1b5-8d956ca891c6`, channel `stable`, commit `c6afe90`, sha256 `75c017ae43a03f908dbf1aac38cdcfe772920963c7dc4529ef7d1a21577971a8`
- **Central:** health `version=1.2.43`, `commit=c6afe90`
- **Theme:** `between-takes` (ครีมฟิล์ม + หมึก + จุด cobalt) ใน `kioskThemes.ts` / CSS / welcome brand-first
- **Frame preset:** `2x6-between-takes-3cut` (600×1800, 3 ช็อต) + overlay `assets/frames/between-takes-2x6-overlay.png` + sample `web/kiosk/public/between-takes/strip-preview.png`
- **Flow:** ไม่แยก journey แบบ lobfon; แนะนำ `tutorial.enabled=false` + `paperProfile=2x6`
- **Docs:** `docs/kiosk-and-hardware.md` setup Admin
- **Tests:** 110 (bootstrap `between-takes` + frame preset + asset smoke)
- **Database Migration:** ไม่มี

### 2026-12-09 — `v1.2.42` Phase B Nikon MAID runtime (OTA Live)
**บทบาท:** Senior Dev + Software Manager — LV path จริงใน daemon โดยไม่ตัด digiCam
- **OTA:** `id=b5aa17b8-f4bc-4f7e-8630-48bdf649541a`, channel `stable`, commit `dd7cfe0`, sha256 `00c62a8ee9dff840225bc507e5538fac6f853fddb38b42a144e733ac87265388`
- **`native/maid-core/`**: `PbMaidCore.dll` C ABI (`pb_maid_init` / LV JPEG / capture preview) ลิงก์ `Function.cpp`+`CallBack.cpp` จาก S-SDK บนบูธ (ไม่ vendor ใน git)
- **`MaidCameraSession.cs`**: STA marshal, `nativeReady=true` เฉพาะเมื่อต่อกล้องได้; soft-fail เก็บ `/health` ไว้ให้ Bridge fallback digiCam
- **Daemon**: `PB_CAMERA_BACKEND=maid` ใช้ PbMaidCore เมื่อมี DLL+`Type0003.md3`; ไม่มี → `NativeGatedSession`
- **Smokes**: `scripts/smoke-nikon-maid-phase-a.ps1` + **`phase-b.ps1`**
- **Gates**: `PB_CAMERA_MAID_RUNTIME` ยัง default OFF; `DIGICAM_FALLBACK=1`; capture full item acquire อาจยัง TODO → digiCam
- **Tests:** 108 (`tests/camera-native-policy.test.mjs` Phase B probe)
- **Database Migration:** ไม่มี
- **Central deploy:** ไม่รอบนี้ (health ยัง `1.2.39`)

### 2026-12-09 — `v1.2.41` LobFon prep cue Gen Z (OTA Live)
**บทบาท:** UX/UI — หน้าจอดำก่อน Live View ไม่ให้รู้สึกเย็น/เหมือนนาฬิกา
- **OTA:** `id=ef4a43fc-14e8-4064-9a04-16ed2009a65e`, channel `stable`, commit `941d369`, sha256 `36daafdcbcaefbcb832a94f2f402156b46061b4b8429ea495f11a5cbf4e466b9`
- **Copy:** `เตรียมตัว~` → `มองกล้อง!` → `ยิ้ม!` (+ hint) ใน `prepCues.ts` / `LobfonCountdown.tsx`
- **CSS:** pill `.lf-prep-cue` + pop animation (จังหวะ 3 วิเดิม)
- **ไม่แตะ:** นับถอยหลังรายช็อตใน CaptureStudio
- **Tests:** 107 tests
- **Database Migration:** ไม่มี
- **Central deploy:** ยังไม่รอบนี้

### 2026-12-09 — `v1.2.40` Native camera A→D scaffold (OTA Live)
**บทบาท:** Senior Dev + Software Manager — วางโครงสร้างถึง Phase D โดยไม่ตัดตาข่าย digiCam
- **OTA:** `id=3e716229-d495-48b9-8353-e1a17d6a7435`, channel `stable`, commit `60d339e`, sha256 `c4a5630d4f0b5b512146ffdf7e2012196199132cc3916c8649328aad8bddbfb6`
- **Daemon:** `PB_CAMERA_BACKEND=digicam_devices|maid|edsdk` — default ยัง Devices.dll; maid/edsdk = `NativeGatedSession` (`nativeReady=false`)
- **Bridge:** `camera-native-policy.mjs` — digiCam fallback default ON
- **Phase A:** `scripts/smoke-nikon-maid-phase-a.ps1`
- **Central deploy:** ยังไม่รอบนี้ (health ยัง `1.2.39`) — docs ใน Git เท่านั้นจนกว่าจะ deploy
- **Database Migration:** ไม่มี

### 2026-12-09 — อัปเดต `README.md` ให้ตรงสถานะ `v1.2.39`
**หัวข้อ:** README หลักสะท้อน production ปัจจุบัน
- **เพิ่ม:** สถานะเวอร์ชัน/schema, ลิงก์ changelog + analytics + camera-daemon, Beam webhook ใน architecture diagram, `pb-camera-daemon` / digiCam failover, การ์ดช่องทาง PromptPay ใน Admin, deploy ด้วย `BUILD_COMMIT`, Remote SSH one-liner
- **แก้:** Flow PromptPay ไม่ผูก Stripe อย่างเดียว; ขนาด OTA ~7–8 MB; ตารางซัพพอร์ต Beam
- **Database Migration:** ไม่มี
- **Deploy:** ไม่ต้อง (docs only)

### 2026-12-09 — `v1.2.39` Beam PromptPay + capture loading + ignore SDK-252 (Live)
**หัวข้อ:** รวม Beam QR (Admin API keys), แก้จอขาวหลังชัตเตอร์ + spinner, gitignore Nikon Image SDK
- **Health:** `version=1.2.39`, `commit=5fddfdf`
- **OTA:** `id=e741aa8d-ea49-45ee-8655-9ac078efb43d`, channel `stable`, sha256 `f6cec6f7495307f33901eb5822e9be97c7931a6f235335436a62775d1da8d2ed`
- **Central:** migration v10, `/webhooks/beam`, Admin payment-provider card
- **Kiosk OTA:** CaptureStudio saving/finishing overlay + flash `forwards`
- **Ops:** `SDK-252/` gitignored (NkImg ไม่ใช่ camera tether)
- **Database Migration:** `PRAGMA user_version = 10`

### 2026-12-09 — Ignore Nikon Image SDK `SDK-252/` (ไม่ใช้ใน runtime)
**บทบาท:** Software Manager — กัน commit/OTA ของ NkImg SDK โดยไม่ตั้งใจ
- **`SDK-252/`**: Nikon Image SDK (NEF/สี) — ไม่ใช่ camera tether; ไม่ช่วย LV/ชัตเตอร์; gitignore คู่กับ `S-SDKD5000-…`
- **Docs:** `native/camera-daemon/README.md`, `docs/kiosk-and-hardware.md`, ไฟล์นี้
- **Database Migration:** ไม่มี
- **Deploy:** ไม่ต้อง

### 2026-12-09 — Beam Checkout QR PromptPay (ช่องทางใหม่ + ใส่ API key ใน Admin)
**บทบาท:** Senior Dev + Software Manager + UX — เพิ่มผู้ให้บริการ PromptPay ทางเลือก โดยไม่ทำลาย Stripe path
- **Provider:** Global `stripe` | `beam` ใน `global_settings.payment_provider` + Admin Super Admin หน้า Releases
- **Beam:** Charges API `QR_PROMPT_PAY` (satang), inline QR เหมือนเดิม; webhook `/webhooks/beam` + HMAC; `payment_provider` / `beam_events` migration **v10**
- **Secrets:** Merchant ID + API Key + Webhook HMAC ใส่ใน Dashboard ได้ — GET คืนค่าแบบ mask เท่านั้น; env เป็น fallback
- **Touched:** `src/server/beam.mjs`, `db.mjs`, `webhooks.mjs`, `booth.mjs`, `cleanup.mjs`, `app.mjs`, `index.mjs`, `routes/releases.mjs`, `web/admin/.../ReleasesTab.tsx`, `tests/beam-payments.test.mjs`, docs
- **Database Migration:** `PRAGMA user_version = 10`
- **Deploy:** Central only (+ ตั้ง webhook Lighthouse → `https://<domain>/webhooks/beam`); ไม่ต้อง OTA ตู้

### 2026-12-09 — Kiosk capture loading UX (จอขาวหลังชัตเตอร์ + spinner)
**บทบาท:** Senior Dev + UX/UI — แก้จอขาวค้างระหว่างรอ DSLR บันทึก และให้แขกเห็นว่ากำลังประมวลผล
- **Root cause:** `.flash-overlay` อนิเมชัน 160ms ไม่มี `forwards` → opacity กระโดดกลับเป็นทึบทั้งช่วง `grabSingleFrame`
- **Fix:** `animation-fill-mode: forwards`; overlay `saving` / `finishing` ใน `CaptureStudio`; spinner ใน `LobfonReview` strip ตอนรอ composite
- **digiCam note:** หน้าต่าง digiCam ก่อนถ่ายรอบแรก = bootstrap fallback เมื่อ daemon `:5514` ไม่ healthy (ไม่ใช่ Nikon S-SDK โดยตรง); Bridge ไม่ spawn digiCam — ดู `docs/kiosk-and-hardware.md`
- **Touched:** `web/kiosk/src/components/CaptureStudio.tsx`, `web/kiosk/src/lobfon/LobfonReview.tsx`, `web/kiosk/src/styles.css`, `tests/pricing-and-bridge.test.mjs`, `docs/kiosk-and-hardware.md`, ไฟล์นี้
- **Database Migration:** ไม่มี
- **Deploy:** Windows Booth OTA `v1.2.39` published (`e741aa8d-…`)

### 2026-12-09 — Admin Dashboard dark mode
**บทบาท:** Senior Dev + UX/UI — เพิ่มโหมดมืดให้หน้า Admin ใช้จริงได้โดยไม่ทำลายแบรนด์ LobFon
- **Theme:** `light` / `dark` / `system` (จำใน `localStorage` `pb-admin-theme`), ปุ่มสลับบน topbar + หน้า login + เมนูมือถือ
- **CSS:** `html[data-theme='dark']` โทเคนพื้นผิว/อินพุต/แท็บ/แบนเนอร์; FOUC-safe ใน `web/admin/index.html`
- **Tests/Docs:** `tests/ui-architecture.test.mjs`; `docs/ANALYTICS_MOBILE_UX_AND_PERFORMANCE_TH.md`; ไฟล์นี้
- **Database Migration:** ไม่มี
- **Deploy:** Central only (ไม่ต้อง Windows OTA)

### 2026-12-08 — `v1.2.38` Live on production + OTA published (`042ff97` / `d7279507-…`)
**หัวข้อ:** Deploy Central `v1.2.38` และเผยแพร่ Windows Booth OTA stable
- **Health**: `version=1.2.38`, `commit=042ff97`
- **OTA**: `id=d7279507-29de-4020-813a-bb5c3ca50f79`, channel `stable`, sha256 `0d8b6c40…`
- **หลังอัปตู้**: รัน `irm …/ssh.ps1 | iex` (Admin) ครั้งหนึ่งเพื่อฝัง `PhotoBooth-RemoteSSH` + `PhotoBooth-RemoteSSH-Guard` บนเครื่องเดิม


### 2026-12-08 — Cursor rule: Triple Role Delivery (always-on)
**หัวข้อ:** บังคับเอเจนต์ทำงานครบ 3 บทบาททุกงาน — ดู `.cursor/rules/triple-role-delivery.mdc`
1. **ซีเนียร์เดฟ** — ออกแบบและลงมือทำฟีเจอร์ครบวงจร  
2. **ซอฟต์แวร์แมเนเจอร์** — จัดลำดับงาน คุมขอบเขต MVP ส่งมอบให้ครบ  
3. **UX/UI** — ประสบการณ์/หน้าตา Admin–Kiosk ชัด สุภาพ ใช้จริงได้  
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.38` SSH machine-embed (boot + Guard force-restart) (local, pending deploy/OTA)
**บทบาท:** Senior Dev + Software Manager — ยกระดับ SSH จาก “เรียกตอนสตาร์ท” เป็น **ฝังระดับเครื่อง**
- **`PhotoBooth-RemoteSSH`**: `AtStartup`/`SYSTEM` + `RestartCount 999` + trigger ซ้ำทุก 2 นาที
- **`PhotoBooth-RemoteSSH-Guard`**: งานสั้นทุก 2 นาที บังคับ `Start-ScheduledTask` ถ้า watchdog หยุด
- **`Ensure-RemoteSshAlwaysOnline`**: ตรวจ `Test-RemoteSshTaskMachineEmbedded` แล้วซ่อม/ฝังใหม่ถ้าไม่ครบ; เรียกตอน kiosk-start + OTA pre-stop
- **Watchdog:** reload หลัง OTA ใช้ `exit 1` เพื่อให้ RestartCount/Guard ดึงกลับทันที
- **Tests/Docs:** `tests/pricing-and-bridge.test.mjs`; `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`; ไฟล์นี้
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.38` Risk hardening (Senior Engineer) — SSH 24/7 + DSLR failover (local, pending deploy/OTA)
**บทบาทผู้ดำเนินการ:** Senior Software Engineer / Tech Lead ของ `photobooth-payments` — จัดลำดับความเสี่ยงก่อนปล่อย OTA, ยึด invariant เงิน/SSH/กล้อง, ไม่ปล่อย field-unproven เป็น single point of failure
- **SSH (P0 ops):** `Ensure-RemoteSshAlwaysOnline` — เรียกทุก `kiosk-start` และก่อน OTA stop Bridge; `PhotoBooth-RemoteSSH` ต้องออนไลน์แยกจาก Bridge ตลอด (kill-switch ห้ามยุ่ง task นี้ตอน Update/Stop)
- **DSLR auto (P1):** `createPreferredDslrAdapter` ไม่ sticky แล้ว — re-probe + failover headless↔digicam + remount Live View fanout; capture บังคับ `force` probe
- **USB handoff (P1):** daemon `/health` retry 12s; ถ้าไม่ขึ้น → `Stop-PbCameraDaemon` คืน USB แล้วเปิด digiCam; ไม่ทิ้งตู้ไว้ไม่มีทั้งสองทาง
- **Tests/Docs:** `tests/dslr-liveview.test.mjs` (re-probe), `tests/pricing-and-bridge.test.mjs` (SSH always-on + daemon rollback); ไฟล์นี้; `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`; `docs/kiosk-and-hardware.md`
- **ความเสี่ยงที่ยังเหลือ (ยอมรับชั่วคราว):** ยังไม่ smoke บน Windows+D5000 จริง; bundle จาก Mac ยังไม่มี prebuilt exe (booth csc) — แนะนำปล่อยแกน SSH/OTA ก่อน แล้วค่อยเปิด headless หลัง field smoke (`DSLR_PROVIDER=digicamcontrol` เป็น kill switch)
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.38` Headless `pb-camera-daemon` + digiCam fallback (local, pending deploy/OTA)
**หัวข้อ:** รัน Nikon/Canon DSLR แบบไม่มีหน้าต่าง digiCamControl ทับ Kiosk — ใช้ `CameraControl.Devices.dll` ผ่าน daemon บน `:5514` แล้ว fallback `:5513` อัตโนมัติ
- **Native:** `native/camera-daemon/` (.NET 4.8 x86, reflection load Devices.dll) — `/health`, LV start/stop/`liveview.jpg`, `/capture`; idle stop ~10s; `build.ps1` (csc)
- **Bridge:** `DSLR_PROVIDER=auto|headless|digicamcontrol`, `DSLR_HEADLESS_URL`; `createPreferredDslrAdapter` probe `:5514` ก่อน; readiness/diagnostics เปิด `dslrProvider`
- **Bootstrap:** Prefer Hidden `pb-camera-daemon`, หยุด `CameraControl.exe` เมื่อใช้ headless; fallback `/minimized` เมื่อ daemon ไม่พร้อม
- **Pack/Gitignore:** OTA รวม `native/camera-daemon` (+ exe ถ้ามี); ignore `S-SDKD5000-011BF-ALLIN/` (อ้างอิง MAID เท่านั้น ไม่ redistribute)
- **Tests/Docs:** `tests/dslr-liveview.test.mjs`; ไฟล์นี้; `docs/kiosk-and-hardware.md`
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.38` OTA SSH survival (local, pending deploy/OTA)
**หัวข้อ:** แก้เคสอัปเดตแล้ว SSH หลุด / ค้างที่ ~78% จนต้องเดินไปหน้าตู้ — สาเหตุหลักคือ SSH ยังผูกกับ Bridge (PhotoBooth-RemoteSSH ไม่ได้รันแยก) พอ Force-kill Bridge อุโมงค์ก็ตาย
- **Pre-stop:** `Ensure-RemoteSshAliveForOta` เปิด/รอ `PhotoBooth-RemoteSSH` ก่อน `Invoke-StopAll`
- **Updater:** ดาวน์โหลด `GET /api/booths/:id/releases/updater-script` (fresh bootstrap) + breakaway `Start-Process` ไม่ให้ OTA เป็นลูกของ Bridge; backup ใช้ `robocopy /R:1`
- **Domain:** `update.ps1` ดึง bootstrap ใหม่จาก Central ก่อนรัน
- **Admin:** ตาราง Release แสดงแค่ 3 ล่าสุด
- **Tests/Docs:** `tests/pricing-and-bridge.test.mjs`; ไฟล์นี้; `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`
- **Database Migration:** ไม่มี

### 2026-12-08 — Admin Releases list shows only 3 newest (local, pending deploy)
**หัวข้อ:** ตาราง “รายการ Release ที่เผยแพร่” ใน Admin แสดงแค่ 3 เวอร์ชันล่าสุด แทนทั้งประวัติ (~35 แถว)
- **Admin:** `RELEASES_LIST_PREVIEW_LIMIT = 3` ใน `ReleasesTab.tsx`; เมนู Rollback/ต่อตู้ยังใช้รายการเต็มจาก API
- **Tests:** `tests/pricing-and-bridge.test.mjs`
- **Docs:** ไฟล์นี้
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.37` Live on production + OTA published (`90b2bc8` / `50b824fc-…`)
**หัวข้อ:** Deploy Central `v1.2.37` และเผยแพร่ Windows Booth OTA stable — DSLR Live View UX + Update/SSH one-liners
- **Health**: `version=1.2.37`, `commit=90b2bc8` (รวม Dockerfile `COPY` สำหรับ `/update.ps1` `/ssh.ps1`)
- **OTA**: `id=50b824fc-9ae3-46df-8083-9fb2792a27cb`, channel `stable`, sha256 `72a0fcd7…` (bundle จาก `94f81ea`; Kiosk/Bridge ไม่เปลี่ยนใน Dockerfile follow-up)

### 2026-12-08 — `v1.2.37` DSLR Live View UX (LobFon field bugs) + Update/SSH one-liners
**หัวข้อ:** แก้ 3 บั๊ก Live View บนตู้ LobFon (Nikon D5000 + digiCamControl 2.1.6.0) — หน้าต่าง digiCam โผล่ทับ Kiosk, พื้นน้ำเงินครึ่งล่าง viewfinder, นับถอยหลังก่อนมีเฟรม + หน้าจอขาวหลังชัตเตอร์; รวม Dashboard Update/SSH one-liners
- **Bridge:** `startDigiCamLiveViewCloakWatcher` (~40ms×80) + hide/off-screen/`WS_EX_TOOLWINDOW` + restore Chrome focus; ซ่อนก่อน/หลัง `LiveViewWnd_Show`; rehide ~400ms ขณะ pump; ไม่เรียก `LiveViewWnd_Hide` ขณะมีผู้ชม
- **Kiosk:** `.lf-cam-stage` / `.studio-stage` พื้น `#0b0d12`; `.dslr-lv-wrap` absolute full-bleed; canvas cover paint; loading overlay fade 150ms เมื่อ `hasFrame`
- **Flow:** `onFirstFrame` / `waitForCameraReady` (max 4s) ก่อน countdown; freeze + flash 150ms + shot preview ~700ms ระหว่างช็อต
- **Admin/Domain:** `GET /update.ps1`, `GET /ssh.ps1` + Dockerfile `COPY` สคริปต์เข้า image
- **Tests:** `tests/dslr-liveview.test.mjs`, `tests/pricing-and-bridge.test.mjs`
- **Docs:** ไฟล์นี้; `docs/kiosk-and-hardware.md`; `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.36` Dashboard separate Update + SSH one-liners (local, pending deploy)
**หัวข้อ:** เพิ่มลิงก์ `irm … | iex` แยกบน Admin สำหรับอัปเดตตู้ และซ่อม Remote SSH โดยไม่พ่วง ProvisionAll
- **Endpoints:** `GET /update.ps1` → [`scripts/update-from-domain.ps1`](../scripts/update-from-domain.ps1) (`-Action Update` อย่างเดียว); `GET /ssh.ps1` → [`scripts/ssh-from-domain.ps1`](../scripts/ssh-from-domain.ps1) (`InstallRemoteSsh` + `RepairSsh` + UAC)
- **Admin:** ReleasesTab การ์ด “เครื่องมือซ่อมแยกชิ้น”; token modal + welcome booth คัดลอก Update/SSH ได้
- **Tests:** `tests/pricing-and-bridge.test.mjs` — pure ASCII / no provision / no cross-action
- **Docs:** ไฟล์นี้; `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.35` Live on production + OTA published (`0efbc35` / `cb942506-…`)
**หัวข้อ:** Deploy Central `v1.2.35` และเผยแพร่ Windows Booth OTA stable — OTA unstick + always-on SSH
- **Health**: `version=1.2.35`, `commit=0efbc35`
- **OTA**: `id=cb942506-0805-47c1-a3cb-bfb2fa1a3f29`, channel `stable`, sha256 `c9c678e8…`

### 2026-12-08 — `v1.2.35` OTA Unstick + Always-On SSH
**หัวข้อ:** แก้ OTA ค้างที่ 78% และทำให้ `PhotoBooth-RemoteSSH` อยู่รอดตลอดอัปเดต เพื่อวินิจฉัยกล้อง/ปริ้น/ตู้ต่อเนื่องผ่าน SSH
- **Root cause:** หลัง progress 78% `Invoke-StopAll` ฆ่า Bridge แต่ `Start-PhotoBooth` watchdog รีสปอน Bridge ระหว่าง `Backup-CurrentRuntime` → file lock hang
- **OTA:** `ota-runner` spawn จาก `%TEMP%\pb-ota-update-*.ps1` + `PHOTOBOOTH_REPO_ROOT`; เขียน `data/bridge/ota-lock.json` + หยุด `kiosk-launcher.pid` ก่อน stop; progress 79/82/84 ผ่าน Central-first; install `scripts\` ทีละไฟล์
- **SSH:** ลบ mid-OTA `Stop-ScheduledTask PhotoBooth-RemoteSSH`; ขยาย `Get-ProtectedRemoteSshPids` จาก command line; `bin/cloudflared-remote-ssh.exe` แยกจาก Bridge tunnel
- **Watchdog:** poll `/remote-access` ทุก 30s แม้ reconnect; `ota-lock` ค้าง >10 นาที + พอร์ต 8181 ปิด → auto `Start-PhotoBooth.bat`; log `deferred_reload` เมื่อ Port 22 ยังเปิด
- **Tests:** `tests/pricing-and-bridge.test.mjs`, `tests/remote-remediation.test.mjs`
- **Docs:** ไฟล์นี้; `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.34` Live on production + OTA published (`22a9838` / `adca7f95-…`)
**หัวข้อ:** Deploy Central `v1.2.34` และเผยแพร่ Windows Booth OTA stable — Lobfon Figma layout + digiCam Live View window hide
- **Health**: `version=1.2.34`, `commit=22a9838`
- **OTA**: `id=adca7f95-599d-46bd-b1a1-d9924c67e1fe`, channel `stable`, sha256 `169e3bfe…`

### 2026-12-08 — `v1.2.34` Lobfon Figma layout rebuild + digiCamControl Live View window hide
**หัวข้อ:** รีบิลด์ UX/UI Kiosk `lobfon` ให้ใกล้ Figma 01–10 และแก้หน้าต่าง digiCamControl Live View ทับจอตอนถ่าย
- **Chrome:** `LobfonShell` — brand LOB FON, 4-step numbered stepper, cloud+umbrella SVG, tagline + page `01/10`–`10/10`
- **Screens:** `LobfonWelcome` / `Tutorial` / `Category` / `SelectFrame` / `Payment` / `Paid` / `Countdown` / `CaptureStudio` (lobfon) / `Review` / `Printing` / `Result`
- **Wiring:** `App.tsx` ใช้ Lobfon* เมื่อ `themePreset === 'lobfon'`
- **CSS:** `.lf-*-v2` cream dot-grid, yellow CTA, navy borders
- **DSLR fix:** หลัง `LiveViewWnd_Show` ซ่อน Win32 หน้าต่าง `Live view - …` ของ `CameraControl.exe` (ไม่เรียก `LiveViewWnd_Hide` ขณะมีผู้ชม)
- **Tests:** `tests/ui-architecture.test.mjs`, `tests/dslr-liveview.test.mjs`
- **Docs:** ไฟล์นี้; `docs/kiosk-and-hardware.md`
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.33` Live on production + OTA published (`29ddf05` / `9f0a26e1-…`)
**หัวข้อ:** Deploy Central `v1.2.33` และเผยแพร่ Windows Booth OTA stable — Lobfon Figma-parity Kiosk + Admin brand skin 1a
- **Health**: `version=1.2.33`, `commit=29ddf05`
- **OTA**: `id=9f0a26e1-5db5-4ac4-b910-879c8495c1a9`, channel `stable`, sha256 `fd23bc84…`
- **หมายเหตุ field**: `columboo` ยัง Bridge-down — ต้อง power-cycle/`Update-PhotoBooth.bat` ก่อนรับ OTA

### 2026-12-08 — `v1.2.33` Lobfon Figma-parity Kiosk flow (`1:5`) + Admin brand skin (`1:6` / 1a)
**หัวข้อ:** ทำให้ Kiosk `themePreset: lobfon` ตาม journey Figma LOB FON 01–10 และใส่ skin แบรนด์บน Admin (สี/ฟอนต์/topbar/ปุ่ม) โดยไม่ redesign โครงสร้างแท็บ
- **Kiosk:** screen ใหม่ `select-category` / `paid` / `countdown` / `printing`; `LobfonShell` + components ใน `web/kiosk/src/lobfon/`; mascot `web/kiosk/public/lobfon/mascot.png`; CSS `.lf-*`
- **Flow:** welcome → howto → category → frames → payment → paid → countdown → capture → review → printing → result (Gen Z themes คง 7-screen เดิม)
- **Admin 1a:** CSS tokens Warm Cream / Royal Blue / Butter Yellow + Prompt/Noto ใน Admin SPA — ไม่แตะ API/แท็บ
- **Tests:** `tests/ui-architecture.test.mjs` (journey + lobfon files), `tests/pricing-and-bridge.test.mjs` (screen ids), `tests/ui-smoke.mjs` (`themePreset: lobfon`)
- **Docs:** `docs/kiosk-and-hardware.md` (lobfon flow note)
- **Database Migration:** ไม่มี

### 2026-12-08 — Sync ธีม B2B หลบฝน (`lobfon`) จาก Figma Design System
**หัวข้อ:** ดึง token จริงจาก Figma `หลบฝน PHOTOBOOTH — UI Design System` (file `A1abSkKvAatulWzPg3eMcP`, page Brand & Tokens) แล้วจูน preset `lobfon` — ยังไม่ redesign 7-screen flow
- **Color tokens:** Warm Cream `#FFF6E5`, Royal Blue `#102A9A`, Butter Yellow `#FFD500`, Dark Navy `#101A3A`, Tomato/Error `#EF4438`, Success `#248257`, Warning `#E8A100`, Disabled `#D5D7DF`
- **Type:** Prompt (display) + Noto Sans Thai (body) ผ่าน Google Fonts ใน `web/kiosk/index.html`
- **Components:** Primary CTA = yellow fill + royal blue border; Secondary = white + royal blue border; card radius 16px; `.btn.lg` min-height 88px; selected frame outline Butter Yellow
- **ไฟล์:** `web/shared/kioskThemes.ts`, `web/kiosk/src/styles.css` (`.theme-lobfon`), `web/kiosk/index.html`, `tests/server.test.mjs`, `docs/CHANGELOG_AND_ROADMAP_TH.md`
- **Tests:** `tests/server.test.mjs` — bootstrap/global `themePreset: 'lobfon'` + hex/welcome CTA asserts
- **Database Migration:** ไม่มี
- **หมายเหตุ:** หน้า Figma `02 — Customer Kiosk` เป็น prototype เต็มจอแยก — รอบนี้ sync เฉพาะ brand tokens / button specimens เข้า theme engine เดิม

### 2026-12-08 — เพิ่มธีม B2B หลบฝน (`lobfon`) ใน Kiosk theme presets
**หัวข้อ:** เพิ่ม `KioskThemePreset` ใหม่จาก Design System ที่ลูกค้า B2B ส่งมา (Figma หลบฝน) — ไม่ redesign ทั้งแอป
- **Preset id:** `lobfon` — เลือกได้จาก Admin Booths → ธีมสำเร็จรูป (Global / per-booth)
- **ไฟล์:** `web/shared/types.ts`, `web/shared/kioskThemes.ts`, `web/kiosk/src/styles.css` (`.theme-lobfon`), `src/server/defaults.mjs`
- **Tokens:** พาเลต mist/navy ชั่วคราว → sync จริงจาก Figma ในรายการถัดไปด้านบน
- **Tests:** `tests/server.test.mjs` — bootstrap/global `themePreset: 'lobfon'`
- **Database Migration:** ไม่มี

### 2026-12-08 — `v1.2.32` Live on production + OTA published (`55b8483` / `5c7d9567-…`)
**หัวข้อ:** Deploy Central `v1.2.32` และเผยแพร่ Windows Booth OTA stable — รวม UI Architecture Debt + P3 hardware roadmap docs
- **Health**: `version=1.2.32`, `commit=55b8483`
- **OTA**: `id=5c7d9567-cda2-4a67-b235-0c613e27a423`, channel `stable`
- **หมายเหตุ field**: `columboo` ยัง Bridge-down — ต้อง power-cycle หรือรันอัปเดตที่หน้างานก่อนรับ OTA

### 2026-12-08 — Roadmap P3 Low-Cost Booth Hardware Tiers (docs only)
**หัวข้อ:** เพิ่ม Roadmap P3 Low-Cost Booth Hardware Tiers (เน้น Windows Mini PC/จอทัชพกพาในปัจจุบัน และ Linux + gphoto2/CUPS เป็นตัวเลือกหลักในอนาคต — เฉพาะเอกสาร ยังไม่ implement)
- **Tier A1/A2**: Windows Mini PC + จอทัชพกพา / Surface tablet — zero rewrite กับสแต็ก production วันนี้
- **Tier B**: Linux Mini PC / Pi 5 (`libgphoto2` + `CUPS`) เป็น primary future OS track
- **Non-goals**: Android standalone Bridge (prefer thin-client ถ้าจะใช้); ESP32 accessory-only
- **ไฟล์:** `docs/CHANGELOG_AND_ROADMAP_TH.md`, `docs/kiosk-and-hardware.md` (Future Platform Notes)
- **Database Migration:** ไม่มี
- **โค้ด:** ไม่พอร์ต Bridge / ไม่เขียน Android·ESP32·Linux adapter ในรอบนี้

### 2026-12-08 — `v1.2.31`–`v1.2.32` UI Architecture Debt (Admin SSOT surface + Kiosk durability + modularize)
**หัวข้อ:** ปิดหนี้ UI ตาม UI Architectural Debt Roadmap (Phase U1–U3) — ให้ Admin ตาม backend SSOT และกัน poll/timer ค้างฝั่ง Kiosk
- **Phase U1 (`v1.2.31` semantics)**: `LastSshdHealReport` + `BoothHardwareStatus` ใน `web/shared/types.ts`; `getCfTunnelDisplayErrors` / `CfTunnelBadge` + `RemoteRemediationBar` แสดง `tunnelError` / `sshdError` / `lastSshdHeal` แยก; `isBoothOnline` 90s ร่วม (Overview/Alerts/Releases); Booth save ใช้ `computeBoothConfigOverride` (delta ไม่ full-replace `effectiveConfig`)
- **Phase U2 (`v1.2.32`)**: QR expiry เรียก `stopPolling()` + เคลียร์ `payBusy`; QR TTL timer ownership แยกจาก side-effects; `bridgeApi` + `AbortSignal.timeout`; lazy `CaptureStudio` / `SelectFrameScreen` / `PaymentScreen` + dynamic `qrcode`/`composer`; kiosk `manualChunks` → main **73 kB** (ลงจาก ~330)
- **Phase U3**: แยก `FrameWizardSheet` / `BoothListPanel` / Kiosk `SelectFrameScreen`+`PaymentScreen`; Playwright smoke `tests/ui-smoke.mjs` (Desktop + iPhone)
- **Tests**: `tests/ui-architecture.test.mjs`, `npm run test:ui-smoke`
- **Database Migration:** ไม่มี
- **หมายเหตุ:** ยังไม่ commit/push/deploy จนกว่าผู้ใช้ยืนยัน

### 2026-12-08 — `v1.2.30` Bridge-down recovery: RemoteSSH watchdog consumes `repair_ssh` / `restart_kiosk`
**หัวข้อ:** แก้เคส `columboo` ที่ Bridge ตายแต่ `PhotoBooth-RemoteSSH` ยังรายงาน `/remote-access` ได้ — Admin สั่งซ่อม/`restart_kiosk` แล้วค้าง `queued` เพราะไม่มีตัวรับ
- **Central**: `POST /remote-access` ส่ง `pendingRemoteCommand` เมื่อ `last_seen` stale ≥ 90s (เฉพาะ `repair_ssh` / `restart_kiosk`); ย้าย result endpoint ไป `requireBoothNoTouch` เพื่อไม่ปลอม `last_seen`
- **`remote-ssh-tunnel.ps1`**: `Invoke-WatchdogPendingRemoteCommand` — heal ด้วย `AllowManagedFallback` หรือสตาร์ต `Start-PhotoBooth.bat` แล้วรายงานผล
- **Tests**: bridge-stale handoff + NoTouch last_seen
- **หมายเหตุ field**: ตู้ที่ยังรันสคริปต์เก่าต้องได้ OTA/`Update-PhotoBooth.bat` ก่อน watchdog ตัวใหม่จะทำงาน; ถ้า Bridge ยังไม่ขึ้น ต้อง power-cycle ที่หน้างานหนึ่งครั้ง

### 2026-12-08 — `v1.2.27`–`v1.2.29` Architecture Debt (Status SSOT + Media Queue + Windows Hygiene + Platform)
**หัวข้อ:** ปิดหนี้ชั้น SSOT / merge / durability หลัง OpenSSH `v1.2.26` ตาม Senior Roadmap (Phase B–E)
- **Phase B (`v1.2.27` semantics)**: `src/server/booth-status.mjs` — `deepMergeStatus` / `mergeBoothStatus` / `writeBoothStatus` (schemaVersion); heartbeat / remote-access / diagnostics / `touchLastSeen` ไม่ replace ทั้ง blob; persist `tunnelError` + `sshdError` + `lastSshdHeal`; Bridge อ่าน `last-sshd-heal.json` ขึ้น heartbeat
- **Phase C (`v1.2.28` semantics)**: Bridge upload queue — **ห้าม unlink บน 401/403** (auth hold + backoff), DLQ, content-addressed payloads, quarantine 413; telemetry `uploadDeadLetter` / `uploadAuthHold`
- **Phase D (`v1.2.29`)**: ตัด parallel OpenSSH EventLog diag ใน tunnel → heal SSOT; `scripts/lib/openssh-policy.ps1`; ProvisionAll fail-closed เมื่อ `managed_fallback` ≠ service healthy; `vendor/OpenSSH/OpenSSH-Win64.zip` จริง + pack บังคับมี zip
- **Phase E**: `owner-scope.mjs` SSOT ใน Admin; `admin_audit_log` (migration v9) + `GET /api/admin/audit-log`; Kiosk lazy-split `TicketQrScanner` / `LocalSetupModal`; off-site encrypted backup design ใน `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`
- **Tests**: `tests/booth-status-and-queue.test.mjs`
- **DB**: `PRAGMA user_version = 9`
- **Evidence (`columboo`)**: Emergency OTA `v1.2.26` (`6945d571-…`) + `restart_kiosk` ถูก queue แล้ว แต่ตู้ค้าง `last_seen_at=2026-12-08T12:17:56Z` / `bridge=1.2.24` ระหว่าง `ota=verifying@78%` แล้วกลับเป็น `queued` — **ต้อง power-cycle หรือรัน `Update-PhotoBooth.bat` ที่หน้างาน** แล้วค่อย `repair_ssh` เก็บ `Running+Port22` หรือ `managed_fallback` + `last-sshd-heal.json` ใน Admin (ถ้าได้แค่ fallback → เปิด incident Antivirus/SCM แยก)

### 2026-12-08 — `v1.2.26` Single OpenSSH Healer + SCM 7009 CaptureDiag/Probe + loopback `sshd -D` fallback + One-Click fail-closed
**หัวข้อ:** แก้สถาปัตยกรรมซ่อม `sshd` ที่ซ้อนหลายชั้น + เคส `columboo` ที่ `sshd -t` ผ่านแต่ `Start-Service` ติด **SCM Event 7009**
- **`scripts/openssh-heal.ps1` (SSOT, UTF-8 BOM)**: state machine `Detect → CaptureDiag → QuarantineDuplicate → ResetProgramData → ConfigureService → Start → VerifyPort22 → WriteReport` + optional `managed_fallback`
  - นิยาม `HasDuplicate` ใหม่ (Inbox+Win32 **และ** service ชี้ Win32/ambiguous) + quarantine `OpenSSH.bak-<timestamp>`
  - CaptureDiag: `sshd -t` + System SCM **7000/7009/7023/7024** + foreground probe `sshd.exe -d -e -p 2222` (3s)
  - Emergency: `sshd.exe -D -o ListenAddress=127.0.0.1` เมื่อ 7009 และ binary รันได้ → `sshdMode=managed_fallback`
  - SSOT artifact: `data/bridge/last-sshd-heal.json` (+ netsh firewall fallback, SID-only icacls)
- **`windows-bootstrap.ps1` / `remote-ssh-tunnel.ps1`**: dotsource healer เดียว; ProvisionAll/`install-from-domain` **exit ≠ 0** เมื่อ sshd/tunnel FAIL; `-AutoApprove`; UAC decline = FAIL ชัด; ARM64 cloudflared; Doctor hard-fail ถ้า RemoteSSH ไม่ใช่ SYSTEM; offline `vendor/OpenSSH`
- **Bridge / Central / Admin**: `getPublicStatus` ใช้ `standalone.error ?? state.error`; heartbeat เก็บ `lastDiagnostics` + `remoteSshdMode`; แยก badge Tunnel 24/7 vs sshd ready vs sshd `[WARN] fallback`; RemoteRemediationBar โชว์ `diagnosticError` / SCM / probe
- **Tests**: SSOT schema, 7009+fallback fixtures, observability, One-Click exit semantics
- **Evidence gate (`columboo`)**: หลัง OTA ต้องได้ `Running+Port22` หรือ `sshdMode=managed_fallback` + Port22 + Admin `[WARN]` พร้อม `last-sshd-heal.json` มี 7009 + probe

### 2026-12-08 — `v1.2.25` Deep OpenSSH Config/ACL Auto-Recovery (`sshd_config_default` + `ssh-keygen -A` + `OpenSSH/Operational` Event Log Diagnostics)
**หัวข้อ:** ปิดปัญหาที่พบจริงบนตู้ `columboo` (`v1.2.24`) หลังจากสลับ `sshd` กลับไปชี้ `C:\Windows\System32\OpenSSH\sshd.exe` แต่ `Start-Service sshd` ยังล้มเหลว (`Status=Stopped, Port22=False`) จาก `sshd_config` / `ssh_host_*_key` ACLs ที่ค้างมาจาก Win32-OpenSSH MSI โดยไม่แสดงสาเหตุจริงจาก `sshd -t` / Event Log
- **`scripts/windows-bootstrap.ps1` (คง UTF-8 BOM `EF BB BF`)**:
  - เพิ่ม **`Get-SshdFailureDiagnostics`**: จับและ log ผลลัพธ์ `& $sshdExe -t 2>&1` + `InnerException` + เหตุการณ์ 3 รายการล่าสุดจาก `Get-WinEvent -LogName "OpenSSH/Operational" -MaxEvents 3` (พร้อม fallback `Service Control Manager`) ส่งกลับทั้งใน Doctor Scorecard (`sshd_port22`) และคำสั่ง `repair_ssh` (`summary` + `details.diagnosticError`)
  - เพิ่ม **`Invoke-SshdDeepRecovery`** (เรียกอัตโนมัติใน `Repair-OpenSshServerAndStart` / `Ensure-WindowsOpenSsh` ทุกครั้งที่ `sshd -t` หรือ `Start-Service sshd` ล้มเหลว):
    1. สร้าง `C:\ProgramData\ssh` และ `C:\ProgramData\ssh\logs`, ลบ `sshd.pid` ค้าง
    2. สำรอง `C:\ProgramData\ssh\sshd_config` → `sshd_config.bak` แล้วรีเซ็ตจาก `sshd_config_default` ของ `sshd.exe` ตัวที่ใช้งาน
    3. สร้าง host keys ใหม่ด้วย `ssh-keygen.exe -A` หากไม่พบ `ssh_host_*_key` ที่สมบูรณ์
    4. ล็อกสิทธิ์ ACL ด้วย `icacls /inheritance:r` ให้เฉพาะ `SYSTEM:F` (`*S-1-5-18:F`) และ `Administrators:F` (`*S-1-5-32-544:F`) บน `ssh_host_*_key`, `administrators_authorized_keys` (ไม่ลบคีย์เดิม), และ `sshd_config`
    5. ตั้ง `sc.exe config sshd binPath= "`"$sshdExe`"" start= auto obj= LocalSystem`, ตรวจ `& $sshdExe -t` ซ้ำ, รัน `Start-Service sshd` และรอสูงสุด 5 วินาทีเพื่อยืนยัน `Running` + TCP `127.0.0.1:22 LISTENING`
- **`scripts/remote-ssh-tunnel.ps1` & `src/server/routes/booth.mjs`**:
  - อัปเดต `Repair-SshdAsSystem` และ `Get-SshdDiagnosticDetail` ให้รีเซ็ต `sshd_config_default` + `ssh-keygen -A` + จับ `OpenSSH/Operational` 3 รายการล่าสุดเช่นเดียวกัน
  - แก้ `POST /api/booths/:boothId/heartbeat` ให้คง `prevCf.error` ของ standalone `sshd` ไว้ตราบใดที่ `remoteSshdStatus !== 'Running'` (ไม่ถูก heartbeat ล้างเป็น `null`) และล้างเป็น `null` อัตโนมัติทันทีที่ `remoteSshdStatus === 'Running'`
- **Automated Tests (`tests/remote-remediation.test.mjs`)**:
  - เพิ่มชุดทดสอบตรวจสอบ UTF-8 BOM, `sshd_config_default` reset, `ssh-keygen.exe -A`, `icacls` ACLs (`SYSTEM:F` / `Administrators:F`), `OpenSSH/Operational` Event Log capture, `diagnosticError` propagation และ heartbeat error preservation (รวม **62 / 62 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.24` แก้ Admin UI ค้าง `รอตู้รับคำสั่ง` + ยกระดับ `PhotoBooth-RemoteSSH` ซ่อม `sshd` อัตโนมัติด้วยสิทธิ์ `SYSTEM` & รายงาน `InnerException` จริง
**หัวข้อ:** แก้ 2 ปัญหาที่พบจริงบนตู้ `COLUMBOO` (`columboo` / `LHOB PHON`):
1. **คำสั่ง `รีสตาร์ท Kiosk` ทำงานสำเร็จบนตู้แล้ว แต่หน้า Admin Dashboard ค้างที่ `รอตู้รับคำสั่ง`**: เกิดจาก `RemoteRemediationBar.tsx` ใช้เงื่อนไข `Date.parse(localCmd.createdAt) >= Date.parse(latestCommand.createdAt)` เมื่อเป็นคำสั่ง ID เดียวกัน (`createdAt` เท่ากัน) ทำให้ค่า stale `localCmd` (`queued`) บังสถานะ `succeeded` จากเซิร์ฟเวอร์ตลอด และไม่มีการ auto-poll ระหว่างรอ
2. **`sshd` บนตู้ขึ้น error กลางๆ `Cannot start service sshd on computer '.'` และปุ่ม `ซ่อม OpenSSH` จาก Booth Bridge ไม่มีสิทธิ์ Admin**: PowerShell 5.1 ซ่อน `InnerException.Message` (เช่น `Access is denied` หรือ `binPath`/`NT SERVICE\sshd` ACL mismatch) และ Booth Bridge มักรันใน session ผู้ใช้ปกติ (`LHOB PHON`) ขณะที่ `PhotoBooth-RemoteSSH` รันเป็น `NT AUTHORITY\SYSTEM`
- **Admin Dashboard (`web/admin/src/components/RemoteRemediationBar.tsx`, `BoothsBrandingTab.tsx`)**:
  - เพิ่ม `selectLatestRemoteCommand(localCmd, serverCmd)` เปรียบเทียบตาม ID + status rank (`queued < running < succeeded/failed`) ไม่ค้าง `queued` อีกต่อไป
  - เพิ่ม auto-polling ทุก 4 วินาที (`GET /api/admin/booths/:id/remote-commands?limit=5`) พร้อม spinner ระหว่าง `queued`/`running` และเรียก `onCommandCompleted` รีเฟรชการ์ดเครื่องบูธทันทีเมื่อเสร็จ
- **24/7 Remote SSH Watchdog (`scripts/remote-ssh-tunnel.ps1`)**:
  - เพิ่ม `Test-IsAdministrator`, `Stop-StuckSshdProcess`, `Get-SshdDiagnosticDetail` (ดึง `InnerException.Message` + `Win32_Service` `StartMode`/`StartName`/`PathName` + `sshd.exe -t` จริง) และ **`Repair-SshdAsSystem`** ซ่อม `binPath` ที่หาย, `Disabled` service (`sc.exe config sshd start= auto`), `obj= LocalSystem` สำหรับ Inbox OpenSSH, `C:\ProgramData\ssh\logs`, 0-byte host keys, ACL สำหรับทั้ง `LocalSystem` และ `NT SERVICE\sshd`, UTF-8 no-BOM `sshd_config`, และ Firewall พอร์ต 22 อัตโนมัติ (หรือแจ้งชัดเจนทันทีหาก `PhotoBooth-RemoteSSH` รันแบบ non-Admin)
  - เพิ่ม **SYSTEM trigger handoff (`data\bridge\repair-ssh.trigger` → `data\bridge\repair-ssh-result.json`)** และ safe auto-reload หลัง OTA เฉพาะเมื่อพอร์ต 22 ปิดอยู่เท่านั้น
- **Windows Bootstrap & Central Server (`scripts/windows-bootstrap.ps1`, `src/server/routes/booth.mjs`)**:
  - อัปเกรด `Invoke-RepairSsh` ให้ส่งต่อผ่าน `repair-ssh.trigger` ไปยัง `PhotoBooth-RemoteSSH` (`SYSTEM`) อัตโนมัติเมื่อ Bridge รันแบบ non-Admin, เพิ่ม `obj= LocalSystem` + `NT SERVICE\sshd` ACLs ใน `Repair-OpenSshServerAndStart` / `Resolve-DuplicateOpenSshConflict`, และรีเฟรช `PhotoBooth-RemoteSSH` หลัง OTA เฉพาะเมื่อ `!Test-LocalSshPort22`
  - ขยายความยาว error ใน `POST /api/booths/:boothId/remote-access` และ `/heartbeat` จาก `200` → `360` ตัวอักษร เพื่อไม่ตัดข้อความวินิจฉัย `sshd`
  - เปลี่ยนข้อความ Console ใน `windows-bootstrap.ps1` (ฟังก์ชันหลักทั้งหมด) เป็นภาษาอังกฤษป้องกันตัวอักษร `???` บน Windows PowerShell 5.1
- **Automated Tests & Browser Verification (`tests/remote-remediation.test.mjs`)**:
  - เพิ่ม 2 ชุดทดสอบใหม่ (รวม **61 / 61 ผ่านทั้งหมด**) และตรวจ Admin UI ใน Headless Chromium Desktop (`1280×800`, live `รอตู้รับคำสั่ง` → `สำเร็จ` อัตโนมัติ) + iPhone (`390×844`) — 0 console/network errors, `overflowX: false`

### 2026-12-08 — `v1.2.23` Hotfix แก้ PowerShell 5.1 ParserError (`TerminatorExpectedAtEndOfString`) ใน `windows-bootstrap.ps1` + เพิ่ม PS 5.1 Static Syntax Auditor
**หัวข้อ:** แก้บั๊กที่พบจากภาพหน้าจอการรัน `install.ps1` บนเครื่อง `columboo` (`LHOB PHON`): Windows PowerShell 5.1 โยน `ParserError: The string is missing the terminator: "` ที่บรรทัด `2837` (`$(if ($errText) { ", $errText" } else { "" })`) เนื่องจากซ้อนเครื่องหมายฟันหนูคู่ `"`/`""` ภายใน `$(...)` ใต้สตริง `"..."` ทำให้ `ProvisionAll` หยุดก่อนถึงขั้นตอนซ่อม `sshd` `StartPending`
- **`scripts/windows-bootstrap.ps1`**:
  - ย้าย subexpression ที่มี double quotes ซ้อนใน `"..."` ออกมาเป็นตัวแปรก่อนประกอบสตริงทั้งหมด **5 จุด** (บรรทัด 1681, 1792, 2061, 2837 ใน `Invoke-RepairSsh`, และ 3136) เพื่อให้ PowerShell 5.1 และ 7 parse ผ่าน 100%
- **Automated Tests (`tests/pricing-and-bridge.test.mjs`)**:
  - เพิ่ม **Windows PowerShell 5.1 Static Syntax & Nested-Quote-in-Subexpression Auditor** ตรวจทุกไฟล์ `scripts/*.ps1` อัตโนมัติ (จับ nested `"` ใน `$(...)`, unclosed quotes/here-strings, unbalanced `{}`/`()`) (รวม **59 / 59 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.22` Safe Conflict Cleanup, OpenSSH Auto-Repair (กัน MSI `1603` + กู้ `StartPending`), และ Admin-Confirmed Remote Remediation ผ่าน Heartbeat
**หัวข้อ:** แก้ปัญหาจริงที่พบหน้างานบนตู้ `columbo` (`LHOB PHON`, v1.2.21): `LumaBooth (PID 1736)` แย่งพอร์ต Canon EOS, `sshd` ค้าง `StartPending` และรัน Win32-OpenSSH MSI ซ้ำชน Windows Inbox OpenSSH ได้ `exit 1603`, รวมถึงซ่อมเครื่องตู้จากหน้า Admin Dashboard ได้ทันทีแม้ SSH เข้าไม่ได้
- **Whitelisted Conflict Cleanup (`scripts/windows-bootstrap.ps1`, `src/bridge/remote-commands.mjs`)**:
  - เพิ่ม `Invoke-CleanupConflicts` (`-Action CleanupConflicts`, รองรับ `-AutoApprove` หรือถามยืนยัน `[Y/n]` ในโหมด Interactive) จำกัดเฉพาะ Allowlist (`LumaBooth`, `dslrBooth`, `EOSUtility`, `EOSUtility2`, `EOSUtility3`, `CaptureOne`, `Lightroom`, `ms-teams`, `Teams`) เท่านั้น ห้ามปิดโปรเซสระบบอื่นเด็ดขาด
  - สำรองรายการ `HKCU`/`HKLM Run` เดิมลง **`data/bridge/startup-backup.json`** ก่อนลบจาก Auto-Start (กู้คืนได้ 100%) และตรวจ `digiCamControl` (`127.0.0.1:5513`) ซ้ำทันทีหลังปิด
- **Smart OpenSSH Conflict Resolution & `StartPending` Auto-Repair (`scripts/windows-bootstrap.ps1`)**:
  - เพิ่ม `Get-OpenSshInstallationState` ตรวจ `Get-Service sshd` + `sc.exe qc sshd` (`BINARY_PATH_NAME`) + `C:\Windows\System32\OpenSSH\sshd.exe` (Inbox) และ `C:\Program Files\OpenSSH\sshd.exe` (Win32) **ห้ามรัน Win32-OpenSSH MSI ทับ `sshd` ที่มีอยู่แล้ว** (ปิดบั๊ก MSI exit `1603`)
  - เพิ่ม `Stop-StuckSshdService`: กู้ `sshd` ที่ค้าง `StartPending`/`StopPending` อัตโนมัติด้วย `sc.exe queryex sshd` → `Stop-Process -Id <pid> -Force` → รอ 2 วินาที → `Start-Service sshd`, ซ่อม `sshd_config` (`sshd -t`) + ล็อก ACL `ssh_host_*_key` และ `administrators_authorized_keys` โดยไม่ลบคีย์ผู้ใช้เดิม
  - เพิ่ม `Resolve-DuplicateOpenSshConflict` (ถามยืนยันก่อนถอด OpenSSH ซ้ำซ้อน) และ `-Action RepairSsh` + `-Action RestartKiosk` (เรียก `Invoke-StopAll` โดยคง `PhotoBooth-RemoteSSH` 24/7 ไว้เสมอ)
- **Central Server & SQLite Migration v8 (`src/server/db.mjs`, `src/server/defaults.mjs`, `src/server/routes/admin.mjs`, `src/server/routes/booth.mjs`)**:
  - เพิ่มตาราง `booth_remote_commands` (`PRAGMA user_version = 8`) จำกัดเฉพาะ 3 คำสั่ง Whitelist (`close_camera_conflicts`, `repair_ssh`, `restart_kiosk`) ห้ามส่ง arbitrary shell command
  - เพิ่ม `POST /api/admin/booths/:id/remote-command` (บังคับ `confirmed: true` + RBAC isolation + Audit Log `remote_command_queued` ใน `booth_events`), `GET /api/admin/booths/:id/remote-commands`, ส่ง `pendingRemoteCommand` ผ่าน `POST /api/booths/:boothId/heartbeat`, และรับผลผ่าน `POST /api/booths/:boothId/remote-commands/:commandId/result`
- **Booth Bridge & Admin Dashboard (`src/bridge/remote-commands.mjs`, `src/bridge/index.mjs`, `web/admin/src/components/RemoteRemediationBar.tsx`, `BoothsBrandingTab.tsx`, `AlertsLogsTab.tsx`, `web/shared/types.ts`)**:
  - รันคำสั่งซ่อมบำรุงใน Bridge ด้วย **`detached: false`** + `windowsHide: true` และรายงาน `{ ok, summary, details }` กลับ Central อัตโนมัติ
  - เพิ่มปุ่ม **"ปิดโปรแกรมแย่งกล้อง"**, **"ซ่อม OpenSSH (พอร์ต 22)"**, และ **"รีสตาร์ท Kiosk"** พร้อม **Confirmation Modal** อธิบายผลกระทบและแสดงสถานะคำสั่ง + Doctor Scorecard ทั้งบนการ์ดเครื่องบูธ (`BoothsBrandingTab`) และหน้าตรวจฮาร์ดแวร์ (`AlertsLogsTab`)
- **Automated Tests & UI Verification (`tests/remote-remediation.test.mjs`, `tests/pricing-and-bridge.test.mjs`)**:
  - เพิ่ม 5 ชุดทดสอบใหม่ครอบคลุม Allowlist filter, `startup-backup.json`, Bridge runner (`detached: false`, reject non-whitelisted), End-to-End Central API + RBAC + Audit Trail + State Machine, และ PowerShell invariants (`1603` guard, `StartPending` recovery, `Invoke-CleanupConflicts`) (รวม **59 / 59 ผ่านทั้งหมด**) พร้อมตรวจ Admin UI ใน Headless Browser ทั้ง Desktop (`1280×800`) และ iPhone (`390×844`)

### 2026-12-08 — `v1.2.21` True One-Click Windows Booth Installer (`-Action ProvisionAll` + `Setup-OneClick.bat`) & Full System Diagnostic Engine (`Doctor` Scorecard + `POST /api/booths/:id/diagnostics`)
**หัวข้อ:** ติดตั้งเครื่องตู้ Windows 10/11 ใหม่ครบทุกองค์ประกอบในคลิกเดียว/คำสั่งเดียวแบบ Idempotent พร้อมเครื่องมือตรวจสุขภาพเครื่องตู้เต็มระบบ (`PASS | WARN | FAIL`) ที่รายงานผลกลับ Admin Dashboard อัตโนมัติ
- **One-Click Auto-Elevation & Idempotent Provisioning (`scripts/install-from-domain.ps1`, `scripts/windows-bootstrap.ps1`, `Setup-OneClick.bat`, `scripts/pack-windows-booth.mjs`)**:
  - คงมาตรฐาน **Pure ASCII ไม่มี UTF-8 BOM** บน `scripts/install-from-domain.ps1` / `GET /install.ps1` และ **UTF-8 with BOM** บนทุกไฟล์ `scripts/*.ps1` อื่นใน OTA Bundle
  - เพิ่ม `-Action ProvisionAll` และไฟล์ **`Setup-OneClick.bat`** (บรรจุใน Windows Bundle ผ่าน `pack-windows-booth.mjs`) พร้อม Auto-UAC Elevation ส่งผ่าน `PB_BOOTH_ID`, `PB_BOOTH_TOKEN`, `PB_INSTALL_DIR`, `PB_CENTRAL_URL` ผ่าน temp `-HandoffFile` ที่ลบทิ้งทันทีหลังอ่านและใน `finally`
  - เพิ่ม `Ensure-DigiCamControlInstalled` (ตรวจ `CameraControl.exe`, ติดตั้ง `dukus.digiCamControl` via `winget` หรือ direct installer, สร้าง/แก้ `C:\ProgramData\digiCamControl\settings.xml` ตั้ง `UseWebserver=true`, `WebserverPort=5513`, `StartMinimized=true`, เปิด `/minimized` และตรวจ `HTTP 200` บน `127.0.0.1:5513/?slc=list&param1=cameras`)
  - เพิ่ม `Ensure-WindowsKioskStabilityTuning`: ตั้ง Power Plan เป็น **High Performance** (`8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c`), ปิด Sleep / Hibernate / Disk spin-down บน AC, และ **ปิด USB Selective Suspend** ทั้ง AC/DC (`2a737441-1930-4402-8d77-b2bebba308a3` / `48e6b7a6-50f5-4782-a5d4-53bb8f07e226` = `0`)
  - รันครบทั้ง 6 ขั้นตอน (`Ensure-Node22` + `.env.agent` preservation → `Ensure-WindowsOpenSsh` [`sshd` + Firewall 22 + Support Public Keys + Port 22 verification] → `Ensure-DigiCamControlInstalled` → `Invoke-InstallRemoteSsh` → `Ensure-WindowsKioskStabilityTuning` + `Invoke-InstallAutoStart -ForceEnable -SkipRemoteSsh` → `Invoke-Doctor -Source "provision_all"`) โดย `Invoke-StopAll` ยังคงไม่แตะ `PhotoBooth-RemoteSSH`
- **Full-System Hardware & Readiness Diagnostic Engine (`src/bridge/diagnostics.mjs`, `scripts/windows-bootstrap.ps1`, `src/server/routes/booth.mjs`)**:
  - เพิ่ม `LumaBooth` และ `dslrBooth` ในรายการตัวตรวจจับโปรเซสแย่งพอร์ตกล้อง (`KNOWN_CAMERA_LOCK_APPS` + `probeWindowsHardware`)
  - เพิ่ม `evaluateDiagnosticScorecard(...)` ใน `src/bridge/diagnostics.mjs` และอัปเกรด `Invoke-Doctor` ใน `scripts/windows-bootstrap.ps1` ให้พิมพ์ Scorecard ภาษาไทย `[PASS]` / `[WARN]` / `[FAIL]` ครบทุกหมวด (Cameras Inventory + DSLR USB PTP + digiCamControl `5513` + Conflict PIDs + Mode Mismatch, Printers Inventory + Physical/Virtual + Default + Spooler + Stuck Jobs, Ports `22`/`5513`/`8181` + `PhotoBooth-RemoteSSH`, Central Auth/Version + คำสั่ง SSH พร้อม quote ชื่อผู้ใช้มีช่องว่างเช่น `-l "LHOB PHON"`, และสรุป `PASS | WARN | FAIL` + วิธีแก้ 1 บรรทัด)
  - เพิ่ม **`POST /api/booths/:boothId/diagnostics`** ใน `src/server/routes/booth.mjs` บันทึก `lastDiagnostics` ลง `booths.status_json` โดยไม่ทับ `cloudflareTunnel` หรือ `hardwareInventory` และบันทึกเหตุการณ์ `doctor_audit_failed` เมื่อมีรายการ `FAIL` (พร้อมรองรับ `windowsUsername` fallback ใน `/remote-access`)
- **Automated Tests (`tests/pricing-and-bridge.test.mjs`, `tests/telemetry-alerts.test.mjs`)**:
  - เพิ่มชุดทดสอบ `evaluateDiagnosticScorecard`, `POST /api/booths/:boothId/diagnostics` (Auth, Booth/Owner isolation, non-clobbering merge, `doctor_audit_failed` telemetry), `Setup-OneClick.bat`, `ProvisionAll`, UTF-8 BOM invariants ครบทุก `scripts/*.ps1`, `Invoke-StopAll` protection, และ Static Undefined-Function Auditor (รวม **54 / 54 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.20` ซ่อม `sshd: Error` อัตโนมัติ (Stable Signed MSI + Config/Host-Key/ACL Repair) + กระจาย Support SSH Public Keys (`SUPPORT_SSH_PUBLIC_KEYS`) + แสดงคำสั่ง `cloudflared access ssh` พร้อมก๊อปวาง
**หัวข้อ:** ปิดปัญหา `sshd: Error` (`HTTP 502`) ถาวรและรองรับรีโมท SSH จากเครื่อง Mac ได้ทันทีโดยไม่ต้องกรอกรหัสผ่านสำหรับทุกตู้ที่ติดตั้งใหม่และตู้เดิม
- **Central Server (`src/server/defaults.mjs`, `src/server/index.mjs`, `src/server/app.mjs`, `src/server/routes/booth.mjs`, `.env.example`, `.env.agent.example`)**:
  - เพิ่ม `sanitizeSshPublicKeys` ตรวจเฉพาะ OpenSSH **Public Keys** (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-*`, `sk-*`) ปฏิเสธ Private Key และ shell metacharacters 100%
  - รองรับ `SUPPORT_SSH_PUBLIC_KEYS` จาก env เซิร์ฟเวอร์กลาง + `remoteSupport.sshPublicKeys` (global/booth config) และส่งผ่านทั้ง `GET /api/booths/:boothId/config` และ `POST /api/booths/:boothId/remote-access` (ไม่แตะ `last_seen_at`)
  - แก้ `updateRemoteAccessStatus` ให้ล้าง `error` ทันทีเมื่อ `sshd` กลับมา `Running`
- **Windows Bootstrap & 24/7 SSH Watchdog (`scripts/windows-bootstrap.ps1`, `scripts/remote-ssh-tunnel.ps1`, `src/bridge/cf-tunnel.mjs`)**:
  - เพิ่ม `Install-Win32OpenSshStableMsi` ใช้ตัวติดตั้ง Microsoft Signed **`OpenSSH-Win64-v9.5.0.0.msi`** รุ่นเสถียรเป็น fallback หลัก (และ self-heal ทับอัตโนมัติหาก `sshd` รุ่น Preview สตาร์ตไม่ขึ้น)
  - เพิ่ม `Repair-OpenSshServerAndStart`: สร้าง `C:\ProgramData\ssh\sshd_config` + host keys (`rsa`/`ecdsa`/`ed25519`) + ล็อกสิทธิ์ ACL ด้วย `FixHostFilePermissions.ps1` และ `icacls` SID แบบอิสระจากภาษา (`*S-1-5-18:F`, `*S-1-5-32-544:F`) + ตรวจ `sshd.exe -t` + เปิด Firewall พอร์ต 22 + ยืนยัน `127.0.0.1:22`
  - เพิ่ม `Install-SupportSshPublicKeys` / `Sync-SupportSshPublicKeys`: เขียน Public Key แบบ UTF-8 ไม่มี BOM ลง `C:\ProgramData\ssh\administrators_authorized_keys` (พร้อม `icacls /inheritance:r`) และ `%USERPROFILE%\.ssh\authorized_keys` แบบ idempotent
  - อัปเดต `remote-ssh-tunnel.ps1`: ส่งสาเหตุ error จริงของ `sshd` ขึ้น Dashboard, auto-download `cloudflared.exe` หากหาย, บันทึก `windowsUsername` คู่กับ `sshUser`
- **Admin Dashboard (`web/admin/src/components/CfTunnelBadge.tsx`)**:
  - ปรับคำสั่งคัดลอกเป็น `ssh -o ProxyCommand="cloudflared access ssh --hostname <host>" -l "<user>" <host>` (กรณีชื่อผู้ใช้มีช่องว่างเช่น `"LHOB PHON"`) พร้อมแสดงกล่องคำสั่งให้เห็นชัดเจนและไม่ล้นจอมือถือ
- **Automated Tests (`tests/cf-tunnel.test.mjs`, `tests/pricing-and-bridge.test.mjs`)**:
  - เพิ่มเทสต์ `sanitizeSshPublicKeys`, `/config` + `/remote-access` key sync + error clearing, `windowsUsername` fallback, Admin SSH command quoting, และ Static Undefined-Function Auditor ครบทุกสคริปต์ (รวม **53 / 53 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.19` แก้ต้นตอจริงที่ทำให้ติดตั้ง SSH ไม่ผ่าน (`The term 'Test-IsAdministrator' is not recognized`) + เพิ่ม Static Function Auditor Test
**หัวข้อ:** พบต้นตอที่แท้จริงจากภาพหน้าจอการรันบนเครื่อง `columboo`: `scripts/windows-bootstrap.ps1` เรียกใช้ `Test-IsAdministrator` ใน `Ensure-CloudflaredInstalled`, `Ensure-OpenSshServerInstalled`, `Invoke-InstallRemoteSsh`, และ `Invoke-InstallAutoStart` แต่ยังไม่ได้ประกาศ `function Test-IsAdministrator`
- **`scripts/windows-bootstrap.ps1`**:
  - เพิ่มนิยาม `function Test-IsAdministrator` (ตรวจ `[Security.Principal.WindowsPrincipal]::IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)` อย่างปลอดภัย) ทำให้ขั้นตอนติดตั้ง **OpenSSH Server (`sshd`) + Firewall TCP 22 + `cloudflared` + `PhotoBooth-RemoteSSH` (`NT AUTHORITY\SYSTEM` `ONSTART`) + All-Users Auto-Start** ทำงานได้ครบสมบูรณ์ 100%
- **Automated Tests (`tests/pricing-and-bridge.test.mjs`)**:
  - เพิ่ม **Static Undefined-Function Auditor** ตรวจทุกไฟล์ `scripts/*.ps1` เพื่อยืนยันว่าไม่มีฟังก์ชัน PowerShell ใดถูกเรียกใช้โดยไม่นิยามอีกต่อไป (รวม **52 / 52 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.18` ติดตั้ง OpenSSH Server (`sshd`) + Firewall 22 + 24/7 Remote SSH ครบจบอัตโนมัติใน 1 บรรทัด (`install.ps1`) แม้เปิด PowerShell ปกติ
**หัวข้อ:** แก้ปัญหาเมื่อรัน `irm https://photobooth.betweensunandmoon.coffee/install.ps1 | iex` ในหน้าต่าง PowerShell ปกติแล้วไม่ได้ติดตั้ง OpenSSH Server (`sshd`) และ `PhotoBooth-RemoteSSH` ไม่สตาร์ต
- **สาเหตุที่พบจริง (จากการตรวจ Nginx & DB ของเครื่อง `columboo`)**:
  1. เมื่อผู้ใช้เปิด PowerShell ปกติ (ไม่ได้ Run as Administrator) สคริปต์ `install-from-domain.ps1` เรียก `InstallAutoStart` โดยไม่ขอสิทธิ์ UAC ทำให้ `$isAdmin = $false` → ข้ามการติดตั้ง `sshd` และ Firewall พอร์ต 22 ไปทั้งหมด
  2. เมื่อ `Register-ScheduledTask` ล้มเหลวในโหมด non-Admin แล้วตกมา `schtasks.exe /Create` ภายใต้ `$ErrorActionPreference = "Stop"`, stderr จาก `schtasks.exe` โยน `NativeCommandError` ออกมาก่อนถึงขั้นตอนสตาร์ต `remote-ssh-tunnel.ps1`
  3. บนเครื่อง Windows 10/11 ที่ Windows Update/WSUS บล็อก `Add-WindowsCapability` เดิม fallback แค่ `winget` ซึ่งบางเครื่องไม่มีหรือไม่ลงทะเบียน service `sshd`
- **`scripts/install-from-domain.ps1` (Pure ASCII, No BOM)**:
  - เพิ่มการตรวจสิทธิ์ Administrator และ **ขอสิทธิ์ UAC อัตโนมัติครั้งเดียว** (`Start-Process powershell.exe -Verb RunAs -Wait -PassThru ... -Action InstallAutoStart -AutoInstall`) เมื่อรันจาก PowerShell ปกติ เพื่อให้ติดตั้ง Node.js 22 + `cloudflared` + OpenSSH Server (`sshd`) + Firewall พอร์ต 22 + `PhotoBooth-RemoteSSH` (`NT AUTHORITY\SYSTEM`, `ONSTART`) + All-Users Auto-Start ครบในรอบเดียว (หากผู้ใช้กดปฏิเสธ UAC จะ fallback ไปติดตั้งโหมด User โดยไม่ล่ม)
  - พิมพ์สรุปสถานะ `OpenSSH Server (sshd)` และ `Remote SSH 24/7 Tunnel` (`<user>@<hostname>`) ทันทีหลังติดตั้งเสร็จ
- **`scripts/windows-bootstrap.ps1` (UTF-8 BOM)**:
  - เพิ่ม `Ensure-OpenSshServerInstalled` แบบ 3 ชั้น: (1) `Get-WindowsCapability`/`Add-WindowsCapability` `OpenSSH.Server*` → (2) ดาวน์โหลด **Microsoft Win32-OpenSSH (`OpenSSH-Win64.zip`)** โดยตรงจาก GitHub (ไม่ติด API rate limit และทำงานได้แม้ Windows Update/WSUS/winget ใช้ไม่ได้) แตกไฟล์ไป `C:\Program Files\OpenSSH\` แล้วรัน `install-sshd.ps1` + เพิ่ม Machine `PATH` → (3) `winget install Microsoft.OpenSSH.Beta` พร้อมรัน `install-sshd.ps1` จากนั้นตั้ง `sshd` + `ssh-agent` เป็น `Automatic`, สั่ง `Start-Service sshd`, เปิด Firewall TCP พอร์ต 22 (`Profile Any`) และตรวจพอร์ตด้วย `Test-LocalSshPort22`
  - ครอบ `schtasks.exe` และ `winget` ด้วย `$ErrorActionPreference = "Continue"` ป้องกัน stderr ตัดจอก่อนสตาร์ต Watchdog
  - ตรวจสุขภาพ `remote-ssh-state.json` และรีสตาร์ต Watchdog เดิมที่ค้าง/ไม่เชื่อมต่อโดยอัตโนมัติ (โดยไม่ตัด SSH เดิมที่เชื่อมต่อดีอยู่แล้ว) พร้อมรอพิมพ์สถานะ `<user>@<hostname>` สูงสุด 12 วินาที
  - ตรวจขนาดไฟล์ `cloudflared.exe` (> 1 MB) ใน `Copy-CloudflaredToLocalBin` ป้องกันคัดลอก App Execution Alias 0-byte, สร้าง Auto-Start Shortcut ใน `CommonStartup` เมื่อเป็น Admin และเพิ่มการตรวจ `sshd`/Port 22/`cloudflared`/Watchdog ใน `Invoke-Doctor`
- **Automated Tests (`tests/pricing-and-bridge.test.mjs`)**:
  - เพิ่มการทดสอบ UAC auto-elevation + non-Admin fallback, 3-stage `Ensure-OpenSshServerInstalled`, `Win32-OpenSSH` ZIP + `install-sshd.ps1`, Firewall port 22, `schtasks.exe` Continue guard, stale watchdog restart, `CommonStartup`, และ pure ASCII / UTF-8 BOM invariants (รวม **52 / 52 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.17` แสดง Windows SSH User ID (`remoteSshUser`) อัตโนมัติบน Admin Dashboard และฝังลงคำสั่ง SSH พร้อมก๊อปวาง
**หัวข้อ:** แก้ปัญหาไม่ทราบ Windows User ID ตอนรีโมท SSH เข้าเครื่องตู้ผ่าน Cloudflare Tunnel
- **`scripts/remote-ssh-tunnel.ps1`**:
  - เพิ่ม `Find-WindowsSshUser`: ตรวจจับ Windows User ID จริงของเครื่องตู้อัตโนมัติแม้ว่ารันภายใต้ `NT AUTHORITY\SYSTEM` (ลำดับความสำคัญ: `CF_SSH_USER` ใน `.env.agent` → ผู้ใช้ที่ล็อกอินบนหน้าจอผ่าน `Win32_ComputerSystem.UserName` → `$env:USERNAME` → local user ที่เปิดใช้งานผ่าน `Get-LocalUser` → โฟลเดอร์ใน `C:\Users`, กรอง `SYSTEM` / `*$`) แล้วบันทึก `sshUser` ลง `remote-ssh-state.json` และส่งขึ้น `POST /api/booths/:id/remote-access`
- **`src/bridge/cf-tunnel.mjs` & `src/server/routes/booth.mjs`**:
  - เพิ่ม `sanitizeSshUser` / `detectLocalSshUser` (allowlist `^[a-zA-Z0-9._ -]{1,64}$` ป้องกัน command/shell injection 100%) และคงค่า `remoteSshUser` ข้ามทั้ง `/remote-access` และ `/heartbeat`
- **`web/shared/types.ts` & `web/admin/src/components/CfTunnelBadge.tsx`**:
  - แสดงป้าย **`User: <sshUser>`** และ `<sshUser>@<hostname>` บนการ์ด Cloudflare Tunnel (และแสดง `คำสั่ง SSH (<sshUser>)` ในมุมมองย่อ)
  - ปุ่มคัดลอกคำสั่งสร้างคำสั่งพร้อมวางทันที: `ssh -o ProxyCommand="cloudflared access tcp --hostname <host>" <sshUser>@<host>` (หรือ `-l "<sshUser>"` หากชื่อผู้ใช้มีช่องว่าง)
- **Automated Tests (`tests/cf-tunnel.test.mjs`)**:
  - เพิ่มชุดทดสอบตรวจจับ/กรอง `sshUser`, ป้องกัน shell injection & `SYSTEM`, ส่งผ่าน `remote-ssh-state.json` และคงค่าข้าม `/remote-access` + `/heartbeat` (รวม **52 / 52 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.16` แก้ขาด 24/7 Remote SSH ไม่เปิดบน Windows PowerShell 5.1 + เพิ่มข้อความแจ้งผลปุ่มตรวจยอด PromptPay บน Kiosk
**หัวข้อ:** แก้ต้นตอที่ทำให้ `PhotoBooth-RemoteSSH` ไม่เปิด/ไม่ส่งลิงก์ SSH 24/7 ขึ้น Dashboard บนเครื่องจริง (`COLUMBOO`) และเพิ่มข้อความแจ้งสถานะเมื่อกด "โอนแล้ว? ตรวจสอบทันที"
- **`scripts/remote-ssh-tunnel.ps1`**:
  - แก้บัคสำคัญบน Windows PowerShell 5.1: ย้าย `"Content-Type"` ออกจาก `-Headers` ไปใช้พารามิเตอร์ `-ContentType "application/json; charset=utf-8"` + UTF-8 bytes (เดิม PS 5.1 โยน `ArgumentException: The 'Content-Type' header must be modified using the appropriate property` ทุกครั้งจน `POST /api/booths/:id/remote-access` ไม่เคยส่งออกได้)
  - อัปเดต `Find-CloudflaredExe` ให้สแกนหาใน `C:\Users\*\AppData\Local\Microsoft\WinGet\Links\cloudflared.exe` ด้วยเมื่อรันภายใต้ `NT AUTHORITY\SYSTEM`
  - เปลี่ยนเป้าหมาย Quick Tunnel จาก `ssh://localhost:22` เป็น `ssh://127.0.0.1:22` ป้องกันปัญหา IPv6 `::1` บน Windows
- **`scripts/windows-bootstrap.ps1`**:
  - เพิ่ม `Copy-CloudflaredToLocalBin`: เมื่อพบ `cloudflared.exe` อยู่ในโฟลเดอร์ `C:\Users\...` ให้คัดลอกสำเนาไว้ที่ `<RepoRoot>\bin\cloudflared.exe` เพื่อให้ `NT AUTHORITY\SYSTEM` รันได้ 100%
  - ปรับ `Invoke-InstallRemoteSsh`: ค้นหา `OpenSSH.Server*` แบบไดนามิกพร้อม fallback ไป `winget install Microsoft.OpenSSH.Beta`, ไม่ใส่ `-RestartCount` ในโหมด non-Admin (ป้องกัน `Register-ScheduledTask` error), ตรวจและสตาร์ต `remote-ssh-tunnel.ps1` โดยตรงทันทีหาก Scheduled Task ยังไม่ spawn และรอพิมพ์ URL `SSH 24/7` ออกหน้าจอให้เห็นทันที
- **`web/kiosk/src/App.tsx`**:
  - ปุ่ม **โอนแล้ว? ตรวจสอบทันที** แสดงข้อความแจ้งผลทันทีเมื่อตรวจกับ Stripe แล้วยังไม่พบยอดโอนเข้า (ไม่เงียบหาย)
- **Automated Tests (`tests/pricing-and-bridge.test.mjs`)**:
  - เพิ่มการตรวจห้ามใช้ `"Content-Type"` ใน `-Headers` บนทุกสคริปต์ PowerShell, ตรวจ `ssh://127.0.0.1:22`, `Copy-CloudflaredToLocalBin`, และ direct watchdog fallback (รวม **51 / 51 ผ่านทั้งหมด**)

### 2026-12-08 — `v1.2.15` แก้จบการติดตั้ง Windows 1 บรรทัด (`.env.agent` อัตโนมัติ + ลง `cloudflared`/`sshd` ครบ + แก้ Kiosk ขึ้น `ไม่สามารถติดต่อ Booth Bridge`)
**หัวข้อ:** แก้ครบทั้ง 4 ปัญหาที่พบจริงหลังทดสอบติดตั้งเครื่องใหม่ผ่าน `irm "https://photobooth.betweensunandmoon.coffee/install.ps1?code=..." | iex`
- **แก้ Kiosk เปิดแล้วขึ้น "เครื่องบูธไม่พร้อมรับชำระเงินชั่วคราว — ไม่สามารถติดต่อ Booth Bridge ในเครื่องได้" (`scripts/windows-bootstrap.ps1`)**:
  - ต้นตอ: Chrome/Edge ในโหมด `--kiosk` มัก handoff หน้าต่างไป process อื่นในโปรไฟล์เดียวกันแล้วปิด launcher PID (`$browserProc.HasExited = $true`) ทันทีภายใน ~1 วินาทีหลังโหลด `index.html` ทำให้ `Invoke-StartKiosk` เข้าใจผิดว่าผู้ใช้ปิด Kiosk แล้วสั่ง `Stop-Process` ฆ่า Booth Bridge ทิ้งทันที ส่งผลให้ React โหลดเสร็จแต่ยิง `/api/readiness` ได้ `Failed to fetch`
  - แก้ไข: เพิ่ม `Test-KioskBrowserRunning` ติดตามทุก process ของ `chrome.exe` / `msedge.exe` / `brave.exe` ที่มี `kiosk-browser-profile` ใน `CommandLine` (พร้อมช่วง grace period 6 วินาทีหลังเปิด + `--new-window`) และให้ `install-from-domain.ps1` เปิด `windows-bootstrap.ps1 -Action Start -AutoInstall` ในหน้าต่าง minimized แยกต่างหากเพื่อให้ปิดหน้าต่าง installer ได้โดยไม่ฆ่า Bridge
- **ติดตั้ง `cloudflared` + `OpenSSH.Server` (`sshd`) + 24/7 `PhotoBooth-RemoteSSH` + Auto-Start อัตโนมัติครบจบ (`scripts/windows-bootstrap.ps1`, `scripts/remote-ssh-tunnel.ps1`, `src/bridge/cf-tunnel.mjs`)**:
  - เพิ่ม `Ensure-CloudflaredInstalled`: ตรวจหา `cloudflared.exe` ก่อน หากไม่พบจะติดตั้งอัตโนมัติตามลำดับ `winget` → official GitHub `.msi` (เมื่อมีสิทธิ์ Admin) → ดาวน์โหลด `cloudflared-windows-amd64.exe` แบบพกพามาไว้ที่ `<RepoRoot>\bin\cloudflared.exe` (**ทำงานได้แม้ไม่มี `winget` และไม่มีสิทธิ์ Admin!**)
  - อัปเดต `Find-CloudflaredExe` (`windows-bootstrap.ps1`, `remote-ssh-tunnel.ps1`) และ `findCloudflaredBinary` (`src/bridge/cf-tunnel.mjs`) ให้ค้นหา `bin\cloudflared.exe` เป็นอันดับแรก และปกป้องโฟลเดอร์ `bin/` ข้ามการอัปเดต OTA ทุกครั้ง
  - ใน `Invoke-InstallRemoteSsh`: ติดตั้ง `OpenSSH.Server~~~~0.0.1.0` + เปิด Firewall พอร์ต 22 + ตั้ง `StartupType Automatic` + `Start-Service sshd` อัตโนมัติเมื่อมีสิทธิ์ Admin
  - เพิ่มพารามิเตอร์ `-AutoInstall` (`$env:PB_AUTO_INSTALL = "1"`) ให้ติดตั้ง Node.js 22 LTS + Auto-Start โดยไม่ค้างถาม `[Y/n]`
- **แก้ไม่ต้องใส่โค้ด 2 รอบ และไม่ต้องเปิดแก้ `.env.agent` เอง (`scripts/install-from-domain.ps1`)**:
  - เพิ่ม `Upsert-EnvAgent` ที่อัปเดต `CENTRAL_API_URL`, `BOOTH_ID`, `BOOTH_TOKEN` ลง `.env.agent` **ทันทีหลัง `POST /api/public/booths/provision` สำเร็จ** (ก่อนดาวน์โหลด ZIP และแม้มีไฟล์ `.env.agent` เดิมอยู่แล้วก็ไม่ทิ้งค่าใหม่อีกต่อไป)
  - ตรวจสิทธิ์ `.env.agent` เดิมกับ `/api/booths/<id>/releases/latest` ก่อนนำกลับมาใช้ (หาก token เก่าเสีย/ถูกเพิกถอนจะ provision ใหม่ให้ทันที)
  - สั่งหยุด Kiosk/Bridge เดิมอย่างปลอดภัยก่อนแตกไฟล์ ZIP ทับ (ไม่กระทบ `PhotoBooth-RemoteSSH`) ป้องกันปัญหาไฟล์ล็อกจนต้องรันโค้ดซ้ำ
- **Automated Tests**:
  - เพิ่มเทสต์ใน `tests/pricing-and-bridge.test.mjs` และ `tests/cf-tunnel.test.mjs` ครอบคลุมลำดับ `Upsert-EnvAgent` ก่อนดาวน์โหลด, `Ensure-CloudflaredInstalled` + `bin\cloudflared.exe`, `Test-KioskBrowserRunning`, และ pure ASCII / BOM invariants (รวม **51 / 51 ผ่านทั้งหมด**)

### 2026-12-08 — ติดตั้งเครื่องใหม่ใน 1 บรรทัดแบบพิมพ์แค่ชื่อตู้ (Auto-Provision Booth & Zero Extra Prompts)
**หัวข้อ:** เพิ่มระบบสร้างคำสั่งติดตั้งพร้อมโค้ดฝัง (`?code=PB-XXXX-XXXX`) จากหน้า Admin เพื่อให้การติดตั้งเครื่อง Windows ใหม่พิมพ์แค่ **ชื่อตู้** อย่างเดียว แล้วสร้าง `BOOTH_ID` + `BOOTH_TOKEN` + `.env.agent` + ตั้ง `PhotoBooth-RemoteSSH` 24/7 + เปิด Kiosk ให้อัตโนมัติทันที
- **Central API (`src/server/routes/releases.mjs`, `src/server/app.mjs`)**:
  - `GET /install.ps1?code=PB-XXXX-XXXX`: ตรวจรูปแบบโค้ด (`^[A-Z0-9-]{6,32}$`) ป้องกัน script injection แล้วฝังลงสคริปต์ (ยังคง pure ASCII ไม่มี UTF-8 BOM)
  - `POST /api/public/booths/provision` (rate-limited, `Cache-Control: no-store`): ตรวจและหักโควต้าโค้ดแบบ atomic transaction ใน SQLite (`activation_codes`), สร้าง `BOOTH_ID` อัตโนมัติไม่ซ้ำ + `BOOTH_TOKEN` 256-bit (เก็บเฉพาะ SHA-256 hash) และผูก `owner_id` ของโค้ดโดยอัตโนมัติ
  - `POST /api/admin/install-codes`: ให้ Super Admin และ Owner กดสร้างโค้ดพร้อมคำสั่ง `irm "https://.../install.ps1?code=PB-XXXX-XXXX" | iex` ได้ใน 1 คลิก (Owner ถูกบังคับผูก `owner_id` ของตัวเองเท่านั้น)
- **Windows One-Line Installer (`scripts/install-from-domain.ps1`)**:
  - หากมี `.env.agent` เดิมบนเครื่องจะใช้ `BOOTH_ID` + `BOOTH_TOKEN` เดิมอัตโนมัติ (ไม่ถามซ้ำ)
  - หากเป็นเครื่องใหม่และรันผ่านลิงก์ที่มี `?code=` จะถามแค่ **ชื่อตู้ (Booth Name)** ช่องเดียว แล้วสร้างตู้, ติดตั้งลง `C:\photobooth-payments`, ลงทะเบียน `PhotoBooth-RemoteSSH` 24/7 และเปิด Kiosk ให้ทันทีแบบไม่ต้องกดยืนยันซ้ำ
- **Admin Dashboard (`web/admin/src/components/ReleasesTab.tsx`)**:
  - เพิ่มปุ่ม **สร้างคำสั่งติดตั้งเครื่องใหม่ (พิมพ์แค่ชื่อตู้)** พร้อมเลือกโควต้า (`1` / `5` / `10` เครื่อง) และคัดลอกคำสั่งอัตโนมัติ
- **Automated Tests & Documentation**:
  - เพิ่มชุดทดสอบใน `tests/pricing-and-bridge.test.mjs` ครอบคลุม `?code=` injection guard, auto-provision, dedupe `BOOTH_ID`, quota exhaustion (`409`), expiry (`400`), multi-tenant owner isolation (รวม **49 / 49 ผ่านทั้งหมด**) และอัปเดต `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`

### 2026-12-08 — `GET /install.ps1` ลบ UTF-8 BOM ออกจาก response ให้ `irm ... | iex` รันผ่านบน Windows 10/11 ทุกเครื่อง
**หัวข้อ:** เอา UTF-8 BOM (`\uFEFF` / `EF BB BF`) ออกจาก `GET /install.ps1` และ `scripts/install-from-domain.ps1` (คง UTF-8 BOM ไว้เฉพาะสคริปต์ที่รันผ่าน `-File` อย่าง `scripts/windows-bootstrap.ps1`, `scripts/start-kiosk.ps1`, `scripts/remote-ssh-tunnel.ps1`)
- **`src/server/routes/releases.mjs`**: ส่ง response ของ `GET /install.ps1` เป็น pure ASCII UTF-8 ไม่มี BOM (`Buffer.from(rendered, 'utf8')`) เพื่อให้ `irm https://photobooth.betweensunandmoon.coffee/install.ps1 | iex` บน Windows PowerShell 5.1 ไม่พังจากอักขระ `\uFEFF` / `ï»¿` นำหน้าคำสั่งแรก
- **`scripts/install-from-domain.ps1`**: ลบ UTF-8 BOM ออกจากไฟล์ต้นฉบับบนดิสก์ (เป็น ASCII ล้วน 100%)
- **Automated Tests (`tests/pricing-and-bridge.test.mjs`)**: อัปเดตชุดทดสอบยืนยันว่า `/install.ps1` และ `scripts/install-from-domain.ps1` ไม่มี BOM และเป็น pure ASCII 100% ส่วนสคริปต์ `-File` ทั้งหมดยังคง UTF-8 BOM (`0xEF 0xBB 0xBF`) ครบถ้วน (48 / 48 ผ่านทั้งหมด)

### 2026-12-08 — `v1.2.14` แยก Remote SSH Cloudflare Tunnel เป็น 24/7 Standalone Watchdog (`PhotoBooth-RemoteSSH`)
**หัวข้อ:** แยกวงจรชีวิตของ SSH Cloudflare Tunnel ออกจาก Booth Bridge และ Chrome Kiosk เพื่อให้ช่างเทคนิคสามารถ SSH/RDP-tunnel เข้าเครื่องตู้ได้ตลอด 24/7 แม้ปิด `Start-PhotoBooth.bat`, Bridge แครช หรือกำลังรัน OTA `Invoke-StopAll`
- **Standalone 24/7 Watchdog (`scripts/remote-ssh-tunnel.ps1`, UTF-8 BOM)**:
  - ตรวจสอบและเปิด Windows OpenSSH Server (`Start-Service sshd`) อัตโนมัติ
  - รองรับ 2 โหมดผ่าน `.env.agent`: **Mode A (Named Tunnel)** เมื่อตั้ง `CF_SSH_TUNNEL_TOKEN` (+ `CF_SSH_HOSTNAME`) และ **Mode B (Zero-config Quick Tunnel)** เปิดเฉพาะ `ssh://localhost:22` (ไม่เปิด 8181, 1500, 3389) พร้อมบันทึก `data/bridge/remote-ssh-state.json`, รายงานตรงเข้า Central `POST /api/booths/:id/remote-access`, auto-restart exponential backoff (`5s → 15s → 30s`), และ log rotation (`logs/remote-ssh-tunnel.log`, 2 MB)
- **Windows Startup Scheduled Task & `Invoke-StopAll` Isolation (`scripts/windows-bootstrap.ps1`, `scripts/install-from-domain.ps1`, `scripts/pack-windows-booth.mjs`)**:
  - เพิ่ม `-Action InstallRemoteSsh` ลงทะเบียน Scheduled Task `PhotoBooth-RemoteSSH` (`ONSTART`, `NT AUTHORITY\SYSTEM`, `RunLevel Highest`, `RestartCount=999`, `ExecutionTimeLimit=0`, Hidden) และเรียกให้อัตโนมัติใน `Install-AutoStart.bat` + prompt ใน `install.ps1`
  - อัปเดต `Invoke-StopAll` ให้ป้องกัน PID ใน `remote-ssh-state.json` และปิดเฉพาะ Kiosk/Bridge/Bridge-owned `bridge-tunnel-pids.json` เท่านั้น (ไม่แตะ `PhotoBooth-RemoteSSH` เด็ดขาด) พร้อมเก็บโฟลเดอร์ `logs/` ข้าม OTA update
- **Bridge Handoff, Central `/remote-access` API & Admin Dashboard (`src/bridge/cf-tunnel.mjs`, `src/bridge/index.mjs`, `src/bridge/env-store.mjs`, `src/server/auth.mjs`, `src/server/routes/booth.mjs`, `web/shared/types.ts`, `web/admin/src/components/CfTunnelBadge.tsx`)**:
  - Bridge ตรวจ PID liveness จาก `remote-ssh-state.json` เพื่อไม่สร้าง SSH tunnel ซ้ำซ้อน และรวม hostname ขึ้นสถานะแบบเรียลไทม์
  - เพิ่ม `POST /api/booths/:boothId/remote-access` (ใช้ `requireBoothNoTouch`) อัปเดตสถานะ SSH 24/7 **โดยไม่แตะ `booths.last_seen_at`** เพื่อให้ระบบแจ้งเตือนตู้ Offline ยังทำงานแม่นยำ 100%
  - อัปเดต `CfTunnelBadge` บนหน้า Admin (ทั้ง Overview และ Booths) ให้แสดงป้าย **`SSH 24/7`** และปุ่มคัดลอกคำสั่ง SSH แม้ตู้จะขึ้นสถานะ "ออฟไลน์"
- **Automated Tests & Documentation**:
  - เพิ่มเทสต์ใน `tests/cf-tunnel.test.mjs` และ `tests/pricing-and-bridge.test.mjs` รวม **48 / 48 ผ่านทั้งหมด** และอัปเดต `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`

### 2026-12-08 — `v1.2.13` แก้ชัตเตอร์และดาวน์โหลดภาพ Nikon D5000 + digiCamControl 2.1.6.0 (Windows OTA Published)
**หัวข้อ:** แก้ปัญหา `dslr_capture_timeout` และ `dslr_image_download_failed` บนกล้อง Nikon D5000 + digiCamControl 2.1.6.0 (ยืนยันบนเครื่องจริง `LobFon`)
- **`src/bridge/camera-dslr.mjs`**:
  - `normalizeLastCaptured()`: กรองค่า `"-"` (single hyphen ที่ digiCamControl คืนเมื่อยังไม่เคยถ่ายรูป) ให้ถือเป็นค่าว่างเทียบเท่า `"?"` และ `"none"` ป้องกันไม่ให้ดาวน์โหลด `/image/-`
  - `capturePhoto()`: เมื่อ Live View เปิดอยู่ (`hadViewers || subscribers.size > 0`) ให้ส่งคำสั่ง **`/?CMD=LiveView_Capture`** (หรือ `/?CMD=LiveView_CaptureNoAf` เมื่อตั้งค่า `CaptureNoAf` พร้อม fallback อัตโนมัติกลับเป็น `/?CMD=LiveView_Capture` หากไม่รองรับหรือยังไม่ตอบสนอง) แทน `/?CMD=Capture` ที่ทำให้ Nikon D5000 ค้างจนหมดเวลา (หาก Live View ไม่เปิดยังคงใช้ `/?CMD=${captureCommand}`)
  - เปลี่ยน fallback preview path จาก `/image/preview.jpg` (0 bytes) เป็น **`/preview.jpg`** (16 KB JPEG) และเพิ่มการ retry โหลด full-res `/image/<filename>` ภายใน polling loop จนได้ไฟล์ JPEG ที่สมบูรณ์ก่อน fallback
- **Automated Tests & Documentation**:
  - เพิ่มชุดทดสอบใน `tests/dslr-liveview.test.mjs` ครอบคลุมการกรอง `lastcaptured = "-"`, `LiveView_Capture` / `LiveView_CaptureNoAf` fallback, retry full-res JPEG, `/preview.jpg` fallback, และ `Capture` เมื่อ Live View ปิด (รวม **46 / 46 ผ่านทั้งหมด**)
  - อัปเดตรายละเอียดใน `docs/kiosk-and-hardware.md`

### 2026-12-08 — `v1.2.12` แก้ขาดต้นตอ Windows PowerShell 5.1 ปิดตัวทันที (`exit 0` ใน ~129ms) ด้วย `detached: false` (Deployed on VPS + Windows OTA Published)
**หัวข้อ:** เปลี่ยน option การ spawn PowerShell OTA updater บน Windows จาก `detached: true` เป็น `detached: false` (คง `windowsHide: true`) หลังยืนยันสาเหตุจริงบนเครื่องตู้ `LobFon`
- **`src/bridge/ota-runner.mjs`**:
  - เปลี่ยน `detached: true` → **`detached: false`** (คง `windowsHide: true`, `stdio: ['ignore', logFd, logFd]`, `-InputFormat None`, `PHOTOBOOTH_NODE_EXE`, `ENV_AGENT_PATH`, `PHOTOBOOTH_NON_INTERACTIVE=1`, และ `child.unref()`) เพื่อไม่ให้ `libuv` ส่ง flag `DETACHED_PROCESS` ซึ่งทำให้ Windows PowerShell 5.1 ปิดตัวทันทีด้วย `exit 0` โดยไม่รัน `Invoke-Update`
  - ระบุคอมเมนต์ invariant กำกับชัดเจน และยังคงรอดเมื่อ `Invoke-StopAll` สั่ง `Stop-Process` ปิดเฉพาะ `node.exe` (พอร์ต 8181) และ Chrome Kiosk
- **Automated Regression Test & Runbook**:
  - ล็อก assertion `spawnedCalls[0].opts.detached === false` + `windowsHide === true` ใน `tests/pricing-and-bridge.test.mjs` ป้องกันการแก้กลับโดยไม่ตั้งใจ (45 / 45 ผ่านทั้งหมด)
  - อัปเดตคู่มือแก้ปัญหาถาวรใน `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`

### 2026-12-07 — `v1.2.11` แก้ Windows OTA Exit-0 Loop, หยุด Force-Update ยิงซ้ำทุก 8 วิ, แยก `exit 2` ตู้ไม่ว่าง & รักษา Node 22 PATH (Deployed on VPS + Windows OTA Published)
**หัวข้อ:** ปิดปัญหาตู้ Windows (`between-sunandmoon` บน `v1.2.8`) ที่ `powershell.exe` จบด้วย `code 0` ใน ~129ms โดย log ว่างและ Force Update ยิงซ้ำทุก 8 วินาทีไม่หยุด
- **Harden `src/bridge/ota-runner.mjs`**:
  - ส่ง `-InputFormat None` ก่อน `-File` เพื่อให้ Windows PowerShell 5.1 ทำงานสะอาดภายใต้ `detached: true` + `stdio: ['ignore', logFd, logFd]`
  - ส่ง `PHOTOBOOTH_NODE_EXE: process.execPath`, `ENV_AGENT_PATH: envFilePath`, และ `PHOTOBOOTH_NON_INTERACTIVE: '1'` ให้ PowerShell ทุกครั้ง
  - เพิ่ม `OTA_DEFERRED_EXIT_CODE = 2` แยกกรณี updater เลื่อนการอัปเดต (ตู้มีลูกค้าถ่ายอยู่) ออกเป็น `{ nonFatal: true, deferred: true }`
- **แก้ 8-Second Emergency Loop & Exit Outcome Classification (`src/bridge/ota-eligibility.mjs`, `src/bridge/index.mjs`)**:
  - เพิ่ม `resolveEmergencyBackoffReset()` ให้ `emergencyUpdate` รีเซ็ต backoff **เพียงครั้งเดียว** ต่อ 1 `targetReleaseId` (เลิกส่ง `manual: emergencyUpdate` ทุก 8 วินาที) เพื่อให้ exponential backoff (`2m → 5m → 15m → 30m → 60m`) ทำงานจริงเมื่อเกิดข้อผิดพลาด
  - เพิ่ม `classifyOtaExitOutcome()`:
    - `exit 2` (`deferred`) → ไม่ทับสถานะ `'queued'` บน Admin ด้วยสีแดง `'failed'`
    - `exit 0` หลัง `$sameVersion` ACK / `POST /api/local/ota/progress` (`completed` → `succeeded` พร้อมเคลียร์ `pendingUpdate = false`) → ถือเป็น `already_completed`, รีเซ็ต backoff และไม่ยิง `'failed'` ทับ
    - `exit 0` โดย `pendingUpdate` ยังเป็น `true` (early exit ผิดปกติ) → รายงาน `status: 'failed'` พร้อม `logTail` ขึ้น Admin ทันที (ไม่ค้าง `10%`)
- **Harden `scripts/windows-bootstrap.ps1` (คง UTF-8 BOM `0xEF 0xBB 0xBF`)**:
  - `Write-BootstrapLine` เรียก `[Console]::Out.Flush()` / `[Console]::Error.Flush()` ทุกบรรทัด และเปิด `$NonInteractive = $true` อัตโนมัติเมื่อ `$env:PHOTOBOOTH_NON_INTERACTIVE -eq "1"`
  - `Refresh-ProcessPath` เก็บ `$env:Path` เดิมและวางโฟลเดอร์ `PHOTOBOOTH_NODE_EXE` ไว้หน้าสุด + `Get-NodeStatus` ตรวจ `PHOTOBOOTH_NODE_EXE` ก่อน + เพิ่ม `Resolve-NodeExe` ใช้ใน `Test-BridgeStartupHealth` และ `Invoke-StartKiosk` (ทั้งตอนเริ่มและ watchdog restart)
  - `Invoke-Update` พิมพ์ startup banner ที่บรรทัดแรก, fallback อ่าน `CENTRAL_API_URL`/`BOOTH_ID`/`BOOTH_TOKEN`/`LOCAL_PORT` จาก env, ส่ง `status = "queued"` + **`exit 2`** เมื่อติด `activeOrderId`, และส่ง `status = "failed"` + **`exit 1`** ทุกเคสที่ล้มเหลวในโหมด `-NonInteractive` (ไม่ `return` exit 0 แบบเงียบๆ อีกต่อไป)
- **Runbook & Automated Tests**:
  - บันทึกคู่มือวินิจฉัยและวิธีแก้ถาวรไว้ใน `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`
  - เพิ่มชุดทดสอบใน `tests/pricing-and-bridge.test.mjs` รวม **45 / 45 ผ่านทั้งหมด**

### 2026-12-07 — `v1.2.10` 3-Layer Defense แก้บั๊ก OTA ค้างรอตู้ว่างไม่สิ้นสุด + Customer OTA Updating Modal (`0–100%` + ETA) + PS1 Log/ACK Fix (Deployed on VPS + Windows OTA Published)
**หัวข้อ:** ป้องกันตู้ค้างที่หน้าถ่ายรูป/ถ่ายซ่อม/แต่งรูป/แท็บค้างแล้วบล็อกการอัปเดต OTA ถาวร ด้วยระบบป้องกัน 3 ชั้น (Kiosk Global Inactivity Auto-Reset + Bridge Stale-Activity Fallback + Admin Force Update)
- **ชั้นที่ 1 — Kiosk Global Inactivity Auto-Reset (`web/kiosk/src/utils/inactivity.ts`, `web/kiosk/src/App.tsx`, `web/kiosk/src/components/CaptureStudio.tsx`)**:
  - เพิ่มตัวจับเวลาไม่มีการใช้งานครอบคลุม **ทุกหน้าที่ไม่ใช่หน้าหลัก** (`tutorial`, `select-frame`, `payment`, `capture`, `review`, และ `LocalSetupModal` โดยใช้ `Math.max(idleResetSeconds, 180)` วินาทีสำหรับช่วงถ่ายรูป/ถ่ายซ่อม/แต่งรูป/ตั้งค่า)
  - รีเซ็ตตัวจับเวลาอัตโนมัติทุกครั้งที่มี `pointerdown`, `keydown`, `touchstart`, หรือการกดชัตเตอร์ (`KIOSK_ACTIVITY_EVENT`)
  - แจ้งเตือนก่อนรีเซ็ต 15 วินาทีด้วย Modal นับถอยหลัง (`"ยังใช้งานอยู่ไหมครับ? ระบบจะกลับหน้าหลักใน X วินาที"` + ปุ่ม `"ใช้งานต่อ"`) หากไม่มีการตอบกลับจะสั่งปิด Live View (`POST /api/camera/liveview/stop`), เคลียร์เซสชัน, กลับหน้าหลัก, และรายงาน `kioskIdle = true` ไปยัง Bridge ทันที
- **ชั้นที่ 2 — Bridge Stale-Activity Idle Fallback (`src/bridge/ota-eligibility.mjs`, `src/bridge/index.mjs`, `src/server/routes/booth.mjs`, `web/shared/types.ts`)**:
  - ติดตาม `lastKioskActivityAt` จากกิจกรรมจริง (การเปลี่ยนหน้าจอ, UX events, order/capture/print/session) โดย **ไม่รีเซ็ต** เมื่อเป็นการ poll `GET /api/readiness?screen=<เดิม>` ซ้ำๆ
  - ยอมให้ OTA เริ่มทำงานอัตโนมัติเมื่อ: (1) `emergencyUpdate === true`, (2) `kioskIdle === true && !activeOrderId`, (3) **Stale Idle Fallback**: `!activeOrderId` และไม่มีการใช้งานครบ `OTA_STALE_IDLE_MS` (ค่าเริ่มต้น 5 นาที), หรือ (4) **Abandoned Session Fallback**: แม้ `activeOrderId` ยังค้างแต่ไม่มีการใช้งานครบ `OTA_ABANDONED_SESSION_MS` (ค่าเริ่มต้น 15 นาที) พร้อมบันทึก telemetry `system/ota_stale_idle_override`
  - ส่ง `lastKioskActivityAt`, `otaWaitReason`, และ `otaStaleIdleMs` ทั้งใน `GET /api/readiness` และ `POST /heartbeat` (เก็บใน `booths.status_json`)
- **ชั้นที่ 3 — Admin Dashboard Visibility & Force Update (`web/admin/src/components/ReleasesTab.tsx`)**:
  - แสดงป้ายสถานะชัดเจนเมื่อรอหน้าตู้ว่าง (`"รอหน้าตู้ว่าง (จะอัปเดตอัตโนมัติเมื่อว่างครบ 5 นาที)"`) พร้อมเวลาที่ไม่มีการใช้งานล่าสุด
  - เพิ่มปุ่ม **"บังคับอัปเดตทันที (Force Update)"** แยกชัดเจนสำหรับ Super Admin (พร้อมกล่องยืนยันว่าไม่มีลูกค้าอยู่หน้าตู้) เพื่อส่ง `emergencyUpdate: true` ข้ามเงื่อนไข `kioskIdle` ทันที
- **หน้าจอแจ้งอัปเดตสำหรับลูกค้าบน Kiosk (`web/kiosk/src/components/OtaUpdatingModal.tsx`, `web/kiosk/src/App.tsx`, `web/kiosk/src/styles.css`, `src/bridge/index.mjs`, `scripts/windows-bootstrap.ps1`, `src/server/routes/releases.mjs`)**:
  - เพิ่ม `POST /api/local/ota/progress` (loopback-only) ให้ `windows-bootstrap.ps1` ส่ง `%` ความคืบหน้าแบบเรียลไทม์มายัง Bridge พร้อมคำนวณเวลาคาดการณ์ (`estimateOtaEtaSeconds`) และส่งต่อผ่าน `GET /api/readiness` (`otaProgress`)
  - แสดง Modal `"กำลังอัปเดตระบบตู้ถ่ายรูป"` พร้อม **หลอด Loading `0% → 100%`**, **เวลาคาดการณ์จนเสร็จ (~วินาที)**, 4 ขั้นตอน (`ดาวน์โหลด → ตรวจสอบ → ติดตั้ง & รีสตาร์ต → พร้อมใช้งาน`), poll ถี่ขึ้นทุก 1.5 วินาทีขณะอัปเดต, คงสถานะรีสตาร์ต `92%` แทนหน้าจอ Offline ตอน Bridge รีสตาร์ต และรีโหลดหน้า Kiosk อัตโนมัติเมื่อครบ `100%`
  - ใน `scripts/windows-bootstrap.ps1`: เมื่อ `$sameVersion -and (-not $manifest.forceUpdate)` ยิง `POST /releases/ack` + `Send-OtaProgress -Status "completed"` ทันที (รองรับ alias `"completed"` → `'succeeded'` บนทั้ง Central และ Bridge เพื่อเคลียร์ `pendingUpdate` ไม่ให้วนซ้ำ), และปรับ `Write-Ok`/`Write-Info`/`Write-Warn`/`Write-Err`/`Write-Section` ให้เขียนลง stdout/stderr (`[Console]::Out/Error.WriteLine` + fallback `logs\ota-updater.log` โดยไม่ทำลาย return pipeline ของ PowerShell) ในโหมด `-NonInteractive` เพื่อให้ `logTail` บน Admin Dashboard เห็นข้อความจริงครบถ้วน
- **Automated Tests & Browser QA**:
  - เพิ่ม unit & integration tests ใน `tests/pricing-and-bridge.test.mjs` และ `tests/server.test.mjs` รวม **44 / 44 ผ่านทั้งหมด**
  - ตรวจสอบหน้า Admin (`ReleasesTab`) และ Kiosk (`OtaUpdatingModal`) จริงใน Headless Chrome ทั้ง Desktop (`1280×800`) และ iPhone (`390×844`): **0 console/network errors, `overflowX === false`**

### 2026-12-07 — `v1.2.9` Hybrid Mode Real-Time DSLR Live View Auto-Fallback, Windows PS 5.1 UTF-8 BOM Fix & Cloudflare Tunnel Auto-Run
**หัวข้อ:** ทำให้กล้อง Nikon D5000 + `digiCamControl 2.1.6.0` แสดงภาพสด Real-Time Live View ทันทีแม้ตั้งค่า `cameraMode: "hybrid"` โดยไม่มี Webcam เสียบอยู่, แก้ `ParserError` บน Windows PowerShell 5.1 ทั้งไฟล์ `.ps1` และ `/install.ps1`, พร้อม Cloudflare Tunnel Auto-Run + แชร์ลิงก์/รีโมทขึ้นหน้า Admin Dashboard
- **Hybrid Mode Auto-Fallback to Real-Time DSLR Live View (`web/kiosk/src/components/CaptureStudio.tsx`)**:
  - เพิ่มสถานะ `useDslrLiveView` + helper `shouldUseDslrLiveView()` ที่สลับไปใช้ `<DslrLiveViewCanvas className="studio-video" mirror stopOnUnmount />` อัตโนมัติทันทีเมื่ออยู่ในโหมด `hybrid` แล้ว `enumerateDevices()` ไม่พบ Webcam (`0 videoinput`) หรือ `getUserMedia()` ล้มเหลว (`NotFoundError`)
  - หยุดแสดงข้อความบล็อก `"ไม่พบกล้อง WebRTC"` และไม่ยิง `critical` `camera_lost` telemetry เมื่อ fallback สู่ DSLR Live View สำเร็จ (เปลี่ยนเป็น `info` `hybrid_fallback_dslr_liveview` แทน) พร้อมปิดกระจกกล้อง Nikon ทันทีตอน unmount/จบการถ่าย
- **Windows PowerShell 5.1 UTF-8 BOM & `/install.ps1` `irm | iex` Fix (`scripts/*.ps1`, `src/server/routes/releases.mjs`)**:
  - ยืนยัน UTF-8 BOM (`0xEF 0xBB 0xBF`) ทุกไฟล์ใน `scripts/*.ps1` และคง BOM ไว้ใน `scripts/pack-windows-booth.mjs`
  - ปรับ `scripts/install-from-domain.ps1` ให้เป็น pure ASCII หลัง UTF-8 BOM และให้ endpoint `GET /install.ps1` ส่ง UTF-8 BOM นำหน้าเสมอ เพื่อป้องกันบั๊ก Windows PowerShell 5.1 ที่แปลไบต์ `0x94` (เช่น `ด` / `—`) เป็นเครื่องหมายคำพูด `”` แล้วพัง `ParserError` ตอนรัน `irm https://.../install.ps1 | iex`
  - เพิ่มคู่มือ `DSLR_CAPTURE_MODE=Capture|CaptureNoAf` ใน `.env.agent.example` และ template ของ installer (แนะนำ `CaptureNoAf` สำหรับเลนส์ Fixed-Focus)
- **Cloudflare Tunnel Auto-Run & Dashboard Share (`src/bridge/cf-tunnel.mjs`, `src/bridge/index.mjs`, `src/bridge/env-store.mjs`, `src/server/routes/booth.mjs`, `scripts/windows-bootstrap.ps1`, `web/admin/`, `web/kiosk/`)**:
  - สร้าง Zero-dependency Cloudflare Tunnel manager รันอัตโนมัติพร้อมตู้ (รองรับ Windows Service, Named Tunnel ผ่าน `CF_TUNNEL_TOKEN`, และ Quick Tunnel `trycloudflare.com` สำหรับทั้ง Kiosk Web และ Remote SSH/RDP)
  - บังคับ Host allowlist + โหมดอ่านอย่างเดียวผ่าน Tunnel (Local Setup ต้องปลดล็อก `SETUP_PIN`) และส่งสถานะ `cloudflareTunnel` (sanitize เฉพาะ `https://` ที่ Central) ขึ้น Admin Dashboard (`CfTunnelBadge`) พร้อมปุ่มเปิดดูหน้าตู้ 1 คลิก และคัดลอกคำสั่ง SSH/RDP
- **Automated Tests (`tests/pricing-and-bridge.test.mjs`, `tests/cf-tunnel.test.mjs`)**:
  - เพิ่ม test ครอบคลุม Cloudflare Tunnel manager + security boundary, `GET /install.ps1` UTF-8 BOM + pure ASCII, การสแกน BOM ทุกไฟล์ `scripts/*.ps1`, และ `CaptureStudio` hybrid auto-fallback (รวมทั้งหมด 41 suites)

### 2026-12-07 — `v1.2.8` Fix digiCamControl 2.1.6.0 Duplicate `Content-Length` via Raw Loopback TCP Keep-Alive (`node:net`)
**หัวข้อ:** แก้บั๊ก `HPE_UNEXPECTED_CONTENT_LENGTH: Duplicate Content-Length` ระหว่าง `digiCamControl 2.1.6.0` (`Griffin.Networking`) กับ `llhttp` ของ Node.js 22+ ทำให้กล้อง Nikon D5000 และ Canon ใช้งาน Live View + ถ่ายภาพเต็มความละเอียดได้ 100%
- **Zero-Dependency Raw TCP Loopback Client (`src/bridge/camera-dslr.mjs`)**:
  - เปลี่ยน `requestLocalHttp()` จาก `node:http` เป็น `node:net` พร้อม Keep-Alive socket pool (สูงสุด 4 sockets, `TCP_NODELAY`, `unref()` ตอน idle และ cleanup ครบใน `destroy()`)
  - อ่าน HTTP/1.1 header แยก `\r\n\r\n` (fallback `\n\n`) และหยิบค่า `Content-Length` ตัวแรกที่ถูกต้องเมื่อ `Griffin.Networking` ส่งซ้ำ 2 บรรทัด
  - รองรับครบทั้ง `Content-Length`, `Transfer-Encoding: chunked`, และ EOF-terminated responses (จำกัดสูงสุด 32 MB) พร้อม retry อัตโนมัติ 1 ครั้งบน TCP ใหม่หาก idle Keep-Alive socket ถูกฝั่งเซิร์ฟเวอร์ปิดก่อน
- **Regression Tests (`tests/dslr-liveview.test.mjs`)**:
  - เพิ่ม `node:net` raw TCP mock server จำลอง header ซ้ำของ `digiCamControl 2.1.6.0` (`Content-Length: 8` ซ้ำ 2 บรรทัด, `2192699`), `Transfer-Encoding: chunked`, Keep-Alive reuse และ stale-socket retry
- **Verified**: `npm run check` ผ่าน 100% บน Node `v22.23.1` (`eslint`, `prettier`, `tsc`, **36/36** tests, Admin + Kiosk Vite builds)

### 2026-12-07 — `v1.2.7` Instant OTA with Live `%` Progress + Stuck-Session Auto-Heal (`booth_session_already_active` Fix)
**หัวข้อ:** แก้ปัญหาเซสชั่นค้างยกเลิกไม่ได้บน Kiosk + ยกเครื่อง OTA ให้เริ่มอัปเดตทันทีพร้อมแถบ `%` ความคืบหน้าและรายงานสาเหตุแบบเรียลไทม์
- **Stuck-Session Auto-Heal & 1-Tap Reset (`src/bridge/index.mjs`, `web/kiosk/src/App.tsx`)**:
  - เพิ่ม `reconcileOrClearActiveOrder()` และ `POST /api/session/clear` บน Bridge — เมื่อสร้าง PromptPay QR ใหม่ (`POST /api/orders`) หากมีออเดอร์ `pending` เก่าค้างอยู่ Bridge จะตรวจและยกเลิกกับเซิร์ฟเวอร์กลางให้อย่างปลอดภัยอัตโนมัติ (ยังคงปกป้องออเดอร์ `paid`) ไม่ติด `409 booth_session_already_active` ค้าง 15 นาทีอีกต่อไป
  - ปุ่ม **เปลี่ยนกรอบรูป / ยกเลิก** และ **← หน้าหลัก** จะเรียก `POST /api/session/clear` ปลดล็อก Bridge เสมอ และแปลงข้อความ error เป็นภาษาไทยทั้งหมดพร้อมปุ่ม **เคลียร์เซสชั่นค้างและสร้าง QR ใหม่**
- **Instant OTA + Real-Time `%` Progress & Diagnostics (`src/server/db.mjs`, `routes/releases.mjs`, `routes/booth.mjs`, `routes/admin.mjs`, `scripts/windows-bootstrap.ps1`, `web/admin/src/components/ReleasesTab.tsx`)**:
  - **SQLite Migration v7 (`PRAGMA user_version = 7`)**: เพิ่ม `booths.ota_progress` (`0–100`) และ `booths.ota_message`
  - ลดรอบ Heartbeat บน Bridge จาก `25 วิ` → **`8 วิ`**, เคลียร์ ghost `activeOrderId` ก่อนเช็ก OTA, รายงาน `10%` ทันทีเมื่อเริ่ม PowerShell และรายงานสาเหตุภาษาไทยทันทีหากติดเงื่อนไขใด
  - อัปเกรด `scripts/windows-bootstrap.ps1` ให้ดาวน์โหลด ZIP แบบ `.NET HttpWebRequest` streaming พร้อมยิง `%` ละเอียด (`14%–58%` ดาวน์โหลด → `62%` SHA-256 → `70%` แตกไฟล์ → `78%` สำรอง → `84%` ติดตั้ง → `90%` รีสตาร์ต 15 วิ → `100%` สำเร็จ)
  - หน้า Admin (`ReleasesTab.tsx`) เพิ่ม **Progress Bar + `%`**, **Auto-refresh ทุก 2.5 วินาที** ขณะมีตู้กำลังอัปเดต, จุดสถานะออนไลน์/ออฟไลน์, แจ้งเตือนสาเหตุทันทีถ้าตู้ค้าง และปุ่ม **`อัปเดตทันที`** คลิกเดียว
- **Verified**: `npm run check` ผ่าน 100% บน Node `v22.23.1` (`eslint`, `prettier`, `tsc`, **35/35** tests รวม regression test `POST /api/session/clear` และ `otaProgress`/`otaMessage`, Admin + Kiosk Vite builds)

### 2026-12-07 — `v1.2.6` Real-Time Nikon & Canon DSLR Live View + Full-Resolution Capture Pipeline (Windows OTA Published)
**หัวข้อ:** พัฒนาภาพสด Real-Time ไร้กระตุกผ่านสาย USB เส้นเดียวสำหรับกล้อง Nikon (รวม D5000) และ Canon โดยไม่ต้องแปลงเป็น Virtual Webcam
- **Real-Time DSLR Adapter (`src/bridge/camera-dslr.mjs`)**: ใช้ HTTP Keep-Alive + `TCP_NODELAY` ดึงเฟรม `/liveview.jpg` แบบ adaptive back-to-back พร้อมข้ามเฟรมซ้ำ (byte fingerprint), เช็กรายชื่อกล้องจริงผ่าน `/?slc=list&param1=cameras`, พัก Live View ชั่วคราวระหว่างกดชัตเตอร์ (`captureInFlight`), รอชื่อไฟล์ `lastcaptured` เปลี่ยนก่อนดาวน์โหลดภาพเต็ม (ป้องกันภาพค้างช็อตก่อนหน้า), รองรับ `DSLR_CAPTURE_MODE=CaptureNoAf` และส่ง `LiveViewWnd_Show` กลับอัตโนมัติหลังถ่าย (แก้ Nikon D5000 ตัด Live View หลังชัตเตอร์) + `LiveViewWnd_Hide` เมื่อว่าง 10 วินาที
- **Zero-Dependency Loopback Binary WebSocket + MJPEG Fallback (`src/bridge/liveview-ws.mjs`, `src/bridge/index.mjs`, `src/bridge/env-store.mjs`)**: เพิ่ม RFC 6455 Binary WebSocket ที่ `/ws/camera/liveview` พร้อม backpressure drop-oldest (`writableLength > 0`) ล็อกดีเลย์ 1 เฟรม, เพิ่ม `/api/camera/liveview.mjpg` (fallback), `/api/camera/liveview/stats`, `/api/camera/liveview/stop` และไม่เพิ่ม npm dependency ใหม่ใน `src/bridge/package.json`
- **Kiosk GPU Canvas Renderer (`web/kiosk/src/components/DslrLiveViewCanvas.tsx`, `CaptureStudio.tsx`, `LocalSetupModal.tsx`)**: ถอดรหัส JPEG นอก main thread ด้วย `createImageBitmap` + 60Hz `requestAnimationFrame` `<canvas>` ค้างเฟรมล่าสุดตอนชัตเตอร์ไม่กระพริบจอดำ และเพิ่มตัวเลือก `DSLR_CAPTURE_MODE` + ปุ่มดูภาพสดทดสอบ DSLR พร้อมมิเตอร์ FPS / decode ms ในหน้าตั้งค่าตู้
- **Diagnostics & Windows Auto-Launch (`src/bridge/diagnostics.mjs`, `scripts/windows-bootstrap.ps1`, `docs/kiosk-and-hardware.md`)**: ไม่แจ้งเตือน Teams/Zoom ในโหมด `dslr`, แยกสถานะ `dslr_no_camera_attached` vs `dslr_bridge_unreachable`, เพิ่มคำแนะนำเฉพาะ Nikon D5000/Canon และให้ `windows-bootstrap.ps1` เปิด `digiCamControl` Webserver พอร์ต 5513 แบบ `/minimized` อัตโนมัติ
- **Verified**: `npm run check` ผ่าน 100% บน Node `v22.23.1` (`eslint`, `prettier`, `tsc`, **35/35** tests รวม `tests/dslr-liveview.test.mjs`, Admin + Kiosk Vite builds)

### 2026-12-07 — `v1.2.5` Central Fleet OTA Push, Rollback, Live Progress, Emergency Payment-Pause & Windows PowerShell BOM Fix (Deployed on VPS + Windows OTA Published)
**หัวข้อ:** ระบบสั่งอัปเดตและ Rollback จากส่วนกลางทั้งระบบ + แก้บั๊ก Windows Auto-Updater + ปุ่มพักรับชำระเงินฉุกเฉิน
- **Database & Emergency Enforcement (`src/server/db.mjs`, `src/server/routes/booth.mjs`, `src/server/alerts.mjs`)**:
  - **SQLite Migration v6 (`PRAGMA user_version = 6`)**: เพิ่มคอลัมน์ `target_release_emergency`, `ota_status` (CHECK constraint 8 สถานะ), `ota_error`, `ota_updated_at` บนตาราง `booths` พร้อม helpers `getEmergencyMaintenance`, `saveEmergencyMaintenance`, `resolveBoothMaintenance`
  - **Server-Side Payment Pause Guard**: `POST /api/booths/:boothId/orders` คืน `503 { error: 'payments_paused', message }` ก่อนหักคูปอง/เรียก Stripe เมื่อเปิดพักรับชำระเงินระดับทั้งระบบหรือเฉพาะตู้ (รองรับโหมด `pausePaymentsOnly` ที่ยังอนุญาตคูปองฟรี 100% / บัตรคิว) และส่งสถานะ `maintenance` + `emergencyUpdate` กลับใน `POST /heartbeat`
  - เพิ่ม incident `ota_update_failed` และ `ota_rolled_back` ใน `alerts.mjs` พร้อม Auto-Recovery เมื่อตู้รายงาน `ota_update_succeeded`
- **Fleet Push, Rollback & OTA Progress APIs (`src/server/routes/releases.mjs`, `src/server/routes/admin.mjs`)**:
  - เพิ่ม `POST /api/admin/releases/fleet-push` (สั่งอัปเดตหรือ Rollback เวอร์ชันเก่าแบบกลุ่ม/ทั้งระบบ, กรองตาม channel, รองรับโหมดฉุกเฉินสำหรับ Super Admin, บังคับ Multi-tenant RBAC สำหรับ Owner)
  - เพิ่ม `GET/PUT /api/admin/emergency-maintenance` (Super Admin) และ `PUT /api/admin/booths/:id/maintenance` (รายตู้)
  - เพิ่ม `POST /api/booths/:boothId/releases/status` (`downloading`, `verifying`, `restarting`, `rolled_back`, `failed` โดยล้าง `target_release_id` อัตโนมัติเมื่อล้มเหลวเพื่อป้องกัน update loop) และอัปเกรด `POST /releases/ack` ให้รายงานผลสำเร็จและปิด incident
- **แก้บั๊ก Windows Auto-Updater วนลูปทุก 2 นาที & Safe-Idle Auto-OTA (`scripts/windows-bootstrap.ps1`, `scripts/install-from-domain.ps1`, `scripts/start-kiosk.ps1`, `scripts/pack-windows-booth.mjs`, `src/bridge/ota-runner.mjs`, `src/bridge/env-store.mjs`, `src/bridge/index.mjs`)**:
  - **แก้ต้นตอที่ทำให้ `auto_ota_triggered` วนทุก 2 นาทีแต่ไม่อัปเดตจริงบน Windows**:
    - ไฟล์ `.ps1` เดิมเป็น UTF-8 ไม่มี BOM ทำให้ Windows PowerShell 5.1 (`powershell.exe`) อ่านเป็น ANSI (CP874/CP1252) แล้วไบต์ `0x94` ในตัวอักษรไทย `ด` และเครื่องหมาย `—` (172 จุด) ถูกตีความเป็น `”` (ปิดสตริง) จนเกิด Parse Error ทันทีก่อนยิง HTTP ไปยัง `/releases/latest` — **เพิ่ม UTF-8 BOM (`0xEF 0xBB 0xBF`) ให้ `scripts/*.ps1` ทุกไฟล์ และบังคับตรวจ/เติม BOM อัตโนมัติใน `scripts/pack-windows-booth.mjs`**
    - สร้าง `src/bridge/ota-runner.mjs` แทนการ `spawn('powershell.exe', ..., { stdio: 'ignore' })` แบบเดิม: ระบุพาธ `System32\WindowsPowerShell\v1.0\powershell.exe`, บันทึก stdout/stderr ลง `logs/ota-updater.log`, ดัก `error`/`exit` พร้อมส่ง telemetry `ota/ota_updater_failed` + รายงาน `POST /releases/status` (`failed`) ขึ้น Admin ทันทีเมื่อพัง, และใช้ Exponential Backoff (`2m -> 5m -> 15m -> 30m -> 60m`) หยุดอาการวนลูปทุก 2 นาที
  - แก้บั๊กเรียก `Invoke-Start` ที่ไม่มีอยู่จริงใน `windows-bootstrap.ps1` เป็น `Invoke-StartKiosk`, ปิด Kiosk Browser **ก่อน** ปิด Bridge ใน `Invoke-StopAll` เพื่อไม่ให้ชนกับ watchdog loop, กัน `Read-Host` ใน `Ensure-Node22` เมื่อรัน `-NonInteractive`, รองรับ `$env:ENV_AGENT_PATH`, พร้อมรายงานความคืบหน้า (`Send-OtaProgress`) และสตาร์ต Kiosk กลับอัตโนมัติแม้เกิด Rollback
  - เปลี่ยนค่าเริ่มต้น `AUTO_OTA_UPDATE=true` ใน `env-store.mjs` และ `install-from-domain.ps1` (รองรับ opt-out ด้วย `false` แต่ Super Admin ยังสั่ง Emergency Push ทะลุได้เมื่อตู้ว่าง)
  - ตรวจหน้าจอจริงของ Kiosk ผ่าน `GET /api/readiness?screen=<screen>` เพื่อรับประกันว่าจะอัปเดตเฉพาะตอนตู้ว่าง (`welcome` และไม่มี `activeOrderId`)
- **Admin Dashboard & Kiosk UI (`web/shared/types.ts`, `web/admin/src/components/ReleasesTab.tsx`, `web/kiosk/src/App.tsx`, `web/kiosk/src/components/LocalSetupModal.tsx`)**:
  - เพิ่ม **ศูนย์ควบคุมฉุกเฉิน (Emergency Payment Pause Card)**, **แถบ Fleet OTA Push / Rollback ทั้งระบบ**, และตารางสถานะ OTA แบบเรียลไทม์ (`รอคิวฉุกเฉิน`, `กำลังดาวน์โหลด ZIP`, `อัปเดตสำเร็จ`, `Rollback อัตโนมัติ` พร้อมข้อความ error และปุ่มสลับเวอร์ชัน/พักตู้รายเครื่อง)
- **Tests & Browser QA**:
  - เพิ่มชุดทดสอบครบใน `tests/server.test.mjs` และ `tests/pricing-and-bridge.test.mjs` (รวม UTF-8 BOM guard สำหรับ `.ps1` และ unit tests ของ `ota-runner.mjs` ครบทุกกรณี) รวม **32 / 32 ผ่านทั้งหมด**
  - ตรวจสอบหน้า `ReleasesTab` จริงใน Headless Chrome บน Desktop (`1280×800`) และ iPhone (`390×844`): **0 console/network errors, `overflowX === false`**

### 2026-12-07 — `v1.2.4` Auto Hardware Diagnostics, Camera-Conflict Detection & Zero-PowerShell UI (Deployed on VPS + Windows OTA Published)
**หัวข้อ:** สแกนกล้อง เครื่องพิมพ์ และโปรแกรมแย่งกล้องอัตโนมัติพร้อมบันทึก Log ทุกครั้งที่เปิดเครื่อง/หลังอัปเดต OTA และแสดงผลภาษาไทยอ่านง่ายใน Admin & Kiosk (ผู้ใช้ไม่ต้องเปิด PowerShell เอง)
- **Bridge Hardware Scanner Engine (`src/bridge/diagnostics.mjs`, `src/bridge/index.mjs`)**:
  - สร้าง `createHardwareDiagnostics` + ฟังก์ชัน pure ที่ทดสอบได้ (`isVirtualPrinterName`, `identifyCameraConflictProcesses`, `analyzeHardwareSnapshot`) ไม่ใช้ native C++ addon
  - สแกนกล้อง **Webcam**, **DSLR / USB Imaging Devices** (แยกชัดเจนกรณีเสียบ Canon/Nikon USB แต่ยังไม่มี EOS Webcam Utility), **Browser Chrome Cameras**, **เครื่องพิมพ์จริง vs เครื่องพิมพ์จำลอง/PDF**, และ **โปรแกรมที่กำลังเปิดแย่งพอร์ตกล้อง** (`EOSUtility`, `digiCamControl`/`CameraControl` ตาม `cameraMode`, `OBS`, `Zoom`, `Teams`, `WindowsCamera`, `ImagingEdge`, `Lightroom`, `CaptureOne` ฯลฯ)
  - บันทึก Log อัตโนมัติ (`system/hardware_scan`) ลงไฟล์ JSONL หน้าเครื่อง + ซิงก์ขึ้นเซิร์ฟเวอร์กลางทุกครั้งที่: **เปิดเครื่อง / หลังอัปเดต OTA**, **ทุก 15 นาทีเมื่ออุปกรณ์เปลี่ยนแปลง**, **ทันทีเมื่อเกิด Error กล้อง (`camera_lost`/`dslr_capture_failed`)**, และเมื่อกดสแกนเอง (`POST /api/local/diagnostics/scan`)
  - แนบ `hardwareInventory` ไปกับ `POST /api/booths/:boothId/heartbeat` อัตโนมัติ และแจ้งเหตุ `camera_in_use_conflict` / auto-resolve `camera_recovered`
- **Central Alerts & Heartbeat Persistence (`src/server/alerts.mjs`, `src/server/routes/booth.mjs`)**:
  - เพิ่ม incident `camera_in_use_conflict` และ `dslr_usb_only_in_webrtc_mode` พร้อม auto-recovery ใน `RECOVERY_MAP.camera_recovered`
  - sanitize และเก็บ `hardwareInventory` ใน `booths.status_json` ผ่าน `POST /heartbeat` (ไม่ต้องทำ DB migration ใหม่ และคงสิทธิ์ Multi-tenant RBAC เต็มรูปแบบ)
- **Zero-PowerShell UI (`web/shared/types.ts`, `web/kiosk/src/components/LocalSetupModal.tsx`, `web/admin/src/components/AlertsLogsTab.tsx`)**:
  - **หน้าตู้ Kiosk (Local Setup Modal → ข้อ 4)**: เพิ่มปุ่ม 1-Click **"สแกนกล้อง & เครื่องพิมพ์ทั้งหมด"** (สแกนทั้งระดับ Windows/macOS และกล้องใน Chrome `enumerateDevices()`) แสดงการ์ดสรุป 4 ตัวเลข + กล่องวินิจฉัยภาษาไทยพร้อม `วิธีแก้` ทีละข้อ + รายชื่อกล้อง/เครื่องพิมพ์/โปรแกรมแย่งกล้อง
  - **หน้า Admin Dashboard (แจ้งเตือน & Log → แท็บ "ฮาร์ดแวร์ & กล้อง")**: ดูจำนวนและรายชื่อกล้อง/เครื่องพิมพ์จริง/โปรแกรมแย่งกล้อง/เวอร์ชัน Bridge และคำแนะนำวิธีแก้ของทุกตู้แบบเรียลไทม์ พร้อมแสดงรายละเอียดอุปกรณ์ของ `hardware_scan` ในตารางประวัติ Log ย้อนหลัง
- **Tests & Browser Verification**:
  - เพิ่มชุดทดสอบ 2 suites ใน `tests/telemetry-alerts.test.mjs` (unit tests สำหรับ virtual printers, conflict processes โหมด `webrtc` vs `dslr`, ทุกกรณี diagnosis + integration tests สำหรับ `POST /heartbeat`, Multi-tenant RBAC isolation, และ `camera_in_use_conflict` auto-recovery) รวม **29/29 ผ่านทั้งหมด**
  - ตรวจสอบจริงใน Headless Chrome ทั้ง Desktop (`1280×800`) และ iPhone (`390×844`) สำหรับทั้ง Admin Dashboard (`ฮาร์ดแวร์ & กล้อง` + `ประวัติ Log`) และ Kiosk Local Setup Modal: **0 console errors, 0 network errors, `overflowX === false`**

### 2026-12-06 — PromptPay Ultra-Fast QR & Instant Payment Verification (Included in `v1.2.4`)
**หัวข้อ:** เร่งความเร็วการสร้าง PromptPay QR และปลดล็อกหลังสแกนจ่ายจาก > 2 นาที เหลือ ~1–3 วินาที พร้อมแก้บั๊กค้างล็อกเครื่องหลังจบเซสชัน
- **Stripe Keep-Alive + Fast Failover (`src/server/index.mjs`)**:
  - ตั้งค่า `https.Agent({ keepAlive: true, family: 4 })`, `timeout: 12_000`, `maxNetworkRetries: 1` (แทนค่า default 80s ที่อาจค้าง 2–4 นาทีเมื่อแพ็กเก็ตตก) และ `stripeHttpAgent.destroy()` ตอน graceful shutdown
- **Zero-CDN Instant PromptPay QR + Server-Side Stripe Reconciliation (`src/server/routes/booth.mjs`)**:
  - สร้าง `data:image/png;base64,...` ฝั่งเซิร์ฟเวอร์ทันทีจาก `qr.data` (~3ms) ส่งใน `qr.imageUrlPng` ทำให้หน้าตู้ (รวมถึงตู้ Windows เดิม) แสดง QR ทันที 0ms โดยไม่ต้องโหลด PNG ข้ามเน็ตจาก `payments.stripe.com`
  - เพิ่ม `syncPendingPromptPayOrder` แบบ throttled + deduplicated บน `GET /api/booths/:boothId/orders/:orderId` ตรวจสอบสถานะจาก Stripe โดยตรงฝั่งเซิร์ฟเวอร์ทุก ~2 วินาที (หรือกดเช็กทันที `?sync=1`) พร้อมตรวจความถูกต้องของ `amount`, `currency`, `order_id`, `booth_id` และคืนสิทธิ์คูปองเมื่อ PI ถูกยกเลิก (และยังคงรองรับ Stripe Webhook แบบ idempotent 100%)
- **แก้บั๊ก Kiosk ล็อกเครื่อง & Polling (`web/kiosk/src/App.tsx`, `src/bridge/index.mjs`)**:
  - แก้ `startCaptureForOrder` ให้อัปเดต `activeOrder.paymentStatus = 'paid'` ทันที ป้องกันการยิง `DELETE /orders/:id` (`409`) และล็อก `activeOrderId` บน Bridge ค้าง 15 นาที
  - แก้ `DELETE /api/orders/:orderId` ใน Bridge ให้ปลดล็อก `activeOrderId` เมื่อเซิร์ฟเวอร์ตอบ `404`/`409` และส่งต่อ `?sync=1`
  - เปลี่ยน Polling เป็น sequential `setTimeout(1200ms)`, เพิ่มปุ่ม **"โอนแล้ว? ตรวจสอบทันที"**, และแก้แถบเวลานับถอยหลัง QR ให้ตรง 10 นาที (`600s`)
- **Tests ที่เพิ่ม**: เพิ่มชุดทดสอบ PromptPay inline QR, server-side Stripe reconciliation, throttling, tamper guard, late idempotent webhook และการคืนสิทธิ์คูปองใน `tests/server.test.mjs` รวม **27/27 ผ่านทั้งหมด**

### 2026-12-06 — dslrBooth × Gen Z Customizable Kiosk UI & 2-Column Split Layout (Deployed on VPS)
**หัวข้อ:** ยกเครื่อง Kiosk UI สไตล์ dslrBooth สำหรับ Gen Z พร้อมตัวปรับแต่ง 1-Click Preset & Live Preview ใน Admin
- **Shared Theme Engine (`web/shared/kioskThemes.ts`, `src/server/defaults.mjs`, `web/shared/types.ts`)**:
  - เพิ่ม `kioskUi` config (`themePreset`, `layoutOrientation`, `buttonStyle`, `fontStyle`, `overlayOpacity`, `touchAnywhereToStart`, `showWelcomeShowcase`, `showWelcomeText`, `showPriceBadge`, `soundEnabled`, `dateStampDefault`) รองรับสืบทอด Global → Booth Override
  - เพิ่ม 4 ธีมสำเร็จรูป Gen Z: **`korean-cream`** (Korean Minimal / Haru Film — ค่าเริ่มต้น), **`pastel-brutal`** (Gen Z Pastel Pop), **`y2k-chrome`** (Y2K Cyber Flash), **`editorial-noir`** (Editorial Noir) พร้อมคำนวณสีตัวอักษรปุ่มอัตโนมัติ (`getContrastTextColor`)
- **Unified 2-Column Split Kiosk Layout + Orientation Switch (`web/kiosk/src/App.tsx`, `styles.css`, `CaptureStudio.tsx`, `filters.ts`, `composer.ts`, `sound.ts`)**:
  - จัดวางครบทั้ง **7 หน้าลูกค้าเป็นคอลัมน์คู่ ซ้าย–ขวาเต็มความสูง (2-Column Split)** เป็นค่าเริ่มต้น (`layoutOrientation: 'landscape'`) เหมาะกับจอแนวนอน: Welcome (ข้อความ/CTA | 4-Cut Showcase), Tutorial (บทนำ/CTA | 3 ขั้นตอน), Select Frame (หมวดหมู่ & กรอบ | Hero Preview & ชำระเงิน), Payment (PromptPay QR / คูปอง / บัตรคิว | Order Summary), Capture Studio (Viewfinder | แถบสถานะ & Shot Rail), Review (พรีวิวเต็ม | Retake & ฟิลเตอร์), Result (รูปกรอบ | QR ดาวน์โหลด & อีเมล)
  - พร้อมตัวเลือก **`layoutOrientation`** ใน Admin เพื่อสลับเป็น **`portrait`** (แนวตั้งบน–ล่างสำหรับจอ 9:16) หรือ **`auto`** (สลับตาม `@media (orientation: portrait)` อัตโนมัติ) ได้ต่อเครื่องหรือทั้งระบบ
- **Admin Customizer (`web/admin/src/components/BoothsBrandingTab.tsx`, `styles.css`)**:
  - เพิ่ม **Live Mini Kiosk Preview** แบบเรียลไทม์ (สลับกรอบพรีวิวแนวตั้ง/แนวนอนตาม `layoutOrientation`) + การ์ดเลือก 4 ธีมใน 1 คลิก + ตัวเลือกจัดวางแนวตั้ง/แนวนอน, ทรงปุ่ม, ฟอนต์, แถบเลื่อนความเข้มพื้นหลัง และสวิตช์ dslrBooth ทั้งหมด
- **Tests ที่เพิ่ม**: เพิ่มชุดทดสอบ `kioskUi` (`themePreset`, `layoutOrientation`, `buttonStyle`, `fontStyle`, toggles) ทั้งค่าเริ่มต้น, global update, per-booth override และ bootstrap delivery ใน `tests/server.test.mjs` รวม **26/26 ผ่านทั้งหมด**

### 2026-12-06 — `v1.2.3` (Deployed on VPS + Windows OTA Published)
**หัวข้อ:** P0 Operations Hardening — ฝัง `BUILD_COMMIT` ใน `/health`, ตรวจยืนยัน Nginx/Cloudflare Brotli & Caching, เตรียม Windows OTA `v1.2.3` และกฎการทำงาน Dev & AI
- **ฝัง `BUILD_COMMIT` ใน `/health`**:
  - เพิ่มฟังก์ชัน `resolveServerBuildInfo()` ใน `src/server/routes/public.mjs` รองรับ `BUILD_COMMIT` / `GIT_COMMIT` env, ไฟล์ `.build-commit`, `version.json`, และ `package.json` พร้อม sanitize ป้องกันค่าผิดรูปแบบ
  - เพิ่ม `ARG BUILD_COMMIT=""` + `ENV BUILD_COMMIT` ใน `Dockerfile` และส่ง `args.BUILD_COMMIT` ใน `compose.yaml` + อัปเดตคำสั่ง Deploy ใน `docs/DEPLOYMENT_AND_OPERATIONS_TH.md`
- **ตรวจเช็ก Nginx & Cloudflare บน `bsm` (`https://photobooth.betweensunandmoon.coffee/`)**:
  - ยืนยันแล้วว่า `/opt/bsm-costing/nginx/conf.d/photobooth.conf` ส่งต่อ `Accept-Encoding: br`, `Cache-Control: public, max-age=31536000, immutable`, `Cross-Origin-Opener-Policy: same-origin` และ `Strict-Transport-Security` ผ่าน Cloudflare ได้สมบูรณ์ (ไฟล์ JS แรกเหลือ **12.3 KB over the wire**)
- **เตรียม Windows Booth OTA `v1.2.3`**:
  - บัมพ์เวอร์ชันเป็น `1.2.3` ใน `package.json`, `package-lock.json`, `src/bridge/package.json` และทดสอบ `npm run pack:windows` สำเร็จ
- **กฎ Dev & AI Continuity**:
  - เพิ่ม `.cursor/rules/dev-workflow-and-docs.mdc`, เพิ่มหัวข้อ 6 ใน `AGENTS.md` และสร้าง `docs/CHANGELOG_AND_ROADMAP_TH.md`
- **Tests ที่เพิ่ม**: เพิ่มชุดทดสอบ `resolveServerBuildInfo` + `GET /health` ใน `tests/server.test.mjs` รวมเป็น **25/25 ผ่านทั้งหมด**

### 2026-12-06 — `519083b` (Live on VPS)
**หัวข้อ:** Executive Analytics Dashboard, PDPA Opt-in Security Snapshots, iPhone Hybrid UX & Web Performance Optimization
- **ฐานข้อมูล & Storage (`src/server/db.mjs`, `storage.mjs`, `cleanup.mjs`, `defaults.mjs`)**:
  - Migration v5: เพิ่ม `booths.location`, คอลัมน์ติดตามการดาวน์โหลดใน `sessions` (`portal_views`, `download_count`, `email_sent_count`, `last_downloaded_at`) และตาราง `security_snapshots` พร้อม index
  - เพิ่มการล้างภาพ `security_snapshots` อัตโนมัติเมื่อหมดอายุ TTL ใน `cleanup.mjs` และกันไม่ให้โดน orphan sweep ก่อนเวลา
- **Backend APIs (`src/server/routes/admin.mjs`, `booth.mjs`, `public.mjs`, `app.mjs`)**:
  - อัปเกรด `GET /api/admin/overview` (backward-compatible) เพิ่ม `downloads`, `funnel`, `topFrames`, `topCategories`, `dailySeries`, `hourlySeries` (24 ชม. UTC+7), อันดับเครื่องบูธพร้อม `location` และ `securitySnapshotCount`
  - เพิ่มระบบ **PDPA Opt-in Security Snapshots** (`POST /api/booths/:boothId/security-snapshots` ใช้ parser `2mb`, `GET/DELETE /api/admin/security-snapshots`) บังคับตรวจ config ฝั่งเซิร์ฟเวอร์ ปิดเป็นค่าเริ่มต้น และแยกสิทธิ์ Multi-tenant RBAC 100%
  - เพิ่ม `GET /api/admin/session-status` คืน `200` เพื่อกำจัด console error `401` ตอนเปิดหน้า Admin
  - เพิ่ม **Brotli (`br`) + Gzip** in-memory compression, `Cache-Control: public, max-age=31536000, immutable` บน `/assets/*`, `no-cache` บน `index.html`/`sw.js`, Path Traversal guard, `Cross-Origin-Opener-Policy: same-origin` และ production `Strict-Transport-Security`
- **Booth Bridge & Kiosk (`src/bridge/index.mjs`, `web/kiosk/src/App.tsx`, `web/kiosk/src/utils/securitySnapshot.ts`)**:
  - เพิ่ม loopback proxy `POST /api/security-snapshot` พร้อมตรวจ input และ timeout `8s`
  - เพิ่มแถบแจ้งเตือน PDPA หน้า Welcome เมื่อเปิดใช้งาน และถ่ายภาพความละเอียดต่ำแบบ non-blocking (ปิด camera track ทันทีใน `finally`)
- **Admin Dashboard UX & Performance (`web/admin/`)**:
  - ออกแบบ **iPhone/Desktop Hybrid UX**: iOS Bottom Tab Bar + More Drawer, Frames 3-Step Full-Screen Wizard Stepper, Booths 5 Sub-tabs + Sticky Save Bar, Vouchers/Tickets Modals, Compact Overview พร้อม Quick Date Presets & SVG Charts
  - ทำ Code-Splitting (`React.lazy` 7 แท็บรอง + `manualChunks`), Instant Boot Shell ใน `index.html`, ล็อก `min-height` แก้ CLS, เพิ่ม `htmlFor`/`id` และ `aria-label` แก้ Lighthouse Accessibility, และเพิ่ม `<meta name="description">`
- **Tests & Docs (`tests/server.test.mjs`, `tests/pricing-and-bridge.test.mjs`, `docs/`)**:
  - เพิ่มชุดทดสอบละเอียดครอบคลุม Analytics, Multi-tenant RBAC, Security Snapshots (`>256KB`, แยก toggle, global vs override, expiry cleanup), Bridge proxy, และ Static Brotli/Gzip/Cache/Security Headers/Zero-401 รวมเป็น **24/24 ผ่านทั้งหมด**
  - เพิ่มเอกสาร [`docs/ANALYTICS_MOBILE_UX_AND_PERFORMANCE_TH.md`](./ANALYTICS_MOBILE_UX_AND_PERFORMANCE_TH.md) และอัปเดต [`docs/DEPLOYMENT_AND_OPERATIONS_TH.md`](./DEPLOYMENT_AND_OPERATIONS_TH.md)

### ประวัติเวอร์ชันก่อนหน้า (สรุปย่อจาก Git Log)
- **`15e58ed` (v1.2.2)**: DNP 2×6×2 shared `photoIndex` slots, Full-screen/Zoom Slot Editor, Fast Saves & Mobile PWA meta
- **`4107253` (v1.2.1)**: Pro Visual Slot Editor และแก้ปัญหา UX overlap ฝั่ง Admin/Kiosk
- **`007afc4` (v1.2.0)**: Hardware Diagnostics, Field Telemetry Logs, UX Funnel และ LINE + iOS Web Push Alerts
- **`0dd780c` (v1.1.0)**: Local Booth `.env.agent` Setup UI, Hardware Tester และ Idle Auto-OTA
- **`1adbf8e`**: Storage Quota Guard (FIFO), Orphan Sweeper, Manual Purge และ WAL-safe Online SQLite Backups

---

## 3. แผนพัฒนาในอนาคต (Future Roadmap)

### หนี้สถาปัตย์ (park หลังกล้อง)
- รายการเต็ม + ลำดับทำ: [`docs/ARCHITECTURAL_DEBT_TH.md`](./ARCHITECTURAL_DEBT_TH.md)
- **ทำหลัง:** Phase A smoke + Phase B soak/capture harden (หรือ park ชัดว่า digiCam เป็น SSOT)
- **อย่าทำก่อนกล้อง:** Beam refund parity ใหญ่, dual-journey refactor, hard-cut digiCam, architecture diagram rewrite (ยกเว้น docs เล็กน้อย)

### ระยะเร่งด่วน (P0 — Next Up)
- [x] **ตรวจเช็ก Nginx & Cloudflare Caching/Brotli บน `bsm`**: ตรวจสอบ `/opt/bsm-costing/nginx/conf.d/photobooth.conf` และยิงตรวจโดเมนจริงแล้ว — ส่ง `content-encoding: br` (`12.3 KB` สำหรับ `index-*.js`), `cache-control: public, max-age=31536000, immutable`, `COOP: same-origin` และ `HSTS` ครบถ้วน
- [x] **Embed Git Commit SHA ใน `/health`**: เพิ่ม `resolveServerBuildInfo()` + `Dockerfile` `ARG BUILD_COMMIT` + `compose.yaml` + Automated Tests (พร้อมทำงานทันทีเมื่อ Deploy รอบถัดไป)
- [x] **Commit, Push, Deploy `v1.2.3` + Publish Windows Booth OTA (`npm run release:publish`)**: Deploy ขึ้น VPS (`Host bsm`) พร้อม `BUILD_COMMIT` และเผยแพร่ Windows Booth OTA `v1.2.3` (`stable`) เรียบร้อยแล้ว
- [x] **OpenSSH Single Healer + SCM 7009 hardening (`v1.2.26`)**: `openssh-heal.ps1` SSOT, CaptureDiag (SCM+probe), loopback `managed_fallback`, observability + One-Click fail-closed (บน origin; OTA `columboo` กำลัง apply)
- [ ] **Close `columboo` evidence gate after OTA `v1.2.26`**: ต้องได้ `Running+Port22` หรือ `sshdMode=managed_fallback` + Admin `[WARN]` + `last-sshd-heal.json` (ถ้าได้แค่ fallback → เปิด incident Antivirus/SCM แยก)
- [x] **`mergeBoothStatus` SSOT + split `tunnelError`/`sshdError` + heal snapshot (`v1.2.27` local)**: deep-merge `status_json`, preserve Doctor/inventory/errors
- [x] **Bridge upload queue durability (`v1.2.28` local)**: no 401 drop, backoff, DLQ, content-addressed payloads
- [x] **Windows module hygiene (`v1.2.29` local)**: heal-only diagnostics path, ProvisionAll fallback ≠ success, `openssh-policy.ps1`, real `vendor/OpenSSH/OpenSSH-Win64.zip`

### ระยะสั้น (P1 — 1–2 สัปดาห์)
- [ ] **Scheduled Automated Reports (LINE / Email Daily & Weekly Digest)**: สรุปยอดขาย, อันดับกรอบขายดี, อัตราปิดการขาย และสถานะกระดาษปริ้นเตอร์ส่งเข้า LINE/อีเมลเจ้าของตู้ทุกคืนเวลา 23:00 น. (UTC+7)
- [ ] **Frame Template Marketplace / Clone & Bulk Assign**: ปุ่ม Duplicate กรอบรูปข้ามหมวดหมู่ และกำหนดกรอบรูปให้หลายเครื่องบูธพร้อมกันในคลิกเดียว
- [x] **Kiosk Bundle Code-Splitting (`TicketQrScanner` / `LocalSetupModal` lazy)**: ทำแล้วใน `v1.2.29` local — วัดขนาด chunk หลัง build/deploy
- [x] **Automated Browser E2E Regression Script (`tests/ui-smoke.mjs`)**: Playwright smoke Admin+Kiosk Desktop + iPhone `390×844` (0 actionable console/network errors, no overflowX) — `npm run test:ui-smoke` หลัง build
- [x] **UI Architecture Debt U1–U3 (`v1.2.31`–`v1.2.32`)**: Admin SSOT tunnel/sshd/heal + booth config delta + online 90s; Kiosk poll/timer durability + lazy CaptureStudio; modular Frames/Booths/Kiosk screens
- [x] **Owner-scope SSOT middleware (`owner-scope.mjs`)**: รวม helper RBAC แทน copy-paste ใน Admin routes
- [x] **B2B `lobfon` theme preset + Figma token sync**: preset + hex/type/button specimens จาก Brand page
- [x] **Lobfon Figma-parity Kiosk journey (`02 — Customer Kiosk`)**: shell + 01–10 screens เมื่อ `themePreset: lobfon`
- [x] **Lobfon Figma layout rebuild (pixel-closer)**: chrome stepper + `.lf-*-v2` screens ตาม mock 01–10 (`v1.2.34`)
- [x] **Hide digiCamControl Live View Win32 window during capture**: OS hide after `LiveViewWnd_Show` without stopping `/liveview.jpg` (`v1.2.34`)
- [x] **LobFon DSLR Live View UX field bugs**: burst cloak watcher + off-screen/TOOLWINDOW, full-bleed dark stage canvas, gate countdown on first frame + freeze/flash/preview (`v1.2.37`)
- [x] **Capture loading UX (flash forwards + saving/finishing spinner + review strip spinner)**: ไม่ให้จอขาวค้างระหว่าง `grabSingleFrame` (local, รอ OTA)
- [x] **Beam Checkout QR PromptPay + Admin API key form (global stripe|beam)**: Charges `QR_PROMPT_PAY` + `/webhooks/beam` + migration v10 — Live `v1.2.39` (`5fddfdf`) + OTA `e741aa8d-…`
- [x] **Headless `pb-camera-daemon` (Devices.dll) + digiCam `:5513` auto fallback**: zero WPF windows for Nikon/Canon; `S-SDKD5000` reference-only (`v1.2.38` local)
- [x] **Native camera A→D scaffold (gated)**: `PB_CAMERA_BACKEND` + policy gates + Phase A smoke script; digiCam fallback default ON — LV port / hard-cut ยังไม่เปิด
- [ ] **Phase A field smoke**: รัน `smoke-nikon-maid-phase-a.ps1` + Type0003 sample LV/capture บน Windows+D5000 จริง (หรือ field-soak kit)
- [x] **Phase B MAID LV code in daemon**: `MaidCameraSession` + `PbMaidCore` (OTA `v1.2.42+`) — ยัง gated จน field soak
- [x] **Phase A/B field soak kit (code)**: `smoke-nikon-maid-field-soak.ps1` + pack maid-core/smokes — ค้างรัน `-Build -Live` บนฮาร์ดแวร์
- [ ] **Phase B field soak (hardware)**: บนบูธ `field-soak.ps1 -Build -StartDaemon -Live` แล้วค่อย `PB_CAMERA_MAID_RUNTIME=1` (fallback ยัง ON)
- [x] **Phase B capture harden (code)**: full MAID item/DRAM JPEG acquire + preview fallback ใน `pb_maid_api.cpp` (field soak ยังค้าง)
- [x] **Diagnostics SSOT (code)**: scorecard/Doctor/heartbeat/Admin+Local Setup แสดง `dslrProvider` headless :5514 vs digiCam :5513 (ไม่ hard-cut)
- [x] **Local Setup DSLR exposure apply-on-boot (`v1.2.49`)**: `applyConfiguredCameraSettingsBestEffort` ~4.5s หลัง Bridge listen
- [x] **Exposure apply retry + provider-switch + session preflight (`v1.2.50`)**: scheduler + `onProviderChange` + `ensureSessionApply` + Local Setup `lastApply`/drift
- [ ] **Phase C Nikon digiCam cut**: หลัง soak + `PB_CAMERA_MAID_RUNTIME=1` + hard-cut flags เฉพาะตู้ Nikon
- [ ] **Phase D Canon EDSDK + cut**: licensed EDSDK + soak แล้วค่อยตัด digiCam ฝั่ง Canon
- [x] **Admin lobfon brand skin (1a)**: สี/ฟอนต์/topbar/tabs/ปุ่ม — ไม่ redesign โครงสร้างแท็บ
- [x] **BETWEEN TAKES cafe theme + 2x6 film strip (`v1.2.43`)**: skin บน Gen Z flow + overlay/preset 3 ช่อง + OTA/Central
- [x] **OTA Unstick + Always-On SSH (`v1.2.35`)**: TEMP updater, ota-lock, no mid-OTA RemoteSSH restart, 30s command poll, 10m stale lock recovery — live + OTA published
- [x] **Dashboard separate Update + SSH one-liners (`v1.2.36` local)**: `/update.ps1` + `/ssh.ps1` + Admin copy boxes
- [ ] **Optional: deeper Admin layout parity with Figma `03 — Admin & Prototype`** (เกิน skin 1a)

### ระยะกลาง (P2 — 1–2 เดือน)
- [ ] **Owner Payout & Revenue Share Settlement**: ระบบคำนวณส่วนแบ่งรายได้ (GP / ค่าเช่าพื้นที่รายสาขา) และ Export ใบสรุปยอดประจำเดือน (PDF/CSV) สำหรับพาร์ตเนอร์เจ้าของสถานที่
- [ ] **Custom Stickers / Props & AI Background Removal (Optional)**: โหมดติดสติกเกอร์บนหน้า Review ของ Kiosk และการตั้งค่าสติกเกอร์จาก Admin Dashboard
- [ ] **Multi-Booth Live Fleet Monitor**: หน้าจอแสดงสถานะตู้ทั้งหมดแบบเรียลไทม์ (กระดาษคงเหลือ, แรงดันเน็ต, อุณหภูมิ/พื้นที่ดิสก์, คิวอัปโหลดค้าง, ออเดอร์ล่าสุด) พร้อมสั่งรีสตาร์ต Kiosk / ล้างคิวพิมพ์จากระยะไกล
- [ ] **Stripe PromptPay Settlement Reconciliation**: เทียบยอดอัตโนมัติระหว่างตาราง `orders` ใน SQLite กับ Stripe Balance Transactions เพื่อแจ้งเตือนความคลาดเคลื่อนทันที

### ระยะยาว (P3 — Scaling & SaaS)
- [x] **Off-site encrypted backup design documented**: ขั้นตอน age/gpg + rclone/R2 + restore drill ใน `docs/DEPLOYMENT_AND_OPERATIONS_TH.md` (ยังไม่ automate cron)
- [ ] **Automated Off-Site Encrypted Backups (implement)**: ซิงก์ WAL-safe SQLite Backup ขึ้น Cloudflare R2 / S3 อัตโนมัติทุกวันพร้อม restore drill จริง
- [ ] **Custom White-Label Portal ต่อเจ้าของตู้ (Multi-Domain)**: รองรับ Custom Domain ทั้งหน้า Admin และหน้า Download Portal (`/d/:token`) แยกรายแบรนด์ของลูกค้า B2B
- [x] **Admin audit log foundation (`admin_audit_log` v9)**: privileged booth create/update/rotate-token/remote-command + `GET /api/admin/audit-log` (ขยายให้ครบ voucher/refund ภายหลัง)
- [ ] **Low-Cost Booth Hardware Tiers (Research Track — Not Implemented Yet)** — รายละเอียดและ checklist ด้านล่าง; ดูเพิ่มใน `docs/kiosk-and-hardware.md` → Future Platform Notes

#### Low-Cost Booth Hardware Tiers (Research Track — Not Implemented Yet)

โปรแกรมวิจัยระยะยาวเท่านั้น — **ไม่แย่ง P0/P1** (columboo evidence, LINE digest, marketplace ฯลฯ) และ **ยังไม่พอร์ต Bridge / ไม่เขียน adapter จริง**

**Tier A — Production standard วันนี้ (zero rewrite / ROI สูงสุด)**
- **A1 — Compact Windows Mini PC + จอทัชพกพา (แนะนำตู้ 24/7)**: Mini PC มือสอง (เช่น HP ProDesk / Dell OptiPlex / Intel N100) + จอทัชพกพา 11–14" (USB-C/HDMI) ติดขาตั้ง/ตู้ — หน้าตาคล้ายแท็บเล็ต แต่ **ไม่มีแบตเตอรี่บวม** เมื่อชาร์จตลอดวัน, รองรับ DSLR (`digiCamControl`), silent dye-sub (`DNP DS-RX1` / HiTi / Epson), และ Windows Bridge / OTA / OpenSSH ของปัจจุบัน **100%**
- **A2 — Windows Tablet มือสอง (เช่น Surface Go / Surface Pro)**: เหมาะงานอีเวนต์/พกพา ใช้กับ USB-C Hub มีไฟเลี้ยง — รัน Bridge/Kiosk/digiCamControl สแต็กเดิมโดยไม่แก้โค้ด

**Tier B — Primary future low-cost OS (ถ้าขยายนอก Windows ทีหลัง)**
- **Linux Mini PC / Raspberry Pi 5 (`libgphoto2` + `CUPS`)**: ทางเลือกหลักของ non-Windows เพราะ Node.js 22, Chromium `--kiosk`, OpenSSH, `cloudflared` รัน native (~reuse Bridge/Kiosk สูง), ไม่มีค่าลิขสิทธิ์ Windows / ปัญหา Windows Update / OpenSSH Event 7009, ไม่มีแบตบวม, DSLR live-view+capture ผ่าน `libgphoto2`, พิมพ์ silent ผ่าน `CUPS`/`Gutenprint` (path `lp` มี stub ใน `src/bridge/printer.mjs` แล้วบางส่วน)

**Non-goals / ความเสี่ยง (ไม่แนะนำพอร์ตใกล้ ๆ นี้)**
- **Android tablet แบบ standalone Bridge**: ไม่แนะนำใน P1–P3 ใกล้ ๆ เพราะแบตบวมตอนชาร์จ 24/7, Doze/ฆ่าโปรเซสพื้นหลัง, ต้นทุนดูแลสองแพลตฟอร์มสูง, silent dye-sub อ่อน — ถ้าใช้ในอนาคตให้เป็น **Thin-Client** (แท็บเล็ตเป็นแค่ UI ผ่าน LAN ไป Local Hub Mini PC/Pi ที่ถือ `BOOTH_TOKEN` + Bridge + ปริ้นเตอร์)
- **ESP32**: **accessory-only** เท่านั้น (ปุ่มชัตเตอร์, LED, coin/relay/GPIO ผ่าน UART/USB เข้าโฮสต์ Bridge) — **ห้าม** แทน Booth PC/Bridge

**Research checklist (spike — ไม่ใช่ ship)**
- [ ] Spike Bridge + Chromium `--kiosk` บน Linux / `linux-arm64` (Pi 5)
- [ ] Spike `gphoto2` / `libgphoto2` live-view + capture ให้เทียบสัญญา digiCamControl ที่ Bridge ใช้วันนี้ (loopback-only)
- [ ] Spike `CUPS` / `lp` silent print + ตารางความเข้ากันได้ของ dye-sub/inkjet เป้าหมาย
- [ ] Benchmark latency / USB bandwidth / RAM บน Pi 5 สำหรับ composite + GIF
- [ ] ร่าง OTA + remote-ops แบบ Linux (ไม่ reuse `windows-bootstrap.ps1`)

---

## 4. เทมเพลตสำหรับ Dev / AI เมื่อบันทึกการแก้ไขรอบถัดไป

```markdown
### YYYY-MM-DD — `<commit-sha>` (Local / Deployed)
**หัวข้อ:** <ชื่อฟีเจอร์หรือการแก้ไขสั้นๆ>
- **สิ่งที่แก้ไข:** ...
- **ไฟล์หลักที่เปลี่ยน:** `...`
- **Database Migration:** ไม่มี / `PRAGMA user_version = N`
- **Tests ที่เพิ่ม/อัปเดต:** `tests/...` (จำนวนทดสอบทั้งหมด X/X ผ่าน)
- **การตรวจสอบ:** `npm run check` ผ่าน, ตรวจหน้าจอ Desktop + iPhone แล้ว
```
