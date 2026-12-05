import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { assertSafeCentralUrl, createCentralClient } from './central-client.mjs';
import { createDslrAdapter } from './camera-dslr.mjs';
import { createPrinter } from './printer.mjs';
import { createAssetCache } from './asset-cache.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

function readBuildInfo() {
  for (const candidate of [path.join(repoRoot, 'version.json'), path.join(__dirname, 'package.json')]) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        return {
          version: String(parsed.version || '1.0.0'),
          commit: typeof parsed.commit === 'string' ? parsed.commit : null,
          builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : null,
        };
      }
    } catch {
      // ignore malformed version file
    }
  }
  return { version: '1.0.0', commit: null, builtAt: null };
}

const buildInfo = readBuildInfo();

const centralUrl = assertSafeCentralUrl(process.env.CENTRAL_API_URL);
const boothId = process.env.BOOTH_ID;
const boothToken = process.env.BOOTH_TOKEN;
const port = Number(process.env.LOCAL_PORT || 8181);
const dataDir = path.resolve(process.env.BRIDGE_DATA_DIR || path.join(repoRoot, 'data/bridge'));
const kioskDistDir = path.resolve(process.env.KIOSK_DIST_DIR || path.join(repoRoot, 'dist/kiosk'));

if (!boothId || !boothToken) {
  throw new Error('Set CENTRAL_API_URL, BOOTH_ID, and BOOTH_TOKEN.');
}

const centralClient = createCentralClient({
  centralUrl,
  boothId,
  boothToken,
  queueDir: path.join(dataDir, 'queue'),
});
const assetCache = createAssetCache(path.join(dataDir, 'cache'));
const dslrAdapter = createDslrAdapter();
const printer = createPrinter();

let centralReachable = false;
let latestBootstrap = assetCache.readCachedBootstrap();
let activeOrderId = null;
let activeOrderStartedAt = 0;
let pendingUpdate = false;
let targetReleaseId = null;

function clearStaleActiveOrder() {
  // Auto-release active lock if a session somehow abandoned for > 15 minutes
  if (activeOrderId && Date.now() - activeOrderStartedAt > 15 * 60 * 1000) {
    activeOrderId = null;
    activeOrderStartedAt = 0;
  }
}

let listenPort = port;

const app = express();
app.disable('x-powered-by');

// DNS rebinding guard: allow only loopback Host headers
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  const allowed = new Set([`127.0.0.1:${listenPort}`, `localhost:${listenPort}`, `[::1]:${listenPort}`]);
  if (!allowed.has(host)) {
    return res.status(403).json({ error: 'forbidden_host' });
  }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  return next();
});

app.use(express.json({ limit: '45mb' }));

// Cached branding/frame assets served locally
app.get('/cached-assets/:subDir/:fileName', (req, res) => {
  const fullPath = assetCache.resolveServePath(req.params.subDir, req.params.fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'asset_not_found' });
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.sendFile(fullPath);
});

// Preflight readiness check before Kiosk accepts payment
app.get('/api/readiness', async (_req, res) => {
  clearStaleActiveOrder();
  const cameraMode = latestBootstrap?.config?.studio?.cameraMode || 'webrtc';
  const dslrStatus = cameraMode === 'webrtc' ? { ready: true } : await dslrAdapter.checkReady();
  const printerEnabled = latestBootstrap?.config?.printer?.enabled !== false;
  const printerConfigured = !printerEnabled || printer.isConfigured();

  let reason = null;
  if (!centralReachable) reason = 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์กลางได้ กรุณาตรวจสอบอินเทอร์เน็ต';
  else if (cameraMode === 'dslr' && !dslrStatus.ready) reason = 'กล้อง DSLR ไม่พร้อมใช้งาน';

  return res.json({
    ready: Boolean(centralReachable && (cameraMode !== 'dslr' || dslrStatus.ready)),
    centralReachable,
    dslrReachable: Boolean(dslrStatus.ready),
    printerConfigured,
    activeOrderId,
    cameraMode,
    queuedUploads: centralClient.queuedCount(),
    bridgeVersion: buildInfo.version,
    commit: buildInfo.commit,
    pendingUpdate,
    targetReleaseId,
    reason,
  });
});

// Remote booth config + categories + frames (localized to cache)
app.get('/api/bootstrap', async (_req, res) => {
  try {
    const fresh = await centralClient.request(centralClient.boothPath('/config'), { timeoutMs: 8000 });
    centralReachable = true;
    const localized = await assetCache.localizeBootstrap(fresh, centralClient);
    latestBootstrap = localized;
    return res.json(localized);
  } catch (err) {
    centralReachable = false;
    if (latestBootstrap) {
      return res.json({ ...latestBootstrap, stale: true });
    }
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/vouchers/preview', async (req, res) => {
  try {
    const data = await centralClient.request(centralClient.boothPath('/vouchers/preview'), {
      method: 'POST',
      body: req.body,
    });
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/tickets/validate', async (req, res) => {
  try {
    const data = await centralClient.request(centralClient.boothPath('/tickets/validate'), {
      method: 'POST',
      body: req.body,
    });
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/orders', async (req, res) => {
  clearStaleActiveOrder();
  if (!centralReachable) {
    return res.status(503).json({ error: 'booth_offline' });
  }
  try {
    const data = await centralClient.request(centralClient.boothPath('/orders'), {
      method: 'POST',
      body: req.body,
      timeoutMs: 15_000,
    });
    activeOrderId = data.orderId;
    activeOrderStartedAt = Date.now();
    return res.status(201).json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.get('/api/orders/:orderId', async (req, res) => {
  try {
    const data = await centralClient.request(
      centralClient.boothPath(`/orders/${encodeURIComponent(req.params.orderId)}`),
      { timeoutMs: 8000 },
    );
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.delete('/api/orders/:orderId', async (req, res) => {
  try {
    const data = await centralClient.request(
      centralClient.boothPath(`/orders/${encodeURIComponent(req.params.orderId)}`),
      { method: 'DELETE', timeoutMs: 10_000 },
    );
    if (activeOrderId === req.params.orderId) {
      activeOrderId = null;
      activeOrderStartedAt = 0;
    }
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/orders/:orderId/status', async (req, res) => {
  const apiPath = centralClient.boothPath(`/orders/${encodeURIComponent(req.params.orderId)}/status`);
  if (['completed', 'failed'].includes(req.body?.status) && activeOrderId === req.params.orderId) {
    activeOrderId = null;
    activeOrderStartedAt = 0;
  }
  try {
    const data = await centralClient.request(apiPath, { method: 'POST', body: req.body, timeoutMs: 8000 });
    return res.json(data);
  } catch (err) {
    if (!err.status || err.status >= 500) {
      centralClient.enqueue({ apiPath, method: 'POST', body: req.body });
      return res.status(202).json({ ok: true, queued: true });
    }
    return res.status(err.status).json({ error: err.message });
  }
});

// Hybrid DSLR capture endpoint
app.post('/api/camera/capture', async (_req, res) => {
  try {
    const result = await dslrAdapter.capturePhoto();
    return res.json(result);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

// Silent Windows print endpoint
app.post('/api/print', async (req, res) => {
  const printerCfg = latestBootstrap?.config?.printer || {};
  if (printerCfg.enabled === false) {
    return res.json({ status: 'skipped', reason: 'printer_disabled' });
  }
  try {
    const result = await printer.printComposite({
      dataUrl: req.body?.dataUrl,
      copies: req.body?.copies || 1,
      printerName: req.body?.printerName || printerCfg.printerName || '',
      paperProfile: req.body?.paperProfile || printerCfg.paperProfile || '4x6',
    });
    return res.json(result);
  } catch (err) {
    console.error('Silent print failed:', err.message);
    return res.status(500).json({ status: 'failed', error: err.message });
  }
});

// Upload final composite/GIF/photos to Central Server (with local disk retry fallback)
app.post('/api/sessions', async (req, res) => {
  const apiPath = centralClient.boothPath('/sessions');
  if (req.body?.orderId && activeOrderId === req.body.orderId) {
    activeOrderId = null;
    activeOrderStartedAt = 0;
  }
  try {
    const data = await centralClient.request(apiPath, {
      method: 'POST',
      body: req.body,
      timeoutMs: 30_000,
    });
    return res.status(201).json(data);
  } catch (err) {
    if (!err.status || err.status >= 500) {
      const queueId = centralClient.enqueue({ apiPath, method: 'POST', body: req.body, timeoutMs: 30_000 });
      return res.status(202).json({
        queued: true,
        queueId,
        error: 'upload_queued_for_retry',
      });
    }
    return res.status(err.status).json({ error: err.message });
  }
});

app.post('/api/sessions/:sessionId/email', async (req, res) => {
  try {
    const data = await centralClient.request(
      centralClient.boothPath(`/sessions/${encodeURIComponent(req.params.sessionId)}/email`),
      { method: 'POST', body: req.body, timeoutMs: 12_000 },
    );
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

// Serve built React Kiosk SPA
if (fs.existsSync(kioskDistDir)) {
  app.use(express.static(kioskDistDir, { index: false }));
  app.get('/', (_req, res) => res.sendFile(path.join(kioskDistDir, 'index.html')));
} else {
  app.get('/', (_req, res) =>
    res
      .status(503)
      .type('html')
      .send('<h1>Kiosk UI not built</h1><p>Run <code>npm run build:kiosk</code> first.</p>'),
  );
}

let stopped = false;

async function syncHeartbeat() {
  try {
    const cameraMode = latestBootstrap?.config?.studio?.cameraMode || 'webrtc';
    const dslrStatus = cameraMode === 'webrtc' ? { ready: true } : await dslrAdapter.checkReady();
    const hb = await centralClient.request(centralClient.boothPath('/heartbeat'), {
      method: 'POST',
      body: {
        cameraReady: cameraMode === 'webrtc' ? true : dslrStatus.ready,
        printerReady: printer.isConfigured(),
        activeOrderId,
        bridgeVersion: buildInfo.commit ? `${buildInfo.version}+${buildInfo.commit}` : buildInfo.version,
      },
      timeoutMs: 8000,
    });
    pendingUpdate = Boolean(hb?.pendingUpdate);
    targetReleaseId = hb?.targetReleaseId || null;
    centralReachable = true;
    await centralClient.flushQueue();
  } catch (err) {
    centralReachable = false;
    console.error('Bridge heartbeat failed:', err.message);
  }
}

const heartbeatTimer = setInterval(() => {
  if (!stopped) syncHeartbeat();
}, 25_000);
heartbeatTimer.unref();

const server = app.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr === 'object') {
    listenPort = addr.port;
  }
  console.log(JSON.stringify({ event: 'bridge_started', boothId, url: `http://127.0.0.1:${listenPort}` }));
  syncHeartbeat();
});

function shutdown(signal) {
  if (stopped) return;
  stopped = true;
  clearInterval(heartbeatTimer);
  activeOrderId = null;
  console.log(JSON.stringify({ event: 'bridge_shutdown', signal }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
