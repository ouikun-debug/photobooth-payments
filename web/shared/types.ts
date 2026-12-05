export interface TutorialStep {
  title: string;
  description: string;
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

export interface BridgeReadiness {
  ready: boolean;
  setupRequired?: boolean;
  centralReachable: boolean;
  dslrReachable: boolean;
  printerConfigured: boolean;
  activeOrderId: string | null;
  cameraMode: 'webrtc' | 'dslr' | 'hybrid';
  queuedUploads: number;
  bridgeVersion?: string;
  commit?: string | null;
  pendingUpdate?: boolean;
  updateAvailable?: boolean;
  latestReleaseVersion?: string | null;
  reason: string | null;
}

export interface CreateOrderResponse {
  orderId: string;
  paymentMethod: 'promptpay' | 'voucher_free' | 'ticket';
  paymentStatus: 'pending' | 'paid';
  fulfillmentStatus: 'waiting_payment' | 'ready';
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
