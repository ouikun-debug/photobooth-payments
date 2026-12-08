# คู่มือระบบวิเคราะห์ยอดขาย (Executive Analytics), ภาพความปลอดภัย PDPA, Mobile Hybrid UX และ Web Performance

เอกสารนี้อธิบายสถาปัตยกรรม โครงสร้างฐานข้อมูล API การออกแบบหน้าจอ iPhone/Desktop และการปรับจูนความเร็วเว็บ (Lighthouse & Web Vitals) ที่เพิ่มเข้ามาในแพลตฟอร์ม **Photo Booth Studio**

---

## 1. Executive Analytics Dashboard & Download Tracking

### 1.1 โครงสร้างฐานข้อมูล (SQLite Migration v5 — `src/server/db.mjs`)
- **`booths.location`**: เก็บชื่อสถานที่/จุดตั้งตู้ (เช่น `Siam Center 2F`, `Ari Cafe 1F`) สำหรับเปรียบเทียบอันดับจุดตั้งตู้ขายดี
- **คอลัมน์สถิติการดาวน์โหลดใน `sessions`**:
  - `portal_views` — เพิ่มทุกครั้งที่ลูกค้าเปิดหน้า `/d/:downloadToken` (สแกน QR)
  - `download_count` — เพิ่มเฉพาะเมื่อมีการดาวน์โหลดไฟล์จริง (`?download=1` พร้อม header `Content-Disposition: attachment`) **ไม่นับรวมการโหลดพรีวิวรูป inline**
  - `email_sent_count` — เพิ่มเมื่อมีการส่งลิงก์ดาวน์โหลดเข้าอีเมล (ทั้งจากหน้าเว็บ `/d/:token` และจากหน้าจอตู้ Kiosk)
  - `last_downloaded_at` — เวลาล่าสุดที่ลูกค้ากดดาวน์โหลด (UTC ISO-8601)
- **ตาราง `security_snapshots`**:
  - คอลัมน์: `id`, `booth_id`, `owner_id`, `trigger` (`session_start` | `payment_abandoned`), `order_id`, `frame_id`, `image_path`, `note`, `created_at`, `expires_at`
  - มี index สำหรับคิวรีตามเวลา (`booth_id, created_at DESC`), multi-tenant (`owner_id, created_at DESC`) และการลบอัตโนมัติ (`expires_at`)

### 1.2 ข้อมูลที่คำนวณใน `GET /api/admin/overview` (เวลาไทย UTC+7)
API คืนข้อมูลครบทุกมิติและยังคง backward-compatible กับโครงสร้างเดิมทั้งหมด:
- **`totals`**: ยอดขายสุทธิ (สตางค์), ออเดอร์ชำระสำเร็จ, เฉลี่ยต่อออเดอร์, แยกตามช่องทาง (`PromptPay`, `Voucher`, `Ticket`), และจำนวนรายการที่ต้องตรวจสอบ
- **`downloads`**: `total_sessions`, `scanned_sessions`, `scan_rate_pct`, `total_portal_views`, `total_downloads`, `total_emails_sent`
- **`funnel`**: จับคู่ event จาก Kiosk (`session_start`, `frame_selected`, `payment_opened`, `payment_canceled`, `payment_expired`, `idle_reset`) เพื่อคำนวณอัตราปิดการขาย (`conversion_rate_pct`) และจำนวนคนที่เดินออกก่อนจ่าย (`abandoned_count`)
- **`dailySeries` & `hourlySeries` (24 ชม. UTC+7)**: ใช้แสดงกราฟแนวโน้มรายวันและช่วงเวลาขายดี (Peak Hours)
- **`topFrames` & `topCategories`**: อันดับกรอบรูปและหมวดหมู่ขายดีเรียงตามยอดขายและจำนวนออเดอร์
- **`booths`**: อันดับเครื่องบูธ & จุดตั้งตู้ พร้อม `location`, ยอดขาย, เฉลี่ยต่อออเดอร์, Walk-in, อัตราปิดการขาย และยอดดาวน์โหลด
- **Multi-tenant RBAC**: Owner แต่ละรายจะเห็นเฉพาะข้อมูลของเครื่องบูธตัวเอง 100%

---

## 2. ภาพหน้าตู้เพื่อความปลอดภัย (PDPA Opt-in Security Snapshots)

ออกแบบโดยยึดหลัก **Privacy by Design**:
1. **ปิดเป็นค่าเริ่มต้น (`false`)** ทั้ง `snapshotOnSessionEnabled` และ `snapshotOnAbandonEnabled` (กำหนดได้ใน Global Settings หรือ Override รายตู้ในแท็บ `เครื่องบูธ → ดาวน์โหลด & PDPA`)
2. **ป้ายแจ้งเตือน PDPA หน้าตู้ Kiosk**: เมื่อเปิดใช้งานข้อใดข้อหนึ่ง หน้าจอ Welcome จะแสดงแถบแจ้งเตือน `security.noticeText` อัตโนมัติ
3. **การถ่ายภาพแบบ Non-blocking (`web/kiosk/src/utils/securitySnapshot.ts`)**:
   - จับภาพความละเอียดต่ำ (`480px`, JPEG quality `0.62`) จากกล้อง WebRTC แล้วปิด camera track ใน `finally` ทันที เพื่อไม่ชนกับหน้า Capture Studio
   - ส่งเข้า Loopback Booth Bridge `POST http://127.0.0.1:8181/api/security-snapshot` → Bridge forward พร้อม `Bearer BOOTH_TOKEN` (timeout `8s`) ไปยัง `POST /api/booths/:boothId/security-snapshots` (route-specific JSON parser `2mb`)
4. **การบังคับสิทธิ์ฝั่งเซิร์ฟเวอร์ (Server-Side Enforcement & TTL)**:
   - เซิร์ฟเวอร์ตรวจ config จริงของเครื่องบูธนั้นก่อนบันทึกเสมอ หากปิดอยู่จะตอบ `200 { ok: false, skipped: 'security_snapshot_disabled' }` โดยไม่เก็บไฟล์
   - ภาพทุกใบมีเวลาหมดอายุ (`retentionHours`, ค่าเริ่มต้น `48` ชม.) และถูก `createCleanupWorker` ลบทั้งไฟล์และเรคคอร์ดอัตโนมัติ (รวมทั้งป้องกันการโดน orphan sweep ก่อนหมดอายุ)
   - เข้าดู/ลบรูปได้เฉพาะ Admin/Owner เจ้าของเครื่องผ่าน `GET /api/admin/security-snapshots`, `GET /api/admin/security-snapshots/:id/image`, `DELETE /api/admin/security-snapshots/:id` (ไม่มี URL สาธารณะ)

---

## 3. iPhone / Desktop Hybrid Admin UX

### ธีมสว่าง / มืด (`v1.2.38+`)
- ผู้ใช้สลับได้ 3 โหมด: **สว่าง → มืด → ตามระบบ** (ปุ่มบน topbar, หน้า login, และเมนู “เพิ่มเติม” บนมือถือ)
- จำค่าใน `localStorage` คีย์ `pb-admin-theme`; โหลดธีมก่อน paint ใน `web/admin/index.html` เพื่อลด FOUC
- โหมดมืดใช้โทเคน `html[data-theme='dark']` ใน `web/admin/src/styles.css` (คงเหลือง/น้ำเงินแบรนด์ LobFon)

ออกแบบให้ใช้งานบนมือถือ iPhone (390×844) ได้คล่องมือระดับแอป Native โดยยังคงความครบเครื่องบน Desktop:

| หน้าจอ / ส่วนประกอบ | Desktop (`> 960px`) | Mobile / iPhone (`<= 960px`) |
|---|---|---|
| **Navigation** | Top Tab Bar ครบทั้ง 8 แท็บ | **iOS Bottom Tab Bar** 5 ปุ่ม (`ภาพรวม`, `กรอบรูป`, `เครื่องบูธ`, `คูปอง`, `เพิ่มเติม`) พร้อม `env(safe-area-inset-bottom)` + **More Bottom Sheet Drawer** |
| **ภาพรวม (`OverviewTab`)** | แสดงตัวกรองเต็ม + แสดงทุก Section (`ดูทั้งหมด`) | ตัวกรองพับเก็บได้ + ปุ่มช่วงวันด่วน (`วันนี้`, `เมื่อวาน`, `7 วัน`, `30 วัน`, `เดือนนี้`) + KPI 2 คอลัมน์ + Segmented Switcher (`กราฟ & Funnel`, `กรอบ & จุดขายดี`, `ออเดอร์`, `ภาพหน้าตู้`) — ความยาวหน้าลดลง **58%** (`4,265px → 1,796px`) |
| **กรอบรูป (`FramesTab`)** | List-first + Full-Screen 3-Step Wizard Stepper | List-first พอดี 1 หน้าจอ (`844px`, ลดลง **78%**) + ปุ่มสร้างหมวดหมู่แบบ 1-step Modal + **Wizard 3 ขั้นตอน** (`1 ข้อมูล & PNG → 2 วางช่องรูป → 3 ตรวจสอบ & บันทึก`) พร้อมปุ่ม sticky ด้านล่างรองรับ DNP 2×6×2 ครบทุกฟีเจอร์ |
| **เครื่องบูธ (`BoothsBrandingTab`)** | Segmented Sub-tabs 5 หมวด + Sticky Save Bar | แยกตั้งค่าเป็น 5 หมวดสั้นๆ (`เครื่องบูธ`, `แบรนด์ & สี`, `หน้าแรก & กติกา`, `กล้อง & ปริ้น`, `ดาวน์โหลด & PDPA`) + Modal เพิ่มเครื่อง + แถบ **บันทึกตั้งค่า** ติดขอบล่าง — ความยาวหน้าลดลง **76%** (`3,452px → 844px`) |
| **คูปอง & บัตรคิว (`VouchersTicketsTab`)** | Segmented Sub-tabs + Creation Modals | แยกแท็บ `คูปองส่วนลด` / `บัตรคิว QR` พร้อม Modal สร้างรายการแบบ 1 ขั้นตอน |

---

## 4. Web Performance, Compression & Lighthouse Hardening

| มิติ | การปรับปรุงที่ทำ | ไฟล์ที่เกี่ยวข้อง |
|---|---|---|
| **Code Splitting & Lazy Loading** | แยก 7 แท็บรองด้วย `React.lazy()` + `<Suspense>` + **Preload เมื่อชี้เมาส์/แตะ** และแยก `manualChunks` (`react-vendor`, `icons-vendor`) ทำให้ไฟล์เริ่มต้น `index.js` ลดจาก **428.87 kB** เหลือ **51.28 kB (13.20 kB gzip)** | `web/admin/vite.config.ts`, `web/admin/src/App.tsx` |
| **Brotli (`br`) & Gzip Compression** | เพิ่ม in-memory compressed static handler ด้วย `node:zlib` ใน Express สำหรับไฟล์ `.js`, `.css`, `.html`, `.svg`, `.json`, `.webmanifest` | `src/server/app.mjs` |
| **Immutable Asset Caching** | ส่ง `Cache-Control: public, max-age=31536000, immutable` ให้ไฟล์มี hash ใน `/assets/*` และส่ง `no-cache` ให้ `index.html` กับ `sw.js` | `src/server/app.mjs` |
| **Instant FCP & Zero CLS** | ใส่ **Instant Boot Shell** ใน `index.html` + Session Loading Skeleton ที่ความสูงตรงกันใน `App.tsx` + ล็อก `min-height` บน `.kpi-card` (`98px`) และ `.chart-box` (`214px`) | `web/admin/index.html`, `web/admin/src/App.tsx`, `web/admin/src/styles.css` |
| **Zero Console Errors on Boot** | เพิ่ม `GET /api/admin/session-status` ที่คืน `200 { authenticated, role, owner }` แทนการยิง `/api/admin/session` แล้วได้ `401` สีแดงตอนยังไม่ล็อกอิน (คง `/api/admin/session` เดิมไว้สำหรับ backward compatibility) | `src/server/routes/admin.mjs`, `web/admin/src/App.tsx` |
| **Security Headers & SEO** | เพิ่ม `Cross-Origin-Opener-Policy: same-origin`, `Strict-Transport-Security: max-age=31536000; includeSubDomains` (production) และ `<meta name="description">` | `src/server/app.mjs`, `web/admin/index.html` |
| **Accessibility** | ผูก `htmlFor`/`id` ครบทุก `<input>` และ `<select>` ในตัวกรองภาพรวม (`ov-from`, `ov-to`, `ov-booth`, `ov-status`, `ov-search`) และใส่ `aria-label` บนตัวเลือกขอบเขตเครื่องบูธ | `web/admin/src/components/OverviewTab.tsx`, `web/admin/src/components/BoothsBrandingTab.tsx` |

---

## 5. รายการทดสอบอัตโนมัติ (Automated Test Matrix)

รันชุดตรวจสอบทั้งหมดด้วยคำสั่ง:
```bash
npm run check
```
ประกอบด้วย ESLint, Prettier, TypeScript (`tsc --noEmit`), Vite Production Build (Admin + Kiosk) และชุดทดสอบ `node:test` ทั้งหมด **24 ชุดทดสอบ** ครอบคลุม:
- `tests/pricing-and-bridge.test.mjs`: การคำนวณราคาเป็นสตางค์, Guard คูปอง/บัตรคิว, Loopback/DNS-Rebinding Guard, Local Asset Cache, `.env.agent` Store และ **Live Bridge `/api/security-snapshot` proxy**
- `tests/server.test.mjs`:
  - E2E Payment / PromptPay Webhook / `paid_after_cancel` / Tamper Guards / Rate Limiting / Cleanup / OTA Release Hub / Multi-tenant Isolation / Storage Quota & Backups / DNP 2×6×2 `photoIndex`
  - **Executive Analytics**: Top Frames, Location Ranking, Walk-in Funnel, QR Portal Views vs `?download=1` Guard, Booth Email Counter, Multi-tenant Isolation และ UTC+7 Date Filter
  - **Security Snapshots**: Opt-in default-off, แยกสิทธิ์ `session_start` / `payment_abandoned`, Global vs Booth override, Payload `>256KB` (`2mb` route parser), Multi-tenant RBAC Isolation, Manual Delete และ Expiry Cleanup Worker
  - **Static SPA Performance & Security**: Brotli/Gzip decompression, `Cache-Control: immutable` vs `no-cache` (`index.html`, `sw.js`), Path Traversal Guard, COOP/HSTS Headers และ Zero-401 `/api/admin/session-status`
- `tests/telemetry-alerts.test.mjs`: Printer diagnostics, Paper roll counter, Offline JSONL telemetry queue, Incident dedupe/recovery และ LINE/Web Push alerts
