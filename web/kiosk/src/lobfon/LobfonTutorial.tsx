import type { BoothConfig } from '../../../shared/types';
import { LOBFON_DEFAULT_HOWTO } from './journey';

export interface LobfonTutorialProps {
  config: BoothConfig;
  soundEnabled: boolean;
  onContinue: () => void;
  playTap: (enabled: boolean) => void;
}

export function LobfonTutorial({ config, soundEnabled, onContinue, playTap }: LobfonTutorialProps) {
  const steps =
    config.tutorial.steps.length > 0
      ? config.tutorial.steps.slice(0, 3).map((s) => ({ title: s.title, description: s.description }))
      : [...LOBFON_DEFAULT_HOWTO];

  while (steps.length < 3) {
    steps.push(LOBFON_DEFAULT_HOWTO[steps.length]!);
  }

  return (
    <div className="lf-howto">
      <div className="lf-howto-grid">
        {steps.map((st, idx) => (
          <article key={idx} className="lf-howto-card">
            <div className="lf-howto-num">{String(idx + 1).padStart(2, '0')}</div>
            <h3>{st.title}</h3>
            <p>{st.description}</p>
          </article>
        ))}
      </div>
      <div className="lf-howto-cta">
        <button
          type="button"
          className="btn lg"
          onClick={() => {
            playTap(soundEnabled);
            onContinue();
          }}
        >
          เข้าใจแล้ว ไปเลือกกรอบ →
        </button>
      </div>
    </div>
  );
}
