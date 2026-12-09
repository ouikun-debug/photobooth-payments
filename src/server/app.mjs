import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import { createAdminSessionManager, createBoothAuth, createRateLimiter, getClientIp } from './auth.mjs';
import { mountBeamWebhook, mountStripeWebhook } from './webhooks.mjs';
import { createAdminRouter } from './routes/admin.mjs';
import { createOwnersRouter } from './routes/owners.mjs';
import { createStorageAdminRouter } from './routes/storage-admin.mjs';
import { createTelemetryAdminRouter } from './routes/telemetry-admin.mjs';
import { createBoothRouter } from './routes/booth.mjs';
import { createPublicRouter } from './routes/public.mjs';
import { mountReleaseRoutes } from './routes/releases.mjs';
import { createAlertEngine } from './alerts.mjs';

export function createApp({
  db,
  stripe,
  mediaStore,
  mailer,
  backupManager = null,
  alertEngine = null,
  config,
}) {
  const resolvedAlertEngine = alertEngine || createAlertEngine({ db, config });
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  const trustCloudflare = Boolean(config.trustCloudflare);
  const publicBaseUrl = String(config.publicBaseUrl || '').replace(/\/+$/, '');
  const isProd = config.nodeEnv === 'production';

  // Global security headers
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isProd) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    if (!req.path.startsWith('/d/')) {
      // Admin uses Google Fonts + optional Cloudflare Web Analytics beacon.
      // Theme boot stays a same-origin /theme-boot.js (no script unsafe-inline).
      res.setHeader(
        'Content-Security-Policy',
        [
          "default-src 'self'",
          "img-src 'self' data: blob:",
          "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
          "font-src 'self' data: https://fonts.gstatic.com",
          "script-src 'self' https://static.cloudflareinsights.com",
          "connect-src 'self' https://cloudflareinsights.com",
          "manifest-src 'self'",
          "worker-src 'self'",
          "frame-ancestors 'none'",
        ].join('; '),
      );
    }
    next();
  });

  // Payment webhooks MUST be mounted before express.json() so signatures verify raw bytes
  mountStripeWebhook(app, {
    db,
    stripe,
    webhookSecret: config.webhookSecret,
    alertEngine: resolvedAlertEngine,
  });
  mountBeamWebhook(app, {
    db,
    beamEnv: config.beamEnv || {},
    alertEngine: resolvedAlertEngine,
  });

  // Default JSON body parser (upload routes mount larger route-specific parsers)
  const defaultJsonParser = express.json({ limit: '256kb' });
  app.use((req, res, next) => {
    if (
      (req.method === 'POST' || req.method === 'PATCH') &&
      /^\/api\/(admin\/(assets|releases|frames(\/[^/]+)?)|booths\/[^/]+\/(sessions|security-snapshots))$/.test(
        req.path,
      )
    ) {
      return next();
    }
    return defaultJsonParser(req, res, next);
  });

  const ipKey = (req) => getClientIp(req, { trustCloudflare });
  const rateLimitEnabled = config.enableRateLimit !== false;

  const loginLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 15,
    keyFn: ipKey,
    enabled: rateLimitEnabled,
  });
  const orderLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 45,
    keyFn: (req) => `booth:${req.params.boothId || ipKey(req)}`,
    enabled: rateLimitEnabled,
  });
  const publicLimiter = createRateLimiter({
    windowMs: 60_000,
    max: 120,
    keyFn: ipKey,
    enabled: rateLimitEnabled,
  });

  const adminAuth = createAdminSessionManager({
    adminToken: config.adminToken,
    db,
    secureCookie: config.secureCookie ?? isProd,
  });
  const boothAuth = createBoothAuth(db);

  // Mount API and public routes
  app.use(
    '/',
    createPublicRouter({
      db,
      mediaStore,
      mailer,
      publicLimiter,
      publicBaseUrl,
      buildInfo: config.buildInfo,
    }),
  );

  app.use(
    '/api/admin',
    createOwnersRouter({
      db,
      adminAuth,
      loginLimiter,
      publicBaseUrl,
    }),
  );

  app.use(
    '/api/admin',
    createStorageAdminRouter({
      db,
      adminAuth,
      mediaStore,
      backupManager,
      databasePath: config.databasePath,
      releasesDir: config.releasesDir,
      maxMediaGb: config.maxMediaGb ?? 150,
      backupIntervalHours: config.backupIntervalHours ?? 24,
    }),
  );

  app.use(
    '/api/admin',
    createTelemetryAdminRouter({
      db,
      adminAuth,
      alertEngine: resolvedAlertEngine,
    }),
  );

  app.use(
    '/api/admin',
    createAdminRouter({
      db,
      adminAuth,
      mediaStore,
      loginLimiter,
      publicBaseUrl,
    }),
  );

  app.use(
    '/api/booths/:boothId',
    createBoothRouter({
      db,
      stripe,
      boothAuth,
      mediaStore,
      mailer,
      orderLimiter,
      alertEngine: resolvedAlertEngine,
      publicBaseUrl,
      defaultPromptPayEmail: config.defaultPromptPayEmail,
      supportSshPublicKeys: config.supportSshPublicKeys,
      beamEnv: config.beamEnv || {},
    }),
  );

  // Mount Release Hub & One-Line Windows Bootstrap Script (/install.ps1, /api/admin/releases, /api/booths/:id/releases/*)
  mountReleaseRoutes(app, {
    db,
    adminAuth,
    boothAuth,
    loginLimiter,
    alertEngine: resolvedAlertEngine,
    releasesDir: config.releasesDir,
    publicBaseUrl,
    beamEnv: config.beamEnv || {},
  });

  // Serve built React Admin SPA from dist/admin (never expose kiosk on central server)
  const adminDistDir = path.resolve(config.adminDistDir || 'dist/admin');
  app.get(['/admin', '/admin/'], (_req, res) => res.redirect(302, '/'));
  if (fs.existsSync(adminDistDir)) {
    const compressedCache = new Map();
    const COMPRESSIBLE_EXTS = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest']);
    const CONTENT_TYPES = {
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.json': 'application/json; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
    };

    const serveCompressedStatic = (filePath, req, res, cacheControl) => {
      const ext = path.extname(filePath).toLowerCase();
      if (!COMPRESSIBLE_EXTS.has(ext) || !fs.existsSync(filePath)) return false;
      const ae = String(req.headers['accept-encoding'] || '');
      const encoding = ae.includes('br') ? 'br' : ae.includes('gzip') ? 'gzip' : null;
      if (!encoding) return false;

      const stat = fs.statSync(filePath);
      const cacheKey = `${filePath}:${stat.mtimeMs}:${encoding}`;
      let buf = compressedCache.get(cacheKey);
      if (!buf) {
        const raw = fs.readFileSync(filePath);
        buf =
          encoding === 'br'
            ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
            : zlib.gzipSync(raw, { level: 6 });
        if (compressedCache.size > 80) compressedCache.clear();
        compressedCache.set(cacheKey, buf);
      }
      res.setHeader('Content-Type', CONTENT_TYPES[ext] || 'application/octet-stream');
      res.setHeader('Content-Encoding', encoding);
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', cacheControl);
      res.send(buf);
      return true;
    };

    // Hashed Vite assets: 1-year immutable cache + br/gzip compression
    app.get('/assets/:file', (req, res, next) => {
      const safeName = path.basename(req.params.file || '');
      if (!safeName || safeName !== req.params.file) return res.status(404).end();
      const assetPath = path.join(adminDistDir, 'assets', safeName);
      if (!fs.existsSync(assetPath)) return next();
      if (serveCompressedStatic(assetPath, req, res, 'public, max-age=31536000, immutable')) return;
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      return res.sendFile(assetPath);
    });

    app.use(
      express.static(adminDistDir, {
        index: false,
        setHeaders(res, filePath) {
          const base = path.basename(filePath);
          if (base === 'sw.js' || base === 'index.html') {
            res.setHeader('Cache-Control', 'no-cache');
          } else if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            res.setHeader('Cache-Control', 'public, max-age=86400');
          }
        },
      }),
    );

    const indexPath = path.join(adminDistDir, 'index.html');
    app.get('/', (req, res) => {
      if (serveCompressedStatic(indexPath, req, res, 'no-cache')) return;
      res.setHeader('Cache-Control', 'no-cache');
      return res.sendFile(indexPath);
    });
  } else {
    app.get('/', (_req, res) =>
      res
        .status(503)
        .type('html')
        .send('<h1>Admin UI not built</h1><p>Run <code>npm run build</code> to build dist/admin.</p>'),
    );
  }

  // API 404 fallback
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found' }));

  // Global JSON error handler (handles malformed JSON, custom status errors, unexpected errors)
  app.use((err, req, res, _next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid_json' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload_too_large' });
    }
    const status = Number.isInteger(err?.status) ? err.status : 500;
    if (status >= 500) {
      console.error('Unhandled server error:', { path: req.path, method: req.method, error: err?.message });
    }
    return res.status(status).json({ error: status >= 500 ? 'internal_server_error' : err.message });
  });

  app.closeRateLimiters = () => {
    loginLimiter.close();
    orderLimiter.close();
    publicLimiter.close();
  };

  return app;
}
