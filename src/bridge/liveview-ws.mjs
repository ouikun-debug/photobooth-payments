import crypto from 'node:crypto';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * Encode a raw Buffer as a server-to-client RFC 6455 Binary WebSocket frame (opcode 0x2, FIN=1, unmasked).
 */
export function encodeWsBinaryFrame(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x82; // FIN + binary opcode
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x82;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x82;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function encodeWsControlFrame(opcode, payload = Buffer.alloc(0)) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.allocUnsafe(2);
  header[0] = 0x80 | (opcode & 0x0f);
  header[1] = Math.min(125, buf.length);
  return Buffer.concat([header, buf.subarray(0, 125)]);
}

function isLoopbackRemoteAddress(addr) {
  if (!addr) return false;
  const norm = String(addr).toLowerCase();
  return norm === '127.0.0.1' || norm === '::1' || norm === '::ffff:127.0.0.1';
}

/**
 * Attach a zero-dependency loopback-only Binary WebSocket stream at `/ws/camera/liveview`.
 * Drops intermediate frames whenever the socket has queued bytes (`writableLength > 0`)
 * so display latency stays locked to a single frame with zero stutter/queue buildup.
 */
export function attachLiveViewWebSocket(
  server,
  { getDslrAdapter, beforeSubscribe = null, pathPrefix = '/ws/camera/liveview' },
) {
  const activeSockets = new Set();

  function onUpgrade(req, socket) {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== pathPrefix) {
      socket.destroy();
      return;
    }

    if (!isLoopbackRemoteAddress(socket.remoteAddress)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    const upgradeHdr = String(req.headers.upgrade || '').toLowerCase();
    if (!wsKey || upgradeHdr !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const adapter = typeof getDslrAdapter === 'function' ? getDslrAdapter() : null;
    if (!adapter || typeof adapter.subscribeLiveView !== 'function') {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(`${String(wsKey).trim()}${WS_MAGIC_GUID}`)
      .digest('base64');

    try {
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15_000);
    } catch {
      // ignore
    }

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    );

    activeSockets.add(socket);

    let closed = false;
    let droppedFrames = 0;
    let unsubscribe = () => {};

    const startFanout = () => {
      if (closed || socket.destroyed) return;
      unsubscribe = adapter.subscribeLiveView((jpegBuffer) => {
        if (closed || socket.destroyed || !socket.writable) return;
        // Backpressure drop-oldest: never queue frames behind an un-flushed TCP write
        if (socket.writableLength > 0) {
          droppedFrames += 1;
          return;
        }
        try {
          socket.write(encodeWsBinaryFrame(jpegBuffer));
        } catch {
          cleanup();
        }
      });
    };

    if (typeof beforeSubscribe === 'function') {
      Promise.resolve()
        .then(() => beforeSubscribe())
        .catch(() => {})
        .finally(() => startFanout());
    } else {
      startFanout();
    }

    const pingTimer = setInterval(() => {
      if (closed || socket.destroyed) return;
      try {
        socket.write(encodeWsControlFrame(0x9));
      } catch {
        cleanup();
      }
    }, 15_000);
    pingTimer.unref?.();

    function cleanup() {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      activeSockets.delete(socket);
      try {
        unsubscribe();
      } catch {
        // ignore
      }
      if (!socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
    }

    socket.on('data', (chunk) => {
      // Minimal RFC 6455 control frame handling (Close 0x8, Ping 0x9)
      if (!chunk || chunk.length < 2) return;
      const opcode = chunk[0] & 0x0f;
      if (opcode === 0x8) {
        try {
          socket.write(encodeWsControlFrame(0x8));
        } catch {
          // ignore
        }
        cleanup();
      } else if (opcode === 0x9) {
        try {
          socket.write(encodeWsControlFrame(0xa));
        } catch {
          cleanup();
        }
      }
    });

    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', cleanup);
    socket.droppedFrames = () => droppedFrames;
  }

  server.on('upgrade', onUpgrade);

  return {
    activeCount: () => activeSockets.size,
    closeAll() {
      server.off('upgrade', onUpgrade);
      for (const sock of activeSockets) {
        try {
          sock.write(encodeWsControlFrame(0x8));
        } catch {
          // ignore
        }
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      activeSockets.clear();
    },
  };
}
