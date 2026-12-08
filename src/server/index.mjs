import https from 'node:https';
import path from 'node:path';
import Stripe from 'stripe';
import { openDatabase } from './db.mjs';
import { createMediaStore } from './storage.mjs';
import { createBackupManager } from './backup.mjs';
import { createMailer } from './mailer.mjs';
import { createCleanupWorker } from './cleanup.mjs';
import { createAlertEngine } from './alerts.mjs';
import { createApp } from './app.mjs';

const nodeEnv = process.env.NODE_ENV || 'development';
const isProd = nodeEnv === 'production';
const port = Number(process.env.PORT || 8080);
const databasePath = process.env.DATABASE_PATH || './data/photobooth.sqlite';
const mediaDir = process.env.MEDIA_DIR || path.join(path.dirname(path.resolve(databasePath)), 'media');
const releasesDir =
  process.env.RELEASES_DIR || path.join(path.dirname(path.resolve(databasePath)), 'releases');
const backupsDir = process.env.BACKUPS_DIR || path.join(path.dirname(path.resolve(databasePath)), 'backups');
const maxMediaGb = Math.max(1, Number(process.env.MAX_MEDIA_GB || 150) || 150);
const backupIntervalHours = Math.max(1, Number(process.env.BACKUP_INTERVAL_HOURS || 24) || 24);
const backupRetentionCount = Math.max(1, Number(process.env.BACKUP_RETENTION_COUNT || 14) || 14);
const publicBaseUrl = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const stripeKey = process.env.STRIPE_SECRET_KEY || '';
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';
const adminToken = process.env.ADMIN_TOKEN || '';
const trustCloudflare = process.env.TRUST_CLOUDFLARE !== 'false';
const paymentProviderEnv = String(process.env.PAYMENT_PROVIDER || 'stripe')
  .trim()
  .toLowerCase();
const beamEnv = {
  PAYMENT_PROVIDER: paymentProviderEnv,
  BEAM_MERCHANT_ID: process.env.BEAM_MERCHANT_ID || '',
  BEAM_API_KEY: process.env.BEAM_API_KEY || '',
  BEAM_WEBHOOK_SECRET: process.env.BEAM_WEBHOOK_SECRET || '',
  BEAM_API_BASE_URL: process.env.BEAM_API_BASE_URL || '',
};

if (!adminToken || !publicBaseUrl) {
  throw new Error('Set ADMIN_TOKEN and PUBLIC_BASE_URL.');
}
if (paymentProviderEnv === 'beam') {
  if (!beamEnv.BEAM_MERCHANT_ID || !beamEnv.BEAM_API_KEY || !beamEnv.BEAM_WEBHOOK_SECRET) {
    throw new Error(
      'PAYMENT_PROVIDER=beam requires BEAM_MERCHANT_ID, BEAM_API_KEY, and BEAM_WEBHOOK_SECRET (or configure them in Admin after boot with Stripe keys present).',
    );
  }
} else if (!stripeKey || !webhookSecret) {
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
const backupManager = createBackupManager({ db, backupsDir, retentionCount: backupRetentionCount });
const alertEngine = createAlertEngine({
  db,
  config: {
    publicBaseUrl,
    vapidPublicKey: process.env.VAPID_PUBLIC_KEY,
    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY,
    vapidSubject: process.env.VAPID_SUBJECT,
  },
});
const stripeHttpAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 20,
  family: 4,
});
const stripe = stripeKey
  ? new Stripe(stripeKey, {
      httpAgent: stripeHttpAgent,
      timeout: 12_000,
      maxNetworkRetries: 1,
    })
  : null;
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
  backupManager,
  alertEngine,
  config: {
    nodeEnv,
    publicBaseUrl,
    webhookSecret,
    adminToken,
    trustCloudflare,
    databasePath,
    releasesDir,
    maxMediaGb,
    backupIntervalHours,
    defaultPromptPayEmail: process.env.PROMPTPAY_RECEIPT_EMAIL || 'kiosk@photobooth.local',
    supportSshPublicKeys: process.env.SUPPORT_SSH_PUBLIC_KEYS || '',
    beamEnv,
  },
});

const cleanup = createCleanupWorker({
  db,
  stripe,
  mediaStore,
  backupManager,
  alertEngine,
  maxMediaBytes: Math.round(maxMediaGb * 1024 * 1024 * 1024),
  backupIntervalHours,
  beamEnv,
});
cleanup.start();
// Run an initial background sweep & scheduled backup check 15s after startup
setTimeout(() => {
  cleanup.runOnce().catch((err) => console.error('Initial cleanup error:', err.message));
}, 15_000).unref();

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
      stripeHttpAgent.destroy();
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
