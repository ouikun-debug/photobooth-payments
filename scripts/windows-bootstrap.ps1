<#
.SYNOPSIS
  All-in-One Windows Booth Bootstrap, Preflight Doctor, Updater, Auto-Start, and Kiosk Launcher.
.DESCRIPTION
  Compatible with Windows 10 (1809+, Home/Pro/LTSC) and Windows 11 (x64 & ARM64),
  using built-in Windows PowerShell 5.1 or PowerShell 7+.
  Handles missing winget, missing Git, UTF-8 without BOM, browser discovery,
  version verification against the Central Server, stale port cleanup, and crash recovery.
#>
param(
  [ValidateSet("Start", "Update", "Doctor", "InstallAutoStart", "InstallRemoteSsh", "ProvisionAll", "CleanupConflicts", "RepairSsh", "RestartKiosk", "SetupCustomerCF", "Stop")]
  [string]$Action = "Start",
  [switch]$NonInteractive,
  [switch]$AutoInstall,
  [switch]$AutoApprove,
  [string]$HandoffFile = ""
)

if ($env:PHOTOBOOTH_NON_INTERACTIVE -eq "1") {
  $NonInteractive = $true
}
if ($env:PB_AUTO_INSTALL -eq "1") {
  $AutoInstall = $true
}

# Read and immediately delete any one-time UAC env handoff file passed from install-from-domain.ps1
if ($HandoffFile -and (Test-Path $HandoffFile)) {
  try {
    $ho = Get-Content -Path $HandoffFile -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($ho.PB_BOOTH_ID)    { $env:PB_BOOTH_ID    = [string]$ho.PB_BOOTH_ID }
    if ($ho.PB_BOOTH_TOKEN) { $env:PB_BOOTH_TOKEN = [string]$ho.PB_BOOTH_TOKEN }
    if ($ho.PB_INSTALL_DIR) { $env:PB_INSTALL_DIR = [string]$ho.PB_INSTALL_DIR }
    if ($ho.PB_CENTRAL_URL) { $env:PB_CENTRAL_URL = [string]$ho.PB_CENTRAL_URL }
  } catch {} finally {
    Remove-Item -Path $HandoffFile -Force -ErrorAction SilentlyContinue
  }
}

$ErrorActionPreference = "Stop"

# Force UTF-8 console output and TLS 1.2 for older Windows 10 builds
try {
  [Console]::InputEncoding = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  } catch {}
}

# Prefer PHOTOBOOTH_REPO_ROOT so OTA can spawn a TEMP copy of this script without resolving
# RepoRoot from $PSScriptRoot\.. (which would point at %TEMP%\..).
if ($env:PHOTOBOOTH_REPO_ROOT -and (Test-Path $env:PHOTOBOOTH_REPO_ROOT)) {
  $RepoRoot = (Resolve-Path $env:PHOTOBOOTH_REPO_ROOT).Path
} else {
  $RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
}
Set-Location $RepoRoot

$EnvFile = if ($env:ENV_AGENT_PATH) { $env:ENV_AGENT_PATH } else { Join-Path $RepoRoot ".env.agent" }
$BridgeDir = Join-Path $RepoRoot "src\bridge"
$KioskDistDir = Join-Path $RepoRoot "dist\kiosk"
$VersionFile = Join-Path $RepoRoot "version.json"
$DefaultCentralUrl = "https://photobooth.betweensunandmoon.coffee"
$script:OtaPreferCentral = $false

# --- Helper Functions ---

$OtaLogFile = Join-Path $RepoRoot "logs\ota-updater.log"

function Write-BootstrapLine([string]$Line, [ConsoleColor]$Color = [ConsoleColor]::Gray, [switch]$IsError) {
  if ($NonInteractive) {
    $ts = (Get-Date).ToString("yyyy-MM-ddTHH:mm:ss")
    $formatted = "[$ts] $Line"
    # Write directly to OS stdout/stderr (never Write-Output, which would pollute PowerShell function return pipelines!)
    # so ota-runner.mjs captures every status/error line into logs/ota-updater.log and Admin logTail.
    $wroteStd = $false
    try {
      if ($IsError) {
        [Console]::Error.WriteLine($formatted)
        [Console]::Error.Flush()
      } else {
        [Console]::Out.WriteLine($formatted)
        [Console]::Out.Flush()
      }
      $wroteStd = $true
    } catch {}
    if (-not $wroteStd) {
      try {
        $logDir = Split-Path $OtaLogFile -Parent
        if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::AppendAllText($OtaLogFile, "$formatted`r`n", $utf8NoBom)
      } catch {}
    }
    return
  }
  Write-Host $Line -ForegroundColor $Color
}

function Write-Section($title) {
  if ($NonInteractive) {
    Write-BootstrapLine "=== $title ===" -Color Cyan
    return
  }
  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host "  $title" -ForegroundColor Cyan
  Write-Host "============================================================" -ForegroundColor Cyan
}

function Write-Ok($msg)   { Write-BootstrapLine "  [OK]   $msg" -Color Green }
function Write-Warn($msg) { Write-BootstrapLine "  [WARN] $msg" -Color Yellow }
function Write-Err($msg)  { Write-BootstrapLine "  [ERR]  $msg" -Color Red -IsError }
function Write-Info($msg) { Write-BootstrapLine "  [INFO] $msg" -Color Gray }

function Test-IsAdministrator {
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Refresh-ProcessPath {
  $nodeHintDir = $null
  if ($env:PHOTOBOOTH_NODE_EXE -and (Test-Path $env:PHOTOBOOTH_NODE_EXE)) {
    $nodeHintDir = Split-Path $env:PHOTOBOOTH_NODE_EXE -Parent
  }
  $currentPath = $env:Path
  $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $combined = @()
  # Always prioritize the running Node.js 22 directory passed from Booth Bridge and preserve inherited PATH
  if ($nodeHintDir) { $combined += $nodeHintDir }
  if ($currentPath) { $combined += $currentPath }
  if ($machinePath) { $combined += $machinePath }
  if ($userPath) { $combined += $userPath }
  $extraDirs = @(
    "$env:ProgramFiles\nodejs",
    "${env:ProgramFiles(x86)}\nodejs",
    "$env:LOCALAPPDATA\Programs\nodejs",
    "$env:ProgramFiles\Git\cmd",
    "${env:ProgramFiles(x86)}\Git\cmd"
  )
  foreach ($d in $extraDirs) {
    if ($d -and (Test-Path $d)) { $combined += $d }
  }
  $seen = @{}
  $unique = @()
  foreach ($chunk in $combined) {
    foreach ($entry in ($chunk -split ";")) {
      $trimmed = $entry.Trim()
      if ($trimmed -and (-not $seen.ContainsKey($trimmed.ToLower()))) {
        $seen[$trimmed.ToLower()] = $true
        $unique += $trimmed
      }
    }
  }
  $env:Path = ($unique -join ";")
}

function Get-WindowsInfo {
  $os = [Environment]::OSVersion.Version
  $caption = "Windows"
  $displayVersion = ""
  try {
    $reg = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion" -ErrorAction SilentlyContinue
    if ($reg.ProductName) { $caption = $reg.ProductName }
    if ($reg.DisplayVersion) { $displayVersion = $reg.DisplayVersion }
    elseif ($reg.ReleaseId) { $displayVersion = $reg.ReleaseId }
    if ($os.Build -ge 22000 -and $caption -like "*Windows 10*") {
      $caption = $caption -replace "Windows 10", "Windows 11"
    }
  } catch {}
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or $env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { "arm64" } else { "x64" }
  return [PSCustomObject]@{
    Caption = "$caption $displayVersion (Build $($os.Build))".Trim()
    Build = $os.Build
    Arch = $arch
    PSVersion = $PSVersionTable.PSVersion.ToString()
  }
}

function Get-NodeStatus {
  Refresh-ProcessPath
  $nodePath = $null
  if ($env:PHOTOBOOTH_NODE_EXE -and (Test-Path $env:PHOTOBOOTH_NODE_EXE)) {
    $nodePath = $env:PHOTOBOOTH_NODE_EXE
  } else {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $nodePath = $cmd.Source }
  }
  if (-not $nodePath) {
    return [PSCustomObject]@{ Found = $false; Path = $null; Version = $null; Major = 0; Minor = 0; Compatible = $false }
  }
  $raw = (& $nodePath -v 2>$null)
  if ($raw -is [array]) { $raw = $raw[0] }
  if (-not $raw) {
    return [PSCustomObject]@{ Found = $false; Path = $nodePath; Version = $null; Major = 0; Minor = 0; Compatible = $false }
  }
  $vText = $raw.Trim().TrimStart("v")
  $parts = $vText.Split(".")
  $maj = [int]$parts[0]
  $min = if ($parts.Length -ge 2) { [int]$parts[1] } else { 0 }
  $ok = ($maj -gt 22) -or ($maj -eq 22 -and $min -ge 5)
  return [PSCustomObject]@{
    Found = $true
    Path = $nodePath
    Version = "v$vText"
    Major = $maj
    Minor = $min
    Compatible = $ok
  }
}

function Resolve-NodeExe {
  $st = Get-NodeStatus
  if ($st.Found -and $st.Compatible -and $st.Path) {
    return $st.Path
  }
  if ($env:PHOTOBOOTH_NODE_EXE -and (Test-Path $env:PHOTOBOOTH_NODE_EXE)) {
    return $env:PHOTOBOOTH_NODE_EXE
  }
  return "node"
}

function Ensure-Node22 {
  $st = Get-NodeStatus
  if ($st.Found -and $st.Compatible) {
    Write-Ok "Node.js $($st.Version) is ready ($($st.Path))"
    return $true
  }

  if ($st.Found) {
    Write-Warn "Found Node.js $($st.Version), but Node.js v22.5+ LTS is required"
  } else {
    Write-Warn "Node.js is not installed on this PC"
  }

  if ($NonInteractive) {
    Write-Err "NonInteractive mode: Node.js v22.5+ not found in PATH - aborting"
    return $false
  }

  if (-not $AutoInstall) {
    $ans = Read-Host "  Install Node.js 22 LTS automatically now? [Y/n]"
    if ($ans -and $ans.Trim().ToLower() -eq "n") {
      Write-Info "Manual download: https://nodejs.org/en/download (choose v22 LTS)"
      return $false
    }
  } else {
    Write-Info "AutoInstall enabled - installing Node.js 22 LTS..."
  }

  # Method 1: winget (Windows 11 and updated Windows 10)
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    Write-Info "Installing OpenJS.NodeJS.LTS via winget..."
    & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    Refresh-ProcessPath
    $st2 = Get-NodeStatus
    if ($st2.Found -and $st2.Compatible) {
      Write-Ok "Installed Node.js $($st2.Version) via winget"
      return $true
    }
    Write-Warn "winget install incomplete - falling back to official nodejs.org .msi installer"
  } else {
    Write-Info "winget unavailable (older Windows 10 / LTSC) - downloading official .msi from nodejs.org"
  }

  # Method 2: Direct official MSI download from nodejs.org
  $win = Get-WindowsInfo
  $msiArch = if ($win.Arch -eq "arm64") { "arm64" } else { "x64" }
  $nodeVer = "v22.14.0"
  try {
    $index = Invoke-RestMethod -Uri "https://nodejs.org/dist/index.json" -TimeoutSec 15
    $latest22 = $index | Where-Object { $_.version -like "v22.*" } | Select-Object -First 1
    if ($latest22 -and $latest22.version) {
      $nodeVer = $latest22.version
    }
  } catch {
    Write-Warn "Could not fetch latest Node.js index; using default $nodeVer"
  }

  $msiUrl = "https://nodejs.org/dist/$nodeVer/node-$nodeVer-$msiArch.msi"
  $msiFile = Join-Path $env:TEMP "node-$nodeVer-$msiArch.msi"
  Write-Info "Downloading $msiUrl ..."
  Invoke-WebRequest -Uri $msiUrl -OutFile $msiFile -UseBasicParsing -TimeoutSec 120
  Write-Info "Installing Node.js $nodeVer (UAC prompt may appear)..."
  Start-Process -FilePath "msiexec.exe" -ArgumentList "/i", "`"$msiFile`"", "/passive", "/norestart" -Wait
  Remove-Item $msiFile -Force -ErrorAction SilentlyContinue

  Refresh-ProcessPath
  $st3 = Get-NodeStatus
  if ($st3.Found -and $st3.Compatible) {
    Write-Ok "Installed Node.js $($st3.Version) successfully"
    return $true
  }

  Write-Err "Node.js 22 still not detected after install. Close this window and run Start-PhotoBooth.bat again, or download from https://nodejs.org"
  return $false
}

function Parse-EnvFile($path) {
  $map = @{}
  if (-not (Test-Path $path)) { return $map }
  foreach ($line in [System.IO.File]::ReadAllLines($path, [System.Text.Encoding]::UTF8)) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
    $idx = $trimmed.IndexOf("=")
    if ($idx -gt 0) {
      $k = $trimmed.Substring(0, $idx).Trim()
      $v = $trimmed.Substring($idx + 1).Trim()
      if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
        if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
      }
      $map[$k] = $v
    }
  }
  return $map
}

function Write-Utf8NoBom($path, $content) {
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($path, $content, $utf8NoBom)
}

function Get-InstalledPrinters {
  $list = @()
  try {
    $list = Get-Printer -ErrorAction Stop | Select-Object Name, Default, PrinterStatus
  } catch {
    try {
      $list = Get-CimInstance Win32_Printer -ErrorAction SilentlyContinue | ForEach-Object {
        [PSCustomObject]@{ Name = $_.Name; Default = $_.Default; PrinterStatus = $_.PrinterStatus }
      }
    } catch {}
  }
  return $list
}

function Find-KioskBrowser($overridePath) {
  $candidates = @()
  if ($overridePath) { $candidates += $overridePath }
  $candidates += @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\Application\brave.exe"
  )
  foreach ($p in $candidates) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  return $null
}

function Get-LocalBuildInfo {
  $ver = "unknown"
  $commit = $null
  $mode = if (Test-Path (Join-Path $RepoRoot ".git")) { "git" } else { "bundle" }
  if (Test-Path $VersionFile) {
    try {
      $j = Get-Content $VersionFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($j.version) { $ver = $j.version }
      if ($j.commit) { $commit = $j.commit }
    } catch {}
  } elseif (Test-Path (Join-Path $BridgeDir "package.json")) {
    try {
      $j = Get-Content (Join-Path $BridgeDir "package.json") -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($j.version) { $ver = $j.version }
    } catch {}
  }
  if (-not $commit -and $mode -eq "git") {
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
      $sha = (& git rev-parse --short HEAD 2>$null)
      if ($sha) { $commit = $sha.Trim() }
    }
  }
  return [PSCustomObject]@{ Version = $ver; Commit = $commit; Mode = $mode }
}

function Check-CentralHealthAndVersion($centralUrl, $localInfo) {
  if (-not $centralUrl) { return $null }
  $url = $centralUrl.TrimEnd("/") + "/health"
  try {
    $res = Invoke-RestMethod -Uri $url -TimeoutSec 8
    if ($res.ok) {
      Write-Ok "เชื่อมต่อเซิร์ฟเวอร์กลางสำเร็จ ($centralUrl) [server v$($res.version)]"
      if ($res.version -and $localInfo.Version -ne "unknown" -and $res.version -ne $localInfo.Version) {
        Write-Warn "เวอร์ชันเครื่องตู้ ($($localInfo.Version)) ต่างจากเซิร์ฟเวอร์ ($($res.version)) — แนะนำรัน Update-PhotoBooth.bat"
      } elseif ($res.commit -and $localInfo.Commit -and $res.commit -ne $localInfo.Commit) {
        Write-Warn "โค้ดเครื่องตู้ (commit $($localInfo.Commit)) เก่ากว่าเซิร์ฟเวอร์ ($($res.commit)) — แนะนำรัน Update-PhotoBooth.bat"
      } else {
        Write-Ok "เวอร์ชันตรงกับเซิร์ฟเวอร์กลาง"
      }
      return $res
    }
  } catch {
    Write-Warn "ยังติดต่อ $url ไม่ได้: $($_.Exception.Message)"
  }
  return $null
}

function Run-EnvWizard {
  Write-Section "First-Time Booth Configuration (.env.agent Wizard)"
  Write-Host "  (Press Enter to accept default values in brackets)" -ForegroundColor Gray
  Write-Host ""

  $central = Read-Host "  1. Central Server URL [$DefaultCentralUrl]"
  if (-not $central.Trim()) { $central = $DefaultCentralUrl }
  $central = $central.Trim().TrimEnd("/")

  $boothId = ""
  while (-not $boothId) {
    $boothId = (Read-Host "  2. Booth ID (e.g. booth-01)").Trim()
  }

  $boothToken = ""
  while (-not $boothToken) {
    $boothToken = (Read-Host "  3. Paste BOOTH_TOKEN (from Admin Dashboard)").Trim()
  }

  $portIn = (Read-Host "  4. Local Bridge Port LOCAL_PORT [8181]").Trim()
  if (-not $portIn) { $portIn = "8181" }

  Write-Host ""
  Write-Info "Detecting installed Windows printers..."
  $printers = Get-InstalledPrinters
  if ($printers -and $printers.Count -gt 0) {
    foreach ($p in $printers) {
      $defTag = if ($p.Default) { " (Default)" } else { "" }
      Write-Host "     - $($p.Name)$defTag" -ForegroundColor White
    }
  } else {
    Write-Warn "No printers detected (can be configured later in Admin Dashboard)"
  }
  $printerName = (Read-Host "  5. Printer Name PRINTER_NAME (leave blank for Default Printer)").Trim()

  $dslrAns = (Read-Host "  6. Enable USB DSLR via digiCamControl? [y/N]").Trim().ToLower()
  $dslrUrl = "http://127.0.0.1:5513"
  if ($dslrAns -eq "y") {
    $dslrIn = (Read-Host "     DSLR_API_URL [$dslrUrl]").Trim()
    if ($dslrIn) { $dslrUrl = $dslrIn }
  }

  $bundleUrl = (Read-Host "  7. Optional BOOTH_BUNDLE_URL override (leave blank)").Trim()

  $content = @"
# Generated by Photo Booth Windows One-Click Wizard
CENTRAL_API_URL=$central
BOOTH_ID=$boothId
BOOTH_TOKEN=$boothToken
LOCAL_PORT=$portIn
BRIDGE_DATA_DIR=./data/bridge

# Optional Windows Printer (leave blank for system default printer)
PRINTER_NAME=$printerName
PRINT_DRY_RUN=false

# Optional USB DSLR Adapter (loopback only; for cameraMode = dslr or hybrid)
DSLR_API_URL=$dslrUrl
DSLR_HEADLESS_URL=http://127.0.0.1:5514
DSLR_PROVIDER=auto
DSLR_CAPTURE_DIR=
DSLR_CAPTURE_CMD=

# Optional Windows Kiosk Browser & Update overrides
BROWSER_PATH=
KIOSK_SCALE_FACTOR=
BOOTH_BUNDLE_URL=$bundleUrl
"@

  Write-Utf8NoBom $EnvFile $content
  Write-Ok "Saved .env.agent (UTF-8 without BOM)"

  $autoAns = (Read-Host "  Enable Kiosk Auto-Start at Windows logon? [Y/n]").Trim().ToLower()
  if ($autoAns -ne "n") {
    Invoke-InstallAutoStart -ForceEnable
  }
}

function Ensure-BridgeAndKioskReady {
  # 1. Bridge dependencies (lightweight express-only, zero C++ build)
  $bridgeModules = Join-Path $BridgeDir "node_modules\express"
  if (-not (Test-Path $bridgeModules)) {
    Write-Info "กำลังติดตั้ง dependency ของ Booth Bridge (น้ำหนักเบา ไม่มี native build)..."
    Push-Location $BridgeDir
    try {
      if (Test-Path (Join-Path $BridgeDir "package-lock.json")) {
        & npm ci --omit=dev
      } else {
        & npm install --omit=dev
      }
      if ($LASTEXITCODE -ne 0) { throw "npm install สำหรับ src/bridge ไม่สำเร็จ" }
    } finally {
      Pop-Location
    }
    Write-Ok "ติดตั้ง Booth Bridge dependency สำเร็จ"
  }

  # 2. Kiosk SPA build
  $kioskIndex = Join-Path $KioskDistDir "index.html"
  if (-not (Test-Path $kioskIndex)) {
    if (Test-Path (Join-Path $RepoRoot "web\kiosk\package.json") -or (Test-Path (Join-Path $RepoRoot "web\kiosk\vite.config.ts"))) {
      Write-Info "ยังไม่พบ dist\kiosk — กำลัง build หน้าจอ Kiosk Studio..."
      if (-not (Test-Path (Join-Path $RepoRoot "node_modules\vite"))) {
        & npm ci
        if ($LASTEXITCODE -ne 0) { throw "npm ci ไม่สำเร็จ" }
      }
      & npm run build:kiosk
      if ($LASTEXITCODE -ne 0) { throw "npm run build:kiosk ไม่สำเร็จ" }
      Write-Ok "Build dist\kiosk สำเร็จ"
    } else {
      throw "ไม่พบโฟลเดอร์ dist\kiosk\index.html กรุณาใช้ชุดติดตั้ง Windows Bundle (npm run pack:windows)"
    }
  }
}

function Stop-StaleBridgeOnPort([int]$Port) {
  $pids = @()
  try {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop
    $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique
  } catch {
    # Fallback for older Windows where Get-NetTCPConnection might fail
    $lines = netstat -ano | Select-String ":$Port\s+.*LISTENING\s+(\d+)$"
    foreach ($m in $lines) {
      $p = $m.Matches[0].Groups[1].Value
      if ($p) { $pids += [int]$p }
    }
  }

  foreach ($procId in ($pids | Select-Object -Unique)) {
    if (-not $procId -or $procId -eq 0) { continue }
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq "node") {
      Write-Warn "พบ Booth Bridge เดิมค้างอยู่ที่พอร์ต $Port (PID $procId) — กำลังปิดเพื่อเริ่มใหม่..."
      Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
      Start-Sleep -Milliseconds 600
    } elseif ($proc) {
      throw "พอร์ต $Port ถูกโปรแกรมอื่นใช้งานอยู่ ($($proc.ProcessName) PID $procId) กรุณาเปลี่ยน LOCAL_PORT ใน .env.agent"
    }
  }
}

function Resolve-BridgeDataDir([hashtable]$EnvMap) {
  $raw = if ($EnvMap["BRIDGE_DATA_DIR"]) { $EnvMap["BRIDGE_DATA_DIR"].Trim() } else { "./data/bridge" }
  if ([System.IO.Path]::IsPathRooted($raw)) {
    return $raw
  }
  return [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $raw))
}

function Get-ProtectedRemoteSshPids([string]$DataDir) {
  $protected = @()
  $statePath = Join-Path $DataDir "remote-ssh-state.json"
  if (Test-Path $statePath) {
    try {
      $st = Get-Content $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($st.watchdogPid -and [int]$st.watchdogPid -gt 0) { $protected += [int]$st.watchdogPid }
      if ($st.cloudflaredPid -and [int]$st.cloudflaredPid -gt 0) { $protected += [int]$st.cloudflaredPid }
    } catch {}
  }
  # Defense in depth: also protect any live process whose command line is clearly the RemoteSSH watchdog
  # or its dedicated cloudflared binary / ssh://localhost:22 quick tunnel / named token tunnel (state file may be stale).
  try {
    $filter = "Name = 'powershell.exe' OR Name = 'pwsh.exe' OR Name = 'cloudflared.exe' OR Name = 'cloudflared-remote-ssh.exe'"
    $procs = Get-CimInstance Win32_Process -Filter $filter -ErrorAction SilentlyContinue
    foreach ($p in $procs) {
      $cmd = [string]$p.CommandLine
      if (-not $cmd) { continue }
      $name = [string]$p.Name
      if (
        ($name -like "*cloudflared-remote-ssh*") -or
        ($cmd -like "*remote-ssh-tunnel.ps1*") -or
        ($cmd -like "*cloudflared-remote-ssh*") -or
        ($cmd -like "*ssh://127.0.0.1:22*") -or
        ($cmd -like "*ssh://localhost:22*") -or
        ($cmd -like "*tunnel --no-autoupdate run --token*")
      ) {
        if ($p.ProcessId -and [int]$p.ProcessId -gt 0) { $protected += [int]$p.ProcessId }
      }
    }
  } catch {}
  return ($protected | Select-Object -Unique)
}

function Test-RemoteSshStandaloneAlive([string]$DataDir) {
  foreach ($pidVal in (Get-ProtectedRemoteSshPids $DataDir)) {
    try {
      if (Get-Process -Id $pidVal -ErrorAction SilentlyContinue) { return $true }
    } catch {}
  }
  $statePath = Join-Path $DataDir "remote-ssh-state.json"
  if (-not (Test-Path $statePath)) { return $false }
  try {
    $st = Get-Content $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if (-not $st) { return $false }
    if ($st.running -and ($st.hostname -or $st.remoteUrl) -and $st.updatedAt) {
      $ageSec = ((Get-Date).ToUniversalTime() - ([DateTime]::Parse([string]$st.updatedAt).ToUniversalTime())).TotalSeconds
      if ($ageSec -lt 180) { return $true }
    }
  } catch {}
  return $false
}

function Test-RemoteSshTaskMachineEmbedded {
  # True when PhotoBooth-RemoteSSH is registered for boot + auto-restart (machine-level embed).
  try {
    $task = Get-ScheduledTask -TaskName "PhotoBooth-RemoteSSH" -ErrorAction SilentlyContinue
    if (-not $task) { return $false }
    if ($task.State -eq "Disabled") { return $false }
    $settings = $task.Settings
    if (-not $settings) { return $false }
    $restartCount = 0
    try { $restartCount = [int]$settings.RestartCount } catch { $restartCount = 0 }
    if ($restartCount -lt 999) { return $false }
    if (Test-IsAdministrator) {
      $uid = [string]$task.Principal.UserId
      if ($uid -and ($uid -notmatch '(?i)SYSTEM')) { return $false }
    }
    $guard = Get-ScheduledTask -TaskName "PhotoBooth-RemoteSSH-Guard" -ErrorAction SilentlyContinue
    if (-not $guard -or $guard.State -eq "Disabled") { return $false }
    return $true
  } catch {
    return $false
  }
}

function Ensure-RemoteSshAlwaysOnline {
  param(
    [hashtable]$EnvMap,
    [string]$DataDir,
    [int]$WaitSeconds = 18,
    [string]$Reason = "keep-alive"
  )
  # INVARIANT (Senior): PhotoBooth-RemoteSSH is machine-embedded 24/7 —
  # AtStartup (SYSTEM) + RestartCount 999 + Guard every 2 minutes. Independent of Bridge/Kiosk/OTA/camera.
  try {
    $cf = Find-CloudflaredExe
    if ($cf) { Sync-CloudflaredRemoteSshBinary $cf }
  } catch {}

  if (-not (Test-RemoteSshTaskMachineEmbedded)) {
    Write-Info "กำลังฝัง PhotoBooth-RemoteSSH ระดับเครื่อง (บูตอัตโนมัติ + Guard บังคับรัน) [$Reason]..."
    try { Invoke-InstallRemoteSsh -Quiet } catch {
      Write-Warn "ฝัง PhotoBooth-RemoteSSH ไม่สำเร็จ: $($_.Exception.Message)"
    }
  }

  if (Test-RemoteSshStandaloneAlive $DataDir) {
    if ($Reason -eq "ota-pre-stop") {
      Write-Ok "PhotoBooth-RemoteSSH พร้อมแล้ว — จะคง SSH ไว้ขณะปิด Bridge"
    } else {
      Write-Ok "PhotoBooth-RemoteSSH ออนไลน์ 24/7 ฝังเครื่องแล้ว ($Reason)"
    }
    return $true
  }

  Write-Info "กำลังเปิด PhotoBooth-RemoteSSH แยกวงจร ($Reason)..."
  try {
    Start-ScheduledTask -TaskName "PhotoBooth-RemoteSSH" -ErrorAction SilentlyContinue
    Start-ScheduledTask -TaskName "PhotoBooth-RemoteSSH-Guard" -ErrorAction SilentlyContinue
  } catch {
    Write-Warn "Start PhotoBooth-RemoteSSH มีคำเตือน: $($_.Exception.Message)"
  }

  $deadline = (Get-Date).AddSeconds([Math]::Max(3, $WaitSeconds))
  while ((Get-Date) -lt $deadline) {
    if (Test-RemoteSshStandaloneAlive $DataDir) {
      Write-Ok "PhotoBooth-RemoteSSH ออนไลน์แล้ว ($Reason)"
      return $true
    }
    Start-Sleep -Milliseconds 900
  }
  Write-Warn "ยังไม่พบ PhotoBooth-RemoteSSH แยกวงจร ($Reason) — รัน irm <domain>/ssh.ps1 | iex เพื่อซ่อมด่วน"
  return $false
}

function Ensure-RemoteSshAliveForOta {
  param(
    [hashtable]$EnvMap,
    [string]$DataDir,
    [int]$WaitSeconds = 18
  )
  return (Ensure-RemoteSshAlwaysOnline -EnvMap $EnvMap -DataDir $DataDir -WaitSeconds $WaitSeconds -Reason "ota-pre-stop")
}

function Get-OtaLockPath([string]$DataDir) {
  return (Join-Path $DataDir "ota-lock.json")
}

function Get-KioskLauncherPidPath([string]$DataDir) {
  return (Join-Path $DataDir "kiosk-launcher.pid")
}

function Write-OtaLock {
  param(
    [string]$DataDir,
    [string]$ReleaseId = "",
    [string]$Version = "",
    [int]$Progress = 0,
    [string]$Phase = ""
  )
  if (-not $DataDir) { return }
  try {
    if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
    $obj = [ordered]@{
      releaseId = $ReleaseId
      version   = $Version
      progress  = $Progress
      phase     = $Phase
      updaterPid = $PID
      updatedAt = (Get-Date).ToUniversalTime().ToString("o")
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Get-OtaLockPath $DataDir), ($obj | ConvertTo-Json -Compress), $utf8NoBom)
  } catch {}
}

function Clear-OtaLock([string]$DataDir) {
  if (-not $DataDir) { return }
  try {
    $p = Get-OtaLockPath $DataDir
    if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue }
  } catch {}
}

function Test-OtaLockPresent([string]$DataDir) {
  if (-not $DataDir) { return $false }
  return (Test-Path (Get-OtaLockPath $DataDir))
}

function Write-KioskLauncherPid([string]$DataDir) {
  if (-not $DataDir) { return }
  try {
    if (-not (Test-Path $DataDir)) { New-Item -ItemType Directory -Path $DataDir -Force | Out-Null }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Get-KioskLauncherPidPath $DataDir), "$PID", $utf8NoBom)
  } catch {}
}

function Clear-KioskLauncherPid([string]$DataDir) {
  if (-not $DataDir) { return }
  try {
    $p = Get-KioskLauncherPidPath $DataDir
    if (Test-Path $p) { Remove-Item $p -Force -ErrorAction SilentlyContinue }
  } catch {}
}

function Stop-KioskLauncherForOta([string]$DataDir) {
  # Stop the Start-PhotoBooth / Invoke-StartKiosk PowerShell watchdog so it cannot respawn Bridge
  # during Backup-CurrentRuntime / file swap (root cause of OTA stuck at 78%).
  if (-not $DataDir) { return }
  $pidPath = Get-KioskLauncherPidPath $DataDir
  $launcherPid = 0
  if (Test-Path $pidPath) {
    try {
      $raw = (Get-Content $pidPath -Raw -ErrorAction SilentlyContinue).Trim()
      if ($raw -match '^\d+$') { $launcherPid = [int]$raw }
    } catch {}
  }
  if ($launcherPid -gt 0 -and $launcherPid -ne $PID) {
    try {
      $proc = Get-Process -Id $launcherPid -ErrorAction SilentlyContinue
      if ($proc) {
        Write-Info "หยุด Kiosk launcher watchdog (PID $launcherPid) ก่อนสำรอง/ติดตั้ง OTA..."
        Stop-Process -Id $launcherPid -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 400
      }
    } catch {}
  }
  Clear-KioskLauncherPid $DataDir
}

function Invoke-StopAll {
  Write-Section "หยุดการทำงาน Photo Booth Bridge & Kiosk"
  $envMap = Parse-EnvFile $EnvFile
  $port = if ($envMap["LOCAL_PORT"]) { [int]$envMap["LOCAL_PORT"] } else { 8181 }
  $dataDir = Resolve-BridgeDataDir $envMap

  # CRITICAL INVARIANT: Never kill PhotoBooth-RemoteSSH / PhotoBooth-RemoteSSH-Guard
  # or their watchdog/cloudflared SSH tunnel PIDs so technicians always retain 24/7 SSH access.
  $protectedSshPids = Get-ProtectedRemoteSshPids $dataDir

  # Close Kiosk Chrome/Edge FIRST so any existing Start-PhotoBooth watchdog exits cleanly
  # before we stop the Booth Bridge (prevents the old watchdog from immediately respawning Bridge).
  $profileFragment = "kiosk-browser-profile"
  try {
    $browsers = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe' OR Name = 'brave.exe'" -ErrorAction SilentlyContinue
    foreach ($b in $browsers) {
      if ($b.CommandLine -and $b.CommandLine -like "*$profileFragment*") {
        Stop-Process -Id $b.ProcessId -Force -ErrorAction SilentlyContinue
      }
    }
  } catch {}

  Start-Sleep -Milliseconds 700
  Stop-StaleBridgeOnPort -Port $port

  # Stop ONLY Bridge-owned Kiosk 8181 tunnel PIDs recorded by Bridge (never touch standalone SSH PIDs)
  $bridgeTunnelPidsPath = Join-Path $dataDir "bridge-tunnel-pids.json"
  if (Test-Path $bridgeTunnelPidsPath) {
    try {
      $rec = Get-Content $bridgeTunnelPidsPath -Raw -Encoding UTF8 | ConvertFrom-Json
      $bridgePids = @()
      if ($rec.pids) {
        foreach ($p in $rec.pids) {
          if ($p -and [int]$p -gt 0) { $bridgePids += [int]$p }
        }
      }
      foreach ($tp in ($bridgePids | Select-Object -Unique)) {
        if ($protectedSshPids -contains $tp) { continue }
        $proc = Get-Process -Id $tp -ErrorAction SilentlyContinue
        if (-not $proc) { continue }
        # Never kill dedicated RemoteSSH binary even if PID was wrongly recorded.
        if ($proc.ProcessName -like "*cloudflared-remote-ssh*") { continue }
        if ($proc.ProcessName -ne "cloudflared" -and $proc.ProcessName -ne "cloudflared.exe") { continue }
        Stop-Process -Id $tp -Force -ErrorAction SilentlyContinue
      }
      Remove-Item $bridgeTunnelPidsPath -Force -ErrorAction SilentlyContinue
    } catch {}
  }

  Write-Ok "ปิด Booth Bridge และหน้าจอ Kiosk เรียบร้อยแล้ว (คง PhotoBooth-RemoteSSH ไว้ทำงานต่อเนื่อง)"
}

function Find-CloudflaredExe {
  $candidates = @(
    (Join-Path $RepoRoot "bin\cloudflared.exe"),
    "$env:ProgramFiles\cloudflared\cloudflared.exe",
    "${env:ProgramFiles(x86)}\cloudflared\cloudflared.exe",
    (Join-Path $env:SystemRoot "System32\cloudflared.exe")
  )
  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\cloudflared.exe")
  }
  if ($env:USERPROFILE) {
    $candidates += (Join-Path $env:USERPROFILE ".cloudflared\cloudflared.exe")
  }
  foreach ($p in $candidates) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  return $null
}

function Sync-CloudflaredRemoteSshBinary([string]$SourcePath) {
  # Dedicated RemoteSSH binary so OTA/Bridge never share a locked cloudflared.exe handle with the SSH watchdog.
  if (-not $SourcePath -or -not (Test-Path $SourcePath)) { return }
  try {
    $binDir = Join-Path $RepoRoot "bin"
    if (-not (Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }
    $remoteCf = Join-Path $binDir "cloudflared-remote-ssh.exe"
    if ($SourcePath -ieq $remoteCf) { return }
    Copy-Item -Path $SourcePath -Destination $remoteCf -Force -ErrorAction SilentlyContinue
    Unblock-File -Path $remoteCf -ErrorAction SilentlyContinue
  } catch {}
}

function Copy-CloudflaredToLocalBin([string]$SourcePath) {
  if (-not $SourcePath -or -not (Test-Path $SourcePath)) { return $SourcePath }
  # If cloudflared lives under C:\Users\<user> (e.g. WinGet Links), mirror a real binary copy into <RepoRoot>\bin\cloudflared.exe
  # so NT AUTHORITY\SYSTEM (PhotoBooth-RemoteSSH) can always execute it reliably.
  $localCf = Join-Path $RepoRoot "bin\cloudflared.exe"
  if ($SourcePath -ieq $localCf) {
    Sync-CloudflaredRemoteSshBinary $localCf
    return $SourcePath
  }
  if ($SourcePath -match "^[A-Za-z]:\\Users\\") {
    try {
      $binDir = Join-Path $RepoRoot "bin"
      if (-not (Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }
      Copy-Item -Path $SourcePath -Destination $localCf -Force
      Unblock-File -Path $localCf -ErrorAction SilentlyContinue
      $fi = Get-Item $localCf -ErrorAction SilentlyContinue
      if ($fi -and $fi.Length -gt 1000000) {
        Sync-CloudflaredRemoteSshBinary $localCf
        return $localCf
      }
      # Discard invalid 0-byte App Execution Alias stub
      Remove-Item $localCf -Force -ErrorAction SilentlyContinue
    } catch {}
  }
  Sync-CloudflaredRemoteSshBinary $SourcePath
  return $SourcePath
}

function Ensure-CloudflaredInstalled {
  $existing = Find-CloudflaredExe
  if ($existing) {
    $resolved = Copy-CloudflaredToLocalBin $existing
    if ($resolved -and (Test-Path $resolved)) {
      Write-Ok "พบ cloudflared: $resolved"
      return $resolved
    }
  }

  Write-Info "ยังไม่พบ cloudflared — กำลังติดตั้งอัตโนมัติสำหรับ Cloudflare Tunnel & Remote SSH 24/7..."

  # Method 1: winget (when available)
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      & winget install --id Cloudflare.cloudflared -e --accept-source-agreements --accept-package-agreements
      Refresh-ProcessPath
      $found = Find-CloudflaredExe
      if ($found) {
        $resolved = Copy-CloudflaredToLocalBin $found
        Write-Ok "ติดตั้ง cloudflared ผ่าน winget สำเร็จ: $resolved"
        return $resolved
      }
    } catch {} finally {
      $ErrorActionPreference = $prevEap
    }
  }

  # Method 2: Official MSI when running as Administrator
  $win = Get-WindowsInfo
  if (Test-IsAdministrator) {
    try {
      $msiName = if ($win.Arch -eq "arm64") { "cloudflared-windows-arm64.msi" } else { "cloudflared-windows-amd64.msi" }
      $msiUrl = "https://github.com/cloudflare/cloudflared/releases/latest/download/$msiName"
      $msiFile = Join-Path $env:TEMP $msiName
      Write-Info "กำลังดาวน์โหลด $msiUrl ..."
      Invoke-WebRequest -Uri $msiUrl -OutFile $msiFile -UseBasicParsing -TimeoutSec 120
      Start-Process -FilePath "msiexec.exe" -ArgumentList "/i", "`"$msiFile`"", "/qn", "/norestart" -Wait
      Remove-Item $msiFile -Force -ErrorAction SilentlyContinue
      Refresh-ProcessPath
      $found = Find-CloudflaredExe
      if ($found) {
        Write-Ok "ติดตั้ง cloudflared (.msi) สำเร็จ: $found"
        return $found
      }
    } catch {
      Write-Warn "ติดตั้ง cloudflared (.msi) ไม่สำเร็จ จะสลับไปดาวน์โหลดไฟล์เดี่ยว .exe แทน: $($_.Exception.Message)"
    }
  }

  # Method 3: Official standalone cloudflared.exe into <RepoRoot>\bin\cloudflared.exe (works even WITHOUT Admin!)
  try {
    $binDir = Join-Path $RepoRoot "bin"
    if (-not (Test-Path $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }
    $localCf = Join-Path $binDir "cloudflared.exe"
    $cfArch = if ((Get-WindowsInfo).Arch -eq "arm64") { "arm64" } else { "amd64" }
    $exeUrl = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-$cfArch.exe"
    Write-Info "กำลังดาวน์โหลด cloudflared แบบพกพา ($exeUrl) ..."
    Invoke-WebRequest -Uri $exeUrl -OutFile "$localCf.tmp" -UseBasicParsing -TimeoutSec 180
    Unblock-File -Path "$localCf.tmp" -ErrorAction SilentlyContinue
    Move-Item -Path "$localCf.tmp" -Destination $localCf -Force
    Sync-CloudflaredRemoteSshBinary $localCf
    Write-Ok "ติดตั้ง cloudflared สำเร็จที่: $localCf"
    return $localCf
  } catch {
    Write-Warn "ติดตั้ง cloudflared อัตโนมัติไม่สำเร็จ: $($_.Exception.Message)"
    return $null
  }
}

# --- OpenSSH single healer (SSOT) ---
# Fall back to <RepoRoot>\scripts when this file is a TEMP OTA copy (PSScriptRoot = %TEMP%).
$OpenSshHealPath = Join-Path $PSScriptRoot "openssh-heal.ps1"
if (-not (Test-Path $OpenSshHealPath)) {
  $OpenSshHealPath = Join-Path $RepoRoot "scripts\openssh-heal.ps1"
}
if (-not (Test-Path $OpenSshHealPath)) {
  throw "Missing OpenSSH healer: $OpenSshHealPath"
}
. $OpenSshHealPath
$OpenSshPolicyPath = Join-Path $PSScriptRoot "lib\openssh-policy.ps1"
if (-not (Test-Path $OpenSshPolicyPath)) {
  $OpenSshPolicyPath = Join-Path $RepoRoot "scripts\lib\openssh-policy.ps1"
}
if (Test-Path $OpenSshPolicyPath) {
  . $OpenSshPolicyPath
}

function Install-Win32OpenSshStableMsi {
  # Guard against MSI exit code 1603: NEVER run Win32-OpenSSH MSI on top of an existing sshd service!
  $existingSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  if ($existingSvc) {
    Write-Info "ตรวจพบ service sshd อยู่แล้ว (สถานะ: $($existingSvc.Status)) — ข้ามการรัน Win32-OpenSSH MSI เพื่อป้องกัน MSI exit 1603"
    return $existingSvc
  }
  $msiFile = Join-Path $env:TEMP ("OpenSSH-Win64-v9.5.0.0-" + [Guid]::NewGuid().ToString("N") + ".msi")
  try {
    $msiUrl = "https://github.com/PowerShell/Win32-OpenSSH/releases/download/v9.5.0.0p1-Beta/OpenSSH-Win64-v9.5.0.0.msi"
    Write-Info "กำลังดาวน์โหลด Microsoft Signed Win32-OpenSSH MSI (v9.5.0.0 Stable)..."
    Invoke-WebRequest -Uri $msiUrl -OutFile $msiFile -UseBasicParsing -TimeoutSec 180
    Unblock-File -Path $msiFile -ErrorAction SilentlyContinue
    $p = Start-Process -FilePath "msiexec.exe" -ArgumentList "/i", "`"$msiFile`"", "ADDLOCAL=Server", "/qn", "/norestart" -Wait -PassThru
    if ($p -and ($p.ExitCode -eq 0 -or $p.ExitCode -eq 3010)) {
      Refresh-ProcessPath
      return (Get-Service -Name "sshd" -ErrorAction SilentlyContinue)
    }
    Write-Warn "Win32-OpenSSH MSI exit code: $(if ($p) { $p.ExitCode } else { 'unknown' })"
  } catch {
    Write-Warn "ติดตั้ง Win32-OpenSSH MSI ไม่สำเร็จ: $($_.Exception.Message)"
  } finally {
    Remove-Item $msiFile -Force -ErrorAction SilentlyContinue
  }
  return $null
}

function Install-SupportSshPublicKeys {
  param([string[]]$ExtraKeys = @())
  $rawKeys = New-Object System.Collections.Generic.List[string]
  foreach ($ek in $ExtraKeys) {
    if ($ek) { $rawKeys.Add([string]$ek) }
  }

  $envMap = Parse-EnvFile $EnvFile
  if ($envMap["SUPPORT_SSH_PUBLIC_KEYS"]) {
    foreach ($part in ($envMap["SUPPORT_SSH_PUBLIC_KEYS"] -split "[;\r\n]+")) {
      if ($part.Trim()) { $rawKeys.Add($part.Trim()) }
    }
  }

  # Fetch centrally configured SUPPORT_SSH_PUBLIC_KEYS (PUBLIC keys ONLY) from Central Server
  $centralUrl = if ($envMap["CENTRAL_API_URL"]) { $envMap["CENTRAL_API_URL"].Trim().TrimEnd("/") } else { "" }
  $boothId    = if ($envMap["BOOTH_ID"]) { $envMap["BOOTH_ID"].Trim() } else { "" }
  $boothToken = if ($envMap["BOOTH_TOKEN"]) { $envMap["BOOTH_TOKEN"].Trim() } else { "" }
  if ($centralUrl -and $boothId -and $boothToken -and $boothToken -ne "provisioned-once-from-dashboard") {
    try {
      $cfgUrl = "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/config"
      $cfgRes = Invoke-RestMethod -Uri $cfgUrl -Headers @{ Authorization = "Bearer $boothToken" } -TimeoutSec 10
      if ($cfgRes -and $cfgRes.supportSshPublicKeys) {
        foreach ($ck in $cfgRes.supportSshPublicKeys) {
          if ($ck) { $rawKeys.Add([string]$ck) }
        }
      }
    } catch {}
  }

  # Strict validation: accept ONLY valid OpenSSH PUBLIC keys (never private keys or shell metacharacters)
  $pubKeyRe = '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+[A-Za-z0-9+/=]{20,2048}(\s+[A-Za-z0-9._@:/+-]{1,128})?$'
  $validKeys = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  foreach ($rk in $rawKeys) {
    $clean = ([string]$rk).Trim() -replace "\s+", " "
    if (-not $clean -or $clean.StartsWith("#")) { continue }
    if ($clean -match "PRIVATE\s+KEY|-----BEGIN") { continue }
    if ($clean -notmatch $pubKeyRe) { continue }
    if (-not $seen.ContainsKey($clean)) {
      $seen[$clean] = $true
      $validKeys.Add($clean)
    }
  }
  if ($validKeys.Count -eq 0) { return 0 }

  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $isAdmin = Test-IsAdministrator

  # Helper: idempotently append missing public keys without BOM (OpenSSH rejects UTF-8 BOM!)
  $syncAuthKeysFile = {
    param([string]$TargetPath)
    $parent = Split-Path -Parent $TargetPath
    if ($parent -and -not (Test-Path $parent)) {
      New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $existingLines = New-Object System.Collections.Generic.List[string]
    $existingSet = @{}
    if (Test-Path $TargetPath) {
      foreach ($ln in [System.IO.File]::ReadAllLines($TargetPath, [System.Text.Encoding]::UTF8)) {
        $stripped = ($ln -replace "^\uFEFF", "").Trim()
        if ($stripped) {
          $existingLines.Add($stripped)
          $existingSet[$stripped] = $true
        }
      }
    }
    $added = 0
    foreach ($vk in $validKeys) {
      if (-not $existingSet.ContainsKey($vk)) {
        $existingLines.Add($vk)
        $existingSet[$vk] = $true
        $added += 1
      }
    }
    if ($added -gt 0 -or -not (Test-Path $TargetPath)) {
      $content = ($existingLines -join "`r`n") + "`r`n"
      [System.IO.File]::WriteAllText($TargetPath, $content, $utf8NoBom)
    }
    return $added
  }

  $totalAdded = 0

  # 1. C:\ProgramData\ssh\administrators_authorized_keys (required by Windows OpenSSH for Administrator accounts)
  if ($isAdmin) {
    try {
      $adminKeysPath = Join-Path $env:ProgramData "ssh\administrators_authorized_keys"
      $totalAdded += (& $syncAuthKeysFile $adminKeysPath)
      $prevEap = $ErrorActionPreference
      try {
        $ErrorActionPreference = "Continue"
        # Locale-independent SIDs: *S-1-5-32-544 = Administrators, *S-1-5-18 = SYSTEM
        & icacls.exe $adminKeysPath /inheritance:r /grant "*S-1-5-32-544:F" /grant "*S-1-5-18:F" 2>$null | Out-Null
      } finally {
        $ErrorActionPreference = $prevEap
      }
    } catch {
      Write-Warn "ติดตั้ง administrators_authorized_keys มีคำเตือน: $($_.Exception.Message)"
    }
  }

  # 2. User-level %USERPROFILE%\.ssh\authorized_keys (also resolve active desktop user when elevated/SYSTEM)
  $userHomes = New-Object System.Collections.Generic.List[string]
  if ($env:USERPROFILE -and (Test-Path $env:USERPROFILE) -and ($env:USERPROFILE -notmatch "\\systemprofile$")) {
    $userHomes.Add($env:USERPROFILE)
  }
  try {
    $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
    if ($cs -and $cs.UserName) {
      $activeUser = ($cs.UserName -replace "^.*\\", "").Trim()
      $activeHome = Join-Path "C:\Users" $activeUser
      if ($activeUser -and (Test-Path $activeHome) -and -not ($userHomes -contains $activeHome)) {
        $userHomes.Add($activeHome)
      }
    }
  } catch {}

  foreach ($homeDir in $userHomes) {
    try {
      $userAuthPath = Join-Path $homeDir ".ssh\authorized_keys"
      $totalAdded += (& $syncAuthKeysFile $userAuthPath)
    } catch {}
  }

  Write-Ok "ตั้งค่า Support SSH Public Keys เรียบร้อยแล้ว ($($validKeys.Count) คีย์, เพิ่มใหม่ $totalAdded รายการ)"
  return $validKeys.Count
}

function Ensure-OpenSshServerInstalled {
  $isAdmin = Test-IsAdministrator
  $sshdSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue

  if (-not $sshdSvc) {
    if (-not $isAdmin) {
      Write-Warn "ยังไม่พบ Windows OpenSSH Server (sshd) และไม่ได้รันด้วยสิทธิ์ Administrator — กรุณารันใหม่ด้วยสิทธิ์ Administrator"
      return $false
    }

    Write-Info "ยังไม่พบ Windows OpenSSH Server (sshd) — กำลังติดตั้งอัตโนมัติ..."

    # Method 1: Built-in Windows Capability (DISM / FoD)
    try {
      $cap = Get-WindowsCapability -Online -Name "OpenSSH.Server*" -ErrorAction Stop | Select-Object -First 1
      $capName = if ($cap -and $cap.Name) { $cap.Name } else { "OpenSSH.Server~~~~0.0.1.0" }
      Write-Info "กำลังลองติดตั้ง OpenSSH Server ผ่าน Windows Capability ($capName)..."
      Add-WindowsCapability -Online -Name $capName -ErrorAction Stop | Out-Null
      $sshdSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
      if ($sshdSvc) {
        Write-Ok "ติดตั้ง OpenSSH Server ผ่าน Windows Capability สำเร็จ"
      }
    } catch {
      Write-Warn "ติดตั้งผ่าน Windows Capability ไม่สำเร็จ ($($_.Exception.Message)) — จะสลับไปติดตั้ง Microsoft Signed Win32-OpenSSH MSI..."
    }

    # Method 2: Official Microsoft Signed Win32-OpenSSH MSI (v9.5.0.0 stable, works offline from Windows Update/WSUS/winget!)
    $win = Get-WindowsInfo
    if (-not $sshdSvc -and $win.Arch -ne "arm64") {
      $sshdSvc = Install-Win32OpenSshStableMsi
      if ($sshdSvc) {
        Write-Ok "ติดตั้ง Microsoft Signed Win32-OpenSSH MSI (v9.5.0.0) สำเร็จ"
      }
    }

    # Method 3: Official Microsoft PowerShell/Win32-OpenSSH ZIP fallback (including ARM64)
    if (-not $sshdSvc) {
      $tmpZip = Join-Path $env:TEMP ("OpenSSH-Win-" + [Guid]::NewGuid().ToString("N") + ".zip")
      $tmpDir = Join-Path $env:TEMP ("OpenSSH-Extract-" + [Guid]::NewGuid().ToString("N"))
      try {
        $zipName = if ($win.Arch -eq "arm64") { "OpenSSH-ARM64.zip" } else { "OpenSSH-Win64.zip" }
        $zipUrl = "https://github.com/PowerShell/Win32-OpenSSH/releases/latest/download/$zipName"
        Write-Info "กำลังดาวน์โหลด Microsoft Win32-OpenSSH ($zipUrl)..."
        try {
          Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -UseBasicParsing -TimeoutSec 180
        } catch {
          if ($zipName -ne "OpenSSH-Win64.zip") {
            $zipUrl = "https://github.com/PowerShell/Win32-OpenSSH/releases/latest/download/OpenSSH-Win64.zip"
            Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -UseBasicParsing -TimeoutSec 180
          } else {
            throw
          }
        }
        Unblock-File -Path $tmpZip -ErrorAction SilentlyContinue
        Expand-Archive -Path $tmpZip -DestinationPath $tmpDir -Force

        $srcOpenSsh = $tmpDir
        if (-not (Test-Path (Join-Path $srcOpenSsh "sshd.exe"))) {
          $nested = Get-ChildItem $tmpDir -Directory | Select-Object -First 1
          if ($nested -and (Test-Path (Join-Path $nested.FullName "sshd.exe"))) {
            $srcOpenSsh = $nested.FullName
          } else {
            throw "ไม่พบ sshd.exe ในแพ็กเกจ Win32-OpenSSH"
          }
        }

        $destOpenSsh = Join-Path $env:ProgramFiles "OpenSSH"
        if (-not (Test-Path $destOpenSsh)) {
          New-Item -ItemType Directory -Path $destOpenSsh -Force | Out-Null
        }
        Copy-Item -Path (Join-Path $srcOpenSsh "*") -Destination $destOpenSsh -Recurse -Force
        Get-ChildItem $destOpenSsh -File -Include *.ps1,*.exe -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue

        $installScript = Join-Path $destOpenSsh "install-sshd.ps1"
        if (-not (Test-Path $installScript)) {
          throw "ไม่พบ install-sshd.ps1 ที่ $destOpenSsh"
        }

        $prevEap = $ErrorActionPreference
        try {
          $ErrorActionPreference = "Continue"
          & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installScript | Out-Null
        } finally {
          $ErrorActionPreference = $prevEap
        }

        try {
          $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
          if ($machinePath -and ($machinePath -split ";" | Where-Object { $_.Trim().TrimEnd("\") -ieq $destOpenSsh }).Count -eq 0) {
            [Environment]::SetEnvironmentVariable("Path", "$machinePath;$destOpenSsh", "Machine")
          }
          Refresh-ProcessPath
        } catch {}

        $sshdSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
        if ($sshdSvc) {
          Write-Ok "ติดตั้ง Microsoft Win32-OpenSSH สำเร็จที่ $destOpenSsh"
        }
      } catch {
        Write-Warn "ติดตั้ง Win32-OpenSSH จาก GitHub ไม่สำเร็จ: $($_.Exception.Message)"
      } finally {
        Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
        Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }

    # Method 4: winget Microsoft.OpenSSH.Beta fallback
    if (-not $sshdSvc) {
      $winget = Get-Command winget -ErrorAction SilentlyContinue
      if ($winget) {
        Write-Info "กำลังลองติดตั้ง OpenSSH Server ผ่าน winget (Microsoft.OpenSSH.Beta)..."
        $prevEap = $ErrorActionPreference
        try {
          $ErrorActionPreference = "Continue"
          & winget install --id Microsoft.OpenSSH.Beta -e --accept-source-agreements --accept-package-agreements
          $wingetInstallScript = Join-Path $env:ProgramFiles "OpenSSH\install-sshd.ps1"
          if (-not (Get-Service -Name "sshd" -ErrorAction SilentlyContinue) -and (Test-Path $wingetInstallScript)) {
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $wingetInstallScript | Out-Null
          }
          $sshdSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
        } catch {
          Write-Warn "ติดตั้ง OpenSSH Server ผ่าน winget ไม่สำเร็จ: $($_.Exception.Message)"
        } finally {
          $ErrorActionPreference = $prevEap
        }
      }
    }
  }

  if (-not $sshdSvc) {
    Write-Warn "ยังไม่พบ Windows OpenSSH Server (sshd) — แนะนำรัน PowerShell ด้วยสิทธิ์ Administrator และตรวจสอบอินเทอร์เน็ต"
    return $false
  }

  # Single OpenSSH healer SSOT (Detect -> CaptureDiag -> Quarantine -> Reset -> Start -> VerifyPort22 -> optional managed_fallback)
  $heal = Invoke-OpenSshHeal -AutoApprove:$AutoApprove -AllowManagedFallback:$false -RepoRootHint $RepoRoot -Source "Ensure-OpenSshServerInstalled"
  $startedOk = [bool]($heal -and $heal.ok -and $heal.port22 -and ($heal.sshdMode -eq "service" -or $heal.sshdMode -eq "managed_fallback"))

  if (-not $startedOk -and $isAdmin) {
    $sshState = Get-OpenSshInstallationState
    if (-not $sshState.ServiceExists) {
      $winNow = Get-WindowsInfo
      if ($winNow.Arch -ne "arm64") {
        $repairedSvc = Install-Win32OpenSshStableMsi
        if ($repairedSvc) {
          $heal = Invoke-OpenSshHeal -AutoApprove:$AutoApprove -AllowManagedFallback:$false -RepoRootHint $RepoRoot -Source "EnsureOpenSshAfterMsi"
          $startedOk = [bool]($heal -and $heal.ok -and $heal.port22)
        }
      }
    } elseif ($sshState.HasDuplicate -or $sshState.HasWin32OnDisk) {
      Write-Warn "OpenSSH heal incomplete after duplicate quarantine (binPath=$($sshState.ServiceBinPath))"
    } else {
      Write-Warn "Service sshd ($($sshState.ServiceBinPath)) exists but failed heal - skipping Win32-OpenSSH MSI to prevent exit 1603"
    }
  }

  # Offline OpenSSH zip from OTA bundle (vendor/OpenSSH) when Capability/MSI/GitHub all failed
  if (-not (Get-Service -Name "sshd" -ErrorAction SilentlyContinue) -and $isAdmin) {
    $offlineZip = Join-Path $RepoRoot "vendor\OpenSSH\OpenSSH-Win64.zip"
    $offlineArm = Join-Path $RepoRoot "vendor\OpenSSH\OpenSSH-ARM64.zip"
    $winArch = (Get-WindowsInfo).Arch
    $pickZip = if ($winArch -eq "arm64" -and (Test-Path $offlineArm)) { $offlineArm } elseif (Test-Path $offlineZip) { $offlineZip } else { $null }
    if ($pickZip) {
      Write-Info "Installing OpenSSH from offline OTA bundle: $pickZip"
      $tmpDir = Join-Path $env:TEMP ("OpenSSH-Offline-" + [Guid]::NewGuid().ToString("N"))
      try {
        Expand-Archive -Path $pickZip -DestinationPath $tmpDir -Force
        $srcOpenSsh = $tmpDir
        if (-not (Test-Path (Join-Path $srcOpenSsh "sshd.exe"))) {
          $nested = Get-ChildItem $tmpDir -Directory | Select-Object -First 1
          if ($nested) { $srcOpenSsh = $nested.FullName }
        }
        $destOpenSsh = Join-Path $env:ProgramFiles "OpenSSH"
        if (-not (Test-Path $destOpenSsh)) { New-Item -ItemType Directory -Path $destOpenSsh -Force | Out-Null }
        Copy-Item -Path (Join-Path $srcOpenSsh "*") -Destination $destOpenSsh -Recurse -Force
        $installScript = Join-Path $destOpenSsh "install-sshd.ps1"
        if (Test-Path $installScript) {
          & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $installScript | Out-Null
          $heal = Invoke-OpenSshHeal -AutoApprove:$true -AllowManagedFallback:$false -RepoRootHint $RepoRoot -Source "EnsureOpenSshOffline"
          $startedOk = [bool]($heal -and $heal.ok -and $heal.port22)
        }
      } catch {
        Write-Warn "Offline OpenSSH install failed: $($_.Exception.Message)"
      } finally {
        Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }

  # Provision Support SSH Public Keys (PUBLIC keys ONLY) into administrators_authorized_keys + user .ssh/authorized_keys
  try {
    Install-SupportSshPublicKeys | Out-Null
  } catch {
    Write-Warn "Support SSH Public Keys provisioning warning: $($_.Exception.Message)"
  }

  $finalSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  $portOpen = Test-LocalSshPort22
  $healReport = Read-LastSshdHealReport -RepoRootHint $RepoRoot
  $fallbackOk = [bool]($healReport -and $healReport.sshdMode -eq "managed_fallback" -and $healReport.port22)
  if ($finalSvc -and $finalSvc.Status -eq "Running" -and $portOpen) {
    Write-Ok "OpenSSH Server (sshd): Running + TCP 127.0.0.1:22 LISTENING"
    return $true
  }
  if ($fallbackOk -and $portOpen) {
    Write-Warn "OpenSSH managed_fallback loopback sshd -D listening on 127.0.0.1:22 (Windows service still broken)"
    return $true
  }
  $st = if ($finalSvc) { $finalSvc.Status } else { "NotInstalled" }
  $diagNote = if ($script:LastSshdDiagnosticError) { " | $($script:LastSshdDiagnosticError)" } else { "" }
  Write-Warn "OpenSSH Server (sshd) not ready (Status=$st, Port22=$portOpen$diagNote)"
  return $false
}

function Ensure-WindowsOpenSsh {
  return (Ensure-OpenSshServerInstalled)
}

function Register-PhotoBoothRemoteSshGuardTask {
  param(
    [string]$PsExe,
    [bool]$IsAdmin
  )
  # Machine-level keeper: every 2 minutes poke Start-ScheduledTask on the main watchdog.
  # MultipleInstances IgnoreNew on the main task prevents duplicate tunnels while it is healthy.
  $guardName = "PhotoBooth-RemoteSSH-Guard"
  $guardCmd = "try { Start-ScheduledTask -TaskName 'PhotoBooth-RemoteSSH' -ErrorAction SilentlyContinue } catch {}"
  $guardArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"$guardCmd`""
  try {
    $guardAction = New-ScheduledTaskAction -Execute $PsExe -Argument $guardArgs -WorkingDirectory $RepoRoot
    $guardTrigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
    $guardSettings = New-ScheduledTaskSettingsSet `
      -AllowStartIfOnBatteries `
      -DontStopIfGoingOnBatteries `
      -StartWhenAvailable `
      -ExecutionTimeLimit (New-TimeSpan -Minutes 2) `
      -MultipleInstances IgnoreNew
    if ($IsAdmin) {
      $guardPrincipal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
    } else {
      $guardPrincipal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
    }
    Register-ScheduledTask -TaskName $guardName -Action $guardAction -Trigger $guardTrigger -Settings $guardSettings -Principal $guardPrincipal -Description "Photo Booth force-start Remote SSH watchdog every 2 minutes if stopped" -Force | Out-Null
    Start-ScheduledTask -TaskName $guardName -ErrorAction SilentlyContinue
    return $true
  } catch {
    # schtasks minute poke fallback
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      $tr = "`"$PsExe`" $guardArgs"
      if ($IsAdmin) {
        & schtasks.exe /Create /TN $guardName /SC MINUTE /MO 2 /RU SYSTEM /RL HIGHEST /TR $tr /F 2>$null | Out-Null
      } else {
        & schtasks.exe /Create /TN $guardName /SC MINUTE /MO 2 /TR $tr /F 2>$null | Out-Null
      }
      if ($LASTEXITCODE -eq 0) {
        & schtasks.exe /Run /TN $guardName 2>$null | Out-Null
        return $true
      }
    } catch {} finally {
      $ErrorActionPreference = $prevEap
    }
    Write-Warn "ลงทะเบียน $guardName ไม่สำเร็จ: $($_.Exception.Message)"
    return $false
  }
}

function Invoke-InstallRemoteSsh {
  param([switch]$Quiet)
  if (-not $Quiet) {
    Write-Section "ติดตั้ง 24/7 Remote SSH Tunnel Watchdog (PhotoBooth-RemoteSSH) — ฝังระดับเครื่อง"
  }
  $taskName = "PhotoBooth-RemoteSSH"
  $watchdogScript = Join-Path $RepoRoot "scripts\remote-ssh-tunnel.ps1"
  if (-not (Test-Path $watchdogScript)) {
    throw "ไม่พบไฟล์ $watchdogScript"
  }
  Unblock-File -Path $watchdogScript -ErrorAction SilentlyContinue

  # 1. Ensure cloudflared is installed (winget -> MSI -> portable bin\cloudflared.exe)
  Ensure-CloudflaredInstalled | Out-Null

  # 2. Ensure OpenSSH Server (sshd) is installed, running automatically, and allowed on TCP port 22
  $isAdmin = Test-IsAdministrator
  Ensure-OpenSshServerInstalled | Out-Null

  $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  if (-not (Test-Path $psExe)) { $psExe = "powershell.exe" }
  $taskArgs = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$watchdogScript`""

  try {
    $action = New-ScheduledTaskAction -Execute $psExe -Argument $taskArgs -WorkingDirectory $RepoRoot
    # Dual triggers: boot (or logon) + 2-minute repetition so a stopped task is forced back up.
    $repeatTrigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 2) -RepetitionDuration (New-TimeSpan -Days 3650)
    $settings = New-ScheduledTaskSettingsSet `
      -AllowStartIfOnBatteries `
      -DontStopIfGoingOnBatteries `
      -StartWhenAvailable `
      -ExecutionTimeLimit ([TimeSpan]::Zero) `
      -RestartCount 999 `
      -RestartInterval (New-TimeSpan -Minutes 1) `
      -MultipleInstances IgnoreNew
    if ($isAdmin) {
      $bootTrigger = New-ScheduledTaskTrigger -AtStartup
      $principal = New-ScheduledTaskPrincipal -UserId "NT AUTHORITY\SYSTEM" -LogonType ServiceAccount -RunLevel Highest
      Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($bootTrigger, $repeatTrigger) -Settings $settings -Principal $principal -Description "Photo Booth 24/7 machine-embedded Remote SSH Cloudflare Tunnel Watchdog (AtStartup + auto-restart)" -Force | Out-Null
    } else {
      Write-Warn "กำลังลงทะเบียนงาน $taskName แบบไม่มีสิทธิ์ Administrator (แนะนำ Run as Administrator เพื่อฝัง SYSTEM ตั้งแต่เปิดเครื่องก่อนล็อกอิน)"
      $fallbackTrigger = New-ScheduledTaskTrigger -AtLogOn
      $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
      Register-ScheduledTask -TaskName $taskName -Action $action -Trigger @($fallbackTrigger, $repeatTrigger) -Settings $settings -Principal $principal -Description "Photo Booth 24/7 Remote SSH Watchdog (logon fallback — elevate to embed SYSTEM)" -Force | Out-Null
    }

    Register-PhotoBoothRemoteSshGuardTask -PsExe $psExe -IsAdmin $isAdmin | Out-Null
    Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Write-Ok "ฝังงาน $taskName ระดับเครื่องแล้ว (บูตอัตโนมัติ + RestartCount 999 + Guard ทุก 2 นาที)"
  } catch {
    # Fallback to schtasks.exe for older/stripped Windows builds — MUST use Continue so stderr never aborts launching the watchdog
    $trCmd = "`"$psExe`" $taskArgs"
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      if ($isAdmin) {
        & schtasks.exe /Create /TN $taskName /SC ONSTART /RU SYSTEM /RL HIGHEST /TR $trCmd /F 2>$null | Out-Null
      } else {
        & schtasks.exe /Create /TN $taskName /SC ONLOGON /TR $trCmd /F 2>$null | Out-Null
      }
      if ($LASTEXITCODE -ne 0) {
        Write-Warn "ลงทะเบียน Scheduled Task '$taskName' ไม่สำเร็จ (exit $LASTEXITCODE) — จะสตาร์ต Watchdog ในพื้นหลังต่อให้ทันที"
      } else {
        & schtasks.exe /Run /TN $taskName 2>$null | Out-Null
        Write-Ok "ลงทะเบียนงาน $taskName (schtasks) เรียบร้อยแล้ว"
      }
      Register-PhotoBoothRemoteSshGuardTask -PsExe $psExe -IsAdmin $isAdmin | Out-Null
    } catch {
      Write-Warn "schtasks fallback มีคำเตือน: $($_.Exception.Message)"
    } finally {
      $ErrorActionPreference = $prevEap
    }
  }

  # Verify watchdog actually started AND is healthy; restart stale/broken watchdog without dropping an already-healthy live SSH session
  $stateFile = Join-Path $RepoRoot "data\bridge\remote-ssh-state.json"
  Start-Sleep -Seconds 2
  $watchdogPids = @()
  try {
    $psProcs = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue
    foreach ($p in $psProcs) {
      if ($p.CommandLine -and $p.CommandLine -like "*remote-ssh-tunnel.ps1*") {
        $watchdogPids += [int]$p.ProcessId
      }
    }
  } catch {}

  $stateHealthy = $false
  if (Test-Path $stateFile) {
    try {
      $stNow = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($stNow.running -and $stNow.hostname -and $stNow.updatedAt) {
        $ageSec = ((Get-Date).ToUniversalTime() - ([DateTime]::Parse($stNow.updatedAt).ToUniversalTime())).TotalSeconds
        if ($ageSec -lt 300) {
          $stateHealthy = $true
        }
      }
    } catch {}
  }

  if ($watchdogPids.Count -gt 0 -and -not $stateHealthy) {
    # A stale/older watchdog is running without a healthy live tunnel — restart it cleanly with the new script
    Write-Info "พบ Watchdog เดิมที่ยังไม่เชื่อมต่อ — กำลังรีสตาร์ตด้วยเวอร์ชันล่าสุด..."
    foreach ($wpid in $watchdogPids) {
      Stop-Process -Id $wpid -Force -ErrorAction SilentlyContinue
    }
    $watchdogPids = @()
    Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    try {
      $psProcs2 = Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction SilentlyContinue
      foreach ($p in $psProcs2) {
        if ($p.CommandLine -and $p.CommandLine -like "*remote-ssh-tunnel.ps1*") {
          $watchdogPids += [int]$p.ProcessId
        }
      }
    } catch {}
  }

  if ($watchdogPids.Count -eq 0) {
    Write-Info "กำลังสตาร์ต PhotoBooth-RemoteSSH Watchdog โดยตรงในพื้นหลัง..."
    try {
      Start-Process -FilePath $psExe -ArgumentList "-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", "`"$watchdogScript`"" -WorkingDirectory $RepoRoot -WindowStyle Hidden | Out-Null
    } catch {
      Write-Warn "สตาร์ต remote-ssh-tunnel.ps1 ไม่สำเร็จ: $($_.Exception.Message)"
    }
  }

  # Wait up to 12s for initial tunnel URL and print clear diagnostic status
  $tunnelPrinted = $false
  for ($w = 0; $w -lt 12; $w++) {
    Start-Sleep -Seconds 1
    if (Test-Path $stateFile) {
      try {
        $st = Get-Content $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($st.running -and $st.hostname) {
          $sshLabel = if ($st.sshUser) { "$($st.sshUser)@$($st.hostname)" } else { $st.hostname }
          Write-Ok "Remote SSH 24/7 ออนไลน์แล้ว: $sshLabel (sshd: $($st.sshdStatus))"
          $tunnelPrinted = $true
          break
        }
      } catch {}
    }
  }
  if (-not $tunnelPrinted) {
    Write-Info "PhotoBooth-RemoteSSH Watchdog กำลังเชื่อมต่อในพื้นหลัง (เช็ก log ได้ที่ logs\remote-ssh-tunnel.log)"
  }
}

function Invoke-InstallAutoStart {
  param(
    [switch]$ForceEnable,
    [switch]$SkipRemoteSsh
  )
  Write-Section "ตั้งค่าเปิดอัตโนมัติเมื่อเปิดเครื่อง Windows (Auto-Start)"
  if ($AutoInstall) {
    Ensure-Node22 | Out-Null
  }
  $isAdmin = Test-IsAdministrator
  $commonStartupDir = [Environment]::GetFolderPath("CommonStartup")
  $userStartupDir = [Environment]::GetFolderPath("Startup")
  $startupDir = if ($isAdmin -and $commonStartupDir) { $commonStartupDir } else { $userStartupDir }
  $shortcutPath = Join-Path $startupDir "PhotoBooth-Kiosk.lnk"
  $userShortcutPath = Join-Path $userStartupDir "PhotoBooth-Kiosk.lnk"
  $commonShortcutPath = if ($commonStartupDir) { Join-Path $commonStartupDir "PhotoBooth-Kiosk.lnk" } else { $null }
  $targetBat = Join-Path $RepoRoot "Start-PhotoBooth.bat"

  $hasExistingAutoStart = (Test-Path $shortcutPath) -or (Test-Path $userShortcutPath) -or ($commonShortcutPath -and (Test-Path $commonShortcutPath))
  if (-not $ForceEnable -and -not $AutoInstall -and $hasExistingAutoStart) {
    Write-Info "พบการตั้งค่า Auto-Start อยู่แล้วที่: $shortcutPath"
    $ans = (Read-Host "  ต้องการยกเลิก Auto-Start ไหม? [y/N]").Trim().ToLower()
    if ($ans -eq "y") {
      if (Test-Path $userShortcutPath) { Remove-Item $userShortcutPath -Force -ErrorAction SilentlyContinue }
      if ($commonShortcutPath -and (Test-Path $commonShortcutPath)) { Remove-Item $commonShortcutPath -Force -ErrorAction SilentlyContinue }
      Write-Ok "ยกเลิก Auto-Start เรียบร้อยแล้ว"
    } else {
      Write-Ok "คงค่า Auto-Start ไว้ตามเดิม"
    }
    if (-not $SkipRemoteSsh) {
      try { Invoke-InstallRemoteSsh } catch { Write-Warn "ข้ามการติดตั้ง Remote SSH Task: $($_.Exception.Message)" }
    }
    return
  }

  $wsh = New-Object -ComObject WScript.Shell
  $sc = $wsh.CreateShortcut($shortcutPath)
  $sc.TargetPath = $targetBat
  $sc.WorkingDirectory = $RepoRoot
  $sc.WindowStyle = 7 # Minimized
  $sc.Description = "Photo Booth Studio Kiosk Auto-Start"
  $sc.Save()
  # Avoid duplicate launch at login when migrating from per-user Startup to All-Users CommonStartup
  if ($isAdmin -and $commonShortcutPath -and ($shortcutPath -ieq $commonShortcutPath) -and ($userShortcutPath -ine $commonShortcutPath) -and (Test-Path $userShortcutPath)) {
    Remove-Item $userShortcutPath -Force -ErrorAction SilentlyContinue
  }
  Write-Ok "สร้าง Auto-Start เรียบร้อยแล้วที่: $shortcutPath"

  if (-not $SkipRemoteSsh) {
    # Automatically install cloudflared + sshd + register 24/7 independent Remote SSH Tunnel Watchdog
    try {
      Invoke-InstallRemoteSsh
    } catch {
      Write-Warn "ติดตั้ง Kiosk Auto-Start สำเร็จแล้ว แต่ติดตั้ง Remote SSH Task ไม่สำเร็จ: $($_.Exception.Message)"
    }
  }
}

function Invoke-Doctor {
  param([string]$Source = "doctor")
  Write-Section "Photo Booth Windows Doctor — ตรวจสอบความพร้อมเครื่องตู้ครบระบบ"
  $win = Get-WindowsInfo
  Write-Info "OS: $($win.Caption) [$($win.Arch)] | PowerShell $($win.PSVersion) | Admin: $(Test-IsAdministrator)"
  Write-Info "Folder: $RepoRoot"

  $checks = New-Object System.Collections.Generic.List[object]
  $addCheck = {
    param([string]$Id, [string]$Category, [string]$Status, [string]$Title, [string]$Detail = "", [string]$FixHint = "")
    $checks.Add([ordered]@{
      id       = $Id
      category = $Category
      status   = $Status
      title    = $Title
      detail   = $Detail
      fixHint  = $FixHint
    })
    $label = if ($Detail) { "$Title ($Detail)" } else { $Title }
    if ($Status -eq "pass") {
      Write-BootstrapLine "  [PASS] $label" -Color Green
    } elseif ($Status -eq "warn") {
      Write-BootstrapLine "  [WARN] $label" -Color Yellow
    } else {
      Write-BootstrapLine "  [FAIL] $label" -Color Red -IsError
    }
  }

  # 1. Core Runtime: Node.js 22 & Browser & Local Files
  $nodeSt = Get-NodeStatus
  if ($nodeSt.Found -and $nodeSt.Compatible) {
    & $addCheck "node_runtime" "runtime" "pass" "Node.js $($nodeSt.Version) ready" $nodeSt.Path ""
  } else {
    & $addCheck "node_runtime" "runtime" "fail" "Node.js not ready ($(if ($nodeSt.Found) { $nodeSt.Version } else { 'NotFound' }))" "Requires >= v22.5" "Run Setup-OneClick.bat to install Node.js 22 LTS automatically"
  }

  $envMap = Parse-EnvFile $EnvFile
  $browser = Find-KioskBrowser $envMap["BROWSER_PATH"]
  if ($browser) {
    & $addCheck "kiosk_browser" "runtime" "pass" "Kiosk Browser ready" $browser ""
  } else {
    & $addCheck "kiosk_browser" "runtime" "fail" "Chrome or Edge not found" "" "Install Google Chrome from https://www.google.com/chrome/"
  }

  $localInfo = Get-LocalBuildInfo
  $commitTag = if ($localInfo.Commit) { "($($localInfo.Commit))" } else { "" }
  Write-Info "Install mode: $($localInfo.Mode) | Booth version: v$($localInfo.Version) $commitTag"

  # 2. Network & Central Auth + Version Check
  $cUrl = if ($envMap["CENTRAL_API_URL"]) { $envMap["CENTRAL_API_URL"].Trim().TrimEnd("/") } else { "" }
  $bId = if ($envMap["BOOTH_ID"]) { $envMap["BOOTH_ID"].Trim() } else { "" }
  $bTok = if ($envMap["BOOTH_TOKEN"]) { $envMap["BOOTH_TOKEN"].Trim() } else { "" }
  $localPort = if ($envMap["LOCAL_PORT"]) { [int]$envMap["LOCAL_PORT"] } else { 8181 }
  $cameraMode = "webrtc"
  $centralReachable = $false
  $boothAuthOk = $false
  $cfgRes = $null

  if ($cUrl) {
    try {
      $hRes = Invoke-RestMethod -Uri "$cUrl/health" -TimeoutSec 8
      if ($hRes -and $hRes.ok) { $centralReachable = $true }
    } catch {}
  }
  if ($centralReachable -and $bId -and $bTok -and $bTok -ne "provisioned-once-from-dashboard") {
    try {
      $cfgRes = Invoke-RestMethod -Uri "$cUrl/api/booths/$([uri]::EscapeDataString($bId))/config" -Headers @{ Authorization = "Bearer $bTok" } -TimeoutSec 8
      if ($cfgRes -and $cfgRes.boothId) {
        $boothAuthOk = $true
        if ($cfgRes.config -and $cfgRes.config.studio -and $cfgRes.config.studio.cameraMode) {
          $cameraMode = ([string]$cfgRes.config.studio.cameraMode).ToLowerInvariant()
        }
      }
    } catch {}
  }

  if ($centralReachable -and $boothAuthOk) {
    $verOk = Check-CentralHealthAndVersion $cUrl $localInfo
    if ($verOk) {
      & $addCheck "central_auth" "network" "pass" "Central Server reachable & BOOTH_TOKEN verified" "BOOTH_ID=$bId | cameraMode=$cameraMode" ""
    } else {
      & $addCheck "central_auth" "network" "warn" "Auth OK, but booth version differs from Central" "Local v$($localInfo.Version)" "Run Update-PhotoBooth.bat or Push OTA from Admin Dashboard"
    }
  } else {
    & $addCheck "central_auth" "network" "fail" "Central Server unreachable or BOOTH_TOKEN failed" "HTTPS=$centralReachable, Auth=$boothAuthOk" "Check internet connection and CENTRAL_API_URL / BOOTH_ID / BOOTH_TOKEN in .env.agent"
  }

  # 3. Cameras Inventory (Webcams + DSLR/Imaging USB PTP + digiCamControl 5513 + Conflict Processes + Mode Mismatch)
  $webcams = @()
  $dslrUsb = @()
  $imagingAll = @()
  try {
    $webcams = @(Get-PnpDevice -Class Camera -Status OK -ErrorAction SilentlyContinue)
    $imagingAll = @(Get-PnpDevice -Class WPD,Image -Status OK -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -and $_.FriendlyName -notmatch "Scanner|Fax|MTP USB Device$" })
    $dslrUsb = @($imagingAll | Where-Object { $_.FriendlyName -match "\b(Nikon|Canon|Sony|Fuji|Fujifilm|EOS|D\d{2,4}|Z\d{1,2}|Alpha|ILCE|X-T\d|Lumix)\b" })
  } catch {}

  $dslrUrl = if ($envMap["DSLR_API_URL"]) { $envMap["DSLR_API_URL"].Trim().TrimEnd("/") } else { "http://127.0.0.1:5513" }
  $headlessUrl = if ($envMap["DSLR_HEADLESS_URL"]) { $envMap["DSLR_HEADLESS_URL"].Trim().TrimEnd("/") } else { "http://127.0.0.1:5514" }
  $dccExe = Find-DigiCamControlExe
  $dccReachable = $false
  $dccCameras = @()
  try {
    $cRes = Invoke-WebRequest -Uri "$dslrUrl/?slc=list&param1=cameras" -UseBasicParsing -TimeoutSec 2
    if ($cRes.StatusCode -eq 200) {
      $dccReachable = $true
      $rawLines = ($cRes.Content | Out-String) -split "[\r\n]+"
      foreach ($rl in $rawLines) {
        $t = $rl.Trim()
        if ($t -and $t -ne "-") { $dccCameras += $t }
      }
    }
  } catch {}

  $headlessReachable = $false
  $headlessNativeReady = $false
  $headlessBackend = ""
  $headlessCameras = @()
  try {
    $hRes = Invoke-RestMethod -Uri "$headlessUrl/health" -TimeoutSec 2
    if ($hRes -and ($hRes.ok -eq $true -or $hRes.ok -eq "True")) {
      $headlessReachable = $true
      $headlessNativeReady = [bool]($hRes.nativeReady -eq $true -or $hRes.nativeReady -eq "True")
      if ($hRes.backend) { $headlessBackend = [string]$hRes.backend }
      if ($hRes.cameras) {
        foreach ($hc in @($hRes.cameras)) {
          $cn = if ($hc.name) { [string]$hc.name } elseif ($hc -is [string]) { [string]$hc } else { "" }
          if ($cn.Trim()) { $headlessCameras += $cn.Trim() }
        }
      }
    }
  } catch {}

  # Effective provider: prefer headless when daemon answers (matches Bridge DSLR_PROVIDER=auto)
  $dslrProvider = if ($headlessReachable) { "headless" } elseif ($dccReachable) { "digicamcontrol" } else { "none" }
  $activeCameras = if ($dslrProvider -eq "headless" -and $headlessCameras.Count -gt 0) { $headlessCameras } else { $dccCameras }

  $totalCams = $webcams.Count + $imagingAll.Count + $activeCameras.Count
  if ($totalCams -gt 0) {
    $wcNames = ($webcams | ForEach-Object { $_.FriendlyName }) -join ", "
    $dsNames = ($dslrUsb | ForEach-Object { $_.FriendlyName }) -join ", "
    & $addCheck "cameras_inventory" "cameras" "pass" "Cameras detected (Webcams: $($webcams.Count), DSLR USB: $($dslrUsb.Count), tether: $($activeCameras.Count))" "Webcam=[$wcNames] | DSLR=[$dsNames] | provider=$dslrProvider" ""
  } else {
    & $addCheck "cameras_inventory" "cameras" "fail" "No cameras detected on this PC" "Webcam=0, DSLR USB=0" "Plug camera USB directly into rear motherboard port, power on camera, and enable Windows Camera Privacy"
  }

  # Flag USB Locker / Conflict Processes with PIDs
  $conflictRe = if ($cameraMode -eq "dslr") {
    "^(LumaBooth|dslrBooth|EOSUtility|ImagingEdge|Remote|CaptureOne|Lightroom|obs|WindowsCamera)"
  } else {
    "^(LumaBooth|dslrBooth|EOSUtility|ImagingEdge|Remote|CaptureOne|Lightroom|obs|WindowsCamera|Zoom|cpthost|Teams|ms-teams|Skype|Webex)"
  }
  $conflictProcs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match $conflictRe })
  if ($conflictProcs.Count -gt 0) {
    $pDesc = ($conflictProcs | ForEach-Object { "$($_.ProcessName) (PID $($_.Id))" }) -join ", "
    & $addCheck "camera_conflicts" "cameras" "fail" "Camera-locking conflict process(es) running ($($conflictProcs.Count))" $pDesc "Close $pDesc or run Setup-OneClick.bat / Admin 'Close Camera Conflicts'"
  } else {
    & $addCheck "camera_conflicts" "cameras" "pass" "No camera-locking conflict processes running" "No LumaBooth / dslrBooth / EOSUtility / Lightroom" ""
  }

  # Config mismatch check (provider-aware: headless :5514 vs digiCam :5513)
  $dslrPathUp = $dccReachable -or $headlessReachable
  if ($cameraMode -eq "webrtc" -and $webcams.Count -eq 0 -and ($dslrUsb.Count -gt 0 -or $imagingAll.Count -gt 0)) {
    & $addCheck "camera_mode_mismatch" "cameras" "warn" "Config mismatch: cameraMode is 'webrtc' but DSLR USB detected" "DSLR USB: $(($imagingAll | ForEach-Object { $_.FriendlyName }) -join ', ')" "Switch cameraMode in Admin to 'dslr'/'hybrid' and open pb-camera-daemon :5514 or digiCamControl :5513"
  } elseif ($cameraMode -eq "dslr" -and -not $dslrPathUp) {
    & $addCheck "camera_mode_mismatch" "cameras" "fail" "cameraMode is 'dslr' but headless ($headlessUrl) and digiCamControl ($dslrUrl) are unreachable" "provider=none" "Run Start-PhotoBooth.bat / Setup-OneClick.bat to start pb-camera-daemon or digiCamControl"
  } elseif ($cameraMode -eq "dslr" -and $dslrPathUp -and $activeCameras.Count -eq 0 -and -not $headlessNativeReady) {
    $missTitle = if ($dslrProvider -eq "headless") { "pb-camera-daemon is up, but no DSLR camera detected" } else { "digiCamControl is running, but no DSLR camera detected" }
    $missDetail = if ($dslrProvider -eq "headless") { "backend=$headlessBackend nativeReady=false" } else { "list cameras empty" }
    & $addCheck "camera_mode_mismatch" "cameras" "warn" $missTitle $missDetail "Power on DSLR, set USB mode to PTP, disable camera Wi-Fi, and connect USB directly"
  } else {
    $okDetail = if ($activeCameras.Count -gt 0) { "provider=$dslrProvider cameras=$($activeCameras -join ', ')" } else { "provider=$dslrProvider Ready" }
    & $addCheck "camera_mode_mismatch" "cameras" "pass" "cameraMode ($cameraMode) matches connected hardware" $okDetail ""
  }

  # 4. Printers Inventory + Spooler + Stuck Jobs
  $printers = @(Get-InstalledPrinters)
  $virtualRe = "Microsoft Print to PDF|Microsoft XPS|OneNote|Fax|Send To OneNote|Adobe PDF|CutePDF|Foxit PDF|Nitro PDF|PDFCreator"
  $physicalPrinters = @($printers | Where-Object { $_.Name -notmatch $virtualRe })
  $virtualPrinters = @($printers | Where-Object { $_.Name -match $virtualRe })
  $defPrinter = $printers | Where-Object { $_.Default } | Select-Object -First 1

  if ($physicalPrinters.Count -eq 0) {
    & $addCheck "printers_inventory" "printers" "warn" "No physical photo printer found (total=$($printers.Count), virtual=$($virtualPrinters.Count))" "Default: $(if ($defPrinter) { $defPrinter.Name } else { 'None' })" "Connect USB photo printer and install driver (DNP DS-RX1 / HiTi) in Windows Settings -> Printers"
  } elseif ($envMap["PRINTER_NAME"] -and -not ($printers | Where-Object { $_.Name -eq $envMap["PRINTER_NAME"] })) {
    $cfgPrinterName = $envMap['PRINTER_NAME']
    & $addCheck "printers_inventory" "printers" "fail" "Configured PRINTER_NAME ('$cfgPrinterName') not found" "Physical: $(($physicalPrinters | ForEach-Object { $_.Name }) -join ', ')" "Update PRINTER_NAME in .env.agent or Admin Dashboard to match installed Windows printer"
  } else {
    & $addCheck "printers_inventory" "printers" "pass" "Physical printers found: $($physicalPrinters.Count) (total: $($printers.Count))" "Default: $(if ($defPrinter) { $defPrinter.Name } else { 'None' }) | Physical: $(($physicalPrinters | ForEach-Object { $_.Name }) -join ', ')" ""
  }

  $spoolerSvc = Get-Service -Name "Spooler" -ErrorAction SilentlyContinue
  $spoolerRunning = [bool]($spoolerSvc -and $spoolerSvc.Status -eq "Running")
  $stuckJobs = 0
  try {
    $jobs = @(Get-CimInstance Win32_PrintJob -ErrorAction SilentlyContinue)
    $stuckJobs = $jobs.Count
  } catch {}
  if (-not $spoolerRunning) {
    & $addCheck "print_spooler" "printers" "fail" "Windows Print Spooler service is stopped" "Spooler != Running" "Run PowerShell (Admin): Start-Service Spooler"
  } elseif ($stuckJobs -gt 0) {
    & $addCheck "print_spooler" "printers" "warn" "$stuckJobs stuck print job(s) in queue" "Print Spooler Running" "Open Windows Print Queue to clear stuck jobs or check paper/ribbon"
  } else {
    & $addCheck "print_spooler" "printers" "pass" "Windows Print Spooler healthy (0 stuck jobs)" "Spooler: Running | Jobs: 0" ""
  }

  # 5. Ports & Services Health (sshd :22, digiCamControl :5513, Bridge :8181, PhotoBooth-RemoteSSH)
  $sshdSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  $sshdRunning = [bool]($sshdSvc -and $sshdSvc.Status -eq "Running")
  $port22Open = Test-LocalSshPort22
  $healSnap = Read-LastSshdHealReport -RepoRootHint $RepoRoot
  $fallbackMode = [bool]($healSnap -and $healSnap.sshdMode -eq "managed_fallback" -and $port22Open)
  if ($sshdRunning -and $port22Open) {
    & $addCheck "sshd_port22" "services" "pass" "OpenSSH Server (sshd) ready (127.0.0.1:22 LISTENING)" "Status: Running" ""
  } elseif ($fallbackMode) {
    $fbDetail = if ($healSnap.diagnosticError) { [string]$healSnap.diagnosticError } else { "sshdMode=managed_fallback" }
    & $addCheck "sshd_port22" "services" "warn" "OpenSSH managed_fallback (loopback sshd -D) — Windows service still broken" $fbDetail "Investigate SCM Event 7009 / Antivirus; service must return to Running"
  } else {
    $stTxt = if ($sshdSvc) { $sshdSvc.Status } else { "NotInstalled" }
    $sshDiagObj = Get-SshdFailureDiagnostics -IncludeProbe
    $sshDetail = if ($sshDiagObj -and $sshDiagObj.Summary) { "Status=$stTxt, Port22=$port22Open | $($sshDiagObj.Summary)" } else { "Status=$stTxt, Port22=$port22Open" }
    & $addCheck "sshd_port22" "services" "fail" "OpenSSH Server (sshd) not ready" $sshDetail "Run Setup-OneClick.bat (Admin) or Admin Dashboard 'Repair OpenSSH'"
  }

  # PhotoBooth-RemoteSSH must run as NT AUTHORITY\SYSTEM (hard-fail when task exists but not SYSTEM)
  $remoteTaskOk = $false
  $remoteTaskDetail = "Not registered"
  try {
    $rst = Get-ScheduledTask -TaskName "PhotoBooth-RemoteSSH" -ErrorAction SilentlyContinue
    if ($rst) {
      $principalUser = [string]$rst.Principal.UserId
      if ($principalUser -match 'SYSTEM|S-1-5-18') {
        $remoteTaskOk = $true
        $remoteTaskDetail = "Principal=SYSTEM"
      } else {
        $remoteTaskDetail = "Principal=$principalUser (expected NT AUTHORITY\SYSTEM)"
      }
    } else {
      $schOut = (& schtasks.exe /Query /TN "PhotoBooth-RemoteSSH" /V /FO LIST 2>$null | Out-String)
      if ($schOut -match "PhotoBooth-RemoteSSH") {
        if ($schOut -match "Run As User:\s*(.+)") {
          $ru = $Matches[1].Trim()
          if ($ru -match "SYSTEM") {
            $remoteTaskOk = $true
            $remoteTaskDetail = "Principal=SYSTEM (schtasks)"
          } else {
            $remoteTaskDetail = "Principal=$ru (expected SYSTEM)"
          }
        } else {
          $remoteTaskDetail = "Task found via schtasks but Run As User unknown"
        }
      }
    }
  } catch {}
  if ($remoteTaskOk) {
    & $addCheck "remote_ssh_task_system" "services" "pass" "PhotoBooth-RemoteSSH Scheduled Task runs as SYSTEM" $remoteTaskDetail ""
  } elseif ($remoteTaskDetail -eq "Not registered") {
    & $addCheck "remote_ssh_task_system" "services" "fail" "PhotoBooth-RemoteSSH Scheduled Task not registered" $remoteTaskDetail "Run Setup-OneClick.bat as Administrator"
  } else {
    & $addCheck "remote_ssh_task_system" "services" "fail" "PhotoBooth-RemoteSSH is NOT running as SYSTEM" $remoteTaskDetail "Re-run Setup-OneClick.bat as Administrator so task uses NT AUTHORITY\SYSTEM"
  }

  if ($headlessReachable) {
    & $addCheck "pb_camera_daemon_5514" "services" "pass" "pb-camera-daemon (port 5514) ready" "backend=$headlessBackend nativeReady=$headlessNativeReady provider=$dslrProvider" ""
  } else {
    $headlessStatus = if (($cameraMode -eq "dslr") -and -not $dccReachable) { "fail" } else { "warn" }
    & $addCheck "pb_camera_daemon_5514" "services" $headlessStatus "pb-camera-daemon (port 5514) not responding" $(if ($dccReachable) { "digiCamControl :5513 still available as fallback" } else { "Neither headless nor digiCam reachable" }) "Run Start-PhotoBooth.bat to build/start pb-camera-daemon"
  }

  if ($dccReachable) {
    & $addCheck "digicamcontrol_5513" "services" "pass" "digiCamControl Webserver (port 5513) ready" $(if ($dccCameras.Count -gt 0) { "Cameras: $($dccCameras -join ', ')" } else { "HTTP 200 OK" }) ""
  } else {
    $dccStatus = if (($cameraMode -eq "dslr") -and -not $headlessReachable) { "fail" } else { "warn" }
    & $addCheck "digicamcontrol_5513" "services" $dccStatus "digiCamControl Webserver (port 5513) not responding" $(if ($dccExe) { "Installed at $dccExe but not running" } else { "Not installed" }) "Run Setup-OneClick.bat to install, configure settings.xml, and start digiCamControl"
  }

  $bridgeReachable = $false
  try {
    $brRes = Invoke-WebRequest -Uri "http://127.0.0.1:$localPort/api/readiness" -UseBasicParsing -TimeoutSec 2
    if ($brRes.StatusCode -eq 200) { $bridgeReachable = $true }
  } catch {}
  if ($bridgeReachable) {
    & $addCheck "bridge_8181" "services" "pass" "Booth Bridge (port $localPort) running" "http://127.0.0.1:$localPort/api/readiness HTTP 200" ""
  } else {
    & $addCheck "bridge_8181" "services" "warn" "Booth Bridge (port $localPort) not running yet" "Normal before Start-PhotoBooth.bat launches" "Double-click Start-PhotoBooth.bat to launch Booth Bridge and Kiosk"
  }

  $sshStatePath = Join-Path $RepoRoot "data\bridge\remote-ssh-state.json"
  $remoteSshRunning = $false
  $remoteSshHost = $null
  $remoteSshUser = $null
  if (Test-Path $sshStatePath) {
    try {
      $sshSt = Get-Content $sshStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($sshSt.running -and $sshSt.hostname) {
        $remoteSshRunning = $true
        $remoteSshHost = [string]$sshSt.hostname
        $remoteSshUser = if ($sshSt.sshUser) { [string]$sshSt.sshUser } elseif ($sshSt.windowsUsername) { [string]$sshSt.windowsUsername } else { $null }
      }
    } catch {}
  }

  $sshCmd = $null
  if ($remoteSshHost) {
    $targetPart = if ($remoteSshUser) {
      if ($remoteSshUser.Contains(" ")) { "-l `"$remoteSshUser`" $remoteSshHost" } else { "$remoteSshUser@$remoteSshHost" }
    } else {
      $remoteSshHost
    }
    $sshCmd = "ssh -o ProxyCommand=`"cloudflared access ssh --hostname $remoteSshHost`" $targetPart"
  }
  if ($remoteSshRunning -and $remoteSshHost) {
    & $addCheck "remote_ssh_tunnel" "services" "pass" "PhotoBooth-RemoteSSH 24/7 online" $sshCmd ""
  } else {
    & $addCheck "remote_ssh_tunnel" "services" "fail" "PhotoBooth-RemoteSSH 24/7 offline" "No live hostname in remote-ssh-state.json" "Run Setup-OneClick.bat (Admin) to register & start PhotoBooth-RemoteSSH"
  }

  # 6. Auto-Start Shortcut check
  $startupLnk = Join-Path ([Environment]::GetFolderPath("Startup")) "PhotoBooth-Kiosk.lnk"
  $commonStartupDir = [Environment]::GetFolderPath("CommonStartup")
  $commonStartupLnk = if ($commonStartupDir) { Join-Path $commonStartupDir "PhotoBooth-Kiosk.lnk" } else { $null }
  if (($commonStartupLnk -and (Test-Path $commonStartupLnk)) -or (Test-Path $startupLnk)) {
    & $addCheck "kiosk_autostart" "services" "pass" "Kiosk Auto-Start enabled" "" ""
  } else {
    & $addCheck "kiosk_autostart" "services" "warn" "Kiosk Auto-Start not enabled" "" "Double-click Setup-OneClick.bat or Install-AutoStart.bat"
  }

  # Actionable Scorecard Summary
  $passCount = @($checks | Where-Object { $_.status -eq "pass" }).Count
  $warnCount = @($checks | Where-Object { $_.status -eq "warn" }).Count
  $failCount = @($checks | Where-Object { $_.status -eq "fail" }).Count

  Write-Host ""
  Write-Host "============================================================" -ForegroundColor Cyan
  Write-Host ("  DOCTOR SCORECARD -> PASS: {0} | WARN: {1} | FAIL: {2}" -f $passCount, $warnCount, $failCount) -ForegroundColor $(if ($failCount -gt 0) { "Red" } elseif ($warnCount -gt 0) { "Yellow" } else { "Green" })
  if ($sshCmd) {
    Write-Host "  ADMIN SSH COMMAND: $sshCmd" -ForegroundColor White
  }
  Write-Host "============================================================" -ForegroundColor Cyan
  foreach ($item in $checks) {
    if ($item.status -ne "pass" -and $item.fixHint) {
      Write-Host "  -> [$($item.status.ToUpper())] $($item.title)" -ForegroundColor $(if ($item.status -eq "fail") { "Red" } else { "Yellow" })
      Write-Host "     Fix: $($item.fixHint)" -ForegroundColor Gray
    }
  }

  # Save structured JSON report locally & send to Central POST /api/booths/:id/diagnostics
  $reportPayload = [ordered]@{
    scannedAt = (Get-Date).ToUniversalTime().ToString("o")
    source    = $Source
    summary   = [ordered]@{
      pass = $passCount
      warn = $warnCount
      fail = $failCount
    }
    checks    = $checks
    cameras   = [ordered]@{
      webcamCount            = $webcams.Count
      dslrUsbCount           = $dslrUsb.Count
      dslrWebserverReachable = $dccReachable
      dslrCameras            = $dccCameras
      conflicts              = @($conflictProcs | ForEach-Object { @{ processName = $_.ProcessName; pid = $_.Id } })
    }
    printers  = [ordered]@{
      totalCount     = $printers.Count
      physicalCount  = $physicalPrinters.Count
      virtualCount   = $virtualPrinters.Count
      defaultPrinter = if ($defPrinter) { $defPrinter.Name } else { $null }
      spoolerRunning = $spoolerRunning
      stuckJobs      = $stuckJobs
    }
    services  = [ordered]@{
      sshdRunning             = $sshdRunning
      port22Listening         = $port22Open
      digiCamControlReachable = $dccReachable
      bridgeReachable         = $bridgeReachable
      remoteSshRunning        = $remoteSshRunning
      remoteSshHost           = $remoteSshHost
      remoteSshUser           = $remoteSshUser
    }
  }

  try {
    $logDir = Join-Path $RepoRoot "logs"
    if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $logDir "last-doctor-report.json"), (($reportPayload | ConvertTo-Json -Depth 6) + "`n"), $utf8NoBom)
  } catch {}

  if ($centralReachable -and $boothAuthOk -and $cUrl -and $bId -and $bTok) {
    try {
      $diagUrl = "$cUrl/api/booths/$([uri]::EscapeDataString($bId))/diagnostics"
      $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes(($reportPayload | ConvertTo-Json -Depth 6 -Compress))
      Invoke-RestMethod -Method Post -Uri $diagUrl -Headers @{ Authorization = "Bearer $bTok" } -ContentType "application/json; charset=utf-8" -Body $bodyBytes -TimeoutSec 10 | Out-Null
      Write-Ok "ส่งรายงาน Doctor Scorecard ขึ้น Central Server เรียบร้อยแล้ว"
    } catch {
      Write-Warn "ส่งรายงาน Doctor ขึ้น Central ไม่สำเร็จ: $($_.Exception.Message)"
    }
  }

  return $reportPayload
}

function Backup-CurrentRuntime($backupDir) {
  if (Test-Path $backupDir) { Remove-Item $backupDir -Recurse -Force -ErrorAction SilentlyContinue }
  New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
  $items = @("src\bridge", "dist\kiosk", "scripts", "version.json")
  foreach ($rel in $items) {
    $src = Join-Path $RepoRoot $rel
    if (-not (Test-Path $src)) { continue }
    $dst = Join-Path $backupDir $rel
    New-Item -ItemType Directory -Path (Split-Path $dst -Parent) -Force | Out-Null
    # Prefer robocopy with tiny retries so a single locked file cannot hang OTA forever at ~78-79%.
    $robocopy = Join-Path $env:SystemRoot "System32\robocopy.exe"
    if ((Test-Path $robocopy) -and (Test-Path $src -PathType Container)) {
      if (-not (Test-Path $dst)) { New-Item -ItemType Directory -Path $dst -Force | Out-Null }
      $prevEap = $ErrorActionPreference
      try {
        $ErrorActionPreference = "Continue"
        & $robocopy $src $dst /E /R:1 /W:1 /NFL /NDL /NJH /NJS /NC /NS /XD node_modules .git | Out-Null
        # robocopy exit codes 0-7 mean copy completed with/without extras; >=8 is failure
        if ($LASTEXITCODE -ge 8) {
          Write-Warn "robocopy backup warning for $rel (exit $LASTEXITCODE) — fallback Copy-Item"
          Copy-Item $src $dst -Recurse -Force -ErrorAction SilentlyContinue
        }
      } finally {
        $ErrorActionPreference = $prevEap
      }
    } else {
      try {
        Copy-Item $src $dst -Recurse -Force -ErrorAction Stop
      } catch {
        Write-Warn "Backup skip/partial for ${rel}: $($_.Exception.Message)"
        Copy-Item $src $dst -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
  }
  Get-ChildItem $RepoRoot -File -Filter *.bat -ErrorAction SilentlyContinue | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $backupDir $_.Name) -Force -ErrorAction SilentlyContinue
  }
}

function Restore-RuntimeBackup($backupDir) {
  if (-not (Test-Path $backupDir)) { return }
  Write-Warn "กำลังกู้คืนเวอร์ชันก่อนหน้าจาก $backupDir (Automatic Rollback)..."
  $items = @("src\bridge", "dist\kiosk", "scripts", "version.json")
  foreach ($rel in $items) {
    $src = Join-Path $backupDir $rel
    $dst = Join-Path $RepoRoot $rel
    if (Test-Path $src) {
      if (Test-Path $dst) { Remove-Item $dst -Recurse -Force }
      New-Item -ItemType Directory -Path (Split-Path $dst -Parent) -Force | Out-Null
      Copy-Item $src $dst -Recurse -Force
    }
  }
  Get-ChildItem $backupDir -File -Include *.bat -ErrorAction SilentlyContinue | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $RepoRoot $_.Name) -Force
  }
  Write-Ok "กู้คืนเวอร์ชันเดิมสำเร็จ"
}

function Test-BridgeStartupHealth([int]$Port) {
  $nodeExe = Resolve-NodeExe
  $proc = Start-Process -FilePath $nodeExe `
    -ArgumentList "--env-file=.env.agent", "src/bridge/index.mjs" `
    -WorkingDirectory $RepoRoot `
    -PassThru `
    -WindowStyle Hidden
  $ok = $false
  try {
    for ($i = 0; $i -lt 30; $i++) {
      if ($proc.HasExited) { break }
      try {
        $res = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/readiness" -UseBasicParsing -TimeoutSec 2
        if ($res.StatusCode -eq 200) { $ok = $true; break }
      } catch {
        Start-Sleep -Milliseconds 500
      }
    }
  } finally {
    if (-not $proc.HasExited) {
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
  }
  return $ok
}

function Invoke-Update {
  Write-Section "อัปเดตโปรแกรม Photo Booth Studio (Domain OTA + SHA-256 + Auto-Rollback)"
  Write-Info "OTA Update started (PS=$($PSVersionTable.PSVersion), PID=$PID, NonInteractive=$NonInteractive, RepoRoot=$RepoRoot, EnvFile=$EnvFile, NodeExeHint=$($env:PHOTOBOOTH_NODE_EXE))"

  $envMap = Parse-EnvFile $EnvFile
  $portRaw = if ($envMap["LOCAL_PORT"]) { $envMap["LOCAL_PORT"] } elseif ($env:LOCAL_PORT) { $env:LOCAL_PORT } else { "8181" }
  $port = [int]$portRaw
  $centralUrlRaw = if ($envMap["CENTRAL_API_URL"]) { $envMap["CENTRAL_API_URL"] } elseif ($env:CENTRAL_API_URL) { $env:CENTRAL_API_URL } else { "" }
  $centralUrl = if ($centralUrlRaw) { $centralUrlRaw.TrimEnd("/") } else { "" }
  $boothId = if ($envMap["BOOTH_ID"]) { $envMap["BOOTH_ID"] } elseif ($env:BOOTH_ID) { $env:BOOTH_ID } else { "" }
  $boothToken = if ($envMap["BOOTH_TOKEN"]) { $envMap["BOOTH_TOKEN"] } elseif ($env:BOOTH_TOKEN) { $env:BOOTH_TOKEN } else { "" }
  $localInfo = Get-LocalBuildInfo

  $hasCentralCreds = ($centralUrl -and $boothId -and $boothToken -and $boothToken -ne "provisioned-once-from-dashboard")
  $headers = if ($hasCentralCreds) { @{ Authorization = "Bearer $boothToken" } } else { @{} }
  $statusUrl = if ($hasCentralCreds) { "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/releases/status" } else { "" }
  $manifestUrl = if ($hasCentralCreds) { "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/releases/latest" } else { "" }

  function Write-OtaProgressLog([string]$Line) {
    try {
      $logDir = Split-Path $OtaLogFile -Parent
      if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
      $ts = (Get-Date).ToString("yyyy-MM-ddTHH:mm:ss")
      $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
      [System.IO.File]::AppendAllText($OtaLogFile, "[$ts] $Line`r`n", $utf8NoBom)
    } catch {}
  }

  function Send-OtaProgress([string]$Status, [string]$ReleaseId = "", [string]$Version = "", [string]$ErrMsg = "", [int]$Progress = -1, [string]$Message = "") {
    $obj = @{ status = $Status; releaseId = $ReleaseId; version = $Version; error = $ErrMsg }
    if ($Progress -ge 0) { $obj["progress"] = $Progress }
    if ($Message) { $obj["message"] = $Message }
    $payload = $obj | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    $sendLocal = {
      try {
        Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/api/local/ota/progress" -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec 2 | Out-Null
      } catch {
        Write-OtaProgressLog "local ota/progress failed (progress=$Progress): $($_.Exception.Message)"
      }
    }
    $sendCentral = {
      if (-not $statusUrl) { return }
      try {
        Invoke-RestMethod -Method Post -Uri $statusUrl -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bytes -TimeoutSec 8 | Out-Null
      } catch {
        Write-OtaProgressLog "central releases/status failed (progress=$Progress): $($_.Exception.Message)"
      }
    }
    # After Bridge is stopped, prefer Central so Admin never freezes at the last local-only tick.
    if ($script:OtaPreferCentral) {
      & $sendCentral
      & $sendLocal
    } else {
      & $sendLocal
      & $sendCentral
    }
  }

  if (-not (Ensure-Node22)) {
    if ($NonInteractive) {
      Send-OtaProgress -Status "failed" -Progress 0 -ErrMsg "Node.js v22.5+ not found in PATH or PHOTOBOOTH_NODE_EXE" -Message "ไม่พบ Node.js v22.5+ บนเครื่องตู้ — ยกเลิกการอัปเดต"
      exit 1
    }
    return
  }

  $curCommitTag = if ($localInfo.Commit) { "($($localInfo.Commit))" } else { "" }
  Write-Info "เวอร์ชันปัจจุบัน: v$($localInfo.Version) $curCommitTag [โหมด: $($localInfo.Mode)]"

  # Safety check: never interrupt an active guest photo session
  try {
    $rd = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/readiness" -TimeoutSec 2
    if ($rd.activeOrderId) {
      Write-Warn "กำลังมีลูกค้าใช้งานเซสชันอยู่ (Order $($rd.activeOrderId)) — เลื่อนการอัปเดตไปก่อน"
      if ($NonInteractive) {
        Send-OtaProgress -Status "queued" -Progress 5 -Message "มีลูกค้ากำลังใช้งานอยู่ (Order $($rd.activeOrderId)) · จะอัปเดตทันทีที่ถ่ายเสร็จ"
        exit 2
      }
      return
    }
  } catch {}

  if (-not $hasCentralCreds -and $NonInteractive) {
    $missingKeys = @()
    if (-not $centralUrl) { $missingKeys += "CENTRAL_API_URL" }
    if (-not $boothId) { $missingKeys += "BOOTH_ID" }
    if (-not $boothToken -or $boothToken -eq "provisioned-once-from-dashboard") { $missingKeys += "BOOTH_TOKEN" }
    Write-Err "ไม่พบค่าตั้งค่าสำหรับ OTA ใน $EnvFile (ขาด: $($missingKeys -join ', '))"
    exit 1
  }

  # Mode 1 (Primary): Authenticated Domain OTA from Central Server (/api/booths/:id/releases/latest)
  if ($hasCentralCreds) {

    function Download-OtaZipWithProgress([string]$Url, [string]$OutFile, [string]$ReleaseId, [string]$Version, [long]$ExpectedBytes) {
      $req = $null
      $resp = $null
      $inStream = $null
      $outStream = $null
      try {
        $req = [System.Net.HttpWebRequest]::Create($Url)
        $req.Method = "GET"
        $req.Timeout = 240000
        $req.ReadWriteTimeout = 240000
        $req.Headers.Add("Authorization", "Bearer $boothToken")
        $resp = $req.GetResponse()
        $totalBytes = if ($resp.ContentLength -gt 0) { [long]$resp.ContentLength } elseif ($ExpectedBytes -gt 0) { [long]$ExpectedBytes } else { 0 }
        $inStream = $resp.GetResponseStream()
        $outStream = [System.IO.File]::Open($OutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $buffer = New-Object byte[] 32768
        [long]$received = 0
        $lastSentPct = 14
        $lastSentAt = [DateTime]::UtcNow
        while ($true) {
          $read = $inStream.Read($buffer, 0, $buffer.Length)
          if ($read -le 0) { break }
          $outStream.Write($buffer, 0, $read)
          $received += $read
          if ($totalBytes -gt 0) {
            $dlRatio = [Math]::Min(1.0, ([double]$received / [double]$totalBytes))
            $mappedPct = 15 + [int][Math]::Round($dlRatio * 43) # 15% .. 58%
            $nowUtc = [DateTime]::UtcNow
            if (($mappedPct -ge ($lastSentPct + 7)) -or (($nowUtc - $lastSentAt).TotalMilliseconds -ge 900 -and $mappedPct -gt $lastSentPct)) {
              $lastSentPct = $mappedPct
              $lastSentAt = $nowUtc
              $recMb = [Math]::Round($received / 1MB, 2)
              $totMb = [Math]::Round($totalBytes / 1MB, 2)
              $dlPct = [int][Math]::Round($dlRatio * 100)
              Send-OtaProgress -Status "downloading" -ReleaseId $ReleaseId -Version $Version -Progress $mappedPct -Message "กำลังดาวน์โหลด v$Version ($dlPct% · $recMb / $totMb MB)"
            }
          }
        }
        $outStream.Flush()
      } finally {
        if ($outStream) { $outStream.Dispose() }
        if ($inStream) { $inStream.Dispose() }
        if ($resp) { $resp.Close() }
      }
    }

    $manifest = $null
    try {
      Write-Info "กำลังตรวจสอบเวอร์ชันล่าสุดจาก $centralUrl ..."
      $manifest = Invoke-RestMethod -Uri $manifestUrl -Headers $headers -TimeoutSec 15
    } catch {
      $manifestErr = $_.Exception.Message
      Write-Err "ดึงข้อมูล OTA จากเซิร์ฟเวอร์ไม่สำเร็จ: $manifestErr"
      if ($NonInteractive) {
        Send-OtaProgress -Status "failed" -ReleaseId "" -Version "" -ErrMsg "Manifest fetch failed: $manifestErr" -Progress 0 -Message "ดึงข้อมูลเวอร์ชันจากเซิร์ฟเวอร์ไม่สำเร็จ: $manifestErr"
        exit 1
      }
    }

    if ($manifest -and $manifest.hasRelease -and $manifest.release) {
      $rel = $manifest.release
      $sameVersion = ($rel.version -eq $localInfo.Version) -and ((-not $rel.commitSha) -or ($rel.commitSha -eq $localInfo.Commit))
      if ($sameVersion -and (-not $manifest.forceUpdate)) {
        Write-Ok "เครื่องตู้เป็นเวอร์ชันล่าสุดแล้ว (v$($rel.version) $($rel.commitSha))!"
        try {
          $ackUrl = "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/releases/ack"
          $ackBody = @{ releaseId = $rel.id; version = $rel.version } | ConvertTo-Json -Compress
          Invoke-RestMethod -Method Post -Uri $ackUrl -Headers $headers -ContentType "application/json" -Body $ackBody -TimeoutSec 10 | Out-Null
        } catch {}
        Send-OtaProgress -Status "completed" -ReleaseId $rel.id -Version $rel.version -Progress 100 -Message "เครื่องตู้เป็นเวอร์ชันล่าสุดแล้ว (v$($rel.version))"
        return
      }

      Write-Info "พบเวอร์ชันเป้าหมาย v$($rel.version) [$($rel.channel)] ($([Math]::Round($rel.sizeBytes / 1MB, 2)) MB)"
      if ($rel.releaseNotes) { Write-Info "Release Notes: $($rel.releaseNotes)" }

      $tmpZip = Join-Path $env:TEMP ("pb-ota-" + [Guid]::NewGuid().ToString("N") + ".zip")
      $tmpExtract = Join-Path $env:TEMP ("pb-ota-extract-" + [Guid]::NewGuid().ToString("N"))
      $backupDir = Join-Path $RepoRoot "data\backup-prev"
      $stoppedRuntime = $false
      $backedUp = $false

      try {
        $sizeMb = [Math]::Round($rel.sizeBytes / 1MB, 2)
        Send-OtaProgress -Status "downloading" -ReleaseId $rel.id -Version $rel.version -Progress 14 -Message "กำลังเริ่มดาวน์โหลด v$($rel.version) ($sizeMb MB)..."
        $dlUrl = "$centralUrl$($rel.downloadPath)"
        Write-Info "กำลังดาวน์โหลดจาก $dlUrl ..."
        try {
          Download-OtaZipWithProgress -Url $dlUrl -OutFile $tmpZip -ReleaseId $rel.id -Version $rel.version -ExpectedBytes ([long]$rel.sizeBytes)
        } catch {
          Write-Warn "Streaming download fallback: $($_.Exception.Message)"
          $prevProgress = $ProgressPreference
          $ProgressPreference = 'SilentlyContinue'
          try {
            Invoke-WebRequest -Uri $dlUrl -Headers $headers -OutFile $tmpZip -UseBasicParsing -TimeoutSec 240
          } finally {
            $ProgressPreference = $prevProgress
          }
        }

        Send-OtaProgress -Status "verifying" -ReleaseId $rel.id -Version $rel.version -Progress 62 -Message "ดาวน์โหลดเสร็จแล้ว · กำลังตรวจลายเซ็น SHA-256..."
        $actualSha = (Get-FileHash -Path $tmpZip -Algorithm SHA256).Hash.ToLower()
        $expectedSha = $rel.sha256.ToLower()
        if ($actualSha -ne $expectedSha) {
          throw "SHA-256 checksum ไม่ตรงกัน! (expected $expectedSha, got $actualSha) ยกเลิกการอัปเดตทันที"
        }
        Write-Ok "ตรวจ SHA-256 ผ่านแล้ว ($actualSha)"

        Send-OtaProgress -Status "verifying" -ReleaseId $rel.id -Version $rel.version -Progress 70 -Message "ตรวจ SHA-256 ผ่าน · กำลังแตกไฟล์อัปเดต..."
        Unblock-File -Path $tmpZip -ErrorAction SilentlyContinue
        Expand-Archive -Path $tmpZip -DestinationPath $tmpExtract -Force

        $srcRoot = $tmpExtract
        if (-not (Test-Path (Join-Path $srcRoot "src\bridge\index.mjs"))) {
          $nested = Get-ChildItem $tmpExtract -Directory | Select-Object -First 1
          if ($nested -and (Test-Path (Join-Path $nested.FullName "src\bridge\index.mjs"))) {
            $srcRoot = $nested.FullName
          } else {
            throw "โครงสร้างไฟล์ ZIP จาก OTA ไม่ถูกต้อง"
          }
        }

        $otaDataDir = Resolve-BridgeDataDir $envMap
        Write-OtaLock -DataDir $otaDataDir -ReleaseId $rel.id -Version $rel.version -Progress 76 -Phase "pre_ssh"
        $script:OtaPreferCentral = $true
        Send-OtaProgress -Status "verifying" -ReleaseId $rel.id -Version $rel.version -Progress 76 -Message "กำลังเปิด Remote SSH แยกจาก Bridge ก่อนอัปเดต (กัน SSH หลุด)..."
        Ensure-RemoteSshAliveForOta -EnvMap $envMap -DataDir $otaDataDir -WaitSeconds 18 | Out-Null

        Write-OtaLock -DataDir $otaDataDir -ReleaseId $rel.id -Version $rel.version -Progress 78 -Phase "pre_stop"
        Stop-KioskLauncherForOta $otaDataDir
        Send-OtaProgress -Status "verifying" -ReleaseId $rel.id -Version $rel.version -Progress 78 -Message "กำลังปิด Kiosk/Bridge ชั่วคราว (คง PhotoBooth-RemoteSSH ไว้)..."
        Invoke-StopAll
        $stoppedRuntime = $true
        # Give Windows a moment to release file handles before backup/copy.
        Start-Sleep -Milliseconds 800
        Write-OtaLock -DataDir $otaDataDir -ReleaseId $rel.id -Version $rel.version -Progress 79 -Phase "backup"
        Send-OtaProgress -Status "verifying" -ReleaseId $rel.id -Version $rel.version -Progress 79 -Message "กำลังสำรองไฟล์เวอร์ชันเดิม..."
        Backup-CurrentRuntime $backupDir
        $backedUp = $true
        Write-OtaLock -DataDir $otaDataDir -ReleaseId $rel.id -Version $rel.version -Progress 82 -Phase "backup_done"
        Send-OtaProgress -Status "verifying" -ReleaseId $rel.id -Version $rel.version -Progress 82 -Message "สำรองเวอร์ชันเดิมเสร็จแล้ว · กำลังเตรียมติดตั้ง..."

        Write-OtaLock -DataDir $otaDataDir -ReleaseId $rel.id -Version $rel.version -Progress 84 -Phase "install"
        Send-OtaProgress -Status "verifying" -ReleaseId $rel.id -Version $rel.version -Progress 84 -Message "กำลังติดตั้งไฟล์เวอร์ชันใหม่ v$($rel.version)..."
        Write-Info "กำลังสลับไฟล์เป็นเวอร์ชัน v$($rel.version) (คง .env.agent และ data/ ไว้ครบถ้วน)..."
        $excludeNames = @(".env.agent", "data", "logs", "bin")
        Get-ChildItem $srcRoot -Force | Where-Object { $excludeNames -notcontains $_.Name } | ForEach-Object {
          $dest = Join-Path $RepoRoot $_.Name
          if ($_.PSIsContainer) {
            if ($_.Name -eq "scripts") {
              # File-by-file so PhotoBooth-RemoteSSH can keep running remote-ssh-tunnel.ps1 and self-reload later.
              if (-not (Test-Path $dest)) { New-Item -ItemType Directory -Path $dest -Force | Out-Null }
              Get-ChildItem $_.FullName -Recurse -File -Force | ForEach-Object {
                $fullRel = $_.FullName.Substring($srcRoot.Length).TrimStart('\')
                $scriptDest = Join-Path $RepoRoot $fullRel
                $scriptDestDir = Split-Path $scriptDest -Parent
                if (-not (Test-Path $scriptDestDir)) { New-Item -ItemType Directory -Path $scriptDestDir -Force | Out-Null }
                Copy-Item $_.FullName $scriptDest -Force -ErrorAction SilentlyContinue
              }
            } else {
              if (Test-Path $dest) { Remove-Item $dest -Recurse -Force -ErrorAction SilentlyContinue }
              Copy-Item $_.FullName $dest -Recurse -Force -ErrorAction SilentlyContinue
            }
          } else {
            Copy-Item $_.FullName $dest -Force -ErrorAction SilentlyContinue
          }
        }
        # Ensure dedicated RemoteSSH cloudflared binary exists after install (bin\ is preserved).
        $preservedCf = Join-Path $RepoRoot "bin\cloudflared.exe"
        if (Test-Path $preservedCf) { Sync-CloudflaredRemoteSshBinary $preservedCf }
        Get-ChildItem $RepoRoot -Recurse -File -Include *.bat,*.ps1 -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
        # NEVER Stop-ScheduledTask PhotoBooth-RemoteSSH mid-OTA — only Start if it was not running.
        try {
          $sshTask = Get-ScheduledTask -TaskName "PhotoBooth-RemoteSSH" -ErrorAction SilentlyContinue
          if ($sshTask) {
            Start-ScheduledTask -TaskName "PhotoBooth-RemoteSSH" -ErrorAction SilentlyContinue
          }
        } catch {}

        Send-OtaProgress -Status "restarting" -ReleaseId $rel.id -Version $rel.version -Progress 90 -Message "กำลังรีสตาร์ตโปรแกรม & ทดสอบสุขภาพ (15 วินาที)..."
        Write-Info "กำลังทดสอบสตาร์ตเวอร์ชันใหม่ (Health Verification 15 วินาที)..."
        Write-OtaLock -DataDir $otaDataDir -ReleaseId $rel.id -Version $rel.version -Progress 90 -Phase "healthcheck"
        if (-not (Test-BridgeStartupHealth -Port $port)) {
          Write-Err "เวอร์ชันใหม่ไม่สามารถสตาร์ตได้อย่างสมบูรณ์!"
          Restore-RuntimeBackup $backupDir
          Send-OtaProgress -Status "rolled_back" -ReleaseId $rel.id -Version $rel.version -ErrMsg "Health verification 15s failed; restored previous runtime" -Progress 0 -Message "เวอร์ชันใหม่สตาร์ตไม่ผ่าน · ระบบ Rollback กลับเวอร์ชันเดิมแล้ว"
          Clear-OtaLock $otaDataDir
          if ($NonInteractive) {
            Write-Warn "กำลังเปิด Kiosk เวอร์ชันเดิมกลับขึ้นมาอัตโนมัติหลัง Rollback..."
            Invoke-StartKiosk
            return
          }
          throw "อัปเดตไม่สำเร็จ ระบบได้ Rollback กลับเป็นเวอร์ชันเดิมให้เรียบร้อยแล้ว"
        }

        Send-OtaProgress -Status "restarting" -ReleaseId $rel.id -Version $rel.version -Progress 96 -Message "ทดสอบผ่านแล้ว · กำลังเปิดหน้าจอ Kiosk กลับมา..."
        try {
          $ackUrl = "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/releases/ack"
          $ackBody = @{ releaseId = $rel.id; version = $rel.version } | ConvertTo-Json -Compress
          Invoke-RestMethod -Method Post -Uri $ackUrl -Headers $headers -ContentType "application/json" -Body $ackBody -TimeoutSec 10 | Out-Null
        } catch {}

        Write-Ok "อัปเดตผ่าน Domain OTA เป็น v$($rel.version) สำเร็จพร้อมใช้งาน!"
        Clear-OtaLock $otaDataDir
        if ($NonInteractive) {
          Invoke-StartKiosk
        }
      } catch {
        $errDetail = $_.Exception.Message
        Write-Err "อัปเดต OTA ขัดข้อง: $errDetail"
        if ($backedUp) {
          Restore-RuntimeBackup $backupDir
          Send-OtaProgress -Status "rolled_back" -ReleaseId $rel.id -Version $rel.version -ErrMsg $errDetail -Progress 0 -Message "ขัดข้องและ Rollback กลับแล้ว: $errDetail"
        } else {
          Send-OtaProgress -Status "failed" -ReleaseId $rel.id -Version $rel.version -ErrMsg $errDetail -Progress 0 -Message "อัปเดตล้มเหลว: $errDetail"
        }
        try { Clear-OtaLock (Resolve-BridgeDataDir $envMap) } catch {}
        if ($NonInteractive) {
          if ($stoppedRuntime) {
            Write-Warn "กำลังเปิด Kiosk กลับขึ้นมาอัตโนมัติหลังยกเลิกการอัปเดต..."
            Invoke-StartKiosk
          }
          exit 1
        }
        throw
      } finally {
        Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
        Remove-Item $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
      }
      return
    }
    if ($NonInteractive) {
      Write-Err "ไม่พบไฟล์ Release สำหรับอัปเดตบนเซิร์ฟเวอร์กลาง (hasRelease=false)"
      Send-OtaProgress -Status "failed" -ReleaseId "" -Version "" -ErrMsg "No release available from Central manifest" -Progress 0 -Message "ไม่พบไฟล์ Release บนเซิร์ฟเวอร์กลาง"
      exit 1
    }
    Write-Info "ยังไม่มีไฟล์ Release บนเซิร์ฟเวอร์กลาง จะตรวจวิธีสำรอง (Git / USB ZIP)..."
  }

  # Mode 2 (Fallback): Git repository + git installed
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  if ((Test-Path (Join-Path $RepoRoot ".git")) -and $gitCmd) {
    Write-Info "ตรวจพบ Git — กำลังตรวจสอบอัปเดตจาก origin/main..."
    & git fetch origin
    if ($LASTEXITCODE -ne 0) { throw "git fetch ไม่สำเร็จ (เช็กเน็ตหรือสิทธิ์ GitHub)" }
    $behind = (& git rev-list --count HEAD..origin/main 2>$null)
    if ($behind -eq "0") {
      Write-Ok "โปรแกรมเป็นเวอร์ชันล่าสุดแล้ว!"
    } else {
      Write-Info "พบอัปเดตใหม่ $behind commit — กำลังอัปเดต (ไม่ทับ .env.agent และ data/)..."
      Invoke-StopAll
      & git pull --ff-only origin main
      if ($LASTEXITCODE -ne 0) { throw "git pull ไม่สำเร็จ (อาจมีการแก้ไฟล์ในเครื่อง)" }
      Push-Location $BridgeDir
      try { & npm ci --omit=dev } finally { Pop-Location }
      if (Test-Path (Join-Path $RepoRoot "web\kiosk\vite.config.ts")) {
        & npm ci
        & npm run build:kiosk
      }
      Write-Ok "อัปเดตผ่าน Git เสร็จสมบูรณ์!"
    }
    return
  }

  # Mode 3 (Fallback): Local USB ZIP or BOOTH_BUNDLE_URL
  $zipSource = $envMap["BOOTH_BUNDLE_URL"]
  if (-not $zipSource) {
    if ($NonInteractive) {
      Write-Err "โหมดอัตโนมัติ: ไม่มีไฟล์อัปเดตใหม่จากโดเมนหรือ BOOTH_BUNDLE_URL"
      exit 1
    }
    Write-Host ""
    Write-Host "  วาง URL หรือพาธไฟล์ photobooth-windows-booth.zip จาก USB (เว้นว่างเพื่อยกเลิก)" -ForegroundColor Yellow
    $zipSource = (Read-Host "  URL หรือ Path ไฟล์ .zip").Trim().Trim('"')
  }
  if (-not $zipSource) {
    Write-Info "ยกเลิกการอัปเดต"
    return
  }

  $tmpZip = Join-Path $env:TEMP ("pb-usb-" + [Guid]::NewGuid().ToString("N") + ".zip")
  $tmpExtract = Join-Path $env:TEMP ("pb-usb-extract-" + [Guid]::NewGuid().ToString("N"))
  $backupDir = Join-Path $RepoRoot "data\backup-prev"

  try {
    if ($zipSource -match "^https?://") {
      Invoke-WebRequest -Uri $zipSource -OutFile $tmpZip -UseBasicParsing -TimeoutSec 180
    } elseif (Test-Path $zipSource) {
      Copy-Item $zipSource $tmpZip -Force
    } else {
      throw "ไม่พบไฟล์: $zipSource"
    }

    Unblock-File -Path $tmpZip -ErrorAction SilentlyContinue
    Expand-Archive -Path $tmpZip -DestinationPath $tmpExtract -Force

    $srcRoot = $tmpExtract
    if (-not (Test-Path (Join-Path $srcRoot "src\bridge\index.mjs"))) {
      $nested = Get-ChildItem $tmpExtract -Directory | Select-Object -First 1
      if ($nested -and (Test-Path (Join-Path $nested.FullName "src\bridge\index.mjs"))) {
        $srcRoot = $nested.FullName
      } else {
        throw "ไฟล์ ZIP ไม่ใช่ชุดติดตั้ง Photo Booth Windows Bundle ที่ถูกต้อง"
      }
    }

    Invoke-StopAll
    Backup-CurrentRuntime $backupDir
    $excludeNames = @(".env.agent", "data", "logs", "bin")
    Get-ChildItem $srcRoot -Force | Where-Object { $excludeNames -notcontains $_.Name } | ForEach-Object {
      $dest = Join-Path $RepoRoot $_.Name
      if ($_.PSIsContainer) {
        if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
        Copy-Item $_.FullName $dest -Recurse -Force
      } else {
        Copy-Item $_.FullName $dest -Force
      }
    }
    Get-ChildItem $RepoRoot -Recurse -File -Include *.bat,*.ps1 -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
    if (-not (Test-BridgeStartupHealth -Port $port)) {
      Restore-RuntimeBackup $backupDir
      throw "เวอร์ชันใหม่ไม่สามารถสตาร์ตได้ ระบบได้ Rollback กลับเป็นเวอร์ชันเดิมแล้ว"
    }
    Write-Ok "อัปเดตจาก Bundle ZIP เรียบร้อยแล้ว!"
  } finally {
    Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
    Remove-Item $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-SetupCustomerCloudflare {
  Write-Section "ตั้งค่า Cloudflare Tunnel ของลูกค้าเอง (Zero-Trust Isolation)"
  Write-Host "  หลักความปลอดภัย: เครื่องตู้นี้จะผูกกับบัญชี Cloudflare Zero Trust ของลูกค้าเองเท่านั้น" -ForegroundColor Gray
  Write-Host "  โดยไม่มีการเก็บคีย์หรือสิทธิ์ใดๆ ที่เชื่อมกับบัญชี Cloudflare ของผู้ให้บริการ" -ForegroundColor Gray
  Write-Host ""

  # Check admin privileges (needed to register Windows Service)
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Warn "การติดตั้ง cloudflared เป็น Windows Service ต้องรันด้วยสิทธิ์ Administrator"
    Write-Info "กรุณาคลิกขวาที่ Setup-CustomerCloudflare.bat แล้วเลือก 'Run as administrator'"
    return
  }

  # 1. Ensure cloudflared is installed
  Refresh-ProcessPath
  $cfPath = Ensure-CloudflaredInstalled
  if (-not $cfPath) {
    throw "ติดตั้ง cloudflared ไม่สำเร็จ กรุณาดาวน์โหลดเองที่ https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/"
  }
  $cfCmd = Get-Command $cfPath -ErrorAction Stop

  # 2. Check existing cloudflared Windows service
  $existingSvc = Get-Service -Name "cloudflared" -ErrorAction SilentlyContinue
  if ($existingSvc) {
    Write-Info "พบ service 'cloudflared' ติดตั้งอยู่แล้ว (สถานะ: $($existingSvc.Status))"
    $act = (Read-Host "  พิมพ์ 'R' เพื่อเปลี่ยน Token ใหม่, 'U' เพื่อถอนการติดตั้ง, หรือ Enter เพื่อยกเลิก").Trim().ToUpper()
    if ($act -eq "U") {
      & $cfCmd.Source service uninstall
      Write-Ok "ถอนการติดตั้ง cloudflared service เรียบร้อยแล้ว"
      return
    } elseif ($act -eq "R") {
      & $cfCmd.Source service uninstall
    } else {
      Write-Info "คงการตั้งค่า cloudflared เดิมไว้"
      return
    }
  }

  Write-Host ""
  Write-Host "  วิธีเอา Tunnel Token จากบัญชี Cloudflare ของลูกค้าเอง:" -ForegroundColor White
  Write-Host "    1. ล็อกอิน Cloudflare Zero Trust (https://one.dash.cloudflare.com) ด้วยบัญชีของลูกค้า" -ForegroundColor Gray
  Write-Host "    2. ไปที่ Networks -> Tunnels -> Create a tunnel -> เลือก Cloudflared" -ForegroundColor Gray
  Write-Host "    3. คัดลอกค่า Token (สตริงยาวหลังคำว่า 'cloudflared.exe service install ...')" -ForegroundColor Gray
  Write-Host ""

  $token = (Read-Host "  วาง Customer Cloudflare Tunnel Token (เว้นว่างเพื่อยกเลิก)").Trim()
  if (-not $token) {
    Write-Info "ยกเลิกการตั้งค่า Cloudflare Tunnel"
    return
  }
  # Allow user to paste either raw token or full "cloudflared service install <token>" command
  if ($token -match "service\s+install\s+(\S+)") {
    $token = $Matches[1]
  }

  & $cfCmd.Source service install $token
  if ($LASTEXITCODE -ne 0) {
    throw "ติดตั้ง cloudflared service ไม่สำเร็จ (ตรวจสอบว่า Token ถูกต้อง)"
  }
  Start-Service -Name "cloudflared" -ErrorAction SilentlyContinue
  Write-Ok "ผูก Cloudflare Tunnel ของลูกค้าเป็น Windows Service สำเร็จแล้ว (รันอัตโนมัติทุกครั้งที่เปิดเครื่อง)!"
}

function Find-DigiCamControlExe {
  $candidates = @(
    "${env:ProgramFiles(x86)}\digiCamControl\CameraControl.exe",
    "$env:ProgramFiles\digiCamControl\CameraControl.exe"
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { return $c }
  }
  return $null
}

function Ensure-DigiCamControlWebserverConfigured([int]$Port = 5513) {
  $settingsDir = Join-Path $env:ProgramData "digiCamControl"
  $settingsPath = Join-Path $settingsDir "settings.xml"
  try {
    if (-not (Test-Path $settingsDir)) {
      New-Item -ItemType Directory -Path $settingsDir -Force | Out-Null
    }
    if (-not (Test-Path $settingsPath)) {
      $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
      $initialXml = @"
<?xml version="1.0" encoding="utf-8"?>
<Settings>
  <UseWebserver>true</UseWebserver>
  <WebserverPort>$Port</WebserverPort>
  <StartMinimized>true</StartMinimized>
</Settings>
"@
      [System.IO.File]::WriteAllText($settingsPath, ($initialXml -replace "`r?`n", "`r`n"), $utf8NoBom)
      Write-Ok "สร้างไฟล์ digiCamControl settings.xml (UseWebserver=true, Port=$Port, StartMinimized=true) เรียบร้อยแล้ว"
      return
    }
    [xml]$xml = Get-Content -Path $settingsPath -Raw -Encoding UTF8
    $changed = $false
    if ($xml.Settings) {
      foreach ($pair in @(
        @{ key = "UseWebserver"; val = "true" },
        @{ key = "WebserverPort"; val = [string]$Port },
        @{ key = "StartMinimized"; val = "true" }
      )) {
        $k = $pair.key
        $v = $pair.val
        $node = $xml.Settings.SelectSingleNode($k)
        if (-not $node) {
          $el = $xml.CreateElement($k)
          $el.InnerText = $v
          $xml.Settings.AppendChild($el) | Out-Null
          $changed = $true
        } elseif ($node.InnerText -ne $v) {
          $node.InnerText = $v
          $changed = $true
        }
      }
      if ($changed) {
        $xml.Save($settingsPath)
        Write-Ok "อัปเดต digiCamControl settings.xml (UseWebserver=true, Port=$Port, StartMinimized=true) เรียบร้อยแล้ว"
      }
    }
  } catch {
    Write-Warn "ไม่สามารถแก้ digiCamControl settings.xml อัตโนมัติได้: $($_.Exception.Message)"
  }
}

function Ensure-DigiCamControlInstalled {
  $existing = Find-DigiCamControlExe
  if ($existing) {
    Write-Ok "พบ digiCamControl: $existing"
    return $existing
  }

  Write-Info "ยังไม่พบ digiCamControl — กำลังติดตั้งอัตโนมัติ (รองรับกล้อง Nikon/Canon DSLR USB)..."
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget) {
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      & winget install --id dukus.digiCamControl -e --accept-source-agreements --accept-package-agreements
      Refresh-ProcessPath
      $found = Find-DigiCamControlExe
      if ($found) {
        Write-Ok "ติดตั้ง digiCamControl ผ่าน winget สำเร็จ: $found"
        return $found
      }
    } catch {} finally {
      $ErrorActionPreference = $prevEap
    }
  }

  # Direct official download fallback when winget is unavailable
  $tmpSetup = Join-Path $env:TEMP ("digiCamControl-setup-" + [Guid]::NewGuid().ToString("N") + ".exe")
  try {
    $directUrl = "https://sourceforge.net/projects/digicamcontrol/files/latest/download"
    Write-Info "กำลังดาวน์โหลดตัวติดตั้ง digiCamControl โดยตรง ($directUrl)..."
    Invoke-WebRequest -Uri $directUrl -OutFile $tmpSetup -UseBasicParsing -TimeoutSec 180 -UserAgent "Mozilla/5.0"
    Unblock-File -Path $tmpSetup -ErrorAction SilentlyContinue
    if ((Get-Item $tmpSetup -ErrorAction SilentlyContinue).Length -gt 5000000) {
      Start-Process -FilePath $tmpSetup -ArgumentList "/VERYSILENT", "/NORESTART", "/SUPPRESSMSGBOXES" -Wait -ErrorAction Stop
      Refresh-ProcessPath
      $found = Find-DigiCamControlExe
      if ($found) {
        Write-Ok "ติดตั้ง digiCamControl จากตัวติดตั้งตรงสำเร็จ: $found"
        return $found
      }
    }
  } catch {
    Write-Warn "ติดตั้ง digiCamControl อัตโนมัติไม่สำเร็จ (ข้ามได้หากใช้กล้อง Webcam/HDMI): $($_.Exception.Message)"
  } finally {
    Remove-Item $tmpSetup -Force -ErrorAction SilentlyContinue
  }
  return $null
}

function Find-PbCameraDaemonPaths {
  $candidates = @(
    (Join-Path $RepoRoot "native\camera-daemon\bin\pb-camera-daemon.exe"),
    (Join-Path $RepoRoot "bin\pb-camera-daemon.exe"),
    (Join-Path $RepoRoot "pb-camera-daemon.exe")
  )
  $exe = $null
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { $exe = $c; break }
  }
  $srcDir = Join-Path $RepoRoot "native\camera-daemon"
  $buildPs1 = Join-Path $srcDir "build.ps1"
  $dccDir = $null
  foreach ($d in @(
    "${env:ProgramFiles(x86)}\digiCamControl",
    "$env:ProgramFiles\digiCamControl"
  )) {
    if ($d -and (Test-Path (Join-Path $d "CameraControl.Devices.dll"))) {
      $dccDir = $d
      break
    }
  }
  return @{
    Exe = $exe
    SrcDir = $srcDir
    BuildScript = $buildPs1
    DccDir = $dccDir
  }
}

function Ensure-PbCameraDaemonBuilt {
  $paths = Find-PbCameraDaemonPaths
  if ($paths.Exe -and (Test-Path $paths.Exe)) { return $paths.Exe }
  if (-not (Test-Path $paths.BuildScript)) { return $null }
  try {
    Write-Info "กำลังคอมไพล์ pb-camera-daemon.exe จาก native/camera-daemon (csc x86)..."
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $paths.BuildScript | Out-Host
    $built = Join-Path $paths.SrcDir "bin\pb-camera-daemon.exe"
    if (Test-Path $built) { return $built }
  } catch {
    Write-Warn "คอมไพล์ pb-camera-daemon ไม่สำเร็จ: $($_.Exception.Message)"
  }
  return $null
}

function Stop-DigiCamControlGui {
  $procs = Get-Process -Name "CameraControl" -ErrorAction SilentlyContinue
  if (-not $procs) { return }
  Write-Info "กำลังปิด CameraControl.exe เพื่อปลดล็อก USB ให้ pb-camera-daemon..."
  foreach ($p in $procs) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Milliseconds 800
}

function Stop-PbCameraDaemon {
  $procs = Get-Process -Name "pb-camera-daemon" -ErrorAction SilentlyContinue
  if (-not $procs) { return }
  Write-Info "กำลังหยุด pb-camera-daemon เพื่อคืน USB ให้ digiCamControl fallback..."
  foreach ($p in $procs) {
    try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Milliseconds 600
}

function Test-PbCameraDaemonHealth([string]$HeadlessUrl, [int]$TimeoutSec = 2) {
  try {
    $chk = Invoke-WebRequest -Uri "$HeadlessUrl/health" -UseBasicParsing -TimeoutSec $TimeoutSec
    if ($chk.StatusCode -eq 200 -and $chk.Content -match "pb-camera-daemon") {
      return $true
    }
  } catch {}
  return $false
}

function Ensure-PbCameraDaemonRunning($envMap) {
  $provider = if ($envMap["DSLR_PROVIDER"]) { $envMap["DSLR_PROVIDER"].Trim().ToLower() } else { "auto" }
  if ($provider -eq "digicamcontrol" -or $provider -eq "digicam" -or $provider -eq "dcc") {
    return $false
  }

  $paths = Find-PbCameraDaemonPaths
  if (-not $paths.DccDir) {
    Write-Info "ยังไม่พบ CameraControl.Devices.dll — ข้าม headless daemon"
    return $false
  }

  $exe = $paths.Exe
  if (-not $exe) { $exe = Ensure-PbCameraDaemonBuilt }
  if (-not $exe -or -not (Test-Path $exe)) {
    Write-Info "ไม่พบ pb-camera-daemon.exe — จะใช้ digiCamControl GUI แทน"
    return $false
  }

  $headlessUrl = if ($envMap["DSLR_HEADLESS_URL"]) { $envMap["DSLR_HEADLESS_URL"].Trim().TrimEnd("/") } else { "http://127.0.0.1:5514" }
  if (Test-PbCameraDaemonHealth $headlessUrl 2) {
    Write-Ok "pb-camera-daemon พร้อมแล้ว ($headlessUrl)"
    return $true
  }

  # Free USB only when we are about to start the daemon; on failure we stop daemon so digiCam can reclaim USB.
  Stop-DigiCamControlGui

  Write-Info "กำลังเปิด pb-camera-daemon แบบ Hidden ($headlessUrl)..."
  $argList = @(
    "--listen", "$headlessUrl/",
    "--dcc-dir", $paths.DccDir
  )
  try {
    Start-Process -FilePath $exe -ArgumentList $argList -WindowStyle Hidden -ErrorAction Stop | Out-Null
  } catch {
    Write-Warn "สตาร์ต pb-camera-daemon ไม่สำเร็จ: $($_.Exception.Message)"
    return $false
  }

  # Nikon/Canon USB enumerate can take several seconds after CameraControl.exe exits.
  $deadline = (Get-Date).AddSeconds(12)
  while ((Get-Date) -lt $deadline) {
    if (Test-PbCameraDaemonHealth $headlessUrl 2) {
      Write-Ok "pb-camera-daemon พร้อมทำงานแล้ว ($headlessUrl -> HTTP 200)"
      return $true
    }
    Start-Sleep -Milliseconds 700
  }

  Write-Warn "pb-camera-daemon ไม่ตอบ /health ภายใน 12s — หยุด daemon และ fallback digiCamControl"
  Stop-PbCameraDaemon
  return $false
}

function Ensure-DigiCamControlRunning($envMap) {
  # Prefer headless pb-camera-daemon when available (stops CameraControl.exe to free USB).
  try {
    if (Ensure-PbCameraDaemonRunning $envMap) {
      return $true
    }
  } catch {
    Write-Warn "pb-camera-daemon setup warning: $($_.Exception.Message)"
  }

  $provider = if ($envMap["DSLR_PROVIDER"]) { $envMap["DSLR_PROVIDER"].Trim().ToLower() } else { "auto" }
  if ($provider -eq "headless" -or $provider -eq "pb-camera-daemon" -or $provider -eq "daemon") {
    Write-Warn "DSLR_PROVIDER=headless แต่ pb-camera-daemon ยังไม่พร้อม — จะไม่เปิด CameraControl.exe อัตโนมัติ"
    return $false
  }

  $dccExe = Find-DigiCamControlExe
  if (-not $dccExe) { return $false }
  $dslrUrl = if ($envMap["DSLR_API_URL"]) { $envMap["DSLR_API_URL"].Trim().TrimEnd("/") } else { "http://127.0.0.1:5513" }
  $dccPort = 5513
  try {
    $uri = [Uri]$dslrUrl
    if ($uri.Port -gt 0) { $dccPort = $uri.Port }
  } catch {}
  Ensure-DigiCamControlWebserverConfigured -Port $dccPort
  $existing = Get-Process -Name "CameraControl" -ErrorAction SilentlyContinue
  if (-not $existing) {
    Write-Info "พบ digiCamControl บนเครื่อง — กำลังเปิดแบบย่อหน้าต่าง (/minimized) เพื่อรองรับ Nikon/Canon USB..."
    Start-Process -FilePath $dccExe -ArgumentList "/minimized" -WindowStyle Minimized -ErrorAction SilentlyContinue | Out-Null
    Start-Sleep -Milliseconds 2000
  }
  try {
    $chk = Invoke-WebRequest -Uri "$dslrUrl/?slc=list&param1=cameras" -UseBasicParsing -TimeoutSec 3
    if ($chk.StatusCode -eq 200) {
      Write-Ok "digiCamControl Webserver พร้อมทำงานแล้ว ($dslrUrl -> HTTP 200)"
      return $true
    }
  } catch {
    Write-Info "digiCamControl กำลังเริ่มทำงาน (ตรวจสอบ $dslrUrl อีกครั้งหลังโปรแกรมเปิดเต็มที่)"
  }
  return $false
}

function Ensure-WindowsKioskStabilityTuning {
  Write-Section "Windows Power & USB Stability Tuning (prevent DSLR / printer sleep)"
  if (-not (Test-IsAdministrator)) {
    Write-Warn "Skipping Power Plan / USB Selective Suspend tuning (requires Administrator)"
    return
  }
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    # Activate High Performance power plan if available
    & powercfg.exe /setactive 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c 2>$null | Out-Null
    # Disable Sleep, Hibernate, Disk spin-down, and Monitor timeout on AC power
    & powercfg.exe /change standby-timeout-ac 0 2>$null | Out-Null
    & powercfg.exe /change hibernate-timeout-ac 0 2>$null | Out-Null
    & powercfg.exe /change disk-timeout-ac 0 2>$null | Out-Null
    & powercfg.exe /change monitor-timeout-ac 0 2>$null | Out-Null
    & powercfg.exe /h off 2>$null | Out-Null
    # Disable USB Selective Suspend on both AC and DC so DSLR USB PTP & thermal printers never disconnect
    # Subgroup 2a737441-1930-4402-8d77-b2bebba308a3 (USB settings), Setting 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 (USB selective suspend), Value 0 (Disabled)
    & powercfg.exe /setacvalueindex SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 0 2>$null | Out-Null
    & powercfg.exe /setdcvalueindex SCHEME_CURRENT 2a737441-1930-4402-8d77-b2bebba308a3 48e6b7a6-50f5-4782-a5d4-53bb8f07e226 0 2>$null | Out-Null
    & powercfg.exe /setactive SCHEME_CURRENT 2>$null | Out-Null
    Write-Ok "Configured High Performance power plan, disabled Sleep/Hibernate/Disk spin-down, and disabled USB Selective Suspend"
  } catch {
    Write-Warn "Power Plan / USB tuning warning: $($_.Exception.Message)"
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Invoke-CleanupConflicts {
  param([switch]$Approve)
  Write-Section "Whitelisted Camera Conflict Cleanup"

  # Strict allowlist ONLY — NEVER close unrelated Windows/system/user processes!
  $allowedProcessNames = @(
    "LumaBooth",
    "dslrBooth",
    "EOSUtility",
    "EOSUtility2",
    "EOSUtility3",
    "CaptureOne",
    "Lightroom",
    "ms-teams",
    "Teams"
  )
  $allowedLower = @{}
  foreach ($n in $allowedProcessNames) { $allowedLower[$n.ToLower()] = $n }

  $envMap = Parse-EnvFile $EnvFile
  $dataDir = Resolve-BridgeDataDir -EnvMap $envMap
  $backupFile = Join-Path $dataDir "startup-backup.json"

  # 1. Scan running processes against strict allowlist
  $foundProcs = New-Object System.Collections.Generic.List[object]
  foreach ($p in (Get-Process -ErrorAction SilentlyContinue)) {
    $pName = [string]$p.ProcessName
    if ($pName -and $allowedLower.ContainsKey($pName.ToLower())) {
      $foundProcs.Add([pscustomobject]@{ Name = $pName; Id = [int]$p.Id; Proc = $p })
    }
  }

  # 2. Scan HKCU/HKLM Run keys for whitelisted startup entries ONLY
  $startupKeys = @(
    @{ Hive = "HKCU"; Path = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" },
    @{ Hive = "HKLM"; Path = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Run" },
    @{ Hive = "HKLM"; Path = "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run" }
  )
  $foundStartup = New-Object System.Collections.Generic.List[object]
  $startupRegex = "(?i)\b(LumaBooth|dslrBooth|EOSUtility|EOS Utility|CaptureOne|Lightroom|ms-teams|Teams)\b"
  foreach ($sk in $startupKeys) {
    if (-not (Test-Path $sk.Path)) { continue }
    try {
      $props = Get-ItemProperty -Path $sk.Path -ErrorAction SilentlyContinue
      if ($props) {
        foreach ($prop in $props.PSObject.Properties) {
          if ($prop.Name -in @("PSPath", "PSParentPath", "PSChildName", "PSDrive", "PSProvider")) { continue }
          $valStr = [string]$prop.Value
          if (($prop.Name -match $startupRegex) -or ($valStr -match $startupRegex)) {
            $matchedApp = if ($Matches[1]) { [string]$Matches[1] } else { [string]$prop.Name }
            $foundStartup.Add([pscustomobject]@{
              hive      = $sk.Hive
              keyPath   = $sk.Path
              valueName = [string]$prop.Name
              valueData = $valStr
              appName   = $matchedApp
            })
          }
        }
      }
    } catch {}
  }

  if ($foundProcs.Count -eq 0 -and $foundStartup.Count -eq 0) {
    Write-Ok "No conflicting camera apps running or in Startup (LumaBooth/dslrBooth/EOSUtility/Lightroom/CaptureOne/Teams)"
    $resClean = @{
      ok      = $true
      summary = "No conflicting camera apps detected"
      details = @{ closedProcesses = @(); disabledStartup = @(); backupFile = $backupFile }
    } | ConvertTo-Json -Depth 5 -Compress
    Write-BootstrapLine "__PB_CMD_RESULT__:$resClean"
    return $true
  }

  $procSummary = ($foundProcs | ForEach-Object { "$($_.Name) PID $($_.Id)" }) -join ", "
  $startupSummary = ($foundStartup | ForEach-Object { "$($_.hive)\$($_.valueName)" }) -join ", "
  if ($procSummary) { Write-Warn "Conflicting camera app(s) running: $procSummary" }
  if ($startupSummary) { Write-Warn "Conflicting auto-start entries found: $startupSummary" }

  $shouldProceed = [bool]($Approve -or $AutoApprove)
  if (-not $shouldProceed) {
    if ($NonInteractive) {
      Write-Info "Skipping conflict cleanup in NonInteractive mode (requires -AutoApprove)"
      return $false
    }
    $label = if ($procSummary) { $procSummary } else { $startupSummary }
    $ans = (Read-Host "  Found conflicting apps ($label). Close them and disable their auto-start so Photo Booth has full camera access? [Y/n]").Trim().ToLower()
    $shouldProceed = ($ans -ne "n")
  }

  if (-not $shouldProceed) {
    Write-Info "User skipped conflict cleanup - leaving apps running"
    $resSkip = @{
      ok      = $true
      summary = "Conflict cleanup skipped by user"
      details = @{ skipped = $true; detectedProcesses = $procSummary }
    } | ConvertTo-Json -Depth 5 -Compress
    Write-BootstrapLine "__PB_CMD_RESULT__:$resSkip"
    return $false
  }

  # 3. Gracefully close, then Stop-Process -Force ONLY allowlisted PIDs
  $closedList = New-Object System.Collections.Generic.List[string]
  foreach ($item in $foundProcs) {
    if (-not $allowedLower.ContainsKey($item.Name.ToLower())) { continue }
    try {
      try { $item.Proc.CloseMainWindow() | Out-Null } catch {}
    } catch {}
  }
  if ($foundProcs.Count -gt 0) { Start-Sleep -Milliseconds 1500 }
  foreach ($item in $foundProcs) {
    if (-not $allowedLower.ContainsKey($item.Name.ToLower())) { continue }
    try {
      $still = Get-Process -Id $item.Id -ErrorAction SilentlyContinue
      if ($still -and $allowedLower.ContainsKey($still.ProcessName.ToLower())) {
        Stop-Process -Id $item.Id -Force -ErrorAction SilentlyContinue
      }
      $closedList.Add("$($item.Name) (PID $($item.Id))")
      Write-Ok "Closed $($item.Name) (PID $($item.Id))"
    } catch {
      Write-Warn "Failed to close $($item.Name) (PID $($item.Id)): $($_.Exception.Message)"
    }
  }

  # 4. Back up whitelisted startup entries to data/bridge/startup-backup.json BEFORE removing
  $disabledList = New-Object System.Collections.Generic.List[string]
  if ($foundStartup.Count -gt 0) {
    try {
      if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
      $existingEntries = New-Object System.Collections.Generic.List[object]
      if (Test-Path $backupFile) {
        try {
          $prevJson = Get-Content -Path $backupFile -Raw -Encoding UTF8 | ConvertFrom-Json
          if ($prevJson -and $prevJson.entries) {
            foreach ($e in @($prevJson.entries)) { $existingEntries.Add($e) }
          }
        } catch {}
      }
      $nowTs = (Get-Date).ToUniversalTime().ToString("o")
      foreach ($s in $foundStartup) {
        $existingEntries.Add([pscustomobject]@{
          hive       = $s.hive
          keyPath    = $s.keyPath
          valueName  = $s.valueName
          valueData  = $s.valueData
          appName    = $s.appName
          backedUpAt = $nowTs
        })
      }
      $backupObj = [pscustomobject]@{
        updatedAt = $nowTs
        entries   = @($existingEntries)
      }
      Write-Utf8NoBom $backupFile ($backupObj | ConvertTo-Json -Depth 6)
      Write-Ok "Backed up startup entries to $backupFile (100% reversible)"

      foreach ($s in $foundStartup) {
        try {
          Remove-ItemProperty -Path $s.keyPath -Name $s.valueName -ErrorAction Stop
          $disabledList.Add("$($s.hive)\$($s.valueName)")
          Write-Ok "Disabled auto-start entry $($s.valueName) ($($s.hive))"
        } catch {
          Write-Warn "Could not remove startup $($s.hive)\$($s.valueName) (HKLM requires Admin): $($_.Exception.Message)"
        }
      }
    } catch {
      Write-Warn "Startup backup failed - aborting startup removal for safety: $($_.Exception.Message)"
    }
  }

  # 5. Re-check digiCamControl (127.0.0.1:5513) to verify camera access is healthy
  $dslrUrl = if ($envMap["DSLR_API_URL"]) { $envMap["DSLR_API_URL"].Trim().TrimEnd("/") } else { "http://127.0.0.1:5513" }
  $dccOk = $false
  $dccCameras = @()
  try {
    $r = Invoke-WebRequest -Uri "$dslrUrl/?slc=list&param1=cameras" -UseBasicParsing -TimeoutSec 4
    if ($r.StatusCode -eq 200) {
      $dccOk = $true
      $dccCameras = @(($r.Content -split "`r?`n") | ForEach-Object { $_.Trim() } | Where-Object { $_ -and $_ -ne "-" })
    }
  } catch {
    $dccOk = Ensure-DigiCamControlRunning $envMap
  }

  $sumText = "Closed $($closedList.Count) conflict process(es), disabled $($disabledList.Count) startup entry(ies)" + $(if ($dccOk) { " (digiCamControl 5513 ready)" } else { "" })
  Write-Ok $sumText
  $resPayload = @{
    ok      = $true
    summary = $sumText
    details = @{
      closedProcesses = @($closedList)
      disabledStartup = @($disabledList)
      backupFile      = $backupFile
      dccReachable    = $dccOk
      dccCameras      = @($dccCameras)
    }
  } | ConvertTo-Json -Depth 6 -Compress
  Write-BootstrapLine "__PB_CMD_RESULT__:$resPayload"
  return $true
}

function Invoke-RepairSsh {
  Write-Section "Auto-Repair OpenSSH Server (Port 22) & PhotoBooth-RemoteSSH"
  $isAdmin = Test-IsAdministrator
  $ok = $false
  $errText = ""
  $delegatedInfo = $null

  if ($isAdmin) {
    try {
      $healResult = Invoke-OpenSshHeal -AutoApprove:$true -AllowManagedFallback:$true -RepoRootHint $RepoRoot -Source "RepairSsh"
      $ok = [bool]($healResult -and $healResult.ok -and $healResult.port22)
      if (-not $ok -and $healResult -and $healResult.diagnosticError) {
        $errText = [string]$healResult.diagnosticError
      }
    } catch {
      $errText = $_.Exception.Message
      Write-Warn "Ensure-WindowsOpenSsh warning: $errText"
    }
    # Restart PhotoBooth-RemoteSSH task if registered so Cloudflare tunnel reconnects to healthy port 22
    try {
      $task = Get-ScheduledTask -TaskName "PhotoBooth-RemoteSSH" -ErrorAction SilentlyContinue
      if ($task) {
        Start-ScheduledTask -TaskName "PhotoBooth-RemoteSSH" -ErrorAction SilentlyContinue
      }
    } catch {}
  } else {
    # Booth Bridge often runs as a standard (non-elevated) user, while PhotoBooth-RemoteSSH runs as NT AUTHORITY\SYSTEM.
    # Delegate repair to the SYSTEM watchdog via data\bridge\repair-ssh.trigger and wait up to 20s for repair-ssh-result.json.
    $envMap = Parse-EnvFile $EnvFile
    $dataDir = Resolve-BridgeDataDir -EnvMap $envMap
    if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
    $triggerFile = Join-Path $dataDir "repair-ssh.trigger"
    $resultFile = Join-Path $dataDir "repair-ssh-result.json"
    Remove-Item -Path $resultFile -Force -ErrorAction SilentlyContinue
    Write-Utf8NoBom $triggerFile ((Get-Date).ToUniversalTime().ToString("o"))
    Write-Info "Running without Administrator - delegated OpenSSH repair to PhotoBooth-RemoteSSH (SYSTEM) via $triggerFile"

    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
      if (Test-Path $resultFile) {
        try {
          $delegatedInfo = Get-Content -Path $resultFile -Raw -Encoding UTF8 | ConvertFrom-Json
          break
        } catch {}
      }
      Start-Sleep -Milliseconds 600
    }
    if (-not $delegatedInfo) {
      $errText = "Booth Bridge has no Administrator rights and PhotoBooth-RemoteSSH did not process trigger within 20s (run Setup-OneClick.bat as Administrator once on booth PC)"
    } elseif ($delegatedInfo.ok) {
      $ok = $true
    } elseif (-not $delegatedInfo.isAdmin) {
      $errText = "PhotoBooth-RemoteSSH is running without Administrator privileges - run Setup-OneClick.bat as Administrator once on booth PC to enable SYSTEM + Port 22"
    } elseif ($delegatedInfo.error) {
      $errText = [string]$delegatedInfo.error
    }
  }

  $finalState = Get-OpenSshInstallationState
  $port22 = Test-LocalSshPort22
  $healSnap = Read-LastSshdHealReport -RepoRootHint $RepoRoot
  $fallbackOk = [bool]($healSnap -and $healSnap.sshdMode -eq "managed_fallback" -and $port22)
  $repaired = [bool](($finalState.ServiceStatus -eq "Running" -and $port22) -or $fallbackOk)
  $diagDetail = $script:LastSshdDiagnosticError
  if (-not $diagDetail -and $healSnap -and $healSnap.diagnosticError) {
    $diagDetail = [string]$healSnap.diagnosticError
  }
  if (-not $repaired -and -not $diagDetail) {
    $diagObj = Get-SshdFailureDiagnostics -SshdExe $finalState.ServiceBinPath -IncludeProbe
    if ($diagObj -and $diagObj.Summary) { $diagDetail = $diagObj.Summary }
  }
  $combinedErr = @($errText, $diagDetail) | Where-Object { $_ } | Select-Object -Unique
  $errSuffix = if ($combinedErr.Count -gt 0) { " | " + ($combinedErr -join " | ") } else { "" }
  $modeLabel = if ($fallbackOk) { "managed_fallback" } elseif ($finalState.ServiceStatus -eq "Running") { "service" } else { "failed" }
  $sumText = if ($repaired -and $fallbackOk) {
    "OpenSSH WARN managed_fallback: loopback sshd -D on 127.0.0.1:22 (Windows service still broken)$errSuffix"
  } elseif ($repaired) {
    "OpenSSH repaired: sshd Running + Port 22 LISTENING ($($finalState.ServiceBinPath))"
  } else {
    "OpenSSH not ready (Status=$($finalState.ServiceStatus), Port22=$port22$errSuffix)"
  }
  if ($sumText.Length -gt 380) { $sumText = $sumText.Substring(0, 380) }
  if ($repaired -and -not $fallbackOk) { Write-Ok $sumText } else { Write-Warn $sumText }

  $scmIds = @()
  if ($healSnap -and $healSnap.scmEvents) {
    foreach ($ev in @($healSnap.scmEvents)) {
      if ($ev.id) { $scmIds += [int]$ev.id }
    }
  }
  $probeErr = $null
  if ($healSnap -and $healSnap.foregroundProbe) {
    $probeErr = [string]$healSnap.foregroundProbe.stderr
    if (-not $probeErr) { $probeErr = [string]$healSnap.foregroundProbe.stdout }
  }

  $resPayload = @{
    ok      = $repaired
    summary = $sumText
    details = @{
      isAdmin         = $isAdmin
      delegated       = [bool](-not $isAdmin)
      serviceStatus   = $finalState.ServiceStatus
      serviceBinPath  = $finalState.ServiceBinPath
      port22Listening = $port22
      hasDuplicate    = $finalState.HasDuplicate
      diagnosticError = $diagDetail
      sshdMode        = $modeLabel
      scmEventIds     = $scmIds
      foregroundProbe = $probeErr
      fallbackRunning = $fallbackOk
    }
  } | ConvertTo-Json -Depth 6 -Compress
  Write-BootstrapLine "__PB_CMD_RESULT__:$resPayload"
  if (-not $repaired) { $global:LASTEXITCODE = 1 }
  return $repaired
}

function Invoke-RestartKiosk {
  Write-Section "Restarting Booth Bridge & Kiosk (preserving PhotoBooth-RemoteSSH 24/7)"
  Invoke-StopAll
  Start-Sleep -Seconds 2
  $startBat = Join-Path $RepoRoot "Start-PhotoBooth.bat"
  $selfScript = Join-Path $RepoRoot "scripts\windows-bootstrap.ps1"
  if (Test-Path $startBat) {
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$startBat`"" -WorkingDirectory $RepoRoot -WindowStyle Minimized | Out-Null
  } else {
    Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$selfScript`"", "-Action", "Start" -WorkingDirectory $RepoRoot -WindowStyle Minimized | Out-Null
  }
  $resPayload = @{
    ok      = $true
    summary = "Restarted Booth Bridge and Kiosk (PhotoBooth-RemoteSSH 24/7 preserved)"
    details = @{ preservedRemoteSsh = $true }
  } | ConvertTo-Json -Depth 4 -Compress
  Write-BootstrapLine "__PB_CMD_RESULT__:$resPayload"
  return $true
}

function Invoke-ProvisionAll {
  Write-Section "Photo Booth Studio - One-Click ProvisionAll (Idempotent)"

  # Self-elevate once via UAC if invoked directly (e.g. double-clicking Setup-OneClick.bat) without Administrator rights
  if (-not (Test-IsAdministrator) -and -not $NonInteractive) {
    Write-Info "Requesting Administrator privileges (UAC) for OpenSSH, Firewall 22, digiCamControl, Remote SSH, and Power/USB tuning..."
    $uacHandoff = $null
    try {
      $selfScript = Join-Path $RepoRoot "scripts\windows-bootstrap.ps1"
      $uacArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$selfScript`"", "-Action", "ProvisionAll", "-AutoInstall", "-AutoApprove")
      if ($env:PB_BOOTH_ID -or $env:PB_BOOTH_TOKEN -or $env:PB_CENTRAL_URL -or $env:PB_INSTALL_DIR) {
        $uacHandoff = Join-Path $env:TEMP ("pb-uac-handoff-" + [Guid]::NewGuid().ToString("N") + ".json")
        $payload = @{
          PB_BOOTH_ID    = [string]$env:PB_BOOTH_ID
          PB_BOOTH_TOKEN = [string]$env:PB_BOOTH_TOKEN
          PB_INSTALL_DIR = [string]$env:PB_INSTALL_DIR
          PB_CENTRAL_URL = [string]$env:PB_CENTRAL_URL
        } | ConvertTo-Json -Compress
        Write-Utf8NoBom $uacHandoff $payload
        $uacArgs += @("-HandoffFile", "`"$uacHandoff`"")
      }
      $p = Start-Process -FilePath "powershell.exe" `
        -ArgumentList $uacArgs `
        -WorkingDirectory $RepoRoot `
        -Verb RunAs `
        -Wait `
        -PassThru
      if ($p -and $p.ExitCode -eq 0) {
        return
      }
      if ($p -and $p.ExitCode -ne 0) {
        Write-Warn "Elevated ProvisionAll exited with code $($p.ExitCode) (sshd/tunnel Doctor FAIL)"
        exit $p.ExitCode
      }
      Write-Warn "Elevated run did not return an exit code - continuing with current privileges"
    } catch {
      Write-Warn "UAC elevation declined ($($_.Exception.Message)) - FAIL: OpenSSH/Firewall/RemoteSSH require Administrator. Re-run Setup-OneClick.bat and accept UAC."
      exit 1
    } finally {
      if ($uacHandoff -and (Test-Path $uacHandoff)) {
        Remove-Item $uacHandoff -Force -ErrorAction SilentlyContinue
      }
    }
  }

  $script:AutoInstall = $true
  $AutoInstall = $true
  $script:AutoApprove = $true
  $AutoApprove = $true
  $provisionFailed = $false

  # Step 1: Core Runtime (Node.js 22 LTS + Bridge deps + .env.agent idempotent preservation)
  Ensure-Node22 | Out-Null
  try {
    Ensure-BridgeAndKioskReady
  } catch {
    Write-Warn "Bridge/Kiosk bundle check warning: $($_.Exception.Message)"
  }
  $envMap = Parse-EnvFile $EnvFile
  if ((-not (Test-Path $EnvFile)) -or (-not $envMap["BOOTH_ID"]) -or (-not $envMap["BOOTH_TOKEN"])) {
    if ($env:PB_BOOTH_ID -and $env:PB_BOOTH_TOKEN) {
      $cUrl = if ($env:PB_CENTRAL_URL) { $env:PB_CENTRAL_URL.Trim().TrimEnd("/") } else { $DefaultCentralUrl }
      $envContent = @"
# Generated by Photo Booth One-Click ProvisionAll
CENTRAL_API_URL=$cUrl
BOOTH_ID=$($env:PB_BOOTH_ID.Trim())
BOOTH_TOKEN=$($env:PB_BOOTH_TOKEN.Trim())
LOCAL_PORT=8181
BRIDGE_DATA_DIR=./data/bridge
PRINTER_NAME=
PRINT_DRY_RUN=false
DSLR_API_URL=http://127.0.0.1:5513
DSLR_CAPTURE_DIR=
DSLR_CAPTURE_CMD=
BROWSER_PATH=
KIOSK_SCALE_FACTOR=
BOOTH_BUNDLE_URL=
"@
      Write-Utf8NoBom $EnvFile $envContent
      Write-Ok "Created .env.agent from environment handoff (UTF-8 without BOM)"
      $envMap = Parse-EnvFile $EnvFile
    } elseif (-not $NonInteractive) {
      Run-EnvWizard
      $envMap = Parse-EnvFile $EnvFile
    }
  } else {
    Write-Ok "Existing .env.agent is valid (BOOTH_ID=$($envMap['BOOTH_ID'])) - preserved"
  }

  # Step 2: OpenSSH Server (sshd) + Firewall 22 + Support SSH Public Keys + Active TCP 22 verification
  $sshOk = $false
  try {
    $sshOk = [bool](Ensure-WindowsOpenSsh)
  } catch {
    Write-Warn "OpenSSH Server setup warning: $($_.Exception.Message)"
  }
  if (-not $sshOk) { $provisionFailed = $true }

  # Step 3: digiCamControl Auto-Install + settings.xml (5513 + StartMinimized) + launch & verify HTTP 200
  try {
    Ensure-DigiCamControlInstalled | Out-Null
    Ensure-DigiCamControlRunning $envMap | Out-Null
  } catch {
    Write-Warn "digiCamControl setup warning: $($_.Exception.Message)"
  }

  # Step 4: Independent 24/7 Remote SSH Tunnel Watchdog (cloudflared + PhotoBooth-RemoteSSH task)
  try {
    Invoke-InstallRemoteSsh
  } catch {
    Write-Warn "PhotoBooth-RemoteSSH setup warning: $($_.Exception.Message)"
    $provisionFailed = $true
  }

  # Step 5: Windows Power Plan / USB Selective Suspend Stability Tuning + Kiosk Auto-Start
  Ensure-WindowsKioskStabilityTuning
  try {
    Invoke-InstallAutoStart -ForceEnable -SkipRemoteSsh
  } catch {
    Write-Warn "Kiosk Auto-Start setup warning: $($_.Exception.Message)"
  }

  # Step 5b: Whitelisted camera-conflict cleanup (AutoApprove during ProvisionAll)
  try {
    Invoke-CleanupConflicts -Approve:$true | Out-Null
  } catch {
    Write-Warn "Camera conflict cleanup warning: $($_.Exception.Message)"
  }

  # Step 6: Full-System Hardware & Readiness Audit (Scorecard + JSON report to Central)
  $doctorFail = 0
  try {
    $doctorReport = Invoke-Doctor -Source "provision_all"
    if ($doctorReport -and $doctorReport.summary) {
      $doctorFail = [int]$doctorReport.summary.fail
    }
  } catch {
    Write-Warn "Doctor audit warning: $($_.Exception.Message)"
  }

  # Hard-fail ProvisionAll when sshd service is not healthy (managed_fallback ≠ success)
  $sshStatePath = Join-Path $RepoRoot "data\bridge\remote-ssh-state.json"
  $tunnelOk = $false
  if (Test-Path $sshStatePath) {
    try {
      $st = Get-Content $sshStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
      $tunnelOk = [bool]($st.running -and $st.hostname)
    } catch {}
  }
  $sshHealth = Test-OpenSshServiceHealthy -RepoRootHint $RepoRoot
  $outcome = Get-OpenSshProvisionOutcome -Health $sshHealth -DoctorFail $doctorFail -TunnelOk $tunnelOk
  if (-not $outcome.ok) {
    $provisionFailed = $true
  }
  if ($provisionFailed -or -not $outcome.ok) {
    Write-Warn $outcome.message
    exit 1
  }
  Write-Ok $outcome.message
}

function Ensure-CloudflareTunnelService($envMap) {
  if ($envMap["CF_TUNNEL_AUTO"] -eq "false") { return }
  $svc = Get-Service -Name "cloudflared" -ErrorAction SilentlyContinue
  if ($svc) {
    if ($svc.Status -ne "Running") {
      try {
        Write-Info "พบ Windows Service 'cloudflared' หยุดอยู่ — กำลังสตาร์ตอัตโนมัติ..."
        Start-Service -Name "cloudflared" -ErrorAction Stop
        Write-Ok "สตาร์ต Cloudflare Tunnel Service สำเร็จแล้ว"
      } catch {
        Write-Warn "ไม่สามารถสตาร์ต service 'cloudflared' ได้ (อาจต้องใช้สิทธิ์ Administrator หรือให้ Bridge รัน Tunnel แทน)"
      }
    } else {
      Write-Ok "Cloudflare Tunnel Service กำลังทำงานอยู่แล้ว"
    }
    return
  }
  $cfPath = Ensure-CloudflaredInstalled
  if ($cfPath) {
    Write-Info "พบ cloudflared บนเครื่อง ($cfPath) — Booth Bridge จะเปิด Cloudflare Tunnel และแชร์ลิงก์ขึ้น Dashboard อัตโนมัติ"
  }
}

function Test-KioskBrowserRunning {
  param(
    [System.Diagnostics.Process]$PrimaryProc,
    [string]$ProfileFragment = "kiosk-browser-profile"
  )
  try {
    if ($PrimaryProc -and -not $PrimaryProc.HasExited) {
      return $true
    }
  } catch {}
  # Chrome/Edge frequently hand off the Kiosk window to another browser process using the same
  # --user-data-dir profile and let the initial launcher PID exit immediately; track ALL matching processes!
  $procs = $null
  try {
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe' OR Name = 'brave.exe'" -ErrorAction Stop
  } catch {
    try {
      $procs = Get-WmiObject Win32_Process -Filter "Name = 'chrome.exe' OR Name = 'msedge.exe' OR Name = 'brave.exe'" -ErrorAction SilentlyContinue
    } catch {}
  }
  if ($procs) {
    foreach ($p in $procs) {
      if ($p.CommandLine -and $p.CommandLine -like "*$ProfileFragment*") {
        return $true
      }
    }
  }
  return $false
}

function Invoke-StartKiosk {
  Write-Section "เริ่มระบบ Photo Booth Studio (Windows Kiosk)"

  # Unblock scripts in case extracted from downloaded ZIP
  Get-ChildItem $RepoRoot -File -Include *.bat -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
  Get-ChildItem $PSScriptRoot -File -Include *.ps1 -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue
  Get-ChildItem (Join-Path $RepoRoot "scripts") -File -Include *.ps1 -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue

  if (-not (Ensure-Node22)) { exit 1 }

  if (-not (Test-Path $EnvFile)) {
    Run-EnvWizard
  }

  Ensure-BridgeAndKioskReady

  $envMap = Parse-EnvFile $EnvFile
  $dataDir = Resolve-BridgeDataDir $envMap
  if (Test-OtaLockPresent $dataDir) {
    Write-Warn "พบ ota-lock.json — ข้ามการสตาร์ต Kiosk ระหว่าง OTA กำลังสำรอง/ติดตั้ง (กัน watchdog รีสปอน Bridge)"
    return
  }
  Write-KioskLauncherPid $dataDir
  # SSH first: never leave a booth without standalone Remote SSH, even when camera/daemon path fails.
  Ensure-RemoteSshAlwaysOnline -EnvMap $envMap -DataDir $dataDir -WaitSeconds 12 -Reason "kiosk-start" | Out-Null
  Ensure-DigiCamControlRunning $envMap
  Ensure-CloudflareTunnelService $envMap
  $port = if ($envMap["LOCAL_PORT"]) { [int]$envMap["LOCAL_PORT"] } else { 8181 }
  $centralUrl = $envMap["CENTRAL_API_URL"]
  $localInfo = Get-LocalBuildInfo

  Check-CentralHealthAndVersion $centralUrl $localInfo | Out-Null

  $browserPath = Find-KioskBrowser $envMap["BROWSER_PATH"]
  if (-not $browserPath) {
    Write-Err "ไม่พบ Google Chrome หรือ Microsoft Edge บนเครื่องนี้"
    Write-Info "กรุณาติดตั้ง Chrome ที่ https://www.google.com/chrome/ หรือระบุ BROWSER_PATH ใน .env.agent"
    Clear-KioskLauncherPid $dataDir
    exit 1
  }

  Stop-StaleBridgeOnPort -Port $port

  $logsDir = Join-Path $RepoRoot "logs"
  if (-not (Test-Path $logsDir)) { New-Item -ItemType Directory -Path $logsDir -Force | Out-Null }
  $outLog = Join-Path $logsDir "bridge-stdout.log"
  $errLog = Join-Path $logsDir "bridge-stderr.log"

  $nodeExe = Resolve-NodeExe
  Write-Info "กำลังสตาร์ต Booth Bridge บน http://127.0.0.1:$port ($nodeExe) ..."
  $bridgeProc = Start-Process -FilePath $nodeExe `
    -ArgumentList "--env-file=.env.agent", "src/bridge/index.mjs" `
    -WorkingDirectory $RepoRoot `
    -RedirectStandardOutput $outLog `
    -RedirectStandardError $errLog `
    -PassThru `
    -WindowStyle Hidden

  # Wait up to 15s for local bridge readiness
  $ready = $false
  for ($i = 0; $i -lt 30; $i++) {
    if ($bridgeProc.HasExited) {
      Write-Err "Booth Bridge หยุดทำงานทันที (exit $($bridgeProc.ExitCode)) — ตรวจสอบ logs\bridge-stderr.log:"
      if (Test-Path $errLog) { Get-Content $errLog -Tail 20 }
      Clear-KioskLauncherPid $dataDir
      exit 1
    }
    try {
      $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/readiness" -UseBasicParsing -TimeoutSec 2
      if ($r.StatusCode -eq 200) { $ready = $true; break }
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }

  if ($ready) { Write-Ok "Booth Bridge พร้อมใช้งานแล้ว" }
  else { Write-Warn "Booth Bridge ตอบช้ากว่า 15 วินาที จะเปิดหน้าจอ Kiosk ต่อไป" }

  $profileDir = Join-Path $RepoRoot "data\kiosk-browser-profile"
  $browserArgs = @(
    "--new-window",
    "--kiosk",
    "--app=http://127.0.0.1:$port",
    "`"--user-data-dir=$profileDir`"",
    "--autoplay-policy=no-user-gesture-required",
    "--noerrdialogs",
    "--no-first-run",
    "--disable-infobars",
    "--disable-pinch",
    "--overscroll-history-navigation=0",
    "--use-fake-ui-for-media-stream"
  )
  if ($envMap["KIOSK_SCALE_FACTOR"]) {
    $scaleFactorVal = $envMap['KIOSK_SCALE_FACTOR']
    $browserArgs += "--force-device-scale-factor=$scaleFactorVal"
  }

  Write-Ok "เปิดหน้าจอ Kiosk เต็มจอ ($browserPath) — กด Alt+F4 เพื่อออกจาก Kiosk"
  $browserProc = Start-Process -FilePath $browserPath -ArgumentList $browserArgs -PassThru
  $launchedAt = Get-Date

  # Watchdog loop: track ALL kiosk-browser-profile browser processes (not only initial launcher PID)
  # so Chrome/Edge multi-process handoff never prematurely kills Booth Bridge!
  # CRITICAL: never respawn Bridge while ota-lock.json exists (OTA mid backup/install).
  while (((Get-Date) - $launchedAt).TotalSeconds -lt 6 -or (Test-KioskBrowserRunning -PrimaryProc $browserProc)) {
    Start-Sleep -Seconds 2
    if (Test-OtaLockPresent $dataDir) {
      Write-Warn "พบ ota-lock.json ระหว่าง watchdog — หยุดรีสปอน Bridge และออกจาก launcher เพื่อให้อัปเดตเดินต่อ"
      break
    }
    if ($bridgeProc.HasExited) {
      if (Test-OtaLockPresent $dataDir) {
        Write-Warn "Bridge หยุดระหว่าง OTA lock — ไม่รีสตาร์ตอัตโนมัติ"
        break
      }
      Write-Warn "ตรวจพบ Booth Bridge หยุดทำงานกะทันหัน — กำลังรีสตาร์ตอัตโนมัติ..."
      $bridgeProc = Start-Process -FilePath $nodeExe `
        -ArgumentList "--env-file=.env.agent", "src/bridge/index.mjs" `
        -WorkingDirectory $RepoRoot `
        -RedirectStandardOutput $outLog `
        -RedirectStandardError $errLog `
        -PassThru `
        -WindowStyle Hidden
    }
  }

  Write-Info "ปิดหน้าจอ Kiosk แล้ว — กำลังหยุด Booth Bridge..."
  if (-not (Test-OtaLockPresent $dataDir) -and $bridgeProc -and -not $bridgeProc.HasExited) {
    Stop-Process -Id $bridgeProc.Id -Force -ErrorAction SilentlyContinue
  }
  Clear-KioskLauncherPid $dataDir
  Write-Ok "ปิดระบบเรียบร้อย"
}

# --- Main Dispatcher ---
try {
  switch ($Action) {
    "Start"            { Invoke-StartKiosk }
    "Update"           { Invoke-Update }
    "Doctor"           { Invoke-Doctor }
    "InstallAutoStart" { Invoke-InstallAutoStart }
    "InstallRemoteSsh" { Invoke-InstallRemoteSsh }
    "ProvisionAll"     { Invoke-ProvisionAll }
    "CleanupConflicts" { Invoke-CleanupConflicts -Approve:$AutoApprove }
    "RepairSsh"        {
      $repairOk = Invoke-RepairSsh
      if (-not $repairOk) { exit 1 }
    }
    "RestartKiosk"     { Invoke-RestartKiosk }
    "SetupCustomerCF"  { Invoke-SetupCustomerCloudflare }
    "Stop"             { Invoke-StopAll }
  }
} catch {
  Write-Err $_.Exception.Message
  exit 1
}
