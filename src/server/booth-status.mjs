/**
 * SSOT deep-merge for booths.status_json.
 * Prevents heartbeat / remote-access / diagnostics from wiping sibling keys.
 */

export const BOOTH_STATUS_SCHEMA_VERSION = 1;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Deep-merge objects. Arrays and scalars in `patch` replace.
 * `null` in patch deletes the key only when `allowNullDelete` is true;
 * otherwise `null` is ignored for nested objects (preserves prev evidence).
 */
export function deepMergeStatus(prev, patch, { allowNullDelete = false } = {}) {
  const base = isPlainObject(prev) ? { ...prev } : {};
  if (!isPlainObject(patch)) return base;

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      if (allowNullDelete) delete base[key];
      continue;
    }
    if (isPlainObject(value) && isPlainObject(base[key])) {
      base[key] = deepMergeStatus(base[key], value, { allowNullDelete });
    } else if (isPlainObject(value)) {
      base[key] = deepMergeStatus({}, value, { allowNullDelete });
    } else {
      base[key] = value;
    }
  }
  return base;
}

/**
 * Merge a status patch into previous booth status_json.
 * Always stamps schemaVersion and updatedAt.
 */
export function mergeBoothStatus(prevStatus, patch, source = 'unknown') {
  const prev = isPlainObject(prevStatus) ? prevStatus : {};
  const nextPatch = isPlainObject(patch) ? { ...patch } : {};

  // Preserve Doctor scorecard unless patch explicitly includes lastDiagnostics
  if (!Object.prototype.hasOwnProperty.call(nextPatch, 'lastDiagnostics') && prev.lastDiagnostics) {
    nextPatch.lastDiagnostics = prev.lastDiagnostics;
  }

  // Preserve hardwareInventory unless explicitly provided
  if (!Object.prototype.hasOwnProperty.call(nextPatch, 'hardwareInventory') && prev.hardwareInventory) {
    nextPatch.hardwareInventory = prev.hardwareInventory;
  }

  // Cloudflare / RemoteSSH: preserve evidence while unhealthy; allow intentional null clears when healthy / sanitized
  /** @type {Array<[string, string]>} */
  const forceNullPaths = [];

  if (isPlainObject(nextPatch.cloudflareTunnel)) {
    const prevCf = isPlainObject(prev.cloudflareTunnel) ? prev.cloudflareTunnel : {};
    const patchCf = { ...nextPatch.cloudflareTunnel };

    const sshdHealthy =
      patchCf.remoteSshdStatus === 'Running' && patchCf.remoteSshdMode !== 'managed_fallback';

    // Sanitizer / explicit clears must win (deepMerge ignores null by default)
    for (const key of ['publicUrl', 'remoteUrl', 'remoteProtocol']) {
      if (Object.prototype.hasOwnProperty.call(patchCf, key) && patchCf[key] === null) {
        forceNullPaths.push(['cloudflareTunnel', key]);
      }
    }

    if (
      (patchCf.error === null || patchCf.error === undefined) &&
      !sshdHealthy &&
      typeof prevCf.error === 'string' &&
      prevCf.error.trim()
    ) {
      patchCf.error = prevCf.error;
    } else if (
      sshdHealthy &&
      Object.prototype.hasOwnProperty.call(patchCf, 'error') &&
      patchCf.error === null
    ) {
      forceNullPaths.push(['cloudflareTunnel', 'error']);
    }

    if (
      (patchCf.sshdError === null || patchCf.sshdError === undefined) &&
      !sshdHealthy &&
      typeof prevCf.sshdError === 'string' &&
      prevCf.sshdError.trim()
    ) {
      patchCf.sshdError = prevCf.sshdError;
    } else if (
      sshdHealthy &&
      Object.prototype.hasOwnProperty.call(patchCf, 'sshdError') &&
      patchCf.sshdError === null
    ) {
      forceNullPaths.push(['cloudflareTunnel', 'sshdError']);
    }

    if (
      (patchCf.tunnelError === null || patchCf.tunnelError === undefined) &&
      typeof prevCf.tunnelError === 'string' &&
      prevCf.tunnelError.trim() &&
      patchCf.running === false
    ) {
      patchCf.tunnelError = prevCf.tunnelError;
    } else if (
      patchCf.running === true &&
      Object.prototype.hasOwnProperty.call(patchCf, 'tunnelError') &&
      patchCf.tunnelError === null
    ) {
      forceNullPaths.push(['cloudflareTunnel', 'tunnelError']);
    }

    if (!patchCf.remoteSshdMode && prevCf.remoteSshdMode && !sshdHealthy) {
      patchCf.remoteSshdMode = prevCf.remoteSshdMode;
    }
    if (!patchCf.lastSshdHeal && prevCf.lastSshdHeal) {
      patchCf.lastSshdHeal = prevCf.lastSshdHeal;
    }
    nextPatch.cloudflareTunnel = patchCf;
  }

  const merged = deepMergeStatus(prev, nextPatch, { allowNullDelete: false });
  for (const [parent, key] of forceNullPaths) {
    if (isPlainObject(merged[parent])) {
      merged[parent][key] = null;
    }
  }
  merged.schemaVersion = BOOTH_STATUS_SCHEMA_VERSION;
  merged.statusMergeSource = String(source || 'unknown').slice(0, 48);
  if (typeof merged.updatedAt !== 'string') {
    merged.updatedAt = new Date().toISOString();
  }
  return merged;
}

/**
 * Persist merged status_json atomically (read-merge-write in one SQLite transaction).
 */
export function writeBoothStatus(db, boothId, patch, source, { touchLastSeen = false, nowIso } = {}) {
  const stamp = typeof nowIso === 'function' ? nowIso() : new Date().toISOString();
  return db.transaction(() => {
    const row = db.prepare(`SELECT status_json FROM booths WHERE id = ?`).get(boothId);
    const prev = (() => {
      try {
        return JSON.parse(row?.status_json || '{}') || {};
      } catch {
        return {};
      }
    })();
    const next = mergeBoothStatus(prev, { ...patch, updatedAt: stamp }, source);
    if (touchLastSeen) {
      db.prepare(`UPDATE booths SET last_seen_at = ?, status_json = ? WHERE id = ?`).run(
        stamp,
        JSON.stringify(next),
        boothId,
      );
    } else {
      db.prepare(`UPDATE booths SET status_json = ? WHERE id = ?`).run(JSON.stringify(next), boothId);
    }
    return next;
  })();
}
