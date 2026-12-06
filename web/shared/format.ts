const thbFormatter = new Intl.NumberFormat('th-TH', {
  style: 'currency',
  currency: 'THB',
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

const dateTimeFormatter = new Intl.DateTimeFormat('th-TH', {
  dateStyle: 'short',
  timeStyle: 'short',
});

export function formatBaht(satang: number | null | undefined): string {
  return thbFormatter.format((satang || 0) / 100);
}

export function formatDateTimeTh(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : dateTimeFormatter.format(d);
}

/**
 * Returns YYYY-MM-DD in the browser's local timezone (e.g. UTC+7 Thailand),
 * avoiding the UTC off-by-one bug from `new Date().toISOString().slice(0, 10)`.
 */
export function localDateInputValue(offsetDays = 0): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function localRangeToIso(fromYmd: string, toYmd: string): { from?: string; to?: string } {
  const out: { from?: string; to?: string } = {};
  if (fromYmd) {
    const start = new Date(`${fromYmd}T00:00:00.000`);
    if (!Number.isNaN(start.getTime())) out.from = start.toISOString();
  }
  if (toYmd) {
    const end = new Date(`${toYmd}T23:59:59.999`);
    if (!Number.isNaN(end.getTime())) out.to = end.toISOString();
  }
  return out;
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('read_file_failed'));
    reader.readAsDataURL(file);
  });
}

export function readImageDimensions(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => reject(new Error('image_dimensions_failed'));
    img.src = dataUrl;
  });
}

/**
 * Resolves the 0-based captured photo index for a frame slot.
 * Legacy frames without `photoIndex` map 1:1 to their slot array index.
 */
export function getSlotPhotoIndex(
  slot: { photoIndex?: number } | null | undefined,
  fallbackIndex: number,
): number {
  const idx = slot?.photoIndex;
  if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) {
    return idx;
  }
  return fallbackIndex;
}

/**
 * Computes the number of unique shots the customer must capture for a frame.
 * Example: a 6-slot DNP 2x6x2 strip mapped to photoIndex [0,1,2, 0,1,2] requires 3 shots.
 */
export function getRequiredShotCount(slots: Array<{ photoIndex?: number }> | null | undefined): number {
  if (!Array.isArray(slots) || slots.length === 0) return 0;
  let maxIdx = 0;
  for (let i = 0; i < slots.length; i += 1) {
    const idx = getSlotPhotoIndex(slots[i], i);
    if (idx > maxIdx) maxIdx = idx;
  }
  return maxIdx + 1;
}

/**
 * Returns true when two or more slots reference the same captured photo (e.g. DNP 2x6x2 double strips).
 */
export function hasSharedPhotoSlots(slots: Array<{ photoIndex?: number }> | null | undefined): boolean {
  if (!Array.isArray(slots) || slots.length < 2) return false;
  const seen = new Set<number>();
  for (let i = 0; i < slots.length; i += 1) {
    const idx = getSlotPhotoIndex(slots[i], i);
    if (seen.has(idx)) return true;
    seen.add(idx);
  }
  return false;
}
