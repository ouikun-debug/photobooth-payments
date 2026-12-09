/**
 * Native camera cutover policy (Phases A–D).
 *
 * Strict defaults: digiCam fallback stays ON; MAID/EDSDK runtime use is OFF
 * until field soak sets explicit env flags. Webcam paths are unrelated.
 */

function envFlag(raw, defaultValue = false) {
  if (raw == null || String(raw).trim() === '') return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return defaultValue;
}

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function resolveNativeCameraPolicy(env = process.env) {
  const backendRaw = String(env.PB_CAMERA_BACKEND || 'digicam_devices')
    .trim()
    .toLowerCase();
  let preferredBackend = 'digicam_devices';
  if (['maid', 'nikon', 'type0003', 's-sdk'].includes(backendRaw)) preferredBackend = 'maid';
  else if (['edsdk', 'canon'].includes(backendRaw)) preferredBackend = 'edsdk';
  else preferredBackend = 'digicam_devices';

  const allowMaidRuntime = envFlag(env.PB_CAMERA_MAID_RUNTIME, false);
  const allowEdsdkRuntime = envFlag(env.PB_CAMERA_EDSDK_RUNTIME, false);
  // Hard default ON — Phase C/D may set 0 only after soak on that brand.
  const digicamFallback = envFlag(env.PB_CAMERA_DIGICAM_FALLBACK, true);
  const hardCutRequested = envFlag(env.PB_CAMERA_ALLOW_HARD_CUT, false);

  return {
    preferredBackend,
    allowMaidRuntime,
    allowEdsdkRuntime,
    digicamFallback,
    /** True only when operator explicitly allows removing digiCam safety net. */
    hardCutAllowed: hardCutRequested && digicamFallback === false,
    phaseNotes: {
      A: 'smoke Type0003 sample on Windows+D5000',
      B: 'MaidCameraSession + PbMaidCore LV; Bridge ignores unless MAID_RUNTIME=1 and nativeReady',
      C: 'Nikon cut digiCam only after soak + DIGICAM_FALLBACK=0 + HARD_CUT',
      D: 'edsdk scaffold; Canon cut only after EDSDK_RUNTIME soak',
    },
  };
}

/**
 * Whether Bridge may treat pb-camera-daemon /health as a usable headless provider.
 * @param {object | null | undefined} body
 * @param {ReturnType<typeof resolveNativeCameraPolicy>} [policy]
 */
export function isHeadlessDaemonUsable(body, policy = resolveNativeCameraPolicy()) {
  if (!body || body.ok === false || body.daemon !== 'pb-camera-daemon') return false;

  const backend = String(body.backend || 'digicam_devices')
    .trim()
    .toLowerCase();

  if (backend === 'digicam_devices' || backend === '') {
    // Production path via Devices.dll — usable when daemon is up (cameraConnected checked at capture time).
    return true;
  }

  if (backend === 'maid') {
    return Boolean(policy.allowMaidRuntime && body.nativeReady === true);
  }
  if (backend === 'edsdk') {
    return Boolean(policy.allowEdsdkRuntime && body.nativeReady === true);
  }
  return false;
}

/**
 * Whether preferred adapter must keep digiCam as failover.
 * Strict: always true unless BOTH fallback=0 and ALLOW_HARD_CUT=1 (hardCutAllowed).
 */
export function mustKeepDigicamFallback(policy = resolveNativeCameraPolicy()) {
  return !policy.hardCutAllowed;
}
