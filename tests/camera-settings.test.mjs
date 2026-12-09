import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CAMERA_SETTING_FIELDS,
  applyConfiguredCameraSettingsBestEffort,
  buildCameraSettingsPatchFromBody,
  hasAnyConfiguredCameraSettings,
  mergeOptions,
  normalizePropertyValue,
  parsePropertyListText,
  readConfiguredCameraSettings,
  sanitizeCameraSettingValue,
} from '../src/bridge/camera-settings.mjs';
import { createEnvStore } from '../src/bridge/env-store.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('camera settings helpers parse digiCam lists and sanitize values', () => {
  assert.deepEqual(parsePropertyListText('100\n200\n400'), ['100', '200', '400']);
  assert.deepEqual(parsePropertyListText('1/125,1/160;1/200'), ['1/125', '1/160', '1/200']);
  assert.equal(normalizePropertyValue(' ? '), '');
  assert.equal(sanitizeCameraSettingValue(' 1/125 '), '1/125');
  assert.throws(() => sanitizeCameraSettingValue('1/125;rm'), /invalid_camera_setting_value/);
  assert.ok(CAMERA_SETTING_FIELDS.some((f) => f.key === 'shutterSpeed'));
  assert.deepEqual(mergeOptions('400', ['100', '200'], 'iso').sort(), ['100', '200', '400'].sort());
});

test('readConfiguredCameraSettings maps DSLR_* env keys', () => {
  const saved = readConfiguredCameraSettings({
    DSLR_ISO: '400',
    DSLR_SHUTTER_SPEED: '1/125',
    DSLR_APERTURE: 'f/5.6',
    DSLR_EXPOSURE_COMP: '0',
    DSLR_WHITE_BALANCE: 'Auto',
  });
  assert.equal(saved.iso, '400');
  assert.equal(saved.shutterSpeed, '1/125');
  assert.equal(saved.aperture, 'f/5.6');
  assert.equal(saved.whiteBalance, 'Auto');
  assert.deepEqual(buildCameraSettingsPatchFromBody({ iso: '800', shutterSpeed: '1/200' }), {
    iso: '800',
    shutterSpeed: '1/200',
  });
});

test('env-store persists DSLR exposure fields for Local Setup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-cam-settings-'));
  const envPath = path.join(dir, '.env.agent');
  fs.writeFileSync(
    envPath,
    [
      'CENTRAL_API_URL=https://photobooth.betweensunandmoon.coffee',
      'BOOTH_ID=test-booth',
      'BOOTH_TOKEN=test-token-123456',
      'DSLR_API_URL=http://127.0.0.1:5513',
    ].join('\n'),
    'utf8',
  );
  const store = createEnvStore(envPath, {});
  const { env } = store.validateAndSave({
    dslrIso: '400',
    dslrShutterSpeed: '1/125',
    dslrAperture: 'f/5.6',
    dslrExposureComp: '0.3',
    dslrWhiteBalance: 'Daylight',
  });
  assert.equal(env.DSLR_ISO, '400');
  assert.equal(env.DSLR_SHUTTER_SPEED, '1/125');
  assert.equal(env.DSLR_APERTURE, 'f/5.6');
  assert.equal(env.DSLR_EXPOSURE_COMP, '0.3');
  assert.equal(env.DSLR_WHITE_BALANCE, 'Daylight');
  const pub = store.toPublicConfig(env);
  assert.equal(pub.dslrIso, '400');
  assert.equal(pub.dslrShutterSpeed, '1/125');
  const raw = fs.readFileSync(envPath, 'utf8');
  assert.match(raw, /DSLR_ISO=400/);
  assert.match(raw, /DSLR_SHUTTER_SPEED=1\/125/);
});

test('LocalSetupModal wires camera settings panel + bridge routes exist', () => {
  const modal = fs.readFileSync(path.resolve('web/kiosk/src/components/LocalSetupModal.tsx'), 'utf8');
  const bridge = fs.readFileSync(path.resolve('src/bridge/index.mjs'), 'utf8');
  const digicam = fs.readFileSync(path.resolve('src/bridge/camera-dslr.mjs'), 'utf8');
  assert.match(modal, /ปรับแสงกล้อง DSLR/);
  assert.match(modal, /\/api\/local\/camera\/settings/);
  assert.match(modal, /handleApplyCameraSettings/);
  assert.match(bridge, /\/api\/local\/camera\/settings/);
  assert.match(bridge, /applyConfiguredCameraSettingsBestEffort/);
  assert.match(bridge, /bridge_startup/);
  assert.match(digicam, /getCameraSettings/);
  assert.match(digicam, /applyCameraSettings/);
  assert.match(digicam, /CMD=Set/);
});

test('applyConfiguredCameraSettingsBestEffort skips empty env and applies when adapter present', async () => {
  assert.equal(hasAnyConfiguredCameraSettings({}), false);
  assert.equal(hasAnyConfiguredCameraSettings({ DSLR_ISO: '400' }), true);

  const skipped = await applyConfiguredCameraSettingsBestEffort({
    dslrAdapter: null,
    env: { DSLR_ISO: '400' },
    reason: 'unit',
  });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'no_adapter');

  const empty = await applyConfiguredCameraSettingsBestEffort({
    dslrAdapter: { applyCameraSettings: async () => ({ ok: true }) },
    env: {},
    reason: 'unit',
  });
  assert.equal(empty.skipped, true);
  assert.equal(empty.reason, 'no_saved_settings');

  let seen = null;
  const applied = await applyConfiguredCameraSettingsBestEffort({
    dslrAdapter: {
      applyCameraSettings: async (values) => {
        seen = values;
        return { ok: true, results: { iso: { ok: true } } };
      },
    },
    env: { DSLR_ISO: '400', DSLR_SHUTTER_SPEED: '1/125' },
    reason: 'bridge_startup',
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.skipped, false);
  assert.equal(applied.reason, 'bridge_startup');
  assert.equal(seen.iso, '400');
  assert.equal(seen.shutterSpeed, '1/125');
});
