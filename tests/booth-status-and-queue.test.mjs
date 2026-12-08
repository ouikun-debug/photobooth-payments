import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createCentralClient } from '../src/bridge/central-client.mjs';
import { readLastSshdHealSnapshot } from '../src/bridge/cf-tunnel.mjs';
import {
  BOOTH_STATUS_SCHEMA_VERSION,
  deepMergeStatus,
  mergeBoothStatus,
  writeBoothStatus,
} from '../src/server/booth-status.mjs';
import { openDatabase } from '../src/server/db.mjs';
import { writeAdminAudit, listAdminAudit } from '../src/server/audit-log.mjs';
import { canAccessOwnerResource, isOwnerActor, ownerScopeId } from '../src/server/owner-scope.mjs';
import { createApp } from '../src/server/app.mjs';
import { sha256 } from '../src/server/auth.mjs';

test('deepMergeStatus preserves unknown sibling keys', () => {
  const merged = deepMergeStatus(
    { a: 1, nested: { keep: true, wipe: 1 } },
    { nested: { wipe: 2, add: 3 }, b: 2 },
  );
  assert.deepEqual(merged, { a: 1, nested: { keep: true, wipe: 2, add: 3 }, b: 2 });
});

test('mergeBoothStatus preserves lastDiagnostics and split error channels across heartbeat', () => {
  const prev = {
    lastDiagnostics: { ok: false, source: 'doctor' },
    hardwareInventory: { cameras: 1 },
    cloudflareTunnel: {
      running: true,
      remoteSshdStatus: 'Error',
      error: 'scm 7009',
      sshdError: 'scm 7009',
      tunnelError: null,
      lastSshdHeal: { ok: false, sshdMode: 'failed', scmEventIds: [7009] },
    },
  };
  const next = mergeBoothStatus(
    prev,
    {
      bridgeVersion: '1.2.29',
      cloudflareTunnel: {
        running: true,
        remoteSshdStatus: 'Error',
        error: null,
        sshdError: null,
        tunnelError: null,
      },
    },
    'heartbeat',
  );
  assert.equal(next.schemaVersion, BOOTH_STATUS_SCHEMA_VERSION);
  assert.equal(next.statusMergeSource, 'heartbeat');
  assert.deepEqual(next.lastDiagnostics, prev.lastDiagnostics);
  assert.deepEqual(next.hardwareInventory, prev.hardwareInventory);
  assert.equal(next.cloudflareTunnel.error, 'scm 7009');
  assert.equal(next.cloudflareTunnel.sshdError, 'scm 7009');
  assert.deepEqual(next.cloudflareTunnel.lastSshdHeal, prev.cloudflareTunnel.lastSshdHeal);
  assert.equal(next.bridgeVersion, '1.2.29');
});

test('writeBoothStatus survives concurrent heartbeat + diagnostics race', () => {
  const db = openDatabase(':memory:');
  db.prepare(`INSERT INTO booths (id, name, token_hash, created_at, status_json) VALUES (?, ?, ?, ?, ?)`).run(
    'booth-race',
    'Race',
    sha256('tok'),
    new Date().toISOString(),
    '{}',
  );

  writeBoothStatus(db, 'booth-race', { lastDiagnostics: { ok: true, score: 9 } }, 'diagnostics');
  writeBoothStatus(
    db,
    'booth-race',
    {
      bridgeVersion: '1.2.29',
      cloudflareTunnel: {
        running: true,
        remoteSshdStatus: 'Error',
        sshdError: '7009',
        tunnelError: null,
        lastSshdHeal: { ok: false, sshdMode: 'managed_fallback', scmEventIds: [7009] },
      },
    },
    'heartbeat',
  );
  writeBoothStatus(
    db,
    'booth-race',
    {
      cloudflareTunnel: {
        running: true,
        remoteSshdStatus: 'Error',
        error: null,
        sshdError: null,
      },
    },
    'heartbeat',
  );

  const row = db.prepare(`SELECT status_json FROM booths WHERE id = ?`).get('booth-race');
  const status = JSON.parse(row.status_json);
  assert.equal(status.lastDiagnostics.score, 9);
  assert.equal(status.cloudflareTunnel.sshdError, '7009');
  assert.equal(status.cloudflareTunnel.lastSshdHeal.sshdMode, 'managed_fallback');
  db.close();
});

test('readLastSshdHealSnapshot bounds heal fields', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-heal-'));
  const healPath = path.join(tmp, 'last-sshd-heal.json');
  fs.writeFileSync(
    healPath,
    JSON.stringify({
      ok: true,
      sshdMode: 'managed_fallback',
      diagnosticError: 'x'.repeat(500),
      scmEventIds: [7009, 7000, 1, 2, 3, 4, 5, 6, 7, 8],
      port22: true,
      updatedAt: '2026-12-08T12:00:00.000Z',
      source: 'Ensure-SshdRunning',
    }),
  );
  const snap = readLastSshdHealSnapshot(healPath);
  assert.equal(snap.ok, true);
  assert.equal(snap.sshdMode, 'managed_fallback');
  assert.equal(snap.diagnosticError.length, 360);
  assert.equal(snap.scmEventIds.length, 8);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('upload queue holds on 401 and does not delete payload', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-queue-'));
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const client = createCentralClient({
      centralUrl: `http://127.0.0.1:${port}`,
      boothId: 'b1',
      boothToken: 'old-token',
      queueDir: tmp,
      maxAttempts: 3,
    });
    const hugeBody = { photos: ['data:image/png;base64,' + 'A'.repeat(60_000)] };
    client.enqueue({ apiPath: '/api/booths/b1/sessions', body: hugeBody });
    assert.equal(client.queuedCount(), 1);
    const payloadFiles = fs.readdirSync(path.join(tmp, 'payloads'));
    assert.equal(payloadFiles.length, 1);

    await client.flushQueue();
    assert.equal(client.queuedCount(), 1, '401 must not drop queue item');
    assert.equal(client.deadLetterCount(), 0);
    assert.equal(fs.readdirSync(path.join(tmp, 'payloads')).length, 1);
    assert.ok(hits >= 1);
    assert.equal(client.queueStats().authHold, true);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upload queue retries 5xx then dead-letters after maxAttempts; 413 quarantines', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-queue2-'));
  let mode = '500';
  const server = http.createServer((req, res) => {
    if (mode === '500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
      return;
    }
    res.writeHead(413, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'too_large' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    let now = Date.now();
    const client = createCentralClient({
      centralUrl: `http://127.0.0.1:${port}`,
      boothId: 'b1',
      boothToken: 'tok',
      queueDir: tmp,
      maxAttempts: 2,
      now: () => now,
    });
    client.enqueue({ apiPath: '/api/booths/b1/media', body: { x: 1 } });
    await client.flushQueue();
    assert.equal(client.queuedCount(), 1);
    const afterFirst = JSON.parse(
      fs.readFileSync(
        fs
          .readdirSync(tmp)
          .filter((f) => f.endsWith('.json'))
          .map((f) => path.join(tmp, f))[0],
        'utf8',
      ),
    );
    assert.equal(afterFirst.attempts, 1);
    // Jump past nextAttemptAt backoff window
    now = Math.max(now + 120_000, Date.parse(afterFirst.nextAttemptAt) + 1_000);
    await client.flushQueue();
    assert.equal(client.queuedCount(), 0);
    assert.equal(client.deadLetterCount(), 1);

    mode = '413';
    client.enqueue({ apiPath: '/api/booths/b1/media', body: { y: 2 } });
    now += 120_000;
    await client.flushQueue();
    assert.equal(client.queuedCount(), 0);
    assert.equal(client.deadLetterCount(), 2);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('owner-scope SSOT helpers enforce isolation', () => {
  const ownerReq = { actor: { role: 'owner', ownerId: 'own-a' } };
  const adminReq = { actor: { role: 'superadmin', ownerId: null } };
  assert.equal(isOwnerActor(ownerReq), true);
  assert.equal(ownerScopeId(ownerReq), 'own-a');
  assert.equal(ownerScopeId(adminReq), null);
  assert.equal(canAccessOwnerResource(ownerReq, 'own-a'), true);
  assert.equal(canAccessOwnerResource(ownerReq, 'own-b'), false);
  assert.equal(canAccessOwnerResource(ownerReq, null, { allowShared: true }), true);
  assert.equal(canAccessOwnerResource(adminReq, 'own-b'), true);
});

test('admin audit log append-only + owner scoped list; migration v9', async () => {
  const db = openDatabase(':memory:');
  const ver = db.pragma('user_version', { simple: true });
  assert.ok(ver >= 9);
  writeAdminAudit(db, {
    actor: { role: 'superadmin', displayName: 'Super Admin' },
    action: 'booth.create',
    resourceType: 'booth',
    resourceId: 'b1',
    details: { name: 'Booth 1' },
  });
  const rows = listAdminAudit(db, { limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'booth.create');

  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore: {
      saveImage() {
        return { key: 'k', size: 1 };
      },
    },
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://booth.example.com',
      webhookSecret: 'whsec',
      adminToken: 'audit-admin-token-with-32-characters!!',
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  try {
    const login = await fetch(`http://127.0.0.1:${port}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'audit-admin-token-with-32-characters!!' }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie?.()?.[0] || '';
    const create = await fetch(`http://127.0.0.1:${port}/api/admin/booths`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer audit-admin-token-with-32-characters!!',
        Cookie: cookie.split(';')[0],
      },
      body: JSON.stringify({ id: 'audit-booth', name: 'Audit Booth' }),
    });
    assert.equal(create.status, 201);
    const audit = await fetch(`http://127.0.0.1:${port}/api/admin/audit-log?limit=5`, {
      headers: {
        Authorization: 'Bearer audit-admin-token-with-32-characters!!',
        Cookie: cookie.split(';')[0],
      },
    });
    assert.equal(audit.status, 200);
    const body = await audit.json();
    assert.ok(body.entries.some((e) => e.action === 'booth.create' && e.resourceId === 'audit-booth'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('offline OpenSSH vendor ships a real Win64 zip (not README-only)', () => {
  const zipPath = path.resolve('vendor/OpenSSH/OpenSSH-Win64.zip');
  assert.ok(fs.existsSync(zipPath), 'vendor/OpenSSH/OpenSSH-Win64.zip must exist');
  const st = fs.statSync(zipPath);
  assert.ok(st.size > 1_000_000, 'OpenSSH zip should be a real package');
  const policy = fs.readFileSync('scripts/lib/openssh-policy.ps1');
  assert.equal(policy[0], 0xef);
  assert.equal(policy[1], 0xbb);
  assert.equal(policy[2], 0xbf);
  const tunnel = fs.readFileSync('scripts/remote-ssh-tunnel.ps1', 'utf8');
  assert.match(tunnel, /openssh-heal\.ps1 \(SSOT\)/);
  assert.match(tunnel, /Read-LastSshdHealReport/);
  assert.match(fs.readFileSync('scripts/windows-bootstrap.ps1', 'utf8'), /Get-OpenSshProvisionOutcome/);
  assert.doesNotMatch(
    fs.readFileSync('scripts/remote-ssh-tunnel.ps1', 'utf8'),
    /Get-WinEvent -LogName "OpenSSH\/Operational"/,
  );
});
