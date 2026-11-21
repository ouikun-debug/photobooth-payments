import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';
import Stripe from 'stripe';

const app = express();
const port = Number(process.env.PORT || 8080);
const databasePath = process.env.DATABASE_PATH || './data/photobooth.sqlite';
const publicBaseUrl = process.env.PUBLIC_BASE_URL;
const stripeKey = process.env.STRIPE_SECRET_KEY;
const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
const adminToken = process.env.ADMIN_TOKEN;

if (!stripeKey || !webhookSecret || !adminToken || !publicBaseUrl) {
  throw new Error('Set STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, ADMIN_TOKEN, and PUBLIC_BASE_URL.');
}

fs.mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
const db = new Database(databasePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS booths (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_seen_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS offers (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount >= 1000),
    mode TEXT NOT NULL CHECK(mode IN ('print','gif','boomerang','video')),
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    booth_id TEXT NOT NULL REFERENCES booths(id),
    offer_id TEXT NOT NULL REFERENCES offers(id),
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'thb',
    checkout_session_id TEXT UNIQUE,
    payment_intent_id TEXT UNIQUE,
    payment_status TEXT NOT NULL DEFAULT 'pending',
    fulfillment_status TEXT NOT NULL DEFAULT 'waiting_payment',
    created_at TEXT NOT NULL,
    paid_at TEXT,
    started_at TEXT,
    completed_at TEXT,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS stripe_events (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    received_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS orders_booth_created ON orders(booth_id, created_at);
  CREATE INDEX IF NOT EXISTS orders_paid_at ON orders(paid_at);
`);

const stripe = new Stripe(stripeKey);
const now = () => new Date().toISOString();
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const safeEqual = (a, b) => {
  const left = Buffer.from(a || '');
  const right = Buffer.from(b || '');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

function requireAdmin(req, res, next) {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!safeEqual(token, adminToken)) return res.status(401).json({ error: 'unauthorized' });
  next();
}

function requireBooth(req, res, next) {
  const booth = db.prepare('SELECT * FROM booths WHERE id = ? AND enabled = 1').get(req.params.boothId);
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!booth || !safeEqual(sha256(token), booth.token_hash)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  req.booth = booth;
  db.prepare('UPDATE booths SET last_seen_at = ? WHERE id = ?').run(now(), booth.id);
  next();
}

// Stripe needs the original, unparsed body for signature verification.
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), (req, res) => {
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), webhookSecret);
  } catch (error) {
    return res.status(400).send(`Invalid Stripe signature: ${error.message}`);
  }

  const processEvent = db.transaction(() => {
    if (db.prepare('SELECT id FROM stripe_events WHERE id = ?').get(event.id)) return;
    db.prepare('INSERT INTO stripe_events (id, type, received_at) VALUES (?, ?, ?)').run(event.id, event.type, now());

  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
      const session = event.data.object;
      if (session.payment_status !== 'paid') return;
      const orderId = session.metadata?.order_id;
      const order = orderId && db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
      // The Checkout creation response can race with webhook delivery. Roll back and
      // ask Stripe to retry when the corresponding order/session hasn't been stored yet.
      if (!order || !order.checkout_session_id) throw new Error('Checkout session is not linked to an order yet.');
      if (order.checkout_session_id !== session.id || order.booth_id !== session.metadata?.booth_id ||
          order.offer_id !== session.metadata?.offer_id || order.amount !== session.amount_total ||
          order.currency !== session.currency) throw new Error('Checkout session does not match its order.');

      db.prepare(`UPDATE orders SET payment_status='paid', fulfillment_status='queued',
        payment_intent_id=?, paid_at=? WHERE id=? AND payment_status='pending'`)
        .run(session.payment_intent || null, now(), order.id);
    }

    if (event.type === 'checkout.session.async_payment_failed' || event.type === 'checkout.session.expired') {
      const session = event.data.object;
      db.prepare(`UPDATE orders SET payment_status=?, fulfillment_status=?
        WHERE checkout_session_id=? AND payment_status='pending'`)
        .run(event.type.endsWith('expired') ? 'expired' : 'failed', 'not_started', session.id);
    }
  });

  try {
    processEvent();
    res.json({ received: true });
  } catch (error) {
    console.error('Webhook processing failed:', error);
    res.status(500).json({ error: 'webhook_processing_failed' });
  }
});

app.use(express.json({ limit: '64kb' }));
app.use(express.static('public', { index: false }));
app.get('/', (_req, res) => res.sendFile(path.resolve('public/admin.html')));
app.get('/payment-status', (_req, res) => res.sendFile(path.resolve('public/payment-status.html')));

app.get('/health', (_req, res) => res.json({ ok: true, at: now() }));

app.post('/api/booths/:boothId/heartbeat', requireBooth, (req, res) => {
  res.json({ ok: true, serverTime: now() });
});

// Device credentials are only used by the local bridge, never by the kiosk browser.
app.get('/api/booths/:boothId/offers', requireBooth, (_req, res) => {
  res.json(db.prepare('SELECT id, label, amount, mode FROM offers WHERE enabled=1 ORDER BY label').all());
});

app.post('/api/booths/:boothId/orders', requireBooth, async (req, res) => {
  const offer = db.prepare('SELECT * FROM offers WHERE id=? AND enabled=1').get(req.body?.offerId);
  if (!offer) return res.status(400).json({ error: 'unknown_offer' });
  const orderId = crypto.randomUUID();
  const createdAt = now();
  db.prepare(`INSERT INTO orders (id, booth_id, offer_id, amount, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(orderId, req.booth.id, offer.id, offer.amount, createdAt);
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['promptpay'],
      line_items: [{ quantity: 1, price_data: {
        currency: 'thb', unit_amount: offer.amount,
        product_data: { name: offer.label }
      }}],
      metadata: { order_id: orderId, booth_id: req.booth.id, offer_id: offer.id },
      expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
      success_url: `${publicBaseUrl}/payment-status?order=${encodeURIComponent(orderId)}`,
      cancel_url: `${publicBaseUrl}/payment-status?order=${encodeURIComponent(orderId)}`
    }, { idempotencyKey: `booth-order-${orderId}` });
    db.prepare('UPDATE orders SET checkout_session_id=? WHERE id=?').run(session.id, orderId);
    res.status(201).json({ orderId, checkoutUrl: session.url, expiresAt: session.expires_at });
  } catch (error) {
    db.prepare(`UPDATE orders SET payment_status='failed', fulfillment_status='not_started', error=? WHERE id=?`)
      .run(String(error.message).slice(0, 500), orderId);
    console.error('Stripe Checkout creation failed:', error);
    res.status(502).json({ error: 'payment_setup_failed' });
  }
});

app.post('/api/booths/:boothId/commands/claim', requireBooth, (req, res) => {
  const claim = db.transaction(() => {
    const order = db.prepare(`SELECT o.*, f.mode FROM orders o JOIN offers f ON f.id=o.offer_id
      WHERE o.booth_id=? AND o.payment_status='paid' AND o.fulfillment_status='queued'
      ORDER BY o.paid_at LIMIT 1`).get(req.booth.id);
    if (!order) return null;
    db.prepare(`UPDATE orders SET fulfillment_status='starting', started_at=?
      WHERE id=? AND fulfillment_status='queued'`).run(now(), order.id);
    return { orderId: order.id, mode: order.mode };
  });
  res.json({ command: claim() });
});

app.post('/api/booths/:boothId/orders/:orderId/result', requireBooth, (req, res) => {
  const { outcome, error } = req.body || {};
  if (!['started', 'failed', 'completed'].includes(outcome)) return res.status(400).json({ error: 'invalid_outcome' });
  const order = db.prepare('SELECT id FROM orders WHERE id=? AND booth_id=? AND payment_status=\'paid\'')
    .get(req.params.orderId, req.booth.id);
  if (!order) return res.status(404).json({ error: 'order_not_found' });
  const status = outcome === 'completed' ? 'completed' : outcome === 'failed' ? 'start_failed' : 'running';
  db.prepare(`UPDATE orders SET fulfillment_status=?, completed_at=CASE WHEN ?='completed' THEN ? ELSE completed_at END,
    error=? WHERE id=?`).run(status, outcome, now(), error ? String(error).slice(0, 500) : null, order.id);
  res.json({ ok: true });
});

app.get('/api/booths/:boothId/orders/:orderId', requireBooth, (req, res) => {
  const order = db.prepare(`SELECT id,booth_id,amount,currency,payment_status,fulfillment_status,
    created_at,paid_at,started_at,completed_at,error FROM orders WHERE id=? AND booth_id=?`)
    .get(req.params.orderId, req.booth.id);
  if (!order) return res.status(404).json({ error: 'order_not_found' });
  res.json(order);
});

app.delete('/api/booths/:boothId/orders/:orderId', requireBooth, async (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id=? AND booth_id=?').get(req.params.orderId, req.booth.id);
  if (!order) return res.status(404).json({ error: 'order_not_found' });
  if (order.payment_status !== 'pending') return res.status(409).json({ error: 'order_not_pending' });
  try {
    await stripe.checkout.sessions.expire(order.checkout_session_id);
    db.prepare(`UPDATE orders SET payment_status='expired', fulfillment_status='not_started'
      WHERE id=? AND payment_status='pending'`).run(order.id);
    res.json({ ok: true, payment_status: 'expired' });
  } catch {
    // Payment can win a race against cancellation. Never mark a paid order canceled.
    try {
      const session = await stripe.checkout.sessions.retrieve(order.checkout_session_id);
      if (session.payment_status === 'paid') return res.status(409).json({ error: 'order_already_paid' });
      if (session.status === 'expired') {
        db.prepare(`UPDATE orders SET payment_status='expired', fulfillment_status='not_started'
          WHERE id=? AND payment_status='pending'`).run(order.id);
        return res.json({ ok: true, payment_status: 'expired' });
      }
    } catch { /* Return the error below if Stripe couldn't confirm expiration. */ }
    res.status(502).json({ error: 'could_not_expire_checkout' });
  }
});

app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const from = req.query.from ? new Date(String(req.query.from)).toISOString() : '1970-01-01T00:00:00.000Z';
  const to = req.query.to ? new Date(String(req.query.to)).toISOString() : '9999-12-31T23:59:59.999Z';
  const boothFilter = req.query.boothId ? ' AND booth_id = ?' : '';
  const params = req.query.boothId ? [from, to, req.query.boothId] : [from, to];
  const totals = db.prepare(`SELECT
    COALESCE(SUM(CASE WHEN payment_status='paid' THEN amount ELSE 0 END),0) gross_satang,
    SUM(CASE WHEN payment_status='paid' THEN 1 ELSE 0 END) paid_orders,
    SUM(CASE WHEN payment_status='pending' THEN 1 ELSE 0 END) pending_orders,
    SUM(CASE WHEN payment_status IN ('failed','expired') THEN 1 ELSE 0 END) failed_orders,
    SUM(CASE WHEN fulfillment_status='completed' THEN 1 ELSE 0 END) completed_sessions
    FROM orders WHERE created_at>=? AND created_at<=?${boothFilter}`).get(...params);
  const booths = db.prepare(`SELECT b.id,b.name,b.enabled,b.last_seen_at,
    COALESCE(SUM(CASE WHEN o.payment_status='paid' AND o.created_at>=? AND o.created_at<=? THEN o.amount ELSE 0 END),0) gross_satang,
    SUM(CASE WHEN o.payment_status='paid' AND o.created_at>=? AND o.created_at<=? THEN 1 ELSE 0 END) paid_orders,
    SUM(CASE WHEN o.fulfillment_status='completed' AND o.created_at>=? AND o.created_at<=? THEN 1 ELSE 0 END) completed_sessions
    FROM booths b LEFT JOIN orders o ON o.booth_id=b.id GROUP BY b.id ORDER BY b.created_at`).all(from,to,from,to,from,to);
  const recent = db.prepare(`SELECT o.id,o.booth_id,b.name booth_name,f.label offer_label,o.amount,
    o.payment_status,o.fulfillment_status,o.created_at,o.paid_at,o.error
    FROM orders o JOIN booths b ON b.id=o.booth_id JOIN offers f ON f.id=o.offer_id
    WHERE o.created_at>=? AND o.created_at<=?${boothFilter} ORDER BY o.created_at DESC LIMIT 100`).all(...params);
  res.json({ totals, booths, recent });
});

app.get('/api/admin/booths', requireAdmin, (_req, res) => {
  res.json(db.prepare(`SELECT id,name,enabled,last_seen_at,created_at FROM booths ORDER BY created_at`).all());
});

app.post('/api/admin/booths', requireAdmin, (req, res) => {
  const { id, name } = req.body || {};
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(id || '') || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'invalid_booth' });
  }
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    db.prepare('INSERT INTO booths (id,name,token_hash,created_at) VALUES (?,?,?,?)')
      .run(id, name.trim(), sha256(token), now());
    res.status(201).json({ id, name: name.trim(), deviceToken: token, warning: 'Save this token now; it will not be shown again.' });
  } catch {
    res.status(409).json({ error: 'booth_id_exists' });
  }
});

app.get('/api/admin/offers', requireAdmin, (_req, res) => {
  res.json(db.prepare('SELECT id,label,amount,mode,enabled,created_at FROM offers ORDER BY created_at').all());
});

app.post('/api/admin/offers', requireAdmin, (req, res) => {
  const { id, label, amount, mode } = req.body || {};
  if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(id || '') || typeof label !== 'string' ||
      !Number.isInteger(amount) || amount < 1000 || amount > 99_999_999 ||
      !['print','gif','boomerang','video'].includes(mode)) {
    return res.status(400).json({ error: 'invalid_offer_amount_is_satang' });
  }
  try {
    db.prepare('INSERT INTO offers (id,label,amount,mode,created_at) VALUES (?,?,?,?,?)')
      .run(id, label.trim(), amount, mode, now());
    res.status(201).json({ id, label: label.trim(), amount, currency: 'thb', mode });
  } catch {
    res.status(409).json({ error: 'offer_id_exists' });
  }
});

app.listen(port, '0.0.0.0', () => console.log(`Photo booth payments API listening on :${port}`));
