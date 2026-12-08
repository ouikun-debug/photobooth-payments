/** Bangkok (UTC+7) film-style date for overlays — kept separate so welcome path skips composer. */
export function formatFilmDateStamp(now = new Date()): string {
  const bkk = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const y = bkk.getUTCFullYear();
  const m = String(bkk.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bkk.getUTCDate()).padStart(2, '0');
  return `${y}.${m}.${d}`;
}
