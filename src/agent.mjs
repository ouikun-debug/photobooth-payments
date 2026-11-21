import { fileURLToPath } from 'node:url';
import express from 'express';

const centralUrl = (process.env.CENTRAL_API_URL || '').replace(/\/$/, '');
const boothId = process.env.BOOTH_ID;
const boothToken = process.env.BOOTH_TOKEN;
const lumaPassword = process.env.LUMA_API_PASSWORD;
const port = Number(process.env.LOCAL_PORT || 8181);
const lumaBaseUrl = process.env.LUMA_API_URL || 'http://127.0.0.1:1500';
if (!centralUrl || !boothId || !boothToken || !lumaPassword) {
  throw new Error('Set CENTRAL_API_URL, BOOTH_ID, BOOTH_TOKEN, and LUMA_API_PASSWORD.');
}

const app = express();
app.use(express.json({ limit: '16kb' }));
const authHeaders = { Authorization: `Bearer ${boothToken}`, 'Content-Type': 'application/json' };
let activeOrderId = null;
let loopRunning = false;

async function central(path, options = {}) {
  const response = await fetch(`${centralUrl}${path}`, { ...options, headers: { ...authHeaders, ...options.headers } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `central API ${response.status}`);
  return body;
}

app.get('/', (_req, res) => res.sendFile(fileURLToPath(new URL('../public/kiosk.html', import.meta.url))));
app.get('/api/offers', async (_req, res) => {
  try { res.json(await central(`/api/booths/${encodeURIComponent(boothId)}/offers`)); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
app.post('/api/orders', async (req, res) => {
  try { res.status(201).json(await central(`/api/booths/${encodeURIComponent(boothId)}/orders`, {
    method: 'POST', body: JSON.stringify({ offerId: req.body?.offerId })
  })); } catch (error) { res.status(502).json({ error: error.message }); }
});
app.get('/api/orders/:orderId', async (req, res) => {
  try { res.json(await central(`/api/booths/${encodeURIComponent(boothId)}/orders/${encodeURIComponent(req.params.orderId)}`)); }
  catch (error) { res.status(502).json({ error: error.message }); }
});
app.delete('/api/orders/:orderId', async (req, res) => {
  try { res.json(await central(`/api/booths/${encodeURIComponent(boothId)}/orders/${encodeURIComponent(req.params.orderId)}`, { method: 'DELETE' })); }
  catch (error) { res.status(409).json({ error: error.message }); }
});

// Configure the LumaBooth URL trigger as http://127.0.0.1:8181/luma-trigger.
app.get('/luma-trigger', async (req, res) => {
  res.json({ ok: true });
  const event = req.query.event_type;
  if (event === 'session_start' && activeOrderId) {
    await report(activeOrderId, 'started').catch(err => console.error('Could not report session start:', err.message));
  }
  if (event === 'session_end' && activeOrderId) {
    const orderId = activeOrderId;
    activeOrderId = null;
    await report(orderId, 'completed').catch(err => console.error('Could not report session end:', err.message));
  }
});

async function report(orderId, outcome, error) {
  return central(`/api/booths/${encodeURIComponent(boothId)}/orders/${encodeURIComponent(orderId)}/result`, {
    method: 'POST', body: JSON.stringify({ outcome, error })
  });
}

async function dispatchLoop() {
  if (loopRunning) return;
  loopRunning = true;
  while (true) {
    try {
      if (activeOrderId) { await new Promise(resolve => setTimeout(resolve, 1200)); continue; }
      const { command } = await central(`/api/booths/${encodeURIComponent(boothId)}/commands/claim`, { method: 'POST', body: '{}' });
      if (!command) { await new Promise(resolve => setTimeout(resolve, 1600)); continue; }
      activeOrderId = command.orderId;
      const url = new URL('/api/start', lumaBaseUrl);
      url.searchParams.set('mode', command.mode);
      url.searchParams.set('password', lumaPassword);
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const result = await response.json().catch(() => ({}));
      if (!response.ok || !result.IsSuccessful) {
        const message = result.ErrorMessage || `LumaBooth API returned ${response.status}`;
        activeOrderId = null;
        await report(command.orderId, 'failed', message);
      } else {
        await report(command.orderId, 'started');
      }
    } catch (error) {
      // Keep the bridge alive; the dashboard heartbeat will expose connectivity.
      console.error('Bridge loop error:', error.message);
      await new Promise(resolve => setTimeout(resolve, 2500));
    }
  }
}

async function heartbeatLoop() {
  while (true) {
    try {
      await central(`/api/booths/${encodeURIComponent(boothId)}/heartbeat`, { method: 'POST', body: '{}' });
    } catch (error) {
      console.error('Heartbeat failed:', error.message);
    }
    await new Promise(resolve => setTimeout(resolve, 30000));
  }
}

app.listen(port, '127.0.0.1', () => {
  console.log(`Local kiosk/bridge for ${boothId} on http://127.0.0.1:${port}`);
  dispatchLoop();
  heartbeatLoop();
});
