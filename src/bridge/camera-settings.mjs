/**
 * Booth-local DSLR exposure helpers for Local Setup UI.
 * digiCamControl uses CMD=Set / slc=get|list; headless daemon mirrors via /settings.
 */

export const CAMERA_SETTING_FIELDS = [
  {
    key: 'iso',
    envKey: 'DSLR_ISO',
    digicamParam: 'iso',
    deviceProp: 'IsoNumber',
    labelTh: 'ISO ความไวแสง',
    hintTh: 'ห้องมืดขึ้น → ISO สูงขึ้น (แต่เกรนมากขึ้น)',
  },
  {
    key: 'shutterSpeed',
    envKey: 'DSLR_SHUTTER_SPEED',
    digicamParam: 'shutterspeed',
    deviceProp: 'ShutterSpeed',
    labelTh: 'ความเร็วชัตเตอร์',
    hintTh: 'ตู้ถ่ายนิ่งแนะนำ 1/125–1/250 เพื่อลดภาพเบลอ',
  },
  {
    key: 'aperture',
    envKey: 'DSLR_APERTURE',
    digicamParam: 'f-number',
    deviceProp: 'FNumber',
    labelTh: 'รูรับแสง (f-number)',
    hintTh: 'f ต่ำ = สว่างกว่า / ฉากหลังเบลอ; f สูง = ชัดลึก',
  },
  {
    key: 'exposureComp',
    envKey: 'DSLR_EXPOSURE_COMP',
    digicamParam: 'exposurecompensation',
    deviceProp: 'ExposureCompensation',
    labelTh: 'ชดเชยแสง (EV)',
    hintTh: 'ภาพมืดเกินไป → เพิ่มค่าบวก; สว่างเกิน → ติดลบ',
  },
  {
    key: 'whiteBalance',
    envKey: 'DSLR_WHITE_BALANCE',
    digicamParam: 'whitebalance',
    deviceProp: 'WhiteBalance',
    labelTh: 'ไวท์บาลานซ์',
    hintTh: 'Auto ใช้ได้ทั่วไป; แสงวอร์มคาเฟ่ลอง Daylight/Cloudy',
  },
];

/** Safe curated options when the camera does not return a Values list. */
export const CAMERA_SETTING_FALLBACKS = {
  iso: ['100', '200', '400', '800', '1600', '3200'],
  shutterSpeed: [
    '1/60',
    '1/80',
    '1/100',
    '1/125',
    '1/160',
    '1/200',
    '1/250',
    '1/320',
    '1/400',
    '1/500',
    '1/800',
    '1/1000',
  ],
  aperture: ['f/3.5', 'f/4', 'f/4.5', 'f/5', 'f/5.6', 'f/6.3', 'f/8', 'f/9', 'f/11'],
  exposureComp: ['-2', '-1.7', '-1.3', '-1', '-0.7', '-0.3', '0', '0.3', '0.7', '1', '1.3', '1.7', '2'],
  whiteBalance: ['Auto', 'Daylight', 'Cloudy', 'Shade', 'Tungsten', 'Fluorescent', 'Flash'],
};

export function fieldByKey(key) {
  return CAMERA_SETTING_FIELDS.find((f) => f.key === key) || null;
}

export function parsePropertyListText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed || trimmed === '?' || /^none$/i.test(trimmed) || /^ok$/i.test(trimmed)) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v ?? '').trim()).filter(Boolean);
      }
    } catch {
      // fall through
    }
  }
  return trimmed
    .split(/[\r\n,;|]+/)
    .map((s) => s.trim())
    .filter((s) => s && s !== '?' && !/^ok$/i.test(s) && !/^none$/i.test(s));
}

export function normalizePropertyValue(raw) {
  const cleaned = String(raw ?? '').trim();
  if (!cleaned || cleaned === '?' || /^none$/i.test(cleaned) || /^n\/?a$/i.test(cleaned)) return '';
  return cleaned;
}

/** Reject empty / path / control chars; keep digiCam-friendly tokens like 1/125 or f/5.6. */
export function sanitizeCameraSettingValue(raw, { maxLen = 48 } = {}) {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n\0]/g, '')
    .trim()
    .slice(0, maxLen);
  if (!cleaned) return '';
  if (/[<>`$;|&]/.test(cleaned)) {
    throw Object.assign(new Error('invalid_camera_setting_value'), { status: 400 });
  }
  return cleaned;
}

export function readConfiguredCameraSettings(env = process.env) {
  const out = {};
  for (const field of CAMERA_SETTING_FIELDS) {
    out[field.key] = normalizePropertyValue(env[field.envKey] || '');
  }
  return out;
}

export function hasAnyConfiguredCameraSettings(env = process.env) {
  return Object.values(readConfiguredCameraSettings(env)).some(Boolean);
}

/**
 * Best-effort apply of saved DSLR_* values (Local Setup) onto the live adapter.
 * Safe to call on Bridge boot; skips when nothing saved or adapter missing.
 */
export async function applyConfiguredCameraSettingsBestEffort({
  dslrAdapter,
  env = process.env,
  reason = 'manual',
} = {}) {
  const values = readConfiguredCameraSettings(env);
  if (!Object.values(values).some(Boolean)) {
    return { ok: true, skipped: true, reason: 'no_saved_settings', values };
  }
  if (!dslrAdapter || typeof dslrAdapter.applyCameraSettings !== 'function') {
    return { ok: false, skipped: true, reason: 'no_adapter', values };
  }
  try {
    const apply = await dslrAdapter.applyCameraSettings(values);
    return {
      ok: Boolean(apply?.ok),
      skipped: false,
      reason: String(reason || 'manual'),
      values,
      apply,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      reason: String(reason || 'manual'),
      values,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Absolute delays from Bridge listen (ms). Covers digiCam warm-up and daemon /health ~12s. */
export const DEFAULT_CAMERA_SETTINGS_STARTUP_DELAYS_MS = [4500, 12000, 25000, 45000, 60000];

/**
 * Retries saved DSLR_* apply on boot + re-applies after digiCam↔headless provider switches.
 * Keeps an in-memory lastApply snapshot for Local Setup / telemetry.
 */
export function createCameraSettingsApplyScheduler({
  delaysMs = DEFAULT_CAMERA_SETTINGS_STARTUP_DELAYS_MS,
  providerDebounceMs = 5000,
  applyFn = applyConfiguredCameraSettingsBestEffort,
  now = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let lastApply = null;
  let stopped = false;
  let startupSucceeded = false;
  let sessionNeedsApply = true;
  let startupTimers = [];
  let providerDebounceTimer = null;
  let applyChain = Promise.resolve();

  function snapshotFromResult(result, { attempt = null, provider = null } = {}) {
    lastApply = {
      at: new Date(now()).toISOString(),
      ok: Boolean(result?.ok),
      skipped: Boolean(result?.skipped),
      reason: result?.reason || null,
      attempt: attempt == null ? null : Number(attempt),
      provider: provider || null,
      error: result?.error || result?.apply?.error || null,
      values: result?.values || null,
    };
    return lastApply;
  }

  function getLastApply() {
    return lastApply;
  }

  function recordManualApply(result, provider = null) {
    const snap = snapshotFromResult(result, { attempt: null, provider });
    if (result?.ok && !result?.skipped) {
      sessionNeedsApply = false;
    }
    return snap;
  }

  /** Request another one-shot apply before the next Live View / capture (new guest, welcome, etc.). */
  function markSessionNeedsApply() {
    sessionNeedsApply = true;
  }

  function clearStartupTimers() {
    for (const id of startupTimers) clearTimeoutFn(id);
    startupTimers = [];
  }

  function stop() {
    stopped = true;
    clearStartupTimers();
    if (providerDebounceTimer != null) {
      clearTimeoutFn(providerDebounceTimer);
      providerDebounceTimer = null;
    }
  }

  function enqueue(job) {
    applyChain = applyChain.then(job, job);
    return applyChain;
  }

  async function runOnce({ getAdapter, getEnv, reason, attempt }) {
    if (stopped) return null;
    const dslrAdapter = typeof getAdapter === 'function' ? getAdapter() : getAdapter;
    const env = typeof getEnv === 'function' ? getEnv() : getEnv;
    const result = await applyFn({ dslrAdapter, env, reason });
    const provider = typeof dslrAdapter?.getProvider === 'function' ? dslrAdapter.getProvider() : null;
    const snapshot = snapshotFromResult(result, { attempt, provider });
    if (result.ok && !result.skipped) {
      startupSucceeded = true;
      sessionNeedsApply = false;
    }
    return { result, snapshot };
  }

  /**
   * One-shot apply before first LV/capture in a guest window.
   * Skips when nothing saved or already applied since the last markSessionNeedsApply().
   */
  function ensureSessionApply({ getAdapter, getEnv, onResult, reason = 'session_preflight' } = {}) {
    if (stopped) return Promise.resolve(null);
    return enqueue(async () => {
      if (stopped) return null;
      const env = typeof getEnv === 'function' ? getEnv() : getEnv;
      if (!hasAnyConfiguredCameraSettings(env || {})) {
        sessionNeedsApply = false;
        return {
          result: { ok: true, skipped: true, reason: 'no_saved_settings', values: {} },
          snapshot: lastApply,
        };
      }
      if (!sessionNeedsApply) {
        return {
          result: {
            ok: true,
            skipped: true,
            reason: 'already_applied_this_session',
            values: readConfiguredCameraSettings(env || {}),
          },
          snapshot: lastApply,
        };
      }
      // Claim before await so parallel LV+capture do not double-apply.
      sessionNeedsApply = false;
      const outcome = await runOnce({
        getAdapter,
        getEnv,
        reason: String(reason || 'session_preflight'),
        attempt: null,
      });
      if (
        outcome &&
        ((!outcome.result.ok && !outcome.result.skipped) || outcome.result.reason === 'no_adapter')
      ) {
        // Allow another try later in the same guest window after failure / missing adapter.
        sessionNeedsApply = true;
      }
      if (outcome && typeof onResult === 'function' && !outcome.result.skipped) {
        try {
          onResult(outcome);
        } catch {
          // ignore
        }
      }
      return outcome;
    });
  }

  function scheduleStartupRetries({ getAdapter, getEnv, onResult } = {}) {
    if (stopped) return;
    clearStartupTimers();
    startupSucceeded = false;
    const delays = (Array.isArray(delaysMs) ? delaysMs : DEFAULT_CAMERA_SETTINGS_STARTUP_DELAYS_MS)
      .map((n) => Math.max(0, Number(n) || 0))
      .filter((n, i, arr) => arr.indexOf(n) === i)
      .sort((a, b) => a - b);
    delays.forEach((delay, index) => {
      const attempt = index + 1;
      const id = setTimeoutFn(() =>
        enqueue(async () => {
          if (stopped || startupSucceeded) return;
          const env = typeof getEnv === 'function' ? getEnv() : getEnv;
          if (!hasAnyConfiguredCameraSettings(env || {})) {
            startupSucceeded = true;
            if (attempt === 1) {
              snapshotFromResult(
                { ok: true, skipped: true, reason: 'no_saved_settings', values: {} },
                { attempt, provider: null },
              );
            }
            return;
          }
          const outcome = await runOnce({
            getAdapter,
            getEnv,
            reason: 'bridge_startup',
            attempt,
          });
          if (!outcome) return;
          if (typeof onResult === 'function') {
            try {
              onResult(outcome);
            } catch {
              // ignore listener errors
            }
          }
          // Permanent skip (no adapter yet) keeps retrying; no_saved handled above.
          if (outcome.result.skipped && outcome.result.reason === 'no_saved_settings') {
            startupSucceeded = true;
          }
        }),
      );
      if (id && typeof id.unref === 'function') id.unref();
      startupTimers.push(id);
    });
  }

  function notifyProviderChanged({ previous, next, getAdapter, getEnv, onResult } = {}) {
    if (stopped) return;
    if (!previous || !next || previous === next) return;
    sessionNeedsApply = true;
    const env = typeof getEnv === 'function' ? getEnv() : getEnv;
    if (!hasAnyConfiguredCameraSettings(env || {})) return;

    if (providerDebounceTimer != null) {
      clearTimeoutFn(providerDebounceTimer);
      providerDebounceTimer = null;
    }
    providerDebounceTimer = setTimeoutFn(
      () => {
        providerDebounceTimer = null;
        return enqueue(async () => {
          if (stopped) return;
          const outcome = await runOnce({
            getAdapter,
            getEnv,
            reason: 'provider_switch',
            attempt: null,
          });
          if (!outcome || outcome.result.skipped) return;
          if (typeof onResult === 'function') {
            try {
              onResult(outcome);
            } catch {
              // ignore
            }
          }
        });
      },
      Math.max(0, Number(providerDebounceMs) || 0),
    );
    if (providerDebounceTimer && typeof providerDebounceTimer.unref === 'function') {
      providerDebounceTimer.unref();
    }
  }

  return {
    getLastApply,
    recordManualApply,
    markSessionNeedsApply,
    ensureSessionApply,
    scheduleStartupRetries,
    notifyProviderChanged,
    stop,
  };
}

export function buildCameraSettingsPatchFromBody(body = {}) {
  const patch = {};
  for (const field of CAMERA_SETTING_FIELDS) {
    if (body[field.key] === undefined && body[field.envKey] === undefined) continue;
    const raw = body[field.key] !== undefined ? body[field.key] : body[field.envKey];
    patch[field.key] = sanitizeCameraSettingValue(raw);
  }
  return patch;
}

export function mergeOptions(current, available, fallbackKey) {
  const set = new Set();
  for (const v of available || []) {
    const n = normalizePropertyValue(v);
    if (n) set.add(n);
  }
  if (set.size === 0) {
    for (const v of CAMERA_SETTING_FALLBACKS[fallbackKey] || []) set.add(v);
  }
  const cur = normalizePropertyValue(current);
  if (cur) set.add(cur);
  return Array.from(set);
}
