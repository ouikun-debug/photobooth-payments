import { beamChargeMatchesOrder, createBeamClient, resolvePaymentProviderConfig } from './beam.mjs';
import { getStoredPaymentProviderConfig, nowIso } from './db.mjs';

function clearSessionRowFiles(db, mediaStore, row) {
  let filesDeleted = 0;
  let bytesFreed = 0;

  const removeKey = (key) => {
    if (!key || typeof key !== 'string') return;
    const size = mediaStore.getFileSize(key);
    if (mediaStore.deleteFile(key)) {
      filesDeleted += 1;
      bytesFreed += size;
    }
  };

  removeKey(row.composite_path);
  removeKey(row.gif_path);
  try {
    const photos = JSON.parse(row.photos_json || '[]');
    if (Array.isArray(photos)) {
      for (const p of photos) removeKey(p);
    }
  } catch {
    // ignore malformed json
  }

  db.prepare(`UPDATE sessions SET composite_path = '', gif_path = '', photos_json = '[]' WHERE id = ?`).run(
    row.id,
  );

  return { filesDeleted, bytesFreed };
}

export function purgeSessionsOlderThan(db, mediaStore, olderThanDays) {
  const days = Math.max(0, Number(olderThanDays) || 0);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT id, composite_path, gif_path, photos_json
       FROM sessions
       WHERE created_at <= ?
         AND (composite_path != '' OR gif_path != '' OR photos_json != '[]')
       ORDER BY created_at ASC`,
    )
    .all(cutoff);

  let sessionsCleared = 0;
  let filesDeleted = 0;
  let bytesFreed = 0;
  for (const row of rows) {
    const res = clearSessionRowFiles(db, mediaStore, row);
    sessionsCleared += 1;
    filesDeleted += res.filesDeleted;
    bytesFreed += res.bytesFreed;
  }
  return { sessionsCleared, filesDeleted, bytesFreed, cutoff };
}

export function enforceMediaQuota(db, mediaStore, maxMediaBytes) {
  if (!Number.isFinite(maxMediaBytes) || maxMediaBytes <= 0) {
    return { evictedSessions: 0, filesDeleted: 0, bytesFreed: 0 };
  }
  const currentStats = mediaStore.getStats();
  if (currentStats.sessions.bytes <= maxMediaBytes) {
    return { evictedSessions: 0, filesDeleted: 0, bytesFreed: 0 };
  }

  // Target 90% of cap for hysteresis so we don't thrash on every tick
  const targetBytes = Math.floor(maxMediaBytes * 0.9);
  let remaining = currentStats.sessions.bytes;
  let evictedSessions = 0;
  let filesDeleted = 0;
  let bytesFreed = 0;

  while (remaining > targetBytes) {
    const batch = db
      .prepare(
        `SELECT id, composite_path, gif_path, photos_json
         FROM sessions
         WHERE composite_path != '' OR gif_path != '' OR photos_json != '[]'
         ORDER BY created_at ASC
         LIMIT 25`,
      )
      .all();
    if (batch.length === 0) break;

    for (const row of batch) {
      if (remaining <= targetBytes) break;
      const res = clearSessionRowFiles(db, mediaStore, row);
      evictedSessions += 1;
      filesDeleted += res.filesDeleted;
      bytesFreed += res.bytesFreed;
      remaining = Math.max(0, remaining - res.bytesFreed);
    }
  }

  return { evictedSessions, filesDeleted, bytesFreed };
}

function collectReferencedMediaKeys(db) {
  const keys = new Set();
  const addKey = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const cleaned = raw.trim().replace(/^\/assets\//, '');
    if (cleaned) keys.add(cleaned);
  };

  for (const s of db.prepare(`SELECT composite_path, gif_path, photos_json FROM sessions`).all()) {
    addKey(s.composite_path);
    addKey(s.gif_path);
    try {
      const photos = JSON.parse(s.photos_json || '[]');
      if (Array.isArray(photos)) {
        for (const p of photos) addKey(p);
      }
    } catch {
      // ignore
    }
  }

  for (const f of db.prepare(`SELECT overlay_path, thumbnail_path FROM frames`).all()) {
    addKey(f.overlay_path);
    addKey(f.thumbnail_path);
  }

  const scanConfigJson = (str) => {
    if (!str) return;
    const matches = String(str).matchAll(/\/assets\/([a-zA-Z0-9._/-]+)/g);
    for (const m of matches) {
      addKey(m[1]);
    }
  };

  for (const g of db.prepare(`SELECT value_json FROM global_settings`).all()) {
    scanConfigJson(g.value_json);
  }
  for (const b of db.prepare(`SELECT config_json FROM booths`).all()) {
    scanConfigJson(b.config_json);
  }
  for (const snap of db.prepare(`SELECT image_path FROM security_snapshots`).all()) {
    addKey(snap.image_path);
  }

  return keys;
}

export function purgeExpiredSecuritySnapshots(db, mediaStore) {
  const now = nowIso();
  const expired = db
    .prepare(`SELECT id, image_path FROM security_snapshots WHERE expires_at <= ? LIMIT 200`)
    .all(now);
  let deleted = 0;
  let bytesFreed = 0;
  for (const row of expired) {
    if (row.image_path) {
      bytesFreed += mediaStore.getFileSize(row.image_path);
      mediaStore.deleteFile(row.image_path);
    }
    db.prepare(`DELETE FROM security_snapshots WHERE id = ?`).run(row.id);
    deleted += 1;
  }
  return { deleted, bytesFreed };
}

export function sweepOrphanMedia(db, mediaStore, { minAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  const referenced = collectReferencedMediaKeys(db);
  const cutoffMs = Date.now() - Math.max(0, minAgeMs);
  let orphansDeleted = 0;
  let bytesFreed = 0;

  for (const subDir of ['sessions', 'branding', 'frames', 'snapshots']) {
    for (const file of mediaStore.listSubdirFiles(subDir)) {
      if (file.mtimeMs > cutoffMs) continue;
      if (referenced.has(file.key)) continue;
      if (mediaStore.deleteFile(file.key)) {
        orphansDeleted += 1;
        bytesFreed += file.size;
      }
    }
  }

  return { orphansDeleted, bytesFreed };
}

export function checkOfflineBooths(db, alertEngine, offlineThresholdMs = 3 * 60 * 1000) {
  if (!alertEngine) return 0;
  const cutoffIso = new Date(Date.now() - offlineThresholdMs).toISOString();
  const staleBooths = db
    .prepare(
      `SELECT id, name, owner_id, last_seen_at
       FROM booths
       WHERE enabled = 1 AND last_seen_at IS NOT NULL AND last_seen_at <= ?`,
    )
    .all(cutoffIso);

  let flagged = 0;
  for (const b of staleBooths) {
    const minutesAgo = Math.max(1, Math.round((Date.now() - Date.parse(b.last_seen_at)) / 60_000));
    alertEngine.recordBoothEvent({
      boothId: b.id,
      ownerId: b.owner_id || null,
      boothName: b.name,
      category: 'network',
      severity: 'critical',
      code: 'booth_offline',
      message: `ขาดการติดต่อมาแล้ว ${minutesAgo} นาที (พบล่าสุด ${b.last_seen_at})`,
      metadata: { lastSeenAt: b.last_seen_at, minutesAgo },
    });
    flagged += 1;
  }
  return flagged;
}

export function pruneOldBoothEvents(db, retentionDays = 90) {
  const days = Math.max(7, Number(retentionDays) || 90);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const res = db.prepare(`DELETE FROM booth_events WHERE occurred_at < ?`).run(cutoff);
  return res.changes;
}

export function createCleanupWorker({
  db,
  stripe,
  mediaStore,
  backupManager = null,
  alertEngine = null,
  maxMediaBytes = 150 * 1024 * 1024 * 1024,
  backupIntervalHours = 24,
  eventRetentionDays = 90,
  offlineThresholdMs = 3 * 60 * 1000,
  intervalMs = 60 * 1000,
  pendingMaxAgeMs = 20 * 60 * 1000,
  orphanSweepIntervalMs = 60 * 60 * 1000,
  beamEnv = {},
}) {
  let running = false;
  let lastOrphanSweepMs = 0;

  async function runOnce() {
    if (running) return;
    running = true;
    try {
      const now = nowIso();

      // 1. Delete expired guest media files while keeping order ledger intact
      const expiredSessions = db
        .prepare(
          `SELECT id, composite_path, gif_path, photos_json
           FROM sessions
           WHERE expires_at <= ?
             AND (composite_path != '' OR gif_path != '' OR photos_json != '[]')
           LIMIT 50`,
        )
        .all(now);

      for (const s of expiredSessions) {
        clearSessionRowFiles(db, mediaStore, s);
      }

      // 2. Hard media quota guard (FIFO eviction of oldest sessions when over MAX_MEDIA_GB)
      const quotaRes = enforceMediaQuota(db, mediaStore, maxMediaBytes);
      if (quotaRes.evictedSessions > 0) {
        console.warn(
          JSON.stringify({
            event: 'media_quota_eviction',
            evictedSessions: quotaRes.evictedSessions,
            bytesFreed: quotaRes.bytesFreed,
          }),
        );
      }

      // 3. Periodic orphan media sweeper (files unreferenced in DB and older than 24h)
      if (Date.now() - lastOrphanSweepMs >= orphanSweepIntervalMs) {
        lastOrphanSweepMs = Date.now();
        const orphanRes = sweepOrphanMedia(db, mediaStore);
        if (orphanRes.orphansDeleted > 0) {
          console.log(
            JSON.stringify({
              event: 'orphan_media_swept',
              orphansDeleted: orphanRes.orphansDeleted,
              bytesFreed: orphanRes.bytesFreed,
            }),
          );
        }
      }

      // 4. Reconcile stale pending PromptPay orders (Stripe or Beam)
      const cutoff = new Date(Date.now() - pendingMaxAgeMs).toISOString();
      const staleOrders = db
        .prepare(
          `SELECT id, payment_intent_id, payment_provider, amount, currency FROM orders
           WHERE payment_status = 'pending' AND payment_method = 'promptpay' AND created_at <= ?
           LIMIT 25`,
        )
        .all(cutoff);

      const beamCfg = resolvePaymentProviderConfig(getStoredPaymentProviderConfig(db), beamEnv);
      const beamClient = beamCfg.beamReady
        ? createBeamClient({
            merchantId: beamCfg.beamMerchantId,
            apiKey: beamCfg.beamApiKey,
            apiBaseUrl: beamCfg.beamApiBaseUrl,
          })
        : null;

      for (const order of staleOrders) {
        if (!order.payment_intent_id) {
          db.prepare(
            `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
             WHERE id = ? AND payment_status = 'pending'`,
          ).run(order.id);
          continue;
        }
        try {
          if (order.payment_provider === 'beam') {
            if (!beamClient) {
              db.prepare(
                `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
                 WHERE id = ? AND payment_status = 'pending'`,
              ).run(order.id);
              continue;
            }
            const charge = await beamClient.getCharge(order.payment_intent_id);
            const status = String(charge?.status || '').toUpperCase();
            if (status === 'SUCCEEDED' && beamChargeMatchesOrder(charge, order)) {
              db.prepare(
                `UPDATE orders SET payment_status = 'paid', fulfillment_status = 'ready', paid_at = ?
                 WHERE id = ? AND payment_status = 'pending'`,
              ).run(nowIso(), order.id);
            } else {
              db.prepare(
                `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
                 WHERE id = ? AND payment_status = 'pending'`,
              ).run(order.id);
            }
            continue;
          }

          if (!stripe?.paymentIntents) {
            db.prepare(
              `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
               WHERE id = ? AND payment_status = 'pending'`,
            ).run(order.id);
            continue;
          }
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

      // 5. Scheduled online WAL-safe SQLite backup
      if (backupManager) {
        try {
          const created = await backupManager.ensureScheduledBackup(backupIntervalHours);
          if (created) {
            console.log(
              JSON.stringify({
                event: 'sqlite_backup_created',
                fileName: created.fileName,
                sizeBytes: created.sizeBytes,
                prunedCount: created.pruned.length,
              }),
            );
          }
        } catch (err) {
          console.error('Scheduled SQLite backup error:', err.message);
        }
      }

      // 6. Detect booths that stopped sending heartbeat (>3 min) and prune old telemetry logs
      if (alertEngine) {
        try {
          checkOfflineBooths(db, alertEngine, offlineThresholdMs);
        } catch (err) {
          console.error('Offline booth watcher error:', err.message);
        }
      }
      try {
        pruneOldBoothEvents(db, eventRetentionDays);
      } catch (err) {
        console.error('Event pruning error:', err.message);
      }
      try {
        purgeExpiredSecuritySnapshots(db, mediaStore);
      } catch (err) {
        console.error('Security snapshot pruning error:', err.message);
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
