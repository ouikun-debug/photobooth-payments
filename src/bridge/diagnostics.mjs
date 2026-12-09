import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const VIRTUAL_PRINTER_RE =
  /microsoft print to pdf|microsoft xps|onenote|fax|send to onenote|adobe pdf|cutepdf|foxit pdf|nitro pdf|pdfcreator/i;

const KNOWN_CAMERA_LOCK_APPS = [
  {
    match: /^lumabooth/i,
    label: 'LumaBooth',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'โปรแกรม LumaBooth กำลังแย่งจับพอร์ต USB ของกล้องอยู่',
  },
  {
    match: /^dslrbooth/i,
    label: 'dslrBooth',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'โปรแกรม dslrBooth กำลังแย่งจับพอร์ต USB ของกล้องอยู่',
  },
  {
    match: /^eosutility/i,
    label: 'Canon EOS Utility',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'แย่งจับพอร์ต USB ของกล้อง Canon ทำให้โปรแกรมถ่ายรูปใช้งานกล้องไม่ได้',
  },
  {
    match: /^(cameracontrol|digicamcontrol)/i,
    label: 'digiCamControl',
    dslrSafe: true,
    usbPtpConflict: false,
    reason: 'กำลังเชื่อมต่อพอร์ต USB ของกล้อง DSLR อยู่ (ปกติหากใช้โหมด DSLR แต่จะชนกับโหมด WebRTC)',
  },
  {
    match: /^(imagingedge|remote|iem)$/i,
    label: 'Sony Imaging Edge',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'อาจยึดพอร์ต USB ของกล้อง Sony อยู่',
  },
  {
    match: /^captureone/i,
    label: 'Capture One',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'อาจยึดการเชื่อมต่อกล้อง Tethered DSLR อยู่',
  },
  {
    match: /^lightroom/i,
    label: 'Adobe Lightroom',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'อาจเปิดโหมด Tethered Capture แย่งจับกล้องอยู่',
  },
  {
    match: /^obs(32|64)?$/i,
    label: 'OBS Studio',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'อาจกำลังเปิดใช้งานกล้อง Webcam / Capture Card ค้างอยู่',
  },
  {
    match: /^windowscamera$/i,
    label: 'Windows Camera',
    dslrSafe: false,
    usbPtpConflict: true,
    reason: 'แอปกล้องของ Windows กำลังเปิดใช้งานกล้องค้างอยู่',
  },
  {
    match: /^(zoom|cpthost)$/i,
    label: 'Zoom',
    dslrSafe: false,
    usbPtpConflict: false,
    reason: 'โปรแกรมประชุม Zoom อาจกำลังใช้งานกล้องอยู่',
  },
  {
    match: /^(teams|ms-teams)$/i,
    label: 'Microsoft Teams',
    dslrSafe: false,
    usbPtpConflict: false,
    reason: 'โปรแกรม Microsoft Teams อาจกำลังใช้งานกล้องอยู่',
  },
  {
    match: /^(skype|webex|manycam|snapcamera|xsplit|droidcam|iriunwebcam)/i,
    label: 'Video / Virtual Cam App',
    dslrSafe: false,
    usbPtpConflict: false,
    reason: 'โปรแกรมวิดีโอ/กล้องเสมือนอาจกำลังใช้งานกล้องค้างอยู่',
  },
];

export function isVirtualPrinterName(name) {
  return VIRTUAL_PRINTER_RE.test(String(name || '').trim());
}

export function identifyCameraConflictProcesses(processes = [], cameraMode = 'webrtc') {
  const mode = String(cameraMode || 'webrtc').toLowerCase();
  const seen = new Set();
  const conflicts = [];

  for (const proc of Array.isArray(processes) ? processes : []) {
    const rawName = String(proc?.processName || proc?.ProcessName || proc?.name || '').trim();
    if (!rawName) continue;
    const rule = KNOWN_CAMERA_LOCK_APPS.find((r) => r.match.test(rawName));
    if (!rule) continue;
    // digiCamControl is expected when running in dslr or hybrid mode
    if (rule.dslrSafe && (mode === 'dslr' || mode === 'hybrid')) continue;
    // Pure DSLR USB PTP mode does not use Windows Webcam API, so webcam-only apps (Teams/Zoom) do not block it
    if (mode === 'dslr' && !rule.usbPtpConflict) continue;

    const pid = Number(proc?.pid || proc?.Id || 0) || null;
    const dedupeKey = `${rawName.toLowerCase()}:${pid || 0}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    conflicts.push({
      processName: rawName.slice(0, 80),
      appLabel: rule.label,
      pid,
      title: String(proc?.title || proc?.MainWindowTitle || '')
        .trim()
        .slice(0, 120),
      reason: rule.reason,
    });
  }

  return conflicts.slice(0, 20);
}

function normalizeDeviceList(items) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const name = String(item?.name || item?.FriendlyName || item?.label || '').trim();
    if (!name) continue;
    const status = String(item?.status || item?.Status || 'OK').trim() || 'OK';
    const instanceId = String(item?.instanceId || item?.InstanceId || item?.deviceId || '')
      .trim()
      .slice(0, 120);
    const key = `${name.toLowerCase()}|${instanceId.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: name.slice(0, 120), status: status.slice(0, 32), instanceId });
  }
  return out.slice(0, 25);
}

function normalizePrinterList(items) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const name = String(item?.name || item?.Name || (typeof item === 'string' ? item : '')).trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const virtual = isVirtualPrinterName(name);
    out.push({
      name: name.slice(0, 120),
      isDefault: Boolean(item?.isDefault ?? item?.Default),
      workOffline: Boolean(item?.workOffline ?? item?.WorkOffline),
      spoolerJobs: Math.max(0, Number(item?.spoolerJobs ?? item?.JobCount ?? 0) || 0),
      isVirtual: virtual,
    });
  }
  return out.slice(0, 30);
}

/**
 * Pure, cross-platform hardware inventory & problem analyzer.
 * Translates raw OS camera/printer/process probes into structured counts and plain-Thai diagnosis.
 */
export function analyzeHardwareSnapshot({
  platform = process.platform,
  bridgeVersion = '1.0.0',
  cameraMode = 'webrtc',
  configuredPrinterName = '',
  webcams = [],
  imagingDevices = [],
  browserCameras = [],
  printers = [],
  processes = [],
  dslrStatus = { ready: false, mode: 'none' },
  scannedAt = new Date().toISOString(),
} = {}) {
  const normWebcams = normalizeDeviceList(webcams);
  const normImaging = normalizeDeviceList(imagingDevices);
  const normBrowserCams = normalizeDeviceList(browserCameras);
  const normPrinters = normalizePrinterList(printers);
  const conflictProcesses = identifyCameraConflictProcesses(processes, cameraMode);

  const physicalPrinters = normPrinters.filter((p) => !p.isVirtual);
  const cfgPrinter = String(configuredPrinterName || '').trim();
  const configuredPrinterFound = cfgPrinter
    ? normPrinters.some((p) => p.name.toLowerCase() === cfgPrinter.toLowerCase())
    : physicalPrinters.length > 0;

  const effectiveWebcamCount = Math.max(normWebcams.length, normBrowserCams.length);
  const totalCameraCount = effectiveWebcamCount + normImaging.length;

  const diagnosis = [];

  if (conflictProcesses.length > 0) {
    const names = [...new Set(conflictProcesses.map((c) => c.appLabel || c.processName))].join(', ');
    diagnosis.push({
      severity: 'error',
      code: 'camera_in_use_conflict',
      title: `พบโปรแกรมอื่นอาจแย่งใช้งานกล้อง (${names})`,
      detail: `ตรวจพบโปรแกรมที่มักจับพอร์ตกล้องกำลังเปิดทำงานอยู่: ${names}`,
      fixHint: `ปิดโปรแกรม ${names} (รวมถึงใน Taskbar มุมขวาล่าง) แล้วกดสแกนใหม่อีกครั้ง`,
    });
  }

  if (cameraMode === 'webrtc' && effectiveWebcamCount === 0 && normImaging.length > 0) {
    const dslrNames = normImaging.map((d) => d.name).join(', ');
    const isNikonLegacy = /\b(D5000|D5100|D3[0-5]00|D90|D7000|D300)\b/i.test(dslrNames);
    diagnosis.push({
      severity: 'error',
      code: 'dslr_usb_only_in_webrtc_mode',
      title: 'พบกล้อง DSLR เสียบสาย USB แต่ Windows ยังไม่เห็นเป็น Webcam',
      detail: `พบอุปกรณ์ภาพ (${dslrNames}) แต่ไม่พบกล้อง Webcam ในโหมด WebRTC`,
      fixHint: isNikonLegacy
        ? `กล้อง ${dslrNames} ไม่รองรับไดรเวอร์ Webcam Utility — แนะนำเปลี่ยนโหมดกล้องใน Admin เป็น "DSLR (USB)" แล้วเปิด digiCamControl (พอร์ต 5513) เพื่อดึงภาพสด Real-Time และถ่ายภาพคมชัดเต็มความละเอียดผ่านสาย USB เส้นเดียว (ตั้งกล้องเป็น JPG, AF-S, Single Shot, โหมด PTP)`
        : 'เปลี่ยนโหมดกล้องใน Admin เป็น "DSLR (USB)" แล้วเปิด digiCamControl (พอร์ต 5513) เพื่อดึงภาพสด Real-Time + ถ่ายภาพคมชัดผ่านสาย USB เส้นเดียว (รองรับทั้ง Nikon และ Canon) หรือต่อผ่าน HDMI Capture Card',
    });
  } else if (cameraMode === 'dslr' && !dslrStatus?.ready) {
    const providerHint = String(dslrStatus?.dslrProvider || dslrStatus?.mode || '').toLowerCase();
    const headlessPath = providerHint === 'headless' || providerHint.includes('headless');
    if (dslrStatus?.webserverReachable && dslrStatus?.cameraConnected === false) {
      diagnosis.push({
        severity: 'critical',
        code: 'dslr_no_camera_attached',
        title: headlessPath
          ? 'daemon กล้องเปิดแล้ว แต่ยังตรวจไม่พบกล้อง Nikon / Canon'
          : 'เปิด digiCamControl แล้ว แต่ยังตรวจไม่พบกล้อง Nikon / Canon',
        detail: headlessPath
          ? 'ติดต่อ pb-camera-daemon (พอร์ต 5514) ได้ปกติ แต่ยังไม่มีรายชื่อกล้องที่เชื่อมต่ออยู่'
          : 'ติดต่อ digiCamControl Webserver (พอร์ต 5513) ได้ปกติ แต่ยังไม่มีรายชื่อกล้องที่เชื่อมต่ออยู่',
        fixHint:
          'ตรวจสาย USB (เสียบตรงพอร์ตหลังเมนบอร์ด), เปิดสวิตช์กล้อง, ปิด Wi-Fi ในตัวกล้อง, ตั้งค่า USB เป็น PTP และตั้งกล้องเป็น JPG + AF-S + Single Shot + ฟอร์แมต SD Card ให้ว่าง',
      });
    } else {
      diagnosis.push({
        severity: 'critical',
        code: 'dslr_bridge_unreachable',
        title: headlessPath
          ? 'ไม่พบ pb-camera-daemon / digiCamControl (โหมด DSLR)'
          : 'ไม่พบการเชื่อมต่อ digiCamControl (โหมด DSLR)',
        detail: headlessPath
          ? 'ระบบตั้งโหมดกล้องเป็น DSLR แต่ติดต่อ pb-camera-daemon (พอร์ต 5514) ไม่ได้ และยังไม่มี digiCam fallback ที่พร้อม'
          : 'ระบบตั้งโหมดกล้องเป็น DSLR แต่ไม่สามารถติดต่อ digiCamControl Webserver (พอร์ต 5513) ได้',
        fixHint: headlessPath
          ? 'รัน Start-PhotoBooth.bat เพื่อเปิด pb-camera-daemon (5514) หรือ digiCamControl (5513) อัตโนมัติ — ปิดโปรแกรมแย่ง USB ก่อน'
          : 'เปิดโปรแกรม digiCamControl → Settings → Webserver → ติ๊ก Enable webserver (พอร์ต 5513) แล้วรีสตาร์ตโปรแกรม (หรือรัน Start-PhotoBooth.bat ใหม่เพื่อเปิดอัตโนมัติ)',
      });
    }
  } else if (totalCameraCount === 0) {
    diagnosis.push({
      severity: 'critical',
      code: 'no_camera_detected',
      title: 'ไม่พบกล้องเชื่อมต่อกับเครื่องเลย',
      detail: 'ตรวจไม่พบทั้งกล้อง Webcam, Capture Card และกล้อง DSLR ผ่าน USB',
      fixHint:
        'เช็กสาย USB แนะนำเสียบตรงที่พอร์ตหลังเมนบอร์ด (หลีกเลี่ยง USB Hub), ตรวจสอบว่าเปิดสวิตช์กล้องแล้ว และปิด Wi-Fi ในตัวกล้อง DSLR',
    });
  }

  if (physicalPrinters.length === 0) {
    diagnosis.push({
      severity: 'warn',
      code: 'no_physical_printer',
      title: 'ไม่พบเครื่องพิมพ์จริงเชื่อมต่ออยู่',
      detail:
        normPrinters.length > 0
          ? `พบเฉพาะเครื่องพิมพ์จำลอง (${normPrinters.map((p) => p.name).join(', ')})`
          : 'ไม่พบรายชื่อเครื่องพิมพ์ในระบบ',
      fixHint: 'ตรวจสอบสาย USB และไดรเวอร์เครื่องพิมพ์ (เช่น DNP DS-RX1 / Hiti) ใน Windows Settings → Printers',
    });
  } else if (cfgPrinter && !configuredPrinterFound) {
    diagnosis.push({
      severity: 'error',
      code: 'configured_printer_missing',
      title: `ไม่พบเครื่องพิมพ์ที่ตั้งค่าไว้ (${cfgPrinter})`,
      detail: `พบเครื่องพิมพ์จริงในระบบคือ: ${physicalPrinters.map((p) => p.name).join(', ')}`,
      fixHint: 'เลือกชื่อเครื่องพิมพ์ใหม่ให้ตรงในเมนูตั้งค่าเครื่องตู้ หรือใน Admin Dashboard → กล้อง & ปริ้น',
    });
  } else {
    const target = cfgPrinter
      ? normPrinters.find((p) => p.name.toLowerCase() === cfgPrinter.toLowerCase())
      : physicalPrinters.find((p) => p.isDefault) || physicalPrinters[0];
    if (target?.workOffline) {
      diagnosis.push({
        severity: 'error',
        code: 'printer_offline',
        title: `เครื่องพิมพ์ ${target.name} อยู่ในสถานะออฟไลน์`,
        detail: 'Windows รายงานว่าเครื่องพิมพ์ WorkOffline = true',
        fixHint: 'ตรวจสายไฟ/สาย USB เครื่องพิมพ์ และเอาติ๊ก "Use Printer Offline" ออกในคิวพิมพ์ Windows',
      });
    }
  }

  if (diagnosis.length === 0) {
    diagnosis.push({
      severity: 'ok',
      code: 'hardware_ok',
      title: 'กล้องและเครื่องพิมพ์พร้อมใช้งานปกติ',
      detail: `พบกล้อง ${totalCameraCount} ตัว, เครื่องพิมพ์จริง ${physicalPrinters.length} เครื่อง และไม่พบโปรแกรมแย่งกล้อง`,
      fixHint: '',
    });
  }

  const summaryParts = [
    `กล้อง Webcam ${normWebcams.length} ตัว`,
    normImaging.length > 0 ? `DSLR/Imaging USB ${normImaging.length} ตัว` : null,
    normBrowserCams.length > 0 ? `Browser Cam ${normBrowserCams.length} ตัว` : null,
    `เครื่องพิมพ์จริง ${physicalPrinters.length} เครื่อง (ทั้งหมด ${normPrinters.length})`,
    conflictProcesses.length > 0
      ? `พบโปรแกรมแย่งกล้อง ${conflictProcesses.length} ตัว (${[...new Set(conflictProcesses.map((c) => c.processName))].join(', ')})`
      : 'ไม่พบโปรแกรมแย่งกล้อง',
  ].filter(Boolean);

  const worstSeverity = diagnosis.some((d) => d.severity === 'critical')
    ? 'critical'
    : diagnosis.some((d) => d.severity === 'error')
      ? 'error'
      : diagnosis.some((d) => d.severity === 'warn')
        ? 'warn'
        : 'info';

  return {
    scannedAt,
    platform,
    bridgeVersion: String(bridgeVersion || '1.0.0').slice(0, 48),
    cameraMode,
    severity: worstSeverity,
    summaryLine: summaryParts.join(' · '),
    cameras: {
      webcamCount: normWebcams.length,
      imagingCount: normImaging.length,
      browserCameraCount: normBrowserCams.length,
      totalCameraCount,
      webcams: normWebcams,
      imagingDevices: normImaging,
      browserCameras: normBrowserCams,
      dslrReady: Boolean(dslrStatus?.ready),
      dslrMode: String(dslrStatus?.mode || 'none'),
      dslrProvider: String(dslrStatus?.dslrProvider || dslrStatus?.mode || 'none'),
    },
    printers: {
      totalCount: normPrinters.length,
      physicalCount: physicalPrinters.length,
      configuredPrinterName: cfgPrinter,
      configuredPrinterFound,
      list: normPrinters,
    },
    conflictProcesses,
    diagnosis,
  };
}

const DSLR_DEVICE_HINT_RE =
  /\b(nikon|canon|sony|fuji|fujifilm|eos|d\d{2,4}|z\d{1,2}|alpha|ilce|x-t\d|lumix)\b/i;

/**
 * Pure Full-System Diagnostic Scorecard evaluator (used by Doctor / Bridge / automated tests).
 * Produces structured PASS / WARN / FAIL checks covering Cameras, Printers, Ports/Services, and Central Auth.
 */
export function evaluateDiagnosticScorecard({
  cameraMode = 'webrtc',
  configuredPrinterName = '',
  webcams = [],
  imagingDevices = [],
  dslrWebserverReachable = false,
  dslrCameras = [],
  /** Effective provider currently preferred by Bridge (`headless` | `digicamcontrol` | `none`). */
  dslrProvider = 'none',
  headlessDaemonReachable = false,
  headlessNativeReady = false,
  headlessBackend = '',
  digicamFallback = true,
  printers = [],
  spoolerRunning = true,
  stuckPrintJobs = 0,
  processes = [],
  sshdRunning = false,
  port22Listening = false,
  bridgeReachable = false,
  remoteSshRunning = false,
  remoteSshHost = null,
  remoteSshUser = null,
  centralReachable = false,
  boothAuthOk = false,
  versionMatch = true,
  localVersion = null,
  centralVersion = null,
  scannedAt = new Date().toISOString(),
} = {}) {
  const checks = [];
  const pushCheck = (id, category, status, title, detail, fixHint = '') => {
    checks.push({ id, category, status, title, detail, fixHint });
  };

  const normWebcams = normalizeDeviceList(webcams).filter(
    (d) => !d.status || d.status.toUpperCase() === 'OK',
  );
  const normImaging = normalizeDeviceList(imagingDevices).filter(
    (d) => !d.status || d.status.toUpperCase() === 'OK',
  );
  const dslrUsbDevices = normImaging.filter((d) => DSLR_DEVICE_HINT_RE.test(d.name));
  const normDslrCameras = (Array.isArray(dslrCameras) ? dslrCameras : [])
    .map((s) => String(s || '').trim())
    .filter((s) => s && s !== '-');
  const conflicts = identifyCameraConflictProcesses(processes, cameraMode);

  // 1. Cameras Inventory & Conflicts
  const totalCameras = normWebcams.length + normImaging.length + normDslrCameras.length;
  if (totalCameras === 0) {
    pushCheck(
      'cameras_inventory',
      'cameras',
      'fail',
      'ไม่พบกล้องเชื่อมต่อกับเครื่องเลย',
      'Webcam: 0 | DSLR/Imaging USB: 0 | digiCamControl: 0',
      'เสียบสาย USB กล้องตรงพอร์ตหลังเมนบอร์ด, เปิดสวิตช์กล้อง, และเช็ก Windows Camera Privacy',
    );
  } else {
    pushCheck(
      'cameras_inventory',
      'cameras',
      'pass',
      `ตรวจพบกล้องในระบบ (Webcam: ${normWebcams.length}, DSLR/Imaging USB: ${normImaging.length})`,
      `Webcams: ${normWebcams.map((c) => c.name).join(', ') || '-'} | DSLR USB: ${dslrUsbDevices.map((c) => c.name).join(', ') || normImaging.map((c) => c.name).join(', ') || '-'}`,
    );
  }

  if (conflicts.length > 0) {
    const desc = conflicts
      .map((c) => `${c.appLabel || c.processName}${c.pid ? ` (PID ${c.pid})` : ''}`)
      .join(', ');
    pushCheck(
      'camera_conflicts',
      'cameras',
      'fail',
      `พบโปรแกรมแย่งพอร์ตกล้องกำลังเปิดอยู่ (${conflicts.length} โปรเซส)`,
      desc,
      `ปิดโปรแกรม ${conflicts.map((c) => c.processName).join(', ')} (Task Manager / System Tray) แล้วสแกนใหม่`,
    );
  } else {
    pushCheck(
      'camera_conflicts',
      'cameras',
      'pass',
      'ไม่พบโปรแกรมแย่งพอร์ตกล้อง',
      'ไม่พบ LumaBooth/dslrBooth/EOSUtility/Lightroom',
    );
  }

  // Config mismatch check (provider-aware: headless :5514 vs digiCam :5513)
  const mode = String(cameraMode || 'webrtc').toLowerCase();
  const provider = String(dslrProvider || 'none').toLowerCase();
  const digicamUp = Boolean(dslrWebserverReachable);
  const headlessUp = Boolean(headlessDaemonReachable);
  const dslrPathUp = digicamUp || headlessUp;
  if (
    mode === 'webrtc' &&
    (dslrUsbDevices.length > 0 || (normWebcams.length === 0 && normImaging.length > 0))
  ) {
    pushCheck(
      'camera_mode_mismatch',
      'cameras',
      'warn',
      'โหมดกล้องไม่ตรงกับอุปกรณ์ (ตั้ง WebRTC แต่พบกล้อง DSLR USB)',
      `พบ DSLR USB (${(dslrUsbDevices.length > 0 ? dslrUsbDevices : normImaging).map((d) => d.name).join(', ')}) ขณะที่โหมดกล้องตั้งเป็น webrtc`,
      'เปลี่ยนโหมดกล้องใน Admin Dashboard เป็น "dslr" หรือ "hybrid" แล้วเปิด pb-camera-daemon (5514) หรือ digiCamControl (5513)',
    );
  } else if (mode === 'dslr' && !dslrPathUp) {
    pushCheck(
      'camera_mode_mismatch',
      'cameras',
      'fail',
      'โหมดกล้องเป็น DSLR แต่ติดต่อ daemon (5514) และ digiCamControl (5513) ไม่ได้',
      `dslrProvider=${provider || 'none'} | headless=${headlessUp} | digiCam=${digicamUp}`,
      'รัน Start-PhotoBooth.bat / Setup-OneClick.bat เพื่อเปิด pb-camera-daemon หรือ digiCamControl',
    );
  } else if (mode === 'dslr' && dslrPathUp && normDslrCameras.length === 0 && !headlessNativeReady) {
    pushCheck(
      'camera_mode_mismatch',
      'cameras',
      'warn',
      provider === 'headless'
        ? 'daemon กล้องเปิดแล้ว แต่ยังไม่พบกล้อง DSLR เชื่อมต่ออยู่'
        : 'digiCamControl เปิดแล้ว แต่ยังไม่พบกล้อง DSLR เชื่อมต่ออยู่',
      provider === 'headless'
        ? `pb-camera-daemon backend=${headlessBackend || 'unknown'} nativeReady=false`
        : '/?slc=list&param1=cameras ว่าง',
      'เปิดสวิตช์กล้อง, ตั้งโหมด USB เป็น PTP, ปิด Wi-Fi ในกล้อง และเสียบสาย USB ตรงพอร์ตหลังเครื่อง',
    );
  } else {
    const providerLabel =
      provider === 'headless'
        ? `headless :5514 (${headlessBackend || 'digicam_devices'})`
        : provider === 'digicamcontrol'
          ? 'digiCamControl :5513'
          : provider || 'auto';
    pushCheck(
      'camera_mode_mismatch',
      'cameras',
      'pass',
      `โหมดกล้อง (${mode}) สอดคล้องกับอุปกรณ์ที่เชื่อมต่อ`,
      normDslrCameras.length > 0
        ? `${providerLabel} พบกล้อง: ${normDslrCameras.join(', ')}`
        : `โหมด ${mode} · provider=${providerLabel}`,
    );
  }

  // 2. Printers Inventory & Spooler
  const normPrinters = normalizePrinterList(printers);
  const physicalPrinters = normPrinters.filter((p) => !p.isVirtual);
  const virtualPrinters = normPrinters.filter((p) => p.isVirtual);
  const defaultPrinter = normPrinters.find((p) => p.isDefault) || null;
  const totalStuckJobs = Math.max(
    Number(stuckPrintJobs || 0) || 0,
    normPrinters.reduce((acc, p) => acc + (Number(p.spoolerJobs) || 0), 0),
  );

  if (physicalPrinters.length === 0) {
    pushCheck(
      'printers_inventory',
      'printers',
      'warn',
      'ไม่พบเครื่องพิมพ์จริง (พบเฉพาะ Virtual Printer หรือไม่มีปริ้นเตอร์)',
      `ทั้งหมด ${normPrinters.length} (จริง 0, จำลอง ${virtualPrinters.length})`,
      'เสียบสาย USB เครื่องพิมพ์และติดตั้งไดรเวอร์ (เช่น DNP DS-RX1 / HiTi) ใน Windows Settings → Printers',
    );
  } else if (
    configuredPrinterName &&
    !normPrinters.some((p) => p.name.toLowerCase() === String(configuredPrinterName).trim().toLowerCase())
  ) {
    pushCheck(
      'printers_inventory',
      'printers',
      'fail',
      `ไม่พบเครื่องพิมพ์ที่ตั้งค่าไว้ (${configuredPrinterName})`,
      `เครื่องพิมพ์จริงที่พบ: ${physicalPrinters.map((p) => p.name).join(', ')}`,
      'ตั้งชื่อ PRINTER_NAME ใน .env.agent หรือ Admin Dashboard ให้ตรงกับเครื่องพิมพ์ใน Windows',
    );
  } else {
    pushCheck(
      'printers_inventory',
      'printers',
      'pass',
      `พบเครื่องพิมพ์จริง ${physicalPrinters.length} เครื่อง (ทั้งหมด ${normPrinters.length})`,
      `Default: ${defaultPrinter ? defaultPrinter.name : 'ไม่ได้ตั้งค่า'} | จริง: ${physicalPrinters.map((p) => p.name).join(', ')}`,
    );
  }

  if (!spoolerRunning) {
    pushCheck(
      'print_spooler',
      'printers',
      'fail',
      'บริการ Windows Print Spooler หยุดทำงาน',
      'Spooler service != Running',
      'รันใน PowerShell (Admin): Start-Service Spooler',
    );
  } else if (totalStuckJobs > 0) {
    pushCheck(
      'print_spooler',
      'printers',
      'warn',
      `พบคิวงานพิมพ์ค้างอยู่ ${totalStuckJobs} งาน`,
      'Print Spooler ทำงานอยู่แต่มีงานค้างในคิว',
      'เปิดคิวพิมพ์ใน Windows เพื่อเคลียร์งานค้าง หรือตรวจกระดาษ/หมึกที่เครื่องพิมพ์',
    );
  } else {
    pushCheck(
      'print_spooler',
      'printers',
      'pass',
      'Windows Print Spooler ปกติ (ไม่มีงานค้าง)',
      'Spooler: Running | Stuck jobs: 0',
    );
  }

  // 3. Ports & Services Health
  if (sshdRunning && port22Listening) {
    pushCheck(
      'sshd_port22',
      'services',
      'pass',
      'OpenSSH Server (sshd) พร้อมใช้งาน (Port 22 LISTENING)',
      '127.0.0.1:22 เปิดรับการเชื่อมต่อแล้ว',
    );
  } else {
    pushCheck(
      'sshd_port22',
      'services',
      'fail',
      `OpenSSH Server (sshd) ยังไม่พร้อม (Running=${sshdRunning}, Port22=${port22Listening})`,
      'พอร์ต 22 ไม่เปิด จะทำให้ Cloudflare Remote SSH ขึ้น HTTP 502',
      'รัน Setup-OneClick.bat (Run as Administrator) เพื่อติดตั้ง/ซ่อม sshd และเปิด Firewall พอร์ต 22 อัตโนมัติ',
    );
  }

  if (headlessUp) {
    pushCheck(
      'pb_camera_daemon_5514',
      'services',
      'pass',
      'pb-camera-daemon (พอร์ต 5514) พร้อมใช้งาน',
      `backend=${headlessBackend || 'unknown'} · nativeReady=${Boolean(headlessNativeReady)} · provider=${provider || 'headless'}`,
    );
  } else {
    const headlessRequired = mode === 'dslr' && !digicamUp;
    pushCheck(
      'pb_camera_daemon_5514',
      'services',
      headlessRequired ? 'fail' : 'warn',
      'pb-camera-daemon (พอร์ต 5514) ไม่ได้เปิดอยู่',
      mode === 'dslr'
        ? digicamUp
          ? 'ยังใช้ digiCamControl :5513 ได้ (fallback)'
          : 'จำเป็นเมื่อ digiCamControl ก็ไม่พร้อม'
        : 'ปกติหากใช้ Webcam / หรือยังไม่เปิด headless',
      'รัน Start-PhotoBooth.bat เพื่อ build/start pb-camera-daemon หรือตรวจ DSLR_HEADLESS_URL',
    );
  }

  if (digicamUp) {
    pushCheck(
      'digicamcontrol_5513',
      'services',
      'pass',
      'digiCamControl Webserver (พอร์ต 5513) พร้อมใช้งาน',
      normDslrCameras.length > 0 ? `กล้อง DSLR: ${normDslrCameras.join(', ')}` : 'HTTP 200 OK',
    );
  } else {
    const digicamFail = mode === 'dslr' && !headlessUp && (provider === 'digicamcontrol' || !digicamFallback);
    pushCheck(
      'digicamcontrol_5513',
      'services',
      digicamFail ? 'fail' : 'warn',
      'digiCamControl Webserver (พอร์ต 5513) ไม่ได้เปิดอยู่',
      mode === 'dslr'
        ? headlessUp
          ? 'ไม่บังคับขณะใช้ headless :5514 (fallback ยังแนะนำให้ติดตั้ง digiCam)'
          : 'จำเป็นสำหรับโหมด DSLR เมื่อ daemon 5514 ไม่พร้อม'
        : 'ปกติหากใช้กล้อง Webcam / Capture Card',
      'รัน Setup-OneClick.bat เพื่อติดตั้งและเปิด digiCamControl พอร์ต 5513 อัตโนมัติ',
    );
  }

  if (bridgeReachable) {
    pushCheck(
      'bridge_8181',
      'services',
      'pass',
      'Booth Bridge (พอร์ต 8181) กำลังทำงานปกติ',
      'http://127.0.0.1:8181/api/readiness ตอบกลับปกติ',
    );
  } else {
    pushCheck(
      'bridge_8181',
      'services',
      'warn',
      'Booth Bridge (พอร์ต 8181) ยังไม่ได้เปิดอยู่',
      'http://127.0.0.1:8181 ไม่ตอบสนอง',
      'ดับเบิลคลิก Start-PhotoBooth.bat เพื่อเปิด Booth Bridge และหน้าจอ Kiosk',
    );
  }

  const safeUser =
    typeof remoteSshUser === 'string' && /^[a-zA-Z0-9._ -]{1,64}$/.test(remoteSshUser.trim())
      ? remoteSshUser.trim()
      : null;
  const cleanHost =
    typeof remoteSshHost === 'string'
      ? remoteSshHost
          .trim()
          .replace(/^https?:\/\//i, '')
          .replace(/\/.*$/, '')
      : null;
  const sshCommand = cleanHost
    ? `ssh -o ProxyCommand="cloudflared access ssh --hostname ${cleanHost}" ${
        safeUser
          ? safeUser.includes(' ')
            ? `-l "${safeUser}" ${cleanHost}`
            : `${safeUser}@${cleanHost}`
          : cleanHost
      }`
    : null;

  if (remoteSshRunning && cleanHost) {
    pushCheck(
      'remote_ssh_tunnel',
      'services',
      'pass',
      `PhotoBooth-RemoteSSH 24/7 ออนไลน์ (${cleanHost})`,
      sshCommand || cleanHost,
    );
  } else {
    pushCheck(
      'remote_ssh_tunnel',
      'services',
      'fail',
      'PhotoBooth-RemoteSSH 24/7 ยังไม่ออนไลน์',
      'ไม่พบ live hostname จาก remote-ssh-state.json',
      'รัน Setup-OneClick.bat (Run as Administrator) เพื่อลงทะเบียนและสตาร์ตงาน PhotoBooth-RemoteSSH',
    );
  }

  // 4. Network & Central Auth
  if (centralReachable && boothAuthOk) {
    pushCheck(
      'central_auth',
      'network',
      versionMatch ? 'pass' : 'warn',
      versionMatch
        ? 'เชื่อมต่อ Central Server และยืนยัน BOOTH_TOKEN สำเร็จ'
        : `ยืนยันตัวตนสำเร็จ แต่เวอร์ชันไม่ตรงกัน (${localVersion} vs ${centralVersion})`,
      versionMatch ? 'HTTPS + Auth ผ่าน' : 'แนะนำรัน Update-PhotoBooth.bat เพื่ออัปเดตให้ตรงกับเซิร์ฟเวอร์กลาง',
      versionMatch ? '' : 'ดับเบิลคลิก Update-PhotoBooth.bat หรือสั่ง OTA Push จากหน้า Admin Dashboard',
    );
  } else {
    pushCheck(
      'central_auth',
      'network',
      'fail',
      centralReachable ? 'ยืนยันตัวตน BOOTH_ID / BOOTH_TOKEN ไม่ผ่าน' : 'ไม่สามารถเชื่อมต่อ Central Server (HTTPS) ได้',
      `centralReachable=${centralReachable}, boothAuthOk=${boothAuthOk}`,
      'ตรวจสอบอินเทอร์เน็ตและค่า CENTRAL_API_URL / BOOTH_ID / BOOTH_TOKEN ใน .env.agent',
    );
  }

  const summary = {
    pass: checks.filter((c) => c.status === 'pass').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    scannedAt,
    summary,
    checks,
    cameras: {
      webcamCount: normWebcams.length,
      dslrUsbCount: dslrUsbDevices.length,
      imagingCount: normImaging.length,
      dslrWebserverReachable: Boolean(dslrWebserverReachable),
      dslrCameras: normDslrCameras,
      dslrProvider: provider || 'none',
      headlessDaemonReachable: headlessUp,
      headlessNativeReady: Boolean(headlessNativeReady),
      headlessBackend: String(headlessBackend || '').slice(0, 48),
      conflicts,
    },
    printers: {
      totalCount: normPrinters.length,
      physicalCount: physicalPrinters.length,
      virtualCount: virtualPrinters.length,
      defaultPrinter: defaultPrinter ? defaultPrinter.name : null,
      spoolerRunning: Boolean(spoolerRunning),
      stuckJobs: totalStuckJobs,
    },
    services: {
      sshdRunning: Boolean(sshdRunning),
      port22Listening: Boolean(port22Listening),
      digiCamControlReachable: Boolean(dslrWebserverReachable),
      headlessDaemonReachable: headlessUp,
      dslrProvider: provider || 'none',
      bridgeReachable: Boolean(bridgeReachable),
      remoteSshRunning: Boolean(remoteSshRunning),
      remoteSshHost: cleanHost,
      remoteSshUser: safeUser,
    },
    network: {
      centralReachable: Boolean(centralReachable),
      boothAuthOk: Boolean(boothAuthOk),
      versionMatch: Boolean(versionMatch),
      localVersion,
      centralVersion,
    },
    sshCommand,
  };
}

function asArray(val) {
  if (!val) return [];
  return Array.isArray(val) ? val : [val];
}

async function probeWindowsHardware() {
  const psScript = [
    '$ErrorActionPreference = "SilentlyContinue";',
    '$webcams = @(Get-PnpDevice -Class Camera | Where-Object { $_.Status -eq "OK" } | Select-Object @{n="name";e={$_.FriendlyName}},@{n="status";e={$_.Status}},@{n="instanceId";e={$_.InstanceId}});',
    '$imaging = @(Get-PnpDevice -Class Image,WPD | Where-Object { $_.Status -eq "OK" -and $_.FriendlyName -notmatch "Scanner|Fax|MTP USB Device$" } | Select-Object @{n="name";e={$_.FriendlyName}},@{n="status";e={$_.Status}},@{n="instanceId";e={$_.InstanceId}});',
    '$printers = @(Get-CimInstance Win32_Printer | Select-Object @{n="name";e={$_.Name}},@{n="isDefault";e={[bool]$_.Default}},@{n="workOffline";e={[bool]$_.WorkOffline}},@{n="spoolerJobs";e={0}});',
    '$procs = @(Get-Process | Where-Object { $_.ProcessName -match "^(LumaBooth|dslrBooth|EOSUtility|CameraControl|digiCamControl|ImagingEdge|Remote|CaptureOne|Lightroom|obs|WindowsCamera|Zoom|cpthost|Teams|ms-teams|Skype|Webex|ManyCam|SnapCamera|XSplit|DroidCam|IriunWebcam)" } | Select-Object @{n="processName";e={$_.ProcessName}},@{n="pid";e={$_.Id}},@{n="title";e={$_.MainWindowTitle}});',
    '@{ webcams = $webcams; imagingDevices = $imaging; printers = $printers; processes = $procs } | ConvertTo-Json -Depth 4 -Compress',
  ].join(' ');

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    { timeout: 9000, maxBuffer: 1024 * 1024, windowsHide: true },
  );
  const trimmed = String(stdout || '').trim();
  if (!trimmed) {
    return { webcams: [], imagingDevices: [], printers: [], processes: [] };
  }
  const parsed = JSON.parse(trimmed);
  return {
    webcams: asArray(parsed.webcams),
    imagingDevices: asArray(parsed.imagingDevices),
    printers: asArray(parsed.printers),
    processes: asArray(parsed.processes),
  };
}

async function probeUnixHardware(printer) {
  const printers = [];
  try {
    const names = await printer.listPrinters();
    for (const n of names) {
      printers.push({ name: n, isDefault: false, workOffline: false, spoolerJobs: 0 });
    }
  } catch {
    // ignore
  }
  const webcams = [];
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync('system_profiler', ['SPCameraDataType', '-json'], {
        timeout: 4000,
        maxBuffer: 512 * 1024,
      });
      const parsed = JSON.parse(stdout || '{}');
      for (const cam of asArray(parsed.SPCameraDataType)) {
        if (cam?._name) {
          webcams.push({
            name: String(cam._name),
            status: 'OK',
            instanceId: String(cam.spcamera_unique_id || ''),
          });
        }
      }
    } catch {
      // ignore on macOS if profiler unavailable
    }
  }
  return { webcams, imagingDevices: [], printers, processes: [] };
}

export function createHardwareDiagnostics({ dslrAdapter, printer, platform = process.platform } = {}) {
  async function scan({
    cameraMode = 'webrtc',
    configuredPrinterName = '',
    bridgeVersion = '1.0.0',
    browserCameras = [],
  } = {}) {
    let raw = { webcams: [], imagingDevices: [], printers: [], processes: [] };
    try {
      if (platform === 'win32') {
        raw = await probeWindowsHardware();
      } else {
        raw = await probeUnixHardware(printer);
      }
    } catch {
      // Fallback to basic printer list if OS probe fails
      try {
        const names = printer ? await printer.listPrinters() : [];
        raw.printers = names.map((n) => ({ name: n, isDefault: false, workOffline: false }));
      } catch {
        // ignore
      }
    }

    let dslrStatus = { ready: false, mode: 'none' };
    try {
      if (dslrAdapter) {
        dslrStatus = await dslrAdapter.checkReady();
      }
    } catch {
      dslrStatus = { ready: false, mode: 'error' };
    }

    return analyzeHardwareSnapshot({
      platform,
      bridgeVersion,
      cameraMode,
      configuredPrinterName,
      webcams: raw.webcams,
      imagingDevices: raw.imagingDevices,
      browserCameras,
      printers: raw.printers,
      processes: raw.processes,
      dslrStatus,
    });
  }

  return { scan };
}
