import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createCfTunnelManager,
  extractTryCloudflareUrl,
  parseCloudflaredIngressYaml,
  parseRemoteTarget,
} from '../src/bridge/cf-tunnel.mjs';
import { openDatabase } from '../src/server/db.mjs';
import { createMediaStore } from '../src/server/storage.mjs';
import { createApp } from '../src/server/app.mjs';

function createFakeChild() {
  const child = new EventEmitter();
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
