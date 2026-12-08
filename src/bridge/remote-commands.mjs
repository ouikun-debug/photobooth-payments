import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { resolveWindowsPowerShell } from './ota-runner.mjs';

export const ALLOWED_REMOTE_COMMANDS = Object.freeze([
  'close_camera_conflicts',
  'repair_ssh',
  'restart_kiosk',
]);

export const ALLOWED_CONFLICT_PROCESSES = Object.freeze([
  'LumaBooth',
  'dslrBooth',
  'EOSUtility',
  'EOSUtility2',
  'EOSUtility3',
  'CaptureOne',
  'Lightroom',
  'ms-teams',
  'Teams',
]);

const ALLOWED_CONFLICT_SET = new Set(ALLOWED_CONFLICT_PROCESSES.map((name) => name.toLowerCase()));

const COMMAND_TO_PS_ACTION = Object.freeze({
  close_camera_conflicts: 'CleanupConflicts',
  repair_ssh: 'RepairSsh',
  restart_kiosk: 'RestartKiosk',
});

export function isAllowedRemoteCommand(command) {
  return typeof command === 'string' && ALLOWED_REMOTE_COMMANDS.includes(command);
}

/**
 * Strictly separates candidate processes into whitelisted camera/booth conflict processes
 * vs. rejected/unrelated system or user processes. NEVER allows arbitrary process termination.
 */
export function filterWhitelistedConflictProcesses(processes = []) {
  const allowed = [];
  const rejected = [];
  for (const item of Array.isArray(processes) ? processes : []) {
    const rawName =
      typeof item === 'string'
        ? item
        : String(item?.processName || item?.ProcessName || item?.name || '').trim();
    const normalized = rawName.replace(/\.exe$/i, '').trim();
    const pid =
      typeof item === 'object' && item !== null && Number.isInteger(Number(item.pid ?? item.Id))
        ? Number(item.pid ?? item.Id)
        : null;
    if (normalized && ALLOWED_CONFLICT_SET.has(normalized.toLowerCase())) {
      allowed.push({ processName: normalized, pid });
    } else if (rawName) {
      rejected.push({ processName: rawName, pid, reason: 'not_in_allowlist' });
    }
  }
  return { allowed, rejected };
}

/**
 * Persists a reversible backup of disabled HKCU/HKLM startup entries to startup-backup.json
 * BEFORE removing them from Windows Registry Run keys.
 */
export function backupStartupEntries(backupFilePath, entries = [], nowIsoStr = new Date().toISOString()) {
  const normalizedIncoming = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && typeof e === 'object' && e.valueName)
    .map((e) => ({
      hive: String(e.hive || 'HKCU').slice(0, 16),
      keyPath: String(e.keyPath || '').slice(0, 260),
      valueName: String(e.valueName || '').slice(0, 128),
      valueData: String(e.valueData || '').slice(0, 512),
      appName: String(e.appName || '').slice(0, 64),
      backedUpAt: nowIsoStr,
    }));

  let existingEntries = [];
  if (fs.existsSync(backupFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(backupFilePath, 'utf8'));
      if (Array.isArray(parsed?.entries)) {
        existingEntries = parsed.entries;
      }
    } catch {
      existingEntries = [];
    }
  }

  const byKey = new Map();
  for (const e of existingEntries) {
    const k = `${String(e.hive || '').toUpperCase()}|${String(e.keyPath || '').toLowerCase()}|${String(e.valueName || '').toLowerCase()}`;
    byKey.set(k, e);
  }
  for (const e of normalizedIncoming) {
    const k = `${e.hive.toUpperCase()}|${e.keyPath.toLowerCase()}|${e.valueName.toLowerCase()}`;
    byKey.set(k, e);
  }

  const payload = {
    updatedAt: nowIsoStr,
    entries: [...byKey.values()],
  };
  fs.mkdirSync(path.dirname(backupFilePath), { recursive: true });
  fs.writeFileSync(backupFilePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

export function parseStructuredCommandResult(outputText = '') {
  const lines = String(outputText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const markerIdx = lines[i].indexOf('__PB_CMD_RESULT__:');
    if (markerIdx !== -1) {
      const jsonStr = lines[i].slice(markerIdx + '__PB_CMD_RESULT__:'.length).trim();
      try {
        const parsed = JSON.parse(jsonStr);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // ignore malformed marker
      }
    }
  }
  return null;
}

/**
 * Executes ONLY strictly whitelisted remote remediation commands via scripts/windows-bootstrap.ps1
 * using detached: false (preserving Windows PS 5.1 stability) and reports structured results back to Central.
 */
export function createRemoteCommandRunner({
  repoRoot,
  envFilePath = '',
  nodeExecPath = process.execPath,
  platform = process.platform,
  spawnImpl = nodeSpawn,
  existsSync = fs.existsSync,
  timeoutMs = 120_000,
  onReport = async () => {},
} = {}) {
  const handledIds = new Set();
  let inFlightId = null;

  function buildPsArgs(command) {
    const psAction = COMMAND_TO_PS_ACTION[command];
    if (!psAction) return null;
    const scriptPath = path.join(repoRoot, 'scripts', 'windows-bootstrap.ps1');
    return [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-InputFormat',
      'None',
      '-File',
      scriptPath,
      '-Action',
      psAction,
      '-NonInteractive',
      '-AutoApprove',
    ];
  }

  async function execute({ id, command }) {
    if (!id || typeof id !== 'string') {
      return { ok: false, error: 'missing_command_id' };
    }
    if (!isAllowedRemoteCommand(command)) {
      return { ok: false, error: 'invalid_remote_command' };
    }
    if (inFlightId === id || handledIds.has(id)) {
      return { ok: true, skipped: true, reason: 'already_handled' };
    }
    if (inFlightId) {
      return { ok: false, error: 'another_command_in_flight' };
    }

    const args = buildPsArgs(command);
    const scriptPath = path.join(repoRoot, 'scripts', 'windows-bootstrap.ps1');
    if (platform !== 'win32') {
      handledIds.add(id);
      await onReport({
        id,
        status: 'failed',
        ok: false,
        summary: `คำสั่ง ${command} รองรับเฉพาะเครื่องตู้ Windows (platform=${platform})`,
        details: { platform },
      });
      return { ok: false, error: 'unsupported_platform' };
    }
    if (!args || !existsSync(scriptPath)) {
      handledIds.add(id);
      await onReport({
        id,
        status: 'failed',
        ok: false,
        summary: 'ไม่พบสคริปต์ scripts/windows-bootstrap.ps1 บนเครื่องตู้',
        details: { scriptPath },
      });
      return { ok: false, error: 'bootstrap_script_missing' };
    }

    inFlightId = id;
    handledIds.add(id);

    try {
      await onReport({
        id,
        status: 'running',
        ok: null,
        summary: `กำลังดำเนินการคำสั่ง ${command} บนเครื่องตู้...`,
        details: { command },
      });

      // For restart_kiosk, report acknowledgment right before restarting Bridge so Admin receives
      // confirmation even as the current Bridge process shuts down gracefully.
      if (command === 'restart_kiosk') {
        await onReport({
          id,
          status: 'succeeded',
          ok: true,
          summary: 'เริ่มรีสตาร์ต Booth Bridge และหน้าจอ Kiosk แล้ว (PhotoBooth-RemoteSSH 24/7 ยังคงทำงานปกติ)',
          details: { command, preservedRemoteSsh: true },
        });
      }

      const psExe = resolveWindowsPowerShell({ existsSync });
      const env = {
        ...process.env,
        PHOTOBOOTH_NON_INTERACTIVE: '1',
        PHOTOBOOTH_NODE_EXE: nodeExecPath,
        ...(envFilePath ? { ENV_AGENT_PATH: envFilePath } : {}),
      };

      const child = spawnImpl(psExe, args, {
        cwd: repoRoot,
        env,
        detached: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk) => {
        stdout = `${stdout}${String(chunk)}`.slice(-16_384);
      });
      child.stderr?.on('data', (chunk) => {
        stderr = `${stderr}${String(chunk)}`.slice(-8_192);
      });

      const result = await new Promise((resolve) => {
        let settled = false;
        const finish = (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(outcome);
        };
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {
            // ignore
          }
          finish({ ok: false, exitCode: null, timedOut: true });
        }, timeoutMs);
        timer.unref?.();

        child.once('error', (err) => {
          finish({ ok: false, exitCode: null, spawnError: err.message });
        });
        child.once('exit', (code, signal) => {
          finish({ ok: code === 0, exitCode: code, signal });
        });
      });

      if (command !== 'restart_kiosk') {
        const parsed = parseStructuredCommandResult(stdout);
        const finalOk = parsed && typeof parsed.ok === 'boolean' ? parsed.ok : Boolean(result.ok);
        const summary =
          (parsed && typeof parsed.summary === 'string' && parsed.summary.trim()) ||
          (result.timedOut
            ? `คำสั่ง ${command} หมดเวลา (${Math.round(timeoutMs / 1000)} วินาที)`
            : finalOk
              ? `คำสั่ง ${command} ดำเนินการสำเร็จ`
              : `คำสั่ง ${command} ไม่สำเร็จ (exit=${result.exitCode ?? 'err'})`);
        const details = {
          ...(parsed && typeof parsed.details === 'object' ? parsed.details : {}),
          exitCode: result.exitCode,
          ...(result.timedOut ? { timedOut: true } : {}),
          ...(result.spawnError ? { spawnError: result.spawnError } : {}),
          ...(stderr.trim() ? { stderrTail: stderr.trim().slice(-400) } : {}),
        };
        await onReport({
          id,
          status: finalOk ? 'succeeded' : 'failed',
          ok: finalOk,
          summary,
          details,
        });
        return { ok: finalOk, summary, details };
      }

      return { ok: true, summary: 'restart_kiosk_dispatched' };
    } finally {
      inFlightId = null;
    }
  }

  return {
    execute,
    getInFlightId: () => inFlightId,
  };
}
