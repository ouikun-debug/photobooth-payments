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
$KeepaliveIntervalSec = 120
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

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
    $cim = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
    if ($cim) {
      $exe = ""
      if ($cim.PathName) {
        if ($cim.PathName -match '^"([^"]+)"') { $exe = $Matches[1] } else { $exe = ($cim.PathName -split "\s+")[0] }
      }
      $exeExists = ($exe -and (Test-Path $exe))
      $parts.Add("StartMode=$($cim.StartMode), Account=$($cim.StartName), Exe=$exe (exists=$exeExists)")
      if ($exeExists) {
        $prevEap = $ErrorActionPreference
        try {
          $ErrorActionPreference = "Continue"
          $cfgOut = (& $exe -t 2>&1 | Out-String).Trim()
          if ($cfgOut) {
            $oneLine = ($cfgOut -replace "\s+", " ").Trim()
            $parts.Add("sshd -t: $oneLine")
          }
        } finally {
          $ErrorActionPreference = $prevEap
        }
      }
    }
  } catch {}

  try {
    $evts = @(Get-WinEvent -LogName "OpenSSH/Operational" -MaxEvents 3 -ErrorAction SilentlyContinue)
    $evMsgs = New-Object System.Collections.Generic.List[string]
    foreach ($ev in $evts) {
      if ($ev -and $ev.Message) {
        $m = ($ev.Message -replace "\s+", " ").Trim()
        if ($m.Length -gt 120) { $m = $m.Substring(0, 120) }
        $evMsgs.Add("[$($ev.Id)] $m")
      }
    }
    if ($evMsgs.Count -gt 0) {
      $parts.Add("Events: " + ($evMsgs -join "; "))
    }
  } catch {}

  $joined = ($parts -join " | ")
  if ($joined.Length -gt 340) { $joined = $joined.Substring(0, 340) }
  return $joined
}

function Repair-SshdAsSystem {
  if (-not (Test-IsAdministrator)) { return $false }
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    Write-WatchdogLog "INFO" "Running SYSTEM self-heal for Windows OpenSSH Server (sshd)..."

    $inboxExe = Join-Path $env:SystemRoot "System32\OpenSSH\sshd.exe"
    $win32Exe = Join-Path $env:ProgramFiles "OpenSSH\sshd.exe"
    $goodExe = $null
    if (Test-Path $inboxExe) { $goodExe = $inboxExe } elseif (Test-Path $win32Exe) { $goodExe = $win32Exe }

    $cim = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
    $curExe = ""
    if ($cim -and $cim.PathName) {
      if ($cim.PathName -match '^"([^"]+)"') { $curExe = $Matches[1] } else { $curExe = ($cim.PathName -split "\s+")[0] }
    }

    Stop-StuckSshdProcess
    Stop-Service -Name "sshd" -Force -ErrorAction SilentlyContinue

    # 1. Fix missing/broken binPath, Disabled startup type, and Inbox LocalSystem service account
    if (-not $cim -and $goodExe) {
      & sc.exe create sshd binPath= "`"$goodExe`"" start= auto obj= LocalSystem DisplayName= "OpenSSH SSH Server" 2>$null | Out-Null
      $curExe = $goodExe
    } elseif ($cim) {
      if ($goodExe -and (-not $curExe -or -not (Test-Path $curExe))) {
        Write-WatchdogLog "WARN" "sshd binPath '$curExe' missing - re-pointing to '$goodExe'"
        & sc.exe config sshd binPath= "`"$goodExe`"" start= auto obj= LocalSystem 2>$null | Out-Null
        $curExe = $goodExe
      } else {
        & sc.exe config sshd start= auto 2>$null | Out-Null
        if ($curExe -ieq $inboxExe -and $cim.StartName -notmatch "LocalSystem") {
          & sc.exe config sshd obj= LocalSystem 2>$null | Out-Null
        }
      }
    }

    $sshdExe = if ($curExe -and (Test-Path $curExe)) { $curExe } else { $goodExe }
    $sshdDir = if ($sshdExe) { Split-Path -Parent $sshdExe } else { $null }

    # 2. Ensure C:\ProgramData\ssh, logs folder, valid UTF-8 no-BOM sshd_config, host keys, and strict ACLs
    $sshProgData = Join-Path $env:ProgramData "ssh"
    Ensure-Dir $sshProgData
    $sshLogsDir = Join-Path $sshProgData "logs"
    Ensure-Dir $sshLogsDir

    $sshdCfg = Join-Path $sshProgData "sshd_config"
    $sshdBak = Join-Path $sshProgData "sshd_config.bak"
    $defaultCfg = if ($sshdDir) { Join-Path $sshdDir "sshd_config_default" } else { $null }
    # When running deep self-heal, back up existing sshd_config and reset from sshd_config_default so incompatible Win32/Inbox directives are cleared
    if (Test-Path $sshdCfg) {
      Copy-Item -Path $sshdCfg -Destination $sshdBak -Force -ErrorAction SilentlyContinue
    }
    if ($defaultCfg -and (Test-Path $defaultCfg)) {
      Copy-Item -Path $defaultCfg -Destination $sshdCfg -Force -ErrorAction SilentlyContinue
    } elseif (-not (Test-Path $sshdCfg)) {
      $minimalCfg = "Port 22`r`nPubkeyAuthentication yes`r`nPasswordAuthentication yes`r`nAuthorizedKeysFile .ssh/authorized_keys`r`nSubsystem sftp sftp-server.exe`r`n`r`nMatch Group administrators`r`n       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys`r`n"
      [System.IO.File]::WriteAllText($sshdCfg, $minimalCfg, $Utf8NoBom)
    }

    # Generate missing or 0-byte host keys (ssh-keygen -A first, then per-type fallback)
    $keygenExe = if ($sshdDir -and (Test-Path (Join-Path $sshdDir "ssh-keygen.exe"))) {
      Join-Path $sshdDir "ssh-keygen.exe"
    } else {
      $cmd = Get-Command ssh-keygen.exe -ErrorAction SilentlyContinue
      if ($cmd) { $cmd.Source } else { $null }
    }
    $validHostKeys = @(Get-ChildItem $sshProgData -File -Filter "ssh_host_*_key" -ErrorAction SilentlyContinue | Where-Object { $_.Length -ge 64 })
    if ($keygenExe -and $validHostKeys.Count -eq 0) {
      & $keygenExe -A 2>$null | Out-Null
    }
    if ($keygenExe) {
      foreach ($kType in @("rsa", "ecdsa", "ed25519")) {
        $kFile = Join-Path $sshProgData "ssh_host_${kType}_key"
        $needsKey = (-not (Test-Path $kFile))
        if (-not $needsKey) {
          try {
            if ((Get-Item $kFile -ErrorAction SilentlyContinue).Length -lt 64) {
              Remove-Item -Path $kFile -Force -ErrorAction SilentlyContinue
              Remove-Item -Path "$kFile.pub" -Force -ErrorAction SilentlyContinue
              $needsKey = $true
            }
          } catch {}
        }
        if ($needsKey) {
          & $keygenExe -t $kType -f $kFile -N "" -q 2>$null | Out-Null
        }
      }
    }

    # Fix ACLs (handle both LocalSystem and NT SERVICE\sshd)
    $cimAfter = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
    $usesNtService = ($cimAfter -and $cimAfter.StartName -match "NT SERVICE\\sshd")
    & icacls.exe $sshProgData /grant "*S-1-5-18:(OI)(CI)F" /grant "*S-1-5-32-544:(OI)(CI)F" 2>$null | Out-Null
    & icacls.exe $sshLogsDir /grant "*S-1-5-18:(OI)(CI)F" /grant "*S-1-5-32-544:(OI)(CI)F" 2>$null | Out-Null
    if ($usesNtService) {
      & icacls.exe $sshLogsDir /grant "NT SERVICE\sshd:(OI)(CI)M" 2>$null | Out-Null
    }
    foreach ($privKey in (Get-ChildItem $sshProgData -File -Filter "ssh_host_*_key" -ErrorAction SilentlyContinue)) {
      if ($usesNtService) {
        & icacls.exe $privKey.FullName /inheritance:r /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F" /grant "NT SERVICE\sshd:R" 2>$null | Out-Null
      } else {
        & icacls.exe $privKey.FullName /inheritance:r /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F" 2>$null | Out-Null
      }
    }
    $adminKeys = Join-Path $sshProgData "administrators_authorized_keys"
    if (Test-Path $adminKeys) {
      & icacls.exe $adminKeys /inheritance:r /grant "*S-1-5-32-544:F" /grant "*S-1-5-18:F" 2>$null | Out-Null
    }

    # 3. Validate sshd -t and recover corrupt/BOM sshd_config safely
    if ($sshdExe -and (Test-Path $sshdExe)) {
      $cfgTestOut = (& $sshdExe -t 2>&1 | Out-String).Trim()
      if ($LASTEXITCODE -ne 0) {
        Write-WatchdogLog "WARN" "sshd -t failed ($cfgTestOut) - backing up sshd_config and restoring clean UTF-8 no-BOM config"
        if (Test-Path $sshdCfg) {
          $bak = "$sshdCfg.bak." + (Get-Date).ToString("yyyyMMddHHmmss")
          Copy-Item -Path $sshdCfg -Destination $bak -Force -ErrorAction SilentlyContinue
        }
        $cleanCfg = "Port 22`r`nPubkeyAuthentication yes`r`nPasswordAuthentication yes`r`nAuthorizedKeysFile .ssh/authorized_keys`r`nSubsystem sftp sftp-server.exe`r`n`r`nMatch Group administrators`r`n       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys`r`n"
        [System.IO.File]::WriteAllText($sshdCfg, $cleanCfg, $Utf8NoBom)
      }
    }

    # 4. Ensure Firewall TCP 22 Inbound rule
    $fw = Get-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue
    if (-not $fw) {
      New-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -DisplayName "OpenSSH Server (sshd)" -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -Profile Any -ErrorAction SilentlyContinue | Out-Null
    } else {
      Enable-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue | Out-Null
    }

    Set-Service -Name "sshd" -StartupType Automatic -ErrorAction SilentlyContinue
    Start-Service -Name "sshd" -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
    $svcNow = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
    if ($svcNow -and $svcNow.Status -eq "Running" -and (Test-LocalSshPort22)) {
      Write-WatchdogLog "INFO" "SYSTEM self-heal succeeded: sshd is Running + 127.0.0.1:22 LISTENING"
      return $true
    }
    return $false
  } catch {
    Write-WatchdogLog "WARN" "SYSTEM self-heal warning: $($_.Exception.Message)"
    return $false
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Ensure-SshdRunning {
  param([switch]$ForceRepair)
  $isAdmin = Test-IsAdministrator
  try {
    $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
    if (-not $svc) {
      if ($isAdmin -and ($ForceRepair -or ((Get-Date) - $script:LastSshdAutoRepairAt).TotalSeconds -ge 180)) {
        $script:LastSshdAutoRepairAt = Get-Date
        if (Repair-SshdAsSystem) {
          return @{ status = "Running"; error = $null; isAdmin = $isAdmin }
        }
      }
      return @{ status = "NotInstalled"; error = "OpenSSH Server (sshd) is not installed"; isAdmin = $isAdmin }
    }
    if ($svc.Status -eq "Running" -and (Test-LocalSshPort22)) {
      return @{ status = "Running"; error = $null; isAdmin = $isAdmin }
    }

    if (-not $isAdmin) {
      $curUser = if ($env:USERNAME) { $env:USERNAME } else { "non-admin" }
      try {
        Start-Service -Name "sshd" -ErrorAction Stop
        Start-Sleep -Milliseconds 600
        $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -eq "Running" -and (Test-LocalSshPort22)) {
          return @{ status = "Running"; error = $null; isAdmin = $false }
        }
      } catch {
        $innerMsg = Get-SshdDiagnosticDetail $_.Exception
        $msg = "sshd: $($svc.Status) (PhotoBooth-RemoteSSH running without Administrator as '$curUser' - run Setup-OneClick.bat as Admin once on booth) [$innerMsg]"
        if ($msg.Length -gt 350) { $msg = $msg.Substring(0, 350) }
        Write-WatchdogLog "WARN" $msg
        return @{ status = "Error"; error = $msg; isAdmin = $false }
      }
    }

    Write-WatchdogLog "INFO" "Windows OpenSSH Server (sshd) is $($svc.Status) - starting service..."
    Set-Service -Name "sshd" -StartupType Automatic -ErrorAction SilentlyContinue
    try {
      Start-Service -Name "sshd" -ErrorAction Stop
      Start-Sleep -Milliseconds 800
      $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
      if ($svc -and $svc.Status -eq "Running" -and (Test-LocalSshPort22)) {
        Write-WatchdogLog "INFO" "Windows OpenSSH Server (sshd) started successfully"
        return @{ status = "Running"; error = $null; isAdmin = $isAdmin }
      }
    } catch {
      $firstErr = $_.Exception
      $canRepair = $isAdmin -and ($ForceRepair -or ((Get-Date) - $script:LastSshdAutoRepairAt).TotalSeconds -ge 180)
      if ($canRepair) {
        $script:LastSshdAutoRepairAt = Get-Date
        if (Repair-SshdAsSystem) {
          return @{ status = "Running"; error = $null; isAdmin = $isAdmin }
        }
      }
      $diag = Get-SshdDiagnosticDetail $firstErr
      $msg = "sshd: $diag"
      if ($msg.Length -gt 350) { $msg = $msg.Substring(0, 350) }
      Write-WatchdogLog "WARN" "Could not start sshd service: $msg"
      return @{ status = "Error"; error = $msg; isAdmin = $isAdmin }
    }

    # Running but port 22 closed or stuck state -> attempt SYSTEM self-heal
    if ($isAdmin -and ($ForceRepair -or ((Get-Date) - $script:LastSshdAutoRepairAt).TotalSeconds -ge 180)) {
      $script:LastSshdAutoRepairAt = Get-Date
      if (Repair-SshdAsSystem) {
        return @{ status = "Running"; error = $null; isAdmin = $isAdmin }
      }
    }
    $svcFinal = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
    $stText = if ($svcFinal) { [string]$svcFinal.Status } else { "Unknown" }
    $diagFinal = Get-SshdDiagnosticDetail $null
    return @{ status = $stText; error = "sshd status=$stText, port22=false ($diagFinal)"; isAdmin = $isAdmin }
  } catch {
    $diag = Get-SshdDiagnosticDetail $_.Exception
    Write-WatchdogLog "WARN" "Could not start sshd service: $diag"
    return @{ status = "Error"; error = "sshd: $diag"; isAdmin = $isAdmin }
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
    [string]$ErrorMessage = $null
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

function Send-RemoteAccessReport {
  param(
    [hashtable]$EnvMap,
    [string]$Mode = "quick",
    [string]$RemoteUrl = $null,
    [string]$Hostname = $null,
    [bool]$Running = $false,
    [string]$SshdStatus = "Unknown",
    [string]$SshUser = $null,
    [string]$ErrorMessage = $null
  )
  $centralUrl = if ($EnvMap["CENTRAL_API_URL"]) { $EnvMap["CENTRAL_API_URL"].Trim().TrimEnd("/") } else { "" }
  $boothId    = if ($EnvMap["BOOTH_ID"]) { $EnvMap["BOOTH_ID"].Trim() } else { "" }
  $boothToken = if ($EnvMap["BOOTH_TOKEN"]) { $EnvMap["BOOTH_TOKEN"].Trim() } else { "" }
  if (-not $centralUrl -or -not $boothId -or -not $boothToken) {
    return
  }

  $endpoint = "$centralUrl/api/booths/$([uri]::EscapeDataString($boothId))/remote-access"
  $body = [ordered]@{
    installed      = $true
    running        = $Running
    mode           = $Mode
    remoteUrl      = $RemoteUrl
    hostname       = $Hostname
    remoteProtocol = "ssh"
    sshdStatus     = $SshdStatus
    sshUser        = $SshUser
    error          = $ErrorMessage
    updatedAt      = (Get-Date).ToUniversalTime().ToString("o")
  } | ConvertTo-Json -Compress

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
  $sshUser = Find-WindowsSshUser $envMap
  $cfExe = Find-CloudflaredExe
  if (-not $cfExe) {
    # Self-heal: download portable cloudflared.exe into <RepoRoot>\bin\cloudflared.exe if missing
    try {
      $binDir = Join-Path $RepoRoot "bin"
      Ensure-Dir $binDir
      $localCf = Join-Path $binDir "cloudflared.exe"
      $cfUrl = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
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
    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid 0 -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg
    Send-RemoteAccessReport -EnvMap $envMap -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg
    Start-Sleep -Seconds 30
    continue
  }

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

    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError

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
            Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
            Send-RemoteAccessReport -EnvMap $envMap -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
            $lastReportAt = Get-Date
          }
        } else {
          $foundUrl = Extract-TryCloudflareUrl $line
          if ($foundUrl -and ($foundUrl -ne $currentUrl -or -not $isConnected)) {
            $currentUrl = $foundUrl
            $currentHost = Normalize-Hostname $foundUrl
            $isConnected = $true
            Write-WatchdogLog "INFO" "Quick SSH tunnel live: $currentHost (PID=$($proc.Id), user=$sshUser)"
            Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode "quick" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
            Send-RemoteAccessReport -EnvMap $envMap -Mode "quick" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
            $lastReportAt = Get-Date
          }
        }
      }

      # Optimistically mark Named Tunnel running after 4s alive
      if ($isNamed -and -not $isConnected -and ((Get-Date) - $startedAt).TotalSeconds -ge 4) {
        $isConnected = $true
        Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
        Send-RemoteAccessReport -EnvMap $envMap -Mode "named" -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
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
            Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
            Send-RemoteAccessReport -EnvMap $envMap -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
            $lastReportAt = Get-Date
          }
        }
      }

      # Periodic keepalive refresh (updates sshd status, sshUser, support SSH keys, state timestamp, and Central report)
      if ($isConnected -and ((Get-Date) - $lastReportAt).TotalSeconds -ge $KeepaliveIntervalSec) {
        $sshdInfo = Ensure-SshdRunning
        $sshdStatus = $sshdInfo.status
        $sshdError = $sshdInfo.error
        $sshUser = Find-WindowsSshUser $envMap
        Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid $proc.Id -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
        Send-RemoteAccessReport -EnvMap $envMap -Mode $mode -RemoteUrl $currentUrl -Hostname $currentHost -Running $true -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $sshdError
        $lastReportAt = Get-Date

        # Safe self-reload after OTA if script changed on disk AND Port 22 is closed (zero active SSH sessions)
        if ($scriptMtimeUtc -and $PSCommandPath -and (Test-Path $PSCommandPath) -and -not (Test-LocalSshPort22)) {
          try {
            $curMtime = (Get-Item $PSCommandPath).LastWriteTimeUtc
            if ($curMtime -ne $scriptMtimeUtc) {
              Write-WatchdogLog "INFO" "Detected updated remote-ssh-tunnel.ps1 while Port 22 is closed - exiting for Scheduled Task reload"
              try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
              exit 0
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
    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid 0 -Mode "stopped" -RemoteUrl $currentUrl -Hostname $currentHost -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg
    Send-RemoteAccessReport -EnvMap $envMap -Mode "stopped" -RemoteUrl $currentUrl -Hostname $currentHost -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg
  } catch {
    $failCount += 1
    $errMsg = "Watchdog error: $($_.Exception.Message)"
    Write-WatchdogLog "ERROR" $errMsg
    Write-RemoteSshState -StateFilePath $stateFile -CloudflaredPid 0 -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg
    Send-RemoteAccessReport -EnvMap $envMap -Mode "stopped" -Running $false -SshdStatus $sshdStatus -SshUser $sshUser -ErrorMessage $errMsg
  } finally {
    try {
      if ($proc -and -not $proc.HasExited) {
        $proc.Kill()
      }
      if ($proc) { $proc.Dispose() }
    } catch {}
  }

  $idx = [Math]::Min([Math]::Max($failCount - 1, 0), $BackoffSeconds.Length - 1)
  $delaySec = $BackoffSeconds[$idx]
  Write-WatchdogLog "INFO" "Restarting SSH tunnel in ${delaySec}s (attempt #$failCount)..."
  Start-Sleep -Seconds $delaySec
}
