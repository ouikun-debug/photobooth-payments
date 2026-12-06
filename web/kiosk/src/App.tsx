import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  ArrowLeft,
  Camera,
  CheckCircle2,
  Mail,
  Minus,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Settings,
  Shield,
  Sparkles,
  Tag,
  Ticket,
  WifiOff,
} from 'lucide-react';
import { bridgeApi } from './api';
import { formatBaht, getRequiredShotCount, hasSharedPhotoSlots } from '../../shared/format';
import type {
  BridgeReadiness,
  CreateOrderResponse,
  FrameCategory,
  FrameItem,
  KioskBootstrap,
  OrderStatusResponse,
  PricingBreakdown,
  SessionUploadResponse,
} from '../../shared/types';
import { CaptureStudio } from './components/CaptureStudio';
import { TicketQrScanner } from './components/TicketQrScanner';
import { LocalSetupModal } from './components/LocalSetupModal';
import { FILTER_PRESETS, getFilterCss } from './utils/filters';
import { createAnimatedGifDataUrl, renderCompositeDataUrl } from './utils/composer';
import { captureSecuritySnapshot } from './utils/securitySnapshot';
import { reportKioskEvent, reportUxStep } from './utils/telemetry';

type Screen = 'welcome' | 'tutorial' | 'select-frame' | 'payment' | 'capture' | 'review' | 'result';

type PayTab = 'promptpay' | 'voucher' | 'ticket';

export default function App() {
  const [bootstrap, setBootstrap] = useState<KioskBootstrap | null>(null);
  const [readiness, setReadiness] = useState<BridgeReadiness | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  const [screen, setScreen] = useState<Screen>('welcome');
  const [showPromo, setShowPromo] = useState(false);
  const [showLocalSetup, setShowLocalSetup] = useState(
    () => typeof window !== 'undefined' && window.location.pathname === '/setup',
  );
  const secretTapRef = useRef<{ count: number; lastAt: number }>({ count: 0, lastAt: 0 });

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
  const [payError, setPayError] = useState<string | null>(null);
  const [qrSecondsLeft, setQrSecondsLeft] = useState<number>(0);

  // Capture & Review state
  const [photos, setPhotos] = useState<string[]>([]);
  const [retakeIndex, setRetakeIndex] = useState<number | null>(null);
  const [selectedFilter, setSelectedFilter] = useState<string>('normal');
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

  const pollTimerRef = useRef<number | null>(null);
  const initialPromoCheckedRef = useRef<boolean>(false);

  const loadBootstrap = useCallback(async () => {
    try {
      const data = await bridgeApi<KioskBootstrap>('/api/bootstrap');
      setBootstrap(data);
      setBootError(null);
      if (data.categories.length > 0) {
        setSelectedCategoryId((prev) => prev || data.categories[0].id);
      }
      if (!initialPromoCheckedRef.current) {
        initialPromoCheckedRef.current = true;
        if (data.config.promoPopup.enabled) {
          setShowPromo(true);
        }
      }
    } catch (err) {
      setBootError(err instanceof Error ? err.message : 'ไม่สามารถโหลดการตั้งค่าบูธได้');
    }
  }, []);

  const checkReadiness = useCallback(async () => {
    try {
      const r = await bridgeApi<BridgeReadiness>('/api/readiness');
      setReadiness(r);
      if (r.setupRequired) {
        setShowLocalSetup(true);
      }
    } catch {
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

  useEffect(() => {
    loadBootstrap();
    checkReadiness();
    const readyTimer = setInterval(checkReadiness, 10_000);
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
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const resetToWelcome = useCallback(async () => {
    stopPolling();
    if (activeOrder && activeOrder.paymentStatus === 'pending') {
      reportUxStep('payment_canceled', {}, activeOrder.orderId);
      if (bootstrap?.config.security?.snapshotOnAbandonEnabled) {
        void captureSecuritySnapshot('payment_abandoned', {
          orderId: activeOrder.orderId,
          frameId: selectedFrame?.id || null,
          note: 'canceled_at_payment',
        });
      }
      await bridgeApi(`/api/orders/${encodeURIComponent(activeOrder.orderId)}`, { method: 'DELETE' }).catch(
        () => {},
      );
    }
    setActiveOrder(null);
    setFallbackQrDataUrl('');
    setAppliedVoucher(null);
    setVoucherInput('');
    setTicketInput('');
    setPayError(null);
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
    if (bootstrap?.config.promoPopup.enabled) {
      setShowPromo(true);
    }
  }, [activeOrder, bootstrap, selectedFrame, stopPolling]);

  // Enter Capture Studio safely once order is paid
  const startCaptureForOrder = useCallback(
    async (orderId: string) => {
      stopPolling();
      reportUxStep('payment_paid', {}, orderId);
      reportUxStep('capture_started', {}, orderId);
      await bridgeApi(`/api/orders/${encodeURIComponent(orderId)}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'capturing' }),
      }).catch(() => {});
      setPhotos([]);
      setRetakeIndex(null);
      setScreen('capture');
    },
    [stopPolling],
  );

  // Poll pending PromptPay order continuously until terminal state
  const startOrderPolling = useCallback(
    (orderId: string) => {
      stopPolling();
      pollTimerRef.current = window.setInterval(async () => {
        try {
          const st = await bridgeApi<OrderStatusResponse>(`/api/orders/${encodeURIComponent(orderId)}`);
          if (st.payment_status === 'paid') {
            stopPolling();
            await startCaptureForOrder(orderId);
          } else if (['failed', 'expired', 'refunded'].includes(st.payment_status)) {
            stopPolling();
            reportUxStep(
              st.payment_status === 'expired' ? 'payment_expired' : 'payment_canceled',
              {},
              orderId,
            );
            setActiveOrder(null);
            setPayError(
              st.payment_status === 'expired'
                ? 'QR หมดเวลาชำระเงิน กรุณาสร้าง QR ใหม่'
                : 'การชำระเงินไม่สำเร็จ กรุณาลองใหม่',
            );
          }
        } catch {
          // Keep polling on transient network blip
        }
      }, 1500);
    },
    [startCaptureForOrder, stopPolling],
  );

  // Create PromptPay QR order
  const createPromptPayOrder = useCallback(
    async (voucherCodeOverride?: string) => {
      if (!selectedFrame) return;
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
            voucherCode: voucherCodeOverride ?? appliedVoucher?.code ?? undefined,
          }),
        });
        setActiveOrder(order);

        if (order.paymentStatus === 'paid') {
          await startCaptureForOrder(order.orderId);
          return;
        }

        if (order.qr && !order.qr.imageUrlPng && !order.qr.imageUrlSvg && order.qr.data) {
          const dataUrl = await QRCode.toDataURL(order.qr.data, { width: 320, margin: 1 });
          setFallbackQrDataUrl(dataUrl);
        } else {
          setFallbackQrDataUrl('');
        }

        if (order.expiresAt) {
          setQrSecondsLeft(
            Math.max(10, Math.floor((new Date(order.expiresAt).getTime() - Date.now()) / 1000)),
          );
        }
        startOrderPolling(order.orderId);
      } catch (err) {
        setPayError(err instanceof Error ? err.message : 'สร้างรายการชำระเงินไม่สำเร็จ');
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

  // Countdown timer for PromptPay QR
  useEffect(() => {
    if (screen !== 'payment' || !activeOrder || activeOrder.paymentStatus !== 'pending' || qrSecondsLeft <= 0)
      return;
    const t = setInterval(() => {
      setQrSecondsLeft((s) => {
        if (s <= 1) {
          clearInterval(t);
          reportUxStep('payment_expired', {}, activeOrder.orderId);
          if (bootstrap?.config.security?.snapshotOnAbandonEnabled) {
            void captureSecuritySnapshot('payment_abandoned', {
              orderId: activeOrder.orderId,
              frameId: selectedFrame?.id || null,
              note: 'qr_expired',
            });
          }
          bridgeApi(`/api/orders/${encodeURIComponent(activeOrder.orderId)}`, { method: 'DELETE' }).catch(
            () => {},
          );
          setActiveOrder(null);
          setPayError('QR หมดเวลาชำระเงิน กรุณากดสร้าง QR ใหม่');
          return 0;
        }
        return s - 1;
      });
    }, 1000);
    return () => clearInterval(t);
  }, [activeOrder, bootstrap, qrSecondsLeft, screen, selectedFrame]);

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

  // Live framed preview in Review screen whenever photos or filter change
  useEffect(() => {
    if (screen !== 'review' || !selectedFrame || photos.length === 0) return;
    let cancelled = false;
    renderCompositeDataUrl({
      frame: selectedFrame,
      photos,
      filterCss: getFilterCss(selectedFilter),
    })
      .then((url) => {
        if (!cancelled) setPreviewComposite(url);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [photos, screen, selectedFilter, selectedFrame]);

  // Finalize: render composite + GIF, auto silent print, upload media
  async function finalizeSession() {
    if (!selectedFrame || !activeOrder || !bootstrap) return;
    reportUxStep('review_confirmed', { filter: selectedFilter }, activeOrder.orderId);
    setScreen('result');
    setResultError(null);
    setSessionResult(null);
    setPrintStatus('idle');

    try {
      const filterCss = getFilterCss(selectedFilter);
      const compositeDataUrl = await renderCompositeDataUrl({
        frame: selectedFrame,
        photos,
        filterCss,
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
    }
  }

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
  const rootStyle = cfg
    ? ({
        '--kb-bg': cfg.branding.backgroundColor,
        '--kb-primary': cfg.branding.primaryColor,
        '--kb-secondary': cfg.branding.secondaryColor,
        '--kb-text': cfg.branding.textColor,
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

  const isOffline = readiness && !readiness.ready && screen === 'welcome' && !showLocalSetup;

  return (
    <div className="kiosk-root" style={rootStyle}>
      {/* Hidden 5-tap hotspot on top-left corner for Technician / Owner Local Setup Menu */}
      {screen === 'welcome' && (
        <div
          onClick={handleSecretCornerTap}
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

      {cfg?.branding.backgroundUrl && <div className="kiosk-overlay-dim" />}

      {isOffline && (
        <div className="maintenance-overlay">
          <div style={{ maxWidth: 480 }}>
            <WifiOff size={64} style={{ marginBottom: 16 }} />
            <h1>เครื่องบูธไม่พร้อมรับชำระเงินชั่วคราว</h1>
            <p style={{ opacity: 0.85, fontSize: 18 }}>{readiness.reason || 'กรุณาติดต่อเจ้าหน้าที่'}</p>
            <div style={{ display: 'flex', gap: 12, justifyContent: 'center', marginTop: 16 }}>
              <button type="button" className="btn secondary" onClick={checkReadiness}>
                <RefreshCw size={18} /> ตรวจสอบอีกครั้ง
              </button>
              <button type="button" className="btn" onClick={() => setShowLocalSetup(true)}>
                <Settings size={18} /> ตั้งค่าเครื่องตู้
              </button>
            </div>
          </div>
        </div>
      )}

      <LocalSetupModal
        open={showLocalSetup}
        onClose={() => setShowLocalSetup(false)}
        onSaved={() => {
          checkReadiness();
          loadBootstrap();
        }}
      />

      <div className="kiosk-screen">
        {!bootstrap ? (
          <div style={{ margin: 'auto', textAlign: 'center' }}>
            <h2>กำลังเชื่อมต่อ Photo Booth Studio...</h2>
            {bootError && <div className="err-text">{bootError}</div>}
          </div>
        ) : (
          <>
            {/* Top header (shown on all screens except Welcome) */}
            {screen !== 'welcome' && (
              <header className="kiosk-header">
                <div className="row">
                  {cfg?.branding.logoUrl ? (
                    <img src={cfg.branding.logoUrl} alt={cfg.branding.brandName} className="kiosk-logo" />
                  ) : (
                    <strong style={{ fontSize: 22 }}>{cfg?.branding.brandName}</strong>
                  )}
                </div>
                {screen !== 'capture' && screen !== 'result' && (
                  <button type="button" className="btn secondary" onClick={resetToWelcome}>
                    <ArrowLeft size={18} /> กลับหน้าหลัก
                  </button>
                )}
              </header>
            )}

            {/* SCREEN 1: WELCOME */}
            {screen === 'welcome' && cfg && (
              <div className={`welcome-layout pos-${cfg.welcome.startButtonPosition || 'bottom'}`}>
                <div>
                  {cfg.branding.logoUrl && (
                    <img src={cfg.branding.logoUrl} alt={cfg.branding.brandName} className="kiosk-logo" />
                  )}
                </div>
                <div>
                  <h1 className="welcome-title">{cfg.welcome.title}</h1>
                  <p className="welcome-sub">{cfg.welcome.subtitle}</p>
                </div>
                <div>
                  <button
                    type="button"
                    className="btn lg"
                    style={{ background: cfg.welcome.startButtonColor || cfg.branding.primaryColor }}
                    disabled={bootstrap.categories.length === 0 || bootstrap.frames.length === 0}
                    onClick={() => {
                      reportUxStep('session_start');
                      if (cfg.security?.snapshotOnSessionEnabled) {
                        void captureSecuritySnapshot('session_start', { note: 'welcome_start' });
                      }
                      setScreen(
                        cfg.tutorial.enabled && cfg.tutorial.steps.length > 0 ? 'tutorial' : 'select-frame',
                      );
                    }}
                  >
                    <Camera size={26} /> {cfg.welcome.startButtonText || 'เริ่มถ่ายรูป'}
                  </button>
                  {(cfg.security?.snapshotOnSessionEnabled || cfg.security?.snapshotOnAbandonEnabled) && (
                    <div
                      style={{
                        marginTop: 12,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        padding: '6px 12px',
                        borderRadius: 999,
                        background: 'rgba(15, 23, 42, 0.55)',
                        border: '1px solid rgba(255, 255, 255, 0.16)',
                        color: 'rgba(255, 255, 255, 0.78)',
                        fontSize: 12,
                      }}
                    >
                      <Shield size={13} />
                      <span>{cfg.security.noticeText || 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ'}</span>
                    </div>
                  )}
                  {readiness?.hardwareWarnings && readiness.hardwareWarnings.length > 0 && (
                    <div
                      style={{
                        marginTop: 14,
                        padding: '10px 16px',
                        borderRadius: 12,
                        background: 'rgba(245, 158, 11, 0.16)',
                        border: '1px solid rgba(245, 158, 11, 0.45)',
                        color: '#fde68a',
                        fontSize: 14,
                        maxWidth: 520,
                        marginInline: 'auto',
                      }}
                    >
                      แจ้งเตือน: เครื่องพิมพ์อยู่ระหว่างตรวจสอบ ({readiness.hardwareWarnings[0].message}) —
                      ยังสามารถถ่ายรูปและรับไฟล์ดิจิทัลผ่าน QR ได้ตามปกติ
                    </div>
                  )}
                  {(bootstrap.categories.length === 0 || bootstrap.frames.length === 0) && (
                    <div className="err-text">ยังไม่ได้ตั้งค่าหมวดหมู่หรือกรอบรูปใน Admin Dashboard</div>
                  )}
                </div>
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
                        borderRadius: 14,
                        marginBottom: 16,
                      }}
                    />
                  )}
                  <h2 style={{ margin: '0 0 8px', fontSize: 28 }}>{cfg.promoPopup.title}</h2>
                  <p style={{ opacity: 0.85, fontSize: 18, margin: '0 0 22px' }}>{cfg.promoPopup.body}</p>
                  <button type="button" className="btn lg" onClick={() => setShowPromo(false)}>
                    {cfg.promoPopup.ctaText || 'รับทราบ'}
                  </button>
                </div>
              </div>
            )}

            {/* SCREEN 2: OPTIONAL TUTORIAL */}
            {screen === 'tutorial' && cfg && (
              <div className="panel" style={{ margin: 'auto', maxWidth: 960, width: '100%' }}>
                <h2 style={{ textAlign: 'center', fontSize: 32, margin: '0 0 8px' }}>วิธีใช้งาน Photo Booth</h2>
                <div className="steps-grid">
                  {cfg.tutorial.steps.map((st, idx) => (
                    <div key={idx} className="step-card">
                      <div className="step-num">{idx + 1}</div>
                      <h3 style={{ margin: '0 0 8px', fontSize: 20 }}>{st.title}</h3>
                      <p style={{ margin: 0, opacity: 0.84, fontSize: 16 }}>{st.description}</p>
                    </div>
                  ))}
                </div>
                <div style={{ textAlign: 'center' }}>
                  <button type="button" className="btn lg" onClick={() => setScreen('select-frame')}>
                    เข้าใจแล้ว เลือกกรอบรูปเลย
                  </button>
                </div>
              </div>
            )}

            {/* SCREEN 3: FRAME & EXTRA PRINT SELECTION */}
            {screen === 'select-frame' && (
              <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, gap: 14 }}>
                <div className="cat-bar">
                  {bootstrap.categories.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      className={`cat-pill ${cat.id === selectedCategory?.id ? 'active' : ''}`}
                      onClick={() => {
                        setSelectedCategoryId(cat.id);
                        setSelectedFrameId('');
                        setExtraPrints(0);
                        setAppliedVoucher(null);
                      }}
                    >
                      {cat.name} · {formatBaht(cat.priceSatang)}
                    </button>
                  ))}
                </div>

                <div className="frames-grid">
                  {categoryFrames.map((f) => {
                    const scale = Math.min(110 / f.canvasWidth, 165 / f.canvasHeight);
                    const renderW = Math.round(f.canvasWidth * scale);
                    const renderH = Math.round(f.canvasHeight * scale);
                    return (
                      <button
                        key={f.id}
                        type="button"
                        className={`frame-card ${f.id === selectedFrame?.id ? 'selected' : ''}`}
                        onClick={() => setSelectedFrameId(f.id)}
                      >
                        <div className="frame-thumb">
                          <div style={{ position: 'relative', width: renderW, height: renderH }}>
                            {f.slots.map((s, idx) => (
                              <div
                                key={idx}
                                style={{
                                  position: 'absolute',
                                  left: s.x * scale,
                                  top: s.y * scale,
                                  width: s.width * scale,
                                  height: s.height * scale,
                                  transform: s.rotation ? `rotate(${s.rotation}deg)` : undefined,
                                  background: 'rgba(255,255,255,0.22)',
                                  border: '1px solid rgba(255,255,255,0.45)',
                                }}
                              />
                            ))}
                            {f.overlayUrl && (
                              <img
                                src={f.overlayUrl}
                                alt={f.name}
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
                        </div>
                        <strong>{f.name}</strong>
                        <span style={{ opacity: 0.78, fontSize: 13 }}>
                          {hasSharedPhotoSlots(f.slots)
                            ? `${getRequiredShotCount(f.slots)} รูป (${f.slots.length} ช่อง)`
                            : `${getRequiredShotCount(f.slots)} รูป`}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="panel between">
                  <div className="row" style={{ gap: 20 }}>
                    <div>
                      <div style={{ opacity: 0.75, fontSize: 13 }}>ยอดรวม</div>
                      <strong style={{ fontSize: 30 }}>{formatBaht(estimatedTotalSatang)}</strong>
                    </div>
                    {selectedCategory?.extraPrintEnabled && (
                      <div className="row">
                        <span style={{ fontSize: 16 }}>
                          จำนวนใบปริ้น (+{formatBaht(selectedCategory.extraPrintPriceSatang)}/ใบ):
                        </span>
                        <button
                          type="button"
                          className="btn secondary"
                          style={{ minWidth: 48, padding: '8px 12px' }}
                          disabled={extraPrints <= 0}
                          onClick={() => setExtraPrints((n) => Math.max(0, n - 1))}
                        >
                          <Minus size={18} />
                        </button>
                        <strong style={{ fontSize: 22, minWidth: 36, textAlign: 'center' }}>
                          {1 + extraPrints}
                        </strong>
                        <button
                          type="button"
                          className="btn secondary"
                          style={{ minWidth: 48, padding: '8px 12px' }}
                          disabled={extraPrints >= selectedCategory.maxExtraPrints}
                          onClick={() =>
                            setExtraPrints((n) => Math.min(selectedCategory.maxExtraPrints, n + 1))
                          }
                        >
                          <Plus size={18} />
                        </button>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className="btn lg"
                    disabled={!selectedFrame}
                    onClick={() => {
                      reportUxStep('frame_selected', { frameId: selectedFrame?.id || '', extraPrints });
                      reportUxStep('payment_opened', { frameId: selectedFrame?.id || '', extraPrints });
                      setScreen('payment');
                      setPayTab('promptpay');
                      createPromptPayOrder();
                    }}
                  >
                    ดำเนินการชำระเงิน
                  </button>
                </div>
              </div>
            )}

            {/* SCREEN 4: 3-WAY PAYWALL */}
            {screen === 'payment' && selectedFrame && selectedCategory && (
              <div className="pay-layout">
                <div className="panel">
                  <div className="cat-bar">
                    <button
                      type="button"
                      className={`cat-pill ${payTab === 'promptpay' ? 'active' : ''}`}
                      onClick={() => {
                        setPayTab('promptpay');
                        if (!activeOrder) createPromptPayOrder();
                      }}
                    >
                      <QrCode size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                      สแกน PromptPay QR
                    </button>
                    <button
                      type="button"
                      className={`cat-pill ${payTab === 'voucher' ? 'active' : ''}`}
                      onClick={() => setPayTab('voucher')}
                    >
                      <Tag size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                      ใช้โค้ดส่วนลด
                    </button>
                    <button
                      type="button"
                      className={`cat-pill ${payTab === 'ticket' ? 'active' : ''}`}
                      onClick={() => setPayTab('ticket')}
                    >
                      <Ticket size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                      สแกนบัตรแคชเชียร์
                    </button>
                  </div>

                  {payError && (
                    <div className="err-text" style={{ marginBottom: 12 }}>
                      {payError}
                    </div>
                  )}

                  {payTab === 'promptpay' && (
                    <div style={{ textAlign: 'center' }}>
                      {payBusy && !activeOrder ? (
                        <p style={{ fontSize: 20 }}>กำลังสร้าง PromptPay QR...</p>
                      ) : activeOrder?.qr ? (
                        <div className="qr-box">
                          <div style={{ fontWeight: 700, fontSize: 18, marginBottom: 8 }}>
                            สแกนด้วยแอปธนาคาร (PromptPay)
                          </div>
                          <img
                            src={
                              activeOrder.qr.imageUrlPng || activeOrder.qr.imageUrlSvg || fallbackQrDataUrl
                            }
                            alt="PromptPay QR"
                          />
                          <div style={{ fontSize: 26, fontWeight: 800, marginTop: 10 }}>
                            {formatBaht(activeOrder.pricing.finalAmount)}
                          </div>
                          <div style={{ fontSize: 13, color: '#475569', marginTop: 4 }}>
                            เหลือเวลา {Math.floor(qrSecondsLeft / 60)}:
                            {String(qrSecondsLeft % 60).padStart(2, '0')} นาที · ระบบจะเริ่มถ่ายอัตโนมัติหลังชำระ
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn"
                          onClick={() => createPromptPayOrder()}
                          disabled={payBusy}
                        >
                          สร้าง PromptPay QR ใหม่
                        </button>
                      )}
                    </div>
                  )}

                  {payTab === 'voucher' && (
                    <form onSubmit={handleApplyVoucher} style={{ display: 'grid', gap: 14 }}>
                      <label style={{ fontSize: 18 }}>กรอกโค้ดส่วนลด / คูปองฟรี 100%</label>
                      <input
                        className="input-lg"
                        value={voucherInput}
                        onChange={(e) => setVoucherInput(e.target.value.toUpperCase())}
                        placeholder="เช่น FREEVIP หรือ SAVE20"
                      />
                      <button type="submit" className="btn lg" disabled={payBusy || !voucherInput.trim()}>
                        ใช้โค้ดส่วนลดนี้
                      </button>
                    </form>
                  )}

                  {payTab === 'ticket' && (
                    <div style={{ display: 'grid', gap: 14, textAlign: 'center' }}>
                      <TicketQrScanner onDetected={redeemTicketCode} />
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          redeemTicketCode(ticketInput);
                        }}
                        className="row"
                      >
                        <input
                          className="input-lg"
                          style={{ flex: 1 }}
                          value={ticketInput}
                          onChange={(e) => setTicketInput(e.target.value.toUpperCase())}
                          placeholder="หรือกรอก/สแกนรหัสบัตร TKT-..."
                        />
                        <button type="submit" className="btn" disabled={payBusy || !ticketInput.trim()}>
                          ยืนยันบัตร
                        </button>
                      </form>
                    </div>
                  )}
                </div>

                <div className="panel" style={{ display: 'grid', gap: 12 }}>
                  <h3 style={{ margin: 0, fontSize: 22 }}>สรุปรายการ</h3>
                  <div className="between">
                    <span>หมวดหมู่ / กรอบ</span>
                    <strong>
                      {selectedCategory.name} — {selectedFrame.name}
                    </strong>
                  </div>
                  <div className="between">
                    <span>ราคาเริ่มต้น (1 ใบปริ้น)</span>
                    <strong>{formatBaht(selectedCategory.priceSatang)}</strong>
                  </div>
                  {extraPrints > 0 && (
                    <div className="between">
                      <span>ปริ้นเพิ่ม +{extraPrints} ใบ</span>
                      <strong>{formatBaht(extraPrints * selectedCategory.extraPrintPriceSatang)}</strong>
                    </div>
                  )}
                  {appliedVoucher && (
                    <div className="between" style={{ color: '#86efac' }}>
                      <span>คูปอง ({appliedVoucher.code})</span>
                      <strong>-{formatBaht(appliedVoucher.pricing.discountAmount)}</strong>
                    </div>
                  )}
                  <hr style={{ border: 0, borderTop: '1px solid rgba(255,255,255,0.16)', width: '100%' }} />
                  <div className="between" style={{ fontSize: 24 }}>
                    <strong>ยอดที่ต้องชำระ</strong>
                    <strong>{formatBaht(estimatedTotalSatang)}</strong>
                  </div>
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={async () => {
                      stopPolling();
                      if (activeOrder && activeOrder.paymentStatus === 'pending') {
                        await bridgeApi(`/api/orders/${encodeURIComponent(activeOrder.orderId)}`, {
                          method: 'DELETE',
                        }).catch(() => {});
                      }
                      setActiveOrder(null);
                      setScreen('select-frame');
                    }}
                  >
                    เปลี่ยนกรอบรูป / ยกเลิก
                  </button>
                </div>
              </div>
            )}

            {/* SCREEN 5: PHOTO CAPTURE STUDIO */}
            {screen === 'capture' && selectedFrame && cfg && (
              <CaptureStudio
                totalShots={getRequiredShotCount(selectedFrame.slots)}
                retakeIndex={retakeIndex}
                existingPhotos={photos}
                studioConfig={cfg.studio}
                onComplete={(captured) => {
                  setPhotos(captured);
                  setRetakeIndex(null);
                  setScreen('review');
                }}
              />
            )}

            {/* SCREEN 6: REVIEW, PER-PHOTO RETAKE & FILTERS */}
            {screen === 'review' && selectedFrame && cfg && (
              <div className="review-layout">
                <div className="panel" style={{ display: 'grid', placeItems: 'center' }}>
                  {previewComposite ? (
                    <img
                      src={previewComposite}
                      alt="Preview"
                      style={{ maxHeight: '72vh', maxWidth: '100%', objectFit: 'contain', borderRadius: 12 }}
                    />
                  ) : (
                    <div>กำลังสร้างตัวอย่างรูป...</div>
                  )}
                </div>

                <div className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
                  {cfg.studio.retakeEnabled && (
                    <div>
                      <h3 style={{ margin: '0 0 10px', fontSize: 20 }}>
                        แตะรูปที่ต้องการถ่ายซ่อม (Retake เฉพาะรูปได้)
                      </h3>
                      <div className="shot-grid">
                        {photos.map((src, idx) => (
                          <div
                            key={idx}
                            className="shot-tile"
                            onClick={() => {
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
                      <h3 style={{ margin: '0 0 10px', fontSize: 20 }}>
                        <Sparkles size={18} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                        เลือกฟิลเตอร์
                      </h3>
                      <div className="filter-strip">
                        {FILTER_PRESETS.map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            className={`filter-btn ${selectedFilter === f.id ? 'active' : ''}`}
                            onClick={() => setSelectedFilter(f.id)}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div style={{ marginTop: 'auto' }}>
                    <button
                      type="button"
                      className="btn lg"
                      style={{ width: '100%' }}
                      onClick={finalizeSession}
                    >
                      <CheckCircle2 size={24} /> ยืนยัน ปริ้นและรับไฟล์ดิจิทัล
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* SCREEN 7: FINAL RESULT, AUTO-PRINT & QR/EMAIL SHARING */}
            {screen === 'result' && cfg && (
              <div className="review-layout">
                <div
                  className="panel"
                  style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }}
                >
                  {finalComposite && (
                    <img
                      src={finalComposite}
                      alt="Final Photo"
                      style={{ maxHeight: '64vh', maxWidth: '100%', objectFit: 'contain', borderRadius: 12 }}
                    />
                  )}
                  <div className="row" style={{ fontSize: 16 }}>
                    <Printer size={18} />
                    <span>
                      {printStatus === 'printing' && 'กำลังสั่งพิมพ์รูปอัตโนมัติ...'}
                      {printStatus === 'printed' &&
                        `สั่งพิมพ์เรียบร้อย (${1 + (activeOrder?.pricing.extraPrints ?? extraPrints)} ใบ)`}
                      {printStatus === 'skipped' && 'โหมดไฟล์ดิจิทัล (ไม่ได้สั่งพิมพ์)'}
                      {printStatus === 'failed' && 'สั่งพิมพ์ไม่สำเร็จ — กรุณาแจ้งเจ้าหน้าที่ (ไฟล์ดิจิทัลยังดาวน์โหลดได้)'}
                    </span>
                  </div>
                </div>

                <div
                  className="panel"
                  style={{ display: 'flex', flexDirection: 'column', gap: 16, justifyContent: 'center' }}
                >
                  <h2 style={{ margin: 0, fontSize: 28, textAlign: 'center' }}>
                    สแกน QR เพื่อดาวน์โหลดรูปและ GIF
                  </h2>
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
                      <label style={{ fontSize: 16 }}>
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
                      {emailStatus && <div style={{ fontSize: 14, opacity: 0.9 }}>{emailStatus}</div>}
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
