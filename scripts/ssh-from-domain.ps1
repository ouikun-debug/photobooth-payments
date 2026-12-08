<#
.SYNOPSIS
  Photo Booth Studio - One-Line Remote SSH install/repair
.DESCRIPTION
  Run on an existing booth PC (already has C:\photobooth-payments + .env.agent):
    irm "__PUBLIC_BASE_URL__/ssh.ps1" | iex

  Installs/repairs OpenSSH (sshd) + PhotoBooth-RemoteSSH 24/7 tunnel ONLY.
  Does NOT update booth software, provision a booth, or launch Kiosk.

  Optional:
    $env:PB_INSTALL_DIR = "C:\photobooth-payments"

  Security:
  - Pure ASCII without UTF-8 BOM for Windows PowerShell 5.1 irm | iex safety.
  - Contains ZERO server secrets; uses local .env.agent when needed.
  - Requires Administrator (UAC) for sshd + Scheduled Task.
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
$BootstrapPath = Join-Path $InstallDir "scripts\windows-bootstrap.ps1"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  Photo Booth Studio - One-Line SSH (RemoteSSH only)" -ForegroundColor Cyan
Write-Host "  Server: $CentralUrl" -ForegroundColor Cyan
Write-Host "  Folder: $InstallDir" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

if (-not (Test-Path $EnvPath)) {
  Write-Host "  [FAIL] Missing .env.agent at $EnvPath" -ForegroundColor Red
  Write-Host "  Run the Install one-liner from Admin Dashboard first (install.ps1)." -ForegroundColor Yellow
  throw "Missing .env.agent - booth not installed yet"
}

if (-not (Test-Path $BootstrapPath)) {
  Write-Host "  [FAIL] Missing windows-bootstrap.ps1 at $BootstrapPath" -ForegroundColor Red
  Write-Host "  Re-run Install one-liner, or restore the booth folder, then retry ssh.ps1." -ForegroundColor Yellow
  throw "Missing windows-bootstrap.ps1"
}

$BoothId = ""
$BoothToken = ""
try {
  foreach ($rawLine in Get-Content $EnvPath -Encoding UTF8 -ErrorAction SilentlyContinue) {
    $line = ($rawLine -replace "^\uFEFF", "").Trim()
    if ($line -match "^BOOTH_ID=(.+)$" -and -not $BoothId) { $BoothId = $Matches[1].Trim().Trim('"').Trim("'") }
    if ($line -match "^BOOTH_TOKEN=(.+)$" -and -not $BoothToken) { $BoothToken = $Matches[1].Trim().Trim('"').Trim("'") }
  }
} catch {}

$IsAdmin = $false
try {
  $IsAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch {}

function Invoke-SshBootstrapActions {
  param([string]$Handoff = "")
  Set-Location $InstallDir
  $argsInstall = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $BootstrapPath, "-Action", "InstallRemoteSsh", "-AutoInstall", "-AutoApprove")
  $argsRepair = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $BootstrapPath, "-Action", "RepairSsh", "-AutoApprove")
  if ($Handoff) {
    $argsInstall += @("-HandoffFile", $Handoff)
    # RepairSsh may also benefit from env handoff if bootstrap reads it at start
  }
  & powershell.exe @argsInstall
  if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) {
    throw "InstallRemoteSsh failed with exit code $LASTEXITCODE"
  }
  & powershell.exe @argsRepair
  if ($LASTEXITCODE -ne 0 -and $null -ne $LASTEXITCODE) {
    throw "RepairSsh failed with exit code $LASTEXITCODE"
  }
}

Set-Location $InstallDir
if ($IsAdmin) {
  Write-Host "  [INFO] Running as Administrator - InstallRemoteSsh + RepairSsh..." -ForegroundColor Cyan
  Invoke-SshBootstrapActions
} else {
  Write-Host "  [INFO] Requesting Administrator permission (UAC) for Remote SSH only..." -ForegroundColor Cyan
  $HandoffFile = Join-Path $env:TEMP ("pb-ssh-uac-handoff-" + [Guid]::NewGuid().ToString("N") + ".json")
  $ElevatedOk = $false
  try {
    $HandoffJson = (@{
      PB_BOOTH_ID    = $BoothId
      PB_BOOTH_TOKEN = $BoothToken
      PB_INSTALL_DIR = $InstallDir
      PB_CENTRAL_URL = $CentralUrl
    } | ConvertTo-Json -Compress)
    [System.IO.File]::WriteAllText($HandoffFile, $HandoffJson, $Utf8NoBom)
    try {
      & icacls.exe $HandoffFile /inheritance:r /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F" /grant "$($env:USERNAME):F" 2>$null | Out-Null
    } catch {}

    # Elevated wrapper: InstallRemoteSsh then RepairSsh in one admin process
    $ElevatedScript = @"
`$ErrorActionPreference = 'Stop'
`$Bootstrap = '$BootstrapPath'
`$InstallDir = '$InstallDir'
`$Handoff = '$HandoffFile'
Set-Location `$InstallDir
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File `$Bootstrap -Action InstallRemoteSsh -AutoInstall -AutoApprove -HandoffFile `$Handoff
if (`$LASTEXITCODE -ne 0) { exit `$LASTEXITCODE }
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File `$Bootstrap -Action RepairSsh -AutoApprove
exit `$LASTEXITCODE
"@
    $ElevatedFile = Join-Path $env:TEMP ("pb-ssh-elevated-" + [Guid]::NewGuid().ToString("N") + ".ps1")
    [System.IO.File]::WriteAllText($ElevatedFile, $ElevatedScript, $Utf8NoBom)
    try {
      $AdminProc = Start-Process -FilePath "powershell.exe" `
        -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$ElevatedFile`"" `
        -WorkingDirectory $InstallDir `
        -Verb RunAs `
        -Wait `
        -PassThru
      if ($AdminProc -and $AdminProc.ExitCode -eq 0) {
        $ElevatedOk = $true
        Write-Host "  [OK]   Elevated InstallRemoteSsh + RepairSsh completed" -ForegroundColor Green
      } else {
        $code = if ($AdminProc) { $AdminProc.ExitCode } else { -1 }
        Write-Host "  [FAIL] Elevated SSH setup exited with code $code" -ForegroundColor Red
      }
    } finally {
      Remove-Item $ElevatedFile -Force -ErrorAction SilentlyContinue
    }
  } catch {
    Write-Host "  [FAIL] UAC elevation declined or unavailable ($($_.Exception.Message))" -ForegroundColor Red
  } finally {
    if (Test-Path $HandoffFile) { Remove-Item $HandoffFile -Force -ErrorAction SilentlyContinue }
  }
  if (-not $ElevatedOk) {
    throw "SSH setup requires Administrator (UAC). Re-run and accept UAC."
  }
}

$SshdCheck = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
if ($SshdCheck -and $SshdCheck.Status -eq "Running") {
  Write-Host "  [OK]   OpenSSH Server (sshd): Running" -ForegroundColor Green
} elseif ($SshdCheck) {
  Write-Host "  [WARN] OpenSSH Server (sshd): status is $($SshdCheck.Status)" -ForegroundColor Yellow
} else {
  Write-Host "  [WARN] OpenSSH Server (sshd): not found" -ForegroundColor Yellow
}

$SshStatePath = Join-Path $InstallDir "data\bridge\remote-ssh-state.json"
if (Test-Path $SshStatePath) {
  try {
    $SshSt = Get-Content $SshStatePath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($SshSt.running -and $SshSt.hostname) {
      $SshLabel = if ($SshSt.sshUser) { "$($SshSt.sshUser)@$($SshSt.hostname)" } else { $SshSt.hostname }
      Write-Host "  [OK]   Remote SSH 24/7 Tunnel: $SshLabel" -ForegroundColor Green
    }
  } catch {}
}

Write-Host ""
Write-Host "  [OK]   SSH one-liner finished. Kiosk/Bridge were not restarted." -ForegroundColor Green
Write-Host ""
