#Requires -Version 5.1
<#
.SYNOPSIS
  Phase A checklist: Nikon MAID Type0003 (S-SDKD5000) on a real Windows booth + D5000.
  Does NOT enable production cutover. Does NOT remove digiCam.

.NOTES
  Run elevated only if needed for USB. Camera must be PTP mode (not Mass Storage).
  VC++ 2017 x64 redistributable required per Nikon Module ReadMe.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = "",
  [string]$MaidBinaryDir = ""
)

$ErrorActionPreference = "Continue"
if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}

Write-Host "=== Phase A: Nikon MAID Type0003 smoke (D5000) ===" -ForegroundColor Cyan
Write-Host "RepoRoot=$RepoRoot"
Write-Host "Strict rule: digiCam stays installed; do not set PB_CAMERA_MAID_RUNTIME=1 until this checklist PASSes."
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

Assert-Step "Windows OS" ($env:OS -eq 'Windows_NT') "Run this script on the booth PC, not macOS."

$vc = $null
foreach ($p in @(
    'HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64',
    'HKLM:\SOFTWARE\WOW6432Node\Microsoft\VisualStudio\14.0\VC\Runtimes\x64'
  )) {
  $vc = Get-ItemProperty -Path $p -ErrorAction SilentlyContinue
  if ($vc) { break }
}
$vcDll = Test-Path (Join-Path $env:SystemRoot 'System32\vcruntime140.dll')
Assert-Step "VC++ 2015-2022 x64 runtime" (($null -ne $vc) -or $vcDll) "Install 'Visual C++ Redistributable x64' (2015-2022) from Microsoft — Nikon Type0003 needs it."

if (-not $MaidBinaryDir) {
  $MaidBinaryDir = Join-Path $RepoRoot 'S-SDKD5000-011BF-ALLIN\Module\Win\Binary Files\x64'
}
$md3 = Join-Path $MaidBinaryDir 'Type0003.md3'
Assert-Step "Type0003.md3 present" (Test-Path $md3) "Place licensed S-SDK Win x64 binaries at: $MaidBinaryDir (gitignored)."

$sampleSln = Join-Path $RepoRoot 'S-SDKD5000-011BF-ALLIN\Module\Win\Sample Program\Type0003_CtrlSample_Win\win\Type0003Ctrl.sln'
Assert-Step "Official Type0003 sample solution present" (Test-Path $sampleSln) "Open and build Type0003Ctrl.sln (VS2017+) on this PC."

Write-Host ""
Write-Host "Manual field steps (must tick on D5000 USB):" -ForegroundColor Yellow
Write-Host "  1. Camera SETUP → USB → PTP (MTP/Mass Storage will FAIL control)."
Write-Host "  2. Close digiCamControl / pb-camera-daemon / Imaging Edge (exclusive USB)."
Write-Host "  3. Build+run Type0003_CtrlSample_Win — confirm: enum camera, Live View, capture JPEG."
Write-Host "  4. Acceptance: LV usable (>= ~5 fps), shutter→JPEG within Bridge capture timeout."
Write-Host "  5. Then run Phase B: .\scripts\smoke-nikon-maid-phase-b.ps1 (+ build maid-core + daemon x64)."
Write-Host "  6. Soak LobFon before PB_CAMERA_MAID_RUNTIME=1 and any DIGICAM_FALLBACK=0 (Phase C)."
Write-Host ""

if ($fail -gt 0) {
  Write-Host "Phase A automated prechecks: $fail FAIL — fix before claiming spike done." -ForegroundColor Red
  exit 1
}

Write-Host "Phase A automated prechecks: PASS — complete MANUAL steps 1–4 on hardware, then Phase B." -ForegroundColor Green
exit 0
