# Photo Booth Payments & Self-Service Studio

ระบบตู้ถ่ายภาพสติกเกอร์ครบวงจรแบบ **Multi-Booth / Multi-Tenant** สำหรับธุรกิจให้เช่าหรือขายตู้ถ่ายภาพ (ได้รับแรงบันดาลใจจาก Boothlab v3.0) รองรับการชำระเงิน **Thai PromptPay QR แบบแสดงบนหน้าจอตู้ทันที (Inline QR)**, คูปองส่วนลด, บัตรคิวแคชเชียร์, ระบบบัญชีเจ้าของตู้ส่วนตัวพร้อมลงทะเบียนตู้ด้วยตัวเอง, การจัดการธีม/กรอบรูปจากระยะไกล, การถ่ายภาพแบบ Hybrid (Webcam / USB DSLR), การพิมพ์อัตโนมัติบน Windows, หน้าดาวน์โหลดรูปพร้อม QR/อีเมล และระบบอัปเดตซอฟต์แวร์ผ่านโดเมน (**Domain OTA**) พร้อมตรวจสอบ **SHA-256** และ **Rollback อัตโนมัติ**

- **โดเมนเซิร์ฟเวอร์กลาง (Production):** `https://photobooth.betweensunandmoon.coffee`
- **คู่มือประกอบเพิ่มเติม:**
  - [`docs/DEPLOYMENT_AND_OPERATIONS_TH.md`](docs/DEPLOYMENT_AND_OPERATIONS_TH.md) — คู่มือ Deploy VPS (`Host bsm`), ตั้งค่า Stripe/Cloudflare และคู่มือลงเครื่อง Windows ฉบับปฏิบัติการ
  - [`AGENTS.md`](AGENTS.md) — กฎเหล็กด้านความปลอดภัย การเงิน และมาตรฐานโค้ดของโปรเจกต์
  - [`docs/architecture.md`](docs/architecture.md) — รายละเอียดโครงสร้าง API และฐานข้อมูลเชิงเทคนิค
  - [`docs/kiosk-and-hardware.md`](docs/kiosk-and-hardware.md) — รายละเอียดฮาร์ดแวร์ กล้อง DSLR และการพิมพ์

---

## 1. ภาพรวมสถาปัตยกรรมระบบ (System Architecture)

ระบบแบ่งออกเป็น **4 ส่วนหลัก** โดยแยก Secret ของเซิร์ฟเวอร์กลางออกจากเครื่องตู้ Windows อย่างเด็ดขาด:

```mermaid
flowchart TB
  subgraph Internet [อินเทอร์เน็ตและผู้ใช้]
    SuperAdmin["Super Admin (ADMIN_TOKEN)"]
    Owner["เจ้าของตู้ (Email / Password)"]
    Guest["ลูกค้าที่มาถ่ายรูป (สแกน QR /d/:token)"]
    Stripe["Stripe PromptPay & Signed Webhooks"]
  end

  subgraph CentralVPS [เซิร์ฟเวอร์กลาง - Host bsm / Docker]
    CF["Cloudflare Proxy (HTTPS Full Strict)"]
    Nginx["Nginx Reverse Proxy (443)"]
    Server["Central Service (src/server - Node.js 22 + Express 5)"]
    AdminSPA["Admin & Owner Portal (dist/admin)"]
    SQLite["SQLite WAL (/app/data/photobooth.sqlite)"]
    Media["Media Store (/app/data/media)"]
    Releases["Windows Releases (/app/data/releases)"]

    CF --> Nginx --> Server
    Server --> AdminSPA
    Server --> SQLite
    Server --> Media
    Server --> Releases
  end

  subgraph BoothPC [เครื่องตู้ Windows ของลูกค้า]
    Kiosk["Kiosk Studio SPA (dist/kiosk - Chromium --kiosk)"]
    Bridge["Windows Booth Bridge (127.0.0.1:8181 - Zero C++ Addons)"]
    Hardware["Webcam / USB DSLR + Windows Printer"]
    RetryQ["Offline Retry Queue (data/bridge/queue.json)"]
    CustCF["ตัวเลือกเสริม: cloudflared ของลูกค้าเอง"]

    Kiosk --> Bridge
    Bridge --> Hardware
    Bridge --> RetryQ
  end

  SuperAdmin --> CF
  Owner --> CF
  Guest --> CF
  Stripe -->|"POST /webhooks/stripe (Raw Body Verify)"| CF
  Bridge -->|"Outbound HTTPS + BOOTH_TOKEN (Config, Order, Upload, OTA)"| CF
  CustCF -.->|"แยกบัญชี Cloudflare ลูกค้า 100%"| CustomerCF["บัญชี Cloudflare ของลูกค้าเอง"]
```

### ส่วนประกอบทั้ง 4 ส่วน

| ส่วนระบบ | โฟลเดอร์ | หน้าที่หลัก |
|---|---|---|
| **Central Service** | `src/server/` | API กลาง, คำนวณราคาเป็นสตางค์ (`satang`), รับ Stripe Webhook, จัดการสิทธิ์ Super Admin / Owner / Booth, เก็บไฟล์รูปและแพ็กเกจอัปเดต, ส่งอีเมล และหน้าดาวน์โหลด `/d/:token` |
| **Admin & Owner Portal** | `web/admin/` | หน้าเว็บจัดการที่ `https://photobooth.betweensunandmoon.coffee` รองรับทั้ง **Super Admin** (คุมทั้งหมด) และ **Owner** (เห็นเฉพาะตู้และยอดขายของตัวเอง) |
| **Windows Booth Bridge** | `src/bridge/` | เซอร์วิสขนาดเบาบนเครื่องตู้ (`127.0.0.1:8181`) ใช้เฉพาะ `express` ไม่มี native C++/SQLite addon จัดการ Cache กรอบรูป, ตรวจความพร้อมกล้อง/ปริ้นเตอร์, คุมกล้อง DSLR, สั่งพิมพ์แบบเงียบ และคิวอัปโหลดรูปกันเน็ตหลุด |
| **Kiosk Studio** | `web/kiosk/` | หน้าจอทัชสกรีนเต็มจอ (`Chromium --kiosk`) โหลดจาก Bridge ภายในเครื่อง ทำให้ทำงานลื่นและไม่หลุดออกนอกจอ |

---

## 2. บทบาทและสิทธิ์การเข้าถึง (Roles & Permissions)

| บทบาท | วิธีเข้าสู่ระบบ | สิ่งที่เห็นและทำได้ | สิ่งที่ถูกบล็อก |
|---|---|---|---|
| **Super Admin** | แท็บ **Super Admin** ด้วย `ADMIN_TOKEN` (Cookie `HttpOnly; Secure; SameSite=Strict`) | ดูยอดขายทุกตู้และสรุปยอดแยกตามเจ้าของตู้, สร้าง/ระงับรหัสเปิดใช้งาน (`PB-XXXX-XXXX`), ระงับบัญชีเจ้าของตู้, ตั้งค่าหลัก (Global Settings), อัปโหลด/ปล่อยอัปเดต Windows OTA | — |
| **เจ้าของตู้ (Owner)** | แท็บ **เจ้าของตู้เข้าสู่ระบบ** (Email + Password แฮชด้วย `scrypt`) หรือ **ลงทะเบียนตู้ใหม่** | ดูยอดขาย/ออเดอร์/Export CSV **เฉพาะตู้ตัวเอง**, ปรับธีม/ข้อความ/โดเมนตู้ตัวเอง, หมุน `BOOTH_TOKEN`, ผูกตู้เพิ่มด้วยรหัสเปิดใช้งาน, สร้างหมวดหมู่/กรอบรูป/ราคา/คูปอง/บัตรคิวของร้านตัวเอง, สั่งเช็กอัปเดต OTA ตู้ตัวเอง | ห้ามดู/แก้ข้อมูลเจ้าของตู้อื่น, ห้ามแก้ Global Settings, ห้ามอัปโหลด/ลบ Windows Releases, ห้ามสร้าง Activation Code (`403 Forbidden`) |
| **เครื่องตู้ (Booth PC)** | `Authorization: Bearer <BOOTH_TOKEN>` (เก็บฝั่งเซิร์ฟเวอร์เป็น SHA-256 hash) | โหลด Config/กรอบรูป, สร้างออเดอร์, อัปโหลดรูป, ส่ง Heartbeat, ดาวน์โหลดแพ็กเกจ OTA `.zip` เฉพาะเครื่องตัวเอง | ไม่ได้รับ Stripe Key, ไม่ได้รับ `ADMIN_TOKEN`, ไม่สามารถใช้คูปอง/บัตรคิวข้ามเจ้าของตู้ได้ |
| **ลูกค้าหน้าตู้ (Guest)** | ไม่ต้องล็อกอิน | ถ่ายรูปหน้าตู้ และสแกน QR เปิดลิงก์ `/d/<128-bit-token>` เพื่อโหลดรูปหรือส่งเข้าอีเมล | เข้า API หลังบ้านหรือดูรูปของลูกค้าคนอื่นไม่ได้ |

---

## 3. Flow การทำงานของระบบโดยละเอียด (End-to-End Flows)

### Flow 1: การเปิดบัญชีเจ้าของตู้ ลงทะเบียนผูกตู้ด้วยตัวเอง และติดตั้งเครื่อง Windows

ป้องกันคนภายนอกมาสมัครมั่วหรือแอบโหลดไฟล์ติดตั้ง `.zip` โดยใช้ **รหัสเปิดใช้งาน (`PB-XXXX-XXXX`)** จาก Super Admin:

```mermaid
sequenceDiagram
  actor SA as Super Admin
  actor Owner as เจ้าของตู้ใหม่
  participant Web as photobooth.betweensunandmoon.coffee
  participant DB as SQLite (Atomic Transaction)
  participant Win as เครื่อง Windows ของลูกค้า

  SA->>Web: สร้าง Activation Code (เช่น PB-AB12-CD34, max_booths=1)
  SA-->>Owner: ส่งลิงก์เว็บ + รหัส PB-AB12-CD34
  Owner->>Web: แท็บ "ลงทะเบียนตู้ใหม่" (กรอกรหัส + Email + Password + ชื่อร้าน/ตู้)
  Web->>DB: ตรวจสอบรหัสยังไม่หมดอายุ/ยังไม่เต็ม + สร้าง Owner + สร้าง Booth + เพิ่ม used_booths
  DB-->>Web: คืนค่า BOOTH_TOKEN (แสดงครั้งเดียว) + เซ็ต Owner Session Cookie
  Web-->>Owner: แสดงป๊อปอัป BOOTH_TOKEN และคำสั่ง PowerShell 1 บรรทัด
  Owner->>Win: เปิด PowerShell วางคำสั่ง irm .../install.ps1 | iex
  Win->>Web: GET /install.ps1 -> GET /api/booths/:id/releases/latest (Auth ด้วย BOOTH_TOKEN)
  Win->>Win: ตรวจ SHA-256 -> แตกไฟล์ลง C:\photobooth-payments -> ลง Node.js 22 -> เขียน .env.agent
  Win->>Win: รัน Start-PhotoBooth.bat เปิด Bridge + Kiosk เต็มจอพร้อมใช้งาน
```

> **กรณีเจ้าของตู้ซื้อตู้เพิ่มในอนาคต:** ไม่ต้องสมัครบัญชีใหม่ ล็อกอินบัญชีเดิม → ไปแท็บ **ตู้ของฉัน & ธีม Kiosk** → กรอกรหัสเปิดใช้งานใหม่เพื่อผูกเครื่องที่ 2, 3, ... เข้าบัญชีเดิมได้ทันที

---

### Flow 2: การใช้งานหน้าตู้ Kiosk และการชำระเงิน 3 ช่องทาง (Paywall & Webhook)

เงินทุกบาทคำนวณเป็นจำนวนเต็มหน่วย **สตางค์ (`satang`: 100 บาท = 10000)** บนเซิร์ฟเวอร์เท่านั้น และเชื่อเฉพาะ **Stripe Signed Webhook** เป็นแหล่งความจริงเดียวสำหรับ PromptPay:

```mermaid
sequenceDiagram
  actor Guest as ลูกค้าหน้าตู้
  participant Kiosk as Kiosk SPA (Chromium)
  participant Bridge as Booth Bridge (127.0.0.1:8181)
  participant Central as Central Server
  participant Stripe as Stripe PromptPay

  Kiosk->>Bridge: 1. GET /api/readiness (Preflight ตรวจเน็ต/กล้อง/ปริ้นเตอร์/คิวค้าง)
  Bridge-->>Kiosk: ready = true (ถ้าไม่พร้อมจะบล็อกไม่ให้รับเงิน)
  Guest->>Kiosk: 2. เลือกกรอบรูป + จำนวนใบพิมพ์เพิ่ม (+ คูปอง / บัตรคิว ถ้ามี)
  Kiosk->>Bridge: 3. POST /api/orders (ส่งเฉพาะ frameId, extraPrints, code)
  Bridge->>Central: Forward พร้อม BOOTH_TOKEN

  alt ช่องทาง A: ใช้บัตรคิว (Ticket) หรือ คูปองฟรี 100%
    Central->>Central: ตรวจสิทธิ์ข้ามร้าน + ตัดสิทธิ์ใน db.transaction() -> amount = 0
    Central-->>Kiosk: paymentStatus = paid, fulfillmentStatus = ready (เริ่มถ่ายทันที)
  else ช่องทาง B: ชำระด้วย Thai PromptPay QR
    Central->>Stripe: PaymentIntents.create(amount, currency='thb', promptpay, confirm=true)
    Stripe-->>Central: ส่งข้อมูล PromptPay QR
    Central-->>Kiosk: แสดง QR Code บนหน้าจอตู้ทันที (ห้ามเปิด popup นอกจอ)
    Guest->>Stripe: สแกนจ่ายผ่านแอปธนาคาร
    Stripe->>Central: POST /webhooks/stripe (payment_intent.succeeded + Signature Verify)
    Central->>Central: ตรวจ amount, currency, order_id, booth_id -> อัปเดต paid / ready
    Kiosk->>Central: Polling GET /api/orders/:id -> ได้สถานะ paid / ready
  end
```

> **ระบบป้องกันเงินตกหล่น (`paid_after_cancel`):** หากลูกค้าสแกนจ่ายเงินหลังจากออเดอร์หมดเวลา (`expired`) ไปแล้ว Webhook จะ **ไม่ทิ้งเหตุการณ์นั้นเงียบๆ** แต่จะติดสถานะ **`paid_after_cancel`** พร้อมแจ้งเตือนสีแดงในหน้า Dashboard เพื่อให้ผู้ดูแลกด **เปิดสิทธิ์ให้ถ่ายใหม่ (Retry)** หรือ **บันทึกคืนเงิน (Resolve/Refund)** ได้อย่างโปร่งใส

---

### Flow 3: การถ่ายรูป ตกแต่ง สั่งพิมพ์ และระบบกันเน็ตหลุด (Capture, Print & Offline Retry Queue)

```mermaid
flowchart LR
  Paid["ชำระเงินสำเร็จ (ready)"] --> Claim["Bridge เรียก /orders/:id/start (capturing)"]
  Claim --> Capture["ถ่ายรูปตามช่องของกรอบ (Webcam / USB DSLR)"]
  Capture --> Retake["เลือกรูปถ่ายซ่อมรายช่อง + เลือกฟิลเตอร์"]
  Retake --> Compose["รวมภาพ Composite + สร้าง GIF บน Kiosk"]
  Compose --> Print["Bridge สั่งพิมพ์แบบเงียบเข้า Windows Printer"]
  Compose --> Upload["Bridge อัปโหลดรูปขึ้น Central /sessions"]
  Upload -->|"เน็ตปกติ"| Portal["ได้ลิงก์ /d/:token + QR ดาวน์โหลด + ส่งอีเมล"]
  Upload -->|"เน็ตหลุดชั่วคราว"| Queue["บันทึกลง data/bridge/queue.json แล้วรีลองอัตโนมัติเมื่อเน็ตกลับมา"]
  Queue --> Portal
```

- **ไม่มีค้างไม่รู้จบ:** ทุกคำขอ `fetch()` บน Bridge ตั้งเวลา `AbortSignal.timeout(...)` และหน้า Kiosk มี `idleResetSeconds` คืนกลับหน้าต้อนรับอัตโนมัติ
- **รูปไม่หายเมื่อเน็ตสะดุด:** ไฟล์ภาพและข้อมูลเซสชันจะถูกเก็บในคิวบนดิสก์ (`data/bridge/`) และส่งซ้ำอัตโนมัติทันทีที่เชื่อมต่อเซิร์ฟเวอร์กลางได้

---

### Flow 4: การรับเงินผ่าน Stripe ส่วนกลาง และสรุปยอดโอนให้เจ้าของตู้

1. ทุกออเดอร์ PromptPay จากทุกตู้จะส่ง `metadata` ที่มี `order_id`, `booth_id`, `owner_id` ไปยังบัญชี **Stripe ส่วนกลาง**
2. เมื่อเงินเข้าจริง (`payment_intent.succeeded`) ระบบบันทึกเวลา `paid_at` เป็น UTC ISO-8601 และแสดงผลใน Dashboard ตาม **เวลาประเทศไทย (`UTC+7`)**
3. **เจ้าของตู้** สามารถดูยอดขายรายวัน/รายเดือนและ Export CSV เฉพาะตู้ของตัวเองได้ตลอดเวลา
4. **Super Admin** ดูยอดขายรวมแยกตามเจ้าของตู้ได้ในแท็บ **เจ้าของตู้ & รหัสเปิดใช้งาน** และแท็บ **ภาพรวม & ยอดขาย** เพื่อใช้ประกอบรอบสรุปโอนเงิน (Settlement)

---

### Flow 5: การปล่อยอัปเดตซอฟต์แวร์ผ่านโดเมน (Domain OTA Update + Auto-Rollback)

ไฟล์ติดตั้ง Windows (`.zip`) **ไม่ถูกเก็บลง Git** เพื่อป้องกันปัญหา Git Large File แต่จะถูกแพ็กและอัปโหลดขึ้น `/app/data/releases/` บนเซิร์ฟเวอร์กลางโดยตรง:

```mermaid
flowchart TB
  Dev["เครื่อง Dev: รัน npm run release:publish"] --> Pack["แพ็ก dist/kiosk + src/bridge + scripts (~1-2 MB)"]
  Pack --> Upload["อัปโหลด HTTPS -> POST /api/admin/releases (คำนวณ SHA-256)"]
  Upload --> Hub["Release Hub บน photobooth.betweensunandmoon.coffee"]
  Hub -->|"Super Admin / Owner กดแจ้งอัปเดต หรือหน้างานกด Update-PhotoBooth.bat"| Guard{"มีลูกค้ากำลังถ่ายอยู่ไหม?"}
  Guard -->|"มี (activeOrderId != null)"| Wait["ระงับการอัปเดต ห้ามขัดจังหวะลูกค้า"]
  Guard -->|"ว่าง"| Verify["โหลด .zip ด้วย BOOTH_TOKEN + ตรวจ SHA-256"]
  Verify --> Backup["แบ็กอัปโค้ดเดิมลง data/backup-prev/ (ไม่แตะ .env.agent / data/bridge)"]
  Backup --> Swap["แตกไฟล์ใหม่ + สตาร์ต Bridge + ทดสอบ /api/readiness ภายใน 15 วิ"]
  Swap -->|"ผ่าน"| Done["แจ้ง /releases/ack เสร็จสมบูรณ์"]
  Swap -->|"สตาร์ตไม่ขึ้น"| Rollback["Rollback กู้ไฟล์จาก data/backup-prev/ กลับอัตโนมัติ"]
```

---

### Flow 6: การแยก Cloudflare ของลูกค้า (Customer Cloudflare Isolation & White-Label)

- **ค่าเริ่มต้น (ไม่ต้องตั้ง Cloudflare บนเครื่องตู้เลย):** เครื่องตู้ลูกค้าส่งคำขอแบบ **Outbound HTTPS** มายัง `photobooth.betweensunandmoon.coffee` ด้วย `BOOTH_TOKEN` เพียงอย่างเดียว ไม่มี Cloudflare API Token หรือ Tunnel Token ของเราอยู่บนเครื่องลูกค้าเลย
- **หากลูกค้าต้องการรีโมตเข้าตู้ตัวเอง:** รัน **`Setup-CustomerCloudflare.bat`** (Run as administrator) เพื่อติดตั้ง `cloudflared` และใส่ Tunnel Token จาก **บัญชี Cloudflare Zero Trust ของลูกค้าเอง**
- **หากลูกค้าต้องการลิงก์ QR ดาวน์โหลดเป็นโดเมนร้านตัวเอง (White-Label):** ลูกค้าชี้ CNAME ใน Cloudflare ของเขาเอง แล้วกรอก `https://photo.customershop.com` ในช่อง **โดเมนดาวน์โหลดของลูกค้าเอง** (`download.customBaseUrl`) ของเครื่องบูธนั้นใน Dashboard

---

## 4. คู่มือซับพอร์ตและแก้ปัญหาหน้างาน (Support Playbook)

เมื่อได้รับแจ้งปัญหาจากหน้าร้านหรือเจ้าของตู้ ให้ทำตามเช็กลิสต์ด้านล่างตามอาการ:

### เครื่องมือตรวจเช็กเร็ว (First Aid)
1. **บนเครื่องตู้ Windows:** ดับเบิลคลิก **`Doctor-PhotoBooth.bat`** — ตรวจครบในคลิกเดียวทั้ง Windows, Node.js 22, Chrome/Edge, `.env.agent`, ทดสอบยิง `BOOTH_TOKEN` ไปเซิร์ฟเวอร์กลาง, เทียบเวอร์ชัน, เช็กกล้อง USB, ปริ้นเตอร์ และ digiCamControl
2. **บน Admin Dashboard (`https://photobooth.betweensunandmoon.coffee`):** ดูสถานะ `last_seen_at`, ไฟกล้อง/ปริ้นเตอร์, รายการออเดอร์ และธงแจ้งเตือน `paid_after_cancel`
3. **บนเซิร์ฟเวอร์กลาง (`Host bsm`):**
   ```bash
   ssh bsm "cd /opt/photobooth-payments && docker compose ps && docker compose logs --tail=100 payments"
   ```

### ตารางอาการที่เจอบ่อยและวิธีแก้ไข

| อาการที่ลูกค้าแจ้ง | สาเหตุที่เป็นไปได้ | วิธีตรวจสอบและแก้ไข |
|---|---|---|
| **สแกนจ่าย PromptPay แล้ว แต่หน้าตู้ไม่เริ่มถ่าย** | 1) Webhook จาก Stripe ยังไม่ตั้งค่าหรือ Secret ไม่ตรง 2) ลูกค้าโอนเงินช้าหลังหมดเวลา (ติด `paid_after_cancel`) | 1. เช็กแท็บ **ภาพรวม & ยอดขาย** ค้นหาออเดอร์นั้น<br>2. ถ้าขึ้น **`paid_after_cancel`** หรือ **`paid` แต่ยังไม่ถ่าย** กดปุ่ม **Retry** เพื่อให้ตู้รับคิวถ่ายทันที หรือกด **Resolve / Refund** หากคืนเงินแล้ว<br>3. เช็ก Webhook Delivery ใน Stripe Dashboard (`https://photobooth.betweensunandmoon.coffee/webhooks/stripe`) |
| **หน้าตู้ขึ้น "ระบบไม่พร้อมใช้งาน" กดเริ่มไม่ได้** | กล้องหลุด, ปริ้นเตอร์ไม่ได้เลือก/ออฟไลน์, เน็ตหลุด หรือมีออเดอร์ค้าง | รัน **`Doctor-PhotoBooth.bat`** บนเครื่องตู้เพื่อดูสาเหตุที่ฟ้องใน `/api/readiness` จากนั้นเช็กสาย USB กล้อง/ปริ้นเตอร์ หรือรีสตาร์ตด้วย `Stop-PhotoBooth.bat` แล้วเปิด `Start-PhotoBooth.bat` |
| **ตู้ขึ้น `401 unauthorized` เชื่อมเซิร์ฟเวอร์ไม่ได้** | `BOOTH_TOKEN` ผิด, ถูก Rotate ใหม่ หรือตู้ถูกกดปิดใช้งาน (`enabled = false`) | 1. เช็กในแท็บ **เครื่องบูธ** ว่าตู้เปิดใช้งานอยู่หรือไม่<br>2. หาก Token หายหรือเพี้ยน กด **Rotate Token** แล้วนำ Token ใหม่ไปใส่ใน `.env.agent` บนเครื่องตู้ (หรือรันคำสั่งติดตั้งใหม่) |
| **ถ่ายรูปเสร็จแล้วแต่ปริ้นไม่ออก** | ชื่อปริ้นเตอร์ใน `.env.agent` (`PRINTER_NAME`) ไม่ตรงกับ Windows, กระดาษหมด หรือ Spooler ค้าง | รัน `Doctor-PhotoBooth.bat` ดูรายชื่อปริ้นเตอร์จริงใน Windows, ตั้งชื่อให้ตรงใน `.env.agent` หรือในแท็บตั้งค่าเครื่องบูธ และเช็ก Windows Print Queue |
| **ถ่ายเสร็จแล้วเน็ตหลุด ลูกค้ายังไม่ได้รูป** | อินเทอร์เน็ตหน้าร้านสะดุดตอนอัปโหลดรูป | ไม่ต้องปิดเครื่องและห้ามลบโฟลเดอร์ `data/bridge/` เมื่อเน็ตกลับมา Bridge จะอัปโหลดจากคิวอัตโนมัติ และผู้ดูแลสามารถส่งลิงก์ `/d/<token>` จากตารางออเดอร์ใน Dashboard ให้ลูกค้าย้อนหลังได้ |
| **คูปองหรือบัตรคิวใช้ไม่ได้หน้าตู้** | โค้ดหมดอายุ/ใช้ครบโควต้า หรือนำโค้ดของ **เจ้าของตู้ร้าน A** ไปใช้บน **ตู้ร้าน B** | เช็กสถานะโค้ดในแท็บ **คูปอง & บัตรคิว** และยืนยันว่าโค้ดถูกสร้างภายใต้เจ้าของตู้เดียวกับเครื่องที่สแกน (หรือสร้างโดยส่วนกลาง) |
| **เจ้าของตู้แจ้งว่าเข้า Dashboard ไม่ได้ / ขึ้นถูกระงับ** | ใส่รหัสผ่านผิด หรือบัญชีถูก Super Admin กดระงับ (`suspended`) | Super Admin เข้าแท็บ **เจ้าของตู้ & รหัสเปิดใช้งาน** ตรวจสอบสถานะบัญชี สามารถกดเปิดใช้งานใหม่ได้ทันที |
| **อัปเดตเวอร์ชันแล้วตู้เปิดไม่ขึ้น** | ไฟล์ไม่สมบูรณ์หรือสภาพแวดล้อมเครื่องมีปัญหา | `Update-PhotoBooth.bat` มีระบบ **Auto-Rollback** กู้เวอร์ชันเดิมจาก `data/backup-prev/` ให้อัตโนมัติภายใน 15 วิ หากยังมีปัญหาให้รัน `Stop-PhotoBooth.bat` → `Doctor-PhotoBooth.bat` |

---

## 5. คำสั่งสำหรับนักพัฒนาและการปฏิบัติการ (Dev & Ops Commands)

### ความต้องการของระบบ
- **Node.js `>= 22.5`** (กำหนดไว้ใน [`.nvmrc`](.nvmrc))
- **เครื่องมือคุณภาพโค้ด:** ESLint 9, Prettier, TypeScript (`strict: true`), `node:test`

### คำสั่งหลักที่ใช้ประจำ

| คำสั่ง | หน้าที่ |
|---|---|
| `npm run check` | รันชุดตรวจสอบครบทั้งหมด (`lint` + `format:check` + `typecheck` + `test` + `build`) **ต้องผ่านก่อน Deploy ทุกครั้ง** |
| `npm run format` | จัดรูปแบบโค้ดทั้งโปรเจกต์ด้วย Prettier |
| `npm test` | รัน Automated Tests (`tests/*.test.mjs`) ด้วย in-memory SQLite และ Mock Stripe |
| `npm run build` | Build หน้าเว็บ `web/admin` (`dist/admin/`) และ `web/kiosk` (`dist/kiosk/`) |
| `npm run pack:windows` | แพ็กชุดติดตั้ง Windows (`release/photobooth-windows-booth.zip`, ไม่ถูก commit ลง Git) |
| `npm run release:publish` | แพ็กและอัปโหลด Windows Release ขึ้น `photobooth.betweensunandmoon.coffee` โดยตรงผ่าน HTTPS |

### การ Deploy เซิร์ฟเวอร์กลางขึ้น VPS (`Host bsm`)

> **ข้อควรระวังบน `Host bsm`:** ห้ามรัน `--profile vps` (Caddy) เพราะ `bsm-costing-nginx-1` ถือพอร์ต 80/443 อยู่แล้ว ให้ใช้ `docker compose up -d --build` (รันที่ `127.0.0.1:8080`) เท่านั้น

```bash
# 1. ตรวจสอบโค้ดและ push ขึ้น Git
npm run check
git push origin main

# 2. ส่งโค้ดเวอร์ชันล่าสุดไป /opt/photobooth-payments และ rebuild container
git archive --format=tar HEAD | ssh bsm "tar -xf - -C /opt/photobooth-payments && cd /opt/photobooth-payments && docker compose up -d --build && docker compose ps"

# 3. ตรวจสอบสถานะเซิร์ฟเวอร์จริง
curl -fsS https://photobooth.betweensunandmoon.coffee/health
```

### ไฟล์ One-Click บนเครื่องตู้ Windows (`C:\photobooth-payments`)

| ไฟล์ | การใช้งาน |
|---|---|
| `Start-PhotoBooth.bat` | เปิดตู้ใช้งาน (ลง Node 22 อัตโนมัติถ้าขาด + สตาร์ต Bridge + Watchdog + เปิด Kiosk เต็มจอ) |
| `Update-PhotoBooth.bat` | อัปเดตซอฟต์แวร์ผ่าน Domain OTA (ตรวจ SHA-256 + Auto-Rollback, ไม่ทับ `.env.agent`) |
| `Doctor-PhotoBooth.bat` | ตรวจสุขภาพเครื่องตู้ทั้งระบบ 1 คลิก |
| `Install-AutoStart.bat` | เปิด/ปิด การเปิด Kiosk อัตโนมัติเมื่อเปิดเครื่อง Windows |
| `Setup-CustomerCloudflare.bat` | ผูก Cloudflare Tunnel ของลูกค้าเอง (ตัวเลือกเสริม แยกจากบัญชีส่วนกลาง) |
| `Stop-PhotoBooth.bat` | ปิดหน้าจอ Kiosk และหยุด Bridge อย่างปลอดภัย |

---

## 6. การป้องกันข้อมูลบวมและการสำรองฐานข้อมูล (Storage Guard & SQLite Backup)

- **ฐานข้อมูลปัจจุบัน:** ใช้ **SQLite (`better-sqlite3`, โหมด `WAL`, `foreign_keys = ON`, `busy_timeout = 5000`)** ที่ `/app/data/photobooth.sqlite` บน Docker Volume ของ `Host bsm` (ยังไม่จำเป็นต้องย้ายไป PostgreSQL `10.0.0.2` จนกว่าจะขยายหลาย VPS พร้อมกัน)
- **ระบบลบภาพอัตโนมัติ 3 ชั้น (`src/server/cleanup.mjs`):**
  1. **ลบตามวันหมดอายุ (`download.retentionDays`):** ลบไฟล์ภาพลูกค้าที่ครบกำหนดทุก 5 นาที โดยเก็บประวัติยอดขาย (`orders`) ไว้ครบถ้วน
  2. **Hard Quota Guard (`MAX_MEDIA_GB`, ค่าเริ่มต้น `150 GB`):** หากภาพลูกค้ารวมเกินเพดาน ระบบจะทยอยลบภาพของรอบถ่ายที่เก่าที่สุดก่อน (**FIFO**) อัตโนมัติเพื่อรับประกันว่าดิสก์จะไม่เต็ม
  3. **Orphan File Sweeper:** กวาดไฟล์ภาพขยะที่ไม่มีการอ้างอิงในฐานข้อมูลและเก่ากว่า 24 ชั่วโมงทิ้งทุกชั่วโมง
- **ระบบสำรองฐานข้อมูลอัตโนมัติ (WAL-Safe Hot Backup — `src/server/backup.mjs`):**
  - สำรองด้วย `db.backup(...)` ของ SQLite โดยตรง (ปลอดภัยขณะระบบกำลังรับเงิน ไม่ต้องหยุดเซิร์ฟเวอร์) ทุก **`BACKUP_INTERVAL_HOURS` (24 ชม.)** เก็บไว้ที่ `/app/data/backups/` และหมุนเก็บย้อนหลังล่าสุด **`BACKUP_RETENTION_COUNT` (14 ไฟล์)**
  - Super Admin สามารถดูพื้นที่ดิสก์คงเหลือ, กด **ล้างภาพเก่ากว่า X วัน (Manual Purge)**, กด **สำรองข้อมูลเดี๋ยวนี้**, และ **ดาวน์โหลดไฟล์ `.sqlite`** ได้จากแท็บ **พื้นที่จัดเก็บ & สำรองข้อมูล** บน Dashboard
  - *(ตัวเลือกเสริม Offsite Backup ไปยัง `10.0.0.2`)* สามารถตั้ง cron บน `Host bsm` sync ไฟล์จาก volume `/var/lib/docker/volumes/photobooth-payments_photobooth_data/_data/backups/` ไปเก็บสำรองบน `10.0.0.2` รายวันได้โดยไม่เพิ่มความเสี่ยงตอนรับชำระเงิน
