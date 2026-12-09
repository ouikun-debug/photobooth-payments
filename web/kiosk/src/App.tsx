import { FormEvent, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Calendar,
  Camera,
  CheckCircle2,
  Mail,
  Printer,
  RefreshCw,
  Settings,
  Shield,
  Sparkles,
  WifiOff,
} from 'lucide-react';
import { bridgeApi } from './api';
import { formatBaht, getRequiredShotCount } from '../../shared/format';
import { getContrastTextColor, resolveKioskUi } from '../../shared/kioskThemes';
import type {
  BridgeOtaProgress,
  BridgeReadiness,
  CreateOrderResponse,
  FrameCategory,
  FrameItem,
  KioskBootstrap,
  OrderStatusResponse,
  PricingBreakdown,
  SessionUploadResponse,
} from '../../shared/types';
import { OtaUpdatingModal } from './components/OtaUpdatingModal';
import { LobfonCategory } from './lobfon/LobfonCategory';
import { LobfonCountdown } from './lobfon/LobfonCountdown';
import { LobfonPaid } from './lobfon/LobfonPaid';
import { LobfonPayment } from './lobfon/LobfonPayment';
import { LobfonPrinting } from './lobfon/LobfonPrinting';
import { LobfonReview } from './lobfon/LobfonReview';
import { LobfonResult } from './lobfon/LobfonResult';
import { LobfonSelectFrame } from './lobfon/LobfonSelectFrame';
import { LobfonShell } from './lobfon/LobfonShell';
import { LobfonTutorial } from './lobfon/LobfonTutorial';
import { LobfonWelcome } from './lobfon/LobfonWelcome';
import type { PayTab } from './screens/PaymentScreen';

const LocalSetupModal = lazy(async () => {
  const mod = await import('./components/LocalSetupModal');
  return { default: mod.LocalSetupModal };
});
const CaptureStudio = lazy(async () => {
  const mod = await import('./components/CaptureStudio');
  return { default: mod.CaptureStudio };
});
const SelectFrameScreen = lazy(async () => {
  const mod = await import('./screens/SelectFrameScreen');
  return { default: mod.SelectFrameScreen };
});
const PaymentScreen = lazy(async () => {
  const mod = await import('./screens/PaymentScreen');
  return { default: mod.PaymentScreen };
});
import { FILTER_PRESETS, getFilterCss } from './utils/filters';
import { formatFilmDateStamp } from './utils/filmDateStamp';
import { captureSecuritySnapshot } from './utils/securitySnapshot';
import { playTapSound } from './utils/sound';
import { reportKioskEvent, reportUxStep } from './utils/telemetry';
import {
  INACTIVITY_WARNING_SECONDS,
  KIOSK_ACTIVITY_EVENT,
  resolveInactivityTimeoutSeconds,
  type KioskScreenName,
} from './utils/inactivity';
type Screen = KioskScreenName;

export default function App() {
  const [bootstrap, setBootstrap] = useState<KioskBootstrap | null>(null);
  const [readiness, setReadiness] = useState<BridgeReadiness | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const [screen, setScreen] = useState<Screen>('welcome');
  const screenRef = useRef<Screen>('welcome');
  screenRef.current = screen;
  const [showPromo, setShowPromo] = useState(false);
  const [showLocalSetup, setShowLocalSetup] = useState(
    () => typeof window !== 'undefined' && window.location.pathname === '/setup',
  );
  const showLocalSetupRef = useRef<boolean>(showLocalSetup);
  showLocalSetupRef.current = showLocalSetup;
  const reportedScreenRef = useRef<string>('welcome');
  reportedScreenRef.current = showLocalSetup ? 'setup' : screen;
  const secretTapRef = useRef<{ count: number; lastAt: number }>({ count: 0, lastAt: 0 });
  const [inactivityWarningSec, setInactivityWarningSec] = useState<number | null>(null);
  const lastActivityAtRef = useRef<number>(Date.now());
  const inactivityResettingRef = useRef<boolean>(false);
  const [otaOverlayProgress, setOtaOverlayProgress] = useState<BridgeOtaProgress | null>(null);
  const otaWasActiveRef = useRef<boolean>(false);
  const otaReloadScheduledRef = useRef<boolean>(false);

  // Selection state
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('');
  const [selectedFrameId, setSelectedFrameId] = useState<string>('');
  const [extraPrints, setExtraPrints] = useState<number>(0);

  // Payment state
  const [payTab, setPayTab] = useState<PayTab>('promptpay');
  const [voucherInput, setVoucherInput] = useState('');
  const [appliedVoucher, setAppliedVoucher] = useState<{ code: string; pricing: PricingBreakdown } | null>(
    null,
  );
  const [ticketInput, setTicketInput] = useState('');
  const [activeOrder, setActiveOrder] = useState<CreateOrderResponse | null>(null);
  const [fallbackQrDataUrl, setFallbackQrDataUrl] = useState<string>('');
  const [payBusy, setPayBusy] = useState(false);
  const [payChecking, setPayChecking] = useState(false);
  const [payCheckNote, setPayCheckNote] = useState<string | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const [qrSecondsLeft, setQrSecondsLeft] = useState<number>(0);

  // Capture & Review state
  const [photos, setPhotos] = useState<string[]>([]);
  const [retakeIndex, setRetakeIndex] = useState<number | null>(null);
  const [selectedFilter, setSelectedFilter] = useState<string>('normal');
  const [dateStampEnabled, setDateStampEnabled] = useState<boolean>(true);
  const [previewComposite, setPreviewComposite] = useState<string>('');

  // Final Result state
  const [finalComposite, setFinalComposite] = useState<string>('');
  const [finalGif, setFinalGif] = useState<string | null>(null);
  const [printStatus, setPrintStatus] = useState<'idle' | 'printing' | 'printed' | 'skipped' | 'failed'>(
    'idle',
  );
  const [sessionResult, setSessionResult] = useState<SessionUploadResponse | null>(null);
  const [resultError, setResultError] = useState<string | null>(null);
  const [guestEmail, setGuestEmail] = useState('');
  const [emailStatus, setEmailStatus] = useState<string | null>(null);
  const [emailSending, setEmailSending] = useState(false);
  const [idleCountdown, setIdleCountdown] = useState<number>(0);
  const [prepCountdown, setPrepCountdown] = useState(3);

  const pollTimerRef = useRef<number | null>(null);
  const pollSeqRef = useRef<number>(0);
  const qrExpiryHandledRef = useRef<string | null>(null);
  const qrHadPositiveRef = useRef<boolean>(false);
  const initialPromoCheckedRef = useRef<boolean>(false);

  const loadBootstrap = useCallback(async () => {
    try {
      const data = await bridgeApi<KioskBootstrap>('/api/bootstrap');
      if (!data?.config || !Array.isArray(data.categories) || !Array.isArray(data.frames)) {
        throw new Error('bootstrap_invalid');
      }
      setBootstrap(data);
      setBootError(null);
      if (data.categories.length > 0) {
        setSelectedCategoryId((prev) => prev || data.categories[0].id);
      }
      if (!initialPromoCheckedRef.current) {
        initialPromoCheckedRef.current = true;
        setDateStampEnabled(resolveKioskUi(data.config).dateStampDefault);
        if (data.config.promoPopup?.enabled) {
          setShowPromo(true);
        }
      }
    } catch (err) {
      setBootError(err instanceof Error ? err.message : 'ไม่สามารถโหลดการตั้งค่าบูธได้');
    }
  }, []);

  const checkReadiness = useCallback(async (screenOverride?: string) => {
    try {
      const targetScreen = screenOverride ?? reportedScreenRef.current;
      const r = await bridgeApi<BridgeReadiness>(`/api/readiness?screen=${encodeURIComponent(targetScreen)}`);
      setReadiness(r);
      if (r.setupRequired) {
        setShowLocalSetup(true);
      }
      if (r.otaProgress?.active) {
        otaWasActiveRef.current = true;
        setOtaOverlayProgress(r.otaProgress);
      } else if (otaWasActiveRef.current) {
        if (r.otaProgress?.status === 'failed' || r.otaProgress?.status === 'rolled_back') {
          otaWasActiveRef.current = false;
          setOtaOverlayProgress(null);
        } else if (r.ready) {
          otaWasActiveRef.current = false;
          setOtaOverlayProgress((prev) => ({
            active: false,
            status: 'succeeded',
            progress: 100,
            message: 'อัปเดตเสร็จเรียบร้อย · กำลังโหลดหน้าจอใหม่...',
            targetVersion: prev?.targetVersion || r.bridgeVersion || null,
            startedAt: prev?.startedAt || null,
            etaSeconds: 0,
          }));
          if (!otaReloadScheduledRef.current) {
            otaReloadScheduledRef.current = true;
            window.setTimeout(() => {
              window.location.reload();
            }, 1500);
          }
        }
      }
    } catch {
      if (otaWasActiveRef.current) {
        // Bridge is momentarily restarting during OTA swap — keep showing restarting progress smoothly
        setOtaOverlayProgress((prev) => ({
          active: true,
          status: 'restarting',
          progress: Math.max(prev?.progress || 84, 92),
          message: 'กำลังรีสตาร์ตระบบและเปิดหน้าจอใหม่...',
          targetVersion: prev?.targetVersion || null,
          startedAt: prev?.startedAt || null,
          etaSeconds: 10,
        }));
        return;
      }
      setReadiness({
        ready: false,
        centralReachable: false,
        dslrReachable: false,
        printerConfigured: false,
        activeOrderId: null,
        cameraMode: 'webrtc',
        queuedUploads: 0,
        reason: 'ไม่สามารถติดต่อ Booth Bridge ในเครื่องได้',
      });
    }
  }, []);

  // Fast 1.5s readiness polling while an OTA update is actively running so the progress bar glides smoothly
  useEffect(() => {
    if (!otaOverlayProgress) return;
    const fastTimer = window.setInterval(() => {
      void checkReadiness();
    }, 1500);
    return () => window.clearInterval(fastTimer);
  }, [otaOverlayProgress, checkReadiness]);

  useEffect(() => {
    void checkReadiness();
  }, [screen, showLocalSetup, checkReadiness]);

  useEffect(() => {
    loadBootstrap();
    void checkReadiness();
    const readyTimer = setInterval(() => {
      void checkReadiness();
    }, 10_000);
    const cfgTimer = setInterval(loadBootstrap, 60_000);
    return () => {
      clearInterval(readyTimer);
      clearInterval(cfgTimer);
    };
  }, [checkReadiness, loadBootstrap]);

  // Derived selections
  const selectedCategory: FrameCategory | undefined = useMemo(
    () => bootstrap?.categories?.find((c) => c.id === selectedCategoryId) || bootstrap?.categories?.[0],
    [bootstrap, selectedCategoryId],
  );

  const categoryFrames: FrameItem[] = useMemo(
    () => (bootstrap?.frames || []).filter((f) => f.categoryId === selectedCategory?.id),
    [bootstrap, selectedCategory],
  );

  const selectedFrame: FrameItem | undefined = useMemo(
    () => categoryFrames.find((f) => f.id === selectedFrameId) || categoryFrames[0],
    [categoryFrames, selectedFrameId],
  );

  const estimatedTotalSatang = useMemo(() => {
    if (appliedVoucher) return appliedVoucher.pricing.finalAmount;
    if (!selectedCategory) return 0;
    return (
      selectedCategory.priceSatang +
      (selectedCategory.extraPrintEnabled ? extraPrints * selectedCategory.extraPrintPriceSatang : 0)
    );
  }, [appliedVoucher, extraPrints, selectedCategory]);

  const stopPolling = useCallback(() => {
    pollSeqRef.current += 1;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const resetToWelcome = useCallback(async () => {
    stopPolling();
    if (activeOrder && activeOrder.paymentStatus === 'pending') {
      reportUxStep('payment_canceled', {}, activeOrder.orderId);
      if (bootstrap?.config?.security?.snapshotOnAbandonEnabled) {
        void captureSecuritySnapshot('payment_abandoned', {
          orderId: activeOrder.orderId,
          frameId: selectedFrame?.id || null,
          note: 'canceled_at_payment',
        });
      }
      await bridgeApi(`/api/orders/${encodeURIComponent(activeOrder.orderId)}`, { method: 'DELETE' }).catch(
        () => {},
      );
    } else if (screen !== 'welcome') {
      // Clear any orphaned/abandoned local session lock on Bridge so the booth never deadlocks
      await bridgeApi('/api/session/clear', { method: 'POST' }).catch(() => {});
    }
    setActiveOrder(null);
    setFallbackQrDataUrl('');
    setAppliedVoucher(null);
    setVoucherInput('');
    setTicketInput('');
    setPayError(null);
    setPayCheckNote(null);
    setPayTab('promptpay');
    setExtraPrints(0);
    setPhotos([]);
    setRetakeIndex(null);
    setSelectedFilter('normal');
    setPreviewComposite('');
    setFinalComposite('');
    setFinalGif(null);
    setPrintStatus('idle');
    setSessionResult(null);
    setResultError(null);
    setGuestEmail('');
    setEmailStatus(null);
    setScreen('welcome');
    if (bootstrap?.config?.promoPopup?.enabled) {
      setShowPromo(true);
    }
  }, [activeOrder, bootstrap, screen, selectedFrame, stopPolling]);

  // Enter Capture Studio (after paid interstitial / countdown for lobfon)
  const enterCaptureStudio = useCallback(async (orderId: string) => {
    reportUxStep('capture_started', {}, orderId);
    await bridgeApi(`/api/orders/${encodeURIComponent(orderId)}/status`, {
      method: 'POST',
      body: JSON.stringify({ status: 'capturing' }),
    }).catch(() => {});
    setPhotos([]);
    setRetakeIndex(null);
    setScreen('capture');
  }, []);

  // Once order is paid: lobfon → paid interstitial; Gen Z → capture immediately
  const startCaptureForOrder = useCallback(
    async (orderId: string) => {
      stopPolling();
      setActiveOrder((prev) =>
        prev && prev.orderId === orderId
          ? { ...prev, paymentStatus: 'paid', fulfillmentStatus: 'ready' }
          : prev,
      );
      reportUxStep('payment_paid', {}, orderId);
      const lobfon = resolveKioskUi(bootstrap?.config).themePreset === 'lobfon';
      if (lobfon) {
        setPrepCountdown(3);
        setScreen('paid');
        return;
      }
      await enterCaptureStudio(orderId);
    },
    [bootstrap?.config, enterCaptureStudio, stopPolling],
  );

  // Check order status once (supports immediate server-side Stripe sync)
  const checkOrderStatusOnce = useCallback(
    async (orderId: string, forceSync = false): Promise<'paid' | 'terminal' | 'pending'> => {
      const qs = forceSync ? '?sync=1' : '';
      const st = await bridgeApi<OrderStatusResponse>(`/api/orders/${encodeURIComponent(orderId)}${qs}`);
      if (st.payment_status === 'paid') {
        stopPolling();
        await startCaptureForOrder(orderId);
        return 'paid';
      }
      if (['failed', 'expired', 'refunded'].includes(st.payment_status)) {
        stopPolling();
        reportUxStep(st.payment_status === 'expired' ? 'payment_expired' : 'payment_canceled', {}, orderId);
        setActiveOrder(null);
        setPayError(
          st.payment_status === 'expired'
            ? 'QR หมดเวลาชำระเงิน กรุณาสร้าง QR ใหม่'
            : 'การชำระเงินไม่สำเร็จ กรุณาลองใหม่',
        );
        return 'terminal';
      }
      return 'pending';
    },
    [startCaptureForOrder, stopPolling],
  );

  // Poll pending PromptPay order sequentially (no overlapping requests) until terminal state
  const startOrderPolling = useCallback(
    (orderId: string) => {
      stopPolling();
      const seq = pollSeqRef.current;
      const tick = async () => {
        if (pollSeqRef.current !== seq) return;
        try {
          const outcome = await checkOrderStatusOnce(orderId, false);
          if (outcome !== 'pending' || pollSeqRef.current !== seq) return;
        } catch {
          // Keep polling on transient network blip
        }
        if (pollSeqRef.current === seq) {
          pollTimerRef.current = window.setTimeout(tick, 1200);
        }
      };
      pollTimerRef.current = window.setTimeout(tick, 1200);
    },
    [checkOrderStatusOnce, stopPolling],
  );

  // Create PromptPay QR order
  const createPromptPayOrder = useCallback(
    async (voucherCodeOverride?: string, forceReplaceSession = false) => {
      if (!selectedFrame) return;
      setPayBusy(true);
      setPayError(null);
      setPayCheckNote(null);
      try {
        if (activeOrder && activeOrder.paymentStatus === 'pending') {
          stopPolling();
          await bridgeApi(`/api/orders/${encodeURIComponent(activeOrder.orderId)}`, {
            method: 'DELETE',
          }).catch(() => {});
        }
        const order = await bridgeApi<CreateOrderResponse>('/api/orders', {
          method: 'POST',
          body: JSON.stringify({
            frameId: selectedFrame.id,
            extraPrints,
            voucherCode: voucherCodeOverride ?? appliedVoucher?.code ?? undefined,
            ...(forceReplaceSession ? { forceReplaceSession: true } : {}),
          }),
        });
        setActiveOrder(order);

        if (order.paymentStatus === 'paid') {
          await startCaptureForOrder(order.orderId);
          return;
        }

        const hasInlineDataUrl = Boolean(order.qr?.imageUrlPng?.startsWith('data:'));
        if (order.qr?.data && !hasInlineDataUrl) {
          const QRCode = (await import('qrcode')).default;
          const dataUrl = await QRCode.toDataURL(order.qr.data, {
            width: 360,
            margin: 2,
            errorCorrectionLevel: 'M',
          });
          setFallbackQrDataUrl(dataUrl);
        } else {
          setFallbackQrDataUrl('');
        }

        qrExpiryHandledRef.current = null;
        qrHadPositiveRef.current = false;
        const ttlSec = order.expiresAt
          ? Math.max(10, Math.floor((new Date(order.expiresAt).getTime() - Date.now()) / 1000))
          : 600;
        setQrSecondsLeft(ttlSec);
        startOrderPolling(order.orderId);
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : '';
        if (rawMsg === 'booth_session_already_active') {
          setPayError(
            'ตรวจพบเซสชั่นเก่าค้างอยู่ในเครื่องตู้ — กดปุ่ม "เคลียร์เซสชั่นค้างและสร้าง QR ใหม่" ด้านล่างเพื่อเริ่มใหม่ได้ทันที',
          );
        } else if (rawMsg === 'booth_not_configured') {
          setPayError('เครื่องตู้ยังไม่ได้ตั้งค่าเชื่อมต่อเซิร์ฟเวอร์ กรุณาติดต่อเจ้าหน้าที่');
        } else if (rawMsg === 'payments_temporarily_paused' || rawMsg === 'booth_in_maintenance') {
          setPayError('ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่');
        } else {
          setPayError(rawMsg || 'สร้างรายการชำระเงินไม่สำเร็จ กรุณาลองใหม่');
        }
      } finally {
        setPayBusy(false);
      }
    },
    [
      activeOrder,
      appliedVoucher,
      extraPrints,
      selectedFrame,
      startCaptureForOrder,
      startOrderPolling,
      stopPolling,
    ],
  );

  // QR TTL tick owner — do not put qrSecondsLeft in deps (avoids restarting the interval every second)
  const activeOrderId = activeOrder?.orderId;
  const activePaymentStatus = activeOrder?.paymentStatus;
  useEffect(() => {
    if (screen !== 'payment' || !activeOrderId || activePaymentStatus !== 'pending') return undefined;
    const tickId = window.setInterval(() => {
      setQrSecondsLeft((s) => (s <= 0 ? 0 : s - 1));
    }, 1000);
    return () => window.clearInterval(tickId);
  }, [screen, activeOrderId, activePaymentStatus]);

  // QR expiry side-effects (single-fire per order) — always stopPolling + clear payBusy
  useEffect(() => {
    if (screen !== 'payment' || !activeOrder || activeOrder.paymentStatus !== 'pending') return;
    if (qrSecondsLeft > 0) {
      qrHadPositiveRef.current = true;
      return;
    }
    if (!qrHadPositiveRef.current) return;
    if (qrExpiryHandledRef.current === activeOrder.orderId) return;
    qrExpiryHandledRef.current = activeOrder.orderId;
    qrHadPositiveRef.current = false;
    const orderId = activeOrder.orderId;
    const frameId = selectedFrame?.id || null;
    const snapshotEnabled = Boolean(bootstrap?.config?.security?.snapshotOnAbandonEnabled);
    stopPolling();
    setPayBusy(false);
    reportUxStep('payment_expired', {}, orderId);
    if (snapshotEnabled) {
      void captureSecuritySnapshot('payment_abandoned', {
        orderId,
        frameId,
        note: 'qr_expired',
      });
    }
    void bridgeApi(`/api/orders/${encodeURIComponent(orderId)}`, { method: 'DELETE' }).catch(() => {});
    setActiveOrder(null);
    setPayError('QR หมดเวลาชำระเงิน กรุณากดสร้าง QR ใหม่');
  }, [
    activeOrder,
    bootstrap?.config?.security?.snapshotOnAbandonEnabled,
    qrSecondsLeft,
    screen,
    selectedFrame?.id,
    stopPolling,
  ]);

  // Voucher preview & apply
  async function handleApplyVoucher(e: FormEvent) {
    e.preventDefault();
    if (!selectedFrame || !voucherInput.trim()) return;
    setPayBusy(true);
    setPayError(null);
    try {
      const res = await bridgeApi<{ voucher: { code: string }; pricing: PricingBreakdown }>(
        '/api/vouchers/preview',
        {
          method: 'POST',
          body: JSON.stringify({
            frameId: selectedFrame.id,
            extraPrints,
            voucherCode: voucherInput.trim().toUpperCase(),
          }),
        },
      );
      setAppliedVoucher({ code: res.voucher.code, pricing: res.pricing });
      if (res.pricing.finalAmount === 0) {
        await createPromptPayOrder(res.voucher.code);
      } else {
        setPayTab('promptpay');
        await createPromptPayOrder(res.voucher.code);
      }
    } catch (err) {
      setPayError(err instanceof Error ? err.message : 'โค้ดคูปองไม่ถูกต้องหรือหมดอายุ');
    } finally {
      setPayBusy(false);
    }
  }

  // Redeem Cashier Ticket QR
  const redeemTicketCode = useCallback(
    async (rawCode: string) => {
      if (!selectedFrame || !rawCode.trim() || payBusy) return;
      setPayBusy(true);
      setPayError(null);
      try {
        if (activeOrder && activeOrder.paymentStatus === 'pending') {
          stopPolling();
          await bridgeApi(`/api/orders/${encodeURIComponent(activeOrder.orderId)}`, {
            method: 'DELETE',
          }).catch(() => {});
        }
        const order = await bridgeApi<CreateOrderResponse>('/api/orders', {
          method: 'POST',
          body: JSON.stringify({
            frameId: selectedFrame.id,
            extraPrints,
            ticketCode: rawCode.trim().toUpperCase(),
          }),
        });
        setActiveOrder(order);
        await startCaptureForOrder(order.orderId);
      } catch (err) {
        setPayError(err instanceof Error ? err.message : 'บัตรคิวไม่ถูกต้องหรือถูกใช้ไปแล้ว');
      } finally {
        setPayBusy(false);
      }
    },
    [activeOrder, extraPrints, payBusy, selectedFrame, startCaptureForOrder, stopPolling],
  );

  // Live framed preview in Review screen whenever photos, filter, or date stamp change
  useEffect(() => {
    if (screen !== 'review' || !selectedFrame || photos.length === 0) return;
    let cancelled = false;
    void import('./utils/composer')
      .then(({ renderCompositeDataUrl }) =>
        renderCompositeDataUrl({
          frame: selectedFrame,
          photos,
          filterCss: getFilterCss(selectedFilter),
          dateStamp: dateStampEnabled ? formatFilmDateStamp() : '',
        }),
      )
      .then((url) => {
        if (!cancelled) setPreviewComposite(url);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [dateStampEnabled, photos, screen, selectedFilter, selectedFrame]);

  // Finalize: render composite + GIF, auto silent print, upload media
  async function finalizeSession() {
    if (!selectedFrame || !activeOrder || !bootstrap) return;
    reportUxStep('review_confirmed', { filter: selectedFilter, dateStampEnabled }, activeOrder.orderId);
    const lobfon = resolveKioskUi(bootstrap.config).themePreset === 'lobfon';
    setScreen(lobfon ? 'printing' : 'result');
    setResultError(null);
    setSessionResult(null);
    setPrintStatus('idle');

    try {
      const filterCss = getFilterCss(selectedFilter);
      const { createAnimatedGifDataUrl, renderCompositeDataUrl } = await import('./utils/composer');
      const compositeDataUrl = await renderCompositeDataUrl({
        frame: selectedFrame,
        photos,
        filterCss,
        dateStamp: dateStampEnabled ? formatFilmDateStamp() : '',
      });
      setFinalComposite(compositeDataUrl);

      let gifDataUrl: string | null = null;
      if (bootstrap.config.studio.gifEnabled && photos.length >= 2) {
        gifDataUrl = await createAnimatedGifDataUrl(photos, { filterCss });
        setFinalGif(gifDataUrl);
      }

      // Silent auto-print if enabled
      let computedPrintStatus: 'printed' | 'skipped' | 'failed' = 'skipped';
      if (bootstrap.config.printer.enabled) {
        setPrintStatus('printing');
        try {
          const printRes = await bridgeApi<{ status: 'printed' | 'skipped' | 'failed' }>('/api/print', {
            method: 'POST',
            body: JSON.stringify({
              orderId: activeOrder.orderId,
              dataUrl: compositeDataUrl,
              copies: 1 + (activeOrder.pricing.extraPrints || extraPrints),
              paperProfile: bootstrap.config.printer.paperProfile,
              printerName: bootstrap.config.printer.printerName,
            }),
          });
          computedPrintStatus = printRes.status;
          setPrintStatus(printRes.status);
          reportUxStep(printRes.status === 'failed' ? 'print_failed' : 'print_ok', {}, activeOrder.orderId);
        } catch {
          computedPrintStatus = 'failed';
          setPrintStatus('failed');
          reportUxStep('print_failed', {}, activeOrder.orderId);
        }
      } else {
        setPrintStatus('skipped');
      }

      // Upload to Central Server for Branded Download Portal
      const upload = await bridgeApi<SessionUploadResponse>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({
          orderId: activeOrder.orderId,
          compositeDataUrl,
          gifDataUrl,
          photoDataUrls: photos,
          printStatus: computedPrintStatus,
          filterUsed: selectedFilter,
        }),
      });
      setSessionResult(upload);
      reportUxStep('session_completed', { printStatus: computedPrintStatus }, activeOrder.orderId);
      setIdleCountdown(bootstrap.config.studio.idleResetSeconds || 90);
      if (lobfon) setScreen('result');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ประมวลผลรูปไม่สำเร็จ';
      setResultError(msg);
      reportKioskEvent({
        category: 'kiosk_ui',
        severity: 'error',
        code: 'finalize_failed',
        message: msg,
        orderId: activeOrder.orderId,
      });
      setIdleCountdown(60);
      if (lobfon) setScreen('result');
    }
  }

  // Lobfon: paid interstitial → countdown → capture
  useEffect(() => {
    if (screen !== 'paid') return;
    const t = window.setTimeout(() => {
      setPrepCountdown(3);
      setScreen('countdown');
    }, 1500);
    return () => window.clearTimeout(t);
  }, [screen]);

  useEffect(() => {
    if (screen !== 'countdown' || !activeOrder) return;
    setPrepCountdown(3);
    let remaining = 3;
    const iv = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        window.clearInterval(iv);
        void enterCaptureStudio(activeOrder.orderId);
      } else {
        setPrepCountdown(remaining);
      }
    }, 1000);
    return () => window.clearInterval(iv);
  }, [screen, activeOrder, enterCaptureStudio]);

  // Idle countdown on Result screen -> auto return to Welcome
  useEffect(() => {
    if (screen !== 'result' || idleCountdown <= 0) return;
    const t = setInterval(() => {
      setIdleCountdown((c) => {
        if (c <= 1) {
          clearInterval(t);
          resetToWelcome();
          return 0;
        }
        return c - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [idleCountdown, resetToWelcome, screen]);

  const handleInactivityTimeout = useCallback(async () => {
    if (inactivityResettingRef.current) return;
    inactivityResettingRef.current = true;
    try {
      setInactivityWarningSec(null);
      reportUxStep(
        'idle_reset',
        { screen: screenRef.current, showLocalSetup: showLocalSetupRef.current },
        activeOrder?.orderId,
      );
      await bridgeApi('/api/camera/liveview/stop', { method: 'POST' }).catch(() => {});
      setShowLocalSetup(false);
      await resetToWelcome();
      reportedScreenRef.current = 'welcome';
      await checkReadiness('welcome');
    } finally {
      inactivityResettingRef.current = false;
    }
  }, [activeOrder?.orderId, checkReadiness, resetToWelcome]);

  const extendSessionActivity = useCallback(() => {
    lastActivityAtRef.current = Date.now();
    setInactivityWarningSec(null);
  }, []);

  // Global inactivity auto-reset across ALL non-home screens (including Capture, Retake, Review, Payment & LocalSetupModal)
  const inactivityTimeoutSec = resolveInactivityTimeoutSeconds({
    screen,
    showLocalSetup,
    setupRequired: Boolean(readiness?.setupRequired),
    idleResetSeconds: bootstrap?.config?.studio?.idleResetSeconds ?? 90,
  });

  useEffect(() => {
    if (inactivityTimeoutSec === null) {
      setInactivityWarningSec(null);
      return;
    }

    lastActivityAtRef.current = Date.now();
    setInactivityWarningSec(null);

    const onUserActivity = (ev?: Event) => {
      if (ev?.target instanceof Element && ev.target.closest('[data-inactivity-ignore="true"]')) {
        return;
      }
      lastActivityAtRef.current = Date.now();
      setInactivityWarningSec((prev) => (prev !== null ? null : prev));
    };

    window.addEventListener('pointerdown', onUserActivity, { passive: true });
    window.addEventListener('keydown', onUserActivity, { passive: true });
    window.addEventListener('touchstart', onUserActivity, { passive: true });
    window.addEventListener(KIOSK_ACTIVITY_EVENT, onUserActivity);

    const timer = window.setInterval(() => {
      if (inactivityResettingRef.current) return;
      const elapsedSec = (Date.now() - lastActivityAtRef.current) / 1000;
      const remainingSec = Math.ceil(inactivityTimeoutSec - elapsedSec);
      if (remainingSec <= 0) {
        window.clearInterval(timer);
        void handleInactivityTimeout();
        return;
      }
      if (remainingSec <= INACTIVITY_WARNING_SECONDS) {
        setInactivityWarningSec(remainingSec);
      } else {
        setInactivityWarningSec((prev) => (prev !== null ? null : prev));
      }
    }, 1000);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pointerdown', onUserActivity);
      window.removeEventListener('keydown', onUserActivity);
      window.removeEventListener('touchstart', onUserActivity);
      window.removeEventListener(KIOSK_ACTIVITY_EVENT, onUserActivity);
    };
  }, [handleInactivityTimeout, inactivityTimeoutSec]);

  async function handleSendEmail(e: FormEvent) {
    e.preventDefault();
    if (!sessionResult?.sessionId || !guestEmail.trim()) return;
    setEmailSending(true);
    setEmailStatus(null);
    try {
      await bridgeApi(`/api/sessions/${encodeURIComponent(sessionResult.sessionId)}/email`, {
        method: 'POST',
        body: JSON.stringify({ email: guestEmail.trim() }),
      });
      setEmailStatus('ส่งลิงก์ดาวน์โหลดเข้าอีเมลเรียบร้อยแล้ว');
      setGuestEmail('');
    } catch (err) {
      setEmailStatus(`ส่งไม่สำเร็จ: ${err instanceof Error ? err.message : 'error'}`);
    } finally {
      setEmailSending(false);
    }
  }

  const cfg = bootstrap?.config;
  const kioskUi = resolveKioskUi(cfg);
  const startBtnBg = cfg?.welcome.startButtonColor || cfg?.branding.primaryColor || '#18181b';
  const startBtnFg = getContrastTextColor(startBtnBg);
  const primaryFg = getContrastTextColor(cfg?.branding.primaryColor || '#18181b');
  const startingPriceSatang = useMemo(() => {
    if (!bootstrap?.categories?.length) return 0;
    return Math.min(...bootstrap.categories.map((c) => c.priceSatang));
  }, [bootstrap]);

  const rootStyle = cfg
    ? ({
        '--kb-bg': cfg.branding.backgroundColor,
        '--kb-primary': cfg.branding.primaryColor,
        '--kb-primary-fg': primaryFg,
        '--kb-secondary': cfg.branding.secondaryColor,
        '--kb-text': cfg.branding.textColor,
        '--kb-overlay-alpha': String(kioskUi.overlayOpacity / 100),
        backgroundImage: cfg.branding.backgroundUrl ? `url("${cfg.branding.backgroundUrl}")` : undefined,
      } as React.CSSProperties)
    : undefined;

  // Keyboard shortcut Ctrl+Shift+S to open Technician Local Setup Menu
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        setShowLocalSetup(true);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  function handleSecretCornerTap() {
    const now = Date.now();
    const prev = secretTapRef.current;
    const count = now - prev.lastAt < 2500 ? prev.count + 1 : 1;
    secretTapRef.current = { count, lastAt: now };
    if (count >= 5) {
      secretTapRef.current = { count: 0, lastAt: 0 };
      setShowLocalSetup(true);
    }
  }

  function startSessionFromWelcome() {
    if (!bootstrap || !cfg || bootstrap.categories.length === 0 || bootstrap.frames.length === 0) return;
    playTapSound(kioskUi.soundEnabled);
    setDateStampEnabled(kioskUi.dateStampDefault);
    reportUxStep('session_start');
    if (cfg.security?.snapshotOnSessionEnabled) {
      void captureSecuritySnapshot('session_start', { note: 'welcome_start' });
    }
    const lobfon = kioskUi.themePreset === 'lobfon';
    if (lobfon || (cfg.tutorial.enabled && cfg.tutorial.steps.length > 0)) {
      setScreen('tutorial');
    } else {
      setScreen('select-frame');
    }
  }

  const isOffline =
    readiness && !readiness.ready && !otaOverlayProgress && screen === 'welcome' && !showLocalSetup;
  const showcaseFrames = (bootstrap?.frames || []).slice(0, 2);
  const showShowcase =
    kioskUi.showWelcomeShowcase &&
    showcaseFrames.length > 0 &&
    (cfg?.welcome.startButtonPosition || 'bottom') !== 'right';

  const FLOW_STEPS: Array<{ id: Screen; label: string }> = [
    { id: 'select-frame', label: '1 กรอบรูป' },
    { id: 'payment', label: '2 ชำระเงิน' },
    { id: 'capture', label: '3 ถ่ายรูป' },
    { id: 'review', label: '4 แต่งรูป' },
    { id: 'result', label: '5 รับรูป' },
  ];
  const activeStepIdx = FLOW_STEPS.findIndex((s) => s.id === screen);
  const isLobfon = kioskUi.themePreset === 'lobfon';
  const isBetweenTakes = kioskUi.themePreset === 'between-takes';
  const sessionCopies = 1 + (activeOrder?.pricing.extraPrints ?? extraPrints);

  return (
    <div
      className={`kiosk-root theme-${kioskUi.themePreset} layout-${kioskUi.layoutOrientation} btn-style-${kioskUi.buttonStyle} font-${kioskUi.fontStyle}`}
      style={rootStyle}
    >
      {/* Hidden 5-tap hotspot on top-left corner for Technician / Owner Local Setup Menu */}
      {screen === 'welcome' && (
        <div
          onClick={(e) => {
            e.stopPropagation();
            handleSecretCornerTap();
          }}
          title="แตะ 5 ครั้งเพื่อเปิดตั้งค่าเครื่องตู้"
          style={{
            position: 'fixed',
            top: 0,
            left: 0,
            width: 84,
            height: 84,
            zIndex: 50,
            cursor: 'default',
          }}
        />
      )}

      {cfg?.branding.backgroundUrl && kioskUi.overlayOpacity > 0 && <div className="kiosk-overlay-dim" />}

      {isOffline && (
        <div className="maintenance-overlay">
          <div style={{ maxWidth: 480 }}>
            <WifiOff size={64} style={{ marginBottom: 16 }} />
            <h1>เครื่องบูธไม่พร้อมรับชำระเงินชั่วคราว</h1>
            <p style={{ opacity: 0.85, fontSize: 18 }}>{readiness.reason || 'กรุณาติดต่อเจ้าหน้าที่'}</p>
            <div style={{ display: 'flex', gap: 12, justifyContent: 'center', marginTop: 16 }}>
              <button type="button" className="btn secondary" onClick={() => void checkReadiness()}>
                <RefreshCw size={18} /> ตรวจสอบอีกครั้ง
              </button>
              <button type="button" className="btn" onClick={() => setShowLocalSetup(true)}>
                <Settings size={18} /> ตั้งค่าเครื่องตู้
              </button>
            </div>
          </div>
        </div>
      )}

      {showLocalSetup && (
        <Suspense fallback={null}>
          <LocalSetupModal
            open={showLocalSetup}
            onClose={() => setShowLocalSetup(false)}
            onSaved={() => {
              checkReadiness();
              loadBootstrap();
            }}
          />
        </Suspense>
      )}

      {otaOverlayProgress && <OtaUpdatingModal otaProgress={otaOverlayProgress} />}

      {inactivityWarningSec !== null && !otaOverlayProgress && (
        <div
          className="modal-mask"
          role="dialog"
          aria-modal="true"
          aria-label="แจ้งเตือนไม่มีการใช้งาน"
          style={{ zIndex: 120 }}
        >
          <div className="modal-card" style={{ maxWidth: 440 }}>
            <div className="kiosk-eyebrow" style={{ marginBottom: 6 }}>
              AUTO RESET
            </div>
            <h2 style={{ margin: '0 0 8px', fontSize: 26 }}>ยังใช้งานอยู่ไหมครับ?</h2>
            <p style={{ margin: '0 0 22px', fontSize: 18, opacity: 0.9 }}>
              ระบบจะกลับหน้าหลักใน{' '}
              <strong style={{ fontSize: 24, color: 'var(--kb-primary)' }}>{inactivityWarningSec}</strong>{' '}
              วินาที
            </p>
            <div style={{ display: 'flex', gap: 12, justifyContent: 'center', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn"
                style={{ minWidth: 180, fontSize: 18 }}
                onClick={extendSessionActivity}
              >
                ใช้งานต่อ
              </button>
              <button
                type="button"
                className="btn secondary"
                data-inactivity-ignore="true"
                onClick={() => void handleInactivityTimeout()}
              >
                กลับหน้าหลักตอนนี้
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="kiosk-screen">
        {!bootstrap ? (
          <div style={{ margin: 'auto', textAlign: 'center' }}>
            <div className="kiosk-eyebrow" style={{ marginBottom: 8 }}>
              PHOTO BOOTH STUDIO
            </div>
            <h2>กำลังเชื่อมต่อเครื่องบูธ...</h2>
            {bootError && <div className="err-text">{bootError}</div>}
          </div>
        ) : (
          <>
            {/* Top header — Gen Z only (lobfon uses LobfonShell) */}
            {!isLobfon && screen !== 'welcome' && (
              <header className="kiosk-header">
                <div className="row">
                  {cfg?.branding.logoUrl ? (
                    <img src={cfg.branding.logoUrl} alt={cfg.branding.brandName} className="kiosk-logo" />
                  ) : (
                    <strong style={{ fontSize: 20, fontFamily: 'var(--kb-font-display)' }}>
                      {cfg?.branding.brandName}
                    </strong>
                  )}
                </div>

                {activeStepIdx >= 0 && (
                  <div className="kiosk-steps-pill" aria-label="ขั้นตอนการใช้งาน">
                    {FLOW_STEPS.map((st, idx) => (
                      <span
                        key={st.id}
                        className={`kiosk-step-item ${idx === activeStepIdx ? 'active' : idx < activeStepIdx ? 'done' : ''}`}
                      >
                        {st.label}
                      </span>
                    ))}
                  </div>
                )}

                {screen !== 'capture' && screen !== 'result' ? (
                  <button type="button" className="btn secondary" onClick={resetToWelcome}>
                    <ArrowLeft size={18} /> หน้าหลัก
                  </button>
                ) : (
                  <div style={{ width: 92 }} />
                )}
              </header>
            )}

            {/* LOBFON Figma screens 01–10 */}
            {isLobfon && cfg && (
              <LobfonShell screen={screen} showCloud={screen !== 'welcome' && screen !== 'result'}>
                {screen === 'welcome' && (
                  <LobfonWelcome
                    canStart={bootstrap.categories.length > 0 && bootstrap.frames.length > 0}
                    onStart={startSessionFromWelcome}
                  />
                )}
                {screen === 'tutorial' && (
                  <LobfonTutorial
                    config={cfg}
                    onBack={() => void resetToWelcome()}
                    onContinue={() => setScreen('select-category')}
                  />
                )}
                {screen === 'select-category' && (
                  <LobfonCategory
                    categories={bootstrap.categories}
                    selectedCategoryId={selectedCategoryId || bootstrap.categories[0]?.id || ''}
                    onSelect={(id) => {
                      setSelectedCategoryId(id);
                      setSelectedFrameId('');
                      setExtraPrints(0);
                      setAppliedVoucher(null);
                    }}
                    onBack={() => setScreen('tutorial')}
                    onContinue={() => {
                      const catId = selectedCategoryId || bootstrap.categories[0]?.id || '';
                      if (catId && catId !== selectedCategoryId) setSelectedCategoryId(catId);
                      const framesForCat = bootstrap.frames.filter((f) => f.categoryId === catId);
                      if (!selectedFrameId || !framesForCat.some((f) => f.id === selectedFrameId)) {
                        setSelectedFrameId(framesForCat[0]?.id || '');
                      }
                      setScreen('select-frame');
                    }}
                  />
                )}
                {screen === 'select-frame' && (
                  <LobfonSelectFrame
                    categories={bootstrap.categories}
                    categoryFrames={categoryFrames}
                    selectedCategory={selectedCategory || bootstrap.categories[0]}
                    selectedFrame={
                      selectedFrame ||
                      categoryFrames[0] ||
                      bootstrap.frames.find(
                        (f) => f.categoryId === (selectedCategoryId || bootstrap.categories[0]?.id),
                      )
                    }
                    setSelectedCategoryId={(id) => {
                      setSelectedCategoryId(id);
                      setSelectedFrameId('');
                      setExtraPrints(0);
                      setAppliedVoucher(null);
                    }}
                    setSelectedFrameId={setSelectedFrameId}
                    extraPrints={extraPrints}
                    setExtraPrints={setExtraPrints}
                    estimatedTotalSatang={estimatedTotalSatang}
                    onBack={() => setScreen('select-category')}
                    onProceedToPayment={() => {
                      const frameId =
                        selectedFrameId ||
                        categoryFrames[0]?.id ||
                        bootstrap.frames.find(
                          (f) => f.categoryId === (selectedCategoryId || bootstrap.categories[0]?.id),
                        )?.id ||
                        '';
                      if (frameId && frameId !== selectedFrameId) setSelectedFrameId(frameId);
                      if (!selectedCategoryId && bootstrap.categories[0]?.id) {
                        setSelectedCategoryId(bootstrap.categories[0].id);
                      }
                      setAppliedVoucher(null);
                      setScreen('payment');
                      setPayTab('promptpay');
                      void createPromptPayOrder();
                    }}
                  />
                )}
                {screen === 'payment' && selectedFrame && selectedCategory && (
                  <LobfonPayment
                    selectedFrame={selectedFrame}
                    selectedCategory={selectedCategory}
                    config={cfg}
                    payTab={payTab}
                    setPayTab={setPayTab}
                    payError={payError}
                    payBusy={payBusy}
                    activeOrder={activeOrder}
                    fallbackQrDataUrl={fallbackQrDataUrl}
                    qrSecondsLeft={qrSecondsLeft}
                    payChecking={payChecking}
                    payCheckNote={payCheckNote}
                    setPayChecking={setPayChecking}
                    setPayCheckNote={setPayCheckNote}
                    voucherInput={voucherInput}
                    setVoucherInput={setVoucherInput}
                    ticketInput={ticketInput}
                    setTicketInput={setTicketInput}
                    appliedVoucher={appliedVoucher}
                    extraPrints={extraPrints}
                    estimatedTotalSatang={estimatedTotalSatang}
                    createPromptPayOrder={createPromptPayOrder}
                    checkOrderStatusOnce={checkOrderStatusOnce}
                    onApplyVoucher={handleApplyVoucher}
                    redeemTicketCode={redeemTicketCode}
                    stopPolling={stopPolling}
                    setActiveOrder={setActiveOrder}
                    setPayError={setPayError}
                    onBack={() => setScreen('select-frame')}
                  />
                )}
                {screen === 'paid' && <LobfonPaid />}
                {screen === 'countdown' && (
                  <LobfonCountdown
                    value={prepCountdown}
                    totalShots={selectedFrame ? getRequiredShotCount(selectedFrame.slots) : 3}
                  />
                )}
                {screen === 'capture' && selectedFrame && (
                  <Suspense fallback={<div className="panel">กำลังโหลดสตูดิโอถ่ายรูป…</div>}>
                    <CaptureStudio
                      variant="lobfon"
                      totalShots={getRequiredShotCount(selectedFrame.slots)}
                      retakeIndex={retakeIndex}
                      existingPhotos={photos}
                      studioConfig={cfg.studio}
                      soundEnabled={kioskUi.soundEnabled}
                      onComplete={(captured) => {
                        setPhotos(captured);
                        setRetakeIndex(null);
                        setScreen('review');
                      }}
                    />
                  </Suspense>
                )}
                {screen === 'review' && selectedFrame && (
                  <LobfonReview
                    previewComposite={previewComposite}
                    photos={photos}
                    selectedFilter={selectedFilter}
                    setSelectedFilter={setSelectedFilter}
                    dateStampEnabled={dateStampEnabled}
                    setDateStampEnabled={setDateStampEnabled}
                    retakeEnabled={cfg.studio.retakeEnabled}
                    filtersEnabled={cfg.studio.filtersEnabled}
                    copies={sessionCopies}
                    onRetake={(idx) => {
                      reportUxStep('photo_retake', { slotIndex: idx }, activeOrder?.orderId);
                      setRetakeIndex(idx);
                      setScreen('capture');
                    }}
                    onConfirm={() => void finalizeSession()}
                  />
                )}
                {screen === 'printing' && <LobfonPrinting printStatus={printStatus} copies={sessionCopies} />}
                {screen === 'result' && (
                  <LobfonResult
                    config={cfg}
                    emailConfigured={bootstrap.emailConfigured}
                    finalComposite={finalComposite}
                    finalGif={finalGif}
                    sessionResult={sessionResult}
                    resultError={resultError}
                    guestEmail={guestEmail}
                    setGuestEmail={setGuestEmail}
                    emailSending={emailSending}
                    emailStatus={emailStatus}
                    idleCountdown={idleCountdown}
                    copies={sessionCopies}
                    printStatus={printStatus}
                    onSendEmail={handleSendEmail}
                    onDone={() => void resetToWelcome()}
                  />
                )}
              </LobfonShell>
            )}

            {/* Gen Z SCREEN 1: WELCOME */}
            {!isLobfon && screen === 'welcome' && cfg && (
              <div
                className={`welcome-stage ${showShowcase ? 'with-showcase' : ''}${isBetweenTakes ? ' bt-welcome' : ''}`}
                style={{ cursor: kioskUi.touchAnywhereToStart ? 'pointer' : 'default' }}
                onClick={() => {
                  if (kioskUi.touchAnywhereToStart && !showPromo) {
                    startSessionFromWelcome();
                  }
                }}
              >
                <div className={`welcome-layout pos-${cfg.welcome.startButtonPosition || 'bottom'}`}>
                  <div className="row" style={{ justifyContent: 'center' }}>
                    {cfg.branding.logoUrl ? (
                      <img src={cfg.branding.logoUrl} alt={cfg.branding.brandName} className="kiosk-logo" />
                    ) : (
                      kioskUi.showWelcomeText && (
                        <div className="welcome-brand-chip bt-eyebrow">
                          <span className="welcome-dot" />
                          <span>{isBetweenTakes ? 'BETWEEN TAKES' : cfg.branding.brandName}</span>
                        </div>
                      )
                    )}
                  </div>

                  {kioskUi.showWelcomeText && (
                    <div>
                      <h1 className="welcome-title">
                        {isBetweenTakes
                          ? cfg.welcome.title?.trim() &&
                            cfg.welcome.title.trim().toUpperCase() !== 'SNAP YOUR MOMENT'
                            ? cfg.welcome.title
                            : 'BETWEEN TAKES'
                          : cfg.welcome.title}
                      </h1>
                      {isBetweenTakes ? (
                        <>
                          <p className="bt-cafe-line">
                            {cfg.branding.brandName?.trim() &&
                            cfg.branding.brandName.trim() !== 'Photo Booth Studio'
                              ? cfg.branding.brandName
                              : 'Between Sun & Moon Coffee Roasters'}
                          </p>
                          <div className="bt-city-row">
                            <span className="bt-cobalt-star" aria-hidden="true" />
                            <span>KHON KAEN</span>
                          </div>
                          {cfg.welcome.subtitle && (
                            <p className="welcome-sub" style={{ marginTop: 14 }}>
                              {cfg.welcome.subtitle}
                            </p>
                          )}
                        </>
                      ) : (
                        cfg.welcome.subtitle && <p className="welcome-sub">{cfg.welcome.subtitle}</p>
                      )}
                      {kioskUi.showPriceBadge && startingPriceSatang > 0 && (
                        <div style={{ marginTop: 18 }}>
                          <span className="welcome-price-pill">
                            <Sparkles size={15} />
                            <span>
                              เริ่มต้น <strong>{formatBaht(startingPriceSatang)}</strong> · PromptPay / คูปอง /
                              บัตรคิว
                            </span>
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  <div onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="btn lg welcome-cta-pulse"
                      style={{ background: startBtnBg, color: startBtnFg }}
                      disabled={bootstrap.categories.length === 0 || bootstrap.frames.length === 0}
                      onClick={startSessionFromWelcome}
                    >
                      <Camera size={24} /> {cfg.welcome.startButtonText || 'แตะเพื่อเริ่มถ่ายรูป'}
                    </button>

                    {kioskUi.touchAnywhereToStart &&
                      bootstrap.categories.length > 0 &&
                      bootstrap.frames.length > 0 && (
                        <div className="welcome-tap-hint">TAP ANYWHERE TO START</div>
                      )}

                    {(cfg.security?.snapshotOnSessionEnabled || cfg.security?.snapshotOnAbandonEnabled) && (
                      <div>
                        <span className="pdpa-pill">
                          <Shield size={13} />
                          <span>{cfg.security.noticeText || 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ'}</span>
                        </span>
                      </div>
                    )}

                    {readiness?.hardwareWarnings && readiness.hardwareWarnings.length > 0 && (
                      <div
                        style={{
                          marginTop: 12,
                          padding: '10px 16px',
                          borderRadius: 14,
                          background: 'rgba(245, 158, 11, 0.16)',
                          border: '1px solid rgba(245, 158, 11, 0.45)',
                          fontSize: 13,
                          maxWidth: 500,
                          marginInline: 'auto',
                        }}
                      >
                        แจ้งเตือน: เครื่องพิมพ์อยู่ระหว่างตรวจสอบ ({readiness.hardwareWarnings[0].message}) —
                        ยังถ่ายรูปและรับไฟล์ดิจิทัลผ่าน QR ได้ตามปกติ
                      </div>
                    )}

                    {(bootstrap.categories.length === 0 || bootstrap.frames.length === 0) && (
                      <div className="err-text">ยังไม่ได้ตั้งค่าหมวดหมู่หรือกรอบรูปใน Admin Dashboard</div>
                    )}
                  </div>
                </div>

                {/* Animated Floating Strip Showcase */}
                {showShowcase && (
                  <div className="welcome-showcase" aria-hidden="true">
                    {showcaseFrames.map((f, sIdx) => {
                      const scale = Math.min(148 / f.canvasWidth, 250 / f.canvasHeight);
                      const rw = Math.round(f.canvasWidth * scale);
                      const rh = Math.round(f.canvasHeight * scale);
                      const slotPalette = ['#fbcfe8', '#fde68a', '#bae6fd', '#c7d2fe', '#bbf7d0', '#fed7aa'];
                      return (
                        <div key={f.id} className={`showcase-strip ${sIdx === 0 ? 'strip-a' : 'strip-b'}`}>
                          <div
                            style={{
                              position: 'relative',
                              width: rw,
                              height: rh,
                              background: '#f4f4f5',
                              borderRadius: 6,
                              overflow: 'hidden',
                            }}
                          >
                            {f.slots.map((slot, idx) => (
                              <div
                                key={idx}
                                style={{
                                  position: 'absolute',
                                  left: slot.x * scale,
                                  top: slot.y * scale,
                                  width: slot.width * scale,
                                  height: slot.height * scale,
                                  transform: slot.rotation ? `rotate(${slot.rotation}deg)` : undefined,
                                  background: slotPalette[idx % slotPalette.length],
                                  borderRadius: 2,
                                }}
                              />
                            ))}
                            {f.overlayUrl && (
                              <img
                                src={f.overlayUrl}
                                alt=""
                                style={{
                                  position: 'absolute',
                                  inset: 0,
                                  width: '100%',
                                  height: '100%',
                                  objectFit: 'fill',
                                }}
                              />
                            )}
                          </div>
                          <span className="showcase-strip-caption">{f.name}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* PROMO POPUP BANNER */}
            {screen === 'welcome' && showPromo && cfg?.promoPopup.enabled && (
              <div className="modal-mask" onClick={() => setShowPromo(false)}>
                <div className="modal-card" onClick={(e) => e.stopPropagation()}>
                  {cfg.promoPopup.imageUrl && (
                    <img
                      src={cfg.promoPopup.imageUrl}
                      alt={cfg.promoPopup.title}
                      style={{
                        width: '100%',
                        maxHeight: 260,
                        objectFit: 'cover',
                        borderRadius: 16,
                        marginBottom: 16,
                      }}
                    />
                  )}
                  <h2 style={{ margin: '0 0 8px', fontSize: 28, fontFamily: 'var(--kb-font-display)' }}>
                    {cfg.promoPopup.title}
                  </h2>
                  <p style={{ color: 'var(--kb-muted)', fontSize: 17, margin: '0 0 22px' }}>
                    {cfg.promoPopup.body}
                  </p>
                  <button type="button" className="btn lg" onClick={() => setShowPromo(false)}>
                    {cfg.promoPopup.ctaText || 'รับทราบ'}
                  </button>
                </div>
              </div>
            )}

            {/* Gen Z SCREEN 2: OPTIONAL TUTORIAL */}
            {!isLobfon && screen === 'tutorial' && cfg && (
              <div className="tutorial-layout">
                <div className="panel tutorial-intro-card">
                  <div>
                    <div className="kiosk-eyebrow">HOW IT WORKS</div>
                    <h2
                      style={{
                        fontSize: 'clamp(30px, 3.6vw, 44px)',
                        margin: '8px 0 12px',
                        lineHeight: 1.12,
                        fontFamily: 'var(--kb-font-display)',
                      }}
                    >
                      วิธีใช้งานง่ายๆ ใน {cfg.tutorial.steps.length} ขั้นตอน
                    </h2>
                    <p style={{ margin: 0, color: 'var(--kb-muted)', fontSize: 17, lineHeight: 1.55 }}>
                      เลือกกรอบที่ชอบ ชำระเงินผ่าน PromptPay / คูปอง / บัตรคิว แล้วเริ่มถ่ายรูปพร้อมรับไฟล์ทันที
                    </p>
                  </div>
                  <div style={{ marginTop: 'auto' }}>
                    <button
                      type="button"
                      className="btn lg"
                      style={{ width: '100%' }}
                      onClick={() => {
                        playTapSound(kioskUi.soundEnabled);
                        setScreen('select-frame');
                      }}
                    >
                      เข้าใจแล้ว เลือกกรอบรูปเลย →
                    </button>
                  </div>
                </div>

                <div className="panel tutorial-steps-card">
                  <div className="steps-grid">
                    {cfg.tutorial.steps.map((st, idx) => (
                      <div key={idx} className="step-card">
                        <div className="step-num">{idx + 1}</div>
                        <div>
                          <h3 style={{ margin: '0 0 4px', fontSize: 19 }}>{st.title}</h3>
                          <p style={{ margin: 0, color: 'var(--kb-muted)', fontSize: 15, lineHeight: 1.45 }}>
                            {st.description}
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {!isLobfon && screen === 'select-frame' && (
              <Suspense fallback={<div className="panel">กำลังโหลดหน้าเลือกกรอบ…</div>}>
                <SelectFrameScreen
                  categories={bootstrap.categories}
                  categoryFrames={categoryFrames}
                  selectedCategory={selectedCategory}
                  selectedFrame={selectedFrame}
                  setSelectedCategoryId={setSelectedCategoryId}
                  setSelectedFrameId={setSelectedFrameId}
                  extraPrints={extraPrints}
                  setExtraPrints={setExtraPrints}
                  estimatedTotalSatang={estimatedTotalSatang}
                  soundEnabled={kioskUi.soundEnabled}
                  setAppliedVoucher={setAppliedVoucher}
                  onProceedToPayment={() => {
                    setScreen('payment');
                    setPayTab('promptpay');
                    void createPromptPayOrder();
                  }}
                />
              </Suspense>
            )}

            {!isLobfon && screen === 'payment' && selectedFrame && selectedCategory && (
              <Suspense fallback={<div className="panel">กำลังโหลดหน้าชำระเงิน…</div>}>
                <PaymentScreen
                  selectedFrame={selectedFrame}
                  selectedCategory={selectedCategory}
                  config={cfg}
                  payTab={payTab}
                  setPayTab={setPayTab}
                  payError={payError}
                  payBusy={payBusy}
                  activeOrder={activeOrder}
                  fallbackQrDataUrl={fallbackQrDataUrl}
                  qrSecondsLeft={qrSecondsLeft}
                  payChecking={payChecking}
                  payCheckNote={payCheckNote}
                  setPayChecking={setPayChecking}
                  setPayCheckNote={setPayCheckNote}
                  voucherInput={voucherInput}
                  setVoucherInput={setVoucherInput}
                  ticketInput={ticketInput}
                  setTicketInput={setTicketInput}
                  appliedVoucher={appliedVoucher}
                  extraPrints={extraPrints}
                  estimatedTotalSatang={estimatedTotalSatang}
                  createPromptPayOrder={createPromptPayOrder}
                  checkOrderStatusOnce={checkOrderStatusOnce}
                  onApplyVoucher={handleApplyVoucher}
                  redeemTicketCode={redeemTicketCode}
                  stopPolling={stopPolling}
                  setActiveOrder={setActiveOrder}
                  setPayError={setPayError}
                  onCancelToSelectFrame={() => setScreen('select-frame')}
                />
              </Suspense>
            )}

            {!isLobfon && screen === 'capture' && selectedFrame && cfg && (
              <Suspense fallback={<div className="panel">กำลังโหลดสตูดิโอถ่ายรูป…</div>}>
                <CaptureStudio
                  totalShots={getRequiredShotCount(selectedFrame.slots)}
                  retakeIndex={retakeIndex}
                  existingPhotos={photos}
                  studioConfig={cfg.studio}
                  soundEnabled={kioskUi.soundEnabled}
                  onComplete={(captured) => {
                    setPhotos(captured);
                    setRetakeIndex(null);
                    setScreen('review');
                  }}
                />
              </Suspense>
            )}

            {!isLobfon && screen === 'review' && selectedFrame && cfg && (
              <div className="review-layout">
                <div className="panel review-preview-card" style={{ display: 'grid', placeItems: 'center' }}>
                  {previewComposite ? (
                    <img src={previewComposite} alt="Preview" className="review-preview-img" />
                  ) : (
                    <div>กำลังสร้างตัวอย่างรูป...</div>
                  )}
                </div>

                <div
                  className="panel review-controls-card"
                  style={{ display: 'flex', flexDirection: 'column', gap: 16 }}
                >
                  {cfg.studio.retakeEnabled && (
                    <div>
                      <div className="kiosk-eyebrow">TAP ANY PHOTO TO RETAKE</div>
                      <h3 style={{ margin: '4px 0 10px', fontSize: 19 }}>
                        แตะรูปที่ต้องการถ่ายซ่อม (Retake เฉพาะช็อตได้)
                      </h3>
                      <div className="shot-grid">
                        {photos.map((src, idx) => (
                          <div
                            key={idx}
                            className="shot-tile"
                            onClick={() => {
                              playTapSound(kioskUi.soundEnabled);
                              reportUxStep('photo_retake', { slotIndex: idx }, activeOrder?.orderId);
                              setRetakeIndex(idx);
                              setScreen('capture');
                            }}
                          >
                            <img
                              src={src}
                              alt={`Shot ${idx + 1}`}
                              style={{ filter: getFilterCss(selectedFilter) }}
                            />
                            <span className="retake-tag">ถ่ายซ่อม #{idx + 1}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {cfg.studio.filtersEnabled && (
                    <div>
                      <h3 style={{ margin: '0 0 10px', fontSize: 18 }}>
                        <Sparkles size={17} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                        เลือกโทนฟิลเตอร์
                      </h3>
                      <div className="filter-strip">
                        {FILTER_PRESETS.map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            className={`filter-btn ${selectedFilter === f.id ? 'active' : ''}`}
                            onClick={() => {
                              playTapSound(kioskUi.soundEnabled);
                              setSelectedFilter(f.id);
                            }}
                          >
                            <span className="filter-swatch" style={{ background: f.swatch }} />
                            <span>{f.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="between" style={{ paddingTop: 2 }}>
                    <button
                      type="button"
                      className={`filter-btn ${dateStampEnabled ? 'active' : ''}`}
                      onClick={() => {
                        playTapSound(kioskUi.soundEnabled);
                        setDateStampEnabled((v) => !v);
                      }}
                    >
                      <Calendar size={16} />
                      <span>
                        ประทับวันที่กล้องฟิล์ม ({formatFilmDateStamp()}) : {dateStampEnabled ? 'เปิด' : 'ปิด'}
                      </span>
                    </button>
                  </div>

                  <div style={{ marginTop: 'auto' }}>
                    <button
                      type="button"
                      className="btn lg"
                      style={{ width: '100%' }}
                      onClick={() => {
                        playTapSound(kioskUi.soundEnabled);
                        finalizeSession();
                      }}
                    >
                      <CheckCircle2 size={24} /> ยืนยัน ปริ้นและรับไฟล์ดิจิทัล
                    </button>
                  </div>
                </div>
              </div>
            )}

            {!isLobfon && screen === 'result' && cfg && (
              <div className="review-layout result-layout">
                <div
                  className="panel result-preview-card"
                  style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}
                >
                  {finalComposite && (
                    <img src={finalComposite} alt="Final Photo" className="strip-reveal result-preview-img" />
                  )}
                  <div className="welcome-price-pill">
                    <Printer size={17} />
                    <span>
                      {printStatus === 'printing' && 'กำลังสั่งพิมพ์รูปอัตโนมัติ...'}
                      {printStatus === 'printed' &&
                        `สั่งพิมพ์เรียบร้อย (${1 + (activeOrder?.pricing.extraPrints ?? extraPrints)} ใบ)`}
                      {printStatus === 'skipped' && 'โหมดไฟล์ดิจิทัล (ไม่ได้สั่งพิมพ์)'}
                      {printStatus === 'failed' && 'สั่งพิมพ์ไม่สำเร็จ — กรุณาแจ้งเจ้าหน้าที่ (ดาวน์โหลดผ่าน QR ได้ปกติ)'}
                    </span>
                  </div>
                </div>

                <div
                  className="panel"
                  style={{ display: 'flex', flexDirection: 'column', gap: 16, justifyContent: 'center' }}
                >
                  <div style={{ textAlign: 'center' }}>
                    <div className="kiosk-eyebrow">SCAN & SAVE</div>
                    <h2 style={{ margin: '4px 0 0', fontSize: 28, fontFamily: 'var(--kb-font-display)' }}>
                      สแกน QR รับรูปและ GIF ทันที
                    </h2>
                  </div>
                  {resultError && (
                    <div className="err-text" style={{ textAlign: 'center' }}>
                      {resultError}
                    </div>
                  )}

                  {sessionResult?.qrDataUrl ? (
                    <div className="qr-box">
                      <img src={sessionResult.qrDataUrl} alt="Download QR" />
                      <div style={{ fontSize: 13, color: '#475569', marginTop: 8 }}>
                        สแกนด้วยกล้องมือถือเพื่อบันทึกรูปกรอบ รูปเดี่ยว {finalGif ? 'และ GIF' : ''}
                      </div>
                    </div>
                  ) : sessionResult?.queued ? (
                    <div className="err-text" style={{ textAlign: 'center' }}>
                      อินเทอร์เน็ตขัดข้องชั่วคราว บันทึกรูปไว้ในคิวอัปโหลดแล้ว
                    </div>
                  ) : (
                    <div style={{ textAlign: 'center', fontSize: 18 }}>
                      กำลังอัปโหลดไฟล์และสร้าง QR ดาวน์โหลด...
                    </div>
                  )}

                  {cfg.download.emailEnabled && bootstrap.emailConfigured && sessionResult?.sessionId && (
                    <form onSubmit={handleSendEmail} style={{ display: 'grid', gap: 10 }}>
                      <label style={{ fontSize: 15, fontWeight: 700 }}>
                        <Mail size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                        หรือส่งลิงก์เข้าอีเมลของคุณ
                      </label>
                      <div className="row">
                        <input
                          type="email"
                          className="input-lg"
                          style={{ flex: 1 }}
                          value={guestEmail}
                          onChange={(e) => setGuestEmail(e.target.value)}
                          placeholder="your@email.com"
                          required
                        />
                        <button type="submit" className="btn" disabled={emailSending}>
                          {emailSending ? 'กำลังส่ง...' : 'ส่งเมล'}
                        </button>
                      </div>
                      {emailStatus && (
                        <div style={{ fontSize: 14, color: 'var(--kb-muted)' }}>{emailStatus}</div>
                      )}
                    </form>
                  )}

                  <button type="button" className="btn lg secondary" onClick={resetToWelcome}>
                    เสร็จสิ้น / กลับหน้าหลัก {idleCountdown > 0 ? `(${idleCountdown}s)` : ''}
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
