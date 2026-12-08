import { useEffect, useRef, useState } from 'react';
import { Camera } from 'lucide-react';

export interface LiveViewMetrics {
  transport: 'ws' | 'mjpeg' | 'connecting';
  fps: number;
  decodeMs: number;
  hasFrame: boolean;
}

interface DslrLiveViewCanvasProps {
  className?: string;
  mirror?: boolean;
  stopOnUnmount?: boolean;
  showMetricsOverlay?: boolean;
  onMetrics?: (metrics: LiveViewMetrics) => void;
  /** Fires once when the first decoded Live View frame is painted. */
  onFirstFrame?: () => void;
}

function paintCover(
  ctx: CanvasRenderingContext2D,
  bmp: ImageBitmap,
  canvasW: number,
  canvasH: number,
  mirror: boolean,
) {
  const scale = Math.max(canvasW / bmp.width, canvasH / bmp.height);
  const drawW = bmp.width * scale;
  const drawH = bmp.height * scale;
  const dx = (canvasW - drawW) / 2;
  const dy = (canvasH - drawH) / 2;
  ctx.save();
  if (mirror) {
    ctx.setTransform(-1, 0, 0, 1, canvasW, 0);
    ctx.drawImage(bmp, canvasW - dx - drawW, dy, drawW, drawH);
  } else {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(bmp, dx, dy, drawW, drawH);
  }
  ctx.restore();
}

/**
 * Real-time DSLR Live View renderer.
 * - Primary transport: Loopback Binary WebSocket (`/ws/camera/liveview`)
 *   with 1-slot drop-oldest decoding via off-main-thread `createImageBitmap`
 *   and VSync-locked `requestAnimationFrame` Canvas painting (cover/full-bleed).
 * - Holds the last clean frame during shutter clicks (zero black flicker).
 * - Automatic fallback to `/api/camera/liveview.mjpg` if WebSocket cannot connect.
 */
export function DslrLiveViewCanvas({
  className = 'studio-video',
  mirror = true,
  stopOnUnmount = true,
  showMetricsOverlay = false,
  onMetrics,
  onFirstFrame,
}: DslrLiveViewCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [fallbackMjpeg, setFallbackMjpeg] = useState(false);
  const [mjpegSeed] = useState(() => Date.now());
  const [hasFrame, setHasFrame] = useState(false);
  const [metrics, setMetrics] = useState<LiveViewMetrics>({
    transport: 'connecting',
    fps: 0,
    decodeMs: 0,
    hasFrame: false,
  });

  const onMetricsRef = useRef(onMetrics);
  onMetricsRef.current = onMetrics;
  const onFirstFrameRef = useRef(onFirstFrame);
  onFirstFrameRef.current = onFirstFrame;
  const firstFrameNotifiedRef = useRef(false);

  useEffect(() => {
    if (fallbackMjpeg) return;

    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let rafId = 0;

    let latestRaw: ArrayBuffer | null = null;
    let decoding = false;
    let pendingBitmap: ImageBitmap | null = null;
    let lastBitmap: ImageBitmap | null = null;
    let receivedAnyFrame = false;
    let wsFailures = 0;

    const frameTimes: number[] = [];
    const decodeSamples: number[] = [];

    function publishMetrics(transport: LiveViewMetrics['transport']) {
      const now = performance.now();
      while (frameTimes.length > 0 && frameTimes[0] < now - 1500) {
        frameTimes.shift();
      }
      while (decodeSamples.length > 30) {
        decodeSamples.shift();
      }
      let fps = 0;
      if (frameTimes.length >= 2) {
        const span = Math.max(0.25, (now - frameTimes[0]) / 1000);
        fps = Math.round((frameTimes.length / span) * 10) / 10;
      }
      const decodeMs =
        decodeSamples.length > 0
          ? Math.round(decodeSamples.reduce((a, b) => a + b, 0) / decodeSamples.length)
          : 0;
      const next: LiveViewMetrics = {
        transport,
        fps,
        decodeMs,
        hasFrame: receivedAnyFrame,
      };
      setMetrics(next);
      onMetricsRef.current?.(next);
    }

    async function drainDecodeQueue() {
      if (decoding || cancelled) return;
      decoding = true;
      try {
        while (latestRaw && !cancelled) {
          const raw = latestRaw;
          latestRaw = null;
          const t0 = performance.now();
          const blob = new Blob([raw], { type: 'image/jpeg' });
          let bmp: ImageBitmap | null = null;
          try {
            bmp = await createImageBitmap(blob);
          } catch {
            continue;
          }
          if (cancelled) {
            bmp.close();
            return;
          }
          decodeSamples.push(performance.now() - t0);
          if (pendingBitmap) {
            pendingBitmap.close();
          }
          pendingBitmap = bmp;
        }
      } finally {
        decoding = false;
      }
    }

    function syncCanvasBackingStore(canvas: HTMLCanvasElement) {
      const wrap = wrapRef.current;
      const cssW = Math.max(2, Math.round(wrap?.clientWidth || canvas.clientWidth || 640));
      const cssH = Math.max(2, Math.round(wrap?.clientHeight || canvas.clientHeight || 480));
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const nextW = Math.round(cssW * dpr);
      const nextH = Math.round(cssH * dpr);
      if (canvas.width !== nextW || canvas.height !== nextH) {
        canvas.width = nextW;
        canvas.height = nextH;
        return true;
      }
      return false;
    }

    function paintLoop() {
      if (cancelled) return;
      const canvas = canvasRef.current;
      if (canvas) {
        const resized = syncCanvasBackingStore(canvas);
        if (pendingBitmap) {
          if (lastBitmap) lastBitmap.close();
          lastBitmap = pendingBitmap;
          pendingBitmap = null;
          frameTimes.push(performance.now());
          if (!receivedAnyFrame) {
            receivedAnyFrame = true;
            setHasFrame(true);
            if (!firstFrameNotifiedRef.current) {
              firstFrameNotifiedRef.current = true;
              onFirstFrameRef.current?.();
            }
            if (fallbackTimer) {
              clearTimeout(fallbackTimer);
              fallbackTimer = null;
            }
          }
        }
        if (lastBitmap) {
          const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
          if (ctx) {
            if (resized) {
              ctx.fillStyle = '#0b0d12';
              ctx.fillRect(0, 0, canvas.width, canvas.height);
            }
            paintCover(ctx, lastBitmap, canvas.width, canvas.height, mirror);
          }
        }
      }
      rafId = requestAnimationFrame(paintLoop);
    }

    rafId = requestAnimationFrame(paintLoop);

    const metricsTimer = setInterval(() => {
      if (!cancelled) {
        publishMetrics(ws && ws.readyState === WebSocket.OPEN ? 'ws' : 'connecting');
      }
    }, 600);

    function connect() {
      if (cancelled) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${window.location.host}/ws/camera/liveview`;
      try {
        ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
      } catch {
        setFallbackMjpeg(true);
        return;
      }

      if (!receivedAnyFrame && !fallbackTimer) {
        fallbackTimer = setTimeout(() => {
          if (!cancelled && !receivedAnyFrame) {
            setFallbackMjpeg(true);
          }
        }, 4500);
      }

      ws.onmessage = (ev) => {
        if (cancelled) return;
        if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 200) {
          // Drop-oldest: overwrite any older undecoded buffer immediately
          latestRaw = ev.data;
          void drainDecodeQueue();
        }
      };

      ws.onerror = () => {
        wsFailures += 1;
        if (wsFailures >= 2 && !receivedAnyFrame) {
          setFallbackMjpeg(true);
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        wsFailures += 1;
        if (wsFailures >= 3 && !receivedAnyFrame) {
          setFallbackMjpeg(true);
          return;
        }
        reconnectTimer = setTimeout(connect, 600);
      };
    }

    connect();

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      clearInterval(metricsTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (pendingBitmap) {
        pendingBitmap.close();
        pendingBitmap = null;
      }
      if (lastBitmap) {
        lastBitmap.close();
        lastBitmap = null;
      }
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      if (stopOnUnmount) {
        void fetch('/api/camera/liveview/stop', { method: 'POST', keepalive: true }).catch(() => {});
      }
    };
  }, [fallbackMjpeg, mirror, stopOnUnmount]);

  if (fallbackMjpeg) {
    return (
      <div ref={wrapRef} className="dslr-lv-wrap">
        <img
          src={`/api/camera/liveview.mjpg?t=${mjpegSeed}`}
          alt="DSLR Live View"
          className={className}
          style={{
            transform: mirror ? 'scaleX(-1)' : undefined,
            objectFit: 'cover',
            width: '100%',
            height: '100%',
            position: 'absolute',
            inset: 0,
          }}
          onLoad={() => {
            if (!firstFrameNotifiedRef.current) {
              firstFrameNotifiedRef.current = true;
              setHasFrame(true);
              onFirstFrameRef.current?.();
            }
          }}
        />
        {showMetricsOverlay && <div className="dslr-lv-metrics">MJPEG Fallback</div>}
      </div>
    );
  }

  return (
    <div ref={wrapRef} className="dslr-lv-wrap">
      <canvas ref={canvasRef} className={`${className} dslr-lv-canvas`} />
      <div className={`dslr-lv-loading ${hasFrame ? 'is-ready' : ''}`} aria-hidden={hasFrame}>
        <Camera size={56} />
        <h2>กำลังเปิดภาพสดจากกล้อง DSLR…</h2>
        <p>มองไปที่เลนส์กล้องด้านหน้า</p>
      </div>
      {showMetricsOverlay && (
        <div className="dslr-lv-metrics" style={{ color: metrics.fps >= 15 ? '#4ade80' : '#facc15' }}>
          {metrics.hasFrame
            ? `Real-Time WS · ${metrics.fps.toFixed(1)} fps · decode ${metrics.decodeMs} ms`
            : 'กำลังเชื่อมต่อ Live View…'}
        </div>
      )}
    </div>
  );
}
