import type { BoothConfig } from '../../../shared/types';
import { LOBFON_DEFAULT_HOWTO } from './journey';

export interface LobfonTutorialProps {
  config: BoothConfig;
  onBack: () => void;
  onContinue: () => void;
}

export function LobfonTutorial({ config, onBack, onContinue }: LobfonTutorialProps) {
  const steps =
    config.tutorial.steps.length > 0
      ? config.tutorial.steps.slice(0, 3).map((s) => ({ title: s.title, description: s.description }))
      : [...LOBFON_DEFAULT_HOWTO];
  while (steps.length < 3) steps.push(LOBFON_DEFAULT_HOWTO[steps.length]!);

  return (
    <div className="lf-howto-v2">
      <div className="lf-howto-banner">อ่าน HOW TO ก่อนเริ่ม</div>
      <h1 className="lf-screen-title center">3 ขั้นตอน แล้วเริ่มเลย</h1>
      <div className="lf-howto-grid-v2">
        {steps.map((st, idx) => (
          <article key={idx} className={`lf-howto-card-v2 ${idx === 2 ? 'accent' : ''}`}>
            <div className="lf-howto-idx">{String(idx + 1).padStart(2, '0')}</div>
            <h3>{st.title}</h3>
            <p>{st.description}</p>
          </article>
        ))}
      </div>
      <div className="lf-actions-row">
        <button type="button" className="lf-btn-secondary" onClick={onBack}>
          ย้อนกลับ
        </button>
        <button type="button" className="lf-btn-primary" onClick={onContinue}>
          ไปเลือกกรอบ →
        </button>
      </div>
    </div>
  );
}
