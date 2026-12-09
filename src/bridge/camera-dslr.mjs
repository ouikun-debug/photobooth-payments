import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { exec, execFile, spawn as nodeSpawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHeadlessDslrAdapter, probeHeadlessDaemon } from './camera-dslr-headless.mjs';
import { mustKeepDigicamFallback, resolveNativeCameraPolicy } from './camera-native-policy.mjs';
import {
  CAMERA_SETTING_FIELDS,
  mergeOptions,
  normalizePropertyValue,
  parsePropertyListText,
  sanitizeCameraSettingValue,
} from './camera-settings.mjs';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export { createHeadlessDslrAdapter, probeHeadlessDaemon };

/**
 * digiCamControl `LiveViewWnd_Show` opens a native "Live view - …" Win32 window on top of
 * Chromium kiosk. We must NOT call LiveViewWnd_Hide (that stops /liveview.jpg). Instead cloak
 * only the OS window belonging to CameraControl.exe (hide + off-screen + TOOLWINDOW) so the
 * HTTP live stream keeps running and Chrome kiosk never loses the topmost view.
 */
export const DIGICAM_LIVEVIEW_WINDOW_PS = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class PbLvHide {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOACTIVATE = 0x0010;
  const int GWL_EXSTYLE = -20;
  const int WS_EX_TOOLWINDOW = 0x00000080;
  const int WS_EX_NOACTIVATE = 0x08000000;
  public static int Hide() {
    var camPids = new HashSet<uint>();
    foreach (var p in System.Diagnostics.Process.GetProcessesByName("CameraControl")) camPids.Add((uint)p.Id);
    if (camPids.Count == 0) return 0;
    int n = 0;
    IntPtr fg = GetForegroundWindow();
    uint fgPid = 0;
    if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (!camPids.Contains(pid)) return true;
      var sb = new StringBuilder(256);
      GetWindowText(h, sb, 256);
      var t = sb.ToString();
      if (t.IndexOf("Live view", StringComparison.OrdinalIgnoreCase) < 0) return true;
      // Keep digiCamControl LV session alive for /liveview.jpg — only cloak the OS chrome.
      ShowWindow(h, 0);
      SetWindowPos(h, HWND_BOTTOM, -32000, -32000, 320, 240, SWP_NOACTIVATE);
      int ex = GetWindowLong(h, GWL_EXSTYLE);
      SetWindowLong(h, GWL_EXSTYLE, ex | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE);
      n++;
      return true;
    }, IntPtr.Zero);
    // If CameraControl stole focus, try to restore Chromium kiosk.
    if (n > 0 && camPids.Contains(fgPid)) {
      foreach (var name in new string[] { "chrome", "msedge", "brave" }) {
        foreach (var p in System.Diagnostics.Process.GetProcessesByName(name)) {
          try {
            if (p.MainWindowHandle != IntPtr.Zero) {
              SetForegroundWindow(p.MainWindowHandle);
              break;
            }
          } catch {}
        }
      }
    }
    return n;
  }
}
"@
[PbLvHide]::Hide()
`.trim();

/** Burst cloak loop (~3.2s @ 40ms) to catch the Live view window as soon as digiCamControl creates it. */
export const DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS = `${DIGICAM_LIVEVIEW_WINDOW_PS.replace(
  /\[PbLvHide\]::Hide\(\)\s*$/,
  `$max = 80
for ($i = 0; $i -lt $max; $i++) {
  [void][PbLvHide]::Hide()
  Start-Sleep -Milliseconds 40
}
`,
)}`.trim();

export async function hideDigiCamLiveViewOsWindows({
  platform = process.platform,
  execFileImpl = execFileAsync,
} = {}) {
  if (platform !== 'win32') {
    return { ok: true, skipped: true, hidden: 0 };
  }
  try {
    const { stdout } = await execFileImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DIGICAM_LIVEVIEW_WINDOW_PS],
      { windowsHide: true, timeout: 4000, maxBuffer: 64 * 1024 },
    );
    const hidden = Number.parseInt(String(stdout || '').trim(), 10);
    return { ok: true, skipped: false, hidden: Number.isFinite(hidden) ? hidden : 0 };
  } catch (err) {
    return { ok: false, skipped: false, hidden: 0, error: String(err?.message || err) };
  }
}

export function startDigiCamLiveViewCloakWatcher({
  platform = process.platform,
  spawnImpl = null,
  execFileImpl = execFileAsync,
} = {}) {
  if (platform !== 'win32') {
    return { ok: true, skipped: true, started: false };
  }
  try {
    if (typeof spawnImpl === 'function') {
      const child = spawnImpl(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS,
        ],
        { windowsHide: true, stdio: 'ignore', detached: true },
      );
      child.unref?.();
      return { ok: true, skipped: false, started: true };
    }
    // Fallback: fire-and-forget via execFile (awaited by caller only if needed)
    void execFileImpl(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS,
      ],
      { windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024 },
    ).catch(() => {});
    return { ok: true, skipped: false, started: true };
  } catch (err) {
    return { ok: false, skipped: false, started: false, error: String(err?.message || err) };
  }
}

const ALLOWED_CAPTURE_MODES = new Set(['Capture', 'CaptureNoAf']);
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 32 * 1024 * 1024; // 32 MB safety cap (plenty for full-res DSLR JPEGs)
const MAX_IDLE_SOCKETS = 4;

/**
 * Incrementally parse HTTP/1.1 Transfer-Encoding: chunked body from `buf`.
 * Returns `{ done: false }` if more bytes are needed, `{ done: true, body, consumed }` when complete,
 * or `{ error: string }` on malformed chunk framing.
 */
function tryDecodeChunked(buf) {
  const parts = [];
  let totalBytes = 0;
  let offset = 0;

  while (true) {
    const lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd === -1) return { done: false };
    const sizeLine = buf.subarray(offset, lineEnd).toString('ascii').split(';')[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeLine)) {
      return { error: `invalid_chunk_size:${sizeLine.slice(0, 24)}` };
    }
    const chunkSize = parseInt(sizeLine, 16);
    offset = lineEnd + 2;

    if (chunkSize === 0) {
      // Terminating chunk: either immediate \r\n (no trailers) or trailer lines ending in \r\n\r\n
      if (buf.length < offset + 2) return { done: false };
      if (buf[offset] === 0x0d && buf[offset + 1] === 0x0a) {
        return { done: true, body: Buffer.concat(parts), consumed: offset + 2 };
      }
      const trailerEnd = buf.indexOf('\r\n\r\n', offset);
      if (trailerEnd === -1) return { done: false };
      return { done: true, body: Buffer.concat(parts), consumed: trailerEnd + 4 };
    }

    totalBytes += chunkSize;
    if (totalBytes > MAX_BODY_BYTES) {
      return { error: 'dslr_http_body_too_large' };
    }
    if (buf.length < offset + chunkSize + 2) return { done: false };
    parts.push(buf.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2; // skip trailing \r\n
  }
}

/**
 * Parse raw HTTP/1.x headers tolerantly: accepts duplicate Content-Length headers
 * emitted by digiCamControl 2.1.6.0 (Griffin.Networking) by taking the first valid value.
 */
function parseRawHttpHead(headText) {
  const lines = headText.split(/\r?\n/);
  const statusLine = lines[0] || '';
  const statusMatch = /^HTTP\/(\d+\.\d+)\s+(\d{3})/i.exec(statusLine);
  if (!statusMatch) {
    throw new Error(`dslr_invalid_http_status_line:${statusLine.slice(0, 64)}`);
  }
  const httpVersion = statusMatch[1];
  const status = Number(statusMatch[2]);
  const headers = {};
  let contentLength = null;

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === 'content-length') {
      if (contentLength === null && /^\d+$/.test(val)) {
        const parsed = Number(val);
        if (Number.isSafeInteger(parsed) && parsed >= 0) {
          contentLength = parsed;
          headers['content-length'] = String(parsed);
        }
      }
      continue;
    }
    headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
  }

  const isChunked = /\bchunked\b/i.test(headers['transfer-encoding'] || '');
  const connectionVal = headers.connection || '';
  const wantsClose =
    /\bclose\b/i.test(connectionVal) || (httpVersion === '1.0' && !/\bkeep-alive\b/i.test(connectionVal));

  return { status, headers, contentLength, isChunked, wantsClose };
}

function assertLoopbackUrl(rawUrl) {
  if (!rawUrl) return null;
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error('DSLR_API_URL must point to loopback (127.0.0.1 or localhost) only.');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('DSLR_API_URL must use http:// on loopback only.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function findNewestImage(dir, afterMs) {
  if (!dir || !fs.existsSync(dir)) return null;
  const candidates = fs
    .readdirSync(dir)
    .filter((f) => /\.(jpe?g|png)$/i.test(f))
    .map((f) => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      return { full, mtimeMs: stat.mtimeMs };
    })
    .filter((entry) => entry.mtimeMs >= afterMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.full || null;
}

function isJpegBuffer(buf) {
  return Boolean(Buffer.isBuffer(buf) && buf.length > 200 && buf[0] === 0xff && buf[1] === 0xd8);
}

function frameFingerprint(buf) {
  const len = buf.length;
  const mid = len >> 1;
  const tailStart = Math.max(0, len - 16);
  return `${len}:${buf.subarray(0, 24).toString('hex')}:${buf.subarray(mid, mid + 16).toString('hex')}:${buf.subarray(tailStart).toString('hex')}`;
}

function parseCameraListText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || trimmed === '?' || /^none$/i.test(trimmed)) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v || '').trim()).filter((v) => v && v !== '?');
      }
    } catch {
      // fall through to line parser
    }
  }
  return trimmed
    .split(/[\r\n,;]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '?' && !/^ok$/i.test(s) && !/^none$/i.test(s));
}

function normalizeLastCaptured(rawText) {
  const cleaned = String(rawText || '').trim();
  if (!cleaned || cleaned === '?' || cleaned === '-' || /^none$/i.test(cleaned)) return '';
  return cleaned;
}

export function createDslrAdapter({
  dslrApiUrl = process.env.DSLR_API_URL || 'http://127.0.0.1:5513',
  dslrCaptureDir = process.env.DSLR_CAPTURE_DIR || '',
  dslrCaptureCmd = process.env.DSLR_CAPTURE_CMD || '',
  dslrCaptureMode = process.env.DSLR_CAPTURE_MODE || 'Capture',
  minFrameIntervalMs = 30,
  idleHideMs = 10_000,
  platform = process.platform,
  hideLiveViewWindow = hideDigiCamLiveViewOsWindows,
  startLiveViewCloakWatcher = startDigiCamLiveViewCloakWatcher,
  spawnImpl = nodeSpawn,
  // Hide ASAP; digiCamControl can create the Live view window a few hundred ms after Show.
  liveViewWindowHideDelayMs = 0,
  // Re-cloak periodically while LV pump is active (catches post-shutter LiveViewWnd_Show).
  liveViewWindowRehideMs = 400,
} = {}) {
  const safeApiUrl = dslrApiUrl ? assertLoopbackUrl(dslrApiUrl) : null;
  const parsedBase = safeApiUrl ? new URL(safeApiUrl) : null;
  const captureCommand = ALLOWED_CAPTURE_MODES.has(String(dslrCaptureMode || '').trim())
    ? String(dslrCaptureMode).trim()
    : 'Capture';

  // Persistent raw loopback TCP Keep-Alive pool with TCP_NODELAY.
  // Uses node:net instead of node:http because digiCamControl 2.1.6.0 (Griffin.Networking)
  // emits duplicate Content-Length headers which Node 22+ llhttp strictly rejects.
  const idleSockets = [];
  const activeSockets = new Set();
  const tcpHost = parsedBase ? parsedBase.hostname.replace(/^\[|\]$/g, '') : '127.0.0.1';
  const tcpPort = parsedBase ? Number(parsedBase.port || 80) : 5513;
  const hostHeader = parsedBase ? parsedBase.host : '127.0.0.1:5513';

  function detachIdleSocket(socket) {
    const idx = idleSockets.indexOf(socket);
    if (idx !== -1) idleSockets.splice(idx, 1);
    if (socket._pbIdleCleanup) {
      socket.removeListener('error', socket._pbIdleCleanup);
      socket.removeListener('close', socket._pbIdleCleanup);
      socket.removeListener('end', socket._pbIdleCleanup);
      delete socket._pbIdleCleanup;
    }
  }

  function releaseSocketToPool(socket) {
    activeSockets.delete(socket);
    if (destroyed || socket.destroyed || !socket.readable || !socket.writable) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }
    if (idleSockets.length >= MAX_IDLE_SOCKETS) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      return;
    }
    const onIdleGone = () => {
      detachIdleSocket(socket);
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    };
    socket._pbIdleCleanup = onIdleGone;
    socket.once('error', onIdleGone);
    socket.once('close', onIdleGone);
    socket.once('end', onIdleGone);
    socket.unref();
    idleSockets.push(socket);
  }

  function acquireSocket() {
    while (idleSockets.length > 0) {
      const s = idleSockets.pop();
      detachIdleSocket(s);
      if (!s.destroyed && s.readable && s.writable) {
        s.ref();
        activeSockets.add(s);
        return { socket: s, reused: true };
      }
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
    const fresh = net.createConnection({ host: tcpHost, port: tcpPort });
    try {
      fresh.setNoDelay(true);
    } catch {
      // ignore
    }
    activeSockets.add(fresh);
    return { socket: fresh, reused: false };
  }

  function runRawHttpOnce(pathWithQuery, { timeoutMs = 2500, allowPooled = true } = {}) {
    return new Promise((resolve, reject) => {
      const { socket, reused } = allowPooled ? acquireSocket() : { socket: null, reused: false };
      let sock = socket;
      if (!sock) {
        sock = net.createConnection({ host: tcpHost, port: tcpPort });
        try {
          sock.setNoDelay(true);
        } catch {
          // ignore
        }
        activeSockets.add(sock);
      }

      let settled = false;
      let rawChunks = [];
      let totalReceived = 0;
      let parsedHead = null;
      let bodyChunks = [];
      let bodyBytes = 0;

      const timer = setTimeout(() => {
        fail(new Error(`dslr_http_timeout_${timeoutMs}ms`), true);
      }, timeoutMs);
      timer.unref?.();

      function cleanupListeners() {
        clearTimeout(timer);
        sock.removeListener('data', onData);
        sock.removeListener('end', onEnd);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
      }

      function succeed(body, keepAliveOk) {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (keepAliveOk) {
          releaseSocketToPool(sock);
        } else {
          activeSockets.delete(sock);
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        resolve({
          status: parsedHead.status,
          ok: parsedHead.status >= 200 && parsedHead.status < 300,
          headers: parsedHead.headers,
          body,
        });
      }

      function fail(err, destroySock = true) {
        if (settled) return;
        settled = true;
        cleanupListeners();
        activeSockets.delete(sock);
        if (destroySock) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
        err._pbReusedNoBytes = Boolean(reused && totalReceived === 0);
        reject(err);
      }

      function inspectBodyProgress() {
        if (!parsedHead) return;
        const { status, contentLength, isChunked, wantsClose } = parsedHead;

        if (status === 204 || status === 304 || (status >= 100 && status < 200)) {
          succeed(Buffer.alloc(0), !wantsClose && bodyBytes === 0);
          return;
        }

        if (isChunked) {
          const combined = bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks);
          const decoded = tryDecodeChunked(combined);
          if (decoded.error) {
            fail(new Error(decoded.error), true);
            return;
          }
          if (decoded.done) {
            succeed(decoded.body, !wantsClose && decoded.consumed === combined.length);
          }
          return;
        }

        if (contentLength !== null) {
          if (contentLength > MAX_BODY_BYTES) {
            fail(new Error('dslr_http_body_too_large'), true);
            return;
          }
          if (bodyBytes >= contentLength) {
            const combined = bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks);
            const exact =
              combined.length === contentLength ? combined : Buffer.from(combined.subarray(0, contentLength));
            succeed(exact, !wantsClose && combined.length === contentLength);
          }
          return;
        }

        // EOF-terminated body: enforce cap while waiting for 'end'
        if (bodyBytes > MAX_BODY_BYTES) {
          fail(new Error('dslr_http_body_too_large'), true);
        }
      }

      function onData(chunk) {
        if (settled) return;
        totalReceived += chunk.length;

        if (!parsedHead) {
          rawChunks.push(chunk);
          const combined = rawChunks.length === 1 ? rawChunks[0] : Buffer.concat(rawChunks);
          let sepIdx = combined.indexOf('\r\n\r\n');
          let sepLen = 4;
          if (sepIdx === -1) {
            sepIdx = combined.indexOf('\n\n');
            sepLen = 2;
          }
          if (sepIdx === -1) {
            if (combined.length > MAX_HEADER_BYTES) {
              fail(new Error('dslr_http_headers_too_large'), true);
            }
            return;
          }

          try {
            const headText = combined.subarray(0, sepIdx).toString('latin1');
            parsedHead = parseRawHttpHead(headText);
          } catch (err) {
            fail(err, true);
            return;
          }

          const remainder = combined.subarray(sepIdx + sepLen);
          rawChunks = [];
          bodyChunks = remainder.length > 0 ? [Buffer.from(remainder)] : [];
          bodyBytes = remainder.length;
          inspectBodyProgress();
          return;
        }

        bodyChunks.push(chunk);
        bodyBytes += chunk.length;
        inspectBodyProgress();
      }

      function onEnd() {
        if (settled) return;
        if (!parsedHead) {
          fail(new Error('dslr_http_unexpected_eof'), true);
          return;
        }
        const combined = bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks);
        if (parsedHead.isChunked) {
          const decoded = tryDecodeChunked(combined);
          if (decoded.done) {
            succeed(decoded.body, false);
          } else {
            fail(new Error(decoded.error || 'dslr_http_truncated_chunked'), true);
          }
          return;
        }
        if (parsedHead.contentLength !== null && combined.length < parsedHead.contentLength) {
          fail(new Error('dslr_http_truncated_body'), true);
          return;
        }
        const finalBody =
          parsedHead.contentLength !== null && combined.length > parsedHead.contentLength
            ? Buffer.from(combined.subarray(0, parsedHead.contentLength))
            : combined;
        succeed(finalBody, false);
      }

      function onError(err) {
        fail(err, true);
      }

      function onClose() {
        if (!settled) {
          if (parsedHead && parsedHead.contentLength === null && !parsedHead.isChunked) {
            const combined = bodyChunks.length === 1 ? bodyChunks[0] : Buffer.concat(bodyChunks);
            succeed(combined, false);
          } else {
            fail(new Error('dslr_http_socket_closed'), true);
          }
        }
      }

      sock.on('data', onData);
      sock.on('end', onEnd);
      sock.on('error', onError);
      sock.on('close', onClose);

      const safePath = String(pathWithQuery || '/').replace(/[\r\n]/g, '');
      const reqBytes =
        `GET ${safePath} HTTP/1.1\r\n` +
        `Host: ${hostHeader}\r\n` +
        `Connection: keep-alive\r\n` +
        `Cache-Control: no-cache\r\n` +
        `\r\n`;

      try {
        sock.write(reqBytes, 'ascii');
      } catch (err) {
        fail(err, true);
      }
    });
  }

  async function requestLocalHttp(pathWithQuery, { timeoutMs = 2500 } = {}) {
    if (!parsedBase) {
      throw new Error('dslr_not_configured');
    }
    try {
      return await runRawHttpOnce(pathWithQuery, { timeoutMs, allowPooled: true });
    } catch (err) {
      // If an idle Keep-Alive socket was closed by digiCamControl right before our write,
      // transparently retry once on a fresh TCP connection.
      if (err && err._pbReusedNoBytes) {
        return await runRawHttpOnce(pathWithQuery, { timeoutMs, allowPooled: false });
      }
      throw err;
    }
  }

  // Live View Single-Producer Real-Time Hub state
  const subscribers = new Set();
  let pumpRunning = false;
  let liveViewOpened = false;
  let captureInFlight = false;
  let idleHideTimer = null;
  let osWindowHideTimer = null;
  let lastOsWindowHideAt = 0;
  let lastFrameBuffer = null;
  let lastFrameFp = '';
  let lastFrameAt = 0;
  let framesSent = 0;
  let framesSkippedDuplicate = 0;
  let recentFrameTimestamps = [];
  let recentFrameDurations = [];
  let destroyed = false;
  let osWindowHideCount = 0;

  function scheduleOsLiveViewWindowHide({ force = false } = {}) {
    if (platform !== 'win32' || typeof hideLiveViewWindow !== 'function') return;
    const now = Date.now();
    // Keep throttle under liveViewWindowRehideMs so periodic re-cloak actually runs.
    if (!force && now - lastOsWindowHideAt < 150) return;
    if (osWindowHideTimer) {
      clearTimeout(osWindowHideTimer);
      osWindowHideTimer = null;
    }
    osWindowHideTimer = setTimeout(
      () => {
        osWindowHideTimer = null;
        lastOsWindowHideAt = Date.now();
        void Promise.resolve(hideLiveViewWindow({ platform }))
          .then((result) => {
            if (result && result.ok && !result.skipped && result.hidden > 0) {
              osWindowHideCount += result.hidden;
            }
          })
          .catch(() => {});
      },
      Math.max(0, liveViewWindowHideDelayMs),
    );
    osWindowHideTimer.unref?.();
  }

  function recordFrameMetric(durationMs) {
    const now = Date.now();
    lastFrameAt = now;
    framesSent += 1;
    recentFrameTimestamps.push(now);
    recentFrameDurations.push(durationMs);
    const cutoff = now - 2000;
    while (recentFrameTimestamps.length > 0 && recentFrameTimestamps[0] < cutoff) {
      recentFrameTimestamps.shift();
      recentFrameDurations.shift();
    }
  }

  function getLiveViewStats() {
    const now = Date.now();
    const cutoff = now - 2000;
    while (recentFrameTimestamps.length > 0 && recentFrameTimestamps[0] < cutoff) {
      recentFrameTimestamps.shift();
      recentFrameDurations.shift();
    }
    let fps = 0;
    if (recentFrameTimestamps.length >= 2) {
      const spanSec = Math.max(0.25, (now - recentFrameTimestamps[0]) / 1000);
      fps = Math.round((recentFrameTimestamps.length / spanSec) * 10) / 10;
    } else if (recentFrameTimestamps.length === 1 && now - recentFrameTimestamps[0] < 1000) {
      fps = 1;
    }
    const avgFrameMs =
      recentFrameDurations.length > 0
        ? Math.round(recentFrameDurations.reduce((a, b) => a + b, 0) / recentFrameDurations.length)
        : 0;
    return {
      active: pumpRunning && subscribers.size > 0,
      subscribers: subscribers.size,
      captureInFlight,
      fps,
      avgFrameMs,
      framesSent,
      framesSkippedDuplicate,
      osWindowHideCount,
      lastFrameAt: lastFrameAt ? new Date(lastFrameAt).toISOString() : null,
    };
  }

  async function startLiveView() {
    if (!safeApiUrl || destroyed) return false;
    if (idleHideTimer) {
      clearTimeout(idleHideTimer);
      idleHideTimer = null;
    }
    try {
      // Pre-cloak + burst watcher BEFORE Show so the WPF window is hidden as soon as it appears.
      scheduleOsLiveViewWindowHide({ force: true });
      if (typeof startLiveViewCloakWatcher === 'function') {
        try {
          startLiveViewCloakWatcher({ platform, spawnImpl });
        } catch {
          // never block Live View start on cloak watcher failures
        }
      }
      const res = await requestLocalHttp('/?CMD=LiveViewWnd_Show', { timeoutMs: 3000 });
      if (res.ok) {
        liveViewOpened = true;
        // LiveViewWnd_Show pops a native digiCamControl window over kiosk — hide OS chrome only.
        scheduleOsLiveViewWindowHide({ force: true });
        if (typeof startLiveViewCloakWatcher === 'function') {
          try {
            startLiveViewCloakWatcher({ platform, spawnImpl });
          } catch {
            // ignore
          }
        }
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  async function stopLiveView({ force = false } = {}) {
    if (idleHideTimer) {
      clearTimeout(idleHideTimer);
      idleHideTimer = null;
    }
    if (!force && subscribers.size > 0) return false;
    pumpRunning = false;
    lastFrameFp = '';
    if (!safeApiUrl || !liveViewOpened) {
      liveViewOpened = false;
      return true;
    }
    liveViewOpened = false;
    try {
      await requestLocalHttp('/?CMD=LiveViewWnd_Hide', { timeoutMs: 2000 });
      return true;
    } catch {
      return false;
    }
  }

  function scheduleIdleHide() {
    if (idleHideTimer) clearTimeout(idleHideTimer);
    idleHideTimer = setTimeout(
      () => {
        idleHideTimer = null;
        if (subscribers.size === 0) {
          void stopLiveView({ force: true });
        }
      },
      Math.max(500, idleHideMs),
    );
    idleHideTimer.unref?.();
  }

  async function fetchLiveViewFrame() {
    if (!safeApiUrl || destroyed) return null;
    const t0 = Date.now();
    const res = await requestLocalHttp('/liveview.jpg', { timeoutMs: 1200 });
    if (!res.ok || !isJpegBuffer(res.body)) return null;
    return { buffer: res.body, durationMs: Math.max(1, Date.now() - t0) };
  }

  async function runPumpLoop() {
    if (pumpRunning || destroyed || !safeApiUrl) return;
    pumpRunning = true;
    if (!liveViewOpened) {
      await startLiveView();
    }

    let consecutiveMisses = 0;
    let lastRehideAt = Date.now();
    while (pumpRunning && !destroyed && subscribers.size > 0) {
      if (captureInFlight) {
        await new Promise((r) => setTimeout(r, 35));
        continue;
      }

      const tickStart = Date.now();
      try {
        const frame = await fetchLiveViewFrame();
        if (frame && !captureInFlight) {
          consecutiveMisses = 0;
          const fp = frameFingerprint(frame.buffer);
          if (fp !== lastFrameFp) {
            lastFrameFp = fp;
            lastFrameBuffer = frame.buffer;
            recordFrameMetric(frame.durationMs);
            for (const listener of subscribers) {
              try {
                listener(frame.buffer);
              } catch {
                // individual subscriber errors must never stall the pumper
              }
            }
          } else {
            framesSkippedDuplicate += 1;
          }
        } else {
          consecutiveMisses += 1;
          // If Nikon/Canon exited Live View (e.g. camera auto-off), gently re-open it
          if (consecutiveMisses === 12 && !captureInFlight) {
            await startLiveView();
            consecutiveMisses = 0;
          }
        }
      } catch {
        consecutiveMisses += 1;
        await new Promise((r) => setTimeout(r, Math.min(400, 60 * consecutiveMisses)));
        continue;
      }

      if (
        platform === 'win32' &&
        liveViewWindowRehideMs > 0 &&
        Date.now() - lastRehideAt >= liveViewWindowRehideMs
      ) {
        lastRehideAt = Date.now();
        scheduleOsLiveViewWindowHide();
      }

      const elapsed = Date.now() - tickStart;
      const waitMs = Math.max(2, minFrameIntervalMs - elapsed);
      await new Promise((r) => setTimeout(r, waitMs));
    }

    pumpRunning = false;
  }

  function subscribeLiveView(listener) {
    if (typeof listener !== 'function') {
      throw new Error('subscribeLiveView requires a callback function');
    }
    if (idleHideTimer) {
      clearTimeout(idleHideTimer);
      idleHideTimer = null;
    }
    subscribers.add(listener);
    // Immediately emit last cached frame if warm so viewer renders on frame 0
    if (lastFrameBuffer && Date.now() - lastFrameAt < 1500) {
      try {
        listener(lastFrameBuffer);
      } catch {
        // ignore
      }
    }
    if (!pumpRunning && safeApiUrl && !destroyed) {
      void runPumpLoop();
    }
    return () => {
      subscribers.delete(listener);
      if (subscribers.size === 0) {
        scheduleIdleHide();
      }
    };
  }

  async function getLastCaptured() {
    if (!safeApiUrl) return '';
    try {
      const res = await requestLocalHttp('/?slc=get&param1=lastcaptured', { timeoutMs: 2000 });
      if (!res.ok) return '';
      return normalizeLastCaptured(res.body.toString('utf8'));
    } catch {
      return '';
    }
  }

  async function listConnectedCameras() {
    if (!safeApiUrl) return { supported: false, cameras: [] };
    try {
      const res = await requestLocalHttp('/?slc=list&param1=cameras', { timeoutMs: 2000 });
      if (res.status === 404 || res.status === 501) {
        return { supported: false, cameras: [] };
      }
      if (!res.ok) return { supported: false, cameras: [] };
      return { supported: true, cameras: parseCameraListText(res.body.toString('utf8')) };
    } catch {
      return { supported: false, cameras: [] };
    }
  }

  async function checkReady() {
    if (dslrCaptureCmd) {
      return {
        ready: true,
        webserverReachable: true,
        cameraConnected: true,
        cameras: [],
        mode: 'cli',
        dslrProvider: 'digicamcontrol',
        liveView: getLiveViewStats(),
      };
    }
    if (!safeApiUrl) {
      return {
        ready: false,
        webserverReachable: false,
        cameraConnected: false,
        cameras: [],
        mode: 'none',
        dslrProvider: 'digicamcontrol',
        liveView: getLiveViewStats(),
      };
    }
    try {
      const res = await requestLocalHttp('/?slc=get&param1=lastcaptured', { timeoutMs: 2500 });
      if (!res.ok) {
        return {
          ready: false,
          webserverReachable: false,
          cameraConnected: false,
          cameras: [],
          mode: 'digicamcontrol',
          dslrProvider: 'digicamcontrol',
          liveView: getLiveViewStats(),
        };
      }
      const camProbe = await listConnectedCameras();
      const cameraConnected = camProbe.supported ? camProbe.cameras.length > 0 : true;
      return {
        ready: cameraConnected,
        webserverReachable: true,
        cameraConnected,
        cameras: camProbe.cameras,
        mode: 'digicamcontrol',
        dslrProvider: 'digicamcontrol',
        liveView: getLiveViewStats(),
      };
    } catch {
      return {
        ready: false,
        webserverReachable: false,
        cameraConnected: false,
        cameras: [],
        mode: 'digicamcontrol',
        dslrProvider: 'digicamcontrol',
        liveView: getLiveViewStats(),
      };
    }
  }

  async function capturePhoto() {
    // Option A: Custom CLI command (e.g. CameraControlCmd.exe /capture /filename "{output}")
    if (dslrCaptureCmd) {
      const tmpFile = path.join(os.tmpdir(), `pb-dslr-${crypto.randomBytes(6).toString('hex')}.jpg`);
      const cmd = dslrCaptureCmd.replaceAll('{output}', tmpFile);
      await execAsync(cmd, { timeout: 15_000 });
      if (!fs.existsSync(tmpFile)) {
        throw new Error('dslr_cli_did_not_create_file');
      }
      const buf = fs.readFileSync(tmpFile);
      fs.unlinkSync(tmpFile);
      return {
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
        source: 'dslr-cli',
      };
    }

    // Option B: digiCamControl local HTTP Webserver (http://127.0.0.1:5513)
    if (!safeApiUrl) throw new Error('dslr_not_configured');

    captureInFlight = true;
    const hadViewers = subscribers.size > 0;
    try {
      // Allow any in-flight liveview.jpg request to clear USB PTP cleanly
      if (hadViewers) {
        await new Promise((r) => setTimeout(r, 40));
      }

      const beforeFile = await getLastCaptured();
      const startedMs = Date.now() - 500;
      const liveViewActive = hadViewers || subscribers.size > 0;

      // When Live View is active on Nikon D5000 + digiCamControl 2.1.6.0, remote UI uses LiveView_Capture
      // (plain CMD=Capture while Live View is open times out on D5000).
      let activeCmd = liveViewActive
        ? captureCommand === 'CaptureNoAf'
          ? 'LiveView_CaptureNoAf'
          : 'LiveView_Capture'
        : captureCommand;
      let didFallbackToLiveViewCapture = activeCmd === 'LiveView_Capture';

      let captureRes = await requestLocalHttp(`/?CMD=${encodeURIComponent(activeCmd)}`, {
        timeoutMs: 12_000,
      }).catch((err) => ({ ok: false, status: 0, body: Buffer.from(String(err?.message || ''), 'utf8') }));

      if (
        liveViewActive &&
        activeCmd === 'LiveView_CaptureNoAf' &&
        (!captureRes.ok || /\b(unknown|invalid|error)\b/i.test(captureRes.body?.toString('utf8') || ''))
      ) {
        activeCmd = 'LiveView_Capture';
        didFallbackToLiveViewCapture = true;
        captureRes = await requestLocalHttp('/?CMD=LiveView_Capture', {
          timeoutMs: 12_000,
        });
      }

      if (!captureRes.ok) {
        throw new Error(`dslr_http_${captureRes.status}`);
      }

      // Poll until a genuinely new file is captured (prevents returning stale previous shot)
      const deadline = Date.now() + 9000;
      let sawChangedName = '';
      let fullResAttempts = 0;
      while (Date.now() < deadline) {
        if (dslrCaptureDir) {
          const newest = findNewestImage(dslrCaptureDir, startedMs);
          if (newest) {
            const buf = fs.readFileSync(newest);
            if (buf.length > 2000) {
              return {
                dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
                source: 'digicamcontrol-dir',
                filename: path.basename(newest),
              };
            }
          }
        } else {
          const currentFile = await getLastCaptured();
          const hasChanged = Boolean(currentFile && currentFile !== beforeFile);
          if (hasChanged) {
            sawChangedName = currentFile;
            fullResAttempts += 1;
            const safeName = path.basename(currentFile);
            const fullRes = await requestLocalHttp(`/image/${encodeURIComponent(safeName)}`, {
              timeoutMs: 5000,
            }).catch(() => null);
            if (fullRes && fullRes.ok && isJpegBuffer(fullRes.body)) {
              return {
                dataUrl: `data:image/jpeg;base64,${fullRes.body.toString('base64')}`,
                source: 'digicamcontrol-full',
                filename: safeName,
              };
            }
            // Retry full-res inside the polling loop while digiCamControl finishes writing the JPEG;
            // fall back to /preview.jpg only after several retries or when close to deadline.
            if (fullResAttempts >= 6 || Date.now() >= deadline - 1500) {
              const prevRes = await requestLocalHttp('/preview.jpg', { timeoutMs: 4000 }).catch(() => null);
              if (prevRes && prevRes.ok && isJpegBuffer(prevRes.body)) {
                return {
                  dataUrl: `data:image/jpeg;base64,${prevRes.body.toString('base64')}`,
                  source: 'digicamcontrol-preview',
                  filename: safeName,
                };
              }
            }
          } else {
            // If digiCamControl silently returned 200 OK for LiveView_CaptureNoAf without triggering shutter,
            // fall back once to LiveView_Capture after 2.5s so capture still succeeds cleanly.
            if (liveViewActive && !didFallbackToLiveViewCapture && Date.now() - startedMs > 3000) {
              didFallbackToLiveViewCapture = true;
              activeCmd = 'LiveView_Capture';
              await requestLocalHttp('/?CMD=LiveView_Capture', { timeoutMs: 12_000 }).catch(() => null);
            } else if (!beforeFile && Date.now() - startedMs > 5500) {
              // Fallback for older digiCamControl versions that don't populate lastcaptured
              const prevRes = await requestLocalHttp('/preview.jpg', { timeoutMs: 4000 }).catch(() => null);
              if (prevRes && prevRes.ok && isJpegBuffer(prevRes.body) && prevRes.body.length > 2000) {
                return {
                  dataUrl: `data:image/jpeg;base64,${prevRes.body.toString('base64')}`,
                  source: 'digicamcontrol-http',
                };
              }
            }
          }
        }
        await new Promise((r) => setTimeout(r, 150));
      }

      if (sawChangedName) {
        throw new Error('dslr_image_download_failed');
      }
      throw new Error('dslr_capture_timeout');
    } finally {
      // Critical for Nikon D5000: camera exits Live View after every shutter press — reopen immediately
      if (hadViewers || subscribers.size > 0) {
        lastFrameFp = '';
        await startLiveView();
      }
      captureInFlight = false;
    }
  }

  function destroy() {
    destroyed = true;
    pumpRunning = false;
    if (idleHideTimer) {
      clearTimeout(idleHideTimer);
      idleHideTimer = null;
    }
    if (osWindowHideTimer) {
      clearTimeout(osWindowHideTimer);
      osWindowHideTimer = null;
    }
    subscribers.clear();
    while (idleSockets.length > 0) {
      const s = idleSockets.pop();
      detachIdleSocket(s);
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
    for (const s of activeSockets) {
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
    activeSockets.clear();
  }

  async function getCameraSettings() {
    if (!safeApiUrl) {
      return {
        ok: false,
        supported: false,
        transport: 'digicamcontrol',
        error: 'dslr_not_configured',
        fields: [],
      };
    }
    const fields = [];
    let anyOk = false;
    for (const field of CAMERA_SETTING_FIELDS) {
      let current = '';
      let available = [];
      try {
        const getRes = await requestLocalHttp(`/?slc=get&param1=${encodeURIComponent(field.digicamParam)}`, {
          timeoutMs: 3000,
        });
        if (getRes.ok) {
          current = normalizePropertyValue(getRes.body.toString('utf8'));
          anyOk = true;
        }
      } catch {
        // ignore per-field
      }
      try {
        const listRes = await requestLocalHttp(
          `/?slc=list&param1=${encodeURIComponent(field.digicamParam)}`,
          {
            timeoutMs: 3000,
          },
        );
        if (listRes.ok) {
          available = parsePropertyListText(listRes.body.toString('utf8'));
          anyOk = true;
        }
      } catch {
        // ignore
      }
      fields.push({
        key: field.key,
        labelTh: field.labelTh,
        hintTh: field.hintTh,
        current,
        options: mergeOptions(current, available, field.key),
      });
    }
    return { ok: anyOk, supported: anyOk, transport: 'digicamcontrol', fields };
  }

  async function applyCameraSettings(values = {}) {
    if (!safeApiUrl) {
      return {
        ok: false,
        supported: false,
        transport: 'digicamcontrol',
        error: 'dslr_not_configured',
        results: [],
      };
    }
    const results = [];
    for (const field of CAMERA_SETTING_FIELDS) {
      if (values[field.key] === undefined) continue;
      let value = '';
      try {
        value = sanitizeCameraSettingValue(values[field.key]);
      } catch (err) {
        results.push({ key: field.key, ok: false, error: err.message || 'invalid' });
        continue;
      }
      if (!value) continue;
      try {
        const res = await requestLocalHttp(
          `/?CMD=Set&Param1=${encodeURIComponent(field.digicamParam)}&Param2=${encodeURIComponent(value)}`,
          { timeoutMs: 5000 },
        );
        const bodyText = res.body?.toString('utf8') || '';
        const ok = res.ok && !/\b(error|fail|unknown|invalid|not\s*supported)\b/i.test(bodyText);
        results.push({ key: field.key, ok, value, detail: bodyText.slice(0, 120) });
      } catch (err) {
        results.push({ key: field.key, ok: false, value, error: String(err?.message || err) });
      }
    }
    return {
      ok: results.length > 0 && results.every((r) => r.ok),
      supported: true,
      transport: 'digicamcontrol',
      results,
    };
  }

  return {
    checkReady,
    capturePhoto,
    startLiveView,
    stopLiveView,
    fetchLiveViewFrame,
    subscribeLiveView,
    getLiveViewStats,
    getCameraSettings,
    applyCameraSettings,
    destroy,
    getProvider: () => 'digicamcontrol',
  };
}

export function normalizeDslrProvider(raw) {
  const v = String(raw || '')
    .trim()
    .toLowerCase();
  if (v === 'headless' || v === 'pb-camera-daemon' || v === 'daemon') return 'headless';
  if (v === 'digicamcontrol' || v === 'digicam' || v === 'dcc') return 'digicamcontrol';
  return 'auto';
}

/**
 * Prefer pb-camera-daemon (:5514) when DSLR_PROVIDER=auto|headless; fall back to digiCamControl (:5513).
 * Auto mode re-probes (not sticky): headless death → digicam; digicam + daemon up later → headless.
 * Native maid/edsdk health without runtime flags / nativeReady is treated as down (strict Phase A–D gates).
 */
export function createPreferredDslrAdapter({
  dslrProvider = process.env.DSLR_PROVIDER || 'auto',
  dslrHeadlessUrl = process.env.DSLR_HEADLESS_URL || 'http://127.0.0.1:5514',
  dslrApiUrl = process.env.DSLR_API_URL || 'http://127.0.0.1:5513',
  fetchImpl,
  nativePolicy = resolveNativeCameraPolicy(),
  /** Cache TTL while on digicam before re-checking whether headless came online (ms). */
  providerProbeCacheMsDigicam = 5_000,
  /** Cache TTL while on headless before re-checking health (ms). Dead daemon fails over immediately. */
  providerProbeCacheMsHeadless = 2_500,
  /** Fired when auto mode switches digicamcontrol ↔ headless (not on first selection). */
  onProviderChange = null,
  ...rest
} = {}) {
  const preference = normalizeDslrProvider(dslrProvider);
  const keepDigicam = mustKeepDigicamFallback(nativePolicy);
  const digicam = createDslrAdapter({ dslrApiUrl, ...rest });
  let headless = null;
  try {
    headless = createHeadlessDslrAdapter({
      dslrHeadlessUrl,
      dslrCaptureMode: rest.dslrCaptureMode,
      minFrameIntervalMs: rest.minFrameIntervalMs,
      idleHideMs: rest.idleHideMs,
    });
  } catch (err) {
    if (preference === 'headless') throw err;
    headless = null;
  }

  let selected =
    preference === 'digicamcontrol' ? 'digicamcontrol' : preference === 'headless' ? 'headless' : null;
  let selectedAt = 0;
  let resolvePromise = null;
  const liveSubscribers = new Set();
  let liveFanoutUnsub = null;

  function active() {
    if (selected === 'headless' && headless) return headless;
    return digicam;
  }

  function remountLiveViewFanout() {
    if (typeof liveFanoutUnsub === 'function') {
      try {
        liveFanoutUnsub();
      } catch {
        // ignore
      }
      liveFanoutUnsub = null;
    }
    if (liveSubscribers.size === 0) return;
    liveFanoutUnsub = active().subscribeLiveView((buf) => {
      for (const listener of liveSubscribers) {
        try {
          listener(buf);
        } catch {
          // ignore subscriber errors
        }
      }
    });
  }

  async function applySelection(next) {
    const prev = selected;
    selected = next;
    selectedAt = Date.now();
    if (prev && prev !== next && liveSubscribers.size > 0) {
      remountLiveViewFanout();
    }
    if (prev && prev !== next && typeof onProviderChange === 'function') {
      try {
        onProviderChange({ previous: prev, next });
      } catch {
        // ignore listener errors — never break capture path
      }
    }
  }

  async function resolveProvider({ force = false } = {}) {
    if (preference === 'digicamcontrol') {
      await applySelection('digicamcontrol');
      return selected;
    }
    if (preference === 'headless') {
      await applySelection('headless');
      return selected;
    }

    if (resolvePromise) return resolvePromise;
    resolvePromise = (async () => {
      const now = Date.now();
      const cacheMs =
        selected === 'headless'
          ? Math.max(0, providerProbeCacheMsHeadless)
          : Math.max(0, providerProbeCacheMsDigicam);

      if (!force && selected && now - selectedAt < cacheMs) {
        if (selected === 'headless' && headless) {
          const quick = await probeHeadlessDaemon(dslrHeadlessUrl, {
            timeoutMs: 400,
            fetchImpl,
            policy: nativePolicy,
          });
          if (quick.ok) {
            selectedAt = Date.now();
            return selected;
          }
          // Headless died inside cache window — fall through to digicam immediately.
        } else {
          return selected;
        }
      }

      if (!headless) {
        await applySelection('digicamcontrol');
        return selected;
      }
      const probe = await probeHeadlessDaemon(dslrHeadlessUrl, {
        timeoutMs: 800,
        fetchImpl,
        policy: nativePolicy,
      });
      if (probe.ok) {
        await applySelection('headless');
      } else if (keepDigicam) {
        await applySelection('digicamcontrol');
      } else {
        // Hard-cut mode: no digiCam net — stay on headless even if down (readiness will fail).
        await applySelection('headless');
      }
      return selected;
    })();
    try {
      return await resolvePromise;
    } finally {
      resolvePromise = null;
    }
  }

  return {
    async checkReady() {
      await resolveProvider();
      const status = await active().checkReady();
      return {
        ...status,
        dslrProvider: selected || status.dslrProvider || 'digicamcontrol',
        dslrProviderPreference: preference,
      };
    },
    async capturePhoto() {
      await resolveProvider({ force: true });
      return active().capturePhoto();
    },
    async startLiveView() {
      await resolveProvider();
      return active().startLiveView();
    },
    async stopLiveView(opts) {
      await resolveProvider();
      return active().stopLiveView(opts);
    },
    async fetchLiveViewFrame() {
      await resolveProvider();
      return active().fetchLiveViewFrame();
    },
    subscribeLiveView(listener) {
      if (typeof listener !== 'function') {
        throw new Error('subscribeLiveView requires a callback function');
      }
      liveSubscribers.add(listener);
      void (async () => {
        await resolveProvider();
        remountLiveViewFanout();
      })();
      return () => {
        liveSubscribers.delete(listener);
        if (liveSubscribers.size === 0) {
          if (typeof liveFanoutUnsub === 'function') {
            try {
              liveFanoutUnsub();
            } catch {
              // ignore
            }
            liveFanoutUnsub = null;
          }
        }
      };
    },
    getLiveViewStats() {
      const stats = active().getLiveViewStats();
      return { ...stats, provider: selected || stats.provider || 'pending' };
    },
    async getCameraSettings() {
      await resolveProvider();
      const primary = active();
      if (typeof primary.getCameraSettings === 'function') {
        const res = await primary.getCameraSettings();
        if (res?.supported || res?.ok) return { ...res, provider: selected };
      }
      // Headless may own USB — still try digiCam webserver if it answers (manual digiCam open).
      if (primary !== digicam && typeof digicam.getCameraSettings === 'function') {
        const fallback = await digicam.getCameraSettings();
        return { ...fallback, provider: 'digicamcontrol', via: 'fallback' };
      }
      return {
        ok: false,
        supported: false,
        transport: selected || 'pending',
        error: 'camera_settings_unavailable',
        fields: [],
      };
    },
    async applyCameraSettings(values) {
      await resolveProvider();
      const primary = active();
      if (typeof primary.applyCameraSettings === 'function') {
        const res = await primary.applyCameraSettings(values);
        if (res?.ok || (Array.isArray(res?.results) && res.results.some((r) => r.ok))) {
          return { ...res, provider: selected };
        }
      }
      if (primary !== digicam && typeof digicam.applyCameraSettings === 'function') {
        const fallback = await digicam.applyCameraSettings(values);
        return { ...fallback, provider: 'digicamcontrol', via: 'fallback' };
      }
      return {
        ok: false,
        supported: false,
        transport: selected || 'pending',
        error: 'camera_settings_unavailable',
        results: [],
      };
    },
    destroy() {
      liveSubscribers.clear();
      if (typeof liveFanoutUnsub === 'function') {
        try {
          liveFanoutUnsub();
        } catch {
          // ignore
        }
        liveFanoutUnsub = null;
      }
      try {
        headless?.destroy?.();
      } catch {
        // ignore
      }
      try {
        digicam.destroy?.();
      } catch {
        // ignore
      }
    },
    getProvider: () => selected || 'pending',
    resolveProvider,
  };
}
