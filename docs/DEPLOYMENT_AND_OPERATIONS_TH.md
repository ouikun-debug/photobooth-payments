# คู่มือระบบ Photo Booth Studio — สถาปัตยกรรม, Flow การทำงาน, การ Deploy บน VPS และเครื่องตู้ Windows

เอกสารนี้รวบรวมภาพรวมระบบทั้งหมด, โดเมนและพอร์ตที่ใช้งานจริง, Flow การทำงานตั้งแต่ต้นจนจบ, วิธีการ Deploy และดูแลเซิร์ฟเวอร์กลางบน **`Host bsm` (`2.31.148.2`)** รวมถึงขั้นตอนการติดตั้งลงเครื่องตู้ **Windows** หลายเครื่อง

---

## 1. ภาพรวมระบบและโดเมนที่เกี่ยวข้อง

ระบบถูกออกแบบเป็น **All-in-One Multi-Booth Photobooth Platform** ที่ทำงานแทนซอฟต์แวร์ถ่ายรูปเดิมได้ครบวงจร โดยแยกออกเป็น 2 ฝั่ง:

```
┌────────────────────────────────────────────────────────────────────────────┐
│  1. เซิร์ฟเวอร์กลาง (VPS: Host bsm / 2.31.148.2)                             │
│                                                                            │
│  ลูกค้า (มือถือ) / แอดมิน / ตู้ Windows / Stripe Webhook                     │
│                          │ (HTTPS)                                         │
│                          ▼                                                 │
│             Cloudflare Proxy (SSL: Full Strict)                            │
│                          │ (HTTPS — Wildcard Origin CA)                    │
│                          ▼                                                 │
│      bsm-costing-nginx-1 (พอร์ต 80 / 443 ของเครื่อง bsm)                    │
│        └─ photobooth.betweensunandmoon.coffee ──► 127.0.0.1:8080           │
│                          │                                                 │
│                          ▼                                                 │
│      photobooth-payments-payments-1 (Node.js 22 + Express 5 + SQLite WAL)  │
│        ├─ Admin Dashboard SPA (/)                                          │
│        ├─ Branded Download Portal (/d/:downloadToken)                      │
│        ├─ Stripe PaymentIntent PromptPay + Webhook (/webhooks/stripe)      │
│        └─ Persistent Volume (/app/data: photobooth.sqlite + media/)        │
└────────────────────────────────────────────────────────────────────────────┘
                                   ▲
                                   │ HTTPS + Bearer BOOTH_TOKEN (เฉพาะเครื่อง)
┌──────────────────────────────────┴─────────────────────────────────────────┐
│  2. เครื่องตู้ Windows แต่ละตู้ (booth-01, booth-02, ...)                    │
│                                                                            │
│  Chromium (--kiosk http://127.0.0.1:8181)                                  │
│        └─ React Kiosk Studio (dist/kiosk)                                  │
│              │ (Localhost Only: 127.0.0.1:8181)                            │
│              ▼                                                             │
│  Windows Booth Bridge (src/bridge/index.mjs — ไม่มี native C++ addons)      │
│        ├─ Local Asset Cache (แคชโลโก้/พื้นหลัง/กรอบ PNG ไว้ในเครื่อง)        │
│        ├─ Readiness Preflight & Heartbeat (เช็กเน็ต/กล้อง/ปริ้นเตอร์)       │
│        ├─ Offline Upload Retry Queue (คิวอัปโหลดลงดิสก์ กันเน็ตหลุด)         │
│        ├─ Hybrid Camera Adapter (WebRTC/UVC/Capture Card หรือ USB DSLR)    │
│        └─ Silent Windows Printer (PowerShell .NET PrintDocument)           │
└────────────────────────────────────────────────────────────────────────────┘
```

### ตารางโดเมนและ Endpoint ที่เกี่ยวข้องกับระบบ Photobooth

| รายการ | URL / Address | คำอธิบาย |
|---|---|---|
| **โดเมนหลัก (Admin Dashboard)** | `https://photobooth.betweensunandmoon.coffee/` | หน้าเว็บหลังบ้านจัดการยอดขาย, บูธ, ธีม, กรอบ, คูปอง และบัตรคิว (เข้า `/admin` จะ redirect มา `/` อัตโนมัติ) |
| **Healthcheck** | `https://photobooth.betweensunandmoon.coffee/health` | ตรวจสถานะเซิร์ฟเวอร์และการเชื่อมต่อ SQLite (`{"ok":true,"db":"ok"}`) |
| **Stripe Webhook Endpoint** | `https://photobooth.betweensunandmoon.coffee/webhooks/stripe` | รับ Event ยืนยันการจ่ายเงิน PromptPay และคืนเงินจาก Stripe (ต้องลงทะเบียนใน Stripe Dashboard) |
| **Beam Webhook Endpoint** | `https://photobooth.betweensunandmoon.coffee/webhooks/beam` | รับ `charge.succeeded` / `charge.failed` จาก Beam Lighthouse เมื่อสลับ provider เป็น Beam (ตรวจ `X-Beam-Signature`) |
| **หน้าดาวน์โหลดรูปลูกค้า** | `https://photobooth.betweensunandmoon.coffee/d/<downloadToken>` | Branded Download Portal ที่ลูกค้าสแกน QR จากตู้เพื่อโหลดรูปกรอบ รูปเดี่ยว GIF หรือส่งเข้าอีเมล |
| **API สำหรับเครื่องตู้บูธ** | `https://photobooth.betweensunandmoon.coffee/api/booths/<boothId>/*` | ใช้ใน `CENTRAL_API_URL` ของเครื่อง Windows เพื่อดึงคอนฟิก สร้างออเดอร์ และอัปโหลดรูป |
| **API สำหรับ Admin** | `https://photobooth.betweensunandmoon.coffee/api/admin/*` | ตรวจสอบสิทธิ์ด้วย `HttpOnly; Secure; SameSite=Strict` Cookie หรือ `Bearer ADMIN_TOKEN` |
| **หน้าจอ Kiosk บนเครื่องตู้** | `http://127.0.0.1:8181/` | เปิดด้วย Chromium โหมด `--kiosk` เฉพาะภายในเครื่อง Windows (กัน DNS rebinding เฉพาะ loopback) |

> **หมายเหตุเกี่ยวกับเครื่อง `bsm` (`2.31.148.2`)**
> เครื่องนี้ใช้งานร่วมกับบริการอื่นภายใต้ `*.betweensunandmoon.coffee` ดังนี้:
> - `cost.betweensunandmoon.coffee` → `127.0.0.1:3000` (`bsm-costing-costing-web-1`)
> - `booth.betweensunandmoon.coffee` → `127.0.0.1:3001` (`dslrbooth-app-1`)
> - `delivery.betweensunandmoon.coffee` → `127.0.0.1:3002` (`bsm-delivery-delivery-web-1`)
> - **`photobooth.betweensunandmoon.coffee` → `127.0.0.1:8080` (`photobooth-payments-payments-1`)**
>
> ทั้งหมดวิ่งผ่าน Nginx ตัวเดียวกันคือ **`bsm-costing-nginx-1`** ที่ใช้ Cloudflare Origin CA Wildcard Cert (`*.betweensunandmoon.coffee`) **จึงห้ามรัน Caddy (`--profile vps`) บนเครื่อง `bsm`** เพื่อไม่ให้ชนพอร์ต `80`/`443`

---

## 2a. Beam Checkout QR PromptPay (ช่องทางทางเลือก)

1. ใน Admin (Super Admin) → แท็บ **Releases / OTA** → การ์ด **ช่องทาง PromptPay (Stripe / Beam)** ใส่:
   - Beam Merchant ID
   - API Key
   - Webhook HMAC key (base64 จาก Lighthouse)
   - Environment: Production หรือ Playground
2. ใน [Beam Lighthouse](https://lighthouse.beamcheckout.com/) → Developers → Webhooks ลงทะเบียน URL  
   `https://photobooth.betweensunandmoon.coffee/webhooks/beam`  
   และสมัครอย่างน้อย `charge.succeeded`, `charge.failed`
3. กดบันทึกแล้วเลือกผู้ให้บริการ **Beam** — มีผลกับออเดอร์ PromptPay ใหม่ทั้งระบบทันที (ออเดอร์ Stripe เก่ายัง reconcile ผ่าน Stripe ตามเดิม)
4. Env fallback (ถ้ายังไม่ใส่ใน Dashboard): `BEAM_MERCHANT_ID`, `BEAM_API_KEY`, `BEAM_WEBHOOK_SECRET`, `BEAM_API_BASE_URL`, `PAYMENT_PROVIDER=beam`  
   **ห้าม** ใส่กุญแจ Beam ใน booth `.env.agent` หรือ frontend bundle

---

## 2. การตั้งค่า Cloudflare & Stripe ก่อนเปิดรับเงินจริง

### 2.1 ตั้งค่า Cloudflare DNS & Security
1. เข้า Cloudflare Dashboard ของโดเมน **`betweensunandmoon.coffee`** → เมนู **DNS** → **Records** → กด **Add record**:
   - **Type**: `A`
   - **Name**: `photobooth`
   - **IPv4 address**: `2.31.148.2`
   - **Proxy status**: **Proxied** (เมฆสีส้ม)
2. ตรวจสอบเมนู **SSL/TLS → Overview**: ต้องตั้งเป็น **`Full (strict)`** (ใช้ Wildcard Origin Cert เดิมใน `/opt/bsm-costing/nginx/certs/` ได้เลย)
3. *(แนะนำ)* หากเปิด **Bot Fight Mode** หรือ **Under Attack Mode** บน Cloudflare ให้เพิ่ม **WAF Custom Rule → Skip** สำหรับ `URI Path equals /webhooks/stripe` เพื่อไม่ให้ Cloudflare บล็อก webhook จาก Stripe

### 2.2 ตั้งค่า Stripe PromptPay & Webhook
1. เข้า [Stripe Dashboard](https://dashboard.stripe.com) (เลือกโหมด **Test mode** สำหรับทดสอบ หรือ **Live mode** เมื่อเปิดขายจริง)
2. เปิดใช้งาน **PromptPay** ในเมนู **Settings → Payment methods**
3. คัดลอก **Secret Key** (`sk_test_...` หรือ `sk_live_...`) จาก **Developers → API keys**
4. ไปที่ **Developers → Webhooks → Add endpoint**:
   - **Endpoint URL**: `https://photobooth.betweensunandmoon.coffee/webhooks/stripe`
   - **Events ที่ต้องเลือก (4 ตัว)**:
     - `payment_intent.succeeded`
     - `payment_intent.payment_failed`
     - `payment_intent.canceled`
     - `charge.refunded`
5. คัดลอก **Signing secret** (`whsec_...`) ของ Webhook endpoint ที่สร้าง
6. นำคีย์ทั้งสองไปใส่ใน `/opt/photobooth-payments/.env` บนเครื่อง `bsm` แล้วสั่ง restart container (ดูหัวข้อ 3.2)

### 2.3 ตั้งค่าการส่งอีเมลให้ลูกค้า (Optional)
เลือกใช้ได้อย่างใดอย่างหนึ่งโดยกรอกใน `/opt/photobooth-payments/.env`:
- **Resend (แนะนำ ง่ายสุด)**: ใส่ `RESEND_API_KEY=re_...` และ `EMAIL_FROM="Photo Booth Studio <no-reply@betweensunandmoon.coffee>"`
- **SMTP ทั่วไป (Gmail App Password / Mailgun / Postmark)**: ใส่ `SMTP_HOST`, `SMTP_PORT=587`, `SMTP_SECURE=false`, `SMTP_USER`, `SMTP_PASS`

---

## 3. การ Deploy และดูแลระบบบน VPS (`Host bsm`)

### 3.1 โครงสร้างไฟล์บนเครื่อง `bsm`
- โค้ดและ Docker Compose: `/opt/photobooth-payments/`
- ไฟล์ตัวแปรลับ (สิทธิ์ `600`): `/opt/photobooth-payments/.env`
- คอนฟิก Nginx vhost: `/opt/bsm-costing/nginx/conf.d/photobooth.conf`
- ข้อมูลถาวร (SQLite + รูปกรอบ + รูปลูกค้า): Docker Volume `photobooth-payments_photobooth-data` (mount ที่ `/app/data`)

### 3.2 ดู Admin Token และอัปเดตค่า `.env` (Stripe / Email)
เชื่อมต่อเข้าเครื่อง `bsm` แล้วดูหรือแก้ไขไฟล์ `.env`:

```bash
# ดู ADMIN_TOKEN ที่ระบบสุ่มไว้ตอน deploy
ssh bsm "grep '^ADMIN_TOKEN=' /opt/photobooth-payments/.env"

# แก้ไข .env เพื่อใส่ STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET / Email
ssh bsm "nano /opt/photobooth-payments/.env"

# รีสตาร์ตเฉพาะ container ของ photobooth เพื่อให้ค่าใหม่มีผล
ssh bsm "cd /opt/photobooth-payments && docker compose up -d --force-recreate"
```

### 3.3 วิธีอัปเดตโค้ดเวอร์ชันใหม่ขึ้น `bsm`
จากเครื่อง Mac/Dev ของคุณ (ภายในโฟลเดอร์ repo `photobooth-payments` หลัง `npm run check` และ `git commit` แล้ว):

```bash
# 1. ส่งโค้ดสะอาดจาก Git HEAD ขึ้นไปทับใน /opt/photobooth-payments (ไม่แตะ .env และไม่แตะข้อมูลใน volume)
COMMIT=$(git rev-parse --short HEAD)
git archive --format=tar HEAD | ssh bsm "tar -xf - -C /opt/photobooth-payments"

# 2. Build image ใหม่พร้อมฝัง BUILD_COMMIT ลง /health และรีสตาร์ตเฉพาะบริการ payments (ไม่แตะ Nginx และไม่กระทบเว็บอื่น)
ssh bsm "cd /opt/photobooth-payments && BUILD_COMMIT=$COMMIT docker compose up -d --build"

# 3. ตรวจสุขภาพหลังอัปเดต (ควรเห็น version และ commit ตรงกับ Git HEAD)
ssh bsm "curl -fsS http://127.0.0.1:8080/health && echo ''"
```

### 3.4 คำสั่งตรวจสอบ Log, Nginx และสำรองข้อมูล (Backup)

```bash
# ดู log การทำงานและ webhook แบบเรียลไทม์
ssh bsm "cd /opt/photobooth-payments && docker compose logs -f --tail=100 payments"

# ตรวจสอบและ reload Nginx (หากมีการแก้ photobooth.conf)
ssh bsm "docker exec bsm-costing-nginx-1 nginx -t && docker exec bsm-costing-nginx-1 nginx -s reload"

# สำรองข้อมูลฐานข้อมูล SQLite และโฟลเดอร์รูป (สร้างไฟล์ .tar.gz เก็บไว้ที่ /root/backups)
ssh bsm "mkdir -p /root/backups && docker run --rm -v photobooth-payments_photobooth-data:/data:ro -v /root/backups:/backup alpine tar -czf /backup/photobooth-\$(date +%F-%H%M).tar.gz -C /data ."

### 3.4.1 Off-site encrypted backup design (v1.2.29+)

Local `/root/backups` on the VPS is **not** disaster-recovery complete. Target design:

1. **Nightly snapshot** (cron on VPS): freeze SQLite with `sqlite3 .backup` into a staging dir, then `tar` `photobooth.sqlite*` + `media/` + optional `admin_audit_log` export.
2. **Encrypt before leave-host**: `age -r <backup-pubkey> -o photobooth-YYYYMMDD.tar.gz.age` (or `gpg --recipient`). Never ship plaintext off-box.
3. **Off-site copy**: `rclone copy` / `aws s3 cp` to a second provider (B2/R2/S3) with object-lock or versioning enabled. Keep ≥14 daily + 4 weekly.
4. **Restore drill (quarterly)**: decrypt → restore into a throwaway Docker volume → `PRAGMA integrity_check` + spot-check Admin login + one booth heartbeat row + one download token.
5. **Audit trail**: privileged Admin writes append to `admin_audit_log` (migration v9). Export with backups; app code must never UPDATE/DELETE audit rows.

Until off-site sync is automated, treat VPS disk failure as data-loss risk for guest media older than the last manual tar.
```

---

## 4. การ Deploy ลงเครื่องตู้ Windows แบบ One-Click (รองรับหลายเครื่อง + Windows ทุกรุ่น)

เครื่องตู้ Windows แต่ละเครื่องจะรัน **Windows Booth Bridge (`src/bridge/`)** ที่น้ำหนักเบา (มี dependency แค่ `express` ตัวเดียว **ไม่มี `better-sqlite3` หรือ native C++ addons** จึงไม่ต้องลง Visual Studio Build Tools และไม่ต้องลง Docker บนเครื่องตู้)

### 4.1 ติดตั้งเครื่องตู้ Windows ใหม่ด้วยคำสั่งเดียวผ่านโดเมน (พิมพ์แค่ชื่อตู้ — ไม่ต้องใช้ Git, ไม่ต้องใช้ USB)

1. เข้า Admin Dashboard → แท็บ **อัปเดต & เวอร์ชันตู้** → กดปุ่ม **สร้างคำสั่งติดตั้งเครื่องใหม่ (พิมพ์แค่ชื่อตู้)** เพื่อรับคำสั่งที่มีโค้ดฝัง (`?code=PB-XXXX-XXXX`)
2. เปิด **PowerShell** บนเครื่อง Windows 10 (Home/Pro/LTSC) หรือ Windows 11 เครื่องใหม่ (แนะนำ Run as Administrator) แล้ววางคำสั่งเดียว:

```powershell
irm "https://photobooth.betweensunandmoon.coffee/install.ps1?code=PB-XXXX-XXXX" | iex
```

**คำสั่งซ่อมแยกชิ้น (ตู้ที่ติดตั้งแล้ว — คัดลอกได้จาก Admin → อัปเดต & เวอร์ชันตู้):**

```powershell
# อัปเดตเวอร์ชันอย่างเดียว (เทียบเท่า Update-PhotoBooth.bat — ไม่แตะ SSH)
irm "https://photobooth.betweensunandmoon.coffee/update.ps1" | iex

# เปิด/ซ่อม Remote SSH 24/7 อย่างเดียว (ต้อง Accept UAC — ไม่แตะเวอร์ชัน/Kiosk)
irm "https://photobooth.betweensunandmoon.coffee/ssh.ps1" | iex
```

สคริปต์ Install จะทำงานให้อัตโนมัติครบทุกขั้นตอนแบบ **One-Click ProvisionAll (Idempotent — รันซ้ำได้ตลอด)** โดยไม่ต้องตั้งค่าเอง:
1. ถามแค่ **ชื่อตู้ (Booth Name)** ช่องเดียว (หรือใช้ `.env.agent` เดิมอัตโนมัติหากเป็นการติดตั้งทับเครื่องเดิม) แล้วเรียก `POST /api/public/booths/provision` สร้าง `BOOTH_ID` + `BOOTH_TOKEN` (สิทธิ์เฉพาะเครื่องเดียว ไม่มีคีย์เซิร์ฟเวอร์)
2. ดาวน์โหลดชุดติดตั้งล่าสุดจาก `https://photobooth.betweensunandmoon.coffee/api/booths/<id>/releases/...` พร้อมตรวจ **SHA-256 Checksum**, แตกไฟล์ลง `C:\photobooth-payments`, เรียก `Unblock-File`, และเขียน `.env.agent` แบบ UTF-8 without BOM
3. **ขอสิทธิ์ UAC (Administrator) อัตโนมัติครั้งเดียว** (ส่งผ่าน `PB_BOOTH_ID`/`PB_BOOTH_TOKEN`/`PB_INSTALL_DIR`/`PB_CENTRAL_URL` ผ่าน temporary `-HandoffFile` ที่ลบทิ้งทันทีหลังอ่าน) แล้วรัน `-Action ProvisionAll -AutoInstall` ครบ 6 ขั้นตอน:
   - ติดตั้ง/ตรวจ **Node.js 22 LTS** + Bridge dependencies (`express`)
   - ติดตั้ง/ซ่อม **OpenSSH Server (`sshd`)** + เปิด Firewall TCP `22` + เขียน **`SUPPORT_SSH_PUBLIC_KEYS`** (Public Key เท่านั้น) ลง `C:\ProgramData\ssh\administrators_authorized_keys` (ล็อกสิทธิ์ `icacls`) + ยืนยัน `127.0.0.1:22 LISTENING`
   - ติดตั้ง **`digiCamControl`** (`dukus.digiCamControl` via `winget` หรือ direct installer) เพื่อให้มี `CameraControl.Devices.dll` + native Nikon/Canon modules; ถ้ามี `pb-camera-daemon` จะคอมไพล์/เปิด Hidden บน `http://127.0.0.1:5514` และหยุด `CameraControl.exe` (USB free) — มิฉะนั้นตั้ง `settings.xml` (`UseWebserver=true`, `WebserverPort=5513`, `StartMinimized=true`), เปิด `/minimized` และตรวจ `http://127.0.0.1:5513/?slc=list&param1=cameras` (`HTTP 200`)
   - ลงทะเบียน **`PhotoBooth-RemoteSSH`** (`ONSTART`, `SYSTEM`, `RestartCount=999`) เปิด 24/7 Cloudflare SSH Tunnel แยกอิสระจาก Kiosk/Bridge
   - ปรับแต่ง **Windows Kiosk Stability Tuning**: ตั้ง Power Plan เป็น **High Performance**, ปิด Sleep/Hibernate/Disk spin-down บน AC, และ **ปิด USB Selective Suspend** (AC/DC) ป้องกันกล้อง DSLR/ปริ้นเตอร์หลุด + ลงทะเบียน Kiosk Auto-Start
   - รัน **Full-System Diagnostic Engine (`Invoke-Doctor`)** อัตโนมัติ แสดง Scorecard `[PASS]/[WARN]/[FAIL]` ภาษาไทยพร้อมวิธีแก้ และส่งรายงาน JSON ขึ้น `POST /api/booths/:id/diagnostics`

### 4.2 ไฟล์ One-Click ที่มีในโฟลเดอร์เครื่องตู้ Windows

| ไฟล์ | หน้าที่ |
|---|---|
| **`Setup-OneClick.bat`** | **ติดตั้ง/ซ่อมระบบครบวงจร 1 คลิก (`-Action ProvisionAll`)** — ขอสิทธิ์ UAC อัตโนมัติ, ตรวจ Node 22 + `.env.agent`, ซ่อม `sshd` + Firewall 22 + Support SSH Keys, ติดตั้ง/เปิด `digiCamControl` พอร์ต `5513`, ลงทะเบียน `PhotoBooth-RemoteSSH` 24/7, ปิด Sleep/USB Selective Suspend, ตั้ง Kiosk Auto-Start และรัน Doctor Scorecard ปิดท้าย (Idempotent รันซ้ำได้ตลอด) |
| **`Start-PhotoBooth.bat`** | **ดับเบิลคลิกเปิดตู้** — ตรวจ/ติดตั้ง Node.js 22, Wizard ตั้งค่าครั้งแรก, เช็กเวอร์ชัน, ปิดโปรเซสค้างพอร์ต `8181`, สตาร์ต Bridge พร้อม Watchdog รีสตาร์ตเอง และเปิด Chrome/Edge เต็มจอ `--kiosk` |
| **`Update-PhotoBooth.bat`** | **อัปเดตผ่าน Domain OTA (SHA-256 + Auto-Rollback)** — ดึงเวอร์ชันล่าสุดจากโดเมนด้วย `BOOTH_TOKEN` (ห้ามอัปเดตระหว่างลูกค้ากำลังถ่าย), แบ็กอัปเวอร์ชันเดิมลง `data\backup-prev\`, สลับไฟล์โดยไม่แตะ `.env.agent`/`data\bridge\`, ทดสอบสตาร์ต 15 วิ ถ้าพังจะ **Rollback กลับเวอร์ชันเดิมอัตโนมัติ** (รองรับ Git/USB ZIP เป็นโหมดสำรอง) |
| **`Setup-CustomerCloudflare.bat`** | **ผูก Cloudflare Tunnel ของลูกค้าเอง (Zero-Trust Isolation)** — ติดตั้ง `cloudflared` และลงทะเบียนเป็น Windows Service ด้วย Tunnel Token จาก **บัญชี Cloudflare ของลูกค้าเองเท่านั้น** ไม่มีสิทธิ์และไม่ยุ่งกับบัญชี `betweensunandmoon.coffee` ของเรา |
| **`Doctor-PhotoBooth.bat`** | **ตรวจสุขภาพเครื่องตู้เต็มระบบ 1 คลิก (`Full System Diagnostic Scorecard`)** — ตรวจนับกล้อง Webcam + DSLR USB PTP + digiCamControl `5513`, จับโปรเซสแย่งกล้อง (`LumaBooth`/`dslrBooth`/`EOSUtility`/`Lightroom`/`CaptureOne`/`ms-teams`) พร้อม PID, จับ Config Mismatch, นับเครื่องพิมพ์จริง/จำลอง + Default + Print Spooler + คิวค้าง, ตรวจพอร์ต `22`/`5513`/`8181` + `PhotoBooth-RemoteSSH`, ตรวจ Central Auth/Version + คำสั่ง SSH, พิมพ์สรุป `PASS | WARN | FAIL` พร้อมวิธีแก้ 1 บรรทัด และส่ง JSON ขึ้นเซิร์ฟเวอร์กลาง (`POST /api/booths/:id/diagnostics`) |
| **`Install-AutoStart.bat`** | สร้างหรือยกเลิกทางลัดใน `shell:startup` (หรือ `CommonStartup` เมื่อเป็น Admin) ให้เปิด Kiosk อัตโนมัติทุกครั้งที่เปิดเครื่อง Windows |
| **`Stop-PhotoBooth.bat`** | ปิดหน้าจอ Kiosk และหยุด Booth Bridge อย่างปลอดภัยในคลิกเดียว (ไม่แตะและไม่ตัด `PhotoBooth-RemoteSSH` 24/7) |

---

### 4.3 วิธีออกเวอร์ชันใหม่ (Release & Publish ผ่านโดเมน — ไม่เก็บไฟล์ใหญ่ใน Git)

เพื่อไม่ให้ไฟล์ `.zip` / `.msi` / `.exe` ไปทำให้ Git repo ใหญ่เกินลิมิต (Git Large File) เราแยกขั้นตอนปล่อยเวอร์ชันออกจากการ `git push`:

```bash
# บนเครื่อง Dev: แพ็กไฟล์ Windows Bundle (~2-4 MB ลง release/ ที่ถูก gitignore)
# และอัปโหลดตรงผ่าน HTTPS ขึ้น https://photobooth.betweensunandmoon.coffee/api/admin/releases
npm run release:publish

# หรือระบุ channel (stable / beta) และ release notes:
RELEASE_CHANNEL=beta RELEASE_NOTES="ทดสอบฟิลเตอร์ใหม่" npm run release:publish
```

จากนั้นใน Admin Dashboard แท็บ **อัปเดต & ตัวติดตั้ง Windows** จะเห็นเวอร์ชันใหม่ + เลข SHA-256 ทันที และสามารถควบคุมทั้งระบบจากส่วนกลางได้ดังนี้:
- **สั่งอัปเดต / Rollback ทั้งระบบ (`Fleet OTA Push`)**: เลือกเวอร์ชันล่าสุดหรือเวอร์ชันเก่ากว่า (สำหรับ Rollback) และกดสั่งทั้งระบบหรือกรองตาม Channel (`stable`/`beta`) ตู้ Windows ที่เปิด `AUTO_OTA_UPDATE=true` (ค่าเริ่มต้น) จะรอจนหน้าจอว่าง (`welcome` และไม่มี `activeOrderId`) แล้วดาวน์โหลด ตรวจ SHA-256 ทดสอบสตาร์ต 15 วิ และรีสตาร์ต Kiosk กลับมาอัตโนมัติ (หากไม่ผ่านจะ Rollback + รีสตาร์ตเวอร์ชันเดิมพร้อมส่งแจ้งเตือนกลับมาที่ Admin)
- **แพตช์ฉุกเฉิน (`Emergency Push`)**: สิทธิ์ Super Admin สามารถบังคับอัปเดตตู้ที่ตั้ง `AUTO_OTA_UPDATE=false` ได้ทันทีเมื่อตู้ว่าง
- **พักรับชำระเงินฉุกเฉิน (`Emergency Maintenance Switch`)**: กดหยุดรับออเดอร์ PromptPay ใหม่ฝั่งเซิร์ฟเวอร์ทันที (`HTTP 503 payments_paused`) พร้อมข้อความแจ้งลูกค้าหน้าตู้ระหว่างรอแพตช์ โดยไม่ขัดจังหวะลูกค้าที่จ่ายเงินแล้วกำลังถ่ายรูปอยู่

> **การแยก Cloudflare ของลูกค้า (Customer Cloudflare Isolation & White-Label):**
> - **ค่าเริ่มต้น**: ตู้ลูกค้าเชื่อมแบบ Outbound HTTPS มาที่ `photobooth.betweensunandmoon.coffee` ด้วย `BOOTH_TOKEN` เท่านั้น ไม่ต้องมี Cloudflare อะไรบนเครื่องตู้เลย
> - **ถ้าลูกค้าต้องการรีโมตเข้าตู้ตัวเอง**: ให้ลูกค้ารัน `Setup-CustomerCloudflare.bat` (Run as administrator) แล้วใส่ Tunnel Token จากบัญชี Cloudflare Zero Trust ของลูกค้าเอง
> - **Remote SSH 24/7 ฝังระดับเครื่อง (แยกจาก Kiosk & Bridge, ตั้งแต่ `v1.2.14`, แข็งแรงขึ้นใน `v1.2.35` / `v1.2.38` — Senior invariant)**: รัน `Install-AutoStart.bat` / `irm …/ssh.ps1 | iex` / `-Action InstallRemoteSsh` **Run as Administrator** เพื่อฝัง:
>   1. **`PhotoBooth-RemoteSSH`** — `AtStartup` + `SYSTEM` + `RestartCount=999` (รีทุก 1 นาทีถ้าโปรเซสตาย) + trigger ซ้ำทุก 2 นาที + `ExecutionTimeLimit=0` รัน `scripts/remote-ssh-tunnel.ps1` เปิดเฉพาะ **`ssh://localhost:22`**
>   2. **`PhotoBooth-RemoteSSH-Guard`** — งานสั้นทุก 2 นาที สั่ง `Start-ScheduledTask PhotoBooth-RemoteSSH` บังคับให้กลับมาถ้าถูกหยุด
>   - Mode A: `CF_SSH_TUNNEL_TOKEN` + `CF_SSH_HOSTNAME` / Mode B: Quick Tunnel — รายงาน Admin ผ่าน `POST /api/booths/:id/remote-access`
>   - **ห้าม** `Stop-ScheduledTask` ทั้งสองงานตอน Update/Stop; ใช้ `bin\cloudflared-remote-ssh.exe` แยก
>   - **`v1.2.38`**: `Ensure-RemoteSshAlwaysOnline` ตรวจว่าฝังเครื่องครบ แล้วซ่อม/สตาร์ทตอน **เริ่ม Kiosk** และ **ก่อน OTA หยุด Bridge** — SSH ต้องรอดแม้ Bridge/Kiosk/กล้องพัง
> - **Remote Self-Healing ผ่าน Heartbeat (ไม่ต้องใช้ SSH, ตั้งแต่ `v1.2.22`)**: หาก `sshd` ค้าง `StartPending` หรือมีโปรแกรมแย่งกล้อง (`LumaBooth` / `dslrBooth` / `EOSUtility`) แอดมินสามารถสั่งจาก Admin Dashboard (แท็บ **จัดการเครื่องบูธ** หรือ **แจ้งเตือน & Log → ฮาร์ดแวร์**) ได้ 3 คำสั่งที่อนุญาตเฉพาะรายการพร้อมหน้าต่างยืนยัน: **ปิดโปรแกรมแย่งกล้อง** (`close_camera_conflicts` พร้อมสำรอง Auto-Start ลง `data\bridge\startup-backup.json`), **ซ่อม OpenSSH พอร์ต 22** (`repair_ssh` แก้ `StartPending` + ACL โดยไม่รัน MSI ทับ Inbox `sshd` กัน error `1603`), และ **รีสตาร์ท Kiosk** (`restart_kiosk` โดยคง `PhotoBooth-RemoteSSH` ไว้)
> - **ถ้าลูกค้าต้องการโดเมนดาวน์โหลดรูปเป็นชื่อร้านตัวเอง**: ลูกค้าตั้ง CNAME ใน Cloudflare ของเขาเอง + กรอก `https://photo.customershop.com` ในช่อง **โดเมนดาวน์โหลดของลูกค้าเอง** ของเครื่องบูธนั้นใน Admin Dashboard (QR บนตู้จะออกเป็นโดเมนของร้านลูกค้าทันที)

---

### 4.3 แหล่งดาวน์โหลดโปรแกรมที่เกี่ยวข้อง (กรณีติดตั้งเองหรือเครื่องไม่มีอินเทอร์เน็ตบางส่วน)

| โปรแกรม | จำเป็นไหม? | แหล่งดาวน์โหลดอย่างเป็นทางการ |
|---|---|---|
| **Node.js 22 LTS** (`>= 22.5`) | **จำเป็น** *(สคริปต์ติดตั้งให้อัตโนมัติได้)* | [https://nodejs.org/en/download](https://nodejs.org/en/download) (เลือก v22 LTS Windows Installer `.msi` `x64` หรือ `ARM64`) |
| **Google Chrome** *(หรือใช้ Edge ที่มากับเครื่อง)* | **แนะนำ** | [https://www.google.com/chrome/](https://www.google.com/chrome/) |
| **Git for Windows** | **ไม่จำเป็น** (ใช้เฉพาะกรณีอยากอัปเดตผ่าน `git pull`) | [https://git-scm.com/download/win](https://git-scm.com/download/win) |
| **digiCamControl** | **เฉพาะตู้ที่ใช้กล้อง USB DSLR ตรง** | [https://digicamcontrol.com/download](https://digicamcontrol.com/download) (เปิด Webserver พอร์ต `5513`) |
| **ไดรเวอร์ปริ้นเตอร์ความร้อน** | **เฉพาะตู้ที่มีปริ้นเตอร์** | เว็บผู้ผลิต เช่น DNP DS-RX1HS / HiTi / Canon Selphy (ตั้งขนาดกระดาษ `4x6` หรือ `2x6 cut` ใน Printer Preferences) |

---

### 4.4 รายละเอียดความแตกต่างระหว่าง Windows แต่ละรุ่นที่สคริปต์จัดการให้แล้ว

1. **Windows 10 LTSC / Windows 10 รุ่นเก่าที่ไม่มี `winget` vs Windows 11**:
   - สคริปต์จะลองติดตั้ง Node.js 22 ผ่าน `winget` ก่อน แต่ถ้าไม่มี `winget` จะสลับไป **ดาวน์โหลด `.msi` ตรงจาก `https://nodejs.org/dist/`** (เลือก `x64` หรือ `arm64` ตามเครื่องอัตโนมัติ) พร้อมบังคับเปิด TLS 1.2 สำหรับ Windows 10 รุ่นเก่า
2. **PowerShell 5.1 (ติดมากับ Win10/11) vs PowerShell 7 (`pwsh`)**:
   - สคริปต์ `scripts/windows-bootstrap.ps1` เขียนให้รองรับ PowerShell 5.1 ขึ้นไปทั้งหมด และเขียนไฟล์ `.env.agent` แบบ **UTF-8 without BOM** (กันบั๊กคลาสสิกของ PS 5.1 ที่ใส่ BOM จน Node `--env-file` อ่านคีย์บรรทัดแรกไม่ได้)
   - การพิมพ์เงียบใน `src/bridge/printer.mjs` เรียก `powershell.exe` (5.1) เสมอ เพราะมี `.NET System.Drawing.Printing` ติดตั้งในตัวทั้ง Win10 และ Win11 (พร้อมตรวจ `PrinterSettings.IsValid` และหมุนแนวตั้ง/แนวนอนอัตโนมัติตามสัดส่วนรูป)
3. **PowerShell ExecutionPolicy & ภาษาไทยในหน้าต่าง CMD**:
   - ไฟล์ `.bat` ทุกตัวตั้ง `chcp 65001` (UTF-8) และเรียก `-ExecutionPolicy Bypass` ให้เอง จึงดับเบิลคลิกได้เลยไม่ต้องไปแก้ policy ของ Windows
4. **ตำแหน่งติดตั้ง Chrome / Edge ที่ต่างกันในแต่ละเครื่อง**:
   - สคริปต์ไล่หาอัตโนมัติทั้ง 6 ตำแหน่ง (`Program Files`, `Program Files (x86)`, `%LOCALAPPDATA%` แบบ per-user, Edge 64/32-bit, Brave) และรองรับการระบุ `BROWSER_PATH=` เองใน `.env.agent`
5. **จอ High-DPI (125% / 150% บนจอ Touch/Surface)**:
   - หากหน้าจอ Kiosk ดูซูมเกินไป ให้ใส่ `KIOSK_SCALE_FACTOR=1` ใน `.env.agent`
6. **สิทธิ์กล้องใน Windows 10/11 Privacy**:
   - Chrome Kiosk เปิด flag `--use-fake-ui-for-media-stream` เพื่อไม่ให้ขึ้นป๊อปอัปถามสิทธิ์ แต่ต้องเปิดสวิตช์ **Settings → Privacy & security → Camera → Let desktop apps access your camera** บน Windows ด้วย
7. **การตรวจว่าโปรแกรมบนตู้เป็นเวอร์ชันล่าสุดหรือยัง**:
   - ทั้งเซิร์ฟเวอร์กลาง (`/health` ส่ง `version` + `commit`) และเครื่องตู้ (`version.json` / `src/bridge/index.mjs`) เก็บเลขเวอร์ชันตรงกัน ทุกครั้งที่เปิด `Start-PhotoBooth.bat` หรือ `Doctor-PhotoBooth.bat` ระบบจะเทียบเวอร์ชันกับเซิร์ฟเวอร์กลางให้ทันทีและแจ้งเตือนหากเครื่องตู้เก่ากว่า

### 4.5 ตัวอย่างไฟล์ `.env.agent` แยกเฉพาะแต่ละเครื่องตู้

```env
CENTRAL_API_URL=https://photobooth.betweensunandmoon.coffee
BOOTH_ID=booth-01
BOOTH_TOKEN=วาง_BOOTH_TOKEN_ของเครื่องนี้ที่นี่
LOCAL_PORT=8181
BRIDGE_DATA_DIR=./data/bridge

# ชื่อปริ้นเตอร์ใน Windows (ปล่อยว่าง = ใช้ Default Printer ของ Windows)
PRINTER_NAME=
PRINT_DRY_RUN=false

# ตั้งค่ากล้อง USB DSLR (ใส่เฉพาะกรณีเลือกโหมด dslr ใน Admin Dashboard)
DSLR_API_URL=http://127.0.0.1:5513
DSLR_HEADLESS_URL=http://127.0.0.1:5514
DSLR_PROVIDER=auto
DSLR_CAPTURE_DIR=
DSLR_CAPTURE_CMD=

# ตั้งค่าเสริมสำหรับ Windows (เว้นว่างได้)
BROWSER_PATH=
KIOSK_SCALE_FACTOR=
BOOTH_BUNDLE_URL=
```

---

## 5. ระบบบัญชีเจ้าของตู้ (Owner Dashboard) และการลงทะเบียนตู้ด้วยตัวเอง

เซิร์ฟเวอร์กลาง `https://photobooth.betweensunandmoon.coffee` รองรับสิทธิ์ 2 ระดับแยกขาดกัน โดยยังคงรับชำระเงิน PromptPay ผ่านบัญชี **Stripe ส่วนกลาง** และสรุปยอดแยกตามเจ้าของตู้ให้อัตโนมัติ:

### 5.1 ฝั่ง Super Admin (เจ้าของแพลตฟอร์มส่วนกลาง)
1. ล็อกอินที่หน้าแรกโดยเลือกแท็บ **Super Admin** แล้วใส่ `ADMIN_TOKEN`
2. ไปที่แท็บ **เจ้าของตู้ & รหัสเปิดใช้งาน** → กดสร้าง **รหัสเปิดใช้งาน (Activation Code)** เช่น `PB-XXXX-XXXX` (กำหนดจำนวนตู้ที่ผูกได้สูงสุดและวันหมดอายุได้)
3. กดปุ่ม **คัดลอกข้อความเชิญ** ส่งให้ลูกค้าที่ซื้อหรือเช่าตู้
4. สามารถดูยอดขายรวมแยกตามเจ้าของตู้ (สำหรับสรุปโอนเงินจาก Stripe ส่วนกลาง) และกด **ระงับสิทธิ์ / เปิดใช้งาน** บัญชีเจ้าของตู้ได้ทันที (มีผลทันทีกับเซสชันที่ล็อกอินค้างอยู่)

### 5.2 ฝั่งเจ้าของตู้ (ลูกค้าที่ซื้อ/เช่าตู้)
1. เข้า `https://photobooth.betweensunandmoon.coffee` → เลือกแท็บ **ลงทะเบียนตู้ใหม่**
2. กรอก **รหัสเปิดใช้งาน (`PB-XXXX-XXXX`)**, อีเมล, รหัสผ่าน (อย่างน้อย 8 ตัวอักษร), ชื่อร้าน และชื่อเครื่องบูธ → กด **สร้างบัญชีและผูกตู้ทันที**
3. ระบบจะสร้างบัญชี + ผูกตู้ให้อัตโนมัติ และแสดงหน้าต่าง **`BOOTH_TOKEN` พร้อมคำสั่งติดตั้ง Windows 1 บรรทัด** ให้คัดลอกไปวางใน PowerShell บนเครื่องตู้ได้ทันที
4. เจ้าของตู้สามารถล็อกอินเข้า **Owner Dashboard ส่วนตัว** เพื่อ:
   - ดูยอดขาย, ออเดอร์ และ Export CSV **เฉพาะตู้ของตัวเอง** (ไม่เห็นข้อมูลของเจ้าอื่นเด็ดขาด)
   - ปรับแต่งธีมหน้าจอ Kiosk, ข้อความ, โดเมนดาวน์โหลด, หมุน `BOOTH_TOKEN`, กดแจ้งอัปเดต OTA หรือผูกเครื่องบูธเพิ่มด้วยรหัสเปิดใช้งานใหม่
   - สร้างหมวดหมู่/กรอบรูป, ตั้งราคา, ออกคูปอง และออกบัตรคิวเฉพาะร้านตัวเอง (คูปอง/บัตรคิวของร้านหนึ่งไม่สามารถนำไปใช้ข้ามร้านอื่นได้)

---

## 6. Flow การทำงานทั้งหมดของระบบ (End-to-End Flows)

### 5.1 Flow ฝั่งแอดมิน: ตั้งค่าระบบและควบคุมหลายเครื่องจากระยะไกล

```
แอดมินเปิด https://photobooth.betweensunandmoon.coffee/
  │
  ├─ 1. ล็อกอินด้วย ADMIN_TOKEN ──► เซิร์ฟเวอร์ออก HttpOnly; Secure; SameSite=Strict Cookie
  │
  ├─ 2. แท็บ "เครื่องบูธ & ธีม Kiosk"
  │     ├─ ลงทะเบียนเครื่องใหม่ (ได้ BOOTH_TOKEN) / ปิดใช้งาน / Rotate Token
  │     ├─ ตั้งค่า Global Default หรือOverride เฉพาะเครื่อง (Per-Booth):
  │     │    • แบรนด์, โลโก้, ภาพพื้นหลัง, ชุดสี (Primary/Secondary/Background/Text)
  │     │    • หน้า Welcome (หัวข้อ, คำอธิบาย, ข้อความ/สี/ตำแหน่งปุ่มเริ่ม)
  │     │    • ป๊อปอัปโปรโมชัน (รูป + ข้อความ + ปุ่มปิด)
  │     │    • หน้าแนะนำวิธีใช้งาน (Tutorial Steps เปิด/ปิดได้)
  │     │    • โหมดสตูดิโอ (เวลานับถอยหลัง, เปิด/ปิด Retake, ฟิลเตอร์, GIF, กล้อง WebRTC/DSLR, Idle Reset)
  │     │    • ตั้งค่าปริ้นเตอร์ (เปิด/ปิด, ชื่อปริ้นเตอร์, ขนาดกระดาษ 4x6 / 2x6)
  │     │    • ตั้งค่าหน้าดาวน์โหลด (ข้อความท้ายหน้า, เปิด/ปิดส่งอีเมล, จำนวนวันเก็บรูป)
  │     └─ เครื่องตู้ทุกเครื่องจะดึงคอนฟิกใหม่ไปอัปเดตอัตโนมัติภายใน 60 วินาที
  │
  ├─ 3. แท็บ "หมวดหมู่ & กรอบรูป"
  │     ├─ สร้างหมวดหมู่และราคา (หน่วยบาท แปลงเก็บเป็นสตางค์จำนวนเต็มบนเซิร์ฟเวอร์)
  │     │    เช่น Classic 4-Cut ฿100, ปริ้นเพิ่มได้ใบละ +฿50 สูงสุด 5 ใบ
  │     └─ สร้างกรอบรูปด้วย Visual Slot Editor:
  │          • เลือก Preset (2x6 Strip 4 ช่อง, 4x6 Grid 2x2, 4x6 Double, 4x6 Portrait)
  │          • อัปโหลดไฟล์ PNG กรอบโปร่งใส (Transparent Overlay)
  │          • คลิกปรับพิกัด X, Y, กว้าง, สูง, มุมหมุน ของแต่ละช่องรูป
  │          • เลือกได้ว่าจะให้กรอบนี้แสดงทุกเครื่อง หรือเฉพาะบางเครื่องบูธ
  │
  ├─ 4. แท็บ "คูปอง & บัตรคิว QR"
  │     ├─ สร้าง Voucher: ฟรี 100% / ลดเป็นบาท / ลดเป็น % + จำกัดจำนวนครั้ง + วันหมดอายุ
  │     └─ ออกบัตรคิวแคชเชียร์ (Cashier Ticket QR) ทีละ 1–50 ใบ (กำหนดหมวดหมู่/แถมใบปริ้น)
  │          พร้อมหน้าจัดเลย์เอาต์สำหรับสั่งพิมพ์ (`window.print()`) แจกหน้าเคาน์เตอร์
  │
  └─ 5. แท็บ "ภาพรวม & ยอดขาย" (Executive Analytics & Mobile Hybrid UX)
        ├─ เลือกช่วงวันด่วน (วันนี้ / เมื่อวาน / 7 วัน / 30 วัน / เดือนนี้) ตามเวลาไทย UTC+7 + ตัวกรองแบบพับได้บนมือถือ
        ├─ ดูกราฟแนวโน้มรายวัน & ช่วงเวลาขายดี 24 ชม. (Peak Hours), อันดับกรอบรูปขายดี, อันดับจุดตั้งตู้ (`location`) และ Walk-in Funnel
        ├─ ติดตามยอดสแกน QR เปิดหน้าดาวน์โหลด (`portal_views`), ยอดดาวน์โหลดไฟล์จริง (`?download=1`) และยอดส่งอีเมล
        ├─ ดูภาพหน้าตู้เพื่อความปลอดภัย (PDPA Opt-in Security Snapshots) พร้อมลบรายใบและหมดอายุอัตโนมัติ (ปิดไว้เป็นค่าเริ่มต้น)
        ├─ จัดการกรณีผิดปกติ (paid_after_cancel / failed): กด Retry หรือ Mark Refunded
        └─ Export รายการออเดอร์เป็นไฟล์ CSV (รองรับภาษาไทยใน Excel + กัน CSV formula injection)
```

> **เอกสารเพิ่มเติมด้าน Analytics, PDPA Snapshots, iPhone UX และ Web Performance**: ดูรายละเอียดเชิงเทคนิคและชุดทดสอบทั้งหมดใน [`docs/ANALYTICS_MOBILE_UX_AND_PERFORMANCE_TH.md`](./ANALYTICS_MOBILE_UX_AND_PERFORMANCE_TH.md)

---

### 5.2 Flow ฝั่งลูกค้าหน้าตู้ Kiosk (7 หน้าจอครบวงจร)

```
[Preflight Check] Booth Bridge เช็กเน็ตถึงเซิร์ฟเวอร์กลาง + กล้องพร้อม
   ├─ ถ้าไม่พร้อม ──► แสดงหน้าจอพักเครื่องชั่วคราว (ห้ามลูกค้าสแกนจ่ายเงินตอนเครื่องไม่พร้อม)
   └─ ถ้าพร้อม ────► เข้าหน้าจอที่ 1
         │
         ▼
[หน้าจอ 1: Welcome] แสดงธีม/โลโก้/พื้นหลังของร้าน + (Optional) ป๊อปอัปโปรโมชัน
         │ แตะ "เริ่มถ่ายรูป"
         ▼
[หน้าจอ 2: Tutorial] (Optional) แสดงขั้นตอนการใช้งานตามที่ตั้งไว้ใน Admin
         │
         ▼
[หน้าจอ 3: Select Frame & Extra Prints]
  • เลือกหมวดหมู่กรอบ + เลือกลายกรอบ (เห็นตัวอย่างช่องรูป + Overlay ที่แคชไว้ในเครื่อง)
  • กด +/- เพิ่มจำนวนใบปริ้น (ระบบคำนวณยอดประมาณการให้เห็นทันที)
         │ แตะ "ดำเนินการชำระเงิน"
         ▼
[หน้าจอ 4: 3-Way Paywall] (เซิร์ฟเวอร์คำนวณราคาสุทธิเป็นสตางค์เสมอ)
  ├── ช่องทาง A: PromptPay Inline QR
  │     • Bridge ส่ง order ไปเซิร์ฟเวอร์กลาง → สร้าง Stripe PaymentIntent (THB PromptPay)
  │     • แสดง QR code ตรงกลางหน้าจอ Kiosk (ไม่มี popup ออกนอกเบราว์เซอร์) พร้อมเวลานับถอยหลัง
  │     • ลูกค้าสแกนจ่ายด้วยแอปธนาคาร → Stripe ยิง Signed Webhook เข้า /webhooks/stripe
  │     • Kiosk poll สถานะทุก 1.5 วิ พอเห็น `paid` → ปลดล็อกเข้าหน้าถ่ายรูปทันที!
  ├── ช่องทาง B: โค้ดส่วนลด (Voucher)
  │     • ลดบางส่วน → คำนวณยอดใหม่และสร้าง PromptPay QR ยอดหลังหักส่วนลด
  │     • ฟรี 100% → ตัดสิทธิ์แบบ Atomic Transaction และข้ามไปหน้าถ่ายรูปทันที
  └── ช่องทาง C: สแกนบัตรคิวแคชเชียร์ (Cashier Ticket QR)
        • ชู QR บัตรคิวหน้ากล้อง (jsQR) หรือยิงบาร์โค้ด/พิมพ์รหัส `TKT-...`
        • ตัดสิทธิ์ใช้ครั้งเดียวแบบ Atomic Transaction และเข้าหน้าถ่ายรูปทันที
         │
         ▼
[หน้าจอ 5: Capture Studio]
  • แจ้งสถานะออเดอร์เป็น `capturing`
  • แสดงภาพ Live Preview จากกล้อง + นับถอยหลัง + เอฟเฟกต์แฟลช ถ่ายจนครบจำนวนช่องของกรอบ
  • รองรับทั้งกล้อง WebRTC/UVC/HDMI Capture Card และกล้อง USB DSLR ผ่าน Bridge
         │
         ▼
[หน้าจอ 6: Review, Per-Photo Retake & Filters]
  • เรนเดอร์ตัวอย่างรูปในกรอบจริงแบบเรียลไทม์
  • แตะที่รูปใดก็ได้เพื่อ **ถ่ายซ่อมเฉพาะรูปนั้น (Retake)** โดยไม่ต้องถ่ายใหม่ทั้งชุด
  • เลือกฟิลเตอร์ (ปกติ, โทนอุ่น, สดใส, ฟิล์ม, พาสเทล, ขาวดำ)
         │ แตะ "ยืนยัน ปริ้นและรับไฟล์ดิจิทัล"
         ▼
[หน้าจอ 7: Final Result, Auto-Print & QR/Email Sharing]
  1. Kiosk รวมรูปความละเอียดสูงเข้ากรอบ PNG (`composer.ts`) + สร้างไฟล์ Animated GIF89a
  2. สั่งพิมพ์เงียบผ่าน Bridge (`POST /api/print` → PowerShell `.NET PrintDocument`) ตามจำนวนใบที่จ่าย
  3. อัปโหลดรูปกรอบ + รูปเดี่ยว + GIF ขึ้นเซิร์ฟเวอร์กลาง (`POST /api/sessions`)
     • เซิร์ฟเวอร์สร้าง `download_token` แบบสุ่ม 128-bit และอัปเดตออเดอร์เป็น `completed`
     • หากเน็ตที่หน้างานหลุดชั่วคราว Bridge จะเก็บไฟล์ลง **Offline Disk Queue** แล้วอัปโหลดซ้ำอัตโนมัติเมื่อเน็ตกลับมา
  4. แสดง **QR ดาวน์โหลดรูป** + ช่องกรอกอีเมลส่งลิงก์ให้ลูกค้า
  5. นับถอยหลัง (Idle Reset) แล้วเคลียร์สถานะกลับไปหน้า Welcome รอลูกค้าคนถัดไป
```

---

### 5.3 Flow การเงิน, ความปลอดภัย และกรณีฉุกเฉิน (Money & Reliability Invariants)

1. **เซิร์ฟเวอร์คำนวณเงินเอง 100% เป็นสตางค์ (`integer`)**: เครื่องตู้ส่งมาแค่ `frameId`, `extraPrints`, `voucherCode` / `ticketCode` — ไม่เคยเชื่อราคาจากฝั่ง client
2. **Webhook ที่มีลายเซ็น Stripe เป็นแหล่งความจริงเดียว**: ตรวจ signature บน raw body + ตรวจ `amount`, `currency === 'thb'`, `order_id`, `booth_id` + เก็บ `stripe_events` ป้องกันยิงซ้ำ (idempotent)
3. **กันกรณีลูกค้าจ่ายเงินช้าหลังหมดเวลา (`paid_after_cancel`)**: หากออเดอร์ถูกยกเลิก/หมดเวลาไปแล้วแต่มีเงินโอนเข้าทีหลัง ระบบจะ **ไม่กลืนเงียบ** แต่จะติดธง `paid_after_cancel` แสดงแถบแจ้งเตือนสีเหลืองบน Admin Dashboard เพื่อให้แอดมินกด **Retry** (ให้ลูกค้าถ่ายต่อ) หรือ **Mark Refunded** หลังคืนเงิน
4. **กันคูปองและบัตรคิวถูกใช้ซ้ำพร้อมกัน**: ตัดสิทธิ์ด้วย SQLite Transaction + `WHERE` guard (`used_count < max_uses` และ `status = 'unused'`)
5. **ลบไฟล์อัตโนมัติตามกำหนด (Retention Cleanup)**: Background worker จะลบรูปที่หมดอายุออกจากดิสก์อัตโนมัติ (หน้า `/d/:token` จะแสดง `410 หมดอายุแล้ว`) แต่ยังเก็บบัญชีรายรับและประวัติออเดอร์ไว้ครบถ้วน และ reconcile ออเดอร์ PromptPay ที่ค้างเกิน 20 นาที

---

### 5.4 Flow ฝั่งลูกค้า: Branded Download Portal (`/d/:downloadToken`)

1. ลูกค้าสแกน QR ที่หน้าตู้ → เปิด `https://photobooth.betweensunandmoon.coffee/d/<token>`
2. หน้าเว็บแสดงโลโก้, สีธีม และข้อความท้ายหน้าของร้านโดยอัตโนมัติ
3. ลูกค้าสามารถ:
   - กด **ดาวน์โหลดรูปกรอบ** (`photobooth-framed.png`)
   - กด **ดาวน์โหลด GIF** (`photobooth-live.gif`)
   - กด **ดาวน์โหลดรูปเดี่ยวทีละรูป**
   - กรอกอีเมลเพื่อรับลิงก์ดาวน์โหลดเก็บไว้เปิดภายหลัง

---

## 7. คู่มือแก้ปัญหาเบื้องต้น (Troubleshooting)

| อาการที่พบ | สาเหตุที่เป็นไปได้ | วิธีตรวจสอบ / แก้ไข |
|---|---|---|
| หน้าตู้ขึ้น **"เครื่องบูธไม่พร้อมรับชำระเงินชั่วคราว"** | อินเทอร์เน็ตหลุด, `BOOTH_TOKEN` ผิด/ถูก Rotate, หรือกล้อง DSLR ไม่ได้เปิด Webserver | เช็ก `http://127.0.0.1:8181/api/readiness` ในเครื่องตู้ และเช็ก `CENTRAL_API_URL` / `BOOTH_TOKEN` ใน `.env.agent` |
| สแกนจ่าย PromptPay แล้วแต่หน้าตู้ไม่ขยับ | ยังไม่ได้ใส่ `STRIPE_WEBHOOK_SECRET` ที่ถูกต้อง หรือยังไม่ได้เพิ่ม Webhook Endpoint ใน Stripe หรือ Cloudflare Bot Fight Mode บล็อก `/webhooks/stripe` | ดู log บน `bsm`: `docker compose logs -f payments` และเช็กหน้า **Stripe Dashboard → Webhooks → Recent deliveries** |
| เปิด `https://photobooth.betweensunandmoon.coffee` ไม่ได้ | ยังไม่ได้เพิ่ม A Record `photobooth` → `2.31.148.2` ใน Cloudflare DNS | เพิ่ม A Record ใน Cloudflare (Proxied) แล้วทดสอบ `curl https://photobooth.betweensunandmoon.coffee/health` |
| อัปโหลดรูปจากตู้ไม่ผ่าน (HTTP 413) | ขนาดไฟล์เกินขีดจำกัดของ proxy | ตรวจ `client_max_body_size 50M;` ใน `/opt/bsm-costing/nginx/conf.d/photobooth.conf` |
| ปริ้นไม่ออกบนเครื่อง Windows | ชื่อปริ้นเตอร์ไม่ตรง หรือไม่มี Default Printer หรือไดรเวอร์ค้างคิว | ตั้ง Default Printer ใน Windows หรือระบุชื่อปริ้นเตอร์ให้ตรงเป๊ะใน `WINDOWS_PRINTER_NAME` / Admin Dashboard แล้วทดสอบสั่งพิมพ์ |
| หน้า Admin ขึ้นแจ้งเตือน `paid_after_cancel` | ลูกค้ากดยกเลิก/QR หมดเวลา แต่โอนเงินเข้ามาพอดี | ตรวจสอบรายการในแท็บ **ภาพรวม & ยอดขาย** → กด **Retry** เพื่อให้ตู้ถ่ายรูปได้ หรือคืนเงินใน Stripe แล้วกด **Mark Refunded** |
| ตู้ Windows อัปเดต OTA ไม่ผ่าน ขึ้น `Updater exited (code 0) without restarting Bridge` หรือค้างที่ `10%` | ตู้รันเวอร์ชันเก่า (`<= v1.2.11`) ที่ `ota-runner.mjs` สั่ง spawn `powershell.exe` ด้วย `detached: true` (`DETACHED_PROCESS`) ทำให้ Windows PowerShell 5.1 ปิดตัวเองทันทีภายใน ~129ms ด้วย `exit 0` และ log ว่าง (หรือ `<= v1.2.8` ที่ `Refresh-ProcessPath` ตัด PATH ของ Node 22 ทิ้ง + Force Update วนซ้ำทุก 8 วินาที) | 1) รันคำสั่งวินิจฉัยบนเครื่องตู้ใน PowerShell:<br>`powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\photobooth-payments\scripts\windows-bootstrap.ps1 -Action Update -NonInteractive`<br>2) หากตู้ยังรัน `<= v1.2.11` ให้รันอัปเดตบนเครื่องตู้ 1 ครั้งผ่าน `irm https://photobooth.betweensunandmoon.coffee/install.ps1 \| iex` (หรือดับเบิลคลิก `Update-PhotoBooth.bat`) เพื่อยกเครื่องขึ้นเป็น **`v1.2.12+`**<br>3) ตั้งแต่ **`v1.2.12`** เป็นต้นไป `ota-runner.mjs` บังคับใช้ **`detached: false`** + `windowsHide: true` (ห้ามเปลี่ยนกลับเป็น `detached: true` เด็ดขาด), ส่ง `PHOTOBOOTH_NODE_EXE` + `ENV_AGENT_PATH` + `-InputFormat None`, แยก `exit 2` สำหรับตู้ไม่ว่าง, และกด OTA จาก Admin Dashboard ได้อัตโนมัติ 100% |
| ตู้ Windows OTA ค้างที่ **78%** (`กำลังสำรองเวอร์ชันเดิม & ปิดโปรแกรมชั่วคราว...`) แล้ว Bridge หาย heartbeat | ก่อน `v1.2.35`: `Invoke-StopAll` ฆ่า Bridge/Chrome แต่ `Start-PhotoBooth` watchdog รีสปอน Bridge ระหว่าง backup → file lock; หรือ PowerShell updater ตายกลางทาง | 1) **power-cycle** หรือดับเบิลคลิก `Update-PhotoBooth.bat` / `Start-PhotoBooth.bat` หน้างาน<br>2) ตั้งแต่ **`v1.2.35`**: OTA เขียน `data\bridge\ota-lock.json`, หยุด launcher PID, spawn updater จาก `%TEMP%`, ส่ง progress 79/82/84 ไป Central โดยตรง, และ **ห้าม** `Stop-ScheduledTask PhotoBooth-RemoteSSH`<br>3) ถ้า `PhotoBooth-RemoteSSH` ยังรันอยู่ รอ ≤10 นาที ให้ watchdog กู้เองเมื่อ ota-lock ค้าง + พอร์ต 8181 ปิด — หรือ SSH เข้าไปรัน Doctor / ดู `logs\ota-updater.log` |
