import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDatabase } from '../src/server/db.mjs';
import { createMediaStore } from '../src/server/storage.mjs';
import { createAlertEngine } from '../src/server/alerts.mjs';
import { checkOfflineBooths, pruneOldBoothEvents } from '../src/server/cleanup.mjs';
import { createApp } from '../src/server/app.mjs';
import { sha256 } from '../src/server/auth.mjs';
import { classifyWindowsPrinterState, createPrinter } from '../src/bridge/printer.mjs';
import { createBoothTelemetry } from '../src/bridge/telemetry.mjs';

const ADMIN_TOKEN = 'telemetry-test-admin-token-0123456789abcdef';

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test('classifyWindowsPrinterState maps all Win32_Printer error states and stuck spooler jobs accurately', () => {
  assert.equal(classifyWindowsPrinterState({ detectedErrorState: 8 }).code, 'paper_jam');
  assert.equal(classifyWindowsPrinterState({ detectedErrorState: 4 }).code, 'paper_out');
  assert.equal(classifyWindowsPrinterState({ detectedErrorState: 6 }).code, 'ribbon_out');
  assert.equal(classifyWindowsPrinterState({ detectedErrorState: 7 }).code, 'door_open');
  assert.equal(classifyWindowsPrinterState({ workOffline: true }).code, 'printer_offline');
  assert.equal(classifyWindowsPrinterState({ detectedErrorState: 3 }).code, 'paper_low');
  assert.equal(classifyWindowsPrinterState({ detectedErrorState: 5 }).code, 'ribbon_low');
  assert.equal(classifyWindowsPrinterState({ jobs: [{ JobStatus: 'PaperOut, Error' }] }).code, 'paper_out');
  assert.equal(
    classifyWindowsPrinterState({
      nowMs: 1_000_000,
      jobs: [{ JobStatus: 'Printing', SubmittedTime: new Date(1_000_000 - 180_000).toISOString() }],
    }).code,
    'spooler_stuck_job',
  );
  assert.equal(classifyWindowsPrinterState({ detectedErrorState: 2 }).code, 'ok');
});

test('createPrinter paper roll counter persists, warns when low/empty, and resets cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-printer-state-'));
  try {
    const printer = createPrinter({ dryRun: true, stateDir: tmpDir });
    const reset = printer.resetPaperRoll({ rollCapacity: 10, lowThreshold: 3 });
    assert.equal(reset.remaining, 10);
    assert.equal(reset.isLow, false);

    const after7 = printer.decrementPaper(7);
    assert.equal(after7.remaining, 3);
    assert.equal(after7.isLow, true);
    assert.equal(after7.isEmpty, false);

    const after10 = printer.decrementPaper(5);
    assert.equal(after10.remaining, 0);
    assert.equal(after10.isEmpty, true);
    assert.equal(after10.totalPrinted, 12);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createBoothTelemetry writes daily JSONL logs and falls back to durable queue when offline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-telemetry-local-'));
  const queued = [];
  try {
    const fakeClient = {
      boothPath: (s) => `/api/booths/b1${s}`,
      async request() {
        const err = new Error('network_down');
        err.status = 503;
        throw err;
      },
      enqueue(item) {
        queued.push(item);
      },
    };

    const telemetry = createBoothTelemetry({
      logsDir: path.join(tmpDir, 'logs'),
      getCentralClient: () => fakeClient,
      flushIntervalMs: 60_000,
    });
    telemetry.record({
      category: 'printer',
      severity: 'warn',
      code: 'paper_low',
      message: 'เหลือ 20 แผ่น',
    });
    const flushRes = await telemetry.flush();
    assert.equal(flushRes.queued, 1);
    assert.equal(queued.length, 1);
    assert.equal(queued[0].apiPath, '/api/booths/b1/telemetry');

    const recent = telemetry.getRecentLogs(10);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].code, 'paper_low');

    const files = fs.readdirSync(path.join(tmpDir, 'logs')).filter((f) => f.endsWith('.jsonl'));
    assert.equal(files.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('central telemetry, incident dedupe/recovery, LINE + iOS Web Push dispatch, UX funnel, CSV export, and tenant isolation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-telemetry-server-'));
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));

  const lineCalls = [];
  const webPushCalls = [];

  const mockFetch = async (url, init) => {
    lineCalls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 200, text: async () => '{}' };
  };

  const mockWebPush = {
    async sendNotification(sub, payload) {
      webPushCalls.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      if (sub.endpoint.includes('expired-device')) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
      return { statusCode: 201 };
    },
  };

  const alertEngine = createAlertEngine({
    db,
    config: { publicBaseUrl: 'https://photobooth.example.com' },
    fetchImpl: mockFetch,
    webPushClient: mockWebPush,
  });

  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    alertEngine,
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_test',
      adminToken: ADMIN_TOKEN,
      trustCloudflare: false,
      enableRateLimit: false,
      secureCookie: false,
    },
  });

  const { server, baseUrl } = await startServer(app);

  try {
    // Login as Super Admin
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Create 2 booths under different owners to verify strict multi-tenant isolation
    const codeA = await (
      await fetch(`${baseUrl}/api/admin/activation-codes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ note: 'Owner A' }),
      })
    ).json();
    const regA = await fetch(`${baseUrl}/api/admin/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activationCode: codeA.code,
        email: 'owner-a@example.com',
        password: 'Password1234!',
        displayName: 'Owner A',
        boothName: 'Booth A',
        boothId: 'booth-a',
      }),
    });
    assert.equal(regA.status, 201);
    const ownerACookie = regA.headers.get('set-cookie').split(';')[0];
    const ownerAData = await regA.json();
    const boothAToken = ownerAData.booth.deviceToken;

    const boothBToken = 'booth-b-secret-token-123456';
    db.prepare(
      `INSERT INTO booths (id, name, token_hash, enabled, created_at) VALUES ('booth-b', 'Booth B', ?, 1, ?)`,
    ).run(sha256(boothBToken), new Date().toISOString());

    // Configure Owner A LINE + iOS Web Push subscriptions (1 active + 1 expired 410)
    const cfgRes = await fetch(`${baseUrl}/api/admin/alerts/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: ownerACookie },
      body: JSON.stringify({
        lineChannelToken: 'line-channel-secret-token',
        lineTargetId: 'C1234567890group',
        cooldownMinutes: 15,
      }),
    });
    assert.equal(cfgRes.status, 200);

    const vapidRes = await (
      await fetch(`${baseUrl}/api/admin/push/vapid-key`, { headers: { Cookie: ownerACookie } })
    ).json();
    assert.ok(vapidRes.publicKey.length > 20);

    for (const ep of [
      'https://web.push.apple.com/active-ios-device',
      'https://web.push.apple.com/expired-device',
    ]) {
      const subRes = await fetch(`${baseUrl}/api/admin/push/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerACookie },
        body: JSON.stringify({
          subscription: { endpoint: ep, keys: { p256dh: 'p256dh-key-123', auth: 'auth-key-123' } },
        }),
      });
      assert.equal(subRes.status, 201);
    }

    // Booth A sends paper_jam twice + UX funnel steps
    const tel1 = await fetch(`${baseUrl}/api/booths/booth-a/telemetry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          {
            category: 'printer',
            severity: 'critical',
            code: 'paper_jam',
            message: '=CMD|กระดาษติดช่องออก',
          },
          { category: 'ux_funnel', severity: 'info', code: 'session_start', message: 'start' },
          { category: 'ux_funnel', severity: 'info', code: 'payment_paid', message: 'paid' },
          { category: 'ux_funnel', severity: 'info', code: 'session_completed', message: 'done' },
        ],
      }),
    });
    assert.equal(tel1.status, 202);

    // Wait briefly for async alert promises to settle
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(lineCalls.length, 1);
    assert.equal(webPushCalls.length, 2);

    // Expired 410 iOS push subscription should have been auto-deleted
    const remainingSubs = db.prepare(`SELECT COUNT(*) AS cnt FROM push_subscriptions`).get().cnt;
    assert.equal(remainingSubs, 1);

    // Second paper_jam within 15-min cooldown must increment occurrenceCount WITHOUT re-sending LINE
    await fetch(`${baseUrl}/api/booths/booth-a/telemetry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [{ category: 'printer', severity: 'critical', code: 'paper_jam', message: 'ยังติดอยู่' }],
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(lineCalls.length, 1);

    // Booth B reports camera_lost; Owner A must NOT see Booth B's incident
    await fetch(`${baseUrl}/api/booths/booth-b/telemetry`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [{ category: 'camera', severity: 'critical', code: 'camera_lost', message: 'USB unplugged' }],
      }),
    });

    const incA = await (
      await fetch(`${baseUrl}/api/admin/telemetry/incidents?status=active`, {
        headers: { Cookie: ownerACookie },
      })
    ).json();
    assert.equal(incA.incidents.length, 1);
    assert.equal(incA.incidents[0].boothId, 'booth-a');
    assert.equal(incA.incidents[0].occurrenceCount, 2);

    // Owner A blocked from viewing Booth B events explicitly
    const forbiddenEv = await fetch(`${baseUrl}/api/admin/telemetry/events?boothId=booth-b`, {
      headers: { Cookie: ownerACookie },
    });
    assert.equal(forbiddenEv.status, 403);

    // Owner A saves resolution note on Booth A incident
    const patchRes = await fetch(`${baseUrl}/api/admin/telemetry/incidents/${incA.incidents[0].id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: ownerACookie },
      body: JSON.stringify({ status: 'resolved', resolutionNote: 'ดึงเศษกระดาษออกและรีสตาร์ต DNP' }),
    });
    assert.equal(patchRes.status, 200);

    // UX Funnel check
    const funnelRes = await (
      await fetch(`${baseUrl}/api/admin/telemetry/funnel`, { headers: { Cookie: ownerACookie } })
    ).json();
    const startStep = funnelRes.steps.find((s) => s.key === 'session_start');
    const doneStep = funnelRes.steps.find((s) => s.key === 'session_completed');
    assert.equal(startStep.count, 1);
    assert.equal(doneStep.count, 1);

    // CSV export must neutralize leading '=' formula injection
    const csvText = await (
      await fetch(`${baseUrl}/api/admin/telemetry/events/export?format=csv`, {
        headers: { Cookie: ownerACookie },
      })
    ).text();
    assert.ok(csvText.includes("'=CMD|กระดาษติดช่องออก"));

    // Offline booth watcher detects stale booth and auto-resolves on heartbeat
    const oldTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    db.prepare(`UPDATE booths SET last_seen_at = ? WHERE id = 'booth-a'`).run(oldTime);
    const flagged = checkOfflineBooths(db, alertEngine, 3 * 60 * 1000);
    assert.equal(flagged, 1);

    const openOffline = db
      .prepare(`SELECT status FROM booth_incidents WHERE booth_id = 'booth-a' AND code = 'booth_offline'`)
      .get();
    assert.equal(openOffline.status, 'open');

    // Heartbeat brings booth-a back online -> auto-resolves booth_offline
    const hbRes = await fetch(`${baseUrl}/api/booths/booth-a/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cameraReady: true,
        printerReady: true,
        hardwareHealth: { printerCode: 'ok', paperRemaining: 350, paperCapacity: 400 },
      }),
    });
    assert.equal(hbRes.status, 200);
    const afterHbOffline = db
      .prepare(
        `SELECT status, resolved_by FROM booth_incidents WHERE booth_id = 'booth-a' AND code = 'booth_offline'`,
      )
      .get();
    assert.equal(afterHbOffline.status, 'resolved');
    assert.equal(afterHbOffline.resolved_by, 'auto_recovery');

    // Prune old events works cleanly
    const pruned = pruneOldBoothEvents(db, 90);
    assert.equal(pruned, 0);
  } finally {
    app.closeRateLimiters();
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
