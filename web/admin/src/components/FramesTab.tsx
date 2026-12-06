import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlignCenterHorizontal,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Columns2,
  Copy,
  Edit3,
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
import { adminApi } from '../api';
import {
  formatBaht,
  getRequiredShotCount,
  getSlotPhotoIndex,
  hasSharedPhotoSlots,
  readFileAsDataUrl,
  readImageDimensions,
} from '../../../shared/format';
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

interface DragState {
  mode: 'move' | 'resize';
  slotIdx: number;
  startClientX: number;
  startClientY: number;
  origX: number;
  origY: number;
  origW: number;
  origH: number;
}

const PHOTO_COLORS = [
  '#e11d48', // #1 Rose
  '#0284c7', // #2 Sky
  '#059669', // #3 Emerald
  '#d97706', // #4 Amber
  '#7c3aed', // #5 Violet
  '#db2777', // #6 Pink
  '#0d9488', // #7 Teal
  '#ea580c', // #8 Orange
];

function photoColor(photoIdx: number): string {
  return PHOTO_COLORS[Math.abs(photoIdx) % PHOTO_COLORS.length];
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

const DEFAULT_SLOTS: FrameSlot[] = [
  { x: 40, y: 60, width: 520, height: 370, rotation: 0, photoIndex: 0 },
  { x: 40, y: 455, width: 520, height: 370, rotation: 0, photoIndex: 1 },
  { x: 40, y: 850, width: 520, height: 370, rotation: 0, photoIndex: 2 },
  { x: 40, y: 1245, width: 520, height: 370, rotation: 0, photoIndex: 3 },
];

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

  // Frame editor (supports both Create new and Edit existing frame)
  const editorCardRef = useRef<HTMLDivElement | null>(null);
  const [editingFrameId, setEditingFrameId] = useState<string | null>(null);
  const [frameName, setFrameName] = useState('');
  const [frameCategoryId, setFrameCategoryId] = useState('');
  const [canvasWidth, setCanvasWidth] = useState(600);
  const [canvasHeight, setCanvasHeight] = useState(1800);
  const [slots, setSlots] = useState<FrameSlot[]>(() => structuredClone(DEFAULT_SLOTS));
  const [selectedSlotIdx, setSelectedSlotIdx] = useState(0);
  const [overlayDataUrl, setOverlayDataUrl] = useState('');
  const [existingOverlayUrl, setExistingOverlayUrl] = useState('');
  const [selectedBoothIds, setSelectedBoothIds] = useState<string[]>([]);
  const [snapToGrid, setSnapToGrid] = useState(true);
  const [overlayOpacity, setOverlayOpacity] = useState<number>(1);
  const [previewBg, setPreviewBg] = useState<'light' | 'dark'>('light');
  const [previewZoom, setPreviewZoom] = useState<number>(1);
  const [expandedPreview, setExpandedPreview] = useState(false);
  const [fsNudgeProp, setFsNudgeProp] = useState<'x' | 'y' | 'width' | 'height'>('y');
  const [showCutLine, setShowCutLine] = useState(false);
  const [syncDnpPair, setSyncDnpPair] = useState(false);
  const dragRef = useRef<DragState | null>(null);
  const activeScaleRef = useRef<number>(1);

  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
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
      if (editableCats.length > 0) {
        setFrameCategoryId((prev) => prev || editableCats[0].id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลกรอบรูปไม่สำเร็จ');
    }
  }, [isSuperAdmin]);

  const refreshCategories = useCallback(async () => {
    const cats = await adminApi<AdminCategory[]>('/api/admin/categories');
    setCategories(cats);
    const editableCats = isSuperAdmin ? cats : cats.filter((c) => !c.isShared);
    if (editableCats.length > 0) {
      setFrameCategoryId((prev) => prev || editableCats[0].id);
    }
  }, [isSuperAdmin]);

  const refreshFrames = useCallback(async () => {
    const frs = await adminApi<FrameItem[]>('/api/admin/frames');
    setFrames(frs);
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!notice) return undefined;
    const t = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(t);
  }, [notice]);

  async function createCategory() {
    setBusy(true);
    setBusyLabel('กำลังเพิ่มหมวดหมู่...');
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
      await refreshCategories();
      setNotice('เพิ่มหมวดหมู่กรอบรูปเรียบร้อยแล้ว');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เพิ่มหมวดหมู่ไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  async function toggleCategory(c: AdminCategory) {
    setBusy(true);
    setBusyLabel('กำลังอัปเดตสถานะหมวดหมู่...');
    try {
      await adminApi(`/api/admin/categories/${encodeURIComponent(c.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !c.enabled }),
      });
      await refreshCategories();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตหมวดหมู่ไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  async function deleteCategory(c: AdminCategory) {
    setBusy(true);
    setBusyLabel('กำลังลบหมวดหมู่...');
    try {
      await adminApi(`/api/admin/categories/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
      await refreshCategories();
      setNotice('ลบหมวดหมู่แล้ว');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลบหมวดหมู่ไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  function applyPreset(presetKey: string) {
    const p = presets[presetKey];
    if (!p) return;
    const nextSlots = p.slots.map((s, idx) => ({
      ...s,
      photoIndex: getSlotPhotoIndex(s, idx),
    }));
    const isDnpSplit = presetKey.includes('dnp') || hasSharedPhotoSlots(nextSlots);
    setCanvasWidth(p.canvasWidth);
    setCanvasHeight(p.canvasHeight);
    setSlots(nextSlots);
    setSelectedSlotIdx(0);
    setShowCutLine(isDnpSplit);
    setSyncDnpPair(isDnpSplit);
  }

  function resetEditor() {
    setEditingFrameId(null);
    setFrameName('');
    setOverlayDataUrl('');
    setExistingOverlayUrl('');
    setSelectedBoothIds([]);
    setCanvasWidth(600);
    setCanvasHeight(1800);
    setSlots(structuredClone(DEFAULT_SLOTS));
    setSelectedSlotIdx(0);
    setShowCutLine(false);
    setSyncDnpPair(false);
  }

  function startEditingFrame(f: FrameItem) {
    const loadedSlots: FrameSlot[] =
      f.slots.length > 0
        ? f.slots.map((s, idx) => ({
            x: Math.round(s.x),
            y: Math.round(s.y),
            width: Math.round(s.width),
            height: Math.round(s.height),
            rotation: Number(s.rotation || 0),
            photoIndex: getSlotPhotoIndex(s, idx),
          }))
        : structuredClone(DEFAULT_SLOTS);
    const hasShared = hasSharedPhotoSlots(loadedSlots);
    setEditingFrameId(f.id);
    setFrameName(f.name);
    setFrameCategoryId(f.categoryId);
    setCanvasWidth(f.canvasWidth);
    setCanvasHeight(f.canvasHeight);
    setSlots(loadedSlots);
    setSelectedSlotIdx(0);
    setOverlayDataUrl('');
    setExistingOverlayUrl(f.overlayUrl || '');
    setSelectedBoothIds(Array.isArray(f.boothIds) ? [...f.boothIds] : []);
    setShowCutLine(hasShared);
    setSyncDnpPair(hasShared);
    setNotice(`กำลังแก้ไขกรอบรูป "${f.name}" — ปรับพิกัดช่องที่ต้องการแล้วกดบันทึกได้เลย`);
    editorCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function applyGeometryWithOptionalPairSync(
    prev: FrameSlot[],
    idx: number,
    updater: (cur: FrameSlot) => FrameSlot,
  ): FrameSlot[] {
    if (!prev[idx]) return prev;
    const next = [...prev];
    const orig = prev[idx];
    const updated = updater({ ...orig });
    next[idx] = updated;

    if (syncDnpPair) {
      const halfW = Math.round(canvasWidth / 2);
      const origPhotoIdx = getSlotPhotoIndex(orig, idx);
      const origOnLeft = orig.x + orig.width / 2 < halfW;
      const updatedOnLeft = updated.x + updated.width / 2 < halfW;
      for (let j = 0; j < next.length; j += 1) {
        if (j === idx) continue;
        const peer = next[j];
        if (getSlotPhotoIndex(peer, j) !== origPhotoIdx) continue;
        const peerOnLeft = peer.x + peer.width / 2 < halfW;
        if (peerOnLeft === origOnLeft) continue;
        next[j] = {
          ...peer,
          x: updatedOnLeft ? updated.x + halfW : updated.x - halfW,
          y: updated.y,
          width: updated.width,
          height: updated.height,
          rotation: updated.rotation,
        };
      }
    }
    return next;
  }

  function updateSlotProp(idx: number, prop: keyof FrameSlot, rawVal: number) {
    if (prop === 'photoIndex') {
      setSlots((prev) => {
        if (!prev[idx]) return prev;
        const next = [...prev];
        next[idx] = {
          ...next[idx],
          photoIndex: Math.max(0, Math.min(15, Math.round(rawVal))),
        };
        return next;
      });
      return;
    }

    setSlots((prev) =>
      applyGeometryWithOptionalPairSync(prev, idx, (cur) => {
        if (prop === 'width' || prop === 'height') {
          cur[prop] = Math.max(
            20,
            Math.min(prop === 'width' ? canvasWidth : canvasHeight, Math.round(rawVal)),
          );
        } else if (prop === 'rotation') {
          cur.rotation = Math.max(-180, Math.min(180, Math.round(rawVal)));
        } else {
          cur[prop] = Math.round(rawVal);
        }
        return cur;
      }),
    );
  }

  function nudgeSelected(prop: keyof FrameSlot, delta: number) {
    const cur = slots[selectedSlotIdx];
    if (!cur) return;
    updateSlotProp(selectedSlotIdx, prop, Number(cur[prop] || 0) + delta);
  }

  function addSmartSlot() {
    if (slots.length >= 16) {
      setError('เพิ่มได้สูงสุด 16 ช่องต่อกรอบรูป');
      return;
    }
    const ref = slots[selectedSlotIdx] || slots[slots.length - 1];
    const baseW = ref ? ref.width : Math.min(400, Math.round(canvasWidth * 0.8));
    const baseH = ref ? ref.height : Math.min(300, Math.round(canvasHeight * 0.25));
    const nextX = ref ? Math.min(Math.max(0, ref.x + 20), Math.max(0, canvasWidth - baseW)) : 40;
    const nextY = ref ? Math.min(Math.max(0, ref.y + 40), Math.max(0, canvasHeight - baseH)) : 40;
    const nextPhotoIdx = Math.min(15, getRequiredShotCount(slots));
    const newSlot: FrameSlot = {
      x: nextX,
      y: nextY,
      width: baseW,
      height: baseH,
      rotation: 0,
      photoIndex: nextPhotoIdx,
    };
    setSlots((prev) => {
      const next = [...prev, newSlot];
      setSelectedSlotIdx(next.length - 1);
      return next;
    });
  }

  function duplicateSelectedSlot() {
    if (slots.length >= 16) {
      setError('เพิ่มได้สูงสุด 16 ช่องต่อกรอบรูป');
      return;
    }
    const cur = slots[selectedSlotIdx];
    if (!cur) return;
    const copy: FrameSlot = {
      ...cur,
      x: Math.min(cur.x + 25, Math.max(0, canvasWidth - cur.width)),
      y: Math.min(cur.y + 25, Math.max(0, canvasHeight - cur.height)),
      photoIndex: getSlotPhotoIndex(cur, selectedSlotIdx),
    };
    setSlots((prev) => {
      const next = [...prev.slice(0, selectedSlotIdx + 1), copy, ...prev.slice(selectedSlotIdx + 1)];
      setSelectedSlotIdx(selectedSlotIdx + 1);
      return next;
    });
  }

  function mirrorLeftToRightDnp() {
    setError(null);
    const halfW = Math.round(canvasWidth / 2);
    const leftSlots = slots.filter((s) => s.x + s.width / 2 <= halfW);
    if (leftSlots.length === 0) {
      setError('ไม่พบช่องรูปฝั่งซ้าย กรุณาวางช่องรูปอย่างน้อย 1 ช่องในครึ่งซ้ายก่อนคัดลอกไปฝั่งขวา');
      return;
    }
    if (leftSlots.length * 2 > 16) {
      setError('คัดลอกฝั่งขวาได้สูงสุด 8 คู่ (รวม 16 ช่อง)');
      return;
    }
    const normalizedLeft = leftSlots.map((s, idx) => ({
      ...s,
      photoIndex: getSlotPhotoIndex(s, idx),
    }));
    const mirroredRight = normalizedLeft.map((s) => ({
      ...s,
      x: Math.round(s.x + halfW),
    }));
    const combined = [...normalizedLeft, ...mirroredRight];
    setSlots(combined);
    setSelectedSlotIdx(0);
    setShowCutLine(true);
    setSyncDnpPair(true);
    setNotice(
      `คัดลอกฝั่งซ้ายไปฝั่งขวาเรียบร้อยแล้ว — ถ่ายจริง ${getRequiredShotCount(combined)} รูป · วางลง ${combined.length} ช่อง (พร้อมเส้นตัดกลาง DNP 50%)`,
    );
  }

  function moveSlotOrder(delta: -1 | 1) {
    const targetIdx = selectedSlotIdx + delta;
    if (targetIdx < 0 || targetIdx >= slots.length) return;
    setSlots((prev) => {
      const next = [...prev];
      const [moved] = next.splice(selectedSlotIdx, 1);
      next.splice(targetIdx, 0, moved);
      return next;
    });
    setSelectedSlotIdx(targetIdx);
  }

  function centerSelectedHorizontally() {
    const cur = slots[selectedSlotIdx];
    if (!cur) return;
    if (showCutLine) {
      const halfW = Math.round(canvasWidth / 2);
      const onLeft = cur.x + cur.width / 2 < halfW;
      const targetX = onLeft
        ? Math.round((halfW - cur.width) / 2)
        : halfW + Math.round((halfW - cur.width) / 2);
      updateSlotProp(selectedSlotIdx, 'x', targetX);
    } else {
      updateSlotProp(selectedSlotIdx, 'x', Math.round((canvasWidth - cur.width) / 2));
    }
  }

  function matchFirstSlotSize() {
    const first = slots[0];
    if (!first || selectedSlotIdx === 0) return;
    setSlots((prev) =>
      applyGeometryWithOptionalPairSync(prev, selectedSlotIdx, (cur) => ({
        ...cur,
        width: first.width,
        height: first.height,
      })),
    );
  }

  async function handleOverlayFileChange(file: File) {
    setError(null);
    const dataUrl = await readFileAsDataUrl(file);
    setOverlayDataUrl(dataUrl);
    try {
      const dims = await readImageDimensions(dataUrl);
      if (dims.width >= 200 && dims.height >= 200) {
        if (dims.width !== canvasWidth || dims.height !== canvasHeight) {
          setCanvasWidth(dims.width);
          setCanvasHeight(dims.height);
          setNotice(`ตรวจพบขนาดไฟล์ PNG: ${dims.width}×${dims.height}px — ปรับขนาดกรอบให้อัตโนมัติแล้ว`);
        }
      }
    } catch {
      // Keep manual dimensions if browser cannot inspect dimensions
    }
  }

  async function saveFrame() {
    setBusy(true);
    const approxMb = overlayDataUrl ? (overlayDataUrl.length * 0.75) / (1024 * 1024) : 0;
    setBusyLabel(
      approxMb >= 0.3
        ? `กำลังอัปโหลดและบันทึกกรอบรูป (${approxMb.toFixed(1)} MB)...`
        : editingFrameId
          ? 'กำลังบันทึกการแก้ไขกรอบรูป...'
          : 'กำลังบันทึกกรอบรูป...',
    );
    setError(null);
    setNotice(null);
    try {
      const normalizedSlots = slots.map((s, idx) => ({
        x: Math.round(s.x),
        y: Math.round(s.y),
        width: Math.round(s.width),
        height: Math.round(s.height),
        rotation: Number(s.rotation || 0),
        photoIndex: getSlotPhotoIndex(s, idx),
      }));
      const payload = {
        categoryId: frameCategoryId,
        name: frameName.trim(),
        overlayDataUrl: overlayDataUrl || undefined,
        canvasWidth: Math.round(canvasWidth),
        canvasHeight: Math.round(canvasHeight),
        slots: normalizedSlots,
        boothIds: selectedBoothIds.length > 0 ? selectedBoothIds : null,
      };

      if (editingFrameId) {
        await adminApi(`/api/admin/frames/${encodeURIComponent(editingFrameId)}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
        await refreshFrames();
        setNotice(`อัปเดตกรอบรูป "${payload.name}" เรียบร้อยแล้ว (เครื่องบูธจะซิงค์อัตโนมัติ)`);
        resetEditor();
      } else {
        await adminApi('/api/admin/frames', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setFrameName('');
        setOverlayDataUrl('');
        await refreshFrames();
        setNotice('เพิ่มกรอบรูปเรียบร้อยแล้ว (เครื่องบูธจะซิงค์อัตโนมัติ)');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'บันทึกกรอบรูปไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  async function toggleFrame(f: FrameItem) {
    setBusy(true);
    setBusyLabel('กำลังอัปเดตสถานะกรอบรูป...');
    try {
      await adminApi(`/api/admin/frames/${encodeURIComponent(f.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !f.enabled }),
      });
      await refreshFrames();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตสถานะไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  async function deleteFrame(f: FrameItem) {
    if (!window.confirm(`ยืนยันลบกรอบรูป "${f.name}"?`)) return;
    setBusy(true);
    setBusyLabel('กำลังลบกรอบรูป...');
    try {
      await adminApi(`/api/admin/frames/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
      if (editingFrameId === f.id) resetEditor();
      await refreshFrames();
      setNotice(`ลบกรอบรูป "${f.name}" แล้ว`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลบกรอบรูปไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  const baseInlineScale = Math.min(440 / canvasWidth, 640 / canvasHeight);
  const previewScale = baseInlineScale * previewZoom;
  const fullScreenBaseScale =
    typeof window !== 'undefined'
      ? Math.min((window.innerWidth - 48) / canvasWidth, (window.innerHeight - 250) / canvasHeight)
      : baseInlineScale;
  const fullScreenScale = Math.max(0.18, fullScreenBaseScale) * previewZoom;
  const safeSelectedIdx = Math.min(selectedSlotIdx, Math.max(0, slots.length - 1));
  const activeSlot = slots[safeSelectedIdx];
  const activePhotoIdx = activeSlot ? getSlotPhotoIndex(activeSlot, safeSelectedIdx) : 0;
  const requiredShots = getRequiredShotCount(slots);
  const isSharedLayout = hasSharedPhotoSlots(slots);
  const activeOverlaySrc = overlayDataUrl || existingOverlayUrl;
  const maxSelectablePhotoNum = Math.min(16, Math.max(slots.length, requiredShots + 1));

  function snap(val: number) {
    return snapToGrid ? Math.round(val / 5) * 5 : Math.round(val);
  }

  function cycleOverlayOpacity() {
    setOverlayOpacity((prev) => (prev >= 0.99 ? 0.65 : prev >= 0.6 ? 0.35 : prev > 0 ? 0 : 1));
  }

  function cyclePreviewZoom() {
    setPreviewZoom((prev) => (prev < 1.4 ? 1.5 : prev < 1.9 ? 2 : 1));
  }

  function handleSlotPointerDown(
    e: React.PointerEvent<HTMLDivElement>,
    idx: number,
    mode: 'move' | 'resize',
    scaleUsed: number,
  ) {
    e.stopPropagation();
    const s = slots[idx];
    if (!s) return;
    setSelectedSlotIdx(idx);
    activeScaleRef.current = scaleUsed;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      mode,
      slotIdx: idx,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: s.x,
      origY: s.y,
      origW: s.width,
      origH: s.height,
    };
  }

  function handleSlotPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag) return;
    const scale = activeScaleRef.current || previewScale;
    const dx = (e.clientX - drag.startClientX) / scale;
    const dy = (e.clientY - drag.startClientY) / scale;
    setSlots((prev) =>
      applyGeometryWithOptionalPairSync(prev, drag.slotIdx, (cur) => {
        if (drag.mode === 'move') {
          cur.x = Math.max(-cur.width + 20, Math.min(canvasWidth - 20, snap(drag.origX + dx)));
          cur.y = Math.max(-cur.height + 20, Math.min(canvasHeight - 20, snap(drag.origY + dy)));
        } else {
          cur.width = Math.max(20, Math.min(canvasWidth, snap(drag.origW + dx)));
          cur.height = Math.max(20, Math.min(canvasHeight, snap(drag.origH + dy)));
        }
        return cur;
      }),
    );
  }

  function handleSlotPointerUp() {
    dragRef.current = null;
  }

  function renderPreviewCanvas(scaleUsed: number) {
    return (
      <div
        className={`frame-preview-box ${previewBg === 'dark' ? 'bg-dark' : ''}`}
        style={{
          width: Math.round(canvasWidth * scaleUsed),
          height: Math.round(canvasHeight * scaleUsed),
        }}
        onPointerMove={handleSlotPointerMove}
        onPointerUp={handleSlotPointerUp}
        onPointerCancel={handleSlotPointerUp}
      >
        {slots.map((s, idx) => {
          const isSelected = idx === safeSelectedIdx;
          const pIdx = getSlotPhotoIndex(s, idx);
          const col = photoColor(pIdx);
          return (
            <div
              key={idx}
              className={`frame-slot-box ${isSelected ? 'selected' : ''}`}
              onPointerDown={(e) => handleSlotPointerDown(e, idx, 'move', scaleUsed)}
              style={{
                left: Math.round(s.x * scaleUsed),
                top: Math.round(s.y * scaleUsed),
                width: Math.round(s.width * scaleUsed),
                height: Math.round(s.height * scaleUsed),
                borderColor: col,
                background: hexToRgba(col, isSelected ? 0.34 : 0.2),
                transform: s.rotation ? `rotate(${s.rotation}deg)` : undefined,
              }}
            >
              <span className="photo-tag" style={{ background: col }}>
                รูป #{pIdx + 1}
              </span>
              <span className="frame-slot-meta">
                ช่อง {idx + 1} · {s.width}×{s.height}
              </span>
              {isSelected && (
                <div
                  className="frame-resize-handle"
                  style={{ background: col }}
                  title="ลากเพื่อปรับขนาดช่อง"
                  onPointerDown={(e) => handleSlotPointerDown(e, idx, 'resize', scaleUsed)}
                />
              )}
            </div>
          );
        })}
        {showCutLine && (
          <>
            <div className="frame-cut-line" />
            <div className="frame-cut-label">✂ ตัดกลาง DNP 50%</div>
          </>
        )}
        {activeOverlaySrc && overlayOpacity > 0 && (
          <img
            src={activeOverlaySrc}
            alt="Frame Overlay"
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              pointerEvents: 'none',
              opacity: overlayOpacity,
              zIndex: 10,
            }}
          />
        )}
      </div>
    );
  }

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}
      {busy && (
        <div className="toast-floating busy" role="status" aria-live="polite">
          <Loader2 size={16} className="spin" />
          <span>{busyLabel || 'กำลังบันทึกข้อมูล...'}</span>
        </div>
      )}
      {!busy && notice && (
        <div className="toast-floating ok" role="status" aria-live="polite">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}
      {!busy && error && (
        <div className="toast-floating error" role="alert">
          <span>{error}</span>
        </div>
      )}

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
              {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}{' '}
              {busy ? busyLabel || 'กำลังบันทึก...' : 'เพิ่มหมวดหมู่'}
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

      <div className="card" ref={editorCardRef}>
        <div className="between" style={{ marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>
            {editingFrameId
              ? `แก้ไขกรอบรูป: ${frameName || '(ไม่มีชื่อ)'}`
              : 'สร้างกรอบรูปใหม่ & กำหนดตำแหน่งช่องรูป (Visual Slot Editor)'}
          </h2>
          {editingFrameId && (
            <button type="button" className="sm secondary" onClick={resetEditor}>
              <X size={13} /> ยกเลิกการแก้ไข (กลับไปสร้างกรอบใหม่)
            </button>
          )}
        </div>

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
                  placeholder="เช่น Rainbow Dreamin 2x6x2"
                />
              </div>
            </div>

            <div className="field">
              <label>เลือกเลย์เอาต์สำเร็จรูป (Preset — รองรับ DNP ตัดกลาง 2x6×2)</label>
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
              <label>อัปโหลดไฟล์กรอบ PNG พื้นใส (Overlay — ระบบอ่านขนาดภาพให้อัตโนมัติ)</label>
              <div className="row">
                <label style={{ cursor: 'pointer' }}>
                  <input
                    type="file"
                    accept="image/png,image/webp"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      if (!f) return;
                      await handleOverlayFileChange(f);
                    }}
                  />
                  <span className="badge" style={{ padding: '8px 12px' }}>
                    <Upload size={13} /> {activeOverlaySrc ? 'เปลี่ยนไฟล์ PNG' : 'เลือกไฟล์ PNG'}
                  </span>
                </label>
                {overlayDataUrl && <span className="muted">เลือกไฟล์กรอบใหม่แล้ว</span>}
                {!overlayDataUrl && existingOverlayUrl && <span className="muted">ใช้ไฟล์ Overlay เดิมอยู่</span>}
              </div>
            </div>

            {/* DNP 2x6x2 Auto-Cut Helper Toolbar */}
            <div className="dnp-toolbar">
              <div className="row" style={{ gap: 10 }}>
                <button type="button" className="sm secondary" onClick={mirrorLeftToRightDnp}>
                  <Columns2 size={13} /> คัดลอกฝั่งซ้าย → ขวา (DNP 2×6×2)
                </button>
                <label className="row" style={{ cursor: 'pointer', fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={syncDnpPair}
                    onChange={(e) => setSyncDnpPair(e.target.checked)}
                  />
                  <span>
                    <Link2 size={12} style={{ verticalAlign: -2 }} /> ซิงค์คู่ซ้าย-ขวาอัตโนมัติ
                  </span>
                </label>
                <label className="row" style={{ cursor: 'pointer', fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={showCutLine}
                    onChange={(e) => setShowCutLine(e.target.checked)}
                  />
                  <span>
                    <Scissors size={12} style={{ verticalAlign: -2 }} /> เส้นตัดกลาง DNP 50%
                  </span>
                </label>
              </div>
              <span className="badge ok">
                ถ่ายจริง {requiredShots} รูป · วางลง {slots.length} ช่อง
                {isSharedLayout ? ' (แชร์รูปคู่)' : ''}
              </span>
            </div>

            {/* Slot Selector & Fine-Tuning Inspector */}
            <div
              style={{
                border: '1px solid var(--border)',
                borderRadius: 10,
                padding: 14,
                background: '#fafbfc',
              }}
              className="stack"
            >
              <div className="between">
                <div>
                  <strong>เลือกช่องที่ต้องการปรับพิกัด ({slots.length} ช่อง)</strong>
                  <div className="muted">
                    สลับเลือกแก้ไขได้ทุกช่องโดยไม่ต้องลบช่องล่าสุด · สีป้ายตรงกัน = ใช้รูปถ่ายใบเดียวกัน
                  </div>
                </div>
                <div className="row">
                  <button type="button" className="sm secondary" onClick={addSmartSlot}>
                    <Plus size={12} /> เพิ่มช่อง
                  </button>
                  <button type="button" className="sm secondary" onClick={duplicateSelectedSlot}>
                    <Copy size={12} /> ทำสำเนาช่อง
                  </button>
                </div>
              </div>

              {/* Slot Pills Selector */}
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
                        รูป #{pIdx + 1}
                      </span>
                      <span className="muted" style={{ fontSize: 11 }}>
                        {s.x},{s.y}
                      </span>
                    </button>
                  );
                })}
              </div>

              {activeSlot && (
                <>
                  <div className="between" style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
                    <div className="row" style={{ gap: 8 }}>
                      <strong style={{ color: photoColor(activePhotoIdx) }}>
                        กำลังปรับละเอียด: ช่องที่ {safeSelectedIdx + 1}
                      </strong>
                      <span className="photo-tag" style={{ background: photoColor(activePhotoIdx) }}>
                        ใช้รูปถ่าย #{activePhotoIdx + 1}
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
                      <button
                        type="button"
                        className="sm secondary"
                        onClick={centerSelectedHorizontally}
                        title={showCutLine ? 'จัดกึ่งกลางในแถบครึ่งซ้าย/ขวา' : 'จัดกึ่งกลางแนวนอน'}
                      >
                        <AlignCenterHorizontal size={12} /> {showCutLine ? 'กึ่งกลางแถบ' : 'กึ่งกลาง X'}
                      </button>
                      {safeSelectedIdx > 0 && (
                        <button
                          type="button"
                          className="sm secondary"
                          onClick={matchFirstSlotSize}
                          title="ปรับกว้าง×สูงให้เท่ากับช่อง 1"
                        >
                          ขนาดเท่าช่อง 1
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
                          <Trash2 size={12} /> ลบช่อง {safeSelectedIdx + 1}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Photo Number Selector for Shared Photo Mapping */}
                  <div className="field">
                    <label>
                      กำหนดเบอร์รูปถ่ายสำหรับช่องนี้ (เลือกเบอร์ซ้ำได้ เช่น ช่อง 1 และ ช่อง 4 ใช้ รูป #1 คู่กันสำหรับ DNP ตัดกลาง)
                    </label>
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
                              isPicked
                                ? {
                                    background: col,
                                    borderColor: col,
                                    color: '#fff',
                                  }
                                : undefined
                            }
                          >
                            <span
                              className="photo-dot"
                              style={{ background: isPicked ? '#fff' : col, width: 7, height: 7 }}
                            />
                            รูป #{pIdx + 1}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid-2">
                    {(
                      [
                        { prop: 'x', label: 'แกน X (ซ้าย -> ขวา px)' },
                        { prop: 'y', label: 'แกน Y (บน -> ล่าง px)' },
                        { prop: 'width', label: 'ความกว้าง Width (px)' },
                        { prop: 'height', label: 'ความสูง Height (px)' },
                      ] as const
                    ).map(({ prop, label }) => (
                      <div key={prop} className="field">
                        <label>{label}</label>
                        <div className="nudge-row">
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => nudgeSelected(prop, -10)}
                            title="-10px"
                          >
                            -10
                          </button>
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => nudgeSelected(prop, -1)}
                            title="-1px"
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
                            title="+1px"
                          >
                            +1
                          </button>
                          <button
                            type="button"
                            className="secondary nudge-btn"
                            onClick={() => nudgeSelected(prop, 10)}
                            title="+10px"
                          >
                            +10
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="field">
                    <label>องศาการเอียง Rotation ({activeSlot.rotation || 0}°)</label>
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
              onClick={saveFrame}
              disabled={busy || !frameName.trim() || !frameCategoryId}
            >
              {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}{' '}
              {busy ? busyLabel || 'กำลังบันทึก...' : editingFrameId ? 'บันทึกการแก้ไขกรอบรูปนี้' : 'บันทึกกรอบรูปนี้'}
            </button>
          </div>

          <div className="stack" style={{ alignItems: 'center' }}>
            <div className="row" style={{ justifyContent: 'center', fontSize: 12 }}>
              <span className="muted">
                ลากเพื่อย้าย หรือดึงมุมขวาล่างเพื่อปรับขนาด ({canvasWidth}×{canvasHeight}px)
              </span>
            </div>
            <div className="row" style={{ justifyContent: 'center', gap: 6 }}>
              <button type="button" className="sm" onClick={() => setExpandedPreview(true)}>
                <Maximize2 size={12} /> ขยายเต็มจอ (iPad/มือถือ)
              </button>
              <button type="button" className="sm secondary" onClick={cyclePreviewZoom}>
                <ZoomIn size={12} /> ซูม {Math.round(previewZoom * 100)}%
              </button>
              <button
                type="button"
                className="sm secondary"
                onClick={() => setPreviewBg((prev) => (prev === 'light' ? 'dark' : 'light'))}
                title="สลับพื้นหลังสว่าง/มืด เพื่อให้เห็นขอบกรอบ PNG ชัดขึ้น"
              >
                <SunMoon size={12} /> พื้นหลัง: {previewBg === 'light' ? 'สว่าง' : 'มืด'}
              </button>
              {activeOverlaySrc && (
                <button type="button" className="sm secondary" onClick={cycleOverlayOpacity}>
                  <Eye size={12} /> Overlay: {Math.round(overlayOpacity * 100)}%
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
        </div>
      </div>

      {expandedPreview && (
        <div className="frame-fullscreen-modal" role="dialog" aria-modal="true">
          <div className="frame-fullscreen-bar">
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
            <div className="row" style={{ gap: 6 }}>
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
                  <Eye size={12} /> Overlay {Math.round(overlayOpacity * 100)}%
                </button>
              )}
              <button type="button" className="sm" onClick={() => setExpandedPreview(false)}>
                <X size={13} /> เสร็จสิ้น
              </button>
            </div>
          </div>

          <div className="frame-fullscreen-stage">{renderPreviewCanvas(fullScreenScale)}</div>

          {activeSlot && (
            <div className="frame-fullscreen-bar">
              <div className="row" style={{ gap: 6 }}>
                {(
                  [
                    ['x', `X: ${activeSlot.x}`],
                    ['y', `Y: ${activeSlot.y}`],
                    ['width', `W: ${activeSlot.width}`],
                    ['height', `H: ${activeSlot.height}`],
                  ] as const
                ).map(([prop, text]) => (
                  <button
                    key={prop}
                    type="button"
                    className={`sm ${fsNudgeProp === prop ? '' : 'secondary'}`}
                    onClick={() => setFsNudgeProp(prop)}
                  >
                    {text}
                  </button>
                ))}
              </div>
              <div className="row" style={{ gap: 6 }}>
                <button
                  type="button"
                  className="sm secondary"
                  onClick={() => nudgeSelected(fsNudgeProp, -10)}
                >
                  -10px
                </button>
                <button type="button" className="sm secondary" onClick={() => nudgeSelected(fsNudgeProp, -1)}>
                  -1px
                </button>
                <button type="button" className="sm secondary" onClick={() => nudgeSelected(fsNudgeProp, 1)}>
                  +1px
                </button>
                <button type="button" className="sm secondary" onClick={() => nudgeSelected(fsNudgeProp, 10)}>
                  +10px
                </button>
              </div>
            </div>
          )}
        </div>
      )}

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
              {frames.map((f) => {
                const shotCount = getRequiredShotCount(f.slots);
                const shared = hasSharedPhotoSlots(f.slots);
                return (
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
                        {shared && <span className="badge ok">DNP 2 แถบ</span>}
                        {f.isShared && !isSuperAdmin && <span className="badge">ส่วนกลาง</span>}
                      </div>
                    </td>
                    <td>
                      {f.categoryName} ({formatBaht(f.priceSatang)})
                    </td>
                    <td>
                      {f.canvasWidth}×{f.canvasHeight} ·{' '}
                      {shared ? `ถ่าย ${shotCount} รูป (${f.slots.length} ช่อง)` : `${f.slots.length} ช่อง`}
                    </td>
                    <td className="muted">
                      {f.boothIds && f.boothIds.length > 0 ? f.boothIds.join(', ') : 'ทุกเครื่อง'}
                    </td>
                    <td>
                      <span className={`badge ${f.enabled ? 'ok' : 'danger'}`}>
                        {f.enabled ? 'เปิด' : 'ปิด'}
                      </span>
                    </td>
                    <td>
                      {isSuperAdmin || !f.isShared ? (
                        <div className="row">
                          <button type="button" className="sm secondary" onClick={() => startEditingFrame(f)}>
                            <Edit3 size={12} /> แก้ไขพิกัด
                          </button>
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
                );
              })}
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
