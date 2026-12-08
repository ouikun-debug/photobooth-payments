import { FormEvent, useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CloudUpload,
  Copy,
  CreditCard,
  Download,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  Rocket,
  RotateCcw,
  Send,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { adminApi } from '../api';
import { isBoothOnline } from '../../../shared/boothOnline';
import { formatDateTimeTh } from '../../../shared/format';
import type {
  AuthRole,
  BoothHardwareStatus,
  BoothOtaStatus,
  EmergencyMaintenanceState,
  PaymentProviderConfigPublic,
  PromptPayProvider,
} from '../../../shared/types';

/** Published-release table shows only the newest N rows (API still returns full history for rollback selects). */
export const RELEASES_LIST_PREVIEW_LIMIT = 3;

interface ReleaseRecord {
  id: string;
  platform: string;
  channel: 'stable' | 'beta';
  version: string;
  commitSha: string | null;
  sha256: string;
  sizeBytes: number;
  fileName: string;
  releaseNotes: string;
  minNodeVersion: string;
  isLatest: boolean;
  createdAt: string;
}

interface ReleasesResponse {
  releases: ReleaseRecord[];
  latestByChannel: {
    stable: ReleaseRecord | null;
    beta: ReleaseRecord | null;
  };
  installCommand: string;
}

interface BoothFleetRow {
  id: string;
  name: string;
  enabled: boolean;
  releaseChannel: 'stable' | 'beta';
  targetReleaseId: string | null;
  targetReleaseEmergency?: boolean;
  otaStatus?: BoothOtaStatus;
  otaProgress?: number;
  otaMessage?: string;
  otaError?: string;
  otaUpdatedAt?: string | null;
  maintenance?: { paused?: boolean; message?: string; pausePaymentsOnly?: boolean } | null;
  last_seen_at: string | null;
  hardwareStatus?: BoothHardwareStatus;
}

const ACTIVE_OTA_STATUSES = new Set<BoothOtaStatus>(['queued', 'downloading', 'verifying', 'restarting']);

function isBoothOtaActive(b: BoothFleetRow): boolean {
  return Boolean(b.targetReleaseId || (b.otaStatus && ACTIVE_OTA_STATUSES.has(b.otaStatus)));
}

function getEffectiveOtaProgress(b: BoothFleetRow): number {
  if (typeof b.otaProgress === 'number' && Number.isFinite(b.otaProgress) && b.otaProgress > 0) {
    return Math.max(0, Math.min(100, Math.round(b.otaProgress)));
  }
  switch (b.otaStatus) {
    case 'queued':
      return 5;
    case 'downloading':
      return 25;
    case 'verifying':
      return 65;
    case 'restarting':
      return 90;
    case 'succeeded':
      return 100;
    default:
      return 0;
  }
}

function formatAgoTh(iso: string | null): { text: string; staleSec: number } {
  if (!iso) return { text: 'ยังไม่เคยเชื่อมต่อ', staleSec: Infinity };
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return { text: 'ไม่ทราบเวลา', staleSec: Infinity };
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return { text: `${diffSec} วิก่อน`, staleSec: diffSec };
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return { text: `${mins} นาทีที่แล้ว`, staleSec: diffSec };
  const hrs = Math.floor(mins / 60);
  return { text: `${hrs} ชม. ที่แล้ว`, staleSec: diffSec };
}

function getOtaStuckDiagnosis(b: BoothFleetRow): { severity: 'danger' | 'warn'; text: string } | null {
  if (b.otaStatus !== 'queued') return null;
  const { text: agoText, staleSec } = formatAgoTh(b.last_seen_at);
  if (staleSec > 45) {
    return {
      severity: 'danger',
      text: `ตู้ออฟไลน์ (${agoText}) — เปิดเครื่องตู้หรือตรวจอินเทอร์เน็ตก่อน`,
    };
  }
  if (b.hardwareStatus?.platform && b.hardwareStatus.platform !== 'win32') {
    return {
      severity: 'warn',
      text: `เครื่องนี้เป็น ${b.hardwareStatus.platform} (OTA อัตโนมัติรองรับเฉพาะ Windows)`,
    };
  }
  if (b.hardwareStatus?.activeOrderId) {
    return {
      severity: 'warn',
      text: `กำลังมีลูกค้าใช้งานอยู่ (Order ${b.hardwareStatus.activeOrderId.slice(0, 8)}) — จะเริ่มอัปเดตทันทีที่จบ หรืออัตโนมัติหากไม่มีการใช้งานครบ 15 นาที`,
    };
  }
  if (b.hardwareStatus?.autoOtaUpdate === false && !b.targetReleaseEmergency) {
    return {
      severity: 'warn',
      text: 'ตู้ปิด Auto-OTA ไว้ — กดปุ่ม "บังคับอัปเดตทันที (Force Update)" เพื่อเริ่มเลย',
    };
  }
  if (b.hardwareStatus?.kioskIdle === false && !b.targetReleaseEmergency) {
    const staleMins = Math.max(1, Math.round((b.hardwareStatus.otaStaleIdleMs || 5 * 60 * 1000) / 60_000));
    const actAgo = b.hardwareStatus.lastKioskActivityAt
      ? formatAgoTh(b.hardwareStatus.lastKioskActivityAt).text
      : '';
    const screenLabel = b.hardwareStatus.kioskScreen ? `หน้า "${b.hardwareStatus.kioskScreen}"` : 'หน้าจอไม่ว่าง';
    return {
      severity: 'warn',
      text: `รอหน้าตู้ว่าง (${screenLabel}${actAgo ? ` · กิจกรรมล่าสุด ${actAgo}` : ''}) — จะอัปเดตอัตโนมัติเมื่อว่างครบ ${staleMins} นาที หรือกด "บังคับอัปเดตทันที (Force Update)"`,
    };
  }
  const queuedSec = b.otaUpdatedAt
    ? Math.max(0, Math.round((Date.now() - Date.parse(b.otaUpdatedAt)) / 1000))
    : 0;
  if (queuedSec > 35 && !b.otaMessage) {
    return {
      severity: 'warn',
      text: 'ตู้ยังไม่เริ่มอัปเดตเกิน 35 วิ (อาจปิด Auto-OTA หรือหน้าจอยังไม่ว่าง) — ลองกด "บังคับอัปเดตทันที (Force Update)"',
    };
  }
  return null;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function renderOtaStatusBadge(b: BoothFleetRow, progress?: number) {
  const status = b.otaStatus;
  const emergency = b.targetReleaseEmergency;
  const pctSuffix = typeof progress === 'number' && progress > 0 && progress < 100 ? ` · ${progress}%` : '';
  const staleMins = Math.max(1, Math.round((b.hardwareStatus?.otaStaleIdleMs || 5 * 60 * 1000) / 60_000));
  const waitingIdle =
    Boolean(b.targetReleaseId) &&
    !emergency &&
    b.hardwareStatus?.kioskIdle === false &&
    (!status || status === 'queued' || status === 'idle');

  if (waitingIdle) {
    return <span className="badge warn">รอหน้าตู้ว่าง (จะอัปเดตอัตโนมัติเมื่อว่างครบ {staleMins} นาที)</span>;
  }

  switch (status) {
    case 'queued':
      return (
        <span className="badge warn">
          {emergency ? `กำลังบังคับอัปเดตทันที${pctSuffix}` : `รอตู้รับคำสั่ง${pctSuffix}`}
        </span>
      );
    case 'downloading':
      return <span className="badge warn">กำลังดาวน์โหลด{pctSuffix}</span>;
    case 'verifying':
      return <span className="badge warn">กำลังตรวจสอบ &amp; ติดตั้ง{pctSuffix}</span>;
    case 'restarting':
      return <span className="badge warn">กำลังรีสตาร์ต &amp; ทดสอบ{pctSuffix}</span>;
    case 'succeeded':
      return <span className="badge ok">อัปเดตสำเร็จ · 100%</span>;
    case 'rolled_back':
      return <span className="badge danger">Rollback อัตโนมัติ</span>;
    case 'failed':
      return <span className="badge danger">อัปเดตล้มเหลว</span>;
    default:
      return null;
  }
}

export function ReleasesTab({ role }: { role: AuthRole }) {
  const isSuperAdmin = role === 'superadmin';
  const [data, setData] = useState<ReleasesResponse | null>(null);
  const [booths, setBooths] = useState<BoothFleetRow[]>([]);
  const [maintenance, setMaintenance] = useState<EmergencyMaintenanceState | null>(null);
  const [maintMessage, setMaintMessage] = useState('ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่');
  const [pausePaymentsOnly, setPausePaymentsOnly] = useState(true);
  const [paymentProvider, setPaymentProvider] = useState<PaymentProviderConfigPublic | null>(null);
  const [payProviderDraft, setPayProviderDraft] = useState<PromptPayProvider>('stripe');
  const [beamMerchantId, setBeamMerchantId] = useState('');
  const [beamApiKeyInput, setBeamApiKeyInput] = useState('');
  const [beamWebhookSecretInput, setBeamWebhookSecretInput] = useState('');
  const [beamApiBaseUrl, setBeamApiBaseUrl] = useState('https://api.beamcheckout.com');
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [copiedUpdateCmd, setCopiedUpdateCmd] = useState(false);
  const [copiedSshCmd, setCopiedSshCmd] = useState(false);
  const [installQuota, setInstallQuota] = useState(1);
  const [generatedInstall, setGeneratedInstall] = useState<{
    code: string;
    maxBooths: number;
    expiresAt: string | null;
    installCommand: string;
  } | null>(null);
  const [generatingCode, setGeneratingCode] = useState(false);

  // Fleet push / rollback state
  const [fleetReleaseId, setFleetReleaseId] = useState('');
  const [fleetChannel, setFleetChannel] = useState<'all' | 'stable' | 'beta'>('all');
  const [fleetEmergency, setFleetEmergency] = useState(false);
  const [boothTargetPick, setBoothTargetPick] = useState<Record<string, string>>({});

  // Upload form state
  const [version, setVersion] = useState('1.2.10');
  const [channel, setChannel] = useState<'stable' | 'beta'>('stable');
  const [commitSha, setCommitSha] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');
  const [zipFile, setZipFile] = useState<File | null>(null);

  const loadAll = useCallback(
    async (silent = false) => {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const [relRes, boothList, maintRes, payRes] = await Promise.all([
          adminApi<ReleasesResponse>('/api/admin/releases'),
          adminApi<BoothFleetRow[]>('/api/admin/booths'),
          adminApi<EmergencyMaintenanceState>('/api/admin/emergency-maintenance'),
          isSuperAdmin
            ? adminApi<PaymentProviderConfigPublic>('/api/admin/payment-provider')
            : Promise.resolve(null),
        ]);
        setData(relRes);
        setBooths(boothList);
        setMaintenance(maintRes);
        if (payRes) {
          setPaymentProvider(payRes);
          if (!silent) {
            setPayProviderDraft(payRes.provider);
            setBeamMerchantId(payRes.beamMerchantId || '');
            setBeamApiBaseUrl(payRes.beamApiBaseUrl || 'https://api.beamcheckout.com');
            setBeamApiKeyInput('');
            setBeamWebhookSecretInput('');
          }
        }
        if (!silent) {
          if (maintRes?.message) setMaintMessage(maintRes.message);
          setPausePaymentsOnly(maintRes?.pausePaymentsOnly !== false);
        }
      } catch (err) {
        if (!silent) {
          setError(err instanceof Error ? err.message : 'โหลดข้อมูล Release ไม่สำเร็จ');
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [isSuperAdmin],
  );

  useEffect(() => {
    void loadAll(false);
  }, [loadAll]);

  async function handleSavePaymentProvider() {
    if (
      payProviderDraft === 'beam' &&
      !window.confirm(
        'ยืนยันสลับ PromptPay ทั้งระบบไปใช้ Beam Checkout? ออเดอร์ใหม่จะสร้าง QR ผ่าน Beam (ออเดอร์เก่าของ Stripe ยัง poll/webhook เดิม)',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const body: Record<string, unknown> = {
        provider: payProviderDraft,
        beamMerchantId: beamMerchantId.trim(),
        beamApiBaseUrl,
      };
      if (beamApiKeyInput.trim()) body.beamApiKey = beamApiKeyInput.trim();
      if (beamWebhookSecretInput.trim()) body.beamWebhookSecret = beamWebhookSecretInput.trim();
      const res = await adminApi<PaymentProviderConfigPublic>('/api/admin/payment-provider', {
        method: 'PUT',
        body: JSON.stringify(body),
      });
      setPaymentProvider(res);
      setPayProviderDraft(res.provider);
      setBeamMerchantId(res.beamMerchantId || '');
      setBeamApiBaseUrl(res.beamApiBaseUrl || 'https://api.beamcheckout.com');
      setBeamApiKeyInput('');
      setBeamWebhookSecretInput('');
      setNotice(
        res.provider === 'beam'
          ? 'บันทึกแล้ว — ระบบใช้ Beam QR PromptPay ทั้งระบบ (ตั้ง webhook URL เป็น /webhooks/beam ใน Lighthouse)'
          : 'บันทึกแล้ว — ระบบใช้ Stripe PromptPay ตามเดิม',
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'บันทึกช่องทางชำระเงินไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  // Live auto-refresh every 2.5 seconds whenever any booth has an active OTA update in progress
  const hasActiveOta = booths.some(isBoothOtaActive);
  useEffect(() => {
    if (!hasActiveOta) return;
    const timer = window.setInterval(() => {
      void loadAll(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasActiveOta, loadAll]);

  async function handleToggleGlobalMaintenance(nextPaused: boolean) {
    if (
      nextPaused &&
      !window.confirm(
        'ยืนยันเปิดโหมดพักรับชำระเงินฉุกเฉินทุกตู้? (ลูกค้าที่กำลังถ่ายรูปอยู่จะถ่ายต่อจนจบได้ แต่จะหยุดรับออเดอร์ PromptPay ใหม่ทันที)',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi<EmergencyMaintenanceState>('/api/admin/emergency-maintenance', {
        method: 'PUT',
        body: JSON.stringify({
          paused: nextPaused,
          pausePaymentsOnly,
          message: maintMessage.trim() || 'ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่',
        }),
      });
      setMaintenance(res);
      setNotice(
        res.paused
          ? 'เปิดโหมดพักรับชำระเงินฉุกเฉินแล้ว — มีผลฝั่งเซิร์ฟเวอร์ทันที และตู้จะแสดงหน้าแจ้งเตือนภายใน ~15–25 วินาที'
          : 'ปิดโหมดพักรับชำระเงินแล้ว — ทุกตู้กลับมาเปิดรับ PromptPay ตามปกติ',
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตสถานะพักรับชำระเงินไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleBoothMaintenance(booth: BoothFleetRow) {
    const nextPaused = !booth.maintenance?.paused;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/booths/${encodeURIComponent(booth.id)}/maintenance`, {
        method: 'PUT',
        body: JSON.stringify({
          paused: nextPaused,
          pausePaymentsOnly: true,
          message: maintMessage.trim() || 'ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่',
        }),
      });
      setNotice(nextPaused ? `พักรับชำระเงินเฉพาะตู้ ${booth.name} แล้ว` : `เปิดรับชำระเงินตู้ ${booth.name} ตามปกติแล้ว`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ตั้งค่าพักตู้ไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleFleetPush(clear = false) {
    const pickedRel = (data?.releases || []).find((r) => r.id === fleetReleaseId);
    const label = clear
      ? 'ยกเลิกคิวอัปเดตของทุกตู้'
      : pickedRel
        ? `สั่งทุกตู้${fleetChannel !== 'all' ? ` (channel ${fleetChannel})` : ''} อัปเดต/Rollback เป็น v${pickedRel.version}${fleetEmergency ? ' [โหมดฉุกเฉิน]' : ''}`
        : `สั่งทุกตู้${fleetChannel !== 'all' ? ` (channel ${fleetChannel})` : ''} อัปเดตเป็นเวอร์ชันล่าสุดของ Channel${fleetEmergency ? ' [โหมดฉุกเฉิน]' : ''}`;
    if (!window.confirm(`ยืนยัน ${label}? (ตู้จะรอให้ลูกค้าปัจจุบันถ่ายเสร็จก่อนรีสตาร์ตอัตโนมัติ)`)) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi<{ ok: boolean; updatedCount: number; cleared?: boolean }>(
        '/api/admin/releases/fleet-push',
        {
          method: 'POST',
          body: JSON.stringify(
            clear
              ? { clear: true, channel: fleetChannel }
              : {
                  ...(fleetReleaseId ? { releaseId: fleetReleaseId } : {}),
                  channel: fleetChannel,
                  emergency: isSuperAdmin && fleetEmergency,
                },
          ),
        },
      );
      setNotice(
        res.cleared
          ? `ยกเลิกคิวอัปเดตแล้ว ${res.updatedCount} ตู้`
          : `ส่งคำสั่งอัปเดตจากส่วนกลางแล้ว ${res.updatedCount} ตู้ — ตู้ที่ออนไลน์จะเริ่มอัปเดตทันทีเมื่อหน้าจอว่าง`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ส่งคำสั่งอัปเดตทั้งระบบไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleUpload(e: FormEvent) {
    e.preventDefault();
    if (!zipFile) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const buf = await zipFile.arrayBuffer();
      const res = await fetch('/api/admin/releases', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/zip',
          'X-Release-Version': version.trim(),
          'X-Release-Channel': channel,
          'X-Release-Commit': commitSha.trim(),
          'X-Release-Notes': encodeURIComponent(releaseNotes.trim()),
        },
        body: buf,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setNotice(
        `อัปโหลด Release v${json.release.version} (${json.release.channel}) สำเร็จ (SHA-256: ${json.release.sha256.slice(0, 12)}...)`,
      );
      setZipFile(null);
      setReleaseNotes('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปโหลด Release ไม่สำเร็จ');
    } finally {
      setUploading(false);
    }
  }

  async function promoteRelease(id: string) {
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/releases/${encodeURIComponent(id)}/promote`, { method: 'POST' });
      setNotice('ตั้งเป็นเวอร์ชันล่าสุดของ Channel แล้ว');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เปลี่ยนเวอร์ชันล่าสุดไม่สำเร็จ');
    }
  }

  async function deleteRelease(id: string) {
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/releases/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setNotice('ลบไฟล์ Release เก่าแล้ว');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลบ Release ไม่สำเร็จ');
    }
  }

  async function updateBoothChannel(boothId: string, nextChannel: 'stable' | 'beta') {
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/booths/${encodeURIComponent(boothId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ releaseChannel: nextChannel }),
      });
      setNotice(`ตั้งช่องอัปเดตของ ${boothId} เป็น ${nextChannel} แล้ว`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เปลี่ยน Channel ไม่สำเร็จ');
    }
  }

  async function triggerBoothUpdate(boothId: string, clear = false, releaseId?: string, emergency = false) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi<{ ok: boolean; version?: string; targetReleaseId?: string | null }>(
        `/api/admin/booths/${encodeURIComponent(boothId)}/trigger-update`,
        {
          method: 'POST',
          body: JSON.stringify(
            clear
              ? { clear: true }
              : {
                  ...(releaseId ? { releaseId } : {}),
                  emergency: isSuperAdmin && emergency,
                },
          ),
        },
      );
      setNotice(
        clear
          ? `ยกเลิกคำสั่งรออัปเดตของ ${boothId} แล้ว`
          : `${emergency && isSuperAdmin ? 'ส่งคำสั่งบังคับอัปเดตทันที (Force Update)' : 'ส่งคำสั่งอัปเดต'}${res.version ? `เป็น v${res.version}` : ''} ให้ ${boothId} แล้ว — ระบบจะแสดง % ความคืบหน้าแบบเรียลไทม์`,
      );
      await loadAll(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ส่งคำสั่งอัปเดตไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleForceUpdateBooth(b: BoothFleetRow, releaseId?: string) {
    if (
      !window.confirm(
        `ยืนยัน "บังคับอัปเดตทันที (Force Update)" สำหรับตู้ ${b.name} (${b.id})?\n\nกรุณาตรวจสอบว่าไม่มีลูกค้ากำลังถ่ายรูปอยู่ที่หน้าตู้ ระบบจะสั่งเริ่มอัปเดตทันทีโดยไม่รอหน้าจอว่าง`,
      )
    ) {
      return;
    }
    await triggerBoothUpdate(b.id, false, releaseId || b.targetReleaseId || undefined, true);
  }

  async function handleGenerateInstallCommand() {
    setGeneratingCode(true);
    setError(null);
    setNotice(null);
    try {
      const created = await adminApi<{
        id: string;
        code: string;
        maxBooths: number;
        expiresAt: string | null;
        installCommand: string;
      }>('/api/admin/install-codes', {
        method: 'POST',
        body: JSON.stringify({
          maxBooths: installQuota,
          expiresInHours: 168,
          note: `One-line installer (${installQuota} booth${installQuota > 1 ? 's' : ''})`,
        }),
      });
      setGeneratedInstall(created);
      await navigator.clipboard.writeText(created.installCommand).catch(() => {});
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 3000);
      setNotice(
        `สร้างคำสั่งติดตั้งพร้อมโค้ด ${created.code} (ใช้ได้ ${created.maxBooths} เครื่อง) และคัดลอกลงคลิปบอร์ดแล้ว — วางใน PowerShell แล้วพิมพ์แค่ชื่อตู้ได้เลย`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'สร้างคำสั่งติดตั้งไม่สำเร็จ');
    } finally {
      setGeneratingCode(false);
    }
  }

  const installCmd =
    generatedInstall?.installCommand ||
    data?.installCommand ||
    `irm ${window.location.origin}/install.ps1 | iex`;
  const updateCmd = `irm ${window.location.origin}/update.ps1 | iex`;
  const sshCmd = `irm ${window.location.origin}/ssh.ps1 | iex`;
  const allReleases = data?.releases || [];
  const releasesById = new Map(allReleases.map((r) => [r.id, r]));
  const previewReleases = allReleases.slice(0, RELEASES_LIST_PREVIEW_LIMIT);
  const hiddenReleaseCount = Math.max(0, allReleases.length - previewReleases.length);

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      {/* Emergency Payment Pause / Maintenance Switch */}
      {maintenance?.paused && (
        <div
          className="banner error"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldAlert size={18} />
            <div>
              <strong>กำลังเปิดโหมดพักรับชำระเงินฉุกเฉินทั้งระบบ!</strong> — ข้อความหน้าตู้: &ldquo;
              {maintenance.message}&rdquo;
              {maintenance.updatedAt ? ` (อัปเดต ${formatDateTimeTh(maintenance.updatedAt)})` : ''}
            </div>
          </div>
          {isSuperAdmin && (
            <button
              type="button"
              className="sm"
              disabled={busy}
              onClick={() => void handleToggleGlobalMaintenance(false)}
            >
              <PlayCircle size={14} /> กลับมาเปิดรับชำระเงินทันที
            </button>
          )}
        </div>
      )}

      {isSuperAdmin && (
        <div className="card stack">
          <div className="between" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                <CreditCard size={18} /> ช่องทาง PromptPay (Stripe / Beam)
              </h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                สลับผู้ให้บริการ QR ทั้งระบบ และใส่ Beam Merchant ID + API Key + Webhook HMAC key จาก Lighthouse
                (กุญแจไม่ถูกส่งกลับมาเต็ม ๆ หลังบันทึก — เก็บเฉพาะบนเซิร์ฟเวอร์)
              </p>
            </div>
            <span className={`badge ${paymentProvider?.provider === 'beam' ? 'ok' : 'warn'}`}>
              ปัจจุบัน: {paymentProvider?.provider === 'beam' ? 'Beam' : 'Stripe'}
            </span>
          </div>

          <div className="grid-2">
            <div className="field">
              <label htmlFor="pay-provider">ผู้ให้บริการ</label>
              <select
                id="pay-provider"
                value={payProviderDraft}
                onChange={(e) => setPayProviderDraft(e.target.value as PromptPayProvider)}
              >
                <option value="stripe">Stripe PromptPay</option>
                <option value="beam">Beam Checkout QR PromptPay</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="beam-base-url">Beam API environment</label>
              <select
                id="beam-base-url"
                value={beamApiBaseUrl}
                onChange={(e) => setBeamApiBaseUrl(e.target.value)}
              >
                <option value="https://api.beamcheckout.com">Production (api.beamcheckout.com)</option>
                <option value="https://playground.api.beamcheckout.com">
                  Playground (playground.api.beamcheckout.com)
                </option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="beam-merchant-id">Beam Merchant ID</label>
              <input
                id="beam-merchant-id"
                value={beamMerchantId}
                onChange={(e) => setBeamMerchantId(e.target.value)}
                placeholder="m_…"
                autoComplete="off"
              />
            </div>
            <div className="field">
              <label htmlFor="beam-api-key">
                Beam API Key
                {paymentProvider?.beamApiKey?.configured
                  ? ` (ตั้งแล้ว ···${paymentProvider.beamApiKey.last4 || ''})`
                  : ' (ยังไม่ตั้ง)'}
              </label>
              <input
                id="beam-api-key"
                type="password"
                value={beamApiKeyInput}
                onChange={(e) => setBeamApiKeyInput(e.target.value)}
                placeholder={paymentProvider?.beamApiKey?.configured ? 'เว้นว่างไว้ถ้าไม่เปลี่ยน' : 'วาง API Key'}
                autoComplete="new-password"
              />
            </div>
            <div className="field" style={{ gridColumn: '1 / -1' }}>
              <label htmlFor="beam-webhook-secret">
                Beam Webhook HMAC key (base64 จาก Lighthouse)
                {paymentProvider?.beamWebhookSecret?.configured
                  ? ` (ตั้งแล้ว ···${paymentProvider.beamWebhookSecret.last4 || ''})`
                  : ' (ยังไม่ตั้ง)'}
              </label>
              <input
                id="beam-webhook-secret"
                type="password"
                value={beamWebhookSecretInput}
                onChange={(e) => setBeamWebhookSecretInput(e.target.value)}
                placeholder={
                  paymentProvider?.beamWebhookSecret?.configured ? 'เว้นว่างไว้ถ้าไม่เปลี่ยน' : 'วาง HMAC key'
                }
                autoComplete="new-password"
              />
              <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>
                ลงทะเบียน webhook ใน Lighthouse ชี้มาที่ <code>/webhooks/beam</code> แล้วสมัครเหตุการณ์{' '}
                <code>charge.succeeded</code> / <code>charge.failed</code>
              </p>
            </div>
          </div>

          <div className="between" style={{ flexWrap: 'wrap', gap: 10 }}>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              สถานะ Beam: API {paymentProvider?.beamReady ? 'พร้อม' : 'ยังไม่ครบ'} · Webhook{' '}
              {paymentProvider?.webhookReady ? 'พร้อม' : 'ยังไม่ครบ'}
              {paymentProvider?.updatedAt
                ? ` · อัปเดตล่าสุด ${formatDateTimeTh(paymentProvider.updatedAt)}`
                : ''}
            </p>
            <button type="button" disabled={busy} onClick={() => void handleSavePaymentProvider()}>
              บันทึกช่องทางชำระเงิน
            </button>
          </div>
        </div>
      )}

      {isSuperAdmin && (
        <div
          className="card stack"
          style={{
            borderColor: maintenance?.paused ? '#ef4444' : undefined,
          }}
        >
          <div className="between" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                <ShieldAlert size={18} /> ศูนย์ควบคุมฉุกเฉิน: พักรับชำระเงิน &amp; แพตช์ด่วนจากส่วนกลาง
              </h2>
              <p className="muted" style={{ margin: '4px 0 0' }}>
                ใช้เมื่อเจอบั๊กร้ายแรงหรือ Stripe/PromptPay ขัดข้อง — บล็อกออเดอร์ใหม่ฝั่งเซิร์ฟเวอร์ทันที
                (ลูกค้าที่จ่ายแล้วถ่ายต่อจนจบได้) เพื่อรอปล่อยแพตช์และสั่งอัปเดตทุกตู้อย่างปลอดภัย
              </p>
            </div>
            <button
              type="button"
              className={maintenance?.paused ? '' : 'danger'}
              disabled={busy}
              onClick={() => void handleToggleGlobalMaintenance(!maintenance?.paused)}
            >
              {maintenance?.paused ? (
                <>
                  <PlayCircle size={15} /> ปิดโหมดฉุกเฉิน (เปิดรับเงินปกติ)
                </>
              ) : (
                <>
                  <PauseCircle size={15} /> พักรับชำระเงินทุกตู้ฉุกเฉิน
                </>
              )}
            </button>
          </div>

          <div className="grid-2">
            <div className="field">
              <label htmlFor="emerg-maint-msg">ข้อความแจ้งลูกค้าหน้าตู้ระหว่างปรับปรุง</label>
              <input
                id="emerg-maint-msg"
                value={maintMessage}
                onChange={(e) => setMaintMessage(e.target.value)}
                placeholder="ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่"
              />
            </div>
            <div className="field" style={{ justifyContent: 'flex-end' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={pausePaymentsOnly}
                  onChange={(e) => setPausePaymentsOnly(e.target.checked)}
                />
                <span>พักเฉพาะ PromptPay (ยังอนุญาตคูปองฟรี 100% และบัตรคิวแคชเชียร์)</span>
              </label>
            </div>
          </div>
        </div>
      )}

      {/* Fleet-Wide Push & Rollback Control Bar */}
      <div className="card stack">
        <div className="between" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div>
            <h2 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Send size={17} /> สั่งอัปเดต / Rollback จากส่วนกลางทั้งระบบ (Fleet OTA Push)
            </h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              สั่งให้เครื่องตู้ Windows ดาวน์โหลด ZIP, ตรวจ SHA-256, ทดสอบสตาร์ต 15 วิ และ Rollback อัตโนมัติถ้าพัง —
              ตู้จะรอจนหน้าจอว่าง (ไม่มีลูกค้ากำลังใช้งาน) ก่อนรีสตาร์ตเสมอ
            </p>
          </div>
          <button
            type="button"
            className="secondary sm"
            onClick={() => void loadAll(false)}
            disabled={loading}
          >
            <RefreshCw size={14} /> รีเฟรชสถานะ
          </button>
        </div>

        <div className="row" style={{ flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
          <div className="field" style={{ minWidth: 220, flex: 1 }}>
            <label htmlFor="fleet-rel-select">เวอร์ชันเป้าหมาย (เลือกเวอร์ชันเก่าเพื่อ Rollback ได้)</label>
            <select
              id="fleet-rel-select"
              value={fleetReleaseId}
              onChange={(e) => setFleetReleaseId(e.target.value)}
            >
              <option value="">เวอร์ชันล่าสุดของแต่ละ Channel (Latest)</option>
              {(data?.releases || []).map((r) => (
                <option key={r.id} value={r.id}>
                  v{r.version}
                  {r.commitSha ? ` (${r.commitSha})` : ''} [{r.channel}]
                  {r.isLatest ? ' — Latest' : ' — Rollback/Archive'}
                </option>
              ))}
            </select>
          </div>

          <div className="field" style={{ minWidth: 140 }}>
            <label htmlFor="fleet-chan-select">กลุ่มเครื่องตู้</label>
            <select
              id="fleet-chan-select"
              value={fleetChannel}
              onChange={(e) => setFleetChannel(e.target.value as 'all' | 'stable' | 'beta')}
            >
              <option value="all">ทุกเครื่องที่เปิดใช้งาน</option>
              <option value="stable">เฉพาะ stable</option>
              <option value="beta">เฉพาะ beta</option>
            </select>
          </div>

          {isSuperAdmin && (
            <label
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
                fontSize: 13,
                paddingBottom: 8,
              }}
            >
              <input
                type="checkbox"
                checked={fleetEmergency}
                onChange={(e) => setFleetEmergency(e.target.checked)}
              />
              <span>
                <AlertTriangle size={13} style={{ verticalAlign: 'middle' }} /> แพตช์ฉุกเฉิน (บังคับอัปเดตแม้ตู้ปิด
                Auto-OTA)
              </span>
            </label>
          )}

          <div className="row" style={{ gap: 8 }}>
            <button
              type="button"
              disabled={busy || (data?.releases.length || 0) === 0 || booths.length === 0}
              onClick={() => void handleFleetPush(false)}
            >
              {fleetReleaseId ? <RotateCcw size={14} /> : <Download size={14} />}{' '}
              {fleetReleaseId ? 'Push เวอร์ชันที่เลือกทั้งระบบ' : 'อัปเดตทุกตู้เป็นล่าสุด'}
            </button>
            <button
              type="button"
              className="secondary"
              disabled={busy || booths.length === 0}
              onClick={() => void handleFleetPush(true)}
            >
              ล้างคิวอัปเดต
            </button>
          </div>
        </div>
      </div>

      <div className="card stack">
        <div className="between">
          <div>
            <h2 style={{ margin: 0 }}>ติดตั้งตู้ Windows ใหม่ด้วยคำสั่งเดียว (Domain One-Line Installer)</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              รันใน PowerShell บนเครื่อง Windows 10/11 เปล่าได้ทันที — ไม่ต้องติดตั้ง Git และไม่ใช้บัญชี Cloudflare ของเรา
            </p>
          </div>
          <button
            type="button"
            className="secondary sm"
            onClick={() => void loadAll(false)}
            disabled={loading}
          >
            <RefreshCw size={14} /> รีเฟรช
          </button>
        </div>

        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <select
            aria-label="จำนวนเครื่องที่ติดตั้งได้ต่อโค้ด"
            value={installQuota}
            onChange={(e) => setInstallQuota(Number(e.target.value) || 1)}
            style={{ width: 'auto', minWidth: 120 }}
          >
            <option value={1}>ใช้ได้ 1 เครื่อง</option>
            <option value={5}>ใช้ได้ 5 เครื่อง</option>
            <option value={10}>ใช้ได้ 10 เครื่อง</option>
          </select>
          <button type="button" disabled={generatingCode} onClick={() => void handleGenerateInstallCommand()}>
            <Rocket size={14} /> {generatingCode ? 'กำลังสร้างโค้ด...' : 'สร้างคำสั่งติดตั้งเครื่องใหม่ (พิมพ์แค่ชื่อตู้)'}
          </button>
        </div>

        <div className="row">
          <input readOnly value={installCmd} style={{ flex: 1, fontFamily: 'monospace' }} />
          <button
            type="button"
            className="secondary"
            onClick={async () => {
              await navigator.clipboard.writeText(installCmd).catch(() => {});
              setCopiedCmd(true);
              setTimeout(() => setCopiedCmd(false), 2500);
            }}
          >
            <Copy size={14} /> {copiedCmd ? 'คัดลอกแล้ว' : 'คัดลอกคำสั่ง'}
          </button>
        </div>
        {generatedInstall ? (
          <div className="muted" style={{ color: '#0f766e', fontWeight: 500 }}>
            โค้ด <code>{generatedInstall.code}</code> ใช้สร้างตู้ใหม่ได้ {generatedInstall.maxBooths} เครื่อง
            {generatedInstall.expiresAt ? ` · หมดอายุ ${formatDateTimeTh(generatedInstall.expiresAt)}` : ''} —
            วางใน PowerShell บนเครื่องตู้ใหม่แล้วพิมพ์แค่ <strong>ชื่อตู้</strong> ระบบจะสร้าง <code>BOOTH_ID</code> +{' '}
            <code>BOOTH_TOKEN</code>, ติดตั้ง <code>PhotoBooth-RemoteSSH</code> 24/7 และเปิด Kiosk ให้อัตโนมัติทันที
          </div>
        ) : (
          <div className="muted">
            กดปุ่ม <strong>สร้างคำสั่งติดตั้งเครื่องใหม่</strong> ด้านบนเพื่อรับลิงก์ที่มีโค้ดฝัง (<code>?code=PB-XXXX-XXXX</code>)
            — บนเครื่อง Windows ใหม่พิมพ์แค่ <strong>ชื่อตู้</strong> อย่างเดียว ระบบจะสร้างตู้ + Token + ตั้ง Remote SSH 24/7
            + เปิด Kiosk ให้ครบอัตโนมัติ (ไม่ต้องตั้งค่าทีละช่อง)
          </div>
        )}
      </div>

      <div className="card stack">
        <div>
          <h2 style={{ margin: 0 }}>เครื่องมือซ่อมแยกชิ้น (ตู้ที่ติดตั้งแล้ว)</h2>
          <p className="muted" style={{ margin: '4px 0 0' }}>
            รันคนละคำสั่ง — อัปเดตไม่แตะ SSH, ซ่อม SSH ไม่แตะเวอร์ชันซอฟต์แวร์/Kiosk (ต้องมีโฟลเดอร์ตู้ +{' '}
            <code>.env.agent</code> อยู่แล้ว)
          </p>
        </div>

        <div className="field" style={{ margin: 0 }}>
          <label>อัปเดตเวอร์ชันอย่างเดียว (Domain OTA / เทียบเท่า Update-PhotoBooth.bat)</label>
          <div className="row">
            <input readOnly value={updateCmd} style={{ flex: 1, fontFamily: 'monospace' }} />
            <button
              type="button"
              className="secondary"
              onClick={async () => {
                await navigator.clipboard.writeText(updateCmd).catch(() => {});
                setCopiedUpdateCmd(true);
                setTimeout(() => setCopiedUpdateCmd(false), 2500);
              }}
            >
              <Copy size={14} /> {copiedUpdateCmd ? 'คัดลอกแล้ว' : 'คัดลอก Update'}
            </button>
          </div>
        </div>

        <div className="field" style={{ margin: 0 }}>
          <label>เปิด/ซ่อม Remote SSH 24/7 อย่างเดียว (OpenSSH + PhotoBooth-RemoteSSH)</label>
          <div className="row">
            <input readOnly value={sshCmd} style={{ flex: 1, fontFamily: 'monospace' }} />
            <button
              type="button"
              className="secondary"
              onClick={async () => {
                await navigator.clipboard.writeText(sshCmd).catch(() => {});
                setCopiedSshCmd(true);
                setTimeout(() => setCopiedSshCmd(false), 2500);
              }}
            >
              <Copy size={14} /> {copiedSshCmd ? 'คัดลอกแล้ว' : 'คัดลอก SSH'}
            </button>
          </div>
        </div>
      </div>

      <div className={isSuperAdmin ? 'grid-split' : 'stack'}>
        {isSuperAdmin && (
          <div className="card">
            <h2>อัปโหลด Windows Release (.zip)</h2>
            <form onSubmit={handleUpload} className="stack">
              <div className="grid-2">
                <div className="field">
                  <label>เวอร์ชัน (SemVer)</label>
                  <input
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                    placeholder="เช่น 1.1.0"
                    required
                  />
                </div>
                <div className="field">
                  <label>Channel</label>
                  <select value={channel} onChange={(e) => setChannel(e.target.value as 'stable' | 'beta')}>
                    <option value="stable">stable (ตู้ใช้งานจริง)</option>
                    <option value="beta">beta (ตู้ทดสอบ)</option>
                  </select>
                </div>
              </div>

              <div className="field">
                <label>Git Commit SHA (ไม่บังคับ)</label>
                <input
                  value={commitSha}
                  onChange={(e) => setCommitSha(e.target.value)}
                  placeholder="เช่น 06534ce"
                />
              </div>

              <div className="field">
                <label>Release Notes</label>
                <textarea
                  rows={2}
                  value={releaseNotes}
                  onChange={(e) => setReleaseNotes(e.target.value)}
                  placeholder="สรุปสิ่งเปลี่ยนแปลงในเวอร์ชันนี้"
                />
              </div>

              <div className="field">
                <label>ไฟล์ photobooth-windows-booth.zip (สร้างจาก npm run pack:windows)</label>
                <input
                  type="file"
                  accept=".zip,application/zip"
                  onChange={(e) => setZipFile(e.target.files?.[0] || null)}
                  required
                />
              </div>

              <button type="submit" disabled={uploading || !zipFile || !version.trim()}>
                <CloudUpload size={15} /> {uploading ? 'กำลังอัปโหลดและคำนวณ SHA-256...' : 'เผยแพร่ Release ใหม่'}
              </button>
            </form>
          </div>
        )}

        <div className="card">
          <h2>
            รายการ Release ล่าสุด ({previewReleases.length}
            {allReleases.length > previewReleases.length ? ` จาก ${allReleases.length}` : ''})
          </h2>
          {hiddenReleaseCount > 0 && (
            <p className="muted" style={{ margin: '0 0 10px' }}>
              แสดงเฉพาะ {RELEASES_LIST_PREVIEW_LIMIT} เวอร์ชันใหม่สุด — เวอร์ชันเก่าอีก {hiddenReleaseCount}{' '}
              รายการใช้เลือกจากเมนู Rollback ด้านบน / ต่อตู้ได้ตามปกติ
            </p>
          )}
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>เวอร์ชัน</th>
                  <th>Channel</th>
                  <th>ขนาด</th>
                  <th>SHA-256</th>
                  <th>เผยแพร่เมื่อ</th>
                  {isSuperAdmin && <th>จัดการ</th>}
                </tr>
              </thead>
              <tbody>
                {previewReleases.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>v{r.version}</strong>
                      {r.commitSha && <span className="muted"> ({r.commitSha})</span>}
                      {r.isLatest && (
                        <>
                          {' '}
                          <span className="badge ok">Latest</span>
                        </>
                      )}
                      {r.releaseNotes && <div className="muted">{r.releaseNotes}</div>}
                    </td>
                    <td>
                      <code>{r.channel}</code>
                    </td>
                    <td>{formatBytes(r.sizeBytes)}</td>
                    <td>
                      <code title={r.sha256}>{r.sha256.slice(0, 12)}...</code>
                    </td>
                    <td>{formatDateTimeTh(r.createdAt)}</td>
                    {isSuperAdmin && (
                      <td>
                        <div className="row">
                          {!r.isLatest && (
                            <>
                              <button
                                type="button"
                                className="sm secondary"
                                onClick={() => promoteRelease(r.id)}
                              >
                                <CheckCircle2 size={12} /> ตั้งเป็น Latest
                              </button>
                              <button type="button" className="sm danger" onClick={() => deleteRelease(r.id)}>
                                <Trash2 size={12} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
                {data && allReleases.length === 0 && (
                  <tr>
                    <td colSpan={isSuperAdmin ? 6 : 5} className="muted">
                      ยังไม่มี Release บนเซิร์ฟเวอร์ — อัปโหลดจากฟอร์มซ้ายมือ หรือรัน <code>npm run release:publish</code>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="between" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>สถานะเวอร์ชันเครื่องบูธทั้งหมด ({booths.length} เครื่อง)</h2>
          {hasActiveOta && (
            <span className="badge warn" style={{ fontSize: 12 }}>
              กำลังอัปเดต · รีเฟรชความคืบหน้าอัตโนมัติทุก 2.5 วิ
            </span>
          )}
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>เครื่องบูธ</th>
                <th>Channel</th>
                <th>เวอร์ชันที่ติดตั้งอยู่</th>
                <th>เวอร์ชันล่าสุดของ Channel</th>
                <th>สถานะอัปเดต</th>
                <th>ควบคุม OTA</th>
              </tr>
            </thead>
            <tbody>
              {booths.map((b) => {
                const latest = data?.latestByChannel[b.releaseChannel] || null;
                const targetRel = b.targetReleaseId ? releasesById.get(b.targetReleaseId) || null : null;
                const installed = b.hardwareStatus?.bridgeVersion || 'ยังไม่รายงาน';
                const expectedTag = latest
                  ? latest.commitSha
                    ? `${latest.version}+${latest.commitSha}`
                    : latest.version
                  : null;
                const isCurrent = Boolean(
                  latest &&
                  (installed === expectedTag ||
                    installed === latest.version ||
                    installed.startsWith(`${latest.version}+${latest.commitSha || ''}`)),
                );
                const activeOta = isBoothOtaActive(b);
                const progressPct = getEffectiveOtaProgress(b);
                const showProgressBar = activeOta || b.otaStatus === 'succeeded';
                const otaBadge = renderOtaStatusBadge(b, progressPct);
                const stuckDiag = getOtaStuckDiagnosis(b);
                const lastSeen = formatAgoTh(b.last_seen_at);
                const isOnline = isBoothOnline(b.last_seen_at);
                const pickedForBooth = boothTargetPick[b.id] || '';
                const barColor =
                  b.otaStatus === 'succeeded'
                    ? '#16a34a'
                    : b.otaStatus === 'queued'
                      ? stuckDiag?.severity === 'danger'
                        ? '#dc2626'
                        : '#d97706'
                      : '#0d9488';
                return (
                  <tr key={b.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span
                          title={isOnline ? `ออนไลน์ (${lastSeen.text})` : `ออฟไลน์ (${lastSeen.text})`}
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            background: isOnline ? '#16a34a' : '#dc2626',
                            display: 'inline-block',
                            flexShrink: 0,
                          }}
                        />
                        <strong>{b.name}</strong> <span className="muted">({b.id})</span>
                      </div>
                      <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
                        {isOnline ? `ออนไลน์ · ${lastSeen.text}` : `ออฟไลน์ · ${lastSeen.text}`}
                      </div>
                      {b.maintenance?.paused && (
                        <div style={{ marginTop: 3 }}>
                          <span className="badge danger">พักรับชำระเงินเฉพาะตู้</span>
                        </div>
                      )}
                    </td>
                    <td>
                      <select
                        value={b.releaseChannel}
                        onChange={(e) => updateBoothChannel(b.id, e.target.value as 'stable' | 'beta')}
                      >
                        <option value="stable">stable</option>
                        <option value="beta">beta</option>
                      </select>
                    </td>
                    <td>
                      <code>{installed}</code>
                    </td>
                    <td>
                      {targetRel ? (
                        <div>
                          <code>
                            เป้าหมาย: v{targetRel.version}
                            {targetRel.commitSha ? `+${targetRel.commitSha}` : ''}
                          </code>
                        </div>
                      ) : latest ? (
                        <code>
                          v{latest.version}
                          {latest.commitSha ? `+${latest.commitSha}` : ''}
                        </code>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td style={{ minWidth: 230 }}>
                      <div className="stack" style={{ gap: 5 }}>
                        <div>
                          {otaBadge ||
                            (b.targetReleaseId ? (
                              <span className="badge warn">รอเครื่องดึงอัปเดต · 5%</span>
                            ) : !latest ? (
                              <span className="badge">ยังไม่มี Release</span>
                            ) : isCurrent ? (
                              <span className="badge ok">ล่าสุดแล้ว</span>
                            ) : (
                              <span className="badge warn">มีเวอร์ชันใหม่</span>
                            ))}
                        </div>
                        {showProgressBar && (
                          <div style={{ width: '100%', maxWidth: 240 }}>
                            <div
                              style={{
                                height: 8,
                                borderRadius: 999,
                                background: '#e5e7eb',
                                overflow: 'hidden',
                              }}
                              role="progressbar"
                              aria-valuenow={progressPct}
                              aria-valuemin={0}
                              aria-valuemax={100}
                            >
                              <div
                                style={{
                                  width: `${progressPct}%`,
                                  height: '100%',
                                  background: barColor,
                                  borderRadius: 999,
                                  transition: 'width 0.35s ease',
                                }}
                              />
                            </div>
                          </div>
                        )}
                        {b.otaMessage && !b.otaError && (
                          <div style={{ fontSize: 11.5, color: '#374151', maxWidth: 240 }}>
                            {b.otaMessage}
                          </div>
                        )}
                        {stuckDiag && (
                          <div
                            style={{
                              fontSize: 11.5,
                              fontWeight: 600,
                              color: stuckDiag.severity === 'danger' ? '#b91c1c' : '#b45309',
                              maxWidth: 240,
                            }}
                          >
                            {stuckDiag.text}
                          </div>
                        )}
                        {b.otaError && (
                          <div style={{ fontSize: 11.5, color: '#b91c1c', maxWidth: 240 }} title={b.otaError}>
                            {b.otaError}
                          </div>
                        )}
                        {b.otaUpdatedAt && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {formatDateTimeTh(b.otaUpdatedAt)}
                          </div>
                        )}
                      </div>
                    </td>
                    <td>
                      <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
                        {(data?.releases.length || 0) > 0 && (
                          <>
                            <select
                              aria-label={`เลือกเวอร์ชันสำหรับ ${b.name}`}
                              value={pickedForBooth}
                              onChange={(e) =>
                                setBoothTargetPick((prev) => ({ ...prev, [b.id]: e.target.value }))
                              }
                              style={{ maxWidth: 145, fontSize: 12 }}
                            >
                              <option value="">Latest ({b.releaseChannel})</option>
                              {(data?.releases || []).map((r) => (
                                <option key={r.id} value={r.id}>
                                  v{r.version} [{r.channel}]
                                </option>
                              ))}
                            </select>
                            <button
                              type="button"
                              className="sm secondary"
                              disabled={busy}
                              title="ส่งคำสั่งให้อัปเดตเมื่อหน้าตู้ว่าง (หรืออัตโนมัติเมื่อไม่มีการใช้งานครบ 5 นาที)"
                              onClick={() =>
                                void triggerBoothUpdate(b.id, false, pickedForBooth || undefined, false)
                              }
                            >
                              {pickedForBooth ? <RotateCcw size={12} /> : <Download size={12} />}{' '}
                              {pickedForBooth ? 'สลับ/Rollback เมื่อว่าง' : 'อัปเดตเมื่อว่าง'}
                            </button>
                            {isSuperAdmin && (
                              <button
                                type="button"
                                className="sm"
                                disabled={busy}
                                title="ตั้งค่า emergencyUpdate=true เพื่อบังคับอัปเดตทันทีโดยไม่รอ kioskIdle (ใช้เมื่อยืนยันว่าไม่มีลูกค้าอยู่หน้าตู้)"
                                onClick={() => void handleForceUpdateBooth(b, pickedForBooth || undefined)}
                              >
                                <AlertTriangle size={12} /> บังคับอัปเดตทันที (Force Update)
                              </button>
                            )}
                          </>
                        )}
                        {b.targetReleaseId && (
                          <button
                            type="button"
                            className="sm secondary"
                            disabled={busy}
                            onClick={() => void triggerBoothUpdate(b.id, true)}
                          >
                            ยกเลิก
                          </button>
                        )}
                        <button
                          type="button"
                          className={b.maintenance?.paused ? 'sm' : 'sm secondary'}
                          disabled={busy}
                          onClick={() => void handleToggleBoothMaintenance(b)}
                        >
                          {b.maintenance?.paused ? <PlayCircle size={12} /> : <PauseCircle size={12} />}{' '}
                          {b.maintenance?.paused ? 'เปิดรับเงิน' : 'พักตู้'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
              {booths.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">
                    ยังไม่มีเครื่องบูธที่ลงทะเบียน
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
