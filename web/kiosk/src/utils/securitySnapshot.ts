/**
 * Opt-in low-resolution security snapshot capture for PDPA-compliant kiosk auditing.
 * - Only runs when explicitly enabled in BoothConfig.security.
 * - Captures a single 480px JPEG frame, releases the camera immediately, and uploads
 *   non-blockingly through the local Booth Bridge (/api/security-snapshot).
 */

export type SecuritySnapshotTrigger = 'session_start' | 'payment_abandoned' | 'idle_timeout';

let inFlight = false;

export async function captureSecuritySnapshot(
  trigger: SecuritySnapshotTrigger,
  options: { orderId?: string | null; frameId?: string | null; note?: string } = {},
): Promise<void> {
  if (inFlight) return;
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;

  inFlight = true;
  let stream: MediaStream | null = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 360 }, facingMode: 'user' },
      audio: false,
    });
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('video_timeout')), 2500);
      video.onloadedmetadata = () => {
        window.clearTimeout(timer);
        video.play().then(resolve).catch(reject);
      };
      video.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('video_error'));
      };
    });

    // Brief warm-up for auto-exposure
    await new Promise((r) => window.setTimeout(r, 180));

    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 360;
    const targetW = Math.min(480, vw);
    const targetH = Math.max(180, Math.round((vh / vw) * targetW));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, targetW, targetH);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.62);

    await fetch('/api/security-snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trigger,
        imageDataUrl: dataUrl,
        orderId: options.orderId || null,
        frameId: options.frameId || null,
        note: options.note || '',
      }),
    }).catch(() => {});
  } catch {
    // Never interrupt guest flow if camera is unavailable or busy
  } finally {
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    inFlight = false;
  }
}
