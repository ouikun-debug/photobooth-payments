import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server/app.mjs';
import {
  beamChargeMatchesOrder,
  createBeamClient,
  extractBeamQrPayload,
  resolvePaymentProviderConfig,
  toPublicPaymentProviderConfig,
  verifyBeamWebhookSignature,
} from '../src/server/beam.mjs';
import { createBackupManager } from '../src/server/backup.mjs';
import {
  openDatabase,
  savePaymentProviderConfig,
  getStoredPaymentProviderConfig,
} from '../src/server/db.mjs';
import { createMediaStore } from '../src/server/storage.mjs';
import { sha256 } from '../src/server/auth.mjs';

const ADMIN_TOKEN = 'test-admin-token-beam-provider-32chars!!';
const WEBHOOK_SECRET = 'whsec_test_beam_suite';

function createMockStripe() {
  return {
    paymentIntents: {
      async create() {
        throw new Error('stripe_should_not_be_called_in_beam_mode');
      },
      async retrieve() {
        throw new Error('stripe_should_not_be_called_in_beam_mode');
      },
      async cancel() {
        throw new Error('stripe_should_not_be_called_in_beam_mode');
      },
    },
    webhooks: {
      constructEvent() {
        throw new Error('stripe_webhook_unused');
      },
    },
  };
}

async function startBeamTestServer({ beamFetch } = {}) {
  const tmpMediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-beam-media-'));
  const tmpReleasesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-beam-releases-'));
  const tmpBackupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-beam-backups-'));
  const db = openDatabase(':memory:');
  const mediaStore = createMediaStore(tmpMediaDir);
  const backupManager = createBackupManager({ db, backupsDir: tmpBackupsDir, retentionCount: 2 });

  const app = createApp({
    db,
    stripe: createMockStripe(),
    mediaStore,
    mailer: { isConfigured: false, async sendDownloadEmail() {}, close() {} },
    backupManager,
    config: {
      nodeEnv: 'test',
      publicBaseUrl: 'https://booth.example.com',
      webhookSecret: WEBHOOK_SECRET,
      adminToken: ADMIN_TOKEN,
      trustCloudflare: true,
      enableRateLimit: false,
      secureCookie: false,
      databasePath: ':memory:',
      releasesDir: tmpReleasesDir,
      beamEnv: beamFetch ? { fetchImpl: beamFetch } : {},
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

  return { baseUrl, db, close };
}

test('Beam webhook HMAC verifies against official sample vector', () => {
  const hmacKey = 'KOFELguf5L1ltuDlkDHGUkPPnQhrgYYijTR4Fqh7APc=';
  const signature = '1XzWtJHZ9Y1tmjkA/XZUIn1ZHrUQp1d0Ms0oDQfJBto=';
  const body =
    '{"chargeId":"ch_30GtUweMWec7r2hHIsV5xxQeJKp","merchantId":"m_2sHxsByPwESKYM4nMwdEBdhubPS","referenceId":"order#10001","status":"SUCCEEDED","currency":"THB","amount":3000000,"source":"PAYMENT_LINK","sourceId":"57Iot6c11o","transactionTime":"2025-07-23T10:16:12Z","paymentMethod":{"paymentMethodType":"CARD","card":{"last4":"1111","brand":"VISA"},"cardInstallments":null,"cardNetworkToken":null,"qrPromptPay":null,"alipay":null,"weChatPay":null,"trueMoney":null,"linePay":null,"shopeePay":null,"bangkokBankApp":null,"kPlus":null,"scbEasy":null,"krungsriApp":null},"failureCode":"","customer":{"primaryPhone":{"countryCode":"+66","number":"0958051075"},"email":"","deliveryAddress":{"contactName":"","phone":{"countryCode":"","number":""},"address":{"streetAddress":"","city":"","country":"","postCode":""}}},"createdAt":"2025-07-23T10:15:56.102401Z","updatedAt":"2025-07-23T10:16:17.418991Z"}';
  assert.equal(verifyBeamWebhookSignature(body, signature, hmacKey), true);
  assert.equal(verifyBeamWebhookSignature(body, 'wrong', hmacKey), false);
  assert.equal(verifyBeamWebhookSignature(` ${body}`, signature, hmacKey), false);
});

test('resolvePaymentProviderConfig masks secrets and prefers DB over env', () => {
  const resolved = resolvePaymentProviderConfig(
    {
      provider: 'beam',
      beamMerchantId: 'm_db',
      beamApiKey: 'db-secret-key',
      beamWebhookSecret: 'db-hmac',
      beamApiBaseUrl: 'playground',
    },
    {
      PAYMENT_PROVIDER: 'stripe',
      BEAM_MERCHANT_ID: 'm_env',
      BEAM_API_KEY: 'env-key',
      BEAM_WEBHOOK_SECRET: 'env-hmac',
    },
  );
  assert.equal(resolved.provider, 'beam');
  assert.equal(resolved.beamMerchantId, 'm_db');
  assert.equal(resolved.beamApiKey, 'db-secret-key');
  assert.equal(resolved.beamApiBaseUrl, 'https://playground.api.beamcheckout.com');
  const pub = toPublicPaymentProviderConfig(resolved);
  assert.equal(pub.beamApiKey.configured, true);
  assert.equal(pub.beamApiKey.last4, '-key');
  assert.equal(pub.beamWebhookSecret.last4, 'hmac');
  assert.ok(!JSON.stringify(pub).includes('db-secret-key'));
});

test('beamChargeMatchesOrder and extractBeamQrPayload helpers', () => {
  const order = { id: 'ord-1', amount: 19900, currency: 'thb' };
  assert.equal(beamChargeMatchesOrder({ amount: 19900, currency: 'THB', referenceId: 'ord-1' }, order), true);
  assert.equal(beamChargeMatchesOrder({ amount: 100, currency: 'THB', referenceId: 'ord-1' }, order), false);
  const qr = extractBeamQrPayload({
    actionRequired: 'ENCODED_IMAGE',
    chargeId: 'ch_test',
    encodedImage: {
      expiry: '2030-01-01T00:00:00Z',
      imageBase64Encoded: 'abc',
      rawData: '000201',
    },
  });
  assert.equal(qr.chargeId, 'ch_test');
  assert.equal(qr.imageUrlPng, 'data:image/png;base64,abc');
  assert.equal(qr.data, '000201');
});

test('createBeamClient sends Basic auth + idempotency and parses QR charge', async () => {
  let seen;
  const client = createBeamClient({
    merchantId: 'm_1',
    apiKey: 'k_1',
    apiBaseUrl: 'https://playground.api.beamcheckout.com',
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return {
        ok: true,
        status: 201,
        async text() {
          return JSON.stringify({
            actionRequired: 'ENCODED_IMAGE',
            chargeId: 'ch_1',
            encodedImage: {
              expiry: '2030-01-01T00:00:00Z',
              imageBase64Encoded: 'qq',
              rawData: 'QRDATA',
            },
          });
        },
      };
    },
  });
  const res = await client.createQrPromptPayCharge({
    amountSatang: 15000,
    referenceId: 'order-uuid',
    returnUrl: 'https://booth.example.com',
    expiryTimeIso: '2030-01-01T00:00:00Z',
    idempotencyKey: 'pb-order-order-uuid',
  });
  assert.equal(res.chargeId, 'ch_1');
  assert.match(seen.url, /\/api\/v1\/charges$/);
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers['x-beam-idempotency-key'], 'pb-order-order-uuid');
  assert.match(seen.init.headers.Authorization, /^Basic /);
  const decoded = Buffer.from(seen.init.headers.Authorization.slice(6), 'base64').toString('utf8');
  assert.equal(decoded, 'm_1:k_1');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.amount, 15000);
  assert.equal(body.currency, 'THB');
  assert.equal(body.paymentMethod.paymentMethodType, 'QR_PROMPT_PAY');
});

test('Admin payment-provider API stores Beam secrets masked; Beam order + webhook marks paid', async () => {
  const chargeId = 'ch_beam_live_1';
  let seenOrderId = '';
  const beamFetch = async (url, init) => {
    const href = String(url);
    if (href.includes('/api/v1/charges') && init?.method === 'POST') {
      return {
        ok: true,
        status: 201,
        async text() {
          return JSON.stringify({
            actionRequired: 'ENCODED_IMAGE',
            chargeId,
            encodedImage: {
              expiry: new Date(Date.now() + 600_000).toISOString(),
              imageBase64Encoded:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
              rawData: '00020101021229370016A000000677010111011300668123456785802TH6304ABCD',
            },
          });
        },
      };
    }
    if (href.includes(`/api/v1/charges/${chargeId}`)) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            chargeId,
            status: 'SUCCEEDED',
            currency: 'THB',
            amount: 19900,
            referenceId: seenOrderId,
          });
        },
      };
    }
    throw new Error(`unexpected Beam fetch ${href}`);
  };

  const env = await startBeamTestServer({ beamFetch });
  try {
    assert.equal(env.db.pragma('user_version', { simple: true }), 10);
    assert.ok(env.db.prepare(`SELECT 1 FROM beam_events LIMIT 1`).get() === undefined);

    const adminHeaders = {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      'Content-Type': 'application/json',
    };

    // Seed category/frame/booth
    const boothToken = 'booth-beam-token-aaaaaaaa';
    env.db
      .prepare(
        `INSERT INTO booths (id, name, token_hash, enabled, created_at, config_json, status_json)
         VALUES ('booth-beam', 'Beam Booth', ?, 1, datetime('now'), '{}', '{}')`,
      )
      .run(sha256(boothToken));
    env.db
      .prepare(
        `INSERT INTO frame_categories (id, name, price_satang, extra_print_price_satang, extra_print_enabled, enabled, sort_order, created_at)
         VALUES ('cat-beam', 'Beam Cat', 19900, 0, 0, 1, 1, datetime('now'))`,
      )
      .run();
    env.db
      .prepare(
        `INSERT INTO frames (id, category_id, name, enabled, sort_order, created_at, slots_json, booth_ids_json)
         VALUES ('frame-beam', 'cat-beam', 'Frame', 1, 1, datetime('now'), '[]', NULL)`,
      )
      .run();

    const putMissing = await fetch(`${env.baseUrl}/api/admin/payment-provider`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ provider: 'beam', beamMerchantId: 'm_only' }),
    });
    assert.equal(putMissing.status, 400);

    const hmacKey = Buffer.from('beam-test-hmac-secret-bytes!!').toString('base64');
    const putOk = await fetch(`${env.baseUrl}/api/admin/payment-provider`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        provider: 'beam',
        beamMerchantId: 'm_beam_test',
        beamApiKey: 'beam_api_key_secret_value',
        beamWebhookSecret: hmacKey,
        beamApiBaseUrl: 'playground',
      }),
    });
    assert.equal(putOk.status, 200);
    const pub = await putOk.json();
    assert.equal(pub.provider, 'beam');
    assert.equal(pub.beamApiKey.configured, true);
    assert.ok(!JSON.stringify(pub).includes('beam_api_key_secret_value'));
    assert.ok(!JSON.stringify(pub).includes(hmacKey));

    const stored = getStoredPaymentProviderConfig(env.db);
    assert.equal(stored.beamApiKey, 'beam_api_key_secret_value');

    const orderRes = await fetch(`${env.baseUrl}/api/booths/booth-beam/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${boothToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ frameId: 'frame-beam', extraPrints: 0 }),
    });
    const orderText = await orderRes.text();
    assert.equal(orderRes.status, 201, orderText);
    const orderJson = JSON.parse(orderText);
    seenOrderId = orderJson.orderId;
    assert.equal(orderJson.paymentProvider, 'beam');
    assert.equal(orderJson.paymentIntentId, chargeId);
    assert.ok(orderJson.qr?.imageUrlPng || orderJson.qr?.data);

    const row = env.db
      .prepare(`SELECT payment_provider, payment_intent_id FROM orders WHERE id = ?`)
      .get(seenOrderId);
    assert.equal(row.payment_provider, 'beam');
    assert.equal(row.payment_intent_id, chargeId);

    const webhookBody = JSON.stringify({
      chargeId,
      merchantId: 'm_beam_test',
      referenceId: seenOrderId,
      status: 'SUCCEEDED',
      currency: 'THB',
      amount: 19900,
      source: 'API',
      sourceId: chargeId,
      transactionTime: new Date().toISOString(),
      paymentMethod: { paymentMethodType: 'QR_PROMPT_PAY', qrPromptPay: {} },
      failureCode: '',
      customer: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const signature = crypto
      .createHmac('sha256', Buffer.from(hmacKey, 'base64'))
      .update(webhookBody)
      .digest('base64');

    const whBad = await fetch(`${env.baseUrl}/webhooks/beam`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Beam-Event': 'charge.succeeded',
        'X-Beam-Signature': 'bad',
      },
      body: webhookBody,
    });
    assert.equal(whBad.status, 400);

    const whOk = await fetch(`${env.baseUrl}/webhooks/beam`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Beam-Event': 'charge.succeeded',
        'X-Beam-Signature': signature,
      },
      body: webhookBody,
    });
    assert.equal(whOk.status, 200, await whOk.text());
    const paid = env.db
      .prepare(`SELECT payment_status, fulfillment_status FROM orders WHERE id = ?`)
      .get(seenOrderId);
    assert.equal(paid.payment_status, 'paid');
    assert.equal(paid.fulfillment_status, 'ready');

    const whDup = await fetch(`${env.baseUrl}/webhooks/beam`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Beam-Event': 'charge.succeeded',
        'X-Beam-Signature': signature,
      },
      body: webhookBody,
    });
    assert.equal(whDup.status, 200);
    const dupJson = await whDup.json();
    assert.equal(dupJson.duplicate, true);

    // Owner cannot read payment-provider
    // Superadmin GET still masks
    const getRes = await fetch(`${env.baseUrl}/api/admin/payment-provider`, { headers: adminHeaders });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.provider, 'beam');
    assert.ok(!JSON.stringify(getJson).includes('beam_api_key_secret_value'));
  } finally {
    await env.close();
  }
});

test('savePaymentProviderConfig keeps prior secrets when patch omits them', () => {
  const db = openDatabase(':memory:');
  try {
    savePaymentProviderConfig(
      db,
      {
        provider: 'beam',
        beamMerchantId: 'm1',
        beamApiKey: 'key-one',
        beamWebhookSecret: 'hmac-one',
      },
      'tester',
    );
    savePaymentProviderConfig(
      db,
      {
        provider: 'beam',
        beamMerchantId: 'm2',
      },
      'tester',
    );
    const stored = getStoredPaymentProviderConfig(db);
    assert.equal(stored.beamMerchantId, 'm2');
    assert.equal(stored.beamApiKey, 'key-one');
    assert.equal(stored.beamWebhookSecret, 'hmac-one');
  } finally {
    db.close();
  }
});
