import { Camera, Shield, Sparkles } from 'lucide-react';
import { formatBaht } from '../../../shared/format';
import type { BoothConfig, FrameItem } from '../../../shared/types';

const MASCOT_SRC = '/lobfon/mascot.png';

export interface LobfonWelcomeProps {
  config: BoothConfig;
  startingPriceSatang: number;
  showPriceBadge: boolean;
  touchAnywhereToStart: boolean;
  canStart: boolean;
  startBtnBg: string;
  startBtnFg: string;
  hardwareWarning?: string | null;
  showcaseFrames: FrameItem[];
  onStart: () => void;
}

export function LobfonWelcome({
  config,
  startingPriceSatang,
  showPriceBadge,
  touchAnywhereToStart,
  canStart,
  startBtnBg,
  startBtnFg,
  hardwareWarning,
  showcaseFrames,
  onStart,
}: LobfonWelcomeProps) {
  return (
    <div
      className="lf-welcome"
      style={{ cursor: touchAnywhereToStart && canStart ? 'pointer' : 'default' }}
      onClick={() => {
        if (touchAnywhereToStart && canStart) onStart();
      }}
    >
      <div className="lf-welcome-left" onClick={(e) => e.stopPropagation()}>
        <div className="lf-welcome-brand-row">
          <img src={MASCOT_SRC} alt="" className="lf-mascot lf-mascot-welcome" />
          <div>
            <div className="lf-eyebrow">01 / หลบฝน</div>
            <h1 className="lf-welcome-title">{config.welcome.title || 'หลบฝนกันไหม?'}</h1>
            {config.welcome.subtitle && <p className="lf-welcome-sub">{config.welcome.subtitle}</p>}
          </div>
        </div>

        <ul className="lf-welcome-highlights">
          <li>Pixel retro · Pop art · Japanese kawaii</li>
          <li>เลือกกรอบ → สแกนจ่าย → ถ่าย 3 ช็อต → รับรูป</li>
          <li>PromptPay / คูปอง / บัตรคิว</li>
        </ul>

        {showPriceBadge && startingPriceSatang > 0 && (
          <span className="welcome-price-pill lf-price-pill">
            <Sparkles size={15} />
            <span>
              เริ่มต้น <strong>{formatBaht(startingPriceSatang)}</strong>
            </span>
          </span>
        )}

        {(config.security?.snapshotOnSessionEnabled || config.security?.snapshotOnAbandonEnabled) && (
          <span className="pdpa-pill">
            <Shield size={13} />
            <span>{config.security.noticeText || 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ'}</span>
          </span>
        )}
      </div>

      <div className="lf-welcome-right" onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          className="btn lg welcome-cta-pulse lf-welcome-cta"
          style={{ background: startBtnBg, color: startBtnFg }}
          disabled={!canStart}
          onClick={onStart}
        >
          <Camera size={26} /> {config.welcome.startButtonText || 'เริ่มถ่ายรูปเลย'} →
        </button>
        {touchAnywhereToStart && canStart && <div className="welcome-tap-hint">TAP ANYWHERE TO START</div>}
        {hardwareWarning && <div className="lf-warn-banner">แจ้งเตือน: {hardwareWarning}</div>}
        {!canStart && <div className="err-text">ยังไม่ได้ตั้งค่าหมวดหมู่หรือกรอบรูปใน Admin Dashboard</div>}

        {showcaseFrames.length > 0 && (
          <div className="lf-welcome-journey-preview" aria-hidden="true">
            {showcaseFrames.slice(0, 3).map((f) => (
              <div key={f.id} className="lf-mini-frame">
                {f.overlayUrl ? <img src={f.overlayUrl} alt="" /> : <span>{f.name}</span>}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
