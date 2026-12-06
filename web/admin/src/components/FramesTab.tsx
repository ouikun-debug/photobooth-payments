import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlignCenterHorizontal,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Check,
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
  const [activeSubTab, setActiveSubTab] = useState<'frames' | 'categories'>('frames');

  // Modals & 3-Step Frame Wizard
  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1);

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
      const created = await adminApi<{ id?: string }>('/api/admin/categories', {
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
      if (created?.id) setFrameCategoryId(created.id);
      setCategoryModalOpen(false);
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

  function openNewFrameWizard() {
    resetEditor();
    setWizardStep(1);
    setWizardOpen(true);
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
    setWizardStep(2);
    setWizardOpen(true);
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
        setWizardOpen(false);
      } else {
        await adminApi('/api/admin/frames', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        resetEditor();
        setWizardOpen(false);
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

  const editableCategories = isSuperAdmin ? categories : categories.filter((c) => !c.isShared);
  const selectedCategoryObj = categories.find((c) => c.id === frameCategoryId);
  const canProceedStep1 = Boolean(frameCategoryId && frameName.trim());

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

      {/* List-First Top Bar: Segmented Switcher + Quick Action Buttons */}
      <div className="page-action-bar">
        <div className="seg-tabs" role="tablist" aria-label="หมวดหมู่และกรอบรูป">
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'frames'}
            className={`seg-tab ${activeSubTab === 'frames' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('frames')}
          >
            กรอบรูป ({frames.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'categories'}
            className={`seg-tab ${activeSubTab === 'categories' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('categories')}
          >
            หมวดหมู่ &amp; ราคา ({categories.length})
          </button>
        </div>

        <div className="row">
          <button type="button" className="secondary" onClick={() => setCategoryModalOpen(true)}>
            <Plus size={14} /> เพิ่มหมวดหมู่
          </button>
          <button type="button" onClick={openNewFrameWizard}>
            <Plus size={14} /> เพิ่มกรอบรูป
          </button>
        </div>
      </div>

      {/* Sub-tab 1: Frames List */}
      {activeSubTab === 'frames' && (
        <div className="card">
          <div className="between" style={{ marginBottom: 12 }}>
            <div>
              <h2 style={{ marginBottom: 2 }}>กรอบรูปทั้งหมด ({frames.length})</h2>
              <span className="muted">
                แตะ &quot;แก้ไขพิกัด&quot; เพื่อเปิด Stepper จัดช่องรูป หรือกด &quot;+ เพิ่มกรอบรูป&quot;
              </span>
            </div>
          </div>

          {frames.length === 0 ? (
            <div className="chart-empty" style={{ flexDirection: 'column', gap: 10 }}>
              <span>ยังไม่มีกรอบรูปในระบบ</span>
              <button type="button" onClick={openNewFrameWizard}>
                <Plus size={14} /> สร้างกรอบรูปแรก (3 ขั้นตอน)
              </button>
            </div>
          ) : (
            <div className="frame-catalog-grid">
              {frames.map((f) => {
                const shotCount = getRequiredShotCount(f.slots);
                const shared = hasSharedPhotoSlots(f.slots);
                const canEdit = isSuperAdmin || !f.isShared;
                return (
                  <div key={f.id} className="frame-catalog-card">
                    {f.overlayUrl ? (
                      <img src={f.overlayUrl} alt={f.name} className="frame-catalog-thumb" />
                    ) : (
                      <div
                        className="frame-catalog-thumb"
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          color: 'var(--muted)',
                          fontSize: 11,
                        }}
                      >
                        ไม่มี PNG
                      </div>
                    )}
                    <div className="stack" style={{ gap: 6, flex: 1 }}>
                      <div className="between" style={{ gap: 6 }}>
                        <strong style={{ fontSize: 14 }}>{f.name}</strong>
                        <span className={`badge ${f.enabled ? 'ok' : 'danger'}`}>
                          {f.enabled ? 'เปิด' : 'ปิด'}
                        </span>
                      </div>
                      <div className="row" style={{ gap: 5 }}>
                        <span className="badge">
                          {f.categoryName} ({formatBaht(f.priceSatang)})
                        </span>
                        {shared && <span className="badge ok">DNP 2 แถบ</span>}
                        {f.isShared && !isSuperAdmin && <span className="badge">ส่วนกลาง</span>}
                      </div>
                      <div className="muted" style={{ fontSize: 12 }}>
                        {f.canvasWidth}×{f.canvasHeight}px ·{' '}
                        {shared ? `ถ่าย ${shotCount} รูป (${f.slots.length} ช่อง)` : `${f.slots.length} ช่อง`}
                        {f.boothIds && f.boothIds.length > 0 ? ` · ${f.boothIds.join(', ')}` : ''}
                      </div>
                      {canEdit && (
                        <div className="row" style={{ gap: 6, marginTop: 2 }}>
                          <button type="button" className="sm secondary" onClick={() => startEditingFrame(f)}>
                            <Edit3 size={12} /> แก้ไขพิกัด
                          </button>
                          <button type="button" className="sm secondary" onClick={() => toggleFrame(f)}>
                            {f.enabled ? 'ปิด' : 'เปิด'}
                          </button>
                          <button
                            type="button"
                            className="sm secondary"
                            onClick={() => deleteFrame(f)}
                            aria-label={`ลบ ${f.name}`}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Sub-tab 2: Categories List */}
      {activeSubTab === 'categories' && (
        <div className="card">
          <div className="between" style={{ marginBottom: 12 }}>
            <div>
              <h2 style={{ marginBottom: 2 }}>หมวดหมู่และราคา ({categories.length})</h2>
              <span className="muted">กำหนดราคาเริ่มต้นและราคาใบปริ้นเพิ่มของแต่ละหมวด</span>
            </div>
            <button type="button" className="sm" onClick={() => setCategoryModalOpen(true)}>
              <Plus size={13} /> เพิ่มหมวดหมู่
            </button>
          </div>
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
                      ยังไม่มีหมวดหมู่ กรุณากด &quot;+ เพิ่มหมวดหมู่&quot;
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 3-Step Frame Wizard Sheet / Modal */}
      {wizardOpen && (
        <div className="sheet-backdrop" role="dialog" aria-modal="true" aria-label="ตัวช่วยสร้างและแก้ไขกรอบรูป">
          <div className="sheet-panel wide" ref={editorCardRef}>
            <div className="sheet-header">
              <div className="sheet-header-row">
                <h2>{editingFrameId ? `แก้ไขกรอบรูป: ${frameName || '(ไม่มีชื่อ)'}` : 'เพิ่มกรอบรูปใหม่ (3 ขั้นตอน)'}</h2>
                <button
                  type="button"
                  className="sheet-close"
                  onClick={() => {
                    setWizardOpen(false);
                    resetEditor();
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
                      <button
                        type="button"
                        className="sm secondary"
                        onClick={() => setCategoryModalOpen(true)}
                      >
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
                            await handleOverlayFileChange(f);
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
                        <button
                          key={key}
                          type="button"
                          className="sm secondary"
                          onClick={() => applyPreset(key)}
                        >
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
                      <button type="button" className="sm" onClick={() => setExpandedPreview(true)}>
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
                              <button
                                type="button"
                                className="sm secondary"
                                onClick={centerSelectedHorizontally}
                              >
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
                                      isPicked
                                        ? { background: col, borderColor: col, color: '#fff' }
                                        : undefined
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
                    setWizardOpen(false);
                    resetEditor();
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
                <button type="button" onClick={saveFrame} disabled={busy || !canProceedStep1}>
                  {busy ? <Loader2 size={14} className="spin" /> : <Check size={14} />}{' '}
                  {busy ? busyLabel || 'กำลังบันทึก...' : editingFrameId ? 'บันทึกการแก้ไข' : 'บันทึกกรอบรูปนี้'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Quick 1-Step Modal for Creating Category */}
      {categoryModalOpen && (
        <div
          className="sheet-backdrop"
          style={{ zIndex: 70 }}
          onClick={() => setCategoryModalOpen(false)}
          role="dialog"
          aria-modal="true"
        >
          <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-header">
              <div className="sheet-header-row">
                <h2>เพิ่มหมวดหมู่กรอบรูปและราคา</h2>
                <button
                  type="button"
                  className="sheet-close"
                  onClick={() => setCategoryModalOpen(false)}
                  aria-label="ปิด"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="sheet-body">
              <div className="stack">
                <div className="field">
                  <label>ชื่อหมวดหมู่</label>
                  <input
                    value={catName}
                    onChange={(e) => setCatName(e.target.value)}
                    placeholder="เช่น Classic 4-Cut, DNP 2x6x2, VIP"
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
              </div>
            </div>
            <div className="sheet-footer">
              <button type="button" className="secondary" onClick={() => setCategoryModalOpen(false)}>
                ยกเลิก
              </button>
              <button type="button" onClick={createCategory} disabled={busy || !catName.trim()}>
                {busy ? <Loader2 size={14} className="spin" /> : <Plus size={14} />}{' '}
                {busy ? 'กำลังบันทึก...' : 'บันทึกหมวดหมู่'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Full-Screen Slot Fine-Tuning Modal (iPad / iPhone) */}
      {expandedPreview && (
        <div className="frame-fullscreen-modal" style={{ zIndex: 80 }} role="dialog" aria-modal="true">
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
    </div>
  );
}
