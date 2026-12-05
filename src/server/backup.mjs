import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BACKUP_FILE_RE = /^photobooth-\d{8}-\d{6}-[a-f0-9]{4}\.sqlite$/;

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

export function getDirectorySize(dirPath) {
  const resolved = path.resolve(dirPath);
  if (!fs.existsSync(resolved)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
    const full = path.join(resolved, entry.name);
    try {
      if (entry.isFile()) {
        files += 1;
        bytes += fs.statSync(full).size;
      }
    } catch {
      // ignore transient files
    }
  }
  return { files, bytes };
}

export function getDatabaseDiskStats(databasePath) {
  if (!databasePath || databasePath === ':memory:') {
    return { mainBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0 };
  }
  const readSize = (p) => {
    try {
      return fs.statSync(p).size;
    } catch {
      return 0;
    }
  };
  const mainBytes = readSize(databasePath);
  const walBytes = readSize(`${databasePath}-wal`);
  const shmBytes = readSize(`${databasePath}-shm`);
  return { mainBytes, walBytes, shmBytes, totalBytes: mainBytes + walBytes + shmBytes };
}

export function getFilesystemStats(targetDir) {
  try {
    const st = fs.statfsSync(path.resolve(targetDir));
    const blockSize = Number(st.bsize || 4096);
    const totalBytes = Number(st.blocks) * blockSize;
    const freeBytes = Number(st.bavail ?? st.bfree) * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
    return { totalBytes, usedBytes, freeBytes, usedPercent };
  } catch {
    return null;
  }
}

export function createBackupManager({ db, backupsDir, retentionCount = 14 }) {
  const resolvedDir = path.resolve(backupsDir || './data/backups');
  fs.mkdirSync(resolvedDir, { recursive: true });
  let backupInFlight = false;

  function resolveSafeBackupPath(fileName) {
    const base = path.basename(String(fileName || ''));
    if (!BACKUP_FILE_RE.test(base)) return null;
    const full = path.resolve(resolvedDir, base);
    if (!full.startsWith(resolvedDir + path.sep)) return null;
    return full;
  }

  function listBackups() {
    if (!fs.existsSync(resolvedDir)) return [];
    const items = [];
    for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
      if (!entry.isFile() || !BACKUP_FILE_RE.test(entry.name)) continue;
      const full = path.join(resolvedDir, entry.name);
      try {
        const st = fs.statSync(full);
        items.push({
          fileName: entry.name,
          sizeBytes: st.size,
          createdAt: st.mtime.toISOString(),
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // ignore transient file
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items.map(({ fileName, sizeBytes, createdAt }) => ({ fileName, sizeBytes, createdAt }));
  }

  function pruneOldBackups(keepCount = retentionCount) {
    const keep = Math.max(1, Number(keepCount) || 14);
    const all = listBackups();
    const removed = [];
    for (const old of all.slice(keep)) {
      const full = resolveSafeBackupPath(old.fileName);
      if (full) {
        try {
          fs.unlinkSync(full);
          removed.push(old.fileName);
        } catch {
          // ignore
        }
      }
    }
    return removed;
  }

  async function createBackup() {
    if (backupInFlight) {
      throw Object.assign(new Error('backup_already_in_progress'), { status: 409 });
    }
    backupInFlight = true;
    const stamp = formatBackupStamp(new Date());
    const suffix = crypto.randomBytes(2).toString('hex');
    const fileName = `photobooth-${stamp}-${suffix}.sqlite`;
    const finalPath = resolveSafeBackupPath(fileName);
    const tempPath = `${finalPath}.tmp`;

    try {
      await db.backup(tempPath);
      fs.renameSync(tempPath, finalPath);
      const st = fs.statSync(finalPath);
      const pruned = pruneOldBackups(retentionCount);
      return {
        fileName,
        sizeBytes: st.size,
        createdAt: st.mtime.toISOString(),
        pruned,
      };
    } catch (err) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup error
      }
      throw err;
    } finally {
      backupInFlight = false;
    }
  }

  async function ensureScheduledBackup(intervalHours = 24) {
    if (!Number.isFinite(intervalHours) || intervalHours <= 0) return null;
    if (db.name === ':memory:') return null;
    const existing = listBackups();
    if (existing.length > 0) {
      const latestMs = new Date(existing[0].createdAt).getTime();
      if (Date.now() - latestMs < intervalHours * 60 * 60 * 1000) {
        return null;
      }
    }
    return createBackup();
  }

  function deleteBackup(fileName) {
    const full = resolveSafeBackupPath(fileName);
    if (!full || !fs.existsSync(full)) return false;
    fs.unlinkSync(full);
    return true;
  }

  return {
    backupsDir: resolvedDir,
    retentionCount,
    listBackups,
    createBackup,
    ensureScheduledBackup,
    resolveSafeBackupPath,
    deleteBackup,
  };
}
