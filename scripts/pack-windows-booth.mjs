import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const releaseRoot = path.join(repoRoot, 'release');
const bundleDir = path.join(releaseRoot, 'photobooth-windows-booth');
const zipPath = path.join(releaseRoot, 'photobooth-windows-booth.zip');

function run(cmd, cwd = repoRoot) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

function getGitShortSha() {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

function copySafe(srcRel, destRel = srcRel) {
  const src = path.join(repoRoot, srcRel);
  const dest = path.join(bundleDir, destRel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required path for Windows bundle: ${srcRel}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(src, dest, { recursive: true });
  // Windows PowerShell 5.1 reads .ps1 files without a UTF-8 BOM using ANSI codepage (CP874/CP1252),
  // which corrupts Thai UTF-8 bytes (e.g. 0x94 in ด / —) into smart-quotes and causes fatal parse errors.
  if (dest.toLowerCase().endsWith('.ps1')) {
    const raw = fs.readFileSync(dest);
    if (!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf)) {
      fs.writeFileSync(dest, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]));
    }
  }
}

// 1. Build fresh Kiosk SPA
run('npm run build:kiosk');

// 2. Ensure lightweight Bridge dependencies (express only, zero native C++ addons)
run('npm ci --omit=dev', path.join(repoRoot, 'src/bridge'));

// 3. Prepare clean release directory
fs.rmSync(bundleDir, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(bundleDir, { recursive: true });

const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const versionInfo = {
  version: pkg.version || '1.0.0',
  commit: getGitShortSha(),
  builtAt: new Date().toISOString(),
};

// 4. Copy ONLY Windows Booth files (never copy .env, server code, SQLite, or secrets)
const filesToCopy = [
  'Setup-OneClick.bat',
  'Start-PhotoBooth.bat',
  'Update-PhotoBooth.bat',
  'Doctor-PhotoBooth.bat',
  'Install-AutoStart.bat',
  'Setup-CustomerCloudflare.bat',
  'Stop-PhotoBooth.bat',
  '.env.agent.example',
  'scripts/windows-bootstrap.ps1',
  'scripts/remote-ssh-tunnel.ps1',
  'scripts/openssh-heal.ps1',
  'scripts/lib/openssh-policy.ps1',
  'scripts/start-kiosk.ps1',
  'scripts/smoke-nikon-maid-phase-a.ps1',
  'scripts/smoke-nikon-maid-phase-b.ps1',
  'scripts/smoke-nikon-maid-field-soak.ps1',
  'scripts/harvest-msvc-runtime-x64.ps1',
  'dist/kiosk',
  'src/bridge',
  'native/camera-daemon',
  // MAID Type0003 thin ABI sources + build.ps1 (booth builds PbMaidCore.dll against local S-SDK; no Nikon binaries in OTA)
  'native/maid-core',
  'docs/DEPLOYMENT_AND_OPERATIONS_TH.md',
];

for (const item of filesToCopy) {
  copySafe(item);
}

// Ensure every bundled .ps1 has UTF-8 BOM (directory copies skip per-file BOM in copySafe).
function ensurePs1Bom(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      ensurePs1Bom(full);
      continue;
    }
    if (!ent.name.toLowerCase().endsWith('.ps1')) continue;
    const raw = fs.readFileSync(full);
    if (!(raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf)) {
      fs.writeFileSync(full, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]));
    }
  }
}
ensurePs1Bom(bundleDir);

// Optional prebuilt headless daemon (gitignored *.exe). Booth bootstrap can also csc-build from sources.
const prebuiltDaemon = path.join(repoRoot, 'native/camera-daemon/bin/pb-camera-daemon.exe');
if (fs.existsSync(prebuiltDaemon)) {
  const destDaemon = path.join(bundleDir, 'native/camera-daemon/bin/pb-camera-daemon.exe');
  fs.mkdirSync(path.dirname(destDaemon), { recursive: true });
  fs.copyFileSync(prebuiltDaemon, destDaemon);
  console.log('Included prebuilt pb-camera-daemon.exe');
} else {
  console.log(
    'No prebuilt pb-camera-daemon.exe — booth will compile via native/camera-daemon/build.ps1 when needed',
  );
}

// Offline OpenSSH ZIP (airgap) — require a real Win64 package, never README-only
const vendorOpenSsh = path.join(repoRoot, 'vendor', 'OpenSSH');
const vendorWin64 = path.join(vendorOpenSsh, 'OpenSSH-Win64.zip');
if (!fs.existsSync(vendorWin64) || fs.statSync(vendorWin64).size < 1_000_000) {
  throw new Error(
    'Missing vendor/OpenSSH/OpenSSH-Win64.zip (real offline package). Download from PowerShell/Win32-OpenSSH releases before pack:windows.',
  );
}
copySafe('vendor/OpenSSH');
console.log('Included offline OpenSSH vendor bundle (OpenSSH-Win64.zip)');

fs.writeFileSync(path.join(bundleDir, 'version.json'), `${JSON.stringify(versionInfo, null, 2)}\n`, 'utf8');

// 5. Create ZIP archive
if (process.platform === 'win32') {
  run(
    `powershell.exe -NoProfile -Command "Compress-Archive -Path '${bundleDir}\\*' -DestinationPath '${zipPath}' -Force"`,
  );
} else {
  run(`zip -qr "${zipPath}" photobooth-windows-booth`, releaseRoot);
}

const stat = fs.statSync(zipPath);
console.log('');
console.log('Windows Booth Bundle created successfully:');
console.log(`  Folder:  ${bundleDir}`);
console.log(`  Archive: ${zipPath} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)`);
console.log(`  Version: v${versionInfo.version} (${versionInfo.commit || 'no-git'})`);
