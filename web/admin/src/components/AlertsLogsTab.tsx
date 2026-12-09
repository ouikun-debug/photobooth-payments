import { FormEvent, useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  Camera,
  CheckCircle2,
  Cpu,
  Download,
  Printer,
  RefreshCw,
  Send,
  Smartphone,
  Wrench,
} from 'lucide-react';
import { adminApi } from '../api';
import { RemoteRemediationBar } from './RemoteRemediationBar';
import { isBoothOnline } from '../../../shared/boothOnline';
import { formatDateTimeTh, localDateInputValue } from '../../../shared/format';
import type {
  AlertConfigResponse,
  BoothEventRecord,
  BoothHardwareStatus,
  BoothIncident,
  FunnelSummary,
  RemoteCommandRecord,
} from '../../../shared/types';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function severityBadgeStyle(sev: string) {
  if (sev === 'critical') return { background: '#fee2e2', color: '#991b1b', borderColor: '#fca5a5' };
  if (sev === 'error') return { background: '#ffedd5', color: '#9a3412', borderColor: '#fdba74' };
  if (sev === 'warn') return { background: '#fef3c7', color: '#92400e', borderColor: '#fcd34d' };
  return { background: '#e0f2fe', color: '#075985', borderColor: '#7dd3fc' };
}

interface BoothSimple {
  id: string;
  name: string;
  location?: string;
  online?: boolean;
  last_seen_at?: string | null;
  hardwareStatus?: BoothHardwareStatus | null;
  latestRemoteCommand?: RemoteCommandRecord | null;
}

export function AlertsLogsTab({ onOpenCountChange }: { onOpenCountChange?: (n: number) => void }) {
  const [subView, setSubView] = useState<'incidents' | 'hardware' | 'logs' | 'funnel' | 'channels'>(
    'incidents',
  );
  const [booths, setBooths] = useState<BoothSimple[]>([]);
  const [selectedBoothId, setSelectedBoothId] = useState('');
  const [fromDate, setFromDate] = useState(() => localDateInputValue(-6));
  const [toDate, setToDate] = useState(() => localDateInputValue(0));

  // Incidents state
  const [incidentFilter, setIncidentFilter] = useState<'active' | 'resolved' | 'all'>('active');
  const [incidents, setIncidents] = useState<BoothIncident[]>([]);
  const [openCount, setOpenCount] = useState(0);
  const [editingIncident, setEditingIncident] = useState<BoothIncident | null>(null);
  const [resolutionNote, setResolutionNote] = useState('');
  const [resolveStatus, setResolveStatus] = useState<'acknowledged' | 'resolved'>('resolved');

  // Event logs state
  const [events, setEvents] = useState<BoothEventRecord[]>([]);
  const [catFilter, setCatFilter] = useState('');
  const [sevFilter, setSevFilter] = useState('');
  const [searchText, setSearchText] = useState('');

  // Funnel state
  const [funnel, setFunnel] = useState<FunnelSummary | null>(null);

  // Alert channels & iOS Push state
  const [alertCfg, setAlertCfg] = useState<AlertConfigResponse | null>(null);
  const [lineToken, setLineToken] = useState('');
  const [lineTargetId, setLineTargetId] = useState('');
  const [pushoverAppToken, setPushoverAppToken] = useState('');
  const [pushoverUserKey, setPushoverUserKey] = useState('');
  const [ntfyUrl, setNtfyUrl] = useState('');
  const [notifyHardware, setNotifyHardware] = useState(true);
  const [notifyOffline, setNotifyOffline] = useState(true);
  const [notifyPayment, setNotifyPayment] = useState(true);
  const [notifyPaperLow, setNotifyPaperLow] = useState(true);
  const [cooldownMinutes, setCooldownMinutes] = useState('15');
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushSupported, setPushSupported] = useState(false);

  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const isIosSafariNonStandalone =
    typeof window !== 'undefined' &&
    /iPad|iPhone|iPod/.test(navigator.userAgent) &&
    !(window.navigator as unknown as { standalone?: boolean }).standalone &&
    !window.matchMedia('(display-mode: standalone)').matches;

  const loadBooths = useCallback(async () => {
    try {
      const res = await adminApi<BoothSimple[] | { booths: BoothSimple[] }>('/api/admin/booths');
      setBooths(Array.isArray(res) ? res : res.booths || []);
    } catch {
      // ignore
    }
  }, []);

  const loadIncidents = useCallback(async () => {
    const qs = new URLSearchParams({ status: incidentFilter });
    if (selectedBoothId) qs.set('boothId', selectedBoothId);
    const res = await adminApi<{ openCount: number; incidents: BoothIncident[] }>(
      `/api/admin/telemetry/incidents?${qs.toString()}`,
    );
    setIncidents(res.incidents || []);
    setOpenCount(res.openCount || 0);
    onOpenCountChange?.(res.openCount || 0);
  }, [incidentFilter, selectedBoothId, onOpenCountChange]);

  const loadEvents = useCallback(async () => {
    const qs = new URLSearchParams({ from: fromDate, to: toDate, limit: '200' });
    if (selectedBoothId) qs.set('boothId', selectedBoothId);
    if (catFilter) qs.set('category', catFilter);
    if (sevFilter) qs.set('severity', sevFilter);
    if (searchText.trim()) qs.set('q', searchText.trim());
    const res = await adminApi<{ events: BoothEventRecord[] }>(
      `/api/admin/telemetry/events?${qs.toString()}`,
    );
    setEvents(res.events || []);
  }, [fromDate, toDate, selectedBoothId, catFilter, sevFilter, searchText]);

  const loadFunnel = useCallback(async () => {
    const qs = new URLSearchParams({ from: fromDate, to: toDate });
    if (selectedBoothId) qs.set('boothId', selectedBoothId);
    const res = await adminApi<FunnelSummary>(`/api/admin/telemetry/funnel?${qs.toString()}`);
    setFunnel(res);
  }, [fromDate, toDate, selectedBoothId]);

  const loadAlertConfig = useCallback(async () => {
    const cfg = await adminApi<AlertConfigResponse>('/api/admin/alerts/config');
    setAlertCfg(cfg);
    setLineTargetId(cfg.lineTargetId || '');
    setPushoverUserKey(cfg.pushoverUserKey || '');
    setNtfyUrl(cfg.ntfyUrl || '');
    setNotifyHardware(cfg.notifyHardware);
    setNotifyOffline(cfg.notifyOffline);
    setNotifyPayment(cfg.notifyPayment);
    setNotifyPaperLow(cfg.notifyPaperLow);
    setCooldownMinutes(String(cfg.cooldownMinutes || 15));
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await Promise.all([loadBooths(), loadIncidents(), loadEvents(), loadFunnel(), loadAlertConfig()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลแจ้งเตือนไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, [loadBooths, loadIncidents, loadEvents, loadFunnel, loadAlertConfig]);

  useEffect(() => {
    void loadBooths();
    void refreshAll();
  }, [loadBooths, refreshAll]);

  // Check Web Push / iOS PWA Push support & current subscription
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    setPushSupported(supported);
    if (!supported) return;
    navigator.serviceWorker
      .register('/sw.js')
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => setPushSubscribed(Boolean(sub)))
      .catch(() => {});
  }, []);

  async function handleEnablePush() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        throw new Error('ไม่ได้รับสิทธิ์แจ้งเตือนจากเบราว์เซอร์/iOS กรุณาเปิดอนุญาตการแจ้งเตือน');
      }
      const reg = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      const { publicKey } = await adminApi<{ publicKey: string }>('/api/admin/push/vapid-key');
      const existing = await reg.pushManager.getSubscription();
      const subscription =
        existing ||
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(publicKey),
        }));
      await adminApi('/api/admin/push/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
      setPushSubscribed(true);
      setNotice('เปิดรับการแจ้งเตือน Push บนอุปกรณ์นี้สำเร็จแล้ว!');
      await loadAlertConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ไม่สามารถเปิด Push Notification ได้');
    } finally {
      setBusy(false);
    }
  }

  async function handleDisablePush() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const reg = await navigator.serviceWorker.getRegistration('/sw.js');
      const sub = await reg?.pushManager.getSubscription();
      if (sub) {
        await adminApi('/api/admin/push/subscribe', {
          method: 'DELETE',
          body: JSON.stringify({ endpoint: sub.endpoint }),
        }).catch(() => {});
        await sub.unsubscribe();
      }
      setPushSubscribed(false);
      setNotice('ปิดการแจ้งเตือน Push บนอุปกรณ์นี้แล้ว');
      await loadAlertConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ปิด Push Notification ไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveAlertConfig(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await adminApi('/api/admin/alerts/config', {
        method: 'PUT',
        body: JSON.stringify({
          lineChannelToken: lineToken.trim() || undefined,
          lineTargetId: lineTargetId.trim(),
          pushoverAppToken: pushoverAppToken.trim() || undefined,
          pushoverUserKey: pushoverUserKey.trim(),
          ntfyUrl: ntfyUrl.trim(),
          notifyHardware,
          notifyOffline,
          notifyPayment,
          notifyPaperLow,
          cooldownMinutes: Number(cooldownMinutes) || 15,
        }),
      });
      setLineToken('');
      setPushoverAppToken('');
      setNotice('บันทึกช่องทางการแจ้งเตือนเรียบร้อยแล้ว');
      await loadAlertConfig();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'บันทึกช่องทางการแจ้งเตือนไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleSendTestAlert() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi<{
        ok: boolean;
        result: {
          line: { sent?: boolean; error?: string; skipped?: boolean };
          webPush: { sent: number; errors: string[] };
          pushover: { sent?: boolean; error?: string; skipped?: boolean };
          ntfy: { sent?: boolean; error?: string; skipped?: boolean };
        };
      }>('/api/admin/alerts/test', { method: 'POST', body: '{}' });
      const parts = [];
      if (res.result.webPush.sent > 0)
        parts.push(`iOS/Browser Push ส่งสำเร็จ ${res.result.webPush.sent} เครื่อง`);
      if (res.result.line.sent) parts.push('LINE ส่งสำเร็จ');
      if (res.result.line.error) parts.push(`LINE ล้มเหลว (${res.result.line.error})`);
      if (res.result.pushover.sent) parts.push('Pushover ส่งสำเร็จ');
      if (res.result.ntfy.sent) parts.push('ntfy ส่งสำเร็จ');
      setNotice(parts.length > 0 ? parts.join(' · ') : 'ยังไม่ได้เปิดช่องทางแจ้งเตือนใดๆ');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ส่งข้อความทดสอบไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveIncidentUpdate(e: FormEvent) {
    e.preventDefault();
    if (!editingIncident) return;
    setBusy(true);
    setError(null);
    try {
      await adminApi(`/api/admin/telemetry/incidents/${encodeURIComponent(editingIncident.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: resolveStatus, resolutionNote }),
      });
      setEditingIncident(null);
      setResolutionNote('');
      setNotice('อัปเดตสถานะและบันทึกวิธีแก้ปัญหาเรียบร้อยแล้ว');
      await loadIncidents();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตสถานะไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  function exportEventsUrl(format: 'csv' | 'json') {
    const qs = new URLSearchParams({ from: fromDate, to: toDate, format });
    if (selectedBoothId) qs.set('boothId', selectedBoothId);
    if (catFilter) qs.set('category', catFilter);
    if (sevFilter) qs.set('severity', sevFilter);
    if (searchText.trim()) qs.set('q', searchText.trim());
    return `/api/admin/telemetry/events/export?${qs.toString()}`;
  }

  return (
    <div className="stack">
      {/* Sub-navigation & Filters */}
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <button
              type="button"
              className={subView === 'incidents' ? '' : 'secondary'}
              onClick={() => setSubView('incidents')}
            >
              <AlertTriangle size={14} /> ปัญหาหน้าตู้ ({openCount})
            </button>
            <button
              type="button"
              className={subView === 'hardware' ? '' : 'secondary'}
              onClick={() => setSubView('hardware')}
            >
              <Cpu size={14} /> ฮาร์ดแวร์ &amp; กล้อง
            </button>
            <button
              type="button"
              className={subView === 'logs' ? '' : 'secondary'}
              onClick={() => setSubView('logs')}
            >
              <Wrench size={14} /> ประวัติ Log ทั้งหมด
            </button>
            <button
              type="button"
              className={subView === 'funnel' ? '' : 'secondary'}
              onClick={() => setSubView('funnel')}
            >
              UX Funnel &amp; สถิติ Error
            </button>
            <button
              type="button"
              className={subView === 'channels' ? '' : 'secondary'}
              onClick={() => setSubView('channels')}
            >
              <Bell size={14} /> ตั้งค่าแจ้งเตือน (iOS / LINE)
            </button>
          </div>

          <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
            <select value={selectedBoothId} onChange={(e) => setSelectedBoothId(e.target.value)}>
              <option value="">ทุกเครื่องบูธ</option>
              {booths.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name} ({b.id})
                </option>
              ))}
            </select>
            <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
            <input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} />
            <button
              type="button"
              className="secondary sm"
              onClick={() => void refreshAll()}
              disabled={loading}
            >
              <RefreshCw size={14} /> {loading ? 'กำลังโหลด...' : 'รีเฟรช'}
            </button>
          </div>
        </div>
        {error && (
          <div className="banner error" style={{ marginTop: 10, marginBottom: 0 }}>
            {error}
          </div>
        )}
        {notice && (
          <div className="banner ok" style={{ marginTop: 10, marginBottom: 0 }}>
            {notice}
          </div>
        )}
      </div>

      {/* VIEW 1: INCIDENTS & RESOLUTION PLAYBOOK */}
      {subView === 'incidents' && (
        <div className="card stack">
          <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
            <div>
              <h2 style={{ margin: 0 }}>ศูนย์รวมปัญหาหน้างาน (Hardware, กล้อง, เน็ต, การจ่ายเงิน)</h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                ปัญหาเครื่องพิมพ์ทำงานแบบ <strong>Warn-Only</strong> (ไม่บล็อกลูกค้าถ่ายรูปและรับไฟล์ QR)
                และจะปิดงานอัตโนมัติเมื่อเครื่องกลับมาปกติ
              </p>
            </div>
            <select
              value={incidentFilter}
              onChange={(e) => setIncidentFilter(e.target.value as 'active' | 'resolved' | 'all')}
            >
              <option value="active">ปัญหาที่ยังไม่ปิด ({openCount})</option>
              <option value="resolved">แก้ไขแล้ว (บันทึกประสบการณ์หน้างาน)</option>
              <option value="all">ทั้งหมด</option>
            </select>
          </div>

          {incidents.length === 0 ? (
            <div className="muted" style={{ padding: 24, textAlign: 'center' }}>
              <CheckCircle2 size={28} style={{ color: '#10b981', marginBottom: 6 }} />
              <div>ไม่พบปัญหาค้างในเงื่อนไขที่เลือก ทุกตู้ทำงานปกติ</div>
            </div>
          ) : (
            <div className="stack">
              {incidents.map((inc) => (
                <div
                  key={inc.id}
                  style={{
                    border: '1px solid #e2e8f0',
                    borderRadius: 10,
                    padding: 14,
                    display: 'grid',
                    gap: 8,
                  }}
                >
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <span
                        className="badge"
                        style={{
                          ...severityBadgeStyle(inc.severity),
                          border: '1px solid',
                          fontWeight: 700,
                        }}
                      >
                        {inc.severity.toUpperCase()}
                      </span>
                      <strong>{inc.title}</strong>
                      <span className="muted">
                        · {inc.boothName} ({inc.boothId})
                      </span>
                      {inc.occurrenceCount > 1 && (
                        <span className="badge">เกิดซ้ำ {inc.occurrenceCount} ครั้ง</span>
                      )}
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="badge">
                        {inc.status === 'open'
                          ? 'ยังไม่รับเรื่อง'
                          : inc.status === 'acknowledged'
                            ? 'กำลังแก้ไข'
                            : 'แก้ไขแล้ว'}
                      </span>
                      <button
                        type="button"
                        className="secondary sm"
                        onClick={() => {
                          setEditingIncident(inc);
                          setResolutionNote(inc.resolutionNote || '');
                          setResolveStatus(inc.status === 'open' ? 'resolved' : 'resolved');
                        }}
                      >
                        บันทึกวิธีแก้ / ปิดงาน
                      </button>
                    </div>
                  </div>
                  <div style={{ fontSize: 13 }}>{inc.message || inc.code}</div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    พบครั้งแรก: {formatDateTimeTh(inc.firstSeenAt)} · ล่าสุด: {formatDateTimeTh(inc.lastSeenAt)}
                    {inc.resolvedAt
                      ? ` · ปิดงานเมื่อ: ${formatDateTimeTh(inc.resolvedAt)} (${inc.resolvedBy || ''})`
                      : ''}
                  </div>
                  {inc.resolutionNote && (
                    <div
                      style={{
                        background: '#f8fafc',
                        borderLeft: '3px solid #0f766e',
                        padding: '6px 10px',
                        fontSize: 13,
                      }}
                    >
                      <strong>บันทึกประสบการณ์/วิธีแก้:</strong> {inc.resolutionNote}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 1.5: HARDWARE INVENTORY & CAMERA-CONFLICT DIAGNOSTICS */}
      {subView === 'hardware' && (
        <div className="stack">
          <div className="card">
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                <h3 style={{ margin: 0 }}>สถานะกล้อง เครื่องพิมพ์ และโปรแกรมแย่งกล้องของแต่ละตู้</h3>
                <p className="muted" style={{ margin: '4px 0 0', fontSize: 13 }}>
                  ระบบสแกนอัตโนมัติทุกครั้งที่เปิดเครื่อง หลังอัปเดต OTA ทุก 15 นาที และเมื่อเกิด Error กล้อง — ไม่ต้องเปิด
                  PowerShell เอง
                </p>
              </div>
              <button
                type="button"
                className="secondary sm"
                onClick={() => {
                  setCatFilter('system');
                  setSearchText('hardware_scan');
                  setSubView('logs');
                }}
              >
                <Wrench size={14} /> ดูประวัติ Log สแกนย้อนหลัง
              </button>
            </div>
          </div>

          {booths
            .filter((b) => !selectedBoothId || b.id === selectedBoothId)
            .map((booth) => {
              const inv = booth.hardwareStatus?.hardwareInventory;
              const conflicts = inv?.conflictProcesses || [];
              const diagnosis = inv?.diagnosis || [];
              const isOnline = Boolean(booth.online) || isBoothOnline(booth.last_seen_at);
              return (
                <div key={booth.id} className="card stack">
                  <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 16 }}>{booth.name}</strong>
                      <code style={{ fontSize: 12 }}>{booth.id}</code>
                      {booth.location && (
                        <span className="muted" style={{ fontSize: 13 }}>
                          · {booth.location}
                        </span>
                      )}
                      <span
                        className="badge"
                        style={
                          isOnline
                            ? { background: '#dcfce7', color: '#166534', borderColor: '#86efac' }
                            : { background: '#f1f5f9', color: '#475569', borderColor: '#cbd5e1' }
                        }
                      >
                        {isOnline ? 'ออนไลน์' : 'ออฟไลน์'}
                      </span>
                      {booth.hardwareStatus?.bridgeVersion && (
                        <span className="badge">Bridge v{booth.hardwareStatus.bridgeVersion}</span>
                      )}
                    </div>
                    <span className="muted" style={{ fontSize: 12 }}>
                      {inv?.scannedAt
                        ? `สแกนล่าสุด: ${formatDateTimeTh(inv.scannedAt)}`
                        : 'ยังไม่ได้รับผลสแกนจากตู้นี้ (รออัปเดต/รีสตาร์ท Bridge)'}
                    </span>
                  </div>

                  <RemoteRemediationBar
                    boothId={booth.id}
                    boothName={booth.name}
                    latestCommand={booth.latestRemoteCommand}
                    lastDiagnostics={booth.hardwareStatus?.lastDiagnostics}
                    cloudflareTunnel={booth.hardwareStatus?.cloudflareTunnel}
                    onCommandQueued={(cmd) => {
                      setBooths((prev) =>
                        prev.map((item) =>
                          item.id === booth.id ? { ...item, latestRemoteCommand: cmd } : item,
                        ),
                      );
                    }}
                  />

                  {!inv ? (
                    <div className="muted" style={{ fontSize: 13 }}>
                      ตู้บูธนี้ยังไม่มีรายงานสแกนฮาร์ดแวร์ (จะส่งมาอัตโนมัติหลังอัปเดตเป็น Bridge เวอร์ชันล่าสุดและเปิดเครื่อง)
                    </div>
                  ) : (
                    <>
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                          gap: 10,
                        }}
                      >
                        <div
                          style={{
                            border: '1px solid var(--border)',
                            borderRadius: 10,
                            padding: '10px 12px',
                          }}
                        >
                          <div className="muted" style={{ fontSize: 12 }}>
                            <Camera size={12} style={{ verticalAlign: 'middle' }} /> กล้อง Webcam
                          </div>
                          <div style={{ fontSize: 20, fontWeight: 700 }}>{inv.cameras.webcamCount} ตัว</div>
                        </div>
                        <div
                          style={{
                            border: '1px solid var(--border)',
                            borderRadius: 10,
                            padding: '10px 12px',
                          }}
                        >
                          <div className="muted" style={{ fontSize: 12 }}>
                            <Camera size={12} style={{ verticalAlign: 'middle' }} /> กล้อง DSLR / USB
                          </div>
                          <div style={{ fontSize: 20, fontWeight: 700 }}>{inv.cameras.imagingCount} ตัว</div>
                          <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                            {inv.cameras.dslrProvider === 'headless'
                              ? 'เส้นทาง: headless :5514'
                              : inv.cameras.dslrProvider === 'digicamcontrol'
                                ? 'เส้นทาง: digiCam :5513'
                                : inv.cameras.dslrReady
                                  ? `เส้นทาง: ${inv.cameras.dslrProvider || inv.cameras.dslrMode}`
                                  : 'เส้นทาง DSLR: ยังไม่พร้อม'}
                          </div>
                        </div>
                        <div
                          style={{
                            border: '1px solid var(--border)',
                            borderRadius: 10,
                            padding: '10px 12px',
                          }}
                        >
                          <div className="muted" style={{ fontSize: 12 }}>
                            <Printer size={12} style={{ verticalAlign: 'middle' }} /> เครื่องพิมพ์จริง
                          </div>
                          <div style={{ fontSize: 20, fontWeight: 700 }}>
                            {inv.printers.physicalCount} เครื่อง
                            <span className="muted" style={{ fontSize: 12, fontWeight: 400 }}>
                              {' '}
                              (ทั้งหมด {inv.printers.totalCount})
                            </span>
                          </div>
                        </div>
                        <div
                          style={{
                            border: `1px solid ${conflicts.length > 0 ? '#fca5a5' : 'var(--border)'}`,
                            background: conflicts.length > 0 ? '#fef2f2' : 'transparent',
                            borderRadius: 10,
                            padding: '10px 12px',
                          }}
                        >
                          <div className="muted" style={{ fontSize: 12 }}>
                            <AlertTriangle size={12} style={{ verticalAlign: 'middle' }} /> โปรแกรมแย่งกล้อง
                          </div>
                          <div
                            style={{
                              fontSize: 20,
                              fontWeight: 700,
                              color: conflicts.length > 0 ? '#b91c1c' : '#15803d',
                            }}
                          >
                            {conflicts.length} โปรแกรม
                          </div>
                        </div>
                      </div>

                      {/* Plain-Thai Diagnosis Callouts */}
                      {diagnosis.length > 0 && (
                        <div className="stack" style={{ gap: 8 }}>
                          {diagnosis.map((d, idx) => (
                            <div
                              key={`${d.code}-${idx}`}
                              style={{
                                border: '1px solid',
                                borderRadius: 10,
                                padding: '10px 12px',
                                fontSize: 13,
                                ...severityBadgeStyle(d.severity),
                              }}
                            >
                              <div style={{ fontWeight: 700 }}>{d.title}</div>
                              <div style={{ marginTop: 2 }}>{d.detail}</div>
                              {d.fixHint && (
                                <div style={{ marginTop: 4 }}>
                                  <strong>วิธีแก้:</strong> {d.fixHint}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Device Breakdown */}
                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
                          gap: 12,
                          fontSize: 13,
                        }}
                      >
                        <div>
                          <strong>รายการกล้อง (โหมด {inv.cameraMode})</strong>
                          {inv.cameras.webcams.length === 0 &&
                          inv.cameras.imagingDevices.length === 0 &&
                          inv.cameras.browserCameras.length === 0 ? (
                            <div className="muted" style={{ marginTop: 4 }}>
                              ไม่พบอุปกรณ์กล้องในเครื่องนี้
                            </div>
                          ) : (
                            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                              {inv.cameras.webcams.map((c, i) => (
                                <li key={`w-${i}`}>[Webcam] {c.name}</li>
                              ))}
                              {inv.cameras.imagingDevices.map((c, i) => (
                                <li key={`i-${i}`}>[DSLR/USB] {c.name}</li>
                              ))}
                              {inv.cameras.browserCameras.map((c, i) => (
                                <li key={`b-${i}`}>[Chrome] {c.name}</li>
                              ))}
                            </ul>
                          )}
                        </div>
                        <div>
                          <strong>รายการเครื่องพิมพ์</strong>
                          {inv.printers.list.length === 0 ? (
                            <div className="muted" style={{ marginTop: 4 }}>
                              ไม่พบเครื่องพิมพ์
                            </div>
                          ) : (
                            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                              {inv.printers.list.map((p, i) => (
                                <li key={`p-${i}`} style={{ opacity: p.isVirtual ? 0.6 : 1 }}>
                                  {p.name}
                                  {p.isDefault ? ' (Default)' : ''}
                                  {p.isVirtual ? ' [เสมือน/PDF]' : ''}
                                  {p.workOffline ? ' [ออฟไลน์]' : ''}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                        {conflicts.length > 0 && (
                          <div>
                            <strong style={{ color: '#b91c1c' }}>โปรแกรมที่อาจแย่งใช้กล้อง</strong>
                            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                              {conflicts.map((p, i) => (
                                <li key={`c-${i}`}>
                                  <strong>{p.appLabel}</strong> ({p.processName}
                                  {p.pid ? `, PID ${p.pid}` : ''}) — {p.reason}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              );
            })}
        </div>
      )}

      {/* VIEW 2: FILTERABLE EVENT LOGS + EXPORT */}
      {subView === 'logs' && (
        <div className="card stack">
          <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
              <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
                <option value="">ทุกหมวด</option>
                <option value="printer">printer (เครื่องพิมพ์)</option>
                <option value="camera">camera (กล้อง)</option>
                <option value="payment">payment (การชำระเงิน)</option>
                <option value="network">network (เครือข่าย)</option>
                <option value="kiosk_ui">kiosk_ui (หน้าจอตู้)</option>
                <option value="ota">ota (อัปเดต)</option>
                <option value="ux_funnel">ux_funnel (การใช้งานลูกค้า)</option>
                <option value="system">system</option>
              </select>
              <select value={sevFilter} onChange={(e) => setSevFilter(e.target.value)}>
                <option value="">ทุกระดับ</option>
                <option value="critical">critical</option>
                <option value="error">error</option>
                <option value="warn">warn</option>
                <option value="info">info</option>
              </select>
              <input
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="ค้นหาข้อความหรือรหัส..."
              />
            </div>
            <div className="row" style={{ gap: 8 }}>
              <a className="button secondary sm" href={exportEventsUrl('csv')} download>
                <Download size={14} /> Export CSV
              </a>
              <a className="button secondary sm" href={exportEventsUrl('json')} download>
                <Download size={14} /> Export JSON
              </a>
            </div>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>เวลา (ไทย)</th>
                  <th>ตู้</th>
                  <th>หมวด / รหัส</th>
                  <th>ระดับ</th>
                  <th>รายละเอียด</th>
                </tr>
              </thead>
              <tbody>
                {events.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 20 }}>
                      ไม่พบ Log ในช่วงวันที่เลือก
                    </td>
                  </tr>
                ) : (
                  events.map((ev) => (
                    <tr key={ev.id}>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                        {formatDateTimeTh(ev.occurredAt)}
                      </td>
                      <td>{ev.boothName}</td>
                      <td>
                        <code>
                          {ev.category}/{ev.code}
                        </code>
                      </td>
                      <td>
                        <span className="badge" style={severityBadgeStyle(ev.severity)}>
                          {ev.severity}
                        </span>
                      </td>
                      <td style={{ fontSize: 13 }}>
                        <div>{ev.message || '—'}</div>
                        {ev.code === 'hardware_scan' && ev.metadata && (
                          <div className="muted" style={{ fontSize: 11.5, marginTop: 3 }}>
                            {ev.metadata.bridgeVersion ? `v${String(ev.metadata.bridgeVersion)} · ` : ''}
                            {Array.isArray(ev.metadata.webcamNames) && ev.metadata.webcamNames.length > 0
                              ? `Webcam: ${(ev.metadata.webcamNames as string[]).join(', ')} · `
                              : ''}
                            {Array.isArray(ev.metadata.imagingNames) && ev.metadata.imagingNames.length > 0
                              ? `DSLR/USB: ${(ev.metadata.imagingNames as string[]).join(', ')} · `
                              : ''}
                            {Array.isArray(ev.metadata.printerNames) && ev.metadata.printerNames.length > 0
                              ? `Printer: ${(ev.metadata.printerNames as string[]).join(', ')}`
                              : ''}
                            {Array.isArray(ev.metadata.conflictProcesses) &&
                            ev.metadata.conflictProcesses.length > 0
                              ? ` · แย่งกล้อง: ${(ev.metadata.conflictProcesses as string[]).join(', ')}`
                              : ''}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* VIEW 3: UX FUNNEL & RECURRING ERRORS */}
      {subView === 'funnel' && funnel && (
        <div className="grid-2">
          <div className="card stack">
            <h2 style={{ margin: 0 }}>
              UX Funnel — เส้นทางใช้งานลูกค้า ({funnel.range.from} ถึง {funnel.range.to})
            </h2>
            <p className="muted" style={{ margin: 0 }}>
              ดูว่าลูกค้าหลุดหรือชะงักที่ขั้นตอนไหนมากที่สุด เพื่อนำไปปรับปรุงหน้าจอและราคา
            </p>
            <div className="stack" style={{ gap: 10 }}>
              {funnel.steps.map((st) => (
                <div key={st.key}>
                  <div
                    className="row"
                    style={{ justifyContent: 'space-between', fontSize: 13, marginBottom: 4 }}
                  >
                    <span>{st.label}</span>
                    <strong>
                      {st.count} ครั้ง ({st.ratePct}%)
                    </strong>
                  </div>
                  <div style={{ height: 10, background: '#e2e8f0', borderRadius: 999, overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${Math.max(st.count > 0 ? 4 : 0, st.ratePct)}%`,
                        height: '100%',
                        background: '#0f766e',
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
            <div className="row" style={{ flexWrap: 'wrap', gap: 12, marginTop: 8, fontSize: 13 }}>
              <span className="badge">ยกเลิกจ่ายเงิน: {funnel.extraMetrics.paymentCanceled}</span>
              <span className="badge">QR หมดเวลา: {funnel.extraMetrics.paymentExpired}</span>
              <span className="badge">กดถ่ายซ่อม (Retake): {funnel.extraMetrics.photoRetakes}</span>
              <span className="badge">พิมพ์ไม่สำเร็จ: {funnel.extraMetrics.printFailed}</span>
            </div>
          </div>

          <div className="card stack">
            <h2 style={{ margin: 0 }}>ปัญหาที่พบบ่อยที่สุด (Top Errors)</h2>
            {funnel.topErrors.length === 0 ? (
              <div className="muted">ยังไม่มี Error ในช่วงวันที่เลือก</div>
            ) : (
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>หมวด / รหัส</th>
                      <th>ระดับ</th>
                      <th>จำนวนครั้ง</th>
                      <th>ล่าสุด</th>
                    </tr>
                  </thead>
                  <tbody>
                    {funnel.topErrors.map((e, idx) => (
                      <tr key={`${e.category}-${e.code}-${idx}`}>
                        <td>
                          <code>
                            {e.category}/{e.code}
                          </code>
                        </td>
                        <td>
                          <span className="badge" style={severityBadgeStyle(e.severity)}>
                            {e.severity}
                          </span>
                        </td>
                        <td>
                          <strong>{e.count}</strong>
                        </td>
                        <td style={{ fontSize: 12 }}>{formatDateTimeTh(e.lastOccurredAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* VIEW 4: ALERT CHANNELS (NATIVE iOS WEB PUSH + LINE MESSAGING API + PUSHOVER/NTFY) */}
      {subView === 'channels' && (
        <div className="grid-2">
          {/* Card A: Native iOS / Browser Web Push */}
          <div className="card stack">
            <div className="row" style={{ gap: 8 }}>
              <Smartphone size={20} />
              <h2 style={{ margin: 0 }}>แจ้งเตือนบน iPhone / iPad (iOS Native Push ฟรี)</h2>
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              ใช้มาตรฐาน <strong>Web Push API (VAPID)</strong> รองรับ <strong>iOS 16.4+</strong>{' '}
              โดยไม่ต้องลงแอปเพิ่ม แจ้งเตือนขึ้นหน้าจอล็อก iPhone โดยตรงทันทีเมื่อกระดาษติด กล้องหลุด หรือตู้ออฟไลน์
            </p>

            {isIosSafariNonStandalone && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  background: '#fef3c7',
                  border: '1px solid #fcd34d',
                  color: '#92400e',
                  fontSize: 13,
                }}
              >
                <strong>วิธีเปิดบน iPhone / iPad (ทำครั้งเดียว):</strong>
                <ol style={{ margin: '6px 0 0 18px', padding: 0 }}>
                  <li>
                    กดปุ่ม <strong>แชร์ (Share)</strong> ด้านล่าง Safari
                  </li>
                  <li>
                    เลือก <strong>&ldquo;เพิ่มไปยังหน้าจอโฮม&rdquo; (Add to Home Screen)</strong>
                  </li>
                  <li>
                    เปิดไอคอน <strong>PhotoBooth</strong> จากหน้าจอโฮม แล้วกลับมากดปุ่มเปิดแจ้งเตือนด้านล่าง
                  </li>
                </ol>
              </div>
            )}

            <div
              className="row"
              style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap' }}
            >
              <div style={{ fontSize: 13 }}>
                อุปกรณ์ที่ลงทะเบียนรับ Push อยู่ตอนนี้: <strong>{alertCfg?.pushSubscriptionCount ?? 0} เครื่อง</strong>
              </div>
              <div className="row" style={{ gap: 8 }}>
                {pushSupported ? (
                  pushSubscribed ? (
                    <button type="button" className="secondary" onClick={handleDisablePush} disabled={busy}>
                      ปิดแจ้งเตือนเครื่องนี้
                    </button>
                  ) : (
                    <button type="button" onClick={handleEnablePush} disabled={busy}>
                      <Bell size={14} /> เปิดแจ้งเตือน iOS / เบราว์เซอร์นี้
                    </button>
                  )
                ) : (
                  <span className="muted" style={{ fontSize: 12 }}>
                    เบราว์เซอร์นี้ยังไม่รองรับ Web Push (หากใช้ iPhone ให้ Add to Home Screen ก่อน)
                  </span>
                )}
              </div>
            </div>

            <div style={{ borderTop: '1px solid #e2e8f0', paddingTop: 12 }}>
              <button type="button" className="secondary" onClick={handleSendTestAlert} disabled={busy}>
                <Send size={14} /> ส่งข้อความทดสอบทุกช่องทางที่ตั้งไว้
              </button>
            </div>
          </div>

          {/* Card B: LINE Messaging API & Optional Pushover / ntfy */}
          <form className="card stack" onSubmit={handleSaveAlertConfig}>
            <h2 style={{ margin: 0 }}>LINE Messaging API &amp; ช่องทางเสริม</h2>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              ส่งแจ้งเตือนเข้ากลุ่ม LINE ร้านหรือบัญชีเจ้าของร้าน (รองรับ iOS/Android/PC)
            </p>

            <div className="field">
              <label>
                LINE Channel Access Token{' '}
                {alertCfg?.lineConfigured && (
                  <span style={{ color: '#059669' }}>(ตั้งค่าแล้ว: {alertCfg.lineChannelTokenMasked})</span>
                )}
              </label>
              <input
                type="password"
                value={lineToken}
                onChange={(e) => setLineToken(e.target.value)}
                placeholder={
                  alertCfg?.lineConfigured
                    ? 'เว้นว่างเพื่อใช้ Token เดิม'
                    : 'วาง Channel Access Token จาก LINE Developers'
                }
              />
            </div>

            <div className="field">
              <label>LINE Target User ID / Group ID (ขึ้นต้นด้วย U... หรือ C...)</label>
              <input
                value={lineTargetId}
                onChange={(e) => setLineTargetId(e.target.value)}
                placeholder="เช่น C1234567890abcdef..."
              />
            </div>

            <div className="grid-2">
              <div className="field">
                <label>Pushover App Token (เสริม — สำหรับ iOS Critical Alert)</label>
                <input
                  type="password"
                  value={pushoverAppToken}
                  onChange={(e) => setPushoverAppToken(e.target.value)}
                  placeholder={alertCfg?.pushoverConfigured ? alertCfg.pushoverAppTokenMasked : 'เว้นว่างได้'}
                />
              </div>
              <div className="field">
                <label>Pushover User Key</label>
                <input
                  value={pushoverUserKey}
                  onChange={(e) => setPushoverUserKey(e.target.value)}
                  placeholder="เว้นว่างได้"
                />
              </div>
            </div>

            <div className="field">
              <label>ntfy.sh Topic URL (เสริม — เช่น https://ntfy.sh/my-booth-secret)</label>
              <input value={ntfyUrl} onChange={(e) => setNtfyUrl(e.target.value)} placeholder="เว้นว่างได้" />
            </div>

            <div className="stack" style={{ gap: 6, fontSize: 13 }}>
              <label className="row" style={{ gap: 8 }}>
                <input
                  type="checkbox"
                  checked={notifyHardware}
                  onChange={(e) => setNotifyHardware(e.target.checked)}
                />
                แจ้งเตือนปัญหา Hardware (กระดาษติด, กระดาษหมด, ริบบอนหมด, กล้องหลุด)
              </label>
              <label className="row" style={{ gap: 8 }}>
                <input
                  type="checkbox"
                  checked={notifyPaperLow}
                  onChange={(e) => setNotifyPaperLow(e.target.checked)}
                />
                แจ้งเตือนล่วงหน้าเมื่อกระดาษใกล้หมด
              </label>
              <label className="row" style={{ gap: 8 }}>
                <input
                  type="checkbox"
                  checked={notifyOffline}
                  onChange={(e) => setNotifyOffline(e.target.checked)}
                />
                แจ้งเตือนเมื่อตู้ออฟไลน์เกิน 3 นาที
              </label>
              <label className="row" style={{ gap: 8 }}>
                <input
                  type="checkbox"
                  checked={notifyPayment}
                  onChange={(e) => setNotifyPayment(e.target.checked)}
                />
                แจ้งเตือนความผิดปกติการจ่ายเงิน (paid_after_cancel)
              </label>
            </div>

            <div className="field">
              <label>หน่วงเวลาแจ้งเตือนซ้ำสำหรับปัญหาเดิม (Cooldown นาที)</label>
              <input
                type="number"
                min={1}
                max={1440}
                value={cooldownMinutes}
                onChange={(e) => setCooldownMinutes(e.target.value)}
              />
            </div>

            <button type="submit" disabled={busy}>
              {busy ? 'กำลังบันทึก...' : 'บันทึกการตั้งค่าการแจ้งเตือน'}
            </button>
          </form>
        </div>
      )}

      {/* Resolution Note Modal */}
      {editingIncident && (
        <div className="modal-backdrop">
          <form className="modal stack" style={{ maxWidth: 520 }} onSubmit={handleSaveIncidentUpdate}>
            <h3 style={{ margin: 0 }}>{editingIncident.title}</h3>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              {editingIncident.boothName} · {editingIncident.message || editingIncident.code}
            </p>
            <div className="field">
              <label>สถานะงาน</label>
              <select
                value={resolveStatus}
                onChange={(e) => setResolveStatus(e.target.value as 'acknowledged' | 'resolved')}
              >
                <option value="acknowledged">รับเรื่องแล้ว (กำลังเข้าไปแก้)</option>
                <option value="resolved">แก้ไขเสร็จสิ้น (ปิดงาน)</option>
              </select>
            </div>
            <div className="field">
              <label>บันทึกสาเหตุและวิธีแก้ไข (สะสมเป็นคู่มือประสบการณ์หน้างาน)</label>
              <textarea
                rows={4}
                value={resolutionNote}
                onChange={(e) => setResolutionNote(e.target.value)}
                placeholder="เช่น เปิดฝาหลังเครื่อง DNP DS620 ดึงเศษกระดาษออก รีสตาร์ตเครื่องพิมพ์และกดล้างคิว"
              />
            </div>
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="secondary" onClick={() => setEditingIncident(null)}>
                ยกเลิก
              </button>
              <button type="submit" disabled={busy}>
                บันทึก
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
