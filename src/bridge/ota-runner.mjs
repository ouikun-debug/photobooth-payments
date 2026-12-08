import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';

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
  inFlightTimeoutMs = 180_000,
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
    const scriptPath = prepared.tempPath;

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

    let logFd = null;
    try {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      const header = `\n=== OTA Update Attempt ${new Date(currentTime).toISOString()} (target=${targetReleaseId || 'latest'}, manual=${manual}, script=${scriptPath}) ===\n`;
      fs.appendFileSync(logPath, header, 'utf8');
      logFd = fs.openSync(logPath, 'a');
    } catch {
      logFd = null;
    }

    const psExe = resolveWindowsPowerShell({ env, existsSync });
    const args = [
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
    ];
    const childEnv = {
      ...env,
      ...(nodeExecPath ? { PHOTOBOOTH_NODE_EXE: nodeExecPath } : {}),
      ...(envFilePath ? { ENV_AGENT_PATH: envFilePath } : {}),
      PHOTOBOOTH_NON_INTERACTIVE: '1',
      // TEMP -File copy must not resolve RepoRoot from $PSScriptRoot\..
      PHOTOBOOTH_REPO_ROOT: repoRoot,
    };

    inFlight = true;
    lastAttemptAt = new Date(currentTime).toISOString();

    let child;
    try {
      // IMPORTANT (Windows PowerShell 5.1 invariant): NEVER set `detached: true` here.
      // On Windows, `detached: true` passes DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP to libuv,
      // which causes powershell.exe spawned from a hidden node.exe to exit immediately (~129ms, code 0,
      // empty log) before executing Invoke-Update. Keeping `detached: false` + `windowsHide: true`
      // lets PowerShell run cleanly and survive Invoke-StopAll killing node.exe.
      child = spawnImpl(psExe, args, {
        cwd: repoRoot,
        env: childEnv,
        detached: false,
        windowsHide: true,
        stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
      });
    } catch (err) {
      if (logFd !== null) {
        try {
          fs.closeSync(logFd);
        } catch {
          // ignore
        }
      }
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

    // Close parent's fd immediately after child inherits it
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
    }

    const cleanupTempScript = () => {
      try {
        unlinkSync(scriptPath);
      } catch {
        // ignore — file may still be locked briefly on Windows
      }
    };

    let settled = false;
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTempScript();
      recordFailure({
        targetReleaseId,
        errorMessage: `PowerShell spawn error: ${err.message}`,
      });
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanupTempScript();
      // Note: On a successful OTA update, Invoke-StopAll kills this Node bridge process
      // before the PowerShell updater finishes. If we are still alive when PowerShell exits,
      // the updater exited without replacing this Bridge runtime.
      if (code === OTA_DEFERRED_EXIT_CODE) {
        // Exit code 2 = updater intentionally deferred (e.g. active guest photo session).
        // Apply backoff cleanly without reporting a red 'failed' error to Central.
        clearInFlightTimer();
        inFlight = false;
        consecutiveFailures += 1;
        nextRetryAt = now() + computeBackoffMs(consecutiveFailures, backoffScheduleMs);
        const logTail = readLogTail(logPath, 400);
        lastError = `Updater deferred (code ${OTA_DEFERRED_EXIT_CODE})${logTail ? `: ${logTail.slice(-180)}` : ''}`;
        try {
          onFailure({
            targetReleaseId,
            exitCode: code,
            signal,
            error: lastError,
            logTail,
            consecutiveFailures,
            nextRetryAt: new Date(nextRetryAt).toISOString(),
            logPath,
            nonFatal: true,
            deferred: true,
          });
        } catch {
          // ignore
        }
      } else if (code !== 0) {
        recordFailure({
          targetReleaseId,
          exitCode: code,
          signal,
        });
      } else {
        // Exited with code 0 without replacing Bridge (either already up-to-date ack or silent early return).
        clearInFlightTimer();
        inFlight = false;
        consecutiveFailures += 1;
        nextRetryAt = now() + computeBackoffMs(consecutiveFailures, backoffScheduleMs);
        const logTail = readLogTail(logPath, 400);
        lastError = `Updater exited (code 0) without restarting Bridge${logTail ? `: ${logTail.slice(-180)}` : ''}`;
        try {
          onFailure({
            targetReleaseId,
            exitCode: 0,
            signal,
            error: lastError,
            logTail,
            consecutiveFailures,
            nextRetryAt: new Date(nextRetryAt).toISOString(),
            logPath,
            nonFatal: true,
            deferred: false,
          });
        } catch {
          // ignore
        }
      }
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

    return { ok: true, started: true, logPath };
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
