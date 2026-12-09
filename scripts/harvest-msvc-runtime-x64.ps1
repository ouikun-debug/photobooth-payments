#Requires -Version 5.1
<#
.SYNOPSIS
  Copy Microsoft MSVC x64 CRT DLLs (app-local redistributable set) into
  native/maid-core/runtime-x64/ for OTA / beside PbMaidCore.dll.

.NOTES
  Microsoft allows redistributing these DLLs with your application (Visual C++
  Redistributable files). Prefer the VS Redist\MSVC\...\Microsoft.VC*.CRT folder
  over copying from System32 when possible.

  After a successful harvest on any Windows+VS machine, commit the DLLs under
  native/maid-core/runtime-x64/ so booth OTA is CRT-complete without a separate
  VC++ installer step.
#>
[CmdletBinding()]
param(
  [string]$RepoRoot = "",
  [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
if (-not $RepoRoot) {
  $RepoRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}
if (-not $OutDir) {
  $OutDir = Join-Path $RepoRoot 'native\maid-core\runtime-x64'
}

$required = @(
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'msvcp140.dll'
)
$optional = @(
  'msvcp140_1.dll',
  'msvcp140_2.dll',
  'concrt140.dll',
  'vccorlib140.dll'
)

function Find-MsvcCrtDir {
  $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
  if (-not (Test-Path $vswhere)) { return $null }
  $install = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if (-not $install) { return $null }
  $redistRoot = Join-Path $install 'VC\Redist\MSVC'
  if (-not (Test-Path $redistRoot)) { return $null }
  $candidates = Get-ChildItem -Path $redistRoot -Directory -ErrorAction SilentlyContinue |
    Sort-Object Name -Descending
  foreach ($ver in $candidates) {
    foreach ($leaf in @('Microsoft.VC143.CRT', 'Microsoft.VC142.CRT', 'Microsoft.VC141.CRT')) {
      $crt = Join-Path $ver.FullName "x64\$leaf"
      if (Test-Path (Join-Path $crt 'vcruntime140.dll')) { return $crt }
    }
  }
  return $null
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$crtDir = Find-MsvcCrtDir
$sourceLabel = $null
$sourceFiles = @{}

if ($crtDir) {
  $sourceLabel = $crtDir
  foreach ($name in ($required + $optional)) {
    $p = Join-Path $crtDir $name
    if (Test-Path $p) { $sourceFiles[$name] = $p }
  }
} else {
  # Fallback: system32 (still redistributable when shipping with your app build)
  $sys = Join-Path $env:SystemRoot 'System32'
  $sourceLabel = $sys
  foreach ($name in ($required + $optional)) {
    $p = Join-Path $sys $name
    if (Test-Path $p) { $sourceFiles[$name] = $p }
  }
}

$missing = @()
foreach ($name in $required) {
  if (-not $sourceFiles.ContainsKey($name)) { $missing += $name }
}
if ($missing.Count -gt 0) {
  throw "MSVC CRT incomplete from $sourceLabel — missing: $($missing -join ', '). Install VS Build Tools C++ x64 or VC++ Redistributable x64."
}

foreach ($name in $sourceFiles.Keys) {
  Copy-Item -Force -Path $sourceFiles[$name] -Destination (Join-Path $OutDir $name)
}

$manifest = @(
  "# App-local MSVC x64 CRT for PbMaidCore / Type0003",
  "# Harvested: $((Get-Date).ToUniversalTime().ToString('o'))",
  "# Source: $sourceLabel",
  "# License: Microsoft Visual C++ Redistributable (redistribute with the app only).",
  ""
) + ($sourceFiles.Keys | Sort-Object | ForEach-Object { $_ })
$manifestPath = Join-Path $OutDir 'RUNTIME_MANIFEST.txt'
Set-Content -Path $manifestPath -Value $manifest -Encoding UTF8

Write-Host "Harvested MSVC CRT → $OutDir" -ForegroundColor Green
Write-Host "Source: $sourceLabel"
Get-ChildItem $OutDir -Filter *.dll | ForEach-Object { Write-Host ("  " + $_.Name) }
return $OutDir
