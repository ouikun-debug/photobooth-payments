import crypto from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import QRCode from 'qrcode';
import {
  ALLOWED_REMOTE_COMMANDS,
  DEFAULT_BOOTH_CONFIG,
  FRAME_PRESETS,
  isAllowedRemoteCommand,
  mergeBoothConfig,
} from '../defaults.mjs';
import { getGlobalBoothConfig, nowIso, saveGlobalBoothConfig } from '../db.mjs';
import { sha256, verifyPassword } from '../auth.mjs';
import { writeAdminAudit, listAdminAudit } from '../audit-log.mjs';
import {
  isOwnerActor,
  ownerScopeId as resolveOwnerScopeId,
  canAccessOwnerResource,
} from '../owner-scope.mjs';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

function parseIsoParam(raw, fallback) {
  if (!raw) return fallback;
  const date = new Date(String(raw));
  if (Number.isNaN(date.getTime())) {
    throw Object.assign(new Error('invalid_date_range'), { status: 400 });
  }
  return date.toISOString();
}

function parseJsonSafe(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function csvCell(val) {
  let str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) str = `'${str}`;
  if (/[",\r\n]/.test(str)) str = `"${str.replace(/"/g, '""')}"`;
  return str;
}

function validateSlots(slots) {
  if (!Array.isArray(slots) || slots.length < 1 || slots.length > 16) {
    throw Object.assign(new Error('invalid_frame_slots'), { status: 400 });
  }
  return slots.map((s) => {
    const x = Number(s?.x);
    const y = Number(s?.y);
    const width = Number(s?.width);
    const height = Number(s?.height);
    const rotation = Number(s?.rotation || 0);
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 20 ||
      height < 20
    ) {
      throw Object.assign(new Error('invalid_frame_slot_dimensions'), { status: 400 });
    }
    const out = {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(width),
      height: Math.round(height),
      rotation: Number.isFinite(rotation) ? rotation : 0,
    };
    if (s?.photoIndex !== undefined && s?.photoIndex !== null && s?.photoIndex !== '') {
      const photoIndex = Number(s.photoIndex);
      if (!Number.isInteger(photoIndex) || photoIndex < 0 || photoIndex > 15) {
        throw Object.assign(new Error('invalid_frame_slot_photo_index'), { status: 400 });
      }
      out.photoIndex = photoIndex;
    }
    return out;
  });
}

function isUniqueConstraintError(err) {
  return Boolean(err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT'));
}

export function createAdminRouter({ db, adminAuth, mediaStore, loginLimiter, publicBaseUrl }) {
  const router = express.Router();

  const isOwner = (req) => isOwnerActor(req);
  const ownerScopeId = (req) => resolveOwnerScopeId(req);

  router.get('/audit-log', (req, res) => {
    const scope = ownerScopeId(req);
    const limit = Number(req.query.limit || 50);
    const rows = listAdminAudit(db, { limit, ownerId: scope });
    return res.json({
      entries: rows.map((r) => ({
        id: r.id,
        actorRole: r.actor_role,
        actorOwnerId: r.actor_owner_id,
        actorLabel: r.actor_label,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        details: parseJsonSafe(r.details_json, {}),
        createdAt: r.created_at,
      })),
    });
  });

  // --- Auth endpoints ---
  router.post('/login', loginLimiter, (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';

    if (email) {
      if (!password) {
        return res.status(401).json({ error: 'invalid_credentials' });
      }
      const owner = db.prepare(`SELECT * FROM owners WHERE email = ?`).get(email);
      if (!owner || !verifyPassword(password, owner.password_hash)) {
        return res.status(401).json({ error: 'invalid_credentials' });
      }
      if (owner.status !== 'active') {
        return res.status(403).json({ error: 'account_suspended' });
      }
      db.prepare(`UPDATE owners SET last_login_at = ? WHERE id = ?`).run(nowIso(), owner.id);
      adminAuth.setSessionCookie(res, { role: 'owner', ownerId: owner.id });
      return res.json({
        ok: true,
        role: 'owner',
        owner: {
          id: owner.id,
          email: owner.email,
          displayName: owner.display_name,
          shopName: owner.shop_name || '',
          phone: owner.phone || '',
        },
      });
    }

    if (!adminAuth.verifyAdminToken(token)) {
      return res.status(401).json({ error: 'invalid_admin_token' });
    }
    adminAuth.setSessionCookie(res, { role: 'superadmin', ownerId: null });
    return res.json({ ok: true, role: 'superadmin', owner: null });
  });

  router.post('/logout', (_req, res) => {
    adminAuth.clearSessionCookie(res);
    return res.json({ ok: true });
  });

  router.get('/session', adminAuth.requireAuth, (req, res) => {
    return res.json({
      authenticated: true,
      role: req.actor.role,
      owner:
        req.actor.role === 'owner'
          ? {
              id: req.actor.ownerId,
              email: req.actor.email,
              displayName: req.actor.displayName,
              shopName: req.actor.shopName || '',
              phone: req.actor.phone || '',
            }
          : null,
    });
  });

  // Non-401 session probe for SPA boot (avoids noisy 401 console errors on login screen)
  router.get('/session-status', (req, res) => {
    const actor = adminAuth.resolveActor(req);
    if (!actor) {
      return res.json({ authenticated: false, role: null, owner: null });
    }
    return res.json({
      authenticated: true,
      role: actor.role,
      owner:
        actor.role === 'owner'
          ? {
              id: actor.ownerId,
              email: actor.email,
              displayName: actor.displayName,
              shopName: actor.shopName || '',
              phone: actor.phone || '',
            }
          : null,
    });
  });

  // All routes below require authenticated Super Admin or active Booth Owner
  router.use(adminAuth.requireAuth);

  // --- Overview & Orders ---
  router.get('/overview', (req, res) => {
    const from = parseIsoParam(req.query.from, '1970-01-01T00:00:00.000Z');
    const to = parseIsoParam(req.query.to, '9999-12-31T23:59:59.999Z');
    const boothId =
      typeof req.query.boothId === 'string' && req.query.boothId.trim() ? req.query.boothId.trim() : null;
    const status =
      typeof req.query.status === 'string' && req.query.status.trim() ? req.query.status.trim() : null;
    const q = typeof req.query.q === 'string' && req.query.q.trim() ? req.query.q.trim() : null;
    const ownerScopeId = resolveOwnerScopeId(req);

    const totalsWhere = ['COALESCE(o.paid_at, o.created_at) >= ?', 'COALESCE(o.paid_at, o.created_at) <= ?'];
    const totalsParams = [from, to];
    if (ownerScopeId) {
      totalsWhere.push('b.owner_id = ?');
      totalsParams.push(ownerScopeId);
    }
    if (boothId) {
      totalsWhere.push('o.booth_id = ?');
      totalsParams.push(boothId);
    }

    const totals = db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid' THEN o.amount ELSE 0 END), 0) AS gross_satang,
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_orders,
           COALESCE(SUM(CASE WHEN o.payment_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_orders,
           COALESCE(SUM(CASE WHEN o.payment_status IN ('failed', 'expired') THEN 1 ELSE 0 END), 0) AS failed_orders,
           COALESCE(SUM(CASE WHEN o.payment_status = 'refunded' THEN 1 ELSE 0 END), 0) AS refunded_orders,
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid_after_cancel' THEN 1 ELSE 0 END), 0) AS alert_orders,
           COALESCE(SUM(CASE WHEN o.fulfillment_status = 'completed' THEN 1 ELSE 0 END), 0) AS completed_sessions,
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.payment_method = 'promptpay' THEN 1 ELSE 0 END), 0) AS promptpay_orders,
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.payment_method = 'voucher_free' THEN 1 ELSE 0 END), 0) AS voucher_orders,
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND o.payment_method = 'ticket' THEN 1 ELSE 0 END), 0) AS ticket_orders
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         WHERE ${totalsWhere.join(' AND ')}`,
      )
      .get(...totalsParams);

    const boothOwnerClause = ownerScopeId ? 'WHERE b.owner_id = ?' : '';
    const boothParams = ownerScopeId
      ? [from, to, from, to, from, to, ownerScopeId]
      : [from, to, from, to, from, to];
    const boothOrderRows = db
      .prepare(
        `SELECT b.id, b.name, COALESCE(b.location, '') AS location, b.enabled, b.last_seen_at, b.status_json,
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND COALESCE(o.paid_at, o.created_at) >= ? AND COALESCE(o.paid_at, o.created_at) <= ? THEN o.amount ELSE 0 END), 0) AS gross_satang,
           COALESCE(SUM(CASE WHEN o.payment_status = 'paid' AND COALESCE(o.paid_at, o.created_at) >= ? AND COALESCE(o.paid_at, o.created_at) <= ? THEN 1 ELSE 0 END), 0) AS paid_orders,
           COALESCE(SUM(CASE WHEN o.fulfillment_status = 'completed' AND COALESCE(o.paid_at, o.created_at) >= ? AND COALESCE(o.paid_at, o.created_at) <= ? THEN 1 ELSE 0 END), 0) AS completed_sessions
         FROM booths b
         LEFT JOIN orders o ON o.booth_id = b.id
         ${boothOwnerClause}
         GROUP BY b.id
         ORDER BY gross_satang DESC, paid_orders DESC, b.created_at ASC`,
      )
      .all(...boothParams);

    // Per-booth walk-in session starts and downloads within range
    const boothWalkinMap = new Map();
    const walkinWhere = [
      `e.category = 'ux_funnel'`,
      `e.code IN ('session_start', 'session_started')`,
      `e.occurred_at >= ?`,
      `e.occurred_at <= ?`,
    ];
    const walkinParams = [from, to];
    if (ownerScopeId) {
      walkinWhere.push('b.owner_id = ?');
      walkinParams.push(ownerScopeId);
    }
    for (const r of db
      .prepare(
        `SELECT e.booth_id, COUNT(*) AS cnt
         FROM booth_events e
         JOIN booths b ON b.id = e.booth_id
         WHERE ${walkinWhere.join(' AND ')}
         GROUP BY e.booth_id`,
      )
      .all(...walkinParams)) {
      boothWalkinMap.set(r.booth_id, r.cnt);
    }

    const boothDlMap = new Map();
    const dlBoothWhere = ['s.created_at >= ?', 's.created_at <= ?'];
    const dlBoothParams = [from, to];
    if (ownerScopeId) {
      dlBoothWhere.push('b.owner_id = ?');
      dlBoothParams.push(ownerScopeId);
    }
    for (const r of db
      .prepare(
        `SELECT s.booth_id,
           COALESCE(SUM(s.download_count), 0) AS downloads,
           COALESCE(SUM(s.portal_views), 0) AS portal_views
         FROM sessions s
         JOIN booths b ON b.id = s.booth_id
         WHERE ${dlBoothWhere.join(' AND ')}
         GROUP BY s.booth_id`,
      )
      .all(...dlBoothParams)) {
      boothDlMap.set(r.booth_id, r);
    }

    const booths = boothOrderRows.map((b) => {
      const walkinSessions = boothWalkinMap.get(b.id) || 0;
      const dlInfo = boothDlMap.get(b.id) || { downloads: 0, portal_views: 0 };
      const avgOrderSatang = b.paid_orders > 0 ? Math.round(b.gross_satang / b.paid_orders) : 0;
      const conversionRatePct =
        walkinSessions > 0 ? Math.min(100, Math.round((b.paid_orders / walkinSessions) * 100)) : 0;
      return {
        ...b,
        enabled: Boolean(b.enabled),
        hardwareStatus: parseJsonSafe(b.status_json, {}),
        avg_order_satang: avgOrderSatang,
        walkin_sessions: walkinSessions,
        conversion_rate_pct: conversionRatePct,
        total_downloads: dlInfo.downloads,
        total_portal_views: dlInfo.portal_views,
      };
    });

    // Download & QR scan analytics
    const dlWhere = ['s.created_at >= ?', 's.created_at <= ?'];
    const dlParams = [from, to];
    if (ownerScopeId) {
      dlWhere.push('b.owner_id = ?');
      dlParams.push(ownerScopeId);
    }
    if (boothId) {
      dlWhere.push('s.booth_id = ?');
      dlParams.push(boothId);
    }
    const dlAgg = db
      .prepare(
        `SELECT
           COUNT(*) AS total_sessions,
           COALESCE(SUM(CASE WHEN s.portal_views > 0 OR s.download_count > 0 THEN 1 ELSE 0 END), 0) AS scanned_sessions,
           COALESCE(SUM(s.portal_views), 0) AS total_portal_views,
           COALESCE(SUM(s.download_count), 0) AS total_downloads,
           COALESCE(SUM(s.email_sent_count), 0) AS total_emails_sent
         FROM sessions s
         JOIN booths b ON b.id = s.booth_id
         WHERE ${dlWhere.join(' AND ')}`,
      )
      .get(...dlParams);
    const downloads = {
      ...dlAgg,
      scan_rate_pct:
        dlAgg.total_sessions > 0 ? Math.round((dlAgg.scanned_sessions / dlAgg.total_sessions) * 100) : 0,
    };

    // Walk-in & Abandonment Funnel (booth_events ux_funnel + paid/completed orders)
    const funnelWhere = [`e.category = 'ux_funnel'`, 'e.occurred_at >= ?', 'e.occurred_at <= ?'];
    const funnelParams = [from, to];
    if (ownerScopeId) {
      funnelWhere.push('b.owner_id = ?');
      funnelParams.push(ownerScopeId);
    }
    if (boothId) {
      funnelWhere.push('e.booth_id = ?');
      funnelParams.push(boothId);
    }
    const funnelCounts = new Map();
    for (const r of db
      .prepare(
        `SELECT e.code, COUNT(*) AS cnt
         FROM booth_events e
         JOIN booths b ON b.id = e.booth_id
         WHERE ${funnelWhere.join(' AND ')}
         GROUP BY e.code`,
      )
      .all(...funnelParams)) {
      funnelCounts.set(r.code, r.cnt);
    }
    const sessionsStarted =
      (funnelCounts.get('session_start') || 0) + (funnelCounts.get('session_started') || 0);
    const framesSelected = funnelCounts.get('frame_selected') || 0;
    const paymentStarted =
      (funnelCounts.get('payment_opened') || 0) + (funnelCounts.get('payment_started') || 0);
    const paymentCanceled = funnelCounts.get('payment_canceled') || 0;
    const paymentExpired = funnelCounts.get('payment_expired') || 0;
    const idleResets = funnelCounts.get('idle_reset') || 0;
    const funnel = {
      sessions_started: sessionsStarted,
      frames_selected: framesSelected,
      payment_started: paymentStarted,
      payment_paid: totals.paid_orders,
      session_completed: totals.completed_sessions,
      payment_canceled: paymentCanceled,
      payment_expired: paymentExpired,
      idle_resets: idleResets,
      abandoned_count: Math.max(0, sessionsStarted - totals.paid_orders),
      conversion_rate_pct:
        sessionsStarted > 0 ? Math.min(100, Math.round((totals.paid_orders / sessionsStarted) * 100)) : 0,
    };

    // Top Selling Frames & Categories
    const topFrames = db
      .prepare(
        `SELECT
           COALESCE(o.frame_id, 'unknown') AS frame_id,
           COALESCE(fr.name, 'กรอบทั่วไป / ไม่ระบุ') AS frame_name,
           COALESCE(fc.name, 'Legacy') AS category_name,
           COUNT(*) AS paid_orders,
           COALESCE(SUM(o.amount), 0) AS gross_satang,
           COALESCE(SUM(o.extra_prints), 0) AS extra_prints
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         LEFT JOIN frames fr ON fr.id = o.frame_id
         LEFT JOIN frame_categories fc ON fc.id = o.category_id
         WHERE ${totalsWhere.join(' AND ')} AND o.payment_status = 'paid'
         GROUP BY COALESCE(o.frame_id, 'unknown'), COALESCE(fr.name, 'กรอบทั่วไป / ไม่ระบุ'), COALESCE(fc.name, 'Legacy')
         ORDER BY gross_satang DESC, paid_orders DESC
         LIMIT 12`,
      )
      .all(...totalsParams)
      .map((r) => ({
        ...r,
        avg_order_satang: r.paid_orders > 0 ? Math.round(r.gross_satang / r.paid_orders) : 0,
      }));

    const topCategories = db
      .prepare(
        `SELECT
           COALESCE(o.category_id, 'legacy') AS category_id,
           COALESCE(fc.name, 'Legacy') AS category_name,
           COUNT(*) AS paid_orders,
           COALESCE(SUM(o.amount), 0) AS gross_satang
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         LEFT JOIN frame_categories fc ON fc.id = o.category_id
         WHERE ${totalsWhere.join(' AND ')} AND o.payment_status = 'paid'
         GROUP BY COALESCE(o.category_id, 'legacy'), COALESCE(fc.name, 'Legacy')
         ORDER BY gross_satang DESC, paid_orders DESC
         LIMIT 10`,
      )
      .all(...totalsParams);

    // Daily & Hourly Series (Thailand Local Time UTC+7)
    const dailyMap = new Map();
    const ensureDay = (day) => {
      if (!dailyMap.has(day)) {
        dailyMap.set(day, { date: day, gross_satang: 0, paid_orders: 0, walkin_sessions: 0, downloads: 0 });
      }
      return dailyMap.get(day);
    };
    for (const r of db
      .prepare(
        `SELECT strftime('%Y-%m-%d', datetime(COALESCE(o.paid_at, o.created_at), '+7 hours')) AS day,
           COALESCE(SUM(o.amount), 0) AS gross_satang,
           COUNT(*) AS paid_orders
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         WHERE ${totalsWhere.join(' AND ')} AND o.payment_status = 'paid'
         GROUP BY day
         ORDER BY day ASC`,
      )
      .all(...totalsParams)) {
      if (!r.day) continue;
      const entry = ensureDay(r.day);
      entry.gross_satang = r.gross_satang;
      entry.paid_orders = r.paid_orders;
    }
    for (const r of db
      .prepare(
        `SELECT strftime('%Y-%m-%d', datetime(e.occurred_at, '+7 hours')) AS day,
           COUNT(*) AS cnt
         FROM booth_events e
         JOIN booths b ON b.id = e.booth_id
         WHERE ${funnelWhere.join(' AND ')} AND e.code IN ('session_start', 'session_started')
         GROUP BY day`,
      )
      .all(...funnelParams)) {
      if (!r.day) continue;
      ensureDay(r.day).walkin_sessions = r.cnt;
    }
    for (const r of db
      .prepare(
        `SELECT strftime('%Y-%m-%d', datetime(s.created_at, '+7 hours')) AS day,
           COALESCE(SUM(s.download_count), 0) AS cnt
         FROM sessions s
         JOIN booths b ON b.id = s.booth_id
         WHERE ${dlWhere.join(' AND ')}
         GROUP BY day`,
      )
      .all(...dlParams)) {
      if (!r.day) continue;
      ensureDay(r.day).downloads = r.cnt;
    }
    const dailySeries = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    const hourlySeries = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      label: `${String(hour).padStart(2, '0')}:00`,
      gross_satang: 0,
      paid_orders: 0,
      walkin_sessions: 0,
    }));
    for (const r of db
      .prepare(
        `SELECT CAST(strftime('%H', datetime(COALESCE(o.paid_at, o.created_at), '+7 hours')) AS INTEGER) AS hr,
           COALESCE(SUM(o.amount), 0) AS gross_satang,
           COUNT(*) AS paid_orders
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         WHERE ${totalsWhere.join(' AND ')} AND o.payment_status = 'paid'
         GROUP BY hr`,
      )
      .all(...totalsParams)) {
      if (Number.isInteger(r.hr) && r.hr >= 0 && r.hr < 24) {
        hourlySeries[r.hr].gross_satang = r.gross_satang;
        hourlySeries[r.hr].paid_orders = r.paid_orders;
      }
    }
    for (const r of db
      .prepare(
        `SELECT CAST(strftime('%H', datetime(e.occurred_at, '+7 hours')) AS INTEGER) AS hr,
           COUNT(*) AS cnt
         FROM booth_events e
         JOIN booths b ON b.id = e.booth_id
         WHERE ${funnelWhere.join(' AND ')} AND e.code IN ('session_start', 'session_started')
         GROUP BY hr`,
      )
      .all(...funnelParams)) {
      if (Number.isInteger(r.hr) && r.hr >= 0 && r.hr < 24) {
        hourlySeries[r.hr].walkin_sessions = r.cnt;
      }
    }

    // Active security snapshots count in scope
    const snapWhere = ['ss.expires_at > ?'];
    const snapParams = [nowIso()];
    if (ownerScopeId) {
      snapWhere.push('b.owner_id = ?');
      snapParams.push(ownerScopeId);
    }
    if (boothId) {
      snapWhere.push('ss.booth_id = ?');
      snapParams.push(boothId);
    }
    const securitySnapshotCount =
      db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM security_snapshots ss
           JOIN booths b ON b.id = ss.booth_id
           WHERE ${snapWhere.join(' AND ')}`,
        )
        .get(...snapParams)?.cnt || 0;

    const where = ['COALESCE(o.paid_at, o.created_at) >= ?', 'COALESCE(o.paid_at, o.created_at) <= ?'];
    const params = [from, to];
    if (ownerScopeId) {
      where.push('b.owner_id = ?');
      params.push(ownerScopeId);
    }
    if (boothId) {
      where.push('o.booth_id = ?');
      params.push(boothId);
    }
    if (status) {
      where.push('(o.payment_status = ? OR o.fulfillment_status = ?)');
      params.push(status, status);
    }
    if (q) {
      where.push('(o.id LIKE ? OR o.payment_intent_id LIKE ? OR b.name LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }

    const recent = db
      .prepare(
        `SELECT o.id, o.booth_id, b.name AS booth_name,
           COALESCE(fc.name, 'Legacy') AS category_name,
           COALESCE(fr.name, '') AS frame_name,
           o.base_amount, o.extra_prints, o.extra_print_amount, o.discount_amount, o.amount,
           o.payment_method, o.payment_intent_id, o.payment_status, o.fulfillment_status,
           o.created_at, o.paid_at, o.completed_at, o.error,
           s.download_token, s.print_status,
           COALESCE(s.portal_views, 0) AS portal_views,
           COALESCE(s.download_count, 0) AS download_count
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         LEFT JOIN frame_categories fc ON fc.id = o.category_id
         LEFT JOIN frames fr ON fr.id = o.frame_id
         LEFT JOIN sessions s ON s.order_id = o.id
         WHERE ${where.join(' AND ')}
         ORDER BY o.created_at DESC
         LIMIT 200`,
      )
      .all(...params)
      .map((row) => ({
        ...row,
        download_url: row.download_token ? `${publicBaseUrl}/d/${row.download_token}` : null,
      }));

    return res.json({
      totals,
      downloads,
      funnel,
      topFrames,
      topCategories,
      dailySeries,
      hourlySeries,
      booths,
      recent,
      securitySnapshotCount,
    });
  });

  // --- Admin-only Security Snapshots (Opt-in PDPA audit viewer) ---
  router.get('/security-snapshots', (req, res) => {
    const ownerScopeId = resolveOwnerScopeId(req);
    const boothId =
      typeof req.query.boothId === 'string' && req.query.boothId.trim() ? req.query.boothId.trim() : null;
    const trigger =
      typeof req.query.trigger === 'string' && req.query.trigger.trim() ? req.query.trigger.trim() : null;
    const limit = Math.max(1, Math.min(100, Number(req.query.limit) || 40));

    const where = ['ss.expires_at > ?'];
    const params = [nowIso()];
    if (ownerScopeId) {
      where.push('b.owner_id = ?');
      params.push(ownerScopeId);
    }
    if (boothId) {
      where.push('ss.booth_id = ?');
      params.push(boothId);
    }
    if (trigger) {
      where.push('ss.trigger = ?');
      params.push(trigger);
    }

    const rows = db
      .prepare(
        `SELECT ss.id, ss.booth_id, b.name AS booth_name, ss.trigger, ss.order_id, ss.frame_id,
           ss.note, ss.created_at, ss.expires_at
         FROM security_snapshots ss
         JOIN booths b ON b.id = ss.booth_id
         WHERE ${where.join(' AND ')}
         ORDER BY ss.created_at DESC
         LIMIT ?`,
      )
      .all(...params, limit)
      .map((r) => ({
        ...r,
        imageUrl: `/api/admin/security-snapshots/${encodeURIComponent(r.id)}/image`,
      }));

    return res.json({ snapshots: rows });
  });

  router.get('/security-snapshots/:id/image', (req, res) => {
    const ownerScopeId = resolveOwnerScopeId(req);
    const row = db
      .prepare(
        `SELECT ss.image_path, ss.expires_at, b.owner_id
         FROM security_snapshots ss
         JOIN booths b ON b.id = ss.booth_id
         WHERE ss.id = ?`,
      )
      .get(req.params.id);
    if (!row || (ownerScopeId && row.owner_id !== ownerScopeId)) {
      return res.status(404).json({ error: 'snapshot_not_found' });
    }
    if (row.expires_at <= nowIso()) {
      return res.status(410).json({ error: 'snapshot_expired' });
    }
    const fullPath = mediaStore.resolveSafePath(row.image_path);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'snapshot_file_not_found' });
    }
    res.setHeader('Content-Type', mediaStore.getContentType(row.image_path));
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(fullPath);
  });

  router.delete('/security-snapshots/:id', (req, res) => {
    const ownerScopeId = resolveOwnerScopeId(req);
    const row = db
      .prepare(
        `SELECT ss.id, ss.image_path, b.owner_id
         FROM security_snapshots ss
         JOIN booths b ON b.id = ss.booth_id
         WHERE ss.id = ?`,
      )
      .get(req.params.id);
    if (!row || (ownerScopeId && row.owner_id !== ownerScopeId)) {
      return res.status(404).json({ error: 'snapshot_not_found' });
    }
    if (row.image_path) {
      mediaStore.deleteFile(row.image_path);
    }
    db.prepare(`DELETE FROM security_snapshots WHERE id = ?`).run(row.id);
    return res.json({ ok: true });
  });

  router.get('/orders.csv', (req, res) => {
    const from = parseIsoParam(req.query.from, '1970-01-01T00:00:00.000Z');
    const to = parseIsoParam(req.query.to, '9999-12-31T23:59:59.999Z');
    const boothId =
      typeof req.query.boothId === 'string' && req.query.boothId.trim() ? req.query.boothId.trim() : null;
    const ownerScopeId = resolveOwnerScopeId(req);

    const where = ['COALESCE(o.paid_at, o.created_at) >= ?', 'COALESCE(o.paid_at, o.created_at) <= ?'];
    const params = [from, to];
    if (ownerScopeId) {
      where.push('b.owner_id = ?');
      params.push(ownerScopeId);
    }
    if (boothId) {
      where.push('o.booth_id = ?');
      params.push(boothId);
    }

    const rows = db
      .prepare(
        `SELECT o.id, o.created_at, o.paid_at, o.booth_id, b.name AS booth_name,
           COALESCE(fc.name, '') AS category_name, COALESCE(fr.name, '') AS frame_name,
           o.payment_method, o.base_amount, o.extra_prints, o.extra_print_amount,
           o.discount_amount, o.amount, o.payment_status, o.fulfillment_status,
           o.payment_intent_id, o.error
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         LEFT JOIN frame_categories fc ON fc.id = o.category_id
         LEFT JOIN frames fr ON fr.id = o.frame_id
         WHERE ${where.join(' AND ')}
         ORDER BY o.created_at DESC`,
      )
      .all(...params);

    const header = [
      'Order ID',
      'Created At',
      'Paid At',
      'Booth ID',
      'Booth Name',
      'Category',
      'Frame',
      'Payment Method',
      'Base THB',
      'Extra Prints',
      'Extra Print THB',
      'Discount THB',
      'Final THB',
      'Payment Status',
      'Fulfillment Status',
      'PaymentIntent ID',
      'Error',
    ];
    const lines = [header.map(csvCell).join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.id,
          r.created_at,
          r.paid_at || '',
          r.booth_id,
          r.booth_name,
          r.category_name,
          r.frame_name,
          r.payment_method,
          (r.base_amount / 100).toFixed(2),
          r.extra_prints,
          (r.extra_print_amount / 100).toFixed(2),
          (r.discount_amount / 100).toFixed(2),
          (r.amount / 100).toFixed(2),
          r.payment_status,
          r.fulfillment_status,
          r.payment_intent_id || '',
          r.error || '',
        ]
          .map(csvCell)
          .join(','),
      );
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="photobooth-orders.csv"');
    return res.send(`\uFEFF${lines.join('\r\n')}`);
  });

  router.post('/orders/:orderId/retry', (req, res) => {
    const order = db
      .prepare(
        `SELECT o.*, b.owner_id AS booth_owner_id
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         WHERE o.id = ?`,
      )
      .get(req.params.orderId);
    if (!order || !canAccessOwnerResource(req, order.booth_owner_id)) {
      return res.status(404).json({ error: 'order_not_found' });
    }
    if (!['paid', 'paid_after_cancel'].includes(order.payment_status)) {
      return res.status(409).json({ error: 'order_not_paid' });
    }
    if (order.fulfillment_status === 'completed') {
      return res.status(409).json({ error: 'order_already_completed' });
    }
    db.prepare(
      `UPDATE orders
       SET payment_status = 'paid', fulfillment_status = 'ready', error = NULL
       WHERE id = ? AND fulfillment_status != 'completed'`,
    ).run(order.id);
    return res.json({ ok: true, id: order.id, payment_status: 'paid', fulfillment_status: 'ready' });
  });

  router.post('/orders/:orderId/resolve', (req, res) => {
    const note =
      typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : 'Resolved manually by admin';
    const resolution = req.body?.resolution === 'refunded' ? 'refunded' : 'completed';
    const order = db
      .prepare(
        `SELECT o.*, b.owner_id AS booth_owner_id
         FROM orders o
         JOIN booths b ON b.id = o.booth_id
         WHERE o.id = ?`,
      )
      .get(req.params.orderId);
    if (!order || !canAccessOwnerResource(req, order.booth_owner_id)) {
      return res.status(404).json({ error: 'order_not_found' });
    }

    if (resolution === 'refunded') {
      db.prepare(
        `UPDATE orders SET payment_status = 'refunded', fulfillment_status = 'not_started', error = ? WHERE id = ?`,
      ).run(note, order.id);
    } else {
      db.prepare(
        `UPDATE orders SET fulfillment_status = 'completed', completed_at = COALESCE(completed_at, ?), error = ? WHERE id = ?`,
      ).run(nowIso(), note, order.id);
    }
    return res.json({ ok: true });
  });

  // --- Global Settings & Assets ---
  router.get('/settings', (_req, res) => {
    return res.json({
      config: mergeBoothConfig(getGlobalBoothConfig(db), {}),
      defaults: DEFAULT_BOOTH_CONFIG,
      framePresets: FRAME_PRESETS,
    });
  });

  router.put('/settings', adminAuth.requireSuperAdmin, (req, res) => {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'invalid_settings' });
    }
    const merged = mergeBoothConfig(getGlobalBoothConfig(db), req.body);
    saveGlobalBoothConfig(db, merged);
    return res.json({ ok: true, config: merged });
  });

  router.post('/assets', express.json({ limit: '12mb' }), (req, res) => {
    const { dataUrl, kind } = req.body || {};
    const prefix = typeof kind === 'string' ? kind.slice(0, 24) : 'brand';
    const saved = mediaStore.saveImage('branding', dataUrl, { prefix, maxBytes: 8 * 1024 * 1024 });
    return res.status(201).json({ url: `/assets/${saved.key}`, key: saved.key, size: saved.size });
  });

  // --- Booth Management ---
  router.get('/booths', (req, res) => {
    const globalCfg = getGlobalBoothConfig(db);
    const ownerScopeId = resolveOwnerScopeId(req);
    const rows = ownerScopeId
      ? db
          .prepare(
            `SELECT b.id, b.name, COALESCE(b.location, '') AS location, b.enabled, b.config_json, b.status_json, b.release_channel, b.target_release_id,
                    b.target_release_emergency, b.ota_status, b.ota_progress, b.ota_message, b.ota_error, b.ota_updated_at,
                    b.owner_id, b.last_seen_at, b.created_at, o.display_name AS owner_name, o.email AS owner_email
             FROM booths b
             LEFT JOIN owners o ON o.id = b.owner_id
             WHERE b.owner_id = ?
             ORDER BY b.created_at`,
          )
          .all(ownerScopeId)
      : db
          .prepare(
            `SELECT b.id, b.name, COALESCE(b.location, '') AS location, b.enabled, b.config_json, b.status_json, b.release_channel, b.target_release_id,
                    b.target_release_emergency, b.ota_status, b.ota_progress, b.ota_message, b.ota_error, b.ota_updated_at,
                    b.owner_id, b.last_seen_at, b.created_at, o.display_name AS owner_name, o.email AS owner_email
             FROM booths b
             LEFT JOIN owners o ON o.id = b.owner_id
             ORDER BY b.created_at`,
          )
          .all();

    const latestCmdRows = db
      .prepare(
        `SELECT rc.*
         FROM booth_remote_commands rc
         INNER JOIN (
           SELECT booth_id, MAX(created_at) AS max_created
           FROM booth_remote_commands
           GROUP BY booth_id
         ) latest ON latest.booth_id = rc.booth_id AND latest.max_created = rc.created_at`,
      )
      .all();
    const latestCmdByBooth = new Map();
    for (const rc of latestCmdRows) {
      latestCmdByBooth.set(rc.booth_id, {
        id: rc.id,
        boothId: rc.booth_id,
        command: rc.command,
        status: rc.status,
        ok: rc.result_ok === null || rc.result_ok === undefined ? null : Boolean(rc.result_ok),
        summary: rc.summary || '',
        details: parseJsonSafe(rc.details_json, {}),
        requestedByRole: rc.requested_by_role,
        requestedByLabel: rc.requested_by_label,
        createdAt: rc.created_at,
        startedAt: rc.started_at || null,
        completedAt: rc.completed_at || null,
      });
    }

    const booths = rows.map((b) => {
      const override = parseJsonSafe(b.config_json, {});
      return {
        id: b.id,
        name: b.name,
        location: b.location || '',
        enabled: Boolean(b.enabled),
        releaseChannel: b.release_channel || 'stable',
        targetReleaseId: b.target_release_id || null,
        targetReleaseEmergency: Boolean(b.target_release_emergency),
        otaStatus: b.ota_status || 'idle',
        otaProgress: Math.max(0, Math.min(100, Number(b.ota_progress || 0))),
        otaMessage: b.ota_message || '',
        otaError: b.ota_error || '',
        otaUpdatedAt: b.ota_updated_at || null,
        maintenance: override?.maintenance || null,
        ownerId: b.owner_id || null,
        ownerName: b.owner_name || null,
        ownerEmail: b.owner_email || null,
        last_seen_at: b.last_seen_at,
        created_at: b.created_at,
        configOverride: override,
        effectiveConfig: mergeBoothConfig(globalCfg, override),
        hardwareStatus: parseJsonSafe(b.status_json, {}),
        latestRemoteCommand: latestCmdByBooth.get(b.id) || null,
      };
    });
    return res.json(booths);
  });

  router.post('/booths', adminAuth.requireSuperAdmin, (req, res) => {
    const { id, name, location = '', ownerId = null } = req.body || {};
    if (!ID_RE.test(id || '') || typeof name !== 'string' || !name.trim() || name.trim().length > 100) {
      return res.status(400).json({ error: 'invalid_booth' });
    }
    const cleanLocation = typeof location === 'string' ? location.trim().slice(0, 120) : '';
    const resolvedOwnerId = typeof ownerId === 'string' && ownerId.trim() ? ownerId.trim() : null;
    if (resolvedOwnerId) {
      const ownerExists = db.prepare(`SELECT id FROM owners WHERE id = ?`).get(resolvedOwnerId);
      if (!ownerExists) return res.status(400).json({ error: 'unknown_owner' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    try {
      db.prepare(
        `INSERT INTO booths (id, name, location, token_hash, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(id, name.trim(), cleanLocation, sha256(token), resolvedOwnerId, nowIso());
      writeAdminAudit(db, {
        actor: req.actor,
        action: 'booth.create',
        resourceType: 'booth',
        resourceId: id,
        details: { name: name.trim(), ownerId: resolvedOwnerId },
      });
      return res.status(201).json({
        id,
        name: name.trim(),
        location: cleanLocation,
        ownerId: resolvedOwnerId,
        deviceToken: token,
        warning: 'Save this token now; it will not be shown again.',
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return res.status(409).json({ error: 'booth_id_exists' });
      }
      throw err;
    }
  });

  router.patch('/booths/:id', (req, res) => {
    const booth = db.prepare(`SELECT * FROM booths WHERE id = ?`).get(req.params.id);
    if (!booth || !canAccessOwnerResource(req, booth.owner_id)) {
      return res.status(404).json({ error: 'booth_not_found' });
    }

    const name =
      req.body?.name !== undefined
        ? typeof req.body.name === 'string' && req.body.name.trim() && req.body.name.trim().length <= 100
          ? req.body.name.trim()
          : null
        : booth.name;
    if (name === null) return res.status(400).json({ error: 'invalid_booth_name' });

    const location =
      req.body?.location !== undefined
        ? typeof req.body.location === 'string'
          ? req.body.location.trim().slice(0, 120)
          : ''
        : booth.location || '';

    const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : booth.enabled;
    const releaseChannel =
      req.body?.releaseChannel !== undefined
        ? ['stable', 'beta'].includes(req.body.releaseChannel)
          ? req.body.releaseChannel
          : null
        : booth.release_channel || 'stable';
    if (releaseChannel === null) return res.status(400).json({ error: 'invalid_release_channel' });

    let nextOwnerId = booth.owner_id || null;
    if (!isOwner(req) && req.body?.ownerId !== undefined) {
      if (req.body.ownerId === null || req.body.ownerId === '') {
        nextOwnerId = null;
      } else {
        const targetOwner = db.prepare(`SELECT id FROM owners WHERE id = ?`).get(String(req.body.ownerId));
        if (!targetOwner) return res.status(400).json({ error: 'unknown_owner' });
        nextOwnerId = targetOwner.id;
      }
    }

    const configJson =
      req.body?.configOverride !== undefined
        ? JSON.stringify(
            req.body.configOverride && typeof req.body.configOverride === 'object'
              ? req.body.configOverride
              : {},
          )
        : booth.config_json;

    db.prepare(
      `UPDATE booths SET name = ?, location = ?, enabled = ?, release_channel = ?, owner_id = ?, config_json = ? WHERE id = ?`,
    ).run(name, location, enabled, releaseChannel, nextOwnerId, configJson, booth.id);
    writeAdminAudit(db, {
      actor: req.actor,
      action: 'booth.update',
      resourceType: 'booth',
      resourceId: booth.id,
      details: { name, enabled: Boolean(enabled), releaseChannel, ownerId: nextOwnerId },
    });
    return res.json({
      ok: true,
      id: booth.id,
      name,
      location,
      enabled: Boolean(enabled),
      releaseChannel,
      ownerId: nextOwnerId,
    });
  });

  router.post('/booths/:id/rotate-token', (req, res) => {
    const booth = db.prepare(`SELECT id, owner_id FROM booths WHERE id = ?`).get(req.params.id);
    if (!booth || !canAccessOwnerResource(req, booth.owner_id)) {
      return res.status(404).json({ error: 'booth_not_found' });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    db.prepare(`UPDATE booths SET token_hash = ? WHERE id = ?`).run(sha256(token), booth.id);
    writeAdminAudit(db, {
      actor: req.actor,
      action: 'booth.rotate_token',
      resourceType: 'booth',
      resourceId: booth.id,
      details: { revokedPrevious: true },
    });
    return res.json({
      id: booth.id,
      deviceToken: token,
      warning: 'Previous booth token has been revoked. Save this token now; it will not be shown again.',
    });
  });

  // --- Whitelisted Remote Remediation Commands (No arbitrary shell execution!) ---
  function serializeRemoteCommandRow(rc) {
    return {
      id: rc.id,
      boothId: rc.booth_id,
      command: rc.command,
      status: rc.status,
      ok: rc.result_ok === null || rc.result_ok === undefined ? null : Boolean(rc.result_ok),
      summary: rc.summary || '',
      details: parseJsonSafe(rc.details_json, {}),
      requestedByRole: rc.requested_by_role,
      requestedByLabel: rc.requested_by_label,
      createdAt: rc.created_at,
      startedAt: rc.started_at || null,
      completedAt: rc.completed_at || null,
    };
  }

  router.get('/booths/:id/remote-commands', (req, res) => {
    const booth = db.prepare(`SELECT id, owner_id FROM booths WHERE id = ?`).get(req.params.id);
    if (!booth || !canAccessOwnerResource(req, booth.owner_id)) {
      return res.status(404).json({ error: 'booth_not_found' });
    }
    const rows = db
      .prepare(
        `SELECT * FROM booth_remote_commands
         WHERE booth_id = ?
         ORDER BY created_at DESC
         LIMIT 10`,
      )
      .all(booth.id);
    return res.json({
      boothId: booth.id,
      commands: rows.map(serializeRemoteCommandRow),
    });
  });

  router.post('/booths/:id/remote-command', (req, res) => {
    const booth = db.prepare(`SELECT id, name, owner_id FROM booths WHERE id = ?`).get(req.params.id);
    if (!booth || !canAccessOwnerResource(req, booth.owner_id)) {
      return res.status(404).json({ error: 'booth_not_found' });
    }

    const command = typeof req.body?.command === 'string' ? req.body.command.trim() : '';
    if (!isAllowedRemoteCommand(command)) {
      return res.status(400).json({
        error: 'invalid_remote_command',
        allowed: ALLOWED_REMOTE_COMMANDS,
      });
    }
    if (req.body?.confirmed !== true) {
      return res.status(400).json({ error: 'confirmation_required' });
    }

    const now = nowIso();
    const staleCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    db.prepare(
      `UPDATE booth_remote_commands
       SET status = 'failed', result_ok = 0, summary = 'หมดเวลารอตู้รับคำสั่ง (เกิน 10 นาที)', completed_at = ?
       WHERE booth_id = ? AND status IN ('queued', 'running') AND created_at < ?`,
    ).run(now, booth.id, staleCutoff);

    const existingPending = db
      .prepare(
        `SELECT * FROM booth_remote_commands
         WHERE booth_id = ? AND command = ? AND status IN ('queued', 'running')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(booth.id, command);
    if (existingPending) {
      return res.status(409).json({
        error: 'remote_command_already_pending',
        pendingCommand: serializeRemoteCommandRow(existingPending),
      });
    }

    const cmdId = crypto.randomUUID();
    const actorRole = isOwner(req) ? 'owner' : 'superadmin';
    const actorLabel = isOwner(req)
      ? String(req.actor?.email || req.actor?.displayName || req.actor?.ownerId || 'owner').slice(0, 120)
      : 'superadmin';

    const insertTx = db.transaction(() => {
      db.prepare(
        `INSERT INTO booth_remote_commands
          (id, booth_id, owner_id, command, requested_by_role, requested_by_label, confirmed, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'queued', ?)`,
      ).run(cmdId, booth.id, booth.owner_id || null, command, actorRole, actorLabel, now);

      db.prepare(
        `INSERT INTO booth_events
          (id, booth_id, owner_id, category, severity, code, message, order_id, metadata_json, occurred_at, received_at)
         VALUES (?, ?, ?, 'system', 'info', 'remote_command_queued', ?, NULL, ?, ?, ?)`,
      ).run(
        crypto.randomUUID(),
        booth.id,
        booth.owner_id || null,
        `Admin (${actorLabel}) สั่งคำสั่งซ่อมบำรุงระยะไกล: ${command}`,
        JSON.stringify({
          commandId: cmdId,
          command,
          requestedByRole: actorRole,
          requestedByLabel: actorLabel,
        }),
        now,
        now,
      );
    });
    insertTx();
    writeAdminAudit(db, {
      actor: req.actor,
      action: 'booth.remote_command',
      resourceType: 'booth',
      resourceId: booth.id,
      details: { commandId: cmdId, command },
    });

    const created = db.prepare(`SELECT * FROM booth_remote_commands WHERE id = ?`).get(cmdId);
    return res.status(201).json({
      ok: true,
      command: serializeRemoteCommandRow(created),
    });
  });

  // --- Frame Categories ---
  router.get('/categories', (req, res) => {
    const ownerScopeId = resolveOwnerScopeId(req);
    const rows = ownerScopeId
      ? db
          .prepare(
            `SELECT * FROM frame_categories
             WHERE owner_id = ? OR owner_id IS NULL
             ORDER BY CASE WHEN owner_id = ? THEN 0 ELSE 1 END, sort_order ASC, created_at ASC`,
          )
          .all(ownerScopeId, ownerScopeId)
      : db.prepare(`SELECT * FROM frame_categories ORDER BY sort_order ASC, created_at ASC`).all();
    return res.json(
      rows.map((c) => ({
        ...c,
        ownerId: c.owner_id || null,
        isShared: c.owner_id === null,
        extra_print_enabled: Boolean(c.extra_print_enabled),
        enabled: Boolean(c.enabled),
      })),
    );
  });

  router.post('/categories', (req, res) => {
    const {
      id,
      name,
      description = '',
      priceSatang,
      extraPrintEnabled = true,
      extraPrintPriceSatang = 5000,
      maxExtraPrints = 5,
      sortOrder = 0,
      ownerId = null,
    } = req.body || {};

    const catId = id || crypto.randomBytes(6).toString('hex');
    const resolvedOwnerId = isOwner(req)
      ? req.actor.ownerId
      : typeof ownerId === 'string' && ownerId.trim()
        ? ownerId.trim()
        : null;
    if (
      !ID_RE.test(catId) ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.trim().length > 100 ||
      !Number.isInteger(priceSatang) ||
      priceSatang < 1000 ||
      priceSatang > 99_999_999 ||
      !Number.isInteger(extraPrintPriceSatang) ||
      extraPrintPriceSatang < 0 ||
      !Number.isInteger(maxExtraPrints) ||
      maxExtraPrints < 0 ||
      maxExtraPrints > 20
    ) {
      return res.status(400).json({ error: 'invalid_category' });
    }
    try {
      db.prepare(
        `INSERT INTO frame_categories
           (id, name, description, price_satang, extra_print_enabled, extra_print_price_satang, max_extra_prints, sort_order, owner_id, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        catId,
        name.trim(),
        String(description || '').slice(0, 300),
        priceSatang,
        extraPrintEnabled ? 1 : 0,
        extraPrintPriceSatang,
        maxExtraPrints,
        Number.isInteger(sortOrder) ? sortOrder : 0,
        resolvedOwnerId,
        nowIso(),
      );
      return res
        .status(201)
        .json({ id: catId, name: name.trim(), price_satang: priceSatang, ownerId: resolvedOwnerId });
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'category_id_exists' });
      throw err;
    }
  });

  router.patch('/categories/:id', (req, res) => {
    const existing = db.prepare(`SELECT * FROM frame_categories WHERE id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'category_not_found' });
    if (!canAccessOwnerResource(req, existing.owner_id)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const name = req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
    const description =
      req.body?.description !== undefined ? String(req.body.description).slice(0, 300) : existing.description;
    const priceSatang = req.body?.priceSatang !== undefined ? req.body.priceSatang : existing.price_satang;
    const extraPrintEnabled =
      req.body?.extraPrintEnabled !== undefined
        ? req.body.extraPrintEnabled
          ? 1
          : 0
        : existing.extra_print_enabled;
    const extraPrintPriceSatang =
      req.body?.extraPrintPriceSatang !== undefined
        ? req.body.extraPrintPriceSatang
        : existing.extra_print_price_satang;
    const maxExtraPrints =
      req.body?.maxExtraPrints !== undefined ? req.body.maxExtraPrints : existing.max_extra_prints;
    const sortOrder = req.body?.sortOrder !== undefined ? Number(req.body.sortOrder) : existing.sort_order;
    const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;

    if (
      !name ||
      name.length > 100 ||
      !Number.isInteger(priceSatang) ||
      priceSatang < 1000 ||
      !Number.isInteger(extraPrintPriceSatang) ||
      extraPrintPriceSatang < 0 ||
      !Number.isInteger(maxExtraPrints) ||
      maxExtraPrints < 0 ||
      maxExtraPrints > 20
    ) {
      return res.status(400).json({ error: 'invalid_category' });
    }

    db.prepare(
      `UPDATE frame_categories
       SET name = ?, description = ?, price_satang = ?, extra_print_enabled = ?,
           extra_print_price_satang = ?, max_extra_prints = ?, sort_order = ?, enabled = ?
       WHERE id = ?`,
    ).run(
      name,
      description,
      priceSatang,
      extraPrintEnabled,
      extraPrintPriceSatang,
      maxExtraPrints,
      Number.isFinite(sortOrder) ? Math.round(sortOrder) : existing.sort_order,
      enabled,
      existing.id,
    );
    return res.json({ ok: true });
  });

  router.delete('/categories/:id', (req, res) => {
    const existing = db.prepare(`SELECT * FROM frame_categories WHERE id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'category_not_found' });
    if (!canAccessOwnerResource(req, existing.owner_id)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const hasOrders = db.prepare(`SELECT 1 FROM orders WHERE category_id = ? LIMIT 1`).get(existing.id);
    if (hasOrders) {
      db.prepare(`UPDATE frame_categories SET enabled = 0 WHERE id = ?`).run(existing.id);
      return res.json({ ok: true, softDisabled: true });
    }
    db.prepare(`DELETE FROM frame_categories WHERE id = ?`).run(existing.id);
    return res.json({ ok: true });
  });

  // --- Frames ---
  router.get('/frames', (req, res) => {
    const ownerScopeId = resolveOwnerScopeId(req);
    const rawRows = ownerScopeId
      ? db
          .prepare(
            `SELECT f.*, c.name AS category_name, c.price_satang, c.owner_id AS category_owner_id
             FROM frames f
             JOIN frame_categories c ON c.id = f.category_id
             WHERE c.owner_id = ? OR c.owner_id IS NULL
             ORDER BY CASE WHEN c.owner_id = ? THEN 0 ELSE 1 END, c.sort_order ASC, f.sort_order ASC, f.created_at ASC`,
          )
          .all(ownerScopeId, ownerScopeId)
      : db
          .prepare(
            `SELECT f.*, c.name AS category_name, c.price_satang, c.owner_id AS category_owner_id
             FROM frames f
             JOIN frame_categories c ON c.id = f.category_id
             ORDER BY c.sort_order ASC, f.sort_order ASC, f.created_at ASC`,
          )
          .all();

    const rows = rawRows.map((f) => ({
      id: f.id,
      categoryId: f.category_id,
      categoryName: f.category_name,
      priceSatang: f.price_satang,
      ownerId: f.category_owner_id || null,
      isShared: f.category_owner_id === null,
      name: f.name,
      overlayUrl: f.overlay_path ? `/assets/${f.overlay_path}` : '',
      thumbnailUrl: f.thumbnail_path
        ? `/assets/${f.thumbnail_path}`
        : f.overlay_path
          ? `/assets/${f.overlay_path}`
          : '',
      canvasWidth: f.canvas_width,
      canvasHeight: f.canvas_height,
      slots: parseJsonSafe(f.slots_json, []),
      boothIds: f.booth_ids_json ? parseJsonSafe(f.booth_ids_json, null) : null,
      sortOrder: f.sort_order,
      enabled: Boolean(f.enabled),
      createdAt: f.created_at,
    }));
    return res.json(rows);
  });

  router.post('/frames', express.json({ limit: '15mb' }), (req, res) => {
    const {
      id,
      categoryId,
      name,
      overlayDataUrl,
      canvasWidth = 600,
      canvasHeight = 1800,
      slots,
      boothIds = null,
      sortOrder = 0,
    } = req.body || {};

    const frameId = id || `frame-${crypto.randomBytes(5).toString('hex')}`;
    if (
      !ID_RE.test(frameId) ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.trim().length > 100 ||
      !Number.isInteger(canvasWidth) ||
      canvasWidth < 200 ||
      canvasWidth > 6000 ||
      !Number.isInteger(canvasHeight) ||
      canvasHeight < 200 ||
      canvasHeight > 6000
    ) {
      return res.status(400).json({ error: 'invalid_frame' });
    }
    const category = db.prepare(`SELECT id, owner_id FROM frame_categories WHERE id = ?`).get(categoryId);
    if (!category) return res.status(400).json({ error: 'unknown_category' });
    if (!canAccessOwnerResource(req, category.owner_id)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    if (isOwner(req) && Array.isArray(boothIds) && boothIds.length > 0) {
      const ownedSet = new Set(
        db
          .prepare(`SELECT id FROM booths WHERE owner_id = ?`)
          .all(req.actor.ownerId)
          .map((b) => b.id),
      );
      if (boothIds.some((bid) => !ownedSet.has(bid))) {
        return res.status(403).json({ error: 'forbidden_booth_scope' });
      }
    }

    const validatedSlots = validateSlots(slots);
    let overlayKey = '';
    if (overlayDataUrl) {
      const saved = mediaStore.saveImage('frames', overlayDataUrl, {
        prefix: frameId,
        maxBytes: 12 * 1024 * 1024,
      });
      overlayKey = saved.key;
    }

    const boothIdsJson = Array.isArray(boothIds) && boothIds.length > 0 ? JSON.stringify(boothIds) : null;

    try {
      db.prepare(
        `INSERT INTO frames
           (id, category_id, name, overlay_path, thumbnail_path, canvas_width, canvas_height, slots_json, booth_ids_json, sort_order, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        frameId,
        categoryId,
        name.trim(),
        overlayKey,
        overlayKey,
        canvasWidth,
        canvasHeight,
        JSON.stringify(validatedSlots),
        boothIdsJson,
        Number.isInteger(sortOrder) ? sortOrder : 0,
        nowIso(),
      );
      return res.status(201).json({
        id: frameId,
        name: name.trim(),
        overlayUrl: overlayKey ? `/assets/${overlayKey}` : '',
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'frame_id_exists' });
      throw err;
    }
  });

  router.patch('/frames/:id', express.json({ limit: '15mb' }), (req, res) => {
    const existing = db
      .prepare(
        `SELECT f.*, c.owner_id AS category_owner_id
         FROM frames f
         JOIN frame_categories c ON c.id = f.category_id
         WHERE f.id = ?`,
      )
      .get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'frame_not_found' });
    if (!canAccessOwnerResource(req, existing.category_owner_id)) {
      return res.status(403).json({ error: 'forbidden' });
    }

    const name = req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
    const categoryId =
      req.body?.categoryId !== undefined ? String(req.body.categoryId) : existing.category_id;
    if (isOwner(req) && categoryId !== existing.category_id) {
      const targetCat = db.prepare(`SELECT owner_id FROM frame_categories WHERE id = ?`).get(categoryId);
      if (!targetCat || targetCat.owner_id !== req.actor.ownerId) {
        return res.status(403).json({ error: 'forbidden' });
      }
    }
    const canvasWidth = req.body?.canvasWidth !== undefined ? req.body.canvasWidth : existing.canvas_width;
    const canvasHeight =
      req.body?.canvasHeight !== undefined ? req.body.canvasHeight : existing.canvas_height;
    const slotsJson =
      req.body?.slots !== undefined ? JSON.stringify(validateSlots(req.body.slots)) : existing.slots_json;
    const boothIdsJson =
      req.body?.boothIds !== undefined
        ? Array.isArray(req.body.boothIds) && req.body.boothIds.length > 0
          ? JSON.stringify(req.body.boothIds)
          : null
        : existing.booth_ids_json;
    const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;

    let overlayKey = existing.overlay_path;
    if (req.body?.overlayDataUrl) {
      const saved = mediaStore.saveImage('frames', req.body.overlayDataUrl, {
        prefix: existing.id,
        maxBytes: 12 * 1024 * 1024,
      });
      if (existing.overlay_path) mediaStore.deleteFile(existing.overlay_path);
      overlayKey = saved.key;
    }

    if (!name || name.length > 100 || !Number.isInteger(canvasWidth) || !Number.isInteger(canvasHeight)) {
      return res.status(400).json({ error: 'invalid_frame' });
    }

    db.prepare(
      `UPDATE frames
       SET category_id = ?, name = ?, overlay_path = ?, thumbnail_path = ?, canvas_width = ?, canvas_height = ?,
           slots_json = ?, booth_ids_json = ?, enabled = ?
       WHERE id = ?`,
    ).run(
      categoryId,
      name,
      overlayKey,
      overlayKey,
      canvasWidth,
      canvasHeight,
      slotsJson,
      boothIdsJson,
      enabled,
      existing.id,
    );

    return res.json({ ok: true, overlayUrl: overlayKey ? `/assets/${overlayKey}` : '' });
  });

  router.delete('/frames/:id', (req, res) => {
    const existing = db
      .prepare(
        `SELECT f.*, c.owner_id AS category_owner_id
         FROM frames f
         JOIN frame_categories c ON c.id = f.category_id
         WHERE f.id = ?`,
      )
      .get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'frame_not_found' });
    if (!canAccessOwnerResource(req, existing.category_owner_id)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const hasOrders = db.prepare(`SELECT 1 FROM orders WHERE frame_id = ? LIMIT 1`).get(existing.id);
    if (hasOrders) {
      db.prepare(`UPDATE frames SET enabled = 0 WHERE id = ?`).run(existing.id);
      return res.json({ ok: true, softDisabled: true });
    }
    db.prepare(`DELETE FROM frames WHERE id = ?`).run(existing.id);
    if (existing.overlay_path) mediaStore.deleteFile(existing.overlay_path);
    return res.json({ ok: true });
  });

  // --- Vouchers ---
  router.get('/vouchers', (req, res) => {
    const rows = isOwner(req)
      ? db
          .prepare(`SELECT * FROM vouchers WHERE owner_id = ? ORDER BY created_at DESC`)
          .all(req.actor.ownerId)
      : db.prepare(`SELECT * FROM vouchers ORDER BY created_at DESC`).all();
    return res.json(rows.map((v) => ({ ...v, ownerId: v.owner_id || null, enabled: Boolean(v.enabled) })));
  });

  router.post('/vouchers', (req, res) => {
    const {
      code,
      discountType,
      discountValue = 0,
      maxUses = null,
      validFrom = null,
      validUntil = null,
      ownerId = null,
    } = req.body || {};

    const resolvedOwnerId = isOwner(req)
      ? req.actor.ownerId
      : typeof ownerId === 'string' && ownerId.trim()
        ? ownerId.trim()
        : null;

    const normalizedCode = typeof code === 'string' ? code.trim().toUpperCase() : '';
    if (
      !/^[A-Z0-9_-]{3,32}$/.test(normalizedCode) ||
      !['free', 'fixed', 'percent'].includes(discountType) ||
      !Number.isInteger(discountValue) ||
      discountValue < 0 ||
      (discountType === 'percent' && (discountValue < 1 || discountValue > 100)) ||
      (discountType === 'fixed' && discountValue < 100) ||
      (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1))
    ) {
      return res.status(400).json({ error: 'invalid_voucher' });
    }

    const vFrom = validFrom ? parseIsoParam(validFrom, null) : null;
    const vUntil = validUntil ? parseIsoParam(validUntil, null) : null;
    const id = crypto.randomUUID();
    try {
      db.prepare(
        `INSERT INTO vouchers (id, code, discount_type, discount_value, max_uses, used_count, valid_from, valid_until, owner_id, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 1, ?)`,
      ).run(
        id,
        normalizedCode,
        discountType,
        discountType === 'free' ? 100 : discountValue,
        maxUses,
        vFrom,
        vUntil,
        resolvedOwnerId,
        nowIso(),
      );
      return res
        .status(201)
        .json({ id, code: normalizedCode, discountType, discountValue, ownerId: resolvedOwnerId });
    } catch (err) {
      if (isUniqueConstraintError(err)) return res.status(409).json({ error: 'voucher_code_exists' });
      throw err;
    }
  });

  router.patch('/vouchers/:id', (req, res) => {
    const existing = db.prepare(`SELECT * FROM vouchers WHERE id = ?`).get(req.params.id);
    if (!existing || !canAccessOwnerResource(req, existing.owner_id)) {
      return res.status(404).json({ error: 'voucher_not_found' });
    }
    const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;
    const maxUses = req.body?.maxUses !== undefined ? req.body.maxUses : existing.max_uses;
    if (maxUses !== null && (!Number.isInteger(maxUses) || maxUses < 1)) {
      return res.status(400).json({ error: 'invalid_max_uses' });
    }
    db.prepare(`UPDATE vouchers SET enabled = ?, max_uses = ? WHERE id = ?`).run(
      enabled,
      maxUses,
      existing.id,
    );
    return res.json({ ok: true });
  });

  router.delete('/vouchers/:id', (req, res) => {
    const existing = db.prepare(`SELECT * FROM vouchers WHERE id = ?`).get(req.params.id);
    if (!existing || !canAccessOwnerResource(req, existing.owner_id)) {
      return res.status(404).json({ error: 'voucher_not_found' });
    }
    if (existing.used_count > 0) {
      db.prepare(`UPDATE vouchers SET enabled = 0 WHERE id = ?`).run(existing.id);
      return res.json({ ok: true, softDisabled: true });
    }
    db.prepare(`DELETE FROM vouchers WHERE id = ?`).run(existing.id);
    return res.json({ ok: true });
  });

  // --- Cashier Tickets ---
  router.get('/tickets', async (req, res) => {
    const rows = isOwner(req)
      ? db
          .prepare(
            `SELECT t.*, fc.name AS category_name
             FROM tickets t
             LEFT JOIN frame_categories fc ON fc.id = t.category_id
             WHERE t.owner_id = ?
             ORDER BY t.created_at DESC
             LIMIT 200`,
          )
          .all(req.actor.ownerId)
      : db
          .prepare(
            `SELECT t.*, fc.name AS category_name
             FROM tickets t
             LEFT JOIN frame_categories fc ON fc.id = t.category_id
             ORDER BY t.created_at DESC
             LIMIT 200`,
          )
          .all();
    return res.json(rows);
  });

  router.post('/tickets', async (req, res) => {
    const {
      quantity = 1,
      categoryId = null,
      extraPrints = 0,
      note = '',
      expiresAt = null,
      ownerId = null,
    } = req.body || {};

    const resolvedOwnerId = isOwner(req)
      ? req.actor.ownerId
      : typeof ownerId === 'string' && ownerId.trim()
        ? ownerId.trim()
        : null;

    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > 50 ||
      !Number.isInteger(extraPrints) ||
      extraPrints < 0 ||
      extraPrints > 20
    ) {
      return res.status(400).json({ error: 'invalid_ticket_request' });
    }
    if (categoryId) {
      const cat = db.prepare(`SELECT id, owner_id FROM frame_categories WHERE id = ?`).get(categoryId);
      if (!cat) return res.status(400).json({ error: 'unknown_category' });
      if (isOwner(req) && !canAccessOwnerResource(req, cat.owner_id, { allowShared: true })) {
        return res.status(403).json({ error: 'forbidden' });
      }
    }
    const expIso = expiresAt ? parseIsoParam(expiresAt, null) : null;
    const createdAt = nowIso();
    const created = [];

    const insertBatch = db.transaction(() => {
      const stmt = db.prepare(
        `INSERT INTO tickets (id, code, category_id, extra_prints, note, owner_id, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unused', ?, ?)`,
      );
      for (let i = 0; i < quantity; i += 1) {
        const id = crypto.randomUUID();
        const code = `TKT-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        stmt.run(
          id,
          code,
          categoryId || null,
          extraPrints,
          String(note || '').slice(0, 200),
          resolvedOwnerId,
          expIso,
          createdAt,
        );
        created.push({
          id,
          code,
          categoryId: categoryId || null,
          extraPrints,
          note: String(note || '').slice(0, 200),
          expiresAt: expIso,
        });
      }
    });
    insertBatch();

    const withQr = await Promise.all(
      created.map(async (t) => ({
        ...t,
        qrDataUrl: await QRCode.toDataURL(t.code, { width: 260, margin: 1 }),
      })),
    );

    return res.status(201).json({ tickets: withQr });
  });

  router.post('/tickets/:id/revoke', (req, res) => {
    const existing = db.prepare(`SELECT id, owner_id FROM tickets WHERE id = ?`).get(req.params.id);
    if (!existing || !canAccessOwnerResource(req, existing.owner_id)) {
      return res.status(404).json({ error: 'ticket_not_found' });
    }
    const info = db
      .prepare(`UPDATE tickets SET status = 'revoked' WHERE id = ? AND status = 'unused'`)
      .run(existing.id);
    if (info.changes === 0) return res.status(409).json({ error: 'ticket_cannot_be_revoked' });
    return res.json({ ok: true });
  });

  return router;
}
