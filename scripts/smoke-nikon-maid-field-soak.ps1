#Requires -Version 5.1
<#
.SYNOPSIS
  One-shot Phase A→B field kit for Nikon MAID on a Windows booth + D5000.
  Builds (optional), starts daemon (optional), and Live-probes /health + LV + capture.
  NEVER enables hard-cut. NEVER sets DIGICAM_FALLBACK=0.

.EXAMPLE
  # Prechecks only (sources / DLL presence)
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\smoke-nikon-maid-field-soak.ps1

  # Build + Live probe (camera USB = PTP; digiCam closed)
  powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\smoke-nikon-maid-field-soak.ps1 -Build -StartDaemon -Live

.NOTES
  After Live PASS: manually set PB_CAMERA_MAID_RUNTIME=1 in .env.agent (keep FALLBACK=1).
  Phase C hard-cut is a separate deliberate step after soak evidence.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = "",
  [string]$MaidBinDir = "",
  [string]$DaemonUrl = "http://127.0.0.1:5514",
  [switch]$SkipPhaseA,
  [switch]$Build,
  [switch]$StartDaemon,
  [switch]$Live,
  [switch]$WriteEnvMaidBackend
)

$ErrorActionPreference = "Continue"
if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}

Write-Host "=== Nikon MAID field soak kit (Phase A→B) ===" -ForegroundColor Cyan
Write-Host "RepoRoot=$RepoRoot"
Write-Host "Safety: DIGICAM_FALLBACK stays 1; MAID_RUNTIME stays 0 unless you edit .env.agent yourself after PASS."
Write-Host ""

$fail = 0
$report = [ordered]@{
  at         = (Get-Date).ToUniversalTime().ToString('o')
  repoRoot   = $RepoRoot
  daemonUrl  = $DaemonUrl
  build      = [bool]$Build
  startDaemon= [bool]$StartDaemon
  live       = [bool]$Live
  steps      = @()
  health     = $null
  liveview   = $null
  capture    = $null
  nextGate   = "Keep PB_CAMERA_DIGICAM_FALLBACK=1. After Live PASS only: PB_CAMERA_MAID_RUNTIME=1. Never hard-cut yet."
}

function Assert-Step([string]$name, [bool]$ok, [string]$hint) {
  $script:report.steps += @{ name = $name; ok = $ok; hint = $hint }
  if ($ok) {
    Write-Host "[PASS] $name" -ForegroundColor Green
  } else {
    Write-Host "[FAIL] $name — $hint" -ForegroundColor Red
    $script:fail++
  }
}

function Invoke-JsonGet([string]$url) {
  try {
    $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 8
    return @{ ok = ($resp.StatusCode -eq 200); status = $resp.StatusCode; body = $resp.Content }
  } catch {
    return @{ ok = $false; status = 0; body = $_.Exception.Message }
  }
}

function Invoke-PhaseScript([string]$scriptPath, [hashtable]$extraArgs) {
  if (-not (Test-Path $scriptPath)) { return 1 }
  $argList = @(
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', $scriptPath,
    '-RepoRoot', $RepoRoot
  )
  if ($extraArgs) {
    foreach ($k in $extraArgs.Keys) {
      $v = [string]$extraArgs[$k]
      if ([string]::IsNullOrWhiteSpace($v)) { continue }
      $argList += @("-$k", $v)
    }
  }
  & powershell.exe @argList
  return $LASTEXITCODE
}

function Test-MaidSdkPresent([string]$root) {
  $sdk = Join-Path $root 'S-SDKD5000-011BF-ALLIN'
  $header = Join-Path $sdk 'Module\Win\Header Files'
  $md3 = Join-Path $sdk 'Module\Win\Binary Files\x64\Type0003.md3'
  return ((Test-Path $header) -and (Test-Path $md3))
}

function Invoke-EmptyPost([string]$url) {
  try {
    $resp = Invoke-WebRequest -Uri $url -Method POST -UseBasicParsing -TimeoutSec 20
    return @{ ok = ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 300); status = $resp.StatusCode }
  } catch {
    return @{ ok = $false; status = 0; error = $_.Exception.Message }
  }
}

# --- Phase A / B source prechecks ---
$phaseA = Join-Path $RepoRoot 'scripts\smoke-nikon-maid-phase-a.ps1'
$phaseB = Join-Path $RepoRoot 'scripts\smoke-nikon-maid-phase-b.ps1'
Assert-Step "Phase A smoke script present" (Test-Path $phaseA) "Pull latest main."
Assert-Step "Phase B smoke script present" (Test-Path $phaseB) "Pull latest main."

if (-not $MaidBinDir) {
  if ($env:PB_MAID_DIR) { $MaidBinDir = $env:PB_MAID_DIR.Trim() }
  else { $MaidBinDir = Join-Path $RepoRoot 'native\maid-core\bin' }
}

$sdkPresent = Test-MaidSdkPresent $RepoRoot
if (-not $sdkPresent) {
  Write-Host ""
  Write-Host "BLOCKER: Nikon S-SDK not on this booth (gitignored / not in OTA)." -ForegroundColor Red
  Write-Host "Copy licensed tree to:" -ForegroundColor Yellow
  Write-Host "  $RepoRoot\S-SDKD5000-011BF-ALLIN\" -ForegroundColor Yellow
  Write-Host "Must include:" -ForegroundColor Yellow
  Write-Host "  Module\Win\Header Files\" -ForegroundColor Yellow
  Write-Host "  Module\Win\Binary Files\x64\Type0003.md3" -ForegroundColor Yellow
  Write-Host "  Module\Win\Sample Program\Type0003_CtrlSample_Win\" -ForegroundColor Yellow
  Write-Host "From the Mac/dev machine (where S-SDK already lives), e.g. scp/rsync/USB, then re-run -Build -StartDaemon -Live." -ForegroundColor Yellow
  Write-Host "Until then digiCam fallback remains the production path." -ForegroundColor Yellow
  Assert-Step "S-SDKD5000 present on booth" $false "Copy S-SDKD5000-011BF-ALLIN onto C:\photobooth-payments (not shipped in OTA)."
}

if (-not $SkipPhaseA -and (Test-Path $phaseA)) {
  Write-Host ""
  Write-Host "--- Phase A prechecks ---" -ForegroundColor Yellow
  $phaseAExit = Invoke-PhaseScript $phaseA @{}
  if ($phaseAExit -ne 0) {
    Write-Host "[WARN] Phase A prechecks failed (often = missing S-SDK / VC++). Continuing diagnostics." -ForegroundColor Yellow
    $fail++
  }
}

Write-Host ""
Write-Host "--- Phase B prechecks ---" -ForegroundColor Yellow
$phaseBExtra = @{ DaemonUrl = $DaemonUrl }
if (-not [string]::IsNullOrWhiteSpace($MaidBinDir)) { $phaseBExtra.MaidBinDir = $MaidBinDir }
$phaseBExit = Invoke-PhaseScript $phaseB $phaseBExtra
# Phase B fails when DLL missing — OK before -Build; recount after build.

# --- Optional builds ---
if ($Build) {
  Write-Host ""
  Write-Host "--- Build maid-core + daemon x64 ---" -ForegroundColor Yellow
  if ($env:OS -ne 'Windows_NT') {
    Assert-Step "Build on Windows" $false "Rebuild requires VS C++ x64 on the booth PC."
  } else {
    $maidBuild = Join-Path $RepoRoot 'native\maid-core\build.ps1'
    $daemonBuild = Join-Path $RepoRoot 'native\camera-daemon\build.ps1'
    if ($sdkPresent) {
      try {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $maidBuild
        Assert-Step "maid-core build.ps1" ($LASTEXITCODE -eq 0 -and (Test-Path (Join-Path $MaidBinDir 'PbMaidCore.dll'))) "Check S-SDK path / vcvars64 / VS Build Tools C++."
      } catch {
        Assert-Step "maid-core build.ps1" $false $_.Exception.Message
      }
    } else {
      Assert-Step "maid-core build.ps1" $false "Skipped — copy S-SDK first (see BLOCKER above)."
    }
    try {
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $daemonBuild -Platform x64
      $exe = Join-Path $RepoRoot 'native\camera-daemon\bin\pb-camera-daemon.exe'
      Assert-Step "camera-daemon x64 build" ($LASTEXITCODE -eq 0 -and (Test-Path $exe)) "csc/x64 build failed."
    } catch {
      Assert-Step "camera-daemon x64 build" $false $_.Exception.Message
    }
    # Re-run Phase B after build (omit empty MaidBinDir — PS 5.1 treats '' as missing arg)
    $phaseBExit = Invoke-PhaseScript $phaseB $phaseBExtra
  }
}

if ($phaseBExit -ne 0 -and -not $Build) {
  Write-Host "[WARN] Phase B prechecks failed (DLL/exe missing?). Re-run with -Build on the booth." -ForegroundColor Yellow
  $fail++
}

# --- Optional .env.agent maid backend (still runtime=0) ---
if ($WriteEnvMaidBackend) {
  $envPath = Join-Path $RepoRoot '.env.agent'
  if (-not (Test-Path $envPath)) {
    Assert-Step "WriteEnv .env.agent exists" $false "Create .env.agent first (bootstrap wizard)."
  } else {
    $raw = Get-Content -Raw -Path $envPath
    $raw = [regex]::Replace($raw, '(?m)^PB_CAMERA_BACKEND=.*$', "PB_CAMERA_BACKEND=maid")
    if ($raw -notmatch '(?m)^PB_CAMERA_BACKEND=') { $raw += "`r`nPB_CAMERA_BACKEND=maid`r`n" }
    $raw = [regex]::Replace($raw, '(?m)^PB_MAID_DIR=.*$', "PB_MAID_DIR=$MaidBinDir")
    if ($raw -notmatch '(?m)^PB_MAID_DIR=') { $raw += "`r`nPB_MAID_DIR=$MaidBinDir`r`n" }
    $raw = [regex]::Replace($raw, '(?m)^PB_CAMERA_DIGICAM_FALLBACK=.*$', 'PB_CAMERA_DIGICAM_FALLBACK=1')
    if ($raw -notmatch '(?m)^PB_CAMERA_DIGICAM_FALLBACK=') { $raw += "`r`nPB_CAMERA_DIGICAM_FALLBACK=1`r`n" }
    $raw = [regex]::Replace($raw, '(?m)^PB_CAMERA_MAID_RUNTIME=.*$', 'PB_CAMERA_MAID_RUNTIME=0')
    if ($raw -notmatch '(?m)^PB_CAMERA_MAID_RUNTIME=') { $raw += "`r`nPB_CAMERA_MAID_RUNTIME=0`r`n" }
    $raw = [regex]::Replace($raw, '(?m)^PB_CAMERA_ALLOW_HARD_CUT=.*$', 'PB_CAMERA_ALLOW_HARD_CUT=0')
    if ($raw -notmatch '(?m)^PB_CAMERA_ALLOW_HARD_CUT=') { $raw += "`r`nPB_CAMERA_ALLOW_HARD_CUT=0`r`n" }
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($envPath, $raw, $utf8NoBom)
    Assert-Step "Wrote maid backend into .env.agent (RUNTIME=0, FALLBACK=1)" $true ""
  }
}

# --- Start daemon for Live ---
$daemonProc = $null
if ($StartDaemon -or $Live) {
  if ($env:OS -ne 'Windows_NT') {
    Assert-Step "Daemon start requires Windows" $false "Run -StartDaemon/-Live on the booth."
  } else {
    $exe = Join-Path $RepoRoot 'native\camera-daemon\bin\pb-camera-daemon.exe'
    Assert-Step "daemon exe for start" (Test-Path $exe) "Build with -Build first."
    if (Test-Path $exe) {
      Get-Process -Name 'CameraControl','pb-camera-daemon' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 1
      $maidDll = Join-Path $MaidBinDir 'PbMaidCore.dll'
      $useMaid = (Test-Path $maidDll) -and (Test-Path (Join-Path $MaidBinDir 'Type0003.md3'))
      $backend = if ($useMaid) { 'maid' } else { 'digicam_devices' }
      if (-not $useMaid) {
        Write-Host "[WARN] PbMaidCore.dll/Type0003.md3 missing — starting daemon as digicam_devices (MAID soak blocked until S-SDK build)." -ForegroundColor Yellow
      }
      $prevBackend = $env:PB_CAMERA_BACKEND
      $prevMaidDir = $env:PB_MAID_DIR
      $prevFallback = $env:PB_CAMERA_DIGICAM_FALLBACK
      $prevRuntime = $env:PB_CAMERA_MAID_RUNTIME
      $env:PB_CAMERA_BACKEND = $backend
      $env:PB_MAID_DIR = $MaidBinDir
      $env:PB_CAMERA_DIGICAM_FALLBACK = '1'
      $env:PB_CAMERA_MAID_RUNTIME = '0'
      try {
        # PS 5.1 uses -FilePath (not -FileName)
        $daemonProc = Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe) -WindowStyle Hidden -PassThru
        Start-Sleep -Seconds 2
        Assert-Step ("Started pb-camera-daemon ($backend, RUNTIME=0)") ($null -ne $daemonProc -and -not $daemonProc.HasExited) "Process exited immediately — check lastError / USB PTP / digiCam Devices.dll."
      } catch {
        Assert-Step "Started pb-camera-daemon" $false $_.Exception.Message
      } finally {
        if ($null -ne $prevBackend) { $env:PB_CAMERA_BACKEND = $prevBackend } else { Remove-Item Env:PB_CAMERA_BACKEND -ErrorAction SilentlyContinue }
        if ($null -ne $prevMaidDir) { $env:PB_MAID_DIR = $prevMaidDir } else { Remove-Item Env:PB_MAID_DIR -ErrorAction SilentlyContinue }
        if ($null -ne $prevFallback) { $env:PB_CAMERA_DIGICAM_FALLBACK = $prevFallback } else { Remove-Item Env:PB_CAMERA_DIGICAM_FALLBACK -ErrorAction SilentlyContinue }
        if ($null -ne $prevRuntime) { $env:PB_CAMERA_MAID_RUNTIME = $prevRuntime } else { Remove-Item Env:PB_CAMERA_MAID_RUNTIME -ErrorAction SilentlyContinue }
      }
    }
  }
}

# --- Live HTTP soak ---
if ($Live) {
  Write-Host ""
  Write-Host "--- Live HTTP soak ($DaemonUrl) ---" -ForegroundColor Yellow
  $healthRaw = Invoke-JsonGet "$DaemonUrl/health"
  $healthOk = $false
  $nativeReady = $false
  $phase = ''
  if ($healthRaw.ok) {
    try {
      $h = $healthRaw.body | ConvertFrom-Json
      $report.health = $h
      $healthOk = ($h.ok -eq $true -and $h.backend -eq 'maid')
      $nativeReady = ($h.nativeReady -eq $true)
      $phase = [string]$h.phase
    } catch {
      $healthOk = $false
    }
  }
  $maidDllReady = (Test-Path (Join-Path $MaidBinDir 'PbMaidCore.dll'))
  if ($maidDllReady) {
    Assert-Step "/health backend=maid" $healthOk "Is daemon up? PB_CAMERA_BACKEND=maid?"
    Assert-Step "/health nativeReady=true" $nativeReady "Camera USB PTP + exclusive (close digiCam). Soft-fail keeps digiCam path."
    Assert-Step "/health phase capture_harden" ($phase -match 'capture_harden') "Expected phase=B_maid_capture_harden (OTA v1.2.44+)."
  } else {
    $daemonUp = $false
    if ($healthRaw.ok) {
      try {
        $h2 = $healthRaw.body | ConvertFrom-Json
        $daemonUp = ($h2.ok -eq $true)
        $report.health = $h2
      } catch { }
    }
    Assert-Step "/health daemon up (digicam_devices fallback)" $daemonUp "Daemon should answer even without MAID DLL."
    Write-Host "[SKIP] maid nativeReady/phase — PbMaidCore.dll not built yet (need S-SDK on booth)." -ForegroundColor Yellow
  }

  if ($nativeReady) {
    $lvStart = Invoke-EmptyPost "$DaemonUrl/liveview/start"
    Assert-Step "POST /liveview/start" $lvStart.ok ("status=$($lvStart.status) $($lvStart.error)")
    Start-Sleep -Milliseconds 800
    try {
      $wc = New-Object System.Net.WebClient
      $bytes = $wc.DownloadData("$DaemonUrl/liveview.jpg")
      $soi = ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xD8)
      $report.liveview = @{ status = 200; bytes = $bytes.Length; jpegSoi = $soi }
      Assert-Step "GET /liveview.jpg JPEG SOI" $soi "Need FF D8 live frame (got $($bytes.Length) bytes)."
    } catch {
      Assert-Step "GET /liveview.jpg JPEG SOI" $false $_.Exception.Message
    }

    try {
      $req = [System.Net.HttpWebRequest]::Create("$DaemonUrl/capture?mode=Capture")
      $req.Method = 'POST'
      $req.Timeout = 45000
      $req.ReadWriteTimeout = 45000
      $req.ContentLength = 0
      $resp = $req.GetResponse()
      try {
        $stream = $resp.GetResponseStream()
        $ms = New-Object System.IO.MemoryStream
        $stream.CopyTo($ms)
        $cbytes = $ms.ToArray()
        $csoi = ($cbytes.Length -ge 200 -and $cbytes[0] -eq 0xFF -and $cbytes[1] -eq 0xD8)
        $report.capture = @{ status = [int]$resp.StatusCode; bytes = $cbytes.Length; jpegSoi = $csoi }
        Assert-Step "POST /capture JPEG (>=200B SOI)" $csoi "Item/DRAM acquire failed — keep digiCam fallback (got $($cbytes.Length) bytes)."
      } finally {
        $resp.Close()
      }
    } catch {
      Assert-Step "POST /capture JPEG (>=200B SOI)" $false $_.Exception.Message
    }
  } else {
    Write-Host "[SKIP] LV/capture — nativeReady=false (USB/camera). digiCam fallback remains required." -ForegroundColor Yellow
  }
}

# --- Persist report ---
$reportDir = Join-Path $RepoRoot 'data\bridge'
try {
  New-Item -ItemType Directory -Path $reportDir -Force | Out-Null
  $reportPath = Join-Path $reportDir 'maid-soak-report.json'
  ($report | ConvertTo-Json -Depth 6) | Set-Content -Path $reportPath -Encoding UTF8
  Write-Host ""
  Write-Host "Wrote soak report: $reportPath" -ForegroundColor Cyan
} catch {
  Write-Host "[WARN] could not write soak report: $($_.Exception.Message)" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Next gates (manual):" -ForegroundColor Yellow
Write-Host "  1. After Live PASS: set PB_CAMERA_MAID_RUNTIME=1 in .env.agent (keep DIGICAM_FALLBACK=1)."
Write-Host "  2. Restart Bridge; confirm Bridge prefers :5514 maid while fallback can still digiCam."
Write-Host "  3. Phase C hard-cut ONLY after soak evidence (ALLOW_HARD_CUT + DIGICAM_FALLBACK off) — never from this script."
Write-Host "  4. Do NOT run -WriteEnvMaidBackend on production until digiCam is closed for the test window."
Write-Host ""

if ($fail -gt 0) {
  Write-Host "Field soak kit: $fail FAIL (see steps above)." -ForegroundColor Red
  exit 1
}

$passSuffix = if ($Live) { ' + Live' } else { '' }
Write-Host "Field soak kit: PASS (prechecks$passSuffix)." -ForegroundColor Green
exit 0
