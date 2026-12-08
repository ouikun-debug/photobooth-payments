import type { Dispatch, ReactNode, RefObject, SetStateAction } from 'react';
import {
  AlignCenterHorizontal,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
  Columns2,
  Copy,
  Eye,
  Link2,
  Loader2,
  Maximize2,
  Plus,
  Scissors,
  SunMoon,
  Trash2,
  Upload,
  X,
  ZoomIn,
} from 'lucide-react';
import { formatBaht, getSlotPhotoIndex } from '../../../../shared/format';
import type { FrameSlot } from '../../../../shared/types';
import { photoColor } from './frameEditorUtils';

export interface FrameWizardCategory {
  id: string;
  name: string;
  price_satang: number;
}

export interface FrameWizardPreset {
  label: string;
  canvasWidth: number;
  canvasHeight: number;
  slots: FrameSlot[];
}

export interface FrameWizardSheetProps {
  editorCardRef: RefObject<HTMLDivElement | null>;
  editingFrameId: string | null;
  frameName: string;
  wizardStep: 1 | 2 | 3;
  setWizardStep: Dispatch<SetStateAction<1 | 2 | 3>>;
  canProceedStep1: boolean;
  onClose: () => void;
  editableCategories: FrameWizardCategory[];
  frameCategoryId: string;
  setFrameCategoryId: (value: string) => void;
  onOpenCategoryModal: () => void;
  setFrameName: (value: string) => void;
  onOverlayFileChange: (file: File) => Promise<void>;
  activeOverlaySrc: string;
  overlayDataUrl: string;
  canvasWidth: number;
  canvasHeight: number;
  setCanvasWidth: (value: number) => void;
  setCanvasHeight: (value: number) => void;
  presets: Record<string, FrameWizardPreset>;
  applyPreset: (key: string) => void;
  onExpandPreview: () => void;
  cyclePreviewZoom: () => void;
  previewZoom: number;
  setPreviewBg: Dispatch<SetStateAction<'light' | 'dark'>>;
  previewBg: 'light' | 'dark';
  cycleOverlayOpacity: () => void;
  overlayOpacity: number;
  snapToGrid: boolean;
  setSnapToGrid: (value: boolean) => void;
  renderPreviewCanvas: (scaleUsed: number) => ReactNode;
  previewScale: number;
  mirrorLeftToRightDnp: () => void;
  syncDnpPair: boolean;
  setSyncDnpPair: (value: boolean) => void;
  showCutLine: boolean;
  setShowCutLine: (value: boolean) => void;
  requiredShots: number;
  slots: FrameSlot[];
  addSmartSlot: () => void;
  duplicateSelectedSlot: () => void;
  safeSelectedIdx: number;
  setSelectedSlotIdx: (idx: number) => void;
  activeSlot: FrameSlot | undefined;
  activePhotoIdx: number;
  moveSlotOrder: (delta: -1 | 1) => void;
  centerSelectedHorizontally: () => void;
  matchFirstSlotSize: () => void;
  setSlots: Dispatch<SetStateAction<FrameSlot[]>>;
  updateSlotProp: (idx: number, prop: keyof FrameSlot, rawVal: number) => void;
  nudgeSelected: (prop: keyof FrameSlot, delta: number) => void;
  maxSelectablePhotoNum: number;
  selectedCategoryObj: FrameWizardCategory | undefined;
  booths: Array<{ id: string; name: string }>;
  selectedBoothIds: string[];
  setSelectedBoothIds: Dispatch<SetStateAction<string[]>>;
  onSave: () => void;
  busy: boolean;
  busyLabel: string;
  isSharedLayout: boolean;
}

export function FrameWizardSheet(props: FrameWizardSheetProps) {
  const {
    editorCardRef,
    editingFrameId,
    frameName,
    wizardStep,
    setWizardStep,
    canProceedStep1,
    onClose,
    editableCategories,
    frameCategoryId,
    setFrameCategoryId,
    onOpenCategoryModal,
    setFrameName,
    onOverlayFileChange,
    activeOverlaySrc,
    overlayDataUrl,
    canvasWidth,
    canvasHeight,
    setCanvasWidth,
    setCanvasHeight,
    presets,
    applyPreset,
    onExpandPreview,
    cyclePreviewZoom,
    previewZoom,
    setPreviewBg,
    previewBg,
    cycleOverlayOpacity,
    overlayOpacity,
    snapToGrid,
    setSnapToGrid,
    renderPreviewCanvas,
    previewScale,
    mirrorLeftToRightDnp,
    syncDnpPair,
    setSyncDnpPair,
    showCutLine,
    setShowCutLine,
    requiredShots,
    slots,
    addSmartSlot,
    duplicateSelectedSlot,
    safeSelectedIdx,
    setSelectedSlotIdx,
    activeSlot,
    activePhotoIdx,
    moveSlotOrder,
    centerSelectedHorizontally,
    matchFirstSlotSize,
    setSlots,
    updateSlotProp,
    nudgeSelected,
    maxSelectablePhotoNum,
    selectedCategoryObj,
    booths,
    selectedBoothIds,
    setSelectedBoothIds,
    onSave,
    busy,
    busyLabel,
    isSharedLayout,
  } = props;

  return (
    <div className="sheet-backdrop" role="dialog" aria-modal="true" aria-label="ตัวช่วยสร้างและแก้ไขกรอบรูป">
      <div className="sheet-panel wide" ref={editorCardRef}>
        <div className="sheet-header">
          <div className="sheet-header-row">
            <h2>{editingFrameId ? `แก้ไขกรอบรูป: ${frameName || '(ไม่มีชื่อ)'}` : 'เพิ่มกรอบรูปใหม่ (3 ขั้นตอน)'}</h2>
            <button
              type="button"
              className="sheet-close"
              onClick={() => {
                onClose();
              }}
              aria-label="ปิดหน้าต่าง"
            >
              <X size={16} />
            </button>
          </div>

          <div className="stepper-bar" role="tablist">
            {(
              [
                { step: 1 as const, label: 'ข้อมูล & PNG' },
                { step: 2 as const, label: 'วางช่องรูป' },
                { step: 3 as const, label: 'ตรวจสอบ & บันทึก' },
              ] as const
            ).map((item) => {
              const isActive = wizardStep === item.step;
              const isDone = wizardStep > item.step;
              const disabled = item.step > 1 && !canProceedStep1;
              return (
                <button
                  key={item.step}
                  type="button"
                  className={`stepper-step ${isActive ? 'active' : isDone ? 'done' : ''}`}
                  disabled={disabled}
                  onClick={() => setWizardStep(item.step)}
                >
                  <span className="stepper-num">{isDone ? <Check size={12} /> : item.step}</span>
                  <span className="stepper-label">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="sheet-body">
          {wizardStep === 1 && (
            <div className="stack" style={{ gap: 14 }}>
              <div className="field">
                <div className="between" style={{ marginBottom: 4 }}>
                  <label style={{ margin: 0 }}>1. หมวดหมู่และราคา</label>
                  <button type="button" className="sm secondary" onClick={() => onOpenCategoryModal()}>
                    <Plus size={12} /> สร้างหมวดใหม่
                  </button>
                </div>
                <select value={frameCategoryId} onChange={(e) => setFrameCategoryId(e.target.value)}>
                  {editableCategories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({formatBaht(c.price_satang)})
                    </option>
                  ))}
                  {editableCategories.length === 0 && (
                    <option value="">กรุณากด &quot;+ สร้างหมวดใหม่&quot; ก่อน</option>
                  )}
                </select>
              </div>

              <div className="field">
                <label>2. ชื่อกรอบรูป</label>
                <input
                  value={frameName}
                  onChange={(e) => setFrameName(e.target.value)}
                  placeholder="เช่น Rainbow Dreamin 2x6x2"
                />
              </div>

              <div className="field">
                <label>3. อัปโหลดไฟล์กรอบ PNG พื้นใส (Overlay — ระบบอ่านขนาดภาพให้อัตโนมัติ)</label>
                <div className="row" style={{ gap: 12 }}>
                  <label style={{ cursor: 'pointer' }}>
                    <input
                      type="file"
                      accept="image/png,image/webp"
                      style={{ display: 'none' }}
                      onChange={async (e) => {
                        const f = e.target.files?.[0];
                        if (!f) return;
                        await onOverlayFileChange(f);
                      }}
                    />
                    <span className="badge" style={{ padding: '10px 14px', fontSize: 13 }}>
                      <Upload size={14} style={{ marginRight: 6 }} />
                      {activeOverlaySrc ? 'เปลี่ยนไฟล์ PNG' : 'เลือกไฟล์ PNG จากเครื่อง'}
                    </span>
                  </label>
                  {activeOverlaySrc && (
                    <div className="row" style={{ gap: 8 }}>
                      <img
                        src={activeOverlaySrc}
                        alt="Overlay preview"
                        style={{
                          width: 44,
                          height: 64,
                          objectFit: 'contain',
                          borderRadius: 6,
                          background: '#0f172a',
                          border: '1px solid var(--border)',
                        }}
                      />
                      <span className="muted">
                        {overlayDataUrl ? 'เลือกไฟล์ใหม่แล้ว' : 'ใช้ไฟล์เดิมอยู่'} ({canvasWidth}×{canvasHeight}px)
                      </span>
                    </div>
                  )}
                </div>
              </div>

              <div className="field">
                <label>4. เลย์เอาต์เริ่มต้น (Preset — รองรับ DNP ตัดกลาง 2×6×2)</label>
                <div className="row">
                  {Object.entries(presets).map(([key, preset]) => (
                    <button key={key} type="button" className="sm secondary" onClick={() => applyPreset(key)}>
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid-2">
                <div className="field">
                  <label>ความกว้าง Canvas (px)</label>
                  <input
                    type="number"
                    value={canvasWidth}
                    onChange={(e) => setCanvasWidth(Math.max(200, Number(e.target.value) || 600))}
                  />
                </div>
                <div className="field">
                  <label>ความสูง Canvas (px)</label>
                  <input
                    type="number"
                    value={canvasHeight}
                    onChange={(e) => setCanvasHeight(Math.max(200, Number(e.target.value) || 1800))}
                  />
                </div>
              </div>
            </div>
          )}

          {wizardStep === 2 && (
            <div className="grid-split">
              <div className="stack" style={{ alignItems: 'center' }}>
                <div className="row" style={{ justifyContent: 'center', gap: 6 }}>
                  <button type="button" className="sm" onClick={() => onExpandPreview()}>
                    <Maximize2 size={12} /> ขยายเต็มจอ
                  </button>
                  <button type="button" className="sm secondary" onClick={cyclePreviewZoom}>
                    <ZoomIn size={12} /> {Math.round(previewZoom * 100)}%
                  </button>
                  <button
                    type="button"
                    className="sm secondary"
                    onClick={() => setPreviewBg((prev) => (prev === 'light' ? 'dark' : 'light'))}
                  >
                    <SunMoon size={12} /> {previewBg === 'light' ? 'สว่าง' : 'มืด'}
                  </button>
                  {activeOverlaySrc && (
                    <button type="button" className="sm secondary" onClick={cycleOverlayOpacity}>
                      <Eye size={12} /> {Math.round(overlayOpacity * 100)}%
                    </button>
                  )}
                  <label className="row" style={{ cursor: 'pointer', fontSize: 12 }}>
                    <input
                      type="checkbox"
                      checked={snapToGrid}
                      onChange={(e) => setSnapToGrid(e.target.checked)}
                    />
                    <span>Snap 5px</span>
                  </label>
                </div>
                <div className="frame-preview-scroll">{renderPreviewCanvas(previewScale)}</div>
              </div>

              <div className="stack">
                <div className="dnp-toolbar">
                  <div className="row" style={{ gap: 8 }}>
                    <button type="button" className="sm secondary" onClick={mirrorLeftToRightDnp}>
                      <Columns2 size={13} /> คัดลอกซ้าย → ขวา (DNP)
                    </button>
                    <label className="row" style={{ cursor: 'pointer', fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={syncDnpPair}
                        onChange={(e) => setSyncDnpPair(e.target.checked)}
                      />
                      <span>
                        <Link2 size={12} style={{ verticalAlign: -2 }} /> ซิงค์คู่
                      </span>
                    </label>
                    <label className="row" style={{ cursor: 'pointer', fontSize: 12 }}>
                      <input
                        type="checkbox"
                        checked={showCutLine}
                        onChange={(e) => setShowCutLine(e.target.checked)}
                      />
                      <span>
                        <Scissors size={12} style={{ verticalAlign: -2 }} /> เส้นตัด 50%
                      </span>
                    </label>
                  </div>
                  <span className="badge ok">
                    ถ่ายจริง {requiredShots} รูป · {slots.length} ช่อง
                  </span>
                </div>

                <div
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 12,
                    background: '#fafbfc',
                  }}
                  className="stack"
                >
                  <div className="between">
                    <strong>เลือกช่องที่ต้องการปรับ ({slots.length} ช่อง)</strong>
                    <div className="row">
                      <button type="button" className="sm secondary" onClick={addSmartSlot}>
                        <Plus size={12} /> เพิ่มช่อง
                      </button>
                      <button type="button" className="sm secondary" onClick={duplicateSelectedSlot}>
                        <Copy size={12} /> สำเนา
                      </button>
                    </div>
                  </div>

                  <div className="row" style={{ gap: 6 }}>
                    {slots.map((s, idx) => {
                      const pIdx = getSlotPhotoIndex(s, idx);
                      const col = photoColor(pIdx);
                      return (
                        <button
                          key={idx}
                          type="button"
                          className={`slot-pill ${idx === safeSelectedIdx ? 'active' : ''}`}
                          onClick={() => setSelectedSlotIdx(idx)}
                        >
                          <span className="photo-dot" style={{ background: col }} />
                          <span>ช่อง {idx + 1}</span>
                          <span className="photo-tag" style={{ background: col }}>
                            #{pIdx + 1}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {activeSlot && (
                    <>
                      <div
                        className="between"
                        style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}
                      >
                        <div className="row" style={{ gap: 6 }}>
                          <strong style={{ color: photoColor(activePhotoIdx) }}>
                            ช่องที่ {safeSelectedIdx + 1}
                          </strong>
                          <span className="photo-tag" style={{ background: photoColor(activePhotoIdx) }}>
                            รูป #{activePhotoIdx + 1}
                          </span>
                        </div>
                        <div className="row">
                          <button
                            type="button"
                            className="sm secondary"
                            disabled={safeSelectedIdx === 0}
                            onClick={() => moveSlotOrder(-1)}
                            title="เลื่อนลำดับขึ้น"
                          >
                            <ArrowUp size={12} />
                          </button>
                          <button
                            type="button"
                            className="sm secondary"
                            disabled={safeSelectedIdx >= slots.length - 1}
                            onClick={() => moveSlotOrder(1)}
                            title="เลื่อนลำดับลง"
                          >
                            <ArrowDown size={12} />
                          </button>
                          <button type="button" className="sm secondary" onClick={centerSelectedHorizontally}>
                            <AlignCenterHorizontal size={12} /> กึ่งกลาง
                          </button>
                          {safeSelectedIdx > 0 && (
                            <button type="button" className="sm secondary" onClick={matchFirstSlotSize}>
                              เท่าช่อง 1
                            </button>
                          )}
                          {slots.length > 1 && (
                            <button
                              type="button"
                              className="sm danger"
                              onClick={() => {
                                const next = slots.filter((_, i) => i !== safeSelectedIdx);
                                setSlots(next);
                                setSelectedSlotIdx(Math.max(0, safeSelectedIdx - 1));
                              }}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="field">
                        <label>เบอร์รูปถ่ายของช่องนี้ (เลือกซ้ำได้สำหรับ DNP 2 แถบ)</label>
                        <div className="row" style={{ gap: 6 }}>
                          {Array.from({ length: maxSelectablePhotoNum }, (_, pIdx) => {
                            const isPicked = activePhotoIdx === pIdx;
                            const col = photoColor(pIdx);
                            return (
                              <button
                                key={pIdx}
                                type="button"
                                className="sm secondary"
                                onClick={() => updateSlotProp(safeSelectedIdx, 'photoIndex', pIdx)}
                                style={
                                  isPicked ? { background: col, borderColor: col, color: '#fff' } : undefined
                                }
                              >
                                <span
                                  className="photo-dot"
                                  style={{ background: isPicked ? '#fff' : col, width: 7, height: 7 }}
                                />
                                #{pIdx + 1}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="grid-2">
                        {(
                          [
                            { prop: 'x', label: 'X (px)' },
                            { prop: 'y', label: 'Y (px)' },
                            { prop: 'width', label: 'กว้าง W (px)' },
                            { prop: 'height', label: 'สูง H (px)' },
                          ] as const
                        ).map(({ prop, label }) => (
                          <div key={prop} className="field">
                            <label>{label}</label>
                            <div className="nudge-row">
                              <button
                                type="button"
                                className="secondary nudge-btn"
                                onClick={() => nudgeSelected(prop, -10)}
                              >
                                -10
                              </button>
                              <button
                                type="button"
                                className="secondary nudge-btn"
                                onClick={() => nudgeSelected(prop, -1)}
                              >
                                -1
                              </button>
                              <input
                                type="number"
                                value={activeSlot[prop]}
                                onChange={(e) =>
                                  updateSlotProp(safeSelectedIdx, prop, Number(e.target.value) || 0)
                                }
                              />
                              <button
                                type="button"
                                className="secondary nudge-btn"
                                onClick={() => nudgeSelected(prop, 1)}
                              >
                                +1
                              </button>
                              <button
                                type="button"
                                className="secondary nudge-btn"
                                onClick={() => nudgeSelected(prop, 10)}
                              >
                                +10
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className="field">
                        <label>องศาเอียง ({activeSlot.rotation || 0}°)</label>
                        <div className="nudge-row">
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => nudgeSelected('rotation', -5)}
                          >
                            -5°
                          </button>
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => nudgeSelected('rotation', -1)}
                          >
                            -1°
                          </button>
                          <input
                            type="number"
                            min={-180}
                            max={180}
                            value={activeSlot.rotation || 0}
                            onChange={(e) =>
                              updateSlotProp(safeSelectedIdx, 'rotation', Number(e.target.value) || 0)
                            }
                          />
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => nudgeSelected('rotation', 1)}
                          >
                            +1°
                          </button>
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => nudgeSelected('rotation', 5)}
                          >
                            +5°
                          </button>
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => updateSlotProp(safeSelectedIdx, 'rotation', 0)}
                          >
                            0°
                          </button>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {wizardStep === 3 && (
            <div className="stack" style={{ gap: 14 }}>
              <div
                style={{
                  border: '1px solid var(--border)',
                  borderRadius: 12,
                  padding: 14,
                  background: '#f8fafc',
                  display: 'flex',
                  gap: 16,
                  alignItems: 'center',
                  flexWrap: 'wrap',
                }}
              >
                <div className="frame-preview-scroll" style={{ maxWidth: 180 }}>
                  {renderPreviewCanvas(Math.min(160 / canvasWidth, 230 / canvasHeight))}
                </div>
                <div className="stack" style={{ gap: 6, flex: 1, minWidth: 200 }}>
                  <strong style={{ fontSize: 16 }}>{frameName || '(ยังไม่ตั้งชื่อ)'}</strong>
                  <div className="row">
                    <span className="badge">
                      หมวด: {selectedCategoryObj?.name || '—'} (
                      {formatBaht(selectedCategoryObj?.price_satang || 0)})
                    </span>
                    <span className="badge ok">
                      ถ่ายจริง {requiredShots} รูป · {slots.length} ช่อง
                      {isSharedLayout ? ' (DNP 2 แถบ)' : ''}
                    </span>
                  </div>
                  <div className="muted">
                    ขนาดกรอบ: {canvasWidth} × {canvasHeight} px · Overlay:{' '}
                    {activeOverlaySrc ? 'มีไฟล์ PNG แล้ว' : 'ไม่มีไฟล์ Overlay'}
                  </div>
                </div>
              </div>

              {booths.length > 0 && (
                <div className="field">
                  <label>จำกัดเฉพาะเครื่องบูธ (ไม่เลือก = ใช้ได้ทุกเครื่อง)</label>
                  <div className="row" style={{ gap: 10 }}>
                    {booths.map((b) => (
                      <label key={b.id} className="row" style={{ cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={selectedBoothIds.includes(b.id)}
                          onChange={(e) =>
                            setSelectedBoothIds((prev) =>
                              e.target.checked ? [...prev, b.id] : prev.filter((id) => id !== b.id),
                            )
                          }
                        />
                        <span>{b.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="sheet-footer">
          {wizardStep === 1 ? (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                onClose();
              }}
            >
              ยกเลิก
            </button>
          ) : (
            <button
              type="button"
              className="secondary"
              onClick={() => setWizardStep((s) => (s === 3 ? 2 : 1))}
            >
              <ArrowLeft size={14} /> ย้อนกลับ
            </button>
          )}

          {wizardStep < 3 ? (
            <button
              type="button"
              disabled={wizardStep === 1 && !canProceedStep1}
              onClick={() => setWizardStep((s) => (s === 1 ? 2 : 3))}
            >
              {wizardStep === 1 ? 'ถัดไป: วางช่องรูป' : 'ถัดไป: ตรวจสอบ'} <ArrowRight size={14} />
            </button>
          ) : (
            <button type="button" onClick={onSave} disabled={busy || !canProceedStep1}>
              {busy ? <Loader2 size={14} className="spin" /> : <Check size={14} />}{' '}
              {busy ? busyLabel || 'กำลังบันทึก...' : editingFrameId ? 'บันทึกการแก้ไข' : 'บันทึกกรอบรูปนี้'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
