import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { mergeBoothConfig } from '../defaults.mjs';
import { getGlobalBoothConfig, nowIso } from '../db.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

function sanitizeCommit(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return /^[a-zA-Z0-9._-]{4,40}$/.test(trimmed) ? trimmed : null;
}

export function resolveServerBuildInfo({ rootDir = repoRoot, env = process.env } = {}) {
  let version = '1.0.0';
  let fileCommit = null;
  for (const candidate of [path.join(rootDir, 'version.json'), path.join(rootDir, 'package.json')]) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        if (parsed.version) version = String(parsed.version);
        if (!fileCommit) fileCommit = sanitizeCommit(parsed.commit);
        break;
      }
    } catch {
      // ignore malformed json
    }
  }

  let dotCommit = null;
  try {
    const commitFile = path.join(rootDir, '.build-commit');
    if (fs.existsSync(commitFile)) {
      dotCommit = sanitizeCommit(fs.readFileSync(commitFile, 'utf8'));
    }
  } catch {
    // ignore unreadable .build-commit
  }

  const envCommit = sanitizeCommit(env?.BUILD_COMMIT) || sanitizeCommit(env?.GIT_COMMIT);
  return {
    version,
    commit: envCommit || dotCommit || fileCommit || null,
  };
}

const serverBuildInfo = resolveServerBuildInfo();

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseJsonSafe(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function escapeHtml(str) {
  return String(str ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  );
}

function safeColor(hex, fallback) {
  return typeof hex === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(hex) ? hex : fallback;
}

function renderDownloadHtml({ session, branding, downloadCfg, photos, emailConfigured }) {
  const brandName = escapeHtml(branding.brandName || 'Photo Booth Studio');
  const bg = safeColor(branding.backgroundColor, '#0f172a');
  const primary = safeColor(branding.primaryColor, '#0ea5e9');
  const textColor = safeColor(branding.textColor, '#f8fafc');
  const footerText = escapeHtml(downloadCfg.footerText || 'ขอบคุณที่ใช้บริการ');
  const logoHtml = branding.logoUrl
    ? `<img src="${escapeHtml(branding.logoUrl)}" alt="${brandName}" class="logo" />`
    : '';
  const token = encodeURIComponent(session.download_token);
  const compositeUrl = `/api/public/download/${token}/file/composite`;
  const gifUrl = session.gif_path ? `/api/public/download/${token}/file/gif` : '';

  const individualHtml = photos
    .map(
      (_p, idx) => `
      <div class="shot-card">
        <img src="/api/public/download/${token}/file/photo-${idx}" alt="Photo ${idx + 1}" loading="lazy" />
        <a class="btn secondary" href="/api/public/download/${token}/file/photo-${idx}?download=1" download="photo-${idx + 1}.jpg">ดาวน์โหลดรูปที่ ${idx + 1}</a>
      </div>`,
    )
    .join('');

  return `<!doctype html>
<html lang="th">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'><rect width='32' height='32' rx='8' fill='%230ea5e9'/><circle cx='16' cy='16' r='6' fill='white'/></svg>" />
  <title>${brandName} — ดาวน์โหลดรูปถ่าย</title>
  <style>
    :root { --bg: ${bg}; --primary: ${primary}; --text: ${textColor}; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; background: var(--bg); color: var(--text); font-family: Inter, "Noto Sans Thai", system-ui, sans-serif; padding: 24px 16px 48px; }
    .wrap { max-width: 680px; margin: 0 auto; text-align: center; }
    .logo { max-height: 56px; margin-bottom: 12px; object-fit: contain; }
    h1 { margin: 4px 0 6px; font-size: 24px; }
    .sub { opacity: .78; font-size: 14px; margin: 0 0 24px; }
    .card { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.14); border-radius: 18px; padding: 18px; margin-bottom: 18px; }
    .hero-img { width: 100%; max-height: 70vh; object-fit: contain; border-radius: 12px; background: #000; display: block; margin: 0 auto 14px; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; }
    .btn { display: inline-flex; align-items: center; justify-content: center; padding: 12px 20px; border-radius: 12px; background: var(--primary); color: #fff; text-decoration: none; font-weight: 600; font-size: 15px; border: 0; cursor: pointer; }
    .btn.secondary { background: rgba(255,255,255,0.14); color: var(--text); font-size: 13px; padding: 9px 14px; }
    .shots { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-top: 12px; }
    .shot-card { background: rgba(0,0,0,0.22); border-radius: 12px; padding: 10px; display: grid; gap: 8px; }
    .shot-card img { width: 100%; aspect-ratio: 4/3; object-fit: cover; border-radius: 8px; }
    .email-row { display: flex; gap: 8px; max-width: 420px; margin: 10px auto 0; }
    .email-row input { flex: 1; min-width: 0; padding: 11px 12px; border-radius: 10px; border: 1px solid rgba(255,255,255,0.22); background: rgba(0,0,0,0.25); color: var(--text); font-size: 15px; }
    .msg { font-size: 13px; margin-top: 8px; min-height: 18px; opacity: .9; }
    footer { margin-top: 28px; opacity: .7; font-size: 13px; }
  </style>
</head>
<body>
  <main class="wrap">
    ${logoHtml}
    <h1>${brandName}</h1>
    <p class="sub">รูปถ่ายของคุณพร้อมดาวน์โหลดแล้ว</p>

    <section class="card">
      <img class="hero-img" src="${compositeUrl}" alt="Framed Photo" />
      <div class="actions">
        <a class="btn" href="${compositeUrl}?download=1" download="photobooth-framed.png">ดาวน์โหลดรูปกรอบ</a>
        ${gifUrl ? `<a class="btn secondary" href="${gifUrl}?download=1" download="photobooth-live.gif">ดาวน์โหลด GIF</a>` : ''}
      </div>
    </section>

    ${gifUrl ? `<section class="card"><h2 style="margin:0 0 12px;font-size:17px;">Live / GIF</h2><img class="hero-img" src="${gifUrl}" alt="Animated GIF" /></section>` : ''}

    ${photos.length ? `<section class="card"><h2 style="margin:0 0 8px;font-size:17px;">รูปเดี่ยว (${photos.length} รูป)</h2><div class="shots">${individualHtml}</div></section>` : ''}

    ${
      emailConfigured && downloadCfg.emailEnabled
        ? `<section class="card">
            <h2 style="margin:0 0 6px;font-size:17px;">ส่งลิงก์เข้าอีเมล</h2>
            <form id="emailForm" class="email-row">
              <input id="emailInput" type="email" required placeholder="your@email.com" />
              <button type="submit" class="btn">ส่ง</button>
            </form>
            <div id="emailMsg" class="msg"></div>
          </section>`
        : ''
    }

    <footer>${footerText}</footer>
  </main>
  <script>
    const form = document.getElementById('emailForm');
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const msg = document.getElementById('emailMsg');
        const email = document.getElementById('emailInput').value.trim();
        msg.textContent = 'กำลังส่ง...';
        try {
          const r = await fetch('/api/public/download/${token}/email', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email }),
          });
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.error || 'ส่งไม่สำเร็จ');
          msg.textContent = 'ส่งลิงก์ไปยังอีเมลเรียบร้อยแล้ว';
        } catch (err) {
          msg.textContent = 'ส่งไม่สำเร็จ: ' + err.message;
        }
      });
    }
  </script>
</body>
</html>`;
}

export function createPublicRouter({ db, mediaStore, mailer, publicLimiter, publicBaseUrl, buildInfo }) {
  const router = express.Router();
  const effectiveBuildInfo = buildInfo || serverBuildInfo;

  // --- Healthcheck (probes SQLite) ---
  router.get('/health', (_req, res) => {
    try {
      db.prepare('SELECT 1 AS ok').get();
      return res.json({
        ok: true,
        db: 'ok',
        version: effectiveBuildInfo.version,
        commit: effectiveBuildInfo.commit,
        at: nowIso(),
      });
    } catch {
      return res.status(503).json({ ok: false, db: 'unavailable', at: nowIso() });
    }
  });

  // --- Public Branding & Frame Assets ---
  router.get('/assets/:subDir/:fileName', (req, res) => {
    const { subDir, fileName } = req.params;
    if (!['branding', 'frames'].includes(subDir)) {
      return res.status(404).json({ error: 'not_found' });
    }
    const key = `${subDir}/${path.basename(fileName)}`;
    const fullPath = mediaStore.resolveSafePath(key);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'not_found' });
    }
    res.setHeader('Content-Type', mediaStore.getContentType(key));
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.sendFile(fullPath);
  });

  function loadSessionBundle(downloadToken) {
    const session = db
      .prepare(
        `SELECT s.*, b.name AS booth_name, b.config_json AS booth_config_json
         FROM sessions s
         JOIN booths b ON b.id = s.booth_id
         WHERE s.download_token = ?`,
      )
      .get(downloadToken);
    if (!session) return null;
    if (session.expires_at <= nowIso() || !session.composite_path) {
      return { expired: true, session };
    }
    const effective = mergeBoothConfig(
      getGlobalBoothConfig(db),
      parseJsonSafe(session.booth_config_json, {}),
    );
    const photos = parseJsonSafe(session.photos_json, []);
    return { expired: false, session, effective, photos };
  }

  // --- Branded Guest Download Page ---
  router.get('/d/:downloadToken', publicLimiter, (req, res) => {
    const bundle = loadSessionBundle(req.params.downloadToken);
    if (!bundle) {
      return res.status(404).type('html').send('<h1>ไม่พบหน้าดาวน์โหลดนี้</h1>');
    }
    if (bundle.expired) {
      return res.status(410).type('html').send('<h1>ลิงก์ดาวน์โหลดนี้หมดอายุแล้ว</h1>');
    }
    db.prepare(`UPDATE sessions SET portal_views = portal_views + 1 WHERE id = ?`).run(bundle.session.id);
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
    );
    return res.type('html').send(
      renderDownloadHtml({
        session: bundle.session,
        branding: bundle.effective.branding,
        downloadCfg: bundle.effective.download,
        photos: bundle.photos,
        emailConfigured: mailer.isConfigured,
      }),
    );
  });

  // --- Public Download Metadata JSON ---
  router.get('/api/public/download/:downloadToken', publicLimiter, (req, res) => {
    const bundle = loadSessionBundle(req.params.downloadToken);
    if (!bundle) return res.status(404).json({ error: 'not_found' });
    if (bundle.expired) return res.status(410).json({ error: 'download_expired' });
    const token = encodeURIComponent(bundle.session.download_token);
    return res.json({
      brandName: bundle.effective.branding.brandName,
      branding: bundle.effective.branding,
      footerText: bundle.effective.download.footerText,
      compositeUrl: `/api/public/download/${token}/file/composite`,
      gifUrl: bundle.session.gif_path ? `/api/public/download/${token}/file/gif` : null,
      photoUrls: bundle.photos.map((_, idx) => `/api/public/download/${token}/file/photo-${idx}`),
      expiresAt: bundle.session.expires_at,
    });
  });

  // --- Public Download Media File ---
  router.get('/api/public/download/:downloadToken/file/:kind', publicLimiter, (req, res) => {
    const bundle = loadSessionBundle(req.params.downloadToken);
    if (!bundle) return res.status(404).json({ error: 'not_found' });
    if (bundle.expired) return res.status(410).json({ error: 'download_expired' });

    const { kind } = req.params;
    let relativeKey = null;
    let downloadName = 'photo.png';

    if (kind === 'composite') {
      relativeKey = bundle.session.composite_path;
      downloadName = 'photobooth-framed.png';
    } else if (kind === 'gif' && bundle.session.gif_path) {
      relativeKey = bundle.session.gif_path;
      downloadName = 'photobooth-live.gif';
    } else if (/^photo-(\d+)$/.test(kind)) {
      const idx = Number(kind.slice(6));
      if (idx >= 0 && idx < bundle.photos.length) {
        relativeKey = bundle.photos[idx];
        downloadName = `photobooth-shot-${idx + 1}.jpg`;
      }
    }

    if (!relativeKey) return res.status(404).json({ error: 'file_not_found' });
    const fullPath = mediaStore.resolveSafePath(relativeKey);
    if (!fullPath || !fs.existsSync(fullPath)) {
      return res.status(404).json({ error: 'file_not_found' });
    }

    res.setHeader('Content-Type', mediaStore.getContentType(relativeKey));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (req.query.download === '1') {
      db.prepare(
        `UPDATE sessions SET download_count = download_count + 1, last_downloaded_at = ? WHERE id = ?`,
      ).run(nowIso(), bundle.session.id);
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    }
    return res.sendFile(fullPath);
  });

  // --- Public Resend Email ---
  router.post('/api/public/download/:downloadToken/email', publicLimiter, async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    const bundle = loadSessionBundle(req.params.downloadToken);
    if (!bundle) return res.status(404).json({ error: 'not_found' });
    if (bundle.expired) return res.status(410).json({ error: 'download_expired' });

    const downloadUrl = `${publicBaseUrl}/d/${bundle.session.download_token}`;
    try {
      await mailer.sendDownloadEmail({
        to: email,
        brandName: bundle.effective.branding.brandName,
        downloadUrl,
        primaryColor: bundle.effective.branding.primaryColor,
        footerText: bundle.effective.download.footerText,
      });
      db.prepare(
        `INSERT INTO email_deliveries (id, session_id, recipient_email, status, sent_at) VALUES (?, ?, ?, 'sent', ?)`,
      ).run(crypto.randomUUID(), bundle.session.id, email, nowIso());
      db.prepare(`UPDATE sessions SET email_sent_count = email_sent_count + 1 WHERE id = ?`).run(
        bundle.session.id,
      );
      return res.json({ ok: true });
    } catch (error) {
      db.prepare(
        `INSERT INTO email_deliveries (id, session_id, recipient_email, status, error, sent_at) VALUES (?, ?, ?, 'failed', ?, ?)`,
      ).run(crypto.randomUUID(), bundle.session.id, email, String(error.message).slice(0, 400), nowIso());
      return res.status(error.status || 502).json({
        error: error.status === 503 ? 'email_not_configured' : 'email_send_failed',
      });
    }
  });

  return router;
}
