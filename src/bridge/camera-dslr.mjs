import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

function assertLoopbackUrl(rawUrl) {
  if (!rawUrl) return null;
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) {
    throw new Error('DSLR_API_URL must point to loopback (127.0.0.1 or localhost) only.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function findNewestImage(dir, afterMs) {
  if (!dir || !fs.existsSync(dir)) return null;
  const candidates = fs
    .readdirSync(dir)
    .filter((f) => /\.(jpe?g|png)$/i.test(f))
    .map((f) => {
      const full = path.join(dir, f);
      const stat = fs.statSync(full);
      return { full, mtimeMs: stat.mtimeMs };
    })
    .filter((entry) => entry.mtimeMs >= afterMs)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.full || null;
}

export function createDslrAdapter({
  dslrApiUrl = process.env.DSLR_API_URL || 'http://127.0.0.1:5513',
  dslrCaptureDir = process.env.DSLR_CAPTURE_DIR || '',
  dslrCaptureCmd = process.env.DSLR_CAPTURE_CMD || '',
} = {}) {
  const safeApiUrl = dslrApiUrl ? assertLoopbackUrl(dslrApiUrl) : null;

  async function checkReady() {
    if (dslrCaptureCmd) return { ready: true, mode: 'cli' };
    if (!safeApiUrl) return { ready: false, mode: 'none' };
    try {
      const res = await fetch(`${safeApiUrl}/?slc=get&param1=lastcaptured`, {
        signal: AbortSignal.timeout(2500),
      });
      return { ready: res.ok, mode: 'digicamcontrol' };
    } catch {
      return { ready: false, mode: 'digicamcontrol' };
    }
  }

  async function capturePhoto() {
    // Option A: Custom CLI command (e.g. CameraControlCmd.exe /capture /filename "{output}")
    if (dslrCaptureCmd) {
      const tmpFile = path.join(os.tmpdir(), `pb-dslr-${crypto.randomBytes(6).toString('hex')}.jpg`);
      const cmd = dslrCaptureCmd.replaceAll('{output}', tmpFile);
      await execAsync(cmd, { timeout: 15_000 });
      if (!fs.existsSync(tmpFile)) {
        throw new Error('dslr_cli_did_not_create_file');
      }
      const buf = fs.readFileSync(tmpFile);
      fs.unlinkSync(tmpFile);
      return {
        dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
        source: 'dslr-cli',
      };
    }

    // Option B: digiCamControl local HTTP Webserver (http://127.0.0.1:5513)
    if (!safeApiUrl) throw new Error('dslr_not_configured');
    const startedMs = Date.now() - 500;
    const captureRes = await fetch(`${safeApiUrl}/?CMD=Capture`, {
      signal: AbortSignal.timeout(12_000),
    });
    if (!captureRes.ok) {
      throw new Error(`dslr_http_${captureRes.status}`);
    }

    // Poll for captured file (either via digiCamControl preview endpoint or configured capture dir)
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (dslrCaptureDir) {
        const newest = findNewestImage(dslrCaptureDir, startedMs);
        if (newest) {
          const buf = fs.readFileSync(newest);
          return {
            dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
            source: 'digicamcontrol-dir',
          };
        }
      } else {
        const imgRes = await fetch(`${safeApiUrl}/image/preview.jpg`, {
          signal: AbortSignal.timeout(4000),
        }).catch(() => null);
        if (imgRes && imgRes.ok) {
          const buf = Buffer.from(await imgRes.arrayBuffer());
          if (buf.length > 2000) {
            return {
              dataUrl: `data:image/jpeg;base64,${buf.toString('base64')}`,
              source: 'digicamcontrol-http',
            };
          }
        }
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    throw new Error('dslr_capture_timeout');
  }

  return { checkReady, capturePhoto };
}
