import http from 'node:http';
import { isHeadlessDaemonUsable, resolveNativeCameraPolicy } from './camera-native-policy.mjs';

const ALLOWED_CAPTURE_MODES = new Set(['Capture', 'CaptureNoAf']);

function assertLoopbackUrl(rawUrl, label = 'DSLR_HEADLESS_URL') {
  if (!rawUrl) return null;
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error(`${label} must point to loopback (127.0.0.1 or localhost) only.`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${label} must use http:// on loopback only.`);
  }
  return parsed.toString().replace(/\/+$/, '');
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

/**
 * Probe pb-camera-daemon /health on loopback.
 * Gated native backends (maid/edsdk with nativeReady=false) are NOT usable — Bridge must keep digiCam.
 * @returns {Promise<{ ok: boolean, body?: object }>}
 */
export async function probeHeadlessDaemon(baseUrl, { timeoutMs = 800, fetchImpl, policy } = {}) {
  const effectivePolicy = policy || resolveNativeCameraPolicy();
  let safe;
  try {
    safe = assertLoopbackUrl(baseUrl);
  } catch {
    return { ok: false };
  }
  if (!safe) return { ok: false };

  if (typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`${safe}/health`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return { ok: false };
      const body = await res.json().catch(() => null);
      return { ok: isHeadlessDaemonUsable(body, effectivePolicy), body };
    } catch {
      return { ok: false };
    }
  }

  try {
    const res = await httpRequest(safe, '/health', { method: 'GET', timeoutMs });
    if (!res.ok) return { ok: false };
    let body = null;
    try {
      body = JSON.parse(res.body.toString('utf8'));
    } catch {
      body = null;
    }
    return { ok: isHeadlessDaemonUsable(body, effectivePolicy), body };
  } catch {
    return { ok: false };
  }
}

function httpRequest(
  baseUrl,
  pathAndQuery,
  { method = 'GET', timeoutMs = 3000, headers = {}, body = null } = {},
) {
  const base = new URL(baseUrl);
  const u = new URL(pathAndQuery, `${base.origin}/`);
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || 80,
        path: `${u.pathname}${u.search}`,
        method,
        headers: {
          Connection: 'keep-alive',
          Accept: '*/*',
          ...(payload ? { 'Content-Length': String(payload.length) } : {}),
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            ok: (res.statusCode || 500) >= 200 && (res.statusCode || 500) < 300,
            status: res.statusCode || 0,
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * DSLR adapter backed by pb-camera-daemon (no digiCamControl Win32 cloak).
 */
export function createHeadlessDslrAdapter({
  dslrHeadlessUrl = process.env.DSLR_HEADLESS_URL || 'http://127.0.0.1:5514',
  dslrCaptureMode = process.env.DSLR_CAPTURE_MODE || 'Capture',
  minFrameIntervalMs = 30,
  idleHideMs = 10_000,
} = {}) {
  const safeApiUrl = dslrHeadlessUrl ? assertLoopbackUrl(dslrHeadlessUrl) : null;
  const captureCommand = ALLOWED_CAPTURE_MODES.has(String(dslrCaptureMode || '').trim())
    ? String(dslrCaptureMode).trim()
    : 'Capture';

  const subscribers = new Set();
  let pumpRunning = false;
  let liveViewOpened = false;
  let captureInFlight = false;
  let destroyed = false;
  let idleHideTimer = null;
  let lastFrameFp = '';
  let lastFrameAt = 0;
  let framesSent = 0;
  let framesSkippedDuplicate = 0;
  const recentFrameTimestamps = [];
  const recentFrameDurations = [];

  function noteFrame(durationMs) {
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
      osWindowHideCount: 0,
      lastFrameAt: lastFrameAt ? new Date(lastFrameAt).toISOString() : null,
      provider: 'headless',
    };
  }

  async function startLiveView() {
    if (!safeApiUrl || destroyed) return false;
    if (idleHideTimer) {
      clearTimeout(idleHideTimer);
      idleHideTimer = null;
    }
    try {
      const res = await httpRequest(safeApiUrl, '/liveview/start', { method: 'POST', timeoutMs: 4000 });
      liveViewOpened = res.ok;
      return res.ok;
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
      await httpRequest(safeApiUrl, '/liveview/stop', { method: 'POST', timeoutMs: 2500 });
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
    const res = await httpRequest(safeApiUrl, '/liveview.jpg', { method: 'GET', timeoutMs: 1200 });
    if (res.statusCode === 204) return null;
    if (!res.ok || !isJpegBuffer(res.body)) return null;
    return { buffer: res.body, durationMs: Math.max(1, Date.now() - t0) };
  }

  async function runPumpLoop() {
    if (pumpRunning || destroyed || !safeApiUrl) return;
    pumpRunning = true;
    try {
      if (!liveViewOpened) {
        await startLiveView();
      }
      while (!destroyed && subscribers.size > 0) {
        if (captureInFlight) {
          await new Promise((r) => setTimeout(r, 40));
          continue;
        }
        const frame = await fetchLiveViewFrame();
        if (frame?.buffer) {
          const fp = frameFingerprint(frame.buffer);
          if (fp === lastFrameFp) {
            framesSkippedDuplicate += 1;
          } else {
            lastFrameFp = fp;
            noteFrame(frame.durationMs);
            for (const listener of subscribers) {
              try {
                listener(frame.buffer);
              } catch {
                // ignore subscriber errors
              }
            }
          }
        }
        const waitMs = Math.max(0, minFrameIntervalMs - (frame?.durationMs || 0));
        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      }
    } finally {
      pumpRunning = false;
      if (!destroyed && subscribers.size === 0) {
        scheduleIdleHide();
      }
    }
  }

  function subscribeLiveView(listener) {
    if (typeof listener !== 'function') {
      throw new Error('subscribeLiveView requires a callback function');
    }
    if (destroyed) {
      return () => {};
    }
    subscribers.add(listener);
    if (idleHideTimer) {
      clearTimeout(idleHideTimer);
      idleHideTimer = null;
    }
    void runPumpLoop();
    return () => {
      subscribers.delete(listener);
      if (subscribers.size === 0) {
        scheduleIdleHide();
      }
    };
  }

  async function checkReady() {
    if (!safeApiUrl) {
      return {
        ready: false,
        webserverReachable: false,
        cameraConnected: false,
        cameras: [],
        mode: 'headless',
        dslrProvider: 'headless',
        liveView: getLiveViewStats(),
      };
    }
    try {
      const probe = await probeHeadlessDaemon(safeApiUrl, { timeoutMs: 2500 });
      if (!probe.ok) {
        return {
          ready: false,
          webserverReachable: false,
          cameraConnected: false,
          cameras: [],
          mode: 'headless',
          dslrProvider: 'headless',
          liveView: getLiveViewStats(),
        };
      }
      const cameras = Array.isArray(probe.body?.cameras)
        ? probe.body.cameras
            .map((c) => (typeof c === 'string' ? c : c?.name || c?.serial || ''))
            .filter(Boolean)
        : [];
      const cameraConnected = probe.body?.cameraConnected === true || cameras.length > 0;
      return {
        ready: cameraConnected,
        webserverReachable: true,
        cameraConnected,
        cameras,
        mode: 'headless',
        dslrProvider: 'headless',
        liveView: getLiveViewStats(),
      };
    } catch {
      return {
        ready: false,
        webserverReachable: false,
        cameraConnected: false,
        cameras: [],
        mode: 'headless',
        dslrProvider: 'headless',
        liveView: getLiveViewStats(),
      };
    }
  }

  async function capturePhoto() {
    if (!safeApiUrl) throw new Error('dslr_not_configured');
    captureInFlight = true;
    try {
      const res = await httpRequest(safeApiUrl, `/capture?mode=${encodeURIComponent(captureCommand)}`, {
        method: 'POST',
        timeoutMs: 25_000,
      });
      if (!res.ok || !isJpegBuffer(res.body)) {
        throw new Error('headless_capture_failed');
      }
      return {
        dataUrl: `data:image/jpeg;base64,${res.body.toString('base64')}`,
        source: 'dslr-headless',
      };
    } finally {
      captureInFlight = false;
      if (subscribers.size > 0 && !liveViewOpened) {
        await startLiveView();
      }
    }
  }

  function destroy() {
    destroyed = true;
    if (idleHideTimer) {
      clearTimeout(idleHideTimer);
      idleHideTimer = null;
    }
    subscribers.clear();
    pumpRunning = false;
    liveViewOpened = false;
  }

  async function getCameraSettings() {
    if (!safeApiUrl) {
      return { ok: false, supported: false, transport: 'headless', error: 'dslr_not_configured', fields: [] };
    }
    try {
      const res = await httpRequest(safeApiUrl, '/settings', { method: 'GET', timeoutMs: 5000 });
      if (!res.ok) {
        return {
          ok: false,
          supported: false,
          transport: 'headless',
          error: `http_${res.status}`,
          fields: [],
        };
      }
      const body = JSON.parse(res.body.toString('utf8') || '{}');
      return { ...body, transport: body.transport || 'headless' };
    } catch (err) {
      return {
        ok: false,
        supported: false,
        transport: 'headless',
        error: String(err?.message || err),
        fields: [],
      };
    }
  }

  async function applyCameraSettings(values = {}) {
    if (!safeApiUrl) {
      return {
        ok: false,
        supported: false,
        transport: 'headless',
        error: 'dslr_not_configured',
        results: [],
      };
    }
    try {
      const res = await httpRequest(safeApiUrl, '/settings', {
        method: 'PUT',
        timeoutMs: 8000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values || {}),
      });
      const body = JSON.parse(res.body.toString('utf8') || '{}');
      return { ...body, transport: body.transport || 'headless' };
    } catch (err) {
      return {
        ok: false,
        supported: false,
        transport: 'headless',
        error: String(err?.message || err),
        results: [],
      };
    }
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
    getProvider: () => 'headless',
  };
}

export { assertLoopbackUrl as assertHeadlessLoopbackUrl };
