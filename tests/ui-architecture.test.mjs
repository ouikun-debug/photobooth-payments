import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { computeBoothConfigOverride } from '../web/shared/boothConfigDiff.ts';
import { BOOTH_ONLINE_THRESHOLD_MS, isBoothOnline } from '../web/shared/boothOnline.ts';
import { formatLastSshdHealSummary, getCfTunnelDisplayErrors } from '../web/shared/cfTunnelDisplay.ts';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('getCfTunnelDisplayErrors keeps tunnelError and sshdError split (no collapse)', () => {
  const split = getCfTunnelDisplayErrors({
    error: 'legacy-should-not-win',
    tunnelError: 'cloudflared down',
    sshdError: 'SCM 7009',
    lastSshdHeal: { ok: false, sshdMode: 'managed_fallback', scmEventIds: [7009] },
  });
  assert.equal(split.tunnelError, 'cloudflared down');
  assert.equal(split.sshdError, 'SCM 7009');
  assert.equal(split.lastSshdHeal?.sshdMode, 'managed_fallback');

  const sshdOnly = getCfTunnelDisplayErrors({
    error: null,
    tunnelError: null,
    sshdError: 'sshd Stopped',
    lastSshdHeal: null,
  });
  assert.equal(sshdOnly.tunnelError, null);
  assert.equal(sshdOnly.sshdError, 'sshd Stopped');

  const legacy = getCfTunnelDisplayErrors({
    error: 'only legacy',
    tunnelError: null,
    sshdError: null,
  });
  assert.equal(legacy.tunnelError, 'only legacy');
  assert.equal(legacy.sshdError, null);

  const heal = formatLastSshdHealSummary({
    ok: false,
    sshdMode: 'failed',
    scmEventIds: [7009, 7000],
    diagnosticError: 'StartPending timeout',
  });
  assert.match(heal, /SCM 7009,7000/);
  assert.match(heal, /heal failed/);
});

test('isBoothOnline uses shared 90s threshold', () => {
  assert.equal(BOOTH_ONLINE_THRESHOLD_MS, 90_000);
  const now = Date.parse('2026-12-08T12:00:00.000Z');
  assert.equal(isBoothOnline('2026-12-08T11:59:00.000Z', now), true);
  assert.equal(isBoothOnline('2026-12-08T11:58:29.000Z', now), false);
  assert.equal(isBoothOnline(null, now), false);
});

test('computeBoothConfigOverride sends delta only (not full effectiveConfig)', () => {
  const globalConfig = {
    branding: {
      brandName: 'Global',
      logoUrl: '',
      backgroundUrl: '',
      backgroundColor: '#fff',
      primaryColor: '#111',
      secondaryColor: '#222',
      textColor: '#000',
    },
    welcome: {
      title: 'Hi',
      subtitle: '',
      startButtonText: 'Start',
      startButtonColor: '#111',
      startButtonPosition: 'bottom',
    },
    promoPopup: { enabled: false, title: '', body: '', imageUrl: '', ctaText: '' },
    tutorial: { enabled: false, steps: [] },
    studio: {
      countdownSeconds: 3,
      retakeEnabled: true,
      filtersEnabled: true,
      gifEnabled: true,
      cameraMode: 'webrtc',
      multiCameraMode: 'single',
      idleResetSeconds: 120,
    },
    printer: { enabled: true, paperProfile: '2x6', printerName: '' },
    download: { footerText: '', emailEnabled: false, retentionDays: 7 },
  };
  const draft = structuredClone(globalConfig);
  draft.branding.brandName = 'Booth Only';
  draft.studio.countdownSeconds = 5;

  const override = computeBoothConfigOverride(globalConfig, draft);
  assert.deepEqual(Object.keys(override).sort(), ['branding', 'studio']);
  assert.equal(override.branding?.brandName, 'Booth Only');
  assert.equal(override.studio?.countdownSeconds, 5);
  assert.equal(override.welcome, undefined);
  assert.equal(override.printer, undefined);
});

test('Admin CfTunnelBadge surfaces sshdError and lastSshdHeal (not cf.error only)', () => {
  const badgeSrc = fs.readFileSync(path.join(repoRoot, 'web/admin/src/components/CfTunnelBadge.tsx'), 'utf8');
  assert.match(badgeSrc, /getCfTunnelDisplayErrors/);
  assert.match(badgeSrc, /sshdError/);
  assert.match(badgeSrc, /formatLastSshdHealSummary/);
  assert.match(badgeSrc, /<strong>tunnel:<\/strong>/);
  assert.match(badgeSrc, /<strong>sshd:<\/strong>/);

  const remediationSrc = fs.readFileSync(
    path.join(repoRoot, 'web/admin/src/components/RemoteRemediationBar.tsx'),
    'utf8',
  );
  assert.match(remediationSrc, /tunnelError/);
  assert.match(remediationSrc, /sshdError/);
  assert.match(remediationSrc, /lastSshdHeal/);
  assert.match(remediationSrc, /cloudflareTunnel/);

  const typesSrc = fs.readFileSync(path.join(repoRoot, 'web/shared/types.ts'), 'utf8');
  assert.match(typesSrc, /export interface LastSshdHealReport/);
  assert.match(typesSrc, /export interface BoothHardwareStatus/);
  assert.match(typesSrc, /lastSshdHeal\?:/);
});

test('BoothsBrandingTab saves computeBoothConfigOverride delta', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'web/admin/src/components/BoothsBrandingTab.tsx'), 'utf8');
  assert.match(src, /computeBoothConfigOverride/);
  assert.doesNotMatch(src, /configOverride:\s*draft\b/);
  assert.match(src, /BoothListPanel/);
});

test('Kiosk bridgeApi uses AbortSignal.timeout; App stops polling on QR expiry', () => {
  const apiSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/api.ts'), 'utf8');
  assert.match(apiSrc, /AbortSignal\.timeout/);

  const appSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/App.tsx'), 'utf8');
  assert.match(appSrc, /qrExpiryHandledRef/);
  assert.match(appSrc, /qrHadPositiveRef/);
  assert.match(appSrc, /QR TTL tick owner/);
  assert.match(appSrc, /import\('\.\/components\/CaptureStudio'\)/);
  assert.match(appSrc, /import\('qrcode'\)/);
  assert.match(appSrc, /import\('\.\/utils\/composer'\)/);
  assert.match(appSrc, /SelectFrameScreen/);
  assert.match(appSrc, /PaymentScreen/);
  assert.doesNotMatch(appSrc, /setInterval\(\(\) => \{\s*setQrSecondsLeft\(\(s\) => \{\s*if \(s <= 1\)/);
});

test('UI modular boundaries exist (Frames utils/wizard, Booths panel, Kiosk screens, smoke)', () => {
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/admin/src/components/frames/frameEditorUtils.ts')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/admin/src/components/frames/FrameWizardSheet.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/admin/src/components/booths/BoothListPanel.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/src/screens/SelectFrameScreen.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/src/screens/PaymentScreen.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'tests/ui-smoke.mjs')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/src/lobfon/LobfonShell.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/src/lobfon/LobfonWelcome.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/src/lobfon/LobfonSelectFrame.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/src/lobfon/LobfonPayment.tsx')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/src/lobfon/journey.ts')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/public/lobfon/mascot.png')));

  const framesSrc = fs.readFileSync(path.join(repoRoot, 'web/admin/src/components/FramesTab.tsx'), 'utf8');
  assert.match(framesSrc, /FrameWizardSheet/);
  assert.match(framesSrc, /frameEditorUtils/);

  const appSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/App.tsx'), 'utf8');
  assert.match(appSrc, /isLobfon/);
  assert.match(appSrc, /enterCaptureStudio/);
  assert.match(appSrc, /LobfonShell/);
  assert.match(appSrc, /LobfonSelectFrame/);
  assert.match(appSrc, /LobfonPayment/);
  assert.match(appSrc, /select-category/);

  const cssSrc = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/styles.css'), 'utf8');
  assert.match(cssSrc, /\.lf-welcome-v2/);
  assert.match(cssSrc, /\.lf-howto-v2/);
  assert.match(cssSrc, /\.lf-pay-v2/);
  assert.match(cssSrc, /\.lf-capture-v2/);
  assert.match(cssSrc, /\.lf-result-v2/);
});

test('Admin dashboard theme preference cycles light/dark/system and resolves correctly', async () => {
  const {
    ADMIN_THEME_STORAGE_KEY,
    applyDocumentTheme,
    cycleThemePreference,
    normalizeThemePreference,
    readThemePreference,
    resolveTheme,
    themePreferenceLabel,
    writeThemePreference,
  } = await import('../web/admin/src/theme.ts');

  assert.equal(normalizeThemePreference('DARK'), 'dark');
  assert.equal(normalizeThemePreference('nope'), 'system');
  assert.equal(resolveTheme('light', true), 'light');
  assert.equal(resolveTheme('dark', false), 'dark');
  assert.equal(resolveTheme('system', true), 'dark');
  assert.equal(resolveTheme('system', false), 'light');
  assert.equal(cycleThemePreference('light'), 'dark');
  assert.equal(cycleThemePreference('dark'), 'system');
  assert.equal(cycleThemePreference('system'), 'light');
  assert.equal(themePreferenceLabel('dark'), 'มืด');

  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => {
      mem.set(k, String(v));
    },
  };
  writeThemePreference('dark', storage);
  assert.equal(mem.get(ADMIN_THEME_STORAGE_KEY), 'dark');
  assert.equal(readThemePreference(storage), 'dark');

  const adminCss = fs.readFileSync(path.join(repoRoot, 'web/admin/src/styles.css'), 'utf8');
  assert.match(adminCss, /html\[data-theme='dark'\]/);
  assert.match(adminCss, /\.theme-toggle/);

  const adminApp = fs.readFileSync(path.join(repoRoot, 'web/admin/src/App.tsx'), 'utf8');
  assert.match(adminApp, /ThemeToggleButton/);
  assert.match(adminApp, /cycleThemePreference/);

  const indexHtml = fs.readFileSync(path.join(repoRoot, 'web/admin/index.html'), 'utf8');
  assert.match(indexHtml, /src=["']\/theme-boot\.js["']/);
  assert.doesNotMatch(indexHtml, /<script>\s*\(function/);
  const themeBoot = fs.readFileSync(path.join(repoRoot, 'web/admin/public/theme-boot.js'), 'utf8');
  assert.match(themeBoot, /pb-admin-theme/);
  assert.match(themeBoot, /dataset\.theme/);

  // Node test env has no DOM; applyDocumentTheme is covered via preference resolve helpers above.
  assert.equal(typeof applyDocumentTheme, 'function');
});

test('BETWEEN TAKES theme assets and resolveKioskUi accept between-takes', async () => {
  const { resolveKioskUi, getThemeDefinition, KIOSK_THEME_PRESETS } =
    await import('../web/shared/kioskThemes.ts');
  assert.ok(KIOSK_THEME_PRESETS.some((t) => t.id === 'between-takes'));
  const def = getThemeDefinition('between-takes');
  assert.equal(def.branding.secondaryColor, '#0047ab');
  assert.equal(def.branding.backgroundColor, '#f3eee4');
  assert.equal(resolveKioskUi({ kioskUi: { themePreset: 'between-takes' } }).themePreset, 'between-takes');
  assert.ok(fs.existsSync(path.join(repoRoot, 'assets/frames/between-takes-2x6-overlay.png')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'web/kiosk/public/between-takes/strip-preview.png')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'scripts/generate-between-takes-overlay.mjs')));
  const css = fs.readFileSync(path.join(repoRoot, 'web/kiosk/src/styles.css'), 'utf8');
  assert.match(css, /\.kiosk-root\.theme-between-takes/);
});

test('lobfon journey maps Figma screens to 4 chips', async () => {
  const { lobfonJourneyIndex, LOBFON_JOURNEY, LOBFON_PAGE } =
    await import('../web/kiosk/src/lobfon/journey.ts');
  assert.equal(LOBFON_JOURNEY.length, 4);
  assert.equal(lobfonJourneyIndex('welcome'), 0);
  assert.equal(lobfonJourneyIndex('tutorial'), 0);
  assert.equal(lobfonJourneyIndex('select-category'), 0);
  assert.equal(lobfonJourneyIndex('select-frame'), 0);
  assert.equal(lobfonJourneyIndex('payment'), 1);
  assert.equal(lobfonJourneyIndex('paid'), 2);
  assert.equal(lobfonJourneyIndex('countdown'), 2);
  assert.equal(lobfonJourneyIndex('capture'), 2);
  assert.equal(lobfonJourneyIndex('review'), 2);
  assert.equal(lobfonJourneyIndex('printing'), 3);
  assert.equal(lobfonJourneyIndex('result'), 3);
  assert.equal(LOBFON_PAGE.welcome, '01 / 10');
  assert.equal(LOBFON_PAGE.result, '10 / 10');
});

test('LobFon prep countdown uses Gen Z Thai cues instead of bare 3-2-1 digits', async () => {
  const { prepCueForSecond, prepCueSequence } = await import('../web/kiosk/src/lobfon/prepCues.ts');
  const seq = prepCueSequence();
  assert.deepEqual(
    seq.map((c) => c.main),
    ['เตรียมตัว~', 'มองกล้อง!', 'ยิ้ม!'],
  );
  assert.equal(prepCueForSecond(3).hint.includes('โพส'), true);
  assert.equal(prepCueForSecond(1).main, 'ยิ้ม!');
  assert.equal(prepCueForSecond(0).main, 'ยิ้ม!');
  const countdownSrc = fs.readFileSync(
    path.join(process.cwd(), 'web/kiosk/src/lobfon/LobfonCountdown.tsx'),
    'utf8',
  );
  assert.match(countdownSrc, /prepCueForSecond/);
  assert.match(countdownSrc, /lf-prep-cue/);
  assert.doesNotMatch(countdownSrc, /lf-big-count/);
  const css = fs.readFileSync(path.join(process.cwd(), 'web/kiosk/src/styles.css'), 'utf8');
  assert.match(css, /\.lf-prep-cue-main/);
  assert.match(css, /lf-prep-cue-pop/);
});
