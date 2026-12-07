import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const VIRTUAL_PRINTER_RE =
  /microsoft print to pdf|microsoft xps|onenote|fax|send to onenote|adobe pdf|cutepdf|foxit pdf|nitro pdf|pdfcreator/i;

const KNOWN_CAMERA_LOCK_APPS = [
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
    if (dslrStatus?.webserverReachable && dslrStatus?.cameraConnected === false) {
      diagnosis.push({
        severity: 'critical',
        code: 'dslr_no_camera_attached',
        title: 'เปิด digiCamControl แล้ว แต่ยังตรวจไม่พบกล้อง Nikon / Canon',
        detail: 'ติดต่อ digiCamControl Webserver (พอร์ต 5513) ได้ปกติ แต่ยังไม่มีรายชื่อกล้องที่เชื่อมต่ออยู่',
        fixHint:
          'ตรวจสาย USB (เสียบตรงพอร์ตหลังเมนบอร์ด), เปิดสวิตช์กล้อง, ปิด Wi-Fi ในตัวกล้อง, ตั้งค่า USB เป็น PTP และตั้งกล้องเป็น JPG + AF-S + Single Shot + ฟอร์แมต SD Card ให้ว่าง',
      });
    } else {
      diagnosis.push({
        severity: 'critical',
        code: 'dslr_bridge_unreachable',
        title: 'ไม่พบการเชื่อมต่อ digiCamControl (โหมด DSLR)',
        detail: 'ระบบตั้งโหมดกล้องเป็น DSLR แต่ไม่สามารถติดต่อ digiCamControl Webserver (พอร์ต 5513) ได้',
        fixHint:
          'เปิดโปรแกรม digiCamControl → Settings → Webserver → ติ๊ก Enable webserver (พอร์ต 5513) แล้วรีสตาร์ตโปรแกรม (หรือรัน Start-PhotoBooth.bat ใหม่เพื่อเปิดอัตโนมัติ)',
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
    '$procs = @(Get-Process | Where-Object { $_.ProcessName -match "^(EOSUtility|CameraControl|digiCamControl|ImagingEdge|Remote|CaptureOne|Lightroom|obs|WindowsCamera|Zoom|cpthost|Teams|ms-teams|Skype|Webex|ManyCam|SnapCamera|XSplit|DroidCam|IriunWebcam)" } | Select-Object @{n="processName";e={$_.ProcessName}},@{n="pid";e={$_.Id}},@{n="title";e={$_.MainWindowTitle}});',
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
