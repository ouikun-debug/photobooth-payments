#Requires -Version 5.1
<#
.SYNOPSIS
  Build pb-camera-daemon.exe (.NET Framework 4.8 / x86) with the Windows built-in csc.exe.
  No Visual Studio required. Runtime loads CameraControl.Devices.dll from digiCamControl.
#>
[CmdletBinding()]
param(
  [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $OutDir) { $OutDir = Join-Path $ScriptDir "bin" }

$cscCandidates = @(
  "${env:WINDIR}\Microsoft.NET\Framework\v4.0.30319\csc.exe",
  "${env:WINDIR}\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
)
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
  (Join-Path $ScriptDir "Program.cs"),
  (Join-Path $ScriptDir "CameraWorker.cs"),
  (Join-Path $ScriptDir "LoopbackHttpServer.cs")
)
foreach ($s in $sources) {
  if (-not (Test-Path $s)) { throw "Missing source: $s" }
}

# Prefer 32-bit (x86) to match digiCamControl Program Files (x86) native EDSDK / Nikon modules.
Write-Host "Compiling pb-camera-daemon.exe with $csc ..."
& $csc /nologo /optimize+ /platform:x86 /target:winexe /out:"$outExe" $sources
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $outExe)) {
  throw "csc failed (exit=$LASTEXITCODE)"
}

Write-Host "Built: $outExe"
return $outExe
