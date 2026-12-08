import { FormEvent } from 'react';
import { Mail } from 'lucide-react';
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
  onSendEmail,
  onDone,
}: LobfonResultProps) {
  return (
    <div className="lf-result">
      <div className="lf-result-preview panel">
        {finalComposite && (
          <img src={finalComposite} alt="Final Photo" className="strip-reveal result-preview-img" />
        )}
        <img src={MASCOT_SRC} alt="" className="lf-mascot lf-mascot-result" />
      </div>

      <div className="lf-result-panel panel">
        <div className="lf-eyebrow">04 / รับรูป</div>
        <h2>เสร็จแล้ว!</h2>
        <p>สแกน QR รับรูป{finalGif ? 'และ GIF' : ''} ทันที</p>

        {resultError && <div className="err-text">{resultError}</div>}

        {sessionResult?.qrDataUrl ? (
          <div className="qr-box lf-qr-box">
            <img src={sessionResult.qrDataUrl} alt="Download QR" />
          </div>
        ) : sessionResult?.queued ? (
          <div className="err-text">อินเทอร์เน็ตขัดข้องชั่วคราว บันทึกรูปไว้ในคิวอัปโหลดแล้ว</div>
        ) : (
          <div>กำลังอัปโหลดไฟล์และสร้าง QR ดาวน์โหลด...</div>
        )}

        {config.download.emailEnabled && emailConfigured && sessionResult?.sessionId && (
          <form onSubmit={onSendEmail} className="lf-email-form">
            <label>
              <Mail size={16} /> ส่งลิงก์เข้าอีเมล
            </label>
            <div className="row">
              <input
                type="email"
                className="input-lg"
                style={{ flex: 1 }}
                value={guestEmail}
                onChange={(e) => setGuestEmail(e.target.value)}
                placeholder="your@email.com"
                required
              />
              <button type="submit" className="btn" disabled={emailSending}>
                {emailSending ? 'กำลังส่ง...' : 'ส่งเมล'}
              </button>
            </div>
            {emailStatus && <div className="lf-email-status">{emailStatus}</div>}
          </form>
        )}

        <button type="button" className="btn lg secondary" style={{ width: '100%' }} onClick={onDone}>
          เสร็จสิ้น / กลับหน้าหลัก {idleCountdown > 0 ? `(${idleCountdown}s)` : ''}
        </button>
      </div>
    </div>
  );
}
