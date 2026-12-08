import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, SwitchCamera } from 'lucide-react';
import { bridgeApi } from '../api';
import { reportKioskEvent } from '../utils/telemetry';
import { playCountdownBeep, playShutterSound } from '../utils/sound';
import { notifyKioskActivity } from '../utils/inactivity';
import { DslrLiveViewCanvas } from './DslrLiveViewCanvas';
import type { BoothConfig } from '../../../shared/types';

interface CaptureStudioProps {
  totalShots: number;
  retakeIndex: number | null;
  existingPhotos: string[];
  studioConfig: BoothConfig['studio'];
  soundEnabled?: boolean;
  onComplete: (photos: string[]) => void;
  variant?: 'default' | 'lobfon';
}

/** Max wait for first DSLR Live View frame before starting countdown (booth never stalls forever). */
export const DSLR_FIRST_FRAME_MAX_WAIT_MS = 4000;

/** Brief hold on the finishing overlay before handing off to review. */
export const CAPTURE_FINISHING_HOLD_MS = 300;

export type CaptureProcessingPhase = 'idle' | 'saving' | 'finishing';

/** Guest-facing copy for capture processing overlays (exported for tests). */
export function captureProcessingLabel(phase: CaptureProcessingPhase): string | null {
  if (phase === 'saving') return 'กำลังบันทึกช็อต…';
  if (phase === 'finishing') return 'กำลังเตรียมหน้ารีวิว…';
  return null;
}

export function shouldUseDslrLiveView({
  cameraMode,
  webcamCount,
  webrtcFailed,
}: {
  cameraMode: BoothConfig['studio']['cameraMode'];
  webcamCount: number;
  webrtcFailed: boolean;
}): boolean {
  if (cameraMode === 'dslr') return true;
  if (cameraMode === 'hybrid') return webcamCount === 0 || webrtcFailed;
  return false;
}

/** Poll until `readyRef` is true or `maxWaitMs` elapses. Exported for unit tests. */
export async function waitForCameraReady(
  readyRef: { current: boolean },
  maxWaitMs = DSLR_FIRST_FRAME_MAX_WAIT_MS,
  pollMs = 50,
): Promise<'ready' | 'timeout'> {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  while (!readyRef.current && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return readyRef.current ? 'ready' : 'timeout';
}

export function CaptureStudio({
  totalShots,
  retakeIndex,
  existingPhotos,
  studioConfig,
  soundEnabled = true,
  onComplete,
  variant = 'default',
}: CaptureStudioProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [devicesChecked, setDevicesChecked] = useState(studioConfig.cameraMode !== 'hybrid');
  const [useDslrLiveView, setUseDslrLiveView] = useState(studioConfig.cameraMode === 'dslr');
  const [cameraIdx, setCameraIdx] = useState(0);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [flash, setFlash] = useState(false);
  const [shotPreview, setShotPreview] = useState<string | null>(null);
  const [currentShot, setCurrentShot] = useState(retakeIndex !== null ? retakeIndex : 0);
  const [capturedThumbs, setCapturedThumbs] = useState<string[]>([...existingPhotos]);
  const [statusText, setStatusText] = useState('จัดท่าให้เป๊ะ แล้วมองกล้องเลย ✨');
  const [error, setError] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [processingPhase, setProcessingPhase] = useState<CaptureProcessingPhase>('idle');

  const photosRef = useRef<string[]>([...existingPhotos]);
  const runningRef = useRef(false);
  const dslrReadyRef = useRef(studioConfig.cameraMode !== 'dslr');
  const useDslrLiveViewRef = useRef(useDslrLiveView);
  useDslrLiveViewRef.current = useDslrLiveView;

  // Keep DSLR live-view mode synchronized if studioConfig.cameraMode changes
  useEffect(() => {
    if (studioConfig.cameraMode === 'dslr') {
      setUseDslrLiveView(true);
      setDevicesChecked(true);
      setError(null);
      dslrReadyRef.current = false;
    } else if (studioConfig.cameraMode === 'webrtc') {
      setUseDslrLiveView(false);
      setDevicesChecked(true);
      dslrReadyRef.current = true;
    } else {
      setUseDslrLiveView(false);
      setDevicesChecked(false);
      dslrReadyRef.current = true;
    }
  }, [studioConfig.cameraMode]);

  // Enumerate cameras for WebRTC / Hybrid live view; auto-fallback to DSLR Live View in hybrid mode when 0 webcams
  useEffect(() => {
    if (studioConfig.cameraMode === 'dslr') return;
    let cancelled = false;
    if (!navigator.mediaDevices?.enumerateDevices) {
      if (studioConfig.cameraMode === 'hybrid') {
        setUseDslrLiveView(true);
        dslrReadyRef.current = false;
        setError(null);
      }
      setDevicesChecked(true);
      return;
    }
    navigator.mediaDevices
      .enumerateDevices()
      .then((list) => {
        if (cancelled) return;
        const cams = list.filter((d) => d.kind === 'videoinput');
        setDevices(cams);
        if (
          shouldUseDslrLiveView({
            cameraMode: studioConfig.cameraMode,
            webcamCount: cams.length,
            webrtcFailed: false,
          })
        ) {
          setUseDslrLiveView(true);
          dslrReadyRef.current = false;
          setError(null);
        }
        setDevicesChecked(true);
      })
      .catch(() => {
        if (cancelled) return;
        if (studioConfig.cameraMode === 'hybrid') {
          setUseDslrLiveView(true);
          dslrReadyRef.current = false;
          setError(null);
        }
        setDevicesChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [studioConfig.cameraMode]);

  // Attach active WebRTC stream (skipped whenever DSLR Live View is active)
  useEffect(() => {
    if (studioConfig.cameraMode === 'dslr' || useDslrLiveView) return;
    if (studioConfig.cameraMode === 'hybrid' && !devicesChecked) return;
    let stream: MediaStream | null = null;
    let cancelled = false;

    async function openCamera() {
      setError(null);
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('mediaDevices_unavailable');
        }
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
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : 'getUserMedia_failed';
        if (
          shouldUseDslrLiveView({
            cameraMode: studioConfig.cameraMode,
            webcamCount: devices.length,
            webrtcFailed: true,
          })
        ) {
          setUseDslrLiveView(true);
          dslrReadyRef.current = false;
          setError(null);
          reportKioskEvent({
            category: 'camera',
            severity: 'info',
            code: 'hybrid_fallback_dslr_liveview',
            message: `โหมด Hybrid สลับไปใช้ภาพสด DSLR Live View อัตโนมัติ (${msg})`,
          });
          return;
        }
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
  }, [cameraIdx, devices, devicesChecked, studioConfig.cameraMode, useDslrLiveView]);

  const grabSingleFrame = useCallback(async (): Promise<string> => {
    if (studioConfig.cameraMode === 'dslr' || studioConfig.cameraMode === 'hybrid') {
      try {
        const res = await bridgeApi<{ dataUrl: string }>('/api/camera/capture', {
          method: 'POST',
          body: '{}',
        });
        return res.dataUrl;
      } catch (err) {
        if (studioConfig.cameraMode === 'dslr' || useDslrLiveView) throw err;
        // Hybrid mode gracefully falls back to WebRTC frame if DSLR trigger unavailable and webcam is active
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
  }, [studioConfig.cameraMode, useDslrLiveView]);

  const runCaptureSequence = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    setCapturing(true);
    setError(null);
    setShotPreview(null);

    try {
      const indicesToShoot =
        retakeIndex !== null ? [retakeIndex] : Array.from({ length: totalShots }, (_, idx) => idx);

      for (let step = 0; step < indicesToShoot.length; step += 1) {
        const slotIdx = indicesToShoot[step];
        setCurrentShot(slotIdx);
        setShotPreview(null);
        setStatusText(
          retakeIndex !== null
            ? `กำลังถ่ายซ่อมช็อตที่ ${slotIdx + 1} — พร้อมนะ!`
            : `ช็อตที่ ${slotIdx + 1} / ${totalShots} — มองเลนส์แล้วยิ้มเลย!`,
        );

        // Auto multi-camera switch between shots when configured
        if (studioConfig.multiCameraMode === 'auto' && devices.length > 1 && step > 0) {
          setCameraIdx((prev) => (prev + 1) % devices.length);
          await new Promise((r) => setTimeout(r, 700));
        }

        // Gate Shot 1 (and hybrid→DSLR) countdown on first Live View frame so guests never count over "กำลังเปิด…"
        if (useDslrLiveViewRef.current && (step === 0 || !dslrReadyRef.current)) {
          setStatusText('กำลังเปิดภาพสดจากกล้อง DSLR…');
          const ready = await waitForCameraReady(dslrReadyRef, DSLR_FIRST_FRAME_MAX_WAIT_MS);
          if (ready === 'timeout') {
            reportKioskEvent({
              category: 'camera',
              severity: 'warn',
              code: 'dslr_liveview_first_frame_timeout',
              message: `เริ่มนับถอยหลังหลังรอ Live View ${DSLR_FIRST_FRAME_MAX_WAIT_MS}ms โดยยังไม่มีเฟรม`,
            });
          }
          setStatusText(
            retakeIndex !== null
              ? `กำลังถ่ายซ่อมช็อตที่ ${slotIdx + 1} — พร้อมนะ!`
              : `ช็อตที่ ${slotIdx + 1} / ${totalShots} — มองเลนส์แล้วยิ้มเลย!`,
          );
        }

        const secs = Math.max(1, studioConfig.countdownSeconds || 3);
        for (let t = secs; t >= 1; t -= 1) {
          setCountdown(t);
          playCountdownBeep(t, soundEnabled);
          await new Promise((r) => setTimeout(r, 1000));
        }
        setCountdown(null);

        // Short white flash + saving spinner while DSLR/WebRTC capture resolves (flash CSS uses forwards so it stays transparent).
        setFlash(true);
        setProcessingPhase('saving');
        setStatusText(captureProcessingLabel('saving') || 'กำลังบันทึกช็อต…');
        notifyKioskActivity();
        playShutterSound(soundEnabled);
        const photoDataUrl = await grabSingleFrame();
        notifyKioskActivity();
        photosRef.current[slotIdx] = photoDataUrl;
        setCapturedThumbs([...photosRef.current]);

        // Cross-fade: flash out → hold captured preview ~700ms while LV resumes under the hood.
        await new Promise((r) => setTimeout(r, 150));
        setFlash(false);
        setProcessingPhase('idle');
        setShotPreview(photoDataUrl);
        setStatusText(slotIdx === 0 ? 'เก็บช็อตที่ 1 แล้ว ✓' : `เก็บช็อตที่ ${slotIdx + 1} แล้ว ✓`);
        await new Promise((r) => setTimeout(r, 700));
        setShotPreview(null);

        if (step < indicesToShoot.length - 1) {
          setStatusText('สวยมาก! เปลี่ยนท่าช็อตถัดไปเลย...');
          await new Promise((r) => setTimeout(r, 400));
        }
      }

      setProcessingPhase('finishing');
      setStatusText(captureProcessingLabel('finishing') || 'กำลังเตรียมหน้ารีวิว…');
      await new Promise((r) => setTimeout(r, CAPTURE_FINISHING_HOLD_MS));
      onComplete([...photosRef.current]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ถ่ายรูปไม่สำเร็จ กรุณาลองใหม่');
      runningRef.current = false;
      setCapturing(false);
      setFlash(false);
      setProcessingPhase('idle');
      setShotPreview(null);
    }
  }, [devices.length, grabSingleFrame, onComplete, retakeIndex, soundEnabled, studioConfig, totalShots]);

  // Auto-start capture shortly after mount; DSLR sequence itself waits for first frame.
  useEffect(() => {
    const timer = setTimeout(() => {
      runCaptureSequence();
    }, 400);
    return () => clearTimeout(timer);
  }, [runCaptureSequence]);

  const handleFirstFrame = useCallback(() => {
    dslrReadyRef.current = true;
  }, []);

  const isLobfon = variant === 'lobfon';
  const shotLabel = `ช็อตที่ ${Math.min(currentShot + 1, totalShots)} / ${totalShots}`;

  const liveViewNode = useDslrLiveView ? (
    <DslrLiveViewCanvas className="studio-video" mirror stopOnUnmount onFirstFrame={handleFirstFrame} />
  ) : (
    <video ref={videoRef} playsInline muted className="studio-video" />
  );

  const processingLabel = captureProcessingLabel(processingPhase);

  const stageOverlays = (
    <>
      {countdown !== null && (
        <div key={countdown} className={isLobfon ? 'lf-countdown-bubble' : 'countdown-ring'}>
          {isLobfon ? countdown : <span className="countdown-num">{countdown}</span>}
        </div>
      )}
      {shotPreview && (
        <img
          src={shotPreview}
          alt=""
          className="shot-freeze-preview"
          style={{ transform: useDslrLiveView ? 'scaleX(-1)' : undefined }}
        />
      )}
      {flash && <div className="flash-overlay" />}
      {processingLabel && (
        <div className="capture-processing-overlay" role="status" aria-live="polite">
          <div className="capture-processing-spinner" aria-hidden />
          <p>{processingLabel}</p>
        </div>
      )}
    </>
  );

  if (isLobfon) {
    return (
      <div className="lf-capture-v2">
        <div className="lf-cam-stage">
          {liveViewNode}
          <div className="lf-cam-meta left">
            <span className="lf-cam-dot" /> CAMERA / ภาพตัวอย่าง
          </div>
          <div className="lf-cam-meta right">มองกล้องด้านบน ↑</div>
          <div className="lf-vf vf-tl" />
          <div className="lf-vf vf-tr" />
          <div className="lf-vf vf-bl" />
          <div className="lf-vf vf-br" />
          {stageOverlays}
          <div className="lf-cam-hint">ยืนให้อยู่กลางภาพ แล้วโพสได้เลย</div>
        </div>

        <aside className="lf-capture-side">
          <span className="lf-section-chip soft">03 / กำลังถ่ายรูป</span>
          <h1 className="lf-screen-title">{shotLabel}</h1>
          <p className="lf-screen-sub">{statusText || 'เปลี่ยนท่าได้เลย!'}</p>
          {error && <div className="err-text">{error}</div>}

          <div className="lf-shot-cards">
            {Array.from({ length: totalShots }, (_, idx) => {
              const done = Boolean(capturedThumbs[idx]);
              const active = idx === currentShot && !done;
              let title = `รอถ่ายช็อตที่ ${idx + 1}`;
              let sub = 'ยังไม่ต้องออกจากตู้';
              if (done) {
                title = idx === 0 ? 'เก็บช็อตแรกแล้ว ✓' : `เก็บช็อตที่ ${idx + 1} แล้ว ✓`;
                sub = idx < totalShots - 1 ? 'เตรียมโพสถัดไป' : 'ครบแล้ว';
              } else if (active) {
                title = countdown !== null ? 'กำลังนับถอยหลัง' : 'กำลังเตรียมถ่าย';
                sub = 'มองกล้องไว้นะ';
              } else if (idx === totalShots - 1) {
                title = 'รอถ่ายช็อตสุดท้าย';
              }
              return (
                <div key={idx} className={`lf-shot-card ${active ? 'active' : ''} ${done ? 'done' : ''}`}>
                  <strong>{title}</strong>
                  <span>{sub}</span>
                </div>
              );
            })}
          </div>

          {(studioConfig.multiCameraMode === 'manual' && devices.length > 1) || !capturing ? (
            <div className="lf-capture-controls">
              {studioConfig.multiCameraMode === 'manual' && devices.length > 1 && (
                <button
                  type="button"
                  className="lf-btn-secondary sm"
                  onClick={() => setCameraIdx((i) => (i + 1) % devices.length)}
                >
                  <SwitchCamera size={18} /> สลับมุมกล้อง ({cameraIdx + 1}/{devices.length})
                </button>
              )}
              {!capturing && (
                <button type="button" className="lf-btn-primary sm" onClick={runCaptureSequence}>
                  <Camera size={18} /> ถ่ายใหม่
                </button>
              )}
            </div>
          ) : null}
        </aside>

        <div className="lf-capture-foot">
          <p>อีกนิดเดียว! ถ่ายครบแล้วไปเลือกรูปสวย ๆ กัน</p>
          <div className="lf-shot-dots">
            {Array.from({ length: totalShots }, (_, idx) => (
              <span
                key={idx}
                className={`lf-dot ${capturedThumbs[idx] ? 'done' : ''} ${idx === currentShot ? 'active' : ''}`}
              />
            ))}
            <span className="lf-dot-label">
              {Math.min(currentShot + 1, totalShots)} / {totalShots}
            </span>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="capture-shell">
      <div className="studio-body">
        <div className="studio-stage">
          {liveViewNode}

          <div className="vf-corner vf-tl" />
          <div className="vf-corner vf-tr" />
          <div className="vf-corner vf-bl" />
          <div className="vf-corner vf-br" />

          {stageOverlays}
        </div>

        <div className="panel studio-sidebar">
          <div>
            <div className="kiosk-eyebrow">
              SHOT {currentShot + 1} OF {totalShots}
            </div>
            <h2 style={{ margin: '4px 0 0', fontSize: 20, lineHeight: 1.3 }}>{statusText}</h2>
            {error && <div className="err-text">{error}</div>}
          </div>

          <div className="shot-rail">
            {Array.from({ length: totalShots }, (_, idx) => {
              const thumb = capturedThumbs[idx];
              const isCurrent = idx === currentShot;
              return (
                <div
                  key={idx}
                  className={`shot-rail-slot ${isCurrent ? 'active' : ''} ${thumb ? 'done' : ''}`}
                >
                  {thumb ? (
                    <img src={thumb} alt={`Shot ${idx + 1}`} />
                  ) : (
                    <span className="shot-rail-num">0{idx + 1}</span>
                  )}
                </div>
              );
            })}
          </div>

          {(studioConfig.multiCameraMode === 'manual' && devices.length > 1) || !capturing ? (
            <div style={{ display: 'grid', gap: 8, marginTop: 'auto' }}>
              {studioConfig.multiCameraMode === 'manual' && devices.length > 1 && (
                <button
                  type="button"
                  className="btn secondary"
                  style={{ width: '100%' }}
                  onClick={() => setCameraIdx((i) => (i + 1) % devices.length)}
                >
                  <SwitchCamera size={18} /> สลับมุมกล้อง ({cameraIdx + 1}/{devices.length})
                </button>
              )}
              {!capturing && (
                <button type="button" className="btn" style={{ width: '100%' }} onClick={runCaptureSequence}>
                  <Camera size={18} /> ถ่ายใหม่
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
