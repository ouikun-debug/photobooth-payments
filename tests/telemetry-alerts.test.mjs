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
import {
  isVirtualPrinterName,
  identifyCameraConflictProcesses,
  analyzeHardwareSnapshot,
  evaluateDiagnosticScorecard,
} from '../src/bridge/diagnostics.mjs';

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

test('hardware diagnostics detects virtual printers, camera-locking processes, and generates plain-Thai diagnosis', () => {
  // Virtual vs physical printer detection
  assert.equal(isVirtualPrinterName('Microsoft Print to PDF'), true);
  assert.equal(isVirtualPrinterName('Microsoft XPS Document Writer'), true);
  assert.equal(isVirtualPrinterName('OneNote (Desktop)'), true);
  assert.equal(isVirtualPrinterName('Fax'), true);
  assert.equal(isVirtualPrinterName('DNP DS-RX1HS'), false);
  assert.equal(isVirtualPrinterName('Canon SELPHY CP1500'), false);

  // Camera conflict process identification respects cameraMode
  const sampleProcs = [
    { name: 'chrome', pid: 101 },
    { name: 'node', pid: 102 },
    { name: 'EOSUtility3', pid: 201 },
    { name: 'CameraControl', pid: 202 },
    { name: 'obs64', pid: 203 },
    { name: 'WindowsCamera', pid: 204 },
  ];
  const webrtcConflicts = identifyCameraConflictProcesses(sampleProcs, 'webrtc');
  assert.equal(webrtcConflicts.length, 4);
  assert.ok(webrtcConflicts.some((c) => c.processName === 'EOSUtility3'));
  assert.ok(webrtcConflicts.some((c) => c.processName === 'CameraControl'));

  // In dslr/hybrid mode, digiCamControl (CameraControl) is allowed while EOSUtility/OBS/WindowsCamera are still flagged
  const dslrConflicts = identifyCameraConflictProcesses(sampleProcs, 'dslr');
  assert.equal(dslrConflicts.length, 3);
  assert.ok(!dslrConflicts.some((c) => c.processName === 'CameraControl'));
  assert.ok(dslrConflicts.some((c) => c.processName === 'EOSUtility3'));

  // Scenario 1: DSLR USB detected without Webcam driver in webrtc mode + conflicting app + only virtual printer
  const report1 = analyzeHardwareSnapshot({
    cameraMode: 'webrtc',
    configuredPrinterName: 'DNP DS-RX1HS',
    bridgeVersion: '1.2.4+testsha',
    webcams: [],
    imagingDevices: [{ name: 'Canon EOS R50', status: 'OK' }],
    printers: [{ name: 'Microsoft Print to PDF', isDefault: true, workOffline: false }],
    processes: [{ name: 'EOSUtility3', pid: 4512 }],
    dslrStatus: { ready: false, mode: 'none' },
  });
  assert.equal(report1.cameras.webcamCount, 0);
  assert.equal(report1.cameras.imagingCount, 1);
  assert.equal(report1.printers.physicalCount, 0);
  assert.equal(report1.printers.totalCount, 1);
  assert.equal(report1.conflictProcesses.length, 1);
  assert.equal(report1.severity, 'error');
  const codes1 = report1.diagnosis.map((d) => d.code);
  assert.ok(codes1.includes('camera_in_use_conflict'));
  assert.ok(codes1.includes('dslr_usb_only_in_webrtc_mode'));
  assert.ok(codes1.includes('no_physical_printer'));
  assert.ok(report1.summaryLine.includes('Webcam 0'));
  assert.ok(report1.summaryLine.includes('DSLR/Imaging USB 1'));

  // Scenario 1b: Another physical printer exists, but configuredPrinterName is missing / offline
  const report1b = analyzeHardwareSnapshot({
    cameraMode: 'webrtc',
    configuredPrinterName: 'DNP DS-RX1HS',
    webcams: [{ name: 'Logitech BRIO', status: 'OK' }],
    printers: [{ name: 'Canon SELPHY CP1500', isDefault: true, workOffline: false }],
    processes: [],
  });
  assert.ok(report1b.diagnosis.some((d) => d.code === 'configured_printer_missing'));

  const report1c = analyzeHardwareSnapshot({
    cameraMode: 'webrtc',
    configuredPrinterName: 'DNP DS-RX1HS',
    webcams: [{ name: 'Logitech BRIO', status: 'OK' }],
    printers: [{ name: 'DNP DS-RX1HS', isDefault: true, workOffline: true }],
    processes: [],
  });
  assert.ok(report1c.diagnosis.some((d) => d.code === 'printer_offline'));

  // Scenario 2: No camera at all -> critical
  const report2 = analyzeHardwareSnapshot({
    cameraMode: 'webrtc',
    webcams: [],
    imagingDevices: [],
    browserCameras: [],
    printers: [{ name: 'DNP DS-RX1HS', isDefault: true, workOffline: false }],
    processes: [],
  });
  assert.equal(report2.severity, 'critical');
  assert.ok(report2.diagnosis.some((d) => d.code === 'no_camera_detected'));

  // Scenario 3: Healthy setup -> hardware_ok
  const report3 = analyzeHardwareSnapshot({
    cameraMode: 'webrtc',
    configuredPrinterName: 'DNP DS-RX1HS',
    webcams: [{ name: 'EOS Webcam Utility', status: 'OK' }],
    imagingDevices: [{ name: 'Canon EOS R50', status: 'OK' }],
    browserCameras: [{ name: 'EOS Webcam Utility', status: 'OK' }],
    printers: [
      { name: 'Microsoft Print to PDF', isDefault: false, workOffline: false },
      { name: 'DNP DS-RX1HS', isDefault: true, workOffline: false },
    ],
    processes: [{ name: 'chrome', pid: 100 }],
  });
  assert.equal(report3.severity, 'info');
  assert.equal(report3.printers.physicalCount, 1);
  assert.equal(report3.printers.configuredPrinterFound, true);
  assert.equal(report3.diagnosis[0].code, 'hardware_ok');
});

test('heartbeat persists sanitized hardwareInventory with RBAC isolation and camera_in_use_conflict auto-recovers', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-hwdiag-test-'));
  const db = openDatabase(path.join(tmpDir, 'test.sqlite'));
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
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
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Register Owner A (booth-hw-a) and Owner B (booth-hw-b)
    const codeA = await (
      await fetch(`${baseUrl}/api/admin/activation-codes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ note: 'Owner HW A' }),
      })
    ).json();
    const regARes = await fetch(`${baseUrl}/api/admin/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activationCode: codeA.code,
        email: 'hw-a@example.com',
        password: 'Password1234!',
        displayName: 'Owner HW A',
        boothName: 'Booth HW A',
        boothId: 'booth-hw-a',
      }),
    });
    assert.equal(regARes.status, 201);
    const regAData = await regARes.json();
    const boothTokenA = regAData.booth.deviceToken;
    const ownerACookie = regARes.headers.get('set-cookie').split(';')[0];

    const codeB = await (
      await fetch(`${baseUrl}/api/admin/activation-codes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ note: 'Owner HW B' }),
      })
    ).json();
    const regBRes = await fetch(`${baseUrl}/api/admin/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activationCode: codeB.code,
        email: 'hw-b@example.com',
        password: 'Password1234!',
        displayName: 'Owner HW B',
        boothName: 'Booth HW B',
        boothId: 'booth-hw-b',
      }),
    });
    assert.equal(regBRes.status, 201);
    const ownerBCookie = regBRes.headers.get('set-cookie').split(';')[0];

    const sampleInventory = analyzeHardwareSnapshot({
      cameraMode: 'dslr',
      configuredPrinterName: 'DNP DS-RX1HS',
      bridgeVersion: '1.2.4+abc1234',
      webcams: [{ name: 'Logitech BRIO', status: 'OK' }],
      imagingDevices: [{ name: 'Canon EOS R50', status: 'OK' }],
      printers: [
        { name: 'DNP DS-RX1HS', isDefault: true, workOffline: false },
        { name: 'Microsoft Print to PDF', isDefault: false, workOffline: false },
      ],
      processes: [{ name: 'EOSUtility3', pid: 9911 }],
      dslrStatus: {
        ready: true,
        mode: 'headless',
        dslrProvider: 'headless',
        webserverReachable: true,
        cameraConnected: true,
      },
    });
    assert.equal(sampleInventory.cameras.dslrProvider, 'headless');

    // 1. Booth heartbeat persists hardwareInventory
    const hbRes = await fetch(`${baseUrl}/api/booths/booth-hw-a/heartbeat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${boothTokenA}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        cameraReady: true,
        printerReady: true,
        bridgeVersion: '1.2.4+abc1234',
        hardwareInventory: sampleInventory,
      }),
    });
    assert.equal(hbRes.status, 200);

    // 2. Owner A sees sanitized hardwareInventory in GET /api/admin/booths
    const ownerABoothsRes = await fetch(`${baseUrl}/api/admin/booths`, {
      headers: { Cookie: ownerACookie },
    });
    assert.equal(ownerABoothsRes.status, 200);
    const ownerABoothsPayload = await ownerABoothsRes.json();
    const ownerAList = Array.isArray(ownerABoothsPayload) ? ownerABoothsPayload : ownerABoothsPayload.booths;
    const target = ownerAList.find((b) => b.id === 'booth-hw-a');
    assert.ok(target);
    assert.equal(target.hardwareStatus.hardwareInventory.cameras.webcamCount, 1);
    assert.equal(target.hardwareStatus.hardwareInventory.cameras.imagingCount, 1);
    assert.equal(
      target.hardwareStatus.hardwareInventory.cameras.dslrProvider,
      sampleInventory.cameras.dslrProvider,
    );
    assert.equal(target.hardwareStatus.hardwareInventory.printers.physicalCount, 1);
    assert.equal(target.hardwareStatus.hardwareInventory.conflictProcesses.length, 1);
    assert.equal(target.hardwareStatus.hardwareInventory.conflictProcesses[0].processName, 'EOSUtility3');

    // 2b. Multi-tenant isolation: Owner B must NOT see Booth A's hardwareInventory
    const ownerBBoothsRes = await fetch(`${baseUrl}/api/admin/booths`, {
      headers: { Cookie: ownerBCookie },
    });
    assert.equal(ownerBBoothsRes.status, 200);
    const ownerBBoothsPayload = await ownerBBoothsRes.json();
    const ownerBList = Array.isArray(ownerBBoothsPayload) ? ownerBBoothsPayload : ownerBBoothsPayload.booths;
    assert.equal(
      ownerBList.some((b) => b.id === 'booth-hw-a'),
      false,
    );

    // 3. camera_in_use_conflict event opens incident & camera_recovered resolves it automatically
    const ev1 = await fetch(`${baseUrl}/api/booths/booth-hw-a/telemetry`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${boothTokenA}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        events: [
          {
            category: 'camera',
            severity: 'error',
            code: 'camera_in_use_conflict',
            message: 'พบโปรแกรมอื่นกำลังเปิดใช้/แย่งพอร์ตกล้องอยู่: Canon EOS Utility',
          },
        ],
      }),
    });
    assert.equal(ev1.status, 202);

    const openInc = db
      .prepare(
        `SELECT status, title FROM booth_incidents WHERE booth_id = 'booth-hw-a' AND code = 'camera_in_use_conflict'`,
      )
      .get();
    assert.equal(openInc.status, 'open');
    assert.ok(openInc.title.includes('แย่งใช้งานกล้อง'));

    const ev2 = await fetch(`${baseUrl}/api/booths/booth-hw-a/telemetry`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${boothTokenA}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        events: [
          {
            category: 'camera',
            severity: 'info',
            code: 'camera_recovered',
            message: 'ไม่พบโปรแกรมแย่งใช้งานกล้องแล้ว',
          },
        ],
      }),
    });
    assert.equal(ev2.status, 202);

    const resolvedInc = db
      .prepare(
        `SELECT status, resolved_by FROM booth_incidents WHERE booth_id = 'booth-hw-a' AND code = 'camera_in_use_conflict'`,
      )
      .get();
    assert.equal(resolvedInc.status, 'resolved');
    assert.equal(resolvedInc.resolved_by, 'auto_recovery');

    // 4. POST /api/booths/:id/diagnostics persists lastDiagnostics without clobbering cloudflareTunnel/hardwareInventory,
    //    records doctor_audit_failed telemetry on FAIL, and enforces booth/tenant isolation
    const remoteRes = await fetch(`${baseUrl}/api/booths/booth-hw-a/remote-access`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        running: true,
        hostname: 'booth-a-ssh.trycloudflare.com',
        windowsUsername: 'LHOB PHON',
        mode: 'quick',
      }),
    });
    assert.equal(remoteRes.status, 200);

    // 4a. Unauthenticated & cross-booth token must be rejected
    const diagUnauth = await fetch(`${baseUrl}/api/booths/booth-hw-a/diagnostics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: { pass: 1, warn: 0, fail: 0 } }),
    });
    assert.equal(diagUnauth.status, 401);

    const diagWrongBooth = await fetch(`${baseUrl}/api/booths/booth-hw-b/diagnostics`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary: { pass: 1, warn: 0, fail: 0 } }),
    });
    assert.equal(diagWrongBooth.status, 401);

    // 4b. Valid diagnostics scorecard with FAIL persists lastDiagnostics, keeps cloudflareTunnel & hardwareInventory, logs doctor_audit_failed
    const failingScorecard = evaluateDiagnosticScorecard({
      cameraMode: 'dslr',
      webcams: [{ name: 'Integrated Webcam', status: 'OK' }],
      imagingDevices: [{ name: 'Nikon D5600', status: 'OK' }],
      dslrWebserverReachable: false,
      dslrCameras: [],
      printers: [
        { name: 'DNP DS-RX1HS', isDefault: true, workOffline: false },
        { name: 'Microsoft Print to PDF', isDefault: false, workOffline: false },
      ],
      spoolerRunning: true,
      stuckPrintJobs: 2,
      processes: [{ name: 'LumaBooth', pid: 4412 }],
      sshdRunning: false,
      port22Listening: false,
      bridgeReachable: true,
      remoteSshRunning: true,
      remoteSshHost: 'booth-a-ssh.trycloudflare.com',
      remoteSshUser: 'LHOB PHON',
      centralReachable: true,
      boothAuthOk: true,
      versionMatch: true,
      localVersion: '1.2.21',
      centralVersion: '1.2.21',
    });

    const diagRes = await fetch(`${baseUrl}/api/booths/booth-hw-a/diagnostics`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...failingScorecard, source: 'provision_all' }),
    });
    assert.equal(diagRes.status, 200);
    const diagBody = await diagRes.json();
    assert.equal(diagBody.ok, true);
    assert.ok(diagBody.summary.fail >= 1);

    const ownerAAfterDiag = await (
      await fetch(`${baseUrl}/api/admin/booths`, { headers: { Cookie: ownerACookie } })
    ).json();
    const listAfter = Array.isArray(ownerAAfterDiag) ? ownerAAfterDiag : ownerAAfterDiag.booths;
    const boothAfter = listAfter.find((b) => b.id === 'booth-hw-a');
    assert.ok(boothAfter.hardwareStatus.lastDiagnostics, 'lastDiagnostics should be persisted');
    assert.equal(boothAfter.hardwareStatus.lastDiagnostics.source, 'provision_all');
    assert.equal(boothAfter.hardwareStatus.lastDiagnostics.summary.fail, failingScorecard.summary.fail);
    assert.equal(
      boothAfter.hardwareStatus.cloudflareTunnel.remoteUrl,
      'https://booth-a-ssh.trycloudflare.com',
      'diagnostics POST must NOT clobber cloudflareTunnel',
    );
    assert.equal(
      boothAfter.hardwareStatus.cloudflareTunnel.remoteSshUser,
      'LHOB PHON',
      'diagnostics POST must preserve cloudflareTunnel.remoteSshUser',
    );
    assert.equal(
      boothAfter.hardwareStatus.hardwareInventory.cameras.webcamCount,
      1,
      'diagnostics POST must NOT clobber hardwareInventory',
    );

    const failEvent = db
      .prepare(
        `SELECT code, severity FROM booth_events WHERE booth_id = 'booth-hw-a' AND code = 'doctor_audit_failed'`,
      )
      .get();
    assert.ok(failEvent, 'doctor_audit_failed telemetry event should be recorded when fail > 0');
    assert.equal(failEvent.severity, 'error');
  } finally {
    app.closeRateLimiters();
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('evaluateDiagnosticScorecard audits cameras, DSLR PTP, conflicts (LumaBooth/dslrBooth), printers, ports 22/5513/8181, mismatch, and quoted SSH command', () => {
  // 1. Healthy DSLR booth with username containing spaces ("LHOB PHON")
  const healthy = evaluateDiagnosticScorecard({
    cameraMode: 'dslr',
    webcams: [{ name: 'Logitech C920', status: 'OK' }],
    imagingDevices: [{ name: 'Nikon D5600', status: 'OK' }],
    dslrWebserverReachable: true,
    dslrCameras: ['Nikon D5600 (SN:12345)'],
    dslrProvider: 'digicamcontrol',
    headlessDaemonReachable: false,
    printers: [
      { name: 'DNP DS-RX1HS', isDefault: true, workOffline: false },
      { name: 'Microsoft Print to PDF', isDefault: false, workOffline: false },
      { name: 'OneNote (Desktop)', isDefault: false, workOffline: false },
    ],
    spoolerRunning: true,
    stuckPrintJobs: 0,
    processes: [],
    sshdRunning: true,
    port22Listening: true,
    bridgeReachable: true,
    remoteSshRunning: true,
    remoteSshHost: 'demo-booth.trycloudflare.com',
    remoteSshUser: 'LHOB PHON',
    centralReachable: true,
    boothAuthOk: true,
    versionMatch: true,
    localVersion: '1.2.21',
    centralVersion: '1.2.21',
  });

  assert.equal(healthy.summary.fail, 0);
  // digiCam-primary booth warns that headless :5514 is down (soft — fallback digiCam is OK)
  assert.equal(healthy.summary.warn, 1);
  assert.ok(healthy.summary.pass >= 9);
  assert.equal(healthy.cameras.webcamCount, 1);
  assert.equal(healthy.cameras.dslrUsbCount, 1);
  assert.equal(healthy.cameras.dslrCameras.length, 1);
  assert.equal(healthy.printers.totalCount, 3);
  assert.equal(healthy.printers.physicalCount, 1);
  assert.equal(healthy.printers.virtualCount, 2);
  assert.equal(healthy.printers.defaultPrinter, 'DNP DS-RX1HS');
  assert.equal(
    healthy.sshCommand,
    'ssh -o ProxyCommand="cloudflared access ssh --hostname demo-booth.trycloudflare.com" -l "LHOB PHON" demo-booth.trycloudflare.com',
  );
  assert.equal(healthy.services.dslrProvider, 'digicamcontrol');
  assert.ok(healthy.checks.some((c) => c.id === 'digicamcontrol_5513' && c.status === 'pass'));
  assert.ok(healthy.checks.some((c) => c.id === 'pb_camera_daemon_5514' && c.status === 'warn'));

  // 1b. Headless-primary booth: :5514 up, digiCam :5513 down — must not fail digiCam when fallback soft
  const headlessPrimary = evaluateDiagnosticScorecard({
    cameraMode: 'dslr',
    imagingDevices: [{ name: 'Nikon D5000', status: 'OK' }],
    dslrWebserverReachable: false,
    dslrCameras: ['Nikon D5000'],
    dslrProvider: 'headless',
    headlessDaemonReachable: true,
    headlessNativeReady: true,
    headlessBackend: 'digicam_devices',
    digicamFallback: true,
    printers: [{ name: 'DNP DS-RX1HS', isDefault: true, workOffline: false }],
    spoolerRunning: true,
    processes: [],
    sshdRunning: true,
    port22Listening: true,
    bridgeReachable: true,
    remoteSshRunning: true,
    remoteSshHost: 'demo-booth.trycloudflare.com',
    remoteSshUser: 'booth',
    centralReachable: true,
    boothAuthOk: true,
    versionMatch: true,
  });
  const headlessById = Object.fromEntries(headlessPrimary.checks.map((c) => [c.id, c]));
  assert.equal(headlessById.pb_camera_daemon_5514.status, 'pass');
  assert.equal(headlessById.digicamcontrol_5513.status, 'warn');
  assert.equal(headlessById.camera_mode_mismatch.status, 'pass');
  assert.equal(headlessPrimary.summary.fail, 0);
  assert.equal(headlessPrimary.cameras.dslrProvider, 'headless');

  // 2. Broken/conflicted booth: DSLR attached in webrtc mode, LumaBooth + dslrBooth + ms-teams locking USB/webcam,
  //    Spooler stopped + stuck jobs, sshd/port 22 down, version mismatch
  const conflicted = evaluateDiagnosticScorecard({
    cameraMode: 'webrtc',
    webcams: [{ name: 'HD Webcam', status: 'OK' }],
    imagingDevices: [{ name: 'Canon EOS R50', status: 'OK' }],
    dslrWebserverReachable: false,
    dslrCameras: [],
    printers: [{ name: 'Microsoft Print to PDF', isDefault: true, workOffline: false }],
    spoolerRunning: false,
    stuckPrintJobs: 3,
    processes: [
      { name: 'LumaBooth', pid: 1001 },
      { name: 'dslrBooth', pid: 1002 },
      { name: 'ms-teams', pid: 1003 },
    ],
    sshdRunning: false,
    port22Listening: false,
    bridgeReachable: false,
    remoteSshRunning: false,
    remoteSshHost: '',
    remoteSshUser: 'Booth User',
    centralReachable: false,
    boothAuthOk: false,
    versionMatch: false,
    localVersion: '1.2.20',
    centralVersion: '1.2.21',
  });

  const byId = Object.fromEntries(conflicted.checks.map((c) => [c.id, c]));
  assert.equal(byId.camera_conflicts.status, 'fail');
  assert.match(byId.camera_conflicts.detail, /PID 1001/);
  assert.match(byId.camera_conflicts.detail, /PID 1002/);
  assert.match(byId.camera_conflicts.detail, /PID 1003/);
  assert.equal(byId.camera_mode_mismatch.status, 'warn');
  assert.equal(byId.printers_inventory.status, 'warn');
  assert.equal(byId.print_spooler.status, 'fail');
  assert.equal(byId.sshd_port22.status, 'fail');
  assert.equal(byId.bridge_8181.status, 'warn');
  assert.equal(byId.remote_ssh_tunnel.status, 'fail');
  assert.equal(byId.central_auth.status, 'fail');
  assert.equal(
    conflicted.summary.pass + conflicted.summary.warn + conflicted.summary.fail,
    conflicted.checks.length,
  );
  assert.ok(conflicted.summary.fail >= 5);
  assert.ok(
    conflicted.checks
      .filter((c) => c.status !== 'pass')
      .every((c) => typeof c.fixHint === 'string' && c.fixHint.length > 0),
  );
});
