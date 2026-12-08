/**
 * SSOT Owner RBAC helpers for Admin routes.
 * Prefer these over copy-pasted `isOwner(req) && row.owner_id !== …` checks.
 */

export function isOwnerActor(req) {
  return req?.actor?.role === 'owner';
}

export function isSuperAdminActor(req) {
  return req?.actor?.role === 'superadmin';
}

/** Owner id to filter queries with, or null for superadmin (unscoped). */
export function ownerScopeId(req) {
  return isOwnerActor(req) ? req.actor.ownerId || null : null;
}

/**
 * Returns true when the actor may access a resource owned by `resourceOwnerId`.
 * Superadmin always allowed. Owners may only access their own owner_id.
 * Shared/null-owned resources are denied for owners unless `allowShared` is true.
 */
export function canAccessOwnerResource(req, resourceOwnerId, { allowShared = false } = {}) {
  if (!req?.actor) return false;
  if (isSuperAdminActor(req)) return true;
  if (!isOwnerActor(req)) return false;
  if (resourceOwnerId == null || resourceOwnerId === '') {
    return Boolean(allowShared);
  }
  return resourceOwnerId === req.actor.ownerId;
}

/**
 * Express middleware factory: load a row by id, enforce owner scope, attach to req.
 * `loadRow(req)` must return `{ owner_id }` or null.
 */
export function requireOwnerScope(loadRow, { allowShared = false, notFoundError = 'not_found' } = {}) {
  return (req, res, next) => {
    let row;
    try {
      row = loadRow(req);
    } catch (err) {
      return next(err);
    }
    if (!row) {
      return res.status(404).json({ error: notFoundError });
    }
    if (!canAccessOwnerResource(req, row.owner_id, { allowShared })) {
      return res.status(403).json({ error: 'forbidden' });
    }
    req.scopedResource = row;
    return next();
  };
}

/** Convenience: 403 JSON if owner cannot access booth-like row. */
export function assertOwnerScopeOrForbid(req, res, resourceOwnerId, { allowShared = false } = {}) {
  if (canAccessOwnerResource(req, resourceOwnerId, { allowShared })) {
    return true;
  }
  res.status(403).json({ error: 'forbidden' });
  return false;
}
