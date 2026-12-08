<#
.SYNOPSIS
  Photo Booth Studio - One-Line Windows Update (OTA only)
.DESCRIPTION
  Run on an existing booth PC (already has C:\photobooth-payments + .env.agent):
    irm "__PUBLIC_BASE_URL__/update.ps1" | iex

  Downloads a FRESH windows-bootstrap.ps1 from Central (booth-auth) into %TEMP% so
  old booths get the latest OTA/SSH survival fixes before stopping Bridge.
  Does NOT provision a new booth. Prefers keeping PhotoBooth-RemoteSSH alive.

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
$LocalBootstrapPath = Join-Path $InstallDir "scripts\windows-bootstrap.ps1"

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

function Read-EnvAgentMap([string]$Path) {
  $map = @{}
  foreach ($line in (Get-Content -Path $Path -ErrorAction Stop)) {
    $t = $line.Trim()
    if (-not $t -or $t.StartsWith("#")) { continue }
    $idx = $t.IndexOf("=")
    if ($idx -lt 1) { continue }
    $k = $t.Substring(0, $idx).Trim()
    $v = $t.Substring($idx + 1).Trim().Trim('"').Trim("'")
    if ($k) { $map[$k] = $v }
  }
  return $map
}

$envMap = Read-EnvAgentMap $EnvPath
$boothId = $envMap["BOOTH_ID"]
$boothToken = $envMap["BOOTH_TOKEN"]
$centralFromEnv = $envMap["CENTRAL_API_URL"]
if ($centralFromEnv) { $CentralUrl = $centralFromEnv.Trim().TrimEnd("/") }

$bootstrapPath = $LocalBootstrapPath
$tmpBootstrap = Join-Path $env:TEMP ("pb-ota-bootstrap-" + [guid]::NewGuid().ToString("n") + ".ps1")

if ($boothId -and $boothToken -and $boothToken -ne "provisioned-once-from-dashboard") {
  $scriptUrl = "$CentralUrl/api/booths/$([uri]::EscapeDataString($boothId))/releases/updater-script"
  Write-Host "  [INFO] Downloading fresh updater script from Central..." -ForegroundColor Cyan
  try {
    $headers = @{ Authorization = "Bearer $boothToken" }
    Invoke-WebRequest -Uri $scriptUrl -Headers $headers -OutFile $tmpBootstrap -UseBasicParsing -TimeoutSec 90
    Unblock-File -Path $tmpBootstrap -ErrorAction SilentlyContinue
    $len = (Get-Item $tmpBootstrap).Length
    if ($len -gt 50000) {
      $bootstrapPath = $tmpBootstrap
      Write-Host "  [OK]   Fresh updater ready ($len bytes)" -ForegroundColor Green
    } else {
      Write-Host "  [WARN] Fresh updater too small - falling back to local scripts\windows-bootstrap.ps1" -ForegroundColor Yellow
    }
  } catch {
    Write-Host "  [WARN] Fresh updater download failed: $($_.Exception.Message)" -ForegroundColor Yellow
    Write-Host "  [WARN] Falling back to local scripts\windows-bootstrap.ps1" -ForegroundColor Yellow
  }
}

if (-not (Test-Path $bootstrapPath)) {
  Write-Host "  [FAIL] Missing windows-bootstrap.ps1 at $bootstrapPath" -ForegroundColor Red
  Write-Host "  Re-run Install one-liner, or restore the booth folder, then retry update." -ForegroundColor Yellow
  throw "Missing windows-bootstrap.ps1"
}

Write-Host "  [INFO] Running Domain OTA Update (keeps PhotoBooth-RemoteSSH when possible)..." -ForegroundColor Cyan
Set-Location $InstallDir
$env:PHOTOBOOTH_REPO_ROOT = $InstallDir
$env:ENV_AGENT_PATH = $EnvPath
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $bootstrapPath -Action Update
$exitCode = $LASTEXITCODE
try { if (Test-Path $tmpBootstrap) { Remove-Item $tmpBootstrap -Force -ErrorAction SilentlyContinue } } catch {}
if ($exitCode -ne 0 -and $null -ne $exitCode) {
  Write-Host "  [FAIL] Update exited with code $exitCode" -ForegroundColor Red
  throw "Update failed with exit code $exitCode"
}
Write-Host ""
Write-Host "  [OK]   Update finished. You can close this window." -ForegroundColor Green
Write-Host ""
