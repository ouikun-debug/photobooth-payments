import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import {
  normalizeBeamApiBaseUrl,
  resolvePaymentProviderConfig,
  toPublicPaymentProviderConfig,
} from '../beam.mjs';
import {
  getEmergencyMaintenance,
  getStoredPaymentProviderConfig,
  nowIso,
  saveEmergencyMaintenance,
  savePaymentProviderConfig,
} from '../db.mjs';
import { sha256 } from '../auth.mjs';
import { writeAdminAudit } from '../audit-log.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

const VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const INSTALL_CODE_RE = /^[A-Z0-9-]{6,32}$/;
const BOOTH_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_RELEASE_BYTES = 80 * 1024 * 1024; // 80 MB hard cap

function generateInstallCode() {
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `PB-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function buildUniqueBoothId(db, boothName) {
  const slug = String(boothName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
  const base = slug.length >= 2 ? slug : 'booth';
  if (BOOTH_ID_RE.test(base)) {
    const taken = db.prepare(`SELECT id FROM booths WHERE id = ?`).get(base);
    if (!taken) return base;
  }
  for (let i = 0; i < 10; i += 1) {
    const suffix = crypto.randomBytes(2).toString('hex');
    const candidate = `${base.slice(0, 42)}-${suffix}`;
    if (BOOTH_ID_RE.test(candidate) && !db.prepare(`SELECT id FROM booths WHERE id = ?`).get(candidate)) {
      return candidate;
    }
  }
  return `booth-${crypto.randomBytes(4).toString('hex')}`;
}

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
  {
    db,
    adminAuth,
    boothAuth,
    loginLimiter = null,
    alertEngine = null,
    releasesDir,
    publicBaseUrl,
    beamEnv = {},
  },
) {
  const resolvedDir = path.resolve(releasesDir || './data/releases');
  fs.mkdirSync(resolvedDir, { recursive: true });
  const rateLimitProvision = loginLimiter || ((_req, _res, next) => next());

  // --- 1. Public One-Line Windows scripts (zero secrets inside; pure ASCII, no BOM) ---
  function serveDomainPs1(res, relativeScriptPath, { installCode = '' } = {}) {
    const scriptPath = path.join(repoRoot, relativeScriptPath);
    if (!fs.existsSync(scriptPath)) {
      return res
        .status(404)
        .type('text/plain')
        .send(`# ${path.basename(relativeScriptPath)} not found on server\n`);
    }
    const raw = fs.readFileSync(scriptPath, 'utf8').replace(/^\uFEFF/, '');
    const safeOrigin = String(publicBaseUrl || 'https://photobooth.betweensunandmoon.coffee').replace(
      /\/+$/,
      '',
    );
    const safeCode = INSTALL_CODE_RE.test(installCode) ? installCode : '';
    const rendered = raw
      .replaceAll('__PUBLIC_BASE_URL__', safeOrigin)
      .replaceAll('__INSTALL_CODE__', safeCode);
    // Serve pure ASCII WITHOUT UTF-8 BOM: Windows PowerShell 5.1 `irm ... | iex` feeds the raw
    // response string into Invoke-Expression, which fails on a leading BOM (\uFEFF / ï»¿).
    // Only `-File` scripts containing Thai UTF-8 text (e.g. scripts/windows-bootstrap.ps1) keep BOM.
    const payload = Buffer.from(rendered, 'utf8');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(payload);
  }

  app.get('/install.ps1', (req, res) => {
    const rawCode = typeof req.query?.code === 'string' ? req.query.code.trim().toUpperCase() : '';
    return serveDomainPs1(res, 'scripts/install-from-domain.ps1', { installCode: rawCode });
  });

  // Update-only (existing booth): irm https://.../update.ps1 | iex
  app.get('/update.ps1', (_req, res) => serveDomainPs1(res, 'scripts/update-from-domain.ps1'));

  // SSH-only install/repair (existing booth): irm https://.../ssh.ps1 | iex
  app.get('/ssh.ps1', (_req, res) => serveDomainPs1(res, 'scripts/ssh-from-domain.ps1'));

  // --- 1b. First-Time Booth Auto-Provisioning (Install Code + Booth Name -> BOOTH_ID + BOOTH_TOKEN) ---
  app.post('/api/public/booths/provision', rateLimitProvision, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const code = typeof body.code === 'string' ? body.code.trim().toUpperCase() : '';
    const boothName = typeof body.boothName === 'string' ? body.boothName.trim() : '';
    const location = typeof body.location === 'string' ? body.location.trim().slice(0, 120) : '';

    if (!INSTALL_CODE_RE.test(code)) {
      return res.status(400).json({ error: 'invalid_install_code' });
    }
    if (!boothName || boothName.length > 100) {
      return res.status(400).json({ error: 'invalid_booth_name' });
    }

    const createdAt = nowIso();
    const deviceToken = crypto.randomBytes(32).toString('base64url');
    const initialConfig = {
      branding: {
        brandName: boothName.slice(0, 80),
      },
      catalog: {
        includeCentralFrames: true,
      },
    };

    const provisionTx = db.transaction(() => {
      const codeRow = db.prepare(`SELECT * FROM activation_codes WHERE code = ?`).get(code);
      if (!codeRow || !codeRow.enabled) {
        throw Object.assign(new Error('invalid_install_code'), { status: 400 });
      }
      if (codeRow.expires_at && codeRow.expires_at < createdAt) {
        throw Object.assign(new Error('install_code_expired'), { status: 400 });
      }
      if (codeRow.used_booths >= codeRow.max_booths) {
        throw Object.assign(new Error('install_code_exhausted'), { status: 409 });
      }

      const claim = db
        .prepare(
          `UPDATE activation_codes
           SET used_booths = used_booths + 1
           WHERE id = ? AND enabled = 1 AND used_booths < max_booths`,
        )
        .run(codeRow.id);
      if (claim.changes === 0) {
        throw Object.assign(new Error('install_code_exhausted'), { status: 409 });
      }

      const boothId = buildUniqueBoothId(db, boothName);
      const ownerId = codeRow.owner_id || null;
      db.prepare(
        `INSERT INTO booths (id, name, location, token_hash, owner_id, config_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        boothId,
        boothName,
        location,
        sha256(deviceToken),
        ownerId,
        JSON.stringify(initialConfig),
        createdAt,
      );

      return { boothId, ownerId };
    });

    try {
      const result = provisionTx();
      return res.status(201).json({
        ok: true,
        boothId: result.boothId,
        boothName,
        boothToken: deviceToken,
        ownerId: result.ownerId,
      });
    } catch (err) {
      if (err && typeof err.status === 'number') {
        return res.status(err.status).json({ error: err.message });
      }
      throw err;
    }
  });

  // --- 2. Admin / Owner Release Management ---
  const adminRel = express.Router();

  // Generate one-click Windows install command with embedded install code (Super Admin or Owner)
  adminRel.post('/install-codes', adminAuth.requireAuth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const isOwner = req.actor.role === 'owner';
    const maxLimit = isOwner ? 10 : 100;
    const maxBooths = body.maxBooths !== undefined ? Number(body.maxBooths) : 1;
    if (!Number.isInteger(maxBooths) || maxBooths < 1 || maxBooths > maxLimit) {
      return res.status(400).json({ error: 'invalid_max_booths' });
    }

    const expiresInHours =
      body.expiresInHours === null || body.expiresInHours === ''
        ? null
        : body.expiresInHours !== undefined
          ? Number(body.expiresInHours)
          : 168;
    if (
      expiresInHours !== null &&
      (!Number.isFinite(expiresInHours) || expiresInHours < 1 || expiresInHours > 24 * 365)
    ) {
      return res.status(400).json({ error: 'invalid_expires_in_hours' });
    }

    const ownerId = isOwner
      ? req.actor.ownerId
      : typeof body.ownerId === 'string' && body.ownerId.trim()
        ? body.ownerId.trim()
        : null;
    if (!isOwner && ownerId) {
      const ownerRow = db.prepare(`SELECT id FROM owners WHERE id = ?`).get(ownerId);
      if (!ownerRow) return res.status(400).json({ error: 'unknown_owner' });
    }

    const note =
      typeof body.note === 'string' && body.note.trim()
        ? body.note.trim().slice(0, 200)
        : 'One-line Windows installer';
    const id = crypto.randomUUID();
    const code = generateInstallCode();
    const createdAt = nowIso();
    const expiresAt =
      expiresInHours !== null ? new Date(Date.now() + expiresInHours * 3_600_000).toISOString() : null;

    db.prepare(
      `INSERT INTO activation_codes (id, code, note, max_booths, used_booths, owner_id, expires_at, enabled, created_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, 1, ?)`,
    ).run(id, code, note, maxBooths, ownerId, expiresAt, createdAt);

    const safeOrigin = String(publicBaseUrl || 'https://photobooth.betweensunandmoon.coffee').replace(
      /\/+$/,
      '',
    );
    return res.status(201).json({
      id,
      code,
      note,
      maxBooths,
      usedBooths: 0,
      ownerId,
      expiresAt,
      createdAt,
      installCommand: `irm "${safeOrigin}/install.ps1?code=${code}" | iex`,
    });
  });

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

  // --- Global PromptPay provider (Stripe | Beam) + Beam API credentials (Super Admin) ---
  adminRel.get('/payment-provider', adminAuth.requireSuperAdmin, (_req, res) => {
    const resolved = resolvePaymentProviderConfig(getStoredPaymentProviderConfig(db), beamEnv);
    return res.json(toPublicPaymentProviderConfig(resolved));
  });

  adminRel.put('/payment-provider', adminAuth.requireSuperAdmin, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.provider !== undefined && body.provider !== 'stripe' && body.provider !== 'beam') {
      return res.status(400).json({ error: 'invalid_provider' });
    }
    if (body.provider === 'beam') {
      const preview = resolvePaymentProviderConfig(
        {
          ...getStoredPaymentProviderConfig(db),
          provider: 'beam',
          beamMerchantId:
            typeof body.beamMerchantId === 'string'
              ? body.beamMerchantId
              : getStoredPaymentProviderConfig(db).beamMerchantId,
          beamApiKey:
            typeof body.beamApiKey === 'string' && body.beamApiKey.trim()
              ? body.beamApiKey
              : getStoredPaymentProviderConfig(db).beamApiKey,
          beamWebhookSecret:
            typeof body.beamWebhookSecret === 'string' && body.beamWebhookSecret.trim()
              ? body.beamWebhookSecret
              : getStoredPaymentProviderConfig(db).beamWebhookSecret,
        },
        beamEnv,
      );
      if (!preview.beamReady) {
        return res.status(400).json({
          error: 'beam_credentials_required',
          message: 'ต้องมี Beam Merchant ID และ API Key ก่อนสลับไปใช้ Beam',
        });
      }
      if (!preview.webhookReady) {
        return res.status(400).json({
          error: 'beam_webhook_secret_required',
          message: 'ต้องมี Beam Webhook HMAC key (จาก Lighthouse) ก่อนสลับไปใช้ Beam',
        });
      }
    }

    const stored = savePaymentProviderConfig(
      db,
      {
        provider: body.provider,
        beamMerchantId: body.beamMerchantId,
        beamApiKey: body.beamApiKey,
        beamWebhookSecret: body.beamWebhookSecret,
        beamApiBaseUrl:
          body.beamApiBaseUrl !== undefined ? normalizeBeamApiBaseUrl(body.beamApiBaseUrl) : undefined,
        clearBeamApiKey: Boolean(body.clearBeamApiKey),
        clearBeamWebhookSecret: Boolean(body.clearBeamWebhookSecret),
      },
      req.actor.label || 'superadmin',
    );

    try {
      writeAdminAudit(db, {
        actor: req.actor,
        action: 'payment_provider.update',
        resourceType: 'payment_provider',
        resourceId: 'global',
        details: {
          provider: stored.provider,
          beamMerchantId: stored.beamMerchantId || null,
          beamApiBaseUrl: stored.beamApiBaseUrl,
          apiKeyUpdated: Boolean(body.beamApiKey && String(body.beamApiKey).trim()),
          webhookSecretUpdated: Boolean(body.beamWebhookSecret && String(body.beamWebhookSecret).trim()),
        },
      });
    } catch {
      // audit must not block config save
    }

    const resolved = resolvePaymentProviderConfig(stored, beamEnv);
    return res.json(toPublicPaymentProviderConfig(resolved));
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

  // Fresh windows-bootstrap.ps1 for OTA chicken-egg: old booths download new updater before stopping Bridge.
  boothRel.get('/releases/updater-script', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const scriptPath = path.join(repoRoot, 'scripts', 'windows-bootstrap.ps1');
    if (!fs.existsSync(scriptPath)) {
      return res.status(404).type('text/plain').send('# windows-bootstrap.ps1 not found on server\n');
    }
    const raw = fs.readFileSync(scriptPath);
    // Keep UTF-8 BOM if present — this script is executed with powershell -File (Thai comments OK).
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="windows-bootstrap.ps1"');
    return res.send(raw);
  });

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
