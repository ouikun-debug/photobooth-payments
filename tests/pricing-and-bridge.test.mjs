import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  calculateOrderPricing,
  validateTicketUsability,
  validateVoucherUsability,
} from '../src/server/pricing.mjs';
import { assertSafeCentralUrl, createCentralClient } from '../src/bridge/central-client.mjs';
import { createDslrAdapter } from '../src/bridge/camera-dslr.mjs';
import { createEnvStore } from '../src/bridge/env-store.mjs';
import {
  buildOtaBreakawayLauncherCommand,
  computeBackoffMs,
  createWindowsOtaRunner,
  downloadFreshOtaBootstrapSync,
  prepareOtaUpdaterScript,
  resolveWindowsPowerShell,
} from '../src/bridge/ota-runner.mjs';
import {
  DEFAULT_OTA_ABANDONED_SESSION_MS,
  DEFAULT_OTA_STALE_IDLE_MS,
  classifyOtaExitOutcome,
  estimateOtaEtaSeconds,
  evaluateOtaEligibility,
  parseDurationMs,
  resolveEmergencyBackoffReset,
} from '../src/bridge/ota-eligibility.mjs';
import { openDatabase } from '../src/server/db.mjs';
import { createMediaStore } from '../src/server/storage.mjs';
import { createApp } from '../src/server/app.mjs';

test('calculateOrderPricing computes base, extra prints, fixed/percent/free vouchers, and tickets', () => {
  const category = {
    enabled: 1,
    price_satang: 10000, // 100 THB
    extra_print_enabled: 1,
    extra_print_price_satang: 5000, // 50 THB
    max_extra_prints: 5,
  };

  // Standard + 2 extra prints
  const standard = calculateOrderPricing({ category, extraPrints: 2 });
  assert.equal(standard.subtotal, 20000);
  assert.equal(standard.finalAmount, 20000);
  assert.equal(standard.paymentMethod, 'promptpay');

  // 20% voucher
  const pct = calculateOrderPricing({
    category,
    extraPrints: 0,
    voucher: { discount_type: 'percent', discount_value: 20 },
  });
  assert.equal(pct.discountAmount, 2000);
  assert.equal(pct.finalAmount, 8000);
  assert.equal(pct.paymentMethod, 'promptpay');

  // Fixed voucher making amount below 10 THB PromptPay minimum throws
  assert.throws(
    () =>
      calculateOrderPricing({
        category,
        extraPrints: 0,
        voucher: { discount_type: 'fixed', discount_value: 9500 },
      }),
    /below_minimum_promptpay_amount/,
  );

  // 100% free voucher
  const free = calculateOrderPricing({
    category,
    extraPrints: 1,
    voucher: { discount_type: 'free', discount_value: 100 },
  });
  assert.equal(free.finalAmount, 0);
  assert.equal(free.paymentMethod, 'voucher_free');

  // Cashier ticket
  const ticket = calculateOrderPricing({
    category,
    extraPrints: 0,
    ticket: { extra_prints: 2 },
  });
  assert.equal(ticket.finalAmount, 0);
  assert.equal(ticket.extraPrints, 2);
  assert.equal(ticket.paymentMethod, 'ticket');
});

test('voucher and ticket usability guards reject expired, disabled, or mismatched codes', () => {
  const now = '2026-12-06T10:00:00.000Z';
  assert.equal(
    validateVoucherUsability({ enabled: 1, max_uses: 1, used_count: 1 }, now).error,
    'voucher_exhausted',
  );
  assert.equal(
    validateVoucherUsability({ enabled: 1, valid_until: '2026-12-05T00:00:00.000Z', used_count: 0 }, now)
      .error,
    'voucher_expired',
  );
  assert.equal(validateTicketUsability({ status: 'redeemed' }, 'cat-1', now).error, 'ticket_redeemed');
  assert.equal(
    validateTicketUsability({ status: 'unused', category_id: 'cat-2' }, 'cat-1', now).error,
    'ticket_category_mismatch',
  );
});

test('bridge assertSafeCentralUrl enforces https for non-loopback hosts', () => {
  assert.equal(assertSafeCentralUrl('https://booth.example.com/'), 'https://booth.example.com');
  assert.equal(assertSafeCentralUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
  assert.throws(() => assertSafeCentralUrl('http://booth.example.com'), /must use https/);
});

test('bridge central client persists queue items to disk', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-bridge-test-'));
  try {
    const client = createCentralClient({
      centralUrl: 'http://127.0.0.1:9999',
      boothId: 'booth-01',
      boothToken: 'secret',
      queueDir: tmpDir,
    });
    assert.equal(client.queuedCount(), 0);
    client.enqueue({ apiPath: '/api/booths/booth-01/sessions', body: { orderId: 'o1' } });
    assert.equal(client.queuedCount(), 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DSLR adapter enforces loopback-only API endpoints', () => {
  assert.doesNotThrow(() => createDslrAdapter({ dslrApiUrl: 'http://127.0.0.1:5513' }));
  assert.doesNotThrow(() => createDslrAdapter({ dslrApiUrl: 'http://localhost:5513' }));
  assert.throws(
    () => createDslrAdapter({ dslrApiUrl: 'http://192.168.1.50:5513' }),
    /must point to loopback/,
  );
  assert.throws(
    () => createDslrAdapter({ dslrApiUrl: 'https://camera.evil.example' }),
    /must point to loopback/,
  );
});

test('live Booth Bridge process enforces DNS-rebinding Host guard, caches assets, and completes a session', async (t) => {
  const TINY_PNG =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const adminToken = 'bridge-integration-admin-secret-token-32chars-xyz';
  const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-int-media-'));
  const tmpBridgeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-int-bridge-'));

  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(tmpMediaDir);
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://booth.example.com',
      webhookSecret: 'whsec_int',
      adminToken,
      enableRateLimit: false,
      secureCookie: false,
    },
  });

  const centralServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const centralUrl = `http://127.0.0.1:${centralServer.address().port}`;

  // Seed booth, category, frame (with PNG overlay), and free voucher
  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
  const { deviceToken } = await (
    await fetch(`${centralUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-int', name: 'Integration Booth' }),
    })
  ).json();
  await fetch(`${centralUrl}/api/admin/categories`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'cat-int', name: '4-Cut', priceSatang: 10000 }),
  });
  await fetch(`${centralUrl}/api/admin/frames`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'frm-int',
      categoryId: 'cat-int',
      name: 'Test Frame',
      overlayDataUrl: TINY_PNG,
      slots: [{ x: 20, y: 20, width: 200, height: 200 }],
    }),
  });
  await fetch(`${centralUrl}/api/admin/vouchers`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ code: 'INTFREE', discountType: 'free', discountValue: 100 }),
  });

  // Spawn real Booth Bridge child process on ephemeral port
  const bridgeProc = spawn(process.execPath, ['src/bridge/index.mjs'], {
    env: {
      ...process.env,
      CENTRAL_API_URL: centralUrl,
      BOOTH_ID: 'booth-int',
      BOOTH_TOKEN: deviceToken,
      LOCAL_PORT: '0',
      BRIDGE_DATA_DIR: tmpBridgeDir,
      ENV_AGENT_PATH: path.join(tmpBridgeDir, '.env.agent'),
      SETUP_PIN: '2468',
      CF_TUNNEL_AUTO: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    bridgeProc.kill('SIGTERM');
    await new Promise((resolve) => bridgeProc.once('exit', resolve));
    app.closeRateLimiters();
    await new Promise((resolve) => centralServer.close(resolve));
    db.close();
    fs.rmSync(tmpMediaDir, { recursive: true, force: true });
    fs.rmSync(tmpBridgeDir, { recursive: true, force: true });
  });

  // Wait for bridge_started JSON event on stdout
  const bridgeUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('bridge_start_timeout')), 8000);
    bridgeProc.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.event === 'bridge_started' && parsed.url) {
            clearTimeout(timer);
            resolve(parsed.url);
          }
        } catch {
          // ignore non-json lines
        }
      }
    });
    bridgeProc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`bridge_exited_${code}`));
    });
  });

  const bridgePort = Number(new URL(bridgeUrl).port);

  // 1. DNS-rebinding Host header guard rejects non-loopback Host
  const evilStatus = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: bridgePort, path: '/api/readiness', headers: { Host: 'evil.attacker.com' } },
      (res) => resolve(res.statusCode),
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(evilStatus, 403);

  // 2. Bootstrap fetches config & caches overlay locally
  const bootRes = await fetch(`${bridgeUrl}/api/bootstrap`);
  assert.equal(bootRes.status, 200);
  const boot = await bootRes.json();
  assert.equal(boot.frames.length, 1);
  assert.match(boot.frames[0].overlayUrl, /^\/cached-assets\/frames\//);

  const cachedAssetRes = await fetch(`${bridgeUrl}${boot.frames[0].overlayUrl}`);
  assert.equal(cachedAssetRes.status, 200);

  // 3. Readiness is green after bootstrap/heartbeat, and tracks kioskIdle from ?screen=
  const readyRes = await fetch(`${bridgeUrl}/api/readiness?screen=welcome`);
  const ready = await readyRes.json();
  assert.equal(ready.ready, true);
  assert.equal(ready.centralReachable, true);
  assert.equal(ready.kioskIdle, true);

  const busyRes = await fetch(`${bridgeUrl}/api/readiness?screen=payment`);
  const busyState = await busyRes.json();
  assert.equal(busyState.kioskIdle, false);
  assert.ok(busyState.lastKioskActivityAt, 'readiness must expose lastKioskActivityAt');
  assert.equal(typeof busyState.otaStaleIdleMs, 'number');

  // Repeated identical screen polls must NOT reset lastKioskActivityAt (prevents frozen tab blocking OTA forever)
  await new Promise((r) => setTimeout(r, 25));
  const repeatPoll = await (await fetch(`${bridgeUrl}/api/readiness?screen=payment`)).json();
  assert.equal(
    repeatPoll.lastKioskActivityAt,
    busyState.lastKioskActivityAt,
    'repeated identical screen polls must not refresh lastKioskActivityAt',
  );

  const backIdleRes = await fetch(`${bridgeUrl}/api/readiness?screen=welcome`);
  const backIdle = await backIdleRes.json();
  assert.equal(backIdle.kioskIdle, true);
  assert.notEqual(
    backIdle.lastKioskActivityAt,
    busyState.lastKioskActivityAt,
    'screen transition must update lastKioskActivityAt',
  );

  // 3b. Loopback POST /api/local/ota/progress drives Kiosk customer-facing updating modal & ETA cleanly
  const badOtaProg = await fetch(`${bridgeUrl}/api/local/ota/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'not_a_status' }),
  });
  assert.equal(badOtaProg.status, 400);

  const dlProgRes = await fetch(`${bridgeUrl}/api/local/ota/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'downloading',
      progress: 48,
      version: '1.2.10',
      message: 'กำลังดาวน์โหลด v1.2.10 (48%)',
    }),
  });
  assert.equal(dlProgRes.status, 200);
  const duringOta = await (await fetch(`${bridgeUrl}/api/readiness?screen=welcome`)).json();
  assert.equal(duringOta.ready, false);
  assert.equal(duringOta.otaProgress.active, true);
  assert.equal(duringOta.otaProgress.progress, 48);
  assert.equal(duringOta.otaProgress.targetVersion, '1.2.10');
  assert.equal(typeof duringOta.otaProgress.etaSeconds, 'number');
  assert.ok(duringOta.otaProgress.etaSeconds > 0);

  // Clearing OTA progress via 'completed' (alias for 'succeeded') restores booth readiness immediately
  const compProgRes = await fetch(`${bridgeUrl}/api/local/ota/progress`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'completed', progress: 100, message: 'อัปเดตสำเร็จ' }),
  });
  assert.equal(compProgRes.status, 200);
  const compProgJson = await compProgRes.json();
  assert.equal(compProgJson.otaProgress.status, 'succeeded');
  assert.equal(compProgJson.otaProgress.active, false);

  const afterOta = await (await fetch(`${bridgeUrl}/api/readiness?screen=welcome`)).json();
  assert.equal(afterOta.otaProgress.active, false);
  assert.equal(afterOta.ready, true);

  // 4. Create free voucher order & upload session through Bridge
  const ordRes = await fetch(`${bridgeUrl}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: 'frm-int', voucherCode: 'INTFREE' }),
  });
  assert.equal(ordRes.status, 201);
  const ord = await ordRes.json();
  assert.equal(ord.paymentStatus, 'paid');

  const sessRes = await fetch(`${bridgeUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      orderId: ord.orderId,
      compositeDataUrl: TINY_PNG,
      photoDataUrls: [TINY_PNG],
      printStatus: 'skipped',
    }),
  });
  assert.equal(sessRes.status, 201);
  const sess = await sessRes.json();
  assert.ok(sess.downloadToken);
  assert.match(sess.qrDataUrl, /^data:image\/png;base64,/);

  // 4b. Stuck-session protection & 1-tap recovery via POST /api/session/clear
  const ordStuckRes = await fetch(`${bridgeUrl}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: 'frm-int', voucherCode: 'INTFREE' }),
  });
  assert.equal(ordStuckRes.status, 201);
  const ordStuck = await ordStuckRes.json();
  // Active paid order is protected against accidental overwrite
  const blockedRes = await fetch(`${bridgeUrl}/api/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: 'frm-int', voucherCode: 'INTFREE' }),
  });
  assert.equal(blockedRes.status, 409);
  const blockedBody = await blockedRes.json();
  assert.equal(blockedBody.error, 'booth_session_already_active');
  assert.equal(blockedBody.canResume, true);
  // Explicit session clear releases the stuck lock cleanly
  const clearRes = await fetch(`${bridgeUrl}/api/session/clear`, { method: 'POST' });
  assert.equal(clearRes.status, 200);
  const clearBody = await clearRes.json();
  assert.equal(clearBody.ok, true);
  assert.equal(clearBody.clearedOrderId, ordStuck.orderId);
  assert.equal(clearBody.activeOrderId, null);
  const afterClearReady = await (await fetch(`${bridgeUrl}/api/readiness?screen=welcome`)).json();
  assert.equal(afterClearReady.activeOrderId, null);
  assert.equal(afterClearReady.kioskIdle, true);

  // 5. Local Setup UI (.env.agent) endpoints enforce PIN, mask BOOTH_TOKEN, and save cleanly
  const unauthCfg = await fetch(`${bridgeUrl}/api/local/config`);
  assert.equal(unauthCfg.status, 401);

  const badPin = await fetch(`${bridgeUrl}/api/local/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '9999' }),
  });
  assert.equal(badPin.status, 401);

  const unlockRes = await fetch(`${bridgeUrl}/api/local/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: '2468' }),
  });
  assert.equal(unlockRes.status, 200);
  const { setupToken } = await unlockRes.json();

  const cfgRes = await fetch(`${bridgeUrl}/api/local/config`, {
    headers: { 'X-Setup-Token': setupToken },
  });
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.config.boothId, 'booth-int');
  assert.equal(cfg.config.hasBoothToken, true);
  assert.ok(!JSON.stringify(cfg).includes(deviceToken), 'plaintext BOOTH_TOKEN must never be returned');

  const saveRes = await fetch(`${bridgeUrl}/api/local/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-Setup-Token': setupToken },
    body: JSON.stringify({
      printerName: 'Canon SELPHY CP1500',
      printDryRun: true,
      autoOtaUpdate: true,
    }),
  });
  assert.equal(saveRes.status, 200);
  const savedEnvText = fs.readFileSync(path.join(tmpBridgeDir, '.env.agent'), 'utf8');
  assert.ok(!savedEnvText.startsWith('\uFEFF'), '.env.agent must be UTF-8 without BOM');
  assert.match(savedEnvText, /PRINTER_NAME="Canon SELPHY CP1500"/);
  assert.match(savedEnvText, /AUTO_OTA_UPDATE=true/);

  // 6. Loopback /api/security-snapshot proxy validates input, enforces opt-in, and forwards to Central
  const badSnapRes = await fetch(`${bridgeUrl}/api/security-snapshot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trigger: 'session_start' }),
  });
  assert.equal(badSnapRes.status, 400);

  // Disabled by default -> Central skips cleanly
  const skippedBridgeSnap = await fetch(`${bridgeUrl}/api/security-snapshot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trigger: 'session_start', imageDataUrl: TINY_PNG }),
  });
  assert.equal(skippedBridgeSnap.status, 200);
  const skippedBridgeJson = await skippedBridgeSnap.json();
  assert.equal(skippedBridgeJson.skipped, 'security_snapshot_disabled');

  // Enable opt-in on Central -> Bridge forwards and stores snapshot
  await fetch(`${centralUrl}/api/admin/booths/booth-int`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({
      configOverride: {
        security: {
          snapshotOnSessionEnabled: true,
          snapshotOnAbandonEnabled: false,
          retentionHours: 12,
        },
      },
    }),
  });

  const savedBridgeSnap = await fetch(`${bridgeUrl}/api/security-snapshot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trigger: 'session_start', imageDataUrl: TINY_PNG, note: 'bridge_walkin' }),
  });
  assert.equal(savedBridgeSnap.status, 201);
  const savedBridgeJson = await savedBridgeSnap.json();
  assert.equal(savedBridgeJson.ok, true);
  assert.ok(savedBridgeJson.id);

  // Verify snapshot appears in Central Admin list
  const snapsList = await (
    await fetch(`${centralUrl}/api/admin/security-snapshots?boothId=booth-int`, { headers: adminHeaders })
  ).json();
  assert.equal(snapsList.snapshots.length, 1);
  assert.equal(snapsList.snapshots[0].note, 'bridge_walkin');
});

test('bridge env-store validates URLs, rejects non-loopback DSLR, and preserves token', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-env-store-'));
  try {
    const store = createEnvStore(path.join(tmpDir, '.env.agent'), {});
    assert.throws(
      () => store.validateAndSave({ centralApiUrl: 'http://insecure.example.com' }),
      /invalid_central_api_url/,
    );
    assert.throws(
      () => store.validateAndSave({ dslrApiUrl: 'http://192.168.1.50:5513' }),
      /dslr_api_url_must_be_loopback/,
    );
    const saved = store.validateAndSave({
      centralApiUrl: 'https://photobooth.betweensunandmoon.coffee',
      boothId: 'booth-clean',
      boothToken: 'super_secret_booth_token_123456',
      kioskScaleFactor: '1.1',
    });
    assert.equal(saved.env.BOOTH_ID, 'booth-clean');
    // Default AUTO_OTA_UPDATE is true (central safe-idle patching enabled by default)
    assert.equal(saved.env.AUTO_OTA_UPDATE, 'true');
    assert.equal(store.toPublicConfig(saved.env).autoOtaUpdate, true);
    // Second save without boothToken preserves existing secret and honors explicit opt-out
    const saved2 = store.validateAndSave({
      printerName: 'DNP DS620',
      autoOtaUpdate: false,
      cfSshTunnelToken: 'eyJhIjoiY2Zfc3NoX3Rva2VuX3NlY3JldF8xMjM0NTYifQ==',
      cfSshHostname: 'https://ssh-booth01.example.com/',
    });
    assert.equal(saved2.env.BOOTH_TOKEN, 'super_secret_booth_token_123456');
    assert.equal(saved2.env.PRINTER_NAME, 'DNP DS620');
    assert.equal(saved2.env.AUTO_OTA_UPDATE, 'false');
    assert.equal(saved2.env.CF_SSH_HOSTNAME, 'ssh-booth01.example.com');
    const pub2 = store.toPublicConfig(saved2.env);
    assert.equal(pub2.autoOtaUpdate, false);
    assert.equal(pub2.hasCfSshTunnelToken, true);
    assert.ok(!pub2.cfSshTunnelTokenMasked.includes('Y2Zfc3No'), 'CF_SSH_TUNNEL_TOKEN must be masked');
    assert.equal(pub2.cfSshHostname, 'ssh-booth01.example.com');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('all Windows PowerShell scripts include UTF-8 BOM, PS 5.1 irm|iex safety, and OTA invariants', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const scriptsDir = path.join(repoRoot, 'scripts');
  const psFiles = fs
    .readdirSync(scriptsDir)
    .filter((f) => f.toLowerCase().endsWith('.ps1'))
    .map((f) => `scripts/${f}`);
  assert.ok(psFiles.length >= 3, 'expected at least 3 PowerShell scripts in scripts/');

  const irmIexScripts = new Set([
    'scripts/install-from-domain.ps1',
    'scripts/update-from-domain.ps1',
    'scripts/ssh-from-domain.ps1',
  ]);
  for (const rel of psFiles) {
    const raw = fs.readFileSync(path.join(repoRoot, rel));
    if (irmIexScripts.has(rel)) {
      // Domain one-liners are piped via `irm https://.../*.ps1 | iex` in Windows PS 5.1,
      // where a leading UTF-8 BOM (\uFEFF) or any non-ASCII byte causes Invoke-Expression to fail.
      assert.ok(
        !(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf),
        `${rel} must NOT include UTF-8 BOM (breaks Windows PS 5.1 irm | iex)`,
      );
      const nonAsciiIdx = raw.findIndex((b) => b >= 0x80);
      assert.equal(
        nonAsciiIdx,
        -1,
        `${rel} must be pure ASCII without BOM for PS 5.1 irm|iex (found non-ASCII at byte ${nonAsciiIdx})`,
      );
    } else {
      assert.equal(raw[0], 0xef, `${rel} must start with UTF-8 BOM (0xEF) for Windows PowerShell 5.1 -File`);
      assert.equal(raw[1], 0xbb, `${rel} must start with UTF-8 BOM (0xBB) for Windows PowerShell 5.1 -File`);
      assert.equal(raw[2], 0xbf, `${rel} must start with UTF-8 BOM (0xBF) for Windows PowerShell 5.1 -File`);
    }
  }

  const bootstrap = fs.readFileSync(path.join(repoRoot, 'scripts/windows-bootstrap.ps1'), 'utf8');
  // Never call non-existent Invoke-Start (must call Invoke-StartKiosk)
  assert.ok(!/^\s*Invoke-Start\s*$/m.test(bootstrap), 'windows-bootstrap.ps1 must call Invoke-StartKiosk');
  assert.match(bootstrap, /Invoke-StartKiosk/);
  // Stop Kiosk browser BEFORE stopping Bridge to avoid race with Start-PhotoBooth watchdog
  const stopFnStart = bootstrap.indexOf('function Invoke-StopAll');
  const stopFnEnd = bootstrap.indexOf('function Invoke-InstallRemoteSsh', stopFnStart);
  const stopFnBody = bootstrap.slice(stopFnStart, stopFnEnd);
  assert.ok(
    stopFnBody.indexOf('kiosk-browser-profile') < stopFnBody.indexOf('Stop-StaleBridgeOnPort'),
    'Invoke-StopAll must close Kiosk browser before stopping Bridge',
  );
  // CRITICAL: Invoke-StopAll must preserve standalone PhotoBooth-RemoteSSH PIDs and only stop Bridge-owned tunnel PIDs
  assert.match(
    stopFnBody,
    /Get-ProtectedRemoteSshPids/,
    'Invoke-StopAll must load protected remote SSH PIDs',
  );
  assert.match(
    stopFnBody,
    /bridge-tunnel-pids\.json/,
    'Invoke-StopAll must only stop Bridge-owned tunnel PIDs',
  );
  assert.match(
    stopFnBody,
    /\$protectedSshPids\s+-contains\s+\$tp/,
    'Invoke-StopAll must skip any PID belonging to standalone remote-ssh-state.json',
  );
  assert.ok(
    !/Stop-ScheduledTask.*PhotoBooth-RemoteSSH/i.test(stopFnBody),
    'Invoke-StopAll must NEVER stop PhotoBooth-RemoteSSH Scheduled Task',
  );

  // Validate standalone remote-ssh-tunnel.ps1 security & supervision invariants
  const sshWatchdog = fs.readFileSync(path.join(repoRoot, 'scripts/remote-ssh-tunnel.ps1'), 'utf8');
  assert.match(sshWatchdog, /--url ssh:\/\/localhost:22/, 'Mode B must expose ssh://localhost:22');
  assert.match(sshWatchdog, /CF_SSH_TUNNEL_TOKEN/, 'Mode A must support CF_SSH_TUNNEL_TOKEN');
  assert.match(sshWatchdog, /remote-ssh-state\.json/, 'watchdog must persist remote-ssh-state.json');
  assert.match(sshWatchdog, /\/remote-access/, 'watchdog must report directly to /remote-access');
  assert.match(sshWatchdog, /Start-Service\s+-Name\s+"sshd"/, 'watchdog must ensure Windows sshd is running');
  assert.ok(
    !/--url\s+(https?:\/\/|rdp:\/\/|tcp:\/\/.*:(8181|1500|3389))/i.test(sshWatchdog),
    'remote-ssh-tunnel.ps1 must NEVER expose 8181, 1500, or 3389',
  );
  // InstallRemoteSsh action must register PhotoBooth-RemoteSSH at startup with infinite execution & restarts
  assert.match(bootstrap, /"InstallRemoteSsh"/, 'windows-bootstrap.ps1 must expose -Action InstallRemoteSsh');
  assert.match(bootstrap, /PhotoBooth-RemoteSSH/, 'must register PhotoBooth-RemoteSSH task');
  assert.match(bootstrap, /RestartCount\s+999/, 'PhotoBooth-RemoteSSH must auto-restart up to 999 times');
  assert.match(
    bootstrap,
    /ExecutionTimeLimit\s+\(\[TimeSpan\]::Zero\)/,
    'PhotoBooth-RemoteSSH must have no timeout',
  );
  // Ensure-Node22 must guard Read-Host when -NonInteractive is set
  const nodeFnStart = bootstrap.indexOf('function Ensure-Node22');
  const nodeFnEnd = bootstrap.indexOf('function Parse-EnvFile', nodeFnStart);
  const nodeFnBody = bootstrap.slice(nodeFnStart, nodeFnEnd);
  assert.ok(
    nodeFnBody.indexOf('if ($NonInteractive)') !== -1 &&
      nodeFnBody.indexOf('if ($NonInteractive)') < nodeFnBody.indexOf('Read-Host'),
    'Ensure-Node22 must not block on Read-Host in -NonInteractive mode',
  );
});

test('Windows OTA runner resolves PowerShell, logs output, reports crashes, and enforces backoff', () => {
  // 1. resolveWindowsPowerShell prefers full System32 path if present
  assert.equal(
    resolveWindowsPowerShell({
      env: { SystemRoot: 'C:\\Windows' },
      existsSync: (p) => p === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    }),
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  assert.equal(resolveWindowsPowerShell({ env: {}, existsSync: () => false }), 'powershell.exe');
  assert.equal(computeBackoffMs(1), 120_000);
  assert.equal(computeBackoffMs(2), 300_000);
  assert.equal(computeBackoffMs(99), 3_600_000);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ota-runner-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'scripts', 'windows-bootstrap.ps1'), '# stub\n', 'utf8');

    // Non-Windows rejected cleanly
    const macRunner = createWindowsOtaRunner({ repoRoot: tmpDir, platform: 'darwin' });
    assert.deepEqual(macRunner.start({ targetReleaseId: 'rel-1' }), {
      ok: false,
      error: 'ota_auto_apply_supported_on_windows_only',
    });

    // Simulated Windows with controllable clock and fake child process
    let fakeNow = 1_700_000_000_000;
    const spawnedCalls = [];
    const failures = [];
    const children = [];

    const winRunner = createWindowsOtaRunner({
      repoRoot: tmpDir,
      envFilePath: path.join(tmpDir, '.env.agent'),
      nodeExecPath: 'C:\\custom-node\\v22\\node.exe',
      platform: 'win32',
      now: () => fakeNow,
      backoffScheduleMs: [60_000, 180_000],
      onFailure: (info) => failures.push(info),
      spawnImpl: (exe, args, opts) => {
        spawnedCalls.push({ exe, args, opts });
        const child = new EventEmitter();
        child.unref = () => {};
        children.push(child);
        // Simulate updater writing an error line to log file
        fs.appendFileSync(
          path.join(tmpDir, 'logs', 'ota-updater.log'),
          'ParserError: simulated PowerShell error\n',
          'utf8',
        );
        return child;
      },
    });

    // Breakaway launcher: short-lived -Command Start-Process of TEMP -File updater (not a Bridge child tree)
    const cleanEnv = { SystemRoot: 'C:\\Windows', TEMP: tmpDir, TMP: tmpDir };
    const r1 = winRunner.start({ targetReleaseId: 'rel-1', env: cleanEnv });
    assert.equal(r1.ok, true);
    assert.equal(r1.breakaway, true);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(
      spawnedCalls[0].opts.detached,
      false,
      'launcher itself stays attached; Start-Process creates the independent updater',
    );
    assert.equal(spawnedCalls[0].opts.windowsHide, true);
    assert.equal(spawnedCalls[0].opts.stdio, 'ignore');
    const cmdIdx = spawnedCalls[0].args.indexOf('-Command');
    assert.ok(cmdIdx >= 0, 'breakaway launcher must use powershell -Command');
    assert.match(spawnedCalls[0].args[cmdIdx + 1], /Start-Process/);
    assert.match(spawnedCalls[0].args[cmdIdx + 1], /pb-ota-update-/);
    assert.match(spawnedCalls[0].args[cmdIdx + 1], /-Action/);
    assert.equal(spawnedCalls[0].opts.env.PHOTOBOOTH_NODE_EXE, 'C:\\custom-node\\v22\\node.exe');
    assert.equal(spawnedCalls[0].opts.env.ENV_AGENT_PATH, path.join(tmpDir, '.env.agent'));
    assert.equal(spawnedCalls[0].opts.env.PHOTOBOOTH_NON_INTERACTIVE, '1');
    assert.equal(spawnedCalls[0].opts.env.PHOTOBOOTH_REPO_ROOT, tmpDir);

    // Concurrent attempt blocked while in-flight
    assert.equal(
      winRunner.start({ targetReleaseId: 'rel-1', env: cleanEnv }).error,
      'ota_already_in_progress',
    );

    // Launcher non-zero exit -> failure + backoff
    children[0].emit('exit', 1, null);
    assert.equal(failures.length, 1);
    assert.equal(failures[0].exitCode, 1);
    assert.match(failures[0].logTail, /ParserError: simulated PowerShell error/);
    assert.equal(failures[0].consecutiveFailures, 1);

    const r2 = winRunner.start({ targetReleaseId: 'rel-1', env: cleanEnv });
    assert.equal(r2.ok, false);
    assert.equal(r2.error, 'ota_retry_backoff');

    // Manual trigger bypasses backoff immediately
    const rManual = winRunner.start({ targetReleaseId: 'rel-1', manual: true, env: cleanEnv });
    assert.equal(rManual.ok, true);
    assert.equal(spawnedCalls.length, 2);

    // Simulate spawn error (e.g. ENOENT)
    children[1].emit('error', new Error('spawn powershell.exe ENOENT'));
    assert.equal(failures.length, 2);
    assert.match(failures[1].error, /ENOENT/);

    // Switching to a NEW targetReleaseId resets backoff immediately
    const rNewTarget = winRunner.start({ targetReleaseId: 'rel-2', env: cleanEnv });
    assert.equal(rNewTarget.ok, true);
    assert.equal(spawnedCalls.length, 3);

    // Launcher exit 0 means Start-Process succeeded — do NOT treat as updater failure.
    children[2].emit('exit', 0, null);
    assert.equal(failures.length, 2);
    assert.equal(
      winRunner.start({ targetReleaseId: 'rel-2', env: cleanEnv }).error,
      'ota_already_in_progress',
      'successful breakaway keeps inFlight until timeout',
    );

    winRunner.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /install.ps1 serves pure ASCII without UTF-8 BOM for Windows PowerShell 5.1 irm | iex', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-install-ps1-'));
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(tmpDir);
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://booth-test.example.com',
      webhookSecret: 'whsec_test',
      adminToken: 'install-ps1-admin-secret-token-32chars-xyz',
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/install.ps1`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/plain;\s*charset=utf-8/i);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.ok(
      !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
      '/install.ps1 must NOT start with UTF-8 BOM (breaks Windows PS 5.1 irm | iex)',
    );
    assert.equal(
      buf.findIndex((b) => b >= 0x80),
      -1,
      '/install.ps1 body must be pure ASCII without BOM',
    );
    const text = buf.toString('utf8');
    assert.ok(!text.includes('\uFEFF'), '/install.ps1 must not contain U+FEFF');
    assert.match(text, /https:\/\/booth-test\.example\.com/);
    assert.ok(!text.includes('__PUBLIC_BASE_URL__'), 'placeholder must be substituted');
    assert.ok(!text.includes('__INSTALL_CODE__'), 'install code placeholder must be substituted');

    // Valid ?code= query parameter is embedded safely into install.ps1; malicious code is stripped
    const resWithCode = await fetch(`http://127.0.0.1:${port}/install.ps1?code=pb-abcd-1234`);
    assert.equal(resWithCode.status, 200);
    const codeText = await resWithCode.text();
    assert.match(codeText, /\$EmbeddedCode = "PB-ABCD-1234"/);

    const resEvilCode = await fetch(
      `http://127.0.0.1:${port}/install.ps1?code=${encodeURIComponent('PB-1234"; calc.exe; #')}`,
    );
    assert.equal(resEvilCode.status, 200);
    const evilText = await resEvilCode.text();
    assert.match(evilText, /\$EmbeddedCode = ""/);
    assert.ok(!evilText.includes('calc.exe'), 'malicious code query param must never be injected');
  } finally {
    app.closeRateLimiters();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GET /update.ps1 and /ssh.ps1 are independent one-liners (pure ASCII, no provision, no cross-action)', async () => {
  const dockerfile = fs.readFileSync(path.join(process.cwd(), 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY scripts\/install-from-domain\.ps1/);
  assert.match(
    dockerfile,
    /COPY scripts\/update-from-domain\.ps1/,
    'Docker image must ship update-from-domain.ps1 for GET /update.ps1',
  );
  assert.match(
    dockerfile,
    /COPY scripts\/ssh-from-domain\.ps1/,
    'Docker image must ship ssh-from-domain.ps1 for GET /ssh.ps1',
  );
  assert.match(
    dockerfile,
    /COPY scripts\/windows-bootstrap\.ps1/,
    'Docker image must ship windows-bootstrap.ps1 for GET /releases/updater-script',
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-update-ssh-ps1-'));
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(tmpDir);
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://booth-test.example.com',
      webhookSecret: 'whsec_test',
      adminToken: 'update-ssh-ps1-admin-secret-token-32chars',
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();

    for (const rel of ['scripts/update-from-domain.ps1', 'scripts/ssh-from-domain.ps1']) {
      const raw = fs.readFileSync(path.join(process.cwd(), rel));
      assert.ok(!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf), `${rel} must not have UTF-8 BOM`);
      assert.equal(
        raw.findIndex((b) => b >= 0x80),
        -1,
        `${rel} must be pure ASCII`,
      );
    }

    const updateRes = await fetch(`http://127.0.0.1:${port}/update.ps1`);
    assert.equal(updateRes.status, 200);
    const updateBuf = Buffer.from(await updateRes.arrayBuffer());
    assert.ok(!(updateBuf[0] === 0xef && updateBuf[1] === 0xbb && updateBuf[2] === 0xbf));
    assert.equal(
      updateBuf.findIndex((b) => b >= 0x80),
      -1,
    );
    const updateText = updateBuf.toString('utf8');
    assert.match(updateText, /https:\/\/booth-test\.example\.com/);
    assert.ok(!updateText.includes('__PUBLIC_BASE_URL__'));
    assert.match(updateText, /-Action Update/);
    assert.ok(!updateText.includes('/api/public/booths/provision'), 'update.ps1 must not provision');
    assert.ok(!/-Action InstallRemoteSsh/.test(updateText), 'update.ps1 must not install RemoteSSH');
    assert.ok(!/-Action ProvisionAll/.test(updateText), 'update.ps1 must not ProvisionAll');

    const sshRes = await fetch(`http://127.0.0.1:${port}/ssh.ps1`);
    assert.equal(sshRes.status, 200);
    const sshBuf = Buffer.from(await sshRes.arrayBuffer());
    assert.ok(!(sshBuf[0] === 0xef && sshBuf[1] === 0xbb && sshBuf[2] === 0xbf));
    assert.equal(
      sshBuf.findIndex((b) => b >= 0x80),
      -1,
    );
    const sshText = sshBuf.toString('utf8');
    assert.match(sshText, /https:\/\/booth-test\.example\.com/);
    assert.ok(!sshText.includes('__PUBLIC_BASE_URL__'));
    assert.match(sshText, /-Action InstallRemoteSsh/);
    assert.match(sshText, /-Action RepairSsh/);
    assert.ok(!sshText.includes('/api/public/booths/provision'), 'ssh.ps1 must not provision');
    assert.ok(!/-Action Update\b/.test(sshText), 'ssh.ps1 must not run OTA Update');
    assert.ok(!/-Action ProvisionAll/.test(sshText), 'ssh.ps1 must not ProvisionAll');
    assert.ok(!/-Action Start\b/.test(sshText), 'ssh.ps1 must not launch Kiosk');

    const adminSrc = fs.readFileSync(
      path.join(process.cwd(), 'web/admin/src/components/ReleasesTab.tsx'),
      'utf8',
    );
    assert.match(adminSrc, /\/update\.ps1/);
    assert.match(adminSrc, /\/ssh\.ps1/);
    assert.match(adminSrc, /เครื่องมือซ่อมแยกชิ้น/);
    assert.match(adminSrc, /export const RELEASES_LIST_PREVIEW_LIMIT = 3/);
    assert.match(adminSrc, /allReleases\.slice\(0,\s*RELEASES_LIST_PREVIEW_LIMIT\)/);
    assert.match(adminSrc, /รายการ Release ล่าสุด/);
  } finally {
    app.closeRateLimiters();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('One-click install code generation & first-time booth auto-provisioning (name-only install, quota, expiry, owner isolation)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-auto-provision-'));
  const adminToken = 'provision-test-admin-secret-token-32chars-xyz';
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(tmpDir);
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_prov_test',
      adminToken,
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

  try {
    // 1. Unauthenticated caller cannot generate install codes (401)
    const unauth = await fetch(`${baseUrl}/api/admin/install-codes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxBooths: 1 }),
    });
    assert.equal(unauth.status, 401);

    // 2. Super Admin generates a 2-booth install code with ready-to-paste irm command
    const genRes = await fetch(`${baseUrl}/api/admin/install-codes`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ maxBooths: 2, expiresInHours: 24 }),
    });
    assert.equal(genRes.status, 201);
    const gen = await genRes.json();
    assert.match(gen.code, /^PB-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.equal(gen.maxBooths, 2);
    assert.equal(
      gen.installCommand,
      `irm "https://photobooth.example.com/install.ps1?code=${gen.code}" | iex`,
    );

    // 3. Validation errors (missing/invalid boothName or code -> 400)
    const badName = await fetch(`${baseUrl}/api/public/booths/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: gen.code, boothName: '   ' }),
    });
    assert.equal(badName.status, 400);

    const badCode = await fetch(`${baseUrl}/api/public/booths/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'PB-NOPE-0000', boothName: 'LobFon' }),
    });
    assert.equal(badCode.status, 400);

    // 4. First booth provisions cleanly with slugified BOOTH_ID + working BOOTH_TOKEN
    const p1 = await fetch(`${baseUrl}/api/public/booths/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: gen.code, boothName: 'LobFon' }),
    });
    assert.equal(p1.status, 201);
    assert.match(p1.headers.get('cache-control') || '', /no-store/i);
    const b1 = await p1.json();
    assert.equal(b1.ok, true);
    assert.equal(b1.boothId, 'lobfon');
    assert.equal(b1.boothName, 'LobFon');
    assert.ok(b1.boothToken.length >= 32);

    // Minted BOOTH_TOKEN immediately authenticates against /api/booths/:id/releases/latest
    const relRes = await fetch(`${baseUrl}/api/booths/${b1.boothId}/releases/latest`, {
      headers: { Authorization: `Bearer ${b1.boothToken}` },
    });
    assert.equal(relRes.status, 200);

    // 5. Second booth with SAME name auto-deduplicates BOOTH_ID without collision
    const p2 = await fetch(`${baseUrl}/api/public/booths/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: gen.code, boothName: 'LobFon' }),
    });
    assert.equal(p2.status, 201);
    const b2 = await p2.json();
    assert.notEqual(b2.boothId, 'lobfon');
    assert.match(b2.boothId, /^lobfon-[a-f0-9]{4}$/);

    // 6. Third attempt with exhausted code (maxBooths = 2) -> 409 install_code_exhausted
    const p3 = await fetch(`${baseUrl}/api/public/booths/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: gen.code, boothName: 'Third Booth' }),
    });
    assert.equal(p3.status, 409);

    // 7. Expired code -> 400 install_code_expired
    db.prepare(
      `INSERT INTO activation_codes (id, code, note, max_booths, used_booths, owner_id, expires_at, enabled, created_at)
       VALUES (?, ?, '', 1, 0, NULL, ?, 1, ?)`,
    ).run('exp-code-id', 'PB-EXPD-9999', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z');
    const pExp = await fetch(`${baseUrl}/api/public/booths/provision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'PB-EXPD-9999', boothName: 'Expired Test' }),
    });
    assert.equal(pExp.status, 400);
    assert.equal((await pExp.json()).error, 'install_code_expired');

    // 8. Owner-bound install code creates booth strictly under that Owner (multi-tenant isolation)
    db.prepare(
      `INSERT INTO owners (id, email, password_hash, display_name, shop_name, phone, status, created_at)
       VALUES (?, ?, ?, ?, ?, '', 'active', ?)`,
    ).run('owner-iso-1', 'owner1@example.com', 'hash', 'Owner One', 'Shop One', '2026-12-08T00:00:00.000Z');
    const ownerGen = await (
      await fetch(`${baseUrl}/api/admin/install-codes`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ maxBooths: 1, ownerId: 'owner-iso-1' }),
      })
    ).json();
    const pOwner = await (
      await fetch(`${baseUrl}/api/public/booths/provision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: ownerGen.code, boothName: 'ร้านเชียงใหม่' }),
      })
    ).json();
    assert.equal(pOwner.ok, true);
    assert.equal(pOwner.ownerId, 'owner-iso-1');
    assert.match(pOwner.boothId, /^booth(-[a-f0-9]{4})?$/);
    const dbBooth = db.prepare(`SELECT owner_id, name FROM booths WHERE id = ?`).get(pOwner.boothId);
    assert.equal(dbBooth.owner_id, 'owner-iso-1');
    assert.equal(dbBooth.name, 'ร้านเชียงใหม่');
  } finally {
    app.closeRateLimiters();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('waitForCameraReady resolves ready before max wait and times out otherwise', async () => {
  async function waitForCameraReady(readyRef, maxWaitMs = 4000, pollMs = 50) {
    const deadline = Date.now() + Math.max(0, maxWaitMs);
    while (!readyRef.current && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return readyRef.current ? 'ready' : 'timeout';
  }
  const readyRef = { current: false };
  setTimeout(() => {
    readyRef.current = true;
  }, 25);
  assert.equal(await waitForCameraReady(readyRef, 500, 10), 'ready');
  assert.equal(await waitForCameraReady({ current: false }, 40, 10), 'timeout');
});

test('CaptureStudio hybrid mode auto-falls back to real-time DSLR Live View without critical camera_lost', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const src = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/components/CaptureStudio.tsx'), 'utf8');
  const canvasSrc = fs.readFileSync(
    path.join(repoRoot, 'web/kiosk/src/components/DslrLiveViewCanvas.tsx'),
    'utf8',
  );
  const cssSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/styles.css'), 'utf8');

  // Must expose hybrid fallback decision helper & state
  assert.match(src, /export function shouldUseDslrLiveView/);
  assert.match(
    src,
    /const \[useDslrLiveView, setUseDslrLiveView\] = useState\(studioConfig\.cameraMode === 'dslr'\)/,
  );
  // Must render DslrLiveViewCanvas with stopOnUnmount + onFirstFrame gate when useDslrLiveView is active
  assert.match(
    src,
    /useDslrLiveView \?[\s\S]*?<DslrLiveViewCanvas[\s\S]*?stopOnUnmount[\s\S]*?onFirstFrame=\{handleFirstFrame\}/,
  );
  assert.match(src, /export async function waitForCameraReady/);
  assert.match(src, /DSLR_FIRST_FRAME_MAX_WAIT_MS\s*=\s*4000/);
  assert.match(src, /waitForCameraReady\(dslrReadyRef,\s*DSLR_FIRST_FRAME_MAX_WAIT_MS\)/);
  assert.match(src, /shot-freeze-preview/);
  assert.match(canvasSrc, /onFirstFrame/);
  assert.match(canvasSrc, /paintCover/);
  assert.match(cssSrc, /\.lf-cam-stage\s*\{[\s\S]*?background:\s*#0b0d12/);
  assert.match(cssSrc, /\.dslr-lv-wrap\s*\{[\s\S]*?position:\s*absolute/);
  assert.match(cssSrc, /\.dslr-lv-loading\.is-ready\s*\{[\s\S]*?opacity:\s*0/);
  // Must auto-fallback on 0 webcams in enumerateDevices AND on getUserMedia failure in hybrid mode
  assert.match(src, /cameraMode:\s*studioConfig\.cameraMode,[\s\S]*?webcamCount:\s*cams\.length/);
  assert.match(src, /code:\s*'hybrid_fallback_dslr_liveview'/);
  // Hybrid fallback must return BEFORE firing critical camera_lost
  const fallbackIdx = src.indexOf("code: 'hybrid_fallback_dslr_liveview'");
  const criticalIdx = src.indexOf("code: 'camera_lost'");
  assert.ok(
    fallbackIdx > 0 && criticalIdx > fallbackIdx,
    'hybrid fallback must short-circuit before critical camera_lost',
  );
  const between = src.slice(fallbackIdx, criticalIdx);
  assert.match(
    between,
    /\breturn;/,
    'hybrid fallback branch must return early so critical camera_lost is not reported',
  );
});

test('CaptureStudio shows saving/finishing processing overlays and flash CSS keeps opacity at 0 after shutter', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const src = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/components/CaptureStudio.tsx'), 'utf8');
  const reviewSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/lobfon/LobfonReview.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/styles.css'), 'utf8');

  assert.match(src, /export function captureProcessingLabel/);
  assert.match(src, /export const CAPTURE_FINISHING_HOLD_MS\s*=\s*300/);
  assert.match(src, /setProcessingPhase\('saving'\)/);
  assert.match(src, /setProcessingPhase\('finishing'\)/);
  assert.match(src, /capture-processing-overlay/);
  assert.match(src, /กำลังบันทึกช็อต…/);
  assert.match(src, /กำลังเตรียมหน้ารีวิว…/);
  assert.match(src, /CAPTURE_FINISHING_HOLD_MS/);
  // Flash must stay transparent after the short shutter animation while capture awaits
  assert.match(cssSrc, /\.flash-overlay\s*\{[\s\S]*?animation:\s*shutterFlash\s+160ms\s+ease-out\s+forwards/);
  assert.match(cssSrc, /\.capture-processing-overlay\s*\{/);
  assert.match(cssSrc, /@keyframes\s+captureProcessingSpin/);
  // Review strip shows a real spinner while composite builds
  assert.match(reviewSrc, /lf-strip-spinner/);
  assert.match(reviewSrc, /กำลังสร้างตัวอย่าง…/);
  assert.match(cssSrc, /\.lf-strip-spinner\s*\{/);

  // Pure label helper contract (mirrored from CaptureStudio export for Node tests without a TSX loader)
  function captureProcessingLabel(phase) {
    if (phase === 'saving') return 'กำลังบันทึกช็อต…';
    if (phase === 'finishing') return 'กำลังเตรียมหน้ารีวิว…';
    return null;
  }
  assert.equal(captureProcessingLabel('saving'), 'กำลังบันทึกช็อต…');
  assert.equal(captureProcessingLabel('finishing'), 'กำลังเตรียมหน้ารีวิว…');
  assert.equal(captureProcessingLabel('idle'), null);
});

test('OTA eligibility enforces recent-activity wait, 5-min stale-idle fallback, 15-min abandoned-session fallback, and immediate emergency override', () => {
  const baseNow = 1_700_000_000_000;
  assert.equal(DEFAULT_OTA_STALE_IDLE_MS, 5 * 60 * 1000);
  assert.equal(DEFAULT_OTA_ABANDONED_SESSION_MS, 15 * 60 * 1000);
  assert.equal(parseDurationMs('180000', 300_000), 180_000);
  assert.equal(parseDurationMs('invalid', 300_000), 300_000);
  assert.equal(parseDurationMs('50', 300_000, 1000), 300_000);

  // 1. Normal OTA waits while kioskIdle === false and activity is recent (< 5 min)
  const waitingRecent = evaluateOtaEligibility({
    pendingUpdate: true,
    emergencyUpdate: false,
    autoOtaUpdate: true,
    platform: 'win32',
    kioskIdle: false,
    kioskScreen: 'capture',
    activeOrderId: null,
    lastKioskActivityAt: baseNow - 2 * 60 * 1000, // 2 minutes ago
    now: baseNow,
  });
  assert.equal(waitingRecent.eligible, false);
  assert.equal(waitingRecent.otaWaitReason, 'waiting_kiosk_idle');
  assert.equal(waitingRecent.staleIdleOverride, false);
  assert.match(waitingRecent.blockReason, /รอหน้าตู้ว่าง/);

  // 2. Normal OTA proceeds automatically once lastKioskActivityAt exceeds OTA_STALE_IDLE_MS (5 min) with no active order
  const staleReady = evaluateOtaEligibility({
    pendingUpdate: true,
    emergencyUpdate: false,
    autoOtaUpdate: true,
    platform: 'win32',
    kioskIdle: false,
    kioskScreen: 'capture',
    activeOrderId: null,
    lastKioskActivityAt: baseNow - 5 * 60 * 1000 - 1000, // 5m01s ago
    now: baseNow,
  });
  assert.equal(staleReady.eligible, true);
  assert.equal(staleReady.otaWaitReason, 'stale_idle_ready');
  assert.equal(staleReady.staleIdleOverride, true);
  assert.equal(staleReady.abandonedSessionOverride, false);

  // 3. Active order waits while activity is < 15 min, then proceeds via Abandoned Session Fallback at >= 15 min
  const activeWaiting = evaluateOtaEligibility({
    pendingUpdate: true,
    emergencyUpdate: false,
    autoOtaUpdate: true,
    platform: 'win32',
    kioskIdle: false,
    kioskScreen: 'review',
    activeOrderId: 'ord-12345678',
    lastKioskActivityAt: baseNow - 8 * 60 * 1000, // 8 min ago (< 15 min)
    now: baseNow,
  });
  assert.equal(activeWaiting.eligible, false);
  assert.equal(activeWaiting.otaWaitReason, 'waiting_active_order');

  const abandonedReady = evaluateOtaEligibility({
    pendingUpdate: true,
    emergencyUpdate: false,
    autoOtaUpdate: true,
    platform: 'win32',
    kioskIdle: false,
    kioskScreen: 'review',
    activeOrderId: 'ord-12345678',
    lastKioskActivityAt: baseNow - 15 * 60 * 1000 - 500, // > 15 min ago
    now: baseNow,
  });
  assert.equal(abandonedReady.eligible, true);
  assert.equal(abandonedReady.otaWaitReason, 'abandoned_session_ready');
  assert.equal(abandonedReady.staleIdleOverride, true);
  assert.equal(abandonedReady.abandonedSessionOverride, true);

  // 4. Emergency OTA proceeds IMMEDIATELY regardless of kioskIdle, recent activity, activeOrderId, or autoOtaUpdate=false
  const emergencyNow = evaluateOtaEligibility({
    pendingUpdate: true,
    emergencyUpdate: true,
    autoOtaUpdate: false,
    platform: 'win32',
    kioskIdle: false,
    kioskScreen: 'capture',
    activeOrderId: 'ord-99999999',
    lastKioskActivityAt: baseNow - 5_000, // 5 seconds ago
    now: baseNow,
  });
  assert.equal(emergencyNow.eligible, true);
  assert.equal(emergencyNow.otaWaitReason, 'emergency_ready');

  // 5. Clean idle proceeds immediately without stale override
  const cleanIdle = evaluateOtaEligibility({
    pendingUpdate: true,
    emergencyUpdate: false,
    autoOtaUpdate: true,
    platform: 'win32',
    kioskIdle: true,
    kioskScreen: 'welcome',
    activeOrderId: null,
    lastKioskActivityAt: baseNow - 1_000,
    now: baseNow,
  });
  assert.equal(cleanIdle.eligible, true);
  assert.equal(cleanIdle.otaWaitReason, null);
  assert.equal(cleanIdle.staleIdleOverride, false);

  // 6. Non-Windows and disabled Auto-OTA (non-emergency) report explicit wait reasons
  assert.equal(
    evaluateOtaEligibility({ pendingUpdate: true, platform: 'darwin' }).otaWaitReason,
    'unsupported_platform',
  );
  assert.equal(
    evaluateOtaEligibility({ pendingUpdate: true, platform: 'win32', autoOtaUpdate: false }).otaWaitReason,
    'auto_ota_disabled',
  );
  assert.equal(evaluateOtaEligibility({ pendingUpdate: false, platform: 'win32' }).otaWaitReason, null);
});

test('Kiosk global inactivity utility and App.tsx wire countdown modal, liveview stop, and Bridge idle sync across all non-home screens', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const utilSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/utils/inactivity.ts'), 'utf8');
  const appSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/App.tsx'), 'utf8');
  const captureSrc = fs.readFileSync(
    path.join(repoRoot, 'web/kiosk/src/components/CaptureStudio.tsx'),
    'utf8',
  );

  // Utility covers capture/review/LocalSetupModal grace window & 15s warning constant
  assert.match(utilSrc, /export const INACTIVITY_WARNING_SECONDS = 15;/);
  assert.match(utilSrc, /showLocalSetup \|\| screen === 'capture' \|\| screen === 'review'/);
  assert.match(utilSrc, /Math\.max\(base, 180\)/);
  assert.match(utilSrc, /select-category/);
  assert.match(utilSrc, /printing/);
  assert.match(utilSrc, /countdown/);
  assert.match(utilSrc, /screen === 'paid' \|\| screen === 'countdown'/);

  // App.tsx listens to pointerdown, keydown, touchstart, and shutter events; stops live view and reports welcome on timeout
  assert.match(appSrc, /window\.addEventListener\('pointerdown'/);
  assert.match(appSrc, /window\.addEventListener\('keydown'/);
  assert.match(appSrc, /window\.addEventListener\('touchstart'/);
  assert.match(appSrc, /window\.addEventListener\(KIOSK_ACTIVITY_EVENT/);
  assert.match(appSrc, /ยังใช้งานอยู่ไหมครับ\?/);
  assert.match(appSrc, /ระบบจะกลับหน้าหลักใน/);
  assert.match(appSrc, /ใช้งานต่อ/);
  assert.match(appSrc, /\/api\/camera\/liveview\/stop/);
  assert.match(appSrc, /checkReadiness\('welcome'\)/);

  // CaptureStudio dispatches shutter activity notifications
  assert.match(captureSrc, /notifyKioskActivity\(\)/);
});

test('OTA unstick + always-on SSH: TEMP spawn, ota-lock before stop, progress 79/82/84, no mid-OTA RemoteSSH restart', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const psSrc = fs.readFileSync(path.join(repoRoot, 'scripts/windows-bootstrap.ps1'), 'utf8');
  const runnerSrc = fs.readFileSync(path.join(repoRoot, 'src/bridge/ota-runner.mjs'), 'utf8');
  const tunnelSrc = fs.readFileSync(path.join(repoRoot, 'scripts/remote-ssh-tunnel.ps1'), 'utf8');
  const updatePs1 = fs.readFileSync(path.join(repoRoot, 'scripts/update-from-domain.ps1'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');

  assert.match(runnerSrc, /prepareOtaUpdaterScript/);
  assert.match(runnerSrc, /downloadFreshOtaBootstrapSync/);
  assert.match(runnerSrc, /buildOtaBreakawayLauncherCommand/);
  assert.match(runnerSrc, /Start-Process/);
  assert.match(runnerSrc, /PHOTOBOOTH_REPO_ROOT/);
  assert.match(runnerSrc, /pb-ota-update-/);

  const preparedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-ota-prep-'));
  try {
    fs.mkdirSync(path.join(preparedTmp, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(preparedTmp, 'scripts', 'windows-bootstrap.ps1'), '# stub\n', 'utf8');
    const prepared = prepareOtaUpdaterScript({
      repoRoot: preparedTmp,
      tmpDir: preparedTmp,
      randomId: () => 'testid',
    });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.tempPath, path.join(preparedTmp, 'pb-ota-update-testid.ps1'));
    assert.ok(fs.existsSync(prepared.tempPath));
  } finally {
    fs.rmSync(preparedTmp, { recursive: true, force: true });
  }

  assert.match(psSrc, /PHOTOBOOTH_REPO_ROOT/);
  assert.match(psSrc, /function Write-OtaLock[\s\S]*?ota-lock\.json/);
  assert.match(psSrc, /function Get-KioskLauncherPidPath[\s\S]*?kiosk-launcher\.pid/);
  assert.match(psSrc, /function Stop-KioskLauncherForOta[\s\S]*?Get-KioskLauncherPidPath/);
  assert.match(psSrc, /function Ensure-RemoteSshAlwaysOnline/);
  assert.match(psSrc, /function Ensure-RemoteSshAliveForOta/);
  assert.match(psSrc, /function Test-RemoteSshTaskMachineEmbedded/);
  assert.match(psSrc, /function Register-PhotoBoothRemoteSshGuardTask/);
  assert.match(psSrc, /PhotoBooth-RemoteSSH-Guard/);
  assert.match(psSrc, /RestartCount 999/);
  assert.match(psSrc, /RepetitionInterval \(New-TimeSpan -Minutes 2\)/);
  assert.match(psSrc, /Ensure-RemoteSshAliveForOta[\s\S]*?Progress 78/);
  assert.match(psSrc, /Ensure-RemoteSshAlwaysOnline[\s\S]*?kiosk-start/);
  assert.match(psSrc, /Stop-PbCameraDaemon/);
  assert.match(psSrc, /pb-camera-daemon ไม่ตอบ \/health ภายใน 12s/);
  assert.match(tunnelSrc, /exiting for Scheduled Task reload[\s\S]*?exit 1/);
  assert.match(psSrc, /Progress 79[\s\S]*?Backup-CurrentRuntime[\s\S]*?Progress 82[\s\S]*?Progress 84/);
  assert.match(psSrc, /robocopy\.exe/);
  assert.match(psSrc, /\$script:OtaPreferCentral = \$true/);
  assert.match(psSrc, /Test-OtaLockPresent \$dataDir[\s\S]*?ข้ามการสตาร์ต Kiosk/);
  assert.match(psSrc, /Test-OtaLockPresent \$dataDir[\s\S]*?ไม่รีสตาร์ตอัตโนมัติ/);
  assert.match(psSrc, /cloudflared-remote-ssh\.exe/);
  assert.match(psSrc, /function Sync-CloudflaredRemoteSshBinary/);
  assert.match(psSrc, /remote-ssh-tunnel\.ps1/);
  assert.match(psSrc, /Get-ProtectedRemoteSshPids[\s\S]*?ssh:\/\/127\.0\.0\.1:22/);
  assert.match(psSrc, /tunnel --no-autoupdate run --token/);

  const updateStart = psSrc.indexOf('function Invoke-Update');
  const updateEnd = psSrc.indexOf('# Mode 2 (Fallback)', updateStart);
  const updateBody = psSrc.slice(updateStart, updateEnd > 0 ? updateEnd : undefined);
  assert.ok(
    !/Stop-ScheduledTask\s+-TaskName\s+"PhotoBooth-RemoteSSH"/i.test(updateBody),
    'Invoke-Update must not Stop PhotoBooth-RemoteSSH mid-OTA',
  );
  assert.match(updateBody, /Start-ScheduledTask\s+-TaskName\s+"PhotoBooth-RemoteSSH"/);
  assert.match(updateBody, /Name -eq "scripts"[\s\S]*?Copy-Item \$_\.FullName \$scriptDest -Force/);

  assert.match(tunnelSrc, /\$KeepaliveIntervalSec = 30/);
  assert.match(tunnelSrc, /Invoke-StaleOtaLockRecovery/);
  assert.match(tunnelSrc, /deferred_reload/);
  assert.match(tunnelSrc, /cloudflared-remote-ssh\.exe/);

  assert.match(updatePs1, /releases\/updater-script/);
  assert.match(updatePs1, /PHOTOBOOTH_REPO_ROOT/);
  assert.match(dockerfile, /COPY scripts\/windows-bootstrap\.ps1/);

  const launcher = buildOtaBreakawayLauncherCommand({
    psExe: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    scriptPath: 'C:\\Temp\\pb-ota-update.ps1',
    repoRoot: 'C:\\photobooth-payments',
    envFilePath: 'C:\\photobooth-payments\\.env.agent',
    nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.match(launcher, /Start-Process/);
  assert.match(launcher, /-Action/);
  assert.match(launcher, /PHOTOBOOTH_REPO_ROOT/);
  assert.equal(
    downloadFreshOtaBootstrapSync({
      centralUrl: '',
      boothId: 'x',
      boothToken: 'y',
      destPath: path.join(os.tmpdir(), 'nope.ps1'),
    }).ok,
    false,
  );
});

test('estimateOtaEtaSeconds and customer-facing OtaUpdatingModal provide live progress bar, ETA, and loopback feed', () => {
  const baseNow = 1_700_000_000_000;
  assert.equal(estimateOtaEtaSeconds({ progress: 100, status: 'succeeded' }), 0);
  const earlyEta = estimateOtaEtaSeconds({
    progress: 14,
    status: 'downloading',
    startedAt: baseNow - 3_000,
    now: baseNow,
  });
  assert.ok(earlyEta >= 15 && earlyEta <= 60, `early ETA should be realistic (got ${earlyEta})`);

  const midEta = estimateOtaEtaSeconds({
    progress: 50,
    status: 'downloading',
    startedAt: baseNow - 20_000,
    now: baseNow,
  });
  assert.ok(midEta >= 10 && midEta <= 40, `mid ETA should blend elapsed rate cleanly (got ${midEta})`);

  const restartEta = estimateOtaEtaSeconds({
    progress: 90,
    status: 'restarting',
    startedAt: baseNow - 30_000,
    now: baseNow,
  });
  assert.ok(restartEta >= 3 && restartEta <= 15, `restart ETA should be short (got ${restartEta})`);

  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const modalSrc = fs.readFileSync(
    path.join(repoRoot, 'web/kiosk/src/components/OtaUpdatingModal.tsx'),
    'utf8',
  );
  assert.match(modalSrc, /กำลังอัปเดตระบบตู้ถ่ายรูป/);
  assert.match(modalSrc, /role="progressbar"/);
  assert.match(modalSrc, /formatOtaEtaTh/);

  const psSrc = fs.readFileSync(path.join(repoRoot, 'scripts/windows-bootstrap.ps1'), 'utf8');
  assert.match(psSrc, /\/api\/local\/ota\/progress/);
  // Must ack + send completed status when already on target version so server clears pendingUpdate immediately
  assert.match(
    psSrc,
    /if \(\$sameVersion -and \(-not \$manifest\.forceUpdate\)\)[\s\S]*?\/releases\/ack[\s\S]*?Send-OtaProgress -Status "completed"/,
  );
  // Must write directly to stdout/stderr/log file in -NonInteractive mode so ota-updater.log & Admin logTail capture messages
  assert.match(psSrc, /function Write-BootstrapLine[\s\S]*?\[Console\]::Out\.WriteLine/);
  assert.match(psSrc, /\[Console\]::Error\.WriteLine/);
});

test('v1.2.11 OTA hardening: emergency single-reset prevents 8s loop, exit-2 deferred preserves queued, sameVersion ack avoids failed, and PS preserves Node 22', () => {
  // 1. Emergency backoff reset fires ONLY ONCE per targetReleaseId (never every 8s heartbeat!)
  const firstEmergency = resolveEmergencyBackoffReset({
    pendingUpdate: true,
    emergencyUpdate: true,
    targetReleaseId: 'rel-10',
    lastEmergencyResetKey: '',
  });
  assert.equal(firstEmergency.bypassBackoff, true);
  assert.equal(firstEmergency.nextEmergencyResetKey, 'rel-10');

  const secondHeartbeatSameTarget = resolveEmergencyBackoffReset({
    pendingUpdate: true,
    emergencyUpdate: true,
    targetReleaseId: 'rel-10',
    lastEmergencyResetKey: firstEmergency.nextEmergencyResetKey,
  });
  assert.equal(secondHeartbeatSameTarget.bypassBackoff, false);
  assert.equal(secondHeartbeatSameTarget.nextEmergencyResetKey, 'rel-10');

  const newEmergencyTarget = resolveEmergencyBackoffReset({
    pendingUpdate: true,
    emergencyUpdate: true,
    targetReleaseId: 'rel-11',
    lastEmergencyResetKey: secondHeartbeatSameTarget.nextEmergencyResetKey,
  });
  assert.equal(newEmergencyTarget.bypassBackoff, true);
  assert.equal(newEmergencyTarget.nextEmergencyResetKey, 'rel-11');

  const clearedEmergency = resolveEmergencyBackoffReset({
    pendingUpdate: false,
    emergencyUpdate: false,
    targetReleaseId: null,
    lastEmergencyResetKey: newEmergencyTarget.nextEmergencyResetKey,
  });
  assert.equal(clearedEmergency.bypassBackoff, false);
  assert.equal(clearedEmergency.nextEmergencyResetKey, '');

  // 2. Exit outcome classification covers deferred (exit 2), sameVersion ack (exit 0 + succeeded), unexpected exit 0, and exit 1
  const deferredOutcome = classifyOtaExitOutcome({
    exitCode: 2,
    nonFatal: true,
    deferred: true,
    pendingUpdate: true,
    localOtaStatus: 'downloading',
  });
  assert.equal(deferredOutcome.kind, 'deferred');
  assert.equal(deferredOutcome.reportFailedToCentral, false);
  assert.equal(deferredOutcome.nextLocalProgressStatus, 'idle');

  const sameVersionAckOutcome = classifyOtaExitOutcome({
    exitCode: 0,
    nonFatal: true,
    deferred: false,
    pendingUpdate: false,
    localOtaStatus: 'succeeded',
  });
  assert.equal(sameVersionAckOutcome.kind, 'already_completed');
  assert.equal(sameVersionAckOutcome.reportFailedToCentral, false);
  assert.equal(sameVersionAckOutcome.resetBackoff, true);

  // Even if pendingUpdate hasn't refreshed yet, localOtaStatus='succeeded' protects against false 'failed'
  const sameVersionRaceOutcome = classifyOtaExitOutcome({
    exitCode: 0,
    nonFatal: true,
    deferred: false,
    pendingUpdate: true,
    localOtaStatus: 'succeeded',
  });
  assert.equal(sameVersionRaceOutcome.kind, 'already_completed');
  assert.equal(sameVersionRaceOutcome.reportFailedToCentral, false);

  const unexpectedZeroOutcome = classifyOtaExitOutcome({
    exitCode: 0,
    nonFatal: true,
    deferred: false,
    pendingUpdate: true,
    localOtaStatus: 'downloading',
  });
  assert.equal(unexpectedZeroOutcome.kind, 'unexpected_exit_zero');
  assert.equal(unexpectedZeroOutcome.reportFailedToCentral, true);
  assert.equal(unexpectedZeroOutcome.nextLocalProgressStatus, 'failed');

  const fatalOutcome = classifyOtaExitOutcome({
    exitCode: 1,
    nonFatal: false,
    deferred: false,
    pendingUpdate: true,
    localOtaStatus: 'downloading',
  });
  assert.equal(fatalOutcome.kind, 'failed');
  assert.equal(fatalOutcome.reportFailedToCentral, true);

  // 3. Static invariants on windows-bootstrap.ps1 & bridge/index.mjs
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const psSrc = fs.readFileSync(path.join(repoRoot, 'scripts/windows-bootstrap.ps1'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(repoRoot, 'src/bridge/index.mjs'), 'utf8');

  assert.match(psSrc, /PHOTOBOOTH_NON_INTERACTIVE/);
  assert.match(psSrc, /\[Console\]::Out\.Flush\(\)/);
  assert.match(psSrc, /\[Console\]::Error\.Flush\(\)/);
  assert.match(psSrc, /function Refresh-ProcessPath[\s\S]*?PHOTOBOOTH_NODE_EXE[\s\S]*?\$currentPath/);
  assert.match(psSrc, /function Get-NodeStatus[\s\S]*?PHOTOBOOTH_NODE_EXE/);
  assert.match(psSrc, /function Resolve-NodeExe/);
  assert.match(psSrc, /function Test-BridgeStartupHealth[\s\S]*?Resolve-NodeExe/);
  assert.match(psSrc, /function Invoke-StartKiosk[\s\S]*?Resolve-NodeExe/);
  assert.match(psSrc, /OTA Update started \(PS=/);
  assert.match(psSrc, /if \(\$rd\.activeOrderId\)[\s\S]*?Send-OtaProgress -Status "queued"[\s\S]*?exit 2/);
  assert.match(psSrc, /if \(-not \(Ensure-Node22\)\)[\s\S]*?Send-OtaProgress -Status "failed"[\s\S]*?exit 1/);
  assert.match(psSrc, /if \(-not \$hasCentralCreds -and \$NonInteractive\)[\s\S]*?exit 1/);
  assert.match(psSrc, /Manifest fetch failed[\s\S]*?exit 1/);

  // Bridge must wire resolveEmergencyBackoffReset and classifyOtaExitOutcome (never manual: emergencyUpdate)
  assert.ok(!bridgeSrc.includes('spawnWindowsOtaUpdater({ manual: emergencyUpdate })'));
  assert.match(bridgeSrc, /resolveEmergencyBackoffReset\(/);
  assert.match(bridgeSrc, /classifyOtaExitOutcome\(/);
  assert.match(bridgeSrc, /if \(status === 'succeeded'\)\s*\{[\s\S]*?pendingUpdate = false;/);
});

test('v1.2.15 one-line installer & Kiosk launcher invariants: immediate .env.agent upsert, cloudflared+sshd auto-install, and multi-process Kiosk browser watchdog', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const installPath = path.join(repoRoot, 'scripts/install-from-domain.ps1');
  const bootstrapPath = path.join(repoRoot, 'scripts/windows-bootstrap.ps1');
  const remoteSshPath = path.join(repoRoot, 'scripts/remote-ssh-tunnel.ps1');

  // 1. BOM & ASCII invariants remain strictly enforced
  const installRaw = fs.readFileSync(installPath);
  assert.ok(
    !(installRaw[0] === 0xef && installRaw[1] === 0xbb && installRaw[2] === 0xbf),
    'install-from-domain.ps1 must NOT have UTF-8 BOM',
  );
  const installSrc = installRaw.toString('utf8');
  assert.ok(
    installRaw.every((b) => b <= 0x7f),
    'install-from-domain.ps1 must stay 100% pure ASCII',
  );

  for (const file of [bootstrapPath, remoteSshPath]) {
    const buf = fs.readFileSync(file);
    assert.equal(buf[0], 0xef, `${path.basename(file)} must start with UTF-8 BOM`);
    assert.equal(buf[1], 0xbb);
    assert.equal(buf[2], 0xbf);
  }

  const bootstrapSrc = fs.readFileSync(bootstrapPath, 'utf8');
  const remoteSshSrc = fs.readFileSync(remoteSshPath, 'utf8');

  // 2. install-from-domain.ps1 must verify existing .env.agent, upsert credentials immediately after /provision (before ZIP download!), preserve bin/, require Admin ProvisionAll, and detach Start
  assert.match(installSrc, /function Upsert-EnvAgent/);
  assert.match(installSrc, /releases\/latest/);
  const provisionIdx = installSrc.indexOf('/api/public/booths/provision');
  const upsertAfterProvisionIdx = installSrc.indexOf('Upsert-EnvAgent -Path $EnvPath', provisionIdx);
  const downloadIdx = installSrc.indexOf('Invoke-WebRequest -Uri $DownloadUrl');
  assert.ok(
    provisionIdx > 0 && upsertAfterProvisionIdx > provisionIdx && downloadIdx > upsertAfterProvisionIdx,
    'Upsert-EnvAgent must run IMMEDIATELY after /provision and BEFORE ZIP download so BOOTH_TOKEN is never lost',
  );
  assert.match(installSrc, /\$Preserve = @\("\.env\.agent", "data", "logs", "bin"\)/);
  assert.match(installSrc, /-Action ProvisionAll -AutoInstall/);
  assert.match(
    installSrc,
    /Start-Process -FilePath "powershell\.exe"[\s\S]*?-Action", "Start", "-AutoInstall"/,
  );

  // 3. windows-bootstrap.ps1 must support -AutoInstall, install cloudflared (with portable bin\cloudflared.exe fallback) + OpenSSH.Server, preserve bin/ during OTA, and use multi-process Test-KioskBrowserRunning watchdog
  assert.match(bootstrapSrc, /\[switch\]\$AutoInstall/);
  assert.match(bootstrapSrc, /function Find-CloudflaredExe[\s\S]*?bin\\cloudflared\.exe/);
  assert.match(bootstrapSrc, /function Ensure-CloudflaredInstalled[\s\S]*?cloudflared-windows-\$cfArch\.exe/);
  assert.match(bootstrapSrc, /function Invoke-InstallRemoteSsh[\s\S]*?Ensure-CloudflaredInstalled/);
  assert.match(bootstrapSrc, /Get-WindowsCapability -Online -Name "OpenSSH\.Server\*"/);
  assert.match(bootstrapSrc, /Add-WindowsCapability -Online -Name \$capName/);
  assert.match(bootstrapSrc, /\$excludeNames = @\("\.env\.agent", "data", "logs", "bin"\)/);
  assert.match(bootstrapSrc, /function Test-KioskBrowserRunning[\s\S]*?kiosk-browser-profile/);
  assert.match(bootstrapSrc, /--new-window/);
  assert.match(bootstrapSrc, /Test-KioskBrowserRunning -PrimaryProc \$browserProc/);

  // 4. remote-ssh-tunnel.ps1 must discover portable <RepoRoot>\bin\cloudflared.exe, scan C:\Users for winget installs,
  // use IPv4 ssh://127.0.0.1:22, and NEVER pass Content-Type inside -Headers (throws ArgumentException in PS 5.1!)
  assert.match(remoteSshSrc, /Join-Path \$RepoRoot "bin\\cloudflared\.exe"/);
  assert.match(remoteSshSrc, /ssh:\/\/127\.0\.0\.1:22/);
  assert.match(remoteSshSrc, /-ContentType "application\/json; charset=utf-8"/);
  assert.ok(
    !/"Content-Type"\s*=/.test(remoteSshSrc),
    'remote-ssh-tunnel.ps1 must NEVER put Content-Type inside -Headers (restricted header in Windows PS 5.1)',
  );
  assert.ok(
    !/"Content-Type"\s*=/.test(bootstrapSrc),
    'windows-bootstrap.ps1 must NEVER put Content-Type inside -Headers (restricted header in Windows PS 5.1)',
  );
  assert.match(bootstrapSrc, /function Copy-CloudflaredToLocalBin/);
  assert.match(bootstrapSrc, /Start-Process -FilePath \$psExe[\s\S]*?watchdogScript/);

  // 5. v1.2.18–v1.2.26 full one-click ProvisionAll & auto-elevation invariants:
  //    - install-from-domain.ps1 auto-elevates via UAC (-Verb RunAs -Wait -PassThru) passing PB_* env via temp -HandoffFile
  //      and invokes -Action ProvisionAll -AutoInstall -AutoApprove (UAC decline = hard FAIL, no silent AutoStart-only)
  assert.match(installSrc, /WindowsBuiltInRole\]::Administrator/);
  assert.match(
    installSrc,
    /Start-Process -FilePath "powershell\.exe"[\s\S]*?-Action", "ProvisionAll", "-AutoInstall", "-AutoApprove"[\s\S]*?-Verb RunAs[\s\S]*?-Wait[\s\S]*?-PassThru/,
  );
  assert.match(installSrc, /-HandoffFile/);
  assert.match(installSrc, /pb-uac-handoff-/);
  assert.match(installSrc, /if \(-not \$ElevatedOk\)/);
  assert.match(installSrc, /ProvisionAll requires Administrator/);
  assert.doesNotMatch(installSrc, /-Action InstallAutoStart -AutoInstall/);
  assert.match(installSrc, /Get-Service -Name "sshd"/);
  assert.match(installSrc, /remote-ssh-state\.json/);

  //    - All scripts/*.ps1 EXCEPT domain irm|iex one-liners MUST keep UTF-8 BOM (0xEF 0xBB 0xBF)
  const scriptsDir = path.join(process.cwd(), 'scripts');
  const noBomIrmScripts = new Set([
    'install-from-domain.ps1',
    'update-from-domain.ps1',
    'ssh-from-domain.ps1',
  ]);
  for (const file of fs.readdirSync(scriptsDir).filter((f) => f.endsWith('.ps1'))) {
    const raw = fs.readFileSync(path.join(scriptsDir, file));
    const hasBom = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
    if (noBomIrmScripts.has(file)) {
      assert.equal(hasBom, false, `${file} MUST NOT have UTF-8 BOM (irm | iex)`);
    } else {
      assert.equal(hasBom, true, `${file} MUST keep UTF-8 BOM (0xEF 0xBB 0xBF) for Windows PS 5.1`);
    }
  }

  //    - Setup-OneClick.bat exists, invokes -Action ProvisionAll -AutoInstall, and is packaged by pack-windows-booth.mjs
  const oneClickBatPath = path.join(process.cwd(), 'Setup-OneClick.bat');
  assert.equal(fs.existsSync(oneClickBatPath), true, 'Setup-OneClick.bat must exist at repo root');
  const oneClickBatSrc = fs.readFileSync(oneClickBatPath, 'utf8');
  assert.match(oneClickBatSrc, /-Action ProvisionAll -AutoInstall/);
  const packSrc = fs.readFileSync(path.join(scriptsDir, 'pack-windows-booth.mjs'), 'utf8');
  assert.match(packSrc, /Setup-OneClick\.bat/);

  //    - windows-bootstrap.ps1 has 3-stage Ensure-OpenSshServerInstalled, ProvisionAll, digiCamControl auto-install + 5513 + StartMinimized,
  //      Power/USB Selective Suspend tuning, and upgraded Doctor scorecard + Central /diagnostics upload
  assert.match(bootstrapSrc, /openssh-heal\.ps1/);
  assert.match(bootstrapSrc, /function Ensure-OpenSshServerInstalled/);
  assert.match(
    bootstrapSrc,
    /https:\/\/github\.com\/PowerShell\/Win32-OpenSSH\/releases\/latest\/download\//,
  );
  assert.match(bootstrapSrc, /install-sshd\.ps1/);
  const healSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'openssh-heal.ps1'), 'utf8');
  assert.match(healSrc, /function Test-LocalSshPort22/);
  assert.match(healSrc, /New-NetFirewallRule -Name "OpenSSH-Server-In-TCP"[\s\S]*?-LocalPort 22/);
  assert.match(healSrc, /netsh\.exe advfirewall/);
  assert.match(bootstrapSrc, /Invoke-InstallRemoteSsh[\s\S]*?Ensure-OpenSshServerInstalled/);
  assert.match(bootstrapSrc, /\$ErrorActionPreference = "Continue"[\s\S]*?& schtasks\.exe \/Create/);
  assert.match(bootstrapSrc, /if \(\$watchdogPids\.Count -gt 0 -and -not \$stateHealthy\)/);
  assert.match(bootstrapSrc, /\$fi\.Length -gt 1000000/);
  assert.match(bootstrapSrc, /GetFolderPath\("CommonStartup"\)/);
  assert.match(bootstrapSrc, /function Test-IsAdministrator/);
  assert.match(bootstrapSrc, /function Install-Win32OpenSshStableMsi[\s\S]*?OpenSSH-Win64-v9\.5\.0\.0\.msi/);
  assert.match(healSrc, /function Repair-OpenSshServerAndStart[\s\S]*?Reset-OpenSshProgramData|sshd_config/);
  assert.match(bootstrapSrc, /function Install-SupportSshPublicKeys[\s\S]*?administrators_authorized_keys/);
  assert.match(bootstrapSrc, /\*S-1-5-32-544:F[\s\S]*?\*S-1-5-18:F/);
  assert.match(bootstrapSrc, /function Ensure-WindowsOpenSsh/);
  assert.match(bootstrapSrc, /function Ensure-DigiCamControlInstalled[\s\S]*?dukus\.digiCamControl/);
  assert.match(
    bootstrapSrc,
    /<UseWebserver>true<\/UseWebserver>[\s\S]*?<StartMinimized>true<\/StartMinimized>/,
  );
  assert.match(
    bootstrapSrc,
    /function Ensure-WindowsKioskStabilityTuning[\s\S]*?8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c/,
  );
  assert.match(
    bootstrapSrc,
    /2a737441-1930-4402-8d77-b2bebba308a3\s+48e6b7a6-50f5-4782-a5d4-53bb8f07e226\s+0/,
  );
  assert.match(
    bootstrapSrc,
    /function Invoke-ProvisionAll[\s\S]*?Ensure-WindowsKioskStabilityTuning[\s\S]*?Invoke-Doctor/,
  );
  assert.match(bootstrapSrc, /"ProvisionAll"\s*\{\s*Invoke-ProvisionAll\s*\}/);
  assert.match(bootstrapSrc, /\/api\/booths\/\$\(\[uri\]::EscapeDataString\(\$bId\)\)\/diagnostics/);
  assert.match(bootstrapSrc, /DOCTOR SCORECARD -> PASS: \{0\} \| WARN: \{1\} \| FAIL: \{2\}/);
  //    - Invoke-StopAll must preserve PhotoBooth-RemoteSSH PIDs
  assert.match(bootstrapSrc, /function Invoke-StopAll[\s\S]*?Get-ProtectedRemoteSshPids/);
  assert.match(remoteSshSrc, /function Sync-SupportSshPublicKeys[\s\S]*?administrators_authorized_keys/);
  assert.match(remoteSshSrc, /windowsUsername\s*=\s*\$SshUser/);
  assert.match(remoteSshSrc, /Set-Service -Name "sshd" -StartupType Automatic|Invoke-OpenSshHeal/);

  // 6. Static undefined-function auditor across ALL scripts/*.ps1:
  //    Ensures no custom Verb-Noun PowerShell function is ever called without being defined
  //    (catches bugs like calling Test-IsAdministrator without defining function Test-IsAdministrator!).
  const builtinPsCmdlets = new Set([
    'Write-Host',
    'Write-Output',
    'Write-Error',
    'Write-Warning',
    'Get-Content',
    'Get-Item',
    'Get-ChildItem',
    'Get-Command',
    'Get-Service',
    'Get-Process',
    'Get-Date',
    'Get-CimInstance',
    'Get-WindowsCapability',
    'Get-NetFirewallRule',
    'Get-NetTCPConnection',
    'Get-FileHash',
    'Get-LocalUser',
    'Get-PnpDevice',
    'Get-Location',
    'Get-ItemProperty',
    'Get-ExecutionPolicy',
    'Get-ScheduledTask',
    'Get-ScheduledTaskInfo',
    'Get-Printer',
    'Get-WmiObject',
    'Set-Content',
    'Set-Location',
    'Set-Service',
    'Set-ItemProperty',
    'Set-ExecutionPolicy',
    'Start-Process',
    'Start-Sleep',
    'Start-Service',
    'Start-ScheduledTask',
    'Stop-Process',
    'Stop-Service',
    'Stop-ScheduledTask',
    'Test-Path',
    'Test-Connection',
    'Test-NetConnection',
    'Copy-Item',
    'Move-Item',
    'Remove-Item',
    'Remove-ItemProperty',
    'New-Item',
    'New-Object',
    'New-TimeSpan',
    'New-ScheduledTaskAction',
    'New-ScheduledTaskTrigger',
    'New-ScheduledTaskSettingsSet',
    'New-ScheduledTaskPrincipal',
    'New-NetFirewallRule',
    'Enable-NetFirewallRule',
    'Add-WindowsCapability',
    'Add-Type',
    'Add-Content',
    'Invoke-RestMethod',
    'Invoke-WebRequest',
    'Invoke-Expression',
    'Read-Host',
    'Expand-Archive',
    'Unblock-File',
    'Register-ScheduledTask',
    'Unregister-ScheduledTask',
    'Select-Object',
    'Where-Object',
    'ForEach-Object',
    'Sort-Object',
    'Out-Null',
    'Out-String',
    'Out-File',
    'ConvertTo-Json',
    'ConvertFrom-Json',
    'Join-Path',
    'Split-Path',
    'Resolve-Path',
    'Get-WinEvent',
  ]);
  const batScriptNames = new Set([
    'Start-PhotoBooth',
    'Update-PhotoBooth',
    'Install-AutoStart',
    'Setup-CustomerCloudflare',
    'Setup-OneClick',
  ]);
  for (const psFile of [installPath, bootstrapPath, remoteSshPath]) {
    const src = fs.readFileSync(psFile, 'utf8');
    const definedFns = new Set([...src.matchAll(/^\s*function\s+([A-Za-z0-9_-]+)/gm)].map((m) => m[1]));
    // Merge functions from dotsourced companions (OpenSSH SSOT healer + policy helpers)
    const companionNames = [];
    if (src.includes('openssh-heal.ps1')) companionNames.push('openssh-heal.ps1');
    if (src.includes('openssh-policy.ps1')) companionNames.push(path.join('lib', 'openssh-policy.ps1'));
    for (const companionRel of companionNames) {
      const companionPath = path.join(path.dirname(psFile), companionRel);
      if (!fs.existsSync(companionPath)) continue;
      const companionSrc = fs.readFileSync(companionPath, 'utf8');
      for (const fn of companionSrc.matchAll(/^\s*function\s+([A-Za-z0-9_-]+)/gm)) {
        definedFns.add(fn[1]);
      }
    }
    const invokedFns = new Set(
      [
        ...src.matchAll(
          /\b((?:Ensure|Find|Get|Invoke|Test|Copy|Write|Stop|Start|Parse|Resolve|Refresh|Check|Backup|Restore|Upsert|Normalize|Extract|Send|Read|Save|Run|Install|Setup|Update|Sync|Clear|Wait|Remove|Create|Add|Set|Enable|New)-[A-Za-z0-9]+)\b/g,
        ),
      ].map((m) => m[1]),
    );
    const undefinedCalls = [...invokedFns].filter(
      (name) => !definedFns.has(name) && !builtinPsCmdlets.has(name) && !batScriptNames.has(name),
    );
    assert.deepEqual(
      undefinedCalls,
      [],
      `${path.basename(psFile)} calls undefined custom PowerShell function(s): ${undefinedCalls.join(', ')}`,
    );
  }

  // 7. Windows PowerShell 5.1 Static Syntax & Nested-Quote-in-Subexpression Auditor across ALL scripts/*.ps1:
  //    Catches PS 5.1 parser traps such as nested double quotes inside $(...) inside "..." (e.g. "$(if ($x) { "" })"),
  //    unclosed single/double quotes, unclosed here-strings, and unbalanced braces/parentheses.
  for (const psFile of fs
    .readdirSync(scriptsDir)
    .filter((f) => f.endsWith('.ps1'))
    .map((f) => path.join(scriptsDir, f))) {
    const src = fs.readFileSync(psFile, 'utf8').replace(/^\uFEFF/, '');
    const lines = src.split(/\r?\n/);
    let inHereDouble = false;
    let inHereSingle = false;
    let inBlockComment = false;
    let braceDepth = 0;
    let parenDepth = 0;
    const issues = [];
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      if (inHereDouble) {
        if (/^"@\s*$/.test(line)) inHereDouble = false;
        continue;
      }
      if (inHereSingle) {
        if (/^'@\s*$/.test(line)) inHereSingle = false;
        continue;
      }
      if (inBlockComment) {
        if (line.includes('#>')) inBlockComment = false;
        continue;
      }
      if (/^\s*<#/.test(line)) {
        if (!line.includes('#>')) inBlockComment = true;
        continue;
      }
      if (/@"\s*$/.test(line)) {
        inHereDouble = true;
        continue;
      }
      if (/@'\s*$/.test(line)) {
        inHereSingle = true;
        continue;
      }

      let inD = false;
      let inS = false;
      let subD = 0;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        const next = line[i + 1];
        if (!inS && ch === '`') {
          i += 1;
          continue;
        }
        if (!inD && !inS && ch === '#') break;
        if (!inD && ch === "'") {
          if (inS && next === "'") {
            i += 1;
            continue;
          }
          inS = !inS;
          continue;
        }
        if (inS) continue;
        if (!inD && ch === '"') {
          inD = true;
          continue;
        }
        if (inD && subD === 0) {
          if (ch === '$' && next === '(') {
            subD = 1;
            parenDepth += 1;
            i += 1;
            continue;
          }
          if (ch === '"') {
            inD = false;
            continue;
          }
          continue;
        }
        if (inD && subD > 0) {
          if (ch === '(') {
            subD += 1;
            parenDepth += 1;
          } else if (ch === ')') {
            subD -= 1;
            parenDepth -= 1;
          } else if (ch === '{') {
            braceDepth += 1;
          } else if (ch === '}') {
            braceDepth -= 1;
          } else if (ch === '"') {
            issues.push(`line ${li + 1}: nested double quote inside $(...) breaks PS 5.1 parser`);
          }
          continue;
        }
        if (ch === '{') braceDepth += 1;
        else if (ch === '}') braceDepth -= 1;
        else if (ch === '(') parenDepth += 1;
        else if (ch === ')') parenDepth -= 1;
      }
      if (inD) issues.push(`line ${li + 1}: unclosed double quote`);
      if (inS) issues.push(`line ${li + 1}: unclosed single quote`);
      if (subD !== 0) issues.push(`line ${li + 1}: unclosed $(...) subexpression`);
    }
    assert.equal(inHereDouble, false, `${path.basename(psFile)} has unclosed @"..."@ here-string`);
    assert.equal(inHereSingle, false, `${path.basename(psFile)} has unclosed @'...'@ here-string`);
    assert.equal(inBlockComment, false, `${path.basename(psFile)} has unclosed <#...#> comment`);
    assert.equal(braceDepth, 0, `${path.basename(psFile)} has unbalanced braces (depth=${braceDepth})`);
    assert.equal(parenDepth, 0, `${path.basename(psFile)} has unbalanced parens (depth=${parenDepth})`);
    assert.deepEqual(issues, [], `${path.basename(psFile)} has PS 5.1 syntax issue(s): ${issues.join('; ')}`);
  }
});
