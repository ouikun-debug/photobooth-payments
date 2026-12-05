import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createAdminSessionManager, createBoothAuth, createRateLimiter, getClientIp } from './auth.mjs';
import { mountStripeWebhook } from './webhooks.mjs';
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
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    if (!req.path.startsWith('/d/')) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'",
      );
    }
    next();
  });

  // Stripe webhook MUST be mounted before express.json() so signature verifies raw bytes
  mountStripeWebhook(app, {
    db,
    stripe,
    webhookSecret: config.webhookSecret,
    alertEngine: resolvedAlertEngine,
  });

  // Default JSON body parser (upload routes mount larger route-specific parsers)
  const defaultJsonParser = express.json({ limit: '256kb' });
  app.use((req, res, next) => {
    if (
      (req.method === 'POST' || req.method === 'PATCH') &&
      /^\/api\/(admin\/(assets|releases|frames(\/[^/]+)?)|booths\/[^/]+\/sessions)$/.test(req.path)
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
    }),
  );

  // Mount Release Hub & One-Line Windows Bootstrap Script (/install.ps1, /api/admin/releases, /api/booths/:id/releases/*)
  mountReleaseRoutes(app, {
    db,
    adminAuth,
    boothAuth,
    releasesDir: config.releasesDir,
    publicBaseUrl,
  });

  // Serve built React Admin SPA from dist/admin (never expose kiosk on central server)
  const adminDistDir = path.resolve(config.adminDistDir || 'dist/admin');
  app.get(['/admin', '/admin/'], (_req, res) => res.redirect(302, '/'));
  if (fs.existsSync(adminDistDir)) {
    app.use(express.static(adminDistDir, { index: false }));
    app.get('/', (_req, res) => res.sendFile(path.join(adminDistDir, 'index.html')));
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
