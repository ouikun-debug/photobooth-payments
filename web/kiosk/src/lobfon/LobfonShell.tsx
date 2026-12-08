import type { ReactNode } from 'react';
import type { KioskScreenName } from '../utils/inactivity';
import { LOBFON_JOURNEY, LOBFON_PAGE, LOBFON_TAGLINE, lobfonJourneyIndex } from './journey';

export interface LobfonShellProps {
  screen: KioskScreenName;
  children: ReactNode;
  /** Hide journey chips on welcome */
  showJourney?: boolean;
  footerLeft?: ReactNode;
  footerRight?: ReactNode;
  showCloud?: boolean;
}

export function LobfonShell({
  screen,
  children,
  showJourney = true,
  footerLeft,
  footerRight,
  showCloud = true,
}: LobfonShellProps) {
  const activeIdx = lobfonJourneyIndex(screen);
  const page = LOBFON_PAGE[screen] || '';

  return (
    <div className="lf-shell">
      <header className="lf-chrome-top">
        <div className="lf-brand-block">
          <div className="lf-brand-title">
            LOB FON <span className="lf-brand-slash">/</span> หลบฝน PHOTOBOOTH
          </div>
          <div className="lf-brand-underline" aria-hidden="true" />
        </div>
        {showJourney && activeIdx >= 0 && (
          <nav className="lf-stepper" aria-label="ขั้นตอนการใช้งาน">
            {LOBFON_JOURNEY.map((step, idx) => (
              <div
                key={step.id}
                className={`lf-step ${idx === activeIdx ? 'active' : idx < activeIdx ? 'done' : ''}`}
              >
                <span className="lf-step-num">{step.num}</span>
                <span className="lf-step-label">{step.label}</span>
              </div>
            ))}
          </nav>
        )}
        {showCloud && (
          <div className="lf-cloud-art" aria-hidden="true">
            <svg width="88" height="64" viewBox="0 0 88 64" fill="none">
              <path
                d="M22 28c0-8 6-14 14-14 3 0 6 1 8 3 2-6 8-10 15-10 9 0 16 7 16 16 0 1 0 2-.2 3H78c5 0 9 4 9 9s-4 9-9 9H20c-6 0-11-5-11-11s5-11 11-11c.7 0 1.3.1 2 .2z"
                stroke="#102A9A"
                strokeWidth="2.5"
                fill="#fff"
              />
              <path d="M28 52v8M38 50v10M48 52v8" stroke="#102A9A" strokeWidth="2.5" strokeLinecap="round" />
              <path d="M58 38c0-9 7-16 16-16s16 7 16 16" stroke="#102A9A" strokeWidth="2.5" fill="#FFD500" />
              <path
                d="M74 38v16c0 3.5 3 5.5 5 3.5"
                stroke="#102A9A"
                strokeWidth="2.5"
                fill="none"
                strokeLinecap="round"
              />
            </svg>
          </div>
        )}
      </header>

      <div className="lf-stage">{children}</div>

      <footer className="lf-chrome-foot">
        <div className="lf-foot-left">
          {footerLeft}
          <div className="lf-tagline">{LOBFON_TAGLINE}</div>
        </div>
        <div className="lf-foot-right">
          {footerRight}
          {page && <div className="lf-page-num">{page}</div>}
        </div>
      </footer>
    </div>
  );
}
