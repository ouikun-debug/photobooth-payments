import { FormEvent, lazy, Suspense } from 'react';
import { QrCode, RefreshCw, Tag, Ticket } from 'lucide-react';
import { bridgeApi } from '../api';
import { formatBaht } from '../../../shared/format';
import type {
  BoothConfig,
  CreateOrderResponse,
  FrameCategory,
  FrameItem,
  PricingBreakdown,
} from '../../../shared/types';
import { captureSecuritySnapshot } from '../utils/securitySnapshot';
import { reportUxStep } from '../utils/telemetry';

const TicketQrScanner = lazy(async () => {
  const mod = await import('../components/TicketQrScanner');
  return { default: mod.TicketQrScanner };
});

export type PayTab = 'promptpay' | 'voucher' | 'ticket';

export interface PaymentScreenProps {
  selectedFrame: FrameItem;
  selectedCategory: FrameCategory;
  config: BoothConfig | undefined;
  payTab: PayTab;
  setPayTab: (tab: PayTab) => void;
  payError: string | null;
  payBusy: boolean;
  activeOrder: CreateOrderResponse | null;
  fallbackQrDataUrl: string;
  qrSecondsLeft: number;
  payChecking: boolean;
  payCheckNote: string | null;
  setPayChecking: (v: boolean) => void;
  setPayCheckNote: (v: string | null) => void;
  voucherInput: string;
  setVoucherInput: (v: string) => void;
  ticketInput: string;
  setTicketInput: (v: string) => void;
  appliedVoucher: { code: string; pricing: PricingBreakdown } | null;
  extraPrints: number;
  estimatedTotalSatang: number;
  createPromptPayOrder: (voucherCodeOverride?: string, forceReplaceSession?: boolean) => Promise<void>;
  checkOrderStatusOnce: (orderId: string, forceSync?: boolean) => Promise<'paid' | 'terminal' | 'pending'>;
  onApplyVoucher: (e: FormEvent) => void;
  redeemTicketCode: (rawCode: string) => Promise<void>;
  stopPolling: () => void;
  setActiveOrder: (order: CreateOrderResponse | null) => void;
  setPayError: (msg: string | null) => void;
  onCancelToSelectFrame: () => void;
  variant?: 'default' | 'lobfon';
}

export function PaymentScreen({
  selectedFrame,
  selectedCategory,
  config,
  payTab,
  setPayTab,
  payError,
  payBusy,
  activeOrder,
  fallbackQrDataUrl,
  qrSecondsLeft,
  payChecking,
  payCheckNote,
  setPayChecking,
  setPayCheckNote,
  voucherInput,
  setVoucherInput,
  ticketInput,
  setTicketInput,
  appliedVoucher,
  extraPrints,
  estimatedTotalSatang,
  createPromptPayOrder,
  checkOrderStatusOnce,
  onApplyVoucher,
  redeemTicketCode,
  stopPolling,
  setActiveOrder,
  setPayError,
  onCancelToSelectFrame,
  variant = 'default',
}: PaymentScreenProps) {
  const isLobfon = variant === 'lobfon';
  return (
    <div className={`pay-layout ${isLobfon ? 'lf-pay' : ''}`}>
      <div className={`panel pay-main-card ${isLobfon ? 'lf-pay-main' : ''}`}>
        <div className="cat-bar" style={{ marginBottom: 16 }}>
          <button
            type="button"
            className={`cat-pill ${payTab === 'promptpay' ? 'active' : ''}`}
            onClick={() => {
              setPayTab('promptpay');
              if (!activeOrder) void createPromptPayOrder();
            }}
          >
            <QrCode size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            PromptPay QR
          </button>
          <button
            type="button"
            className={`cat-pill ${payTab === 'voucher' ? 'active' : ''}`}
            onClick={() => setPayTab('voucher')}
          >
            <Tag size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            โค้ดส่วนลด
          </button>
          <button
            type="button"
            className={`cat-pill ${payTab === 'ticket' ? 'active' : ''}`}
            onClick={() => setPayTab('ticket')}
          >
            <Ticket size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            บัตรแคชเชียร์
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
              <p style={{ fontSize: 19 }}>กำลังสร้าง PromptPay QR...</p>
            ) : activeOrder?.qr ? (
              <div className="qr-box">
                <div style={{ fontWeight: 700, fontSize: 17, marginBottom: 8 }}>
                  สแกนจ่ายด้วยแอปธนาคาร (PromptPay)
                </div>
                <img
                  src={fallbackQrDataUrl || activeOrder.qr.imageUrlPng || activeOrder.qr.imageUrlSvg || ''}
                  alt="PromptPay QR"
                />
                <div style={{ fontSize: 28, fontWeight: 800, marginTop: 10 }}>
                  {formatBaht(activeOrder.pricing.finalAmount)}
                </div>
                <div className="qr-timer-bar">
                  <div
                    className="qr-timer-fill"
                    style={{ width: `${Math.min(100, Math.max(0, (qrSecondsLeft / 600) * 100))}%` }}
                  />
                </div>
                <div style={{ fontSize: 13, color: '#475569', marginTop: 6 }}>
                  เหลือเวลา {Math.floor(qrSecondsLeft / 60)}:{String(qrSecondsLeft % 60).padStart(2, '0')} นาที
                  · เริ่มถ่ายอัตโนมัติหลังชำระ
                </div>
                <button
                  type="button"
                  className="btn secondary"
                  style={{ marginTop: 10, minHeight: 40, padding: '6px 16px', fontSize: 14 }}
                  disabled={payChecking}
                  onClick={async () => {
                    if (!activeOrder) return;
                    setPayChecking(true);
                    setPayCheckNote(null);
                    try {
                      const outcome = await checkOrderStatusOnce(activeOrder.orderId, true);
                      if (outcome === 'pending') {
                        setPayCheckNote(
                          'ตรวจสอบกับ Stripe แล้ว — ยังไม่พบยอดโอนเข้า (หากเพิ่งโอน กรุณารอ 5–10 วินาทีแล้วกดอีกครั้ง)',
                        );
                      }
                    } catch {
                      setPayCheckNote('ไม่สามารถเชื่อมต่อตรวจสอบยอดได้ชั่วคราว กรุณาลองใหม่');
                    } finally {
                      setPayChecking(false);
                    }
                  }}
                >
                  <RefreshCw size={15} /> {payChecking ? 'กำลังตรวจสอบ...' : 'โอนแล้ว? ตรวจสอบทันที'}
                </button>
                {payCheckNote && (
                  <div style={{ fontSize: 12.5, color: '#b45309', marginTop: 8, fontWeight: 600 }}>
                    {payCheckNote}
                  </div>
                )}
              </div>
            ) : (
              <div style={{ display: 'grid', gap: 10, justifyItems: 'center' }}>
                <button
                  type="button"
                  className="btn"
                  onClick={() =>
                    void createPromptPayOrder(
                      undefined,
                      Boolean(payError && payError.includes('เซสชั่นเก่าค้าง')),
                    )
                  }
                  disabled={payBusy}
                >
                  {payError && payError.includes('เซสชั่นเก่าค้าง')
                    ? 'เคลียร์เซสชั่นค้างและสร้าง QR ใหม่'
                    : 'สร้าง PromptPay QR ใหม่'}
                </button>
              </div>
            )}
          </div>
        )}

        {payTab === 'voucher' && (
          <form onSubmit={onApplyVoucher} style={{ display: 'grid', gap: 14 }}>
            <label style={{ fontSize: 17, fontWeight: 700 }}>กรอกโค้ดส่วนลด / คูปองฟรี 100%</label>
            <input
              className="input-lg"
              value={voucherInput}
              onChange={(e) => setVoucherInput(e.target.value.toUpperCase())}
              placeholder="เช่น FREE100 หรือ SAVE20"
            />
            <button type="submit" className="btn lg" disabled={payBusy || !voucherInput.trim()}>
              ใช้โค้ดส่วนลดนี้
            </button>
          </form>
        )}

        {payTab === 'ticket' && (
          <div style={{ display: 'grid', gap: 14, textAlign: 'center' }}>
            <Suspense fallback={<p style={{ opacity: 0.7 }}>กำลังโหลดสแกนเนอร์…</p>}>
              <TicketQrScanner onDetected={redeemTicketCode} />
            </Suspense>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void redeemTicketCode(ticketInput);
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

      <div className={`panel pay-summary-card ${isLobfon ? 'lf-pay-summary' : ''}`}>
        <div style={{ display: 'grid', gap: 12 }}>
          <div>
            <div className="kiosk-eyebrow">{isLobfon ? '02 / ชำระเงิน' : 'ORDER SUMMARY'}</div>
            <h3 style={{ margin: '4px 0 0', fontSize: 22, fontFamily: 'var(--kb-font-display)' }}>
              {isLobfon ? 'สรุปรายการ' : 'สรุปรายการของคุณ'}
            </h3>
          </div>
          <div className="between">
            <span style={{ color: 'var(--kb-muted)' }}>หมวดหมู่ / กรอบ</span>
            <strong>
              {selectedCategory.name} — {selectedFrame.name}
            </strong>
          </div>
          <div className="between">
            <span style={{ color: 'var(--kb-muted)' }}>ราคาเริ่มต้น (1 ใบปริ้น)</span>
            <strong>{formatBaht(selectedCategory.priceSatang)}</strong>
          </div>
          {extraPrints > 0 && (
            <div className="between">
              <span style={{ color: 'var(--kb-muted)' }}>ปริ้นเพิ่ม +{extraPrints} ใบ</span>
              <strong>{formatBaht(extraPrints * selectedCategory.extraPrintPriceSatang)}</strong>
            </div>
          )}
          {appliedVoucher && (
            <div className="between" style={{ color: '#16a34a' }}>
              <span>คูปอง ({appliedVoucher.code})</span>
              <strong>-{formatBaht(appliedVoucher.pricing.discountAmount)}</strong>
            </div>
          )}
        </div>

        <div style={{ display: 'grid', gap: 12, marginTop: 'auto' }}>
          <hr style={{ border: 0, borderTop: '1px solid var(--kb-border)', width: '100%', margin: 0 }} />
          <div className="between" style={{ fontSize: 26 }}>
            <strong>ยอดที่ต้องชำระ</strong>
            <strong style={{ fontFamily: 'var(--kb-font-display)' }}>
              {formatBaht(estimatedTotalSatang)}
            </strong>
          </div>
          <button
            type="button"
            className="btn secondary"
            style={{ width: '100%' }}
            onClick={async () => {
              stopPolling();
              if (activeOrder && activeOrder.paymentStatus === 'pending') {
                reportUxStep('payment_canceled', { orderId: activeOrder.orderId }, activeOrder.orderId);
                if (config?.security?.snapshotOnAbandonEnabled) {
                  void captureSecuritySnapshot('payment_abandoned', {
                    orderId: activeOrder.orderId,
                    frameId: selectedFrame.id,
                    note: 'user_canceled_payment',
                  });
                }
                await bridgeApi(`/api/orders/${encodeURIComponent(activeOrder.orderId)}`, {
                  method: 'DELETE',
                }).catch(() => {});
              } else {
                await bridgeApi('/api/session/clear', { method: 'POST' }).catch(() => {});
              }
              setActiveOrder(null);
              setPayError(null);
              onCancelToSelectFrame();
            }}
          >
            เปลี่ยนกรอบรูป / ยกเลิก
          </button>
        </div>
      </div>
    </div>
  );
}
