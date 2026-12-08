#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Photo Booth Studio — Independent 24/7 Remote SSH Cloudflare Tunnel Watchdog
.DESCRIPTION
  Runs completely independently from src/bridge/index.mjs and Chrome Kiosk
  (typically via Windows Scheduled Task "PhotoBooth-RemoteSSH" at system startup).

  Security invariant:
  - Exposes ONLY ssh://localhost:22 (NEVER exposes 8181, 1500, or 3389).
  - Never logs or transmits CF_SSH_TUNNEL_TOKEN or BOOTH_TOKEN.

  Supported modes via .env.agent:
  - Mode A (Named Tunnel, stable hostname): set CF_SSH_TUNNEL_TOKEN (and optional CF_SSH_HOSTNAME / CF_REMOTE_HOST).
  - Mode B (Zero-config Quick Tunnel): leave CF_SSH_TUNNEL_TOKEN empty -> runs
    `cloudflared tunnel --no-autoupdate --url ssh://localhost:22`, writes live hostname
    to data/bridge/remote-ssh-state.json, and reports to Central POST /api/booths/:id/remote-access.
#>

$ErrorActionPreference = "Continue"

try {
  [Console]::InputEncoding  = [System.Text.Encoding]::UTF8
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13
} catch {
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
}

$RepoRoot = Split-Path -Parent $PSScriptRoot
$EnvFile  = Join-Path $RepoRoot ".env.agent"
$LogDir   = Join-Path $RepoRoot "logs"
$LogFile  = Join-Path $LogDir "remote-ssh-tunnel.log"
$MaxLogBytes = 2097152 # 2 MB rotation threshold
$BackoffSeconds = @(5, 15, 30)
# Poll Central every 30s (even while reconnecting) so pendingRemoteCommand / stale OTA recovery stay responsive.
$KeepaliveIntervalSec = 30
$OtaLockStaleSeconds = 600
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$OpenSshHealPath = Join-Path $PSScriptRoot "openssh-heal.ps1"
if (Test-Path $OpenSshHealPath) {
  . $OpenSshHealPath
} else {
  Write-Host "[WARN] openssh-heal.ps1 missing at $OpenSshHealPath"
}
$OpenSshPolicyPath = Join-Path $PSScriptRoot "lib\openssh-policy.ps1"
if (Test-Path $OpenSshPolicyPath) {
  . $OpenSshPolicyPath
}

function Ensure-Dir([string]$Path) {
  if ($Path -and -not (Test-Path $Path)) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
  }
}

function Write-WatchdogLog {
  param(
    [string]$Level = "INFO",
    [string]$Message = ""
  )
  try {
    Ensure-Dir $LogDir
    if (Test-Path $LogFile) {
      $fi = Get-Item $LogFile -ErrorAction SilentlyContinue
      if ($fi -and $fi.Length -ge $MaxLogBytes) {
        $backupLog = "$LogFile.1"
        if (Test-Path $backupLog) { Remove-Item $backupLog -Force -ErrorAction SilentlyContinue }
        Move-Item -Path $LogFile -Destination $backupLog -Force -ErrorAction SilentlyContinue
      }
    }
    $ts = (Get-Date).ToUniversalTime().ToString("o")
    $line = "[$ts] [$Level] $Message"
    [System.IO.File]::AppendAllText($LogFile, "$line`r`n", $Utf8NoBom)
  } catch {}
}

function Parse-EnvFile([string]$Path) {
  $map = @{}
  if (-not (Test-Path $Path)) { return $map }
  foreach ($rawLine in Get-Content $Path -Encoding UTF8 -ErrorAction SilentlyContinue) {
    $line = ($rawLine -replace "^\uFEFF", "").Trim()
    if (-not $line -or $line.StartsWith("#")) { continue }
    $idx = $line.IndexOf("=")
    if ($idx -lt 1) { continue }
    $k = $line.Substring(0, $idx).Trim()
    $v = $line.Substring($idx + 1).Trim()
    if (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'"))) {
      if ($v.Length -ge 2) { $v = $v.Substring(1, $v.Length - 2) }
    }
    $map[$k] = $v
  }
  return $map
}

function Resolve-BridgeDataDir([hashtable]$EnvMap) {
  $raw = if ($EnvMap["BRIDGE_DATA_DIR"]) { $EnvMap["BRIDGE_DATA_DIR"].Trim() } else { "./data/bridge" }
  if ([System.IO.Path]::IsPathRooted($raw)) {
    return $raw
  }
  return [System.IO.Path]::GetFullPath((Join-Path $RepoRoot $raw))
}

function Normalize-Hostname([string]$Raw) {
  if (-not $Raw) { return $null }
  $s = $Raw.Trim()
  if (-not $s) { return $null }
  if ($s -match "^https?://") {
    try {
      $u = [System.Uri]$s
      $s = $u.Host
    } catch { return $null }
  } else {
    $s = ($s -replace "/.*$", "")
  }
  $s = $s.Trim().ToLowerInvariant()
  if ($s -match "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$") {
    return $s
  }
  return $null
}

function Find-CloudflaredExe {
  $candidates = @(
    # Prefer dedicated RemoteSSH binary so Bridge/OTA can replace bin\cloudflared.exe without locking this process.
    (Join-Path $RepoRoot "bin\cloudflared-remote-ssh.exe"),
    (Join-Path $RepoRoot "bin\cloudflared.exe"),
    (Join-Path $env:ProgramFiles "cloudflared\cloudflared.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "cloudflared\cloudflared.exe"),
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
  # When running as NT AUTHORITY\SYSTEM, winget-installed cloudflared may live under a user profile
  try {
    $userProfiles = Get-ChildItem "C:\Users" -Directory -ErrorAction SilentlyContinue
    foreach ($u in $userProfiles) {
      foreach ($rel in @("AppData\Local\Microsoft\WinGet\Links\cloudflared.exe", ".cloudflared\cloudflared.exe")) {
        $p = Join-Path $u.FullName $rel
        if (Test-Path $p) { return $p }
      }
    }
  } catch {}
  $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
  if ($cmd -and $cmd.Source) { return $cmd.Source }
  return $null
}

function Find-ConfiguredSshHostname([hashtable]$EnvMap) {
  $fromEnv = Normalize-Hostname $EnvMap["CF_SSH_HOSTNAME"]
  if ($fromEnv) { return $fromEnv }
  $fromRemote = Normalize-Hostname $EnvMap["CF_REMOTE_HOST"]
  if ($fromRemote) { return $fromRemote }

  $yamlCandidates = @()
  if ($env:USERPROFILE) {
    $yamlCandidates += (Join-Path $env:USERPROFILE ".cloudflared\config.yml")
  }
  $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { "C:\Windows" }
  $yamlCandidates += (Join-Path $sysRoot "System32\config\systemprofile\.cloudflared\config.yml")

  foreach ($cfg in $yamlCandidates) {
    if (-not (Test-Path $cfg)) { continue }
    try {
      $currentHost = $null
      foreach ($rawLine in Get-Content $cfg -Encoding UTF8 -ErrorAction SilentlyContinue) {
        $line = ($rawLine -replace "#.*$", "").Trim()
        if (-not $line) { continue }
        if ($line -match "^-?\s*hostname\s*:\s*['""]?([^'""\s]+)['""]?") {
          $currentHost = Normalize-Hostname $Matches[1]
          continue
        }
        if ($currentHost -and $line -match "^-?\s*service\s*:\s*['""]?([^'""\s]+)['""]?") {
          $svc = $Matches[1].ToLowerInvariant()
          if ($svc -match "^ssh://" -or $svc -match "^tcp://(127\.0\.0\.1|localhost):22\b") {
            return $currentHost
          }
          $currentHost = $null
        }
      }
    } catch {}
  }
  return $null
}

function Find-WindowsSshUser([hashtable]$EnvMap) {
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($EnvMap["CF_SSH_USER"]) { $candidates.Add($EnvMap["CF_SSH_USER"].Trim()) }

  # 1. Active desktop logged-in user (works even when watchdog runs as NT AUTHORITY\SYSTEM!)
  try {
    $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction Stop
    if ($cs -and $cs.UserName) {
      $u = ($cs.UserName -replace "^.*\\", "").Trim()
      if ($u) { $candidates.Add($u) }
    }
  } catch {}

  # 2. Current process username (when running interactively / non-SYSTEM)
  if ($env:USERNAME) { $candidates.Add($env:USERNAME.Trim()) }

  # 3. Primary enabled local Windows user (fallback at boot before user logs in)
  try {
    $skip = @("Administrator", "Guest", "DefaultAccount", "WDAGUtilityAccount")
    $localUsers = Get-LocalUser -ErrorAction Stop | Where-Object { $_.Enabled -and ($skip -notcontains $_.Name) }
    foreach ($lu in $localUsers) {
      if ($lu.Name) { $candidates.Add($lu.Name.Trim()) }
    }
    $adminUser = Get-LocalUser -Name "Administrator" -ErrorAction SilentlyContinue
    if ($adminUser -and $adminUser.Enabled) { $candidates.Add("Administrator") }
  } catch {}

  # 4. Fallback: first real profile folder in C:\Users
  try {
    $skipDirs = @("Public", "Default", "Default User", "All Users", "defaultuser0")
    Get-ChildItem "C:\Users" -Directory -ErrorAction SilentlyContinue | Where-Object { $skipDirs -notcontains $_.Name } | ForEach-Object {
      $candidates.Add($_.Name.Trim())
    }
  } catch {}

  foreach ($raw in $candidates) {
    if (-not $raw) { continue }
    $clean = ($raw -replace "^.*\\", "").Trim()
    if (-not $clean) { continue }
    if ($clean -ieq "SYSTEM" -or $clean -ieq "LOCAL SERVICE" -or $clean -ieq "NETWORK SERVICE" -or $clean.EndsWith("$")) { continue }
    if ($clean -match "^[a-zA-Z0-9._ -]{1,64}$") {
      return $clean
    }
  }
  return $null
}

function Test-LocalSshPort22 {
  try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $iar = $tcp.BeginConnect("127.0.0.1", 22, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(1200, $false)
    if ($ok -and $tcp.Connected) {
      $tcp.EndConnect($iar)
      $tcp.Close()
      return $true
    }
    $tcp.Close()
  } catch {}
  return $false
}

function Sync-SupportSshPublicKeys {
  param(
    [hashtable]$EnvMap,
    [string[]]$CentralKeys = @(),
    [string]$ActiveSshUser = $null
  )
  try {
    $rawKeys = New-Object System.Collections.Generic.List[string]
    foreach ($ck in $CentralKeys) {
      if ($ck) { $rawKeys.Add([string]$ck) }
    }
    if ($EnvMap["SUPPORT_SSH_PUBLIC_KEYS"]) {
      foreach ($part in ($EnvMap["SUPPORT_SSH_PUBLIC_KEYS"] -split "[;\r\n]+")) {
        if ($part.Trim()) { $rawKeys.Add($part.Trim()) }
      }
    }
    if ($rawKeys.Count -eq 0) { return }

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
    if ($validKeys.Count -eq 0) { return }

    $appendMissing = {
      param([string]$TargetPath)
      $parent = Split-Path -Parent $TargetPath
      if ($parent -and -not (Test-Path $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
      }
      $lines = New-Object System.Collections.Generic.List[string]
      $set = @{}
      if (Test-Path $TargetPath) {
        foreach ($ln in [System.IO.File]::ReadAllLines($TargetPath, [System.Text.Encoding]::UTF8)) {
          $s = ($ln -replace "^\uFEFF", "").Trim()
          if ($s) {
            $lines.Add($s)
            $set[$s] = $true
          }
        }
      }
      $added = 0
      foreach ($vk in $validKeys) {
        if (-not $set.ContainsKey($vk)) {
          $lines.Add($vk)
          $set[$vk] = $true
          $added += 1
        }
      }
      if ($added -gt 0 -or -not (Test-Path $TargetPath)) {
        [System.IO.File]::WriteAllText($TargetPath, (($lines -join "`r`n") + "`r`n"), $Utf8NoBom)
      }
      return $added
    }

    $adminKeysPath = Join-Path $env:ProgramData "ssh\administrators_authorized_keys"
    try {
      $aAdded = (& $appendMissing $adminKeysPath)
      & icacls.exe $adminKeysPath /inheritance:r /grant "*S-1-5-32-544:F" /grant "*S-1-5-18:F" 2>$null | Out-Null
      if ($aAdded -gt 0) {
        Write-WatchdogLog "INFO" "Provisioned $aAdded support SSH public key(s) into administrators_authorized_keys"
      }
    } catch {}

    if ($ActiveSshUser) {
      $userHome = Join-Path "C:\Users" $ActiveSshUser
      if (Test-Path $userHome) {
        try {
          $uPath = Join-Path $userHome ".ssh\authorized_keys"
          $uAdded = (& $appendMissing $uPath)
          if ($uAdded -gt 0) {
            Write-WatchdogLog "INFO" "Provisioned $uAdded support SSH public key(s) into $uPath"
          }
        } catch {}
      }
    }
  } catch {
    Write-WatchdogLog "WARN" "Support SSH key sync warning: $($_.Exception.Message)"
  }
}

$script:LastSshdAutoRepairAt = [DateTime]::MinValue

function Test-IsAdministrator {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Stop-StuckSshdProcess {
  try {
    $qOut = (& sc.exe queryex sshd 2>&1 | Out-String)
    if ($qOut -match "PID\s*:\s*(\d+)") {
      $sPid = [int]$Matches[1]
      if ($sPid -gt 0) {
        Stop-Process -Id $sPid -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
      }
    }
  } catch {}
}

function Get-SshdDiagnosticDetail {
  # Thin wrapper only — full CaptureDiag lives in openssh-heal.ps1 (SSOT). Prefer heal snapshot.
  param([object]$ExceptionObj = $null)
  $parts = New-Object System.Collections.Generic.List[string]
  try {
    if ($ExceptionObj) {
      $inner = $ExceptionObj.InnerException
      while ($inner -and $inner.InnerException) { $inner = $inner.InnerException }
      if ($inner -and $inner.Message) {
        $parts.Add($inner.Message.Trim())
      } elseif ($ExceptionObj.Message) {
        $parts.Add($ExceptionObj.Message.Trim())
      }
    }
  } catch {}

  try {
    $heal = Read-LastSshdHealReport -RepoRootHint $RepoRoot
    if ($heal) {
      if ($heal.diagnosticError) { $parts.Add([string]$heal.diagnosticError) }
      if ($heal.sshdMode) { $parts.Add("sshdMode=$($heal.sshdMode)") }
      if ($heal.scmEventIds -and $heal.scmEventIds.Count -gt 0) {
        $parts.Add("SCM=" + (($heal.scmEventIds | ForEach-Object { "$_" }) -join ","))
      }
    }
  } catch {}

  if ($parts.Count -eq 0) {
    $parts.Add("sshd not ready (run openssh-heal / Repair OpenSSH)")
  }
  $joined = ($parts -join " | ")
  if ($joined.Length -gt 340) { $joined = $joined.Substring(0, 340) }
  return $joined
}

function Repair-SshdAsSystem {
  if (-not (Test-IsAdministrator)) { return $false }
  $heal = Invoke-OpenSshHeal -AutoApprove:$true -AllowManagedFallback:$true -RepoRootHint $RepoRoot -Source "Repair-SshdAsSystem"
  return [bool]($heal -and $heal.ok -and $heal.port22)
}

function Ensure-SshdRunning {
  param([switch]$ForceRepair)
  $isAdmin = Test-IsAdministrator
  try {
    $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
    $portOk = Test-LocalSshPort22
    $healSnap = Read-LastSshdHealReport -RepoRootHint $RepoRoot
    $fallbackAlive = Test-SshdManagedFallbackAlive
    if ($fallbackAlive -and $portOk) {
      return @{
        status = "Running"
        error = $null
        isAdmin = $isAdmin
        sshdMode = "managed_fallback"
      }
    }
    if ($svc -and $svc.Status -eq "Running" -and $portOk) {
      Stop-SshdManagedFallback
      return @{ status = "Running"; error = $null; isAdmin = $isAdmin; sshdMode = "service" }
    }

    $shouldRepair = $ForceRepair -or ((Get-Date) - $script:LastSshdAutoRepairAt).TotalSeconds -ge 180
    if ($isAdmin -and $shouldRepair) {
      $script:LastSshdAutoRepairAt = Get-Date
      $heal = Invoke-OpenSshHeal -AutoApprove:$true -AllowManagedFallback:$true -RepoRootHint $RepoRoot -Source "Ensure-SshdRunning"
      if ($heal -and $heal.ok -and $heal.port22) {
        return @{
          status = "Running"
          error = if ($heal.sshdMode -eq "managed_fallback") { [string]$heal.diagnosticError } else { $null }
          isAdmin = $isAdmin
          sshdMode = [string]$heal.sshdMode
        }
      }
      $msg = if ($heal -and $heal.diagnosticError) { [string]$heal.diagnosticError } else { "sshd heal failed" }
      if ($msg.Length -gt 350) { $msg = $msg.Substring(0, 350) }
      Write-WatchdogLog "WARN" $msg
      return @{ status = "Error"; error = $msg; isAdmin = $isAdmin; sshdMode = "failed" }
    }

    if (-not $svc) {
      return @{ status = "NotInstalled"; error = "OpenSSH Server (sshd) is not installed"; isAdmin = $isAdmin; sshdMode = "failed" }
    }

    if (-not $isAdmin) {
      $curUser = if ($env:USERNAME) { $env:USERNAME } else { "non-admin" }
      try {
        Start-Service -Name "sshd" -ErrorAction Stop
        Start-Sleep -Milliseconds 600
        if ((Get-Service -Name "sshd" -ErrorAction SilentlyContinue).Status -eq "Running" -and (Test-LocalSshPort22)) {
          return @{ status = "Running"; error = $null; isAdmin = $false; sshdMode = "service" }
        }
      } catch {
        $innerMsg = Get-SshdDiagnosticDetail $_.Exception
        $msg = "sshd: $($svc.Status) (PhotoBooth-RemoteSSH running without Administrator as '$curUser' - run Setup-OneClick.bat as Admin once on booth) [$innerMsg]"
        if ($msg.Length -gt 350) { $msg = $msg.Substring(0, 350) }
        Write-WatchdogLog "WARN" $msg
        return @{ status = "Error"; error = $msg; isAdmin = $false; sshdMode = "failed" }
      }
    }

    # Non-forced path: try Start-Service once
    try {
      Set-Service -Name "sshd" -StartupType Automatic -ErrorAction SilentlyContinue
      Start-Service -Name "sshd" -ErrorAction Stop
      Start-Sleep -Milliseconds 800
      if ((Get-Service -Name "sshd" -ErrorAction SilentlyContinue).Status -eq "Running" -and (Test-LocalSshPort22)) {
        return @{ status = "Running"; error = $null; isAdmin = $isAdmin; sshdMode = "service" }
      }
    } catch {
      $diag = Get-SshdDiagnosticDetail $_.Exception
      $msg = "sshd: $diag"
      if ($msg.Length -gt 350) { $msg = $msg.Substring(0, 350) }
      return @{ status = "Error"; error = $msg; isAdmin = $isAdmin; sshdMode = "failed" }
    }

    $svcFinal = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
    $stText = if ($svcFinal) { [string]$svcFinal.Status } else { "Unknown" }
    $diagFinal = Get-SshdDiagnosticDetail $null
    return @{ status = $stText; error = "sshd status=$stText, port22=false ($diagFinal)"; isAdmin = $isAdmin; sshdMode = "failed" }
  } catch {
    $diag = Get-SshdDiagnosticDetail $_.Exception
    Write-WatchdogLog "WARN" "Could not start sshd service: $diag"
    return @{ status = "Error"; error = "sshd: $diag"; isAdmin = $isAdmin; sshdMode = "failed" }
  }
}

function Write-RemoteSshState {
  param(
    [string]$StateFilePath,
    [int]$CloudflaredPid = 0,
    [string]$Mode = "quick",
    [string]$RemoteUrl = $null,
    [string]$Hostname = $null,
    [bool]$Running = $false,
    [string]$SshdStatus = "Unknown",
    [string]$SshUser = $null,
    [string]$ErrorMessage = $null,
    [string]$SshdMode = "service"
  )
  try {
    Ensure-Dir (Split-Path -Parent $StateFilePath)
    $payload = [ordered]@{
      watchdogPid     = $PID
      cloudflaredPid  = if ($CloudflaredPid -gt 0) { $CloudflaredPid } else { $null }
      mode            = $Mode
      remoteUrl       = $RemoteUrl
      hostname        = $Hostname
      remoteProtocol  = "ssh"
      running         = $Running
      sshdStatus      = $SshdStatus
      sshdMode        = $SshdMode
      sshUser         = $SshUser
      windowsUsername = $SshUser
      error           = $ErrorMessage
      updatedAt       = (Get-Date).ToUniversalTime().ToString("o")
    }
    $json = ($payload | ConvertTo-Json -Depth 4) + "`n"
    $tmp = "$StateFilePath.tmp"
    [System.IO.File]::WriteAllText($tmp, $json, $Utf8NoBom)
    Move-Item -Path $tmp -Destination $StateFilePath -Force
  } catch {
    Write-WatchdogLog "WARN" "Failed to write state file: $($_.Exception.Message)"
  }
}

function Send-RemoteCommandResult {
  param(
    [hashtable]$EnvMap,
    [string]$CommandId,
    [string]$Status,
    [bool]$Ok = $false,
    [string]$Summary = "",
    [hashtable]$Details = $null
  )
  $centralUrl = if ($EnvMap["CENTRAL_API_URL"]) { $EnvMap["CENTRAL_API_URL"].Trim().TrimEnd("/") } else { "" }
  $boothId    = if ($EnvMap["BOOTH_ID"]) { $EnvMap["BOOTH_ID"].Trim() } else { "" }
  $boothToken = if ($EnvMap["BOOTH_TOKEN"]) { $EnvMap["BOOTH_TOKEN"].Trim() } else { "" }
  if (-not $centralUrl -or -not $boothId -or -not $boothToken -or -not $CommandId) { return }
  $endpoint = "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/remote-commands/$([uri]::EscapeDataString($CommandId))/result"
  $payload = [ordered]@{
    status  = $Status
    ok      = [bool]$Ok
    summary = $Summary
    details = $(if ($Details) { $Details } else { @{} })
  } | ConvertTo-Json -Depth 6 -Compress
  try {
    $headers = @{ Authorization = "Bearer $boothToken" }
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
    Invoke-RestMethod -Method Post -Uri $endpoint -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bodyBytes -TimeoutSec 15 | Out-Null
  } catch {
    Write-WatchdogLog "WARN" "Remote command result report failed: $($_.Exception.Message)"
  }
}

function Test-LocalPortListening([int]$Port) {
  try {
    $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop
    if ($conns) { return $true }
  } catch {
    try {
      $lines = netstat -ano | Select-String ":$Port\s+.*LISTENING"
      if ($lines) { return $true }
    } catch {}
  }
  return $false
}

function Start-KioskFromWatchdog {
  $startBat = Join-Path $RepoRoot "Start-PhotoBooth.bat"
  $bootstrap = Join-Path $RepoRoot "scripts\windows-bootstrap.ps1"
  if (Test-Path $startBat) {
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$startBat`"" -WorkingDirectory $RepoRoot -WindowStyle Minimized | Out-Null
    return $true
  }
  if (Test-Path $bootstrap) {
    Start-Process -FilePath "powershell.exe" -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$bootstrap`"", "-Action", "Start" -WorkingDirectory $RepoRoot -WindowStyle Minimized | Out-Null
    return $true
  }
  throw "Start-PhotoBooth.bat / windows-bootstrap.ps1 missing"
}

function Invoke-StaleOtaLockRecovery {
  param(
    [hashtable]$EnvMap,
    [string]$DataDir
  )
  $lockPath = Join-Path $DataDir "ota-lock.json"
  if (-not (Test-Path $lockPath)) { return $false }
  try {
    $lock = Get-Content $lockPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $updatedAt = $null
    if ($lock.updatedAt) {
      try { $updatedAt = [DateTime]::Parse([string]$lock.updatedAt).ToUniversalTime() } catch {}
    }
    if (-not $updatedAt) {
      try { $updatedAt = (Get-Item $lockPath).LastWriteTimeUtc } catch {}
    }
    if (-not $updatedAt) { return $false }
    $ageSec = ((Get-Date).ToUniversalTime() - $updatedAt).TotalSeconds
    if ($ageSec -lt $OtaLockStaleSeconds) { return $false }

    $port = 8181
    if ($EnvMap["LOCAL_PORT"]) {
      try { $port = [int]$EnvMap["LOCAL_PORT"] } catch { $port = 8181 }
    }
    if (Test-LocalPortListening $port) {
      Write-WatchdogLog "INFO" "ota-lock stale (${ageSec}s) but port $port listening — leaving lock for Bridge"
      return $false
    }

    Write-WatchdogLog "WARN" "ota-lock stale (${ageSec}s) and port $port closed — starting Start-PhotoBooth.bat (OTA stale-recovered)"
    Start-KioskFromWatchdog | Out-Null
    try { Remove-Item $lockPath -Force -ErrorAction SilentlyContinue } catch {}
    return $true
  } catch {
    Write-WatchdogLog "WARN" "ota-lock stale recovery failed: $($_.Exception.Message)"
    return $false
  }
}

function Invoke-WatchdogPendingRemoteCommand {
  param(
    [hashtable]$EnvMap,
    [object]$Pending
  )
  if (-not $Pending -or -not $Pending.id -or -not $Pending.command) { return }
  $cmd = [string]$Pending.command
  $cmdId = [string]$Pending.id
  if ($cmd -ne "repair_ssh" -and $cmd -ne "restart_kiosk") { return }

  Write-WatchdogLog "INFO" "Bridge-stale pending command from Central: $cmd ($cmdId)"
  Send-RemoteCommandResult -EnvMap $EnvMap -CommandId $cmdId -Status "running" -Summary "PhotoBooth-RemoteSSH executing ($cmd)"

  try {
    if ($cmd -eq "repair_ssh") {
      $heal = Invoke-OpenSshHeal -AutoApprove:$true -AllowManagedFallback:$true -RepoRootHint $RepoRoot -Source "watchdog-remote-command"
      $ok = [bool]($heal -and $heal.ok -and $heal.port22)
      $sum = if ($ok -and $heal.sshdMode -eq "managed_fallback") {
        "OpenSSH WARN managed_fallback via RemoteSSH watchdog"
      } elseif ($ok) {
        "OpenSSH repaired via RemoteSSH watchdog (service)"
      } else {
        "OpenSSH repair failed via RemoteSSH watchdog"
      }
      $details = @{
        via = "remote_ssh_watchdog"
        sshdMode = if ($heal) { [string]$heal.sshdMode } else { "failed" }
        port22 = [bool]($heal -and $heal.port22)
        diagnosticError = if ($heal) { [string]$heal.diagnosticError } else { $null }
        scmEventIds = if ($heal -and $heal.scmEventIds) { @($heal.scmEventIds) } else { @() }
      }
      Send-RemoteCommandResult -EnvMap $EnvMap -CommandId $cmdId -Status $(if ($ok) { "succeeded" } else { "failed" }) -Ok:$ok -Summary $sum -Details $details
      return
    }

    if ($cmd -eq "restart_kiosk") {
      Start-KioskFromWatchdog | Out-Null
      Send-RemoteCommandResult -EnvMap $EnvMap -CommandId $cmdId -Status "succeeded" -Ok:$true `
        -Summary "Started Booth Bridge/Kiosk from PhotoBooth-RemoteSSH (Bridge was stale)" `
        -Details @{ via = "remote_ssh_watchdog"; preservedRemoteSsh = $true }
    }
  } catch {
    $err = $_.Exception.Message
    if ($err.Length -gt 400) { $err = $err.Substring(0, 400) }
    Send-RemoteCommandResult -EnvMap $EnvMap -CommandId $cmdId -Status "failed" -Ok:$false -Summary "Watchdog command failed: $err" -Details @{ via = "remote_ssh_watchdog" }
  }
}

function Send-RemoteAccessReport {
  param(
    [hashtable]$EnvMap,
    [string]$Mode = "quick",
    [string]$RemoteUrl = $null,
    [string]$Hostname = $null,
    [bool]$Running = $false,
    [string]$SshdStatus = "Unknown",
    [string]$SshUser = $null,
    [string]$ErrorMessage = $null,
    [string]$SshdMode = "service"
  )
  $centralUrl = if ($EnvMap["CENTRAL_API_URL"]) { $EnvMap["CENTRAL_API_URL"].Trim().TrimEnd("/") } else { "" }
  $boothId    = if ($EnvMap["BOOTH_ID"]) { $EnvMap["BOOTH_ID"].Trim() } else { "" }
  $boothToken = if ($EnvMap["BOOTH_TOKEN"]) { $EnvMap["BOOTH_TOKEN"].Trim() } else { "" }
  if (-not $centralUrl -or -not $boothId -or -not $boothToken) {
    return
  }

  $endpoint = "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/remote-access"
  $healSnap = $null
  try { $healSnap = Read-LastSshdHealReport -RepoRootHint $RepoRoot } catch {}
  $bodyObj = [ordered]@{
    installed      = $true
    running        = $Running
    mode           = $Mode
    remoteUrl      = $RemoteUrl
    hostname       = $Hostname
    remoteProtocol = "ssh"
    sshdStatus     = $SshdStatus
    sshdMode       = $SshdMode
    sshUser        = $SshUser
    error          = $ErrorMessage
    updatedAt      = (Get-Date).ToUniversalTime().ToString("o")
  }
  if ($healSnap) {
    $bodyObj["lastSshdHeal"] = @{
      ok = [bool]$healSnap.ok
      sshdMode = [string]$healSnap.sshdMode
      diagnosticError = [string]$healSnap.diagnosticError
      scmEventIds = @(if ($healSnap.scmEventIds) { $healSnap.scmEventIds } else { @() })
      updatedAt = if ($healSnap.updatedAt) { [string]$healSnap.updatedAt } else { $bodyObj.updatedAt }
    }
  }
  $body = $bodyObj | ConvertTo-Json -Depth 6 -Compress

  try {
    # IMPORTANT: In Windows PowerShell 5.1, Content-Type MUST be passed via -ContentType (NOT inside -Headers!)
    $headers = @{
      Authorization = "Bearer $boothToken"
    }
    $bodyBytes = [System.Text.Encoding]::UTF8.GetBytes($body)
    $resp = Invoke-RestMethod -Method Post -Uri $endpoint -Headers $headers -ContentType "application/json; charset=utf-8" -Body $bodyBytes -TimeoutSec 10
    if ($resp -and $resp.supportSshPublicKeys) {
      Sync-SupportSshPublicKeys -EnvMap $EnvMap -CentralKeys @($resp.supportSshPublicKeys) -ActiveSshUser $SshUser
    } elseif ($EnvMap["SUPPORT_SSH_PUBLIC_KEYS"]) {
      Sync-SupportSshPublicKeys -EnvMap $EnvMap -ActiveSshUser $SshUser
    }
    if ($resp -and $resp.pendingRemoteCommand) {
      Invoke-WatchdogPendingRemoteCommand -EnvMap $EnvMap -Pending $resp.pendingRemoteCommand
    }
  } catch {
    Write-WatchdogLog "WARN" "Central remote-access report failed: $($_.Exception.Message)"
  }
}

function Extract-TryCloudflareUrl([string]$Line) {
  if (-not $Line) { return $null }
  if ($Line -match "(https://[a-z0-9-]+\.trycloudflare\.com)") {
    return $Matches[1].ToLowerInvariant()
  }
  return $null
}

# --- Main Supervision Loop ---
$scriptMtimeUtc = $null
try {
  if ($PSCommandPath -and (Test-Path $PSCommandPath)) {
    $scriptMtimeUtc = (Get-Item $PSCommandPath).LastWriteTimeUtc
  }
} catch {}
$watchdogIsAdmin = Test-IsAdministrator
Write-WatchdogLog "INFO" "PhotoBooth Remote SSH Watchdog starting (PID=$PID, Admin=$watchdogIsAdmin, RepoRoot=$RepoRoot)"
$failCount = 0

while ($true) {
  $envMap = Parse-EnvFile $EnvFile
  $dataDir = Resolve-BridgeDataDir $envMap
  $stateFile = Join-Path $dataDir "remote-ssh-state.json"
  $repairTriggerFile = Join-Path $dataDir "repair-ssh.trigger"
  $repairResultFile = Join-Path $dataDir "repair-ssh-result.json"

  $sshdInfo = Ensure-SshdRunning
  $sshdStatus = $sshdInfo.status
  $sshdError = $sshdInfo.error
  $sshdMode = if ($sshdInfo.sshdMode) { [string]$sshdInfo.sshdMode } else { "service" }
  $sshUser = Find-WindowsSshUser $envMap
  $cfExe = Find-CloudflaredExe
  if (-not $cfExe) {
    # Self-heal: download portable cloudflared.exe into <RepoRoot>\bin\cloudflared.exe if missing
    try {
      $binDir = Join-Path $RepoRoot "bin"
      Ensure-Dir $binDir
      $localCf = Join-Path $binDir "cloudflared.exe"
      $cfArch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or $env:PROCESSOR_ARCHITEW6432 -eq "ARM64") { "arm64" } else { "amd64" }
      $cfUrl = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-$cfArch.exe"
      Write-WatchdogLog "INFO" "cloudflared.exe missing - downloading portable binary from $cfUrl"
      Invoke-WebRequest -Uri $cfUrl -OutFile "$localCf.tmp" -UseBasicParsing -TimeoutSec 180
      Unblock-File -Path "$localCf.tmp" -ErrorAction SilentlyContinue
      Move-Item -Path "$localCf.tmp" -Destination $localCf -Force
      if (Test-Path $localCf) { $cfExe = $localCf }
    } catch {
      Write-WatchdogLog "WARN" "Auto-download cloudflared failed: $($_.Exception.Message)"
    }
  }
  if (-not $cfExe) {
    $errMsg = "cloudflared.exe not found"
    Write-WatchdogLog "WARN" "$errMsg - retrying in 30s"
    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid 0 -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg -SshdMode $sshdMode
    Send-RemoteAccessReport -EnvMap $envMap -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg -SshdMode $sshdMode
    Start-Sleep -Seconds 30
    continue
  }

  # Ensure dedicated RemoteSSH binary exists (do not share locked handles with Bridge web tunnel).
  try {
    $remoteCf = Join-Path $RepoRoot "bin\cloudflared-remote-ssh.exe"
    if ($cfExe -notlike "*cloudflared-remote-ssh*" -and (Test-Path $cfExe)) {
      if (-not (Test-Path $remoteCf)) {
        Ensure-Dir (Join-Path $RepoRoot "bin")
        Copy-Item -Path $cfExe -Destination $remoteCf -Force
        Unblock-File -Path $remoteCf -ErrorAction SilentlyContinue
      }
      if (Test-Path $remoteCf) { $cfExe = $remoteCf }
    }
  } catch {}

  $sshToken = if ($envMap["CF_SSH_TUNNEL_TOKEN"]) { $envMap["CF_SSH_TUNNEL_TOKEN"].Trim() } else { "" }
  $isNamed = [bool]$sshToken
  $mode = if ($isNamed) { "named" } else { "quick" }
  $namedHost = if ($isNamed) { Find-ConfiguredSshHostname $envMap } else { $null }
  $namedUrl = if ($namedHost) { "https://$namedHost" } else { $null }

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $cfExe
  if ($isNamed) {
    # Mode A: Named Tunnel (stable hostname, token kept local only)
    $psi.Arguments = "tunnel --no-autoupdate run --token $sshToken"
    Write-WatchdogLog "INFO" "Launching Mode A (Named SSH Tunnel) host=$(if ($namedHost) { $namedHost } else { 'from-token' })"
  } else {
    # Mode B: Zero-config Quick Tunnel — strictly ssh://127.0.0.1:22 ONLY (IPv4 avoids ::1 mismatch on Windows)
    $psi.Arguments = "tunnel --no-autoupdate --url ssh://127.0.0.1:22"
    Write-WatchdogLog "INFO" "Launching Mode B (Quick SSH Tunnel -> ssh://127.0.0.1:22)"
  }
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi

  $startedAt = Get-Date
  $currentUrl = if ($isNamed) { $namedUrl } else { $null }
  $currentHost = if ($isNamed) { $namedHost } else { $null }
  $isConnected = $false
  $lastReportAt = [DateTime]::MinValue

  try {
    $started = $proc.Start()
    if (-not $started) {
      throw "cloudflared process failed to start"
    }

    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode

    $stdoutTask = $proc.StandardOutput.ReadLineAsync()
    $stderrTask = $proc.StandardError.ReadLineAsync()

    $lastTriggerCheckAt = [DateTime]::MinValue

    while (-not $proc.HasExited) {
      $lines = @()
      if ($stdoutTask -and $stdoutTask.IsCompleted) {
        try {
          $l = $stdoutTask.Result
          if ($null -ne $l) {
            $lines += $l
            $stdoutTask = $proc.StandardOutput.ReadLineAsync()
          } else {
            $stdoutTask = $null
          }
        } catch { $stdoutTask = $null }
      }
      if ($stderrTask -and $stderrTask.IsCompleted) {
        try {
          $l = $stderrTask.Result
          if ($null -ne $l) {
            $lines += $l
            $stderrTask = $proc.StandardError.ReadLineAsync()
          } else {
            $stderrTask = $null
          }
        } catch { $stderrTask = $null }
      }

      foreach ($line in $lines) {
        if ($isNamed) {
          if (-not $isConnected -and $line -match "Registered tunnel connection|Connection .* registered") {
            $isConnected = $true
            Write-WatchdogLog "INFO" "Named SSH tunnel connected (PID=$($proc.Id), host=$currentHost, user=$sshUser)"
            Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
            Send-RemoteAccessReport -EnvMap $envMap -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
            $lastReportAt = Get-Date
          }
        } else {
          $foundUrl = Extract-TryCloudflareUrl $line
          if ($foundUrl -and ($foundUrl -ne $currentUrl -or -not $isConnected)) {
            $currentUrl = $foundUrl
            $currentHost = Normalize-Hostname $foundUrl
            $isConnected = $true
            Write-WatchdogLog "INFO" "Quick SSH tunnel live: $currentHost (PID=$($proc.Id), user=$sshUser)"
            Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode "quick" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
            Send-RemoteAccessReport -EnvMap $envMap -Mode "quick" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
            $lastReportAt = Get-Date
          }
        }
      }

      # Optimistically mark Named Tunnel running after 4s alive
      if ($isNamed -and -not $isConnected -and ((Get-Date) - $startedAt).TotalSeconds -ge 4) {
        $isConnected = $true
        Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
        Send-RemoteAccessReport -EnvMap $envMap -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
        $lastReportAt = Get-Date
      }

      # Fast check (every 2s) for SYSTEM repair-ssh.trigger written by non-elevated Booth Bridge
      if (((Get-Date) - $lastTriggerCheckAt).TotalSeconds -ge 2) {
        $lastTriggerCheckAt = Get-Date
        if (Test-Path $repairTriggerFile) {
          Remove-Item -Path $repairTriggerFile -Force -ErrorAction SilentlyContinue
          Write-WatchdogLog "INFO" "Received repair-ssh.trigger - running ForceRepair (Admin=$watchdogIsAdmin)"
          $sshdInfo = Ensure-SshdRunning -ForceRepair
          $sshdStatus = $sshdInfo.status
          $sshdError = $sshdInfo.error
          $port22Ok = Test-LocalSshPort22
          $resObj = [ordered]@{
            ok              = [bool]($sshdStatus -eq "Running" -and $port22Ok)
            status          = $sshdStatus
            error           = $sshdError
            isAdmin         = $watchdogIsAdmin
            port22Listening = $port22Ok
            updatedAt       = (Get-Date).ToUniversalTime().ToString("o")
          }
          try {
            Ensure-Dir (Split-Path -Parent $repairResultFile)
            [System.IO.File]::WriteAllText($repairResultFile, ($resObj | ConvertTo-Json -Depth 4), $Utf8NoBom)
          } catch {}
          if ($isConnected) {
            Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
            Send-RemoteAccessReport -EnvMap $envMap -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
            $lastReportAt = Get-Date
          }
        }
      }

      # Periodic keepalive / command poll (every 30s) even before tunnel reports connected,
      # so pendingRemoteCommand and stale ota-lock recovery stay available during reconnect.
      if (((Get-Date) - $lastReportAt).TotalSeconds -ge $KeepaliveIntervalSec) {
        $sshdInfo = Ensure-SshdRunning
        $sshdStatus = $sshdInfo.status
        $sshdError = $sshdInfo.error
        $sshdMode = if ($sshdInfo.sshdMode) { [string]$sshdInfo.sshdMode } else { $sshdMode }
        $sshUser = Find-WindowsSshUser $envMap
        Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $isConnected -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
        Send-RemoteAccessReport -EnvMap $envMap -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $isConnected -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError -SshdMode $sshdMode
        $lastReportAt = Get-Date
        try { Invoke-StaleOtaLockRecovery -EnvMap $envMap -DataDir $dataDir | Out-Null } catch {}

        # Safe self-reload after OTA if script changed on disk AND Port 22 is closed (zero active SSH sessions)
        if ($scriptMtimeUtc -and $PSCommandPath -and (Test-Path $PSCommandPath)) {
          try {
            $curMtime = (Get-Item $PSCommandPath).LastWriteTimeUtc
            if ($curMtime -ne $scriptMtimeUtc) {
              if (-not (Test-LocalSshPort22)) {
                Write-WatchdogLog "INFO" "Detected updated remote-ssh-tunnel.ps1 while Port 22 is closed - exiting for Scheduled Task reload"
                try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
                # Non-zero so Task Scheduler RestartCount / Guard force the watchdog back up immediately.
                exit 1
              }
              Write-WatchdogLog "INFO" "deferred_reload: updated remote-ssh-tunnel.ps1 on disk but Port 22 is open — keeping SSH session alive"
            }
          } catch {}
        }
      }

      Start-Sleep -Milliseconds 150
    }

    $exitCode = $proc.ExitCode
    $uptimeSec = ((Get-Date) - $startedAt).TotalSeconds
    if ($uptimeSec -ge 60) {
      $failCount = 0
    } else {
      $failCount += 1
    }
    $errMsg = "cloudflared exited (code $exitCode)"
    Write-WatchdogLog "WARN" "$errMsg after $([Math]::Round($uptimeSec, 1))s"
    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid 0 -Mode "stopped" -RemoteUrl $currentUrl -Hostname $currentHost -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg -SshdMode $sshdMode
    Send-RemoteAccessReport -EnvMap $envMap -Mode "stopped" -RemoteUrl $currentUrl -Hostname $currentHost -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg -SshdMode $sshdMode
  } catch {
    $failCount += 1
    $errMsg = "Watchdog error: $($_.Exception.Message)"
    Write-WatchdogLog "ERROR" $errMsg
    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid 0 -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg -SshdMode $sshdMode
    Send-RemoteAccessReport -EnvMap $envMap -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg -SshdMode $sshdMode
  } finally {
    try {
      if ($proc -and -not $proc.HasExited) {
        $proc.Kill()
      }
      if ($proc) { $proc.Dispose() }
    } catch {}
  }

  # While reconnecting, keep polling Central for pendingRemoteCommand / stale OTA recovery.
  try { Invoke-StaleOtaLockRecovery -EnvMap $envMap -DataDir $dataDir | Out-Null } catch {}
  try {
    Send-RemoteAccessReport -EnvMap $envMap -Mode "stopped" -RemoteUrl $currentUrl -Hostname $currentHost -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage "reconnecting" -SshdMode $sshdMode
  } catch {}

  $idx = [Math]::Min([Math]::Max($failCount - 1, 0), $BackoffSeconds.Length - 1)
  $delaySec = $BackoffSeconds[$idx]
  Write-WatchdogLog "INFO" "Restarting SSH tunnel in ${delaySec}s (attempt #$failCount)..."
  Start-Sleep -Seconds $delaySec
}
