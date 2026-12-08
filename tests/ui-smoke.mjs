#!/usr/bin/env node
/**
 * Playwright Desktop + iPhone (390×844) smoke for Admin + Kiosk built assets.
 * Run after `npm run build`. Exits 0 on pass.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function contentType(filePath) {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.js')) return 'text/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  if (filePath.endsWith('.png')) return 'image/png';
  if (filePath.endsWith('.woff2')) return 'font/woff2';
  return 'application/octet-stream';
}

function startStaticServer(rootDir, { apiHandler } = {}) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    if (urlPath.startsWith('/api/')) {
      if (apiHandler) {
        apiHandler(req, res, urlPath);
        return;
      }
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'api_unavailable_in_smoke' }));
      return;
    }
    let rel = urlPath === '/' ? '/index.html' : urlPath;
    const abs = path.normalize(path.join(rootDir, rel));
    if (!abs.startsWith(rootDir)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    fs.readFile(abs, (err, data) => {
      if (err) {
        // SPA fallback (never for /api — handled above)
        const index = path.join(rootDir, 'index.html');
        fs.readFile(index, (err2, html) => {
          if (err2) {
            res.writeHead(404).end('not found');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(html);
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': contentType(abs) });
      res.end(data);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function kioskSmokeApi(_req, res, urlPath) {
  res.setHeader('Content-Type', 'application/json');
  if (urlPath.startsWith('/api/bootstrap')) {
    res.writeHead(200);
    res.end(
      JSON.stringify({
        boothId: 'smoke',
        categories: [{ id: 'cat1', name: 'Smoke', priceSatang: 19900, extraPrintEnabled: false }],
        frames: [
          {
            id: 'frame1',
            categoryId: 'cat1',
            name: 'Smoke Frame',
            overlayUrl: '',
            canvasWidth: 600,
            canvasHeight: 1800,
            slots: [{ x: 40, y: 60, width: 520, height: 370, rotation: 0, photoIndex: 0 }],
          },
        ],
        config: {
          branding: {
            brandName: 'Smoke Booth',
            logoUrl: '',
            backgroundUrl: '',
            backgroundColor: '#faf6f0',
            primaryColor: '#18181b',
            secondaryColor: '#e11d48',
            textColor: '#18181b',
          },
          welcome: {
            title: 'Smoke Welcome',
            subtitle: 'UI smoke',
            startButtonText: 'Start',
            startButtonColor: '#18181b',
            startButtonPosition: 'bottom',
          },
          promoPopup: { enabled: false, title: '', body: '', imageUrl: '', ctaText: '' },
          tutorial: { enabled: false, steps: [] },
          studio: {
            countdownSeconds: 3,
            retakeEnabled: true,
            filtersEnabled: true,
            gifEnabled: false,
            cameraMode: 'webrtc',
            multiCameraMode: 'single',
            idleResetSeconds: 120,
          },
          printer: { enabled: false, paperProfile: '2x6', printerName: '' },
          download: { footerText: '', emailEnabled: false, retentionDays: 7 },
          security: {
            snapshotOnSessionEnabled: false,
            snapshotOnAbandonEnabled: false,
            retentionHours: 24,
            noticeText: '',
          },
          kioskUi: {
            themePreset: 'lobfon',
            layoutOrientation: 'landscape',
            buttonStyle: 'rounded',
            fontStyle: 'modern-sans',
            overlayOpacity: 18,
            touchAnywhereToStart: true,
            showWelcomeShowcase: true,
            showWelcomeText: true,
            showPriceBadge: true,
            soundEnabled: false,
            dateStampDefault: true,
          },
        },
      }),
    );
    return;
  }
  if (urlPath.startsWith('/api/readiness')) {
    res.writeHead(200);
    res.end(
      JSON.stringify({
        ready: true,
        centralReachable: true,
        dslrReachable: false,
        printerConfigured: false,
        cameraMode: 'webrtc',
        queuedUploads: 0,
        activeOrderId: null,
        reason: null,
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end(JSON.stringify({ error: 'not_found' }));
}

async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    console.error(
      'playwright is not installed — run: npm i -D playwright && npx playwright install chromium',
    );
    process.exit(2);
  }
}

async function smokePage(browser, baseUrl, label, viewport) {
  const page = await browser.newPage({ viewport });
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('requestfailed', (req) => {
    const failure = req.failure();
    failedRequests.push(`${req.url()} :: ${failure?.errorText || 'failed'}`);
  });

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.waitForTimeout(800);

  const overflowX = await page.evaluate(
    'document.documentElement.scrollWidth > document.documentElement.clientWidth + 1',
  );

  // Filter benign noise (missing API when static-hosted)
  const actionableConsole = consoleErrors.filter(
    (t) =>
      !/Failed to fetch|net::ERR_|401|403|404|503|Service Unavailable|Load failed|api_unavailable/i.test(t),
  );
  const actionableNetwork = failedRequests.filter((t) => !/\/api\//.test(t) && !/favicon/.test(t));

  assert.equal(pageErrors.length, 0, `${label} pageerrors: ${pageErrors.join(' | ')}`);
  assert.equal(actionableConsole.length, 0, `${label} console: ${actionableConsole.join(' | ')}`);
  assert.equal(actionableNetwork.length, 0, `${label} network: ${actionableNetwork.join(' | ')}`);
  assert.equal(overflowX, false, `${label} has horizontal overflow`);
  await page.close();
  console.log(`OK ${label} ${viewport.width}x${viewport.height}`);
}

async function main() {
  const adminDist = path.join(repoRoot, 'dist/admin');
  const kioskDist = path.join(repoRoot, 'dist/kiosk');
  assert.ok(fs.existsSync(path.join(adminDist, 'index.html')), 'dist/admin missing — run npm run build');
  assert.ok(fs.existsSync(path.join(kioskDist, 'index.html')), 'dist/kiosk missing — run npm run build');

  const { chromium } = await loadPlaywright();
  const adminSrv = await startStaticServer(adminDist);
  const kioskSrv = await startStaticServer(kioskDist, { apiHandler: kioskSmokeApi });

  const browser = await chromium.launch({ headless: true });
  try {
    const adminUrl = `http://127.0.0.1:${adminSrv.port}/`;
    const kioskUrl = `http://127.0.0.1:${kioskSrv.port}/`;
    await smokePage(browser, adminUrl, 'admin-desktop', { width: 1280, height: 800 });
    await smokePage(browser, adminUrl, 'admin-iphone', { width: 390, height: 844 });
    await smokePage(browser, kioskUrl, 'kiosk-desktop', { width: 1280, height: 800 });
    await smokePage(browser, kioskUrl, 'kiosk-iphone', { width: 390, height: 844 });
  } finally {
    await browser.close();
    adminSrv.server.close();
    kioskSrv.server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
