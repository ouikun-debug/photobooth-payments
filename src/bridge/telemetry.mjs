import fs from 'node:fs';
import path from 'node:path';

const MAX_RING_BUFFER = 200;
const MAX_PENDING_BUFFER = 100;

export function createBoothTelemetry({
  logsDir,
  getCentralClient,
  retentionDays = 14,
  flushIntervalMs = 10_000,
} = {}) {
  const resolvedLogsDir = path.resolve(logsDir);
  fs.mkdirSync(resolvedLogsDir, { recursive: true });

  const ringBuffer = [];
  let pendingSync = [];
  let flushing = false;
  let timer = null;

  function todayLogFile() {
    const day = new Date().toISOString().slice(0, 10);
    return path.join(resolvedLogsDir, `bridge-${day}.jsonl`);
  }

  function pruneOldLogFiles() {
    try {
      const cutoffMs = Date.now() - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000;
      for (const name of fs.readdirSync(resolvedLogsDir)) {
        if (!/^bridge-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)) continue;
        const full = path.join(resolvedLogsDir, name);
        const stat = fs.statSync(full);
        if (stat.mtimeMs < cutoffMs) {
          fs.unlinkSync(full);
        }
      }
    } catch {
      // ignore pruning errors
    }
  }

  function loadInitialTail() {
    try {
      const file = todayLogFile();
      if (!fs.existsSync(file)) return;
      const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).slice(-MAX_RING_BUFFER);
      for (const line of lines) {
        if (!line) continue;
        try {
          ringBuffer.push(JSON.parse(line));
        } catch {
          // ignore malformed line
        }
      }
    } catch {
      // ignore read errors
    }
  }

  function record({
    category = 'system',
    severity = 'info',
    code = 'event',
    message = '',
    orderId = null,
    metadata = {},
    occurredAt = null,
    syncToCentral = true,
  }) {
    const entry = {
      category: String(category || 'system').slice(0, 32),
      severity: ['info', 'warn', 'error', 'critical'].includes(severity) ? severity : 'info',
      code: String(code || 'event').slice(0, 64),
      message: String(message || '').slice(0, 600),
      orderId: orderId ? String(orderId).slice(0, 80) : null,
      metadata: metadata && typeof metadata === 'object' ? metadata : {},
      occurredAt: occurredAt || new Date().toISOString(),
    };

    ringBuffer.push(entry);
    if (ringBuffer.length > MAX_RING_BUFFER) {
      ringBuffer.splice(0, ringBuffer.length - MAX_RING_BUFFER);
    }

    try {
      fs.appendFileSync(todayLogFile(), `${JSON.stringify(entry)}\n`, 'utf8');
    } catch (err) {
      console.error('Failed to append local log:', err.message);
    }

    if (syncToCentral) {
      pendingSync.push(entry);
      if (pendingSync.length > MAX_PENDING_BUFFER) {
        pendingSync = pendingSync.slice(-MAX_PENDING_BUFFER);
      }
      if (entry.severity === 'error' || entry.severity === 'critical') {
        void flush();
      }
    }

    return entry;
  }

  async function flush() {
    if (flushing || pendingSync.length === 0) return { sent: 0, queued: 0 };
    const client = typeof getCentralClient === 'function' ? getCentralClient() : null;
    if (!client) return { sent: 0, queued: 0 };

    flushing = true;
    const batch = pendingSync.splice(0, 50);
    const apiPath = client.boothPath('/telemetry');
    try {
      await client.request(apiPath, {
        method: 'POST',
        body: { events: batch },
        timeoutMs: 8000,
      });
      return { sent: batch.length, queued: 0 };
    } catch (err) {
      // Persist to durable disk retry queue on transient/offline errors so field incidents are never lost
      if (!err.status || err.status >= 500 || err.status === 429) {
        client.enqueue({
          apiPath,
          method: 'POST',
          body: { events: batch },
          timeoutMs: 12_000,
        });
        return { sent: 0, queued: batch.length };
      }
      return { sent: 0, queued: 0 };
    } finally {
      flushing = false;
    }
  }

  function getRecentLogs(limit = 50) {
    const safeLimit = Math.max(1, Math.min(MAX_RING_BUFFER, Number(limit) || 50));
    return ringBuffer.slice(-safeLimit).reverse();
  }

  function start() {
    pruneOldLogFiles();
    loadInitialTail();
    if (!timer) {
      timer = setInterval(() => {
        void flush();
      }, flushIntervalMs);
      timer.unref();
    }
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    record,
    flush,
    getRecentLogs,
    pruneOldLogFiles,
    start,
    stop,
  };
}
