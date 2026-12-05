import crypto from 'node:crypto';
import express from 'express';
import { nowIso } from '../db.mjs';
import {
  getAlertSettingsRow,
  scopeKeyForActor,
  VALID_EVENT_CATEGORIES,
  VALID_EVENT_SEVERITIES,
} from '../alerts.mjs';

function parseThailandDayBounds(fromDate, toDate) {
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const nowBkk = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const startDay = dateRe.test(String(fromDate || ''))
    ? String(fromDate)
    : new Date(Date.now() + 7 * 3600 * 1000 - 6 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const endDay = dateRe.test(String(toDate || '')) ? String(toDate) : nowBkk;
  const fromIso = new Date(`${startDay}T00:00:00.000+07:00`).toISOString();
  const toIso = new Date(`${endDay}T23:59:59.999+07:00`).toISOString();
  return { startDay, endDay, fromIso, toIso };
}

function maskSecret(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function csvCell(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

const FUNNEL_STEPS = [
  { key: 'session_start', label: 'เริ่มใช้งานหน้าแรก' },
  { key: 'frame_selected', label: 'เลือกกรอบรูป' },
  { key: 'payment_opened', label: 'เปิดหน้าชำระเงิน' },
  { key: 'payment_paid', label: 'ชำระเงินสำเร็จ' },
  { key: 'capture_started', label: 'เริ่มถ่ายภาพ' },
  { key: 'review_confirmed', label: 'ยืนยันภาพและฟิลเตอร์' },
  { key: 'print_ok', label: 'พิมพ์รูปสำเร็จ' },
  { key: 'session_completed', label: 'อัปโหลด/รับ QR เสร็จสมบูรณ์' },
];

export function createTelemetryAdminRouter({ db, adminAuth, alertEngine }) {
  const router = express.Router();

  router.use(['/telemetry', '/alerts', '/push'], adminAuth.requireAuth);

  function assertBoothReadable(actor, boothId) {
    if (!boothId) return true;
    if (actor.role === 'superadmin') return true;
    const row = db.prepare(`SELECT owner_id FROM booths WHERE id = ?`).get(boothId);
    return Boolean(row && row.owner_id === actor.ownerId);
  }

  // --- Incidents List ---
  router.get('/telemetry/incidents', (req, res) => {
    const actor = req.actor;
    const status = String(req.query.status || 'active').trim();
    const boothId = String(req.query.boothId || '').trim();
    const category = String(req.query.category || '').trim();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100) || 100));

    if (boothId && !assertBoothReadable(actor, boothId)) {
      return res.status(403).json({ error: 'forbidden_booth_scope' });
    }

    const where = [];
    const params = [];
    if (actor.role !== 'superadmin') {
      where.push('i.owner_id = ?');
      params.push(actor.ownerId);
    }
    if (status === 'active') {
      where.push(`i.status IN ('open', 'acknowledged')`);
    } else if (['open', 'acknowledged', 'resolved'].includes(status)) {
      where.push('i.status = ?');
      params.push(status);
    }
    if (boothId) {
      where.push('i.booth_id = ?');
      params.push(boothId);
    }
    if (category && VALID_EVENT_CATEGORIES.has(category)) {
      where.push('i.category = ?');
      params.push(category);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT i.*, b.name AS booth_name
         FROM booth_incidents i
         LEFT JOIN booths b ON b.id = i.booth_id
         ${whereSql}
         ORDER BY CASE i.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END,
                  CASE i.severity WHEN 'critical' THEN 0 WHEN 'error' THEN 1 WHEN 'warn' THEN 2 ELSE 3 END,
                  i.last_seen_at DESC
         LIMIT ?`,
      )
      .all(...params, limit);

    const openCountSql =
      actor.role === 'superadmin'
        ? `SELECT COUNT(*) AS cnt FROM booth_incidents WHERE status IN ('open', 'acknowledged')`
        : `SELECT COUNT(*) AS cnt FROM booth_incidents WHERE owner_id = ? AND status IN ('open', 'acknowledged')`;
    const openCount = (
      actor.role === 'superadmin'
        ? db.prepare(openCountSql).get()
        : db.prepare(openCountSql).get(actor.ownerId)
    ).cnt;

    return res.json({
      openCount,
      incidents: rows.map((r) => ({
        id: r.id,
        boothId: r.booth_id,
        boothName: r.booth_name || r.booth_id,
        boothLocation: r.booth_location || '',
        ownerId: r.owner_id || null,
        category: r.category,
        severity: r.severity,
        code: r.code,
        title: r.title,
        message: r.message,
        status: r.status,
        occurrenceCount: r.occurrence_count,
        firstSeenAt: r.first_seen_at,
        lastSeenAt: r.last_seen_at,
        lastAlertedAt: r.last_alerted_at || null,
        resolvedAt: r.resolved_at || null,
        resolvedBy: r.resolved_by || null,
        resolutionNote: r.resolution_note || '',
      })),
    });
  });

  // --- Update Incident (Acknowledge / Resolve / Save Resolution Note) ---
  router.patch('/telemetry/incidents/:id', (req, res) => {
    const actor = req.actor;
    const row = db.prepare(`SELECT * FROM booth_incidents WHERE id = ?`).get(req.params.id);
    if (!row) return res.status(404).json({ error: 'incident_not_found' });
    if (actor.role !== 'superadmin' && row.owner_id !== actor.ownerId) {
      return res.status(403).json({ error: 'forbidden_incident_scope' });
    }

    const nextStatus = req.body?.status ? String(req.body.status).trim() : row.status;
    if (!['open', 'acknowledged', 'resolved'].includes(nextStatus)) {
      return res.status(400).json({ error: 'invalid_incident_status' });
    }
    const resolutionNote =
      req.body?.resolutionNote !== undefined
        ? String(req.body.resolutionNote || '')
            .trim()
            .slice(0, 1000)
        : row.resolution_note;

    const now = nowIso();
    const resolvedAt = nextStatus === 'resolved' ? row.resolved_at || now : null;
    const resolvedBy =
      nextStatus === 'resolved'
        ? actor.role === 'superadmin'
          ? 'superadmin'
          : actor.owner?.email || actor.ownerId
        : null;

    db.prepare(
      `UPDATE booth_incidents
       SET status = ?, resolution_note = ?, resolved_at = ?, resolved_by = ?
       WHERE id = ?`,
    ).run(nextStatus, resolutionNote, resolvedAt, resolvedBy, row.id);

    return res.json({
      ok: true,
      id: row.id,
      status: nextStatus,
      resolutionNote,
      resolvedAt,
      resolvedBy,
    });
  });

  // --- Query & Export Event Logs ---
  function queryEvents(req, maxLimit = 250) {
    const actor = req.actor;
    const boothId = String(req.query.boothId || '').trim();
    const category = String(req.query.category || '').trim();
    const severity = String(req.query.severity || '').trim();
    const code = String(req.query.code || '').trim();
    const q = String(req.query.q || '').trim();
    const limit = Math.min(maxLimit, Math.max(1, Number(req.query.limit || 100) || 100));
    const { fromIso, toIso } = parseThailandDayBounds(req.query.from, req.query.to);

    if (boothId && !assertBoothReadable(actor, boothId)) {
      throw Object.assign(new Error('forbidden_booth_scope'), { status: 403 });
    }

    const where = ['e.occurred_at >= ?', 'e.occurred_at <= ?'];
    const params = [fromIso, toIso];

    if (actor.role !== 'superadmin') {
      where.push('e.owner_id = ?');
      params.push(actor.ownerId);
    }
    if (boothId) {
      where.push('e.booth_id = ?');
      params.push(boothId);
    }
    if (category && VALID_EVENT_CATEGORIES.has(category)) {
      where.push('e.category = ?');
      params.push(category);
    }
    if (severity && VALID_EVENT_SEVERITIES.has(severity)) {
      where.push('e.severity = ?');
      params.push(severity);
    }
    if (code) {
      where.push('e.code = ?');
      params.push(code);
    }
    if (q) {
      where.push('(e.message LIKE ? OR e.code LIKE ? OR e.booth_id LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }

    const rows = db
      .prepare(
        `SELECT e.*, b.name AS booth_name
         FROM booth_events e
         LEFT JOIN booths b ON b.id = e.booth_id
         WHERE ${where.join(' AND ')}
         ORDER BY e.occurred_at DESC
         LIMIT ?`,
      )
      .all(...params, limit);

    return rows.map((r) => {
      let metadata = {};
      try {
        metadata = JSON.parse(r.metadata_json || '{}');
      } catch {
        metadata = {};
      }
      return {
        id: r.id,
        boothId: r.booth_id,
        boothName: r.booth_name || r.booth_id,
        category: r.category,
        severity: r.severity,
        code: r.code,
        message: r.message,
        orderId: r.order_id || null,
        metadata,
        occurredAt: r.occurred_at,
        receivedAt: r.received_at,
      };
    });
  }

  router.get('/telemetry/events', (req, res) => {
    const events = queryEvents(req, 300);
    return res.json({ events });
  });

  router.get('/telemetry/events/export', (req, res) => {
    const format = String(req.query.format || 'csv').toLowerCase();
    const events = queryEvents(req, 2000);
    const stamp = new Date().toISOString().slice(0, 10);

    if (format === 'json') {
      res.setHeader('Content-Disposition', `attachment; filename="photobooth-logs-${stamp}.json"`);
      return res.json({ exportedAt: nowIso(), count: events.length, events });
    }

    const header = [
      'occurred_at',
      'booth_id',
      'booth_name',
      'category',
      'severity',
      'code',
      'message',
      'order_id',
      'metadata',
    ];
    const lines = [
      header.join(','),
      ...events.map((e) =>
        [
          csvCell(e.occurredAt),
          csvCell(e.boothId),
          csvCell(e.boothName),
          csvCell(e.category),
          csvCell(e.severity),
          csvCell(e.code),
          csvCell(e.message),
          csvCell(e.orderId || ''),
          csvCell(JSON.stringify(e.metadata || {})),
        ].join(','),
      ),
    ];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="photobooth-logs-${stamp}.csv"`);
    return res.send(`\uFEFF${lines.join('\r\n')}`);
  });

  // --- UX Funnel & Recurring Error Summary ---
  router.get('/telemetry/funnel', (req, res) => {
    const actor = req.actor;
    const boothId = String(req.query.boothId || '').trim();
    if (boothId && !assertBoothReadable(actor, boothId)) {
      return res.status(403).json({ error: 'forbidden_booth_scope' });
    }

    const { startDay, endDay, fromIso, toIso } = parseThailandDayBounds(req.query.from, req.query.to);
    const where = ['occurred_at >= ?', 'occurred_at <= ?'];
    const params = [fromIso, toIso];
    if (actor.role !== 'superadmin') {
      where.push('owner_id = ?');
      params.push(actor.ownerId);
    }
    if (boothId) {
      where.push('booth_id = ?');
      params.push(boothId);
    }

    const funnelRows = db
      .prepare(
        `SELECT code, COUNT(*) AS cnt
         FROM booth_events
         WHERE ${where.join(' AND ')} AND category = 'ux_funnel'
         GROUP BY code`,
      )
      .all(...params);

    const countByCode = Object.fromEntries(funnelRows.map((r) => [r.code, Number(r.cnt || 0)]));
    const baseCount = Math.max(countByCode.session_start || 0, countByCode.frame_selected || 0, 1);

    const steps = FUNNEL_STEPS.map((s) => ({
      key: s.key,
      label: s.label,
      count: countByCode[s.key] || 0,
      ratePct: Math.min(100, Math.round(((countByCode[s.key] || 0) / baseCount) * 100)),
    }));

    const topErrors = db
      .prepare(
        `SELECT category, code, severity, COUNT(*) AS cnt, MAX(occurred_at) AS last_at
         FROM booth_events
         WHERE ${where.join(' AND ')} AND severity IN ('warn', 'error', 'critical') AND category != 'ux_funnel'
         GROUP BY category, code, severity
         ORDER BY cnt DESC
         LIMIT 12`,
      )
      .all(...params)
      .map((r) => ({
        category: r.category,
        code: r.code,
        severity: r.severity,
        count: Number(r.cnt || 0),
        lastOccurredAt: r.last_at,
      }));

    return res.json({
      range: { from: startDay, to: endDay },
      steps,
      extraMetrics: {
        paymentCanceled: countByCode.payment_canceled || 0,
        paymentExpired: countByCode.payment_expired || 0,
        photoRetakes: countByCode.photo_retake || 0,
        printFailed: countByCode.print_failed || 0,
        idleResets: countByCode.idle_reset || 0,
      },
      topErrors,
    });
  });

  // --- Alert Channel Config (LINE Messaging API, Pushover, ntfy, Preferences) ---
  router.get('/alerts/config', (req, res) => {
    const scopeKey = scopeKeyForActor(req.actor);
    const row = getAlertSettingsRow(db, scopeKey);
    const subCount = db
      .prepare(`SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE scope_key = ?`)
      .get(scopeKey).cnt;

    return res.json({
      scopeKey,
      lineConfigured: Boolean(row.line_channel_token && row.line_target_id),
      lineChannelTokenMasked: maskSecret(row.line_channel_token),
      lineTargetId: row.line_target_id || '',
      pushoverConfigured: Boolean(row.pushover_app_token && row.pushover_user_key),
      pushoverAppTokenMasked: maskSecret(row.pushover_app_token),
      pushoverUserKey: row.pushover_user_key || '',
      ntfyUrl: row.ntfy_url || '',
      notifyHardware: Boolean(row.notify_hardware),
      notifyOffline: Boolean(row.notify_offline),
      notifyPayment: Boolean(row.notify_payment),
      notifyPaperLow: Boolean(row.notify_paper_low),
      cooldownMinutes: Number(row.cooldown_minutes || 15),
      pushSubscriptionCount: Number(subCount || 0),
      updatedAt: row.updated_at || null,
    });
  });

  router.put('/alerts/config', (req, res) => {
    const scopeKey = scopeKeyForActor(req.actor);
    const existing = getAlertSettingsRow(db, scopeKey);
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    const lineChannelToken =
      body.clearLine === true
        ? ''
        : typeof body.lineChannelToken === 'string' && body.lineChannelToken.trim()
          ? body.lineChannelToken.trim().slice(0, 500)
          : existing.line_channel_token;

    const lineTargetId =
      body.clearLine === true
        ? ''
        : typeof body.lineTargetId === 'string'
          ? body.lineTargetId.trim().slice(0, 128)
          : existing.line_target_id;

    const pushoverAppToken =
      body.clearPushover === true
        ? ''
        : typeof body.pushoverAppToken === 'string' && body.pushoverAppToken.trim()
          ? body.pushoverAppToken.trim().slice(0, 128)
          : existing.pushover_app_token;

    const pushoverUserKey =
      body.clearPushover === true
        ? ''
        : typeof body.pushoverUserKey === 'string'
          ? body.pushoverUserKey.trim().slice(0, 128)
          : existing.pushover_user_key;

    let ntfyUrl = typeof body.ntfyUrl === 'string' ? body.ntfyUrl.trim().slice(0, 300) : existing.ntfy_url;
    if (ntfyUrl) {
      try {
        const parsed = new URL(ntfyUrl);
        if (parsed.protocol !== 'https:') {
          return res.status(400).json({ error: 'ntfy_url_must_be_https' });
        }
        ntfyUrl = parsed.toString();
      } catch {
        return res.status(400).json({ error: 'invalid_ntfy_url' });
      }
    }

    const notifyHardware =
      body.notifyHardware !== undefined ? (body.notifyHardware ? 1 : 0) : existing.notify_hardware;
    const notifyOffline =
      body.notifyOffline !== undefined ? (body.notifyOffline ? 1 : 0) : existing.notify_offline;
    const notifyPayment =
      body.notifyPayment !== undefined ? (body.notifyPayment ? 1 : 0) : existing.notify_payment;
    const notifyPaperLow =
      body.notifyPaperLow !== undefined ? (body.notifyPaperLow ? 1 : 0) : existing.notify_paper_low;
    const cooldownMinutes = Math.max(
      1,
      Math.min(1440, Math.round(Number(body.cooldownMinutes ?? existing.cooldown_minutes) || 15)),
    );

    const ownerId = req.actor.role === 'superadmin' ? null : req.actor.ownerId;
    db.prepare(
      `INSERT INTO alert_settings (
        scope_key, owner_id, line_channel_token, line_target_id,
        pushover_app_token, pushover_user_key, ntfy_url,
        notify_hardware, notify_offline, notify_payment, notify_paper_low,
        cooldown_minutes, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope_key) DO UPDATE SET
        line_channel_token = excluded.line_channel_token,
        line_target_id = excluded.line_target_id,
        pushover_app_token = excluded.pushover_app_token,
        pushover_user_key = excluded.pushover_user_key,
        ntfy_url = excluded.ntfy_url,
        notify_hardware = excluded.notify_hardware,
        notify_offline = excluded.notify_offline,
        notify_payment = excluded.notify_payment,
        notify_paper_low = excluded.notify_paper_low,
        cooldown_minutes = excluded.cooldown_minutes,
        updated_at = excluded.updated_at`,
    ).run(
      scopeKey,
      ownerId,
      lineChannelToken,
      lineTargetId,
      pushoverAppToken,
      pushoverUserKey,
      ntfyUrl,
      notifyHardware,
      notifyOffline,
      notifyPayment,
      notifyPaperLow,
      cooldownMinutes,
      nowIso(),
    );

    return res.json({ ok: true });
  });

  router.post('/alerts/test', async (req, res) => {
    const scopeKey = scopeKeyForActor(req.actor);
    const result = await alertEngine.sendTestAlert(scopeKey);
    return res.json({ ok: true, result });
  });

  // --- Native iOS / Browser Web Push (VAPID) Subscriptions ---
  router.get('/push/vapid-key', (_req, res) => {
    return res.json({ publicKey: alertEngine.vapidPublicKey });
  });

  router.post('/push/subscribe', (req, res) => {
    const scopeKey = scopeKeyForActor(req.actor);
    const sub = req.body?.subscription || req.body || {};
    const endpoint = String(sub.endpoint || '').trim();
    const p256dh = String(sub.keys?.p256dh || '').trim();
    const auth = String(sub.keys?.auth || '').trim();

    if (!endpoint.startsWith('https://') || !p256dh || !auth) {
      return res.status(400).json({ error: 'invalid_push_subscription' });
    }

    const userAgent = String(req.get('user-agent') || '').slice(0, 240);
    const ownerId = req.actor.role === 'superadmin' ? null : req.actor.ownerId;
    const now = nowIso();

    db.prepare(
      `INSERT INTO push_subscriptions (id, scope_key, role, owner_id, endpoint, p256dh, auth, user_agent, created_at, last_used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         scope_key = excluded.scope_key,
         role = excluded.role,
         owner_id = excluded.owner_id,
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         user_agent = excluded.user_agent,
         last_used_at = excluded.last_used_at`,
    ).run(
      crypto.randomUUID(),
      scopeKey,
      req.actor.role,
      ownerId,
      endpoint,
      p256dh,
      auth,
      userAgent,
      now,
      now,
    );

    return res.status(201).json({ ok: true });
  });

  router.delete('/push/subscribe', (req, res) => {
    const scopeKey = scopeKeyForActor(req.actor);
    const endpoint = String(req.body?.endpoint || '').trim();
    if (!endpoint) return res.status(400).json({ error: 'endpoint_required' });
    db.prepare(`DELETE FROM push_subscriptions WHERE endpoint = ? AND scope_key = ?`).run(endpoint, scopeKey);
    return res.json({ ok: true });
  });

  return router;
}
