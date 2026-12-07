import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Camera,
  Clock,
  Download,
  Eye,
  Flame,
  MapPin,
  QrCode,
  RefreshCw,
  RotateCcw,
  Shield,
  SlidersHorizontal,
  Trash2,
  TrendingUp,
  Users,
} from 'lucide-react';
import { adminApi } from '../api';
import { CfTunnelBadge } from './CfTunnelBadge';
import { formatBaht, formatDateTimeTh, localDateInputValue, localRangeToIso } from '../../../shared/format';
import type { CloudflareTunnelStatus } from '../../../shared/types';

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
  downloads?: {
    total_sessions: number;
    scanned_sessions: number;
    scan_rate_pct: number;
    total_portal_views: number;
    total_downloads: number;
    total_emails_sent: number;
  };
  funnel?: {
    sessions_started: number;
    frames_selected: number;
    payment_started: number;
    payment_paid: number;
    session_completed: number;
    payment_canceled: number;
    payment_expired: number;
    idle_resets: number;
    abandoned_count: number;
    conversion_rate_pct: number;
  };
  topFrames?: Array<{
    frame_id: string;
    frame_name: string;
    category_name: string;
    paid_orders: number;
    gross_satang: number;
    extra_prints: number;
    avg_order_satang: number;
  }>;
  topCategories?: Array<{
    category_id: string;
    category_name: string;
    paid_orders: number;
    gross_satang: number;
  }>;
  dailySeries?: Array<{
    date: string;
    gross_satang: number;
    paid_orders: number;
    walkin_sessions: number;
    downloads: number;
  }>;
  hourlySeries?: Array<{
    hour: number;
    label: string;
    gross_satang: number;
    paid_orders: number;
    walkin_sessions: number;
  }>;
  booths: Array<{
    id: string;
    name: string;
    location?: string;
    enabled: boolean;
    last_seen_at: string | null;
    gross_satang: number;
    paid_orders: number;
    completed_sessions: number;
    avg_order_satang?: number;
    walkin_sessions?: number;
    conversion_rate_pct?: number;
    total_downloads?: number;
    total_portal_views?: number;
    hardwareStatus?: {
      cameraReady?: boolean;
      printerReady?: boolean;
      cloudflareTunnel?: CloudflareTunnelStatus;
    };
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
    portal_views?: number;
    download_count?: number;
  }>;
  securitySnapshotCount?: number;
}

interface SecuritySnapshotItem {
  id: string;
  booth_id: string;
  booth_name: string;
  trigger: 'session_start' | 'payment_abandoned' | 'idle_timeout';
  order_id: string | null;
  frame_id: string | null;
  note: string;
  created_at: string;
  expires_at: string;
  imageUrl: string;
}

type DatePreset = 'today' | 'yesterday' | '7d' | '30d' | 'month' | 'custom';
type DailyMetric = 'gross_satang' | 'paid_orders' | 'walkin_sessions' | 'downloads';
type OverviewSection = 'all' | 'charts' | 'rankings' | 'orders' | 'security';

function monthStartLocalDate(): string {
  const today = localDateInputValue(0);
  return `${today.slice(0, 8)}01`;
}

function shortDateLabel(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[2]}/${parts[1]}`;
}

function triggerLabel(trigger: SecuritySnapshotItem['trigger']): string {
  if (trigger === 'session_start') return 'เริ่มเซสชั่น';
  if (trigger === 'payment_abandoned') return 'ออกก่อนจ่ายเงิน';
  return 'หมดเวลาใช้งาน';
}

export function OverviewTab() {
  const [section, setSection] = useState<OverviewSection>(() =>
    typeof window !== 'undefined' && window.innerWidth <= 960 ? 'charts' : 'all',
  );
  const [filtersOpen, setFiltersOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth > 960 : true,
  );
  const [preset, setPreset] = useState<DatePreset>('7d');
  const [fromDate, setFromDate] = useState(() => localDateInputValue(-6));
  const [toDate, setToDate] = useState(() => localDateInputValue(0));
  const [boothId, setBoothId] = useState('');
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [dailyMetric, setDailyMetric] = useState<DailyMetric>('gross_satang');
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // On-demand Security Snapshots state
  const [showSnapshots, setShowSnapshots] = useState(false);
  const [snapshots, setSnapshots] = useState<SecuritySnapshotItem[]>([]);
  const [snapshotsLoading, setSnapshotsLoading] = useState(false);
  const [zoomedSnapshot, setZoomedSnapshot] = useState<SecuritySnapshotItem | null>(null);

  function applyPreset(next: DatePreset) {
    setPreset(next);
    if (next === 'today') {
      const t = localDateInputValue(0);
      setFromDate(t);
      setToDate(t);
    } else if (next === 'yesterday') {
      const y = localDateInputValue(-1);
      setFromDate(y);
      setToDate(y);
    } else if (next === '7d') {
      setFromDate(localDateInputValue(-6));
      setToDate(localDateInputValue(0));
    } else if (next === '30d') {
      setFromDate(localDateInputValue(-29));
      setToDate(localDateInputValue(0));
    } else if (next === 'month') {
      setFromDate(monthStartLocalDate());
      setToDate(localDateInputValue(0));
    }
  }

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

  const loadSnapshots = useCallback(async () => {
    setSnapshotsLoading(true);
    try {
      const params = new URLSearchParams();
      if (boothId) params.set('boothId', boothId);
      params.set('limit', '30');
      const res = await adminApi<{ snapshots: SecuritySnapshotItem[] }>(
        `/api/admin/security-snapshots?${params.toString()}`,
      );
      setSnapshots(res.snapshots || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดภาพความปลอดภัยไม่สำเร็จ');
    } finally {
      setSnapshotsLoading(false);
    }
  }, [boothId]);

  useEffect(() => {
    load();
    const timer = setInterval(load, 30_000);
    return () => clearInterval(timer);
  }, [load]);

  useEffect(() => {
    if (showSnapshots || section === 'security') {
      loadSnapshots();
    }
  }, [showSnapshots, section, loadSnapshots]);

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

  async function deleteSnapshot(id: string) {
    setError(null);
    try {
      await adminApi(`/api/admin/security-snapshots/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setSnapshots((prev) => prev.filter((s) => s.id !== id));
      if (zoomedSnapshot?.id === id) setZoomedSnapshot(null);
      setNotice('ลบภาพบันทึกความปลอดภัยเรียบร้อย');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลบภาพไม่สำเร็จ');
    }
  }

  const totals = data?.totals;
  const downloads = data?.downloads;
  const funnel = data?.funnel;
  const topFrames = data?.topFrames || [];
  const topCategories = data?.topCategories || [];
  const dailySeries = data?.dailySeries || [];
  const hourlySeries = useMemo(() => data?.hourlySeries || [], [data?.hourlySeries]);
  const avgOrderSatang =
    totals && totals.paid_orders > 0 ? Math.round(totals.gross_satang / totals.paid_orders) : 0;

  const peakHour = useMemo(() => {
    if (hourlySeries.length === 0) return null;
    let best = hourlySeries[0];
    for (const h of hourlySeries) {
      if (
        h.paid_orders > best.paid_orders ||
        (h.paid_orders === best.paid_orders && h.walkin_sessions > best.walkin_sessions)
      ) {
        best = h;
      }
    }
    return best.paid_orders > 0 || best.walkin_sessions > 0 ? best : null;
  }, [hourlySeries]);

  const maxFrameGross = Math.max(1, ...topFrames.map((f) => f.gross_satang || f.paid_orders));
  const funnelMax = Math.max(
    1,
    funnel?.sessions_started || 0,
    funnel?.frames_selected || 0,
    funnel?.payment_started || 0,
    funnel?.payment_paid || 0,
  );

  // Daily chart calculations
  const dailyMax = Math.max(1, ...dailySeries.map((d) => d[dailyMetric] || 0));
  const hourlyMax = Math.max(1, ...hourlySeries.map((h) => Math.max(h.paid_orders, h.walkin_sessions)));

  const activeFilterCount =
    (boothId ? 1 : 0) + (status ? 1 : 0) + (search.trim() ? 1 : 0) + (preset === 'custom' ? 1 : 0);
  const showCharts = section === 'all' || section === 'charts';
  const showRankings = section === 'all' || section === 'rankings';
  const showOrders = section === 'all' || section === 'orders';
  const showSecurityCard = section === 'all' || section === 'security';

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

      {/* Quick Date Range Presets + Collapsible Filters */}
      <div className="card" style={{ padding: '12px 14px' }}>
        <div className="stack" style={{ gap: 10 }}>
          <div className="preset-bar">
            <div className="preset-pills" role="group" aria-label="ช่วงเวลาด่วน">
              {(
                [
                  ['today', 'วันนี้'],
                  ['yesterday', 'เมื่อวาน'],
                  ['7d', '7 วัน'],
                  ['30d', '30 วัน'],
                  ['month', 'เดือนนี้'],
                ] as Array<[DatePreset, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`preset-pill ${preset === key ? 'active' : ''}`}
                  onClick={() => applyPreset(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="row">
              <button
                type="button"
                className={filtersOpen ? '' : 'secondary'}
                onClick={() => setFiltersOpen((v) => !v)}
              >
                <SlidersHorizontal size={14} /> ตัวกรอง
                {activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
              </button>
              <button type="button" className="secondary" onClick={load} disabled={loading}>
                <RefreshCw size={14} className={loading ? 'spin' : ''} /> {loading ? 'โหลด...' : 'อัปเดต'}
              </button>
              <a href={`/api/admin/orders.csv?${buildQuery()}`} style={{ textDecoration: 'none' }}>
                <button type="button" className="secondary">
                  <Download size={14} /> CSV
                </button>
              </a>
            </div>
          </div>

          {filtersOpen && (
            <div
              className="toolbar"
              style={{ marginBottom: 0, paddingTop: 10, borderTop: '1px solid var(--border)' }}
            >
              <div className="field">
                <label htmlFor="ov-from">ตั้งแต่ (เวลาไทย UTC+7)</label>
                <input
                  id="ov-from"
                  type="date"
                  value={fromDate}
                  onChange={(e) => {
                    setPreset('custom');
                    setFromDate(e.target.value);
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="ov-to">ถึง (เวลาไทย UTC+7)</label>
                <input
                  id="ov-to"
                  type="date"
                  value={toDate}
                  onChange={(e) => {
                    setPreset('custom');
                    setToDate(e.target.value);
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="ov-booth">เครื่องบูธ / จุดตั้ง</label>
                <select id="ov-booth" value={boothId} onChange={(e) => setBoothId(e.target.value)}>
                  <option value="">ทุกเครื่อง</option>
                  {(data?.booths || []).map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                      {b.location ? ` · ${b.location}` : ''} ({b.id})
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="ov-status">สถานะออเดอร์</label>
                <select id="ov-status" value={status} onChange={(e) => setStatus(e.target.value)}>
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
                <label htmlFor="ov-search">ค้นหา Order ID / PaymentIntent</label>
                <input
                  id="ov-search"
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="pi_... หรือรหัสออเดอร์"
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Executive KPI Strip */}
      <div className="kpi-grid">
        <div className="kpi-card accent-pink">
          <div className="kpi-head">
            <span>ยอดขายสุทธิ (ตามเวลาจ่าย)</span>
            <TrendingUp size={15} />
          </div>
          <strong className="kpi-value">{formatBaht(totals?.gross_satang)}</strong>
          <span className="kpi-sub">
            เฉลี่ย {formatBaht(avgOrderSatang)}/ออเดอร์ · PromptPay {totals?.promptpay_orders || 0}
          </span>
        </div>

        <div className="kpi-card accent-emerald">
          <div className="kpi-head">
            <span>ออเดอร์ชำระสำเร็จ</span>
            <BarChart3 size={15} />
          </div>
          <strong className="kpi-value">{totals?.paid_orders || 0}</strong>
          <span className="kpi-sub">
            ถ่ายจบ {totals?.completed_sessions || 0} · Voucher {totals?.voucher_orders || 0} · Ticket{' '}
            {totals?.ticket_orders || 0}
          </span>
        </div>

        <div className="kpi-card accent-indigo">
          <div className="kpi-head">
            <span>Walk-in & ปิดการขาย</span>
            <Users size={15} />
          </div>
          <strong className="kpi-value">
            {funnel?.sessions_started ? `${funnel.conversion_rate_pct}%` : '—'}
          </strong>
          <span className="kpi-sub">
            เริ่มใช้งาน {funnel?.sessions_started || 0} · ไม่จ่าย {funnel?.abandoned_count || 0}
          </span>
        </div>

        <div className="kpi-card accent-amber">
          <div className="kpi-head">
            <span>สแกน QR & ดาวน์โหลด</span>
            <QrCode size={15} />
          </div>
          <strong className="kpi-value">{downloads?.total_downloads || 0} ครั้ง</strong>
          <span className="kpi-sub">
            สแกน {downloads?.scan_rate_pct || 0}% · เปิดหน้า {downloads?.total_portal_views || 0} · อีเมล{' '}
            {downloads?.total_emails_sent || 0}
          </span>
        </div>

        <div className={`kpi-card ${(totals?.alert_orders || 0) > 0 ? 'accent-danger' : ''}`}>
          <div className="kpi-head">
            <span>ต้องตรวจสอบ / รอชำระ</span>
            <AlertTriangle size={15} />
          </div>
          <strong className="kpi-value">
            {totals?.alert_orders || 0}{' '}
            <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>
              / รอ {totals?.pending_orders || 0}
            </span>
          </strong>
          <span className="kpi-sub">
            ไม่สำเร็จ {totals?.failed_orders || 0} · คืนเงิน {totals?.refunded_orders || 0}
          </span>
        </div>
      </div>

      {/* Segmented Section Switcher */}
      <div className="seg-tabs" role="tablist" aria-label="มุมมองแดชบอร์ด">
        {(
          [
            ['charts', 'กราฟ & Funnel'],
            ['rankings', 'กรอบ & จุดขายดี'],
            ['orders', `ออเดอร์ (${data?.recent.length || 0})`],
            ['security', `ภาพหน้าตู้ (${data?.securitySnapshotCount || 0})`],
            ['all', 'ดูทั้งหมด'],
          ] as Array<[OverviewSection, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={section === key}
            className={`seg-tab ${section === key ? 'active' : ''}`}
            onClick={() => {
              setSection(key);
              if (key === 'security') setShowSnapshots(true);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {/* Row 1 Charts: Daily Trend + Peak Hours 24h */}
      {showCharts && (
        <div className="analytics-grid">
          <div className="card">
            <div className="between" style={{ marginBottom: 10 }}>
              <div>
                <h2 style={{ marginBottom: 2 }}>แนวโน้มรายวัน (เวลาไทย UTC+7)</h2>
                <span className="muted">เปรียบเทียบยอดขาย ออเดอร์ Walk-in และยอดดาวน์โหลดไฟล์</span>
              </div>
              <div className="preset-pills">
                {(
                  [
                    ['gross_satang', 'ยอดขาย (฿)'],
                    ['paid_orders', 'ออเดอร์'],
                    ['walkin_sessions', 'Walk-in'],
                    ['downloads', 'ดาวน์โหลด'],
                  ] as Array<[DailyMetric, string]>
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    className={`preset-pill ${dailyMetric === m ? 'active' : ''}`}
                    onClick={() => setDailyMetric(m)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {dailySeries.length === 0 ? (
              <div className="chart-empty">ยังไม่มีข้อมูลในช่วงเวลาที่เลือก</div>
            ) : (
              <div className="chart-box">
                <svg
                  className="chart-svg"
                  viewBox={`0 0 ${Math.max(420, dailySeries.length * 54)} 210`}
                  role="img"
                  aria-label="กราฟแนวโน้มรายวัน"
                >
                  {dailySeries.map((d, idx) => {
                    const val = d[dailyMetric] || 0;
                    const barMaxH = 142;
                    const h = val > 0 ? Math.max(6, Math.round((val / dailyMax) * barMaxH)) : 2;
                    const slotW = Math.max(420, dailySeries.length * 54) / dailySeries.length;
                    const barW = Math.min(34, Math.max(12, slotW - 14));
                    const x = idx * slotW + (slotW - barW) / 2;
                    const y = 172 - h;
                    const labelVal =
                      dailyMetric === 'gross_satang'
                        ? val >= 100
                          ? `฿${Math.round(val / 100).toLocaleString('th-TH')}`
                          : '0'
                        : String(val);
                    const fill =
                      dailyMetric === 'gross_satang'
                        ? '#e11d48'
                        : dailyMetric === 'paid_orders'
                          ? '#10b981'
                          : dailyMetric === 'walkin_sessions'
                            ? '#6366f1'
                            : '#f59e0b';
                    return (
                      <g key={d.date}>
                        <title>{`${d.date}: ยอดขาย ${formatBaht(d.gross_satang)} | ออเดอร์ ${d.paid_orders} | Walk-in ${d.walkin_sessions} | ดาวน์โหลด ${d.downloads}`}</title>
                        <rect
                          x={x}
                          y={y}
                          width={barW}
                          height={h}
                          rx={5}
                          fill={fill}
                          opacity={val > 0 ? 0.92 : 0.2}
                        />
                        {val > 0 && (
                          <text
                            x={x + barW / 2}
                            y={y - 6}
                            textAnchor="middle"
                            fontSize="10"
                            fontWeight="700"
                            fill="#334155"
                          >
                            {labelVal}
                          </text>
                        )}
                        <text x={x + barW / 2} y={194} textAnchor="middle" fontSize="10" fill="#64748b">
                          {shortDateLabel(d.date)}
                        </text>
                      </g>
                    );
                  })}
                  <line
                    x1="0"
                    y1="173"
                    x2={Math.max(420, dailySeries.length * 54)}
                    y2="173"
                    stroke="#e2e8f0"
                    strokeWidth="1"
                  />
                </svg>
              </div>
            )}
          </div>

          <div className="card">
            <div className="between" style={{ marginBottom: 10 }}>
              <div>
                <h2 style={{ marginBottom: 2 }}>
                  <Clock size={16} style={{ verticalAlign: 'text-bottom', marginRight: 5 }} />
                  ช่วงเวลาขายดี 24 ชม. (Peak Hours)
                </h2>
                <span className="muted">
                  {peakHour
                    ? `ช่วงพีคสุด: ${peakHour.label} (${peakHour.paid_orders} ออเดอร์ · Walk-in ${peakHour.walkin_sessions})`
                    : 'แสดงการกระจายตัวของลูกค้าตามชั่วโมง (UTC+7)'}
                </span>
              </div>
              <div className="row" style={{ fontSize: 11, color: 'var(--muted)' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: '#e11d48' }} /> จ่ายแล้ว
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 8, height: 8, borderRadius: 2, background: '#c7d2fe' }} /> Walk-in
                </span>
              </div>
            </div>

            <div className="chart-box">
              <svg
                className="chart-svg"
                viewBox="0 0 480 210"
                role="img"
                aria-label="กราฟช่วงเวลาขายดี 24 ชั่วโมง"
              >
                {hourlySeries.map((h) => {
                  const slotW = 480 / 24;
                  const x = h.hour * slotW + 2;
                  const walkinH =
                    h.walkin_sessions > 0
                      ? Math.max(4, Math.round((h.walkin_sessions / hourlyMax) * 145))
                      : 0;
                  const paidH =
                    h.paid_orders > 0 ? Math.max(5, Math.round((h.paid_orders / hourlyMax) * 145)) : 0;
                  return (
                    <g key={h.hour}>
                      <title>{`${h.label} น.: ชำระแล้ว ${h.paid_orders} ออเดอร์ (${formatBaht(h.gross_satang)}) | Walk-in ${h.walkin_sessions}`}</title>
                      <rect
                        x={x}
                        y={172 - Math.max(walkinH, 2)}
                        width={slotW - 4}
                        height={Math.max(walkinH, 2)}
                        rx={3}
                        fill="#c7d2fe"
                        opacity={walkinH > 0 ? 0.85 : 0.25}
                      />
                      {paidH > 0 && (
                        <rect
                          x={x + 2}
                          y={172 - paidH}
                          width={Math.max(4, slotW - 8)}
                          height={paidH}
                          rx={3}
                          fill="#e11d48"
                        />
                      )}
                      {h.hour % 3 === 0 && (
                        <text
                          x={x + (slotW - 4) / 2}
                          y={194}
                          textAnchor="middle"
                          fontSize="10"
                          fill="#64748b"
                        >
                          {String(h.hour).padStart(2, '0')}
                        </text>
                      )}
                    </g>
                  );
                })}
                <line x1="0" y1="173" x2="480" y2="173" stroke="#e2e8f0" strokeWidth="1" />
              </svg>
            </div>
          </div>
        </div>
      )}

      {/* Row 2: Top Selling Frames + Walk-in Conversion Funnel */}
      {(showRankings || showCharts) && (
        <div className={section === 'all' ? 'analytics-grid' : 'stack'}>
          {showRankings && (
            <div className="card">
              <div className="between" style={{ marginBottom: 12 }}>
                <div>
                  <h2 style={{ marginBottom: 2 }}>
                    <Flame
                      size={16}
                      style={{ verticalAlign: 'text-bottom', marginRight: 5, color: '#e11d48' }}
                    />
                    อันดับกรอบรูปขายดี (Top Selling Frames)
                  </h2>
                  <span className="muted">เรียงตามยอดขายสุทธิในช่วงวันที่เลือก</span>
                </div>
                {topCategories.length > 0 && (
                  <div className="row" style={{ gap: 6 }}>
                    {topCategories.slice(0, 4).map((c) => (
                      <span key={c.category_id} className="badge">
                        {c.category_name}: {formatBaht(c.gross_satang)} ({c.paid_orders})
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {topFrames.length === 0 ? (
                <div className="chart-empty">ยังไม่มียอดขายกรอบรูปในช่วงเวลาที่เลือก</div>
              ) : (
                <div className="rank-list">
                  {topFrames.slice(0, 8).map((f, idx) => {
                    const metric = f.gross_satang || f.paid_orders;
                    const pct = Math.max(4, Math.round((metric / maxFrameGross) * 100));
                    return (
                      <div key={`${f.frame_id}-${idx}`} className="rank-item">
                        <div className="rank-head">
                          <div className="rank-title">
                            <span className={`rank-num ${idx < 3 ? 'top' : ''}`}>{idx + 1}</span>
                            <span
                              style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                            >
                              {f.frame_name}
                            </span>
                            <span className="badge">{f.category_name}</span>
                          </div>
                          <div style={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                            <strong>{formatBaht(f.gross_satang)}</strong>{' '}
                            <span className="muted">
                              · {f.paid_orders} ออเดอร์
                              {f.extra_prints > 0 ? ` (+${f.extra_prints} ใบเพิ่ม)` : ''}
                            </span>
                          </div>
                        </div>
                        <div className="rank-bar-track">
                          <div className="rank-bar-fill" style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {showCharts && (
            <div className="card">
              <div className="between" style={{ marginBottom: 12 }}>
                <div>
                  <h2 style={{ marginBottom: 2 }}>
                    <Users
                      size={16}
                      style={{ verticalAlign: 'text-bottom', marginRight: 5, color: '#4f46e5' }}
                    />
                    Walk-in & อัตราเปลี่ยนเป็นลูกค้า (Funnel)
                  </h2>
                  <span className="muted">ติดตามลูกค้าที่เข้ามาเล่น / ไม่ชำระเงินในแต่ละขั้นตอน</span>
                </div>
                <span className={`badge ${(funnel?.conversion_rate_pct || 0) >= 35 ? 'ok' : 'warn'}`}>
                  Conversion {funnel?.conversion_rate_pct || 0}%
                </span>
              </div>

              <div className="rank-list">
                {[
                  {
                    label: '1. กดเริ่มใช้งานหน้าแรก (Walk-in)',
                    value: funnel?.sessions_started || 0,
                    cls: 'indigo',
                  },
                  {
                    label: '2. เลือกกรอบรูปแล้ว',
                    value: funnel?.frames_selected || 0,
                    cls: 'indigo',
                  },
                  {
                    label: '3. เปิดหน้าชำระเงิน / แสดง QR',
                    value: funnel?.payment_started || 0,
                    cls: 'indigo',
                  },
                  {
                    label: '4. ชำระเงินสำเร็จ (Paid)',
                    value: funnel?.payment_paid || 0,
                    cls: '',
                  },
                  {
                    label: '5. ถ่ายเสร็จและอัปโหลดไฟล์สำเร็จ',
                    value: funnel?.session_completed || 0,
                    cls: 'emerald',
                  },
                ].map((step) => {
                  const pct = Math.round((step.value / funnelMax) * 100);
                  return (
                    <div key={step.label} className="rank-item">
                      <div className="rank-head">
                        <span>{step.label}</span>
                        <strong style={{ fontVariantNumeric: 'tabular-nums' }}>
                          {step.value} <span className="muted">({pct}%)</span>
                        </strong>
                      </div>
                      <div className="rank-bar-track">
                        <div
                          className={`rank-bar-fill ${step.cls}`}
                          style={{ width: `${step.value > 0 ? Math.max(4, pct) : 0}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="funnel-summary-grid">
                <div className="funnel-mini">
                  <strong>{funnel?.abandoned_count || 0}</strong>
                  <span>เข้ามากดแต่ไม่จ่าย</span>
                </div>
                <div className="funnel-mini">
                  <strong>{funnel?.payment_canceled || 0}</strong>
                  <span>กดยกเลิกหน้าจ่าย</span>
                </div>
                <div className="funnel-mini">
                  <strong>{funnel?.payment_expired || 0}</strong>
                  <span>QR หมดเวลาชำระ</span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Row 3: Location & Booth Ranking */}
      {showRankings && (
        <div className="card">
          <div className="between" style={{ marginBottom: 10 }}>
            <div>
              <h2 style={{ marginBottom: 2 }}>
                <MapPin
                  size={16}
                  style={{ verticalAlign: 'text-bottom', marginRight: 5, color: '#e11d48' }}
                />
                อันดับจุดตั้ง / เครื่องบูธขายดี ({data?.booths.length || 0} เครื่อง)
              </h2>
              <span className="muted">เรียงตามยอดขายสูงสุด พร้อมอัตราปิดการขายและยอดดาวน์โหลดต่อจุด</span>
            </div>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>อันดับ</th>
                  <th>เครื่อง / จุดตั้ง</th>
                  <th>ออนไลน์</th>
                  <th>ฮาร์ดแวร์</th>
                  <th className="num">Walk-in</th>
                  <th className="num">ปิดการขาย</th>
                  <th className="num">ออเดอร์</th>
                  <th className="num">ดาวน์โหลด</th>
                  <th className="num">เฉลี่ย/บิล</th>
                  <th className="num">ยอดขายสุทธิ</th>
                </tr>
              </thead>
              <tbody>
                {(data?.booths || []).map((b, idx) => {
                  const online = Boolean(
                    b.last_seen_at && Date.now() - new Date(b.last_seen_at).getTime() < 90_000,
                  );
                  return (
                    <tr key={b.id}>
                      <td>
                        <span className={`rank-num ${idx < 3 ? 'top' : ''}`}>{idx + 1}</span>
                      </td>
                      <td>
                        <strong>{b.name}</strong> <span className="muted">({b.id})</span>
                        {b.location && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            จุดตั้ง: {b.location}
                          </div>
                        )}
                      </td>
                      <td>
                        <span className={`badge ${!b.enabled ? 'danger' : online ? 'ok' : 'warn'}`}>
                          {!b.enabled ? 'ปิดใช้งาน' : online ? 'ออนไลน์' : 'ออฟไลน์'}
                        </span>
                      </td>
                      <td className="muted">
                        <div>
                          กล้อง: {b.hardwareStatus?.cameraReady ? 'พร้อม' : '—'} · ปริ้น:{' '}
                          {b.hardwareStatus?.printerReady ? 'พร้อม' : '—'}
                        </div>
                        <CfTunnelBadge cf={b.hardwareStatus?.cloudflareTunnel} compact />
                      </td>
                      <td className="num">{b.walkin_sessions || 0}</td>
                      <td className="num">{b.walkin_sessions ? `${b.conversion_rate_pct || 0}%` : '—'}</td>
                      <td className="num">
                        {b.paid_orders} <span className="muted">/ จบ {b.completed_sessions}</span>
                      </td>
                      <td className="num">{b.total_downloads || 0}</td>
                      <td className="num">{formatBaht(b.avg_order_satang || 0)}</td>
                      <td className="num">
                        <strong>{formatBaht(b.gross_satang)}</strong>
                      </td>
                    </tr>
                  );
                })}
                {data && data.booths.length === 0 && (
                  <tr>
                    <td colSpan={10} className="muted">
                      ยังไม่มีเครื่องบูธที่ลงทะเบียน
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Row 4: Opt-in PDPA Security Snapshots Viewer */}
      {showSecurityCard && (
        <div className="card">
          <div className="between">
            <div>
              <h2 style={{ marginBottom: 2 }}>
                <Shield
                  size={16}
                  style={{ verticalAlign: 'text-bottom', marginRight: 5, color: '#0f766e' }}
                />
                ภาพบันทึกความปลอดภัยหน้าตู้ (Opt-in PDPA)
                <span className="badge" style={{ marginLeft: 8 }}>
                  {data?.securitySnapshotCount || 0} ภาพที่ยังไม่หมดอายุ
                </span>
              </h2>
              <span className="muted">
                บันทึกเฉพาะเครื่องที่เปิดใช้งานในแท็บ &quot;เครื่องบูธ &amp; ธีม&quot; (มีข้อความแจ้งลูกค้าหน้าตู้
                และลบอัตโนมัติตามกำหนดเวลา)
              </span>
            </div>
            <div className="row">
              {showSnapshots && (
                <button
                  type="button"
                  className="secondary sm"
                  onClick={loadSnapshots}
                  disabled={snapshotsLoading}
                >
                  <RefreshCw size={12} className={snapshotsLoading ? 'spin' : ''} /> รีเฟรชภาพ
                </button>
              )}
              <button
                type="button"
                className={showSnapshots ? 'secondary' : ''}
                onClick={() => setShowSnapshots((v) => !v)}
              >
                <Camera size={14} /> {showSnapshots ? 'ซ่อนแกลเลอรี' : 'เปิดดูภาพบันทึกความปลอดภัย'}
              </button>
            </div>
          </div>

          {showSnapshots && (
            <div>
              {snapshotsLoading ? (
                <div className="muted" style={{ padding: '16px 0' }}>
                  กำลังโหลดภาพบันทึกความปลอดภัย...
                </div>
              ) : snapshots.length === 0 ? (
                <div className="chart-empty" style={{ marginTop: 12, height: 110 }}>
                  ยังไม่มีภาพบันทึกความปลอดภัย (สามารถเปิดฟีเจอร์นี้ได้ที่แท็บ &quot;เครื่องบูธ &amp; ธีม&quot; หัวข้อ 6)
                </div>
              ) : (
                <div className="snapshot-grid">
                  {snapshots.map((snap) => (
                    <div key={snap.id} className="snapshot-card">
                      <img
                        src={snap.imageUrl}
                        alt={`${snap.booth_name} - ${triggerLabel(snap.trigger)}`}
                        className="snapshot-thumb"
                        onClick={() => setZoomedSnapshot(snap)}
                      />
                      <div className="snapshot-meta">
                        <div className="between">
                          <span className={`badge ${snap.trigger === 'payment_abandoned' ? 'warn' : 'ok'}`}>
                            {triggerLabel(snap.trigger)}
                          </span>
                          <button
                            type="button"
                            className="sm danger"
                            onClick={() => deleteSnapshot(snap.id)}
                            title="ลบภาพนี้ทันที"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                        <strong>{snap.booth_name}</strong>
                        <span className="muted">บันทึก: {formatDateTimeTh(snap.created_at)}</span>
                        <span className="muted">ลบอัตโนมัติ: {formatDateTimeTh(snap.expires_at)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Row 5: Recent Orders */}
      {showOrders && (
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
                  <th>เซสชัน / ดาวน์โหลด</th>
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
                      {o.discount_amount > 0 && (
                        <div className="muted">ลด {formatBaht(o.discount_amount)}</div>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${o.payment_status}`}>{o.payment_status}</span>
                    </td>
                    <td>
                      <span className={`badge ${o.fulfillment_status}`}>{o.fulfillment_status}</span>
                      {o.print_status && <span className="muted"> · print:{o.print_status}</span>}
                      {((o.portal_views || 0) > 0 || (o.download_count || 0) > 0) && (
                        <div
                          className="muted"
                          style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}
                        >
                          <Eye size={11} /> {o.portal_views || 0} · <Download size={11} />{' '}
                          {o.download_count || 0}
                        </div>
                      )}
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
      )}

      {/* Snapshot Zoom Modal */}
      {zoomedSnapshot && (
        <div className="modal-backdrop" onClick={() => setZoomedSnapshot(null)}>
          <div className="modal stack" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 680 }}>
            <div className="between">
              <h2 style={{ margin: 0 }}>
                {zoomedSnapshot.booth_name} — {triggerLabel(zoomedSnapshot.trigger)}
              </h2>
              <button type="button" className="sm secondary" onClick={() => setZoomedSnapshot(null)}>
                ปิด
              </button>
            </div>
            <img
              src={zoomedSnapshot.imageUrl}
              alt={zoomedSnapshot.booth_name}
              style={{ width: '100%', borderRadius: 10, background: '#0f172a' }}
            />
            <div className="between muted">
              <span>เวลาบันทึก: {formatDateTimeTh(zoomedSnapshot.created_at)}</span>
              <span>ลบอัตโนมัติ: {formatDateTimeTh(zoomedSnapshot.expires_at)}</span>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="danger sm" onClick={() => deleteSnapshot(zoomedSnapshot.id)}>
                <Trash2 size={13} /> ลบภาพนี้ทันที
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
