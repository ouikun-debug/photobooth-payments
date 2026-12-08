import type { FrameCategory } from '../../../shared/types';

const FALLBACK_BLURBS = [
  'ฟ้าใสหลังฝนตก',
  'เก็บโมเมนต์แบบวันวาน คลาสสิก',
  'สดใสทุกช็อต สนุกเต็มเฟรม',
  'น้อยแต่น่ารัก เรียบง่าย',
];

export interface LobfonCategoryProps {
  categories: FrameCategory[];
  selectedCategoryId: string;
  onSelect: (categoryId: string) => void;
  onBack: () => void;
  onContinue: () => void;
}

export function LobfonCategory({
  categories,
  selectedCategoryId,
  onSelect,
  onBack,
  onContinue,
}: LobfonCategoryProps) {
  const selected = categories.find((c) => c.id === selectedCategoryId) || categories[0];

  return (
    <div className="lf-category-v2">
      <span className="lf-section-chip">01 / เลือกกรอบ</span>
      <h1 className="lf-screen-title">วันนี้อยากได้ฟีลไหน?</h1>
      <p className="lf-screen-sub">แตะเลือกหมวด แล้วดูดีไซน์ที่ชอบ</p>

      <div className="lf-category-grid-v2">
        {categories.map((cat, idx) => {
          const active = cat.id === selected?.id;
          return (
            <button
              key={cat.id}
              type="button"
              className={`lf-cat-card ${active ? 'selected' : ''}`}
              onClick={() => onSelect(cat.id)}
            >
              <div className="lf-cat-num">{String(idx + 1).padStart(2, '0')}</div>
              <strong>{cat.name}</strong>
              <span className="lf-cat-blurb">{FALLBACK_BLURBS[idx % FALLBACK_BLURBS.length]}</span>
              {active && <span className="lf-cat-check">✓ หมวดที่เลือก</span>}
            </button>
          );
        })}
      </div>

      <div className="lf-actions-row">
        <button type="button" className="lf-btn-secondary" onClick={onBack}>
          ย้อนกลับ
        </button>
        <button type="button" className="lf-btn-primary" disabled={!selected} onClick={onContinue}>
          ดูกรอบหมวด{selected ? selected.name : ''} →
        </button>
      </div>
    </div>
  );
}
