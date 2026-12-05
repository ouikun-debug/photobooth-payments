import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function loadLocalEnv() {
  const envPath = path.join(repoRoot, '.env');
  const map = {};
  if (!fs.existsSync(envPath)) return map;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx > 0) {
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed
        .slice(idx + 1)
        .trim()
        .replace(/^["']|["']$/g, '');
      map[k] = v;
    }
  }
  return map;
}

const fileEnv = loadLocalEnv();
const centralUrl = (process.env.PUBLIC_BASE_URL || fileEnv.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const adminToken = process.env.ADMIN_TOKEN || fileEnv.ADMIN_TOKEN || '';
const channel = (process.env.RELEASE_CHANNEL || process.argv[2] || 'stable').trim().toLowerCase();
const releaseNotes = process.env.RELEASE_NOTES || process.argv[3] || '';

if (!centralUrl || !adminToken) {
  console.error('Set PUBLIC_BASE_URL and ADMIN_TOKEN in .env or environment before running release:publish.');
  process.exit(1);
}

// 1. Build fresh Windows Booth bundle (git-ignored release/photobooth-windows-booth.zip)
console.log('Packing Windows Booth bundle...');
execSync('node scripts/pack-windows-booth.mjs', { cwd: repoRoot, stdio: 'inherit' });

const zipPath = path.join(repoRoot, 'release/photobooth-windows-booth.zip');
const versionPath = path.join(repoRoot, 'release/photobooth-windows-booth/version.json');
const versionInfo = JSON.parse(fs.readFileSync(versionPath, 'utf8'));
const zipBuffer = fs.readFileSync(zipPath);
const localSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');

console.log(
  `Publishing v${versionInfo.version} (${versionInfo.commit || 'no-git'}) [${channel}] (${(zipBuffer.length / (1024 * 1024)).toFixed(2)} MB) to ${centralUrl} ...`,
);

const res = await fetch(`${centralUrl}/api/admin/releases`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${adminToken}`,
    'Content-Type': 'application/zip',
    'X-Release-Version': String(versionInfo.version),
    'X-Release-Channel': channel,
    'X-Release-Commit': String(versionInfo.commit || ''),
    'X-Release-Notes': encodeURIComponent(releaseNotes),
  },
  body: zipBuffer,
});

const payload = await res.json().catch(() => ({}));
if (!res.ok) {
  console.error('Publish failed:', res.status, payload);
  process.exit(1);
}

if (payload.release?.sha256 !== localSha256) {
  console.error('Checksum verification mismatch after upload!');
  process.exit(1);
}

console.log('Published successfully!');
console.log({
  id: payload.release.id,
  version: payload.release.version,
  channel: payload.release.channel,
  sha256: payload.release.sha256,
  sizeBytes: payload.release.sizeBytes,
  oneLineInstall: `irm ${centralUrl}/install.ps1 | iex`,
});
