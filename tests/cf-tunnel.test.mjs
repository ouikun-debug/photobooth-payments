import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCfTunnelManager,
  detectLocalSshUser,
  extractTryCloudflareUrl,
  findCloudflaredBinary,
  parseCloudflaredIngressYaml,
  parseRemoteTarget,
  readStandaloneRemoteSshState,
  sanitizeSshUser,
} from '../src/bridge/cf-tunnel.mjs';
import { openDatabase } from '../src/server/db.mjs';
import { sanitizeSshPublicKeys } from '../src/server/defaults.mjs';
import { createMediaStore } from '../src/server/storage.mjs';
import { createApp } from '../src/server/app.mjs';

function createFakeChild(pid = 4242) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  return child;
}

test('Cloudflare Tunnel helpers parse ingress YAML, trycloudflare URLs, and loopback-only remote targets', () => {
  const ingress = parseCloudflaredIngressYaml(`
tunnel: 12345
ingress:
  - hostname: booth-lobfon.example.com
    service: http://127.0.0.1:8181
  - hostname: ssh-lobfon.example.com
    service: ssh://localhost:22
  - service: http_status:404
`);
  assert.equal(ingress.webUrl, 'https://booth-lobfon.example.com');
  assert.equal(ingress.remoteHost, 'ssh-lobfon.example.com');
  assert.equal(ingress.remoteProtocol, 'ssh');

  assert.equal(
    extractTryCloudflareUrl('INF |  https://sunny-moon-1234.trycloudflare.com  |'),
    'https://sunny-moon-1234.trycloudflare.com',
  );
  assert.equal(extractTryCloudflareUrl('no url here'), null);

  assert.deepEqual(parseRemoteTarget('ssh://127.0.0.1:22'), {
    mode: 'explicit',
    protocol: 'ssh',
    url: 'tcp://127.0.0.1:22',
  });
  assert.deepEqual(parseRemoteTarget('rdp://localhost:3389'), {
    mode: 'explicit',
    protocol: 'rdp',
    url: 'rdp://localhost:3389',
  });
  // Non-loopback remote targets are rejected cleanly
  assert.equal(parseRemoteTarget('ssh://10.0.0.5:22').mode, 'off');
  assert.equal(parseRemoteTarget('off').mode, 'off');
});

test('createCfTunnelManager handles missing binary, Windows Service mode, and Quick Tunnel Web + SSH auto-run', async () => {
  // 1. Not installed -> clean no-op
  const noneMgr = createCfTunnelManager({
    findBinaryImpl: async () => null,
  });
  const s0 = await noneMgr.start();
  assert.equal(s0.installed, false);
  assert.equal(s0.running, false);
  assert.equal(s0.mode, 'not_installed');

  // 2. Windows Service already running -> reports service mode without spawning duplicates
  const svcSpawns = [];
  const svcMgr = createCfTunnelManager({
    platform: 'win32',
    configuredPublicUrl: 'https://lobfon.shop.example',
    configuredRemoteHost: 'ssh-lobfon.shop.example',
    findBinaryImpl: async () => 'C:\\Program Files\\cloudflared\\cloudflared.exe',
    detectServiceImpl: async () => ({ exists: true, status: 'Running' }),
    spawnImpl: (...args) => {
      svcSpawns.push(args);
      return createFakeChild();
    },
  });
  const sSvc = await svcMgr.start();
  assert.equal(sSvc.installed, true);
  assert.equal(sSvc.running, true);
  assert.equal(sSvc.mode, 'service');
  assert.equal(sSvc.publicUrl, 'https://lobfon.shop.example');
  assert.equal(sSvc.remoteUrl, 'https://ssh-lobfon.shop.example');
  assert.equal(sSvc.remoteProtocol, 'ssh');
  assert.equal(svcSpawns.length, 0);
  assert.ok(svcMgr.getAllowedHostnames().has('lobfon.shop.example'));
  svcMgr.stop();

  // 3. Zero-config Quick Tunnel (Web + auto-detected SSH port 22)
  const spawned = [];
  const children = [];
  const stateUpdates = [];
  const quickMgr = createCfTunnelManager({
    localPort: 8181,
    platform: 'win32',
    configuredRemoteTarget: 'auto',
    findBinaryImpl: async () => 'C:\\Program Files\\cloudflared\\cloudflared.exe',
    detectServiceImpl: async () => ({ exists: false, status: null }),
    probePortImpl: async (port) => port === 22,
    onStateChange: (st) => stateUpdates.push(st),
    spawnImpl: (bin, args) => {
      spawned.push({ bin, args });
      const ch = createFakeChild();
      children.push(ch);
      return ch;
    },
  });

  await quickMgr.start();
  assert.equal(spawned.length, 2, 'must spawn both web quick tunnel and SSH quick tunnel');
  assert.deepEqual(spawned[0].args, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8181']);
  assert.deepEqual(spawned[1].args, ['tunnel', '--no-autoupdate', '--url', 'tcp://127.0.0.1:22']);

  // Simulate cloudflared stderr emitting live trycloudflare.com URLs
  children[0].stderr.emit('data', Buffer.from('INF |  https://kiosk-live-77.trycloudflare.com  |\n'));
  children[1].stderr.emit('data', Buffer.from('INF |  https://ssh-live-88.trycloudflare.com  |\n'));

  const live = quickMgr.getPublicStatus();
  assert.equal(live.running, true);
  assert.equal(live.mode, 'quick');
  assert.equal(live.publicUrl, 'https://kiosk-live-77.trycloudflare.com');
  assert.equal(live.remoteUrl, 'https://ssh-live-88.trycloudflare.com');
  assert.equal(live.remoteProtocol, 'ssh');
  assert.ok(quickMgr.getAllowedHostnames().has('kiosk-live-77.trycloudflare.com'));
  assert.ok(stateUpdates.length >= 2);

  quickMgr.stop();
  assert.equal(children[0].killed, true);
  assert.equal(children[1].killed, true);
});

test('Central heartbeat sanitizes cloudflareTunnel URLs (HTTPS-only) and exposes them to Admin Dashboard', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-cf-hb-'));
  const adminToken = 'cf-tunnel-test-admin-secret-token-32chars-xyz';
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_cf_test',
      adminToken,
      enableRateLimit: false,
      secureCookie: false,
      releasesDir: path.join(tmpDir, 'releases'),
      backupsDir: path.join(tmpDir, 'backups'),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    app.closeRateLimiters();
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };

  const created = await (
    await fetch(`${baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-cf-1', name: 'LobFon' }),
    })
  ).json();

  // Send heartbeat with valid HTTPS web/remote URLs
  const hb1 = await fetch(`${baseUrl}/api/booths/booth-cf-1/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cameraReady: true,
      printerReady: true,
      bridgeVersion: '1.2.9',
      cloudflareTunnel: {
        installed: true,
        running: true,
        mode: 'quick',
        publicUrl: 'https://lobfon-view.trycloudflare.com',
        remoteUrl: 'https://lobfon-ssh.trycloudflare.com',
        remoteProtocol: 'ssh',
      },
    }),
  });
  assert.equal(hb1.status, 200);

  const booths1 = await (await fetch(`${baseUrl}/api/admin/booths`, { headers: adminHeaders })).json();
  const b1 = booths1.find((x) => x.id === 'booth-cf-1');
  assert.equal(b1.hardwareStatus.cloudflareTunnel.running, true);
  assert.equal(b1.hardwareStatus.cloudflareTunnel.mode, 'quick');
  assert.equal(b1.hardwareStatus.cloudflareTunnel.publicUrl, 'https://lobfon-view.trycloudflare.com');
  assert.equal(b1.hardwareStatus.cloudflareTunnel.remoteUrl, 'https://lobfon-ssh.trycloudflare.com');
  assert.equal(b1.hardwareStatus.cloudflareTunnel.remoteProtocol, 'ssh');

  // Verify non-HTTPS / javascript: XSS URLs are stripped to null by Central sanitizer
  await fetch(`${baseUrl}/api/booths/booth-cf-1/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cameraReady: true,
      printerReady: true,
      bridgeVersion: '1.2.9',
      cloudflareTunnel: {
        installed: true,
        running: true,
        mode: 'quick',
        publicUrl: 'javascript:alert(1)',
        remoteUrl: 'http://insecure.local',
        remoteProtocol: 'evil',
      },
    }),
  });
  const booths2 = await (await fetch(`${baseUrl}/api/admin/booths`, { headers: adminHeaders })).json();
  const b2 = booths2.find((x) => x.id === 'booth-cf-1');
  assert.equal(b2.hardwareStatus.cloudflareTunnel.publicUrl, null);
  assert.equal(b2.hardwareStatus.cloudflareTunnel.remoteUrl, null);
  assert.equal(b2.hardwareStatus.cloudflareTunnel.remoteProtocol, null);
});

test('Standalone 24/7 Remote SSH watchdog state handoff avoids duplicate SSH tunnels and tracks Bridge-only PIDs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-standalone-ssh-'));
  const statePath = path.join(tmpDir, 'remote-ssh-state.json');
  const bridgePidsPath = path.join(tmpDir, 'bridge-tunnel-pids.json');

  try {
    // 1. Live standalone watchdog state is parsed & validated
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        watchdogPid: 9101,
        cloudflaredPid: 9102,
        mode: 'quick',
        remoteUrl: 'https://ssh-booth-24x7.trycloudflare.com',
        hostname: 'ssh-booth-24x7.trycloudflare.com',
        remoteProtocol: 'ssh',
        running: true,
        sshdStatus: 'Running',
        updatedAt: '2026-12-08T01:00:00.000Z',
      }),
      'utf8',
    );
    const liveState = readStandaloneRemoteSshState(statePath, {
      isPidAliveImpl: (pid) => pid === 9101 || pid === 9102,
    });
    assert.equal(liveState.alive, true);
    assert.equal(liveState.running, true);
    assert.equal(liveState.mode, 'quick');
    assert.equal(liveState.remoteUrl, 'https://ssh-booth-24x7.trycloudflare.com');
    assert.equal(liveState.watchdogPid, 9101);
    assert.equal(liveState.cloudflaredPid, 9102);

    // 2. Dead PID -> treated as not alive (remoteUrl nulled)
    const deadState = readStandaloneRemoteSshState(statePath, {
      isPidAliveImpl: () => false,
    });
    assert.equal(deadState.alive, false);
    assert.equal(deadState.remoteUrl, null);

    // 3. Non-HTTPS / XSS remoteUrl is stripped safely (falls back to hostname if safe, or null if malicious)
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        watchdogPid: 9101,
        mode: 'quick',
        remoteUrl: 'javascript:alert(1)',
        hostname: 'bad host/xss',
        running: true,
      }),
      'utf8',
    );
    const badState = readStandaloneRemoteSshState(statePath, {
      isPidAliveImpl: (pid) => pid === 9101,
    });
    assert.equal(badState.alive, true);
    assert.equal(badState.remoteUrl, null);

    // Restore valid standalone SSH state before starting Bridge cfTunnel manager
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        watchdogPid: 9101,
        cloudflaredPid: 9102,
        mode: 'quick',
        remoteUrl: 'https://ssh-booth-24x7.trycloudflare.com',
        hostname: 'ssh-booth-24x7.trycloudflare.com',
        remoteProtocol: 'ssh',
        running: true,
        sshdStatus: 'Running',
        updatedAt: '2026-12-08T01:05:00.000Z',
      }),
      'utf8',
    );

    const spawned = [];
    const children = [];
    const mgr = createCfTunnelManager({
      localPort: 8181,
      dataDir: tmpDir,
      platform: 'win32',
      configuredRemoteTarget: 'auto',
      isPidAliveImpl: (pid) => pid === 9101 || pid === 9102,
      findBinaryImpl: async () => 'C:\\Program Files\\cloudflared\\cloudflared.exe',
      detectServiceImpl: async () => ({ exists: false, status: null }),
      probePortImpl: async () => true,
      spawnImpl: (bin, args) => {
        spawned.push({ bin, args });
        const ch = createFakeChild(7700 + spawned.length);
        children.push(ch);
        return ch;
      },
    });

    await mgr.start();
    // MUST spawn ONLY 1 cloudflared (Web Kiosk :8181), NEVER a duplicate SSH tunnel!
    assert.equal(
      spawned.length,
      1,
      'must NOT spawn duplicate SSH cloudflared when standalone watchdog is alive',
    );
    assert.deepEqual(spawned[0].args, ['tunnel', '--no-autoupdate', '--url', 'http://127.0.0.1:8181']);

    // Bridge-owned tunnel PID is recorded (and never includes standalone SSH PIDs 9101/9102)
    assert.ok(fs.existsSync(bridgePidsPath), 'must write bridge-tunnel-pids.json');
    const rec = JSON.parse(fs.readFileSync(bridgePidsPath, 'utf8'));
    assert.deepEqual(rec.pids, [7701]);

    // Status merges live standalone SSH URL + picks up rotated Quick Tunnel URL dynamically
    children[0].stderr.emit('data', Buffer.from('INF |  https://kiosk-8181-only.trycloudflare.com  |\n'));
    const st1 = mgr.getPublicStatus();
    assert.equal(st1.publicUrl, 'https://kiosk-8181-only.trycloudflare.com');
    assert.equal(st1.remoteUrl, 'https://ssh-booth-24x7.trycloudflare.com');
    assert.equal(st1.remoteProtocol, 'ssh');
    assert.equal(st1.remoteStandalone, true);
    assert.equal(st1.remoteMode, 'quick');

    // Simulate standalone watchdog rotating Quick Tunnel URL while Bridge stays up
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        watchdogPid: 9101,
        cloudflaredPid: 9102,
        mode: 'quick',
        remoteUrl: 'https://ssh-rotated-99.trycloudflare.com',
        hostname: 'ssh-rotated-99.trycloudflare.com',
        remoteProtocol: 'ssh',
        running: true,
        updatedAt: '2026-12-08T01:10:00.000Z',
      }),
      'utf8',
    );
    const st2 = mgr.getPublicStatus();
    assert.equal(st2.remoteUrl, 'https://ssh-rotated-99.trycloudflare.com');

    // Stopping Bridge kills ONLY Bridge's web tunnel and clears bridge-tunnel-pids.json
    mgr.stop();
    assert.equal(children[0].killed, true);
    assert.equal(fs.existsSync(bridgePidsPath), false, 'bridge-tunnel-pids.json must be cleared on stop');
    assert.ok(fs.existsSync(statePath), 'standalone remote-ssh-state.json must remain untouched');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/booths/:boothId/remote-access updates live SSH status without touching last_seen_at and survives Bridge heartbeats', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-remote-ssh-api-'));
  const adminToken = 'remote-ssh-api-test-admin-secret-token-32chars';
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_remote_ssh_test',
      adminToken,
      enableRateLimit: false,
      secureCookie: false,
      releasesDir: path.join(tmpDir, 'releases'),
      backupsDir: path.join(tmpDir, 'backups'),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    app.closeRateLimiters();
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
  const boothA = await (
    await fetch(`${baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-ssh-a', name: 'Booth A' }),
    })
  ).json();
  const boothB = await (
    await fetch(`${baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-ssh-b', name: 'Booth B' }),
    })
  ).json();

  // 1. Auth & cross-booth isolation guards (401)
  const unauth = await fetch(`${baseUrl}/api/booths/booth-ssh-a/remote-access`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ running: true, mode: 'quick', hostname: 'evil.trycloudflare.com' }),
  });
  assert.equal(unauth.status, 401);

  const wrongBooth = await fetch(`${baseUrl}/api/booths/booth-ssh-a/remote-access`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothB.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ running: true, mode: 'quick', hostname: 'cross.trycloudflare.com' }),
  });
  assert.equal(wrongBooth.status, 401);

  // 2. Valid standalone SSH report while Bridge has NEVER sent a heartbeat (booth is Offline)
  const r1 = await fetch(`${baseUrl}/api/booths/booth-ssh-a/remote-access`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothA.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      running: true,
      mode: 'quick',
      remoteUrl: 'https://offline-booth-ssh.trycloudflare.com',
      hostname: 'offline-booth-ssh.trycloudflare.com',
      sshdStatus: 'Running',
    }),
  });
  assert.equal(r1.status, 200);
  const r1Body = await r1.json();
  assert.equal(r1Body.ok, true);
  assert.equal(r1Body.cloudflareTunnel.remoteUrl, 'https://offline-booth-ssh.trycloudflare.com');
  assert.equal(r1Body.cloudflareTunnel.remoteStandalone, true);

  // Verify booths.last_seen_at is STILL null (booth remains Offline on Admin Dashboard!)
  const rawRow = db.prepare(`SELECT last_seen_at FROM booths WHERE id = ?`).get('booth-ssh-a');
  assert.equal(rawRow.last_seen_at, null, '/remote-access must NEVER touch booths.last_seen_at');

  const adminBooths1 = await (await fetch(`${baseUrl}/api/admin/booths`, { headers: adminHeaders })).json();
  const a1 = adminBooths1.find((x) => x.id === 'booth-ssh-a');
  assert.equal(a1.last_seen_at, null);
  assert.equal(a1.hardwareStatus.cloudflareTunnel.remoteUrl, 'https://offline-booth-ssh.trycloudflare.com');
  assert.equal(a1.hardwareStatus.cloudflareTunnel.remoteStandalone, true);
  assert.equal(a1.hardwareStatus.cloudflareTunnel.remoteMode, 'quick');
  assert.equal(a1.hardwareStatus.cloudflareTunnel.remoteSshdStatus, 'Running');

  // 3. Subsequent Bridge heartbeat WITHOUT remoteUrl MUST preserve standalone SSH tunnel info
  const hb = await fetch(`${baseUrl}/api/booths/booth-ssh-a/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothA.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cameraReady: true,
      printerReady: true,
      bridgeVersion: '1.2.14',
      cloudflareTunnel: {
        installed: true,
        running: true,
        mode: 'quick',
        publicUrl: 'https://kiosk-web-a.trycloudflare.com',
        remoteUrl: null,
        remoteProtocol: null,
      },
    }),
  });
  assert.equal(hb.status, 200);

  const adminBooths2 = await (await fetch(`${baseUrl}/api/admin/booths`, { headers: adminHeaders })).json();
  const a2 = adminBooths2.find((x) => x.id === 'booth-ssh-a');
  assert.ok(a2.last_seen_at, 'heartbeat should update last_seen_at');
  assert.equal(a2.hardwareStatus.cloudflareTunnel.publicUrl, 'https://kiosk-web-a.trycloudflare.com');
  assert.equal(
    a2.hardwareStatus.cloudflareTunnel.remoteUrl,
    'https://offline-booth-ssh.trycloudflare.com',
    'Bridge heartbeat without remoteUrl must preserve active standalone SSH hostname',
  );
  assert.equal(a2.hardwareStatus.cloudflareTunnel.remoteStandalone, true);

  // 4. Mode A Named Tunnel with hostname-only + XSS rejection check
  const r2 = await fetch(`${baseUrl}/api/booths/booth-ssh-a/remote-access`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothA.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      running: true,
      mode: 'named',
      remoteUrl: 'javascript:alert(1)',
      hostname: 'ssh-booth01.betweensunandmoon.coffee',
      sshdStatus: 'Running',
    }),
  });
  assert.equal(r2.status, 200);
  const r2Body = await r2.json();
  assert.equal(r2Body.cloudflareTunnel.remoteUrl, 'https://ssh-booth01.betweensunandmoon.coffee');
  assert.equal(r2Body.cloudflareTunnel.remoteMode, 'named');
});

test('findCloudflaredBinary discovers portable <cwd>/bin/cloudflared.exe on Windows before system paths', async () => {
  const checked = [];
  const expectedLocal = path.win32.join(process.cwd(), 'bin', 'cloudflared.exe');
  const found = await findCloudflaredBinary({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    existsSync: (p) => {
      checked.push(p);
      return p === expectedLocal;
    },
    execFileImpl: async () => {
      throw new Error('not on PATH');
    },
  });
  assert.equal(found, expectedLocal);
  assert.equal(checked[0], expectedLocal);
});

test('SSH username detection, sanitization, standalone state propagation, and /remote-access persistence reject shell injection and SYSTEM accounts', async (t) => {
  // 1. Sanitization & local user detection
  assert.equal(sanitizeSshUser('DESKTOP-123\\BoothAdmin'), 'BoothAdmin');
  assert.equal(sanitizeSshUser('Photo Booth'), 'Photo Booth');
  assert.equal(sanitizeSshUser('SYSTEM'), null);
  assert.equal(sanitizeSshUser('DESKTOP-123$'), null);
  assert.equal(sanitizeSshUser('admin;rm -rf /'), null);
  assert.equal(sanitizeSshUser('admin$(whoami)'), null);
  assert.equal(
    detectLocalSshUser({
      env: { CF_SSH_USER: 'booth_ops', USERNAME: 'IgnoredUser' },
      userInfoImpl: () => ({ username: 'SYSTEM' }),
    }),
    'booth_ops',
  );
  assert.equal(
    detectLocalSshUser({
      env: { USERNAME: 'KioskPC' },
      userInfoImpl: () => ({ username: 'SYSTEM' }),
    }),
    'KioskPC',
  );

  // 2. Standalone state JSON passes sshUser through readStandaloneRemoteSshState
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-sshuser-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const statePath = path.join(tmpDir, 'remote-ssh-state.json');
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      watchdogPid: process.pid,
      cloudflaredPid: process.pid,
      mode: 'quick',
      remoteUrl: 'https://ssh-user-demo.trycloudflare.com',
      hostname: 'ssh-user-demo.trycloudflare.com',
      running: true,
      sshdStatus: 'Running',
      sshUser: 'COLUMBOO-PC\\BoothUser',
      updatedAt: new Date().toISOString(),
    }),
  );
  const st = readStandaloneRemoteSshState(statePath, { isPidAliveImpl: () => true });
  assert.equal(st.sshUser, 'BoothUser');

  // 3. Central /remote-access persists sanitized remoteSshUser, rejects injection, and preserves across Bridge heartbeat
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const adminToken = 'ssh-user-admin-token-0123456789-abcdef';
  const app = createApp({
    db,
    mediaStore,
    config: {
      adminToken,
      publicBaseUrl: 'https://booth.example.com',
      nodeEnv: 'test',
    },
  });
  const server = app.listen(0);
  t.after(() => {
    server.close();
    db.close();
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
  const booth = await (
    await fetch(`${baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-ssh-user', name: 'Booth SSH User' }),
    })
  ).json();

  // Valid Windows user reported by PhotoBooth-RemoteSSH
  const r1 = await fetch(`${baseUrl}/api/booths/booth-ssh-user/remote-access`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${booth.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      running: true,
      mode: 'quick',
      hostname: 'ssh-user-demo.trycloudflare.com',
      sshdStatus: 'Running',
      sshUser: 'WINPC\\BoothAdmin',
    }),
  });
  assert.equal(r1.status, 200);
  const r1Json = await r1.json();
  assert.equal(r1Json.cloudflareTunnel.remoteSshUser, 'BoothAdmin');

  // Shell injection attempt in sshUser is stripped/ignored (preserves prior valid user)
  const r2 = await fetch(`${baseUrl}/api/booths/booth-ssh-user/remote-access`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${booth.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      running: true,
      mode: 'quick',
      hostname: 'ssh-user-demo.trycloudflare.com',
      sshdStatus: 'Running',
      sshUser: 'evil`id`',
    }),
  });
  assert.equal(r2.status, 200);
  const r2Json = await r2.json();
  assert.equal(r2Json.cloudflareTunnel.remoteSshUser, 'BoothAdmin');

  // Subsequent Bridge heartbeat without remoteSshUser preserves it cleanly
  const hb = await fetch(`${baseUrl}/api/booths/booth-ssh-user/heartbeat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${booth.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      cameraReady: true,
      printerReady: true,
      bridgeVersion: '1.2.17',
      cloudflareTunnel: {
        installed: true,
        running: true,
        mode: 'quick',
        publicUrl: 'https://web-user-demo.trycloudflare.com',
        remoteUrl: null,
        remoteProtocol: null,
      },
    }),
  });
  assert.equal(hb.status, 200);
  const booths = await (await fetch(`${baseUrl}/api/admin/booths`, { headers: adminHeaders })).json();
  const row = booths.find((x) => x.id === 'booth-ssh-user');
  assert.equal(row.hardwareStatus.cloudflareTunnel.remoteSshUser, 'BoothAdmin');
  assert.equal(row.hardwareStatus.cloudflareTunnel.remoteUrl, 'https://ssh-user-demo.trycloudflare.com');
});

test('SUPPORT_SSH_PUBLIC_KEYS sanitization rejects private keys/injection, propagates via /config and /remote-access, clears recovered sshd errors, and quotes spaces in Admin SSH command', async (t) => {
  const macPubKey =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFvNylQilH/3UVukg1anuA3v0ZSJRbjCZNSwMph01Hn8 mac-to-photobooth-192.168.10.80';
  const secondPubKey =
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockSecondValidSupportKeyForPhotoboothFleet001 tech@ops';

  // 1. Unit tests for sanitizeSshPublicKeys: PUBLIC keys ONLY
  const sanitized = sanitizeSshPublicKeys([
    macPubKey,
    `  ${macPubKey}  `, // duplicate
    '# comment line',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'PRIVATE KEY should never be allowed',
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFvNylQilH/3UVukg1anuA3v0ZSJRbjCZNSwMph01Hn8 `id`',
    'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFvNylQilH/3UVukg1anuA3v0ZSJRbjCZNSwMph01Hn8; rm -rf /',
    'not-an-ssh-key-at-all',
    `${secondPubKey}\n${macPubKey}`,
  ]);
  assert.deepEqual(sanitized, [macPubKey, secondPubKey]);

  // 2. Central Server /config & /remote-access propagation + error recovery clearing
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-support-ssh-keys-'));
  const adminToken = 'support-ssh-keys-admin-secret-token-32chars';
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_support_ssh_keys_test',
      adminToken,
      enableRateLimit: false,
      secureCookie: false,
      releasesDir: path.join(tmpDir, 'releases'),
      backupsDir: path.join(tmpDir, 'backups'),
      supportSshPublicKeys: `${macPubKey};-----BEGIN OPENSSH PRIVATE KEY-----`,
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    app.closeRateLimiters();
    await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adminHeaders = { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' };
  const booth = await (
    await fetch(`${baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-key-sync', name: 'Booth Key Sync' }),
    })
  ).json();

  // /remote-access returns sanitized supportSshPublicKeys WITHOUT touching last_seen_at
  const rErr = await fetch(`${baseUrl}/api/booths/booth-key-sync/remote-access`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${booth.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      running: true,
      mode: 'quick',
      hostname: 'ssh-key-sync.trycloudflare.com',
      sshdStatus: 'Error',
      sshUser: 'LHOB PHON',
      error: 'sshd: Service cannot be started',
    }),
  });
  assert.equal(rErr.status, 200);
  const rErrJson = await rErr.json();
  assert.deepEqual(rErrJson.supportSshPublicKeys, [macPubKey]);
  assert.equal(rErrJson.cloudflareTunnel.error, 'sshd: Service cannot be started');
  assert.equal(rErrJson.cloudflareTunnel.remoteSshUser, 'LHOB PHON');

  const rowBeforeConfig = db.prepare(`SELECT last_seen_at FROM booths WHERE id = ?`).get('booth-key-sync');
  assert.equal(rowBeforeConfig.last_seen_at, null, '/remote-access must NOT touch last_seen_at');

  // Once sshd recovers and reports error: null, stale sshd error clears immediately
  const rOk = await fetch(`${baseUrl}/api/booths/booth-key-sync/remote-access`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${booth.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      running: true,
      mode: 'quick',
      hostname: 'ssh-key-sync.trycloudflare.com',
      sshdStatus: 'Running',
      sshUser: 'LHOB PHON',
      error: null,
    }),
  });
  assert.equal(rOk.status, 200);
  const rOkJson = await rOk.json();
  assert.equal(rOkJson.cloudflareTunnel.remoteSshdStatus, 'Running');
  assert.equal(rOkJson.cloudflareTunnel.error, null);

  // /config returns supportSshPublicKeys (merged & sanitized)
  const cfgRes = await fetch(`${baseUrl}/api/booths/booth-key-sync/config`, {
    headers: { Authorization: `Bearer ${booth.deviceToken}` },
  });
  assert.equal(cfgRes.status, 200);
  const cfgJson = await cfgRes.json();
  assert.deepEqual(cfgJson.supportSshPublicKeys, [macPubKey]);
  assert.deepEqual(cfgJson.config.remoteSupport.sshPublicKeys, [macPubKey]);

  // 3. Standalone state reader also supports windowsUsername fallback
  const statePath = path.join(tmpDir, 'remote-ssh-state.json');
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      watchdogPid: process.pid,
      cloudflaredPid: process.pid,
      mode: 'quick',
      remoteUrl: 'https://ssh-winuser.trycloudflare.com',
      hostname: 'ssh-winuser.trycloudflare.com',
      remoteProtocol: 'ssh',
      running: true,
      windowsUsername: 'LHOB PHON',
      updatedAt: new Date().toISOString(),
    }),
    'utf8',
  );
  const parsedState = readStandaloneRemoteSshState(statePath, { isPidAlive: () => true });
  assert.equal(parsedState.sshUser, 'LHOB PHON');

  // 4. Admin CfTunnelBadge uses cloudflared access ssh and properly quotes spaces (-l "LHOB PHON")
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const badgeSrc = fs.readFileSync(path.join(repoRoot, 'web/admin/src/components/CfTunnelBadge.tsx'), 'utf8');
  assert.match(badgeSrc, /cloudflared access \$\{proxySubcmd\} --hostname \$\{host\}/);
  assert.match(badgeSrc, /const proxySubcmd = cf\.remoteProtocol === 'tcp' \? 'tcp' : 'ssh'/);
  assert.match(badgeSrc, /safeUser\.includes\(' '\)\s*\?\s*`-l "\$\{safeUser\}" \$\{host\}`/);
  assert.match(badgeSrc, /\{remoteCmd\.command\}/);
});
