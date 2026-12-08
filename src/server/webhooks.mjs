import crypto from 'node:crypto';
import express from 'express';
import { beamChargeMatchesOrder, resolvePaymentProviderConfig, verifyBeamWebhookSignature } from './beam.mjs';
import { getStoredPaymentProviderConfig, nowIso } from './db.mjs';

export function mountStripeWebhook(app, { db, stripe, webhookSecret, alertEngine = null }) {
  const findEvent = db.prepare(`SELECT id FROM stripe_events WHERE id = ?`);
  const insertEvent = db.prepare(
    `INSERT INTO stripe_events (id, type, outcome, received_at) VALUES (?, ?, ?, ?)`,
  );
  const updateEventOutcome = db.prepare(`UPDATE stripe_events SET outcome = ? WHERE id = ?`);

  const findOrderById = db.prepare(`SELECT * FROM orders WHERE id = ?`);
  const findOrderByIntent = db.prepare(`SELECT * FROM orders WHERE payment_intent_id = ?`);
  const findOrderByCheckout = db.prepare(`SELECT * FROM orders WHERE checkout_session_id = ?`);

  const markPaid = db.prepare(`
    UPDATE orders
    SET payment_status = 'paid',
        fulfillment_status = 'ready',
        payment_intent_id = COALESCE(payment_intent_id, ?),
        paid_at = ?,
        error = NULL
    WHERE id = ? AND payment_status = 'pending'
  `);

  const flagPaidAfterCancel = db.prepare(`
    UPDATE orders
    SET payment_status = 'paid_after_cancel',
        payment_intent_id = COALESCE(payment_intent_id, ?),
        paid_at = COALESCE(paid_at, ?),
        error = 'Payment succeeded after order was expired or canceled; manual review required'
    WHERE id = ? AND payment_status IN ('expired', 'failed')
  `);

  const markTerminalFailure = db.prepare(`
    UPDATE orders
    SET payment_status = ?,
        fulfillment_status = 'not_started',
        error = COALESCE(?, error)
    WHERE id = ? AND payment_status = 'pending'
  `);

  const markRefunded = db.prepare(`
    UPDATE orders
    SET payment_status = 'refunded'
    WHERE payment_intent_id = ? AND payment_status IN ('paid', 'paid_after_cancel')
  `);

  app.post('/webhooks/stripe', express.raw({ type: 'application/json', limit: '256kb' }), (req, res) => {
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.get('stripe-signature'), webhookSecret);
    } catch (error) {
      return res.status(400).json({ error: 'invalid_stripe_signature', detail: error.message });
    }

    const processEvent = db.transaction(() => {
      if (findEvent.get(event.id)) {
        return { duplicate: true };
      }
      insertEvent.run(event.id, event.type, 'processed', nowIso());

      // 1. PaymentIntent succeeded (primary inline PromptPay flow)
      if (event.type === 'payment_intent.succeeded') {
        const pi = event.data.object;
        const orderId = pi.metadata?.order_id;
        const order = (orderId && findOrderById.get(orderId)) || findOrderByIntent.get(pi.id);
        if (!order) {
          throw new Error(`Order not found yet for PaymentIntent ${pi.id}`);
        }
        if (
          (pi.metadata?.booth_id && order.booth_id !== pi.metadata.booth_id) ||
          order.amount !== pi.amount ||
          order.currency !== pi.currency
        ) {
          throw new Error(`PaymentIntent ${pi.id} metadata/amount/currency mismatch with order ${order.id}`);
        }

        const result = markPaid.run(pi.id, nowIso(), order.id);
        if (result.changes === 0 && order.payment_status !== 'paid') {
          const flagged = flagPaidAfterCancel.run(pi.id, nowIso(), order.id);
          updateEventOutcome.run('paid_after_cancel', event.id);
          console.error('ALERT: Stripe PaymentIntent succeeded after order was no longer pending', {
            orderId: order.id,
            previousStatus: order.payment_status,
            paymentIntentId: pi.id,
            flagged: flagged.changes > 0,
          });
          if (alertEngine) {
            alertEngine.recordBoothEvent({
              boothId: order.booth_id,
              category: 'payment',
              severity: 'critical',
              code: 'paid_after_cancel',
              orderId: order.id,
              message: `ออเดอร์ ${order.id.slice(0, 8)} ถูกจ่ายเงิน ${Math.round(order.amount / 100)} บาท หลังหมดเวลา/ยกเลิก กรุณาตรวจสอบคืนเงิน`,
              metadata: {
                previousStatus: order.payment_status,
                paymentIntentId: pi.id,
                amountSatang: order.amount,
              },
            });
          }
        }
        return { duplicate: false };
      }

      // 2. PaymentIntent failed or canceled
      if (event.type === 'payment_intent.payment_failed' || event.type === 'payment_intent.canceled') {
        const pi = event.data.object;
        const orderId = pi.metadata?.order_id;
        const order = (orderId && findOrderById.get(orderId)) || findOrderByIntent.get(pi.id);
        if (!order) {
          updateEventOutcome.run('order_not_found', event.id);
          return { duplicate: false };
        }
        const status = event.type === 'payment_intent.canceled' ? 'expired' : 'failed';
        const errMsg = pi.last_payment_error?.message
          ? String(pi.last_payment_error.message).slice(0, 500)
          : null;
        markTerminalFailure.run(status, errMsg, order.id);
        return { duplicate: false };
      }

      // 3. Refunds
      if (event.type === 'charge.refunded') {
        const charge = event.data.object;
        const piId =
          typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id;
        if (piId) {
          const resRefund = markRefunded.run(piId);
          updateEventOutcome.run(resRefund.changes > 0 ? 'refunded' : 'no_matching_order', event.id);
        }
        return { duplicate: false };
      }

      // 4. Legacy Checkout Session events (backward compatibility)
      if (
        event.type === 'checkout.session.completed' ||
        event.type === 'checkout.session.async_payment_succeeded'
      ) {
        const session = event.data.object;
        if (session.payment_status !== 'paid') {
          updateEventOutcome.run('unpaid_ignored', event.id);
          return { duplicate: false };
        }
        const orderId = session.metadata?.order_id;
        const order = (orderId && findOrderById.get(orderId)) || findOrderByCheckout.get(session.id);
        if (!order) throw new Error(`Order not found yet for Checkout Session ${session.id}`);
        if (
          order.booth_id !== session.metadata?.booth_id ||
          order.amount !== session.amount_total ||
          order.currency !== session.currency
        ) {
          throw new Error(`Checkout Session ${session.id} mismatch with order ${order.id}`);
        }
        const piId = typeof session.payment_intent === 'string' ? session.payment_intent : null;
        const result = markPaid.run(piId, nowIso(), order.id);
        if (result.changes === 0 && order.payment_status !== 'paid') {
          flagPaidAfterCancel.run(piId, nowIso(), order.id);
          updateEventOutcome.run('paid_after_cancel', event.id);
        }
        return { duplicate: false };
      }

      if (
        event.type === 'checkout.session.async_payment_failed' ||
        event.type === 'checkout.session.expired'
      ) {
        const session = event.data.object;
        const orderId = session.metadata?.order_id;
        const order = (orderId && findOrderById.get(orderId)) || findOrderByCheckout.get(session.id);
        if (order) {
          const status = event.type.endsWith('expired') ? 'expired' : 'failed';
          markTerminalFailure.run(status, null, order.id);
        }
        return { duplicate: false };
      }

      updateEventOutcome.run('ignored_event_type', event.id);
      return { duplicate: false };
    });

    try {
      const outcome = processEvent();
      return res.json({ received: true, duplicate: outcome.duplicate });
    } catch (error) {
      console.error('Webhook processing failed:', {
        eventId: event?.id,
        type: event?.type,
        error: error.message,
      });
      return res.status(500).json({ error: 'webhook_processing_failed' });
    }
  });
}

/**
 * Beam Checkout webhook (Charges QR PromptPay).
 * Must mount with express.raw before express.json — signature is HMAC over raw body.
 */
export function mountBeamWebhook(app, { db, beamEnv = {}, alertEngine = null }) {
  const findEvent = db.prepare(`SELECT id FROM beam_events WHERE id = ?`);
  const insertEvent = db.prepare(
    `INSERT INTO beam_events (id, type, outcome, received_at) VALUES (?, ?, ?, ?)`,
  );
  const updateEventOutcome = db.prepare(`UPDATE beam_events SET outcome = ? WHERE id = ?`);
  const findOrderById = db.prepare(`SELECT * FROM orders WHERE id = ?`);
  const findOrderByCharge = db.prepare(`SELECT * FROM orders WHERE payment_intent_id = ?`);

  const markPaid = db.prepare(`
    UPDATE orders
    SET payment_status = 'paid',
        fulfillment_status = 'ready',
        payment_intent_id = COALESCE(payment_intent_id, ?),
        paid_at = ?,
        error = NULL
    WHERE id = ? AND payment_status = 'pending'
  `);

  const flagPaidAfterCancel = db.prepare(`
    UPDATE orders
    SET payment_status = 'paid_after_cancel',
        payment_intent_id = COALESCE(payment_intent_id, ?),
        paid_at = COALESCE(paid_at, ?),
        error = 'Payment succeeded after order was expired or canceled; manual review required'
    WHERE id = ? AND payment_status IN ('expired', 'failed')
  `);

  const markTerminalFailure = db.prepare(`
    UPDATE orders
    SET payment_status = ?,
        fulfillment_status = 'not_started',
        error = COALESCE(?, error)
    WHERE id = ? AND payment_status = 'pending'
  `);

  app.post('/webhooks/beam', express.raw({ type: 'application/json', limit: '256kb' }), (req, res) => {
    const resolved = resolvePaymentProviderConfig(getStoredPaymentProviderConfig(db), beamEnv);
    if (!resolved.beamWebhookSecret) {
      return res.status(503).json({ error: 'beam_webhook_not_configured' });
    }

    const signature = req.get('x-beam-signature') || '';
    if (!verifyBeamWebhookSignature(req.body, signature, resolved.beamWebhookSecret)) {
      return res.status(400).json({ error: 'invalid_beam_signature' });
    }

    let payload;
    try {
      payload = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || ''));
    } catch {
      return res.status(400).json({ error: 'invalid_beam_json' });
    }

    const eventType = String(req.get('x-beam-event') || '').trim() || 'unknown';
    const chargeId = typeof payload?.chargeId === 'string' ? payload.chargeId : '';
    const referenceId = typeof payload?.referenceId === 'string' ? payload.referenceId.trim() : '';
    const eventId = `${eventType}:${chargeId || referenceId || cryptoRandomFallback(req.body)}`;

    const processEvent = db.transaction(() => {
      if (findEvent.get(eventId)) {
        return { duplicate: true };
      }
      insertEvent.run(eventId, eventType, 'processed', nowIso());

      if (eventType === 'charge.succeeded') {
        const order =
          (referenceId && findOrderById.get(referenceId)) ||
          (chargeId && findOrderByCharge.get(chargeId)) ||
          null;
        if (!order) {
          throw new Error(`Order not found yet for Beam charge ${chargeId || referenceId}`);
        }
        if (order.payment_provider && order.payment_provider !== 'beam') {
          throw new Error(`Order ${order.id} is not a Beam payment`);
        }
        if (!beamChargeMatchesOrder(payload, order)) {
          throw new Error(
            `Beam charge ${chargeId} amount/currency/reference mismatch with order ${order.id}`,
          );
        }

        const result = markPaid.run(chargeId || null, nowIso(), order.id);
        if (result.changes === 0 && order.payment_status !== 'paid') {
          const flagged = flagPaidAfterCancel.run(chargeId || null, nowIso(), order.id);
          updateEventOutcome.run('paid_after_cancel', eventId);
          console.error('ALERT: Beam charge succeeded after order was no longer pending', {
            orderId: order.id,
            previousStatus: order.payment_status,
            chargeId,
            flagged: flagged.changes > 0,
          });
          if (alertEngine) {
            alertEngine.recordBoothEvent({
              boothId: order.booth_id,
              category: 'payment',
              severity: 'critical',
              code: 'paid_after_cancel',
              orderId: order.id,
              message: `ออเดอร์ ${order.id.slice(0, 8)} ถูกจ่ายเงิน ${Math.round(order.amount / 100)} บาท หลังหมดเวลา/ยกเลิก (Beam) กรุณาตรวจสอบคืนเงิน`,
              metadata: {
                previousStatus: order.payment_status,
                chargeId,
                amountSatang: order.amount,
                provider: 'beam',
              },
            });
          }
        }
        return { duplicate: false };
      }

      if (eventType === 'charge.failed') {
        const order =
          (referenceId && findOrderById.get(referenceId)) ||
          (chargeId && findOrderByCharge.get(chargeId)) ||
          null;
        if (!order) {
          updateEventOutcome.run('order_not_found', eventId);
          return { duplicate: false };
        }
        const errMsg = payload?.failureCode ? String(payload.failureCode).slice(0, 500) : null;
        markTerminalFailure.run('failed', errMsg, order.id);
        return { duplicate: false };
      }

      updateEventOutcome.run('ignored_event_type', eventId);
      return { duplicate: false };
    });

    try {
      const outcome = processEvent();
      return res.json({ received: true, duplicate: outcome.duplicate });
    } catch (error) {
      console.error('Beam webhook processing failed:', {
        eventId,
        type: eventType,
        error: error.message,
      });
      return res.status(500).json({ error: 'webhook_processing_failed' });
    }
  });
}

function cryptoRandomFallback(rawBody) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
}
