export interface FilterPreset {
  id: string;
  label: string;
  css: string;
}

export const FILTER_PRESETS: FilterPreset[] = [
  { id: 'normal', label: 'ปกติ', css: 'none' },
  { id: 'bw', label: 'ขาวดำคลาสสิก', css: 'grayscale(100%) contrast(1.12)' },
  { id: 'warm', label: 'ฟิล์มอบอุ่น', css: 'sepia(28%) saturate(1.18) brightness(1.04) contrast(1.04)' },
  { id: 'pastel', label: 'ซอฟต์พาสเทล', css: 'brightness(1.08) contrast(0.92) saturate(1.12)' },
  { id: 'cool', label: 'โทนเย็น', css: 'hue-rotate(-10deg) saturate(1.08) contrast(1.06)' },
  { id: 'vivid', label: 'สีสดคมชัด', css: 'contrast(1.16) saturate(1.32) brightness(1.02)' },
];

export function getFilterCss(filterId: string): string {
  return FILTER_PRESETS.find((f) => f.id === filterId)?.css || 'none';
}
