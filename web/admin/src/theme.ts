export type ThemePreference = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const ADMIN_THEME_STORAGE_KEY = 'pb-admin-theme';

export function normalizeThemePreference(raw: unknown): ThemePreference {
  const v = String(raw || '')
    .trim()
    .toLowerCase();
  if (v === 'dark' || v === 'light' || v === 'system') return v;
  return 'system';
}

export function readThemePreference(
  storage: Pick<Storage, 'getItem'> | null = typeof localStorage !== 'undefined' ? localStorage : null,
): ThemePreference {
  try {
    return normalizeThemePreference(storage?.getItem(ADMIN_THEME_STORAGE_KEY));
  } catch {
    return 'system';
  }
}

export function writeThemePreference(
  preference: ThemePreference,
  storage: Pick<Storage, 'setItem'> | null = typeof localStorage !== 'undefined' ? localStorage : null,
): void {
  try {
    storage?.setItem(ADMIN_THEME_STORAGE_KEY, preference);
  } catch {
    // ignore quota / private mode
  }
}

export function resolveTheme(
  preference: ThemePreference,
  prefersDark: boolean = typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches,
): ResolvedTheme {
  if (preference === 'dark') return 'dark';
  if (preference === 'light') return 'light';
  return prefersDark ? 'dark' : 'light';
}

export function cycleThemePreference(current: ThemePreference): ThemePreference {
  if (current === 'light') return 'dark';
  if (current === 'dark') return 'system';
  return 'light';
}

export function themePreferenceLabel(preference: ThemePreference): string {
  if (preference === 'dark') return 'มืด';
  if (preference === 'light') return 'สว่าง';
  return 'ตามระบบ';
}

export function applyDocumentTheme(
  preference: ThemePreference,
  doc: Document = typeof document !== 'undefined' ? document : (null as unknown as Document),
  prefersDark?: boolean,
): ResolvedTheme {
  const resolved = resolveTheme(preference, prefersDark);
  if (!doc?.documentElement) return resolved;
  doc.documentElement.dataset.theme = resolved;
  doc.documentElement.style.colorScheme = resolved;
  const meta = doc.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', resolved === 'dark' ? '#0b1020' : '#102a9a');
  }
  return resolved;
}
