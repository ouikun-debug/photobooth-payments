import crypto from 'node:crypto';
import express from 'express';
import { nowIso } from '../db.mjs';
import { hashPassword, sha256 } from '../auth.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const CODE_RE = /^[A-Z0-9-]{6,32}$/;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateActivationCode() {
  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (let i = 0; i < 8; i += 1) {
    raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return `PB-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function slugifyBoothId(rawName, fallback = 'booth') {
  const slug = String(rawName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = crypto.randomBytes(3).toString('hex');
  const candidate = slug ? `${slug}-${suffix}` : `${fallback}-${suffix}`;
  return ID_RE.test(candidate) ? candidate : `booth-${suffix}`;
}

function parseIsoOptional(raw) {
  if (!raw) return null;
  const d = new Date(String(raw));
  if (Number.isNaN(d.getTime())) {
    throw Object.assign(new Error('invalid_date'), { status: 400 });
  }
  return d.toISOString();
}

function isUniqueConstraintError(err) {
  return Boolean(err && typeof err.code === 'string' && err.code.startsWith('SQLITE_CONSTRAINT'));
}

function claimActivationCodeInTx(db, normalizedCode, ownerId, now) {
  const codeRow = db.prepare(`SELECT * FROM activation_codes WHERE code = ?`).get(normalizedCode);
  if (!codeRow || !codeRow.enabled) {
    throw Object.assign(new Error('invalid_activation_code'), { status: 400 });
  }
  if (codeRow.expires_at && codeRow.expires_at < now) {
    throw Object.assign(new Error('activation_code_expired'), { status: 400 });
  }
  if (codeRow.owner_id && codeRow.owner_id !== ownerId) {
    throw Object.assign(new Error('activation_code_bound_to_another_owner'), { status: 403 });
  }
  if (codeRow.used_booths >= codeRow.max_booths) {
    throw Object.assign(new Error('activation_code_exhausted'), { status: 409 });
  }

  const updateRes = db
    .prepare(
      `UPDATE activation_codes
       SET used_booths = used_booths + 1,
           owner_id = COALESCE(owner_id, ?)
       WHERE id = ?
         AND enabled = 1
         AND used_booths < max_booths
         AND (owner_id IS NULL OR owner_id = ?)`,
    )
    .run(ownerId, codeRow.id, ownerId);

  if (updateRes.changes === 0) {
    throw Object.assign(new Error('activation_code_exhausted'), { status: 409 });
  }
  return codeRow;
}

export function createOwnersRouter({ db, adminAuth, loginLimiter, publicBaseUrl }) {
  const router = express.Router();

  // --- 1. Public Self-Service Registration (Activation Code + New Owner + First Booth) ---
  router.post('/register', loginLimiter, (req, res) => {
    const body = req.body || {};
    const activationCode =
      typeof body.activationCode === 'string' ? body.activationCode.trim().toUpperCase() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
    const shopName = typeof body.shopName === 'string' ? body.shopName.trim() : '';
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 40) : '';
    const boothName =
      typeof body.boothName === 'string' && body.boothName.trim()
        ? body.boothName.trim()
        : shopName || displayName;
    const requestedBoothId = typeof body.boothId === 'string' ? body.boothId.trim().toLowerCase() : '';

    if (!CODE_RE.test(activationCode)) {
      return res.status(400).json({ error: 'invalid_activation_code' });
    }
    if (!EMAIL_RE.test(email) || email.length > 160) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    if (password.length < 8 || password.length > 128) {
      return res.status(400).json({ error: 'password_too_short' });
    }
    if (!displayName || displayName.length > 100) {
      return res.status(400).json({ error: 'invalid_display_name' });
    }
    if (!boothName || boothName.length > 100) {
      return res.status(400).json({ error: 'invalid_booth_name' });
    }
    if (requestedBoothId && !ID_RE.test(requestedBoothId)) {
      return res.status(400).json({ error: 'invalid_booth_id' });
    }

    const ownerId = crypto.randomUUID();
    const boothId = requestedBoothId || slugifyBoothId(boothName || shopName);
    const deviceToken = crypto.randomBytes(32).toString('base64url');
    const passwordHash = hashPassword(password);
    const createdAt = nowIso();
    const initialConfig = {
      branding: {
        brandName: (shopName || boothName).slice(0, 80),
      },
      catalog: {
        includeCentralFrames: true,
      },
    };

    const registerTx = db.transaction(() => {
      const existingEmail = db.prepare(`SELECT id FROM owners WHERE email = ?`).get(email);
      if (existingEmail) {
        throw Object.assign(new Error('email_already_registered'), { status: 409 });
      }
      const existingBooth = db.prepare(`SELECT id FROM booths WHERE id = ?`).get(boothId);
      if (existingBooth) {
        throw Object.assign(new Error('booth_id_exists'), { status: 409 });
      }

      db.prepare(
        `INSERT INTO owners (id, email, password_hash, display_name, shop_name, phone, status, created_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      ).run(ownerId, email, passwordHash, displayName, shopName.slice(0, 120), phone, createdAt, createdAt);

      claimActivationCodeInTx(db, activationCode, ownerId, createdAt);

      db.prepare(
        `INSERT INTO booths (id, name, token_hash, owner_id, config_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(boothId, boothName, sha256(deviceToken), ownerId, JSON.stringify(initialConfig), createdAt);
    });

    try {
      registerTx();
    } catch (err) {
      if (err && typeof err.status === 'number') {
        return res.status(err.status).json({ error: err.message });
      }
      if (isUniqueConstraintError(err)) {
        return res.status(409).json({ error: 'registration_conflict' });
      }
      throw err;
    }

    adminAuth.setSessionCookie(res, { role: 'owner', ownerId });
    return res.status(201).json({
      ok: true,
      role: 'owner',
      owner: {
        id: ownerId,
        email,
        displayName,
        shopName: shopName.slice(0, 120),
        phone,
      },
      booth: {
        id: boothId,
        name: boothName,
        deviceToken,
      },
      installCommand: `irm ${publicBaseUrl}/install.ps1 | iex`,
      warning: 'Save this booth token now; it will not be shown again.',
    });
  });

  // --- 2. Logged-in Owner: Bind Additional Booth Using an Activation Code ---
  router.post('/booths/activate', adminAuth.requireAuth, (req, res) => {
    const body = req.body || {};
    const activationCode =
      typeof body.activationCode === 'string' ? body.activationCode.trim().toUpperCase() : '';
    const boothName = typeof body.boothName === 'string' ? body.boothName.trim() : '';
    const requestedBoothId = typeof body.boothId === 'string' ? body.boothId.trim().toLowerCase() : '';

    if (!CODE_RE.test(activationCode)) {
      return res.status(400).json({ error: 'invalid_activation_code' });
    }
    if (!boothName || boothName.length > 100) {
      return res.status(400).json({ error: 'invalid_booth_name' });
    }
    if (requestedBoothId && !ID_RE.test(requestedBoothId)) {
      return res.status(400).json({ error: 'invalid_booth_id' });
    }

    const ownerId = req.actor.role === 'owner' ? req.actor.ownerId : body.ownerId || null;
    const boothId = requestedBoothId || slugifyBoothId(boothName);
    const deviceToken = crypto.randomBytes(32).toString('base64url');
    const createdAt = nowIso();
    const initialConfig = {
      branding: {
        brandName: (req.actor.shopName || boothName).slice(0, 80),
      },
      catalog: {
        includeCentralFrames: true,
      },
    };

    const activateTx = db.transaction(() => {
      const existingBooth = db.prepare(`SELECT id FROM booths WHERE id = ?`).get(boothId);
      if (existingBooth) {
        throw Object.assign(new Error('booth_id_exists'), { status: 409 });
      }
      claimActivationCodeInTx(db, activationCode, ownerId, createdAt);
      db.prepare(
        `INSERT INTO booths (id, name, token_hash, owner_id, config_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(boothId, boothName, sha256(deviceToken), ownerId, JSON.stringify(initialConfig), createdAt);
    });

    try {
      activateTx();
    } catch (err) {
      if (err && typeof err.status === 'number') {
        return res.status(err.status).json({ error: err.message });
      }
      if (isUniqueConstraintError(err)) {
        return res.status(409).json({ error: 'booth_id_exists' });
      }
      throw err;
    }

    return res.status(201).json({
      id: boothId,
      name: boothName,
      deviceToken,
      warning: 'Save this booth token now; it will not be shown again.',
    });
  });

  // --- 3. Super Admin: Activation Codes ---
  router.get('/activation-codes', adminAuth.requireSuperAdmin, (_req, res) => {
    const rows = db
      .prepare(
        `SELECT ac.*, o.email AS owner_email, o.display_name AS owner_name, o.shop_name AS owner_shop
         FROM activation_codes ac
         LEFT JOIN owners o ON o.id = ac.owner_id
         ORDER BY ac.created_at DESC
         LIMIT 200`,
      )
      .all()
      .map((r) => ({
        id: r.id,
        code: r.code,
        note: r.note || '',
        maxBooths: r.max_booths,
        usedBooths: r.used_booths,
        ownerId: r.owner_id || null,
        ownerEmail: r.owner_email || null,
        ownerName: r.owner_name || null,
        ownerShop: r.owner_shop || null,
        expiresAt: r.expires_at || null,
        enabled: Boolean(r.enabled),
        createdAt: r.created_at,
      }));
    return res.json(rows);
  });

  router.post('/activation-codes', adminAuth.requireSuperAdmin, (req, res) => {
    const body = req.body || {};
    const customCode =
      typeof body.code === 'string' && body.code.trim() ? body.code.trim().toUpperCase() : '';
    const code = customCode || generateActivationCode();
    const maxBooths = body.maxBooths !== undefined ? Number(body.maxBooths) : 1;
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
    const ownerId = typeof body.ownerId === 'string' && body.ownerId.trim() ? body.ownerId.trim() : null;
    const expiresAt = parseIsoOptional(body.expiresAt);

    if (!CODE_RE.test(code)) {
      return res.status(400).json({ error: 'invalid_activation_code_format' });
    }
    if (!Number.isInteger(maxBooths) || maxBooths < 1 || maxBooths > 100) {
      return res.status(400).json({ error: 'invalid_max_booths' });
    }
    if (ownerId) {
      const owner = db.prepare(`SELECT id FROM owners WHERE id = ?`).get(ownerId);
      if (!owner) return res.status(400).json({ error: 'unknown_owner' });
    }

    const id = crypto.randomUUID();
    const createdAt = nowIso();
    try {
      db.prepare(
        `INSERT INTO activation_codes (id, code, note, max_booths, used_booths, owner_id, expires_at, enabled, created_at)
         VALUES (?, ?, ?, ?, 0, ?, ?, 1, ?)`,
      ).run(id, code, note, maxBooths, ownerId, expiresAt, createdAt);
      return res.status(201).json({
        id,
        code,
        note,
        maxBooths,
        usedBooths: 0,
        ownerId,
        expiresAt,
        enabled: true,
        createdAt,
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return res.status(409).json({ error: 'activation_code_exists' });
      }
      throw err;
    }
  });

  router.patch('/activation-codes/:id', adminAuth.requireSuperAdmin, (req, res) => {
    const existing = db.prepare(`SELECT * FROM activation_codes WHERE id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'activation_code_not_found' });

    const enabled = req.body?.enabled !== undefined ? (req.body.enabled ? 1 : 0) : existing.enabled;
    const maxBooths = req.body?.maxBooths !== undefined ? Number(req.body.maxBooths) : existing.max_booths;
    const note = req.body?.note !== undefined ? String(req.body.note).trim().slice(0, 200) : existing.note;

    if (!Number.isInteger(maxBooths) || maxBooths < existing.used_booths || maxBooths > 100) {
      return res.status(400).json({ error: 'invalid_max_booths' });
    }
    db.prepare(`UPDATE activation_codes SET enabled = ?, max_booths = ?, note = ? WHERE id = ?`).run(
      enabled,
      maxBooths,
      note,
      existing.id,
    );
    return res.json({ ok: true });
  });

  router.delete('/activation-codes/:id', adminAuth.requireSuperAdmin, (req, res) => {
    const existing = db.prepare(`SELECT * FROM activation_codes WHERE id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'activation_code_not_found' });
    if (existing.used_booths > 0) {
      db.prepare(`UPDATE activation_codes SET enabled = 0 WHERE id = ?`).run(existing.id);
      return res.json({ ok: true, softDisabled: true });
    }
    db.prepare(`DELETE FROM activation_codes WHERE id = ?`).run(existing.id);
    return res.json({ ok: true });
  });

  // --- 4. Super Admin: Owners List & Management ---
  router.get('/owners', adminAuth.requireSuperAdmin, (req, res) => {
    const from = parseIsoOptional(req.query.from) || '1970-01-01T00:00:00.000Z';
    const to = parseIsoOptional(req.query.to) || '9999-12-31T23:59:59.999Z';

    const rows = db
      .prepare(
        `SELECT o.id, o.email, o.display_name, o.shop_name, o.phone, o.status, o.created_at, o.last_login_at,
           (SELECT COUNT(*) FROM booths b WHERE b.owner_id = o.id) AS booth_count,
           (SELECT COALESCE(SUM(CASE WHEN ord.payment_status = 'paid' THEN ord.amount ELSE 0 END), 0)
              FROM orders ord
              JOIN booths b2 ON b2.id = ord.booth_id
              WHERE b2.owner_id = o.id
                AND COALESCE(ord.paid_at, ord.created_at) >= ?
                AND COALESCE(ord.paid_at, ord.created_at) <= ?) AS gross_satang,
           (SELECT COALESCE(SUM(CASE WHEN ord.payment_status = 'paid' THEN 1 ELSE 0 END), 0)
              FROM orders ord
              JOIN booths b2 ON b2.id = ord.booth_id
              WHERE b2.owner_id = o.id
                AND COALESCE(ord.paid_at, ord.created_at) >= ?
                AND COALESCE(ord.paid_at, ord.created_at) <= ?) AS paid_orders
         FROM owners o
         ORDER BY o.created_at DESC`,
      )
      .all(from, to, from, to)
      .map((o) => ({
        id: o.id,
        email: o.email,
        displayName: o.display_name,
        shopName: o.shop_name || '',
        phone: o.phone || '',
        status: o.status,
        boothCount: o.booth_count,
        grossSatang: o.gross_satang,
        paidOrders: o.paid_orders,
        createdAt: o.created_at,
        lastLoginAt: o.last_login_at,
      }));

    return res.json(rows);
  });

  router.patch('/owners/:id', adminAuth.requireSuperAdmin, (req, res) => {
    const existing = db.prepare(`SELECT * FROM owners WHERE id = ?`).get(req.params.id);
    if (!existing) return res.status(404).json({ error: 'owner_not_found' });

    const status =
      req.body?.status !== undefined
        ? ['active', 'suspended'].includes(req.body.status)
          ? req.body.status
          : null
        : existing.status;
    if (status === null) return res.status(400).json({ error: 'invalid_owner_status' });

    const displayName =
      req.body?.displayName !== undefined ? String(req.body.displayName).trim() : existing.display_name;
    if (!displayName || displayName.length > 100) {
      return res.status(400).json({ error: 'invalid_display_name' });
    }
    const shopName =
      req.body?.shopName !== undefined ? String(req.body.shopName).trim().slice(0, 120) : existing.shop_name;
    const phone = req.body?.phone !== undefined ? String(req.body.phone).trim().slice(0, 40) : existing.phone;

    let passwordHash = existing.password_hash;
    if (typeof req.body?.newPassword === 'string' && req.body.newPassword.length > 0) {
      if (req.body.newPassword.length < 8 || req.body.newPassword.length > 128) {
        return res.status(400).json({ error: 'password_too_short' });
      }
      passwordHash = hashPassword(req.body.newPassword);
    }

    db.prepare(
      `UPDATE owners SET status = ?, display_name = ?, shop_name = ?, phone = ?, password_hash = ? WHERE id = ?`,
    ).run(status, displayName, shopName, phone, passwordHash, existing.id);

    return res.json({ ok: true, id: existing.id, status });
  });

  return router;
}
