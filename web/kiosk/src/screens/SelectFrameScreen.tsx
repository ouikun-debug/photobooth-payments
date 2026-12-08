import { Minus, Plus } from 'lucide-react';
import { formatBaht, getRequiredShotCount, hasSharedPhotoSlots } from '../../../shared/format';
import type { FrameCategory, FrameItem } from '../../../shared/types';
import { playTapSound } from '../utils/sound';
import { reportUxStep } from '../utils/telemetry';

export interface SelectFrameScreenProps {
  categories: FrameCategory[];
  categoryFrames: FrameItem[];
  selectedCategory: FrameCategory | undefined;
  selectedFrame: FrameItem | undefined;
  setSelectedCategoryId: (id: string) => void;
  setSelectedFrameId: (id: string) => void;
  extraPrints: number;
  setExtraPrints: (updater: (n: number) => number) => void;
  estimatedTotalSatang: number;
  soundEnabled: boolean;
  setAppliedVoucher: (v: null) => void;
  onProceedToPayment: () => void;
  /** Lobfon Figma layout (category tabs + design grid + qty + yellow CTA). */
  variant?: 'default' | 'lobfon';
}

export function SelectFrameScreen({
  categories,
  categoryFrames,
  selectedCategory,
  selectedFrame,
  setSelectedCategoryId,
  setSelectedFrameId,
  extraPrints,
  setExtraPrints,
  estimatedTotalSatang,
  soundEnabled,
  setAppliedVoucher,
  onProceedToPayment,
  variant = 'default',
}: SelectFrameScreenProps) {
  const isLobfon = variant === 'lobfon';
  const shotCount = selectedFrame ? getRequiredShotCount(selectedFrame.slots) : 0;

  return (
    <div className={`select-stage ${isLobfon ? 'lf-select' : ''}`}>
      <div className="select-left">
        <div className="cat-bar">
          {categories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              className={`cat-pill ${cat.id === selectedCategory?.id ? 'active' : ''}`}
              onClick={() => {
                playTapSound(soundEnabled);
                setSelectedCategoryId(cat.id);
                setSelectedFrameId('');
                setExtraPrints(() => 0);
                setAppliedVoucher(null);
              }}
            >
              {cat.name} · {formatBaht(cat.priceSatang)}
            </button>
          ))}
        </div>

        <div className="frames-grid">
          {categoryFrames.map((f) => {
            const scale = Math.min(106 / f.canvasWidth, 158 / f.canvasHeight);
            const renderW = Math.round(f.canvasWidth * scale);
            const renderH = Math.round(f.canvasHeight * scale);
            return (
              <button
                key={f.id}
                type="button"
                className={`frame-card ${f.id === selectedFrame?.id ? 'selected' : ''}`}
                onClick={() => {
                  playTapSound(soundEnabled);
                  setSelectedFrameId(f.id);
                }}
              >
                <div className="frame-thumb">
                  <div
                    style={{
                      position: 'relative',
                      width: renderW,
                      height: renderH,
                      background: '#ffffff',
                    }}
                  >
                    {f.slots.map((s, idx) => (
                      <div
                        key={idx}
                        style={{
                          position: 'absolute',
                          left: s.x * scale,
                          top: s.y * scale,
                          width: s.width * scale,
                          height: s.height * scale,
                          transform: s.rotation ? `rotate(${s.rotation}deg)` : undefined,
                          background: 'rgba(148,163,184,0.32)',
                          border: '1px solid rgba(100,116,139,0.45)',
                        }}
                      />
                    ))}
                    {f.overlayUrl && (
                      <img
                        src={f.overlayUrl}
                        alt={f.name}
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
                <strong style={{ fontSize: 15 }}>{f.name}</strong>
                <span style={{ color: 'var(--kb-muted)', fontSize: 12 }}>
                  {hasSharedPhotoSlots(f.slots)
                    ? `${getRequiredShotCount(f.slots)} ช็อต (${f.slots.length} ช่องตัดครึ่ง)`
                    : `${getRequiredShotCount(f.slots)} ช็อต`}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div className={`panel select-right ${isLobfon ? 'lf-select-right' : ''}`}>
        {selectedFrame && (
          <div className="select-preview-block">
            <div className="select-preview-meta">
              <div className="kiosk-eyebrow">{isLobfon ? '01 / เลือกกรอบ' : 'SELECTED FRAME'}</div>
              <h3 style={{ margin: '4px 0 0', fontSize: 22, fontFamily: 'var(--kb-font-display)' }}>
                {selectedFrame.name}
              </h3>
              <div style={{ color: 'var(--kb-muted)', fontSize: 13 }}>
                {selectedCategory?.name} · ถ่ายทั้งหมด {shotCount} รูป
              </div>
            </div>
            {isLobfon && (
              <div className="lf-shot-preview-row" aria-hidden="true">
                {Array.from({ length: Math.min(3, Math.max(1, shotCount)) }, (_, idx) => (
                  <div key={idx} className="lf-shot-preview-slot">
                    <span>{String(idx + 1).padStart(2, '0')}</span>
                  </div>
                ))}
              </div>
            )}

            <div className="frame-hero-preview">
              {(() => {
                const scale = Math.min(200 / selectedFrame.canvasWidth, 270 / selectedFrame.canvasHeight);
                const rw = Math.round(selectedFrame.canvasWidth * scale);
                const rh = Math.round(selectedFrame.canvasHeight * scale);
                return (
                  <div
                    className="frame-hero-canvas"
                    style={{
                      position: 'relative',
                      width: rw,
                      height: rh,
                      background: '#ffffff',
                      borderRadius: 6,
                      boxShadow: '0 14px 32px rgba(15,23,42,0.18)',
                      overflow: 'hidden',
                    }}
                  >
                    {selectedFrame.slots.map((s, idx) => (
                      <div
                        key={idx}
                        style={{
                          position: 'absolute',
                          left: s.x * scale,
                          top: s.y * scale,
                          width: s.width * scale,
                          height: s.height * scale,
                          transform: s.rotation ? `rotate(${s.rotation}deg)` : undefined,
                          background: 'rgba(148,163,184,0.28)',
                          border: '1px dashed rgba(100,116,139,0.55)',
                          display: 'grid',
                          placeItems: 'center',
                          fontSize: 11,
                          fontWeight: 700,
                          color: '#64748b',
                        }}
                      >
                        #{(s.photoIndex ?? idx) + 1}
                      </div>
                    ))}
                    {selectedFrame.overlayUrl && (
                      <img
                        src={selectedFrame.overlayUrl}
                        alt={selectedFrame.name}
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
                );
              })()}
            </div>
          </div>
        )}

        {selectedCategory?.extraPrintEnabled && (
          <div className="between select-copies-row" style={{ paddingTop: 4 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15 }}>จำนวนใบปริ้น</div>
              <div style={{ color: 'var(--kb-muted)', fontSize: 12 }}>
                เพิ่มใบละ +{formatBaht(selectedCategory.extraPrintPriceSatang)}
              </div>
            </div>
            <div className="row">
              <button
                type="button"
                className="btn secondary"
                style={{ minWidth: 44, minHeight: 44, padding: '8px 12px' }}
                disabled={extraPrints <= 0}
                onClick={() => setExtraPrints((n) => Math.max(0, n - 1))}
              >
                <Minus size={18} />
              </button>
              <strong style={{ fontSize: 22, minWidth: 32, textAlign: 'center' }}>{1 + extraPrints}</strong>
              <button
                type="button"
                className="btn secondary"
                style={{ minWidth: 44, minHeight: 44, padding: '8px 12px' }}
                disabled={extraPrints >= selectedCategory.maxExtraPrints}
                onClick={() => setExtraPrints((n) => Math.min(selectedCategory.maxExtraPrints, n + 1))}
              >
                <Plus size={18} />
              </button>
            </div>
          </div>
        )}

        <div className="select-checkout-bar">
          <div className="between select-total-row">
            <span style={{ color: 'var(--kb-muted)', fontSize: 15 }}>ยอดสุทธิ</span>
            <strong style={{ fontSize: 30, fontFamily: 'var(--kb-font-display)' }}>
              {formatBaht(estimatedTotalSatang)}
            </strong>
          </div>

          <button
            type="button"
            className="btn lg"
            style={{ width: '100%' }}
            disabled={!selectedFrame}
            onClick={() => {
              playTapSound(soundEnabled);
              reportUxStep('frame_selected', { frameId: selectedFrame?.id || '', extraPrints });
              reportUxStep('payment_opened', { frameId: selectedFrame?.id || '', extraPrints });
              onProceedToPayment();
            }}
          >
            {isLobfon ? 'เลือกกรอบนี้ →' : 'ดำเนินการชำระเงิน →'}
          </button>
        </div>
      </div>
    </div>
  );
}
