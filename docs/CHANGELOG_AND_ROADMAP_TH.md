# สถานะระบบปัจจุบัน, ประวัติการแก้ไข และแผนพัฒนาในอนาคต (`photobooth-payments`)

> **ข้อบังคับสำหรับ Dev และ AI ทุกคน (ดูรายละเอียดเต็มใน `.cursor/rules/dev-workflow-and-docs.mdc` และ `AGENTS.md`)**
> 1. **ต้อง `git pull` จาก `origin main` ก่อนเริ่มแก้ไขทุกครั้ง**
> 2. **ต้องเขียน Automated Test (`tests/*.test.mjs`) ครอบคลุมทุกฟังก์ชัน/API/ฟีเจอร์ที่เพิ่มหรือแก้ไข และรัน `npm run format && npm run check` ให้ผ่าน 100%**
> 3. **ต้องอัปเดตไฟล์นี้ (`docs/CHANGELOG_AND_ROADMAP_TH.md`) และเอกสาร `.md` ที่เกี่ยวข้องทุกครั้งที่มีการแก้ไข**
> 4. **ห้าม `git commit` / `git push` / Deploy VPS / Publish OTA เองโดยไม่ได้รับการยืนยันจากผู้ใช้**

---

## 1. สถานะระบบปัจจุบัน (Current System Status)

อัปเดตล่าสุด: **7 ธันวาคม 2026 (UTC+7)**

| รายการ | สถานะปัจจุบัน | รายละเอียด |
|---|---|---|
| **Production URL (Central & Admin)** | 🟢 **Live & Healthy** | `https://photobooth.betweensunandmoon.coffee/` (`HTTP/2 200`, `{"ok":true,"db":"ok"}`) |
| **VPS Host & Container** | 🟢 **Running** | Host `bsm` (`2.31.148.2`), Docker container `photobooth-payments-payments-1` หลัง `bsm-costing-nginx-1` + Cloudflare Full (Strict) |
| **เวอร์ชันแอป / Git Commit บน Production** | 🟢 **`v1.2.4`** (ฝัง `BUILD_COMMIT` ใน `/health`) | Branch `main` ซิงก์ตรงกับ `origin/main` และ Deploy บน `bsm` แล้ว |
| **SQLite Schema Version** | **`PRAGMA user_version = 5`** | WAL mode, Foreign Keys ON, Migration v5 (เพิ่ม `booths.location`, `sessions` download analytics, ตาราง `security_snapshots`) |
| **Automated Test Suite** | 🟢 **29 / 29 ผ่านทั้งหมด** | `npm run check` ผ่านครบ 5 ด่าน: ESLint (0 warnings), Prettier, `tsc --noEmit`, `node:test` (29 suites), Vite build (Admin + Kiosk) |
| **Admin SPA Performance (Live Verified)** | 🟢 **Verified on Production** | ตรวจสดบน `https://photobooth.betweensunandmoon.coffee/` แล้ว: Nginx (`photobooth.conf`) + Cloudflare ส่ง `content-encoding: br` (ไฟล์แรก `index-*.js` เหลือ **12.3 KB over the wire**), `cache-control: public, max-age=31536000, immutable` บน `/assets/*`, `no-cache` บน `/`, `cross-origin-opener-policy: same-origin`, `strict-transport-security: max-age=31536000; includeSubDomains` |
| **Mobile / iPhone UX (`390×844`)** | 🟢 **Hybrid Native-feel** | iOS Bottom Tab Bar + More Sheet, 3-Step Frame Wizard Stepper, Booths Sub-tabs + Sticky Save Bar, ความยาวหน้าลดลง 58–78%, ไม่มี horizontal overflow |
| **Windows Booth OTA Release** | 🟢 **`v1.2.4` Published (`stable`)** | เผยแพร่ขึ้น Release Hub (`https://photobooth.betweensunandmoon.coffee/api/admin/releases`) พร้อม SHA-256 Checksum เรียบร้อย ตู้ Windows กด `Update-PhotoBooth.bat` หรือรับ Auto-OTA ได้ทันที |

---

## 2. ประวัติการแก้ไข (Change History / Changelog)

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

### ระยะเร่งด่วน (P0 — Next Up)
- [x] **ตรวจเช็ก Nginx & Cloudflare Caching/Brotli บน `bsm`**: ตรวจสอบ `/opt/bsm-costing/nginx/conf.d/photobooth.conf` และยิงตรวจโดเมนจริงแล้ว — ส่ง `content-encoding: br` (`12.3 KB` สำหรับ `index-*.js`), `cache-control: public, max-age=31536000, immutable`, `COOP: same-origin` และ `HSTS` ครบถ้วน
- [x] **Embed Git Commit SHA ใน `/health`**: เพิ่ม `resolveServerBuildInfo()` + `Dockerfile` `ARG BUILD_COMMIT` + `compose.yaml` + Automated Tests (พร้อมทำงานทันทีเมื่อ Deploy รอบถัดไป)
- [x] **Commit, Push, Deploy `v1.2.3` + Publish Windows Booth OTA (`npm run release:publish`)**: Deploy ขึ้น VPS (`Host bsm`) พร้อม `BUILD_COMMIT` และเผยแพร่ Windows Booth OTA `v1.2.3` (`stable`) เรียบร้อยแล้ว

### ระยะสั้น (P1 — 1–2 สัปดาห์)
- [ ] **Scheduled Automated Reports (LINE / Email Daily & Weekly Digest)**: สรุปยอดขาย, อันดับกรอบขายดี, อัตราปิดการขาย และสถานะกระดาษปริ้นเตอร์ส่งเข้า LINE/อีเมลเจ้าของตู้ทุกคืนเวลา 23:00 น. (UTC+7)
- [ ] **Frame Template Marketplace / Clone & Bulk Assign**: ปุ่ม Duplicate กรอบรูปข้ามหมวดหมู่ และกำหนดกรอบรูปให้หลายเครื่องบูธพร้อมกันในคลิกเดียว
- [ ] **Kiosk Bundle Code-Splitting & Asset Preloading**: แยก chunk ฝั่ง `web/kiosk` (เช่น `jsQR` / `TicketQrScanner` และ `LocalSetupModal` ให้โหลดแบบ lazy) เพื่อลดขนาด bundle ของหน้าตู้จาก `454 kB` ให้เปิดหน้า Welcome เร็วขึ้นบน Mini PC สเปกประหยัด
- [ ] **Automated Browser E2E Regression Script**: เพิ่มสคริปต์ Playwright ตรวจ smoke test ทั้ง Desktop & iPhone (0 console errors, no overflow, critical flows) เพื่อรันซ้ำได้ในคำสั่งเดียวก่อน release

### ระยะกลาง (P2 — 1–2 เดือน)
- [ ] **Owner Payout & Revenue Share Settlement**: ระบบคำนวณส่วนแบ่งรายได้ (GP / ค่าเช่าพื้นที่รายสาขา) และ Export ใบสรุปยอดประจำเดือน (PDF/CSV) สำหรับพาร์ตเนอร์เจ้าของสถานที่
- [ ] **Custom Stickers / Props & AI Background Removal (Optional)**: โหมดติดสติกเกอร์บนหน้า Review ของ Kiosk และการตั้งค่าสติกเกอร์จาก Admin Dashboard
- [ ] **Multi-Booth Live Fleet Monitor**: หน้าจอแสดงสถานะตู้ทั้งหมดแบบเรียลไทม์ (กระดาษคงเหลือ, แรงดันเน็ต, อุณหภูมิ/พื้นที่ดิสก์, คิวอัปโหลดค้าง, ออเดอร์ล่าสุด) พร้อมสั่งรีสตาร์ต Kiosk / ล้างคิวพิมพ์จากระยะไกล
- [ ] **Stripe PromptPay Settlement Reconciliation**: เทียบยอดอัตโนมัติระหว่างตาราง `orders` ใน SQLite กับ Stripe Balance Transactions เพื่อแจ้งเตือนความคลาดเคลื่อนทันที

### ระยะยาว (P3 — Scaling & SaaS)
- [ ] **Automated Off-Site Encrypted Backups**: ซิงก์ไฟล์ WAL-safe SQLite Backup ขึ้น Cloudflare R2 / S3 อัตโนมัติทุกวันพร้อมตรวจสอบความสมบูรณ์ (restore drill)
- [ ] **Custom White-Label Portal ต่อเจ้าของตู้ (Multi-Domain)**: รองรับ Custom Domain ทั้งหน้า Admin และหน้า Download Portal (`/d/:token`) แยกรายแบรนด์ของลูกค้า B2B
- [ ] **Audit Log ฉบับเต็ม (Immutable Admin Activity Trail)**: บันทึกประวัติการแก้ราคา, สร้างคูปอง, ลบภาพความปลอดภัย, Rotate Token และการกด Refund/Retry แยกรายผู้ใช้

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
