<#
.SYNOPSIS
  Photo Booth Studio — One-Line Windows Domain Installer
.DESCRIPTION
  Run on a fresh Windows 10 (Home/Pro/LTSC) or Windows 11 (x64/ARM64) PC:
    irm __PUBLIC_BASE_URL__/install.ps1 | iex

  Optional pre-filled variables before piping to iex:
    $env:PB_BOOTH_ID = "booth-01"
    $env:PB_BOOTH_TOKEN = "<one-time-token-from-admin>"
    $env:PB_INSTALL_DIR = "C:\photobooth-payments"

  Security:
  - Contains ZERO server or Cloudflare secrets.
  - Downloads the authenticated Windows bundle using only this booth's BOOTH_TOKEN.
  - Verifies SHA-256 checksum before extracting.
#>

$ErrorActionPreference = "Stop"

try {
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
}

$CentralUrl = if ($env:PB_CENTRAL_URL) { $env:PB_CENTRAL_URL.Trim().TrimEnd("/") } else { "__PUBLIC_BASE_URL__" }
$InstallDir = if ($env:PB_INSTALL_DIR) { $env:PB_INSTALL_DIR.Trim() } else { "C:\photobooth-payments" }

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  Photo Booth Studio — Windows One-Line Installer" -ForegroundColor Cyan
Write-Host "  Server: $CentralUrl" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$BoothId = if ($env:PB_BOOTH_ID) { $env:PB_BOOTH_ID.Trim() } else { "" }
while (-not $BoothId) {
  $BoothId = (Read-Host "  1. กรอก BOOTH_ID (เช่น booth-01)").Trim()
}

$BoothToken = if ($env:PB_BOOTH_TOKEN) { $env:PB_BOOTH_TOKEN.Trim() } else { "" }
while (-not $BoothToken) {
  $BoothToken = (Read-Host "  2. วาง BOOTH_TOKEN (จากหน้า Admin Dashboard)").Trim()
}

$DirInput = (Read-Host "  3. โฟลเดอร์ติดตั้ง [$InstallDir]").Trim()
if ($DirInput) { $InstallDir = $DirInput }

# 1. Authenticate & fetch latest release manifest for this booth
$ManifestUrl = "$CentralUrl/api/booths/$([uri]::EscapeDataString($BoothId))/releases/latest"
Write-Host "  [INFO] กำลังตรวจสอบสิทธิ์และดึงเวอร์ชันล่าสุดจาก $CentralUrl ..." -ForegroundColor Gray
$Headers = @{ Authorization = "Bearer $BoothToken" }
$Manifest = Invoke-RestMethod -Uri $ManifestUrl -Headers $Headers -TimeoutSec 20

if (-not $Manifest.hasRelease -or -not $Manifest.release) {
  throw "ยังไม่มีไฟล์ Release สำหรับ Windows บนเซิร์ฟเวอร์ กรุณาอัปโหลด Release ใน Admin Dashboard หรือรัน npm run release:publish ก่อน"
}

$Rel = $Manifest.release
$DownloadUrl = "$CentralUrl$($Rel.downloadPath)"
$ExpectedSha = $Rel.sha256.ToLower()

Write-Host "  [OK]   พบเวอร์ชัน v$($Rel.version) (channel: $($Rel.channel), $([Math]::Round($Rel.sizeBytes / 1MB, 2)) MB)" -ForegroundColor Green

# 2. Download bundle ZIP and verify SHA-256
$TmpZip = Join-Path $env:TEMP ("photobooth-install-" + [Guid]::NewGuid().ToString("N") + ".zip")
$TmpExtract = Join-Path $env:TEMP ("photobooth-extract-" + [Guid]::NewGuid().ToString("N"))

try {
  Write-Host "  [INFO] กำลังดาวน์โหลดชุดติดตั้ง..." -ForegroundColor Gray
  Invoke-WebRequest -Uri $DownloadUrl -Headers $Headers -OutFile $TmpZip -UseBasicParsing -TimeoutSec 240

  $ActualSha = (Get-FileHash -Path $TmpZip -Algorithm SHA256).Hash.ToLower()
  if ($ActualSha -ne $ExpectedSha) {
    throw "SHA-256 checksum ไม่ตรงกัน! (expected $ExpectedSha, got $ActualSha) ยกเลิกการติดตั้งเพื่อความปลอดภัย"
  }
  Write-Host "  [OK]   ยืนยันความถูกต้องไฟล์ (SHA-256) ผ่านแล้ว" -ForegroundColor Green

  Unblock-File -Path $TmpZip -ErrorAction SilentlyContinue
  Expand-Archive -Path $TmpZip -DestinationPath $TmpExtract -Force

  $SrcRoot = $TmpExtract
  if (-not (Test-Path (Join-Path $SrcRoot "src\bridge\index.mjs"))) {
    $Nested = Get-ChildItem $TmpExtract -Directory | Select-Object -First 1
    if ($Nested -and (Test-Path (Join-Path $Nested.FullName "src\bridge\index.mjs"))) {
      $SrcRoot = $Nested.FullName
    } else {
      throw "โครงสร้างไฟล์ ZIP ไม่ถูกต้อง"
    }
  }

  if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  }

  $Preserve = @(".env.agent", "data")
  Get-ChildItem $SrcRoot -Force | Where-Object { $Preserve -notcontains $_.Name } | ForEach-Object {
    $Dest = Join-Path $InstallDir $_.Name
    if ($_.PSIsContainer) {
      if (Test-Path $Dest) { Remove-Item $Dest -Recurse -Force }
      Copy-Item $_.FullName $Dest -Recurse -Force
    } else {
      Copy-Item $_.FullName $Dest -Force
    }
  }

  Get-ChildItem $InstallDir -Recurse -File -Include *.bat,*.ps1 -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
  Write-Host "  [OK]   ติดตั้งไฟล์ลง $InstallDir เรียบร้อยแล้ว" -ForegroundColor Green

  # 3. Write .env.agent (UTF-8 without BOM) if not already present
  $EnvPath = Join-Path $InstallDir ".env.agent"
  if (-not (Test-Path $EnvPath)) {
    $EnvContent = @"
# Generated by Photo Booth Domain Installer
CENTRAL_API_URL=$CentralUrl
BOOTH_ID=$BoothId
BOOTH_TOKEN=$BoothToken
LOCAL_PORT=8181
BRIDGE_DATA_DIR=./data/bridge

# Optional Windows Printer (leave blank for system default printer)
PRINTER_NAME=
PRINT_DRY_RUN=false

# Optional USB DSLR Adapter (loopback only)
DSLR_API_URL=http://127.0.0.1:5513
DSLR_CAPTURE_DIR=
DSLR_CAPTURE_CMD=

# Optional Windows Kiosk Browser overrides
BROWSER_PATH=
KIOSK_SCALE_FACTOR=

# Central OTA auto-apply when booth is idle (set false to opt out of non-emergency pushes)
AUTO_OTA_UPDATE=true
"@
    $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($EnvPath, $EnvContent, $Utf8NoBom)
    Write-Host "  [OK]   สร้างไฟล์ .env.agent เรียบร้อยแล้ว" -ForegroundColor Green
  } else {
    Write-Host "  [INFO] พบ .env.agent เดิมอยู่แล้ว — คงค่าเดิมไว้ไม่ทับ" -ForegroundColor Gray
  }

  # 4. Acknowledge release installation to Central Server
  try {
    $AckUrl = "$CentralUrl/api/booths/$([uri]::EscapeDataString($BoothId))/releases/ack"
    Invoke-RestMethod -Method Post -Uri $AckUrl -Headers $Headers -ContentType "application/json" -Body (@{ releaseId = $Rel.id } | ConvertTo-Json) -TimeoutSec 10 | Out-Null
  } catch {}

  # 5. Clear temporary env vars holding booth token
  Remove-Item Env:\PB_BOOTH_TOKEN -ErrorAction SilentlyContinue

  Write-Host ""
  Write-Host "  ติดตั้งเสร็จสมบูรณ์!" -ForegroundColor Green
  Write-Host "  โฟลเดอร์ติดตั้ง: $InstallDir" -ForegroundColor White
  Write-Host "  - ดับเบิลคลิก Start-PhotoBooth.bat เพื่อเริ่มระบบ (จะติดตั้ง Node.js 22 ให้อัตโนมัติถ้ายังไม่มี)" -ForegroundColor Gray
  Write-Host "  - ดับเบิลคลิก Doctor-PhotoBooth.bat เพื่อตรวจกล้อง/ปริ้นเตอร์/สิทธิ์" -ForegroundColor Gray
  Write-Host "  - ดับเบิลคลิก Setup-CustomerCloudflare.bat หากต้องการผูก Cloudflare Tunnel ของลูกค้าเอง" -ForegroundColor Gray
  Write-Host ""

  $LaunchNow = (Read-Host "  ต้องการเปิด Start-PhotoBooth.bat เลยตอนนี้ไหม? [Y/n]").Trim().ToLower()
  if ($LaunchNow -ne "n") {
    Set-Location $InstallDir
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDir "scripts\windows-bootstrap.ps1") -Action Start
  }
} finally {
  Remove-Item $TmpZip -Force -ErrorAction SilentlyContinue
  Remove-Item $TmpExtract -Recurse -Force -ErrorAction SilentlyContinue
}
