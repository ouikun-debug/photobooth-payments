import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ALLOWED_SUBDIRS = new Set(['branding', 'frames', 'sessions', 'snapshots']);

const MIME_TO_EXT = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
]);

const EXT_TO_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);

function detectImageExt(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  // GIF: GIF87a / GIF89a
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'gif';
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export function parseDataUrl(dataUrl, maxBytes = 10 * 1024 * 1024) {
  if (typeof dataUrl !== 'string') {
    throw Object.assign(new Error('invalid_image_data'), { status: 400 });
  }
  const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl.trim());
  if (!match) {
    throw Object.assign(new Error('unsupported_image_format'), { status: 400 });
  }
  const mime = match[1].toLowerCase();
  const declaredExt = MIME_TO_EXT.get(mime);
  const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buffer.length === 0 || buffer.length > maxBytes) {
    throw Object.assign(new Error('image_size_invalid'), { status: 400 });
  }
  const detectedExt = detectImageExt(buffer);
  if (!detectedExt) {
    throw Object.assign(new Error('invalid_image_signature'), { status: 400 });
  }
  return { buffer, ext: detectedExt || declaredExt, mime };
}

export function createMediaStore(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });

  function resolveSafePath(relativeKey) {
    if (typeof relativeKey !== 'string' || !relativeKey || relativeKey.includes('\0')) {
      return null;
    }
    const normalized = path.posix.normalize(relativeKey.replace(/\\/g, '/')).replace(/^\/+/, '');
    if (normalized.startsWith('..') || normalized.includes('/..')) return null;
    const full = path.resolve(resolvedRoot, normalized);
    if (!full.startsWith(resolvedRoot + path.sep)) return null;
    return full;
  }

  function saveImage(subDir, dataUrl, { prefix = '', maxBytes = 10 * 1024 * 1024 } = {}) {
    if (!ALLOWED_SUBDIRS.has(subDir)) {
      throw Object.assign(new Error('invalid_media_directory'), { status: 400 });
    }
    const { buffer, ext } = parseDataUrl(dataUrl, maxBytes);
    const safePrefix = prefix ? `${prefix.replace(/[^a-zA-Z0-9_-]/g, '')}-` : '';
    const fileName = `${safePrefix}${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const relativeKey = `${subDir}/${fileName}`;
    const fullPath = resolveSafePath(relativeKey);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, buffer);
    return { key: relativeKey, size: buffer.length, ext };
  }

  function saveBuffer(subDir, fileName, buffer) {
    if (!ALLOWED_SUBDIRS.has(subDir)) {
      throw Object.assign(new Error('invalid_media_directory'), { status: 400 });
    }
    const safeName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '');
    const relativeKey = `${subDir}/${safeName}`;
    const fullPath = resolveSafePath(relativeKey);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, buffer);
    return { key: relativeKey, size: buffer.length };
  }

  function deleteFile(relativeKey) {
    const fullPath = resolveSafePath(relativeKey);
    if (!fullPath) return false;
    try {
      fs.unlinkSync(fullPath);
      return true;
    } catch {
      return false;
    }
  }

  function getContentType(relativeKey) {
    const ext = path.extname(relativeKey || '').toLowerCase();
    return EXT_TO_MIME.get(ext) || 'application/octet-stream';
  }

  function getFileSize(relativeKey) {
    const fullPath = resolveSafePath(relativeKey);
    if (!fullPath) return 0;
    try {
      return fs.statSync(fullPath).size;
    } catch {
      return 0;
    }
  }

  function listSubdirFiles(subDir) {
    if (!ALLOWED_SUBDIRS.has(subDir)) return [];
    const dir = path.join(resolvedRoot, subDir);
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      try {
        const st = fs.statSync(fullPath);
        out.push({
          key: `${subDir}/${entry.name}`,
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // ignore transient file disappears
      }
    }
    return out;
  }

  function getStats() {
    const stats = {};
    let totalBytes = 0;
    let totalFiles = 0;
    for (const sub of ALLOWED_SUBDIRS) {
      const files = listSubdirFiles(sub);
      const bytes = files.reduce((sum, f) => sum + f.size, 0);
      stats[sub] = { files: files.length, bytes };
      totalBytes += bytes;
      totalFiles += files.length;
    }
    return {
      sessions: stats.sessions,
      branding: stats.branding,
      frames: stats.frames,
      totalFiles,
      totalBytes,
    };
  }

  return {
    rootDir: resolvedRoot,
    resolveSafePath,
    saveImage,
    saveBuffer,
    deleteFile,
    getFileSize,
    listSubdirFiles,
    getStats,
    getContentType,
  };
}
