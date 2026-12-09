import fs from 'node:fs';
import path from 'node:path';
import { assertSafeCentralUrl } from './central-client.mjs';

const BOOTH_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const PIN_RE = /^[0-9]{4,8}$/;

export const EDITABLE_ENV_KEYS = [
  'CENTRAL_API_URL',
  'BOOTH_ID',
  'BOOTH_TOKEN',
  'LOCAL_PORT',
  'BRIDGE_DATA_DIR',
  'PRINTER_NAME',
  'PRINT_DRY_RUN',
  'DSLR_API_URL',
  'DSLR_HEADLESS_URL',
  'DSLR_PROVIDER',
  'DSLR_CAPTURE_DIR',
  'DSLR_CAPTURE_CMD',
  'DSLR_CAPTURE_MODE',
  'DSLR_ISO',
  'DSLR_SHUTTER_SPEED',
  'DSLR_APERTURE',
  'DSLR_EXPOSURE_COMP',
  'DSLR_WHITE_BALANCE',
  'BROWSER_PATH',
  'KIOSK_SCALE_FACTOR',
  'BOOTH_BUNDLE_URL',
  'SETUP_PIN',
  'AUTO_OTA_UPDATE',
  'CF_TUNNEL_AUTO',
  'CF_TUNNEL_TOKEN',
  'CF_TUNNEL_PUBLIC_URL',
  'CF_REMOTE_TARGET',
  'CF_REMOTE_HOST',
  'CF_SSH_TUNNEL_TOKEN',
  'CF_SSH_HOSTNAME',
];

export function maskSecret(value) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  return `${'•'.repeat(8)}${s.slice(-4)}`;
}

export function parseEnvText(text) {
  const out = {};
  const lines = String(text || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

function formatEnvValue(value) {
  const clean = String(value ?? '')
    .replace(/[\r\n]/g, '')
    .trim();
  if (!clean) return '';
  if (/[\s#]/.test(clean)) {
    return `"${clean.replace(/"/g, '\\"')}"`;
  }
  return clean;
}

function validateLoopbackDslrUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw Object.assign(new Error('invalid_dslr_api_url'), { status: 400 });
  }
  const host = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw Object.assign(new Error('dslr_api_url_must_be_loopback'), { status: 400 });
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function createEnvStore(envFilePath, initialEnv = process.env) {
  const resolvedPath = path.resolve(envFilePath);

  function readMerged() {
    const fromFile = fs.existsSync(resolvedPath) ? parseEnvText(fs.readFileSync(resolvedPath, 'utf8')) : {};
    const merged = {};
    for (const key of EDITABLE_ENV_KEYS) {
      merged[key] = fromFile[key] !== undefined ? fromFile[key] : String(initialEnv[key] ?? '');
    }
    if (!merged.CENTRAL_API_URL) {
      merged.CENTRAL_API_URL = 'https://photobooth.betweensunandmoon.coffee';
    }
    if (!merged.LOCAL_PORT) {
      merged.LOCAL_PORT = '8181';
    }
    if (!merged.BRIDGE_DATA_DIR) {
      merged.BRIDGE_DATA_DIR = './data/bridge';
    }
    if (!merged.DSLR_API_URL) {
      merged.DSLR_API_URL = 'http://127.0.0.1:5513';
    }
    if (!merged.DSLR_HEADLESS_URL) {
      merged.DSLR_HEADLESS_URL = 'http://127.0.0.1:5514';
    }
    if (!merged.DSLR_PROVIDER) {
      merged.DSLR_PROVIDER = 'auto';
    }
    if (!merged.DSLR_CAPTURE_MODE) {
      merged.DSLR_CAPTURE_MODE = 'Capture';
    }
    if (!merged.PRINT_DRY_RUN) {
      merged.PRINT_DRY_RUN = 'false';
    }
    if (!merged.AUTO_OTA_UPDATE) {
      merged.AUTO_OTA_UPDATE = 'true';
    }
    if (!merged.CF_TUNNEL_AUTO) {
      merged.CF_TUNNEL_AUTO = 'true';
    }
    if (!merged.CF_REMOTE_TARGET) {
      merged.CF_REMOTE_TARGET = 'auto';
    }
    return merged;
  }

  function validateAndSave(patch) {
    const current = readMerged();
    const next = { ...current };

    if (patch.centralApiUrl !== undefined) {
      const rawUrl = String(patch.centralApiUrl || '').trim();
      try {
        next.CENTRAL_API_URL = assertSafeCentralUrl(rawUrl);
      } catch {
        throw Object.assign(new Error('invalid_central_api_url'), { status: 400 });
      }
    }

    if (patch.boothId !== undefined) {
      const bid = String(patch.boothId || '')
        .trim()
        .toLowerCase();
      if (!BOOTH_ID_RE.test(bid)) {
        throw Object.assign(new Error('invalid_booth_id'), { status: 400 });
      }
      next.BOOTH_ID = bid;
    }

    if (patch.boothToken !== undefined) {
      const tok = String(patch.boothToken || '').trim();
      if (tok) {
        if (tok.length < 12 || tok.length > 256) {
          throw Object.assign(new Error('invalid_booth_token'), { status: 400 });
        }
        next.BOOTH_TOKEN = tok;
      }
    }

    if (patch.printerName !== undefined) {
      next.PRINTER_NAME = String(patch.printerName || '')
        .replace(/[`$"'\\\r\n]/g, '')
        .trim()
        .slice(0, 160);
    }

    if (patch.printDryRun !== undefined) {
      next.PRINT_DRY_RUN = patch.printDryRun ? 'true' : 'false';
    }

    if (patch.dslrApiUrl !== undefined) {
      next.DSLR_API_URL = validateLoopbackDslrUrl(patch.dslrApiUrl);
    }

    if (patch.dslrCaptureDir !== undefined) {
      next.DSLR_CAPTURE_DIR = String(patch.dslrCaptureDir || '')
        .replace(/[\r\n]/g, '')
        .trim()
        .slice(0, 260);
    }

    if (patch.dslrCaptureCmd !== undefined) {
      next.DSLR_CAPTURE_CMD = String(patch.dslrCaptureCmd || '')
        .replace(/[\r\n]/g, '')
        .trim()
        .slice(0, 400);
    }

    if (patch.dslrCaptureMode !== undefined) {
      const mode = String(patch.dslrCaptureMode || '').trim();
      next.DSLR_CAPTURE_MODE = mode === 'CaptureNoAf' ? 'CaptureNoAf' : 'Capture';
    }

    const exposureEnvMap = [
      ['dslrIso', 'DSLR_ISO'],
      ['dslrShutterSpeed', 'DSLR_SHUTTER_SPEED'],
      ['dslrAperture', 'DSLR_APERTURE'],
      ['dslrExposureComp', 'DSLR_EXPOSURE_COMP'],
      ['dslrWhiteBalance', 'DSLR_WHITE_BALANCE'],
    ];
    for (const [patchKey, envKey] of exposureEnvMap) {
      if (patch[patchKey] !== undefined) {
        next[envKey] = String(patch[patchKey] || '')
          .replace(/[\r\n<>`$;|&]/g, '')
          .trim()
          .slice(0, 48);
      }
    }

    if (patch.browserPath !== undefined) {
      next.BROWSER_PATH = String(patch.browserPath || '')
        .replace(/[\r\n]/g, '')
        .trim()
        .slice(0, 260);
    }

    if (patch.kioskScaleFactor !== undefined) {
      const rawScale = String(patch.kioskScaleFactor || '').trim();
      if (!rawScale) {
        next.KIOSK_SCALE_FACTOR = '';
      } else {
        const num = Number(rawScale);
        if (!Number.isFinite(num) || num < 0.5 || num > 2.5) {
          throw Object.assign(new Error('invalid_kiosk_scale_factor'), { status: 400 });
        }
        next.KIOSK_SCALE_FACTOR = String(num);
      }
    }

    if (patch.boothBundleUrl !== undefined) {
      const rawBundle = String(patch.boothBundleUrl || '').trim();
      if (rawBundle && !/^https:\/\//i.test(rawBundle)) {
        throw Object.assign(new Error('invalid_booth_bundle_url'), { status: 400 });
      }
      next.BOOTH_BUNDLE_URL = rawBundle.slice(0, 400);
    }

    if (patch.setupPin !== undefined) {
      const rawPin = String(patch.setupPin || '').trim();
      if (rawPin) {
        if (!PIN_RE.test(rawPin)) {
          throw Object.assign(new Error('invalid_setup_pin'), { status: 400 });
        }
        next.SETUP_PIN = rawPin;
      }
    }

    if (patch.autoOtaUpdate !== undefined) {
      next.AUTO_OTA_UPDATE = patch.autoOtaUpdate ? 'true' : 'false';
    }

    if (patch.cfTunnelAuto !== undefined) {
      next.CF_TUNNEL_AUTO = patch.cfTunnelAuto ? 'true' : 'false';
    }

    if (patch.cfTunnelToken !== undefined) {
      const rawTok = String(patch.cfTunnelToken || '').trim();
      if (rawTok === '__CLEAR__') {
        next.CF_TUNNEL_TOKEN = '';
      } else if (rawTok) {
        if (rawTok.length < 16 || rawTok.length > 2048 || /[\r\n\s]/.test(rawTok)) {
          throw Object.assign(new Error('invalid_cf_tunnel_token'), { status: 400 });
        }
        next.CF_TUNNEL_TOKEN = rawTok;
      }
    }

    if (patch.cfTunnelPublicUrl !== undefined) {
      const rawUrl = String(patch.cfTunnelPublicUrl || '').trim();
      if (rawUrl && !/^https:\/\//i.test(rawUrl)) {
        throw Object.assign(new Error('invalid_cf_tunnel_public_url'), { status: 400 });
      }
      next.CF_TUNNEL_PUBLIC_URL = rawUrl.replace(/\/+$/, '').slice(0, 220);
    }

    if (patch.cfRemoteTarget !== undefined) {
      const rawTarget = String(patch.cfRemoteTarget || '')
        .trim()
        .toLowerCase();
      if (
        !rawTarget ||
        rawTarget === 'auto' ||
        rawTarget === 'off' ||
        /^(ssh|rdp|tcp):\/\/(127\.0\.0\.1|localhost):\d{1,5}$/i.test(rawTarget)
      ) {
        next.CF_REMOTE_TARGET = rawTarget || 'auto';
      } else {
        throw Object.assign(new Error('invalid_cf_remote_target'), { status: 400 });
      }
    }

    if (patch.cfRemoteHost !== undefined) {
      const rawHost = String(patch.cfRemoteHost || '')
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .trim()
        .toLowerCase();
      if (rawHost && !/^[a-z0-9.-]{3,180}$/.test(rawHost)) {
        throw Object.assign(new Error('invalid_cf_remote_host'), { status: 400 });
      }
      next.CF_REMOTE_HOST = rawHost;
    }

    if (patch.cfSshTunnelToken !== undefined) {
      const rawTok = String(patch.cfSshTunnelToken || '').trim();
      if (rawTok === '__CLEAR__') {
        next.CF_SSH_TUNNEL_TOKEN = '';
      } else if (rawTok) {
        if (rawTok.length < 16 || rawTok.length > 2048 || /[\r\n\s]/.test(rawTok)) {
          throw Object.assign(new Error('invalid_cf_ssh_tunnel_token'), { status: 400 });
        }
        next.CF_SSH_TUNNEL_TOKEN = rawTok;
      }
    }

    if (patch.cfSshHostname !== undefined) {
      const rawHost = String(patch.cfSshHostname || '')
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .trim()
        .toLowerCase();
      if (rawHost && !/^[a-z0-9.-]{3,180}$/.test(rawHost)) {
        throw Object.assign(new Error('invalid_cf_ssh_hostname'), { status: 400 });
      }
      next.CF_SSH_HOSTNAME = rawHost;
    }

    const requiresKioskRestart =
      next.BROWSER_PATH !== current.BROWSER_PATH || next.KIOSK_SCALE_FACTOR !== current.KIOSK_SCALE_FACTOR;

    // Write UTF-8 without BOM atomically
    const existingRaw = fs.existsSync(resolvedPath)
      ? parseEnvText(fs.readFileSync(resolvedPath, 'utf8'))
      : {};
    const extraKeys = Object.keys(existingRaw).filter((k) => !EDITABLE_ENV_KEYS.includes(k));

    const lines = [
      '# Photo Booth Windows Agent Configuration (managed via Local Setup UI or .env.agent)',
      `CENTRAL_API_URL=${formatEnvValue(next.CENTRAL_API_URL)}`,
      `BOOTH_ID=${formatEnvValue(next.BOOTH_ID)}`,
      `BOOTH_TOKEN=${formatEnvValue(next.BOOTH_TOKEN)}`,
      `LOCAL_PORT=${formatEnvValue(next.LOCAL_PORT)}`,
      `BRIDGE_DATA_DIR=${formatEnvValue(next.BRIDGE_DATA_DIR)}`,
      '',
      '# Printer & Test Mode',
      `PRINTER_NAME=${formatEnvValue(next.PRINTER_NAME)}`,
      `PRINT_DRY_RUN=${next.PRINT_DRY_RUN === 'true' ? 'true' : 'false'}`,
      '',
      '# Optional USB DSLR Adapter (loopback only)',
      `DSLR_API_URL=${formatEnvValue(next.DSLR_API_URL)}`,
      `DSLR_HEADLESS_URL=${formatEnvValue(next.DSLR_HEADLESS_URL || 'http://127.0.0.1:5514')}`,
      `DSLR_PROVIDER=${formatEnvValue(next.DSLR_PROVIDER || 'auto')}`,
      `DSLR_CAPTURE_DIR=${formatEnvValue(next.DSLR_CAPTURE_DIR)}`,
      `DSLR_CAPTURE_CMD=${formatEnvValue(next.DSLR_CAPTURE_CMD)}`,
      `DSLR_CAPTURE_MODE=${formatEnvValue(next.DSLR_CAPTURE_MODE || 'Capture')}`,
      `DSLR_ISO=${formatEnvValue(next.DSLR_ISO || '')}`,
      `DSLR_SHUTTER_SPEED=${formatEnvValue(next.DSLR_SHUTTER_SPEED || '')}`,
      `DSLR_APERTURE=${formatEnvValue(next.DSLR_APERTURE || '')}`,
      `DSLR_EXPOSURE_COMP=${formatEnvValue(next.DSLR_EXPOSURE_COMP || '')}`,
      `DSLR_WHITE_BALANCE=${formatEnvValue(next.DSLR_WHITE_BALANCE || '')}`,
      '',
      '# Kiosk Display, Local Setup PIN & Domain OTA',
      `BROWSER_PATH=${formatEnvValue(next.BROWSER_PATH)}`,
      `KIOSK_SCALE_FACTOR=${formatEnvValue(next.KIOSK_SCALE_FACTOR)}`,
      `BOOTH_BUNDLE_URL=${formatEnvValue(next.BOOTH_BUNDLE_URL)}`,
      `SETUP_PIN=${formatEnvValue(next.SETUP_PIN)}`,
      `AUTO_OTA_UPDATE=${next.AUTO_OTA_UPDATE === 'true' ? 'true' : 'false'}`,
      '',
      '# Optional Cloudflare Tunnel (Auto-run when cloudflared is installed)',
      `CF_TUNNEL_AUTO=${next.CF_TUNNEL_AUTO === 'false' ? 'false' : 'true'}`,
      `CF_TUNNEL_TOKEN=${formatEnvValue(next.CF_TUNNEL_TOKEN)}`,
      `CF_TUNNEL_PUBLIC_URL=${formatEnvValue(next.CF_TUNNEL_PUBLIC_URL)}`,
      `CF_REMOTE_TARGET=${formatEnvValue(next.CF_REMOTE_TARGET || 'auto')}`,
      `CF_REMOTE_HOST=${formatEnvValue(next.CF_REMOTE_HOST)}`,
      `CF_SSH_TUNNEL_TOKEN=${formatEnvValue(next.CF_SSH_TUNNEL_TOKEN)}`,
      `CF_SSH_HOSTNAME=${formatEnvValue(next.CF_SSH_HOSTNAME)}`,
    ];

    if (extraKeys.length > 0) {
      lines.push('', '# Additional preserved keys');
      for (const k of extraKeys) {
        lines.push(`${k}=${formatEnvValue(existingRaw[k])}`);
      }
    }

    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    const tmpPath = `${resolvedPath}.tmp`;
    fs.writeFileSync(tmpPath, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, resolvedPath);

    // Sync into process.env so child processes/tools see updated values
    for (const key of EDITABLE_ENV_KEYS) {
      process.env[key] = next[key];
    }

    return { env: next, requiresKioskRestart };
  }

  function toPublicConfig(env = readMerged()) {
    return {
      centralApiUrl: env.CENTRAL_API_URL,
      boothId: env.BOOTH_ID,
      hasBoothToken: Boolean(env.BOOTH_TOKEN),
      boothTokenMasked: maskSecret(env.BOOTH_TOKEN),
      localPort: Number(env.LOCAL_PORT || 8181),
      printerName: env.PRINTER_NAME,
      printDryRun: env.PRINT_DRY_RUN === 'true',
      dslrApiUrl: env.DSLR_API_URL,
      dslrHeadlessUrl: env.DSLR_HEADLESS_URL || 'http://127.0.0.1:5514',
      dslrProvider: env.DSLR_PROVIDER || 'auto',
      dslrCaptureDir: env.DSLR_CAPTURE_DIR,
      dslrCaptureCmd: env.DSLR_CAPTURE_CMD,
      dslrCaptureMode: env.DSLR_CAPTURE_MODE || 'Capture',
      dslrIso: env.DSLR_ISO || '',
      dslrShutterSpeed: env.DSLR_SHUTTER_SPEED || '',
      dslrAperture: env.DSLR_APERTURE || '',
      dslrExposureComp: env.DSLR_EXPOSURE_COMP || '',
      dslrWhiteBalance: env.DSLR_WHITE_BALANCE || '',
      browserPath: env.BROWSER_PATH,
      kioskScaleFactor: env.KIOSK_SCALE_FACTOR,
      boothBundleUrl: env.BOOTH_BUNDLE_URL,
      hasCustomPin: Boolean(env.SETUP_PIN),
      autoOtaUpdate: env.AUTO_OTA_UPDATE !== 'false',
      cfTunnelAuto: env.CF_TUNNEL_AUTO !== 'false',
      hasCfTunnelToken: Boolean(env.CF_TUNNEL_TOKEN),
      cfTunnelTokenMasked: maskSecret(env.CF_TUNNEL_TOKEN),
      cfTunnelPublicUrl: env.CF_TUNNEL_PUBLIC_URL || '',
      cfRemoteTarget: env.CF_REMOTE_TARGET || 'auto',
      cfRemoteHost: env.CF_REMOTE_HOST || '',
      hasCfSshTunnelToken: Boolean(env.CF_SSH_TUNNEL_TOKEN),
      cfSshTunnelTokenMasked: maskSecret(env.CF_SSH_TUNNEL_TOKEN),
      cfSshHostname: env.CF_SSH_HOSTNAME || '',
      envFilePath: resolvedPath,
    };
  }

  return {
    envFilePath: resolvedPath,
    readMerged,
    validateAndSave,
    toPublicConfig,
  };
}
