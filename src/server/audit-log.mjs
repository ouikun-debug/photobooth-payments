import crypto from 'node:crypto';
import { nowIso } from './db.mjs';

/**
 * Immutable-ish admin audit trail for privileged writes.
 * Rows are append-only; callers must never UPDATE/DELETE audit entries from app code.
 */

export function writeAdminAudit(db, { actor, action, resourceType, resourceId = null, details = null }) {
  if (!db || !action) return null;
  const id = crypto.randomUUID();
  const role = actor?.role || 'unknown';
  const ownerId = actor?.ownerId || null;
  const label =
    typeof actor?.displayName === 'string' && actor.displayName.trim()
      ? actor.displayName.trim().slice(0, 120)
      : role;
  const detailsJson = details == null ? '{}' : JSON.stringify(details).slice(0, 8_000);
  db.prepare(
    `INSERT INTO admin_audit_log
      (id, actor_role, actor_owner_id, actor_label, action, resource_type, resource_id, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    String(role).slice(0, 32),
    ownerId,
    label,
    String(action).slice(0, 64),
    String(resourceType || 'unknown').slice(0, 64),
    resourceId == null ? null : String(resourceId).slice(0, 80),
    detailsJson,
    nowIso(),
  );
  return id;
}

export function listAdminAudit(db, { limit = 50, ownerId = null } = {}) {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  if (ownerId) {
    return db
      .prepare(
        `SELECT * FROM admin_audit_log
         WHERE actor_owner_id = ? OR resource_id IN (SELECT id FROM booths WHERE owner_id = ?)
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .all(ownerId, ownerId, safeLimit);
  }
  return db.prepare(`SELECT * FROM admin_audit_log ORDER BY created_at DESC LIMIT ?`).all(safeLimit);
}
