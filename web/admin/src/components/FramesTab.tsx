import { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2, Upload } from 'lucide-react';
import { adminApi } from '../api';
import { formatBaht, readFileAsDataUrl } from '../../../shared/format';
import type { AuthRole, FrameItem, FrameSlot } from '../../../shared/types';

interface AdminCategory {
  id: string;
  name: string;
  description: string;
  price_satang: number;
  extra_print_enabled: boolean;
  extra_print_price_satang: number;
  max_extra_prints: number;
  enabled: boolean;
  isShared?: boolean;
}

interface PresetDef {
  label: string;
  canvasWidth: number;
  canvasHeight: number;
  slots: FrameSlot[];
}

export function FramesTab({ role }: { role: AuthRole }) {
  const isSuperAdmin = role === 'superadmin';
  const [categories, setCategories] = useState<AdminCategory[]>([]);
  const [frames, setFrames] = useState<FrameItem[]>([]);
  const [presets, setPresets] = useState<Record<string, PresetDef>>({});
  const [booths, setBooths] = useState<Array<{ id: string; name: string }>>([]);

  // New Category form
  const [catName, setCatName] = useState('');
  const [catPriceThb, setCatPriceThb] = useState('100');
  const [catExtraEnabled, setCatExtraEnabled] = useState(true);
  const [catExtraPriceThb, setCatExtraPriceThb] = useState('50');
  const [catMaxExtra, setCatMaxExtra] = useState('5');

  // New Frame editor
  const [frameName, setFrameName] = useState('');
  const [frameCategoryId, setFrameCategoryId] = useState('');
  const [canvasWidth, setCanvasWidth] = useState(600);
  const [canvasHeight, setCanvasHeight] = useState(1800);
  const [slots, setSlots] = useState<FrameSlot[]>([
    { x: 40, y: 60, width: 520, height: 370, rotation: 0 },
    { x: 40, y: 455, width: 520, height: 370, rotation: 0 },
    { x: 40, y: 850, width: 520, height: 370, rotation: 0 },
    { x: 40, y: 1245, width: 520, height: 370, rotation: 0 },
  ]);
  const [selectedSlotIdx, setSelectedSlotIdx] = useState(0);
  const [overlayDataUrl, setOverlayDataUrl] = useState('');
  const [selectedBoothIds, setSelectedBoothIds] = useState<string[]>([]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [cats, frs, settingsRes, boothList] = await Promise.all([
        adminApi<AdminCategory[]>('/api/admin/categories'),
        adminApi<FrameItem[]>('/api/admin/frames'),
        adminApi<{ framePresets: Record<string, PresetDef> }>('/api/admin/settings'),
        adminApi<Array<{ id: string; name: string }>>('/api/admin/booths'),
      ]);
      setCategories(cats);
      setFrames(frs);
      setPresets(settingsRes.framePresets || {});
      setBooths(boothList);
      const editableCats = isSuperAdmin ? cats : cats.filter((c) => !c.isShared);
      if (!frameCategoryId && editableCats.length > 0) setFrameCategoryId(editableCats[0].id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลกรอบรูปไม่สำเร็จ');
    }
  }, [frameCategoryId, isSuperAdmin]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function createCategory() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await adminApi('/api/admin/categories', {
        method: 'POST',
        body: JSON.stringify({
          name: catName.trim(),
          priceSatang: Math.round(Number(catPriceThb) * 100),
          extraPrintEnabled: catExtraEnabled,
          extraPrintPriceSatang: Math.round(Number(catExtraPriceThb) * 100),
          maxExtraPrints: Number(catMaxExtra),
        }),
      });
      setCatName('');
      setNotice('เพิ่มหมวดหมู่กรอบรูปแล้ว');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มหมวดหมู่ไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function toggleCategory(c: AdminCategory) {
    await adminApi(`/api/admin/categories/${encodeURIComponent(c.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !c.enabled }),
    });
    await loadAll();
  }

  async function deleteCategory(c: AdminCategory) {
    await adminApi(`/api/admin/categories/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
    await loadAll();
  }

  function applyPreset(presetKey: string) {
    const p = presets[presetKey];
    if (!p) return;
    setCanvasWidth(p.canvasWidth);
    setCanvasHeight(p.canvasHeight);
    setSlots(structuredClone(p.slots));
    setSelectedSlotIdx(0);
  }

  async function createFrame() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await adminApi('/api/admin/frames', {
        method: 'POST',
        body: JSON.stringify({
          categoryId: frameCategoryId,
          name: frameName.trim(),
          overlayDataUrl: overlayDataUrl || undefined,
          canvasWidth,
          canvasHeight,
          slots,
          boothIds: selectedBoothIds.length > 0 ? selectedBoothIds : null,
        }),
      });
      setFrameName('');
      setOverlayDataUrl('');
      setNotice('เพิ่มกรอบรูปเรียบร้อยแล้ว (เครื่องบูธจะซิงค์อัตโนมัติ)');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มกรอบรูปไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function toggleFrame(f: FrameItem) {
    await adminApi(`/api/admin/frames/${encodeURIComponent(f.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !f.enabled }),
    });
    await loadAll();
  }

  async function deleteFrame(f: FrameItem) {
    await adminApi(`/api/admin/frames/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
    await loadAll();
  }

  const previewScale = Math.min(240 / canvasWidth, 380 / canvasHeight);
  const activeSlot = slots[selectedSlotIdx];

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      <div className="grid-2">
        <div className="card">
          <h2>เพิ่มหมวดหมู่กรอบรูปและราคา</h2>
          <div className="stack">
            <div className="grid-2">
              <div className="field">
                <label>ชื่อหมวดหมู่</label>
                <input
                  value={catName}
                  onChange={(e) => setCatName(e.target.value)}
                  placeholder="เช่น Classic 4-Cut, Pastel, VIP"
                />
              </div>
              <div className="field">
                <label>ราคาเริ่มต้น (บาท, ขั้นต่ำ 10)</label>
                <input
                  type="number"
                  min={10}
                  value={catPriceThb}
                  onChange={(e) => setCatPriceThb(e.target.value)}
                />
              </div>
            </div>
            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={catExtraEnabled}
                onChange={(e) => setCatExtraEnabled(e.target.checked)}
              />
              <span>อนุญาตให้ลูกค้าซื้อใบปริ้นเพิ่มได้</span>
            </label>
            {catExtraEnabled && (
              <div className="grid-2">
                <div className="field">
                  <label>ราคาใบปริ้นเพิ่มต่อใบ (บาท)</label>
                  <input
                    type="number"
                    min={0}
                    value={catExtraPriceThb}
                    onChange={(e) => setCatExtraPriceThb(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label>เพิ่มได้สูงสุด (ใบ)</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={catMaxExtra}
                    onChange={(e) => setCatMaxExtra(e.target.value)}
                  />
                </div>
              </div>
            )}
            <button type="button" onClick={createCategory} disabled={busy || !catName.trim()}>
              <Plus size={14} /> เพิ่มหมวดหมู่
            </button>
          </div>
        </div>

        <div className="card">
          <h2>หมวดหมู่ทั้งหมด ({categories.length})</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>หมวดหมู่</th>
                  <th className="num">ราคา</th>
                  <th>ปริ้นเพิ่ม</th>
                  <th>สถานะ</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {categories.map((c) => {
                  const canEdit = isSuperAdmin || !c.isShared;
                  return (
                    <tr key={c.id}>
                      <td>
                        <strong>{c.name}</strong>
                        {c.isShared && !isSuperAdmin && (
                          <span className="badge" style={{ marginLeft: 6 }}>
                            ส่วนกลาง
                          </span>
                        )}
                      </td>
                      <td className="num">{formatBaht(c.price_satang)}</td>
                      <td className="muted">
                        {c.extra_print_enabled
                          ? `+${formatBaht(c.extra_print_price_satang)}/ใบ (สูงสุด ${c.max_extra_prints})`
                          : 'ปิด'}
                      </td>
                      <td>
                        <span className={`badge ${c.enabled ? 'ok' : 'danger'}`}>
                          {c.enabled ? 'เปิด' : 'ปิด'}
                        </span>
                      </td>
                      <td>
                        {canEdit ? (
                          <div className="row">
                            <button type="button" className="sm secondary" onClick={() => toggleCategory(c)}>
                              {c.enabled ? 'ปิด' : 'เปิด'}
                            </button>
                            <button type="button" className="sm secondary" onClick={() => deleteCategory(c)}>
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ) : (
                          <span className="muted" style={{ fontSize: 12 }}>
                            ใช้ร่วมจากส่วนกลาง
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {categories.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      ยังไม่มีหมวดหมู่ กรุณาสร้างหมวดหมู่ก่อนเพิ่มกรอบรูป
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>สร้างกรอบรูปใหม่ &amp; กำหนดตำแหน่งช่องรูป (Visual Slot Editor)</h2>
        <div className="grid-split">
          <div className="stack">
            <div className="grid-2">
              <div className="field">
                <label>หมวดหมู่</label>
                <select value={frameCategoryId} onChange={(e) => setFrameCategoryId(e.target.value)}>
                  {(isSuperAdmin ? categories : categories.filter((c) => !c.isShared)).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({formatBaht(c.price_satang)})
                    </option>
                  ))}
                  {!isSuperAdmin && categories.filter((c) => !c.isShared).length === 0 && (
                    <option value="">กรุณาสร้างหมวดหมู่ของร้านคุณก่อนด้านบน</option>
                  )}
                </select>
              </div>
              <div className="field">
                <label>ชื่อกรอบรูป</label>
                <input
                  value={frameName}
                  onChange={(e) => setFrameName(e.target.value)}
                  placeholder="เช่น Pink Minimal Strip"
                />
              </div>
            </div>

            <div className="field">
              <label>เลือกเลย์เอาต์สำเร็จรูป (Preset)</label>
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
                <label>กว้าง (px)</label>
                <input
                  type="number"
                  value={canvasWidth}
                  onChange={(e) => setCanvasWidth(Math.max(200, Number(e.target.value) || 600))}
                />
              </div>
              <div className="field">
                <label>สูง (px)</label>
                <input
                  type="number"
                  value={canvasHeight}
                  onChange={(e) => setCanvasHeight(Math.max(200, Number(e.target.value) || 1800))}
                />
              </div>
            </div>

            <div className="field">
              <label>อัปโหลดไฟล์กรอบ PNG พื้นใส (Overlay)</label>
              <div className="row">
                <label style={{ cursor: 'pointer' }}>
                  <input
                    type="file"
                    accept="image/png,image/webp"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      const dataUrl = await readFileAsDataUrl(f);
                      setOverlayDataUrl(dataUrl);
                    }}
                  />
                  <span className="badge" style={{ padding: '8px 12px' }}>
                    <Upload size={13} /> เลือกไฟล์ PNG
                  </span>
                </label>
                {overlayDataUrl && <span className="muted">เลือกไฟล์กรอบแล้ว</span>}
              </div>
            </div>

            {activeSlot && (
              <div
                style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 12 }}
                className="stack"
              >
                <div className="between">
                  <strong>
                    ปรับพิกัดช่องรูปที่ #{selectedSlotIdx + 1} (จาก {slots.length} ช่อง)
                  </strong>
                  <div className="row">
                    <button
                      type="button"
                      className="sm secondary"
                      onClick={() => {
                        setSlots([...slots, { x: 40, y: 40, width: 400, height: 300, rotation: 0 }]);
                        setSelectedSlotIdx(slots.length);
                      }}
                    >
                      <Plus size={12} /> เพิ่มช่อง
                    </button>
                    {slots.length > 1 && (
                      <button
                        type="button"
                        className="sm secondary"
                        onClick={() => {
                          const next = slots.filter((_, i) => i !== selectedSlotIdx);
                          setSlots(next);
                          setSelectedSlotIdx(Math.max(0, selectedSlotIdx - 1));
                        }}
                      >
                        <Trash2 size={12} /> ลบช่องนี้
                      </button>
                    )}
                  </div>
                </div>
                <div className="grid-2">
                  {(['x', 'y', 'width', 'height'] as const).map((prop) => (
                    <div key={prop} className="field">
                      <label>{prop.toUpperCase()} (px)</label>
                      <input
                        type="number"
                        value={activeSlot[prop]}
                        onChange={(e) => {
                          const next = [...slots];
                          next[selectedSlotIdx] = {
                            ...next[selectedSlotIdx],
                            [prop]: Number(e.target.value) || 0,
                          };
                          setSlots(next);
                        }}
                      />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {booths.length > 0 && (
              <div className="field">
                <label>จำกัดเฉพาะเครื่องบูธ (ไม่เลือก = ใช้ได้ทุกเครื่อง)</label>
                <div className="row">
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

            <button
              type="button"
              onClick={createFrame}
              disabled={busy || !frameName.trim() || !frameCategoryId}
            >
              <Plus size={14} /> บันทึกกรอบรูปนี้
            </button>
          </div>

          <div className="stack" style={{ alignItems: 'center' }}>
            <span className="muted">
              คลิกที่ช่องสีฟ้าเพื่อเลือกแก้ไขพิกัด ({canvasWidth}x{canvasHeight}px)
            </span>
            <div
              className="frame-preview-box"
              style={{
                width: Math.round(canvasWidth * previewScale),
                height: Math.round(canvasHeight * previewScale),
              }}
            >
              {slots.map((s, idx) => (
                <div
                  key={idx}
                  className={`frame-slot-box ${idx === selectedSlotIdx ? 'selected' : ''}`}
                  onClick={() => setSelectedSlotIdx(idx)}
                  style={{
                    left: Math.round(s.x * previewScale),
                    top: Math.round(s.y * previewScale),
                    width: Math.round(s.width * previewScale),
                    height: Math.round(s.height * previewScale),
                  }}
                >
                  #{idx + 1}
                </div>
              ))}
              {overlayDataUrl && (
                <img
                  src={overlayDataUrl}
                  alt="Frame Overlay"
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    pointerEvents: 'none',
                  }}
                />
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>กรอบรูปทั้งหมด ({frames.length})</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>กรอบรูป</th>
                <th>หมวดหมู่</th>
                <th>ขนาด / ช่องรูป</th>
                <th>เครื่องที่ใช้ได้</th>
                <th>สถานะ</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {frames.map((f) => (
                <tr key={f.id}>
                  <td>
                    <div className="row">
                      {f.overlayUrl && (
                        <img
                          src={f.overlayUrl}
                          alt={f.name}
                          style={{
                            width: 28,
                            height: 42,
                            objectFit: 'contain',
                            background: '#1e293b',
                            borderRadius: 4,
                          }}
                        />
                      )}
                      <strong>{f.name}</strong>
                      {f.isShared && !isSuperAdmin && <span className="badge">ส่วนกลาง</span>}
                    </div>
                  </td>
                  <td>
                    {f.categoryName} ({formatBaht(f.priceSatang)})
                  </td>
                  <td>
                    {f.canvasWidth}x{f.canvasHeight} · {f.slots.length} ช่อง
                  </td>
                  <td className="muted">
                    {f.boothIds && f.boothIds.length > 0 ? f.boothIds.join(', ') : 'ทุกเครื่อง'}
                  </td>
                  <td>
                    <span className={`badge ${f.enabled ? 'ok' : 'danger'}`}>{f.enabled ? 'เปิด' : 'ปิด'}</span>
                  </td>
                  <td>
                    {isSuperAdmin || !f.isShared ? (
                      <div className="row">
                        <button type="button" className="sm secondary" onClick={() => toggleFrame(f)}>
                          {f.enabled ? 'ปิด' : 'เปิด'}
                        </button>
                        <button type="button" className="sm secondary" onClick={() => deleteFrame(f)}>
                          <Trash2 size={12} />
                        </button>
                      </div>
                    ) : (
                      <span className="muted" style={{ fontSize: 12 }}>
                        ส่วนกลาง
                      </span>
                    )}
                  </td>
                </tr>
              ))}
              {frames.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">
                    ยังไม่มีกรอบรูป
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
