#Requires -Version 5.1
<#
.SYNOPSIS
  Build PbMaidCore.dll (x64) against a local Nikon S-SDKD5000 Type0003 tree.
  Does NOT copy Nikon sources into git — compiles Function.cpp/CallBack.cpp from PB_MAID_SDK / repo sidecar.

.NOTES
  Requires Visual Studio Build Tools (cl.exe) + Windows SDK.
  digiCam must be stopped before testing USB exclusive access.
#>
[CmdletBinding()]
param(
  [string]$MaidSdkRoot = "",
  [string]$OutDir = ""
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)
if (-not $OutDir) { $OutDir = Join-Path $ScriptDir "bin" }

if (-not $MaidSdkRoot) {
  if ($env:PB_MAID_SDK) { $MaidSdkRoot = $env:PB_MAID_SDK.Trim() }
  else { $MaidSdkRoot = Join-Path $RepoRoot "S-SDKD5000-011BF-ALLIN" }
}

$headerDir = Join-Path $MaidSdkRoot "Module\Win\Header Files"
$sampleDir = Join-Path $MaidSdkRoot "Module\Win\Sample Program\Type0003_CtrlSample_Win"
$binaryDir = Join-Path $MaidSdkRoot "Module\Win\Binary Files\x64"
$fn = Join-Path $sampleDir "Function.cpp"
$cb = Join-Path $sampleDir "CallBack.cpp"
$md3 = Join-Path $binaryDir "Type0003.md3"

if (-not (Test-Path $headerDir)) { throw "MAID headers missing: $headerDir" }
if (-not (Test-Path $fn)) { throw "MAID sample Function.cpp missing: $fn (install S-SDKD5000 locally)" }
if (-not (Test-Path $cb)) { throw "MAID sample CallBack.cpp missing: $cb" }
if (-not (Test-Path $md3)) { throw "Type0003.md3 missing: $md3" }

$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vcvars = $null
if (Test-Path $vswhere) {
  $install = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  if ($install) {
    $cand = Join-Path $install "VC\Auxiliary\Build\vcvars64.bat"
    if (Test-Path $cand) { $vcvars = $cand }
  }
}
if (-not $vcvars) {
  throw "vcvars64.bat not found. Install VS Build Tools with C++ x64 workload."
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$outDll = Join-Path $OutDir "PbMaidCore.dll"
$rsp = Join-Path $OutDir "pb_maid_build.rsp"
@(
  "/nologo"
  "/LD"
  "/O2"
  "/EHsc"
  "/D_WINDOWS"
  "/DWIN32"
  "/DPB_MAID_CORE_EXPORTS"
  "/I`"$headerDir`""
  "/I`"$sampleDir`""
  "/I`"$ScriptDir`""
  "`"$(Join-Path $ScriptDir 'pb_maid_api.cpp')`""
  "`"$(Join-Path $ScriptDir 'pb_maid_globals.cpp')`""
  "`"$fn`""
  "`"$cb`""
  "/Fe:`"$outDll`""
  "/link"
  "/DLL"
  "user32.lib"
) | Set-Content -Path $rsp -Encoding ASCII

$cmd = @"
call "$vcvars" >nul
cl @"$rsp"
if errorlevel 1 exit /b 1
copy /Y "$md3" "$OutDir\Type0003.md3" >nul
if exist "$binaryDir\NkdPTP.dll" copy /Y "$binaryDir\NkdPTP.dll" "$OutDir\" >nul
if exist "$binaryDir\NkRoyalmile.dll" copy /Y "$binaryDir\NkRoyalmile.dll" "$OutDir\" >nul
if exist "$binaryDir\dnssd.dll" copy /Y "$binaryDir\dnssd.dll" "$OutDir\" >nul
"@
$bat = Join-Path $OutDir "_build_maid_core.bat"
Set-Content -Path $bat -Value $cmd -Encoding ASCII
$p = Start-Process -FilePath "cmd.exe" -ArgumentList "/c `"$bat`"" -Wait -PassThru -NoNewWindow
if ($p.ExitCode -ne 0 -or -not (Test-Path $outDll)) {
  throw "PbMaidCore.dll build failed (exit=$($p.ExitCode)). See cl output above."
}

# App-local MSVC CRT beside PbMaidCore (all-in-one; no separate VC++ installer on booth)
$runtimeDir = Join-Path $ScriptDir 'runtime-x64'
$harvest = Join-Path $RepoRoot 'scripts\harvest-msvc-runtime-x64.ps1'
$vcr = Join-Path $runtimeDir 'vcruntime140.dll'
if (-not (Test-Path $vcr) -and (Test-Path $harvest)) {
  Write-Host "runtime-x64 empty — harvesting MSVC CRT from VS Redist..." -ForegroundColor Yellow
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $harvest -RepoRoot $RepoRoot -OutDir $runtimeDir
}
if (Test-Path $vcr) {
  Get-ChildItem -Path $runtimeDir -Filter '*.dll' -ErrorAction SilentlyContinue | ForEach-Object {
    Copy-Item -Force -Path $_.FullName -Destination (Join-Path $OutDir $_.Name)
  }
  Write-Host "Copied app-local MSVC CRT into $OutDir" -ForegroundColor Green
} else {
  Write-Host "WARN: no app-local CRT in runtime-x64 — install VC++ x64 redistributable or run harvest-msvc-runtime-x64.ps1" -ForegroundColor Yellow
}

Write-Host "Built: $outDll"
Write-Host "Copied Type0003.md3 (+ PTP siblings if present) into $OutDir"
Write-Host "Next: stop digiCam, set PB_CAMERA_BACKEND=maid PB_MAID_DIR=$OutDir, rebuild pb-camera-daemon -Platform x64"
return $outDll
