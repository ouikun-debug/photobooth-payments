import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, SwitchCamera } from 'lucide-react';
import { bridgeApi } from '../api';
import { reportKioskEvent } from '../utils/telemetry';
import type { BoothConfig } from '../../../shared/types';

interface CaptureStudioProps {
  totalShots: number;
  retakeIndex: number | null;
  existingPhotos: string[];
  studioConfig: BoothConfig['studio'];
  onComplete: (photos: string[]) => void;
}

export function CaptureStudio({
  totalShots,
  retakeIndex,
  existingPhotos,
  studioConfig,
  onComplete,
}: CaptureStudioProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [cameraIdx, setCameraIdx] = useState(0);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [flash, setFlash] = useState(false);
  const [currentShot, setCurrentShot] = useState(retakeIndex !== null ? retakeIndex : 0);
  const [statusText, setStatusText] = useState('เตรียมพร้อมหน้ากล้อง...');
  const [error, setError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);

  const photosRef = useRef<string[]>([...existingPhotos]);
  const runningRef = useRef(false);

  // Enumerate cameras for WebRTC / Hybrid live view
  useEffect(() => {
    if (studioConfig.cameraMode === 'dslr') return;
    navigator.mediaDevices
      .enumerateDevices()
      .then((list) => {
        const cams = list.filter((d) => d.kind === 'videoinput');
        setDevices(cams);
      })
      .catch(() => {});
  }, [studioConfig.cameraMode]);

  // Attach active WebRTC stream
  useEffect(() => {
    if (studioConfig.cameraMode === 'dslr') return;
    let stream: MediaStream | null = null;
    let cancelled = false;

    async function openCamera() {
      setError(null);
      try {
        const activeDevice = devices[cameraIdx];
        stream = await navigator.mediaDevices.getUserMedia({
          video: activeDevice?.deviceId
            ? { deviceId: { exact: activeDevice.deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 } }
            : { facingMode: 'user', width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'getUserMedia_failed';
        setError('ไม่พบกล้อง WebRTC หรือไม่ได้รับอนุญาตเข้าถึงกล้อง');
        reportKioskEvent({
          category: 'camera',
          severity: 'critical',
          code: 'camera_lost',
          message: `ไม่สามารถเปิดกล้อง WebRTC ได้: ${msg}`,
        });
      }
    }

    openCamera();
    return () => {
      cancelled = true;
      if (stream) stream.getTracks().forEach((t) => t.stop());
    };
  }, [cameraIdx, devices, studioConfig.cameraMode]);

  const grabSingleFrame = useCallback(async (): Promise<string> => {
    if (studioConfig.cameraMode === 'dslr' || studioConfig.cameraMode === 'hybrid') {
      try {
        const res = await bridgeApi<{ dataUrl: string }>('/api/camera/capture', {
          method: 'POST',
          body: '{}',
        });
        return res.dataUrl;
      } catch (err) {
        if (studioConfig.cameraMode === 'dslr') throw err;
        // Hybrid mode gracefully falls back to WebRTC frame if DSLR trigger unavailable
      }
    }

    const v = videoRef.current;
    if (!v || v.videoWidth === 0) throw new Error('camera_not_ready');
    const canvas = document.createElement('canvas');
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('canvas_unavailable');
    // Mirror horizontally to match preview
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.92);
  }, [studioConfig.cameraMode]);

  const runCaptureSequence = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setCapturing(true);
    setError(null);

    try {
      const indicesToShoot =
        retakeIndex !== null ? [retakeIndex] : Array.from({ length: totalShots }, (_, idx) => idx);

      for (let step = 0; step < indicesToShoot.length; step += 1) {
        const slotIdx = indicesToShoot[step];
        setCurrentShot(slotIdx);
        setStatusText(
          retakeIndex !== null
            ? `กำลังถ่ายซ่อมรูปที่ ${slotIdx + 1}`
            : `รูปที่ ${slotIdx + 1} จาก ${totalShots} — มองกล้องแล้วยิ้มเลย!`,
        );

        // Auto multi-camera switch between shots when configured
        if (studioConfig.multiCameraMode === 'auto' && devices.length > 1 && step > 0) {
          setCameraIdx((prev) => (prev + 1) % devices.length);
          await new Promise((r) => setTimeout(r, 700));
        }

        const secs = Math.max(1, studioConfig.countdownSeconds || 3);
        for (let t = secs; t >= 1; t -= 1) {
          setCountdown(t);
          await new Promise((r) => setTimeout(r, 1000));
        }
        setCountdown(null);
        setFlash(true);
        const photoDataUrl = await grabSingleFrame();
        photosRef.current[slotIdx] = photoDataUrl;
        await new Promise((r) => setTimeout(r, 180));
        setFlash(false);

        if (step < indicesToShoot.length - 1) {
          setStatusText('เยี่ยมมาก! เตรียมท่าต่อไป...');
          await new Promise((r) => setTimeout(r, 1100));
        }
      }

      onComplete([...photosRef.current]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ถ่ายรูปไม่สำเร็จ กรุณาลองใหม่');
      runningRef.current = false;
      setCapturing(false);
    }
  }, [devices.length, grabSingleFrame, onComplete, retakeIndex, studioConfig, totalShots]);

  // Auto-start capture 1.2s after camera opens
  useEffect(() => {
    const timer = setTimeout(() => {
      runCaptureSequence();
    }, 1200);
    return () => clearTimeout(timer);
  }, [runCaptureSequence]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: 1, minHeight: 0 }}>
      <div className="between">
        <div>
          <h2 style={{ margin: 0, fontSize: 24 }}>{statusText}</h2>
          <div style={{ opacity: 0.78, fontSize: 15 }}>
            ช่องรูป #{currentShot + 1} / {totalShots}
          </div>
        </div>
        <div className="row">
          {studioConfig.multiCameraMode === 'manual' && devices.length > 1 && (
            <button
              type="button"
              className="btn secondary"
              onClick={() => setCameraIdx((i) => (i + 1) % devices.length)}
            >
              <SwitchCamera size={20} /> สลับมุมกล้อง ({cameraIdx + 1}/{devices.length})
            </button>
          )}
          {!capturing && (
            <button type="button" className="btn" onClick={runCaptureSequence}>
              <Camera size={20} /> ถ่ายใหม่
            </button>
          )}
        </div>
      </div>

      {error && <div className="err-text">{error}</div>}

      <div className="studio-stage">
        {studioConfig.cameraMode !== 'dslr' ? (
          <video ref={videoRef} playsInline muted className="studio-video" />
        ) : (
          <div style={{ textAlign: 'center', padding: 32 }}>
            <Camera size={72} />
            <h2>โหมดกล้อง DSLR USB</h2>
            <p>มองไปที่เลนส์กล้องด้านหน้า</p>
          </div>
        )}
        {countdown !== null && <div className="countdown-badge">{countdown}</div>}
        {flash && <div className="flash-overlay" />}
      </div>
    </div>
  );
}
