import crypto from 'node:crypto';
import { nowIso } from './db.mjs';

export const ADMIN_COOKIE_NAME = 'pb_admin_session';

export function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(String(value ?? ''))
    .digest('hex');
}

export function safeEqualHashed(a, b) {
  const left = Buffer.from(sha256(a), 'hex');
  const right = Buffer.from(sha256(b), 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function safeEqualHex(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string' || hexA.length !== hexB.length) {
    return false;
  }
  const left = Buffer.from(hexA, 'utf8');
  const right = Buffer.from(hexB, 'utf8');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function parseBearerToken(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  return match ? match[1] : null;
}

export function parseCookies(cookieHeader) {
  const cookies = {};
  if (typeof cookieHeader !== 'string' || !cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

export function createAdminSessionManager({
  adminToken,
  sessionTtlMs = 12 * 60 * 60 * 1000,
  secureCookie = true,
}) {
  const signingKey = crypto.createHash('sha256').update(`pb-admin-cookie-v1:${adminToken}`).digest();

  function signSession(expMs = Date.now() + sessionTtlMs) {
    const nonce = crypto.randomBytes(12).toString('base64url');
    const payload = `${expMs}.${nonce}`;
    const sig = crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifySession(token) {
    if (typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const [expStr, nonce, sig] = parts;
    const expMs = Number(expStr);
    if (!Number.isFinite(expMs) || expMs < Date.now() || !nonce || !sig) return false;
    const payload = `${expStr}.${nonce}`;
    const expected = crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');
    return safeEqualHex(sig, expected);
  }

  function setSessionCookie(res) {
    const token = signSession();
    const maxAgeSec = Math.floor(sessionTtlMs / 1000);
    const parts = [
      `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}`,
      'HttpOnly',
      'SameSite=Strict',
      'Path=/',
      `Max-Age=${maxAgeSec}`,
    ];
    if (secureCookie) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(res) {
    const parts = [`${ADMIN_COOKIE_NAME}=`, 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=0'];
    if (secureCookie) parts.push('Secure');
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function verifyAdminToken(candidate) {
    return typeof candidate === 'string' && candidate.length > 0 && safeEqualHashed(candidate, adminToken);
  }

  function requireAdmin(req, res, next) {
    const bearer = parseBearerToken(req.get('authorization'));
    if (bearer && verifyAdminToken(bearer)) {
      return next();
    }
    const cookies = parseCookies(req.get('cookie'));
    if (verifySession(cookies[ADMIN_COOKIE_NAME])) {
      return next();
    }
    return res.status(401).json({ error: 'unauthorized' });
  }

  return {
    verifyAdminToken,
    verifySession,
    setSessionCookie,
    clearSessionCookie,
    requireAdmin,
  };
}

export function createBoothAuth(db, { lastSeenThrottleMs = 20_000 } = {}) {
  const selectBooth = db.prepare(`SELECT * FROM booths WHERE id = ? AND enabled = 1`);
  const updateLastSeen = db.prepare(`UPDATE booths SET last_seen_at = ? WHERE id = ?`);
  const lastSeenCache = new Map();

  function requireBooth(req, res, next) {
    const boothId = req.params.boothId;
    const token = parseBearerToken(req.get('authorization'));
    if (!boothId || !token) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const booth = selectBooth.get(boothId);
    if (!booth || !safeEqualHex(sha256(token), booth.token_hash)) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.booth = booth;
    const nowMs = Date.now();
    const prevMs = lastSeenCache.get(booth.id) || 0;
    if (nowMs - prevMs >= lastSeenThrottleMs) {
      lastSeenCache.set(booth.id, nowMs);
      updateLastSeen.run(nowIso(), booth.id);
    }
    return next();
  }

  function touchLastSeen(boothId, statusJson = null) {
    lastSeenCache.set(boothId, Date.now());
    if (statusJson !== null) {
      db.prepare(`UPDATE booths SET last_seen_at = ?, status_json = ? WHERE id = ?`).run(
        nowIso(),
        JSON.stringify(statusJson),
        boothId,
      );
    } else {
      updateLastSeen.run(nowIso(), boothId);
    }
  }

  return { requireBooth, touchLastSeen };
}

export function getClientIp(req, { trustCloudflare = false } = {}) {
  if (trustCloudflare) {
    const cfIp = req.get('cf-connecting-ip');
    if (cfIp && typeof cfIp === 'string') return cfIp.trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

export function createRateLimiter({ windowMs = 60_000, max = 60, keyFn, enabled = true } = {}) {
  const hits = new Map();
  const timer = setInterval(
    () => {
      const cutoff = Date.now() - windowMs;
      for (const [key, entry] of hits.entries()) {
        if (entry.resetAt <= cutoff) hits.delete(key);
      }
    },
    Math.max(windowMs, 30_000),
  );
  timer.unref();

  function middleware(req, res, next) {
    if (!enabled) return next();
    const key = keyFn ? keyFn(req) : req.ip || 'global';
    const nowMs = Date.now();
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= nowMs) {
      entry = { count: 0, resetAt: nowMs + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      return res.status(429).json({ error: 'rate_limit_exceeded', retryAfter });
    }
    return next();
  }

  middleware.close = () => clearInterval(timer);
  return middleware;
}
