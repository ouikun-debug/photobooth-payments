<#
.SYNOPSIS
  Photo Booth Studio - One-Line Windows Update (OTA only)
.DESCRIPTION
  Run on an existing booth PC (already has C:\photobooth-payments + .env.agent):
    irm "__PUBLIC_BASE_URL__/update.ps1" | iex

  Updates booth software only via Domain OTA (same as Update-PhotoBooth.bat).
  Does NOT provision a new booth, install OpenSSH, or restart PhotoBooth-RemoteSSH.

  Optional:
    $env:PB_INSTALL_DIR = "C:\photobooth-payments"

  Security:
  - Pure ASCII without UTF-8 BOM for Windows PowerShell 5.1 irm | iex safety.
  - Contains ZERO server secrets; uses local .env.agent BOOTH_TOKEN.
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
$EnvPath = Join-Path $InstallDir ".env.agent"
$BootstrapPath = Join-Path $InstallDir "scripts\windows-bootstrap.ps1"

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  Photo Booth Studio - One-Line UPDATE (OTA only)" -ForegroundColor Cyan
Write-Host "  Server: $CentralUrl" -ForegroundColor Cyan
Write-Host "  Folder: $InstallDir" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

if (-not (Test-Path $EnvPath)) {
  Write-Host "  [FAIL] Missing .env.agent at $EnvPath" -ForegroundColor Red
  Write-Host "  Run the Install one-liner from Admin Dashboard first (install.ps1)." -ForegroundColor Yellow
  throw "Missing .env.agent - booth not installed yet"
}

if (-not (Test-Path $BootstrapPath)) {
  Write-Host "  [FAIL] Missing windows-bootstrap.ps1 at $BootstrapPath" -ForegroundColor Red
  Write-Host "  Re-run Install one-liner, or restore the booth folder, then retry update." -ForegroundColor Yellow
  throw "Missing windows-bootstrap.ps1"
}

Write-Host "  [INFO] Running Domain OTA Update (does not touch PhotoBooth-RemoteSSH)..." -ForegroundColor Cyan
Set-Location $InstallDir
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $BootstrapPath -Action Update
$exitCode = $LASTEXITCODE
if ($exitCode -ne 0 -and $null -ne $exitCode) {
  Write-Host "  [FAIL] Update exited with code $exitCode" -ForegroundColor Red
  throw "Update failed with exit code $exitCode"
}
Write-Host ""
Write-Host "  [OK]   Update finished. You can close this window." -ForegroundColor Green
Write-Host ""
