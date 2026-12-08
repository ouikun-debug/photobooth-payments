import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';

export const OTA_DEFERRED_EXIT_CODE = 2;

const DEFAULT_BACKOFF_SCHEDULE_MS = [
  2 * 60 * 1000,
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
];

/**
 * Resolve powershell.exe reliably on Windows, preferring the full System32 path
 * so background/service processes with minimal PATH still launch Windows PowerShell cleanly.
 */
export function resolveWindowsPowerShell({ env = process.env, existsSync = fs.existsSync } = {}) {
  const systemRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  const candidate = path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    if (existsSync(candidate)) {
      return candidate;
    }
  } catch {
    // fallback to PATH lookup
  }
  return 'powershell.exe';
}

export function readLogTail(logPath, maxChars = 600) {
  try {
    if (!fs.existsSync(logPath)) return '';
    const stat = fs.statSync(logPath);
    const readBytes = Math.min(stat.size, Math.max(maxChars * 4, 2048));
    if (readBytes <= 0) return '';
    const fd = fs.openSync(logPath, 'r');
    try {
      const buf = Buffer.alloc(readBytes);
      fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);
      const text = buf.toString('utf8').replace(/\0/g, '').trim();
      return text.length > maxChars ? text.slice(-maxChars) : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function computeBackoffMs(consecutiveFailures, schedule = DEFAULT_BACKOFF_SCHEDULE_MS) {
  const idx = Math.max(0, Math.min(Number(consecutiveFailures || 1) - 1, schedule.length - 1));
  return schedule[idx];
}

/**
 * Copy windows-bootstrap.ps1 to %TEMP% so Invoke-Update never self-overwrites the -File
 * script while installing into <RepoRoot>\scripts\. Caller must pass PHOTOBOOTH_REPO_ROOT
 * so the TEMP copy still resolves the real booth install directory.
 */
export function prepareOtaUpdaterScript({
  repoRoot,
  existsSync = fs.existsSync,
  copyFileSync = fs.copyFileSync,
  mkdirSync = fs.mkdirSync,
  tmpDir = process.env.TEMP || process.env.TMPDIR || os.tmpdir(),
  randomId = () => `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`,
} = {}) {
  const sourcePath = path.join(repoRoot, 'scripts', 'windows-bootstrap.ps1');
  if (!existsSync(sourcePath)) {
    return { ok: false, error: 'bootstrap_script_missing', sourcePath };
  }
  try {
    mkdirSync(tmpDir, { recursive: true });
  } catch {
    // temp dir may already exist
  }
  const tempPath = path.join(tmpDir, `pb-ota-update-${randomId()}.ps1`);
  try {
    copyFileSync(sourcePath, tempPath);
  } catch (err) {
    return { ok: false, error: `bootstrap_temp_copy_failed: ${err.message}`, sourcePath, tempPath };
  }
  return { ok: true, sourcePath, tempPath };
}

function psSingleQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

/**
 * Download Central's current windows-bootstrap.ps1 so OTA uses the newest stop/SSH survival logic
 * even when the booth's on-disk scripts are still an older version (chicken-egg).
 */
export function downloadFreshOtaBootstrapSync({
  centralUrl,
  boothId,
  boothToken,
  destPath,
  psExe = 'powershell.exe',
  execFileSyncImpl = execFileSync,
  existsSync = fs.existsSync,
  statSync = fs.statSync,
  timeoutMs = 100_000,
} = {}) {
  const base = String(centralUrl || '')
    .trim()
    .replace(/\/+$/, '');
  const id = String(boothId || '').trim();
  const token = String(boothToken || '').trim();
  if (!base || !id || !token || token === 'provisioned-once-from-dashboard') {
    return { ok: false, error: 'missing_central_creds' };
  }
  const url = `${base}/api/booths/${encodeURIComponent(id)}/releases/updater-script`;
  const command = [
    `$ErrorActionPreference = 'Stop'`,
    `Invoke-WebRequest -Uri ${psSingleQuote(url)} -Headers @{ Authorization = ${psSingleQuote(`Bearer ${token}`)} } -OutFile ${psSingleQuote(destPath)} -UseBasicParsing -TimeoutSec 90`,
  ].join('; ');
  try {
    execFileSyncImpl(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
      timeout: timeoutMs,
      windowsHide: true,
      stdio: 'ignore',
    });
  } catch (err) {
    return { ok: false, error: `download_failed: ${err.message}` };
  }
  try {
    if (!existsSync(destPath)) return { ok: false, error: 'download_missing' };
    const size = statSync(destPath).size || 0;
    if (size < 50_000) return { ok: false, error: `download_too_small:${size}` };
    return { ok: true, size };
  } catch (err) {
    return { ok: false, error: `download_stat_failed: ${err.message}` };
  }
}

/**
 * Build a short-lived PowerShell -Command that Start-Process-es the real updater, then exits.
 * The updater becomes an independent process tree so Force-killing Booth Bridge cannot kill OTA mid-flight.
 */
export function buildOtaBreakawayLauncherCommand({
  psExe,
  scriptPath,
  repoRoot,
  envFilePath = '',
  nodeExecPath = '',
  logPath = '',
} = {}) {
  const lines = [
    `$ErrorActionPreference = 'Stop'`,
    `$env:PHOTOBOOTH_REPO_ROOT = ${psSingleQuote(repoRoot)}`,
    `$env:PHOTOBOOTH_NON_INTERACTIVE = '1'`,
  ];
  if (envFilePath) lines.push(`$env:ENV_AGENT_PATH = ${psSingleQuote(envFilePath)}`);
  if (nodeExecPath) lines.push(`$env:PHOTOBOOTH_NODE_EXE = ${psSingleQuote(nodeExecPath)}`);
  const argList = [
    '-NoProfile',
    '-InputFormat',
    'None',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    scriptPath,
    '-Action',
    'Update',
    '-NonInteractive',
  ]
    .map((a) => psSingleQuote(a))
    .join(',');
  lines.push(
    `$p = Start-Process -FilePath ${psSingleQuote(psExe)} -ArgumentList @(${argList}) -WorkingDirectory ${psSingleQuote(repoRoot)} -WindowStyle Hidden -PassThru` +
      (logPath
        ? ` -RedirectStandardOutput ${psSingleQuote(logPath)} -RedirectStandardError ${psSingleQuote(logPath)}`
        : ''),
  );
  lines.push(`if (-not $p) { throw 'Start-Process OTA updater failed' }`);
  lines.push(`Write-Output ('started:' + $p.Id)`);
  return lines.join('; ');
}

/**
 * Manages spawning scripts/windows-bootstrap.ps1 -Action Update -NonInteractive
 * with persistent log capture (logs/ota-updater.log), crash/exit reporting, and
 * exponential backoff so failing updaters never loop silently every 2 minutes.
 */
export function createWindowsOtaRunner({
  repoRoot,
  envFilePath = '',
  nodeExecPath = process.execPath,
  platform = process.platform,
  spawnImpl = nodeSpawn,
  existsSync = fs.existsSync,
  copyFileSync = fs.copyFileSync,
  mkdirSync = fs.mkdirSync,
  unlinkSync = fs.unlinkSync,
  tmpDir = process.env.TEMP || process.env.TMPDIR || os.tmpdir(),
  now = () => Date.now(),
  inFlightTimeoutMs = 12 * 60 * 1000,
  backoffScheduleMs = DEFAULT_BACKOFF_SCHEDULE_MS,
  onFailure = () => {},
} = {}) {
  const logPath = path.join(repoRoot, 'logs', 'ota-updater.log');
  let inFlight = false;
  let inFlightTimer = null;
  let lastTargetReleaseId = null;
  let consecutiveFailures = 0;
  let nextRetryAt = 0;
  let lastError = null;
  let lastAttemptAt = null;

  function clearInFlightTimer() {
    if (inFlightTimer) {
      clearTimeout(inFlightTimer);
      inFlightTimer = null;
    }
  }

  function resetBackoff() {
    consecutiveFailures = 0;
    nextRetryAt = 0;
    lastError = null;
  }

  function recordFailure({ targetReleaseId, exitCode = null, signal = null, errorMessage = '' }) {
    clearInFlightTimer();
    inFlight = false;
    consecutiveFailures += 1;
    const delayMs = computeBackoffMs(consecutiveFailures, backoffScheduleMs);
    nextRetryAt = now() + delayMs;
    const logTail = readLogTail(logPath, 500);
    const summary =
      errorMessage ||
      (exitCode !== null
        ? `PowerShell OTA updater exited with code ${exitCode}${logTail ? `: ${logTail.slice(-220)}` : ''}`
        : `PowerShell OTA updater exited unexpectedly (${signal || 'unknown'})`);
    lastError = summary;
    try {
      onFailure({
        targetReleaseId,
        exitCode,
        signal,
        error: summary,
        logTail,
        consecutiveFailures,
        nextRetryAt: new Date(nextRetryAt).toISOString(),
        logPath,
        nonFatal: false,
        deferred: false,
      });
    } catch {
      // never throw from failure callback
    }
  }

  function start({ targetReleaseId = null, manual = false, env = process.env } = {}) {
    if (platform !== 'win32') {
      return { ok: false, error: 'ota_auto_apply_supported_on_windows_only' };
    }

    if (targetReleaseId && targetReleaseId !== lastTargetReleaseId) {
      resetBackoff();
      lastTargetReleaseId = targetReleaseId;
    } else if (manual) {
      resetBackoff();
    }

    if (inFlight) {
      return { ok: false, error: 'ota_already_in_progress' };
    }

    const currentTime = now();
    if (!manual && nextRetryAt && currentTime < nextRetryAt) {
      return {
        ok: false,
        error: 'ota_retry_backoff',
        nextRetryAt: new Date(nextRetryAt).toISOString(),
        consecutiveFailures,
        lastError,
      };
    }

    const psExe = resolveWindowsPowerShell({ env, existsSync });
    let scriptPath = '';
    let usedFreshDownload = false;
    try {
      mkdirSync(tmpDir, { recursive: true });
    } catch {
      // ignore
    }
    const freshPath = path.join(
      tmpDir,
      `pb-ota-update-fresh-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.ps1`,
    );
    const fresh = downloadFreshOtaBootstrapSync({
      centralUrl: env.CENTRAL_API_URL || '',
      boothId: env.BOOTH_ID || '',
      boothToken: env.BOOTH_TOKEN || '',
      destPath: freshPath,
      psExe,
      existsSync,
    });
    if (fresh.ok) {
      scriptPath = freshPath;
      usedFreshDownload = true;
    } else {
      const prepared = prepareOtaUpdaterScript({
        repoRoot,
        existsSync,
        copyFileSync,
        mkdirSync,
        tmpDir,
      });
      if (!prepared.ok) {
        return { ok: false, error: prepared.error || 'bootstrap_script_missing' };
      }
      scriptPath = prepared.tempPath;
    }

    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const header = `\n=== OTA Update Attempt ${new Date(currentTime).toISOString()} (target=${targetReleaseId || 'latest'}, manual=${manual}, script=${scriptPath}, fresh=${usedFreshDownload}) ===\n`;
      fs.appendFileSync(logPath, header, 'utf8');
    } catch {
      // ignore log header failures
    }

    const launcherCommand = buildOtaBreakawayLauncherCommand({
      psExe,
      scriptPath,
      repoRoot,
      envFilePath,
      nodeExecPath,
      // Avoid RedirectStandard* here: Start-Process redirect can contend with concurrent launches.
      // Updater itself appends to logs/ota-updater.log via Write-OtaProgressLog.
      logPath: '',
    });

    inFlight = true;
    lastAttemptAt = new Date(currentTime).toISOString();

    let child;
    try {
      // Breakaway pattern: short-lived launcher Start-Process-es the real -File updater, then exits.
      // Updater is NOT a child of Booth Bridge, so Invoke-StopAll Force-kill of node cannot kill OTA.
      // (Direct `spawn(..., { detached: true })` of powershell -File is unsafe on Win PS 5.1.)
      child = spawnImpl(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', launcherCommand], {
        cwd: repoRoot,
        env: {
          ...env,
          ...(nodeExecPath ? { PHOTOBOOTH_NODE_EXE: nodeExecPath } : {}),
          ...(envFilePath ? { ENV_AGENT_PATH: envFilePath } : {}),
          PHOTOBOOTH_NON_INTERACTIVE: '1',
          PHOTOBOOTH_REPO_ROOT: repoRoot,
        },
        detached: false,
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch (err) {
      try {
        unlinkSync(scriptPath);
      } catch {
        // ignore
      }
      recordFailure({
        targetReleaseId,
        errorMessage: `Failed to spawn PowerShell OTA updater: ${err.message}`,
      });
      return { ok: false, error: lastError };
    }

    // TEMP updater script must outlive this launcher — schedule delayed cleanup.
    const cleanupTempScriptLater = () => {
      setTimeout(
        () => {
          try {
            unlinkSync(scriptPath);
          } catch {
            // ignore — updater may still hold the -File lock briefly
          }
        },
        30 * 60 * 1000,
      ).unref?.();
    };

    let settled = false;
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      try {
        unlinkSync(scriptPath);
      } catch {
        // ignore
      }
      recordFailure({
        targetReleaseId,
        errorMessage: `PowerShell spawn error: ${err.message}`,
      });
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      // Breakaway launcher should exit quickly after Start-Process. The real updater is independent.
      if (code === 0) {
        cleanupTempScriptLater();
        // Keep inFlight until timeout so we do not double-spawn while updater runs.
        clearInFlightTimer();
        inFlightTimer = setTimeout(() => {
          inFlight = false;
          inFlightTimer = null;
        }, inFlightTimeoutMs);
        if (typeof inFlightTimer.unref === 'function') {
          inFlightTimer.unref();
        }
        return;
      }
      try {
        unlinkSync(scriptPath);
      } catch {
        // ignore
      }
      recordFailure({
        targetReleaseId,
        exitCode: code,
        signal,
        errorMessage:
          code === OTA_DEFERRED_EXIT_CODE ? undefined : `OTA breakaway launcher exited with code ${code}`,
      });
    });

    if (typeof child.unref === 'function') {
      child.unref();
    }

    clearInFlightTimer();
    inFlightTimer = setTimeout(() => {
      inFlight = false;
      inFlightTimer = null;
    }, inFlightTimeoutMs);
    if (typeof inFlightTimer.unref === 'function') {
      inFlightTimer.unref();
    }

    return { ok: true, started: true, logPath, breakaway: true, freshDownload: usedFreshDownload };
  }

  function getState() {
    return {
      inFlight,
      consecutiveFailures,
      nextRetryAt: nextRetryAt ? new Date(nextRetryAt).toISOString() : null,
      lastError,
      lastAttemptAt,
      logPath,
    };
  }

  function stop() {
    clearInFlightTimer();
  }

  return {
    start,
    getState,
    resetBackoff,
    stop,
  };
}
