import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';

interface TicketQrScannerProps {
  onDetected: (code: string) => void;
}

export function TicketQrScanner({ onDetected }: TicketQrScannerProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [camError, setCamError] = useState<string | null>(null);
  const detectedRef = useRef(false);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let rafId = 0;
    let stopped = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    async function start() {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
          audio: false,
        });
        if (stopped) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
        }

        const scan = () => {
          if (stopped || detectedRef.current) return;
          const v = videoRef.current;
          if (v && ctx && v.readyState === v.HAVE_ENOUGH_DATA && v.videoWidth > 0) {
            canvas.width = v.videoWidth;
            canvas.height = v.videoHeight;
            ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const result = jsQR(imgData.data, imgData.width, imgData.height);
            if (result && result.data) {
              detectedRef.current = true;
              onDetected(result.data.trim().toUpperCase());
              return;
            }
          }
          rafId = requestAnimationFrame(scan);
        };
        rafId = requestAnimationFrame(scan);
      } catch {
        setCamError('ไม่สามารถเปิดกล้องสแกน QR ได้ กรุณากรอกรหัสบัตรหรือใช้เครื่องสแกนบาร์โค้ด USB');
      }
    }

    start();
    return () => {
      stopped = true;
      cancelAnimationFrame(rafId);
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [onDetected]);

  if (camError) {
    return <div className="err-text">{camError}</div>;
  }

  return (
    <div
      style={{
        position: 'relative',
        width: '100%',
        maxWidth: 360,
        aspectRatio: '4/3',
        margin: '0 auto',
        borderRadius: 14,
        overflow: 'hidden',
        border: '2px solid rgba(255,255,255,0.25)',
        background: '#000',
      }}
    >
      <video ref={videoRef} playsInline muted style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
      <div
        style={{
          position: 'absolute',
          inset: '16%',
          border: '3px solid var(--kb-primary)',
          borderRadius: 12,
          pointerEvents: 'none',
        }}
      />
    </div>
  );
}
