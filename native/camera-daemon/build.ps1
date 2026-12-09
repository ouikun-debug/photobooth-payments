#Requires -Version 5.1
<#
.SYNOPSIS
  Build pb-camera-daemon.exe (.NET Framework 4.8) with the Windows built-in csc.exe.
  No Visual Studio required.

.PARAMETER Platform
  x86 (default) — matches digiCamControl Program Files (x86) Devices.dll / native modules.
  x64 — required when testing gated MAID Type0003.md3 (S-SDK Win x64). Do not mix x64 daemon + x86 DCC.
#>
[CmdletBinding()]
param(
  [string]$OutDir = "",
  [ValidateSet('x86', 'x64')]
  [string]$Platform = 'x86'
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutDir) { $OutDir = Join-Path $ScriptDir "bin" }

$cscCandidates = if ($Platform -eq 'x64') {
  @(
    "${env:WINDIR}\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
    "${env:WINDIR}\Microsoft.NET\Framework\v4.0.30319\csc.exe"
  )
} else {
  @(
    "${env:WINDIR}\Microsoft.NET\Framework\v4.0.30319\csc.exe",
    "${env:WINDIR}\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
  )
}
$csc = $null
foreach ($c in $cscCandidates) {
  if ($c -and (Test-Path $c)) { $csc = $c; break }
}
if (-not $csc) {
  throw "csc.exe not found. Install .NET Framework 4.8 Developer Pack / Targeting Pack, or use a machine with Framework\v4.0.30319\csc.exe."
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$outExe = Join-Path $OutDir "pb-camera-daemon.exe"
$sources = @(
  (Join-Path $ScriptDir "ICameraSession.cs"),
  (Join-Path $ScriptDir "CameraBackendConfig.cs"),
  (Join-Path $ScriptDir "NativeGatedSession.cs"),
  (Join-Path $ScriptDir "MaidCameraSession.cs"),
  (Join-Path $ScriptDir "Program.cs"),
  (Join-Path $ScriptDir "CameraWorker.cs"),
  (Join-Path $ScriptDir "LoopbackHttpServer.cs")
)
foreach ($s in $sources) {
  if (-not (Test-Path $s)) { throw "Missing source: $s" }
}

Write-Host "Compiling pb-camera-daemon.exe ($Platform) with $csc ..."
& $csc /nologo /optimize+ /platform:$Platform /target:winexe /out:"$outExe" $sources
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $outExe)) {
  throw "csc failed (exit=$LASTEXITCODE)"
}

Write-Host "Built: $outExe"
Write-Host "Default backend=digicam_devices. maid needs x64 + native/maid-core PbMaidCore.dll; edsdk still gated."
Write-Host "Bridge prefers maid only when PB_CAMERA_MAID_RUNTIME=1 and /health nativeReady=true."
return $outExe
