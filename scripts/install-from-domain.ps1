<#
.SYNOPSIS
  Photo Booth Studio - One-Line Windows Domain Installer
.DESCRIPTION
  Run on a fresh Windows 10 (Home/Pro/LTSC) or Windows 11 (x64/ARM64) PC:
    irm __PUBLIC_BASE_URL__/install.ps1 | iex

  Optional pre-filled variables before piping to iex:
    $env:PB_BOOTH_ID = "booth-01"
    $env:PB_BOOTH_TOKEN = "<one-time-token-from-admin>"
    $env:PB_INSTALL_DIR = "C:\photobooth-payments"

  Security:
  - Contains ZERO server or Cloudflare secrets.
  - Downloads the authenticated Windows bundle using only this booth BOOTH_TOKEN.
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
Write-Host "  Photo Booth Studio - Windows One-Line Installer" -ForegroundColor Cyan
Write-Host "  Server: $CentralUrl" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$BoothId = if ($env:PB_BOOTH_ID) { $env:PB_BOOTH_ID.Trim() } else { "" }
while (-not $BoothId) {
  $BoothId = (Read-Host "  1. Enter BOOTH_ID (e.g. booth-01)").Trim()
}

$BoothToken = if ($env:PB_BOOTH_TOKEN) { $env:PB_BOOTH_TOKEN.Trim() } else { "" }
while (-not $BoothToken) {
  $BoothToken = (Read-Host "  2. Paste BOOTH_TOKEN (from Admin Dashboard)").Trim()
}

$DirInput = (Read-Host "  3. Install directory [$InstallDir]").Trim()
if ($DirInput) { $InstallDir = $DirInput }

# 1. Authenticate & fetch latest release manifest for this booth
$ManifestUrl = "$CentralUrl/api/booths/$([uri]::EscapeDataString($BoothId))/releases/latest"
Write-Host "  [INFO] Checking credentials and latest release from $CentralUrl ..." -ForegroundColor Gray
$Headers = @{ Authorization = "Bearer $BoothToken" }
$Manifest = Invoke-RestMethod -Uri $ManifestUrl -Headers $Headers -TimeoutSec 20

if (-not $Manifest.hasRelease -or -not $Manifest.release) {
  throw "No Windows release found on server yet. Upload a release in Admin Dashboard or run npm run release:publish first."
}

$Rel = $Manifest.release
$DownloadUrl = "$CentralUrl$($Rel.downloadPath)"
$ExpectedSha = $Rel.sha256.ToLower()

Write-Host "  [OK]   Found v$($Rel.version) (channel: $($Rel.channel), $([Math]::Round($Rel.sizeBytes / 1MB, 2)) MB)" -ForegroundColor Green

# 2. Download bundle ZIP and verify SHA-256
$TmpZip = Join-Path $env:TEMP ("photobooth-install-" + [Guid]::NewGuid().ToString("N") + ".zip")
$TmpExtract = Join-Path $env:TEMP ("photobooth-extract-" + [Guid]::NewGuid().ToString("N"))

try {
  Write-Host "  [INFO] Downloading Windows booth bundle..." -ForegroundColor Gray
  Invoke-WebRequest -Uri $DownloadUrl -Headers $Headers -OutFile $TmpZip -UseBasicParsing -TimeoutSec 240

  $ActualSha = (Get-FileHash -Path $TmpZip -Algorithm SHA256).Hash.ToLower()
  if ($ActualSha -ne $ExpectedSha) {
    throw "SHA-256 checksum mismatch! (expected $ExpectedSha, got $ActualSha) Aborting install for safety."
  }
  Write-Host "  [OK]   SHA-256 integrity verified" -ForegroundColor Green

  Unblock-File -Path $TmpZip -ErrorAction SilentlyContinue
  Expand-Archive -Path $TmpZip -DestinationPath $TmpExtract -Force

  $SrcRoot = $TmpExtract
  if (-not (Test-Path (Join-Path $SrcRoot "src\bridge\index.mjs"))) {
    $Nested = Get-ChildItem $TmpExtract -Directory | Select-Object -First 1
    if ($Nested -and (Test-Path (Join-Path $Nested.FullName "src\bridge\index.mjs"))) {
      $SrcRoot = $Nested.FullName
    } else {
      throw "Invalid release ZIP structure"
    }
  }

  if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  }

  $Preserve = @(".env.agent", "data", "logs")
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
  Write-Host "  [OK]   Installed files to $InstallDir" -ForegroundColor Green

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
# Capture | CaptureNoAf (recommended: CaptureNoAf for fixed-focus Nikon/Canon booths)
DSLR_CAPTURE_MODE=Capture

# Optional Windows Kiosk Browser overrides
BROWSER_PATH=
KIOSK_SCALE_FACTOR=

# Central OTA auto-apply when booth is idle (set false to opt out of non-emergency pushes)
AUTO_OTA_UPDATE=true

# Optional Cloudflare Tunnel (auto-starts when cloudflared is installed)
CF_TUNNEL_AUTO=true
CF_TUNNEL_TOKEN=
CF_TUNNEL_PUBLIC_URL=
CF_REMOTE_TARGET=auto
CF_REMOTE_HOST=
# Independent 24/7 Remote SSH Tunnel Watchdog (leave token blank for zero-config Quick Tunnel)
CF_SSH_TUNNEL_TOKEN=
CF_SSH_HOSTNAME=
"@
    $Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($EnvPath, $EnvContent, $Utf8NoBom)
    Write-Host "  [OK]   Created .env.agent" -ForegroundColor Green
  } else {
    Write-Host "  [INFO] Existing .env.agent preserved" -ForegroundColor Gray
  }

  # 4. Acknowledge release installation to Central Server
  try {
    $AckUrl = "$CentralUrl/api/booths/$([uri]::EscapeDataString($BoothId))/releases/ack"
    Invoke-RestMethod -Method Post -Uri $AckUrl -Headers $Headers -ContentType "application/json" -Body (@{ releaseId = $Rel.id } | ConvertTo-Json) -TimeoutSec 10 | Out-Null
  } catch {}

  # 5. Clear temporary env vars holding booth token
  Remove-Item Env:\PB_BOOTH_TOKEN -ErrorAction SilentlyContinue

  Write-Host ""
  Write-Host "  Installation complete!" -ForegroundColor Green
  Write-Host "  Install folder: $InstallDir" -ForegroundColor White
  Write-Host "  - Double-click Start-PhotoBooth.bat to launch (auto-installs Node.js 22 if missing)" -ForegroundColor Gray
  Write-Host "  - Double-click Doctor-PhotoBooth.bat to check camera, printer, and permissions" -ForegroundColor Gray
  Write-Host "  - Double-click Setup-CustomerCloudflare.bat to bind a custom Cloudflare Tunnel" -ForegroundColor Gray
  Write-Host ""

  $InstallSsh = (Read-Host "  Install 24/7 Remote SSH Tunnel task (PhotoBooth-RemoteSSH)? [Y/n]").Trim().ToLower()
  if ($InstallSsh -ne "n") {
    try {
      Set-Location $InstallDir
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDir "scripts\windows-bootstrap.ps1") -Action InstallRemoteSsh
    } catch {
      Write-Host "  [WARN] Could not register PhotoBooth-RemoteSSH task: $($_.Exception.Message)" -ForegroundColor Yellow
    }
  }

  $LaunchNow = (Read-Host "  Launch Start-PhotoBooth.bat now? [Y/n]").Trim().ToLower()
  if ($LaunchNow -ne "n") {
    Set-Location $InstallDir
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $InstallDir "scripts\windows-bootstrap.ps1") -Action Start
  }
} finally {
  Remove-Item $TmpZip -Force -ErrorAction SilentlyContinue
  Remove-Item $TmpExtract -Recurse -Force -ErrorAction SilentlyContinue
}
