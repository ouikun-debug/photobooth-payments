import { FormEvent, useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Cpu,
  Download,
  Lock,
  Printer,
  RefreshCw,
  Save,
  Settings,
  X,
} from 'lucide-react';
import type { CloudflareTunnelStatus, HardwareInventoryReport } from '../../../shared/types';
import { DslrLiveViewCanvas } from './DslrLiveViewCanvas';

interface LocalStatus {
  configured: boolean;
  pinRequired: boolean;
  boothId: string;
  bridgeVersion: string;
  commit: string | null;
  platform: string;
  centralReachable: boolean;
  pendingUpdate: boolean;
  updateAvailable: boolean;
  lastOtaCheckAt: string | null;
  autoOtaUpdate: boolean;
}

interface LocalConfigResponse {
  config: {
    centralApiUrl: string;
    boothId: string;
    hasBoothToken: boolean;
    boothTokenMasked: string;
    localPort: number;
    printerName: string;
    printDryRun: boolean;
    dslrApiUrl: string;
    dslrCaptureDir: string;
    dslrCaptureCmd: string;
    dslrCaptureMode?: string;
    dslrIso?: string;
    dslrShutterSpeed?: string;
    dslrAperture?: string;
    dslrExposureComp?: string;
    dslrWhiteBalance?: string;
    browserPath: string;
    kioskScaleFactor: string;
    boothBundleUrl: string;
    hasCustomPin: boolean;
    autoOtaUpdate: boolean;
    cfTunnelAuto?: boolean;
    hasCfTunnelToken?: boolean;
    cfTunnelTokenMasked?: string;
    cfTunnelPublicUrl?: string;
    cfRemoteTarget?: string;
    cfRemoteHost?: string;
    envFilePath: string;
  };
  printers: string[];
  platform: string;
  bridgeVersion: string;
  commit: string | null;
  centralReachable: boolean;
  cloudflareTunnel?: CloudflareTunnelStatus | null;
  ota: {
    currentVersion: string;
    currentCommit: string | null;
    latestRelease: {
      id: string;
      version: string;
      channel: string;
      commitSha: string | null;
      releaseNotes: string;
    } | null;
    updateAvailable: boolean;
    forceUpdate: boolean;
    lastCheckedAt: string | null;
  };
}

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
}

async function localApi<T>(url: string, setupToken: string | null, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(setupToken ? { 'X-Setup-Token': setupToken } : {}),
  };
  const res = await fetch(url, {
    ...options,
    headers: { ...headers, ...(options.headers as Record<string, string>) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export function LocalSetupModal({ open, onClose, onSaved }: Props) {
  const [status, setStatus] = useState<LocalStatus | null>(null);
  const [setupToken, setSetupToken] = useState<string | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [cfgData, setCfgData] = useState<LocalConfigResponse | null>(null);

  // Form fields mirroring .env.agent
  const [quickPaste, setQuickPaste] = useState('');
  const [centralApiUrl, setCentralApiUrl] = useState('https://photobooth.betweensunandmoon.coffee');
  const [boothId, setBoothId] = useState('');
  const [boothToken, setBoothToken] = useState('');
  const [printerName, setPrinterName] = useState('');
  const [printDryRun, setPrintDryRun] = useState(false);
  const [dslrApiUrl, setDslrApiUrl] = useState('http://127.0.0.1:5513');
  const [dslrCaptureDir, setDslrCaptureDir] = useState('');
  const [dslrCaptureCmd, setDslrCaptureCmd] = useState('');
  const [dslrCaptureMode, setDslrCaptureMode] = useState('Capture');
  const [dslrIso, setDslrIso] = useState('');
  const [dslrShutterSpeed, setDslrShutterSpeed] = useState('');
  const [dslrAperture, setDslrAperture] = useState('');
  const [dslrExposureComp, setDslrExposureComp] = useState('');
  const [dslrWhiteBalance, setDslrWhiteBalance] = useState('');
  const [cameraSettingFields, setCameraSettingFields] = useState<
    Array<{
      key: string;
      labelTh: string;
      hintTh?: string;
      current: string;
      options: string[];
      saved?: string;
    }>
  >([]);
  const [cameraSettingsMeta, setCameraSettingsMeta] = useState<{
    supported: boolean;
    transport?: string | null;
    provider?: string | null;
    error?: string | null;
    lastApply?: {
      at?: string | null;
      ok?: boolean;
      skipped?: boolean;
      reason?: string | null;
      attempt?: number | null;
      provider?: string | null;
      error?: string | null;
    } | null;
    driftCount?: number;
  } | null>(null);
  const [cameraSettingsBusy, setCameraSettingsBusy] = useState(false);
  const [showDslrLiveTest, setShowDslrLiveTest] = useState(false);
  const [browserPath, setBrowserPath] = useState('');
  const [kioskScaleFactor, setKioskScaleFactor] = useState('');
  const [setupPin, setSetupPin] = useState('');
  const [autoOtaUpdate, setAutoOtaUpdate] = useState(false);
  const [cfTunnelAuto, setCfTunnelAuto] = useState(true);
  const [cfTunnelToken, setCfTunnelToken] = useState('');
  const [cfTunnelPublicUrl, setCfTunnelPublicUrl] = useState('');
  const [cfRemoteTarget, setCfRemoteTarget] = useState('auto');
  const [cfRemoteHost, setCfRemoteHost] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Diagnostics & local logs state
  const [diagLoading, setDiagLoading] = useState(false);
  const [scanBusy, setScanBusy] = useState(false);
  const [hardwareReport, setHardwareReport] = useState<HardwareInventoryReport | null>(null);
  const [printerHealth, setPrinterHealth] = useState<{
    ok: boolean;
    code: string;
    severity: string;
    message: string;
    spoolerJobs: number;
    printerName?: string;
    paper?: {
      rollCapacity: number;
      lowThreshold: number;
      remaining: number;
      totalPrinted: number;
      isLow: boolean;
      isEmpty: boolean;
    };
  } | null>(null);
  const [localLogs, setLocalLogs] = useState<
    Array<{ occurredAt: string; category: string; severity: string; code: string; message: string }>
  >([]);
  const [rollCapInput, setRollCapInput] = useState('400');

  const loadDiagnostics = useCallback(async (tok: string | null) => {
    setDiagLoading(true);
    try {
      const res = await localApi<{
        logs: Array<{
          occurredAt: string;
          category: string;
          severity: string;
          code: string;
          message: string;
        }>;
        printerHealth: NonNullable<typeof printerHealth>;
        hardwareReport?: HardwareInventoryReport | null;
      }>('/api/local/logs?limit=50', tok);
      setLocalLogs(res.logs || []);
      setPrinterHealth(res.printerHealth || null);
      if (res.hardwareReport) {
        setHardwareReport(res.hardwareReport);
      }
      if (res.printerHealth?.paper?.rollCapacity) {
        setRollCapInput(String(res.printerHealth.paper.rollCapacity));
      }
    } catch {
      // ignore diagnostics load failure
    } finally {
      setDiagLoading(false);
    }
  }, []);

  async function handleFullHardwareScan() {
    setScanBusy(true);
    setError(null);
    setNotice(null);
    try {
      const browserCameras: Array<{ name: string; deviceId?: string }> = [];
      if (navigator.mediaDevices?.enumerateDevices) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          devices
            .filter((d) => d.kind === 'videoinput')
            .forEach((d, idx) => {
              browserCameras.push({
                name: d.label || `Browser Video Camera #${idx + 1}`,
                deviceId: d.deviceId || '',
              });
            });
        } catch {
          // ignore media device permission errors during passive scan
        }
      }
      const res = await localApi<{ ok: boolean; report: HardwareInventoryReport }>(
        '/api/local/diagnostics/scan',
        setupToken,
        {
          method: 'POST',
          body: JSON.stringify({ browserCameras }),
        },
      );
      setHardwareReport(res.report);
      setNotice(`สแกนอุปกรณ์เสร็จแล้วและบันทึก Log เรียบร้อย: ${res.report.summaryLine}`);
      await loadDiagnostics(setupToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'สแกนอุปกรณ์ไม่สำเร็จ');
    } finally {
      setScanBusy(false);
    }
  }

  const hydrateForm = useCallback((res: LocalConfigResponse) => {
    setCfgData(res);
    setCentralApiUrl(res.config.centralApiUrl || 'https://photobooth.betweensunandmoon.coffee');
    setBoothId(res.config.boothId || '');
    setBoothToken('');
    setPrinterName(res.config.printerName || '');
    setPrintDryRun(res.config.printDryRun);
    setDslrApiUrl(res.config.dslrApiUrl || 'http://127.0.0.1:5513');
    setDslrCaptureDir(res.config.dslrCaptureDir || '');
    setDslrCaptureCmd(res.config.dslrCaptureCmd || '');
    setDslrCaptureMode(res.config.dslrCaptureMode || 'Capture');
    setDslrIso(res.config.dslrIso || '');
    setDslrShutterSpeed(res.config.dslrShutterSpeed || '');
    setDslrAperture(res.config.dslrAperture || '');
    setDslrExposureComp(res.config.dslrExposureComp || '');
    setDslrWhiteBalance(res.config.dslrWhiteBalance || '');
    setBrowserPath(res.config.browserPath || '');
    setKioskScaleFactor(res.config.kioskScaleFactor || '');
    setSetupPin('');
    setAutoOtaUpdate(res.config.autoOtaUpdate);
    setCfTunnelAuto(res.config.cfTunnelAuto !== false);
    setCfTunnelToken('');
    setCfTunnelPublicUrl(res.config.cfTunnelPublicUrl || '');
    setCfRemoteTarget(res.config.cfRemoteTarget || 'auto');
    setCfRemoteHost(res.config.cfRemoteHost || '');
  }, []);

  const loadCameraSettings = useCallback(async (tok: string | null) => {
    if (!tok) return;
    try {
      const res = await localApi<{
        ok: boolean;
        supported: boolean;
        transport?: string | null;
        provider?: string | null;
        error?: string | null;
        fields: Array<{
          key: string;
          labelTh: string;
          hintTh?: string;
          current: string;
          options: string[];
          saved?: string;
        }>;
        saved?: {
          iso?: string;
          shutterSpeed?: string;
          aperture?: string;
          exposureComp?: string;
          whiteBalance?: string;
        };
        lastApply?: {
          at?: string | null;
          ok?: boolean;
          skipped?: boolean;
          reason?: string | null;
          attempt?: number | null;
          provider?: string | null;
          error?: string | null;
        } | null;
      }>('/api/local/camera/settings', tok);
      const fields = Array.isArray(res.fields) ? res.fields : [];
      const driftCount = fields.filter((f) => {
        const saved = String(f.saved || '').trim();
        const current = String(f.current || '').trim();
        return Boolean(saved && current && saved !== current);
      }).length;
      setCameraSettingsMeta({
        supported: Boolean(res.supported),
        transport: res.transport,
        provider: res.provider,
        error: res.error,
        lastApply: res.lastApply || null,
        driftCount,
      });
      setCameraSettingFields(fields);
      if (res.saved) {
        if (res.saved.iso) setDslrIso(res.saved.iso);
        if (res.saved.shutterSpeed) setDslrShutterSpeed(res.saved.shutterSpeed);
        if (res.saved.aperture) setDslrAperture(res.saved.aperture);
        if (res.saved.exposureComp) setDslrExposureComp(res.saved.exposureComp);
        if (res.saved.whiteBalance) setDslrWhiteBalance(res.saved.whiteBalance);
      }
      for (const f of fields) {
        const cur = f.current || f.saved || '';
        if (!cur) continue;
        if (f.key === 'iso') setDslrIso(cur);
        if (f.key === 'shutterSpeed') setDslrShutterSpeed(cur);
        if (f.key === 'aperture') setDslrAperture(cur);
        if (f.key === 'exposureComp') setDslrExposureComp(cur);
        if (f.key === 'whiteBalance') setDslrWhiteBalance(cur);
      }
    } catch {
      setCameraSettingsMeta({ supported: false, error: 'โหลดค่ากล้องไม่สำเร็จ' });
    }
  }, []);

  const loadConfig = useCallback(
    async (tok: string | null) => {
      const res = await localApi<LocalConfigResponse>('/api/local/config', tok);
      hydrateForm(res);
      void loadDiagnostics(tok);
      void loadCameraSettings(tok);
    },
    [hydrateForm, loadDiagnostics, loadCameraSettings],
  );

  async function handleResetPaper() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const cap = Math.max(10, Math.min(5000, Number(rollCapInput) || 400));
      const res = await localApi<{ ok: boolean; paper: { remaining: number; rollCapacity: number } }>(
        '/api/local/printer/reset-paper',
        setupToken,
        {
          method: 'POST',
          body: JSON.stringify({ rollCapacity: cap }),
        },
      );
      setNotice(`รีเซ็ตม้วนกระดาษเรียบร้อย (${res.paper.remaining}/${res.paper.rollCapacity} แผ่น)`);
      await loadDiagnostics(setupToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'รีเซ็ตตัวนับกระดาษไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleClearPrintQueue() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await localApi<{ ok: boolean; result: { cleared?: number } }>(
        '/api/local/printer/clear-queue',
        setupToken,
        { method: 'POST', body: '{}' },
      );
      setNotice(`ล้างคิวพิมพ์ค้างบน Windows Spooler เรียบร้อย (${res.result?.cleared ?? 0} งาน)`);
      await loadDiagnostics(setupToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ล้างคิวพิมพ์ไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    setError(null);
    setNotice(null);
    localApi<LocalStatus>('/api/local/status', null)
      .then(async (st) => {
        setStatus(st);
        if (!st.pinRequired) {
          const unlocked = await localApi<{ setupToken: string }>('/api/local/unlock', null, {
            method: 'POST',
            body: JSON.stringify({}),
          });
          setSetupToken(unlocked.setupToken);
          await loadConfig(unlocked.setupToken);
        } else if (setupToken) {
          await loadConfig(setupToken).catch(() => setSetupToken(null));
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'ไม่สามารถติดต่อ Booth Bridge ได้'));
  }, [open, loadConfig, setupToken]);

  if (!open) return null;

  async function handleUnlock(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await localApi<{ setupToken: string }>('/api/local/unlock', null, {
        method: 'POST',
        body: JSON.stringify({ pin: pinInput.trim() }),
      });
      setPinInput('');
      setSetupToken(res.setupToken);
      await loadConfig(res.setupToken);
    } catch {
      setError('รหัส PIN ช่างไม่ถูกต้อง (ค่าเริ่มต้นคือ 0000)');
    } finally {
      setBusy(false);
    }
  }

  function applyQuickPaste(raw: string) {
    setQuickPaste(raw);
    const idMatch = /PB_BOOTH_ID=['"]?([a-z0-9-]+)['"]?/i.exec(raw);
    const tokMatch = /PB_BOOTH_TOKEN=['"]?([^\s'";]+)['"]?/i.exec(raw);
    const urlMatch = /(https:\/\/[^\s/'"]+)\/install\.ps1/i.exec(raw);
    if (idMatch) setBoothId(idMatch[1].toLowerCase());
    if (tokMatch) setBoothToken(tokMatch[1]);
    if (urlMatch) setCentralApiUrl(urlMatch[1]);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await localApi<{
        ok: boolean;
        centralReachable: boolean;
        requiresKioskRestart: boolean;
      }>('/api/local/config', setupToken, {
        method: 'PUT',
        body: JSON.stringify({
          centralApiUrl: centralApiUrl.trim(),
          boothId: boothId.trim(),
          boothToken: boothToken.trim() || undefined,
          printerName: printerName.trim(),
          printDryRun,
          dslrApiUrl: dslrApiUrl.trim(),
          dslrCaptureDir: dslrCaptureDir.trim(),
          dslrCaptureCmd: dslrCaptureCmd.trim(),
          dslrCaptureMode: dslrCaptureMode === 'CaptureNoAf' ? 'CaptureNoAf' : 'Capture',
          dslrIso: dslrIso.trim(),
          dslrShutterSpeed: dslrShutterSpeed.trim(),
          dslrAperture: dslrAperture.trim(),
          dslrExposureComp: dslrExposureComp.trim(),
          dslrWhiteBalance: dslrWhiteBalance.trim(),
          browserPath: browserPath.trim(),
          kioskScaleFactor: kioskScaleFactor.trim(),
          setupPin: setupPin.trim() || undefined,
          autoOtaUpdate,
          cfTunnelAuto,
          cfTunnelToken: cfTunnelToken.trim() || undefined,
          cfTunnelPublicUrl: cfTunnelPublicUrl.trim(),
          cfRemoteTarget: cfRemoteTarget.trim() || 'auto',
          cfRemoteHost: cfRemoteHost.trim(),
        }),
      });
      await loadConfig(setupToken);
      onSaved();
      setNotice(
        `บันทึก .env.agent เรียบร้อย! ${
          res.centralReachable
            ? 'เชื่อมต่อเซิร์ฟเวอร์กลางสำเร็จ'
            : 'บันทึกแล้ว แต่ยังติดต่อเซิร์ฟเวอร์กลางไม่ได้ (เช็กเน็ตหรือ BOOTH_TOKEN)'
        }${res.requiresKioskRestart ? ' — กรุณาปิดและเปิด Kiosk ใหม่เพื่อให้ขนาดจอ/เบราว์เซอร์มีผล' : ''}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'บันทึกการตั้งค่าไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleRestartCfTunnel() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await localApi('/api/local/cf-tunnel/restart', setupToken, { method: 'POST' });
      await loadConfig(setupToken);
      setNotice('รีสตาร์ต Cloudflare Tunnel แล้ว — ระบบจะแชร์ลิงก์ขึ้น Dashboard อัตโนมัติภายใน ~5 วินาที');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'รีสตาร์ต Cloudflare Tunnel ไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function handleTestPrinter() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await localApi<{ result: { status: string; dryRun?: boolean } }>(
        '/api/local/test-printer',
        setupToken,
        { method: 'POST', body: JSON.stringify({ printerName: printerName.trim() }) },
      );
      setNotice(
        res.result.dryRun
          ? 'ทดสอบพิมพ์สำเร็จ (โหมด Dry-Run — ไม่ใช้กระดาษจริง)'
          : `ส่งคำสั่งทดสอบพิมพ์สำเร็จ (${res.result.status})`,
      );
    } catch (err) {
      setError(`ทดสอบพิมพ์ไม่สำเร็จ: ${err instanceof Error ? err.message : 'error'}`);
    } finally {
      setBusy(false);
    }
  }

  function cameraFieldValue(key: string): string {
    if (key === 'iso') return dslrIso;
    if (key === 'shutterSpeed') return dslrShutterSpeed;
    if (key === 'aperture') return dslrAperture;
    if (key === 'exposureComp') return dslrExposureComp;
    if (key === 'whiteBalance') return dslrWhiteBalance;
    return '';
  }

  function setCameraFieldValue(key: string, value: string) {
    if (key === 'iso') setDslrIso(value);
    else if (key === 'shutterSpeed') setDslrShutterSpeed(value);
    else if (key === 'aperture') setDslrAperture(value);
    else if (key === 'exposureComp') setDslrExposureComp(value);
    else if (key === 'whiteBalance') setDslrWhiteBalance(value);
  }

  async function handleApplyCameraSettings() {
    setCameraSettingsBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await localApi<{
        ok: boolean;
        apply?: { ok?: boolean; error?: string; results?: Array<{ key: string; ok: boolean }> };
      }>('/api/local/camera/settings', setupToken, {
        method: 'PUT',
        body: JSON.stringify({
          persist: true,
          apply: true,
          iso: dslrIso.trim(),
          shutterSpeed: dslrShutterSpeed.trim(),
          aperture: dslrAperture.trim(),
          exposureComp: dslrExposureComp.trim(),
          whiteBalance: dslrWhiteBalance.trim(),
        }),
      });
      const appliedOk = res.apply?.ok !== false;
      const failKeys = (res.apply?.results || []).filter((r) => !r.ok).map((r) => r.key);
      setNotice(
        appliedOk
          ? 'ส่งค่ากล้องไปยัง DSLR แล้ว และบันทึกลง .env.agent แล้ว — ลองดูภาพสดเพื่อเช็กแสง'
          : `บันทึกค่าแล้ว แต่กล้องรับไม่ครบ (${failKeys.join(', ') || res.apply?.error || 'error'}) — เช็กโหมดกล้อง Manual/Aperture และ USB`,
      );
      await loadCameraSettings(setupToken);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ปรับค่ากล้องไม่สำเร็จ');
    } finally {
      setCameraSettingsBusy(false);
    }
  }

  async function handleTestDslr() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await localApi<{
        ok: boolean;
        mode: string;
        dslrProvider?: string;
        webserverReachable?: boolean;
        cameraConnected?: boolean;
        cameras?: string[];
      }>('/api/local/test-dslr', setupToken, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (res.ok) {
        const camNames =
          Array.isArray(res.cameras) && res.cameras.length > 0 ? ` (${res.cameras.join(', ')})` : '';
        const pathLabel =
          res.dslrProvider === 'headless'
            ? 'headless :5514'
            : res.dslrProvider === 'digicamcontrol'
              ? 'digiCam :5513'
              : res.mode || 'dslr';
        setNotice(`เชื่อมต่อกล้อง DSLR พร้อมใช้งาน${camNames} — เส้นทาง: ${pathLabel}`);
        setShowDslrLiveTest(true);
      } else if (res.webserverReachable && res.cameraConnected === false) {
        setError(
          res.dslrProvider === 'headless'
            ? 'พบ pb-camera-daemon (พอร์ต 5514) แล้ว แต่ยังตรวจไม่พบกล้อง Nikon/Canon — เช็กสวิตช์กล้อง, สาย USB (PTP) และปิด Wi-Fi ในตัวกล้อง'
            : 'พบ digiCamControl Webserver (พอร์ต 5513) แล้ว แต่ยังตรวจไม่พบกล้อง Nikon/Canon ต่อสาย USB — เช็กสวิตช์กล้อง, สาย USB และปิด Wi-Fi ในตัวกล้อง',
        );
      } else {
        setError(
          res.dslrProvider === 'headless'
            ? `ไม่พบ pb-camera-daemon (โหมด: ${res.mode}) — รัน Start-PhotoBooth.bat หรือเช็กพอร์ต 5514`
            : `ไม่พบ digiCamControl Webserver (โหมด: ${res.mode}) — ตรวจสอบว่าเปิดโปรแกรมและติ๊ก Enable webserver (พอร์ต 5513) แล้ว`,
        );
      }
    } catch (err) {
      setError(`ทดสอบ DSLR ไม่สำเร็จ: ${err instanceof Error ? err.message : 'error'}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleCheckOta() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const info = await localApi<{
        hasRelease: boolean;
        updateAvailable: boolean;
        release?: { version: string; channel: string } | null;
      }>('/api/local/ota/check', setupToken);
      await loadConfig(setupToken);
      if (!info.hasRelease) {
        setNotice('ยังไม่มีไฟล์อัปเดตบนเซิร์ฟเวอร์กลาง');
      } else if (info.updateAvailable && info.release) {
        setNotice(`พบเวอร์ชันใหม่ v${info.release.version} (${info.release.channel}) พร้อมอัปเดต!`);
      } else {
        setNotice('เครื่องตู้เป็นเวอร์ชันล่าสุดแล้ว');
      }
    } catch (err) {
      setError(`เช็กอัปเดตไม่สำเร็จ: ${err instanceof Error ? err.message : 'error'}`);
    } finally {
      setBusy(false);
    }
  }

  async function handleApplyOta() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await localApi('/api/local/ota/apply', setupToken, { method: 'POST', body: JSON.stringify({}) });
      setNotice('เริ่มกระบวนการอัปเดต OTA (ตรวจ SHA-256 + Auto-Rollback) แล้ว หน้าจอจะรีสตาร์ตเองในไม่กี่วินาที...');
    } catch (err) {
      setError(`เริ่มอัปเดตไม่ได้: ${err instanceof Error ? err.message : 'error'}`);
    } finally {
      setBusy(false);
    }
  }

  const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '10px 12px',
    borderRadius: 10,
    border: '1px solid rgba(255,255,255,0.2)',
    background: 'rgba(15,23,42,0.85)',
    color: '#f8fafc',
    fontSize: 14,
  };

  const labelStyle: React.CSSProperties = {
    display: 'block',
    fontSize: 12,
    opacity: 0.85,
    marginBottom: 4,
    fontWeight: 600,
  };

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        background: 'rgba(2,6,23,0.88)',
        backdropFilter: 'blur(8px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
        overflowY: 'auto',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 780,
          maxHeight: '92vh',
          overflowY: 'auto',
          background: '#0f172a',
          color: '#f8fafc',
          border: '1px solid rgba(148,163,184,0.3)',
          borderRadius: 18,
          padding: 24,
          boxShadow: '0 24px 60px rgba(0,0,0,0.6)',
        }}
      >
        <div
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 16 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <Settings size={22} color="#38bdf8" />
            <div>
              <h2 style={{ margin: 0, fontSize: 20 }}>ตั้งค่าเครื่องตู้ (.env.agent) &amp; ฮาร์ดแวร์ในเครื่อง</h2>
              <div style={{ fontSize: 12, opacity: 0.7 }}>
                Bridge v{status?.bridgeVersion || '1.0.0'}
                {status?.commit ? ` (${status.commit})` : ''} · เชื่อมต่อเฉพาะ 127.0.0.1 ในเครื่องนี้เท่านั้น
              </div>
            </div>
          </div>
          {status?.configured && (
            <button
              type="button"
              className="btn secondary"
              onClick={onClose}
              style={{ padding: '8px 12px', minHeight: 'auto' }}
            >
              <X size={18} /> ปิด
            </button>
          )}
        </div>

        {error && (
          <div
            style={{
              background: 'rgba(239,68,68,0.2)',
              border: '1px solid #ef4444',
              color: '#fecaca',
              padding: '10px 14px',
              borderRadius: 10,
              marginBottom: 14,
              fontSize: 14,
            }}
          >
            {error}
          </div>
        )}
        {notice && (
          <div
            style={{
              background: 'rgba(16,185,129,0.2)',
              border: '1px solid #10b981',
              color: '#a7f3d0',
              padding: '10px 14px',
              borderRadius: 10,
              marginBottom: 14,
              fontSize: 14,
            }}
          >
            {notice}
          </div>
        )}

        {status?.pinRequired && !cfgData ? (
          <form
            onSubmit={handleUnlock}
            style={{ display: 'grid', gap: 14, maxWidth: 360, margin: '24px auto' }}
          >
            <div style={{ textAlign: 'center' }}>
              <Lock size={36} color="#38bdf8" style={{ marginBottom: 8 }} />
              <h3 style={{ margin: '0 0 6px' }}>กรอกรหัส PIN ช่าง / เจ้าของตู้</h3>
              <p style={{ margin: 0, fontSize: 13, opacity: 0.75 }}>
                ค่าเริ่มต้นคือ <code>0000</code> (เปลี่ยนได้หลังปลดล็อก)
              </p>
            </div>
            <input
              type="password"
              inputMode="numeric"
              value={pinInput}
              onChange={(e) => setPinInput(e.target.value)}
              placeholder="รหัส PIN 4-8 หลัก"
              style={{ ...inputStyle, textAlign: 'center', fontSize: 22, letterSpacing: 6 }}
              autoFocus
              required
            />
            <button type="submit" className="btn" disabled={busy || !pinInput.trim()}>
              {busy ? 'กำลังตรวจสอบ...' : 'ปลดล็อกหน้าตั้งค่า'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleSave} style={{ display: 'grid', gap: 18 }}>
            {/* Quick-Paste Helper */}
            {!cfgData?.config.hasBoothToken && (
              <div
                style={{
                  background: 'rgba(56,189,248,0.12)',
                  border: '1px solid rgba(56,189,248,0.35)',
                  borderRadius: 12,
                  padding: 14,
                }}
              >
                <label style={labelStyle}>วางคำสั่งติดตั้งจากหน้า Owner Dashboard เพื่อกรอกอัตโนมัติ (ไม่บังคับ)</label>
                <input
                  value={quickPaste}
                  onChange={(e) => applyQuickPaste(e.target.value)}
                  placeholder="$env:PB_BOOTH_ID='...'; $env:PB_BOOTH_TOKEN='...'; irm https://.../install.ps1 | iex"
                  style={inputStyle}
                />
              </div>
            )}

            {/* Section 1: Central Connection */}
            <div style={{ border: '1px solid rgba(148,163,184,0.2)', borderRadius: 12, padding: 14 }}>
              <h3 style={{ margin: '0 0 12px', fontSize: 15, color: '#38bdf8' }}>
                1. การเชื่อมต่อเซิร์ฟเวอร์กลางและรหัสเครื่อง
              </h3>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={labelStyle}>CENTRAL_API_URL (HTTPS)</label>
                  <input
                    value={centralApiUrl}
                    onChange={(e) => setCentralApiUrl(e.target.value)}
                    style={inputStyle}
                    required
                  />
                </div>
                <div>
                  <label style={labelStyle}>BOOTH_ID</label>
                  <input
                    value={boothId}
                    onChange={(e) => setBoothId(e.target.value.toLowerCase())}
                    placeholder="เช่น cafe-ari-01"
                    style={inputStyle}
                    required
                  />
                </div>
                <div>
                  <label style={labelStyle}>
                    BOOTH_TOKEN{' '}
                    {cfgData?.config.hasBoothToken
                      ? `(ตั้งไว้แล้ว: ${cfgData.config.boothTokenMasked} — เว้นว่างถ้าไม่เปลี่ยน)`
                      : '(จำเป็นต้องกรอก)'}
                  </label>
                  <input
                    type="password"
                    value={boothToken}
                    onChange={(e) => setBoothToken(e.target.value)}
                    placeholder={cfgData?.config.hasBoothToken ? 'เว้นว่างเพื่อใช้ Token เดิม' : 'วาง BOOTH_TOKEN'}
                    style={inputStyle}
                    required={!cfgData?.config.hasBoothToken}
                  />
                </div>
                <div>
                  <label style={labelStyle}>เปลี่ยนรหัส PIN ช่าง (4-8 หลัก, เว้นว่าง = ใช้ค่าเดิม)</label>
                  <input
                    type="password"
                    inputMode="numeric"
                    value={setupPin}
                    onChange={(e) => setSetupPin(e.target.value.replace(/[^0-9]/g, '').slice(0, 8))}
                    placeholder="เช่น 1234"
                    style={inputStyle}
                  />
                </div>
              </div>
            </div>

            {/* Section 2: Printer & DSLR */}
            <div style={{ border: '1px solid rgba(148,163,184,0.2)', borderRadius: 12, padding: 14 }}>
              <h3 style={{ margin: '0 0 12px', fontSize: 15, color: '#38bdf8' }}>
                2. เครื่องพิมพ์และกล้อง USB DSLR
              </h3>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <label style={labelStyle}>PRINTER_NAME (เลือกจากเครื่องพิมพ์ใน Windows)</label>
                  <select
                    value={printerName}
                    onChange={(e) => setPrinterName(e.target.value)}
                    style={inputStyle}
                  >
                    <option value="">ใช้เครื่องพิมพ์เริ่มต้นของ Windows (Default)</option>
                    {(cfgData?.printers || []).map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                    {printerName && !(cfgData?.printers || []).includes(printerName) && (
                      <option value={printerName}>{printerName} (กำหนดเอง)</option>
                    )}
                  </select>
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8 }}>
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={handleTestPrinter}
                    disabled={busy}
                    style={{ padding: '10px 14px', minHeight: 'auto', fontSize: 13 }}
                  >
                    <Printer size={15} /> ทดสอบพิมพ์
                  </button>
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={handleTestDslr}
                    disabled={busy}
                    style={{ padding: '10px 14px', minHeight: 'auto', fontSize: 13 }}
                  >
                    <Camera size={15} /> ทดสอบ DSLR
                  </button>
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label
                    style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 14 }}
                  >
                    <input
                      type="checkbox"
                      checked={printDryRun}
                      onChange={(e) => setPrintDryRun(e.target.checked)}
                    />
                    <span>เปิดโหมดทดสอบพิมพ์ (PRINT_DRY_RUN — จำลองการพิมพ์โดยไม่ใช้กระดาษจริง)</span>
                  </label>
                </div>
                <div>
                  <label style={labelStyle}>DSLR_API_URL (Loopback เท่านั้น)</label>
                  <input
                    value={dslrApiUrl}
                    onChange={(e) => setDslrApiUrl(e.target.value)}
                    placeholder="http://127.0.0.1:5513"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>DSLR_CAPTURE_DIR (โฟลเดอร์ภาพจาก digiCamControl)</label>
                  <input
                    value={dslrCaptureDir}
                    onChange={(e) => setDslrCaptureDir(e.target.value)}
                    placeholder="เว้นว่างหากใช้ HTTP preview"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>โหมดกดชัตเตอร์ (โฟกัสก่อนถ่าย / ถ่ายทันที)</label>
                  <select
                    value={dslrCaptureMode}
                    onChange={(e) => setDslrCaptureMode(e.target.value)}
                    style={inputStyle}
                  >
                    <option value="Capture">Capture (ออโต้โฟกัสก่อนถ่าย — แนะนำทั่วไป)</option>
                    <option value="CaptureNoAf">CaptureNoAf (ล็อกโฟกัสถ่ายทันที — เร็วสุดสำหรับตู้ระยะคงที่)</option>
                  </select>
                </div>
                <div style={{ display: 'flex', alignItems: 'flex-end' }}>
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={() => setShowDslrLiveTest((v) => !v)}
                    style={{ padding: '10px 14px', minHeight: 'auto', fontSize: 13, width: '100%' }}
                  >
                    <Camera size={15} /> {showDslrLiveTest ? 'ปิดภาพสดทดสอบ DSLR' : 'ดูภาพสดทดสอบ DSLR (FPS)'}
                  </button>
                </div>
                {showDslrLiveTest && (
                  <div
                    style={{
                      gridColumn: '1 / -1',
                      height: 220,
                      borderRadius: 10,
                      overflow: 'hidden',
                      border: '1px solid rgba(56,189,248,0.4)',
                      background: '#020617',
                    }}
                  >
                    <DslrLiveViewCanvas mirror stopOnUnmount showMetricsOverlay />
                  </div>
                )}

                <div
                  style={{
                    gridColumn: '1 / -1',
                    marginTop: 4,
                    padding: 12,
                    borderRadius: 10,
                    background: 'rgba(15,23,42,0.55)',
                    border: '1px solid rgba(56,189,248,0.25)',
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      marginBottom: 10,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, fontSize: 14, color: '#7dd3fc' }}>ปรับแสงกล้อง DSLR</div>
                      <div style={{ fontSize: 12, opacity: 0.75, marginTop: 2 }}>
                        ISO / ความเร็วชัตเตอร์ / รูรับแสง / EV / ไวท์บาลานซ์ — ตั้งบนตัวกล้องเป็น Manual หรือ A แล้วค่อยส่งค่า
                        {cameraSettingsMeta?.provider
                          ? ` · ช่องทาง: ${cameraSettingsMeta.provider}${
                              cameraSettingsMeta.transport ? `/${cameraSettingsMeta.transport}` : ''
                            }`
                          : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn secondary"
                        disabled={busy || cameraSettingsBusy}
                        onClick={() => void loadCameraSettings(setupToken)}
                        style={{ padding: '8px 12px', minHeight: 'auto', fontSize: 12 }}
                      >
                        รีเฟรชค่าจากกล้อง
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy || cameraSettingsBusy}
                        onClick={() => void handleApplyCameraSettings()}
                        style={{ padding: '8px 12px', minHeight: 'auto', fontSize: 12 }}
                      >
                        {cameraSettingsBusy ? 'กำลังส่ง...' : 'ส่งค่าไปกล้อง + บันทึก'}
                      </button>
                    </div>
                  </div>
                  {cameraSettingsMeta && !cameraSettingsMeta.supported && (
                    <div style={{ fontSize: 12, color: '#fbbf24', marginBottom: 8 }}>
                      ยังอ่านค่าจากกล้องไม่ได้ตอนนี้
                      {cameraSettingsMeta.error ? ` (${cameraSettingsMeta.error})` : ''} —
                      ยังเลือกค่าสำรองและบันทึกได้ แล้วลองส่งใหม่เมื่อ USB พร้อม
                    </div>
                  )}
                  {cameraSettingsMeta?.lastApply && !cameraSettingsMeta.lastApply.skipped && (
                    <div
                      style={{
                        fontSize: 12,
                        color: cameraSettingsMeta.lastApply.ok ? '#86efac' : '#fbbf24',
                        marginBottom: 8,
                      }}
                    >
                      ผลส่งค่าล่าสุด: {cameraSettingsMeta.lastApply.ok ? 'สำเร็จ' : 'ยังไม่ติด'}
                      {cameraSettingsMeta.lastApply.reason ? ` · ${cameraSettingsMeta.lastApply.reason}` : ''}
                      {cameraSettingsMeta.lastApply.attempt
                        ? ` · ครั้งที่ ${cameraSettingsMeta.lastApply.attempt}`
                        : ''}
                      {cameraSettingsMeta.lastApply.error ? ` · ${cameraSettingsMeta.lastApply.error}` : ''}
                    </div>
                  )}
                  {(cameraSettingsMeta?.driftCount || 0) > 0 && (
                    <div style={{ fontSize: 12, color: '#fcd34d', marginBottom: 8 }}>
                      ค่าที่บันทึก ≠ ค่าบนกล้อง {cameraSettingsMeta?.driftCount} ช่อง — กด «ส่งค่าไปกล้อง + บันทึก» หรือรอ
                      Bridge retry หลังสตาร์ท/สลับหัวกล้อง
                    </div>
                  )}
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                    {(cameraSettingFields.length > 0
                      ? cameraSettingFields
                      : [
                          {
                            key: 'iso',
                            labelTh: 'ISO ความไวแสง',
                            hintTh: '',
                            current: dslrIso,
                            options: ['100', '200', '400', '800', '1600', '3200'],
                          },
                          {
                            key: 'shutterSpeed',
                            labelTh: 'ความเร็วชัตเตอร์',
                            hintTh: '',
                            current: dslrShutterSpeed,
                            options: ['1/60', '1/100', '1/125', '1/160', '1/200', '1/250', '1/500'],
                          },
                          {
                            key: 'aperture',
                            labelTh: 'รูรับแสง (f-number)',
                            hintTh: '',
                            current: dslrAperture,
                            options: ['f/3.5', 'f/4', 'f/5.6', 'f/8', 'f/11'],
                          },
                          {
                            key: 'exposureComp',
                            labelTh: 'ชดเชยแสง (EV)',
                            hintTh: '',
                            current: dslrExposureComp,
                            options: ['-1', '-0.7', '-0.3', '0', '0.3', '0.7', '1'],
                          },
                          {
                            key: 'whiteBalance',
                            labelTh: 'ไวท์บาลานซ์',
                            hintTh: '',
                            current: dslrWhiteBalance,
                            options: ['Auto', 'Daylight', 'Cloudy', 'Tungsten', 'Fluorescent', 'Flash'],
                          },
                        ]
                    ).map((field) => {
                      const value = cameraFieldValue(field.key);
                      const options = Array.from(new Set([...(field.options || []), value].filter(Boolean)));
                      return (
                        <div key={field.key}>
                          <label style={labelStyle}>{field.labelTh}</label>
                          <select
                            value={value}
                            onChange={(e) => setCameraFieldValue(field.key, e.target.value)}
                            style={inputStyle}
                          >
                            <option value="">— ไม่บังคับ / ใช้ค่าบนตัวกล้อง —</option>
                            {options.map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                          {field.hintTh ? (
                            <div style={{ fontSize: 11, opacity: 0.65, marginTop: 4 }}>{field.hintTh}</div>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div style={{ gridColumn: '1 / -1' }}>
                  <label style={labelStyle}>
                    DSLR_CAPTURE_CMD (คำสั่ง CLI เสริม — ใช้ {'{output}'} แทนพาธไฟล์)
                  </label>
                  <input
                    value={dslrCaptureCmd}
                    onChange={(e) => setDslrCaptureCmd(e.target.value)}
                    placeholder="เว้นว่างหากใช้ Webcam หรือ digiCamControl HTTP"
                    style={inputStyle}
                  />
                </div>
              </div>
            </div>

            {/* Section 3: Kiosk Display & Domain OTA */}
            <div style={{ border: '1px solid rgba(148,163,184,0.2)', borderRadius: 12, padding: 14 }}>
              <h3 style={{ margin: '0 0 12px', fontSize: 15, color: '#38bdf8' }}>
                3. หน้าจอ Kiosk และการอัปเดตซอฟต์แวร์ (Domain OTA)
              </h3>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                <div>
                  <label style={labelStyle}>KIOSK_SCALE_FACTOR (เช่น 0.9, 1.0, 1.25)</label>
                  <input
                    value={kioskScaleFactor}
                    onChange={(e) => setKioskScaleFactor(e.target.value)}
                    placeholder="เว้นว่าง = 1.0 อัตโนมัติ"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>BROWSER_PATH (เว้นว่าง = ค้นหา Chrome/Edge อัตโนมัติ)</label>
                  <input
                    value={browserPath}
                    onChange={(e) => setBrowserPath(e.target.value)}
                    placeholder="C:\Program Files\Google\Chrome\Application\chrome.exe"
                    style={inputStyle}
                  />
                </div>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label
                    style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: 14 }}
                  >
                    <input
                      type="checkbox"
                      checked={autoOtaUpdate}
                      onChange={(e) => setAutoOtaUpdate(e.target.checked)}
                    />
                    <span>
                      รับคำสั่งอัปเดต OTA จากส่วนกลางอัตโนมัติตอนตู้ว่าง (AUTO_OTA_UPDATE — เปิดเป็นค่าเริ่มต้น, ตรวจ SHA-256 +
                      Rollback อัตโนมัติ)
                    </span>
                  </label>
                </div>
              </div>

              <div
                style={{
                  marginTop: 12,
                  padding: 12,
                  borderRadius: 10,
                  background: 'rgba(30,41,59,0.75)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 10,
                }}
              >
                <div style={{ fontSize: 13 }}>
                  <div>
                    เวอร์ชันปัจจุบัน: <strong>v{cfgData?.ota.currentVersion || '1.0.0'}</strong>
                    {cfgData?.ota.currentCommit ? ` (${cfgData.ota.currentCommit})` : ''}
                    {cfgData?.ota.latestRelease && (
                      <>
                        {' '}
                        · ล่าสุดบนโดเมน: <strong>v{cfgData.ota.latestRelease.version}</strong>
                      </>
                    )}
                  </div>
                  <div style={{ fontSize: 12, opacity: 0.75 }}>
                    {cfgData?.ota.updateAvailable || cfgData?.ota.forceUpdate ? (
                      <span style={{ color: '#fbbf24' }}>มีเวอร์ชันใหม่พร้อมติดตั้ง</span>
                    ) : (
                      <span style={{ color: '#34d399' }}>
                        <CheckCircle2 size={12} style={{ verticalAlign: 'middle' }} /> เวอร์ชันล่าสุดแล้ว
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={handleCheckOta}
                    disabled={busy || !cfgData?.config.hasBoothToken}
                    style={{ padding: '8px 12px', minHeight: 'auto', fontSize: 13 }}
                  >
                    <RefreshCw size={14} /> เช็กอัปเดต
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={handleApplyOta}
                    disabled={busy || cfgData?.platform !== 'win32'}
                    title={cfgData?.platform !== 'win32' ? 'รองรับเฉพาะเครื่องตู้ Windows' : ''}
                    style={{ padding: '8px 12px', minHeight: 'auto', fontSize: 13 }}
                  >
                    <Download size={14} /> อัปเดตเดี๋ยวนี้
                  </button>
                </div>
              </div>
            </div>

            {/* Section 3b: Cloudflare Tunnel Auto-Run & Dashboard Share */}
            <div style={{ border: '1px solid rgba(148,163,184,0.2)', borderRadius: 12, padding: 14 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: 8,
                  marginBottom: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ fontWeight: 700, fontSize: 15 }}>
                  Cloudflare Tunnel (รันอัตโนมัติ &amp; แชร์เข้า Dashboard)
                </div>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => void handleRestartCfTunnel()}
                  disabled={busy}
                  style={{ padding: '6px 10px', minHeight: 'auto', fontSize: 12 }}
                >
                  <RefreshCw size={13} /> รีสตาร์ต Tunnel
                </button>
              </div>

              <div
                style={{
                  padding: 10,
                  borderRadius: 8,
                  background: 'rgba(30,41,59,0.75)',
                  marginBottom: 10,
                  fontSize: 12.5,
                  display: 'grid',
                  gap: 4,
                }}
              >
                <div>
                  สถานะ:{' '}
                  <strong
                    style={{
                      color: cfgData?.cloudflareTunnel?.running
                        ? '#34d399'
                        : cfgData?.cloudflareTunnel?.installed
                          ? '#fbbf24'
                          : '#94a3b8',
                    }}
                  >
                    {cfgData?.cloudflareTunnel?.running
                      ? `ออนไลน์ (${cfgData.cloudflareTunnel.mode})`
                      : cfgData?.cloudflareTunnel?.installed
                        ? 'พบ cloudflared (หยุดอยู่)'
                        : 'ยังไม่ได้ติดตั้ง cloudflared บนเครื่องนี้'}
                  </strong>
                </div>
                {cfgData?.cloudflareTunnel?.publicUrl && (
                  <div>
                    ลิงก์หน้าตู้ออนไลน์: <code>{cfgData.cloudflareTunnel.publicUrl}</code>
                  </div>
                )}
                {cfgData?.cloudflareTunnel?.remoteUrl && (
                  <div>
                    รีโมต ({(cfgData.cloudflareTunnel.remoteProtocol || 'ssh').toUpperCase()}):{' '}
                    <code>{cfgData.cloudflareTunnel.remoteUrl}</code>
                  </div>
                )}
                {cfgData?.cloudflareTunnel?.error && (
                  <div style={{ color: '#fca5a5' }}>{cfgData.cloudflareTunnel.error}</div>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div style={{ gridColumn: '1 / -1' }}>
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      cursor: 'pointer',
                      fontSize: 13.5,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={cfTunnelAuto}
                      onChange={(e) => setCfTunnelAuto(e.target.checked)}
                    />
                    <span>
                      รัน Cloudflare Tunnel อัตโนมัติถ้าเครื่องนี้มี <code>cloudflared</code> (CF_TUNNEL_AUTO)
                    </span>
                  </label>
                </div>
                <div>
                  <label style={labelStyle}>ปลายทางรีโมต (CF_REMOTE_TARGET)</label>
                  <select
                    value={cfRemoteTarget}
                    onChange={(e) => setCfRemoteTarget(e.target.value)}
                    style={inputStyle}
                  >
                    <option value="auto">อัตโนมัติ (ตรวจพอร์ต SSH 22 / RDP 3389)</option>
                    <option value="ssh://127.0.0.1:22">SSH (127.0.0.1:22)</option>
                    <option value="rdp://127.0.0.1:3389">Remote Desktop RDP (127.0.0.1:3389)</option>
                    <option value="off">ปิดรีโมต (เปิดเฉพาะหน้าตู้ออนไลน์)</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>ลิงก์ Named Tunnel (ถ้ามี, ไม่บังคับ)</label>
                  <input
                    value={cfTunnelPublicUrl}
                    onChange={(e) => setCfTunnelPublicUrl(e.target.value)}
                    placeholder="https://booth-a.yourdomain.com"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>โดเมนรีโมต SSH/RDP (ถ้ามี Named Tunnel)</label>
                  <input
                    value={cfRemoteHost}
                    onChange={(e) => setCfRemoteHost(e.target.value)}
                    placeholder="ssh-booth-a.yourdomain.com"
                    style={inputStyle}
                  />
                </div>
                <div>
                  <label style={labelStyle}>CF_TUNNEL_TOKEN (เว้นว่าง = ใช้ Service หรือ Quick Tunnel)</label>
                  <input
                    type="password"
                    value={cfTunnelToken}
                    onChange={(e) => setCfTunnelToken(e.target.value)}
                    placeholder={
                      cfgData?.config.hasCfTunnelToken
                        ? `บันทึกแล้ว (${cfgData.config.cfTunnelTokenMasked})`
                        : 'วาง Token หากใช้ Named Tunnel'
                    }
                    style={inputStyle}
                  />
                </div>
              </div>
            </div>

            {/* Section 4: Hardware Diagnostics, Paper Roll Counter & Recent Local Logs */}
            <div style={{ border: '1px solid rgba(148,163,184,0.2)', borderRadius: 12, padding: 14 }}>
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  marginBottom: 10,
                  gap: 8,
                }}
              >
                <h3 style={{ margin: 0, fontSize: 15, color: '#38bdf8' }}>
                  4. ตรวจกล้อง เครื่องพิมพ์ โปรแกรมแย่งกล้อง และ Log หน้าเครื่อง
                </h3>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleFullHardwareScan()}
                    disabled={scanBusy || diagLoading}
                    style={{ padding: '6px 12px', minHeight: 'auto', fontSize: 12 }}
                  >
                    <Cpu size={13} /> {scanBusy ? 'กำลังสแกน...' : 'สแกนกล้อง & เครื่องพิมพ์ทั้งหมด'}
                  </button>
                  <button
                    type="button"
                    className="btn secondary"
                    onClick={() => void loadDiagnostics(setupToken)}
                    disabled={diagLoading || scanBusy}
                    style={{ padding: '6px 12px', minHeight: 'auto', fontSize: 12 }}
                  >
                    <RefreshCw size={13} /> {diagLoading ? 'กำลังโหลด...' : 'รีเฟรช'}
                  </button>
                </div>
              </div>

              {hardwareReport && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    background: 'rgba(15,23,42,0.85)',
                    border: '1px solid rgba(148,163,184,0.2)',
                    marginBottom: 12,
                    display: 'grid',
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(125px, 1fr))',
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        background: 'rgba(30,41,59,0.85)',
                        padding: '8px 10px',
                        borderRadius: 8,
                        fontSize: 12,
                      }}
                    >
                      <div style={{ opacity: 0.7 }}>กล้อง Webcam</div>
                      <strong
                        style={{
                          fontSize: 16,
                          color: hardwareReport.cameras.webcamCount > 0 ? '#34d399' : '#fbbf24',
                        }}
                      >
                        {hardwareReport.cameras.webcamCount} ตัว
                      </strong>
                    </div>
                    <div
                      style={{
                        background: 'rgba(30,41,59,0.85)',
                        padding: '8px 10px',
                        borderRadius: 8,
                        fontSize: 12,
                      }}
                    >
                      <div style={{ opacity: 0.7 }}>กล้อง DSLR / USB</div>
                      <strong
                        style={{
                          fontSize: 16,
                          color: hardwareReport.cameras.imagingCount > 0 ? '#38bdf8' : '#cbd5e1',
                        }}
                      >
                        {hardwareReport.cameras.imagingCount} ตัว
                      </strong>
                      <div style={{ opacity: 0.65, marginTop: 4, fontSize: 11, lineHeight: 1.35 }}>
                        {hardwareReport.cameras.dslrProvider === 'headless'
                          ? 'เส้นทาง: headless :5514'
                          : hardwareReport.cameras.dslrProvider === 'digicamcontrol'
                            ? 'เส้นทาง: digiCam :5513'
                            : hardwareReport.cameras.dslrReady
                              ? `เส้นทาง: ${hardwareReport.cameras.dslrProvider || hardwareReport.cameras.dslrMode}`
                              : 'เส้นทาง DSLR: ยังไม่พร้อม'}
                      </div>
                    </div>
                    <div
                      style={{
                        background: 'rgba(30,41,59,0.85)',
                        padding: '8px 10px',
                        borderRadius: 8,
                        fontSize: 12,
                      }}
                    >
                      <div style={{ opacity: 0.7 }}>เครื่องพิมพ์จริง</div>
                      <strong
                        style={{
                          fontSize: 16,
                          color: hardwareReport.printers.physicalCount > 0 ? '#34d399' : '#f87171',
                        }}
                      >
                        {hardwareReport.printers.physicalCount} เครื่อง
                      </strong>
                    </div>
                    <div
                      style={{
                        background: 'rgba(30,41,59,0.85)',
                        padding: '8px 10px',
                        borderRadius: 8,
                        fontSize: 12,
                      }}
                    >
                      <div style={{ opacity: 0.7 }}>โปรแกรมแย่งกล้อง</div>
                      <strong
                        style={{
                          fontSize: 16,
                          color: hardwareReport.conflictProcesses.length > 0 ? '#f87171' : '#34d399',
                        }}
                      >
                        {hardwareReport.conflictProcesses.length} โปรแกรม
                      </strong>
                    </div>
                  </div>

                  {/* Plain-Thai Diagnosis Cards */}
                  {hardwareReport.diagnosis.map((item, idx) => {
                    const isErr = item.severity === 'error' || item.severity === 'critical';
                    const isWarn = item.severity === 'warn';
                    return (
                      <div
                        key={`${item.code}-${idx}`}
                        style={{
                          padding: '10px 12px',
                          borderRadius: 8,
                          background: isErr
                            ? 'rgba(239,68,68,0.16)'
                            : isWarn
                              ? 'rgba(245,158,11,0.16)'
                              : 'rgba(16,185,129,0.14)',
                          border: `1px solid ${
                            isErr ? '#ef4444' : isWarn ? '#f59e0b' : 'rgba(52,211,153,0.45)'
                          }`,
                          fontSize: 12.5,
                        }}
                      >
                        <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                          {isErr || isWarn ? (
                            <AlertTriangle size={14} color={isErr ? '#f87171' : '#fbbf24'} />
                          ) : (
                            <CheckCircle2 size={14} color="#34d399" />
                          )}
                          <span>{item.title}</span>
                        </div>
                        <div style={{ opacity: 0.9, marginTop: 3 }}>{item.detail}</div>
                        {item.fixHint && (
                          <div style={{ marginTop: 4, color: '#bae6fd' }}>
                            <strong>วิธีแก้:</strong> {item.fixHint}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Detected Devices Details */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                      gap: 10,
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, marginBottom: 4, color: '#94a3b8' }}>
                        กล้องที่ตรวจพบ (โหมด {hardwareReport.cameraMode})
                      </div>
                      {hardwareReport.cameras.webcams.length === 0 &&
                      hardwareReport.cameras.imagingDevices.length === 0 &&
                      hardwareReport.cameras.browserCameras.length === 0 ? (
                        <div style={{ opacity: 0.65 }}>ไม่พบกล้องในระบบ</div>
                      ) : (
                        <ul style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 2 }}>
                          {hardwareReport.cameras.webcams.map((c, i) => (
                            <li key={`wc-${i}`}>[Webcam] {c.name}</li>
                          ))}
                          {hardwareReport.cameras.imagingDevices.map((c, i) => (
                            <li key={`im-${i}`} style={{ color: '#7dd3fc' }}>
                              [DSLR/USB] {c.name}
                            </li>
                          ))}
                          {hardwareReport.cameras.browserCameras.map((c, i) => (
                            <li key={`br-${i}`} style={{ color: '#a7f3d0' }}>
                              [Chrome] {c.name}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <div>
                      <div style={{ fontWeight: 600, marginBottom: 4, color: '#94a3b8' }}>
                        เครื่องพิมพ์ที่ตรวจพบ ({hardwareReport.printers.totalCount})
                      </div>
                      {hardwareReport.printers.list.length === 0 ? (
                        <div style={{ opacity: 0.65 }}>ไม่พบเครื่องพิมพ์</div>
                      ) : (
                        <ul style={{ margin: 0, paddingLeft: 16, display: 'grid', gap: 2 }}>
                          {hardwareReport.printers.list.map((p, i) => (
                            <li key={`pr-${i}`} style={{ opacity: p.isVirtual ? 0.55 : 1 }}>
                              {p.name}
                              {p.isDefault ? ' (Default)' : ''}
                              {p.isVirtual ? ' [เสมือน/PDF]' : ''}
                              {p.workOffline ? ' [ออฟไลน์]' : ''}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>

                  {hardwareReport.conflictProcesses.length > 0 && (
                    <div
                      style={{
                        background: 'rgba(239,68,68,0.12)',
                        borderRadius: 8,
                        padding: '8px 10px',
                        fontSize: 12,
                      }}
                    >
                      <div style={{ fontWeight: 700, color: '#fca5a5', marginBottom: 4 }}>
                        โปรแกรมที่กำลังเปิดอยู่และอาจแย่งใช้กล้อง:
                      </div>
                      {hardwareReport.conflictProcesses.map((p, i) => (
                        <div key={`cf-${i}`}>
                          • <strong>{p.appLabel}</strong> ({p.processName}
                          {p.pid ? `, PID ${p.pid}` : ''}) — {p.reason}
                        </div>
                      ))}
                    </div>
                  )}

                  <div style={{ fontSize: 11, opacity: 0.65 }}>
                    สแกนล่าสุด: {new Date(hardwareReport.scannedAt).toLocaleString('th-TH')} · Bridge v
                    {hardwareReport.bridgeVersion || status?.bridgeVersion || '1.0.0'}
                  </div>
                </div>
              )}

              {printerHealth && (
                <div
                  style={{
                    padding: 12,
                    borderRadius: 10,
                    background: 'rgba(30,41,59,0.75)',
                    marginBottom: 12,
                    display: 'grid',
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    <div style={{ fontSize: 13 }}>
                      สถานะ Spooler:{' '}
                      <strong
                        style={{
                          color:
                            printerHealth.code === 'ok'
                              ? '#34d399'
                              : printerHealth.severity === 'warn'
                                ? '#fbbf24'
                                : '#f87171',
                        }}
                      >
                        {printerHealth.message} ({printerHealth.code})
                      </strong>
                      {printerHealth.spoolerJobs > 0 && ` · คิวพิมพ์ค้าง ${printerHealth.spoolerJobs} งาน`}
                    </div>
                    <button
                      type="button"
                      className="btn secondary"
                      onClick={handleClearPrintQueue}
                      disabled={busy}
                      style={{ padding: '6px 10px', minHeight: 'auto', fontSize: 12 }}
                    >
                      ล้างคิวพิมพ์ค้าง
                    </button>
                  </div>

                  {printerHealth.paper && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <div style={{ fontSize: 13, flex: 1, minWidth: 180 }}>
                        กระดาษคงเหลือ:{' '}
                        <strong
                          style={{
                            color: printerHealth.paper.isEmpty
                              ? '#f87171'
                              : printerHealth.paper.isLow
                                ? '#fbbf24'
                                : '#34d399',
                          }}
                        >
                          {printerHealth.paper.remaining} / {printerHealth.paper.rollCapacity} แผ่น
                        </strong>{' '}
                        <span style={{ opacity: 0.7 }}>(พิมพ์สะสม {printerHealth.paper.totalPrinted} แผ่น)</span>
                      </div>
                      <input
                        type="number"
                        min={10}
                        max={5000}
                        value={rollCapInput}
                        onChange={(e) => setRollCapInput(e.target.value)}
                        style={{ ...inputStyle, width: 90, padding: '6px 8px', fontSize: 13 }}
                        title="จำนวนแผ่นต่อม้วน"
                      />
                      <button
                        type="button"
                        className="btn secondary"
                        onClick={handleResetPaper}
                        disabled={busy}
                        style={{ padding: '6px 12px', minHeight: 'auto', fontSize: 12 }}
                      >
                        เปลี่ยนม้วนกระดาษใหม่ (Reset)
                      </button>
                    </div>
                  )}
                </div>
              )}

              <div
                style={{
                  maxHeight: 170,
                  overflowY: 'auto',
                  background: '#020617',
                  border: '1px solid rgba(148,163,184,0.2)',
                  borderRadius: 8,
                  padding: 8,
                  fontFamily: 'ui-monospace, SFMono-Regular, monospace',
                  fontSize: 11,
                }}
              >
                {localLogs.length === 0 ? (
                  <div style={{ opacity: 0.6, padding: 6 }}>ยังไม่มี Log ในวันนี้</div>
                ) : (
                  localLogs.slice(0, 40).map((log, idx) => (
                    <div
                      key={`${log.occurredAt}-${idx}`}
                      style={{
                        padding: '3px 4px',
                        borderBottom: '1px solid rgba(148,163,184,0.08)',
                        color:
                          log.severity === 'critical' || log.severity === 'error'
                            ? '#fca5a5'
                            : log.severity === 'warn'
                              ? '#fde68a'
                              : '#cbd5e1',
                      }}
                    >
                      <span style={{ opacity: 0.6 }}>
                        {new Date(log.occurredAt).toLocaleTimeString('th-TH')}
                      </span>{' '}
                      [{log.category}/{log.code}] {log.message}
                    </div>
                  ))
                )}
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              {status?.configured && (
                <button
                  type="button"
                  className="btn secondary"
                  onClick={onClose}
                  style={{ padding: '12px 18px', minHeight: 'auto' }}
                >
                  ยกเลิก
                </button>
              )}
              <button
                type="submit"
                className="btn"
                disabled={busy}
                style={{ padding: '12px 22px', minHeight: 'auto' }}
              >
                <Save size={16} /> {busy ? 'กำลังบันทึก...' : 'บันทึกการตั้งค่า (.env.agent)'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
