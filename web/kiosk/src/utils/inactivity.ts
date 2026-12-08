export const INACTIVITY_WARNING_SECONDS = 15;
export const KIOSK_ACTIVITY_EVENT = 'photobooth:kiosk-activity';

export type KioskScreenName =
  | 'welcome'
  | 'tutorial'
  | 'select-category'
  | 'select-frame'
  | 'payment'
  | 'paid'
  | 'countdown'
  | 'capture'
  | 'review'
  | 'printing'
  | 'result';

export function resolveInactivityTimeoutSeconds({
  screen,
  showLocalSetup,
  setupRequired = false,
  idleResetSeconds = 90,
}: {
  screen: KioskScreenName;
  showLocalSetup: boolean;
  setupRequired?: boolean;
  idleResetSeconds?: number;
}): number | null {
  // Never auto-dismiss first-time onboarding setup when the booth is unconfigured
  if (setupRequired) return null;

  // Already on Home screen with no modal open
  if (screen === 'welcome' && !showLocalSetup) return null;

  // Result / printing already run their own explicit progress + auto-return
  if ((screen === 'result' || screen === 'printing') && !showLocalSetup) return null;

  const base = Math.max(30, Math.round(Number(idleResetSeconds) || 90));

  // Give a generous grace window during active capture, retake, filter review, or technician setup
  if (showLocalSetup || screen === 'capture' || screen === 'review') {
    return Math.max(base, 180);
  }

  // Paid / countdown interstitials are brief — keep a short floor so guests aren't kicked mid-transition
  if (screen === 'paid' || screen === 'countdown') {
    return Math.max(base, 60);
  }

  return base;
}

export function notifyKioskActivity(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(KIOSK_ACTIVITY_EVENT));
}
