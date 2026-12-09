import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDatabase } from '../src/server/db.mjs';
import { createMediaStore } from '../src/server/storage.mjs';
import { createAlertEngine } from '../src/server/alerts.mjs';
import { createApp } from '../src/server/app.mjs';
import { sha256 } from '../src/server/auth.mjs';
import {
  ALLOWED_CONFLICT_PROCESSES,
  ALLOWED_REMOTE_COMMANDS,
  backupStartupEntries,
  createRemoteCommandRunner,
  filterWhitelistedConflictProcesses,
  parseStructuredCommandResult,
} from '../src/bridge/remote-commands.mjs';

const ADMIN_TOKEN = 'remote-remediation-admin-token-0123456789abc';

async function startServer(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test('filterWhitelistedConflictProcesses allows ONLY known camera conflict apps and rejects all unrelated processes', () => {
  assert.deepEqual(
    [...ALLOWED_CONFLICT_PROCESSES],
    [
      'LumaBooth',
      'dslrBooth',
      'EOSUtility',
      'EOSUtility2',
      'EOSUtility3',
      'CaptureOne',
      'Lightroom',
      'ms-teams',
      'Teams',
    ],
  );

  const { allowed, rejected } = filterWhitelistedConflictProcesses([
    { processName: 'LumaBooth', pid: 1736 },
    { processName: 'dslrBooth.exe', pid: 2201 },
    { processName: 'EOSUtility3', pid: 3100 },
    { processName: 'ms-teams', pid: 4004 },
    { processName: 'explorer', pid: 500 },
    { processName: 'sshd', pid: 600 },
    { processName: 'cloudflared', pid: 700 },
    { processName: 'node', pid: 800 },
    { processName: 'CameraControl', pid: 900 },
    { processName: 'svchost.exe', pid: 1000 },
  ]);

  assert.deepEqual(
    allowed.map((p) => `${p.processName}:${p.pid}`),
    ['LumaBooth:1736', 'dslrBooth:2201', 'EOSUtility3:3100', 'ms-teams:4004'],
  );
  assert.deepEqual(
    rejected.map((p) => p.processName),
    ['explorer', 'sshd', 'cloudflared', 'node', 'CameraControl', 'svchost.exe'],
  );
  assert.ok(rejected.every((p) => p.reason === 'not_in_allowlist'));
});

test('backupStartupEntries writes reversible startup-backup.json and preserves prior entries idempotently', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-startup-backup-'));
  const backupPath = path.join(tmpDir, 'data', 'bridge', 'startup-backup.json');
  try {
    const first = backupStartupEntries(
      backupPath,
      [
        {
          hive: 'HKCU',
          keyPath: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
          valueName: 'LumaBooth',
          valueData: '"C:\\Program Files\\LumaBooth\\LumaBooth.exe"',
          appName: 'LumaBooth',
        },
      ],
      '2026-12-08T10:00:00.000Z',
    );
    assert.equal(fs.existsSync(backupPath), true);
    assert.equal(first.entries.length, 1);

    const second = backupStartupEntries(
      backupPath,
      [
        {
          hive: 'HKLM',
          keyPath: 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
          valueName: 'EOSUtility',
          valueData: '"C:\\Program Files (x86)\\Canon\\EOS Utility\\EOSUtility.exe"',
          appName: 'EOSUtility',
        },
      ],
      '2026-12-08T10:05:00.000Z',
    );
    assert.equal(second.entries.length, 2);

    const rawBuf = fs.readFileSync(backupPath);
    assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false);
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    assert.equal(parsed.entries.length, 2);
    assert.equal(parsed.entries[0].valueName, 'LumaBooth');
    assert.equal(parsed.entries[1].valueName, 'EOSUtility');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createRemoteCommandRunner rejects non-whitelisted commands, uses detached:false, and reports structured results', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-remote-runner-'));
  fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'scripts', 'windows-bootstrap.ps1'), '# mock', 'utf8');

  const spawns = [];
  const reports = [];
  const mockSpawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    spawns.push({ cmd, args, opts, child });
    queueMicrotask(() => {
      child.stdout.emit(
        'data',
        'log line\n__PB_CMD_RESULT__:{"ok":true,"summary":"ปิด LumaBooth (PID 1736) สำเร็จ","details":{"closedProcesses":["LumaBooth (PID 1736)"]}}\n',
      );
      child.emit('exit', 0, null);
    });
    return child;
  };

  try {
    const runner = createRemoteCommandRunner({
      repoRoot: tmpDir,
      platform: 'win32',
      spawnImpl: mockSpawn,
      onReport: async (r) => reports.push(r),
    });

    // Arbitrary/non-whitelisted commands MUST be rejected before ever spawning
    for (const bad of ['exec_shell', 'powershell', 'cmd /c whoami', 'rm -rf /', '']) {
      const res = await runner.execute({ id: `bad-${bad}`, command: bad });
      assert.equal(res.ok, false);
      assert.equal(res.error, 'invalid_remote_command');
    }
    assert.equal(spawns.length, 0);

    // Valid whitelisted command executes with detached:false + -Action CleanupConflicts -NonInteractive -AutoApprove
    const okRes = await runner.execute({ id: 'cmd-1', command: 'close_camera_conflicts' });
    assert.equal(okRes.ok, true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].opts.detached, false, 'Must keep detached:false for Windows PS 5.1 reliability');
    assert.equal(spawns[0].opts.windowsHide, true);
    assert.ok(spawns[0].args.includes('CleanupConflicts'));
    assert.ok(spawns[0].args.includes('-AutoApprove'));
    assert.equal(reports.length, 2);
    assert.equal(reports[0].status, 'running');
    assert.equal(reports[1].status, 'succeeded');
    assert.equal(reports[1].summary, 'ปิด LumaBooth (PID 1736) สำเร็จ');

    // Duplicate command ID is safely skipped
    const dupRes = await runner.execute({ id: 'cmd-1', command: 'close_camera_conflicts' });
    assert.equal(dupRes.skipped, true);
    assert.equal(spawns.length, 1);

    // repair_ssh maps strictly to -Action RepairSsh
    const sshRes = await runner.execute({ id: 'cmd-2', command: 'repair_ssh' });
    assert.equal(sshRes.ok, true);
    assert.ok(spawns[1].args.includes('RepairSsh'));

    // restart_kiosk maps strictly to -Action RestartKiosk and reports succeeded with preservedRemoteSsh
    const restartRes = await runner.execute({ id: 'cmd-3', command: 'restart_kiosk' });
    assert.equal(restartRes.ok, true);
    assert.ok(spawns[2].args.includes('RestartKiosk'));
    assert.ok(
      reports.some(
        (r) => r.id === 'cmd-3' && r.status === 'succeeded' && r.details?.preservedRemoteSsh === true,
      ),
    );

    assert.deepEqual(
      parseStructuredCommandResult('foo\n__PB_CMD_RESULT__:{"ok":false,"summary":"port22 down"}\n'),
      { ok: false, summary: 'port22 down' },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Central remote remediation API enforces whitelist (400), confirmation (400), RBAC isolation (404), heartbeat delivery, and audit trail', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-remote-api-'));
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const alertEngine = createAlertEngine({ db });
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    alertEngine,
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_remote_cmd_test',
      adminToken: ADMIN_TOKEN,
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const { server, baseUrl } = await startServer(app);
  const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' };

  try {
    // Verify SQLite migration v8 created booth_remote_commands
    assert.equal(db.pragma('user_version', { simple: true }), 10);

    // Register Owner A (booth-a) and Owner B (booth-b) for strict multi-tenant isolation checks
    const codeA = await (
      await fetch(`${baseUrl}/api/admin/activation-codes`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ note: 'Owner A' }),
      })
    ).json();
    const regA = await fetch(`${baseUrl}/api/admin/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activationCode: codeA.code,
        email: 'rem-a@example.com',
        password: 'Password1234!',
        displayName: 'Owner Rem A',
        boothName: 'Columbo Booth',
        boothId: 'columbo',
      }),
    });
    assert.equal(regA.status, 201);
    const ownerACookie = regA.headers.get('set-cookie').split(';')[0];
    const boothTokenA = 'tok-columbo-secret-token-1234567890';
    db.prepare(`UPDATE booths SET token_hash = ? WHERE id = 'columbo'`).run(sha256(boothTokenA));

    const codeB = await (
      await fetch(`${baseUrl}/api/admin/activation-codes`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ note: 'Owner B' }),
      })
    ).json();
    const regB = await fetch(`${baseUrl}/api/admin/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activationCode: codeB.code,
        email: 'rem-b@example.com',
        password: 'Password1234!',
        displayName: 'Owner Rem B',
        boothName: 'Other Booth',
        boothId: 'other-booth',
      }),
    });
    assert.equal(regB.status, 201);
    const ownerBCookie = regB.headers.get('set-cookie').split(';')[0];
    const boothTokenB = 'tok-other-secret-token-1234567890';
    db.prepare(`UPDATE booths SET token_hash = ? WHERE id = 'other-booth'`).run(sha256(boothTokenB));

    // 1. Unauthenticated request -> 401
    const unauth = await fetch(`${baseUrl}/api/admin/booths/columbo/remote-command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'repair_ssh', confirmed: true }),
    });
    assert.equal(unauth.status, 401);

    // 2. Non-whitelisted arbitrary command -> 400
    const badCmd = await fetch(`${baseUrl}/api/admin/booths/columbo/remote-command`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ command: 'exec_powershell', confirmed: true }),
    });
    assert.equal(badCmd.status, 400);
    const badCmdBody = await badCmd.json();
    assert.equal(badCmdBody.error, 'invalid_remote_command');
    assert.deepEqual(badCmdBody.allowed, [...ALLOWED_REMOTE_COMMANDS]);

    // 3. Missing explicit confirmation -> 400
    const unconfirmed = await fetch(`${baseUrl}/api/admin/booths/columbo/remote-command`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ command: 'repair_ssh', confirmed: false }),
    });
    assert.equal(unconfirmed.status, 400);
    assert.equal((await unconfirmed.json()).error, 'confirmation_required');

    // 4. Multi-tenant isolation: Owner B CANNOT command or read Owner A's booth -> 404
    const crossPost = await fetch(`${baseUrl}/api/admin/booths/columbo/remote-command`, {
      method: 'POST',
      headers: { Cookie: ownerBCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'repair_ssh', confirmed: true }),
    });
    assert.equal(crossPost.status, 404);
    const crossGet = await fetch(`${baseUrl}/api/admin/booths/columbo/remote-commands`, {
      headers: { Cookie: ownerBCookie },
    });
    assert.equal(crossGet.status, 404);

    // 5. Owner A queues repair_ssh on own booth -> 201 + audit trail
    const qRes = await fetch(`${baseUrl}/api/admin/booths/columbo/remote-command`, {
      method: 'POST',
      headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'repair_ssh', confirmed: true }),
    });
    assert.equal(qRes.status, 201);
    const queued = await qRes.json();
    assert.equal(queued.ok, true);
    assert.equal(queued.command.command, 'repair_ssh');
    assert.equal(queued.command.status, 'queued');

    // Duplicate same command while still queued -> 409
    const dupQ = await fetch(`${baseUrl}/api/admin/booths/columbo/remote-command`, {
      method: 'POST',
      headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'repair_ssh', confirmed: true }),
    });
    assert.equal(dupQ.status, 409);

    // 6. Booth heartbeat delivers pendingRemoteCommand even when SSH is down
    const hbRes = await fetch(`${baseUrl}/api/booths/columbo/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cameraReady: true, printerReady: true, bridgeVersion: '1.2.22' }),
    });
    assert.equal(hbRes.status, 200);
    const hb = await hbRes.json();
    assert.equal(hb.pendingRemoteCommand.id, queued.command.id);
    assert.equal(hb.pendingRemoteCommand.command, 'repair_ssh');

    // Cross-booth result tamper attempt -> 404
    const crossResult = await fetch(
      `${baseUrl}/api/booths/other-booth/remote-commands/${queued.command.id}/result`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${boothTokenB}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'succeeded', ok: true, summary: 'spoofed' }),
      },
    );
    assert.equal(crossResult.status, 404);

    // 7. Booth reports running -> succeeded with structured details
    const runRes = await fetch(`${baseUrl}/api/booths/columbo/remote-commands/${queued.command.id}/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'running', summary: 'กำลังซ่อม sshd' }),
    });
    assert.equal(runRes.status, 200);

    const doneRes = await fetch(`${baseUrl}/api/booths/columbo/remote-commands/${queued.command.id}/result`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'succeeded',
        ok: true,
        summary: 'ซ่อม OpenSSH Server สำเร็จ: sshd Running + Port 22 LISTENING',
        details: { port22Listening: true, serviceStatus: 'Running' },
      }),
    });
    assert.equal(doneRes.status, 200);

    // State machine guard: completed command cannot regress -> 409
    const regressRes = await fetch(
      `${baseUrl}/api/booths/columbo/remote-commands/${queued.command.id}/result`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'failed', ok: false, summary: 'regress' }),
      },
    );
    assert.equal(regressRes.status, 409);

    // Next heartbeat has pendingRemoteCommand === null
    const hbAfter = await (
      await fetch(`${baseUrl}/api/booths/columbo/heartbeat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${boothTokenA}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ cameraReady: true, printerReady: true }),
      })
    ).json();
    assert.equal(hbAfter.pendingRemoteCommand, null);

    // GET /api/admin/booths exposes latestRemoteCommand & audit events exist in booth_events
    const boothsA = await (
      await fetch(`${baseUrl}/api/admin/booths`, { headers: { Cookie: ownerACookie } })
    ).json();
    const columbo = boothsA.find((b) => b.id === 'columbo');
    assert.equal(columbo.latestRemoteCommand.status, 'succeeded');
    assert.equal(columbo.latestRemoteCommand.ok, true);
    assert.match(columbo.latestRemoteCommand.summary, /Port 22 LISTENING/);

    const auditRows = db
      .prepare(`SELECT code FROM booth_events WHERE booth_id = 'columbo' AND code LIKE 'remote_command_%'`)
      .all()
      .map((r) => r.code);
    assert.ok(auditRows.includes('remote_command_queued'));
    assert.ok(auditRows.includes('remote_command_succeeded'));
  } finally {
    app.closeRateLimiters();
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('windows-bootstrap.ps1 OpenSSH MSI-1603 guard, StartPending recovery, duplicate cleanup, and startup-backup invariants', () => {
  const bootstrapPath = path.join(process.cwd(), 'scripts', 'windows-bootstrap.ps1');
  const bootstrapSrc = fs.readFileSync(bootstrapPath, 'utf8');
  const healPath = path.join(process.cwd(), 'scripts', 'openssh-heal.ps1');
  const healSrc = fs.readFileSync(healPath, 'utf8');

  // 0. Bootstrap dotsources the single OpenSSH healer SSOT
  assert.match(bootstrapSrc, /openssh-heal\.ps1/);
  assert.match(healSrc, /function Get-OpenSshServiceBinPath[\s\S]*?sc\.exe qc sshd/);
  assert.match(healSrc, /function Get-OpenSshInstallationState[\s\S]*?Get-OpenSshServiceBinPath/);
  assert.match(healSrc, /System32\\OpenSSH\\sshd\.exe/);

  // 1. Never runs Win32-OpenSSH MSI when sshd service already exists (prevents MSI exit 1603 on Windows Inbox OpenSSH)
  assert.match(
    bootstrapSrc,
    /function Install-Win32OpenSshStableMsi[\s\S]*?Get-Service -Name "sshd"[\s\S]*?1603/,
  );

  // 2. Recovers StartPending / StopPending automatically via sc.exe queryex sshd + Stop-Process -Force + wait 2s + Start-Service sshd
  assert.match(
    healSrc,
    /function Stop-StuckSshdService[\s\S]*?StartPending[\s\S]*?sc\.exe queryex sshd[\s\S]*?Stop-Process -Id \$stuckPid -Force[\s\S]*?Start-Sleep -Seconds 2/,
  );
  assert.match(
    healSrc,
    /function Repair-OpenSshServerAndStart[\s\S]*?Stop-StuckSshdService[\s\S]*?Start-Service -Name "sshd"/,
  );
  assert.match(
    healSrc,
    /administrators_authorized_keys[\s\S]*?icacls\.exe[\s\S]*?\*S-1-5-18:F[\s\S]*?\*S-1-5-32-544:F/,
  );

  // 3. Duplicate OpenSSH cleanup requires confirmation (interactive prompt or explicit -AutoApprove) + quarantines Win32 folder
  assert.match(
    healSrc,
    /function Resolve-DuplicateOpenSshConflict[\s\S]*?Read-Host[\s\S]*?Invoke-QuarantineWin32OpenSsh/,
  );
  assert.match(healSrc, /function Invoke-QuarantineWin32OpenSsh[\s\S]*?uninstall-sshd\.ps1/);
  assert.match(healSrc, /OpenSSH\.bak-/);
  assert.match(healSrc, /ServicePointsWin32/);
  assert.match(healSrc, /ServicePointsInbox/);

  // 4. Conflict cleanup uses strict allowlist, interactive confirmation, reversible startup-backup.json BEFORE Remove-ItemProperty, and re-checks 5513
  assert.match(
    bootstrapSrc,
    /function Invoke-CleanupConflicts[\s\S]*?"LumaBooth"[\s\S]*?"dslrBooth"[\s\S]*?"EOSUtility"/,
  );
  assert.match(bootstrapSrc, /Found conflicting apps[\s\S]*?\[Y\/n\]/);
  const backupIdx = bootstrapSrc.indexOf('Write-Utf8NoBom $backupFile');
  const removePropIdx = bootstrapSrc.indexOf('Remove-ItemProperty -Path $s.keyPath -Name $s.valueName');
  assert.ok(
    backupIdx > 0 && removePropIdx > backupIdx,
    'startup-backup.json MUST be written BEFORE Remove-ItemProperty',
  );
  assert.match(bootstrapSrc, /function Invoke-CleanupConflicts[\s\S]*?slc=list&param1=cameras/);

  // 5. RepairSsh + RestartKiosk wired into dispatcher; RestartKiosk uses Invoke-StopAll (preserving PhotoBooth-RemoteSSH)
  assert.match(bootstrapSrc, /function Invoke-RepairSsh[\s\S]*?Invoke-OpenSshHeal[\s\S]*?__PB_CMD_RESULT__:/);
  assert.match(bootstrapSrc, /function Invoke-RestartKiosk[\s\S]*?Invoke-StopAll[\s\S]*?preservedRemoteSsh/);
  assert.match(bootstrapSrc, /"CleanupConflicts"\s*\{\s*Invoke-CleanupConflicts -Approve:\$AutoApprove\s*\}/);
  assert.match(bootstrapSrc, /"RepairSsh"[\s\S]*?Invoke-RepairSsh/);
  assert.match(bootstrapSrc, /"RestartKiosk"\s*\{\s*Invoke-RestartKiosk\s*\}/);

  // 6. SYSTEM delegation via repair-ssh.trigger + LocalSystem service account; OTA must NEVER restart PhotoBooth-RemoteSSH mid-update
  assert.match(
    bootstrapSrc,
    /function Invoke-RepairSsh[\s\S]*?repair-ssh\.trigger[\s\S]*?repair-ssh-result\.json/,
  );
  assert.match(healSrc, /sc\.exe config sshd[\s\S]*?obj= LocalSystem/);
  {
    const updateStart = bootstrapSrc.indexOf('function Invoke-Update');
    const updateEnd = bootstrapSrc.indexOf('function Invoke-SetupCustomerCloudflare', updateStart);
    const updateBody = bootstrapSrc.slice(updateStart, updateEnd > 0 ? updateEnd : undefined);
    assert.ok(
      !/Stop-ScheduledTask\s+-TaskName\s+"PhotoBooth-RemoteSSH"/i.test(updateBody),
      'Invoke-Update must NEVER Stop-ScheduledTask PhotoBooth-RemoteSSH mid-OTA',
    );
  }
});

test('remote-ssh-tunnel.ps1 SYSTEM self-heal, InnerException diagnostics, trigger handoff, and Admin UI live polling invariants', () => {
  const tunnelPath = path.join(process.cwd(), 'scripts', 'remote-ssh-tunnel.ps1');
  const tunnelSrc = fs.readFileSync(tunnelPath, 'utf8');

  assert.match(tunnelSrc, /openssh-heal\.ps1/);
  assert.match(tunnelSrc, /openssh-policy\.ps1/);
  assert.match(tunnelSrc, /function Test-IsAdministrator/);
  assert.match(
    tunnelSrc,
    /function Get-SshdDiagnosticDetail[\s\S]*?openssh-heal\.ps1 \(SSOT\)[\s\S]*?Read-LastSshdHealReport/,
  );
  assert.match(
    tunnelSrc,
    /function Repair-SshdAsSystem[\s\S]*?Invoke-OpenSshHeal[\s\S]*?AllowManagedFallback/,
  );
  assert.match(tunnelSrc, /repair-ssh\.trigger/);
  assert.match(tunnelSrc, /repair-ssh-result\.json/);
  assert.match(
    tunnelSrc,
    /Test-Path \$repairTriggerFile[\s\S]*?Ensure-SshdRunning -ForceRepair[\s\S]*?\$repairResultFile/,
  );
  assert.match(tunnelSrc, /if \(-not \$isAdmin\)[\s\S]*?Setup-OneClick\.bat/);
  assert.match(tunnelSrc, /-not \(Test-LocalSshPort22\)[\s\S]*?Detected updated remote-ssh-tunnel\.ps1/);
  assert.match(tunnelSrc, /deferred_reload/);
  assert.match(tunnelSrc, /\$KeepaliveIntervalSec = 30/);
  assert.match(
    tunnelSrc,
    /function Invoke-StaleOtaLockRecovery[\s\S]*?ota-lock\.json[\s\S]*?\$OtaLockStaleSeconds/,
  );
  assert.match(tunnelSrc, /cloudflared-remote-ssh\.exe/);
  assert.match(tunnelSrc, /sshdMode/);

  // RemoteRemediationBar must NOT freeze on stale queued localCmd via createdAt >= comparison, and must auto-poll while pending
  const barPath = path.join(process.cwd(), 'web', 'admin', 'src', 'components', 'RemoteRemediationBar.tsx');
  const barSrc = fs.readFileSync(barPath, 'utf8');
  assert.match(barSrc, /export function selectLatestRemoteCommand/);
  assert.doesNotMatch(
    barSrc,
    /Date\.parse\(localCmd\.createdAt\) >= Date\.parse\(latestCommand\.createdAt\)/,
  );
  assert.match(barSrc, /remote-commands\?limit=5/);
  assert.match(barSrc, /onCommandCompleted/);
  assert.match(barSrc, /diagnosticError/);
  assert.match(barSrc, /sshdMode/);
  assert.match(barSrc, /scmEventIds|SCM Events/);
});

test('POST /api/booths/:boothId/remote-access preserves rich 360-char sshd diagnostic errors without touching last_seen_at', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-remote-access-err-'));
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const alertEngine = createAlertEngine({ db });
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    alertEngine,
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_remote_diag_test',
      adminToken: ADMIN_TOKEN,
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const { server, baseUrl } = await startServer(app);
  const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' };

  try {
    const created = await (
      await fetch(`${baseUrl}/api/admin/booths`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ id: 'diag-booth', name: 'Diag Booth' }),
      })
    ).json();
    const boothToken = created.deviceToken;

    const longDiag =
      "sshd: Stopped (PhotoBooth-RemoteSSH running without Administrator as 'LHOB PHON' - run Setup-OneClick.bat as Admin once on booth) [Access is denied | StartMode=Manual, Account=LocalSystem, Exe=C:\\Windows\\System32\\OpenSSH\\sshd.exe (exists=True) | extra=" +
      'x'.repeat(200) +
      ']';

    const res = await fetch(`${baseUrl}/api/booths/diag-booth/remote-access`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        running: true,
        mode: 'quick',
        remoteUrl: 'https://diag-test-tunnel.trycloudflare.com',
        sshdStatus: 'Error',
        sshUser: 'LHOB PHON',
        error: longDiag,
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.cloudflareTunnel.error.length, 360);
    assert.match(data.cloudflareTunnel.error, /Access is denied/);
    assert.match(data.cloudflareTunnel.error, /Setup-OneClick\.bat/);

    const row = db.prepare(`SELECT last_seen_at FROM booths WHERE id = 'diag-booth'`).get();
    assert.equal(row.last_seen_at, null);

    // Bridge heartbeat with remoteStandalone + remoteSshdStatus='Error' and error=null MUST preserve standalone sshd error
    const hbErr = await fetch(`${baseUrl}/api/booths/diag-booth/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cameraReady: true,
        printerReady: true,
        cloudflareTunnel: {
          installed: true,
          running: true,
          mode: 'quick',
          publicUrl: 'https://web-diag.trycloudflare.com',
          remoteUrl: 'https://diag-test-tunnel.trycloudflare.com',
          remoteProtocol: 'ssh',
          remoteStandalone: true,
          remoteMode: 'quick',
          remoteRunning: true,
          remoteSshdStatus: 'Error',
          error: null,
        },
      }),
    });
    assert.equal(hbErr.status, 200);
    const bAfterErr = JSON.parse(
      db.prepare(`SELECT status_json FROM booths WHERE id = 'diag-booth'`).get().status_json,
    );
    assert.match(bAfterErr.cloudflareTunnel.error, /Access is denied/);

    // Once sshd recovers (remoteSshdStatus='Running'), heartbeat clears error cleanly to null
    const hbOk = await fetch(`${baseUrl}/api/booths/diag-booth/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cameraReady: true,
        printerReady: true,
        cloudflareTunnel: {
          installed: true,
          running: true,
          mode: 'quick',
          publicUrl: 'https://web-diag.trycloudflare.com',
          remoteUrl: 'https://diag-test-tunnel.trycloudflare.com',
          remoteProtocol: 'ssh',
          remoteStandalone: true,
          remoteMode: 'quick',
          remoteRunning: true,
          remoteSshdStatus: 'Running',
          error: null,
        },
      }),
    });
    assert.equal(hbOk.status, 200);
    const bAfterOk = JSON.parse(
      db.prepare(`SELECT status_json FROM booths WHERE id = 'diag-booth'`).get().status_json,
    );
    assert.equal(bAfterOk.cloudflareTunnel.error, null);
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('openssh-heal.ps1 SSOT: deep recovery, SCM 7009 capture, foreground probe, managed_fallback, UTF-8 BOM', () => {
  const healPath = path.join(process.cwd(), 'scripts', 'openssh-heal.ps1');
  const rawBytes = fs.readFileSync(healPath);
  assert.equal(rawBytes[0], 0xef, 'openssh-heal.ps1 MUST start with UTF-8 BOM byte 0xEF');
  assert.equal(rawBytes[1], 0xbb, 'openssh-heal.ps1 MUST start with UTF-8 BOM byte 0xBB');
  assert.equal(rawBytes[2], 0xbf, 'openssh-heal.ps1 MUST start with UTF-8 BOM byte 0xBF');

  const src = rawBytes.toString('utf8');
  const bootstrapSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'windows-bootstrap.ps1'), 'utf8');

  assert.match(
    src,
    /function Get-SshdFailureDiagnostics[\s\S]*?-t 2>&1[\s\S]*?Get-WinEvent -LogName "OpenSSH\/Operational" -MaxEvents 3/,
  );
  assert.match(src, /function Get-SshdScmEvents[\s\S]*?7000[\s\S]*?7009[\s\S]*?7023[\s\S]*?7024/);
  assert.match(src, /function Invoke-SshdForegroundProbe[\s\S]*?TimeoutSec = 3[\s\S]*?-d -e -p/);
  assert.match(
    src,
    /function Reset-OpenSshProgramData[\s\S]*?sshd_config\.bak[\s\S]*?sshd_config_default[\s\S]*?ssh-keygen\.exe[\s\S]*?-A/,
  );
  assert.match(src, /function Invoke-SshdDeepRecovery[\s\S]*?Reset-OpenSshProgramData/);
  assert.match(src, /icacls\.exe[\s\S]*?\*S-1-5-18:F[\s\S]*?\*S-1-5-32-544:F/);
  assert.match(src, /function Ensure-SshdFirewallRule[\s\S]*?netsh\.exe advfirewall/);
  assert.match(src, /function Start-SshdManagedFallback[\s\S]*?ListenAddress=127\.0\.0\.1/);
  assert.match(src, /sshdMode\s*=\s*"managed_fallback"/);
  assert.match(src, /last-sshd-heal\.json/);
  assert.match(src, /function Invoke-OpenSshHeal/);
  assert.match(src, /function Repair-OpenSshServerAndStart[\s\S]*?Invoke-SshdDeepRecovery/);
  assert.match(bootstrapSrc, /function Invoke-Doctor[\s\S]*?Get-SshdFailureDiagnostics[\s\S]*?"sshd_port22"/);
  assert.match(bootstrapSrc, /pb_camera_daemon_5514/);
  assert.match(bootstrapSrc, /DSLR_HEADLESS_URL/);
  assert.match(bootstrapSrc, /\$dslrProvider\s*=/);
  assert.match(bootstrapSrc, /function Invoke-RepairSsh[\s\S]*?diagnosticError\s*=\s*\$diagDetail/);
  assert.match(bootstrapSrc, /remote_ssh_task_system/);
  assert.match(bootstrapSrc, /exit 1/);
  assert.match(bootstrapSrc, /cloudflared-windows-\$cfArch\.exe/);
  assert.match(bootstrapSrc, /vendor\\OpenSSH/);
});

test('OpenSSH observability: getPublicStatus prefers standalone.error; heartbeat preserves lastDiagnostics; Admin badges decouple Tunnel vs sshd', async () => {
  const cfSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'bridge', 'cf-tunnel.mjs'), 'utf8');
  assert.match(cfSrc, /error:\s*standalone\.error\s*\?\?\s*state\.error/);
  assert.match(cfSrc, /remoteSshdMode/);
  assert.match(cfSrc, /sshdError:\s*standalone\.error/);

  const boothSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'server', 'routes', 'booth.mjs'), 'utf8');
  assert.match(boothSrc, /writeBoothStatus/);
  assert.match(boothSrc, /lastSshdHeal/);
  assert.match(boothSrc, /remoteSshdMode/);
  const statusSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'server', 'booth-status.mjs'), 'utf8');
  assert.match(statusSrc, /lastDiagnostics/);
  assert.match(statusSrc, /mergeBoothStatus/);

  const badgeSrc = fs.readFileSync(
    path.join(process.cwd(), 'web', 'admin', 'src', 'components', 'CfTunnelBadge.tsx'),
    'utf8',
  );
  assert.match(badgeSrc, /Tunnel 24\/7/);
  assert.match(badgeSrc, /sshd \[WARN\] fallback|sshd ready/);
  assert.match(badgeSrc, /remoteSshdMode === 'managed_fallback'/);

  const packSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'pack-windows-booth.mjs'), 'utf8');
  assert.match(packSrc, /openssh-heal\.ps1/);
  assert.match(packSrc, /vendor\/OpenSSH/);

  // Runtime: lastDiagnostics survives heartbeat that omits it
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-lastdiag-'));
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(path.join(tmpDir, 'media'));
  const alertEngine = createAlertEngine({ db });
  const app = createApp({
    db,
    stripe: { paymentIntents: {}, webhooks: { constructEvent: () => ({}) } },
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    alertEngine,
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://photobooth.example.com',
      webhookSecret: 'whsec_lastdiag',
      adminToken: ADMIN_TOKEN,
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const { server, baseUrl } = await startServer(app);
  const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' };
  try {
    const created = await (
      await fetch(`${baseUrl}/api/admin/booths`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ id: 'diag-keep', name: 'Diag Keep' }),
      })
    ).json();
    const boothToken = created.deviceToken;

    await fetch(`${baseUrl}/api/booths/diag-keep/diagnostics`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'doctor',
        summary: { pass: 1, warn: 0, fail: 1 },
        checks: [{ id: 'sshd_port22', category: 'services', status: 'fail', title: 'sshd down' }],
      }),
    });

    await fetch(`${baseUrl}/api/booths/diag-keep/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cameraReady: true,
        printerReady: true,
        cloudflareTunnel: {
          installed: true,
          running: true,
          mode: 'quick',
          publicUrl: 'https://web.trycloudflare.com',
          remoteUrl: 'https://ssh.trycloudflare.com',
          remoteProtocol: 'ssh',
          remoteStandalone: true,
          remoteMode: 'quick',
          remoteRunning: true,
          remoteSshdStatus: 'Error',
          remoteSshdMode: 'failed',
          error: 'sshd: SCM Event 7009 timeout',
        },
      }),
    });

    const status = JSON.parse(
      db.prepare(`SELECT status_json FROM booths WHERE id = 'diag-keep'`).get().status_json,
    );
    assert.ok(status.lastDiagnostics, 'lastDiagnostics must survive heartbeat');
    assert.equal(status.lastDiagnostics.summary.fail, 1);
    assert.match(status.cloudflareTunnel.error, /7009/);
    assert.equal(status.cloudflareTunnel.remoteSshdMode, 'failed');
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('remote-access delivers pending repair_ssh/restart_kiosk only when Bridge last_seen is stale', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-watchdog-cmd-'));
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
      webhookSecret: 'whsec_watchdog',
      adminToken: ADMIN_TOKEN,
      enableRateLimit: false,
      secureCookie: false,
    },
  });
  const { server, baseUrl } = await startServer(app);
  const adminHeaders = { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' };
  try {
    const created = await (
      await fetch(`${baseUrl}/api/admin/booths`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ id: 'wd-booth', name: 'Watchdog Booth' }),
      })
    ).json();
    const boothToken = created.deviceToken;
    const boothHeaders = { Authorization: `Bearer ${boothToken}`, 'Content-Type': 'application/json' };

    // Fresh Bridge heartbeat → remote-access must NOT hand off commands to watchdog
    await fetch(`${baseUrl}/api/booths/wd-booth/heartbeat`, {
      method: 'POST',
      headers: boothHeaders,
      body: JSON.stringify({ cameraReady: true, printerReady: true }),
    });
    await fetch(`${baseUrl}/api/admin/booths/wd-booth/remote-command`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ command: 'restart_kiosk', confirmed: true }),
    });
    const fresh = await (
      await fetch(`${baseUrl}/api/booths/wd-booth/remote-access`, {
        method: 'POST',
        headers: boothHeaders,
        body: JSON.stringify({ running: true, mode: 'quick', sshdStatus: 'Error' }),
      })
    ).json();
    assert.equal(fresh.bridgeStale, false);
    assert.equal(fresh.pendingRemoteCommand, null);

    // Age last_seen beyond 90s → watchdog may consume restart_kiosk / repair_ssh
    db.prepare(`UPDATE booths SET last_seen_at = ? WHERE id = ?`).run(
      new Date(Date.now() - 120_000).toISOString(),
      'wd-booth',
    );
    const stale = await (
      await fetch(`${baseUrl}/api/booths/wd-booth/remote-access`, {
        method: 'POST',
        headers: boothHeaders,
        body: JSON.stringify({ running: true, mode: 'quick', sshdStatus: 'Error', error: '7009' }),
      })
    ).json();
    assert.equal(stale.bridgeStale, true);
    assert.ok(stale.pendingRemoteCommand);
    assert.equal(stale.pendingRemoteCommand.command, 'restart_kiosk');
    assert.equal(stale.pendingRemoteCommand.via, 'remote_ssh_watchdog');

    // Result endpoint must not bump last_seen (NoTouch)
    const beforeSeen = db
      .prepare(`SELECT last_seen_at FROM booths WHERE id = ?`)
      .get('wd-booth').last_seen_at;
    const resultRes = await fetch(
      `${baseUrl}/api/booths/wd-booth/remote-commands/${stale.pendingRemoteCommand.id}/result`,
      {
        method: 'POST',
        headers: boothHeaders,
        body: JSON.stringify({
          status: 'succeeded',
          ok: true,
          summary: 'Started from watchdog',
          details: { via: 'remote_ssh_watchdog' },
        }),
      },
    );
    assert.equal(resultRes.status, 200);
    const afterSeen = db.prepare(`SELECT last_seen_at FROM booths WHERE id = ?`).get('wd-booth').last_seen_at;
    assert.equal(afterSeen, beforeSeen);

    const tunnelSrc = fs.readFileSync(path.join(process.cwd(), 'scripts', 'remote-ssh-tunnel.ps1'), 'utf8');
    assert.match(tunnelSrc, /Invoke-WatchdogPendingRemoteCommand/);
    assert.match(tunnelSrc, /pendingRemoteCommand/);
  } finally {
    server.close();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
