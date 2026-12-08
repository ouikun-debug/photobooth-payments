import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_ATTEMPTS = 12;
const AUTH_HOLD_STATUSES = new Set([401, 403]);
const QUARANTINE_STATUSES = new Set([400, 404, 413, 415, 422]);
const RETRY_4XX = new Set([408, 429]);
const INLINE_BODY_MAX_CHARS = 48_000;
const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000, 120_000];

export function assertSafeCentralUrl(rawUrl, allowHttpLocal = true) {
  const cleaned = String(rawUrl || '')
    .trim()
    .replace(/\/+$/, '');
  if (!cleaned) throw new Error('CENTRAL_API_URL is required.');
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error('CENTRAL_API_URL must be a valid URL.');
  }
  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(allowHttpLocal && isLoopback)) {
    throw new Error('CENTRAL_API_URL must use https:// for non-loopback hosts.');
  }
  return cleaned;
}

function safeUnlink(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

export function createCentralClient({
  centralUrl,
  boothId,
  boothToken,
  queueDir,
  maxAttempts = MAX_ATTEMPTS,
  now = () => Date.now(),
}) {
  const authHeaders = {
    Authorization: `Bearer ${boothToken}`,
    'Content-Type': 'application/json',
  };
  fs.mkdirSync(queueDir, { recursive: true });
  const payloadsDir = path.join(queueDir, 'payloads');
  const dlqDir = path.join(queueDir, 'dead-letter');
  fs.mkdirSync(payloadsDir, { recursive: true });
  fs.mkdirSync(dlqDir, { recursive: true });

  let authHoldUntil = 0;
  let lastQueueAlertAt = 0;

  async function request(apiPath, { method = 'GET', body, timeoutMs = 10_000, headers = {} } = {}) {
    const response = await fetch(`${centralUrl}${apiPath}`, {
      method,
      headers: { ...authHeaders, ...headers },
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(data.error || `central_api_${response.status}`);
      err.status = response.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  async function fetchBinary(assetPath, timeoutMs = 15_000) {
    const response = await fetch(`${centralUrl}${assetPath}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`asset_fetch_${response.status}`);
    const arrayBuf = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      contentType: response.headers.get('content-type') || 'application/octet-stream',
    };
  }

  function materializeBody(body) {
    if (body === undefined || body === null) {
      return { body: null, payloadRef: null };
    }
    const serialized = typeof body === 'string' ? body : JSON.stringify(body);
    if (serialized.length <= INLINE_BODY_MAX_CHARS) {
      return { body: typeof body === 'string' ? body : body, payloadRef: null };
    }
    const hash = crypto.createHash('sha256').update(serialized).digest('hex');
    const payloadPath = path.join(payloadsDir, `${hash}.json`);
    if (!fs.existsSync(payloadPath)) {
      fs.writeFileSync(payloadPath, serialized);
    }
    return { body: null, payloadRef: hash };
  }

  function loadBody(record) {
    if (record.payloadRef) {
      const payloadPath = path.join(payloadsDir, `${record.payloadRef}.json`);
      const raw = fs.readFileSync(payloadPath, 'utf8');
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return record.body;
  }

  function releasePayload(record) {
    if (!record?.payloadRef) return;
    const payloadPath = path.join(payloadsDir, `${record.payloadRef}.json`);
    // Only delete payload when no other queue item points at it
    const stillReferenced = listQueueFiles().some((filePath) => {
      try {
        const other = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        return other.payloadRef === record.payloadRef;
      } catch {
        return false;
      }
    });
    if (!stillReferenced) safeUnlink(payloadPath);
  }

  function enqueue(item) {
    const id = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const filePath = path.join(queueDir, `${id}.json`);
    const { body, payloadRef } = materializeBody(item.body);
    const record = {
      id,
      attempts: 0,
      createdAt: new Date().toISOString(),
      nextAttemptAt: new Date().toISOString(),
      apiPath: item.apiPath,
      method: item.method || 'POST',
      timeoutMs: item.timeoutMs || 25_000,
      body,
      payloadRef,
    };
    fs.writeFileSync(filePath, JSON.stringify(record));
    return id;
  }

  function listQueueFiles() {
    try {
      return fs
        .readdirSync(queueDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => path.join(queueDir, f));
    } catch {
      return [];
    }
  }

  function queuedCount() {
    return listQueueFiles().length;
  }

  function deadLetterCount() {
    try {
      return fs.readdirSync(dlqDir).filter((f) => f.endsWith('.json')).length;
    } catch {
      return 0;
    }
  }

  function moveToDeadLetter(filePath, record, reason) {
    const dest = path.join(dlqDir, path.basename(filePath));
    const stamped = {
      ...record,
      deadLetterAt: new Date().toISOString(),
      deadLetterReason: reason,
    };
    fs.writeFileSync(dest, JSON.stringify(stamped));
    safeUnlink(filePath);
    maybeAlertDropRisk();
  }

  function maybeAlertDropRisk() {
    const ts = now();
    if (ts - lastQueueAlertAt < 60_000) return;
    const q = queuedCount();
    const d = deadLetterCount();
    if (q + d < 5) return;
    lastQueueAlertAt = ts;
    console.error('Upload queue drop-risk alert:', {
      queued: q,
      deadLetter: d,
      authHold: authHoldUntil > ts,
    });
  }

  function backoffMsFor(attempts) {
    const idx = Math.min(Math.max(attempts - 1, 0), BACKOFF_MS.length - 1);
    return BACKOFF_MS[idx];
  }

  function persistRetry(filePath, record, err, { holdAuth = false } = {}) {
    const attempts = (record.attempts || 0) + 1;
    const waitMs = holdAuth ? Math.max(backoffMsFor(attempts), 30_000) : backoffMsFor(attempts);
    const next = {
      ...record,
      attempts,
      lastError: err?.message || 'unknown',
      lastStatus: err?.status || null,
      nextAttemptAt: new Date(now() + waitMs).toISOString(),
      authHold: Boolean(holdAuth),
    };
    if (holdAuth) {
      authHoldUntil = Math.max(authHoldUntil, now() + waitMs);
    }
    if (attempts >= maxAttempts && !holdAuth) {
      moveToDeadLetter(filePath, next, `max_attempts_${attempts}`);
      return;
    }
    fs.writeFileSync(filePath, JSON.stringify(next));
  }

  async function flushQueue() {
    if (authHoldUntil > now()) {
      maybeAlertDropRisk();
      return 0;
    }

    const files = listQueueFiles();
    let flushed = 0;
    for (const filePath of files) {
      let record;
      try {
        record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch {
        safeUnlink(filePath);
        continue;
      }

      if (record.nextAttemptAt && Date.parse(record.nextAttemptAt) > now()) {
        continue;
      }

      let body;
      try {
        body = loadBody(record);
      } catch (err) {
        moveToDeadLetter(filePath, record, `payload_missing:${err.message}`);
        continue;
      }

      try {
        await request(record.apiPath, {
          method: record.method || 'POST',
          body,
          timeoutMs: record.timeoutMs || 25_000,
        });
        safeUnlink(filePath);
        releasePayload(record);
        flushed += 1;
      } catch (err) {
        const status = err.status;

        // Never destroy guest media on auth/token rotation — hold and retry after re-auth window
        if (AUTH_HOLD_STATUSES.has(status)) {
          console.error('Holding upload queue item on auth error (not deleting):', {
            id: record.id,
            status,
            error: err.message,
          });
          persistRetry(filePath, record, err, { holdAuth: true });
          break; // stop flush until auth recovers
        }

        if (QUARANTINE_STATUSES.has(status)) {
          console.error('Quarantining failed upload queue item (not deleting payload):', {
            id: record.id,
            status,
            error: err.message,
          });
          moveToDeadLetter(filePath, record, `http_${status}`);
          continue;
        }

        if (status && status >= 400 && status < 500 && !RETRY_4XX.has(status)) {
          // Other client errors: quarantine, never silent unlink of media payloads
          moveToDeadLetter(filePath, record, `http_${status}`);
          continue;
        }

        // Network / 5xx / 408 / 429 — retry with backoff
        persistRetry(filePath, record, err);
      }
    }
    return flushed;
  }

  function queueStats() {
    return {
      queued: queuedCount(),
      deadLetter: deadLetterCount(),
      authHold: authHoldUntil > now(),
      authHoldUntil: authHoldUntil || null,
    };
  }

  function clearAuthHold() {
    authHoldUntil = 0;
  }

  return {
    boothPath: (suffix) => `/api/booths/${encodeURIComponent(boothId)}${suffix}`,
    request,
    fetchBinary,
    enqueue,
    queuedCount,
    deadLetterCount,
    flushQueue,
    queueStats,
    clearAuthHold,
  };
}
