import { formatBaht } from '../../../shared/format';
import type { FrameCategory } from '../../../shared/types';

export interface LobfonCategoryProps {
  categories: FrameCategory[];
  selectedCategoryId: string;
  soundEnabled: boolean;
  playTap: (enabled: boolean) => void;
  onSelect: (categoryId: string) => void;
  onContinue: () => void;
}

export function LobfonCategory({
  categories,
  selectedCategoryId,
  soundEnabled,
  playTap,
  onSelect,
  onContinue,
}: LobfonCategoryProps) {
  const selected = categories.find((c) => c.id === selectedCategoryId) || categories[0];

  return (
    <div className="lf-category">
      <div className="lf-category-grid">
        {categories.map((cat) => (
          <button
            key={cat.id}
            type="button"
            className={`lf-category-card ${cat.id === selected?.id ? 'selected' : ''}`}
            onClick={() => {
              playTap(soundEnabled);
              onSelect(cat.id);
            }}
          >
            <div className="lf-category-swatch" aria-hidden="true" />
            <strong>{cat.name}</strong>
            <span>{formatBaht(cat.priceSatang)}</span>
          </button>
        ))}
      </div>
      <div className="lf-category-cta">
        <button
          type="button"
          className="btn lg"
          disabled={!selected}
          onClick={() => {
            playTap(soundEnabled);
            if (selected) onContinue();
          }}
        >
          เลือกหมวดนี้ →
        </button>
      </div>
    </div>
  );
}
