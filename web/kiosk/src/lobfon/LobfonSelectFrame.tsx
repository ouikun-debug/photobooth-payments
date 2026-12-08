import { useEffect } from 'react';
import { formatBaht, getRequiredShotCount, hasSharedPhotoSlots } from '../../../shared/format';
import type { FrameCategory, FrameItem } from '../../../shared/types';

export interface LobfonSelectFrameProps {
  categories: FrameCategory[];
  categoryFrames: FrameItem[];
  selectedCategory: FrameCategory | undefined;
  selectedFrame: FrameItem | undefined;
  setSelectedCategoryId: (id: string) => void;
  setSelectedFrameId: (id: string) => void;
  extraPrints: number;
  setExtraPrints: (updater: (n: number) => number) => void;
  estimatedTotalSatang: number;
  onBack: () => void;
  onProceedToPayment: () => void;
}

export function LobfonSelectFrame({
  categories,
  categoryFrames,
  selectedCategory,
  selectedFrame,
  setSelectedCategoryId,
  setSelectedFrameId,
  extraPrints,
  setExtraPrints,
  estimatedTotalSatang,
  onBack,
  onProceedToPayment,
}: LobfonSelectFrameProps) {
  const shots = selectedFrame ? getRequiredShotCount(selectedFrame.slots) : 3;
  const copies = 1 + extraPrints;

  useEffect(() => {
    if (!selectedFrame && categoryFrames[0]) {
      setSelectedFrameId(categoryFrames[0].id);
    }
  }, [categoryFrames, selectedFrame, setSelectedFrameId]);

  return (
    <div className="lf-frames-v2">
      <div className="lf-frames-main">
        <span className="lf-section-chip">01 / {selectedCategory?.name || 'เลือกกรอบ'}</span>
        <h1 className="lf-screen-title">เลือกกรอบ แล้วเลือกจำนวน</h1>
        <p className="lf-screen-sub">ถ่าย {shots} ช็อต พร้อมรับรูปและ GIF</p>

        <div className="lf-cat-pills">
          {categories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              className={`lf-cat-pill ${cat.id === selectedCategory?.id ? 'active' : ''}`}
              onClick={() => {
                setSelectedCategoryId(cat.id);
                setSelectedFrameId('');
                setExtraPrints(() => 0);
              }}
            >
              {cat.name}
            </button>
          ))}
        </div>

        <div className="lf-frame-cards">
          {categoryFrames.map((f, idx) => {
            const active = f.id === selectedFrame?.id;
            const scale = Math.min(72 / f.canvasWidth, 110 / f.canvasHeight);
            const rw = Math.round(f.canvasWidth * scale);
            const rh = Math.round(f.canvasHeight * scale);
            return (
              <button
                key={f.id}
                type="button"
                className={`lf-frame-pick ${active ? 'selected' : ''}`}
                onClick={() => setSelectedFrameId(f.id)}
              >
                <div className="lf-frame-thumb-wrap">
                  <div style={{ position: 'relative', width: rw, height: rh, background: '#fff' }}>
                    {f.slots.map((s, i) => (
                      <div
                        key={i}
                        style={{
                          position: 'absolute',
                          left: s.x * scale,
                          top: s.y * scale,
                          width: s.width * scale,
                          height: s.height * scale,
                          background: i % 2 === 0 ? 'rgba(16,42,154,0.18)' : 'rgba(255,213,0,0.35)',
                        }}
                      />
                    ))}
                    {f.overlayUrl && (
                      <img
                        src={f.overlayUrl}
                        alt=""
                        style={{
                          position: 'absolute',
                          inset: 0,
                          width: '100%',
                          height: '100%',
                          objectFit: 'fill',
                        }}
                      />
                    )}
                  </div>
                </div>
                <strong>
                  {String(idx + 1).padStart(2, '0')} {f.name}
                </strong>
                <span className="lf-frame-hint">
                  {active
                    ? '✓ เลือกแล้ว'
                    : hasSharedPhotoSlots(f.slots)
                      ? `${getRequiredShotCount(f.slots)} ช็อต`
                      : 'แตะเพื่อเลือก'}
                </span>
              </button>
            );
          })}
        </div>

        <button type="button" className="lf-btn-secondary" onClick={onBack}>
          ย้อนกลับ
        </button>
      </div>

      <aside className="lf-summary-card">
        <h2>สรุปรายการ</h2>
        <p className="lf-summary-line">
          {selectedFrame ? `กรอบ${selectedFrame.name}` : 'ยังไม่ได้เลือกกรอบ'} / {shots} ช็อต
        </p>
        {selectedCategory?.extraPrintEnabled && (
          <div className="lf-qty-row">
            <button
              type="button"
              className="lf-qty-btn"
              disabled={extraPrints <= 0}
              onClick={() => setExtraPrints((n) => Math.max(0, n - 1))}
            >
              −
            </button>
            <strong>{copies} ใบ</strong>
            <button
              type="button"
              className="lf-qty-btn"
              disabled={!selectedCategory || extraPrints >= selectedCategory.maxExtraPrints}
              onClick={() => setExtraPrints((n) => Math.min(selectedCategory?.maxExtraPrints ?? n, n + 1))}
            >
              +
            </button>
          </div>
        )}
        <div className="lf-summary-price">
          <span>ราคาต่อใบ</span>
          <span>{selectedCategory ? formatBaht(selectedCategory.priceSatang) : '—'}</span>
        </div>
        <div className="lf-summary-total">
          <span>รวมทั้งหมด</span>
          <strong>{formatBaht(estimatedTotalSatang)}</strong>
        </div>
        <button
          type="button"
          className="lf-btn-primary lf-btn-block"
          disabled={!selectedFrame}
          onClick={onProceedToPayment}
        >
          ยืนยันกรอบและจำนวน →
        </button>
      </aside>
    </div>
  );
}
