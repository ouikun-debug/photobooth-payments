import crypto from 'node:crypto';
import * as webpush from 'web-push';
import { nowIso } from './db.mjs';

export const VALID_EVENT_CATEGORIES = new Set([
  'printer',
  'camera',
  'payment',
  'network',
  'kiosk_ui',
  'ota',
  'ux_funnel',
  'system',
]);

export const VALID_EVENT_SEVERITIES = new Set(['info', 'warn', 'error', 'critical']);

export const INCIDENT_CODE_META = {
  paper_jam: {
    title: 'เครื่องพิมพ์กระดาษติด',
    defaultSeverity: 'critical',
    category: 'printer',
    alertType: 'hardware',
  },
  paper_out: {
    title: 'กระดาษเครื่องพิมพ์หมด',
    defaultSeverity: 'critical',
    category: 'printer',
    alertType: 'hardware',
  },
  ribbon_out: {
    title: 'ริบบอน/หมึกเครื่องพิมพ์หมด',
    defaultSeverity: 'critical',
    category: 'printer',
    alertType: 'hardware',
  },
  paper_low: {
    title: 'กระดาษใกล้หมด',
    defaultSeverity: 'warn',
    category: 'printer',
    alertType: 'paper_low',
  },
  ribbon_low: {
    title: 'ริบบอน/หมึกใกล้หมด',
    defaultSeverity: 'warn',
    category: 'printer',
    alertType: 'paper_low',
  },
  door_open: {
    title: 'ฝาเครื่องพิมพ์เปิดอยู่',
    defaultSeverity: 'error',
    category: 'printer',
    alertType: 'hardware',
  },
  printer_offline: {
    title: 'เครื่องพิมพ์ออฟไลน์',
    defaultSeverity: 'error',
    category: 'printer',
    alertType: 'hardware',
  },
  spooler_stuck_job: {
    title: 'คิวพิมพ์ค้างบน Windows Spooler',
    defaultSeverity: 'error',
    category: 'printer',
    alertType: 'hardware',
  },
  print_failed: {
    title: 'พิมพ์รูปไม่สำเร็จ',
    defaultSeverity: 'error',
    category: 'printer',
    alertType: 'hardware',
  },
  camera_lost: {
    title: 'กล้องหลุด/ไม่พบกล้อง',
    defaultSeverity: 'critical',
    category: 'camera',
    alertType: 'hardware',
  },
  camera_error: {
    title: 'กล้องถ่ายรูปขัดข้อง',
    defaultSeverity: 'error',
    category: 'camera',
    alertType: 'hardware',
  },
  dslr_capture_failed: {
    title: 'กล้อง DSLR ถ่ายภาพไม่สำเร็จ',
    defaultSeverity: 'error',
    category: 'camera',
    alertType: 'hardware',
  },
  camera_in_use_conflict: {
    title: 'พบโปรแกรมอื่นกำลังแย่งใช้งานกล้อง',
    defaultSeverity: 'error',
    category: 'camera',
    alertType: 'hardware',
  },
  dslr_usb_only_in_webrtc_mode: {
    title: 'พบกล้อง DSLR USB แต่ยังไม่มีไดรเวอร์ Webcam',
    defaultSeverity: 'error',
    category: 'camera',
    alertType: 'hardware',
  },
  booth_offline: {
    title: 'ตู้ออฟไลน์ขาดการติดต่อ',
    defaultSeverity: 'critical',
    category: 'network',
    alertType: 'offline',
  },
  paid_after_cancel: {
    title: 'ลูกค้าจ่ายเงินหลังออเดอร์หมดเวลา/ยกเลิก',
    defaultSeverity: 'critical',
    category: 'payment',
    alertType: 'payment',
  },
  kiosk_crash: {
    title: 'หน้าจอ Kiosk เกิดข้อผิดพลาด',
    defaultSeverity: 'error',
    category: 'kiosk_ui',
    alertType: 'hardware',
  },
  ota_failed: {
    title: 'อัปเดต OTA ไม่สำเร็จ (Rollback แล้ว)',
    defaultSeverity: 'error',
    category: 'ota',
    alertType: 'hardware',
  },
  ota_update_failed: {
    title: 'อัปเดต OTA จากส่วนกลางล้มเหลว',
    defaultSeverity: 'error',
    category: 'ota',
    alertType: 'hardware',
  },
  ota_rolled_back: {
    title: 'อัปเดต OTA ไม่ผ่านการตรวจสุขภาพ (Rollback กลับเวอร์ชันเดิมแล้ว)',
    defaultSeverity: 'error',
    category: 'ota',
    alertType: 'hardware',
  },
};

const RECOVERY_MAP = {
  printer_recovered: [
    'paper_jam',
    'paper_out',
    'ribbon_out',
    'door_open',
    'printer_offline',
    'spooler_stuck_job',
  ],
  paper_roll_reset: ['paper_out', 'paper_low', 'ribbon_out', 'ribbon_low'],
  camera_recovered: [
    'camera_lost',
    'camera_error',
    'dslr_capture_failed',
    'camera_in_use_conflict',
    'dslr_usb_only_in_webrtc_mode',
  ],
  booth_online: ['booth_offline'],
  ota_update_succeeded: ['ota_failed', 'ota_update_failed', 'ota_rolled_back'],
};

function sanitizeCode(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/g, '_')
    .slice(0, 64);
}

function getSafeVapidSubject(publicBaseUrl, envSubject) {
  if (envSubject && (envSubject.startsWith('mailto:') || envSubject.startsWith('https://'))) {
    return envSubject;
  }
  try {
    if (publicBaseUrl && publicBaseUrl.startsWith('https://')) {
      const parsed = new URL(publicBaseUrl);
      if (!['localhost', '127.0.0.1'].includes(parsed.hostname)) {
        return `${parsed.origin}/`;
      }
    }
  } catch {
    // fallback below
  }
  return 'mailto:alerts@betweensunandmoon.coffee';
}

export function ensureVapidKeys(db, config = {}) {
  const envPublic = String(config.vapidPublicKey || process.env.VAPID_PUBLIC_KEY || '').trim();
  const envPrivate = String(config.vapidPrivateKey || process.env.VAPID_PRIVATE_KEY || '').trim();
  const subject = getSafeVapidSubject(config.publicBaseUrl, config.vapidSubject || process.env.VAPID_SUBJECT);

  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate, subject };
  }

  const row = db.prepare(`SELECT value_json FROM global_settings WHERE key = 'vapid_keys'`).get();
  if (row) {
    try {
      const parsed = JSON.parse(row.value_json);
      if (parsed.publicKey && parsed.privateKey) {
        return { publicKey: parsed.publicKey, privateKey: parsed.privateKey, subject };
      }
    } catch {
      // regenerate below
    }
  }

  const generated = webpush.generateVAPIDKeys();
  db.prepare(
    `INSERT INTO global_settings (key, value_json, updated_at) VALUES ('vapid_keys', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(JSON.stringify({ publicKey: generated.publicKey, privateKey: generated.privateKey }), nowIso());

  return { publicKey: generated.publicKey, privateKey: generated.privateKey, subject };
}

export function scopeKeyForActor(actor) {
  if (!actor || actor.role === 'superadmin') return 'global';
  return `owner:${actor.ownerId}`;
}

export function getAlertSettingsRow(db, scopeKey) {
  const row = db.prepare(`SELECT * FROM alert_settings WHERE scope_key = ?`).get(scopeKey);
  if (row) return row;
  return {
    scope_key: scopeKey,
    owner_id: scopeKey.startsWith('owner:') ? scopeKey.slice(6) : null,
    line_channel_token: '',
    line_target_id: '',
    pushover_app_token: '',
    pushover_user_key: '',
    ntfy_url: '',
    notify_hardware: 1,
    notify_offline: 1,
    notify_payment: 1,
    notify_paper_low: 1,
    cooldown_minutes: 15,
    updated_at: null,
  };
}

function shouldSendForAlertType(settings, alertType) {
  if (!settings) return true;
  if (alertType === 'offline') return Boolean(settings.notify_offline);
  if (alertType === 'payment') return Boolean(settings.notify_payment);
  if (alertType === 'paper_low') return Boolean(settings.notify_paper_low);
  return Boolean(settings.notify_hardware);
}

function buildAlertText({ boothName, boothId, title, message, severity, code, occurrenceCount }) {
  const sevTag = severity === 'critical' ? '[วิกฤต]' : severity === 'error' ? '[ผิดพลาด]' : '[แจ้งเตือน]';
  const lines = [
    `${sevTag} ${title}`,
    `ตู้: ${boothName || boothId} (${boothId})`,
    message ? `รายละเอียด: ${message}` : null,
    `รหัส: ${code}${occurrenceCount > 1 ? ` (เกิดซ้ำ ${occurrenceCount} ครั้ง)` : ''}`,
  ].filter(Boolean);
  return lines.join('\n');
}

export function createAlertEngine({
  db,
  config = {},
  fetchImpl = globalThis.fetch,
  webPushClient = webpush,
} = {}) {
  const vapid = ensureVapidKeys(db, config);

  async function sendLineMessage({ channelToken, targetId, text }) {
    if (!channelToken || !targetId) return { skipped: true };
    const response = await fetchImpl('https://api.line.me/v2/bot/message/push', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${channelToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to: targetId,
        messages: [{ type: 'text', text: text.slice(0, 4000) }],
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`line_http_${response.status}: ${errBody.slice(0, 200)}`);
    }
    return { sent: true };
  }

  async function sendPushoverMessage({ appToken, userKey, title, text, severity }) {
    if (!appToken || !userKey) return { skipped: true };
    const body = new URLSearchParams({
      token: appToken,
      user: userKey,
      title: title.slice(0, 120),
      message: text.slice(0, 1000),
      priority: severity === 'critical' ? '1' : '0',
    });
    const response = await fetchImpl('https://api.pushover.net/1/messages.json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`pushover_http_${response.status}: ${errBody.slice(0, 200)}`);
    }
    return { sent: true };
  }

  async function sendNtfyMessage({ ntfyUrl, title, text, severity }) {
    if (!ntfyUrl) return { skipped: true };
    const parsed = new URL(ntfyUrl);
    if (parsed.protocol !== 'https:') {
      throw new Error('ntfy_url_must_be_https');
    }
    const response = await fetchImpl(parsed.toString(), {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: title.replace(/[\r\n]+/g, ' ').slice(0, 120),
        Priority: severity === 'critical' ? 'urgent' : severity === 'error' ? 'high' : 'default',
      },
      body: text.slice(0, 2000),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      throw new Error(`ntfy_http_${response.status}`);
    }
    return { sent: true };
  }

  async function sendWebPushToScope({ scopeKey, title, body, tag, url }) {
    const subs = db.prepare(`SELECT * FROM push_subscriptions WHERE scope_key = ?`).all(scopeKey);
    if (subs.length === 0) return { sent: 0, removed: 0, errors: [] };

    const payload = JSON.stringify({
      title: title.slice(0, 120),
      body: body.slice(0, 300),
      tag: tag || 'photobooth-alert',
      url: url || '/',
      timestamp: Date.now(),
    });

    let sent = 0;
    let removed = 0;
    const errors = [];
    for (const sub of subs) {
      try {
        await webPushClient.sendNotification(
          {
            endpoint: sub.endpoint,
            keys: { p256dh: sub.p256dh, auth: sub.auth },
          },
          payload,
          {
            vapidDetails: {
              subject: vapid.subject,
              publicKey: vapid.publicKey,
              privateKey: vapid.privateKey,
            },
            TTL: 3600,
            urgency: 'high',
            timeout: 8000,
          },
        );
        db.prepare(`UPDATE push_subscriptions SET last_used_at = ? WHERE id = ?`).run(nowIso(), sub.id);
        sent += 1;
      } catch (err) {
        const statusCode = Number(err?.statusCode || 0);
        if (statusCode === 404 || statusCode === 410) {
          db.prepare(`DELETE FROM push_subscriptions WHERE id = ?`).run(sub.id);
          removed += 1;
        } else {
          errors.push(String(err?.message || 'web_push_error'));
        }
      }
    }
    return { sent, removed, errors };
  }

  async function dispatchToScope({ scopeKey, alertType, title, text, severity, tag, url }) {
    const settings = getAlertSettingsRow(db, scopeKey);
    if (alertType && !shouldSendForAlertType(settings, alertType)) {
      return { skippedByPreference: true };
    }

    const result = {
      scopeKey,
      line: { skipped: true },
      webPush: { sent: 0, removed: 0, errors: [] },
      pushover: { skipped: true },
      ntfy: { skipped: true },
    };

    const tasks = [];
    if (settings.line_channel_token && settings.line_target_id) {
      tasks.push(
        sendLineMessage({
          channelToken: settings.line_channel_token,
          targetId: settings.line_target_id,
          text,
        })
          .then((r) => {
            result.line = r;
          })
          .catch((err) => {
            result.line = { error: err.message };
          }),
      );
    }

    if (settings.pushover_app_token && settings.pushover_user_key) {
      tasks.push(
        sendPushoverMessage({
          appToken: settings.pushover_app_token,
          userKey: settings.pushover_user_key,
          title,
          text,
          severity,
        })
          .then((r) => {
            result.pushover = r;
          })
          .catch((err) => {
            result.pushover = { error: err.message };
          }),
      );
    }

    if (settings.ntfy_url) {
      tasks.push(
        sendNtfyMessage({
          ntfyUrl: settings.ntfy_url,
          title,
          text,
          severity,
        })
          .then((r) => {
            result.ntfy = r;
          })
          .catch((err) => {
            result.ntfy = { error: err.message };
          }),
      );
    }

    tasks.push(
      sendWebPushToScope({ scopeKey, title, body: text, tag, url })
        .then((r) => {
          result.webPush = r;
        })
        .catch((err) => {
          result.webPush = { sent: 0, removed: 0, errors: [err.message] };
        }),
    );

    await Promise.all(tasks);
    return result;
  }

  function resolveMatchingIncidents(boothId, codes, resolvedBy = 'auto_recovery') {
    if (!Array.isArray(codes) || codes.length === 0) return 0;
    const placeholders = codes.map(() => '?').join(', ');
    const res = db
      .prepare(
        `UPDATE booth_incidents
         SET status = 'resolved',
             resolved_at = ?,
             resolved_by = ?,
             resolution_note = CASE
               WHEN resolution_note = '' THEN 'ระบบตรวจพบว่ากลับมาทำงานปกติอัตโนมัติ'
               ELSE resolution_note
             END
         WHERE booth_id = ? AND status IN ('open', 'acknowledged') AND code IN (${placeholders})`,
      )
      .run(nowIso(), resolvedBy, boothId, ...codes);
    return res.changes;
  }

  function recordBoothEvent({
    boothId,
    ownerId = null,
    boothName = '',
    category = 'system',
    severity = 'info',
    code = 'event',
    message = '',
    orderId = null,
    metadata = {},
    occurredAt = null,
    dispatchAlerts = true,
  }) {
    const safeCategory = VALID_EVENT_CATEGORIES.has(category) ? category : 'system';
    const safeSeverity = VALID_EVENT_SEVERITIES.has(severity) ? severity : 'info';
    const safeCode = sanitizeCode(code) || 'event';
    const safeMessage = String(message || '').slice(0, 600);
    const metaJson = JSON.stringify(metadata && typeof metadata === 'object' ? metadata : {}).slice(0, 4000);
    const now = nowIso();
    const safeOccurredAt = occurredAt && !Number.isNaN(Date.parse(occurredAt)) ? occurredAt : now;

    // Resolve booth metadata if caller didn't pass ownerId/boothName
    let resolvedOwnerId = ownerId;
    let resolvedBoothName = boothName;
    if (!resolvedBoothName || resolvedOwnerId === null) {
      const b = db.prepare(`SELECT name, owner_id FROM booths WHERE id = ?`).get(boothId);
      if (b) {
        resolvedBoothName = resolvedBoothName || b.name;
        if (resolvedOwnerId === null) resolvedOwnerId = b.owner_id || null;
      }
    }

    const eventId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO booth_events (
        id, booth_id, owner_id, category, severity, code, message, order_id, metadata_json, occurred_at, received_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      eventId,
      boothId,
      resolvedOwnerId,
      safeCategory,
      safeSeverity,
      safeCode,
      safeMessage,
      orderId ? String(orderId).slice(0, 80) : null,
      metaJson,
      safeOccurredAt,
      now,
    );

    // Auto-resolve open incidents on recovery codes
    if (RECOVERY_MAP[safeCode]) {
      resolveMatchingIncidents(boothId, RECOVERY_MAP[safeCode], 'auto_recovery');
      return { eventId, incidentId: null, alerted: false, alertPromise: Promise.resolve(null) };
    }

    // Open or increment incident for warn/error/critical non-UX events
    const knownMeta = INCIDENT_CODE_META[safeCode];
    const shouldOpenIncident =
      safeCategory !== 'ux_funnel' &&
      (safeSeverity === 'critical' ||
        safeSeverity === 'error' ||
        (safeSeverity === 'warn' && Boolean(knownMeta)));

    if (!shouldOpenIncident) {
      return { eventId, incidentId: null, alerted: false, alertPromise: Promise.resolve(null) };
    }

    const title = knownMeta?.title || `${safeCategory.toUpperCase()}: ${safeCode}`;
    const alertType = knownMeta?.alertType || 'hardware';

    const existing = db
      .prepare(
        `SELECT * FROM booth_incidents
         WHERE booth_id = ? AND code = ? AND status IN ('open', 'acknowledged')
         ORDER BY last_seen_at DESC
         LIMIT 1`,
      )
      .get(boothId, safeCode);

    let incidentId;
    let occurrenceCount = 1;
    let lastAlertedAt = null;

    if (existing) {
      incidentId = existing.id;
      occurrenceCount = Number(existing.occurrence_count || 1) + 1;
      lastAlertedAt = existing.last_alerted_at;
      const upgradedSeverity =
        existing.severity === 'critical' || safeSeverity === 'critical'
          ? 'critical'
          : existing.severity === 'error' || safeSeverity === 'error'
            ? 'error'
            : safeSeverity;

      db.prepare(
        `UPDATE booth_incidents
         SET severity = ?,
             message = CASE WHEN ? != '' THEN ? ELSE message END,
             occurrence_count = ?,
             last_seen_at = ?
         WHERE id = ?`,
      ).run(upgradedSeverity, safeMessage, safeMessage, occurrenceCount, now, incidentId);
    } else {
      incidentId = crypto.randomUUID();
      db.prepare(
        `INSERT INTO booth_incidents (
          id, booth_id, owner_id, category, severity, code, title, message,
          status, occurrence_count, first_seen_at, last_seen_at, resolution_note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?, '')`,
      ).run(
        incidentId,
        boothId,
        resolvedOwnerId,
        safeCategory,
        safeSeverity,
        safeCode,
        title,
        safeMessage,
        now,
        now,
      );
    }

    // Check cooldown before dispatching external alerts
    const targetScopes = ['global'];
    if (resolvedOwnerId) targetScopes.push(`owner:${resolvedOwnerId}`);

    const ownerSettings = resolvedOwnerId
      ? getAlertSettingsRow(db, `owner:${resolvedOwnerId}`)
      : getAlertSettingsRow(db, 'global');
    const cooldownMs = Math.max(1, Number(ownerSettings.cooldown_minutes || 15)) * 60 * 1000;
    const withinCooldown = lastAlertedAt && Date.now() - Date.parse(lastAlertedAt) < cooldownMs;

    if (!dispatchAlerts || withinCooldown) {
      return { eventId, incidentId, alerted: false, alertPromise: Promise.resolve(null) };
    }

    db.prepare(`UPDATE booth_incidents SET last_alerted_at = ? WHERE id = ?`).run(now, incidentId);

    const text = buildAlertText({
      boothName: resolvedBoothName,
      boothId,
      title,
      message: safeMessage,
      severity: safeSeverity,
      code: safeCode,
      occurrenceCount,
    });

    const alertPromise = Promise.all(
      targetScopes.map((scopeKey) =>
        dispatchToScope({
          scopeKey,
          alertType,
          title: `${resolvedBoothName || boothId}: ${title}`,
          text,
          severity: safeSeverity,
          tag: `pb-${boothId}-${safeCode}`,
          url: '/?tab=alerts',
        }),
      ),
    ).catch((err) => {
      console.error('Alert dispatch error:', err.message);
      return null;
    });

    return { eventId, incidentId, alerted: true, alertPromise };
  }

  async function sendTestAlert(scopeKey) {
    const title = 'ทดสอบการแจ้งเตือน PhotoBooth';
    const text = `ทดสอบการแจ้งเตือนเรียบร้อยแล้ว!\nเวลา: ${new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}\nระบบพร้อมแจ้งเตือนเมื่อเครื่องพิมพ์กระดาษติด กล้องหลุด หรือตู้ออฟไลน์`;
    return dispatchToScope({
      scopeKey,
      alertType: null,
      title,
      text,
      severity: 'warn',
      tag: 'pb-test-alert',
      url: '/?tab=alerts',
    });
  }

  return {
    vapidPublicKey: vapid.publicKey,
    recordBoothEvent,
    resolveMatchingIncidents,
    sendTestAlert,
  };
}
