import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { nowIso } from '../db.mjs';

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

export function mountReleaseRoutes(app, { db, adminAuth, boothAuth, releasesDir, publicBaseUrl }) {
  const resolvedDir = path.resolve(releasesDir || './data/releases');
  fs.mkdirSync(resolvedDir, { recursive: true });

  // --- 1. Public One-Line Windows Bootstrap Script (zero secrets inside) ---
  app.get('/install.ps1', (_req, res) => {
    const scriptPath = path.join(repoRoot, 'scripts/install-from-domain.ps1');
    if (!fs.existsSync(scriptPath)) {
      return res.status(404).type('text/plain').send('# install-from-domain.ps1 not found on server\n');
    }
    const raw = fs.readFileSync(scriptPath, 'utf8');
    const safeOrigin = String(publicBaseUrl || 'https://photobooth.betweensunandmoon.coffee').replace(
      /\/+$/,
      '',
    );
    const rendered = raw.replaceAll('__PUBLIC_BASE_URL__', safeOrigin);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(rendered);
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

    if (req.body?.clear) {
      db.prepare(`UPDATE booths SET target_release_id = NULL WHERE id = ?`).run(booth.id);
      return res.json({ ok: true, targetReleaseId: null });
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

    db.prepare(`UPDATE booths SET target_release_id = ? WHERE id = ?`).run(target.id, booth.id);
    return res.json({ ok: true, targetReleaseId: target.id, version: target.version });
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
      return res.json({ hasRelease: false, channel, release: null, forceUpdate: false });
    }

    const formatted = formatReleaseRow(target);
    return res.json({
      hasRelease: true,
      channel,
      forceUpdate,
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

  boothRel.post('/releases/ack', (req, res) => {
    const installedReleaseId = typeof req.body?.releaseId === 'string' ? req.body.releaseId : null;
    if (!installedReleaseId || req.booth.target_release_id === installedReleaseId) {
      db.prepare(`UPDATE booths SET target_release_id = NULL WHERE id = ?`).run(req.booth.id);
    }
    return res.json({ ok: true });
  });

  app.use('/api/booths/:boothId', boothRel);
}
