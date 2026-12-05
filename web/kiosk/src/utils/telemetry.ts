export type KioskEventCategory =
  'printer' | 'camera' | 'payment' | 'network' | 'kiosk_ui' | 'ota' | 'ux_funnel' | 'system';

export type KioskEventSeverity = 'info' | 'warn' | 'error' | 'critical';

export function reportKioskEvent(payload: {
  category: KioskEventCategory;
  severity?: KioskEventSeverity;
  code: string;
  message?: string;
  orderId?: string | null;
  metadata?: Record<string, unknown>;
}) {
  try {
    void fetch('/api/local/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          {
            category: payload.category,
            severity: payload.severity || 'info',
            code: payload.code,
            message: payload.message || '',
            orderId: payload.orderId || null,
            metadata: payload.metadata || {},
            occurredAt: new Date().toISOString(),
          },
        ],
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Telemetry must never break kiosk UX
  }
}

export function reportUxStep(code: string, metadata: Record<string, unknown> = {}, orderId?: string | null) {
  reportKioskEvent({
    category: 'ux_funnel',
    severity: 'info',
    code,
    message: code,
    orderId: orderId || null,
    metadata,
  });
}

let hooksInstalled = false;

export function installGlobalErrorHooks() {
  if (hooksInstalled || typeof window === 'undefined') return;
  hooksInstalled = true;

  window.addEventListener('error', (event) => {
    reportKioskEvent({
      category: 'kiosk_ui',
      severity: 'error',
      code: 'kiosk_crash',
      message: String(event.message || 'window_error').slice(0, 400),
      metadata: {
        filename: event.filename || '',
        lineno: event.lineno || 0,
        colno: event.colno || 0,
      },
    });
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason instanceof Error ? event.reason.message : String(event.reason || 'rejected');
    reportKioskEvent({
      category: 'kiosk_ui',
      severity: 'error',
      code: 'kiosk_crash',
      message: `UnhandledRejection: ${reason}`.slice(0, 400),
    });
  });
}
