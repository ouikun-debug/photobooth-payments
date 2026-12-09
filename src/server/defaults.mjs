export const DEFAULT_BOOTH_CONFIG = {
  branding: {
    brandName: 'Photo Booth Studio',
    logoUrl: '',
    backgroundUrl: '',
    backgroundColor: '#faf6f0',
    primaryColor: '#18181b',
    secondaryColor: '#e11d48',
    textColor: '#18181b',
  },
  welcome: {
    title: 'SNAP YOUR MOMENT',
    subtitle: 'เลือกกรอบ · สแกนจ่าย PromptPay · รับรูปปริ้น & ไฟล์ดิจิทัลทันที',
    startButtonText: 'แตะเพื่อเริ่มถ่ายรูป',
    startButtonColor: '#18181b',
    startButtonPosition: 'bottom', // 'bottom' | 'center' | 'left' | 'right'
  },
  kioskUi: {
    themePreset: 'korean-cream', // 'korean-cream' | 'pastel-brutal' | 'y2k-chrome' | 'editorial-noir' | 'lobfon' | 'between-takes'
    layoutOrientation: 'landscape', // 'landscape' (2-column split) | 'portrait' | 'auto'
    buttonStyle: 'pill', // 'pill' | 'rounded' | 'brutal' | 'glass'
    fontStyle: 'editorial-serif', // 'modern-sans' | 'editorial-serif' | 'playful-rounded' | 'mono-retro'
    overlayOpacity: 18, // 0..80 (%)
    touchAnywhereToStart: true,
    showWelcomeShowcase: true,
    showWelcomeText: true,
    showPriceBadge: true,
    soundEnabled: true,
    dateStampDefault: true,
  },
  promoPopup: {
    enabled: false,
    title: 'โปรโมชันพิเศษวันนี้',
    body: 'ใช้โค้ดส่วนลดหรือเพิ่มใบปริ้นได้ทันทีบนหน้าจอ',
    imageUrl: '',
    ctaText: 'รับทราบ',
  },
  tutorial: {
    enabled: true,
    steps: [
      { title: 'เลือกกรอบรูป', description: 'เลือกหมวดหมู่ กรอบที่ชอบ และจำนวนใบปริ้น' },
      { title: 'ชำระเงิน', description: 'สแกน PromptPay QR, ใส่โค้ดคูปอง หรือสแกนบัตรจากแคชเชียร์' },
      { title: 'ถ่าย & ตกแต่ง', description: 'ถ่ายรูปตามจังหวะ ถ่ายซ่อมรายรูปได้ เลือกฟิลเตอร์ แล้วรับรูปพร้อม QR ดาวน์โหลด' },
    ],
  },
  studio: {
    countdownSeconds: 3,
    retakeEnabled: true,
    filtersEnabled: true,
    gifEnabled: true,
    cameraMode: 'webrtc', // 'webrtc' | 'dslr' | 'hybrid'
    multiCameraMode: 'manual', // 'single' | 'manual' | 'auto'
    idleResetSeconds: 90,
  },
  printer: {
    enabled: true,
    paperProfile: '4x6', // '2x6' | '4x6'
    printerName: '',
  },
  download: {
    footerText: 'ขอบคุณที่ใช้บริการ Photo Booth Studio',
    emailEnabled: true,
    retentionDays: 30,
    customBaseUrl: '',
  },
  catalog: {
    includeCentralFrames: true,
  },
  security: {
    snapshotOnSessionEnabled: false,
    snapshotOnAbandonEnabled: false,
    retentionHours: 48,
    noticeText: 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ',
  },
  remoteSupport: {
    sshPublicKeys: [],
  },
};

const SAFE_SSH_PUBLIC_KEY_RE =
  /^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+[A-Za-z0-9+/=]{20,2048}(?:\s+[A-Za-z0-9._@:/+-]{1,128})?$/;

export function sanitizeSshPublicKeys(input) {
  const rawItems = [];
  const collect = (val, isArrayItem = false) => {
    if (!val) return;
    if (Array.isArray(val)) {
      for (const item of val) collect(item, true);
      return;
    }
    if (typeof val === 'string') {
      // Split newline-separated lists everywhere; allow ';' delimiter only on single env string (never split an individual array entry containing ';')
      const chunks = isArrayItem ? val.split(/[\r\n]+/) : val.split(/[\r\n;]+/);
      for (const chunk of chunks) {
        rawItems.push(chunk);
      }
    }
  };
  collect(input, false);

  const out = [];
  const seenKeyMaterial = new Set();
  for (const raw of rawItems) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    // Hard reject any private key markers or shell metacharacters
    if (/PRIVATE\s+KEY|-----BEGIN|[`;$|&<>'"\\]/i.test(trimmed)) continue;
    const normalized = trimmed.replace(/\s+/g, ' ');
    if (!SAFE_SSH_PUBLIC_KEY_RE.test(normalized)) continue;
    const [keyType, keyBody] = normalized.split(' ');
    const fingerprintKey = `${keyType} ${keyBody}`;
    if (seenKeyMaterial.has(fingerprintKey)) continue;
    seenKeyMaterial.add(fingerprintKey);
    out.push(normalized);
    if (out.length >= 20) break;
  }
  return out;
}

export const FRAME_PRESETS = {
  '4x6-dnp-2x6-3cut': {
    label: '4x6 DNP ตัดกลาง 2x6 (3 รูป × 2 แถบ)',
    canvasWidth: 1200,
    canvasHeight: 1800,
    slots: [
      { x: 20, y: 615, width: 560, height: 340, rotation: 0, photoIndex: 0 },
      { x: 20, y: 985, width: 560, height: 340, rotation: 0, photoIndex: 1 },
      { x: 20, y: 1355, width: 560, height: 340, rotation: 0, photoIndex: 2 },
      { x: 620, y: 615, width: 560, height: 340, rotation: 0, photoIndex: 0 },
      { x: 620, y: 985, width: 560, height: 340, rotation: 0, photoIndex: 1 },
      { x: 620, y: 1355, width: 560, height: 340, rotation: 0, photoIndex: 2 },
    ],
  },
  '4x6-dnp-2x6-4cut': {
    label: '4x6 DNP ตัดกลาง 2x6 (4 รูป × 2 แถบ)',
    canvasWidth: 1200,
    canvasHeight: 1800,
    slots: [
      { x: 40, y: 60, width: 520, height: 370, rotation: 0, photoIndex: 0 },
      { x: 40, y: 455, width: 520, height: 370, rotation: 0, photoIndex: 1 },
      { x: 40, y: 850, width: 520, height: 370, rotation: 0, photoIndex: 2 },
      { x: 40, y: 1245, width: 520, height: 370, rotation: 0, photoIndex: 3 },
      { x: 640, y: 60, width: 520, height: 370, rotation: 0, photoIndex: 0 },
      { x: 640, y: 455, width: 520, height: 370, rotation: 0, photoIndex: 1 },
      { x: 640, y: 850, width: 520, height: 370, rotation: 0, photoIndex: 2 },
      { x: 640, y: 1245, width: 520, height: 370, rotation: 0, photoIndex: 3 },
    ],
  },
  '2x6-4cut': {
    label: '2x6 Strip (4 ช่อง)',
    canvasWidth: 600,
    canvasHeight: 1800,
    slots: [
      { x: 40, y: 60, width: 520, height: 370, rotation: 0 },
      { x: 40, y: 455, width: 520, height: 370, rotation: 0 },
      { x: 40, y: 850, width: 520, height: 370, rotation: 0 },
      { x: 40, y: 1245, width: 520, height: 370, rotation: 0 },
    ],
  },
  /** BETWEEN TAKES film strip — 1:3 · 3 landscape shots · cream paper + moon marks on overlay */
  '2x6-between-takes-3cut': {
    label: '2x6 BETWEEN TAKES (3 ช่องฟิล์ม)',
    canvasWidth: 600,
    canvasHeight: 1800,
    slots: [
      { x: 28, y: 100, width: 524, height: 500, rotation: 0, photoIndex: 0 },
      { x: 28, y: 620, width: 524, height: 500, rotation: 0, photoIndex: 1 },
      { x: 28, y: 1140, width: 524, height: 500, rotation: 0, photoIndex: 2 },
    ],
  },
  '4x6-4grid': {
    label: '4x6 Grid (4 ช่อง 2x2)',
    canvasWidth: 1200,
    canvasHeight: 1800,
    slots: [
      { x: 60, y: 120, width: 520, height: 700, rotation: 0 },
      { x: 620, y: 120, width: 520, height: 700, rotation: 0 },
      { x: 60, y: 860, width: 520, height: 700, rotation: 0 },
      { x: 620, y: 860, width: 520, height: 700, rotation: 0 },
    ],
  },
  '4x6-2grid': {
    label: '4x6 Double (2 ช่องใหญ่)',
    canvasWidth: 1200,
    canvasHeight: 1800,
    slots: [
      { x: 75, y: 110, width: 1050, height: 740, rotation: 0 },
      { x: 75, y: 890, width: 1050, height: 740, rotation: 0 },
    ],
  },
  '4x6-single': {
    label: '4x6 Portrait (1 ช่องเต็ม)',
    canvasWidth: 1200,
    canvasHeight: 1800,
    slots: [{ x: 75, y: 120, width: 1050, height: 1460, rotation: 0 }],
  },
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(base, override) {
  if (!isPlainObject(override)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [key, val] of Object.entries(override)) {
    if (val === undefined) continue;
    if (isPlainObject(out[key]) && isPlainObject(val)) {
      out[key] = deepMerge(out[key], val);
    } else {
      out[key] = structuredClone(val);
    }
  }
  return out;
}

export const ALLOWED_REMOTE_COMMANDS = Object.freeze([
  'close_camera_conflicts',
  'repair_ssh',
  'restart_kiosk',
]);

export function isAllowedRemoteCommand(command) {
  return typeof command === 'string' && ALLOWED_REMOTE_COMMANDS.includes(command);
}

export function mergeBoothConfig(globalConfig, boothOverride) {
  return deepMerge(deepMerge(DEFAULT_BOOTH_CONFIG, globalConfig || {}), boothOverride || {});
}
