import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {
  createDslrAdapter,
  createPreferredDslrAdapter,
  createHeadlessDslrAdapter,
  normalizeDslrProvider,
  DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS,
  DIGICAM_LIVEVIEW_WINDOW_PS,
  hideDigiCamLiveViewOsWindows,
  startDigiCamLiveViewCloakWatcher,
} from '../src/bridge/camera-dslr.mjs';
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
    if (
      cmd === 'Capture' ||
      cmd === 'CaptureNoAf' ||
      cmd === 'LiveView_Capture' ||
      cmd === 'LiveView_CaptureNoAf'
    ) {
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
    assert.deepEqual(mock.stats().captureCommands, ['LiveView_CaptureNoAf']);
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

test('Raw TCP DSLR client handles digiCamControl 2.1.6.0 (Griffin.Networking) duplicate Content-Length, chunked encoding, Keep-Alive reuse & stale socket retry', async () => {
  let connectionCount = 0;
  let requestCount = 0;
  let frameSeq = 0;
  let lastCaptured = 'DSC_0100.JPG';
  let dropNextReusedOnce = false;
  let chunkedCameraList = false;
  const fullImg = makeFakeJpeg(0x77, 4096);

  function writeGriffinResponse(socket, bodyBuf, contentType = 'text/html;charset=utf-8') {
    // Exact wire signature emitted by digiCamControl 2.1.6.0 (Griffin.Networking):
    // duplicate Content-Length headers which Node 22 llhttp strictly rejects!
    const head =
      `HTTP/1.1 200 Okey dokie\r\n` +
      `Content-Type: ${contentType}\r\n` +
      `Content-Length: ${bodyBuf.length}\r\n` +
      `Connection: Keep-Alive\r\n` +
      `X-Powered-By: Griffin.Networking (http://github.com/jgauffin/griffin.networking)\r\n` +
      `Content-Length: ${bodyBuf.length}\r\n` +
      `\r\n`;
    socket.write(Buffer.concat([Buffer.from(head, 'ascii'), bodyBuf]));
  }

  function writeChunkedResponse(socket, bodyBuf) {
    const half = Math.max(1, Math.floor(bodyBuf.length / 2));
    const p1 = bodyBuf.subarray(0, half);
    const p2 = bodyBuf.subarray(half);
    const head =
      `HTTP/1.1 200 OK\r\n` +
      `Content-Type: text/plain;charset=utf-8\r\n` +
      `Transfer-Encoding: chunked\r\n` +
      `Connection: keep-alive\r\n` +
      `\r\n`;
    socket.write(
      Buffer.concat([
        Buffer.from(head, 'ascii'),
        Buffer.from(`${p1.length.toString(16)}\r\n`, 'ascii'),
        p1,
        Buffer.from('\r\n', 'ascii'),
        Buffer.from(`${p2.length.toString(16)}\r\n`, 'ascii'),
        p2,
        Buffer.from('\r\n0\r\n\r\n', 'ascii'),
      ]),
    );
  }

  const rawServer = net.createServer((socket) => {
    connectionCount += 1;
    let reqCountOnSocket = 0;
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (true) {
        const endIdx = buf.indexOf('\r\n\r\n');
        if (endIdx === -1) break;
        const headText = buf.subarray(0, endIdx).toString('ascii');
        buf = buf.subarray(endIdx + 4);
        requestCount += 1;
        reqCountOnSocket += 1;

        if (dropNextReusedOnce && reqCountOnSocket > 1) {
          dropNextReusedOnce = false;
          socket.destroy();
          return;
        }

        const firstLine = headText.split('\r\n')[0] || '';
        const reqPath = firstLine.split(' ')[1] || '/';
        const u = new URL(reqPath, 'http://127.0.0.1');
        const slc = u.searchParams.get('slc');
        const param1 = u.searchParams.get('param1');
        const cmd = u.searchParams.get('CMD');

        if (slc === 'list' && param1 === 'cameras') {
          const body = Buffer.from('2192699\n', 'utf8'); // 8 bytes, identical to LobFon Nikon D5000
          if (chunkedCameraList) {
            writeChunkedResponse(socket, body);
          } else {
            writeGriffinResponse(socket, body);
          }
        } else if (slc === 'get' && param1 === 'lastcaptured') {
          writeGriffinResponse(socket, Buffer.from(lastCaptured, 'utf8'));
        } else if (
          cmd === 'Capture' ||
          cmd === 'CaptureNoAf' ||
          cmd === 'LiveView_Capture' ||
          cmd === 'LiveView_CaptureNoAf'
        ) {
          setTimeout(() => {
            lastCaptured = 'DSC_0101.JPG';
          }, 80);
          writeGriffinResponse(socket, Buffer.from('OK', 'utf8'));
        } else if (cmd === 'LiveViewWnd_Show' || cmd === 'LiveViewWnd_Hide') {
          writeGriffinResponse(socket, Buffer.from('OK', 'utf8'));
        } else if (u.pathname === '/liveview.jpg') {
          frameSeq += 1;
          writeGriffinResponse(socket, makeFakeJpeg((frameSeq % 200) + 1, 750), 'image/jpeg');
        } else if (u.pathname === '/image/DSC_0101.JPG') {
          writeGriffinResponse(socket, fullImg, 'image/jpeg');
        } else {
          writeGriffinResponse(socket, Buffer.from('not found', 'utf8'));
        }
      }
    });
  });

  await new Promise((resolve) => rawServer.listen(0, '127.0.0.1', resolve));
  const { port } = rawServer.address();
  const adapter = createDslrAdapter({
    dslrApiUrl: `http://127.0.0.1:${port}`,
    dslrCaptureMode: 'CaptureNoAf',
    minFrameIntervalMs: 15,
    idleHideMs: 500,
  });

  try {
    // 1. Duplicate Content-Length on /?slc=list&param1=cameras works cleanly (would throw HPE_UNEXPECTED_CONTENT_LENGTH in node:http)
    const ready = await adapter.checkReady();
    assert.equal(ready.ready, true);
    assert.equal(ready.webserverReachable, true);
    assert.equal(ready.cameraConnected, true);
    assert.deepEqual(ready.cameras, ['2192699']);

    // 2. Transfer-Encoding: chunked works cleanly too
    chunkedCameraList = true;
    const readyChunked = await adapter.checkReady();
    assert.equal(readyChunked.ready, true);
    assert.deepEqual(readyChunked.cameras, ['2192699']);
    chunkedCameraList = false;

    // 3. Stale idle Keep-Alive socket drop transparently retries once on a fresh TCP socket
    dropNextReusedOnce = true;
    const readyAfterReset = await adapter.checkReady();
    assert.equal(readyAfterReset.ready, true);
    assert.deepEqual(readyAfterReset.cameras, ['2192699']);

    // 4. Live View streams multiple frames reusing Keep-Alive sockets (far more requests than TCP connections)
    const frames = [];
    const unsub = adapter.subscribeLiveView((f) => frames.push(f));
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(frames.length >= 2, `expected >= 2 live frames over raw TCP, got ${frames.length}`);
    assert.ok(
      requestCount > connectionCount,
      `expected Keep-Alive reuse (requests=${requestCount}, connections=${connectionCount})`,
    );

    // 5. Full-res JPEG capture with duplicate Content-Length downloads cleanly
    const shot = await adapter.capturePhoto();
    assert.equal(shot.source, 'digicamcontrol-full');
    assert.equal(shot.filename, 'DSC_0101.JPG');
    const decoded = Buffer.from(shot.dataUrl.split(',')[1], 'base64');
    assert.equal(decoded.length, fullImg.length);

    unsub();
  } finally {
    adapter.destroy();
    await new Promise((r) => rawServer.close(() => r()));
  }
});

test('Nikon D5000 + digiCamControl 2.1.6.0: filters "-" lastcaptured, uses LiveView_Capture with fallback, retries full-res, and falls back to /preview.jpg', async () => {
  let lastCaptured = '-';
  let fullResCallsFor16 = 0;
  let fullResAlwaysEmpty = false;
  let rejectNoAf = false;
  const requestedPaths = [];
  const captureCommands = [];
  const img16 = makeFakeJpeg(0x44, 5120);
  const preview16k = makeFakeJpeg(0x55, 16384);

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    requestedPaths.push(u.pathname + u.search);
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
      res.end('D5000\n');
      return;
    }
    if (cmd === 'LiveViewWnd_Show' || cmd === 'LiveViewWnd_Hide') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    if (cmd === 'LiveView_CaptureNoAf') {
      captureCommands.push(cmd);
      if (rejectNoAf) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Unknown command');
        return;
      }
      setTimeout(() => {
        lastCaptured = 'DSC_0017.jpg';
      }, 60);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    if (cmd === 'LiveView_Capture' || cmd === 'Capture') {
      captureCommands.push(cmd);
      const nextFile =
        cmd === 'LiveView_Capture' ? (rejectNoAf ? 'DSC_0017.jpg' : 'DSC_0016.jpg') : 'DSC_0018.jpg';
      setTimeout(() => {
        lastCaptured = nextFile;
      }, 80);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    if (u.pathname === '/liveview.jpg') {
      const frame = makeFakeJpeg(0x21, 750);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': frame.length });
      res.end(frame);
      return;
    }
    if (u.pathname === '/image/DSC_0016.jpg') {
      fullResCallsFor16 += 1;
      if (fullResCallsFor16 < 3) {
        // Simulate 0-byte file while camera is still writing to disk
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': 0 });
        res.end(Buffer.alloc(0));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img16.length });
      res.end(img16);
      return;
    }
    if (u.pathname === '/image/DSC_0017.jpg') {
      if (fullResAlwaysEmpty) {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': 0 });
        res.end(Buffer.alloc(0));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img16.length });
      res.end(img16);
      return;
    }
    if (u.pathname === '/image/DSC_0018.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': img16.length });
      res.end(img16);
      return;
    }
    if (u.pathname === '/preview.jpg') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': preview16k.length });
      res.end(preview16k);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Live View active + Capture mode + initial lastcaptured="-" -> uses LiveView_Capture, never requests /image/-, retries full-res until valid JPEG
  const adapter1 = createDslrAdapter({
    dslrApiUrl: baseUrl,
    dslrCaptureMode: 'Capture',
    minFrameIntervalMs: 20,
    idleHideMs: 500,
  });
  try {
    const unsub1 = adapter1.subscribeLiveView(() => {});
    await new Promise((r) => setTimeout(r, 80));
    const shot1 = await adapter1.capturePhoto();
    assert.equal(shot1.source, 'digicamcontrol-full');
    assert.equal(shot1.filename, 'DSC_0016.jpg');
    assert.equal(Buffer.from(shot1.dataUrl.split(',')[1], 'base64').length, img16.length);
    assert.equal(fullResCallsFor16, 3, 'must retry full-res JPEG download inside polling loop');
    assert.ok(!requestedPaths.some((p) => p.includes('/image/-')), 'must never download /image/-');
    assert.deepEqual(captureCommands, ['LiveView_Capture']);
    unsub1();
  } finally {
    adapter1.destroy();
  }

  // 2. Live View active + CaptureNoAf unsupported -> falls back to LiveView_Capture, and when full-res stays empty falls back to /preview.jpg (NOT /image/preview.jpg)
  rejectNoAf = true;
  fullResAlwaysEmpty = true;
  captureCommands.length = 0;
  const adapter2 = createDslrAdapter({
    dslrApiUrl: baseUrl,
    dslrCaptureMode: 'CaptureNoAf',
    minFrameIntervalMs: 20,
    idleHideMs: 500,
  });
  try {
    const unsub2 = adapter2.subscribeLiveView(() => {});
    await new Promise((r) => setTimeout(r, 80));
    const shot2 = await adapter2.capturePhoto();
    assert.equal(shot2.source, 'digicamcontrol-preview');
    assert.equal(shot2.filename, 'DSC_0017.jpg');
    assert.equal(Buffer.from(shot2.dataUrl.split(',')[1], 'base64').length, preview16k.length);
    assert.deepEqual(captureCommands, ['LiveView_CaptureNoAf', 'LiveView_Capture']);
    assert.ok(requestedPaths.includes('/preview.jpg'), 'must use /preview.jpg fallback');
    assert.ok(!requestedPaths.includes('/image/preview.jpg'), 'must never use broken /image/preview.jpg');
    unsub2();
  } finally {
    adapter2.destroy();
  }

  // 3. Live View NOT active (no subscribers) -> triggers plain /?CMD=Capture
  captureCommands.length = 0;
  const adapter3 = createDslrAdapter({
    dslrApiUrl: baseUrl,
    dslrCaptureMode: 'Capture',
    minFrameIntervalMs: 20,
    idleHideMs: 500,
  });
  try {
    const shot3 = await adapter3.capturePhoto();
    assert.equal(shot3.source, 'digicamcontrol-full');
    assert.equal(shot3.filename, 'DSC_0018.jpg');
    assert.deepEqual(captureCommands, ['Capture']);
  } finally {
    adapter3.destroy();
    await new Promise((r) => server.close(() => r()));
  }
});

test('hideDigiCamLiveViewOsWindows no-ops off Windows and PowerShell script targets Live view windows only', async () => {
  assert.match(DIGICAM_LIVEVIEW_WINDOW_PS, /Live view/i);
  assert.match(DIGICAM_LIVEVIEW_WINDOW_PS, /CameraControl/);
  assert.match(DIGICAM_LIVEVIEW_WINDOW_PS, /ShowWindow/);
  assert.match(DIGICAM_LIVEVIEW_WINDOW_PS, /SetWindowPos/);
  assert.match(DIGICAM_LIVEVIEW_WINDOW_PS, /WS_EX_TOOLWINDOW/);
  assert.match(DIGICAM_LIVEVIEW_WINDOW_PS, /SetForegroundWindow/);
  assert.doesNotMatch(DIGICAM_LIVEVIEW_WINDOW_PS, /LiveViewWnd_Hide/);

  const skipped = await hideDigiCamLiveViewOsWindows({ platform: 'darwin' });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.hidden, 0);

  const calls = [];
  const mocked = await hideDigiCamLiveViewOsWindows({
    platform: 'win32',
    execFileImpl: async (file, args, opts) => {
      calls.push({ file, args, opts });
      return { stdout: '2\n', stderr: '' };
    },
  });
  assert.equal(mocked.ok, true);
  assert.equal(mocked.skipped, false);
  assert.equal(mocked.hidden, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.equal(calls[0].opts.windowsHide, true);
  assert.ok(calls[0].args.includes(DIGICAM_LIVEVIEW_WINDOW_PS));
});

test('startDigiCamLiveViewCloakWatcher bursts Hide loop without LiveViewWnd_Hide', async () => {
  assert.match(DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS, /Start-Sleep -Milliseconds 40/);
  assert.match(DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS, /\$max = 80/);
  assert.match(DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS, /\[PbLvHide\]::Hide\(\)/);
  assert.doesNotMatch(DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS, /LiveViewWnd_Hide/);

  const skipped = startDigiCamLiveViewCloakWatcher({ platform: 'darwin' });
  assert.equal(skipped.ok, true);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.started, false);

  const spawnCalls = [];
  const started = startDigiCamLiveViewCloakWatcher({
    platform: 'win32',
    spawnImpl: (file, args, opts) => {
      spawnCalls.push({ file, args, opts });
      return { unref() {} };
    },
  });
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].file, 'powershell.exe');
  assert.equal(spawnCalls[0].opts.windowsHide, true);
  assert.equal(spawnCalls[0].opts.detached, true);
  assert.ok(spawnCalls[0].args.includes(DIGICAM_LIVEVIEW_CLOAK_WATCHER_PS));
});

test('LiveViewWnd_Show schedules OS Live View window hide + cloak watcher without calling LiveViewWnd_Hide', async () => {
  const mock = await startMockDigiCamControl();
  const hideCalls = [];
  const cloakCalls = [];
  const adapter = createDslrAdapter({
    dslrApiUrl: mock.url,
    minFrameIntervalMs: 20,
    idleHideMs: 500,
    platform: 'win32',
    liveViewWindowHideDelayMs: 0,
    liveViewWindowRehideMs: 0,
    hideLiveViewWindow: async (opts) => {
      hideCalls.push(opts);
      return { ok: true, skipped: false, hidden: 1 };
    },
    startLiveViewCloakWatcher: (opts) => {
      cloakCalls.push(opts);
      return { ok: true, skipped: false, started: true };
    },
  });
  try {
    const unsub = adapter.subscribeLiveView(() => {});
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(mock.stats().liveViewShowCount >= 1);
    assert.ok(hideCalls.length >= 1, 'must hide digiCamControl Live view OS window after Show');
    assert.ok(cloakCalls.length >= 1, 'must start burst cloak watcher around LiveViewWnd_Show');
    assert.equal(hideCalls[0].platform, 'win32');
    assert.equal(
      mock.stats().liveViewHideCount,
      0,
      'must not stop LV via LiveViewWnd_Hide while viewers exist',
    );
    assert.ok(adapter.getLiveViewStats().osWindowHideCount >= 1);
    unsub();
  } finally {
    adapter.destroy();
    await mock.close();
  }
});

function startMockHeadlessDaemon() {
  let frameSeq = 0;
  let liveViewActive = false;
  let captureCount = 0;
  const cameras = [{ name: 'D5000', brand: 'Nikon', serial: 'TEST123' }];

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'GET' && (u.pathname === '/health' || u.pathname === '/')) {
      const body = JSON.stringify({
        ok: true,
        daemon: 'pb-camera-daemon',
        backend: 'digicam_devices',
        nativeReady: true,
        cameraConnected: true,
        cameras,
        liveViewActive,
        fps: liveViewActive ? 12.5 : 0,
        seq: frameSeq,
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    if (method === 'POST' && u.pathname === '/liveview/start') {
      liveViewActive = true;
      const body = JSON.stringify({ ok: true, liveViewActive: true });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(body);
      return;
    }
    if (method === 'POST' && u.pathname === '/liveview/stop') {
      liveViewActive = false;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (method === 'GET' && u.pathname === '/liveview.jpg') {
      if (!liveViewActive) {
        res.writeHead(204);
        res.end();
        return;
      }
      frameSeq += 1;
      const jpeg = makeFakeJpeg((frameSeq % 200) + 1, 720 + (frameSeq % 8));
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': jpeg.length,
        'X-Frame-Seq': String(frameSeq),
      });
      res.end(jpeg);
      return;
    }
    if (method === 'POST' && u.pathname === '/capture') {
      captureCount += 1;
      const jpeg = makeFakeJpeg(0x44, 2800);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length });
      res.end(jpeg);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((r, j) => {
            server.close((err) => (err ? j(err) : r()));
          }),
        stats: () => ({ frameSeq, liveViewActive, captureCount }),
      });
    });
  });
}

test('normalizeDslrProvider maps auto/headless/digicamcontrol aliases', () => {
  assert.equal(normalizeDslrProvider('auto'), 'auto');
  assert.equal(normalizeDslrProvider('HEADLESS'), 'headless');
  assert.equal(normalizeDslrProvider('pb-camera-daemon'), 'headless');
  assert.equal(normalizeDslrProvider('digicam'), 'digicamcontrol');
  assert.equal(normalizeDslrProvider(''), 'auto');
});

test('createPreferredDslrAdapter auto prefers headless when :5514 /health is up', async () => {
  const headless = await startMockHeadlessDaemon();
  const digicam = await startMockDigiCamControl();
  const adapter = createPreferredDslrAdapter({
    dslrProvider: 'auto',
    dslrHeadlessUrl: headless.url,
    dslrApiUrl: digicam.url,
    minFrameIntervalMs: 20,
    idleHideMs: 400,
  });
  try {
    const ready = await adapter.checkReady();
    assert.equal(ready.dslrProvider, 'headless');
    assert.equal(ready.mode, 'headless');
    assert.equal(ready.ready, true);
    assert.equal(adapter.getProvider(), 'headless');

    const frames = [];
    const unsub = adapter.subscribeLiveView((buf) => frames.push(buf));
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(frames.length >= 1, 'headless LV must deliver JPEG frames');
    assert.ok(isJpegLike(frames[0]));
    unsub();

    const shot = await adapter.capturePhoto();
    assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);
    assert.equal(shot.source, 'dslr-headless');
    assert.ok(headless.stats().captureCount >= 1);
    assert.equal(
      digicam.stats().liveViewShowCount,
      0,
      'digiCam path must not be used when headless is healthy',
    );
  } finally {
    adapter.destroy();
    await headless.close();
    await digicam.close();
  }
});

test('createPreferredDslrAdapter auto falls back to digicamcontrol when headless is down', async () => {
  const digicam = await startMockDigiCamControl();
  const adapter = createPreferredDslrAdapter({
    dslrProvider: 'auto',
    dslrHeadlessUrl: 'http://127.0.0.1:1',
    dslrApiUrl: digicam.url,
    minFrameIntervalMs: 20,
    idleHideMs: 400,
    providerProbeCacheMsDigicam: 0,
    providerProbeCacheMsHeadless: 0,
    platform: 'darwin',
    hideLiveViewWindow: async () => ({ ok: true, skipped: true, hidden: 0 }),
    startLiveViewCloakWatcher: () => ({ ok: true, skipped: true, started: false }),
  });
  try {
    const ready = await adapter.checkReady();
    assert.equal(ready.dslrProvider, 'digicamcontrol');
    assert.equal(ready.mode, 'digicamcontrol');
    assert.equal(ready.ready, true);
    assert.equal(adapter.getProvider(), 'digicamcontrol');

    const unsub = adapter.subscribeLiveView(() => {});
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(digicam.stats().liveViewShowCount >= 1);
    unsub();
  } finally {
    adapter.destroy();
    await digicam.close();
  }
});

test('createPreferredDslrAdapter auto re-probes: upgrades digicam→headless and fails over headless→digicam', async () => {
  const digicam = await startMockDigiCamControl();
  let headless = null;
  const adapter = createPreferredDslrAdapter({
    dslrProvider: 'auto',
    dslrHeadlessUrl: 'http://127.0.0.1:1',
    dslrApiUrl: digicam.url,
    providerProbeCacheMsDigicam: 0,
    providerProbeCacheMsHeadless: 0,
    minFrameIntervalMs: 20,
    idleHideMs: 400,
    platform: 'darwin',
    hideLiveViewWindow: async () => ({ ok: true, skipped: true, hidden: 0 }),
    startLiveViewCloakWatcher: () => ({ ok: true, skipped: true, started: false }),
  });
  try {
    assert.equal((await adapter.checkReady()).dslrProvider, 'digicamcontrol');

    headless = await startMockHeadlessDaemon();
    // Rebuild preferred adapter against the live headless URL (simulates daemon appearing after Bridge boot).
    adapter.destroy();
    const providerChanges = [];
    const adapter2 = createPreferredDslrAdapter({
      dslrProvider: 'auto',
      dslrHeadlessUrl: headless.url,
      dslrApiUrl: digicam.url,
      providerProbeCacheMsDigicam: 0,
      providerProbeCacheMsHeadless: 0,
      minFrameIntervalMs: 20,
      idleHideMs: 400,
      onProviderChange: (info) => providerChanges.push(info),
    });
    try {
      assert.equal((await adapter2.checkReady()).dslrProvider, 'headless');
      // First selection is null → headless — must not notify (startup retries own that path).
      assert.equal(providerChanges.length, 0);

      await headless.close();
      headless = null;
      const afterDeath = await adapter2.checkReady();
      assert.equal(afterDeath.dslrProvider, 'digicamcontrol');
      assert.equal(adapter2.getProvider(), 'digicamcontrol');
      assert.equal(providerChanges.length, 1);
      assert.deepEqual(providerChanges[0], { previous: 'headless', next: 'digicamcontrol' });
    } finally {
      adapter2.destroy();
    }
  } finally {
    adapter.destroy();
    if (headless) await headless.close();
    await digicam.close();
  }
});

test('createHeadlessDslrAdapter start/frame/stop + capture JPEG', async () => {
  const mock = await startMockHeadlessDaemon();
  const adapter = createHeadlessDslrAdapter({
    dslrHeadlessUrl: mock.url,
    dslrCaptureMode: 'CaptureNoAf',
    minFrameIntervalMs: 15,
    idleHideMs: 300,
  });
  try {
    assert.equal(await adapter.startLiveView(), true);
    assert.equal(mock.stats().liveViewActive, true);
    const frame = await adapter.fetchLiveViewFrame();
    assert.ok(frame?.buffer);
    assert.ok(isJpegLike(frame.buffer));

    const shot = await adapter.capturePhoto();
    assert.equal(shot.source, 'dslr-headless');
    assert.match(shot.dataUrl, /^data:image\/jpeg;base64,/);

    await adapter.stopLiveView({ force: true });
    assert.equal(mock.stats().liveViewActive, false);
  } finally {
    adapter.destroy();
    await mock.close();
  }
});

function isJpegLike(buf) {
  return Buffer.isBuffer(buf) && buf.length > 200 && buf[0] === 0xff && buf[1] === 0xd8;
}
