# Photo Booth Studio — Single OpenSSH Healer (SSOT)
# Dot-sourced by windows-bootstrap.ps1 and remote-ssh-tunnel.ps1.
# State machine: Detect -> CaptureDiag -> QuarantineDuplicate -> ResetProgramData
#                -> ConfigureService -> Start -> VerifyPort22 -> WriteReport
#                -> (optional) managed_fallback loopback sshd -D on Event 7009

$script:LastSshdDiagnosticError = ""
$script:LastSshdHealReport = $null
$script:OpenSshHealUtf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:SshdFallbackProcess = $null
$script:SshdFallbackPid = 0

function Write-OpenSshHealLog {
  param([string]$Level = "INFO", [string]$Message = "")
  if (Get-Command Write-WatchdogLog -ErrorAction SilentlyContinue) {
    Write-WatchdogLog -Level $Level -Message $Message
    return
  }
  if ($Level -eq "WARN" -and (Get-Command Write-Warn -ErrorAction SilentlyContinue)) {
    Write-Warn $Message
    return
  }
  if ($Level -eq "OK" -and (Get-Command Write-Ok -ErrorAction SilentlyContinue)) {
    Write-Ok $Message
    return
  }
  if (Get-Command Write-Info -ErrorAction SilentlyContinue) {
    Write-Info $Message
    return
  }
  Write-Host "[$Level] $Message"
}

function Test-OpenSshHealIsAdmin {
  if (Get-Command Test-IsAdministrator -ErrorAction SilentlyContinue) {
    return [bool](Test-IsAdministrator)
  }
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

function Test-LocalSshPort22 {
  try {
    $tcp = New-Object System.Net.Sockets.TcpClient
    $iar = $tcp.BeginConnect("127.0.0.1", 22, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(1500, $false)
    if ($ok -and $tcp.Connected) {
      $tcp.EndConnect($iar)
      $tcp.Close()
      return $true
    }
    $tcp.Close()
  } catch {}
  return $false
}

function Resolve-OpenSshHealDataDir {
  param([string]$RepoRootHint = "")
  $root = $RepoRootHint
  if (-not $root -and $script:RepoRoot) { $root = [string]$script:RepoRoot }
  if (-not $root -and $PSScriptRoot) {
    $root = Split-Path -Parent $PSScriptRoot
  }
  if (-not $root) { $root = (Get-Location).Path }
  $bridgeDir = Join-Path $root "data\bridge"
  if (-not (Test-Path $bridgeDir)) {
    New-Item -ItemType Directory -Path $bridgeDir -Force -ErrorAction SilentlyContinue | Out-Null
  }
  return $bridgeDir
}

function Get-OpenSshServiceBinPath {
  $serviceBinPath = $null
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    $qcOut = (& sc.exe qc sshd 2>$null | Out-String)
    if ($qcOut -match 'BINARY_PATH_NAME\s*:\s*(.+)') {
      $rawBin = $Matches[1].Trim()
      if ($rawBin -match '^"([^"]+)"') { $serviceBinPath = $Matches[1] }
      else { $serviceBinPath = ($rawBin -split "\s+")[0] }
    }
  } catch {} finally {
    $ErrorActionPreference = $prevEap
  }
  if (-not $serviceBinPath) {
    try {
      $cimSvc = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
      if ($cimSvc -and $cimSvc.PathName) {
        $rp = $cimSvc.PathName.Trim()
        if ($rp -match '^"([^"]+)"') { $serviceBinPath = $Matches[1] }
        else { $serviceBinPath = ($rp -split "\s+")[0] }
      }
    } catch {}
  }
  return $serviceBinPath
}

function Get-OpenSshInstallationState {
  $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  $inboxExe = Join-Path $env:SystemRoot "System32\OpenSSH\sshd.exe"
  $msiExe = Join-Path $env:ProgramFiles "OpenSSH\sshd.exe"
  $hasInbox = Test-Path $inboxExe
  $hasWin32 = Test-Path $msiExe
  $serviceBinPath = if ($svc) { Get-OpenSshServiceBinPath } else { $null }

  $servicePointsWin32 = $false
  $servicePointsInbox = $false
  if ($serviceBinPath) {
    $norm = $serviceBinPath.Replace("/", "\").ToLowerInvariant()
    if ($norm -like "*\program files\openssh\sshd.exe") { $servicePointsWin32 = $true }
    if ($norm -like "*\system32\openssh\sshd.exe") { $servicePointsInbox = $true }
  }

  # Real conflict: Inbox + Win32 folder AND service still points at Win32 (or ambiguous/missing).
  # Leftover Win32 folder while service cleanly points Inbox is "HasWin32OnDisk" only — quarantine still recommended.
  $hasDuplicate = [bool](
    $hasInbox -and $hasWin32 -and (
      $servicePointsWin32 -or (-not $serviceBinPath) -or (-not $servicePointsInbox)
    )
  )

  $port22OwnerPid = $null
  $port22OwnerName = $null
  try {
    $conn = Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($conn -and $conn.OwningProcess -gt 0) {
      $port22OwnerPid = [int]$conn.OwningProcess
      $ownerProc = Get-Process -Id $port22OwnerPid -ErrorAction SilentlyContinue
      if ($ownerProc) { $port22OwnerName = $ownerProc.ProcessName }
    }
  } catch {}

  $startName = $null
  $startMode = $null
  try {
    $cim = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
    if ($cim) {
      $startName = [string]$cim.StartName
      $startMode = [string]$cim.StartMode
    }
  } catch {}

  return @{
    ServiceExists     = [bool]$svc
    ServiceStatus     = if ($svc) { [string]$svc.Status } else { "NotInstalled" }
    ServiceBinPath    = $serviceBinPath
    StartName         = $startName
    StartMode         = $startMode
    HasInboxOpenSsh   = $hasInbox
    InboxExe          = $inboxExe
    HasWin32OpenSsh   = $hasWin32
    Win32Exe          = $msiExe
    HasWin32OnDisk    = $hasWin32
    ServicePointsWin32 = $servicePointsWin32
    ServicePointsInbox = $servicePointsInbox
    HasDuplicate      = $hasDuplicate
    Port22OwnerPid    = $port22OwnerPid
    Port22OwnerName   = $port22OwnerName
  }
}

function Stop-StuckSshdService {
  $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  if (-not $svc) { return }
  if ($svc.Status -ne "StartPending" -and $svc.Status -ne "StopPending") { return }

  Write-OpenSshHealLog "WARN" "sshd stuck in $($svc.Status) - clearing stuck process"
  $stuckPid = 0
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    $qOut = (& sc.exe queryex sshd 2>$null | Out-String)
    if ($qOut -match 'PID\s*:\s*(\d+)') {
      $stuckPid = [int]$Matches[1]
    }
  } catch {} finally {
    $ErrorActionPreference = $prevEap
  }
  if ($stuckPid -le 0) {
    try {
      $cim = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
      if ($cim -and [int]$cim.ProcessId -gt 0) { $stuckPid = [int]$cim.ProcessId }
    } catch {}
  }
  if ($stuckPid -gt 0) {
    Stop-Process -Id $stuckPid -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  } else {
    $prevEap2 = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      & sc.exe stop sshd 2>$null | Out-Null
    } finally {
      $ErrorActionPreference = $prevEap2
    }
    Start-Sleep -Seconds 2
  }
}

function Ensure-SshdFirewallRule {
  $created = $false
  try {
    $fw = Get-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue
    if (-not $fw) {
      New-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -DisplayName "OpenSSH Server (sshd)" -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 -Profile Any -ErrorAction Stop | Out-Null
      $created = $true
    } else {
      Enable-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue | Out-Null
      $created = $true
    }
  } catch {
    Write-OpenSshHealLog "WARN" "Get-NetFirewallRule unavailable - falling back to netsh advfirewall"
  }
  if (-not $created) {
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      & netsh.exe advfirewall firewall delete rule name="OpenSSH-Server-In-TCP" 2>$null | Out-Null
      & netsh.exe advfirewall firewall add rule name="OpenSSH-Server-In-TCP" dir=in action=allow protocol=TCP localport=22 profile=any enable=yes | Out-Null
      $created = ($LASTEXITCODE -eq 0)
    } catch {
      Write-OpenSshHealLog "WARN" "netsh firewall rule failed: $($_.Exception.Message)"
    } finally {
      $ErrorActionPreference = $prevEap
    }
  }
  return $created
}

function Get-SshdScmEvents {
  param([int]$MaxEvents = 8)
  $ids = @(7000, 7009, 7023, 7024)
  $out = New-Object System.Collections.Generic.List[object]
  try {
    $evts = @(Get-WinEvent -FilterHashtable @{
      LogName      = "System"
      ProviderName = "Service Control Manager"
      Id           = $ids
    } -MaxEvents 40 -ErrorAction SilentlyContinue)
    foreach ($ev in $evts) {
      if (-not $ev) { continue }
      $msg = if ($ev.Message) { ($ev.Message -replace "\s+", " ").Trim() } else { "" }
      if ($msg -notmatch "sshd|OpenSSH") { continue }
      $out.Add([ordered]@{
        id        = [int]$ev.Id
        timeCreated = $ev.TimeCreated.ToUniversalTime().ToString("o")
        message   = if ($msg.Length -gt 220) { $msg.Substring(0, 220) } else { $msg }
      })
      if ($out.Count -ge $MaxEvents) { break }
    }
  } catch {}
  return @($out)
}

function Invoke-SshdForegroundProbe {
  param(
    [string]$SshdExe,
    [int]$Port = 2222,
    [int]$TimeoutSec = 3
  )
  $result = [ordered]@{
    ok       = $false
    exitCode = $null
    stdout   = ""
    stderr   = ""
    timedOut = $false
    command  = ""
  }
  if (-not $SshdExe -or -not (Test-Path $SshdExe)) {
    $result.stderr = "sshd.exe not found for foreground probe"
    return [pscustomobject]$result
  }

  $result.command = "`"$SshdExe`" -d -e -p $Port"
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $SshdExe
  $psi.Arguments = "-d -e -p $Port"
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  try {
    [void]$proc.Start()
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while (-not $proc.HasExited -and (Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 200
    }
    if (-not $proc.HasExited) {
      $result.timedOut = $true
      try { $proc.Kill() } catch {}
      Start-Sleep -Milliseconds 300
    }
    $stdout = ""
    $stderr = ""
    try { $stdout = $proc.StandardOutput.ReadToEnd() } catch {}
    try { $stderr = $proc.StandardError.ReadToEnd() } catch {}
    $result.stdout = (($stdout -replace "\s+", " ").Trim())
    $result.stderr = (($stderr -replace "\s+", " ").Trim())
    if ($result.stdout.Length -gt 400) { $result.stdout = $result.stdout.Substring(0, 400) }
    if ($result.stderr.Length -gt 400) { $result.stderr = $result.stderr.Substring(0, 400) }
    try { $result.exitCode = $proc.ExitCode } catch {}
    # Timed-out debug listen usually means binary started (good for SCM hang diagnosis)
    $result.ok = $result.timedOut -or ($result.exitCode -eq 0) -or ($result.stderr -match "Server listening|Debug mode")
  } catch {
    $result.stderr = $_.Exception.Message
  } finally {
    try { if (-not $proc.HasExited) { $proc.Kill() } } catch {}
    try { $proc.Dispose() } catch {}
  }
  return [pscustomobject]$result
}

function Get-SshdFailureDiagnostics {
  param(
    [string]$SshdExe = "",
    [object]$ExceptionObj = $null,
    [switch]$IncludeProbe
  )
  $parts = New-Object System.Collections.Generic.List[string]
  $sshdTestOut = ""
  $sshdTestExit = $null
  $eventMsgs = New-Object System.Collections.Generic.List[string]
  $scmEvents = @()
  $probe = $null

  if ($ExceptionObj) {
    try {
      $inner = $ExceptionObj.InnerException
      while ($inner -and $inner.InnerException) { $inner = $inner.InnerException }
      if ($inner -and $inner.Message) {
        $parts.Add("Inner: $($inner.Message.Trim())")
      } elseif ($ExceptionObj.Message) {
        $parts.Add("Err: $($ExceptionObj.Message.Trim())")
      }
    } catch {}
  }

  $resolvedExe = $SshdExe
  if (-not $resolvedExe -or -not (Test-Path $resolvedExe)) {
    try {
      $cimD = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
      if ($cimD -and $cimD.PathName) {
        if ($cimD.PathName -match '^"([^"]+)"') { $resolvedExe = $Matches[1] } else { $resolvedExe = ($cimD.PathName -split "\s+")[0] }
      }
    } catch {}
  }
  if (-not $resolvedExe -or -not (Test-Path $resolvedExe)) {
    $inbox = Join-Path $env:SystemRoot "System32\OpenSSH\sshd.exe"
    if (Test-Path $inbox) { $resolvedExe = $inbox }
  }

  if ($resolvedExe -and (Test-Path $resolvedExe)) {
    $prevEap = $ErrorActionPreference
    try {
      $ErrorActionPreference = "Continue"
      $sshdTestOut = (& $resolvedExe -t 2>&1 | Out-String).Trim()
      $sshdTestExit = $LASTEXITCODE
      if ($sshdTestOut) {
        $oneLine = ($sshdTestOut -replace "\s+", " ").Trim()
        Write-OpenSshHealLog "WARN" "sshd -t output: $oneLine"
        $parts.Add("sshd -t: $oneLine")
      }
    } catch {} finally {
      $ErrorActionPreference = $prevEap
    }
  }

  # Prefer System SCM events 7000/7009/7023/7024 for service start hang (columboo Event 7009)
  $scmEvents = @(Get-SshdScmEvents -MaxEvents 5)
  foreach ($ev in $scmEvents) {
    $eventMsgs.Add("[SCM:$($ev.id)] $($ev.message)")
  }

  try {
    $evts = @(Get-WinEvent -LogName "OpenSSH/Operational" -MaxEvents 3 -ErrorAction SilentlyContinue)
    foreach ($ev in $evts) {
      if ($ev -and $ev.Message) {
        $m = ($ev.Message -replace "\s+", " ").Trim()
        if ($m.Length -gt 140) { $m = $m.Substring(0, 140) }
        $eventMsgs.Add("[$($ev.Id)] $m")
      }
    }
  } catch {}

  if ($eventMsgs.Count -gt 0) {
    $evJoined = ($eventMsgs -join "; ")
    Write-OpenSshHealLog "WARN" "OpenSSH/SCM Event Log: $evJoined"
    $parts.Add("Events: $evJoined")
  }

  $hasScmTimeout = [bool](@($scmEvents | Where-Object { $_.id -eq 7009 }).Count -gt 0)
  if ($IncludeProbe -or $hasScmTimeout) {
    $probe = Invoke-SshdForegroundProbe -SshdExe $resolvedExe -Port 2222 -TimeoutSec 3
    if ($probe) {
      $probeLine = "probe(ok=$($probe.ok), timedOut=$($probe.timedOut), exit=$($probe.exitCode))"
      if ($probe.stderr) { $probeLine += " stderr=$($probe.stderr)" }
      elseif ($probe.stdout) { $probeLine += " stdout=$($probe.stdout)" }
      $parts.Add($probeLine)
    }
  }

  $summary = ($parts -join " | ")
  if ($summary.Length -gt 340) { $summary = $summary.Substring(0, 340) }
  $script:LastSshdDiagnosticError = $summary
  return [pscustomobject]@{
    Summary         = $summary
    SshdTestOutput  = $sshdTestOut
    SshdTestExitCode = $sshdTestExit
    EventLogErrors  = @($eventMsgs)
    ScmEvents       = @($scmEvents)
    HasScmTimeout   = $hasScmTimeout
    ForegroundProbe = $probe
    SshdExe         = $resolvedExe
  }
}

function Write-LastSshdHealReport {
  param(
    [hashtable]$Report,
    [string]$RepoRootHint = ""
  )
  $dataDir = Resolve-OpenSshHealDataDir -RepoRootHint $RepoRootHint
  $path = Join-Path $dataDir "last-sshd-heal.json"
  try {
    $json = ($Report | ConvertTo-Json -Depth 8) + "`n"
    $tmp = "$path.tmp"
    [System.IO.File]::WriteAllText($tmp, $json, $script:OpenSshHealUtf8NoBom)
    Move-Item -Path $tmp -Destination $path -Force
    $script:LastSshdHealReport = $Report
  } catch {
    Write-OpenSshHealLog "WARN" "Failed to write last-sshd-heal.json: $($_.Exception.Message)"
  }
  return $path
}

function Read-LastSshdHealReport {
  param([string]$RepoRootHint = "")
  $dataDir = Resolve-OpenSshHealDataDir -RepoRootHint $RepoRootHint
  $path = Join-Path $dataDir "last-sshd-heal.json"
  if (-not (Test-Path $path)) { return $null }
  try {
    return (Get-Content -Path $path -Raw -Encoding UTF8 | ConvertFrom-Json)
  } catch {
    return $null
  }
}

function Invoke-QuarantineWin32OpenSsh {
  param([switch]$ApproveRemoval)
  if (-not (Test-OpenSshHealIsAdmin)) { return $false }
  $win32Dir = Join-Path $env:ProgramFiles "OpenSSH"
  if (-not (Test-Path $win32Dir)) { return $true }

  if (-not $ApproveRemoval) {
    Write-OpenSshHealLog "WARN" "Win32 OpenSSH folder present at $win32Dir (quarantine requires -AutoApprove)"
    return $false
  }

  $stamp = (Get-Date).ToString("yyyyMMddHHmmss")
  $bak = Join-Path $env:ProgramFiles ("OpenSSH.bak-" + $stamp)
  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    $uninst = Join-Path $win32Dir "uninstall-sshd.ps1"
    if (Test-Path $uninst) {
      Write-OpenSshHealLog "INFO" "Running uninstall-sshd.ps1 before quarantine"
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $uninst 2>$null | Out-Null
    }
    if (Test-Path $win32Dir) {
      Rename-Item -Path $win32Dir -NewName ("OpenSSH.bak-" + $stamp) -Force -ErrorAction SilentlyContinue
      if (Test-Path $win32Dir) {
        # Rename failed (file locks) — try Move-Item
        Move-Item -Path $win32Dir -Destination $bak -Force -ErrorAction SilentlyContinue
      }
    }
    if (Test-Path $win32Dir) {
      Write-OpenSshHealLog "WARN" "Could not quarantine $win32Dir (still present)"
      return $false
    }
    Write-OpenSshHealLog "OK" "Quarantined Win32 OpenSSH to $bak"
    return $true
  } catch {
    Write-OpenSshHealLog "WARN" "Quarantine Win32 OpenSSH failed: $($_.Exception.Message)"
    return $false
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Reset-OpenSshProgramData {
  param([string]$SshdExe)
  $sshProgData = Join-Path $env:ProgramData "ssh"
  $sshLogsDir = Join-Path $sshProgData "logs"
  $sshdCfg = Join-Path $sshProgData "sshd_config"
  $sshdBak = Join-Path $sshProgData "sshd_config.bak"
  $exeDir = if ($SshdExe) { Split-Path -Path $SshdExe -Parent } else { $null }

  if (-not (Test-Path $sshProgData)) { New-Item -ItemType Directory -Path $sshProgData -Force | Out-Null }
  if (-not (Test-Path $sshLogsDir)) { New-Item -ItemType Directory -Path $sshLogsDir -Force | Out-Null }

  $pidFile = Join-Path $sshProgData "sshd.pid"
  if (Test-Path $pidFile) { Remove-Item -Path $pidFile -Force -ErrorAction SilentlyContinue }

  if (Test-Path $sshdCfg) {
    Copy-Item -Path $sshdCfg -Destination $sshdBak -Force -ErrorAction SilentlyContinue
  }
  $defaultCfgPath = if ($exeDir) { Join-Path $exeDir "sshd_config_default" } else { $null }
  if ($defaultCfgPath -and (Test-Path $defaultCfgPath)) {
    Copy-Item -Path $defaultCfgPath -Destination $sshdCfg -Force -ErrorAction SilentlyContinue
  } else {
    $minimalCfg = "Port 22`r`nPubkeyAuthentication yes`r`nPasswordAuthentication yes`r`nAuthorizedKeysFile .ssh/authorized_keys`r`nSubsystem sftp sftp-server.exe`r`n`r`nMatch Group administrators`r`n       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys`r`n"
    [System.IO.File]::WriteAllText($sshdCfg, $minimalCfg, $script:OpenSshHealUtf8NoBom)
  }

  $keygenExe = if ($exeDir -and (Test-Path (Join-Path $exeDir "ssh-keygen.exe"))) {
    Join-Path $exeDir "ssh-keygen.exe"
  } else {
    $cmd = Get-Command ssh-keygen.exe -ErrorAction SilentlyContinue
    if ($cmd) { $cmd.Source } else { $null }
  }
  $existingHostKeys = @(Get-ChildItem $sshProgData -File -Filter "ssh_host_*_key" -ErrorAction SilentlyContinue | Where-Object { $_.Length -ge 64 })
  if ($existingHostKeys.Count -eq 0 -and $keygenExe) {
    foreach ($badKey in (Get-ChildItem $sshProgData -File -Filter "ssh_host_*_key*" -ErrorAction SilentlyContinue)) {
      if ($badKey.Length -lt 64) { Remove-Item -Path $badKey.FullName -Force -ErrorAction SilentlyContinue }
    }
    & $keygenExe -A 2>$null | Out-Null
    $afterKeys = @(Get-ChildItem $sshProgData -File -Filter "ssh_host_*_key" -ErrorAction SilentlyContinue | Where-Object { $_.Length -ge 64 })
    if ($afterKeys.Count -eq 0) {
      foreach ($kt in @("rsa", "ecdsa", "ed25519")) {
        $kPath = Join-Path $sshProgData "ssh_host_${kt}_key"
        if (-not (Test-Path $kPath)) {
          & $keygenExe -t $kt -f $kPath -N "" -q 2>$null | Out-Null
        }
      }
    }
  }

  # SID-only icacls (locale-independent)
  & icacls.exe $sshProgData /grant "*S-1-5-18:(OI)(CI)F" /grant "*S-1-5-32-544:(OI)(CI)F" 2>$null | Out-Null
  & icacls.exe $sshLogsDir /grant "*S-1-5-18:(OI)(CI)F" /grant "*S-1-5-32-544:(OI)(CI)F" 2>$null | Out-Null
  if (Test-Path $sshdCfg) {
    & icacls.exe $sshdCfg /inheritance:r /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F" /grant "*S-1-5-11:R" 2>$null | Out-Null
  }
  foreach ($privKey in (Get-ChildItem $sshProgData -File -Filter "ssh_host_*_key" -ErrorAction SilentlyContinue)) {
    & icacls.exe $privKey.FullName /inheritance:r /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F" 2>$null | Out-Null
  }
  $adminAuthKeys = Join-Path $sshProgData "administrators_authorized_keys"
  if (Test-Path $adminAuthKeys) {
    & icacls.exe $adminAuthKeys /inheritance:r /grant "*S-1-5-18:F" /grant "*S-1-5-32-544:F" 2>$null | Out-Null
  }
}

function Stop-SshdManagedFallback {
  if ($script:SshdFallbackProcess -and -not $script:SshdFallbackProcess.HasExited) {
    try { $script:SshdFallbackProcess.Kill() } catch {}
  }
  if ($script:SshdFallbackPid -gt 0) {
    try { Stop-Process -Id $script:SshdFallbackPid -Force -ErrorAction SilentlyContinue } catch {}
  }
  # Also kill any leftover loopback-only sshd we may have orphaned
  try {
    $conns = @(Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue)
    foreach ($c in $conns) {
      if ($c.LocalAddress -ne "127.0.0.1") { continue }
      $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
      if ($p -and $p.ProcessName -match '^sshd$') {
        $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
        $svcPid = 0
        try {
          $cim = Get-CimInstance Win32_Service -Filter "Name='sshd'" -ErrorAction SilentlyContinue
          if ($cim) { $svcPid = [int]$cim.ProcessId }
        } catch {}
        if ($svcPid -gt 0 -and $svcPid -eq $p.Id) { continue }
        if ($svc -and $svc.Status -eq "Running" -and $svcPid -eq $p.Id) { continue }
      }
    }
  } catch {}
  $script:SshdFallbackProcess = $null
  $script:SshdFallbackPid = 0
}

function Start-SshdManagedFallback {
  param([string]$SshdExe)
  if (-not $SshdExe -or -not (Test-Path $SshdExe)) { return $false }
  if (-not (Test-OpenSshHealIsAdmin)) { return $false }

  Stop-SshdManagedFallback
  Stop-StuckSshdService
  Stop-Service -Name "sshd" -Force -ErrorAction SilentlyContinue

  # Ensure nothing else owns :22 before loopback fallback
  try {
    $owners = @(Get-NetTCPConnection -LocalPort 22 -State Listen -ErrorAction SilentlyContinue)
    foreach ($o in $owners) {
      if ($o.OwningProcess -gt 0) {
        Stop-Process -Id $o.OwningProcess -Force -ErrorAction SilentlyContinue
      }
    }
    Start-Sleep -Milliseconds 400
  } catch {}

  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $SshdExe
  $psi.Arguments = '-D -o "ListenAddress=127.0.0.1"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  try {
    [void]$proc.Start()
    $script:SshdFallbackProcess = $proc
    $script:SshdFallbackPid = $proc.Id
    $deadline = (Get-Date).AddSeconds(4)
    while ((Get-Date) -lt $deadline) {
      if (Test-LocalSshPort22) {
        Write-OpenSshHealLog "WARN" "Started managed_fallback loopback sshd -D (PID $($proc.Id)) — Windows sshd service still broken"
        return $true
      }
      if ($proc.HasExited) { break }
      Start-Sleep -Milliseconds 250
    }
    Write-OpenSshHealLog "WARN" "managed_fallback sshd -D started but port 22 not listening yet"
    return (Test-LocalSshPort22)
  } catch {
    Write-OpenSshHealLog "WARN" "managed_fallback start failed: $($_.Exception.Message)"
    return $false
  }
}

function Test-SshdManagedFallbackAlive {
  if ($script:SshdFallbackPid -gt 0) {
    $p = Get-Process -Id $script:SshdFallbackPid -ErrorAction SilentlyContinue
    if ($p -and -not $p.HasExited) { return $true }
  }
  if ($script:SshdFallbackProcess -and -not $script:SshdFallbackProcess.HasExited) { return $true }
  return $false
}

function Invoke-SshdDeepRecovery {
  param(
    [string]$SshdExe = "",
    [object]$TriggerException = $null
  )
  if (-not (Test-OpenSshHealIsAdmin)) { return $false }

  $inboxExe = Join-Path $env:SystemRoot "System32\OpenSSH\sshd.exe"
  $win32Exe = Join-Path $env:ProgramFiles "OpenSSH\sshd.exe"
  $exe = $SshdExe
  if (-not $exe -or -not (Test-Path $exe)) {
    if (Test-Path $inboxExe) { $exe = $inboxExe } elseif (Test-Path $win32Exe) { $exe = $win32Exe }
  }
  if (-not $exe -or -not (Test-Path $exe)) {
    Get-SshdFailureDiagnostics -SshdExe "" -ExceptionObj $TriggerException -IncludeProbe | Out-Null
    return $false
  }

  Write-OpenSshHealLog "WARN" "Running deep OpenSSH config & host-key ACL recovery ($exe)"
  Get-SshdFailureDiagnostics -SshdExe $exe -ExceptionObj $TriggerException | Out-Null

  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    Stop-StuckSshdService
    Stop-Service -Name "sshd" -Force -ErrorAction SilentlyContinue
    Reset-OpenSshProgramData -SshdExe $exe
    & sc.exe config sshd binPath= "`"$exe`"" start= auto obj= LocalSystem 2>$null | Out-Null
    Set-Service -Name "sshd" -StartupType Automatic -ErrorAction SilentlyContinue
    Ensure-SshdFirewallRule | Out-Null

    $postCfgTest = (& $exe -t 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -and $postCfgTest) {
      Write-OpenSshHealLog "WARN" "Post-reset sshd -t still reported: $postCfgTest"
    }

    $startErr = $null
    try {
      Start-Service -Name "sshd" -ErrorAction Stop
    } catch {
      $startErr = $_.Exception
      Write-OpenSshHealLog "WARN" "Post-recovery Start-Service sshd failed: $($_.Exception.Message)"
    }

    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
      $svcChk = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
      if ($svcChk -and $svcChk.Status -eq "Running" -and (Test-LocalSshPort22)) {
        $script:LastSshdDiagnosticError = ""
        Write-OpenSshHealLog "OK" "Deep OpenSSH recovery succeeded: Running + Port22"
        return $true
      }
      Start-Sleep -Milliseconds 500
    }

    Get-SshdFailureDiagnostics -SshdExe $exe -ExceptionObj $startErr -IncludeProbe | Out-Null
    return $false
  } finally {
    $ErrorActionPreference = $prevEap
  }
}

function Resolve-DuplicateOpenSshConflict {
  param(
    [switch]$ApproveRemoval,
    [switch]$AutoApprove
  )
  if (-not (Test-OpenSshHealIsAdmin)) { return $false }

  $approve = [bool]($ApproveRemoval -or $AutoApprove)
  $state = Get-OpenSshInstallationState
  $port22Conflict = ($state.Port22OwnerName -and $state.Port22OwnerName -notmatch '^sshd$')
  $needsCleanup = $state.HasDuplicate -or $state.HasWin32OnDisk -or $port22Conflict
  if (-not $needsCleanup) { return $false }

  $desc = if ($state.HasDuplicate -or $state.HasWin32OnDisk) {
    "Detected conflicting OpenSSH installs (Inbox + Win32 folder) — will keep Inbox and quarantine Win32"
  } else {
    "Detected another process ($($state.Port22OwnerName) PID $($state.Port22OwnerPid)) occupying TCP port 22"
  }
  Write-OpenSshHealLog "WARN" $desc

  if (-not $approve) {
    if ($script:NonInteractive -or $NonInteractive) {
      Write-OpenSshHealLog "WARN" "Skipping duplicate OpenSSH removal in NonInteractive mode (requires -AutoApprove)"
      return $false
    }
    if (Get-Command Read-Host -ErrorAction SilentlyContinue) {
      $ans = (Read-Host "  Duplicate/conflicting OpenSSH detected. Remove Win32-OpenSSH and keep ONE clean Inbox sshd? [Y/n]").Trim().ToLower()
      $approve = ($ans -ne "n")
    }
  }
  if (-not $approve) {
    Write-OpenSshHealLog "INFO" "User skipped duplicate OpenSSH cleanup"
    return $false
  }

  $prevEap = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    Stop-StuckSshdService
    Stop-Service -Name "sshd" -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1

    if ($state.HasInboxOpenSsh) {
      Invoke-QuarantineWin32OpenSsh -ApproveRemoval | Out-Null
      $svcNow = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
      if ($svcNow) {
        & sc.exe config sshd binPath= "`"$($state.InboxExe)`"" start= auto obj= LocalSystem 2>$null | Out-Null
      } else {
        & sc.exe create sshd binPath= "`"$($state.InboxExe)`"" start= auto obj= LocalSystem DisplayName= "OpenSSH SSH Server" 2>$null | Out-Null
      }
      Write-OpenSshHealLog "OK" "Configured clean single sshd service pointing to $($state.InboxExe)"
    }
  } catch {
    Write-OpenSshHealLog "WARN" "Duplicate OpenSSH cleanup warning: $($_.Exception.Message)"
  } finally {
    $ErrorActionPreference = $prevEap
  }

  return (Repair-OpenSshServerAndStart)
}

function Repair-OpenSshServerAndStart {
  $script:LastSshdDiagnosticError = ""
  $isAdmin = Test-OpenSshHealIsAdmin
  $sshdSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  if (-not $sshdSvc) { return $false }

  $state = Get-OpenSshInstallationState
  $sshdExe = $state.ServiceBinPath
  if (-not $sshdExe -or -not (Test-Path $sshdExe)) {
    if ($state.HasInboxOpenSsh) { $sshdExe = $state.InboxExe }
    elseif ($state.HasWin32OpenSsh) { $sshdExe = $state.Win32Exe }
  }

  if ($isAdmin) {
    try {
      $goodSshd = if ($state.HasInboxOpenSsh) { $state.InboxExe } elseif ($state.HasWin32OpenSsh) { $state.Win32Exe } else { $null }
      if ($goodSshd -and (-not $sshdExe -or -not (Test-Path $sshdExe))) {
        & sc.exe config sshd binPath= "`"$goodSshd`"" start= auto obj= LocalSystem 2>$null | Out-Null
        $sshdExe = $goodSshd
      } else {
        & sc.exe config sshd start= auto 2>$null | Out-Null
        if ($sshdExe -ieq $state.InboxExe) {
          & sc.exe config sshd obj= LocalSystem 2>$null | Out-Null
        }
      }

      Reset-OpenSshProgramData -SshdExe $sshdExe
      Set-Service -Name "sshd" -StartupType Automatic -ErrorAction SilentlyContinue
      Ensure-SshdFirewallRule | Out-Null

      if ($sshdExe -and (Test-Path $sshdExe)) {
        $prevEap2 = $ErrorActionPreference
        try {
          $ErrorActionPreference = "Continue"
          $cfgTestOut = (& $sshdExe -t 2>&1 | Out-String).Trim()
          if ($LASTEXITCODE -ne 0) {
            Write-OpenSshHealLog "WARN" "sshd -t failed (exit $LASTEXITCODE): $cfgTestOut"
            if (Invoke-SshdDeepRecovery -SshdExe $sshdExe) { return $true }
          }
        } finally {
          $ErrorActionPreference = $prevEap2
        }
      }
    } catch {
      Write-OpenSshHealLog "WARN" "OpenSSH configuration repair warning: $($_.Exception.Message)"
    }
  }

  if ($isAdmin) { Stop-StuckSshdService }

  $startExc = $null
  try {
    $svcNow = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
    if ($svcNow -and ($svcNow.Status -eq "StartPending" -or $svcNow.Status -eq "StopPending")) {
      Stop-StuckSshdService
      $svcNow = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
    }
    if ($svcNow -and $svcNow.Status -ne "Running") {
      Start-Service -Name "sshd" -ErrorAction Stop
      $waitUntil = (Get-Date).AddSeconds(5)
      while ((Get-Date) -lt $waitUntil) {
        $chk = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
        if ($chk -and $chk.Status -eq "Running" -and (Test-LocalSshPort22)) {
          $script:LastSshdDiagnosticError = ""
          Stop-SshdManagedFallback
          return $true
        }
        Start-Sleep -Milliseconds 500
      }
    }
  } catch {
    $startExc = $_.Exception
    Write-OpenSshHealLog "WARN" "Start-Service sshd failed: $($_.Exception.Message)"
  }

  $finalSvc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  if ($finalSvc -and $finalSvc.Status -eq "Running" -and (Test-LocalSshPort22)) {
    $script:LastSshdDiagnosticError = ""
    Stop-SshdManagedFallback
    return $true
  }

  if ($isAdmin) {
    if (Invoke-SshdDeepRecovery -SshdExe $sshdExe -TriggerException $startExc) {
      Stop-SshdManagedFallback
      return $true
    }
  } else {
    Get-SshdFailureDiagnostics -SshdExe $sshdExe -ExceptionObj $startExc -IncludeProbe | Out-Null
  }

  $finalSvc2 = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  return [bool]($finalSvc2 -and $finalSvc2.Status -eq "Running" -and (Test-LocalSshPort22))
}

function Invoke-OpenSshHeal {
  param(
    [switch]$AutoApprove,
    [switch]$AllowManagedFallback,
    [string]$RepoRootHint = "",
    [string]$Source = "heal"
  )

  $stepsTried = New-Object System.Collections.Generic.List[string]
  $isAdmin = Test-OpenSshHealIsAdmin
  $stepsTried.Add("detect")
  $state = Get-OpenSshInstallationState
  $sshdExe = if ($state.ServiceBinPath -and (Test-Path $state.ServiceBinPath)) {
    $state.ServiceBinPath
  } elseif ($state.HasInboxOpenSsh) {
    $state.InboxExe
  } elseif ($state.HasWin32OpenSsh) {
    $state.Win32Exe
  } else { $null }

  $report = [ordered]@{
    ok                = $false
    source            = $Source
    updatedAt         = (Get-Date).ToUniversalTime().ToString("o")
    isAdmin           = $isAdmin
    binPath           = $sshdExe
    startName         = $state.StartName
    startMode         = $state.StartMode
    serviceStatus     = $state.ServiceStatus
    port22            = $false
    hasDuplicate      = [bool]$state.HasDuplicate
    hasWin32OnDisk    = [bool]$state.HasWin32OnDisk
    sshdMode          = "service"
    stepsTried        = @()
    sshdTestOutput    = ""
    sshdTestExitCode  = $null
    scmEvents         = @()
    foregroundProbe   = $null
    diagnosticError   = ""
    fallbackRunning   = $false
    fallbackPid       = $null
  }

  if (-not $state.ServiceExists -and -not $sshdExe) {
    $report.diagnosticError = "OpenSSH Server (sshd) is not installed"
    $report.stepsTried = @($stepsTried)
    Write-LastSshdHealReport -Report $report -RepoRootHint $RepoRootHint | Out-Null
    $script:LastSshdDiagnosticError = $report.diagnosticError
    return [pscustomobject]$report
  }

  if ($isAdmin -and ($state.HasDuplicate -or $state.HasWin32OnDisk)) {
    $stepsTried.Add("quarantine_duplicate")
    Resolve-DuplicateOpenSshConflict -ApproveRemoval:$AutoApprove -AutoApprove:$AutoApprove | Out-Null
    $state = Get-OpenSshInstallationState
    if ($state.HasInboxOpenSsh) { $sshdExe = $state.InboxExe }
  }

  $stepsTried.Add("capture_diag_pre")
  $diagPre = Get-SshdFailureDiagnostics -SshdExe $sshdExe -IncludeProbe
  $report.sshdTestOutput = [string]$diagPre.SshdTestOutput
  $report.sshdTestExitCode = $diagPre.SshdTestExitCode
  $report.scmEvents = @($diagPre.ScmEvents)
  $report.foregroundProbe = $diagPre.ForegroundProbe

  $stepsTried.Add("configure_and_start")
  $startedOk = Repair-OpenSshServerAndStart
  $port22 = Test-LocalSshPort22
  $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  $svcRunning = [bool]($svc -and $svc.Status -eq "Running")

  if ($startedOk -and $svcRunning -and $port22) {
    Stop-SshdManagedFallback
    $report.ok = $true
    $report.sshdMode = "service"
    $report.serviceStatus = "Running"
    $report.port22 = $true
    $report.diagnosticError = ""
    $script:LastSshdDiagnosticError = ""
    $report.stepsTried = @($stepsTried)
    Write-LastSshdHealReport -Report $report -RepoRootHint $RepoRootHint | Out-Null
    return [pscustomobject]$report
  }

  $stepsTried.Add("capture_diag_post")
  $diagPost = Get-SshdFailureDiagnostics -SshdExe $sshdExe -IncludeProbe
  $report.sshdTestOutput = [string]$diagPost.SshdTestOutput
  $report.sshdTestExitCode = $diagPost.SshdTestExitCode
  $report.scmEvents = @($diagPost.ScmEvents)
  $report.foregroundProbe = $diagPost.ForegroundProbe
  $report.diagnosticError = [string]$diagPost.Summary
  $script:LastSshdDiagnosticError = $report.diagnosticError

  $has7009 = [bool]($diagPost.HasScmTimeout -or (@($diagPost.ScmEvents | Where-Object { $_.id -eq 7009 }).Count -gt 0))
  $probeOk = [bool]($diagPost.ForegroundProbe -and $diagPost.ForegroundProbe.ok)

  if ($AllowManagedFallback -and $isAdmin -and $sshdExe -and ($has7009 -or -not $svcRunning) -and ($probeOk -or $has7009)) {
    $stepsTried.Add("managed_fallback_loopback")
    # Verify binary can run foreground before committing to -D
    $canRun = $probeOk
    if (-not $canRun) {
      $quick = Invoke-SshdForegroundProbe -SshdExe $sshdExe -Port 2222 -TimeoutSec 3
      $report.foregroundProbe = $quick
      $canRun = [bool]$quick.ok
    }
    if ($canRun -and (Start-SshdManagedFallback -SshdExe $sshdExe)) {
      $report.ok = $true
      $report.sshdMode = "managed_fallback"
      $report.fallbackRunning = $true
      $report.fallbackPid = $script:SshdFallbackPid
      $report.port22 = Test-LocalSshPort22
      $report.serviceStatus = if ($svc) { [string]$svc.Status } else { "Stopped" }
      if (-not $report.diagnosticError) {
        $report.diagnosticError = "SCM Event 7009 / Start-Service hang — using loopback sshd -D fallback (WARN)"
      }
      $report.stepsTried = @($stepsTried)
      Write-LastSshdHealReport -Report $report -RepoRootHint $RepoRootHint | Out-Null
      return [pscustomobject]$report
    }
  }

  $report.ok = $false
  $report.port22 = Test-LocalSshPort22
  $report.serviceStatus = if ($svc) { [string]$svc.Status } else { "NotInstalled" }
  $report.sshdMode = "failed"
  $report.stepsTried = @($stepsTried)
  Write-LastSshdHealReport -Report $report -RepoRootHint $RepoRootHint | Out-Null
  return [pscustomobject]$report
}
