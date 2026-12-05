<#
.SYNOPSIS
  Starts the local Photo Booth Bridge and opens Chromium/Chrome in fullscreen kiosk mode.
.DESCRIPTION
  Run on each Windows booth PC after configuring .env.agent and building dist/kiosk.
#>
param(
  [int]$Port = 8181,
  [string]$BrowserPath = "C:\Program Files\Google\Chrome\Application\chrome.exe"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
Set-Location $RepoRoot

Write-Host "Starting Photo Booth Bridge on http://127.0.0.1:$Port ..."
$bridgeProc = Start-Process -FilePath "node" -ArgumentList "--env-file=.env.agent", "src/bridge/index.mjs" -PassThru -WindowStyle Minimized

# Wait until local bridge responds
$ready = $false
for ($i = 0; $i -lt 30; $i++) {
  try {
    $res = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/readiness" -UseBasicParsing -TimeoutSec 2
    if ($res.StatusCode -eq 200) { $ready = $true; break }
  } catch {
    Start-Sleep -Milliseconds 500
  }
}

if (-not $ready) {
  Write-Warning "Bridge did not respond within 15 seconds; launching kiosk anyway."
}

if (-not (Test-Path $BrowserPath)) {
  $BrowserPath = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
}

$profileDir = Join-Path $RepoRoot "data\kiosk-browser-profile"
$args = @(
  "--kiosk",
  "--app=http://127.0.0.1:$Port",
  "--user-data-dir=$profileDir",
  "--autoplay-policy=no-user-gesture-required",
  "--noerrdialogs",
  "--disable-infobars",
  "--disable-pinch",
  "--overscroll-history-navigation=0",
  "--use-fake-ui-for-media-stream"
)

Write-Host "Launching fullscreen kiosk browser..."
Start-Process -FilePath $BrowserPath -ArgumentList $args -Wait

Write-Host "Kiosk closed. Stopping Photo Booth Bridge..."
if (-not $bridgeProc.HasExited) {
  Stop-Process -Id $bridgeProc.Id -Force
}
