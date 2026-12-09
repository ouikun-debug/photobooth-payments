#Requires -Version 5.1
<#
.SYNOPSIS
  Phase B checklist: PbMaidCore.dll + MaidCameraSession in pb-camera-daemon (still gated).
  Does NOT enable PB_CAMERA_MAID_RUNTIME=1. Does NOT remove digiCam.

.NOTES
  Run on Windows booth after Phase A sample PASS. Build native/maid-core then camera-daemon x64.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = "",
  [string]$MaidBinDir = "",
  [string]$DaemonUrl = "http://127.0.0.1:5514"
)

$ErrorActionPreference = "Continue"
if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}

Write-Host "=== Phase B: MaidCameraSession / PbMaidCore smoke ===" -ForegroundColor Cyan
Write-Host "RepoRoot=$RepoRoot"
Write-Host "Strict: keep PB_CAMERA_DIGICAM_FALLBACK=1; leave PB_CAMERA_MAID_RUNTIME=0 until LV soak PASSes."
Write-Host ""

$fail = 0
function Assert-Step([string]$name, [bool]$ok, [string]$hint) {
  if ($ok) {
    Write-Host "[PASS] $name" -ForegroundColor Green
  } else {
    Write-Host "[FAIL] $name — $hint" -ForegroundColor Red
    $script:fail++
  }
}

Assert-Step "Windows OS" ($env:OS -eq 'Windows_NT') "Run on the booth PC, not macOS."

$apiH = Join-Path $RepoRoot 'native\maid-core\pb_maid_api.h'
$apiCpp = Join-Path $RepoRoot 'native\maid-core\pb_maid_api.cpp'
$buildMaid = Join-Path $RepoRoot 'native\maid-core\build.ps1'
$maidCs = Join-Path $RepoRoot 'native\camera-daemon\MaidCameraSession.cs'
Assert-Step "maid-core sources present" ((Test-Path $apiH) -and (Test-Path $apiCpp) -and (Test-Path $buildMaid)) "Pull latest main; native/maid-core missing."
Assert-Step "MaidCameraSession.cs present" (Test-Path $maidCs) "Pull latest; Phase B C# session missing."

if (-not $MaidBinDir) {
  if ($env:PB_MAID_DIR) { $MaidBinDir = $env:PB_MAID_DIR.Trim() }
  else { $MaidBinDir = Join-Path $RepoRoot 'native\maid-core\bin' }
}
$dll = Join-Path $MaidBinDir 'PbMaidCore.dll'
$md3 = Join-Path $MaidBinDir 'Type0003.md3'
Assert-Step "PbMaidCore.dll built" (Test-Path $dll) "Run: powershell -File .\native\maid-core\build.ps1 (needs S-SDK + VS C++ x64)."
Assert-Step "Type0003.md3 beside DLL" (Test-Path $md3) "build.ps1 should copy md3 into maid-core\bin."

$daemonExe = Join-Path $RepoRoot 'native\camera-daemon\bin\pb-camera-daemon.exe'
Assert-Step "pb-camera-daemon.exe present" (Test-Path $daemonExe) "Run: .\native\camera-daemon\build.ps1 -Platform x64"

Write-Host ""
Write-Host "Manual field steps:" -ForegroundColor Yellow
Write-Host "  1. Camera USB = PTP; close digiCamControl / Imaging Edge / old daemon."
Write-Host "  2. Set env: PB_CAMERA_BACKEND=maid  PB_MAID_DIR=$MaidBinDir"
Write-Host "             PB_CAMERA_DIGICAM_FALLBACK=1  PB_CAMERA_MAID_RUNTIME=0"
Write-Host "  3. Start x64 pb-camera-daemon; GET $DaemonUrl/health"
Write-Host "     Expect backend=maid; nativeReady=true only when camera connected."
Write-Host "  4. POST /liveview/start then GET /liveview.jpg — JPEG SOI FF D8, fps useful."
Write-Host "  5. POST /capture — expect full-res JPEG (item/DRAM acquire); if fail, digiCam fallback must still serve Bridge."
Write-Host "  6. Only after LV+capture soak on LobFon: PB_CAMERA_MAID_RUNTIME=1 (still fallback=1)."
Write-Host "  7. Phase C hard-cut only with ALLOW_HARD_CUT + DIGICAM_FALLBACK=0 after soak."
Write-Host ""

# Source contract: capture harden must be present (no leftover item-acquire TODO).
if (Test-Path $apiCpp) {
  $cpp = Get-Content -Raw -Path $apiCpp
  Assert-Step "capture harden: item Acquire path" ($cpp -match 'kNkMAIDCapability_Acquire') "pb_maid_capture_jpeg missing Acquire."
  Assert-Step "capture harden: CurrentPreviewID fallback" ($cpp -match 'kNkMAIDCapability_CurrentPreviewID') "preview fallback missing."
  Assert-Step "capture harden: TODO removed" ($cpp -notmatch 'item acquire TODO') "still has item acquire TODO."
}

if ($fail -gt 0) {
  Write-Host "Phase B automated prechecks: $fail FAIL." -ForegroundColor Red
  exit 1
}

Write-Host "Phase B automated prechecks: PASS — complete MANUAL steps 1–7 on hardware." -ForegroundColor Green
exit 0
