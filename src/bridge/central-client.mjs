import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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

export function createCentralClient({ centralUrl, boothId, boothToken, queueDir }) {
  const authHeaders = {
    Authorization: `Bearer ${boothToken}`,
    'Content-Type': 'application/json',
  };
  fs.mkdirSync(queueDir, { recursive: true });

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

  function enqueue(item) {
    const id = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const filePath = path.join(queueDir, `${id}.json`);
    const record = {
      id,
      attempts: 0,
      createdAt: new Date().toISOString(),
      ...item,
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

  async function flushQueue() {
    const files = listQueueFiles();
    let flushed = 0;
    for (const filePath of files) {
      let record;
      try {
        record = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch {
        fs.unlinkSync(filePath);
        continue;
      }
      try {
        await request(record.apiPath, {
          method: record.method || 'POST',
          body: record.body,
          timeoutMs: record.timeoutMs || 25_000,
        });
        fs.unlinkSync(filePath);
        flushed += 1;
      } catch (err) {
        // Drop permanent 4xx errors (except 408/429) so bad payloads don't block the queue forever
        if (err.status && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
          console.error('Dropping permanent failed queue item:', {
            id: record.id,
            status: err.status,
            error: err.message,
          });
          fs.unlinkSync(filePath);
        } else {
          record.attempts = (record.attempts || 0) + 1;
          record.lastError = err.message;
          fs.writeFileSync(filePath, JSON.stringify(record));
        }
      }
    }
    return flushed;
  }

  return {
    boothPath: (suffix) => `/api/booths/${encodeURIComponent(boothId)}${suffix}`,
    request,
    fetchBinary,
    enqueue,
    queuedCount,
    flushQueue,
  };
}
