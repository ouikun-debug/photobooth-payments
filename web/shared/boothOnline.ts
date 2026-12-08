/** Shared Admin online threshold — heartbeat is ~15–30s; 90s matches Overview SSOT. */
export const BOOTH_ONLINE_THRESHOLD_MS = 90_000;

export function isBoothOnline(
  lastSeenAt: string | null | undefined,
  nowMs: number = Date.now(),
  thresholdMs: number = BOOTH_ONLINE_THRESHOLD_MS,
): boolean {
  if (!lastSeenAt) return false;
  const ts = Date.parse(lastSeenAt);
  return Number.isFinite(ts) && ts > 0 && nowMs - ts < thresholdMs;
}
