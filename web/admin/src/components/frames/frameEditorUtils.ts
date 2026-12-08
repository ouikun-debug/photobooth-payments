import type { FrameSlot } from '../../../../shared/types';

export const PHOTO_COLORS = [
  '#e11d48', // #1 Rose
  '#0284c7', // #2 Sky
  '#059669', // #3 Emerald
  '#d97706', // #4 Amber
  '#7c3aed', // #5 Violet
  '#db2777', // #6 Pink
  '#0d9488', // #7 Teal
  '#ea580c', // #8 Orange
];

export function photoColor(photoIdx: number): string {
  return PHOTO_COLORS[Math.abs(photoIdx) % PHOTO_COLORS.length];
}

export function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export const DEFAULT_SLOTS: FrameSlot[] = [
  { x: 40, y: 60, width: 520, height: 370, rotation: 0, photoIndex: 0 },
  { x: 40, y: 455, width: 520, height: 370, rotation: 0, photoIndex: 1 },
  { x: 40, y: 850, width: 520, height: 370, rotation: 0, photoIndex: 2 },
  { x: 40, y: 1245, width: 520, height: 370, rotation: 0, photoIndex: 3 },
];
