import { nowIso } from './db.mjs';

export function createCleanupWorker({
  db,
  stripe,
  mediaStore,
  intervalMs = 5 * 60 * 1000,
  pendingMaxAgeMs = 20 * 60 * 1000,
}) {
  let running = false;

  async function runOnce() {
    if (running) return;
    running = true;
    try {
      const now = nowIso();

      // 1. Delete expired guest media files while keeping order ledger intact
      const expiredSessions = db
        .prepare(
          `SELECT id, composite_path, gif_path, photos_json FROM sessions WHERE expires_at <= ? AND composite_path != '' LIMIT 50`,
        )
        .all(now);

      for (const s of expiredSessions) {
        if (s.composite_path) mediaStore.deleteFile(s.composite_path);
        if (s.gif_path) mediaStore.deleteFile(s.gif_path);
        try {
          const photos = JSON.parse(s.photos_json || '[]');
          for (const p of photos) {
            if (typeof p === 'string') mediaStore.deleteFile(p);
          }
        } catch {
          // ignore malformed json
        }
        db.prepare(
          `UPDATE sessions SET composite_path = '', gif_path = '', photos_json = '[]' WHERE id = ?`,
        ).run(s.id);
      }

      // 2. Reconcile stale pending PromptPay orders
      const cutoff = new Date(Date.now() - pendingMaxAgeMs).toISOString();
      const staleOrders = db
        .prepare(
          `SELECT id, payment_intent_id FROM orders
           WHERE payment_status = 'pending' AND payment_method = 'promptpay' AND created_at <= ?
           LIMIT 25`,
        )
        .all(cutoff);

      for (const order of staleOrders) {
        if (!order.payment_intent_id || !stripe?.paymentIntents) {
          db.prepare(
            `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
             WHERE id = ? AND payment_status = 'pending'`,
          ).run(order.id);
          continue;
        }
        try {
          const pi = await stripe.paymentIntents.retrieve(order.payment_intent_id);
          if (pi.status === 'succeeded') {
            db.prepare(
              `UPDATE orders SET payment_status = 'paid', fulfillment_status = 'ready', paid_at = ?
               WHERE id = ? AND payment_status = 'pending'`,
            ).run(nowIso(), order.id);
          } else if (pi.status === 'canceled') {
            db.prepare(
              `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
               WHERE id = ? AND payment_status = 'pending'`,
            ).run(order.id);
          } else {
            await stripe.paymentIntents.cancel(order.payment_intent_id).catch(() => {});
            db.prepare(
              `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
               WHERE id = ? AND payment_status = 'pending'`,
            ).run(order.id);
          }
        } catch (err) {
          console.error('Stale order reconciliation error:', { orderId: order.id, error: err.message });
        }
      }
    } finally {
      running = false;
    }
  }

  let timer = null;
  function start() {
    if (timer) return;
    timer = setInterval(() => {
      runOnce().catch((err) => console.error('Cleanup worker error:', err.message));
    }, intervalMs);
    timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { runOnce, start, stop };
}
