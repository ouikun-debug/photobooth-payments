import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { openDatabase } from '../src/server/db.mjs';
import { createMediaStore } from '../src/server/storage.mjs';
import { createBackupManager } from '../src/server/backup.mjs';
import { createApp } from '../src/server/app.mjs';
import { createCleanupWorker, enforceMediaQuota } from '../src/server/cleanup.mjs';
import { resolveServerBuildInfo } from '../src/server/routes/public.mjs';

// Valid 1x1 transparent PNG
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const ADMIN_TOKEN = 'test-admin-secret-token-with-more-than-32-chars-001';
const WEBHOOK_SECRET = 'whsec_test_secret';

function createMockStripe() {
  let seq = 0;
  const intents = new Map();

  return {
    intents,
    paymentIntents: {
      async create(params) {
        seq += 1;
        const id = `pi_test_${seq}`;
        const pi = {
          id,
          amount: params.amount,
          currency: params.currency,
          status: 'requires_action',
          metadata: params.metadata,
          next_action: {
            promptpay_display_qr_code: {
              image_url_png: `https://stripe.test/qr/${id}.png`,
              image_url_svg: `https://stripe.test/qr/${id}.svg`,
              data: `000201010212${id}`,
              hosted_instructions_url: `https://stripe.test/pay/${id}`,
            },
          },
        };
        intents.set(id, pi);
        return pi;
      },
      async cancel(id) {
        const pi = intents.get(id);
        if (!pi) throw new Error('no_such_intent');
        if (pi.status === 'succeeded') throw new Error('already_succeeded');
        pi.status = 'canceled';
        return pi;
      },
      async retrieve(id) {
        const pi = intents.get(id);
        if (!pi) throw new Error('no_such_intent');
        return pi;
      },
    },
    webhooks: {
      constructEvent(rawBody, signature, secret) {
        if (signature !== `valid:${secret}`) {
          throw new Error('bad_signature');
        }
        return JSON.parse(rawBody.toString('utf8'));
      },
    },
  };
}

async function startTestServer(extraConfig = {}) {
  const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-media-test-'));
  const tmpReleasesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-releases-test-'));
  const tmpBackupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-backups-test-'));
  const dbPath = extraConfig.databasePath || ':memory:';
  const db = openDatabase(dbPath);
  const mediaStore = createMediaStore(tmpMediaDir);
  const backupManager = createBackupManager({
    db,
    backupsDir: tmpBackupsDir,
    retentionCount: extraConfig.backupRetentionCount ?? 3,
  });
  const stripe = createMockStripe();
  const sentEmails = [];
  const mailer = {
    isConfigured: true,
    async sendDownloadEmail(payload) {
      sentEmails.push(payload);
      return { provider: 'mock' };
    },
    close() {},
  };

  const app = createApp({
    db,
    stripe,
    mediaStore,
    mailer,
    backupManager,
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://booth.example.com/',
      webhookSecret: WEBHOOK_SECRET,
      adminToken: ADMIN_TOKEN,
      trustCloudflare: true,
      enableRateLimit: false,
      secureCookie: false,
      databasePath: dbPath,
      releasesDir: tmpReleasesDir,
      ...extraConfig,
    },
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function close() {
    app.closeRateLimiters();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpMediaDir, { recursive: true, force: true });
    fs.rmSync(tmpReleasesDir, { recursive: true, force: true });
    fs.rmSync(tmpBackupsDir, { recursive: true, force: true });
  }

  return { baseUrl, db, stripe, mediaStore, backupManager, sentEmails, close };
}

test('full end-to-end photobooth platform lifecycle, security, webhooks, vouchers, tickets, and download portal', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // 1. Health check & Security headers
  const healthRes = await fetch(`${env.baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get('x-powered-by'), null);
  assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
  assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.db, 'ok');

  // 2. Malformed JSON returns 400 JSON (not 500 HTML)
  const badJsonRes = await fetch(`${env.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{bad json',
  });
  assert.equal(badJsonRes.status, 400);
  assert.equal((await badJsonRes.json()).error, 'invalid_json');

  // 3. Admin Cookie Login & invalid date guard
  const loginRes = await fetch(`${env.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: ADMIN_TOKEN }),
  });
  assert.equal(loginRes.status, 200);
  const setCookie = loginRes.headers.get('set-cookie') || '';
  assert.match(setCookie, /pb_admin_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookieHeader = setCookie.split(';')[0];

  const badDateRes = await fetch(`${env.baseUrl}/api/admin/overview?from=not-a-date`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(badDateRes.status, 400);
  assert.equal((await badDateRes.json()).error, 'invalid_date_range');

  // 4. Register Booth & Rotate Token
  const boothCreateRes = await fetch(`${env.baseUrl}/api/admin/booths`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'booth-01', name: 'Siam Booth 1' }),
  });
  assert.equal(boothCreateRes.status, 201);
  assert.equal(boothCreateRes.headers.get('cache-control'), 'no-store');
  const boothCreated = await boothCreateRes.json();
  const oldToken = boothCreated.deviceToken;

  const rotateRes = await fetch(`${env.baseUrl}/api/admin/booths/booth-01/rotate-token`, {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(rotateRes.status, 200);
  const { deviceToken: boothToken } = await rotateRes.json();
  assert.notEqual(boothToken, oldToken);

  // Old token must fail
  const oldTokenCheck = await fetch(`${env.baseUrl}/api/booths/booth-01/config`, {
    headers: { Authorization: `Bearer ${oldToken}` },
  });
  assert.equal(oldTokenCheck.status, 401);

  const boothHeaders = {
    Authorization: `Bearer ${boothToken}`,
    'Content-Type': 'application/json',
  };

  // 5. Create Category & Frame with PNG overlay
  const catRes = await fetch(`${env.baseUrl}/api/admin/categories`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'classic-4cut',
      name: 'Classic 4-Cut',
      priceSatang: 10000,
      extraPrintEnabled: true,
      extraPrintPriceSatang: 5000,
      maxExtraPrints: 5,
    }),
  });
  assert.equal(catRes.status, 201);

  const frameRes = await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'pink-strip',
      categoryId: 'classic-4cut',
      name: 'Pink Strip',
      overlayDataUrl: TINY_PNG_DATA_URL,
      canvasWidth: 600,
      canvasHeight: 1800,
      slots: [
        { x: 40, y: 60, width: 520, height: 370, rotation: 0 },
        { x: 40, y: 455, width: 520, height: 370, rotation: 0 },
      ],
    }),
  });
  assert.equal(frameRes.status, 201);

  // Booth pulls remote config & frames
  const cfgRes = await fetch(`${env.baseUrl}/api/booths/booth-01/config`, { headers: boothHeaders });
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.categories.length, 1);
  assert.equal(cfg.frames.length, 1);
  assert.match(cfg.frames[0].overlayUrl, /^\/assets\/frames\//);

  // 6. PromptPay Inline QR Order + Signed Stripe Webhook + Idempotency + Session Upload + Download Portal
  const orderRes = await fetch(`${env.baseUrl}/api/booths/booth-01/orders`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ frameId: 'pink-strip', extraPrints: 1 }),
  });
  assert.equal(orderRes.status, 201);
  const order = await orderRes.json();
  assert.equal(order.pricing.finalAmount, 15000);
  assert.equal(order.paymentStatus, 'pending');
  assert.ok(order.qr.imageUrlPng);

  // Deliver signed webhook payment_intent.succeeded
  const webhookPayload = JSON.stringify({
    id: 'evt_pi_paid_1',
    type: 'payment_intent.succeeded',
    data: {
      object: {
        id: order.paymentIntentId,
        amount: 15000,
        currency: 'thb',
        metadata: { order_id: order.orderId, booth_id: 'booth-01' },
      },
    },
  });

  // Invalid signature rejected
  const badWh = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': 'wrong' },
    body: webhookPayload,
  });
  assert.equal(badWh.status, 400);

  // Valid signature succeeds & duplicate replay is idempotent
  const okWh1 = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `valid:${WEBHOOK_SECRET}` },
    body: webhookPayload,
  });
  assert.equal(okWh1.status, 200);
  assert.equal((await okWh1.json()).duplicate, false);

  const okWh2 = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `valid:${WEBHOOK_SECRET}` },
    body: webhookPayload,
  });
  assert.equal(okWh2.status, 200);
  assert.equal((await okWh2.json()).duplicate, true);

  // Transition ready -> capturing
  const capRes = await fetch(`${env.baseUrl}/api/booths/booth-01/orders/${order.orderId}/status`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ status: 'capturing' }),
  });
  assert.equal(capRes.status, 200);

  // Upload session media -> completes order & creates download token
  const sessRes = await fetch(`${env.baseUrl}/api/booths/booth-01/sessions`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({
      orderId: order.orderId,
      compositeDataUrl: TINY_PNG_DATA_URL,
      photoDataUrls: [TINY_PNG_DATA_URL, TINY_PNG_DATA_URL],
      printStatus: 'printed',
      filterUsed: 'warm',
    }),
  });
  assert.equal(sessRes.status, 201);
  const sess = await sessRes.json();
  assert.ok(sess.downloadToken);
  assert.equal(sess.downloadUrl, `https://booth.example.com/d/${sess.downloadToken}`);
  assert.match(sess.qrDataUrl, /^data:image\/png;base64,/);

  // State machine guard: completed order must never regress to failed/capturing
  const regressRes = await fetch(`${env.baseUrl}/api/booths/booth-01/orders/${order.orderId}/status`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ status: 'failed', error: 'late trigger' }),
  });
  assert.equal(regressRes.status, 200);
  assert.equal((await regressRes.json()).fulfillment_status, 'completed');

  // Public Branded Download Portal & File Download & Email
  const portalRes = await fetch(`${env.baseUrl}/d/${sess.downloadToken}`);
  assert.equal(portalRes.status, 200);
  const portalHtml = await portalRes.text();
  assert.match(portalHtml, /Photo Booth Studio/);
  assert.match(portalHtml, /photobooth-framed\.png/);

  const fileRes = await fetch(`${env.baseUrl}/api/public/download/${sess.downloadToken}/file/composite`);
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get('content-type'), 'image/png');

  const emailRes = await fetch(`${env.baseUrl}/api/public/download/${sess.downloadToken}/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'guest@example.com' }),
  });
  assert.equal(emailRes.status, 200);
  assert.equal(env.sentEmails.length, 1);
  assert.equal(env.sentEmails[0].to, 'guest@example.com');

  // 7. Paid-After-Cancel Safeguard & Admin Retry
  const order2Res = await fetch(`${env.baseUrl}/api/booths/booth-01/orders`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ frameId: 'pink-strip', extraPrints: 0 }),
  });
  const order2 = await order2Res.json();

  // Guest cancels order (marks expired)
  const delRes = await fetch(`${env.baseUrl}/api/booths/booth-01/orders/${order2.orderId}`, {
    method: 'DELETE',
    headers: boothHeaders,
  });
  assert.equal(delRes.status, 200);

  // Late Stripe payment_intent.succeeded arrives -> must flag paid_after_cancel (NOT silently swallowed!)
  const lateWh = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `valid:${WEBHOOK_SECRET}` },
    body: JSON.stringify({
      id: 'evt_pi_late_paid',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: order2.paymentIntentId,
          amount: 10000,
          currency: 'thb',
          metadata: { order_id: order2.orderId, booth_id: 'booth-01' },
        },
      },
    }),
  });
  assert.equal(lateWh.status, 200);
  const lateStatus = await (
    await fetch(`${env.baseUrl}/api/booths/booth-01/orders/${order2.orderId}`, { headers: boothHeaders })
  ).json();
  assert.equal(lateStatus.payment_status, 'paid_after_cancel');

  // Admin retries order -> becomes paid + ready
  const retryRes = await fetch(`${env.baseUrl}/api/admin/orders/${order2.orderId}/retry`, {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(retryRes.status, 200);

  // Refund webhook marks order2 refunded
  const refundWh = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `valid:${WEBHOOK_SECRET}` },
    body: JSON.stringify({
      id: 'evt_charge_refunded_1',
      type: 'charge.refunded',
      data: { object: { payment_intent: order2.paymentIntentId } },
    }),
  });
  assert.equal(refundWh.status, 200);
  const refundedStatus = await (
    await fetch(`${env.baseUrl}/api/booths/booth-01/orders/${order2.orderId}`, { headers: boothHeaders })
  ).json();
  assert.equal(refundedStatus.payment_status, 'refunded');

  // 8. 100% Free Voucher (atomic single use)
  const vRes = await fetch(`${env.baseUrl}/api/admin/vouchers`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ code: 'FREEONE', discountType: 'free', discountValue: 100, maxUses: 1 }),
  });
  assert.equal(vRes.status, 201);

  const freeOrder1 = await fetch(`${env.baseUrl}/api/booths/booth-01/orders`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ frameId: 'pink-strip', voucherCode: 'FREEONE' }),
  });
  assert.equal(freeOrder1.status, 201);
  const fo1 = await freeOrder1.json();
  assert.equal(fo1.paymentStatus, 'paid');
  assert.equal(fo1.paymentMethod, 'voucher_free');

  // Second use must fail (maxUses = 1)
  const freeOrder2 = await fetch(`${env.baseUrl}/api/booths/booth-01/orders`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ frameId: 'pink-strip', voucherCode: 'FREEONE' }),
  });
  assert.equal(freeOrder2.status, 400);

  // 9. Cashier Ticket QR (single-use atomic redemption)
  const tktGenRes = await fetch(`${env.baseUrl}/api/admin/tickets`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ quantity: 1, categoryId: 'classic-4cut', extraPrints: 1, note: 'VIP' }),
  });
  assert.equal(tktGenRes.status, 201);
  const { tickets } = await tktGenRes.json();
  assert.equal(tickets.length, 1);
  assert.match(tickets[0].qrDataUrl, /^data:image\/png;base64,/);

  const tktOrder1 = await fetch(`${env.baseUrl}/api/booths/booth-01/orders`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ frameId: 'pink-strip', ticketCode: tickets[0].code }),
  });
  assert.equal(tktOrder1.status, 201);
  const to1 = await tktOrder1.json();
  assert.equal(to1.paymentStatus, 'paid');
  assert.equal(to1.paymentMethod, 'ticket');
  assert.equal(to1.pricing.extraPrints, 1);

  // Re-scanning same ticket must be rejected
  const tktOrder2 = await fetch(`${env.baseUrl}/api/booths/booth-01/orders`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ frameId: 'pink-strip', ticketCode: tickets[0].code }),
  });
  assert.equal(tktOrder2.status, 400);

  // 10. CSV Export works and contains orders
  const csvRes = await fetch(`${env.baseUrl}/api/admin/orders.csv`, { headers: adminHeaders });
  assert.equal(csvRes.status, 200);
  const csvText = await csvRes.text();
  assert.match(csvText, /Order ID,Created At/);
  assert.match(csvText, /booth-01/);

  // 11. /admin redirect & logout clears cookie
  const redirectRes = await fetch(`${env.baseUrl}/admin`, { redirect: 'manual' });
  assert.equal(redirectRes.status, 302);
  assert.equal(redirectRes.headers.get('location'), '/');

  const logoutRes = await fetch(`${env.baseUrl}/api/admin/logout`, {
    method: 'POST',
    headers: { Cookie: cookieHeader },
  });
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);
});

test('webhook tamper guards, cross-booth isolation, and admin CRUD controls', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Create two booths
  const b1 = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-a', name: 'Booth A' }),
    })
  ).json();
  const b2 = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-b', name: 'Booth B' }),
    })
  ).json();

  // Cross-booth token rejection (401 without leaking other booth existence)
  const crossCheck = await fetch(`${env.baseUrl}/api/booths/booth-a/config`, {
    headers: { Authorization: `Bearer ${b2.deviceToken}` },
  });
  assert.equal(crossCheck.status, 401);

  // Create category & booth-restricted frame (only for booth-a)
  await fetch(`${env.baseUrl}/api/admin/categories`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'cat-1', name: 'Strip', priceSatang: 10000 }),
  });
  await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'only-a',
      categoryId: 'cat-1',
      name: 'Only Booth A',
      boothIds: ['booth-a'],
      slots: [{ x: 20, y: 20, width: 200, height: 200 }],
    }),
  });

  // Booth B must not see or order 'only-a'
  const b2Cfg = await (
    await fetch(`${env.baseUrl}/api/booths/booth-b/config`, {
      headers: { Authorization: `Bearer ${b2.deviceToken}` },
    })
  ).json();
  assert.equal(b2Cfg.frames.length, 0);

  const b2Order = await fetch(`${env.baseUrl}/api/booths/booth-b/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${b2.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: 'only-a' }),
  });
  assert.equal(b2Order.status, 400);

  // Booth A creates PromptPay order
  const orderA = await (
    await fetch(`${env.baseUrl}/api/booths/booth-a/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${b1.deviceToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ frameId: 'only-a' }),
    })
  ).json();

  // Webhook with tampered amount must fail (500) and leave order pending
  const wrongAmtWh = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `valid:${WEBHOOK_SECRET}` },
    body: JSON.stringify({
      id: 'evt_tamper_amount',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: orderA.paymentIntentId,
          amount: 100, // tampered!
          currency: 'thb',
          metadata: { order_id: orderA.orderId, booth_id: 'booth-a' },
        },
      },
    }),
  });
  assert.equal(wrongAmtWh.status, 500);

  // Webhook with wrong currency must fail (500)
  const wrongCurWh = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `valid:${WEBHOOK_SECRET}` },
    body: JSON.stringify({
      id: 'evt_tamper_currency',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: orderA.paymentIntentId,
          amount: 10000,
          currency: 'usd',
          metadata: { order_id: orderA.orderId, booth_id: 'booth-a' },
        },
      },
    }),
  });
  assert.equal(wrongCurWh.status, 500);

  // Order must still be pending after tampered webhooks
  const statusStillPending = await (
    await fetch(`${env.baseUrl}/api/booths/booth-a/orders/${orderA.orderId}`, {
      headers: { Authorization: `Bearer ${b1.deviceToken}` },
    })
  ).json();
  assert.equal(statusStillPending.payment_status, 'pending');

  // payment_intent.payment_failed marks order failed
  const failedWh = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `valid:${WEBHOOK_SECRET}` },
    body: JSON.stringify({
      id: 'evt_pi_failed',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: orderA.paymentIntentId,
          metadata: { order_id: orderA.orderId, booth_id: 'booth-a' },
          last_payment_error: { message: 'insufficient_funds' },
        },
      },
    }),
  });
  assert.equal(failedWh.status, 200);
  const statusFailed = await (
    await fetch(`${env.baseUrl}/api/booths/booth-a/orders/${orderA.orderId}`, {
      headers: { Authorization: `Bearer ${b1.deviceToken}` },
    })
  ).json();
  assert.equal(statusFailed.payment_status, 'failed');

  // Admin ticket revoke & branding asset upload & settings update
  const assetRes = await fetch(`${env.baseUrl}/api/admin/assets`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ dataUrl: TINY_PNG_DATA_URL, kind: 'logo' }),
  });
  assert.equal(assetRes.status, 201);
  const asset = await assetRes.json();
  assert.match(asset.url, /^\/assets\/branding\//);

  const settingsRes = await fetch(`${env.baseUrl}/api/admin/settings`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({ branding: { brandName: 'Siam Glam Booth', logoUrl: asset.url } }),
  });
  assert.equal(settingsRes.status, 200);

  const ticketGen = await (
    await fetch(`${env.baseUrl}/api/admin/tickets`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ quantity: 1 }),
    })
  ).json();
  const revokeRes = await fetch(`${env.baseUrl}/api/admin/tickets/${ticketGen.tickets[0].id}/revoke`, {
    method: 'POST',
    headers: adminHeaders,
  });
  assert.equal(revokeRes.status, 200);

  // Revoked ticket cannot be redeemed
  const revokedTry = await fetch(`${env.baseUrl}/api/booths/booth-a/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${b1.deviceToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: 'only-a', ticketCode: ticketGen.tickets[0].code }),
  });
  assert.equal(revokedTry.status, 400);
});

test('CF-Connecting-IP rate limiting isolates clients and blocks brute force', async (t) => {
  const env = await startTestServer({ enableRateLimit: true, trustCloudflare: true });
  t.after(() => env.close());

  for (let i = 0; i < 15; i += 1) {
    const r = await fetch(`${env.baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
      body: JSON.stringify({ token: 'wrong-token' }),
    });
    assert.equal(r.status, 401);
  }

  // 16th attempt from same CF IP is rate-limited
  const blocked = await fetch(`${env.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.10' },
    body: JSON.stringify({ token: 'wrong-token' }),
  });
  assert.equal(blocked.status, 429);

  // Different CF IP is still allowed to log in
  const otherIp = await fetch(`${env.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.20' },
    body: JSON.stringify({ token: ADMIN_TOKEN }),
  });
  assert.equal(otherIp.status, 200);
});

test('cleanup worker deletes expired session media files and reconciles stale pending orders', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  const b = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-clean', name: 'Clean Booth' }),
    })
  ).json();
  const boothHeaders = { Authorization: `Bearer ${b.deviceToken}`, 'Content-Type': 'application/json' };

  await fetch(`${env.baseUrl}/api/admin/categories`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'cat-clean', name: 'Clean Cat', priceSatang: 10000 }),
  });
  await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'frm-clean',
      categoryId: 'cat-clean',
      name: 'Clean Frame',
      slots: [{ x: 10, y: 10, width: 100, height: 100 }],
    }),
  });
  await fetch(`${env.baseUrl}/api/admin/vouchers`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ code: 'CLEANFREE', discountType: 'free', discountValue: 100 }),
  });

  // Create completed session and artificially backdate its expires_at
  const paidOrder = await (
    await fetch(`${env.baseUrl}/api/booths/booth-clean/orders`, {
      method: 'POST',
      headers: boothHeaders,
      body: JSON.stringify({ frameId: 'frm-clean', voucherCode: 'CLEANFREE' }),
    })
  ).json();

  const sess = await (
    await fetch(`${env.baseUrl}/api/booths/booth-clean/sessions`, {
      method: 'POST',
      headers: boothHeaders,
      body: JSON.stringify({
        orderId: paidOrder.orderId,
        compositeDataUrl: TINY_PNG_DATA_URL,
        photoDataUrls: [TINY_PNG_DATA_URL],
      }),
    })
  ).json();

  const rowBefore = env.db.prepare(`SELECT composite_path FROM sessions WHERE id = ?`).get(sess.sessionId);
  const absPath = env.mediaStore.resolveSafePath(rowBefore.composite_path);
  assert.equal(fs.existsSync(absPath), true);

  env.db
    .prepare(`UPDATE sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
    .run(sess.sessionId);

  // Create a stale pending PromptPay order and backdate created_at
  const staleOrder = await (
    await fetch(`${env.baseUrl}/api/booths/booth-clean/orders`, {
      method: 'POST',
      headers: boothHeaders,
      body: JSON.stringify({ frameId: 'frm-clean' }),
    })
  ).json();
  env.db
    .prepare(`UPDATE orders SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
    .run(staleOrder.orderId);

  const worker = createCleanupWorker({
    db: env.db,
    stripe: env.stripe,
    mediaStore: env.mediaStore,
    pendingMaxAgeMs: 60_000,
  });
  await worker.runOnce();

  // Expired media file removed from disk & download portal returns 410 Gone
  assert.equal(fs.existsSync(absPath), false);
  const goneRes = await fetch(`${env.baseUrl}/d/${sess.downloadToken}`);
  assert.equal(goneRes.status, 410);

  // Stale pending PromptPay order reconciled to expired
  const reconciled = env.db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(staleOrder.orderId);
  assert.equal(reconciled.payment_status, 'expired');
});

test('domain OTA release hub enforces auth, SHA-256 integrity, channels, /install.ps1, and custom download domain', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Minimal valid ZIP magic bytes payload
  const fakeZipStable = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('stable-v1.0.0')]);
  const fakeZipBeta = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('beta-v1.1.0')]);
  const expectedShaStable = crypto.createHash('sha256').update(fakeZipStable).digest('hex');

  // 1. Reject invalid non-ZIP file & invalid version
  const badZip = await fetch(`${env.baseUrl}/api/admin/releases`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      'Content-Type': 'application/zip',
      'X-Release-Version': '1.0.0',
    },
    body: Buffer.from('not a zip file'),
  });
  assert.equal(badZip.status, 400);

  // 2. Upload stable v1.0.0 and beta v1.1.0-beta.1
  const upStable = await fetch(`${env.baseUrl}/api/admin/releases`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      'Content-Type': 'application/zip',
      'X-Release-Version': '1.0.0',
      'X-Release-Channel': 'stable',
      'X-Release-Commit': 'abc1234',
      'X-Release-Notes': encodeURIComponent('Initial stable release'),
    },
    body: fakeZipStable,
  });
  assert.equal(upStable.status, 201);
  const stableRel = (await upStable.json()).release;
  assert.equal(stableRel.sha256, expectedShaStable);
  assert.equal(stableRel.isLatest, true);

  const upBeta = await fetch(`${env.baseUrl}/api/admin/releases`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      'Content-Type': 'application/zip',
      'X-Release-Version': '1.1.0-beta.1',
      'X-Release-Channel': 'beta',
    },
    body: fakeZipBeta,
  });
  assert.equal(upBeta.status, 201);

  // 3. Create booth & verify unauthenticated download is blocked (401)
  const booth = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-ota', name: 'OTA Booth' }),
    })
  ).json();

  const unauthDl = await fetch(`${env.baseUrl}/api/booths/booth-ota/releases/${stableRel.id}/download`);
  assert.equal(unauthDl.status, 401);

  // 4. Authenticated booth fetches stable manifest & downloads verified ZIP
  const boothAuthHdr = { Authorization: `Bearer ${booth.deviceToken}` };
  const latestRes = await fetch(`${env.baseUrl}/api/booths/booth-ota/releases/latest`, {
    headers: boothAuthHdr,
  });
  assert.equal(latestRes.status, 200);
  const latest = await latestRes.json();
  assert.equal(latest.hasRelease, true);
  assert.equal(latest.release.version, '1.0.0');
  assert.equal(latest.forceUpdate, false);

  const dlRes = await fetch(`${env.baseUrl}${latest.release.downloadPath}`, { headers: boothAuthHdr });
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('x-checksum-sha256'), expectedShaStable);
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  assert.deepEqual(dlBuf, fakeZipStable);

  // 5. Switch booth to beta channel & trigger remote update -> forceUpdate true -> ack clears it
  await fetch(`${env.baseUrl}/api/admin/booths/booth-ota`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({
      releaseChannel: 'beta',
      configOverride: { download: { customBaseUrl: 'https://photo.customershop.com/' } },
    }),
  });
  const trigRes = await fetch(`${env.baseUrl}/api/admin/booths/booth-ota/trigger-update`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({}),
  });
  assert.equal(trigRes.status, 200);

  const betaManifest = await (
    await fetch(`${env.baseUrl}/api/booths/booth-ota/releases/latest`, { headers: boothAuthHdr })
  ).json();
  assert.equal(betaManifest.release.version, '1.1.0-beta.1');
  assert.equal(betaManifest.forceUpdate, true);

  await fetch(`${env.baseUrl}/api/booths/booth-ota/releases/ack`, {
    method: 'POST',
    headers: { ...boothAuthHdr, 'Content-Type': 'application/json' },
    body: JSON.stringify({ releaseId: betaManifest.release.id }),
  });
  const afterAck = await (
    await fetch(`${env.baseUrl}/api/booths/booth-ota/releases/latest`, { headers: boothAuthHdr })
  ).json();
  assert.equal(afterAck.forceUpdate, false);

  // 6. GET /install.ps1 serves domain-configured PowerShell bootstrapper with zero secrets
  const psRes = await fetch(`${env.baseUrl}/install.ps1`);
  assert.equal(psRes.status, 200);
  const psText = await psRes.text();
  assert.match(psText, /https:\/\/booth\.example\.com/);
  assert.doesNotMatch(psText, new RegExp(ADMIN_TOKEN));

  // 7. Custom customer download domain is honored for session QR downloadUrl
  await fetch(`${env.baseUrl}/api/admin/categories`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'cat-wl', name: 'WL', priceSatang: 10000 }),
  });
  await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'frm-wl',
      categoryId: 'cat-wl',
      name: 'WL Frame',
      slots: [{ x: 10, y: 10, width: 100, height: 100 }],
    }),
  });
  await fetch(`${env.baseUrl}/api/admin/vouchers`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ code: 'WLFREE', discountType: 'free', discountValue: 100 }),
  });

  const ord = await (
    await fetch(`${env.baseUrl}/api/booths/booth-ota/orders`, {
      method: 'POST',
      headers: { ...boothAuthHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ frameId: 'frm-wl', voucherCode: 'WLFREE' }),
    })
  ).json();
  const sess = await (
    await fetch(`${env.baseUrl}/api/booths/booth-ota/sessions`, {
      method: 'POST',
      headers: { ...boothAuthHdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ orderId: ord.orderId, compositeDataUrl: TINY_PNG_DATA_URL }),
    })
  ).json();
  assert.match(sess.downloadUrl, /^https:\/\/photo\.customershop\.com\/d\//);
});

test('multi-tenant owner portal, activation-code self-registration, strict isolation, and immediate suspension', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const superHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // 1. Super Admin creates activation codes: 1 multi-booth (max 2), 1 single-use, 1 expired
  const codeA = await (
    await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
      method: 'POST',
      headers: superHeaders,
      body: JSON.stringify({ note: 'Owner A 2 booths', maxBooths: 2 }),
    })
  ).json();
  assert.match(codeA.code, /^PB-[A-Z0-9]{4}-[A-Z0-9]{4}$/);

  const codeB = await (
    await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
      method: 'POST',
      headers: superHeaders,
      body: JSON.stringify({ note: 'Owner B 1 booth', maxBooths: 1 }),
    })
  ).json();

  const expiredCode = await (
    await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
      method: 'POST',
      headers: superHeaders,
      body: JSON.stringify({ note: 'Expired', expiresAt: '2020-01-01T00:00:00.000Z' }),
    })
  ).json();

  // Expired code is rejected
  const expReg = await fetch(`${env.baseUrl}/api/admin/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activationCode: expiredCode.code,
      email: 'expired@shop.com',
      password: 'password123',
      displayName: 'Expired User',
      boothName: 'Exp Booth',
    }),
  });
  assert.equal(expReg.status, 400);

  // 2. Owner A self-registers with codeA -> creates owner + Booth A + returns BOOTH_TOKEN + session cookie
  const regARes = await fetch(`${env.baseUrl}/api/admin/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activationCode: codeA.code,
      email: 'ownerA@cafe.com',
      password: 'strongpasswordA',
      displayName: 'Owner A',
      shopName: 'Cafe A',
      boothId: 'booth-owner-a1',
      boothName: 'Cafe A - Branch 1',
    }),
  });
  assert.equal(regARes.status, 201);
  const cookieA = (regARes.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookieA, /^pb_admin_session=/);
  const regA = await regARes.json();
  assert.equal(regA.role, 'owner');
  assert.equal(regA.booth.id, 'booth-owner-a1');
  assert.ok(regA.booth.deviceToken.length >= 32);

  const ownerAHeaders = { Cookie: cookieA, 'Content-Type': 'application/json' };

  // Session reflects owner role
  const sessA = await (await fetch(`${env.baseUrl}/api/admin/session`, { headers: ownerAHeaders })).json();
  assert.equal(sessA.role, 'owner');
  assert.equal(sessA.owner.email, 'ownera@cafe.com');

  // Owner A binds a 2nd booth using the 2nd slot of codeA
  const actA2 = await fetch(`${env.baseUrl}/api/admin/booths/activate`, {
    method: 'POST',
    headers: ownerAHeaders,
    body: JSON.stringify({
      activationCode: codeA.code,
      boothId: 'booth-owner-a2',
      boothName: 'Cafe A - Branch 2',
    }),
  });
  assert.equal(actA2.status, 201);

  // 3rd attempt on codeA fails (409 exhausted)
  const actA3 = await fetch(`${env.baseUrl}/api/admin/booths/activate`, {
    method: 'POST',
    headers: ownerAHeaders,
    body: JSON.stringify({ activationCode: codeA.code, boothName: 'Too Many' }),
  });
  assert.equal(actA3.status, 409);

  // 3. Owner A is blocked (403) from Super Admin endpoints
  assert.equal(
    (
      await fetch(`${env.baseUrl}/api/admin/settings`, {
        method: 'PUT',
        headers: ownerAHeaders,
        body: JSON.stringify({ branding: { brandName: 'Hacked' } }),
      })
    ).status,
    403,
  );
  assert.equal((await fetch(`${env.baseUrl}/api/admin/owners`, { headers: ownerAHeaders })).status, 403);
  assert.equal(
    (await fetch(`${env.baseUrl}/api/admin/activation-codes`, { headers: ownerAHeaders })).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${env.baseUrl}/api/admin/booths`, {
        method: 'POST',
        headers: ownerAHeaders,
        body: JSON.stringify({ id: 'direct-hack', name: 'Hack' }),
      })
    ).status,
    403,
  );

  // 4. Owner A creates own category, frame, voucher, and ticket
  const catA = await (
    await fetch(`${env.baseUrl}/api/admin/categories`, {
      method: 'POST',
      headers: ownerAHeaders,
      body: JSON.stringify({ id: 'cat-own-a', name: 'Cafe A Strip', priceSatang: 12000 }),
    })
  ).json();
  assert.equal(catA.id, 'cat-own-a');

  const frmA = await (
    await fetch(`${env.baseUrl}/api/admin/frames`, {
      method: 'POST',
      headers: ownerAHeaders,
      body: JSON.stringify({
        id: 'frm-own-a',
        categoryId: 'cat-own-a',
        name: 'Cafe A Frame',
        slots: [{ x: 10, y: 10, width: 100, height: 100 }],
      }),
    })
  ).json();
  assert.equal(frmA.id, 'frm-own-a');

  const vchA = await (
    await fetch(`${env.baseUrl}/api/admin/vouchers`, {
      method: 'POST',
      headers: ownerAHeaders,
      body: JSON.stringify({ code: 'CAFEA50', discountType: 'fixed', discountValue: 5000 }),
    })
  ).json();
  assert.equal(vchA.code, 'CAFEA50');

  const tktA = await (
    await fetch(`${env.baseUrl}/api/admin/tickets`, {
      method: 'POST',
      headers: ownerAHeaders,
      body: JSON.stringify({ quantity: 1, categoryId: 'cat-own-a' }),
    })
  ).json();
  const ticketCodeA = tktA.tickets[0].code;

  // 5. Owner B self-registers with codeB
  const regBRes = await fetch(`${env.baseUrl}/api/admin/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activationCode: codeB.code,
      email: 'ownerB@shop.com',
      password: 'strongpasswordB',
      displayName: 'Owner B',
      shopName: 'Shop B',
      boothId: 'booth-owner-b1',
      boothName: 'Shop B Main',
    }),
  });
  assert.equal(regBRes.status, 201);
  const cookieB = (regBRes.headers.get('set-cookie') || '').split(';')[0];
  const regB = await regBRes.json();
  const ownerBHeaders = { Cookie: cookieB, 'Content-Type': 'application/json' };

  // Owner B creates own category & frame
  await fetch(`${env.baseUrl}/api/admin/categories`, {
    method: 'POST',
    headers: ownerBHeaders,
    body: JSON.stringify({ id: 'cat-own-b', name: 'Shop B Strip', priceSatang: 15000 }),
  });
  await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: ownerBHeaders,
    body: JSON.stringify({
      id: 'frm-own-b',
      categoryId: 'cat-own-b',
      name: 'Shop B Frame',
      slots: [{ x: 10, y: 10, width: 100, height: 100 }],
    }),
  });

  // 6. Booth B CANNOT use Owner A's voucher or ticket, while Booth A CAN
  const boothBAuth = {
    Authorization: `Bearer ${regB.booth.deviceToken}`,
    'Content-Type': 'application/json',
  };
  const boothAAuth = {
    Authorization: `Bearer ${regA.booth.deviceToken}`,
    'Content-Type': 'application/json',
  };

  const crossVoucherRes = await fetch(`${env.baseUrl}/api/booths/booth-owner-b1/vouchers/preview`, {
    method: 'POST',
    headers: boothBAuth,
    body: JSON.stringify({ frameId: 'frm-own-b', voucherCode: 'CAFEA50' }),
  });
  assert.equal(crossVoucherRes.status, 400);

  const crossTicketRes = await fetch(`${env.baseUrl}/api/booths/booth-owner-b1/tickets/validate`, {
    method: 'POST',
    headers: boothBAuth,
    body: JSON.stringify({ frameId: 'frm-own-b', ticketCode: ticketCodeA }),
  });
  assert.equal(crossTicketRes.status, 400);

  // Booth A redeems Owner A's ticket cleanly -> paid order under Booth A
  const orderARes = await fetch(`${env.baseUrl}/api/booths/booth-owner-a1/orders`, {
    method: 'POST',
    headers: boothAAuth,
    body: JSON.stringify({ frameId: 'frm-own-a', ticketCode: ticketCodeA }),
  });
  assert.equal(orderARes.status, 201);

  // 7. Strict cross-owner isolation in Admin Portal APIs
  const boothsB = await (await fetch(`${env.baseUrl}/api/admin/booths`, { headers: ownerBHeaders })).json();
  assert.deepEqual(
    boothsB.map((b) => b.id),
    ['booth-owner-b1'],
  );

  const overviewB = await (
    await fetch(`${env.baseUrl}/api/admin/overview`, { headers: ownerBHeaders })
  ).json();
  assert.equal(overviewB.totals.paid_orders, 0);
  assert.equal(overviewB.recent.length, 0);

  const overviewA = await (
    await fetch(`${env.baseUrl}/api/admin/overview`, { headers: ownerAHeaders })
  ).json();
  assert.equal(overviewA.totals.paid_orders, 1);

  // Owner B cannot mutate Owner A's booth, category, or voucher
  assert.equal(
    (
      await fetch(`${env.baseUrl}/api/admin/booths/booth-owner-a1`, {
        method: 'PATCH',
        headers: ownerBHeaders,
        body: JSON.stringify({ name: 'Hijacked' }),
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(`${env.baseUrl}/api/admin/categories/cat-own-a`, {
        method: 'DELETE',
        headers: ownerBHeaders,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${env.baseUrl}/api/admin/vouchers/${vchA.id}`, {
        method: 'DELETE',
        headers: ownerBHeaders,
      })
    ).status,
    404,
  );

  // 8. Super Admin sees all owners and can suspend Owner A immediately
  const ownersList = await (await fetch(`${env.baseUrl}/api/admin/owners`, { headers: superHeaders })).json();
  assert.equal(ownersList.length, 2);

  const suspendRes = await fetch(`${env.baseUrl}/api/admin/owners/${regA.owner.id}`, {
    method: 'PATCH',
    headers: superHeaders,
    body: JSON.stringify({ status: 'suspended' }),
  });
  assert.equal(suspendRes.status, 200);

  // Owner A's active cookie is immediately revoked (401) and email login returns 403
  assert.equal((await fetch(`${env.baseUrl}/api/admin/session`, { headers: ownerAHeaders })).status, 401);
  const reloginA = await fetch(`${env.baseUrl}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'ownerA@cafe.com', password: 'strongpasswordA' }),
  });
  assert.equal(reloginA.status, 403);
});

test('storage guard (FIFO quota, orphan sweep, manual purge) and WAL-safe online SQLite backups', async (t) => {
  const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-db-backup-test-'));
  const fileDbPath = path.join(tmpDbDir, 'test.sqlite');
  const env = await startTestServer({ databasePath: fileDbPath, backupRetentionCount: 2 });
  t.after(async () => {
    await env.close();
    fs.rmSync(tmpDbDir, { recursive: true, force: true });
  });

  const superHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Seed booth + category + frame + free voucher + 2 sessions
  const booth = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: superHeaders,
      body: JSON.stringify({ id: 'booth-store', name: 'Storage Booth' }),
    })
  ).json();
  const boothHdr = { Authorization: `Bearer ${booth.deviceToken}`, 'Content-Type': 'application/json' };

  await fetch(`${env.baseUrl}/api/admin/categories`, {
    method: 'POST',
    headers: superHeaders,
    body: JSON.stringify({ id: 'cat-st', name: 'Storage Cat', priceSatang: 10000 }),
  });
  await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: superHeaders,
    body: JSON.stringify({
      id: 'frm-st',
      categoryId: 'cat-st',
      name: 'Storage Frame',
      slots: [{ x: 10, y: 10, width: 100, height: 100 }],
    }),
  });
  await fetch(`${env.baseUrl}/api/admin/vouchers`, {
    method: 'POST',
    headers: superHeaders,
    body: JSON.stringify({ code: 'STFREE', discountType: 'free', discountValue: 100 }),
  });

  const createdSessions = [];
  for (let i = 0; i < 2; i += 1) {
    const ord = await (
      await fetch(`${env.baseUrl}/api/booths/booth-store/orders`, {
        method: 'POST',
        headers: boothHdr,
        body: JSON.stringify({ frameId: 'frm-st', voucherCode: 'STFREE' }),
      })
    ).json();
    const sess = await (
      await fetch(`${env.baseUrl}/api/booths/booth-store/sessions`, {
        method: 'POST',
        headers: boothHdr,
        body: JSON.stringify({ orderId: ord.orderId, compositeDataUrl: TINY_PNG_DATA_URL }),
      })
    ).json();
    createdSessions.push(sess);
  }
  // Make session 0 older than session 1
  env.db
    .prepare(`UPDATE sessions SET created_at = '2024-01-01T00:00:00.000Z' WHERE id = ?`)
    .run(createdSessions[0].sessionId);

  // Drop an unreferenced orphan file in media/branding
  const orphan = env.mediaStore.saveImage('branding', TINY_PNG_DATA_URL, { prefix: 'orphan' });
  const orphanFullPath = env.mediaStore.resolveSafePath(orphan.key);
  assert.equal(fs.existsSync(orphanFullPath), true);

  // 1. Check GET /api/admin/storage reports filesystem, media, database
  const stRes = await fetch(`${env.baseUrl}/api/admin/storage`, { headers: superHeaders });
  assert.equal(stRes.status, 200);
  const stJson = await stRes.json();
  assert.equal(stJson.activeMediaSessions, 2);
  assert.ok(stJson.media.sessions.bytes > 0);
  assert.ok(stJson.database.mainBytes > 0);

  // 2. Test FIFO hard media quota evicts oldest session while preserving newer session & orders ledger
  const singleSize = Math.floor(stJson.media.sessions.bytes / 2);
  const quotaRes = enforceMediaQuota(env.db, env.mediaStore, Math.ceil(singleSize * 1.25));
  assert.equal(quotaRes.evictedSessions, 1);
  assert.equal(
    env.db.prepare(`SELECT composite_path FROM sessions WHERE id = ?`).get(createdSessions[0].sessionId)
      .composite_path,
    '',
    'oldest session media should be evicted first (FIFO)',
  );
  assert.notEqual(
    env.db.prepare(`SELECT composite_path FROM sessions WHERE id = ?`).get(createdSessions[1].sessionId)
      .composite_path,
    '',
    'newer session media should remain intact',
  );
  assert.equal(
    env.db.prepare(`SELECT COUNT(*) AS c FROM orders`).get().c,
    2,
    'orders ledger must never be deleted during media eviction',
  );

  // 3. Test manual purge + orphan sweep removes remaining session media and orphan file
  const purgeRes = await fetch(`${env.baseUrl}/api/admin/storage/purge`, {
    method: 'POST',
    headers: superHeaders,
    body: JSON.stringify({ olderThanDays: 0, cleanOrphans: true, orphanMinAgeMs: 0 }),
  });
  assert.equal(purgeRes.status, 200);
  const purgeJson = await purgeRes.json();
  assert.equal(purgeJson.sessionsCleared, 1);
  assert.equal(purgeJson.orphansDeleted, 1);
  assert.equal(fs.existsSync(orphanFullPath), false);

  // 4. Test WAL-safe online SQLite backups, download, and retention pruning (max 2)
  const b1 = await (
    await fetch(`${env.baseUrl}/api/admin/backups`, { method: 'POST', headers: superHeaders })
  ).json();
  assert.equal(b1.ok, true);
  assert.match(b1.backup.fileName, /^photobooth-.*\.sqlite$/);

  const dlRes = await fetch(`${env.baseUrl}/api/admin/backups/${b1.backup.fileName}/download`, {
    headers: superHeaders,
  });
  assert.equal(dlRes.status, 200);
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  assert.equal(dlBuf.subarray(0, 15).toString('utf8'), 'SQLite format 3');

  // Create 2 more backups -> retentionCount = 2 prunes oldest automatically
  await new Promise((r) => setTimeout(r, 20));
  await fetch(`${env.baseUrl}/api/admin/backups`, { method: 'POST', headers: superHeaders });
  await new Promise((r) => setTimeout(r, 20));
  const b3 = await (
    await fetch(`${env.baseUrl}/api/admin/backups`, { method: 'POST', headers: superHeaders })
  ).json();
  assert.ok(b3.backup.pruned.length >= 1);

  const afterList = await (await fetch(`${env.baseUrl}/api/admin/storage`, { headers: superHeaders })).json();
  assert.equal(afterList.backups.count, 2);

  // 5. Verify Owner role gets 403 on storage & backup endpoints
  const code = await (
    await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
      method: 'POST',
      headers: superHeaders,
      body: JSON.stringify({ note: 'Storage RBAC test' }),
    })
  ).json();
  const regOwner = await fetch(`${env.baseUrl}/api/admin/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activationCode: code.code,
      email: 'rbac-storage@shop.com',
      password: 'password1234',
      displayName: 'RBAC Owner',
      boothName: 'RBAC Booth',
    }),
  });
  const ownerCookie = (regOwner.headers.get('set-cookie') || '').split(';')[0];
  assert.equal(
    (await fetch(`${env.baseUrl}/api/admin/storage`, { headers: { Cookie: ownerCookie } })).status,
    403,
  );
  assert.equal(
    (await fetch(`${env.baseUrl}/api/admin/backups`, { method: 'POST', headers: { Cookie: ownerCookie } }))
      .status,
    403,
  );
});

test('DNP 2x6x2 shared photoIndex frame validation, persistence, presets, and legacy fallback', async (t) => {
  const env = await startTestServer();
  t.after(async () => {
    await env.close();
  });

  const authHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // 1. Settings expose both DNP auto-cut 2x6x2 presets
  const settingsRes = await fetch(`${env.baseUrl}/api/admin/settings`, { headers: authHeaders });
  assert.equal(settingsRes.status, 200);
  const settings = await settingsRes.json();
  assert.ok(settings.framePresets['4x6-dnp-2x6-3cut']);
  assert.equal(settings.framePresets['4x6-dnp-2x6-3cut'].slots.length, 6);
  assert.deepEqual(
    settings.framePresets['4x6-dnp-2x6-3cut'].slots.map((s) => s.photoIndex),
    [0, 1, 2, 0, 1, 2],
  );
  assert.ok(settings.framePresets['4x6-dnp-2x6-4cut']);
  assert.equal(settings.framePresets['4x6-dnp-2x6-4cut'].slots.length, 8);
  assert.ok(settings.framePresets['2x6-between-takes-3cut']);
  assert.equal(settings.framePresets['2x6-between-takes-3cut'].canvasWidth, 600);
  assert.equal(settings.framePresets['2x6-between-takes-3cut'].canvasHeight, 1800);
  assert.equal(settings.framePresets['2x6-between-takes-3cut'].slots.length, 3);
  assert.deepEqual(
    settings.framePresets['2x6-between-takes-3cut'].slots.map((s) => s.photoIndex),
    [0, 1, 2],
  );

  // 2. Create category + DNP 6-slot frame sharing 3 photoIndex values
  const cat = await (
    await fetch(`${env.baseUrl}/api/admin/categories`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ name: 'DNP 2x6x2', priceSatang: 10000 }),
    })
  ).json();

  const createRes = await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      categoryId: cat.id,
      name: 'Rainbow DNP 3-Cut Pair',
      canvasWidth: 1200,
      canvasHeight: 1800,
      slots: settings.framePresets['4x6-dnp-2x6-3cut'].slots,
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.ok(created.id);
  const initialFrames = await (
    await fetch(`${env.baseUrl}/api/admin/frames`, { headers: authHeaders })
  ).json();
  const initialSaved = initialFrames.find((f) => f.id === created.id);
  assert.deepEqual(
    initialSaved.slots.map((s) => s.photoIndex),
    [0, 1, 2, 0, 1, 2],
  );

  // 3. PATCH updates photoIndex cleanly and GET preserves it
  const patchRes = await fetch(`${env.baseUrl}/api/admin/frames/${encodeURIComponent(created.id)}`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({
      slots: initialSaved.slots.map((s, idx) => ({ ...s, photoIndex: idx % 2 })),
    }),
  });
  assert.equal(patchRes.status, 200);
  const framesList = await (await fetch(`${env.baseUrl}/api/admin/frames`, { headers: authHeaders })).json();
  const saved = framesList.find((f) => f.id === created.id);
  assert.deepEqual(
    saved.slots.map((s) => s.photoIndex),
    [0, 1, 0, 1, 0, 1],
  );

  // 4. Reject invalid negative or out-of-range photoIndex
  const badNeg = await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      categoryId: cat.id,
      name: 'Invalid Negative PhotoIndex',
      canvasWidth: 1200,
      canvasHeight: 1800,
      slots: [{ x: 20, y: 20, width: 400, height: 300, rotation: 0, photoIndex: -1 }],
    }),
  });
  assert.equal(badNeg.status, 400);
  assert.equal((await badNeg.json()).error, 'invalid_frame_slot_photo_index');

  const badHigh = await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      categoryId: cat.id,
      name: 'Invalid High PhotoIndex',
      canvasWidth: 1200,
      canvasHeight: 1800,
      slots: [{ x: 20, y: 20, width: 400, height: 300, rotation: 0, photoIndex: 20 }],
    }),
  });
  assert.equal(badHigh.status, 400);
  assert.equal((await badHigh.json()).error, 'invalid_frame_slot_photo_index');

  // 5. Legacy frames omitting photoIndex still create & load cleanly
  const legacyRes = await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      categoryId: cat.id,
      name: 'Legacy Frame',
      canvasWidth: 600,
      canvasHeight: 1800,
      slots: [{ x: 40, y: 60, width: 520, height: 370, rotation: 0 }],
    }),
  });
  assert.equal(legacyRes.status, 201);
  const legacyCreated = await legacyRes.json();
  const afterLegacy = await (await fetch(`${env.baseUrl}/api/admin/frames`, { headers: authHeaders })).json();
  const legacySaved = afterLegacy.find((f) => f.id === legacyCreated.id);
  assert.equal(legacySaved.slots[0].photoIndex, undefined);
});

test('executive overview analytics tracks top frames, location ranking, download portal views/downloads, and walk-in funnel', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Register two booths with locations
  const b1 = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-a', name: 'Siam Booth', location: 'Siam Center 2F' }),
    })
  ).json();
  const b2 = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-b', name: 'Cafe Booth', location: 'Ari Cafe 1F' }),
    })
  ).json();

  const b1Headers = { Authorization: `Bearer ${b1.deviceToken}`, 'Content-Type': 'application/json' };
  const b2Headers = { Authorization: `Bearer ${b2.deviceToken}`, 'Content-Type': 'application/json' };

  // Create category & two frames
  await fetch(`${env.baseUrl}/api/admin/categories`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'cat-top', name: 'Double Strip', priceSatang: 12000 }),
  });
  await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'frm-hit',
      categoryId: 'cat-top',
      name: 'Bestseller Pink',
      slots: [{ x: 10, y: 10, width: 100, height: 100 }],
    }),
  });
  await fetch(`${env.baseUrl}/api/admin/frames`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'frm-alt',
      categoryId: 'cat-top',
      name: 'Classic White',
      slots: [{ x: 10, y: 10, width: 100, height: 100 }],
    }),
  });

  // Create cashier tickets for paid orders
  const t1 = await (
    await fetch(`${env.baseUrl}/api/admin/tickets`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ quantity: 3, categoryId: 'cat-top' }),
    })
  ).json();

  // Send walk-in funnel events (4 starts, 1 frame selection, 1 payment open, 1 canceled)
  const tel1 = await fetch(`${env.baseUrl}/api/booths/booth-a/telemetry`, {
    method: 'POST',
    headers: b1Headers,
    body: JSON.stringify({
      events: [
        { category: 'ux_funnel', severity: 'info', code: 'session_start', message: 'start 1' },
        { category: 'ux_funnel', severity: 'info', code: 'session_start', message: 'start 2' },
        { category: 'ux_funnel', severity: 'info', code: 'session_start', message: 'start 3' },
        { category: 'ux_funnel', severity: 'info', code: 'frame_selected', message: 'frame' },
        { category: 'ux_funnel', severity: 'info', code: 'payment_opened', message: 'pay' },
        { category: 'ux_funnel', severity: 'info', code: 'payment_canceled', message: 'cancel' },
      ],
    }),
  });
  assert.equal(tel1.status, 202);
  const tel2 = await fetch(`${env.baseUrl}/api/booths/booth-b/telemetry`, {
    method: 'POST',
    headers: b2Headers,
    body: JSON.stringify({
      events: [{ category: 'ux_funnel', severity: 'info', code: 'session_start', message: 'start b1' }],
    }),
  });
  assert.equal(tel2.status, 202);

  // Complete 2 paid orders on booth-a (frm-hit) and 1 on booth-b (frm-alt)
  const o1 = await (
    await fetch(`${env.baseUrl}/api/booths/booth-a/orders`, {
      method: 'POST',
      headers: b1Headers,
      body: JSON.stringify({ frameId: 'frm-hit', ticketCode: t1.tickets[0].code }),
    })
  ).json();
  const o2 = await (
    await fetch(`${env.baseUrl}/api/booths/booth-a/orders`, {
      method: 'POST',
      headers: b1Headers,
      body: JSON.stringify({ frameId: 'frm-hit', ticketCode: t1.tickets[1].code }),
    })
  ).json();
  await fetch(`${env.baseUrl}/api/booths/booth-b/orders`, {
    method: 'POST',
    headers: b2Headers,
    body: JSON.stringify({ frameId: 'frm-alt', ticketCode: t1.tickets[2].code }),
  });

  // Upload session for o1, visit portal, download file with ?download=1, and send email
  const sess = await (
    await fetch(`${env.baseUrl}/api/booths/booth-a/sessions`, {
      method: 'POST',
      headers: b1Headers,
      body: JSON.stringify({
        orderId: o1.orderId,
        compositeDataUrl: TINY_PNG_DATA_URL,
        photoDataUrls: [TINY_PNG_DATA_URL],
      }),
    })
  ).json();
  assert.ok(sess.downloadToken);

  const portalRes = await fetch(`${env.baseUrl}/d/${sess.downloadToken}`);
  assert.equal(portalRes.status, 200);
  const inlineRes = await fetch(`${env.baseUrl}/api/public/download/${sess.downloadToken}/file/composite`);
  assert.equal(inlineRes.status, 200);
  const dlRes = await fetch(
    `${env.baseUrl}/api/public/download/${sess.downloadToken}/file/composite?download=1`,
  );
  assert.equal(dlRes.status, 200);
  const emailRes = await fetch(`${env.baseUrl}/api/public/download/${sess.downloadToken}/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'guest@example.com' }),
  });
  assert.equal(emailRes.status, 200);

  // Verify enhanced overview analytics
  const overview = await (await fetch(`${env.baseUrl}/api/admin/overview`, { headers: adminHeaders })).json();

  assert.equal(overview.totals.paid_orders, 3);
  assert.equal(overview.downloads.total_sessions, 1);
  assert.equal(overview.downloads.scanned_sessions, 1);
  assert.equal(overview.downloads.scan_rate_pct, 100);
  assert.equal(overview.downloads.total_portal_views, 1);
  assert.equal(overview.downloads.total_downloads, 1);
  assert.equal(overview.downloads.total_emails_sent, 1);

  assert.equal(overview.funnel.sessions_started, 4);
  assert.equal(overview.funnel.frames_selected, 1);
  assert.equal(overview.funnel.payment_started, 1);
  assert.equal(overview.funnel.payment_canceled, 1);
  assert.equal(overview.funnel.payment_paid, 3);
  assert.equal(overview.funnel.abandoned_count, 1);
  assert.equal(overview.funnel.conversion_rate_pct, 75);

  assert.equal(overview.topFrames[0].frame_id, 'frm-hit');
  assert.equal(overview.topFrames[0].paid_orders, 2);
  assert.equal(overview.topFrames[1].frame_id, 'frm-alt');
  assert.equal(overview.topCategories[0].category_id, 'cat-top');

  // Booth ranking: booth-a has 2 paid orders -> ranked first with location
  assert.equal(overview.booths[0].id, 'booth-a');
  assert.equal(overview.booths[0].location, 'Siam Center 2F');
  assert.equal(overview.booths[0].walkin_sessions, 3);
  assert.equal(overview.booths[0].total_downloads, 1);
  assert.ok(Array.isArray(overview.dailySeries) && overview.dailySeries.length >= 1);
  assert.equal(overview.hourlySeries.length, 24);
  assert.ok(o2.orderId);
});

test('opt-in security snapshots enforce booth config, authenticated admin access, manual delete, and expiry cleanup', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  const b = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-sec', name: 'Security Test Booth' }),
    })
  ).json();
  const boothHeaders = { Authorization: `Bearer ${b.deviceToken}`, 'Content-Type': 'application/json' };

  // 1. Disabled by default -> server skips without storing
  const skippedRes = await fetch(`${env.baseUrl}/api/booths/booth-sec/security-snapshots`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ trigger: 'session_start', imageDataUrl: TINY_PNG_DATA_URL }),
  });
  assert.equal(skippedRes.status, 200);
  const skippedJson = await skippedRes.json();
  assert.equal(skippedJson.skipped, 'security_snapshot_disabled');

  // 2. Enable opt-in security snapshots for this booth
  const patchRes = await fetch(`${env.baseUrl}/api/admin/booths/booth-sec`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({
      configOverride: {
        security: {
          snapshotOnSessionEnabled: true,
          snapshotOnAbandonEnabled: true,
          retentionHours: 24,
          noticeText: 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัย',
        },
      },
    }),
  });
  assert.equal(patchRes.status, 200);

  // 3. Upload two snapshots
  const snap1Res = await fetch(`${env.baseUrl}/api/booths/booth-sec/security-snapshots`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ trigger: 'session_start', dataUrl: TINY_PNG_DATA_URL, note: 'walkin' }),
  });
  assert.equal(snap1Res.status, 201);
  const snap1 = await snap1Res.json();

  const snap2Res = await fetch(`${env.baseUrl}/api/booths/booth-sec/security-snapshots`, {
    method: 'POST',
    headers: boothHeaders,
    body: JSON.stringify({ trigger: 'payment_abandoned', dataUrl: TINY_PNG_DATA_URL, note: 'qr_expired' }),
  });
  assert.equal(snap2Res.status, 201);
  const snap2 = await snap2Res.json();

  // 4. Unauthenticated access rejected; authenticated admin lists & downloads image
  const unauthImg = await fetch(`${env.baseUrl}/api/admin/security-snapshots/${snap1.id}/image`);
  assert.equal(unauthImg.status, 401);

  const listRes = await (
    await fetch(`${env.baseUrl}/api/admin/security-snapshots`, { headers: adminHeaders })
  ).json();
  assert.equal(listRes.snapshots.length, 2);

  const imgRes = await fetch(`${env.baseUrl}/api/admin/security-snapshots/${snap1.id}/image`, {
    headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
  });
  assert.equal(imgRes.status, 200);
  assert.match(imgRes.headers.get('content-type') || '', /image\/png/);

  // 5. Manual delete removes DB row + file
  const delRes = await fetch(`${env.baseUrl}/api/admin/security-snapshots/${snap1.id}`, {
    method: 'DELETE',
    headers: adminHeaders,
  });
  assert.equal(delRes.status, 200);

  // 6. Expiry cleanup worker deletes expired snapshot + file from disk
  const row2 = env.db.prepare(`SELECT image_path FROM security_snapshots WHERE id = ?`).get(snap2.id);
  const abs2 = env.mediaStore.resolveSafePath(row2.image_path);
  assert.equal(fs.existsSync(abs2), true);

  env.db
    .prepare(`UPDATE security_snapshots SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`)
    .run(snap2.id);
  const worker = createCleanupWorker({
    db: env.db,
    stripe: env.stripe,
    mediaStore: env.mediaStore,
  });
  await worker.runOnce();
  assert.equal(fs.existsSync(abs2), false);
  const afterPurge = env.db.prepare(`SELECT id FROM security_snapshots WHERE id = ?`).get(snap2.id);
  assert.equal(afterPurge, undefined);
});

function rawHttpGet(baseUrl, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('admin SPA static delivery: Brotli/Gzip compression, immutable asset caching, COOP/HSTS security headers, path traversal guard, and zero-401 /session-status', async (t) => {
  const tmpDistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-admin-dist-test-'));
  const assetsDir = path.join(tmpDistDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const sampleHtml =
    '<!doctype html><html><head><meta name="description" content="Photobooth Admin"></head><body><div id="root">Boot Shell</div></body></html>';
  const sampleJs = `console.log(${JSON.stringify('photobooth-admin-bundle-'.repeat(40))});`;
  const sampleCss = `.kpi-card{min-height:98px;display:flex;}\n`.repeat(30);
  fs.writeFileSync(path.join(tmpDistDir, 'index.html'), sampleHtml, 'utf8');
  fs.writeFileSync(path.join(tmpDistDir, 'sw.js'), 'self.addEventListener("install", () => {});', 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'index-HASH1234.js'), sampleJs, 'utf8');
  fs.writeFileSync(path.join(assetsDir, 'index-HASH1234.css'), sampleCss, 'utf8');

  const env = await startTestServer({
    nodeEnv: 'production',
    secureCookie: false,
    adminDistDir: tmpDistDir,
  });
  t.after(async () => {
    await env.close();
    fs.rmSync(tmpDistDir, { recursive: true, force: true });
  });

  // 1. GET / with Accept-Encoding: br returns Brotli + no-cache + security headers (COOP + HSTS)
  const rootBr = await rawHttpGet(env.baseUrl, '/', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(rootBr.status, 200);
  assert.equal(rootBr.headers['content-encoding'], 'br');
  assert.equal(rootBr.headers['cache-control'], 'no-cache');
  assert.equal(rootBr.headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(rootBr.headers['strict-transport-security'], 'max-age=31536000; includeSubDomains');
  assert.equal(rootBr.headers['x-frame-options'], 'DENY');
  assert.equal(rootBr.headers['x-content-type-options'], 'nosniff');
  assert.match(String(rootBr.headers.vary || ''), /Accept-Encoding/i);
  const csp = String(rootBr.headers['content-security-policy'] || '');
  assert.match(csp, /style-src[^;]*https:\/\/fonts\.googleapis\.com/);
  assert.match(csp, /font-src[^;]*https:\/\/fonts\.gstatic\.com/);
  assert.match(csp, /script-src[^;]*https:\/\/static\.cloudflareinsights\.com/);
  assert.match(csp, /connect-src[^;]*https:\/\/cloudflareinsights\.com/);
  assert.doesNotMatch(csp, /script-src[^;]*'unsafe-inline'/);
  const decompressedHtml = zlib.brotliDecompressSync(rootBr.body).toString('utf8');
  assert.equal(decompressedHtml, sampleHtml);

  // 2. GET / with Accept-Encoding: gzip falls back cleanly to Gzip
  const rootGzip = await rawHttpGet(env.baseUrl, '/', { 'Accept-Encoding': 'gzip' });
  assert.equal(rootGzip.status, 200);
  assert.equal(rootGzip.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(rootGzip.body).toString('utf8'), sampleHtml);

  // 3. Hashed JS & CSS assets return 1-year immutable Cache-Control + Brotli compression
  const jsBr = await rawHttpGet(env.baseUrl, '/assets/index-HASH1234.js', { 'Accept-Encoding': 'br' });
  assert.equal(jsBr.status, 200);
  assert.equal(jsBr.headers['content-encoding'], 'br');
  assert.equal(jsBr.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.match(String(jsBr.headers['content-type'] || ''), /application\/javascript/);
  assert.equal(zlib.brotliDecompressSync(jsBr.body).toString('utf8'), sampleJs);
  assert.ok(jsBr.body.length < Buffer.byteLength(sampleJs), 'Brotli payload should be smaller than raw JS');

  const cssGzip = await rawHttpGet(env.baseUrl, '/assets/index-HASH1234.css', { 'Accept-Encoding': 'gzip' });
  assert.equal(cssGzip.status, 200);
  assert.equal(cssGzip.headers['content-encoding'], 'gzip');
  assert.equal(cssGzip.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(zlib.gunzipSync(cssGzip.body).toString('utf8'), sampleCss);

  // 4. Service Worker /sw.js MUST stay no-cache (never immutable)
  const swRes = await rawHttpGet(env.baseUrl, '/sw.js', { 'Accept-Encoding': 'identity' });
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers['cache-control'], 'no-cache');

  // 5. Path traversal via /assets/..%2Findex.html is rejected (404)
  const travRes = await rawHttpGet(env.baseUrl, '/assets/..%2Findex.html', { 'Accept-Encoding': 'br' });
  assert.equal(travRes.status, 404);

  // 6. GET /api/admin/session-status returns 200 (never noisy 401) when unauthenticated,
  //    while /api/admin/session keeps returning 401 for backward compatibility
  const unauthStatusRes = await fetch(`${env.baseUrl}/api/admin/session-status`);
  assert.equal(unauthStatusRes.status, 200);
  assert.equal(unauthStatusRes.headers.get('cache-control'), 'no-store');
  const unauthStatus = await unauthStatusRes.json();
  assert.deepEqual(unauthStatus, { authenticated: false, role: null, owner: null });

  const unauthLegacy = await fetch(`${env.baseUrl}/api/admin/session`);
  assert.equal(unauthLegacy.status, 401);

  // 7. Authenticated Super Admin & Owner both resolve cleanly on /api/admin/session-status
  const superStatus = await (
    await fetch(`${env.baseUrl}/api/admin/session-status`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    })
  ).json();
  assert.deepEqual(superStatus, { authenticated: true, role: 'superadmin', owner: null });

  const code = await (
    await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Session status test' }),
    })
  ).json();
  const regRes = await fetch(`${env.baseUrl}/api/admin/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activationCode: code.code,
      email: 'status-owner@shop.com',
      password: 'password1234',
      displayName: 'Status Owner',
      boothName: 'Status Booth',
    }),
  });
  const ownerCookie = (regRes.headers.get('set-cookie') || '').split(';')[0];
  const ownerStatus = await (
    await fetch(`${env.baseUrl}/api/admin/session-status`, {
      headers: { Cookie: ownerCookie },
    })
  ).json();
  assert.equal(ownerStatus.authenticated, true);
  assert.equal(ownerStatus.role, 'owner');
  assert.equal(ownerStatus.owner.email, 'status-owner@shop.com');
});

test('security snapshots: separate session/abandon toggles, global vs booth override, >256KB payload bypass, and multi-tenant RBAC isolation', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const superHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Register Owner A and Owner B with their own booths
  const createOwner = async (email, displayName, boothName) => {
    const code = await (
      await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
        method: 'POST',
        headers: superHeaders,
        body: JSON.stringify({ note: displayName }),
      })
    ).json();
    const res = await fetch(`${env.baseUrl}/api/admin/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activationCode: code.code,
        email,
        password: 'strongpassword123',
        displayName,
        boothName,
      }),
    });
    assert.equal(res.status, 201);
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    const body = await res.json();
    return {
      owner: body.owner,
      boothId: body.booth.id,
      boothToken: body.booth.deviceToken,
      adminHeaders: { Cookie: cookie, 'Content-Type': 'application/json' },
      boothHeaders: { Authorization: `Bearer ${body.booth.deviceToken}`, 'Content-Type': 'application/json' },
    };
  };

  const ownerA = await createOwner('sec-a@shop.com', 'Owner A', 'Booth A');
  const ownerB = await createOwner('sec-b@shop.com', 'Owner B', 'Booth B');

  // 1. Global config enables session_start only (abandon stays false)
  const globalPatch = await fetch(`${env.baseUrl}/api/admin/settings`, {
    method: 'PUT',
    headers: superHeaders,
    body: JSON.stringify({
      security: {
        snapshotOnSessionEnabled: true,
        snapshotOnAbandonEnabled: false,
        retentionHours: 24,
      },
    }),
  });
  assert.equal(globalPatch.status, 200);

  // Booth A inherits global: session_start succeeds, payment_abandoned is skipped
  const aSessionOk = await fetch(`${env.baseUrl}/api/booths/${ownerA.boothId}/security-snapshots`, {
    method: 'POST',
    headers: ownerA.boothHeaders,
    body: JSON.stringify({ trigger: 'session_start', imageDataUrl: TINY_PNG_DATA_URL, note: 'owner-a-snap' }),
  });
  assert.equal(aSessionOk.status, 201);
  const snapA = await aSessionOk.json();

  const aAbandonSkip = await fetch(`${env.baseUrl}/api/booths/${ownerA.boothId}/security-snapshots`, {
    method: 'POST',
    headers: ownerA.boothHeaders,
    body: JSON.stringify({ trigger: 'payment_abandoned', imageDataUrl: TINY_PNG_DATA_URL }),
  });
  assert.equal(aAbandonSkip.status, 200);
  assert.equal((await aAbandonSkip.json()).skipped, 'security_snapshot_disabled');

  // 2. Booth B overrides global: disables session_start, enables payment_abandoned
  await fetch(`${env.baseUrl}/api/admin/booths/${ownerB.boothId}`, {
    method: 'PATCH',
    headers: ownerB.adminHeaders,
    body: JSON.stringify({
      configOverride: {
        security: {
          snapshotOnSessionEnabled: false,
          snapshotOnAbandonEnabled: true,
        },
      },
    }),
  });
  const bSessionSkip = await fetch(`${env.baseUrl}/api/booths/${ownerB.boothId}/security-snapshots`, {
    method: 'POST',
    headers: ownerB.boothHeaders,
    body: JSON.stringify({ trigger: 'session_start', imageDataUrl: TINY_PNG_DATA_URL }),
  });
  assert.equal(bSessionSkip.status, 200);
  assert.equal((await bSessionSkip.json()).skipped, 'security_snapshot_disabled');

  // 3. Large >256KB PNG data URL bypasses default 256kb JSON limit and saves cleanly via 2mb route parser
  const largePngBuf = Buffer.concat([
    Buffer.from(TINY_PNG_DATA_URL.split(',')[1], 'base64'),
    Buffer.alloc(300 * 1024, 0x41),
  ]);
  const largeDataUrl = `data:image/png;base64,${largePngBuf.toString('base64')}`;
  assert.ok(Buffer.byteLength(largeDataUrl) > 350_000, 'payload should exceed default 256kb limit');
  const bLargeOk = await fetch(`${env.baseUrl}/api/booths/${ownerB.boothId}/security-snapshots`, {
    method: 'POST',
    headers: ownerB.boothHeaders,
    body: JSON.stringify({ trigger: 'payment_abandoned', imageDataUrl: largeDataUrl, note: 'large-frame' }),
  });
  assert.equal(bLargeOk.status, 201);
  const snapB = await bLargeOk.json();

  // 4. Missing/invalid image payload returns 400
  const invalidSnap = await fetch(`${env.baseUrl}/api/booths/${ownerA.boothId}/security-snapshots`, {
    method: 'POST',
    headers: ownerA.boothHeaders,
    body: JSON.stringify({ trigger: 'session_start', imageDataUrl: 'not-a-data-url' }),
  });
  assert.equal(invalidSnap.status, 400);

  // 5. Strict multi-tenant isolation: Owner B CANNOT list, view image, or delete Owner A's snapshot
  const listA = await (
    await fetch(`${env.baseUrl}/api/admin/security-snapshots`, { headers: ownerA.adminHeaders })
  ).json();
  assert.deepEqual(
    listA.snapshots.map((s) => s.id),
    [snapA.id],
  );

  const listB = await (
    await fetch(`${env.baseUrl}/api/admin/security-snapshots`, { headers: ownerB.adminHeaders })
  ).json();
  assert.deepEqual(
    listB.snapshots.map((s) => s.id),
    [snapB.id],
  );

  assert.equal(
    (
      await fetch(`${env.baseUrl}/api/admin/security-snapshots/${snapA.id}/image`, {
        headers: ownerB.adminHeaders,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(`${env.baseUrl}/api/admin/security-snapshots/${snapA.id}`, {
        method: 'DELETE',
        headers: ownerB.adminHeaders,
      })
    ).status,
    404,
  );

  // Super Admin sees both owners' snapshots
  const listSuper = await (
    await fetch(`${env.baseUrl}/api/admin/security-snapshots`, { headers: superHeaders })
  ).json();
  assert.equal(listSuper.snapshots.length, 2);
});

test('executive analytics: multi-tenant owner isolation, location update, booth email count, inline vs download=1 guard, and UTC+7 date filters', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const superHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Seed two isolated owners
  const registerOwner = async (email, boothName) => {
    const code = await (
      await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
        method: 'POST',
        headers: superHeaders,
        body: JSON.stringify({ note: boothName }),
      })
    ).json();
    const res = await fetch(`${env.baseUrl}/api/admin/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activationCode: code.code,
        email,
        password: 'strongpassword123',
        displayName: boothName,
        boothName,
      }),
    });
    const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
    const body = await res.json();
    return {
      boothId: body.booth.id,
      adminHeaders: { Cookie: cookie, 'Content-Type': 'application/json' },
      boothHeaders: { Authorization: `Bearer ${body.booth.deviceToken}`, 'Content-Type': 'application/json' },
    };
  };

  const ownA = await registerOwner('ana-a@shop.com', 'Siam Booth');
  const ownB = await registerOwner('ana-b@shop.com', 'Ari Booth');

  // Update location via PATCH /api/admin/booths/:id
  const locPatch = await fetch(`${env.baseUrl}/api/admin/booths/${ownA.boothId}`, {
    method: 'PATCH',
    headers: ownA.adminHeaders,
    body: JSON.stringify({ location: 'Siam Square One 3F' }),
  });
  assert.equal(locPatch.status, 200);

  // Create category, frame, and ticket for Owner A
  const catA = await (
    await fetch(`${env.baseUrl}/api/admin/categories`, {
      method: 'POST',
      headers: ownA.adminHeaders,
      body: JSON.stringify({ name: 'Owner A 4-Cut', priceSatang: 15000 }),
    })
  ).json();
  const frmA = await (
    await fetch(`${env.baseUrl}/api/admin/frames`, {
      method: 'POST',
      headers: ownA.adminHeaders,
      body: JSON.stringify({
        categoryId: catA.id,
        name: 'Siam Exclusive',
        slots: [{ x: 10, y: 10, width: 100, height: 100 }],
      }),
    })
  ).json();
  const tktA = await (
    await fetch(`${env.baseUrl}/api/admin/tickets`, {
      method: 'POST',
      headers: ownA.adminHeaders,
      body: JSON.stringify({ quantity: 1, categoryId: catA.id }),
    })
  ).json();

  // Paid order + session + inline view (must NOT count as download) + 2 explicit downloads + booth email send
  const ordA = await (
    await fetch(`${env.baseUrl}/api/booths/${ownA.boothId}/orders`, {
      method: 'POST',
      headers: ownA.boothHeaders,
      body: JSON.stringify({ frameId: frmA.id, ticketCode: tktA.tickets[0].code }),
    })
  ).json();
  const sessA = await (
    await fetch(`${env.baseUrl}/api/booths/${ownA.boothId}/sessions`, {
      method: 'POST',
      headers: ownA.boothHeaders,
      body: JSON.stringify({ orderId: ordA.orderId, compositeDataUrl: TINY_PNG_DATA_URL }),
    })
  ).json();

  // Inline preview 3 times -> download_count must remain 0
  for (let i = 0; i < 3; i += 1) {
    const r = await fetch(`${env.baseUrl}/api/public/download/${sessA.downloadToken}/file/composite`);
    assert.equal(r.status, 200);
  }
  const beforeDl = await (
    await fetch(`${env.baseUrl}/api/admin/overview`, { headers: ownA.adminHeaders })
  ).json();
  assert.equal(beforeDl.downloads.total_downloads, 0);

  // Explicit download (?download=1) twice + booth-originated email
  for (let i = 0; i < 2; i += 1) {
    const r = await fetch(
      `${env.baseUrl}/api/public/download/${sessA.downloadToken}/file/composite?download=1`,
    );
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition') || '', /attachment;/);
  }
  const boothMailRes = await fetch(
    `${env.baseUrl}/api/booths/${ownA.boothId}/sessions/${sessA.sessionId}/email`,
    {
      method: 'POST',
      headers: ownA.boothHeaders,
      body: JSON.stringify({ email: 'kiosk-guest@example.com' }),
    },
  );
  assert.equal(boothMailRes.status, 200);

  // Owner A sees exact stats + updated location; Owner B sees strictly 0
  const ovA = await (await fetch(`${env.baseUrl}/api/admin/overview`, { headers: ownA.adminHeaders })).json();
  assert.equal(ovA.totals.paid_orders, 1);
  assert.equal(ovA.downloads.total_downloads, 2);
  assert.equal(ovA.downloads.total_emails_sent, 1);
  assert.equal(ovA.booths[0].location, 'Siam Square One 3F');
  assert.equal(ovA.topFrames[0].frame_id, frmA.id);

  const ovB = await (await fetch(`${env.baseUrl}/api/admin/overview`, { headers: ownB.adminHeaders })).json();
  assert.equal(ovB.totals.paid_orders, 0);
  assert.equal(ovB.downloads.total_downloads, 0);
  assert.equal(ovB.topFrames.length, 0);
  assert.equal(ovB.booths.length, 1);
  assert.equal(ovB.booths[0].id, ownB.boothId);

  // UTC+7 date filter excluding today returns 0 orders
  const ovPast = await (
    await fetch(`${env.baseUrl}/api/admin/overview?from=2020-01-01&to=2020-01-02`, {
      headers: ownA.adminHeaders,
    })
  ).json();
  assert.equal(ovPast.totals.paid_orders, 0);
  assert.equal(ovPast.downloads.total_sessions, 0);
});

test('health build info resolves BUILD_COMMIT / GIT_COMMIT / .build-commit / version.json safely and exposes commit on /health', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-buildinfo-test-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1. package.json fallback without commit
  fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ version: '1.2.3' }), 'utf8');
  assert.deepEqual(resolveServerBuildInfo({ rootDir: tmpDir, env: {} }), {
    version: '1.2.3',
    commit: null,
  });

  // 2. .build-commit file fallback
  fs.writeFileSync(path.join(tmpDir, '.build-commit'), '519083b\n', 'utf8');
  assert.deepEqual(resolveServerBuildInfo({ rootDir: tmpDir, env: {} }), {
    version: '1.2.3',
    commit: '519083b',
  });

  // 3. BUILD_COMMIT env takes precedence over .build-commit and GIT_COMMIT
  assert.deepEqual(
    resolveServerBuildInfo({
      rootDir: tmpDir,
      env: { BUILD_COMMIT: '  a1b2c3d  ', GIT_COMMIT: 'fffffff' },
    }),
    { version: '1.2.3', commit: 'a1b2c3d' },
  );

  // 4. Rejects unsafe / malformed commit strings and falls back cleanly
  assert.deepEqual(
    resolveServerBuildInfo({
      rootDir: tmpDir,
      env: { BUILD_COMMIT: 'bad commit; rm -rf /' },
    }),
    { version: '1.2.3', commit: '519083b' },
  );

  // 5. version.json overrides package.json when present
  fs.rmSync(path.join(tmpDir, '.build-commit'));
  fs.writeFileSync(
    path.join(tmpDir, 'version.json'),
    JSON.stringify({ version: '1.2.3', commit: 'deadbeef' }),
    'utf8',
  );
  assert.deepEqual(resolveServerBuildInfo({ rootDir: tmpDir, env: {} }), {
    version: '1.2.3',
    commit: 'deadbeef',
  });

  // 6. GET /health exposes injected buildInfo version & commit
  const env = await startTestServer({
    buildInfo: { version: '1.2.3', commit: 'a1b2c3d' },
  });
  t.after(() => env.close());

  const healthRes = await fetch(`${env.baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.db, 'ok');
  assert.equal(health.version, '1.2.3');
  assert.equal(health.commit, 'a1b2c3d');
});

test('dslrBooth Gen Z kioskUi config: korean-cream defaults, global update, per-booth override, and booth bootstrap delivery', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // 1. Default global settings include Korean Minimal preset & Gen Z kioskUi defaults
  const initSettings = await (
    await fetch(`${env.baseUrl}/api/admin/settings`, { headers: adminHeaders })
  ).json();
  assert.equal(initSettings.config.kioskUi.themePreset, 'korean-cream');
  assert.equal(initSettings.config.kioskUi.layoutOrientation, 'landscape');
  assert.equal(initSettings.config.kioskUi.buttonStyle, 'pill');
  assert.equal(initSettings.config.kioskUi.touchAnywhereToStart, true);
  assert.equal(initSettings.config.kioskUi.showWelcomeShowcase, true);
  assert.equal(initSettings.config.kioskUi.soundEnabled, true);
  assert.equal(initSettings.config.kioskUi.dateStampDefault, true);

  // 2. Provision two booths
  const b1 = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-cream', name: 'Siam Cream Booth' }),
    })
  ).json();
  const b2 = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-y2k', name: 'Night Club Y2K Booth' }),
    })
  ).json();

  // 3. Global update to pastel-brutal applies to booth-cream
  const globalPut = await fetch(`${env.baseUrl}/api/admin/settings`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({
      kioskUi: {
        themePreset: 'pastel-brutal',
        buttonStyle: 'brutal',
        fontStyle: 'playful-rounded',
        overlayOpacity: 14,
      },
    }),
  });
  assert.equal(globalPut.status, 200);

  // 4. Booth-specific override on booth-y2k does not affect booth-cream
  const patchB2 = await fetch(`${env.baseUrl}/api/admin/booths/booth-y2k`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({
      configOverride: {
        kioskUi: {
          themePreset: 'y2k-chrome',
          layoutOrientation: 'portrait',
          buttonStyle: 'glass',
          fontStyle: 'mono-retro',
          overlayOpacity: 48,
          touchAnywhereToStart: false,
          showWelcomeText: false,
          soundEnabled: false,
          dateStampDefault: false,
        },
      },
    }),
  });
  assert.equal(patchB2.status, 200);

  // 5. Verify both booths receive their exact effective kioskUi config on /config
  const boot1 = await (
    await fetch(`${env.baseUrl}/api/booths/booth-cream/config`, {
      headers: { Authorization: `Bearer ${b1.deviceToken}` },
    })
  ).json();
  assert.equal(boot1.config.kioskUi.themePreset, 'pastel-brutal');
  assert.equal(boot1.config.kioskUi.layoutOrientation, 'landscape');
  assert.equal(boot1.config.kioskUi.buttonStyle, 'brutal');
  assert.equal(boot1.config.kioskUi.touchAnywhereToStart, true);

  const boot2 = await (
    await fetch(`${env.baseUrl}/api/booths/booth-y2k/config`, {
      headers: { Authorization: `Bearer ${b2.deviceToken}` },
    })
  ).json();
  assert.equal(boot2.config.kioskUi.themePreset, 'y2k-chrome');
  assert.equal(boot2.config.kioskUi.layoutOrientation, 'portrait');
  assert.equal(boot2.config.kioskUi.buttonStyle, 'glass');
  assert.equal(boot2.config.kioskUi.fontStyle, 'mono-retro');
  assert.equal(boot2.config.kioskUi.overlayOpacity, 48);
  assert.equal(boot2.config.kioskUi.touchAnywhereToStart, false);
  assert.equal(boot2.config.kioskUi.showWelcomeText, false);
  assert.equal(boot2.config.kioskUi.soundEnabled, false);
  assert.equal(boot2.config.kioskUi.dateStampDefault, false);
});

test('B2B lobfon themePreset is accepted on global settings and booth bootstrap', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  const booth = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-lobfon', name: 'หลบฝน Booth' }),
    })
  ).json();

  const putGlobal = await fetch(`${env.baseUrl}/api/admin/settings`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({
      branding: {
        brandName: 'หลบฝน',
        logoUrl: '',
        backgroundUrl: '',
        backgroundColor: '#fff6e5',
        primaryColor: '#102a9a',
        secondaryColor: '#ffd500',
        textColor: '#101a3a',
      },
      welcome: {
        startButtonColor: '#ffd500',
      },
      kioskUi: {
        themePreset: 'lobfon',
        layoutOrientation: 'landscape',
        buttonStyle: 'rounded',
        fontStyle: 'modern-sans',
        overlayOpacity: 18,
      },
    }),
  });
  assert.equal(putGlobal.status, 200);
  const settings = await putGlobal.json();
  assert.equal(settings.config.kioskUi.themePreset, 'lobfon');
  assert.equal(settings.config.kioskUi.buttonStyle, 'rounded');
  assert.equal(settings.config.kioskUi.fontStyle, 'modern-sans');
  assert.equal(settings.config.branding.backgroundColor, '#fff6e5');
  assert.equal(settings.config.branding.primaryColor, '#102a9a');
  assert.equal(settings.config.branding.secondaryColor, '#ffd500');
  assert.equal(settings.config.welcome.startButtonColor, '#ffd500');

  const boot = await (
    await fetch(`${env.baseUrl}/api/booths/booth-lobfon/config`, {
      headers: { Authorization: `Bearer ${booth.deviceToken}` },
    })
  ).json();
  assert.equal(boot.config.kioskUi.themePreset, 'lobfon');
  assert.equal(boot.config.branding.brandName, 'หลบฝน');
  assert.equal(boot.config.branding.primaryColor, '#102a9a');
  assert.equal(boot.config.branding.textColor, '#101a3a');
  assert.equal(boot.config.welcome.startButtonColor, '#ffd500');
});

test('BETWEEN TAKES themePreset is accepted on global settings and booth bootstrap', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  const booth = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-bt', name: 'BSM Cafe Booth' }),
    })
  ).json();

  const putGlobal = await fetch(`${env.baseUrl}/api/admin/settings`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({
      branding: {
        brandName: 'Between Sun & Moon Coffee Roasters',
        logoUrl: '',
        backgroundUrl: '',
        backgroundColor: '#f3eee4',
        primaryColor: '#161616',
        secondaryColor: '#0047ab',
        textColor: '#161616',
      },
      welcome: {
        title: 'BETWEEN TAKES',
        subtitle: 'เลือกกรอบ · สแกนจ่าย · รับแถบฟิล์ม',
        startButtonColor: '#161616',
      },
      tutorial: { enabled: false, steps: [] },
      kioskUi: {
        themePreset: 'between-takes',
        layoutOrientation: 'landscape',
        buttonStyle: 'rounded',
        fontStyle: 'modern-sans',
        overlayOpacity: 12,
      },
      printer: {
        enabled: true,
        printerName: '',
        paperProfile: '2x6',
      },
    }),
  });
  assert.equal(putGlobal.status, 200);
  const settings = await putGlobal.json();
  assert.equal(settings.config.kioskUi.themePreset, 'between-takes');
  assert.equal(settings.config.branding.secondaryColor, '#0047ab');
  assert.equal(settings.config.tutorial.enabled, false);
  assert.equal(settings.config.printer.paperProfile, '2x6');

  const boot = await (
    await fetch(`${env.baseUrl}/api/booths/booth-bt/config`, {
      headers: { Authorization: `Bearer ${booth.deviceToken}` },
    })
  ).json();
  assert.equal(boot.config.kioskUi.themePreset, 'between-takes');
  assert.equal(boot.config.branding.brandName, 'Between Sun & Moon Coffee Roasters');
  assert.equal(boot.config.branding.primaryColor, '#161616');
  assert.equal(boot.config.welcome.startButtonColor, '#161616');
  assert.equal(boot.config.tutorial.enabled, false);
});

test('PromptPay fast QR inline dataUrl, throttled server-side Stripe reconciliation, tamper guards, and idempotent late webhook', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Provision booth, category, frame, and a fixed-discount voucher
  const booth = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'booth-fastpay', name: 'Fast Pay Booth' }),
    })
  ).json();
  const boothHeaders = {
    Authorization: `Bearer ${booth.deviceToken}`,
    'Content-Type': 'application/json',
  };
  const cat = await (
    await fetch(`${env.baseUrl}/api/admin/categories`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Fast Strip', priceSatang: 10000 }),
    })
  ).json();
  const frm = await (
    await fetch(`${env.baseUrl}/api/admin/frames`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        categoryId: cat.id,
        name: 'Fast 4-Cut',
        canvasWidth: 600,
        canvasHeight: 1800,
        slots: [{ x: 40, y: 60, width: 520, height: 370, rotation: 0 }],
      }),
    })
  ).json();
  const vCreate = await fetch(`${env.baseUrl}/api/admin/vouchers`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ code: 'DISC20', discountType: 'fixed', discountValue: 2000, maxUses: 5 }),
  });
  assert.equal(vCreate.status, 201);

  // Track retrieve calls to verify throttling
  let retrieveCalls = 0;
  const origRetrieve = env.stripe.paymentIntents.retrieve.bind(env.stripe.paymentIntents);
  env.stripe.paymentIntents.retrieve = async (id) => {
    retrieveCalls += 1;
    return origRetrieve(id);
  };

  // 1. Create PromptPay order -> returns instant local data:image/png QR dataUrl (zero CDN wait)
  const order1 = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders`, {
      method: 'POST',
      headers: boothHeaders,
      body: JSON.stringify({ frameId: frm.id, extraPrints: 0 }),
    })
  ).json();
  assert.ok(order1.qr.imageUrlPng.startsWith('data:image/png;base64,'));
  assert.equal(order1.qr.remoteImageUrlPng, `https://stripe.test/qr/${order1.paymentIntentId}.png`);
  assert.ok(order1.qr.data);

  // 2. Rapid consecutive GET /orders polls within 2s are throttled (only 1 Stripe retrieve)
  const pollA = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders/${order1.orderId}`, {
      headers: boothHeaders,
    })
  ).json();
  assert.equal(pollA.payment_status, 'pending');
  assert.equal(retrieveCalls, 1);

  const pollB = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders/${order1.orderId}`, {
      headers: boothHeaders,
    })
  ).json();
  assert.equal(pollB.payment_status, 'pending');
  assert.equal(retrieveCalls, 1);

  // 3. Stripe settles PaymentIntent BEFORE webhook arrives -> ?sync=1 / next poll reconciles to paid immediately
  const pi1 = env.stripe.intents.get(order1.paymentIntentId);
  pi1.status = 'succeeded';
  // Wait 1.05s to pass the 1000ms force-sync throttle window
  await new Promise((r) => setTimeout(r, 1050));
  const pollPaid = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders/${order1.orderId}?sync=1`, {
      headers: boothHeaders,
    })
  ).json();
  assert.equal(pollPaid.payment_status, 'paid');
  assert.equal(pollPaid.fulfillment_status, 'ready');
  assert.ok(pollPaid.paid_at);
  assert.equal(retrieveCalls, 2);

  // 4. Delayed Stripe webhook arrives AFTER server-side sync -> returns 200 idempotently, never flags paid_after_cancel
  const lateWebhook = await fetch(`${env.baseUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'stripe-signature': `valid:${WEBHOOK_SECRET}`,
    },
    body: JSON.stringify({
      id: 'evt_late_after_sync',
      type: 'payment_intent.succeeded',
      data: { object: pi1 },
    }),
  });
  assert.equal(lateWebhook.status, 200);
  const row1 = env.db.prepare(`SELECT payment_status FROM orders WHERE id = ?`).get(order1.orderId);
  assert.equal(row1.payment_status, 'paid');

  // 5. Tamper guard: mismatched amount on Stripe retrieve MUST NOT mark order paid
  const order2 = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders`, {
      method: 'POST',
      headers: boothHeaders,
      body: JSON.stringify({ frameId: frm.id, extraPrints: 0 }),
    })
  ).json();
  const pi2 = env.stripe.intents.get(order2.paymentIntentId);
  pi2.status = 'succeeded';
  pi2.amount = 100; // tampered!
  const pollTampered = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders/${order2.orderId}?sync=1`, {
      headers: boothHeaders,
    })
  ).json();
  assert.equal(pollTampered.payment_status, 'pending');

  // 6. Canceled PI reconciliation releases voucher usage cleanly
  const order3 = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders`, {
      method: 'POST',
      headers: boothHeaders,
      body: JSON.stringify({ frameId: frm.id, extraPrints: 0, voucherCode: 'DISC20' }),
    })
  ).json();
  assert.equal(env.db.prepare(`SELECT used_count FROM vouchers WHERE code = 'DISC20'`).get().used_count, 1);
  env.stripe.intents.get(order3.paymentIntentId).status = 'canceled';
  const pollCanceled = await (
    await fetch(`${env.baseUrl}/api/booths/booth-fastpay/orders/${order3.orderId}?sync=1`, {
      headers: boothHeaders,
    })
  ).json();
  assert.equal(pollCanceled.payment_status, 'expired');
  assert.equal(env.db.prepare(`SELECT used_count FROM vouchers WHERE code = 'DISC20'`).get().used_count, 0);
});

test('central fleet OTA push, rollback, status/ack incident recovery, RBAC isolation, and emergency payment-pause switch', async (t) => {
  const env = await startTestServer();
  t.after(() => env.close());

  // 1. Verify Migration v6+ schema
  assert.ok(env.db.pragma('user_version', { simple: true }) >= 7);

  const adminHeaders = {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
    'Content-Type': 'application/json',
  };

  // Create Owner A (booth-ota-a, stable) and Owner B (booth-ota-b, beta)
  const codeA = await (
    await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ note: 'OTA Owner A' }),
    })
  ).json();
  const regA = await fetch(`${env.baseUrl}/api/admin/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activationCode: codeA.code,
      email: 'ota-a@example.com',
      password: 'Password1234!',
      displayName: 'OTA Owner A',
      boothName: 'Booth OTA A',
      boothId: 'booth-ota-a',
    }),
  });
  assert.equal(regA.status, 201);
  const ownerACookie = regA.headers.get('set-cookie').split(';')[0];
  const ownerAData = await regA.json();
  const boothAToken = ownerAData.booth.deviceToken;

  const codeB = await (
    await fetch(`${env.baseUrl}/api/admin/activation-codes`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ note: 'OTA Owner B' }),
    })
  ).json();
  const regB = await fetch(`${env.baseUrl}/api/admin/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      activationCode: codeB.code,
      email: 'ota-b@example.com',
      password: 'Password1234!',
      displayName: 'OTA Owner B',
      boothName: 'Booth OTA B',
      boothId: 'booth-ota-b',
    }),
  });
  assert.equal(regB.status, 201);
  const ownerBCookie = regB.headers.get('set-cookie').split(';')[0];
  const ownerBData = await regB.json();
  const boothBToken = ownerBData.booth.deviceToken;

  // Set booth-ota-b to beta channel
  await fetch(`${env.baseUrl}/api/admin/booths/booth-ota-b`, {
    method: 'PATCH',
    headers: adminHeaders,
    body: JSON.stringify({ releaseChannel: 'beta' }),
  });

  // Upload 2 valid minimal ZIP releases: v1.2.4 (old stable) and v1.2.5 (latest stable)
  const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const rel1 = await (
    await fetch(`${env.baseUrl}/api/admin/releases`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        'Content-Type': 'application/zip',
        'X-Release-Version': '1.2.4',
        'X-Release-Channel': 'stable',
      },
      body: fakeZip,
    })
  ).json();
  assert.equal(rel1.release.version, '1.2.4');

  const rel2 = await (
    await fetch(`${env.baseUrl}/api/admin/releases`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        'Content-Type': 'application/zip',
        'X-Release-Version': '1.2.5',
        'X-Release-Channel': 'stable',
      },
      body: fakeZip,
    })
  ).json();
  assert.equal(rel2.release.version, '1.2.5');

  // 2. RBAC checks: Owner A cannot use emergency flag, cannot target Owner B's booth, cannot toggle global maintenance
  const ownerEmergRes = await fetch(`${env.baseUrl}/api/admin/releases/fleet-push`, {
    method: 'POST',
    headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ releaseId: rel2.release.id, emergency: true }),
  });
  assert.equal(ownerEmergRes.status, 403);

  const ownerCrossRes = await fetch(`${env.baseUrl}/api/admin/releases/fleet-push`, {
    method: 'POST',
    headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ releaseId: rel2.release.id, boothIds: ['booth-ota-b'] }),
  });
  assert.equal(ownerCrossRes.status, 403);

  const ownerGlobalMaintRes = await fetch(`${env.baseUrl}/api/admin/emergency-maintenance`, {
    method: 'PUT',
    headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused: true }),
  });
  assert.equal(ownerGlobalMaintRes.status, 403);

  const ownerCrossMaintRes = await fetch(`${env.baseUrl}/api/admin/booths/booth-ota-b/maintenance`, {
    method: 'PUT',
    headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused: true }),
  });
  assert.equal(ownerCrossMaintRes.status, 404);

  // Owner A fleet-push scopes strictly to Owner A's booth only
  const ownerPush = await (
    await fetch(`${env.baseUrl}/api/admin/releases/fleet-push`, {
      method: 'POST',
      headers: { Cookie: ownerACookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ releaseId: rel2.release.id }),
    })
  ).json();
  assert.equal(ownerPush.updatedCount, 1);
  assert.deepEqual(ownerPush.boothIds, ['booth-ota-a']);

  // 3. Super Admin emergency rollback push of v1.2.4 across ALL booths
  const rollbackPush = await (
    await fetch(`${env.baseUrl}/api/admin/releases/fleet-push`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ releaseId: rel1.release.id, channel: 'all', emergency: true }),
    })
  ).json();
  assert.equal(rollbackPush.ok, true);
  assert.equal(rollbackPush.updatedCount, 2);
  assert.equal(rollbackPush.emergency, true);

  // Heartbeat delivers pendingUpdate + emergencyUpdate + targetReleaseId and persists stale-idle OTA telemetry
  const hbA = await (
    await fetch(`${env.baseUrl}/api/booths/booth-ota-a/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cameraReady: true,
        printerReady: true,
        bridgeVersion: '1.2.5',
        kioskIdle: false,
        kioskScreen: 'capture',
        lastKioskActivityAt: '2026-12-07T10:00:00.000Z',
        otaWaitReason: 'waiting_kiosk_idle',
        otaStaleIdleMs: 300000,
      }),
    })
  ).json();
  assert.equal(hbA.pendingUpdate, true);
  assert.equal(hbA.emergencyUpdate, true);
  assert.equal(hbA.targetReleaseId, rel1.release.id);

  const adminBooths = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, { headers: adminHeaders })
  ).json();
  const boothARow = adminBooths.find((b) => b.id === 'booth-ota-a');
  assert.equal(boothARow.hardwareStatus.kioskIdle, false);
  assert.equal(boothARow.hardwareStatus.kioskScreen, 'capture');
  assert.equal(boothARow.hardwareStatus.lastKioskActivityAt, '2026-12-07T10:00:00.000Z');
  assert.equal(boothARow.hardwareStatus.otaWaitReason, 'waiting_kiosk_idle');
  assert.equal(boothARow.hardwareStatus.otaStaleIdleMs, 300000);

  // 4. Booth reports OTA progress -> rolled_back (clears target_release_id + opens ota_rolled_back incident) -> ack (auto-resolves!)
  const badStatusRes = await fetch(`${env.baseUrl}/api/booths/booth-ota-a/releases/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'bogus_status' }),
  });
  assert.equal(badStatusRes.status, 400);

  const dlStatusRes = await fetch(`${env.baseUrl}/api/booths/booth-ota-a/releases/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'downloading',
      progress: 48,
      message: 'กำลังดาวน์โหลด v1.2.4 (48% · 0.55 / 1.14 MB)',
      releaseId: rel1.release.id,
      version: '1.2.4',
    }),
  });
  assert.equal(dlStatusRes.status, 200);
  const dlRow = env.db
    .prepare(`SELECT ota_status, ota_progress, ota_message FROM booths WHERE id = 'booth-ota-a'`)
    .get();
  assert.equal(dlRow.ota_status, 'downloading');
  assert.equal(dlRow.ota_progress, 48);
  assert.match(dlRow.ota_message, /48%/);

  // Booth can also report a queued block reason so Admin immediately sees why it has not started
  const blockStatusRes = await fetch(`${env.baseUrl}/api/booths/booth-ota-b/releases/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'queued',
      progress: 5,
      message: 'ตู้ปิด Auto-OTA ไว้ (AUTO_OTA_UPDATE=false)',
      releaseId: rel1.release.id,
    }),
  });
  assert.equal(blockStatusRes.status, 200);

  const rbStatusRes = await fetch(`${env.baseUrl}/api/booths/booth-ota-a/releases/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'rolled_back',
      releaseId: rel1.release.id,
      version: '1.2.4',
      error: 'Health verification 15s failed',
    }),
  });
  assert.equal(rbStatusRes.status, 200);
  const boothAfterRb = env.db
    .prepare(
      `SELECT target_release_id, target_release_emergency, ota_status, ota_error FROM booths WHERE id = 'booth-ota-a'`,
    )
    .get();
  assert.equal(boothAfterRb.target_release_id, null);
  assert.equal(boothAfterRb.target_release_emergency, 0);
  assert.equal(boothAfterRb.ota_status, 'rolled_back');
  assert.equal(boothAfterRb.ota_error, 'Health verification 15s failed');

  const rbIncident = env.db
    .prepare(
      `SELECT status, code FROM booth_incidents WHERE booth_id = 'booth-ota-a' AND code = 'ota_rolled_back'`,
    )
    .get();
  assert.equal(rbIncident.status, 'open');

  // GET /api/admin/booths exposes otaStatus, otaError, and targetReleaseEmergency accurately
  const adminBoothsAfterRb = await (
    await fetch(`${env.baseUrl}/api/admin/booths`, { headers: adminHeaders })
  ).json();
  const boothAView = adminBoothsAfterRb.find((b) => b.id === 'booth-ota-a');
  const boothBView = adminBoothsAfterRb.find((b) => b.id === 'booth-ota-b');
  assert.equal(boothAView.otaStatus, 'rolled_back');
  assert.equal(boothAView.otaProgress, 0);
  assert.equal(boothAView.otaError, 'Health verification 15s failed');
  assert.equal(boothBView.otaStatus, 'queued');
  assert.equal(boothBView.otaProgress, 5);
  assert.match(boothBView.otaMessage, /AUTO_OTA_UPDATE=false/);
  assert.equal(boothBView.targetReleaseEmergency, true);

  // Booth reporting status='completed' (same-version short-circuit) maps to 'succeeded' and clears pendingUpdate immediately
  const compStatusRes = await fetch(`${env.baseUrl}/api/booths/booth-ota-b/releases/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      status: 'completed',
      progress: 100,
      message: 'เครื่องตู้เป็นเวอร์ชันล่าสุดแล้ว',
      releaseId: rel1.release.id,
      version: '1.2.4',
    }),
  });
  assert.equal(compStatusRes.status, 200);
  const compRow = env.db
    .prepare(
      `SELECT target_release_id, target_release_emergency, ota_status, ota_progress FROM booths WHERE id = 'booth-ota-b'`,
    )
    .get();
  assert.equal(compRow.target_release_id, null);
  assert.equal(compRow.target_release_emergency, 0);
  assert.equal(compRow.ota_status, 'succeeded');
  assert.equal(compRow.ota_progress, 100);

  // Subsequent successful OTA ack resolves the incident and sets ota_status = 'succeeded' + ota_progress = 100
  const ackRes = await fetch(`${env.baseUrl}/api/booths/booth-ota-a/releases/ack`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ releaseId: rel2.release.id, version: '1.2.5' }),
  });
  assert.equal(ackRes.status, 200);
  const ackRow = env.db
    .prepare(`SELECT ota_status, ota_progress, ota_message FROM booths WHERE id = 'booth-ota-a'`)
    .get();
  assert.equal(ackRow.ota_status, 'succeeded');
  assert.equal(ackRow.ota_progress, 100);
  assert.match(ackRow.ota_message, /v1\.2\.5/);
  const resolvedRbInc = env.db
    .prepare(
      `SELECT status, resolved_by FROM booth_incidents WHERE booth_id = 'booth-ota-a' AND code = 'ota_rolled_back'`,
    )
    .get();
  assert.equal(resolvedRbInc.status, 'resolved');
  assert.equal(resolvedRbInc.resolved_by, 'auto_recovery');

  // 5. Emergency Maintenance / Payment-Pause enforcement on POST /orders & heartbeat
  const cat = await (
    await fetch(`${env.baseUrl}/api/admin/categories`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'EmergCat', priceSatang: 10000 }),
    })
  ).json();
  const frm = await (
    await fetch(`${env.baseUrl}/api/admin/frames`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        categoryId: cat.id,
        name: 'EmergFrame',
        canvasWidth: 600,
        canvasHeight: 1800,
        slots: [{ x: 40, y: 60, width: 520, height: 370, rotation: 0 }],
      }),
    })
  ).json();
  await fetch(`${env.baseUrl}/api/admin/vouchers`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ code: 'FREEEMERG', discountType: 'free', discountValue: 0 }),
  });

  // Enable global payment pause (pausePaymentsOnly: true)
  const pauseRes = await fetch(`${env.baseUrl}/api/admin/emergency-maintenance`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({
      paused: true,
      pausePaymentsOnly: true,
      message: 'พักระบบ PromptPay ชั่วคราว 5 นาที',
    }),
  });
  assert.equal(pauseRes.status, 200);

  // Heartbeat reports maintenance.paused = true
  const hbPaused = await (
    await fetch(`${env.baseUrl}/api/booths/booth-ota-b/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cameraReady: true, printerReady: true }),
    })
  ).json();
  assert.equal(hbPaused.maintenance.paused, true);
  assert.equal(hbPaused.maintenance.scope, 'global');
  assert.equal(hbPaused.maintenance.message, 'พักระบบ PromptPay ชั่วคราว 5 นาที');

  // PromptPay order rejected with 503 payments_paused
  const blockedPromptPay = await fetch(`${env.baseUrl}/api/booths/booth-ota-b/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: frm.id, extraPrints: 0 }),
  });
  assert.equal(blockedPromptPay.status, 503);
  const blockedBody = await blockedPromptPay.json();
  assert.equal(blockedBody.error, 'payments_paused');
  assert.equal(blockedBody.message, 'พักระบบ PromptPay ชั่วคราว 5 นาที');

  // 100% Free voucher STILL works when pausePaymentsOnly === true
  const allowedFree = await fetch(`${env.baseUrl}/api/booths/booth-ota-b/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: frm.id, extraPrints: 0, voucherCode: 'FREEEMERG' }),
  });
  assert.equal(allowedFree.status, 201);

  // Full pause (pausePaymentsOnly: false) blocks even free vouchers and does NOT consume voucher usage
  await fetch(`${env.baseUrl}/api/admin/emergency-maintenance`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({ paused: true, pausePaymentsOnly: false, message: 'ปิดปรับปรุงระบบทั้งหมดชั่วคราว' }),
  });
  const blockedAll = await fetch(`${env.baseUrl}/api/booths/booth-ota-b/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: frm.id, extraPrints: 0, voucherCode: 'FREEEMERG' }),
  });
  assert.equal(blockedAll.status, 503);
  assert.equal(
    env.db.prepare(`SELECT used_count FROM vouchers WHERE code = 'FREEEMERG'`).get().used_count,
    1,
  );

  // Resume global maintenance + verify Owner B can pause only booth-ota-b
  await fetch(`${env.baseUrl}/api/admin/emergency-maintenance`, {
    method: 'PUT',
    headers: adminHeaders,
    body: JSON.stringify({ paused: false }),
  });
  const ownerBMaint = await fetch(`${env.baseUrl}/api/admin/booths/booth-ota-b/maintenance`, {
    method: 'PUT',
    headers: { Cookie: ownerBCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ paused: true, message: 'ตู้ B พักทำความสะอาด' }),
  });
  assert.equal(ownerBMaint.status, 200);

  const boothBBlocked = await fetch(`${env.baseUrl}/api/booths/booth-ota-b/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothBToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: frm.id, extraPrints: 0 }),
  });
  assert.equal(boothBBlocked.status, 503);

  // Booth A remains unpaused and accepts PromptPay normally
  const boothAAllowed = await fetch(`${env.baseUrl}/api/booths/booth-ota-a/orders`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${boothAToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ frameId: frm.id, extraPrints: 0 }),
  });
  assert.equal(boothAAllowed.status, 201);
});
