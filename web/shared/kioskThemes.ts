import type {
  BoothConfig,
  KioskButtonStyle,
  KioskFontStyle,
  KioskLayoutOrientation,
  KioskThemePreset,
  KioskUiConfig,
} from './types';

export interface KioskThemeDefinition {
  id: KioskThemePreset;
  name: string;
  tagline: string;
  isDark: boolean;
  branding: {
    backgroundColor: string;
    primaryColor: string;
    secondaryColor: string;
    textColor: string;
  };
  startButtonColor: string;
  buttonStyle: KioskButtonStyle;
  fontStyle: KioskFontStyle;
  overlayOpacity: number;
  surface: string;
  surfaceBorder: string;
  mutedText: string;
}

export const KIOSK_THEME_PRESETS: KioskThemeDefinition[] = [
  {
    id: 'korean-cream',
    name: 'Korean Minimal',
    tagline: 'ครีมอบอุ่น · สไตล์ตู้เกาหลีสยาม (Haru Film)',
    isDark: false,
    branding: {
      backgroundColor: '#faf6f0',
      primaryColor: '#18181b',
      secondaryColor: '#e11d48',
      textColor: '#18181b',
    },
    startButtonColor: '#18181b',
    buttonStyle: 'pill',
    fontStyle: 'editorial-serif',
    overlayOpacity: 18,
    surface: 'rgba(255, 255, 255, 0.88)',
    surfaceBorder: 'rgba(24, 24, 27, 0.12)',
    mutedText: 'rgba(24, 24, 27, 0.62)',
  },
  {
    id: 'pastel-brutal',
    name: 'Gen Z Pastel Pop',
    tagline: 'พาสเทลสดใส · ขอบดำคม Neo-Brutalism',
    isDark: false,
    branding: {
      backgroundColor: '#fff0f6',
      primaryColor: '#ff3d8b',
      secondaryColor: '#10b981',
      textColor: '#111827',
    },
    startButtonColor: '#ff3d8b',
    buttonStyle: 'brutal',
    fontStyle: 'playful-rounded',
    overlayOpacity: 14,
    surface: '#ffffff',
    surfaceBorder: '#111827',
    mutedText: 'rgba(17, 24, 39, 0.66)',
  },
  {
    id: 'y2k-chrome',
    name: 'Y2K Cyber Flash',
    tagline: 'ดำลึก + กระจกฝ้า + แสงแฟลชปาร์ตี้',
    isDark: true,
    branding: {
      backgroundColor: '#0b0b16',
      primaryColor: '#a855f7',
      secondaryColor: '#2dd4bf',
      textColor: '#f8fafc',
    },
    startButtonColor: '#a855f7',
    buttonStyle: 'glass',
    fontStyle: 'mono-retro',
    overlayOpacity: 48,
    surface: 'rgba(255, 255, 255, 0.08)',
    surfaceBorder: 'rgba(255, 255, 255, 0.18)',
    mutedText: 'rgba(248, 250, 252, 0.72)',
  },
  {
    id: 'editorial-noir',
    name: 'Editorial Noir',
    tagline: 'ขาว-ดำแมกกาซีน · แฟชั่นจัดเต็ม',
    isDark: true,
    branding: {
      backgroundColor: '#0d0d0f',
      primaryColor: '#ffffff',
      secondaryColor: '#ef4444',
      textColor: '#fafafa',
    },
    startButtonColor: '#ffffff',
    buttonStyle: 'rounded',
    fontStyle: 'editorial-serif',
    overlayOpacity: 50,
    surface: 'rgba(24, 24, 27, 0.88)',
    surfaceBorder: 'rgba(255, 255, 255, 0.16)',
    mutedText: 'rgba(250, 250, 250, 0.66)',
  },
  {
    // B2B “หลบฝน” Design System — synced from Figma file A1abSkKvAatulWzPg3eMcP (Brand & Tokens)
    id: 'lobfon',
    name: 'หลบฝน / Lobfon',
    tagline: 'Pixel retro · Pop art · Japanese kawaii · Modern touch',
    isDark: false,
    branding: {
      backgroundColor: '#fff6e5', // Warm Cream
      primaryColor: '#102a9a', // Royal Blue
      secondaryColor: '#ffd500', // Butter Yellow
      textColor: '#101a3a', // Dark Navy
    },
    startButtonColor: '#ffd500', // Primary CTA fill (Butter Yellow)
    buttonStyle: 'rounded',
    fontStyle: 'modern-sans',
    overlayOpacity: 18,
    surface: '#ffffff',
    surfaceBorder: '#102a9a',
    mutedText: 'rgba(16, 26, 58, 0.62)',
  },
  {
    // Between Sun & Moon — BETWEEN TAKES film-strip cafe (Gen Z × Gen Y)
    id: 'between-takes',
    name: 'BETWEEN TAKES',
    tagline: 'ครีมฟิล์ม · หมึกดำ · จุด cobalt · คาเฟ่ มข.',
    isDark: false,
    branding: {
      backgroundColor: '#f3eee4', // Soft paper cream
      primaryColor: '#161616', // Ink black
      secondaryColor: '#0047ab', // Cobalt (single accent)
      textColor: '#161616',
    },
    startButtonColor: '#161616',
    buttonStyle: 'rounded',
    fontStyle: 'modern-sans',
    overlayOpacity: 12,
    surface: 'rgba(255, 252, 247, 0.92)',
    surfaceBorder: 'rgba(22, 22, 22, 0.14)',
    mutedText: 'rgba(22, 22, 22, 0.58)',
  },
];

export const DEFAULT_KIOSK_UI: KioskUiConfig = {
  themePreset: 'korean-cream',
  layoutOrientation: 'landscape',
  buttonStyle: 'pill',
  fontStyle: 'editorial-serif',
  overlayOpacity: 18,
  touchAnywhereToStart: true,
  showWelcomeShowcase: true,
  showWelcomeText: true,
  showPriceBadge: true,
  soundEnabled: true,
  dateStampDefault: true,
};

export function resolveKioskUi(cfg?: Partial<BoothConfig> | null): KioskUiConfig {
  const raw = cfg?.kioskUi;
  const presetIds = new Set<KioskThemePreset>([
    'korean-cream',
    'pastel-brutal',
    'y2k-chrome',
    'editorial-noir',
    'lobfon',
    'between-takes',
  ]);
  const orientations = new Set<KioskLayoutOrientation>(['portrait', 'landscape', 'auto']);
  const btnStyles = new Set<KioskButtonStyle>(['pill', 'rounded', 'brutal', 'glass']);
  const fontStyles = new Set<KioskFontStyle>([
    'modern-sans',
    'editorial-serif',
    'playful-rounded',
    'mono-retro',
  ]);

  const themePreset = raw?.themePreset && presetIds.has(raw.themePreset) ? raw.themePreset : 'korean-cream';
  const layoutOrientation =
    raw?.layoutOrientation && orientations.has(raw.layoutOrientation) ? raw.layoutOrientation : 'landscape';
  const buttonStyle = raw?.buttonStyle && btnStyles.has(raw.buttonStyle) ? raw.buttonStyle : 'pill';
  const fontStyle = raw?.fontStyle && fontStyles.has(raw.fontStyle) ? raw.fontStyle : 'editorial-serif';
  const opacityNum = Number(raw?.overlayOpacity);

  return {
    themePreset,
    layoutOrientation,
    buttonStyle,
    fontStyle,
    overlayOpacity: Number.isFinite(opacityNum) ? Math.min(80, Math.max(0, Math.round(opacityNum))) : 18,
    touchAnywhereToStart: raw?.touchAnywhereToStart !== false,
    showWelcomeShowcase: raw?.showWelcomeShowcase !== false,
    showWelcomeText: raw?.showWelcomeText !== false,
    showPriceBadge: raw?.showPriceBadge !== false,
    soundEnabled: raw?.soundEnabled !== false,
    dateStampDefault: raw?.dateStampDefault !== false,
  };
}

export function getThemeDefinition(id: KioskThemePreset): KioskThemeDefinition {
  return KIOSK_THEME_PRESETS.find((t) => t.id === id) || KIOSK_THEME_PRESETS[0];
}

export function isLightHexColor(hex: string): boolean {
  const clean = String(hex || '')
    .replace('#', '')
    .trim();
  if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(clean)) return false;
  const full =
    clean.length === 3
      ? clean
          .split('')
          .map((c) => c + c)
          .join('')
      : clean;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.62;
}

export function getContrastTextColor(bgHex: string): string {
  return isLightHexColor(bgHex) ? '#111827' : '#ffffff';
}
