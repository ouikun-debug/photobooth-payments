import fs from 'node:fs';
import express from 'express';
import { getDatabaseDiskStats, getDirectorySize, getFilesystemStats } from '../backup.mjs';
import { purgeSessionsOlderThan, sweepOrphanMedia } from '../cleanup.mjs';

export function createStorageAdminRouter({
  db,
  adminAuth,
  mediaStore,
  backupManager,
  databasePath,
  releasesDir,
  maxMediaGb = 150,
  backupIntervalHours = 24,
}) {
  const router = express.Router();

  router.get('/storage', adminAuth.requireSuperAdmin, (_req, res) => {
    const media = mediaStore.getStats();
    const releases = getDirectorySize(releasesDir || './data/releases');
    const database = getDatabaseDiskStats(databasePath);
    const backups = backupManager ? backupManager.listBackups() : [];
    const backupsTotalBytes = backups.reduce((sum, b) => sum + b.sizeBytes, 0);
    const filesystem = getFilesystemStats(mediaStore.rootDir);

    const activeMediaSessions = db
      .prepare(
        `SELECT COUNT(*) AS count FROM sessions
         WHERE composite_path != '' OR gif_path != '' OR photos_json != '[]'`,
      )
      .get().count;

    return res.json({
      filesystem,
      media,
      activeMediaSessions,
      releases,
      database,
      backups: {
        count: backups.length,
        totalBytes: backupsTotalBytes,
        retentionCount: backupManager?.retentionCount || 14,
        items: backups,
      },
      policy: {
        maxMediaGb,
        maxMediaBytes: Math.round(maxMediaGb * 1024 * 1024 * 1024),
        backupIntervalHours,
      },
    });
  });

  router.post('/storage/purge', adminAuth.requireSuperAdmin, (req, res) => {
    const olderThanDays = req.body?.olderThanDays;
    const cleanOrphans = Boolean(req.body?.cleanOrphans);

    let sessionResult = { sessionsCleared: 0, filesDeleted: 0, bytesFreed: 0, cutoff: null };
    if (olderThanDays !== undefined && olderThanDays !== null && olderThanDays !== '') {
      const days = Number(olderThanDays);
      if (!Number.isInteger(days) || days < 0 || days > 3650) {
        return res.status(400).json({ error: 'invalid_older_than_days' });
      }
      sessionResult = purgeSessionsOlderThan(db, mediaStore, days);
    }

    let orphanResult = { orphansDeleted: 0, bytesFreed: 0 };
    if (cleanOrphans) {
      const minAgeMs =
        typeof req.body?.orphanMinAgeMs === 'number' && req.body.orphanMinAgeMs >= 0
          ? req.body.orphanMinAgeMs
          : 24 * 60 * 60 * 1000;
      orphanResult = sweepOrphanMedia(db, mediaStore, { minAgeMs });
    }

    return res.json({
      ok: true,
      sessionsCleared: sessionResult.sessionsCleared,
      filesDeleted: sessionResult.filesDeleted,
      orphansDeleted: orphanResult.orphansDeleted,
      bytesFreed: sessionResult.bytesFreed + orphanResult.bytesFreed,
    });
  });

  router.post('/backups', adminAuth.requireSuperAdmin, async (_req, res, next) => {
    if (!backupManager) {
      return res.status(503).json({ error: 'backups_not_configured' });
    }
    try {
      const backup = await backupManager.createBackup();
      return res.status(201).json({ ok: true, backup });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/backups/:fileName/download', adminAuth.requireSuperAdmin, (req, res) => {
    if (!backupManager) {
      return res.status(503).json({ error: 'backups_not_configured' });
    }
    const fullPath = backupManager.resolveSafeBackupPath(req.params.fileName);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'backup_not_found' });
    }
    res.setHeader('Content-Type', 'application/x-sqlite3');
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.fileName}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.sendFile(fullPath);
  });

  router.delete('/backups/:fileName', adminAuth.requireSuperAdmin, (req, res) => {
    if (!backupManager) {
      return res.status(503).json({ error: 'backups_not_configured' });
    }
    const deleted = backupManager.deleteBackup(req.params.fileName);
    if (!deleted) {
      return res.status(404).json({ error: 'backup_not_found' });
    }
    return res.json({ ok: true });
  });

  return router;
}
