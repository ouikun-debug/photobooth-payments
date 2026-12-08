# UTF-8 BOM required for Windows PowerShell 5.1
# Shared OpenSSH policy helpers (SSOT for ProvisionAll / Doctor / heal interpretation).
# Dot-source after openssh-heal.ps1 so Read-LastSshdHealReport / Test-LocalSshPort22 exist.

function Test-OpenSshServiceHealthy {
  param([string]$RepoRootHint = "")
  $portOk = $false
  try { $portOk = [bool](Test-LocalSshPort22) } catch { $portOk = $false }
  $svc = Get-Service -Name "sshd" -ErrorAction SilentlyContinue
  $svcRunning = [bool]($svc -and $svc.Status -eq "Running")
  $heal = $null
  try { $heal = Read-LastSshdHealReport -RepoRootHint $RepoRootHint } catch {}
  $fallbackOnly = [bool]($heal -and $heal.sshdMode -eq "managed_fallback" -and $portOk)
  return @{
    port22 = $portOk
    serviceRunning = $svcRunning
    managedFallbackOnly = $fallbackOnly
    serviceHealthy = [bool]($svcRunning -and $portOk -and -not $fallbackOnly)
    sshdMode = if ($fallbackOnly) { "managed_fallback" } elseif ($svcRunning -and $portOk) { "service" } else { "failed" }
    heal = $heal
  }
}

function Get-OpenSshProvisionOutcome {
  param(
    [hashtable]$Health,
    [int]$DoctorFail = 0,
    [bool]$TunnelOk = $false
  )
  # Fail-closed: managed_fallback is operational WARN, not ProvisionAll success.
  $serviceOk = [bool]($Health -and $Health.serviceHealthy)
  $ok = $serviceOk -and $TunnelOk -and ($DoctorFail -le 0)
  $warnFallback = [bool]($Health -and $Health.managedFallbackOnly)
  return @{
    ok = $ok
    exitCode = if ($ok) { 0 } else { 1 }
    warnFallback = $warnFallback
    message = if ($ok) {
      "ProvisionAll completed successfully (sshd service + RemoteSSH Doctor PASS)"
    } elseif ($warnFallback) {
      "ProvisionAll FAIL: sshd managed_fallback only (Windows service not healthy); investigate SCM 7009"
    } else {
      "ProvisionAll FAIL (sshd serviceHealthy=$serviceOk, tunnel=$TunnelOk, doctorFail=$DoctorFail)"
    }
  }
}
