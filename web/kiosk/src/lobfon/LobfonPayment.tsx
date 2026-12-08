import { FormEvent, lazy, Suspense } from 'react';
import { RefreshCw } from 'lucide-react';
import { bridgeApi } from '../api';
import { formatBaht, getRequiredShotCount } from '../../../shared/format';
import type {
  BoothConfig,
  CreateOrderResponse,
  FrameCategory,
  FrameItem,
  PricingBreakdown,
} from '../../../shared/types';
import { captureSecuritySnapshot } from '../utils/securitySnapshot';
import { reportUxStep } from '../utils/telemetry';
import type { PayTab } from '../screens/PaymentScreen';

const TicketQrScanner = lazy(async () => {
  const mod = await import('../components/TicketQrScanner');
  return { default: mod.TicketQrScanner };
});

export interface LobfonPaymentProps {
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
  onBack: () => void;
}

export function LobfonPayment(props: LobfonPaymentProps) {
  const {
    selectedFrame,
    selectedCategory: _selectedCategory,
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
    onBack,
  } = props;

  const shots = getRequiredShotCount(selectedFrame.slots);
  const copies = 1 + extraPrints;
  const amount = formatBaht(estimatedTotalSatang);

  return (
    <div className="lf-pay-v2">
      <div className="lf-pay-head">
        <span className="lf-section-chip soft">02 / ชำระเงิน</span>
        <h1 className="lf-screen-title">อีกนิดเดียว ก็ได้ถ่ายแล้ว</h1>
        <p className="lf-screen-sub">เลือกวิธีชำระเงินที่สะดวก</p>
      </div>

      <div className="lf-pay-grid">
        <section className="lf-pay-panel">
          <div className="lf-pay-tabs">
            <button
              type="button"
              className={payTab === 'promptpay' ? 'active' : ''}
              onClick={() => {
                setPayTab('promptpay');
                if (!activeOrder) void createPromptPayOrder();
              }}
            >
              PromptPay QR
            </button>
            <button
              type="button"
              className={payTab === 'voucher' ? 'active' : ''}
              onClick={() => setPayTab('voucher')}
            >
              ใช้คูปอง
            </button>
            <button
              type="button"
              className={payTab === 'ticket' ? 'active' : ''}
              onClick={() => setPayTab('ticket')}
            >
              ชำระที่แคชเชียร์
            </button>
          </div>

          {payError && <div className="err-text">{payError}</div>}

          {payTab === 'promptpay' && (
            <div className="lf-pay-qr-row">
              <div className="lf-qr-slot">
                {payBusy && !activeOrder ? (
                  <span>กำลังสร้าง QR…</span>
                ) : activeOrder?.qr ? (
                  <img
                    src={fallbackQrDataUrl || activeOrder.qr.imageUrlPng || activeOrder.qr.imageUrlSvg || ''}
                    alt="PromptPay QR"
                  />
                ) : (
                  <span>[ QR ] พื้นที่ QR ชำระเงิน</span>
                )}
              </div>
              <div className="lf-pay-qr-copy">
                <strong>สแกนด้วยแอปธนาคาร</strong>
                <p>ตรวจยอด {amount} ก่อนยืนยัน หน้าจอจะไปต่ออัตโนมัติเมื่อชำระสำเร็จ</p>
                <p className="lf-pay-wait">รอการชำระเงิน</p>
                {activeOrder && (
                  <>
                    <div className="lf-qr-timer">
                      เหลือ {Math.floor(qrSecondsLeft / 60)}:{String(qrSecondsLeft % 60).padStart(2, '0')}
                    </div>
                    <button
                      type="button"
                      className="lf-btn-secondary sm"
                      disabled={payChecking}
                      onClick={async () => {
                        setPayChecking(true);
                        setPayCheckNote(null);
                        try {
                          const outcome = await checkOrderStatusOnce(activeOrder.orderId, true);
                          if (outcome === 'pending') {
                            setPayCheckNote('ยังไม่พบยอดโอน — รอสักครู่แล้วกดอีกครั้ง');
                          }
                        } catch {
                          setPayCheckNote('ตรวจสอบยอดไม่ได้ชั่วคราว');
                        } finally {
                          setPayChecking(false);
                        }
                      }}
                    >
                      <RefreshCw size={14} /> {payChecking ? 'กำลังตรวจ…' : 'โอนแล้ว? ตรวจสอบ'}
                    </button>
                    {payCheckNote && <div className="lf-pay-note">{payCheckNote}</div>}
                  </>
                )}
              </div>
            </div>
          )}

          {payTab === 'voucher' && (
            <form onSubmit={onApplyVoucher} className="lf-voucher-form">
              <label>กรอกโค้ดส่วนลด / คูปอง</label>
              <div className="lf-inline-field">
                <input
                  className="lf-input"
                  value={voucherInput}
                  onChange={(e) => setVoucherInput(e.target.value.toUpperCase())}
                  placeholder="รหัสคูปอง"
                />
                <button
                  type="submit"
                  className="lf-btn-primary sm"
                  disabled={payBusy || !voucherInput.trim()}
                >
                  ใช้คูปอง
                </button>
              </div>
            </form>
          )}

          {payTab === 'ticket' && (
            <div className="lf-ticket-block">
              <Suspense fallback={<p>กำลังโหลดสแกนเนอร์…</p>}>
                <TicketQrScanner onDetected={redeemTicketCode} />
              </Suspense>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void redeemTicketCode(ticketInput);
                }}
                className="lf-inline-field"
              >
                <input
                  className="lf-input"
                  value={ticketInput}
                  onChange={(e) => setTicketInput(e.target.value.toUpperCase())}
                  placeholder="หรือกรอกรหัสบัตร TKT-…"
                />
                <button type="submit" className="lf-btn-primary sm" disabled={payBusy || !ticketInput.trim()}>
                  ยืนยันบัตร
                </button>
              </form>
            </div>
          )}
        </section>

        <aside className="lf-pay-summary">
          <h2>รายการของคุณ</h2>
          <p>
            กรอบ{selectedFrame.name} • {shots} ช็อต
          </p>
          <p>รูปพิมพ์ {copies} ใบ + รูปและ GIF</p>
          {appliedVoucher && (
            <p className="ok-text">
              คูปอง {appliedVoucher.code} −{formatBaht(appliedVoucher.pricing.discountAmount)}
            </p>
          )}
          <div className="lf-pay-total">
            <span>ยอดชำระ</span>
            <strong>{amount}</strong>
          </div>
          <p className="lf-fineprint">ยืนยันยอดจริงก่อนชำระ • แคชเชียร์ใช้แท็บบัตรคิว</p>
        </aside>
      </div>

      <div className="lf-actions-row">
        <button
          type="button"
          className="lf-btn-secondary"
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
            }
            setActiveOrder(null);
            onBack();
          }}
        >
          ย้อนกลับ
        </button>
        <p className="lf-pay-status-foot">ยังไม่มีการเรียกเก็บเงิน • รอยืนยันจากระบบชำระเงิน</p>
      </div>
    </div>
  );
}
