export interface FilterPreset {
  id: string;
  label: string;
  css: string;
  swatch: string;
}

export const FILTER_PRESETS: FilterPreset[] = [
  { id: 'normal', label: 'Original', css: 'none', swatch: 'linear-gradient(135deg,#e2e8f0,#94a3b8)' },
  {
    id: 'seoul',
    label: 'Seoul Cream',
    css: 'brightness(1.09) contrast(0.95) saturate(1.06) sepia(10%)',
    swatch: 'linear-gradient(135deg,#fef3c7,#fde68a)',
  },
  {
    id: 'pastel',
    label: 'Soft Peach',
    css: 'brightness(1.08) contrast(0.92) saturate(1.16) sepia(12%) hue-rotate(-6deg)',
    swatch: 'linear-gradient(135deg,#fbcfe8,#fed7aa)',
  },
  {
    id: 'warm',
    label: 'Film 90s',
    css: 'sepia(28%) saturate(1.22) brightness(1.03) contrast(1.06)',
    swatch: 'linear-gradient(135deg,#f59e0b,#b45309)',
  },
  {
    id: 'cool',
    label: 'Cool Mint',
    css: 'hue-rotate(-10deg) saturate(1.08) brightness(1.05) contrast(1.04)',
    swatch: 'linear-gradient(135deg,#bae6fd,#99f6e4)',
  },
  {
    id: 'flash',
    label: 'Night Flash',
    css: 'contrast(1.22) saturate(1.18) brightness(1.06)',
    swatch: 'linear-gradient(135deg,#6366f1,#ec4899)',
  },
  {
    id: 'vivid',
    label: 'Pop Vivid',
    css: 'contrast(1.16) saturate(1.34) brightness(1.02)',
    swatch: 'linear-gradient(135deg,#fb7185,#38bdf8)',
  },
  {
    id: 'bw',
    label: 'B&W Editorial',
    css: 'grayscale(100%) contrast(1.18) brightness(1.02)',
    swatch: 'linear-gradient(135deg,#18181b,#d4d4d8)',
  },
];

export function getFilterCss(filterId: string): string {
  return FILTER_PRESETS.find((f) => f.id === filterId)?.css || 'none';
}
