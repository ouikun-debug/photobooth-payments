import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

const ALLOWED_CAPTURE_MODES = new Set(['Capture', 'CaptureNoAf']);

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
  if (!cleaned || cleaned === '?' || /^none$/i.test(cleaned)) return '';
  return cleaned;
}

export function createDslrAdapter({
  dslrApiUrl = process.env.DSLR_API_URL || 'http://127.0.0.1:5513',
  dslrCaptureDir = process.env.DSLR_CAPTURE_DIR || '',
  dslrCaptureCmd = process.env.DSLR_CAPTURE_CMD || '',
  dslrCaptureMode = process.env.DSLR_CAPTURE_MODE || 'Capture',
  minFrameIntervalMs = 30,
  idleHideMs = 10_000,
} = {}) {
  const safeApiUrl = dslrApiUrl ? assertLoopbackUrl(dslrApiUrl) : null;
  const parsedBase = safeApiUrl ? new URL(safeApiUrl) : null;
  const captureCommand = ALLOWED_CAPTURE_MODES.has(String(dslrCaptureMode || '').trim())
    ? String(dslrCaptureMode).trim()
    : 'Capture';

  // Persistent HTTP Keep-Alive pool with TCP_NODELAY for low-latency loopback streaming
  const keepAliveAgent = new http.Agent({
    keepAlive: true,
    keepAliveMsecs: 30_000,
    maxSockets: 4,
    maxFreeSockets: 4,
  });

  function requestLocalHttp(pathWithQuery, { timeoutMs = 2500 } = {}) {
    if (!parsedBase) {
      return Promise.reject(new Error('dslr_not_configured'));
    }
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          protocol: parsedBase.protocol,
          hostname: parsedBase.hostname,
          port: parsedBase.port || 80,
          path: pathWithQuery,
          method: 'GET',
          agent: keepAliveAgent,
          headers: {
            Connection: 'keep-alive',
            'Cache-Control': 'no-cache',
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              status: res.statusCode || 0,
              ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
              headers: res.headers,
              body: Buffer.concat(chunks),
            });
          });
        },
      );

      req.on('socket', (socket) => {
        try {
          socket.setNoDelay(true);
        } catch {
          // ignore if socket already closed
        }
      });

      const timer = setTimeout(() => {
        req.destroy(new Error(`dslr_http_timeout_${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      req.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      req.on('close', () => {
        clearTimeout(timer);
      });
      req.end();
    });
  }

  // Live View Single-Producer Real-Time Hub state
  const subscribers = new Set();
  let pumpRunning = false;
  let liveViewOpened = false;
  let captureInFlight = false;
  let idleHideTimer = null;
  let lastFrameBuffer = null;
  let lastFrameFp = '';
  let lastFrameAt = 0;
  let framesSent = 0;
  let framesSkippedDuplicate = 0;
  let recentFrameTimestamps = [];
  let recentFrameDurations = [];
  let destroyed = false;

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
      const res = await requestLocalHttp('/?CMD=LiveViewWnd_Show', { timeoutMs: 3000 });
      if (res.ok) {
        liveViewOpened = true;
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
        liveView: getLiveViewStats(),
      };
    } catch {
      return {
        ready: false,
        webserverReachable: false,
        cameraConnected: false,
        cameras: [],
        mode: 'digicamcontrol',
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

      const captureRes = await requestLocalHttp(`/?CMD=${encodeURIComponent(captureCommand)}`, {
        timeoutMs: 12_000,
      });
      if (!captureRes.ok) {
        throw new Error(`dslr_http_${captureRes.status}`);
      }

      // Poll until a genuinely new file is captured (prevents returning stale previous shot)
      const deadline = Date.now() + 9000;
      let sawChangedName = '';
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
            const prevRes = await requestLocalHttp('/image/preview.jpg', { timeoutMs: 4000 }).catch(
              () => null,
            );
            if (prevRes && prevRes.ok && isJpegBuffer(prevRes.body)) {
              return {
                dataUrl: `data:image/jpeg;base64,${prevRes.body.toString('base64')}`,
                source: 'digicamcontrol-preview',
                filename: safeName,
              };
            }
          } else if (!beforeFile && Date.now() - startedMs > 1200) {
            // Fallback for older digiCamControl versions that don't populate lastcaptured
            const prevRes = await requestLocalHttp('/image/preview.jpg', { timeoutMs: 4000 }).catch(
              () => null,
            );
            if (prevRes && prevRes.ok && isJpegBuffer(prevRes.body) && prevRes.body.length > 2000) {
              return {
                dataUrl: `data:image/jpeg;base64,${prevRes.body.toString('base64')}`,
                source: 'digicamcontrol-http',
              };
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
    subscribers.clear();
    keepAliveAgent.destroy();
  }

  return {
    checkReady,
    capturePhoto,
    startLiveView,
    stopLiveView,
    fetchLiveViewFrame,
    subscribeLiveView,
    getLiveViewStats,
    destroy,
  };
}
