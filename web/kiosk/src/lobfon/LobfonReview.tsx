import { Calendar, CheckCircle2, Sparkles } from 'lucide-react';
import { FILTER_PRESETS, getFilterCss } from '../utils/filters';
import { formatFilmDateStamp } from '../utils/filmDateStamp';

export interface LobfonReviewProps {
  previewComposite: string;
  photos: string[];
  selectedFilter: string;
  setSelectedFilter: (id: string) => void;
  dateStampEnabled: boolean;
  setDateStampEnabled: (updater: (v: boolean) => boolean) => void;
  retakeEnabled: boolean;
  filtersEnabled: boolean;
  soundEnabled: boolean;
  playTap: (enabled: boolean) => void;
  onRetake: (index: number) => void;
  onConfirm: () => void;
}

export function LobfonReview({
  previewComposite,
  photos,
  selectedFilter,
  setSelectedFilter,
  dateStampEnabled,
  setDateStampEnabled,
  retakeEnabled,
  filtersEnabled,
  soundEnabled,
  playTap,
  onRetake,
  onConfirm,
}: LobfonReviewProps) {
  return (
    <div className="lf-review">
      <div className="lf-review-preview panel">
        {previewComposite ? (
          <img src={previewComposite} alt="Preview" className="review-preview-img" />
        ) : (
          <div>กำลังสร้างตัวอย่างรูป...</div>
        )}
      </div>

      <div className="lf-review-panel panel">
        {retakeEnabled && (
          <div>
            <div className="lf-eyebrow">03 / ดูและแต่งรูป</div>
            <h3>แตะช็อตเพื่อถ่ายซ่อม</h3>
            <div className="lf-shot-row">
              {photos.map((src, idx) => (
                <button
                  key={idx}
                  type="button"
                  className="lf-shot-tile"
                  onClick={() => {
                    playTap(soundEnabled);
                    onRetake(idx);
                  }}
                >
                  <img src={src} alt={`Shot ${idx + 1}`} style={{ filter: getFilterCss(selectedFilter) }} />
                  <span>0{idx + 1}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {filtersEnabled && (
          <div>
            <h3>
              <Sparkles size={17} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              โทนฟิลเตอร์
            </h3>
            <div className="filter-strip">
              {FILTER_PRESETS.map((f) => (
                <button
                  key={f.id}
                  type="button"
                  className={`filter-btn ${selectedFilter === f.id ? 'active' : ''}`}
                  onClick={() => {
                    playTap(soundEnabled);
                    setSelectedFilter(f.id);
                  }}
                >
                  <span className="filter-swatch" style={{ background: f.swatch }} />
                  <span>{f.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        <button
          type="button"
          className={`filter-btn ${dateStampEnabled ? 'active' : ''}`}
          onClick={() => {
            playTap(soundEnabled);
            setDateStampEnabled((v) => !v);
          }}
        >
          <Calendar size={16} />
          <span>
            ประทับวันที่ ({formatFilmDateStamp()}) : {dateStampEnabled ? 'เปิด' : 'ปิด'}
          </span>
        </button>

        <button
          type="button"
          className="btn lg"
          style={{ width: '100%', marginTop: 'auto' }}
          onClick={() => {
            playTap(soundEnabled);
            onConfirm();
          }}
        >
          <CheckCircle2 size={24} /> ยืนยัน ปริ้นและรับไฟล์ →
        </button>
      </div>
    </div>
  );
}
