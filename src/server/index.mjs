import path from 'node:path';
import Stripe from 'stripe';
import { openDatabase } from './db.mjs';
import { createMediaStore } from './storage.mjs';
import { createMailer } from './mailer.mjs';
import { createCleanupWorker } from './cleanup.mjs';
import { createApp } from './app.mjs';

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';
const port = Number(process.env.PORT || 8080);
const databasePath = process.env.DATABASE_PATH || './data/photobooth.sqlite';
const mediaDir = process.env.MEDIA_DIR || path.join(path.dirname(path.resolve(databasePath)), 'media');
const releasesDir =
  process.env.RELEASES_DIR || path.join(path.dirname(path.resolve(databasePath)), 'releases');
const publicBaseUrl = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const stripeKey = process.env.STRIPE_SECRET_KEY || '';
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';
const adminToken = process.env.ADMIN_TOKEN || '';
const trustCloudflare = process.env.TRUST_CLOUDFLARE !== 'false';

if (!stripeKey || !webhookSecret || !adminToken || !publicBaseUrl) {
  throw new Error('Set STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, ADMIN_TOKEN, and PUBLIC_BASE_URL.');
}
if (isProd) {
  if (adminToken.length < 32 || adminToken.includes('replace-with')) {
    throw new Error('ADMIN_TOKEN must be a strong random secret (>= 32 characters) in production.');
  }
  if (!publicBaseUrl.startsWith('https://')) {
    throw new Error('PUBLIC_BASE_URL must start with https:// in production.');
  }
}

const db = openDatabase(databasePath);
const mediaStore = createMediaStore(mediaDir);
const stripe = new Stripe(stripeKey);
const mailer = createMailer({
  smtpUrl: process.env.SMTP_URL,
  resendApiKey: process.env.RESEND_API_KEY,
  emailFrom: process.env.EMAIL_FROM,
});

const app = createApp({
  db,
  stripe,
  mediaStore,
  mailer,
  config: {
    nodeEnv,
    publicBaseUrl,
    webhookSecret,
    adminToken,
    trustCloudflare,
    releasesDir,
    defaultPromptPayEmail: process.env.PROMPTPAY_RECEIPT_EMAIL || 'kiosk@photobooth.local',
  },
});

const cleanup = createCleanupWorker({ db, stripe, mediaStore });
cleanup.start();

const server = app.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ event: 'server_started', port, nodeEnv, databasePath, mediaDir }));
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ event: 'server_shutdown_start', signal }));
  cleanup.stop();
  app.closeRateLimiters();
  server.close(() => {
    try {
      mailer.close();
      db.close();
    } catch (err) {
      console.error('Error closing resources:', err.message);
    }
    console.log(JSON.stringify({ event: 'server_shutdown_complete', signal }));
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
