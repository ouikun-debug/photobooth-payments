import crypto from 'node:crypto';
import { nowIso } from './db.mjs';
import { writeBoothStatus } from './booth-status.mjs';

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

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
    return safeEqualHex(derived, expectedHex);
  } catch {
    return false;
  }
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
  db = null,
  sessionTtlMs = 12 * 60 * 60 * 1000,
  secureCookie = true,
}) {
  const signingKey = crypto.createHash('sha256').update(`pb-admin-cookie-v1:${adminToken}`).digest();

  function signSession({ role = 'superadmin', ownerId = null, expMs = Date.now() + sessionTtlMs } = {}) {
    const payloadObj = {
      v: 2,
      role: role === 'owner' ? 'owner' : 'superadmin',
      ownerId: role === 'owner' ? String(ownerId || '') : null,
      exp: expMs,
      nonce: crypto.randomBytes(12).toString('base64url'),
    };
    const encoded = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', signingKey).update(encoded).digest('base64url');
    return `v2.${encoded}.${sig}`;
  }

  function decodeSession(token) {
    if (typeof token !== 'string' || !token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    if (parts[0] === 'v2') {
      const [, encoded, sig] = parts;
      if (!encoded || !sig) return null;
      const expected = crypto.createHmac('sha256', signingKey).update(encoded).digest('base64url');
      if (!safeEqualHex(sig, expected)) return null;
      try {
        const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
        if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Date.now()) return null;
        if (parsed.role === 'owner' && typeof parsed.ownerId === 'string' && parsed.ownerId) {
          return { role: 'owner', ownerId: parsed.ownerId };
        }
        if (parsed.role === 'superadmin') {
          return { role: 'superadmin', ownerId: null };
        }
        return null;
      } catch {
        return null;
      }
    }

    // Legacy v1 superadmin cookie format: expMs.nonce.sig
    const [expStr, nonce, sig] = parts;
    const expMs = Number(expStr);
    if (!Number.isFinite(expMs) || expMs < Date.now() || !nonce || !sig) return null;
    const payload = `${expStr}.${nonce}`;
    const expected = crypto.createHmac('sha256', signingKey).update(payload).digest('base64url');
    if (!safeEqualHex(sig, expected)) return null;
    return { role: 'superadmin', ownerId: null };
  }

  function verifySession(token) {
    return Boolean(decodeSession(token));
  }

  function setSessionCookie(res, sessionOpts = { role: 'superadmin', ownerId: null }) {
    const token = signSession(sessionOpts);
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

  const selectOwner = db
    ? db.prepare(`SELECT id, email, display_name, shop_name, phone, status FROM owners WHERE id = ?`)
    : null;

  function resolveActor(req) {
    const bearer = parseBearerToken(req.get('authorization'));
    if (bearer && verifyAdminToken(bearer)) {
      return {
        role: 'superadmin',
        ownerId: null,
        email: null,
        displayName: 'Super Admin',
        shopName: null,
      };
    }

    const cookies = parseCookies(req.get('cookie'));
    const decoded = decodeSession(cookies[ADMIN_COOKIE_NAME]);
    if (!decoded) return null;

    if (decoded.role === 'superadmin') {
      return {
        role: 'superadmin',
        ownerId: null,
        email: null,
        displayName: 'Super Admin',
        shopName: null,
      };
    }

    if (decoded.role === 'owner' && selectOwner) {
      const owner = selectOwner.get(decoded.ownerId);
      if (!owner || owner.status !== 'active') {
        return null;
      }
      return {
        role: 'owner',
        ownerId: owner.id,
        email: owner.email,
        displayName: owner.display_name,
        shopName: owner.shop_name || '',
        phone: owner.phone || '',
      };
    }

    return null;
  }

  function requireAuth(req, res, next) {
    const actor = resolveActor(req);
    if (!actor) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.actor = actor;
    return next();
  }

  function requireSuperAdmin(req, res, next) {
    const actor = resolveActor(req);
    if (!actor) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (actor.role !== 'superadmin') {
      return res.status(403).json({ error: 'forbidden' });
    }
    req.actor = actor;
    return next();
  }

  return {
    verifyAdminToken,
    verifySession,
    decodeSession,
    setSessionCookie,
    clearSessionCookie,
    resolveActor,
    requireAuth,
    requireSuperAdmin,
    requireAdmin: requireSuperAdmin,
  };
}

export function createBoothAuth(db, { lastSeenThrottleMs = 20_000 } = {}) {
  const selectBooth = db.prepare(`SELECT * FROM booths WHERE id = ? AND enabled = 1`);
  const updateLastSeen = db.prepare(`UPDATE booths SET last_seen_at = ? WHERE id = ?`);
  const lastSeenCache = new Map();

  function verifyBoothRequest(req, res) {
    const boothId = req.params.boothId;
    const token = parseBearerToken(req.get('authorization'));
    if (!boothId || !token) {
      res.status(401).json({ error: 'unauthorized' });
      return null;
    }
    const booth = selectBooth.get(boothId);
    if (!booth || !safeEqualHex(sha256(token), booth.token_hash)) {
      res.status(401).json({ error: 'unauthorized' });
      return null;
    }
    return booth;
  }

  function requireBooth(req, res, next) {
    const booth = verifyBoothRequest(req, res);
    if (!booth) return;
    req.booth = booth;
    const nowMs = Date.now();
    const prevMs = lastSeenCache.get(booth.id) || 0;
    if (nowMs - prevMs >= lastSeenThrottleMs) {
      lastSeenCache.set(booth.id, nowMs);
      updateLastSeen.run(nowIso(), booth.id);
    }
    return next();
  }

  // Authenticates booth token WITHOUT touching last_seen_at (used by standalone 24/7 Remote SSH watchdog
  // so offline booth detection and booth_offline alerts remain accurate when Bridge is down).
  function requireBoothNoTouch(req, res, next) {
    const booth = verifyBoothRequest(req, res);
    if (!booth) return;
    req.booth = booth;
    return next();
  }

  function touchLastSeen(boothId, statusJson = null, { mergeSource = 'heartbeat' } = {}) {
    lastSeenCache.set(boothId, Date.now());
    if (statusJson !== null) {
      // Deep-merge SSOT: never replace the whole blob (preserves lastDiagnostics / inventory / errors)
      writeBoothStatus(db, boothId, statusJson, mergeSource, { touchLastSeen: true, nowIso });
    } else {
      updateLastSeen.run(nowIso(), boothId);
    }
  }

  return { requireBooth, requireBoothNoTouch, touchLastSeen };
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
