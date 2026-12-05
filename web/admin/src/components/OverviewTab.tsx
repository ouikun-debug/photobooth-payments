import { useCallback, useEffect, useState } from 'react';
import { Download, RefreshCw, RotateCcw } from 'lucide-react';
import { adminApi } from '../api';
import { formatBaht, formatDateTimeTh, localDateInputValue, localRangeToIso } from '../../../shared/format';

interface OverviewResponse {
  totals: {
    gross_satang: number;
    paid_orders: number;
    pending_orders: number;
    failed_orders: number;
    refunded_orders: number;
    alert_orders: number;
    completed_sessions: number;
    promptpay_orders: number;
    voucher_orders: number;
    ticket_orders: number;
  };
  booths: Array<{
    id: string;
    name: string;
    enabled: boolean;
    last_seen_at: string | null;
    gross_satang: number;
    paid_orders: number;
    completed_sessions: number;
    hardwareStatus?: { cameraReady?: boolean; printerReady?: boolean };
  }>;
  recent: Array<{
    id: string;
    booth_id: string;
    booth_name: string;
    category_name: string;
    frame_name: string;
    base_amount: number;
    extra_prints: number;
    discount_amount: number;
    amount: number;
    payment_method: string;
    payment_intent_id: string | null;
    payment_status: string;
    fulfillment_status: string;
    created_at: string;
    paid_at: string | null;
    error: string | null;
    download_url: string | null;
    print_status: string | null;
  }>;
}

export function OverviewTab() {
  const [fromDate, setFromDate] = useState(() => localDateInputValue(-6));
  const [toDate, setToDate] = useState(() => localDateInputValue(0));
  const [boothId, setBoothId] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const buildQuery = useCallback(() => {
    const params = new URLSearchParams();
    const { from, to } = localRangeToIso(fromDate, toDate);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (boothId) params.set('boothId', boothId);
    if (status) params.set('status', status);
    if (search.trim()) params.set('q', search.trim());
    return params.toString();
  }, [fromDate, toDate, boothId, status, search]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminApi<OverviewResponse>(`/api/admin/overview?${buildQuery()}`);
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, [buildQuery]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 30_000);
    return () => clearInterval(timer);
  }, [load]);

  async function retryOrder(orderId: string) {
    setNotice(null);
    setError(null);
    try {
      await adminApi(`/api/admin/orders/${encodeURIComponent(orderId)}/retry`, { method: 'POST' });
      setNotice(`ส่งออเดอร์ ${orderId.slice(0, 8)} กลับเข้าคิวพร้อมถ่ายแล้ว`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Retry ไม่สำเร็จ');
    }
  }

  async function resolveOrder(orderId: string, resolution: 'refunded' | 'completed') {
    setNotice(null);
    setError(null);
    try {
      await adminApi(`/api/admin/orders/${encodeURIComponent(orderId)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ resolution }),
      });
      setNotice(`อัปเดตออเดอร์ ${orderId.slice(0, 8)} เป็น ${resolution} แล้ว`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตไม่สำเร็จ');
    }
  }

  const totals = data?.totals;

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}
      {totals && totals.alert_orders > 0 && (
        <div className="banner warn">
          พบ {totals.alert_orders} รายการที่ลูกค้าชำระเงินสำเร็จหลังจากหมดเวลา/ยกเลิก (paid_after_cancel)
          กรุณาตรวจสอบและกด Retry หรือทำเครื่องหมายคืนเงิน
        </div>
      )}

      <div className="toolbar">
        <div className="field">
          <label>ตั้งแต่ (เวลาไทย)</label>
          <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        </div>
        <div className="field">
          <label>ถึง (เวลาไทย)</label>
          <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
        </div>
        <div className="field">
          <label>เครื่องบูธ</label>
          <select value={boothId} onChange={(e) => setBoothId(e.target.value)}>
            <option value="">ทุกเครื่อง</option>
            {(data?.booths || []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.id})
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label>สถานะ</label>
          <select value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">ทั้งหมด</option>
            <option value="paid">paid</option>
            <option value="pending">pending</option>
            <option value="paid_after_cancel">paid_after_cancel</option>
            <option value="refunded">refunded</option>
            <option value="completed">completed</option>
            <option value="failed">failed</option>
          </select>
        </div>
        <div className="field" style={{ flex: '1 1 180px' }}>
          <label>ค้นหา Order ID / PaymentIntent</label>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="pi_... หรือรหัสออเดอร์"
          />
        </div>
        <button type="button" onClick={load} disabled={loading}>
          <RefreshCw size={14} /> {loading ? 'กำลังโหลด...' : 'อัปเดต'}
        </button>
        <a href={`/api/admin/orders.csv?${buildQuery()}`} style={{ textDecoration: 'none' }}>
          <button type="button" className="secondary">
            <Download size={14} /> Export CSV
          </button>
        </a>
      </div>

      <div className="grid-5">
        <div className="stat">
          <span className="stat-label">ยอดขายที่จ่ายแล้ว (ตามเวลาจ่าย)</span>
          <strong className="stat-value">{formatBaht(totals?.gross_satang)}</strong>
          <span className="stat-sub">PromptPay {totals?.promptpay_orders || 0} รายการ</span>
        </div>
        <div className="stat">
          <span className="stat-label">ออเดอร์สำเร็จทั้งหมด</span>
          <strong className="stat-value">{totals?.paid_orders || 0}</strong>
          <span className="stat-sub">
            Voucher {totals?.voucher_orders || 0} · Ticket {totals?.ticket_orders || 0}
          </span>
        </div>
        <div className="stat">
          <span className="stat-label">เซสชันถ่ายจบ</span>
          <strong className="stat-value">{totals?.completed_sessions || 0}</strong>
          <span className="stat-sub">อัปโหลดไฟล์เรียบร้อย</span>
        </div>
        <div className="stat">
          <span className="stat-label">รอชำระ / ไม่สำเร็จ</span>
          <strong className="stat-value">
            {totals?.pending_orders || 0} / {totals?.failed_orders || 0}
          </strong>
          <span className="stat-sub">คืนเงิน {totals?.refunded_orders || 0} รายการ</span>
        </div>
        <div className={`stat ${(totals?.alert_orders || 0) > 0 ? 'danger' : ''}`}>
          <span className="stat-label">ต้องตรวจสอบ (Paid After Cancel)</span>
          <strong className="stat-value">{totals?.alert_orders || 0}</strong>
          <span className="stat-sub">อัปเดตอัตโนมัติทุก 30 วิ</span>
        </div>
      </div>

      <div className="card">
        <h2>สถานะและยอดขายรายเครื่อง ({data?.booths.length || 0} เครื่อง)</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>เครื่อง</th>
                <th>ออนไลน์</th>
                <th>ฮาร์ดแวร์</th>
                <th>เห็นล่าสุด</th>
                <th className="num">ยอดขาย</th>
                <th className="num">จ่ายแล้ว</th>
                <th className="num">เซสชันจบ</th>
              </tr>
            </thead>
            <tbody>
              {(data?.booths || []).map((b) => {
                const online = Boolean(
                  b.last_seen_at && Date.now() - new Date(b.last_seen_at).getTime() < 90_000,
                );
                return (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong> <span className="muted">({b.id})</span>
                    </td>
                    <td>
                      <span className={`badge ${!b.enabled ? 'danger' : online ? 'ok' : 'warn'}`}>
                        {!b.enabled ? 'ปิดใช้งาน' : online ? 'ออนไลน์' : 'ออฟไลน์'}
                      </span>
                    </td>
                    <td className="muted">
                      กล้อง: {b.hardwareStatus?.cameraReady ? 'พร้อม' : '—'} · ปริ้นเตอร์:{' '}
                      {b.hardwareStatus?.printerReady ? 'พร้อม' : '—'}
                    </td>
                    <td>{formatDateTimeTh(b.last_seen_at)}</td>
                    <td className="num">{formatBaht(b.gross_satang)}</td>
                    <td className="num">{b.paid_orders}</td>
                    <td className="num">{b.completed_sessions}</td>
                  </tr>
                );
              })}
              {data && data.booths.length === 0 && (
                <tr>
                  <td colSpan={7} className="muted">
                    ยังไม่มีเครื่องบูธที่ลงทะเบียน
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <h2>รายการออเดอร์ล่าสุด ({data?.recent.length || 0})</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>เวลา</th>
                <th>เครื่อง</th>
                <th>กรอบ / แพ็กเกจ</th>
                <th>ช่องทาง</th>
                <th className="num">ยอดสุทธิ</th>
                <th>ชำระเงิน</th>
                <th>เซสชัน</th>
                <th>อ้างอิง / จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {(data?.recent || []).map((o) => (
                <tr key={o.id}>
                  <td>{formatDateTimeTh(o.paid_at || o.created_at)}</td>
                  <td>{o.booth_name}</td>
                  <td>
                    {o.category_name}
                    {o.frame_name ? ` — ${o.frame_name}` : ''}
                    {o.extra_prints > 0 ? ` (+${o.extra_prints} ใบ)` : ''}
                  </td>
                  <td>
                    <code>{o.payment_method}</code>
                  </td>
                  <td className="num">
                    {formatBaht(o.amount)}
                    {o.discount_amount > 0 && <div className="muted">ลด {formatBaht(o.discount_amount)}</div>}
                  </td>
                  <td>
                    <span className={`badge ${o.payment_status}`}>{o.payment_status}</span>
                  </td>
                  <td>
                    <span className={`badge ${o.fulfillment_status}`}>{o.fulfillment_status}</span>
                    {o.print_status && <span className="muted"> · print:{o.print_status}</span>}
                    {o.error && <div className="muted">{o.error}</div>}
                  </td>
                  <td>
                    <div className="row">
                      <code title={o.id}>{o.id.slice(0, 8)}</code>
                      {o.payment_intent_id && (
                        <code title={o.payment_intent_id}>{o.payment_intent_id.slice(0, 12)}</code>
                      )}
                      {o.download_url && (
                        <a href={o.download_url} target="_blank" rel="noreferrer" className="muted">
                          ลิงก์รูป
                        </a>
                      )}
                      {(o.payment_status === 'paid_after_cancel' ||
                        (o.payment_status === 'paid' && o.fulfillment_status === 'failed')) && (
                        <>
                          <button type="button" className="sm" onClick={() => retryOrder(o.id)}>
                            <RotateCcw size={12} /> Retry
                          </button>
                          <button
                            type="button"
                            className="sm secondary"
                            onClick={() => resolveOrder(o.id, 'refunded')}
                          >
                            Mark Refunded
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {data && data.recent.length === 0 && (
                <tr>
                  <td colSpan={8} className="muted">
                    ไม่มีรายการในช่วงเวลาที่เลือก
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
