import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { createDslrAdapter } from '../src/bridge/camera-dslr.mjs';
import { attachLiveViewWebSocket, encodeWsBinaryFrame } from '../src/bridge/liveview-ws.mjs';
import { analyzeHardwareSnapshot, identifyCameraConflictProcesses } from '../src/bridge/diagnostics.mjs';

function makeFakeJpeg(seedByte, size = 600) {
  const buf = Buffer.alloc(size, seedByte & 0xff);
  buf[0] = 0xff;
  buf[1] = 0xd8; // JPEG SOI
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[size - 2] = 0xff;
  buf[size - 1] = 0xd9; // JPEG EOI
  return buf;
}

function startMockDigiCamControl() {
  let camerasText = 'D5000\n';
  let lastCaptured = 'DSC_0001.JPG';
  let frameSeq = 0;
  let freezeDuplicateFrame = false;
  let liveViewShowCount = 0;
  let liveViewHideCount = 0;
  let captureCommands = [];
  const images = new Map([
    ['DSC_0001.JPG', makeFakeJpeg(0x11, 2400)],
    ['DSC_0002.JPG', makeFakeJpeg(0x22, 3200)],
  ]);

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const slc = u.searchParams.get('slc');
    const param1 = u.searchParams.get('param1');
    const cmd = u.searchParams.get('CMD');

    if (slc === 'get' && param1 === 'lastcaptured') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(lastCaptured);
      return;
    }
    if (slc === 'list' && param1 === 'cameras') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(camerasText);
      return;
    }
    if (cmd === 'LiveViewWnd_Show') {
      liveViewShowCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    if (cmd === 'LiveViewWnd_Hide') {
      liveViewHideCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    if (cmd === 'Capture' || cmd === 'CaptureNoAf') {
      captureCommands.push(cmd);
      // Simulate USB shutter delay before new file appears
      setTimeout(() => {
        lastCaptured = 'DSC_0002.JPG';
      }, 120);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    if (u.pathname === '/liveview.jpg') {
      if (!freezeDuplicateFrame) frameSeq += 1;
      const jpeg = makeFakeJpeg((frameSeq % 200) + 1, 700 + (frameSeq % 10));
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length });
      res.end(jpeg);
      return;
    }
    if (u.pathname.startsWith('/image/')) {
      const name = decodeURIComponent(u.pathname.slice('/image/'.length));
      const img = images.get(name);
      if (img) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img.length });
        res.end(img);
        return;
      }
    }
    res.writeHead(404);
    res.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        setCameras(text) {
          camerasText = text;
        },
        setFreezeDuplicate(flag) {
          freezeDuplicateFrame = flag;
        },
        stats() {
          return { liveViewShowCount, liveViewHideCount, captureCommands: [...captureCommands] };
        },
        close() {
          return new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

test('DSLR adapter reports camera list readiness, deduplicates frames, waits for new lastcaptured, and resumes Nikon D5000 Live View', async () => {
  const mock = await startMockDigiCamControl();
  const adapter = createDslrAdapter({
    dslrApiUrl: mock.url,
    dslrCaptureMode: 'CaptureNoAf',
    minFrameIntervalMs: 15,
    idleHideMs: 500,
  });

  try {
    // 1. Readiness detects Nikon D5000
    const r1 = await adapter.checkReady();
    assert.equal(r1.ready, true);
    assert.equal(r1.webserverReachable, true);
    assert.equal(r1.cameraConnected, true);
    assert.deepEqual(r1.cameras, ['D5000']);

    // 2. When no camera attached, webserverReachable=true but ready=false
    mock.setCameras('');
    const r2 = await adapter.checkReady();
    assert.equal(r2.webserverReachable, true);
    assert.equal(r2.cameraConnected, false);
    assert.equal(r2.ready, false);
    mock.setCameras('D5000\n');

    // 3. Subscribe to live view -> receives unique frames & skips duplicates
    const received = [];
    const unsub = adapter.subscribeLiveView((buf) => received.push(buf));
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(received.length >= 2, `expected >= 2 live frames, got ${received.length}`);
    assert.ok(mock.stats().liveViewShowCount >= 1);

    const beforeFreezeCount = received.length;
    mock.setFreezeDuplicate(true);
    await new Promise((r) => setTimeout(r, 100));
    const lvStats = adapter.getLiveViewStats();
    assert.ok(lvStats.framesSkippedDuplicate >= 1, 'duplicate frames should be skipped');
    assert.ok(received.length <= beforeFreezeCount + 1);
    mock.setFreezeDuplicate(false);

    // 4. capturePhoto waits for lastcaptured to change from DSC_0001 -> DSC_0002 & re-opens Live View
    const showsBeforeCapture = mock.stats().liveViewShowCount;
    const shot = await adapter.capturePhoto();
    assert.equal(shot.source, 'digicamcontrol-full');
    assert.equal(shot.filename, 'DSC_0002.JPG');
    assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
    const decoded = Buffer.from(shot.dataUrl.split(',')[1], 'base64');
    assert.equal(decoded.length, 3200, 'must return new DSC_0002.JPG, not stale DSC_0001.JPG');
    assert.deepEqual(mock.stats().captureCommands, ['CaptureNoAf']);
    assert.ok(
      mock.stats().liveViewShowCount > showsBeforeCapture,
      'must re-send LiveViewWnd_Show after capture for Nikon D5000',
    );

    // 5. Unsubscribing triggers idle LiveViewWnd_Hide
    unsub();
    await new Promise((r) => setTimeout(r, 650));
    assert.ok(mock.stats().liveViewHideCount >= 1, 'must close Live View when idle');
  } finally {
    adapter.destroy();
    await mock.close();
  }
});

test('Zero-dependency loopback Binary WebSocket streams live JPEG frames cleanly', async () => {
  const mock = await startMockDigiCamControl();
  const adapter = createDslrAdapter({
    dslrApiUrl: mock.url,
    minFrameIntervalMs: 15,
    idleHideMs: 500,
  });
  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wsHub = attachLiveViewWebSocket(httpServer, {
    getDslrAdapter: () => adapter,
  });

  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const { port } = httpServer.address();

  try {
    // Verify frame encoder for small (<126) and medium (>=126) payloads
    const smallFrame = encodeWsBinaryFrame(Buffer.from([0xff, 0xd8, 0x01]));
    assert.equal(smallFrame[0], 0x82);
    assert.equal(smallFrame[1], 3);

    const medFrame = encodeWsBinaryFrame(makeFakeJpeg(0x33, 500));
    assert.equal(medFrame[0], 0x82);
    assert.equal(medFrame[1], 126);
    assert.equal(medFrame.readUInt16BE(2), 500);

    // Perform real RFC 6455 loopback WebSocket handshake & receive binary JPEG frame
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    const { headersText, binaryPayload } = await new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          [
            'GET /ws/camera/liveview HTTP/1.1',
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Key: ${key}`,
            'Sec-WebSocket-Version: 13',
            '\r\n',
          ].join('\r\n'),
        );
      });

      let buf = Buffer.alloc(0);
      let headerEnd = -1;
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error('ws_test_timeout'));
      }, 3000);

      sock.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (headerEnd === -1) {
          headerEnd = buf.indexOf('\r\n\r\n');
          if (headerEnd === -1) return;
        }
        const frameBuf = buf.subarray(headerEnd + 4);
        if (frameBuf.length >= 4 && frameBuf[0] === 0x82) {
          let offset = 2;
          let len = frameBuf[1] & 0x7f;
          if (len === 126) {
            len = frameBuf.readUInt16BE(2);
            offset = 4;
          }
          if (frameBuf.length >= offset + len) {
            clearTimeout(timer);
            const payload = Buffer.from(frameBuf.subarray(offset, offset + len));
            const headersStr = buf.subarray(0, headerEnd).toString('utf8');
            sock.destroy();
            resolve({ headersText: headersStr, binaryPayload: payload });
          }
        }
      });

      sock.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.match(headersText, /^HTTP\/1\.1 101 Switching Protocols/);
    assert.ok(headersText.includes(`Sec-WebSocket-Accept: ${expectedAccept}`));
    assert.equal(binaryPayload[0], 0xff);
    assert.equal(binaryPayload[1], 0xd8);
    assert.ok(binaryPayload.length >= 700);
  } finally {
    wsHub.closeAll();
    adapter.destroy();
    await new Promise((r) => httpServer.close(() => r()));
    await mock.close();
  }
});

test('Diagnostics ignores Teams in DSLR USB mode, flags EOSUtility, and surfaces Nikon D5000 + no-camera hints', () => {
  const dslrConflicts = identifyCameraConflictProcesses(
    [
      { processName: 'ms-teams', pid: 5584 },
      { processName: 'CameraControl', pid: 1001 },
      { processName: 'EOSUtility3', pid: 2002 },
    ],
    'dslr',
  );
  assert.equal(dslrConflicts.length, 1);
  assert.equal(dslrConflicts[0].appLabel, 'Canon EOS Utility');

  const d5000WebrtcReport = analyzeHardwareSnapshot({
    cameraMode: 'webrtc',
    webcams: [],
    imagingDevices: [{ name: 'D5000', status: 'OK' }],
    printers: [{ name: 'FUJIFILM ASK-400', isDefault: true }],
  });
  const d5000Diag = d5000WebrtcReport.diagnosis.find((d) => d.code === 'dslr_usb_only_in_webrtc_mode');
  assert.ok(d5000Diag);
  assert.match(d5000Diag.fixHint, /D5000/);
  assert.match(d5000Diag.fixHint, /digiCamControl/);

  const noCamReport = analyzeHardwareSnapshot({
    cameraMode: 'dslr',
    dslrStatus: { ready: false, webserverReachable: true, cameraConnected: false, cameras: [] },
    printers: [{ name: 'FUJIFILM ASK-400', isDefault: true }],
  });
  assert.ok(noCamReport.diagnosis.some((d) => d.code === 'dslr_no_camera_attached'));
});
