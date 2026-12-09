export interface TutorialStep {
  title: string;
  description: string;
}

export type KioskThemePreset =
  'korean-cream' | 'pastel-brutal' | 'y2k-chrome' | 'editorial-noir' | 'lobfon' | 'between-takes';
export type KioskButtonStyle = 'pill' | 'rounded' | 'brutal' | 'glass';
export type KioskFontStyle = 'modern-sans' | 'editorial-serif' | 'playful-rounded' | 'mono-retro';
export type KioskLayoutOrientation = 'portrait' | 'landscape' | 'auto';

export interface KioskUiConfig {
  themePreset: KioskThemePreset;
  layoutOrientation: KioskLayoutOrientation;
  buttonStyle: KioskButtonStyle;
  fontStyle: KioskFontStyle;
  overlayOpacity: number;
  touchAnywhereToStart: boolean;
  showWelcomeShowcase: boolean;
  showWelcomeText: boolean;
  showPriceBadge: boolean;
  soundEnabled: boolean;
  dateStampDefault: boolean;
}

export interface BoothConfig {
  branding: {
    brandName: string;
    logoUrl: string;
    backgroundUrl: string;
    backgroundColor: string;
    primaryColor: string;
    secondaryColor: string;
    textColor: string;
  };
  welcome: {
    title: string;
    subtitle: string;
    startButtonText: string;
    startButtonColor: string;
    startButtonPosition: 'bottom' | 'center' | 'left' | 'right';
  };
  kioskUi?: KioskUiConfig;
  promoPopup: {
    enabled: boolean;
    title: string;
    body: string;
    imageUrl: string;
    ctaText: string;
  };
  tutorial: {
    enabled: boolean;
    steps: TutorialStep[];
  };
  studio: {
    countdownSeconds: number;
    retakeEnabled: boolean;
    filtersEnabled: boolean;
    gifEnabled: boolean;
    cameraMode: 'webrtc' | 'dslr' | 'hybrid';
    multiCameraMode: 'single' | 'manual' | 'auto';
    idleResetSeconds: number;
  };
  printer: {
    enabled: boolean;
    paperProfile: '2x6' | '4x6';
    printerName: string;
  };
  download: {
    footerText: string;
    emailEnabled: boolean;
    retentionDays: number;
    customBaseUrl?: string;
  };
  catalog?: {
    includeCentralFrames?: boolean;
  };
  security?: {
    snapshotOnSessionEnabled: boolean;
    snapshotOnAbandonEnabled: boolean;
    retentionHours: number;
    noticeText: string;
  };
}

export type AuthRole = 'superadmin' | 'owner';

export interface OwnerProfile {
  id: string;
  email: string;
  displayName: string;
  shopName: string;
  phone: string;
}

export interface SessionInfo {
  authenticated: boolean;
  role: AuthRole;
  owner: OwnerProfile | null;
}

export interface FrameSlot {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  photoIndex?: number;
}

export interface FrameCategory {
  id: string;
  name: string;
  description: string;
  priceSatang: number;
  extraPrintEnabled: boolean;
  extraPrintPriceSatang: number;
  maxExtraPrints: number;
  sortOrder?: number;
  enabled?: boolean;
}

export interface FrameItem {
  id: string;
  categoryId: string;
  categoryName?: string;
  priceSatang?: number;
  name: string;
  overlayUrl: string;
  thumbnailUrl: string;
  canvasWidth: number;
  canvasHeight: number;
  slots: FrameSlot[];
  boothIds?: string[] | null;
  sortOrder?: number;
  enabled?: boolean;
  ownerId?: string | null;
  isShared?: boolean;
}

export interface PricingBreakdown {
  baseAmount: number;
  extraPrints: number;
  extraPrintAmount: number;
  subtotal: number;
  discountAmount: number;
  finalAmount: number;
  paymentMethod: 'promptpay' | 'voucher_free' | 'ticket';
}

export interface KioskBootstrap {
  boothId: string;
  boothName: string;
  version: string;
  config: BoothConfig;
  categories: FrameCategory[];
  frames: FrameItem[];
  emailConfigured: boolean;
}

export interface PrinterPaperState {
  rollCapacity: number;
  lowThreshold: number;
  remaining: number;
  totalPrinted: number;
  lastResetAt: string | null;
  isLow: boolean;
  isEmpty: boolean;
}

export interface PrinterHealth {
  ok: boolean;
  dryRun?: boolean;
  printerName?: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  code: string;
  message: string;
  spoolerJobs: number;
  paper?: PrinterPaperState;
  checkedAt?: string;
}

export interface HardwareWarning {
  category: string;
  code: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  message: string;
}

export interface HardwareDiagnosisItem {
  severity: 'info' | 'warn' | 'error' | 'critical';
  code: string;
  title: string;
  detail: string;
  fixHint: string;
}

export interface HardwareConflictProcess {
  processName: string;
  appLabel: string;
  pid: number | null;
  reason: string;
}

export interface HardwareInventoryReport {
  scannedAt: string;
  platform: string;
  bridgeVersion: string;
  cameraMode: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  summaryLine: string;
  cameras: {
    webcamCount: number;
    imagingCount: number;
    browserCameraCount: number;
    totalCameraCount: number;
    dslrReady: boolean;
    dslrMode: string;
    /** Effective DSLR path: `headless` (:5514) or `digicamcontrol` (:5513). */
    dslrProvider?: string;
    webcams: Array<{ name: string; status: string }>;
    imagingDevices: Array<{ name: string; status: string }>;
    browserCameras: Array<{ name: string; status: string }>;
  };
  printers: {
    totalCount: number;
    physicalCount: number;
    configuredPrinterName: string;
    configuredPrinterFound: boolean;
    list: Array<{ name: string; isDefault: boolean; workOffline: boolean; isVirtual: boolean }>;
  };
  conflictProcesses: HardwareConflictProcess[];
  diagnosis: HardwareDiagnosisItem[];
}

export interface BridgeOtaProgress {
  active: boolean;
  status: BoothOtaStatus;
  progress: number;
  message: string;
  targetVersion: string | null;
  startedAt: string | null;
  etaSeconds: number | null;
}

export interface BridgeReadiness {
  ready: boolean;
  setupRequired?: boolean;
  maintenancePaused?: boolean;
  maintenanceMessage?: string | null;
  kioskIdle?: boolean;
  kioskScreen?: string;
  lastKioskActivityAt?: string | null;
  otaWaitReason?: string | null;
  otaStaleIdleMs?: number;
  otaProgress?: BridgeOtaProgress | null;
  centralReachable: boolean;
  dslrReachable: boolean;
  /** Effective DSLR path from Bridge (`headless` | `digicamcontrol`). */
  dslrProvider?: string | null;
  printerConfigured: boolean;
  printerHealth?: PrinterHealth;
  hardwareWarnings?: HardwareWarning[];
  activeOrderId: string | null;
  cameraMode: 'webrtc' | 'dslr' | 'hybrid';
  queuedUploads: number;
  bridgeVersion?: string;
  commit?: string | null;
  pendingUpdate?: boolean;
  emergencyUpdate?: boolean;
  updateAvailable?: boolean;
  latestReleaseVersion?: string | null;
  reason: string | null;
}

export type BoothOtaStatus =
  'idle' | 'queued' | 'downloading' | 'verifying' | 'restarting' | 'succeeded' | 'rolled_back' | 'failed';

/** Last OpenSSH heal/SCM snapshot persisted on the booth (SSOT with backend). */
export interface LastSshdHealReport {
  ok: boolean;
  sshdMode?: string | null;
  diagnosticError?: string | null;
  scmEventIds?: Array<number | string>;
  updatedAt?: string | null;
}

export interface CloudflareTunnelStatus {
  installed: boolean;
  running: boolean;
  mode: 'service' | 'named' | 'quick' | 'stopped' | 'not_installed';
  publicUrl: string | null;
  remoteUrl: string | null;
  remoteProtocol: 'ssh' | 'rdp' | 'tcp' | null;
  remoteStandalone?: boolean;
  remoteMode?: 'named' | 'quick' | 'stopped';
  remoteRunning?: boolean;
  remoteSshdStatus?: string | null;
  remoteSshdMode?: 'service' | 'managed_fallback' | 'failed' | string | null;
  remoteSshUser?: string | null;
  remoteUpdatedAt?: string | null;
  serviceStatus: string | null;
  /** @deprecated Prefer tunnelError / sshdError split fields from backend SSOT. */
  error: string | null;
  tunnelError?: string | null;
  sshdError?: string | null;
  lastSshdHeal?: LastSshdHealReport | null;
  updatedAt?: string;
}

/** Shared Admin booth hardware blob — keep field names aligned with backend heartbeat. */
export interface BoothHardwareStatus {
  cameraReady?: boolean;
  printerReady?: boolean;
  bridgeVersion?: string;
  cloudflareTunnel?: CloudflareTunnelStatus;
  lastDiagnostics?: DiagnosticScorecardReport;
  hardwareInventory?: HardwareInventoryReport;
  activeOrderId?: string | null;
  kioskIdle?: boolean;
  kioskScreen?: string;
  lastKioskActivityAt?: string | null;
  otaWaitReason?: string | null;
  otaStaleIdleMs?: number;
  autoOtaUpdate?: boolean;
  platform?: string;
  otaProgress?: BridgeOtaProgress | null;
}

export interface EmergencyMaintenanceState {
  paused: boolean;
  pausePaymentsOnly: boolean;
  message: string;
  updatedAt: string | null;
  updatedBy: string | null;
}

export type PromptPayProvider = 'stripe' | 'beam';

export interface MaskedSecretState {
  configured: boolean;
  last4: string | null;
}

/** Super-admin payment provider settings (secrets are masked). */
export interface PaymentProviderConfigPublic {
  provider: PromptPayProvider;
  beamMerchantId: string;
  beamApiBaseUrl: string;
  beamApiKey: MaskedSecretState;
  beamWebhookSecret: MaskedSecretState;
  beamReady: boolean;
  webhookReady: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

export type RemoteCommandType = 'close_camera_conflicts' | 'repair_ssh' | 'restart_kiosk';

export interface RemoteCommandRecord {
  id: string;
  boothId: string;
  command: RemoteCommandType;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  ok: boolean | null;
  summary: string;
  details?: Record<string, unknown>;
  requestedByRole: string;
  requestedByLabel: string;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

export interface DiagnosticScorecardReport {
  scannedAt?: string;
  source?: string;
  summary?: {
    pass: number;
    warn: number;
    fail: number;
  };
  checks?: Array<{
    id: string;
    category: string;
    status: 'pass' | 'warn' | 'fail';
    title: string;
    detail?: string;
    fixHint?: string;
  }>;
}

export interface BoothIncident {
  id: string;
  boothId: string;
  boothName: string;
  boothLocation: string;
  ownerId: string | null;
  category: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  code: string;
  title: string;
  message: string;
  status: 'open' | 'acknowledged' | 'resolved';
  occurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  lastAlertedAt: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolutionNote: string;
}

export interface BoothEventRecord {
  id: string;
  boothId: string;
  boothName: string;
  category: string;
  severity: 'info' | 'warn' | 'error' | 'critical';
  code: string;
  message: string;
  orderId: string | null;
  metadata: Record<string, unknown>;
  occurredAt: string;
  receivedAt: string;
}

export interface FunnelSummary {
  range: { from: string; to: string };
  steps: Array<{ key: string; label: string; count: number; ratePct: number }>;
  extraMetrics: {
    paymentCanceled: number;
    paymentExpired: number;
    photoRetakes: number;
    printFailed: number;
    idleResets: number;
  };
  topErrors: Array<{
    category: string;
    code: string;
    severity: string;
    count: number;
    lastOccurredAt: string;
  }>;
}

export interface AlertConfigResponse {
  scopeKey: string;
  lineConfigured: boolean;
  lineChannelTokenMasked: string;
  lineTargetId: string;
  pushoverConfigured: boolean;
  pushoverAppTokenMasked: string;
  pushoverUserKey: string;
  ntfyUrl: string;
  notifyHardware: boolean;
  notifyOffline: boolean;
  notifyPayment: boolean;
  notifyPaperLow: boolean;
  cooldownMinutes: number;
  pushSubscriptionCount: number;
  updatedAt: string | null;
}

export interface CreateOrderResponse {
  orderId: string;
  paymentMethod: 'promptpay' | 'voucher_free' | 'ticket';
  paymentStatus: 'pending' | 'paid';
  fulfillmentStatus: 'waiting_payment' | 'ready';
  paymentProvider?: 'stripe' | 'beam' | 'none';
  paymentIntentId?: string;
  pricing: PricingBreakdown;
  qr?: {
    imageUrlPng: string | null;
    imageUrlSvg: string | null;
    data: string | null;
    hostedInstructionsUrl: string | null;
  };
  expiresAt?: string;
}

export interface OrderStatusResponse {
  id: string;
  booth_id: string;
  amount: number;
  extra_prints: number;
  payment_method: string;
  payment_status: 'pending' | 'paid' | 'failed' | 'expired' | 'refunded' | 'paid_after_cancel';
  fulfillment_status: 'waiting_payment' | 'ready' | 'capturing' | 'completed' | 'failed' | 'not_started';
  download_token: string | null;
  download_url: string | null;
  error: string | null;
}

export interface SessionUploadResponse {
  sessionId: string;
  downloadToken: string;
  downloadUrl: string;
  qrDataUrl: string;
  expiresAt?: string;
  queued?: boolean;
}
