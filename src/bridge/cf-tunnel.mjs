import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(nodeExecFile);

const TRY_CLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const SAFE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SAFE_SSH_USER_RE = /^[a-zA-Z0-9._ -]{1,64}$/;
const RESTART_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000];
const VALID_STANDALONE_SSH_MODES = new Set(['named', 'quick', 'stopped']);

export function sanitizeSshUser(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/^.*\\/, '').trim();
  if (!cleaned) return null;
  const upper = cleaned.toUpperCase();
  if (
    upper === 'SYSTEM' ||
    upper === 'LOCAL SERVICE' ||
    upper === 'NETWORK SERVICE' ||
    cleaned.endsWith('$')
  ) {
    return null;
  }
  return SAFE_SSH_USER_RE.test(cleaned) ? cleaned : null;
}

export function detectLocalSshUser({ env = process.env, userInfoImpl = os.userInfo } = {}) {
  const fromEnv = sanitizeSshUser(env?.CF_SSH_USER);
  if (fromEnv) return fromEnv;
  try {
    const info = userInfoImpl?.();
    const fromOs = sanitizeSshUser(info?.username);
    if (fromOs) return fromOs;
  } catch {
    // ignore
  }
  return sanitizeSshUser(env?.USERNAME || env?.USER || '');
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists (e.g., owned by SYSTEM) and we lack signal permissions
    return err?.code === 'EPERM';
  }
}

/**
 * Reads data/bridge/remote-ssh-state.json written by the standalone
 * PhotoBooth-RemoteSSH watchdog (scripts/remote-ssh-tunnel.ps1) and verifies PID liveness.
 */
/**
 * Compact heal SSOT snapshot from data/bridge/last-sshd-heal.json (openssh-heal.ps1).
 * Bounded for heartbeat / Admin telemetry — never embed full probe logs.
 */
export function readLastSshdHealSnapshot(
  healFilePath,
  { existsSync = fs.existsSync, readFileSync = fs.readFileSync } = {},
) {
  if (!healFilePath) return null;
  try {
    if (!existsSync(healFilePath)) return null;
    const raw = String(readFileSync(healFilePath, 'utf8') || '').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      ok: Boolean(parsed.ok),
      sshdMode: typeof parsed.sshdMode === 'string' ? parsed.sshdMode.trim().slice(0, 32) : null,
      diagnosticError:
        typeof parsed.diagnosticError === 'string' ? parsed.diagnosticError.trim().slice(0, 360) : null,
      scmEventIds: Array.isArray(parsed.scmEventIds)
        ? parsed.scmEventIds.slice(0, 8).map((n) => Number(n) || 0)
        : [],
      port22: Boolean(parsed.port22),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt.slice(0, 40) : null,
      source: typeof parsed.source === 'string' ? parsed.source.trim().slice(0, 64) : null,
    };
  } catch {
    return null;
  }
}

export function readStandaloneRemoteSshState(
  stateFilePath,
  { existsSync = fs.existsSync, readFileSync = fs.readFileSync, isPidAliveImpl = isProcessAlive } = {},
) {
  const empty = {
    exists: false,
    alive: false,
    running: false,
    mode: 'stopped',
    remoteUrl: null,
    hostname: null,
    remoteProtocol: 'ssh',
    sshdStatus: null,
    sshUser: null,
    error: null,
    updatedAt: null,
    watchdogPid: null,
    cloudflaredPid: null,
  };
  if (!stateFilePath) return empty;
  try {
    if (!existsSync(stateFilePath)) return empty;
    const raw = String(readFileSync(stateFilePath, 'utf8') || '').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return empty;

    const watchdogPid =
      Number.isInteger(Number(parsed.watchdogPid)) && Number(parsed.watchdogPid) > 0
        ? Number(parsed.watchdogPid)
        : null;
    const cloudflaredPid =
      Number.isInteger(Number(parsed.cloudflaredPid)) && Number(parsed.cloudflaredPid) > 0
        ? Number(parsed.cloudflaredPid)
        : null;

    const watchdogAlive = watchdogPid ? Boolean(isPidAliveImpl(watchdogPid)) : false;
    const cfAlive = cloudflaredPid ? Boolean(isPidAliveImpl(cloudflaredPid)) : false;
    const alive = watchdogAlive || cfAlive;

    // Require strict https:// URL (never accept http://, javascript:, etc.)
    let remoteUrl = null;
    if (typeof parsed.remoteUrl === 'string' && /^https:\/\//i.test(parsed.remoteUrl.trim())) {
      remoteUrl = normalizeHttpsUrl(parsed.remoteUrl);
    }
    const hostname =
      normalizeRemoteHost(parsed.hostname) || (remoteUrl ? normalizeRemoteHost(remoteUrl) : null);
    if (!remoteUrl && hostname) {
      remoteUrl = `https://${hostname}`;
    }

    const mode = VALID_STANDALONE_SSH_MODES.has(String(parsed.mode || ''))
      ? String(parsed.mode)
      : alive
        ? 'quick'
        : 'stopped';
    const running = Boolean(alive && parsed.running !== false && (cfAlive || Boolean(remoteUrl)));

    return {
      exists: true,
      alive,
      running,
      mode: alive ? mode : 'stopped',
      remoteUrl: alive ? remoteUrl : null,
      hostname: alive ? hostname : null,
      remoteProtocol: 'ssh',
      sshdStatus: typeof parsed.sshdStatus === 'string' ? parsed.sshdStatus.trim().slice(0, 32) : null,
      sshdMode:
        typeof parsed.sshdMode === 'string' && parsed.sshdMode.trim()
          ? parsed.sshdMode.trim().slice(0, 32)
          : null,
      sshUser: sanitizeSshUser(parsed.sshUser ?? parsed.windowsUsername),
      error:
        typeof parsed.error === 'string' && parsed.error.trim() ? parsed.error.trim().slice(0, 360) : null,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt.slice(0, 40) : null,
      watchdogPid,
      cloudflaredPid,
    };
  } catch {
    return empty;
  }
}

export function extractTryCloudflareUrl(text) {
  const m = TRY_CLOUDFLARE_RE.exec(String(text || ''));
  return m ? m[0].toLowerCase() : null;
}

export function normalizeHttpsUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    const candidate = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return null;
    if (!SAFE_HOSTNAME_RE.test(parsed.hostname)) return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function normalizeRemoteHost(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      if (!SAFE_HOSTNAME_RE.test(parsed.hostname)) return null;
      return parsed.hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  const clean = s.replace(/\/.*$/, '').toLowerCase();
  return SAFE_HOSTNAME_RE.test(clean) ? clean : null;
}

export function parseRemoteTarget(raw) {
  const trimmed = String(raw || '')
    .trim()
    .toLowerCase();
  if (!trimmed || trimmed === 'auto') return { mode: 'auto', protocol: null, url: null };
  if (trimmed === 'off' || trimmed === 'none' || trimmed === 'false') {
    return { mode: 'off', protocol: null, url: null };
  }
  const m = /^(ssh|rdp|tcp):\/\/(127\.0\.0\.1|localhost):(\d{1,5})$/i.exec(trimmed);
  if (!m) return { mode: 'off', protocol: null, url: null };
  const proto = m[1].toLowerCase();
  const host = m[2].toLowerCase();
  const port = Number(m[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { mode: 'off', protocol: null, url: null };
  }
  // cloudflared quick tunnel expects tcp:// for SSH and rdp:// or tcp:// for RDP
  const cfScheme = proto === 'rdp' ? 'rdp' : 'tcp';
  return { mode: 'explicit', protocol: proto, url: `${cfScheme}://${host}:${port}` };
}

/**
 * Lightweight zero-dependency ingress extractor for ~/.cloudflared/config.yml.
 * Pulls out the first HTTP web hostname and the first SSH/RDP/TCP remote hostname if present.
 */
export function parseCloudflaredIngressYaml(yamlText) {
  const result = { webUrl: null, remoteHost: null, remoteProtocol: null };
  const lines = String(yamlText || '').split(/\r?\n/);
  let currentHostname = null;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const hostMatch = /^-?\s*hostname\s*:\s*['"]?([^'"\s]+)['"]?/i.exec(line);
    if (hostMatch) {
      currentHostname = normalizeRemoteHost(hostMatch[1]);
      continue;
    }
    const svcMatch = /^-?\s*service\s*:\s*['"]?([^'"\s]+)['"]?/i.exec(line);
    if (svcMatch && currentHostname) {
      const svc = svcMatch[1].toLowerCase();
      if (/^https?:\/\/(127\.0\.0\.1|localhost)/i.test(svc) && !result.webUrl) {
        result.webUrl = `https://${currentHostname}`;
      } else if (/^ssh:\/\//i.test(svc) && !result.remoteHost) {
        result.remoteHost = currentHostname;
        result.remoteProtocol = 'ssh';
      } else if (/^rdp:\/\//i.test(svc) && !result.remoteHost) {
        result.remoteHost = currentHostname;
        result.remoteProtocol = 'rdp';
      } else if (/^tcp:\/\/(127\.0\.0\.1|localhost):22\b/i.test(svc) && !result.remoteHost) {
        result.remoteHost = currentHostname;
        result.remoteProtocol = 'ssh';
      } else if (/^tcp:\/\/(127\.0\.0\.1|localhost):3389\b/i.test(svc) && !result.remoteHost) {
        result.remoteHost = currentHostname;
        result.remoteProtocol = 'rdp';
      } else if (/^tcp:\/\//i.test(svc) && !result.remoteHost) {
        result.remoteHost = currentHostname;
        result.remoteProtocol = 'tcp';
      }
      currentHostname = null;
    }
  }
  return result;
}

export async function probeLocalTcpPort(port, timeoutMs = 280) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve(open);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

export async function findCloudflaredBinary({
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  execFileImpl = execFileAsync,
} = {}) {
  const candidates =
    platform === 'win32'
      ? [
          path.win32.join(process.cwd(), 'bin', 'cloudflared.exe'),
          path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'cloudflared', 'cloudflared.exe'),
          path.win32.join(
            env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
            'cloudflared',
            'cloudflared.exe',
          ),
          env.LOCALAPPDATA
            ? path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe')
            : '',
          env.USERPROFILE ? path.win32.join(env.USERPROFILE, '.cloudflared', 'cloudflared.exe') : '',
        ]
      : ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared', '/usr/bin/cloudflared'];

  for (const candidate of candidates) {
    if (candidate) {
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        // ignore
      }
    }
  }

  try {
    const cmd = platform === 'win32' ? 'where' : 'which';
    const arg = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const { stdout } = await execFileImpl(cmd, [arg], { timeout: 3000, windowsHide: true });
    const first = String(stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (first) return first;
  } catch {
    // not found on PATH
  }
  return null;
}

async function defaultDetectWindowsService({ execFileImpl = execFileAsync, tryStart = true } = {}) {
  try {
    const { stdout } = await execFileImpl('sc.exe', ['query', 'cloudflared'], {
      timeout: 4000,
      windowsHide: true,
    });
    const text = String(stdout || '');
    if (/STATE\s*:\s*\d+\s+RUNNING/i.test(text)) {
      return { exists: true, status: 'Running' };
    }
    if (/STATE\s*:\s*\d+\s+START_PENDING/i.test(text)) {
      return { exists: true, status: 'Running' };
    }
    if (/STATE\s*:\s*\d+\s+STOPPED/i.test(text)) {
      if (tryStart) {
        try {
          await execFileImpl('sc.exe', ['start', 'cloudflared'], { timeout: 5000, windowsHide: true });
          const after = await execFileImpl('sc.exe', ['query', 'cloudflared'], {
            timeout: 4000,
            windowsHide: true,
          });
          if (/RUNNING|START_PENDING/i.test(String(after.stdout || ''))) {
            return { exists: true, status: 'Running' };
          }
        } catch {
          // non-admin or token invalid — report Stopped cleanly
        }
      }
      return { exists: true, status: 'Stopped' };
    }
    return { exists: true, status: 'Unknown' };
  } catch {
    return { exists: false, status: null };
  }
}

function readDiscoveredIngress({
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  homedir = os.homedir,
} = {}) {
  const candidates = [];
  try {
    const home = homedir();
    if (home) candidates.push(path.join(home, '.cloudflared', 'config.yml'));
  } catch {
    // ignore
  }
  if (platform === 'win32') {
    const sysRoot = env.SystemRoot || 'C:\\Windows';
    candidates.push(
      path.win32.join(sysRoot, 'System32', 'config', 'systemprofile', '.cloudflared', 'config.yml'),
    );
  } else {
    candidates.push('/etc/cloudflared/config.yml');
  }
  for (const file of candidates) {
    try {
      if (existsSync(file)) {
        const text = readFileSync(file, 'utf8');
        const parsed = parseCloudflaredIngressYaml(text);
        if (parsed.webUrl || parsed.remoteHost) return parsed;
      }
    } catch {
      // ignore permission errors on systemprofile
    }
  }
  return { webUrl: null, remoteHost: null, remoteProtocol: null };
}

/**
 * Auto-detects and supervises Cloudflare Tunnel (`cloudflared`) when installed on a booth machine.
 * Priority:
 *  1. Existing `cloudflared` Windows Service (auto-starts if stopped)
 *  2. Local `CF_TUNNEL_TOKEN` (supervised named tunnel; token never logged or sent to Central)
 *  3. Zero-config Quick Tunnel (`trycloudflare.com`) for Web (`127.0.0.1:<localPort>`) + optional Remote SSH/RDP
 */
export function createCfTunnelManager({
  localPort = 8181,
  autoStart = true,
  tunnelToken = '',
  configuredPublicUrl = '',
  configuredRemoteTarget = 'auto',
  configuredRemoteHost = '',
  dataDir = null,
  remoteSshStatePath = null,
  bridgePidsPath = null,
  platform = process.platform,
  env = process.env,
  spawnImpl = nodeSpawn,
  execFileImpl = execFileAsync,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  writeFileSync = fs.writeFileSync,
  mkdirSync = fs.mkdirSync,
  rmSync = fs.rmSync,
  isPidAliveImpl = isProcessAlive,
  homedir = os.homedir,
  findBinaryImpl = null,
  detectServiceImpl = null,
  probePortImpl = probeLocalTcpPort,
  onStateChange = () => {},
} = {}) {
  const resolvedRemoteSshStatePath =
    remoteSshStatePath || (dataDir ? path.join(dataDir, 'remote-ssh-state.json') : null);
  const resolvedBridgePidsPath =
    bridgePidsPath || (dataDir ? path.join(dataDir, 'bridge-tunnel-pids.json') : null);
  const resolvedHealPath = dataDir ? path.join(dataDir, 'last-sshd-heal.json') : null;
  let state = {
    installed: false,
    running: false,
    mode: 'not_installed', // 'service' | 'named' | 'quick' | 'stopped' | 'not_installed'
    publicUrl: null,
    remoteUrl: null,
    remoteProtocol: null, // 'ssh' | 'rdp' | 'tcp' | null
    serviceStatus: null,
    error: null,
    updatedAt: new Date().toISOString(),
  };

  let stopped = false;
  let webChild = null;
  let remoteChild = null;
  let namedChild = null;
  let restartTimers = [];
  let webFailures = 0;
  let remoteFailures = 0;
  let namedFailures = 0;
  let resolvedBinary = null;

  function updateState(patch) {
    const prevKey = JSON.stringify({
      installed: state.installed,
      running: state.running,
      mode: state.mode,
      publicUrl: state.publicUrl,
      remoteUrl: state.remoteUrl,
      remoteProtocol: state.remoteProtocol,
      serviceStatus: state.serviceStatus,
      error: state.error,
    });
    state = {
      ...state,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const nextKey = JSON.stringify({
      installed: state.installed,
      running: state.running,
      mode: state.mode,
      publicUrl: state.publicUrl,
      remoteUrl: state.remoteUrl,
      remoteProtocol: state.remoteProtocol,
      serviceStatus: state.serviceStatus,
      error: state.error,
    });
    if (nextKey !== prevKey) {
      try {
        onStateChange(getPublicStatus());
      } catch {
        // never throw from observer
      }
    }
  }

  function clearTimers() {
    for (const t of restartTimers) clearTimeout(t);
    restartTimers = [];
  }

  function scheduleRestart(fn, failCount) {
    if (stopped) return;
    const idx = Math.max(0, Math.min(failCount - 1, RESTART_BACKOFF_MS.length - 1));
    const delay = RESTART_BACKOFF_MS[idx];
    const t = setTimeout(() => {
      restartTimers = restartTimers.filter((x) => x !== t);
      if (!stopped) fn();
    }, delay);
    t.unref?.();
    restartTimers.push(t);
  }

  function killChild(child) {
    if (!child) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }

  function syncBridgeTunnelPids() {
    if (!resolvedBridgePidsPath) return;
    const pids = [webChild?.pid, remoteChild?.pid, namedChild?.pid].filter(
      (p) => Number.isInteger(p) && p > 0,
    );
    try {
      if (pids.length === 0) {
        rmSync(resolvedBridgePidsPath, { force: true });
        return;
      }
      mkdirSync(path.dirname(resolvedBridgePidsPath), { recursive: true });
      writeFileSync(
        resolvedBridgePidsPath,
        `${JSON.stringify(
          {
            bridgePid: process.pid,
            pids,
            updatedAt: new Date().toISOString(),
          },
          null,
          2,
        )}\n`,
        'utf8',
      );
    } catch {
      // non-fatal best-effort PID tracking for Invoke-StopAll
    }
  }

  function readLiveStandaloneSsh() {
    if (!resolvedRemoteSshStatePath) return null;
    const st = readStandaloneRemoteSshState(resolvedRemoteSshStatePath, {
      existsSync,
      readFileSync,
      isPidAliveImpl,
    });
    return st.alive ? st : null;
  }

  function spawnNamedTunnel(binary, cleanToken, fallbackWebUrl, fallbackRemoteHost, fallbackRemoteProto) {
    if (stopped) return;
    killChild(namedChild);
    namedChild = null;
    try {
      const child = spawnImpl(binary, ['tunnel', '--no-autoupdate', 'run', '--token', cleanToken], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      namedChild = child;
      syncBridgeTunnelPids();
      let sawConnected = false;

      const onOutput = (chunk) => {
        const text = chunk.toString('utf8');
        if (!sawConnected && /Registered tunnel connection|Connection .* registered/i.test(text)) {
          sawConnected = true;
          namedFailures = 0;
          updateState({
            installed: true,
            running: true,
            mode: 'named',
            publicUrl: fallbackWebUrl,
            remoteUrl: fallbackRemoteHost ? `https://${fallbackRemoteHost}` : null,
            remoteProtocol: fallbackRemoteHost ? fallbackRemoteProto || 'ssh' : null,
            error: null,
          });
        }
      };
      child.stdout?.on('data', onOutput);
      child.stderr?.on('data', onOutput);

      child.on('error', (err) => {
        if (namedChild !== child) return;
        namedChild = null;
        namedFailures += 1;
        updateState({
          running: false,
          mode: 'stopped',
          error: `cloudflared failed: ${err.message}`.slice(0, 180),
        });
        scheduleRestart(
          () => spawnNamedTunnel(binary, cleanToken, fallbackWebUrl, fallbackRemoteHost, fallbackRemoteProto),
          namedFailures,
        );
      });

      child.on('exit', (code) => {
        if (namedChild !== child) return;
        namedChild = null;
        if (stopped) return;
        namedFailures += 1;
        updateState({
          running: false,
          mode: 'stopped',
          error: `cloudflared exited (code ${code ?? 'unknown'})`,
        });
        scheduleRestart(
          () => spawnNamedTunnel(binary, cleanToken, fallbackWebUrl, fallbackRemoteHost, fallbackRemoteProto),
          namedFailures,
        );
      });

      // Optimistically mark running if process stays alive after 2.5s
      const aliveTimer = setTimeout(() => {
        if (!stopped && namedChild === child && !sawConnected) {
          updateState({
            installed: true,
            running: true,
            mode: 'named',
            publicUrl: fallbackWebUrl,
            remoteUrl: fallbackRemoteHost ? `https://${fallbackRemoteHost}` : null,
            remoteProtocol: fallbackRemoteHost ? fallbackRemoteProto || 'ssh' : null,
            error: null,
          });
        }
      }, 2500);
      aliveTimer.unref?.();
      restartTimers.push(aliveTimer);
    } catch (err) {
      updateState({ running: false, mode: 'stopped', error: `cloudflared spawn failed: ${err.message}` });
    }
  }

  function spawnQuickWebTunnel(binary) {
    if (stopped) return;
    killChild(webChild);
    webChild = null;
    try {
      const child = spawnImpl(
        binary,
        ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${localPort}`],
        {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      webChild = child;
      syncBridgeTunnelPids();

      const onOutput = (chunk) => {
        const foundUrl = extractTryCloudflareUrl(chunk.toString('utf8'));
        if (foundUrl) {
          webFailures = 0;
          updateState({
            installed: true,
            running: true,
            mode: 'quick',
            publicUrl: foundUrl,
            error: null,
          });
        }
      };
      child.stdout?.on('data', onOutput);
      child.stderr?.on('data', onOutput);

      child.on('error', (err) => {
        if (webChild !== child) return;
        webChild = null;
        webFailures += 1;
        updateState({
          running: Boolean(remoteChild && state.remoteUrl),
          publicUrl: null,
          error: `CF Web Tunnel error: ${err.message}`.slice(0, 180),
        });
        scheduleRestart(() => spawnQuickWebTunnel(binary), webFailures);
      });

      child.on('exit', (code) => {
        if (webChild !== child) return;
        webChild = null;
        if (stopped) return;
        webFailures += 1;
        updateState({
          running: Boolean(remoteChild && state.remoteUrl),
          publicUrl: null,
          error: `CF Web Tunnel exited (code ${code ?? 'unknown'})`,
        });
        scheduleRestart(() => spawnQuickWebTunnel(binary), webFailures);
      });
    } catch (err) {
      updateState({ error: `CF Web Tunnel spawn failed: ${err.message}`.slice(0, 180) });
    }
  }

  function spawnQuickRemoteTunnel(binary, targetUrl, protocol) {
    if (stopped) return;
    killChild(remoteChild);
    remoteChild = null;
    try {
      const child = spawnImpl(binary, ['tunnel', '--no-autoupdate', '--url', targetUrl], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      remoteChild = child;
      syncBridgeTunnelPids();

      const onOutput = (chunk) => {
        const foundUrl = extractTryCloudflareUrl(chunk.toString('utf8'));
        if (foundUrl) {
          remoteFailures = 0;
          updateState({
            installed: true,
            running: true,
            mode: 'quick',
            remoteUrl: foundUrl,
            remoteProtocol: protocol,
            error: null,
          });
        }
      };
      child.stdout?.on('data', onOutput);
      child.stderr?.on('data', onOutput);

      child.on('error', () => {
        if (remoteChild !== child) return;
        remoteChild = null;
        remoteFailures += 1;
        updateState({ remoteUrl: null });
        scheduleRestart(() => spawnQuickRemoteTunnel(binary, targetUrl, protocol), remoteFailures);
      });

      child.on('exit', () => {
        if (remoteChild !== child) return;
        remoteChild = null;
        if (stopped) return;
        remoteFailures += 1;
        updateState({ remoteUrl: null });
        scheduleRestart(() => spawnQuickRemoteTunnel(binary, targetUrl, protocol), remoteFailures);
      });
    } catch {
      // non-fatal; keep web tunnel alive
    }
  }

  async function start() {
    stopped = false;
    clearTimers();

    const binary = findBinaryImpl
      ? await findBinaryImpl()
      : await findCloudflaredBinary({ platform, env, existsSync, execFileImpl });
    resolvedBinary = binary;

    if (!binary) {
      updateState({
        installed: false,
        running: false,
        mode: 'not_installed',
        publicUrl: null,
        remoteUrl: null,
        remoteProtocol: null,
        serviceStatus: null,
        error: null,
      });
      return getPublicStatus();
    }

    const ingress = readDiscoveredIngress({ platform, env, existsSync, readFileSync, homedir });
    const webUrlFromConfig = normalizeHttpsUrl(configuredPublicUrl) || ingress.webUrl || null;
    const remoteHostFromConfig = normalizeRemoteHost(configuredRemoteHost) || ingress.remoteHost || null;
    const remoteProtoFromConfig =
      ingress.remoteProtocol ||
      (configuredRemoteTarget && /^rdp:/i.test(configuredRemoteTarget) ? 'rdp' : 'ssh');

    // 1. Check existing Windows Service first (never duplicate if service is already managing tunnel)
    if (platform === 'win32' || detectServiceImpl) {
      const svc = detectServiceImpl
        ? await detectServiceImpl()
        : await defaultDetectWindowsService({ execFileImpl, tryStart: autoStart !== false });
      if (svc?.exists && svc.status === 'Running') {
        updateState({
          installed: true,
          running: true,
          mode: 'service',
          publicUrl: webUrlFromConfig,
          remoteUrl: remoteHostFromConfig ? `https://${remoteHostFromConfig}` : null,
          remoteProtocol: remoteHostFromConfig ? remoteProtoFromConfig : null,
          serviceStatus: 'Running',
          error: null,
        });
        return getPublicStatus();
      }
      if (svc?.exists && autoStart === false) {
        updateState({
          installed: true,
          running: false,
          mode: 'stopped',
          publicUrl: webUrlFromConfig,
          remoteUrl: remoteHostFromConfig ? `https://${remoteHostFromConfig}` : null,
          remoteProtocol: remoteHostFromConfig ? remoteProtoFromConfig : null,
          serviceStatus: svc.status || 'Stopped',
          error: null,
        });
        return getPublicStatus();
      }
    }

    if (autoStart === false) {
      updateState({
        installed: true,
        running: false,
        mode: 'stopped',
        publicUrl: webUrlFromConfig,
        remoteUrl: remoteHostFromConfig ? `https://${remoteHostFromConfig}` : null,
        remoteProtocol: remoteHostFromConfig ? remoteProtoFromConfig : null,
        serviceStatus: null,
        error: null,
      });
      return getPublicStatus();
    }

    // 2. Local CF_TUNNEL_TOKEN (supervised named tunnel)
    const cleanToken = String(tunnelToken || '').trim();
    if (cleanToken) {
      updateState({
        installed: true,
        running: false,
        mode: 'named',
        publicUrl: webUrlFromConfig,
        remoteUrl: remoteHostFromConfig ? `https://${remoteHostFromConfig}` : null,
        remoteProtocol: remoteHostFromConfig ? remoteProtoFromConfig : null,
        serviceStatus: null,
        error: null,
      });
      spawnNamedTunnel(binary, cleanToken, webUrlFromConfig, remoteHostFromConfig, remoteProtoFromConfig);
      return getPublicStatus();
    }

    // 3. Zero-config Quick Tunnel (Web + optional Remote SSH/RDP when local port is open)
    updateState({
      installed: true,
      running: false,
      mode: 'quick',
      publicUrl: null,
      remoteUrl: null,
      remoteProtocol: null,
      serviceStatus: null,
      error: null,
    });
    spawnQuickWebTunnel(binary);

    const parsedRemote = parseRemoteTarget(configuredRemoteTarget);
    const standaloneSsh = readLiveStandaloneSsh();
    if (standaloneSsh) {
      // Independent PhotoBooth-RemoteSSH watchdog is already managing SSH (:22).
      // Do NOT spawn a duplicate SSH cloudflared child inside Bridge.
      updateState({
        installed: true,
        running: state.running || standaloneSsh.running,
        remoteUrl: standaloneSsh.remoteUrl,
        remoteProtocol: 'ssh',
      });
    } else if (parsedRemote.mode === 'explicit' && parsedRemote.url) {
      spawnQuickRemoteTunnel(binary, parsedRemote.url, parsedRemote.protocol);
    } else if (parsedRemote.mode === 'auto') {
      const sshOpen = await probePortImpl(22, 280);
      if (stopped) return getPublicStatus();
      if (sshOpen) {
        spawnQuickRemoteTunnel(binary, 'tcp://127.0.0.1:22', 'ssh');
      } else {
        const rdpOpen = await probePortImpl(3389, 280);
        if (!stopped && rdpOpen) {
          spawnQuickRemoteTunnel(binary, 'rdp://127.0.0.1:3389', 'rdp');
        }
      }
    }

    return getPublicStatus();
  }

  function stop() {
    stopped = true;
    clearTimers();
    killChild(webChild);
    killChild(remoteChild);
    killChild(namedChild);
    webChild = null;
    remoteChild = null;
    namedChild = null;
    syncBridgeTunnelPids();
  }

  async function restart() {
    stop();
    webFailures = 0;
    remoteFailures = 0;
    namedFailures = 0;
    return start();
  }

  function getAllowedHostnames() {
    const hosts = new Set();
    const candidates = [state.publicUrl, configuredPublicUrl];
    for (const raw of candidates) {
      const url = normalizeHttpsUrl(raw);
      if (url) {
        try {
          hosts.add(new URL(url).hostname.toLowerCase());
        } catch {
          // ignore
        }
      }
    }
    return hosts;
  }

  function getPublicStatus() {
    const localSshUser = detectLocalSshUser({ env });
    const standalone = readLiveStandaloneSsh();
    const lastSshdHeal = readLastSshdHealSnapshot(resolvedHealPath, { existsSync, readFileSync });
    if (standalone) {
      return {
        installed: true,
        running: state.running || standalone.running,
        mode: state.mode === 'not_installed' ? standalone.mode : state.mode,
        publicUrl: state.publicUrl,
        remoteUrl: standalone.remoteUrl || state.remoteUrl,
        remoteProtocol: 'ssh',
        remoteStandalone: true,
        remoteMode: standalone.mode,
        remoteRunning: standalone.running,
        remoteSshdStatus: standalone.sshdStatus,
        remoteSshdMode: standalone.sshdMode || lastSshdHeal?.sshdMode || null,
        remoteSshUser: standalone.sshUser || localSshUser,
        remoteUpdatedAt: standalone.updatedAt,
        serviceStatus: state.serviceStatus,
        // Prefer standalone sshd/watchdog error over Kiosk tunnel error when RemoteSSH is active
        error: standalone.error ?? state.error,
        tunnelError: state.error,
        sshdError: standalone.error || lastSshdHeal?.diagnosticError || null,
        ...(lastSshdHeal ? { lastSshdHeal } : {}),
        binaryFound: Boolean(resolvedBinary || standalone.alive),
        updatedAt: state.updatedAt,
      };
    }
    return {
      installed: state.installed,
      running: state.running,
      mode: state.mode,
      publicUrl: state.publicUrl,
      remoteUrl: state.remoteUrl,
      remoteProtocol: state.remoteProtocol,
      remoteStandalone: false,
      remoteSshUser: state.remoteUrl && state.remoteProtocol !== 'rdp' ? localSshUser : null,
      serviceStatus: state.serviceStatus,
      error: state.error,
      tunnelError: state.error,
      sshdError: lastSshdHeal?.diagnosticError || null,
      ...(lastSshdHeal ? { lastSshdHeal } : {}),
      binaryFound: Boolean(resolvedBinary),
      updatedAt: state.updatedAt,
    };
  }

  return {
    start,
    stop,
    restart,
    getPublicStatus,
    getAllowedHostnames,
  };
}
