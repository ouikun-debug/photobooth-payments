import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  isHeadlessDaemonUsable,
  mustKeepDigicamFallback,
  resolveNativeCameraPolicy,
} from '../src/bridge/camera-native-policy.mjs';
import { probeHeadlessDaemon } from '../src/bridge/camera-dslr-headless.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('resolveNativeCameraPolicy defaults keep digiCam and disable native runtime', () => {
  const p = resolveNativeCameraPolicy({});
  assert.equal(p.preferredBackend, 'digicam_devices');
  assert.equal(p.allowMaidRuntime, false);
  assert.equal(p.allowEdsdkRuntime, false);
  assert.equal(p.digicamFallback, true);
  assert.equal(p.hardCutAllowed, false);
  assert.equal(mustKeepDigicamFallback(p), true);
});

test('resolveNativeCameraPolicy maps maid/edsdk backend names', () => {
  assert.equal(resolveNativeCameraPolicy({ PB_CAMERA_BACKEND: 'maid' }).preferredBackend, 'maid');
  assert.equal(resolveNativeCameraPolicy({ PB_CAMERA_BACKEND: 'canon' }).preferredBackend, 'edsdk');
});

test('hard cut requires both DIGICAM_FALLBACK=0 and ALLOW_HARD_CUT=1', () => {
  const blocked = resolveNativeCameraPolicy({
    PB_CAMERA_DIGICAM_FALLBACK: '0',
    PB_CAMERA_ALLOW_HARD_CUT: '0',
  });
  assert.equal(blocked.hardCutAllowed, false);
  assert.equal(mustKeepDigicamFallback(blocked), true);

  const allowed = resolveNativeCameraPolicy({
    PB_CAMERA_DIGICAM_FALLBACK: '0',
    PB_CAMERA_ALLOW_HARD_CUT: '1',
  });
  assert.equal(allowed.hardCutAllowed, true);
  assert.equal(mustKeepDigicamFallback(allowed), false);
});

test('isHeadlessDaemonUsable accepts digicam_devices; gates maid/edsdk until runtime+nativeReady', () => {
  assert.equal(
    isHeadlessDaemonUsable({ ok: true, daemon: 'pb-camera-daemon', backend: 'digicam_devices' }),
    true,
  );
  assert.equal(
    isHeadlessDaemonUsable({
      ok: true,
      daemon: 'pb-camera-daemon',
      backend: 'maid',
      nativeReady: false,
    }),
    false,
  );
  assert.equal(
    isHeadlessDaemonUsable(
      {
        ok: true,
        daemon: 'pb-camera-daemon',
        backend: 'maid',
        nativeReady: true,
      },
      resolveNativeCameraPolicy({ PB_CAMERA_MAID_RUNTIME: '1' }),
    ),
    true,
  );
  assert.equal(
    isHeadlessDaemonUsable(
      {
        ok: true,
        daemon: 'pb-camera-daemon',
        backend: 'edsdk',
        nativeReady: true,
      },
      resolveNativeCameraPolicy({ PB_CAMERA_EDSDK_RUNTIME: '0' }),
    ),
    false,
  );
  assert.equal(
    isHeadlessDaemonUsable(
      {
        ok: true,
        daemon: 'pb-camera-daemon',
        backend: 'edsdk',
        nativeReady: true,
      },
      resolveNativeCameraPolicy({ PB_CAMERA_EDSDK_RUNTIME: '1' }),
    ),
    true,
  );
});

test('probeHeadlessDaemon rejects gated maid health even when HTTP 200', async () => {
  const fetchImpl = async () => ({
    ok: true,
    async json() {
      return {
        ok: true,
        daemon: 'pb-camera-daemon',
        backend: 'maid',
        nativeReady: false,
        cutoverGate: 'digicam_fallback_required_until_field_soak',
      };
    },
  });
  const probe = await probeHeadlessDaemon('http://127.0.0.1:5514', {
    fetchImpl,
    policy: resolveNativeCameraPolicy({}),
  });
  assert.equal(probe.ok, false);
  assert.equal(probe.body?.backend, 'maid');
});

test('probeHeadlessDaemon accepts Phase B maid only with MAID_RUNTIME=1 and nativeReady', async () => {
  const body = {
    ok: true,
    daemon: 'pb-camera-daemon',
    backend: 'maid',
    nativeReady: true,
    phase: 'B_maid_capture_harden',
    cutoverGate: 'digicam_fallback_required_until_field_soak',
  };
  const fetchImpl = async () => ({
    ok: true,
    async json() {
      return body;
    },
  });

  const blocked = await probeHeadlessDaemon('http://127.0.0.1:5514', {
    fetchImpl,
    policy: resolveNativeCameraPolicy({ PB_CAMERA_MAID_RUNTIME: '0' }),
  });
  assert.equal(blocked.ok, false);

  const allowed = await probeHeadlessDaemon('http://127.0.0.1:5514', {
    fetchImpl,
    policy: resolveNativeCameraPolicy({ PB_CAMERA_MAID_RUNTIME: '1' }),
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.body?.nativeReady, true);
});

test('Phase B capture harden: pb_maid_capture_jpeg does item Acquire + preview fallback', () => {
  const cppPath = path.join(repoRoot, 'native/maid-core/pb_maid_api.cpp');
  const csPath = path.join(repoRoot, 'native/camera-daemon/MaidCameraSession.cs');
  const cpp = fs.readFileSync(cppPath, 'utf8');
  const cs = fs.readFileSync(csPath, 'utf8');

  assert.match(cpp, /kNkMAIDCapability_Acquire/);
  assert.match(cpp, /kNkMAIDCapability_CurrentPreviewID/);
  assert.match(cpp, /kNkMAIDCapability_GetPreviewImageNormal/);
  assert.match(cpp, /kNkMAIDCapability_DeleteDramImage/);
  assert.match(cpp, /PbJpegDataProc/);
  assert.doesNotMatch(cpp, /item acquire TODO/);
  assert.match(cs, /B_maid_capture_harden/);
});

test('Phase A/B field soak kit ships with safety gates and OTA pack paths', () => {
  const soakPath = path.join(repoRoot, 'scripts/smoke-nikon-maid-field-soak.ps1');
  const packPath = path.join(repoRoot, 'scripts/pack-windows-booth.mjs');
  const soak = fs.readFileSync(soakPath, 'utf8');
  const pack = fs.readFileSync(packPath, 'utf8');

  assert.match(soak, /NEVER enables hard-cut/i);
  assert.match(soak, /PB_CAMERA_DIGICAM_FALLBACK/);
  assert.match(soak, /PB_CAMERA_MAID_RUNTIME=0/);
  assert.match(soak, /maid-soak-report\.json/);
  assert.match(soak, /-Build/);
  assert.match(soak, /-Live/);
  assert.match(soak, /PB_CAMERA_ALLOW_HARD_CUT=0/);
  assert.doesNotMatch(soak, /PB_CAMERA_ALLOW_HARD_CUT\s*=\s*1/);
  // PS 5.1: Start-Process uses -FilePath; empty -MaidBinDir must not be passed
  assert.match(soak, /Start-Process\s+-FilePath/);
  assert.doesNotMatch(soak, /Start-Process\s+-FileName/);
  assert.match(soak, /Invoke-PhaseScript/);
  assert.match(soak, /Test-MaidSdkPresent/);
  assert.match(soak, /S-SDKD5000/);
  assert.match(pack, /smoke-nikon-maid-field-soak\.ps1/);
  assert.match(pack, /smoke-nikon-maid-phase-a\.ps1/);
  assert.match(pack, /smoke-nikon-maid-phase-b\.ps1/);
  assert.match(pack, /native\/maid-core/);
});

test('Phase A VC++ redistributable check accepts vcruntime140.dll fallback', () => {
  const phaseA = fs.readFileSync(path.join(repoRoot, 'scripts/smoke-nikon-maid-phase-a.ps1'), 'utf8');
  assert.match(phaseA, /vcruntime140\.dll/);
  assert.match(phaseA, /WOW6432Node/);
  assert.match(phaseA, /runtime-x64/);
  assert.match(phaseA, /app-local/);
});

test('MSVC app-local CRT harvest + maid-core build copy into bin', () => {
  const harvest = fs.readFileSync(path.join(repoRoot, 'scripts/harvest-msvc-runtime-x64.ps1'), 'utf8');
  const build = fs.readFileSync(path.join(repoRoot, 'native/maid-core/build.ps1'), 'utf8');
  const pack = fs.readFileSync(path.join(repoRoot, 'scripts/pack-windows-booth.mjs'), 'utf8');
  const runtimeReadme = fs.readFileSync(
    path.join(repoRoot, 'native/maid-core/runtime-x64/README.md'),
    'utf8',
  );

  assert.match(harvest, /vcruntime140\.dll/);
  assert.match(harvest, /msvcp140\.dll/);
  assert.match(harvest, /Microsoft\.VC143\.CRT/);
  assert.match(build, /runtime-x64/);
  assert.match(build, /harvest-msvc-runtime-x64\.ps1/);
  assert.match(pack, /harvest-msvc-runtime-x64\.ps1/);
  assert.match(runtimeReadme, /vcruntime140\.dll/);
});
