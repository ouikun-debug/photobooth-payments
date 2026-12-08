import { FormEvent } from 'react';
import type { BoothConfig, SessionUploadResponse } from '../../../shared/types';

const MASCOT_SRC = '/lobfon/mascot.png';

export interface LobfonResultProps {
  config: BoothConfig;
  emailConfigured: boolean;
  finalComposite: string;
  finalGif: string | null;
  sessionResult: SessionUploadResponse | null;
  resultError: string | null;
  guestEmail: string;
  setGuestEmail: (v: string) => void;
  emailSending: boolean;
  emailStatus: string | null;
  idleCountdown: number;
  copies: number;
  printStatus: string;
  onSendEmail: (e: FormEvent) => void;
  onDone: () => void;
}

export function LobfonResult({
  config,
  emailConfigured,
  finalComposite,
  finalGif,
  sessionResult,
  resultError,
  guestEmail,
  setGuestEmail,
  emailSending,
  emailStatus,
  idleCountdown,
  copies,
  printStatus,
  onSendEmail,
  onDone,
}: LobfonResultProps) {
  const printLabel =
    printStatus === 'printed'
      ? `✓ พิมพ์เสร็จแล้ว`
      : printStatus === 'failed'
        ? 'พิมพ์ไม่สำเร็จ — รับไฟล์ได้'
        : printStatus === 'skipped'
          ? 'โหมดไฟล์ดิจิทัล'
          : 'กำลังจัดไฟล์…';

  return (
    <div className="lf-result-v2">
      <aside className="lf-result-left">
        <div className="lf-status-pill muted">{printLabel}</div>
        <h1 className="lf-screen-title">ฝนหยุดแล้ว แต่รอยยิ้มยังอยู่!</h1>
        <p className="lf-screen-sub">
          รับรูปพิมพ์ {copies} ใบที่ช่องด้านล่าง แล้วสแกนเก็บรูป{finalGif ? 'และ GIF' : ''} กลับบ้าน
        </p>
        <img src={MASCOT_SRC} alt="" className="lf-mascot-result-v2" />
        {idleCountdown > 0 && (
          <p className="lf-idle-line">
            กลับหน้าแรกอัตโนมัติใน {String(Math.floor(idleCountdown / 60)).padStart(2, '0')}:
            {String(idleCountdown % 60).padStart(2, '0')}
          </p>
        )}
      </aside>

      <section className="lf-result-card">
        <div className="lf-result-strip">
          {finalComposite ? (
            <img src={finalComposite} alt="Final" />
          ) : (
            <div className="lf-strip-placeholder">กำลังโหลดรูป…</div>
          )}
        </div>
        <div className="lf-result-qr">
          <h2>สแกนรับรูป{finalGif ? ' + GIF' : ''}</h2>
          {resultError && <div className="err-text">{resultError}</div>}
          {sessionResult?.qrDataUrl ? (
            <img src={sessionResult.qrDataUrl} alt="Download QR" className="lf-dl-qr" />
          ) : sessionResult?.queued ? (
            <div className="err-text">อินเทอร์เน็ตขัดข้อง — อยู่ในคิวอัปโหลดแล้ว</div>
          ) : (
            <div className="lf-qr-slot dashed">กำลังสร้าง QR…</div>
          )}
          <p className="lf-fineprint">อย่าลืมบันทึกก่อนกลับหน้าแรก</p>

          {config.download.emailEnabled && emailConfigured && sessionResult?.sessionId && (
            <form onSubmit={onSendEmail} className="lf-email-form">
              <input
                type="email"
                className="lf-input"
                value={guestEmail}
                onChange={(e) => setGuestEmail(e.target.value)}
                placeholder="ส่งลิงก์เข้าอีเมล"
                required
              />
              <button type="submit" className="lf-btn-secondary sm" disabled={emailSending}>
                {emailSending ? 'กำลังส่ง…' : 'ส่งเมล'}
              </button>
              {emailStatus && <div className="lf-fineprint">{emailStatus}</div>}
            </form>
          )}
        </div>
      </section>

      <div className="lf-result-cta">
        <button type="button" className="lf-btn-primary" onClick={onDone}>
          กลับหน้าแรก →
        </button>
      </div>
    </div>
  );
}
