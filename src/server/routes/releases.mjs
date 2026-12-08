import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { getEmergencyMaintenance, nowIso, saveEmergencyMaintenance } from '../db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_RELEASE_BYTES = 80 * 1024 * 1024; // 80 MB hard cap

function isZipBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 0x03 || buf[2] === 0x05) &&
    (buf[3] === 0x04 || buf[3] === 0x06)
  );
}

function sanitizeCommit(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw
    .trim()
    .replace(/[^a-fA-F0-9]/g, '')
    .slice(0, 40);
  return clean || null;
}

function resolveSafeReleaseFile(releasesDir, fileName) {
  const safeBase = path.basename(String(fileName || ''));
  if (!safeBase || !safeBase.endsWith('.zip')) return null;
  const root = path.resolve(releasesDir);
  const full = path.resolve(root, safeBase);
  if (!full.startsWith(root + path.sep)) return null;
  return full;
}

function formatReleaseRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    platform: row.platform,
    channel: row.channel,
    version: row.version,
    commitSha: row.commit_sha || null,
    sha256: row.sha256,
    sizeBytes: row.size_bytes,
    fileName: row.file_name,
    releaseNotes: row.release_notes || '',
    minNodeVersion: row.min_node_version || '22.5.0',
    isLatest: Boolean(row.is_latest),
    createdAt: row.created_at,
  };
}

export function mountReleaseRoutes(
  app,
  { db, adminAuth, boothAuth, alertEngine = null, releasesDir, publicBaseUrl },
) {
  const resolvedDir = path.resolve(releasesDir || './data/releases');
  fs.mkdirSync(resolvedDir, { recursive: true });

  // --- 1. Public One-Line Windows Bootstrap Script (zero secrets inside) ---
  app.get('/install.ps1', (_req, res) => {
    const scriptPath = path.join(repoRoot, 'scripts/install-from-domain.ps1');
    if (!fs.existsSync(scriptPath)) {
      return res.status(404).type('text/plain').send('# install-from-domain.ps1 not found on server\n');
    }
    const raw = fs.readFileSync(scriptPath, 'utf8').replace(/^\uFEFF/, '');
    const safeOrigin = String(publicBaseUrl || 'https://photobooth.betweensunandmoon.coffee').replace(
      /\/+$/,
      '',
    );
    const rendered = raw.replaceAll('__PUBLIC_BASE_URL__', safeOrigin);
    // Serve pure ASCII WITHOUT UTF-8 BOM: Windows PowerShell 5.1 `irm ... | iex` feeds the raw
    // response string into Invoke-Expression, which fails on a leading BOM (\uFEFF / ï»¿).
    // Only `-File` scripts containing Thai UTF-8 text (e.g. scripts/windows-bootstrap.ps1) keep BOM.
    const payload = Buffer.from(rendered, 'utf8');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(payload);
  });

  // --- 2. Admin / Owner Release Management ---
  const adminRel = express.Router();

  adminRel.get('/releases', adminAuth.requireAuth, (_req, res) => {
    const rows = db
      .prepare(`SELECT * FROM releases ORDER BY is_latest DESC, created_at DESC LIMIT 50`)
      .all()
      .map(formatReleaseRow);

    const latestByChannel = {
      stable: rows.find((r) => r.channel === 'stable' && r.isLatest) || null,
      beta: rows.find((r) => r.channel === 'beta' && r.isLatest) || null,
    };

    return res.json({
      releases: rows,
      latestByChannel,
      installCommand: `irm ${publicBaseUrl}/install.ps1 | iex`,
    });
  });

  // Upload new Windows release ZIP (Super Admin only)
  adminRel.post(
    '/releases',
    adminAuth.requireSuperAdmin,
    express.raw({
      type: ['application/zip', 'application/octet-stream'],
      limit: '85mb',
    }),
    express.json({ limit: '115mb' }),
    (req, res) => {
      let version = '';
      let channel = 'stable';
      let commitSha = null;
      let releaseNotes = '';
      let minNodeVersion = '22.5.0';
      let promoteLatest = true;
      let zipBuffer = null;

      if (Buffer.isBuffer(req.body)) {
        version = String(req.get('x-release-version') || '').trim();
        channel = String(req.get('x-release-channel') || 'stable')
          .trim()
          .toLowerCase();
        commitSha = sanitizeCommit(req.get('x-release-commit') || '');
        const rawNotes = req.get('x-release-notes') || '';
        try {
          releaseNotes = decodeURIComponent(rawNotes).slice(0, 2000);
        } catch {
          releaseNotes = String(rawNotes).slice(0, 2000);
        }
        minNodeVersion = String(req.get('x-release-min-node') || '22.5.0')
          .trim()
          .slice(0, 20);
        promoteLatest = req.get('x-release-promote') !== 'false';
        zipBuffer = req.body;
      } else if (req.body && typeof req.body === 'object') {
        version = String(req.body.version || '').trim();
        channel = String(req.body.channel || 'stable')
          .trim()
          .toLowerCase();
        commitSha = sanitizeCommit(req.body.commitSha || '');
        releaseNotes = String(req.body.releaseNotes || '').slice(0, 2000);
        minNodeVersion = String(req.body.minNodeVersion || '22.5.0')
          .trim()
          .slice(0, 20);
        promoteLatest = req.body.promoteLatest !== false;
        const b64 = String(req.body.zipBase64 || '').replace(/^data:[^;]+;base64,/, '');
        if (b64) {
          zipBuffer = Buffer.from(b64, 'base64');
        }
      }

      if (!VERSION_RE.test(version)) {
        return res.status(400).json({ error: 'invalid_release_version' });
      }
      if (!['stable', 'beta'].includes(channel)) {
        return res.status(400).json({ error: 'invalid_release_channel' });
      }
      if (!zipBuffer || zipBuffer.length === 0 || zipBuffer.length > MAX_RELEASE_BYTES) {
        return res.status(400).json({ error: 'invalid_release_size' });
      }
      if (!isZipBuffer(zipBuffer)) {
        return res.status(400).json({ error: 'invalid_zip_archive' });
      }

      const id = crypto.randomUUID();
      const sha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
      const safeVer = version.replace(/[^0-9A-Za-z.-]/g, '');
      const fileName = `photobooth-windows-${safeVer}-${id.slice(0, 8)}.zip`;
      const fullPath = resolveSafeReleaseFile(resolvedDir, fileName);
      if (!fullPath) {
        return res.status(400).json({ error: 'invalid_release_filename' });
      }

      fs.writeFileSync(fullPath, zipBuffer);

      const createdAt = nowIso();
      const saveReleaseTx = db.transaction(() => {
        if (promoteLatest) {
          db.prepare(`UPDATE releases SET is_latest = 0 WHERE platform = 'windows' AND channel = ?`).run(
            channel,
          );
        }
        db.prepare(
          `INSERT INTO releases
             (id, platform, channel, version, commit_sha, sha256, size_bytes, file_name, release_notes, min_node_version, is_latest, created_at)
           VALUES (?, 'windows', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          channel,
          version,
          commitSha,
          sha256,
          zipBuffer.length,
          fileName,
          releaseNotes,
          minNodeVersion || '22.5.0',
          promoteLatest ? 1 : 0,
          createdAt,
        );
      });
      saveReleaseTx();

      const inserted = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(id);
      return res.status(201).json({ release: formatReleaseRow(inserted) });
    },
  );

  adminRel.post('/releases/:id/promote', adminAuth.requireSuperAdmin, (req, res) => {
    const rel = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(req.params.id);
    if (!rel) return res.status(404).json({ error: 'release_not_found' });
    db.transaction(() => {
      db.prepare(`UPDATE releases SET is_latest = 0 WHERE platform = 'windows' AND channel = ?`).run(
        rel.channel,
      );
      db.prepare(`UPDATE releases SET is_latest = 1 WHERE id = ?`).run(rel.id);
    })();
    return res.json({ ok: true, id: rel.id, channel: rel.channel });
  });

  adminRel.delete('/releases/:id', adminAuth.requireSuperAdmin, (req, res) => {
    const rel = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(req.params.id);
    if (!rel) return res.status(404).json({ error: 'release_not_found' });
    if (rel.is_latest) {
      return res.status(409).json({ error: 'cannot_delete_active_latest_release' });
    }
    db.transaction(() => {
      db.prepare(`UPDATE booths SET target_release_id = NULL WHERE target_release_id = ?`).run(rel.id);
      db.prepare(`DELETE FROM releases WHERE id = ?`).run(rel.id);
    })();
    const fullPath = resolveSafeReleaseFile(resolvedDir, rel.file_name);
    if (fullPath && fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
    return res.json({ ok: true });
  });

  adminRel.post('/booths/:id/trigger-update', adminAuth.requireAuth, (req, res) => {
    const booth = db.prepare(`SELECT * FROM booths WHERE id = ?`).get(req.params.id);
    if (!booth) return res.status(404).json({ error: 'booth_not_found' });
    if (req.actor.role === 'owner' && booth.owner_id !== req.actor.ownerId) {
      return res.status(404).json({ error: 'booth_not_found' });
    }

    const updatedAt = nowIso();
    if (req.body?.clear) {
      db.prepare(
        `UPDATE booths
         SET target_release_id = NULL, target_release_emergency = 0, ota_status = 'idle', ota_progress = 0, ota_message = '', ota_error = '', ota_updated_at = ?
         WHERE id = ?`,
      ).run(updatedAt, booth.id);
      return res.json({ ok: true, targetReleaseId: null, emergency: false, otaProgress: 0 });
    }

    const emergency = Boolean(req.body?.emergency);
    if (emergency && req.actor.role !== 'superadmin') {
      return res.status(403).json({ error: 'superadmin_required_for_emergency_push' });
    }

    const channel = booth.release_channel || 'stable';
    let target = null;
    if (req.body?.releaseId) {
      target = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(req.body.releaseId);
    } else {
      target = db
        .prepare(`SELECT * FROM releases WHERE platform = 'windows' AND channel = ? AND is_latest = 1`)
        .get(channel);
    }
    if (!target) {
      return res.status(404).json({ error: 'no_release_available_for_channel' });
    }

    const queuedMsg = emergency
      ? 'ส่งคำสั่งอัปเดตทันทีแล้ว · รอตู้รับคำสั่ง (ไม่เกิน 10 วินาที)'
      : 'ส่งคำสั่งอัปเดตแล้ว · รอตู้รับคำสั่งเมื่อหน้าจอว่าง';
    db.prepare(
      `UPDATE booths
       SET target_release_id = ?, target_release_emergency = ?, ota_status = 'queued', ota_progress = 5, ota_message = ?, ota_error = '', ota_updated_at = ?
       WHERE id = ?`,
    ).run(target.id, emergency ? 1 : 0, queuedMsg, updatedAt, booth.id);
    return res.json({
      ok: true,
      targetReleaseId: target.id,
      version: target.version,
      emergency,
      otaStatus: 'queued',
      otaProgress: 5,
      otaMessage: queuedMsg,
    });
  });

  // Fleet-wide OTA Push / Rollback / Clear (RBAC-enforced)
  adminRel.post('/releases/fleet-push', adminAuth.requireAuth, (req, res) => {
    const isSuperAdmin = req.actor.role === 'superadmin';
    const clear = Boolean(req.body?.clear);
    const emergency = Boolean(req.body?.emergency);
    const rawChannel = typeof req.body?.channel === 'string' ? req.body.channel.trim().toLowerCase() : '';
    const requestedBoothIds = Array.isArray(req.body?.boothIds)
      ? [
          ...new Set(
            req.body.boothIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()),
          ),
        ]
      : null;

    if (emergency && !isSuperAdmin) {
      return res.status(403).json({ error: 'superadmin_required_for_emergency_push' });
    }
    if (rawChannel && !['all', 'stable', 'beta'].includes(rawChannel)) {
      return res.status(400).json({ error: 'invalid_release_channel' });
    }

    // Resolve target booths respecting multi-tenant RBAC
    const where = ['enabled = 1'];
    const params = [];
    if (!isSuperAdmin) {
      where.push('owner_id = ?');
      params.push(req.actor.ownerId);
    }
    if (rawChannel && rawChannel !== 'all') {
      where.push('release_channel = ?');
      params.push(rawChannel);
    }
    if (requestedBoothIds && requestedBoothIds.length > 0) {
      // If owner explicitly specified boothIds, verify none belong to another tenant
      if (!isSuperAdmin) {
        const placeholders = requestedBoothIds.map(() => '?').join(',');
        const foreign = db
          .prepare(
            `SELECT id FROM booths WHERE id IN (${placeholders}) AND (owner_id IS NULL OR owner_id != ?)`,
          )
          .all(...requestedBoothIds, req.actor.ownerId);
        if (foreign.length > 0) {
          return res.status(403).json({ error: 'forbidden_booth_scope' });
        }
      }
      where.push(`id IN (${requestedBoothIds.map(() => '?').join(',')})`);
      params.push(...requestedBoothIds);
    }

    const booths = db
      .prepare(`SELECT id, release_channel FROM booths WHERE ${where.join(' AND ')}`)
      .all(...params);
    const updatedAt = nowIso();

    if (clear) {
      db.transaction(() => {
        const stmt = db.prepare(
          `UPDATE booths
           SET target_release_id = NULL, target_release_emergency = 0, ota_status = 'idle', ota_progress = 0, ota_message = '', ota_error = '', ota_updated_at = ?
           WHERE id = ?`,
        );
        for (const b of booths) stmt.run(updatedAt, b.id);
      })();
      return res.json({
        ok: true,
        cleared: true,
        updatedCount: booths.length,
        boothIds: booths.map((b) => b.id),
      });
    }

    let explicitRelease = null;
    if (req.body?.releaseId) {
      explicitRelease = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(req.body.releaseId);
      if (!explicitRelease) return res.status(404).json({ error: 'release_not_found' });
    }

    const latestStable = db
      .prepare(
        `SELECT * FROM releases WHERE platform = 'windows' AND channel = 'stable' AND is_latest = 1 LIMIT 1`,
      )
      .get();
    const latestBeta = db
      .prepare(
        `SELECT * FROM releases WHERE platform = 'windows' AND channel = 'beta' AND is_latest = 1 LIMIT 1`,
      )
      .get();

    const queuedMsg = emergency
      ? 'ส่งคำสั่งอัปเดตทันทีแล้ว · รอตู้รับคำสั่ง (ไม่เกิน 10 วินาที)'
      : 'ส่งคำสั่งอัปเดตแล้ว · รอตู้รับคำสั่งเมื่อหน้าจอว่าง';
    const updatedBoothIds = [];
    const skippedBoothIds = [];
    db.transaction(() => {
      const stmt = db.prepare(
        `UPDATE booths
         SET target_release_id = ?, target_release_emergency = ?, ota_status = 'queued', ota_progress = 5, ota_message = ?, ota_error = '', ota_updated_at = ?
         WHERE id = ?`,
      );
      for (const b of booths) {
        const target =
          explicitRelease || ((b.release_channel || 'stable') === 'beta' ? latestBeta : latestStable);
        if (!target) {
          skippedBoothIds.push(b.id);
          continue;
        }
        stmt.run(target.id, emergency ? 1 : 0, queuedMsg, updatedAt, b.id);
        updatedBoothIds.push(b.id);
      }
    })();

    if (booths.length > 0 && updatedBoothIds.length === 0) {
      return res.status(404).json({ error: 'no_release_available_for_channel' });
    }

    return res.json({
      ok: true,
      cleared: false,
      emergency,
      release: explicitRelease ? formatReleaseRow(explicitRelease) : null,
      updatedCount: updatedBoothIds.length,
      boothIds: updatedBoothIds,
      skippedBoothIds,
    });
  });

  // --- 2b. Central Emergency Maintenance / Pause-Payments Controls ---
  adminRel.get('/emergency-maintenance', adminAuth.requireAuth, (_req, res) => {
    return res.json(getEmergencyMaintenance(db));
  });

  adminRel.put('/emergency-maintenance', adminAuth.requireSuperAdmin, (req, res) => {
    const next = saveEmergencyMaintenance(db, req.body || {}, req.actor.label || 'superadmin');
    return res.json(next);
  });

  adminRel.put('/booths/:id/maintenance', adminAuth.requireAuth, (req, res) => {
    const booth = db.prepare(`SELECT * FROM booths WHERE id = ?`).get(req.params.id);
    if (!booth || (req.actor.role === 'owner' && booth.owner_id !== req.actor.ownerId)) {
      return res.status(404).json({ error: 'booth_not_found' });
    }
    let cfg = {};
    try {
      cfg = JSON.parse(booth.config_json || '{}') || {};
    } catch {
      cfg = {};
    }
    const paused = Boolean(req.body?.paused);
    const pausePaymentsOnly = req.body?.pausePaymentsOnly !== false;
    const message =
      typeof req.body?.message === 'string' && req.body.message.trim()
        ? req.body.message.trim().slice(0, 240)
        : 'ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่';
    cfg.maintenance = paused
      ? { paused: true, pausePaymentsOnly, message, updatedAt: nowIso() }
      : { paused: false, pausePaymentsOnly, message: '', updatedAt: nowIso() };
    db.prepare(`UPDATE booths SET config_json = ? WHERE id = ?`).run(JSON.stringify(cfg), booth.id);
    return res.json({ ok: true, boothId: booth.id, maintenance: cfg.maintenance });
  });

  app.use('/api/admin', adminRel);

  // --- 3. Authenticated Booth OTA Endpoints (Single-Booth BOOTH_TOKEN) ---
  const boothRel = express.Router({ mergeParams: true });
  boothRel.use(boothAuth.requireBooth);

  boothRel.get('/releases/latest', (req, res) => {
    const channel = req.booth.release_channel || 'stable';
    let target = null;
    let forceUpdate = false;

    if (req.booth.target_release_id) {
      target = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(req.booth.target_release_id);
      if (target) forceUpdate = true;
    }
    if (!target) {
      target = db
        .prepare(
          `SELECT * FROM releases WHERE platform = 'windows' AND channel = ? AND is_latest = 1 LIMIT 1`,
        )
        .get(channel);
    }
    if (!target) {
      return res.json({
        hasRelease: false,
        channel,
        release: null,
        forceUpdate: false,
        emergencyUpdate: false,
      });
    }

    const formatted = formatReleaseRow(target);
    return res.json({
      hasRelease: true,
      channel,
      forceUpdate,
      emergencyUpdate: Boolean(req.booth.target_release_emergency),
      release: {
        ...formatted,
        downloadPath: `/api/booths/${encodeURIComponent(req.booth.id)}/releases/${encodeURIComponent(target.id)}/download`,
      },
    });
  });

  boothRel.get('/releases/:releaseId/download', (req, res) => {
    const rel = db.prepare(`SELECT * FROM releases WHERE id = ?`).get(req.params.releaseId);
    if (!rel) return res.status(404).json({ error: 'release_not_found' });

    const fullPath = resolveSafeReleaseFile(resolvedDir, rel.file_name);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'release_file_missing' });
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('X-Checksum-Sha256', rel.sha256);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="photobooth-windows-booth-${rel.version}.zip"`,
    );
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(fullPath);
  });

  const VALID_OTA_PROGRESS = new Set([
    'queued',
    'downloading',
    'verifying',
    'restarting',
    'succeeded',
    'completed',
    'rolled_back',
    'failed',
  ]);
  const DEFAULT_OTA_PCT = {
    queued: 5,
    downloading: 25,
    verifying: 65,
    restarting: 90,
    succeeded: 100,
    rolled_back: 0,
    failed: 0,
  };
  const DEFAULT_OTA_MSG = {
    queued: 'รอตู้รับคำสั่งอัปเดต',
    downloading: 'กำลังดาวน์โหลดไฟล์อัปเดต...',
    verifying: 'กำลังตรวจสอบ SHA-256 และติดตั้งไฟล์...',
    restarting: 'กำลังรีสตาร์ตโปรแกรม & ทดสอบสุขภาพ...',
    succeeded: 'อัปเดตสำเร็จพร้อมใช้งาน',
    rolled_back: 'Rollback กลับเวอร์ชันเดิมอัตโนมัติ',
    failed: 'อัปเดตล้มเหลว',
  };
  boothRel.post('/releases/status', (req, res) => {
    const rawStatus = String(req.body?.status || '')
      .trim()
      .toLowerCase();
    if (!VALID_OTA_PROGRESS.has(rawStatus)) {
      return res.status(400).json({ error: 'invalid_ota_status' });
    }
    const status = rawStatus === 'completed' ? 'succeeded' : rawStatus;
    const errText = typeof req.body?.error === 'string' ? req.body.error.trim().slice(0, 400) : '';
    const releaseId = typeof req.body?.releaseId === 'string' ? req.body.releaseId.trim().slice(0, 80) : null;
    const version = typeof req.body?.version === 'string' ? req.body.version.trim().slice(0, 48) : null;
    const rawPct = req.body?.progress;
    const progress =
      typeof rawPct === 'number' && Number.isFinite(rawPct)
        ? Math.max(0, Math.min(100, Math.round(rawPct)))
        : (DEFAULT_OTA_PCT[status] ?? 0);
    const rawMsg = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 280) : '';
    const message =
      rawMsg ||
      (status === 'failed' || status === 'rolled_back' ? errText : '') ||
      DEFAULT_OTA_MSG[status] ||
      '';
    const updatedAt = nowIso();

    if (status === 'rolled_back' || status === 'failed') {
      // Clear target_release_id on failure/rollback so booth does not enter an infinite crash-update loop
      db.prepare(
        `UPDATE booths
         SET target_release_id = NULL, target_release_emergency = 0, ota_status = ?, ota_progress = 0, ota_message = ?, ota_error = ?, ota_updated_at = ?
         WHERE id = ?`,
      ).run(status, message, errText, updatedAt, req.booth.id);

      if (alertEngine) {
        alertEngine.recordBoothEvent({
          boothId: req.booth.id,
          ownerId: req.booth.owner_id || null,
          boothName: req.booth.name || req.booth.id,
          category: 'ota',
          severity: 'error',
          code: status === 'rolled_back' ? 'ota_rolled_back' : 'ota_update_failed',
          message:
            errText ||
            (status === 'rolled_back'
              ? `อัปเดต OTA${version ? ` v${version}` : ''} ไม่ผ่านการตรวจสุขภาพและ Rollback กลับแล้ว`
              : `อัปเดต OTA${version ? ` v${version}` : ''} ล้มเหลว`),
          metadata: { status, releaseId, version, error: errText },
          occurredAt: updatedAt,
        });
      }
    } else if (status === 'succeeded') {
      db.prepare(
        `UPDATE booths
         SET target_release_id = NULL, target_release_emergency = 0, ota_status = 'succeeded', ota_progress = 100, ota_message = ?, ota_error = '', ota_updated_at = ?
         WHERE id = ?`,
      ).run(message, updatedAt, req.booth.id);
    } else {
      db.prepare(
        `UPDATE booths SET ota_status = ?, ota_progress = ?, ota_message = ?, ota_error = '', ota_updated_at = ? WHERE id = ?`,
      ).run(status, progress, message, updatedAt, req.booth.id);
    }

    return res.json({ ok: true, otaStatus: status, otaProgress: progress, otaMessage: message, updatedAt });
  });

  boothRel.post('/releases/ack', (req, res) => {
    const installedReleaseId = typeof req.body?.releaseId === 'string' ? req.body.releaseId : null;
    const version = typeof req.body?.version === 'string' ? req.body.version.trim().slice(0, 48) : null;
    const updatedAt = nowIso();
    const okMsg = version ? `อัปเดตเป็น v${version} สำเร็จพร้อมใช้งาน` : 'อัปเดตสำเร็จพร้อมใช้งาน';
    if (!installedReleaseId || req.booth.target_release_id === installedReleaseId) {
      db.prepare(
        `UPDATE booths
         SET target_release_id = NULL, target_release_emergency = 0, ota_status = 'succeeded', ota_progress = 100, ota_message = ?, ota_error = '', ota_updated_at = ?
         WHERE id = ?`,
      ).run(okMsg, updatedAt, req.booth.id);
    } else {
      db.prepare(
        `UPDATE booths SET ota_status = 'succeeded', ota_progress = 100, ota_message = ?, ota_error = '', ota_updated_at = ? WHERE id = ?`,
      ).run(okMsg, updatedAt, req.booth.id);
    }
    if (alertEngine) {
      alertEngine.recordBoothEvent({
        boothId: req.booth.id,
        ownerId: req.booth.owner_id || null,
        boothName: req.booth.name || req.booth.id,
        category: 'ota',
        severity: 'info',
        code: 'ota_update_succeeded',
        message: `อัปเดต OTA${version ? ` เป็น v${version}` : ''} สำเร็จและผ่านการตรวจสุขภาพแล้ว`,
        metadata: { releaseId: installedReleaseId, version },
        occurredAt: updatedAt,
      });
    }
    return res.json({ ok: true, otaStatus: 'succeeded', otaProgress: 100, otaMessage: okMsg });
  });

  app.use('/api/booths/:boothId', boothRel);
}
