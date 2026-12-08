import crypto from 'node:crypto';

export const BEAM_API_BASE_PRODUCTION = 'https://api.beamcheckout.com';
export const BEAM_API_BASE_PLAYGROUND = 'https://playground.api.beamcheckout.com';

export const DEFAULT_PAYMENT_PROVIDER_CONFIG = {
  provider: 'stripe',
  beamMerchantId: '',
  beamApiKey: '',
  beamWebhookSecret: '',
  beamApiBaseUrl: BEAM_API_BASE_PRODUCTION,
  updatedAt: null,
  updatedBy: null,
};

/**
 * Verify Beam webhook HMAC-SHA256 signature (X-Beam-Signature is base64).
 * HMAC key from Lighthouse is also a base64-encoded secret.
 * Exported for unit tests with the official sample vectors.
 */
export function verifyBeamWebhookSignature(rawBody, signatureHeader, webhookSecretBase64) {
  if (!webhookSecretBase64 || !signatureHeader) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  let key;
  try {
    key = Buffer.from(String(webhookSecretBase64).trim(), 'base64');
  } catch {
    return false;
  }
  if (!key.length) return false;
  const expected = crypto.createHmac('sha256', key).update(body).digest('base64');
  const provided = String(signatureHeader).trim();
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function normalizeBeamApiBaseUrl(value) {
  const raw = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
  if (!raw) return BEAM_API_BASE_PRODUCTION;
  if (raw === 'playground' || raw === BEAM_API_BASE_PLAYGROUND) return BEAM_API_BASE_PLAYGROUND;
  if (raw === 'production' || raw === BEAM_API_BASE_PRODUCTION) return BEAM_API_BASE_PRODUCTION;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return BEAM_API_BASE_PRODUCTION;
    return u.origin;
  } catch {
    return BEAM_API_BASE_PRODUCTION;
  }
}

export function maskSecret(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return { configured: false, last4: null };
  return { configured: true, last4: s.slice(-4) };
}

/**
 * Merge DB-stored payment provider config with optional process env fallbacks.
 * DB secrets win when non-empty; env fills gaps (ops bootstrap / first deploy).
 */
export function resolvePaymentProviderConfig(stored, env = {}) {
  const base = {
    ...DEFAULT_PAYMENT_PROVIDER_CONFIG,
    ...(stored && typeof stored === 'object' ? stored : {}),
  };
  const envProvider = String(env.PAYMENT_PROVIDER || '')
    .trim()
    .toLowerCase();
  const providerRaw = String(base.provider || envProvider || 'stripe')
    .trim()
    .toLowerCase();
  const provider = providerRaw === 'beam' ? 'beam' : 'stripe';

  const beamMerchantId =
    (typeof base.beamMerchantId === 'string' && base.beamMerchantId.trim()) ||
    (typeof env.BEAM_MERCHANT_ID === 'string' && env.BEAM_MERCHANT_ID.trim()) ||
    '';
  const beamApiKey =
    (typeof base.beamApiKey === 'string' && base.beamApiKey.trim()) ||
    (typeof env.BEAM_API_KEY === 'string' && env.BEAM_API_KEY.trim()) ||
    '';
  const beamWebhookSecret =
    (typeof base.beamWebhookSecret === 'string' && base.beamWebhookSecret.trim()) ||
    (typeof env.BEAM_WEBHOOK_SECRET === 'string' && env.BEAM_WEBHOOK_SECRET.trim()) ||
    '';
  const beamApiBaseUrl = normalizeBeamApiBaseUrl(
    base.beamApiBaseUrl || env.BEAM_API_BASE_URL || BEAM_API_BASE_PRODUCTION,
  );

  return {
    provider,
    beamMerchantId,
    beamApiKey,
    beamWebhookSecret,
    beamApiBaseUrl,
    updatedAt: typeof base.updatedAt === 'string' ? base.updatedAt : null,
    updatedBy: typeof base.updatedBy === 'string' ? base.updatedBy : null,
    beamReady: Boolean(beamMerchantId && beamApiKey),
    webhookReady: Boolean(beamWebhookSecret),
  };
}

/** Public Admin/API view — never returns plaintext secrets. */
export function toPublicPaymentProviderConfig(resolved) {
  return {
    provider: resolved.provider === 'beam' ? 'beam' : 'stripe',
    beamMerchantId: resolved.beamMerchantId || '',
    beamApiBaseUrl: resolved.beamApiBaseUrl,
    beamApiKey: maskSecret(resolved.beamApiKey),
    beamWebhookSecret: maskSecret(resolved.beamWebhookSecret),
    beamReady: Boolean(resolved.beamReady),
    webhookReady: Boolean(resolved.webhookReady),
    updatedAt: resolved.updatedAt,
    updatedBy: resolved.updatedBy,
  };
}

export function createBeamClient({
  merchantId,
  apiKey,
  apiBaseUrl = BEAM_API_BASE_PRODUCTION,
  fetchImpl = globalThis.fetch,
}) {
  const base = normalizeBeamApiBaseUrl(apiBaseUrl);
  const authHeader = `Basic ${Buffer.from(`${merchantId}:${apiKey}`, 'utf8').toString('base64')}`;

  async function request(method, path, { body, idempotencyKey, signal } = {}) {
    const headers = {
      Authorization: authHeader,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (idempotencyKey) headers['x-beam-idempotency-key'] = String(idempotencyKey).slice(0, 255);

    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: signal || AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const detail =
        (json && (json.message || json.error || json.title)) || text.slice(0, 300) || res.statusText;
      const err = new Error(`beam_http_${res.status}: ${detail}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  return {
    apiBaseUrl: base,
    async createQrPromptPayCharge({ amountSatang, referenceId, returnUrl, expiryTimeIso, idempotencyKey }) {
      const payload = {
        amount: Math.trunc(Number(amountSatang)),
        currency: 'THB',
        paymentMethod: {
          paymentMethodType: 'QR_PROMPT_PAY',
          qrPromptPay: {
            expiryTime: expiryTimeIso,
          },
        },
        referenceId: String(referenceId),
        returnUrl: String(returnUrl),
        skip3dsFlow: true,
      };
      return request('POST', '/api/v1/charges', {
        body: payload,
        idempotencyKey: idempotencyKey || `pb-order-${referenceId}`,
      });
    },
    async getCharge(chargeId) {
      return request('GET', `/api/v1/charges/${encodeURIComponent(chargeId)}`);
    },
  };
}

/** Normalize Beam charge currency/amount against our order (satang, thb). */
export function beamChargeMatchesOrder(charge, order) {
  if (!charge || !order) return false;
  const currency = String(charge.currency || '')
    .trim()
    .toLowerCase();
  const amount = Number(charge.amount);
  if (!Number.isFinite(amount)) return false;
  if (currency && currency !== String(order.currency || 'thb').toLowerCase()) return false;
  if (amount !== Number(order.amount)) return false;
  const ref = typeof charge.referenceId === 'string' ? charge.referenceId.trim() : '';
  if (ref && ref !== order.id) return false;
  return true;
}

export function extractBeamQrPayload(chargeCreateResponse) {
  const encoded = chargeCreateResponse?.encodedImage || {};
  const imageBase64 = typeof encoded.imageBase64Encoded === 'string' ? encoded.imageBase64Encoded : '';
  const rawData = typeof encoded.rawData === 'string' ? encoded.rawData : null;
  const expiry = typeof encoded.expiry === 'string' ? encoded.expiry : null;
  const chargeId = typeof chargeCreateResponse?.chargeId === 'string' ? chargeCreateResponse.chargeId : null;
  let imageUrlPng = null;
  if (imageBase64) {
    imageUrlPng = imageBase64.startsWith('data:') ? imageBase64 : `data:image/png;base64,${imageBase64}`;
  }
  return {
    chargeId,
    actionRequired: chargeCreateResponse?.actionRequired || null,
    imageUrlPng,
    data: rawData,
    expiresAt: expiry,
  };
}
