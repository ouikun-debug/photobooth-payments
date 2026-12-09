# หนี้สถาปัตย์ (`photobooth-payments`) — คิวหลังงานกล้อง

> **สถานะ:** จดไว้เมื่อ **9 ธันวาคม 2026 (UTC+7)** หลัง `v1.2.43` (BETWEEN TAKES)  
> **กติกา:** **อย่าเริ่มลุยรายการด้านล่างจนกว่างานกล้อง (Phase A smoke → B soak → capture harden) จะปิดหรือ park ชัดว่า digiCam คือ SSOT ชั่วคราว**  
> ลำดับความสำคัญเมื่อความขัดแย้ง: **เงิน / SSH / multi-tenant isolation → ความสมบูรณ์ของ slice → UX**

เอกสารนี้รวมผลการสำรวจหนี้สถาปัตย์และเส้นทางคู่ซ้อน (theme / DSLR / payment) เพื่อให้ Dev และ AI หยิบทำเป็นชุดหลังกล้องเสร็จ — ไม่ใช่รายการฟีเจอร์ใหม่ทั้งหมดจาก Roadmap

เอกสารที่เกี่ยวข้อง:
- [`docs/CHANGELOG_AND_ROADMAP_TH.md`](./CHANGELOG_AND_ROADMAP_TH.md) — สถานะ live + roadmap
- [`docs/architecture.md`](./architecture.md) — topology (ต้อง sync หลังงานนี้)
- [`docs/kiosk-and-hardware.md`](./kiosk-and-hardware.md) — DSLR / theme / gates
- [`AGENTS.md`](../AGENTS.md) — non-negotiables

---

## 1. ลำดับงานหลังกล้อง (Software Manager)

เมื่อกล้องผ่าน soak หรือตัดสินใจ park แล้ว ให้ทำตามลำดับนี้:

| ลำดับ | ชุดงาน | เหตุผล |
|---|---|---|
| **0 (คู่ขนานกับกล้องได้)** | ปิด evidence gate `columboo` SSH | P0 ops — ไม่บล็อกกล้อง แต่บล็อก remote remediation |
| **1** | ปิด Phase A/B field smoke + soak + MAID item JPEG harden | ก่อน `MAID_RUNTIME=1` / hard-cut |
| **2** | ช่องว่างเงิน Beam (refund webhook, copy เป็นกลาง, cancel semantics) | Money integrity |
| **3** | ลด dual journey (`isLobfon`) / ฆ่า path UI ที่ตายแล้ว | Maintenance / UX drift |
| **4** | Sync `architecture.md` + diagnostics ให้ตรง `:5514` / Beam / gates | กัน agent/ops อ่านแผนที่ผิด |
| **5** | เทส flaky upload queue + งาน P2/P3 (backup cron, reconcile, marketplace) | คุณภาพเกต + ขยายระบบ |

**ห้าม:** hard-cut digiCam (`DIGICAM_FALLBACK=0` + `ALLOW_HARD_CUT=1`) ก่อนข้อ 1 ผ่านบนฮาร์ดแวร์จริง

---

## 2. แผนที่เส้นทางคู่ซ้อน (ปัจจุบัน)

### 2.1 Kiosk themes

| Path | ลักษณะ | ไฟล์หลัก |
|---|---|---|
| Gen Z (default) | Journey ~7 หน้า ใน orchestrator เดียว | `web/kiosk/src/App.tsx`, `web/kiosk/src/screens/*` |
| `lobfon` | **Fork journey** 11 state / 10 Figma pages | `web/kiosk/src/lobfon/*`, `journey.ts` |
| `between-takes` | **Skin บน Gen Z** (ไม่ fork) | `web/shared/kioskThemes.ts`, `.theme-between-takes` ใน `styles.css`, welcome ใน `App.tsx` |

- Tokens รวมที่ `kioskThemes.ts` แต่ **behavior ของ `lobfon` ไม่ใช่แค่ skin** — fork state machine
- `isLobfon` กระจายใน `App.tsx` → ทุกแก้ payment/capture/print ต้อง dual-test
- `between-takes` hardcode copy คาเฟ่บางส่วนใน `App.tsx` (นอก token registry) — ยอมรับชั่วคราว; ย้ายเข้า config เมื่อ refactor theme

### 2.2 DSLR / camera

```
DSLR_PROVIDER=auto|headless|digicamcontrol
  └─ Bridge createPreferredDslrAdapter (re-probe, ไม่ sticky ในโหมด auto)
       ├─ pb-camera-daemon :5514
       │    PB_CAMERA_BACKEND=digicam_devices|maid|edsdk
       │    maid/edsdk ต้อง MAID_RUNTIME/EDSDK_RUNTIME=1 + nativeReady
       └─ digiCamControl HTTP :5513 (fallback default ON)
```

- **คำว่า `auto` คนละแกน:** `DSLR_PROVIDER=auto` = ลอง headless แล้ว digiCam; `PB_CAMERA_BACKEND=auto` = map เป็น `digicam_devices`
- USB ownership แยก 3 ที่: Bridge policy / daemon `/health` / `windows-bootstrap.ps1`
- Diagnostics/scorecard ยังเอนเอียง `:5513` ขณะ runtime ชอบ `:5514`

### 2.3 Payments (Stripe | Beam)

```
global_settings.payment_provider → orders.payment_provider (แช่แข็งตอนสร้างออเดอร์)
  ├─ Stripe PI PromptPay + /webhooks/stripe
  └─ Beam Charges QR_PROMPT_PAY + /webhooks/beam
Kiosk: QR + poll (provider-agnostic ส่วนใหญ่)
```

- SSOT ฝั่งเลือก provider ดี (global + per-order)
- Settlement code ซ้ำใน webhook/sync/cancel/cleanup
- คอลัมน์ `payment_intent_id` ใช้ทั้ง Stripe `pi_…` และ Beam `chargeId` (semantic smell)

---

## 3. Backlog หนี้ (เช็กลิสต์)

### 3.1 P0 — Ops / สนาม (ทำคู่กับหรืองานกล้อง)

- [ ] **Close `columboo` SSH evidence gate** — ได้ `Running+Port22` หรือ `sshdMode=managed_fallback` + Admin `[WARN]` + `last-sshd-heal.json`  
  อ้างอิง: `scripts/openssh-heal.ps1`, roadmap ใน `CHANGELOG_AND_ROADMAP_TH.md`
- [ ] **Phase A field smoke** — `scripts/smoke-nikon-maid-phase-a.ps1` + Type0003 sample บน Windows+D5000 (หรือรัน field-soak kit)
- [ ] **Phase B field soak** — บนบูธ: `scripts/smoke-nikon-maid-field-soak.ps1 -Build -StartDaemon -Live` → `/health` `nativeReady` + capture JPEG → แล้วค่อย `PB_CAMERA_MAID_RUNTIME=1` (fallback ยัง ON); evidence ที่ `data/bridge/maid-soak-report.json`
- [x] **Phase B capture harden (code)** — full MAID item/DRAM JPEG + preview fallback ใน `pb_maid_api.cpp` (ลบ `item acquire TODO` แล้ว; ค้าง field soak)
- [ ] **อย่าเปิด hard-cut** จนกว่า soak + capture harden ผ่าน — `camera-native-policy.mjs` (`hardCutAllowed`)

### 3.2 P0–P1 — เงิน / Beam cutover ให้ครบ

- [ ] **Beam refund webhook parity** — Stripe มี `charge.refunded` ใน `src/server/webhooks.mjs`; Beam `mountBeamWebhook` ยังไม่จัดการ refund → ledger คลาดเคลื่อนได้
- [ ] **Cancel semantics เอกสาร + ทดสอบ** — Beam cancel ส่วนใหญ่ expire ในเครื่องหลังเช็กสถานะ; พึ่ง `paid_after_cancel` เมื่อจ่ายสาย
- [ ] **Copy กิออสก์/Admin เป็นกลางต่อ provider** — เช่น `PaymentScreen.tsx` / `OwnersTab.tsx` ยังพูด “Stripe” ทั้งตอนใช้ Beam
- [ ] **Audit log ขยาย voucher / refund / provider change** — foundation `admin_audit_log` v9 มีแล้ว แต่เงินยังไม่ครบ
- [ ] **(ภายหลัง) Settlement reconciliation** — Stripe Balance Transactions vs `orders`; ออกแบบ Beam parity ด้วย

### 3.3 P1 — Dual journey / UI structure

- [ ] **ลด `isLobfon` fork cost** — แชร์ logic payment/capture/print; เก็บเฉพาะ chrome/journey ที่ต่างจริง
- [ ] **ฆ่า / รวม `variant: 'lobfon'` ที่ค้างบน Gen Z screens** — `PaymentScreen.tsx`, `SelectFrameScreen.tsx` (App ใช้ Lobfon* แยกอยู่แล้ว; CaptureStudio ยังส่ง variant)
- [ ] **แยก `App.tsx` / `styles.css` ต่อ** — god-file (~1.8k / ~3.2k); ตามแนว U1–U3 ที่ทำไปแล้ว
- [ ] **ย้าย copy `between-takes` เข้า config/tokens** เมื่อ refactor theme strategy (ไม่ hardcode KHON KAEN ใน `App.tsx` ถาวร)

### 3.4 P1 — Camera Phases C–D (หลัง soak)

- [ ] **Phase C Nikon digiCam cut** — เฉพาะตู้ Nikon หลัง soak + flags
- [ ] **Phase D Canon EDSDK** — licensed SDK + soak แล้วค่อยตัด digiCam ฝั่ง Canon
- [ ] **`NativeGatedSession`** — คงไว้เป็น soft-fail จนกว่า runtime จริงพร้อม; อย่าให้ HTTP 200 ทำให้เข้าใจผิดว่าพร้อมถ่าย
- [x] **Diagnostics SSOT** — scorecard / Doctor / heartbeat inventory / Admin+Local Setup แสดง `dslrProvider` จริง (`headless` :5514 vs digiCam :5513)

### 3.5 P1 — เอกสาร / ความเข้าใจระบบ

- [ ] **อัปเดต `docs/architecture.md` diagram** — Stripe|Beam webhooks, `pb-camera-daemon :5514`, Phase A–D gates (ตอนนี้ยังเอน Stripe + digiCam `:5513`)
- [ ] **อธิบาย `auto` สองความหมาย** ใน architecture / kiosk-and-hardware (สั้น ๆ)
- [ ] **ทำความสะอาดข้อความ changelog ที่ “รอ confirm”** เมื่อสถานะ live แล้ว (กัน agent อ่านผิด)

### 3.6 P2 — คุณภาพเกต / แพลตฟอร์ม

- [ ] **ทำให้เทส upload queue ไม่ flaky** — `tests/booth-status-and-queue.test.mjs` (เคย fail ใต้โหลดขนาน; พฤติกรรม production แก้แล้วใน v1.2.28)
- [ ] **เลิกพึ่ง legacy `cloudflareTunnel.error`** เมื่อ client เก่าหมดอายุ — ใช้ `tunnelError` / `sshdError` เท่านั้น
- [ ] **เลิก legacy Admin cookie / Checkout Session webhook** เมื่อยืนยันไม่มี traffic
- [ ] **Automated off-site encrypted backups** — ออกแบบไว้แล้วใน DEPLOYMENT doc; ยังไม่มี cron
- [ ] **ตั้งชื่อ sync throttle ให้เป็นกลาง** — `lastStripeSyncAt` ใช้กับ Beam ด้วย (maintenance hazard)

### 3.7 P2–P3 — ผลิตภัณฑ์ (ไม่ใช่หนี้วิกฤต แต่จดไว้)

ดูรายการเต็มใน roadmap: digest LINE/Email, frame marketplace, fleet monitor, payout, white-label, hardware tiers / Linux research — **ไม่แย่งคิวงานหลังกล้องข้อ 1–4**

---

## 4. ข้อสังเกต consolidation (ไม่ implement จนกว่าจะถึงคิว)

1. **Theme strategy interface** — preset → skin | journey pack; เลิก N จุด `isLobfon` ใน `App.tsx`
2. **Shared `markOrderPaid` / `paid_after_cancel` helper** — ใช้ร่วม Stripe + Beam webhooks
3. **DSLR readiness scorecard** ผูก `dslrProvider` จาก Bridge ไม่ใช่พอร์ตสมมติ
4. **อย่าเพิ่ม journey fork ที่ 3** — theme ใหม่ให้เป็น skin แบบ `between-takes` เป็นค่าเริ่มต้น

---

## 5. Definition of Done เมื่อกลับมาทำชุดนี้

- [ ] Checklist ข้อที่เกี่ยวข้องใน §3 ถูกปิดหรือ park พร้อมเหตุผลใน changelog
- [ ] `docs/architecture.md` สะท้อน Stripe|Beam + `:5514` + gates
- [ ] `npm run format && npm run check` ผ่าน 100%
- [ ] ไม่มี hard-cut digiCam โดยไม่มีหลักฐาน soak
- [ ] อัปเดตส่วนนี้ว่า “ปิดแล้ว / เหลืออะไร” ใน `CHANGELOG_AND_ROADMAP_TH.md`

---

## 6. ประวัติเอกสาร

| วันที่ | หมายเหตุ |
|---|---|
| 2026-12-09 | สร้างเอกสารจาก audit หลัง `v1.2.43`; **เลื่อน implement หลังงานกล้อง** |
