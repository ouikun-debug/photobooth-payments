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
