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
