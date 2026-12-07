export const DEFAULT_OTA_STALE_IDLE_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_OTA_ABANDONED_SESSION_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_OTA_TOTAL_ESTIMATE_SEC = 45;

/**
 * Estimate remaining seconds until an active Windows OTA update reaches 100%
 * and relaunches the Kiosk, blending elapsed rate with step-based baselines so
 * customers standing at the booth see a stable, honest wait time.
 */
export function estimateOtaEtaSeconds({
  progress = 0,
  status = 'downloading',
  startedAt = 0,
  now = Date.now(),
} = {}) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  if (pct >= 100 || status === 'succeeded') return 0;

  if (status === 'restarting' || pct >= 85) {
    return Math.max(3, Math.round(((100 - pct) / 15) * 12));
  }

  const baselineRemaining = Math.max(8, Math.round(DEFAULT_OTA_TOTAL_ESTIMATE_SEC * (1 - pct / 100)));

  if (pct >= 20 && startedAt > 0 && now > startedAt) {
    const elapsedSec = (now - startedAt) / 1000;
    if (elapsedSec >= 3) {
      const rateRemaining = (elapsedSec * (100 - pct)) / pct;
      const blended = Math.round(rateRemaining * 0.6 + baselineRemaining * 0.4);
      return Math.max(5, Math.min(180, blended));
    }
  }

  return Math.max(10, Math.min(120, baselineRemaining));
}

export function parseDurationMs(raw, fallbackMs, minMs = 10_000) {
  if (raw === undefined || raw === null || raw === '') return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < minMs) return fallbackMs;
  return Math.floor(parsed);
}

/**
 * Evaluate whether a Windows booth should start a queued OTA update right now,
 * applying the 3-tier safety fallback so a stale/frozen browser tab or abandoned
 * session never blocks OTA indefinitely.
 */
export function evaluateOtaEligibility({
  pendingUpdate = false,
  emergencyUpdate = false,
  autoOtaUpdate = true,
  platform = process.platform,
  kioskIdle = true,
  kioskScreen = 'welcome',
  activeOrderId = null,
  lastKioskActivityAt = 0,
  now = Date.now(),
  staleIdleMs = DEFAULT_OTA_STALE_IDLE_MS,
  abandonedSessionMs = DEFAULT_OTA_ABANDONED_SESSION_MS,
} = {}) {
  const effectiveStaleMs = parseDurationMs(staleIdleMs, DEFAULT_OTA_STALE_IDLE_MS, 1000);
  const effectiveAbandonedMs = Math.max(
    effectiveStaleMs,
    parseDurationMs(abandonedSessionMs, DEFAULT_OTA_ABANDONED_SESSION_MS, 1000),
  );
  const safeActivityAt =
    typeof lastKioskActivityAt === 'number' && Number.isFinite(lastKioskActivityAt) && lastKioskActivityAt > 0
      ? lastKioskActivityAt
      : 0;
  const inactiveMs = safeActivityAt > 0 ? Math.max(0, now - safeActivityAt) : effectiveAbandonedMs;

  if (!pendingUpdate) {
    return {
      eligible: false,
      otaWaitReason: null,
      blockReason: '',
      staleIdleOverride: false,
      abandonedSessionOverride: false,
      inactiveMs,
      remainingStaleMs: 0,
    };
  }

  if (platform !== 'win32') {
    return {
      eligible: false,
      otaWaitReason: 'unsupported_platform',
      blockReason: `เครื่องนี้เป็น ${platform} (รองรับ OTA อัตโนมัติเฉพาะ Windows)`,
      staleIdleOverride: false,
      abandonedSessionOverride: false,
      inactiveMs,
      remainingStaleMs: 0,
    };
  }

  if (!autoOtaUpdate && !emergencyUpdate) {
    return {
      eligible: false,
      otaWaitReason: 'auto_ota_disabled',
      blockReason: 'ตู้ปิด Auto-OTA ไว้ (AUTO_OTA_UPDATE=false) — กด "บังคับอัปเดตทันที" เพื่อเริ่มเลย',
      staleIdleOverride: false,
      abandonedSessionOverride: false,
      inactiveMs,
      remainingStaleMs: 0,
    };
  }

  // Tier 1: Explicit Emergency / Force Update from Admin proceeds immediately regardless of kioskIdle
  if (emergencyUpdate) {
    return {
      eligible: true,
      otaWaitReason: 'emergency_ready',
      blockReason: '',
      staleIdleOverride: false,
      abandonedSessionOverride: false,
      inactiveMs,
      remainingStaleMs: 0,
    };
  }

  // Tier 2: Clean idle (Welcome screen & no active order)
  if (kioskIdle && !activeOrderId) {
    return {
      eligible: true,
      otaWaitReason: null,
      blockReason: '',
      staleIdleOverride: false,
      abandonedSessionOverride: false,
      inactiveMs,
      remainingStaleMs: 0,
    };
  }

  // Tier 3a: Stale Idle Fallback (no active order + no kiosk activity for >= OTA_STALE_IDLE_MS)
  if (!activeOrderId && inactiveMs >= effectiveStaleMs) {
    return {
      eligible: true,
      otaWaitReason: 'stale_idle_ready',
      blockReason: '',
      staleIdleOverride: true,
      abandonedSessionOverride: false,
      inactiveMs,
      remainingStaleMs: 0,
    };
  }

  // Tier 3b: Abandoned Session Fallback (activeOrderId stuck + no kiosk activity for >= OTA_ABANDONED_SESSION_MS)
  if (activeOrderId && inactiveMs >= effectiveAbandonedMs) {
    return {
      eligible: true,
      otaWaitReason: 'abandoned_session_ready',
      blockReason: '',
      staleIdleOverride: true,
      abandonedSessionOverride: true,
      inactiveMs,
      remainingStaleMs: 0,
    };
  }

  // Still waiting — compute human-readable Thai status for Admin & readiness diagnostics
  if (activeOrderId) {
    const abandonedMins = Math.max(1, Math.round(effectiveAbandonedMs / 60_000));
    const remainingMs = Math.max(0, effectiveAbandonedMs - inactiveMs);
    return {
      eligible: false,
      otaWaitReason: 'waiting_active_order',
      blockReason: `มีลูกค้ากำลังใช้งานอยู่ (Order ${String(activeOrderId).slice(0, 8)}) · จะอัปเดตทันทีที่ถ่ายเสร็จ (หรืออัตโนมัติหากไม่มีการใช้งานครบ ${abandonedMins} นาที)`,
      staleIdleOverride: false,
      abandonedSessionOverride: false,
      inactiveMs,
      remainingStaleMs: remainingMs,
    };
  }

  const staleMins = Math.max(1, Math.round(effectiveStaleMs / 60_000));
  const remainingMs = Math.max(0, effectiveStaleMs - inactiveMs);
  const remainingMinText =
    remainingMs >= 60_000
      ? `เหลืออีก ~${Math.ceil(remainingMs / 60_000)} นาที`
      : `เหลืออีก ~${Math.max(1, Math.ceil(remainingMs / 1000))} วิ`;

  return {
    eligible: false,
    otaWaitReason: 'waiting_kiosk_idle',
    blockReason: `รอหน้าตู้ว่าง (หน้า "${kioskScreen}") · จะอัปเดตอัตโนมัติเมื่อว่างครบ ${staleMins} นาที (${remainingMinText})`,
    staleIdleOverride: false,
    abandonedSessionOverride: false,
    inactiveMs,
    remainingStaleMs: remainingMs,
  };
}

/**
 * Determine whether an emergency/force OTA push should bypass existing retry backoff.
 * Resets backoff ONLY ONCE per (emergencyUpdate + targetReleaseId) so a failing updater
 * never enters an infinite 8-second heartbeat retry loop.
 */
export function resolveEmergencyBackoffReset({
  pendingUpdate = false,
  emergencyUpdate = false,
  targetReleaseId = null,
  lastEmergencyResetKey = '',
} = {}) {
  if (!pendingUpdate || !emergencyUpdate) {
    return {
      bypassBackoff: false,
      nextEmergencyResetKey: '',
    };
  }
  const currentKey = String(targetReleaseId || 'latest');
  if (lastEmergencyResetKey !== currentKey) {
    return {
      bypassBackoff: true,
      nextEmergencyResetKey: currentKey,
    };
  }
  return {
    bypassBackoff: false,
    nextEmergencyResetKey: currentKey,
  };
}

/**
 * Classify how Bridge should respond when the Windows PowerShell OTA updater exits
 * while Bridge is still running.
 * - deferred (exit code 2): booth busy (e.g. active guest session) -> keep 'queued' on Central, never report red 'failed'.
 * - already_completed (exit code 0 after same-version ack / 'completed' progress or pendingUpdate cleared) -> do not report failure.
 * - unexpected_exit_zero (exit code 0 while pendingUpdate still true) -> report 'failed' with logTail so Admin never sticks at 10%.
 * - failed (non-zero exit or spawn error) -> report 'failed' with logTail.
 */
export function classifyOtaExitOutcome({
  exitCode = null,
  nonFatal = false,
  deferred = false,
  pendingUpdate = false,
  localOtaStatus = 'idle',
} = {}) {
  if (deferred || exitCode === 2) {
    return {
      kind: 'deferred',
      reportFailedToCentral: false,
      resetBackoff: false,
      nextLocalProgressStatus: 'idle',
      severity: 'info',
    };
  }

  if (exitCode === 0 && (localOtaStatus === 'succeeded' || !pendingUpdate)) {
    return {
      kind: 'already_completed',
      reportFailedToCentral: false,
      resetBackoff: true,
      nextLocalProgressStatus: 'succeeded',
      severity: 'info',
    };
  }

  if (exitCode === 0 && nonFatal) {
    return {
      kind: 'unexpected_exit_zero',
      reportFailedToCentral: true,
      resetBackoff: false,
      nextLocalProgressStatus: 'failed',
      severity: 'warn',
    };
  }

  return {
    kind: 'failed',
    reportFailedToCentral: true,
    resetBackoff: false,
    nextLocalProgressStatus: 'failed',
    severity: 'error',
  };
}
