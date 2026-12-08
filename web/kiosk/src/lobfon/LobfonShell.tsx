import type { ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { KioskScreenName } from '../utils/inactivity';
import { LOBFON_JOURNEY, lobfonJourneyIndex } from './journey';

export interface LobfonShellProps {
  screen: KioskScreenName;
  brandName: string;
  children: ReactNode;
  onHome?: () => void;
  showHome?: boolean;
  eyebrow?: string;
  title?: string;
  subtitle?: string;
}

export function LobfonShell({
  screen,
  brandName,
  children,
  onHome,
  showHome = true,
  eyebrow,
  title,
  subtitle,
}: LobfonShellProps) {
  const activeIdx = lobfonJourneyIndex(screen);

  return (
    <div className="lf-shell">
      <header className="lf-topbar">
        <div className="lf-brand-lockup">
          <strong className="lf-brand-name">LOB FON / {brandName || 'หลบฝน PHOTOBOOTH'}</strong>
        </div>
        {activeIdx >= 0 && (
          <nav className="lf-journey" aria-label="ขั้นตอนการใช้งาน">
            {LOBFON_JOURNEY.map((step, idx) => (
              <span
                key={step.id}
                className={`lf-journey-chip ${idx === activeIdx ? 'active' : idx < activeIdx ? 'done' : ''}`}
              >
                {step.label}
              </span>
            ))}
          </nav>
        )}
        {showHome && onHome ? (
          <button type="button" className="btn secondary lf-home-btn" onClick={onHome}>
            <ArrowLeft size={18} /> หน้าหลัก
          </button>
        ) : (
          <div className="lf-home-spacer" />
        )}
      </header>

      {(eyebrow || title || subtitle) && (
        <div className="lf-page-head">
          {eyebrow && <div className="lf-eyebrow">{eyebrow}</div>}
          {title && <h1 className="lf-page-title">{title}</h1>}
          {subtitle && <p className="lf-page-sub">{subtitle}</p>}
        </div>
      )}

      <div className="lf-stage">{children}</div>

      <footer className="lf-footer">
        <span>LOB FON · TAKE A LITTLE MEMORY HOME</span>
        <span className="lf-cloud-motif" aria-hidden="true">
          ☁
        </span>
      </footer>
    </div>
  );
}
