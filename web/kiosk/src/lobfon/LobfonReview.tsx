import { FILTER_PRESETS, getFilterCss } from '../utils/filters';
import { formatFilmDateStamp } from '../utils/filmDateStamp';

const LF_FILTER_LABELS: Record<string, string> = {
  normal: 'ต้นฉบับ',
  vivid: 'สดใส',
  warm: 'วินเทจ',
  bw: 'ขาวดำ',
};

const LF_FILTERS = FILTER_PRESETS.filter((f) => f.id in LF_FILTER_LABELS);

export interface LobfonReviewProps {
  previewComposite: string;
  photos: string[];
  selectedFilter: string;
  setSelectedFilter: (id: string) => void;
  dateStampEnabled: boolean;
  setDateStampEnabled: (updater: (v: boolean) => boolean) => void;
  retakeEnabled: boolean;
  filtersEnabled: boolean;
  copies: number;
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
  copies,
  onRetake,
  onConfirm,
}: LobfonReviewProps) {
  return (
    <div className="lf-review-v2">
      <aside className="lf-review-strip">
        <div className="lf-strip-label">ตัวอย่างก่อนพิมพ์</div>
        {previewComposite ? (
          <img src={previewComposite} alt="Preview" className="lf-strip-img" />
        ) : (
          <div className="lf-strip-placeholder" role="status" aria-live="polite">
            <div className="lf-strip-spinner" aria-hidden />
            <span>กำลังสร้างตัวอย่าง…</span>
          </div>
        )}
      </aside>

      <div className="lf-review-main">
        <span className="lf-section-chip soft">03 / ดูและแต่งรูป</span>
        <h1 className="lf-screen-title">ชอบช็อตไหน แต่งได้เลย</h1>

        {retakeEnabled && (
          <div className="lf-review-shots">
            {photos.map((src, idx) => (
              <div key={idx} className="lf-review-shot">
                <div className="lf-shot-ready">✓ พร้อมพิมพ์</div>
                <img src={src} alt={`Shot ${idx + 1}`} style={{ filter: getFilterCss(selectedFilter) }} />
                <button type="button" className="lf-btn-secondary sm" onClick={() => onRetake(idx)}>
                  ถ่ายช็อตนี้ใหม่
                </button>
              </div>
            ))}
          </div>
        )}

        {filtersEnabled && (
          <div className="lf-filter-row">
            <span className="lf-filter-label">ฟิลเตอร์</span>
            {LF_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={`lf-filter-pill ${selectedFilter === f.id ? 'active' : ''}`}
                onClick={() => setSelectedFilter(f.id)}
              >
                {LF_FILTER_LABELS[f.id] || f.label}
              </button>
            ))}
          </div>
        )}

        <div className="lf-date-row">
          <span>วันที่บนรูป {formatFilmDateStamp()}</span>
          <button
            type="button"
            className={`lf-date-toggle ${dateStampEnabled ? 'on' : ''}`}
            onClick={() => setDateStampEnabled((v) => !v)}
          >
            {dateStampEnabled ? '✓ เปิดวันที่' : 'ปิดวันที่'}
          </button>
        </div>

        <div className="lf-actions-row">
          <p className="lf-foot-note">ตรวจครบทั้ง {photos.length} ช็อตแล้ว? ยืนยันเพื่อเริ่มพิมพ์</p>
          <button type="button" className="lf-btn-primary" onClick={onConfirm}>
            ยืนยันและพิมพ์ {copies} ใบ →
          </button>
        </div>
      </div>
    </div>
  );
}
