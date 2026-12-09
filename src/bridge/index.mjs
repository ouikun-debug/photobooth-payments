import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { assertSafeCentralUrl, createCentralClient } from './central-client.mjs';
import { createPreferredDslrAdapter } from './camera-dslr.mjs';
import {
  createCameraSettingsApplyScheduler,
  fieldByKey,
  mergeOptions,
  readConfiguredCameraSettings,
} from './camera-settings.mjs';
import { attachLiveViewWebSocket } from './liveview-ws.mjs';
import { createPrinter } from './printer.mjs';
import { createAssetCache } from './asset-cache.mjs';
import { createEnvStore } from './env-store.mjs';
import { createBoothTelemetry } from './telemetry.mjs';
import { createHardwareDiagnostics } from './diagnostics.mjs';
import { createWindowsOtaRunner } from './ota-runner.mjs';
import {
  DEFAULT_OTA_ABANDONED_SESSION_MS,
  DEFAULT_OTA_STALE_IDLE_MS,
  classifyOtaExitOutcome,
  estimateOtaEtaSeconds,
  evaluateOtaEligibility,
  parseDurationMs,
  resolveEmergencyBackoffReset,
} from './ota-eligibility.mjs';
import { createCfTunnelManager } from './cf-tunnel.mjs';
import { createRemoteCommandRunner } from './remote-commands.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

// 1x1 clean white PNG for quick printer test card
const TEST_PRINT_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';

function readBuildInfo() {
  for (const candidate of [path.join(repoRoot, 'version.json'), path.join(__dirname, 'package.json')]) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
        return {
          version: String(parsed.version || '1.0.0'),
          commit: typeof parsed.commit === 'string' ? parsed.commit : null,
          builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : null,
        };
      }
    } catch {
      // ignore malformed version file
    }
  }
  return { version: '1.0.0', commit: null, builtAt: null };
}

const buildInfo = readBuildInfo();
const envFilePath = path.resolve(process.env.ENV_AGENT_PATH || path.join(repoRoot, '.env.agent'));
const envStore = createEnvStore(envFilePath, process.env);
const initialEnv = envStore.readMerged();

const port = Number(process.env.LOCAL_PORT || initialEnv.LOCAL_PORT || 8181);
const dataDir = path.resolve(
  process.env.BRIDGE_DATA_DIR || initialEnv.BRIDGE_DATA_DIR || path.join(repoRoot, 'data/bridge'),
);
const kioskDistDir = path.resolve(process.env.KIOSK_DIST_DIR || path.join(repoRoot, 'dist/kiosk'));
const assetCache = createAssetCache(path.join(dataDir, 'cache'));

let runtimeEnv = initialEnv;
let centralClient = null;
let dslrAdapter = null;
let printer = null;
let hardwareDiag = null;
let cfTunnel = null;
let lastCfConfigKey = '';

function emitCameraSettingsApplyTelemetry(outcome) {
  const result = outcome?.result;
  if (!result || result.skipped) return;
  telemetry.record({
    category: 'camera',
    severity: result.ok ? 'info' : 'warn',
    code: result.ok ? 'camera_settings_applied' : 'camera_settings_apply_failed',
    message: result.ok
      ? `Applied saved DSLR exposure (${result.reason || 'manual'})`
      : `Could not apply saved DSLR exposure (${result.reason || 'manual'}): ${
          result.error || result.apply?.error || 'failed'
        }`,
    metadata: {
      reason: result.reason,
      attempt: outcome.snapshot?.attempt ?? null,
      provider: outcome.snapshot?.provider ?? null,
      values: result.values,
      apply: result.apply || null,
    },
  });
}

const cameraSettingsApply = createCameraSettingsApplyScheduler();

function wireCameraSettingsProviderHook(previous, next) {
  cameraSettingsApply.notifyProviderChanged({
    previous,
    next,
    getAdapter: () => dslrAdapter,
    getEnv: () => runtimeEnv,
    onResult: emitCameraSettingsApplyTelemetry,
  });
}

function ensureCameraSettingsForSession(reason = 'session_preflight') {
  return cameraSettingsApply.ensureSessionApply({
    getAdapter: () => dslrAdapter,
    getEnv: () => runtimeEnv,
    reason,
    onResult: emitCameraSettingsApplyTelemetry,
  });
}

function cfConfigKey(envObj) {
  return JSON.stringify([
    envObj.CF_TUNNEL_AUTO !== 'false',
    envObj.CF_TUNNEL_TOKEN || '',
    envObj.CF_TUNNEL_PUBLIC_URL || '',
    envObj.CF_REMOTE_TARGET || 'auto',
    envObj.CF_REMOTE_HOST || '',
    envObj.CF_SSH_HOSTNAME || '',
  ]);
}

function reloadCfTunnel(envObj, targetPort) {
  const nextKey = cfConfigKey(envObj);
  if (cfTunnel && nextKey === lastCfConfigKey) return;
  lastCfConfigKey = nextKey;
  if (cfTunnel) {
    cfTunnel.stop();
    cfTunnel = null;
  }
  cfTunnel = createCfTunnelManager({
    localPort: targetPort,
    dataDir,
    autoStart: envObj.CF_TUNNEL_AUTO !== 'false',
    tunnelToken: envObj.CF_TUNNEL_TOKEN || '',
    configuredPublicUrl: envObj.CF_TUNNEL_PUBLIC_URL || '',
    configuredRemoteTarget: envObj.CF_REMOTE_TARGET || 'auto',
    configuredRemoteHost: envObj.CF_REMOTE_HOST || envObj.CF_SSH_HOSTNAME || '',
    onStateChange: () => {
      if (!stopped && centralClient) {
        void syncHeartbeat().catch(() => {});
      }
    },
  });
  void cfTunnel.start().catch(() => {});
}

function isConfiguredEnv(envObj) {
  return Boolean(envObj.CENTRAL_API_URL && envObj.BOOTH_ID && envObj.BOOTH_TOKEN);
}

function reloadRuntimeAdapters(envObj) {
  runtimeEnv = envObj;
  printer = createPrinter({
    defaultPrinterName: envObj.PRINTER_NAME || '',
    dryRun: envObj.PRINT_DRY_RUN === 'true',
    stateDir: dataDir,
  });
  if (dslrAdapter && typeof dslrAdapter.destroy === 'function') {
    dslrAdapter.destroy();
  }
  try {
    dslrAdapter = createPreferredDslrAdapter({
      dslrProvider: envObj.DSLR_PROVIDER || 'auto',
      dslrHeadlessUrl: envObj.DSLR_HEADLESS_URL || 'http://127.0.0.1:5514',
      dslrApiUrl: envObj.DSLR_API_URL || 'http://127.0.0.1:5513',
      dslrCaptureDir: envObj.DSLR_CAPTURE_DIR || '',
      dslrCaptureCmd: envObj.DSLR_CAPTURE_CMD || '',
      dslrCaptureMode: envObj.DSLR_CAPTURE_MODE || 'Capture',
      onProviderChange: ({ previous, next }) => wireCameraSettingsProviderHook(previous, next),
    });
  } catch (err) {
    console.error('DSLR adapter config warning:', err.message);
    dslrAdapter = createPreferredDslrAdapter({
      dslrProvider: 'digicamcontrol',
      dslrApiUrl: 'http://127.0.0.1:5513',
      onProviderChange: ({ previous, next }) => wireCameraSettingsProviderHook(previous, next),
    });
  }
  hardwareDiag = createHardwareDiagnostics({ dslrAdapter, printer });

  if (isConfiguredEnv(envObj)) {
    const safeUrl = assertSafeCentralUrl(envObj.CENTRAL_API_URL);
    centralClient = createCentralClient({
      centralUrl: safeUrl,
      boothId: envObj.BOOTH_ID,
      boothToken: envObj.BOOTH_TOKEN,
      queueDir: path.join(dataDir, 'queue'),
    });
  } else {
    centralClient = null;
  }
}

reloadRuntimeAdapters(initialEnv);

const telemetry = createBoothTelemetry({
  logsDir: path.join(dataDir, 'logs'),
  getCentralClient: () => centralClient,
});
telemetry.start();

let centralReachable = false;
let latestBootstrap = assetCache.readCachedBootstrap();
let activeOrderId = null;
let activeOrderStartedAt = 0;
let pendingUpdate = false;
let targetReleaseId = null;
let emergencyUpdate = false;
let lastEmergencyResetKey = '';
let lastReportedOtaBlock = '';
let centralMaintenance = { paused: false, pausePaymentsOnly: true, message: '', scope: 'none' };
let kioskScreen = 'welcome';
let lastKioskScreenAt = 0;
let lastKioskActivityAt = Date.now();
let lastKioskIdleState = true;
let latestReleaseInfo = null;
let lastOtaCheckAt = null;

function touchKioskActivity() {
  lastKioskActivityAt = Date.now();
}

function getOtaStaleIdleMs() {
  return parseDurationMs(
    process.env.OTA_STALE_IDLE_MS || runtimeEnv.OTA_STALE_IDLE_MS,
    DEFAULT_OTA_STALE_IDLE_MS,
    1000,
  );
}

function getOtaAbandonedSessionMs() {
  return parseDurationMs(
    process.env.OTA_ABANDONED_SESSION_MS || runtimeEnv.OTA_ABANDONED_SESSION_MS,
    DEFAULT_OTA_ABANDONED_SESSION_MS,
    1000,
  );
}

function computeKioskIdle(now = Date.now()) {
  return (
    !activeOrderId && (kioskScreen === 'welcome' || !lastKioskScreenAt || now - lastKioskScreenAt > 60_000)
  );
}

const VALID_LOCAL_OTA_STATUSES = new Set([
  'idle',
  'queued',
  'downloading',
  'verifying',
  'restarting',
  'succeeded',
  'rolled_back',
  'failed',
]);
const ACTIVE_LOCAL_OTA_STATUSES = new Set(['downloading', 'verifying', 'restarting']);
const OTA_PROGRESS_STALE_TTL_MS = 3 * 60 * 1000;

let otaLiveProgress = {
  active: false,
  status: 'idle',
  progress: 0,
  message: '',
  targetVersion: null,
  startedAt: 0,
  updatedAt: 0,
};

function updateOtaLiveProgress({ status, progress, message, version } = {}) {
  const now = Date.now();
  const safeStatus = VALID_LOCAL_OTA_STATUSES.has(status) ? status : 'downloading';
  const isActive = ACTIVE_LOCAL_OTA_STATUSES.has(safeStatus);
  const nextProgress =
    typeof progress === 'number' && Number.isFinite(progress)
      ? Math.max(0, Math.min(100, Math.round(progress)))
      : safeStatus === 'succeeded'
        ? 100
        : isActive
          ? otaLiveProgress.progress || 10
          : 0;
  otaLiveProgress = {
    active: isActive,
    status: safeStatus,
    progress: nextProgress,
    message: typeof message === 'string' ? message.trim().slice(0, 240) : otaLiveProgress.message,
    targetVersion:
      typeof version === 'string' && version.trim()
        ? version.trim().slice(0, 32)
        : isActive
          ? otaLiveProgress.targetVersion || latestReleaseInfo?.version || null
          : null,
    startedAt: isActive ? otaLiveProgress.startedAt || now : 0,
    updatedAt: now,
  };
}

function getPublicOtaProgress(now = Date.now()) {
  if (
    otaLiveProgress.active &&
    otaLiveProgress.updatedAt > 0 &&
    now - otaLiveProgress.updatedAt > OTA_PROGRESS_STALE_TTL_MS
  ) {
    otaLiveProgress = {
      active: false,
      status: 'idle',
      progress: 0,
      message: '',
      targetVersion: null,
      startedAt: 0,
      updatedAt: now,
    };
  }
  if (!otaLiveProgress.active) {
    return {
      active: false,
      status: otaLiveProgress.status,
      progress: otaLiveProgress.progress,
      message: otaLiveProgress.message,
      targetVersion: otaLiveProgress.targetVersion,
      startedAt: null,
      etaSeconds: null,
    };
  }
  return {
    active: true,
    status: otaLiveProgress.status,
    progress: otaLiveProgress.progress,
    message: otaLiveProgress.message || 'กำลังอัปเดตระบบตู้ถ่ายรูป...',
    targetVersion: otaLiveProgress.targetVersion,
    startedAt: otaLiveProgress.startedAt ? new Date(otaLiveProgress.startedAt).toISOString() : null,
    etaSeconds: estimateOtaEtaSeconds({
      progress: otaLiveProgress.progress,
      status: otaLiveProgress.status,
      startedAt: otaLiveProgress.startedAt,
      now,
    }),
  };
}

const otaRunner = createWindowsOtaRunner({
  repoRoot,
  envFilePath,
  onFailure: ({
    targetReleaseId: failedTargetId,
    exitCode,
    error,
    logTail,
    consecutiveFailures,
    nextRetryAt,
    nonFatal,
    deferred,
  }) => {
    const outcome = classifyOtaExitOutcome({
      exitCode,
      nonFatal,
      deferred,
      pendingUpdate,
      localOtaStatus: otaLiveProgress.status,
    });

    if (outcome.kind === 'already_completed') {
      otaRunner.resetBackoff();
      telemetry.record({
        category: 'ota',
        severity: 'info',
        code: 'ota_already_up_to_date',
        message: 'เครื่องตู้เป็นเวอร์ชันล่าสุดและยืนยัน ACK เรียบร้อยแล้ว',
        metadata: { targetReleaseId: failedTargetId || targetReleaseId || null, exitCode },
      });
      void telemetry.flush().catch(() => {});
      return;
    }

    if (outcome.kind === 'deferred') {
      updateOtaLiveProgress({
        status: 'idle',
        progress: 0,
        message: '',
      });
      telemetry.record({
        category: 'ota',
        severity: 'info',
        code: 'ota_updater_deferred',
        message: error || 'เลื่อนการอัปเดต OTA ชั่วคราวเนื่องจากมีลูกค้ากำลังใช้งานอยู่',
        metadata: {
          targetReleaseId: failedTargetId || targetReleaseId || null,
          exitCode,
          consecutiveFailures,
          nextRetryAt,
          logTail,
        },
      });
      void telemetry.flush().catch(() => {});
      return;
    }

    updateOtaLiveProgress({
      status: outcome.nextLocalProgressStatus,
      progress: 0,
      message: '',
    });
    telemetry.record({
      category: 'ota',
      severity: outcome.severity,
      code: 'ota_updater_failed',
      message: error,
      metadata: {
        targetReleaseId: failedTargetId || targetReleaseId || null,
        exitCode,
        consecutiveFailures,
        nextRetryAt,
        logTail,
      },
    });
    void telemetry.flush().catch(() => {});
    if (outcome.reportFailedToCentral && centralClient) {
      const compactTail = typeof logTail === 'string' ? logTail.trim().slice(-240) : '';
      const detailErr =
        compactTail && !String(error || '').includes(compactTail.slice(-60))
          ? `${error} | ${compactTail}`
          : String(error || 'PowerShell OTA updater failed');
      void centralClient
        .request(centralClient.boothPath('/releases/status'), {
          method: 'POST',
          body: {
            status: 'failed',
            progress: 0,
            message: `ตัวอัปเดตหยุดทำงาน (exit ${exitCode ?? 'err'})${compactTail ? `: ${compactTail.slice(-160)}` : ''}`,
            releaseId: failedTargetId || targetReleaseId || undefined,
            error: detailErr.slice(0, 500),
          },
          timeoutMs: 8000,
        })
        .catch(() => {});
    }
  },
});

const remoteCommandRunner = createRemoteCommandRunner({
  repoRoot,
  envFilePath: envStore.envPath,
  nodeExecPath: process.execPath,
  async onReport({ id, status, ok, summary, details }) {
    if (!centralClient) return;
    try {
      await centralClient.request(
        centralClient.boothPath(`/remote-commands/${encodeURIComponent(id)}/result`),
        {
          method: 'POST',
          body: { status, ok, summary, details },
          timeoutMs: 10_000,
        },
      );
    } catch (err) {
      console.warn(`[remote-cmd] Failed to report status for ${id}: ${err.message}`);
    }
  },
});

let latestPrinterHealth = null;
let latestHardwareReport = null;
let lastHardwareSignature = '';
let lastHadCameraConflict = false;
let lastReportedPrinterCode = 'ok';
let lastDslrReady = true;

function hardwareReportSignature(report) {
  if (!report) return '';
  return JSON.stringify({
    v: report.bridgeVersion,
    m: report.cameraMode,
    w: (report.cameras?.webcams || []).map((c) => c.name),
    i: (report.cameras?.imagingDevices || []).map((c) => c.name),
    b: (report.cameras?.browserCameras || []).map((c) => c.name),
    d: report.cameras?.dslrReady,
    dp: report.cameras?.dslrProvider || report.cameras?.dslrMode || '',
    p: (report.printers?.list || []).map((p) => `${p.name}:${p.workOffline ? 'off' : 'on'}`),
    c: (report.conflictProcesses || []).map((p) => p.processName),
  });
}

async function runHardwareScan({ reason = 'periodic', logAlways = false, browserCameras = [] } = {}) {
  if (!hardwareDiag) return null;
  const cameraMode = latestBootstrap?.config?.studio?.cameraMode || 'webrtc';
  const configuredPrinterName =
    latestBootstrap?.config?.printer?.printerName || runtimeEnv.PRINTER_NAME || '';
  const versionStr = buildInfo.commit ? `${buildInfo.version}+${buildInfo.commit}` : buildInfo.version;

  const report = await hardwareDiag.scan({
    cameraMode,
    configuredPrinterName,
    bridgeVersion: versionStr,
    browserCameras,
  });
  latestHardwareReport = report;

  const sig = hardwareReportSignature(report);
  const changed = sig !== lastHardwareSignature;
  if (logAlways || changed) {
    lastHardwareSignature = sig;
    telemetry.record({
      category: 'system',
      severity: report.severity === 'critical' || report.severity === 'error' ? 'warn' : 'info',
      code: 'hardware_scan',
      message: `[${reason}] ${report.summaryLine}`,
      metadata: {
        reason,
        bridgeVersion: report.bridgeVersion,
        cameraMode: report.cameraMode,
        webcamCount: report.cameras.webcamCount,
        imagingCount: report.cameras.imagingCount,
        browserCameraCount: report.cameras.browserCameraCount,
        webcamNames: report.cameras.webcams.map((c) => c.name),
        imagingNames: report.cameras.imagingDevices.map((c) => c.name),
        browserCameraNames: report.cameras.browserCameras.map((c) => c.name),
        dslrReady: report.cameras.dslrReady,
        dslrProvider: report.cameras.dslrProvider || report.cameras.dslrMode || null,
        physicalPrinterCount: report.printers.physicalCount,
        totalPrinterCount: report.printers.totalCount,
        printerNames: report.printers.list.map((p) => p.name),
        conflictProcesses: report.conflictProcesses.map((c) => `${c.processName}(${c.pid || '-'})`),
        diagnosisCodes: report.diagnosis.map((d) => d.code),
      },
    });
  }

  const hasConflict = report.conflictProcesses.length > 0;
  if (hasConflict && !lastHadCameraConflict) {
    const names = [...new Set(report.conflictProcesses.map((c) => c.appLabel || c.processName))].join(', ');
    telemetry.record({
      category: 'camera',
      severity: 'error',
      code: 'camera_in_use_conflict',
      message: `พบโปรแกรมอื่นกำลังเปิดใช้/แย่งพอร์ตกล้องอยู่: ${names}`,
      metadata: { conflictProcesses: report.conflictProcesses, cameraMode: report.cameraMode },
    });
  } else if (!hasConflict && lastHadCameraConflict) {
    telemetry.record({
      category: 'camera',
      severity: 'info',
      code: 'camera_recovered',
      message: 'ไม่พบโปรแกรมแย่งใช้งานกล้องแล้ว',
    });
  }
  lastHadCameraConflict = hasConflict;
  return report;
}

// Short-lived loopback Setup UI unlock tokens (30 min TTL)
const setupTokens = new Map();
const SETUP_TOKEN_TTL_MS = 30 * 60 * 1000;

function getEffectiveSetupPin() {
  return runtimeEnv.SETUP_PIN || '0000';
}

function issueSetupToken() {
  const token = crypto.randomBytes(20).toString('base64url');
  const exp = Date.now() + SETUP_TOKEN_TTL_MS;
  setupTokens.set(token, exp);
  for (const [k, v] of setupTokens.entries()) {
    if (v < Date.now()) setupTokens.delete(k);
  }
  return token;
}

function verifySetupAuth(req) {
  if (!isConfiguredEnv(runtimeEnv)) return true;
  const candidate = String(req.get('x-setup-token') || '').trim();
  if (!candidate) return false;
  const exp = setupTokens.get(candidate);
  if (!exp || exp < Date.now()) {
    setupTokens.delete(candidate);
    return false;
  }
  return true;
}

function requireSetupUnlock(req, res, next) {
  if (!verifySetupAuth(req)) {
    return res.status(401).json({ error: 'setup_pin_required' });
  }
  return next();
}

function clearStaleActiveOrder() {
  if (activeOrderId && Date.now() - activeOrderStartedAt > 15 * 60 * 1000) {
    activeOrderId = null;
    activeOrderStartedAt = 0;
  }
}

/**
 * Inspect the current local activeOrderId against Central and safely clear it if:
 * - it is already terminal (expired/failed/refunded/completed/404), OR
 * - it is still pending and cancelIfPending/forceClear is requested (safely cancels Stripe PI on Central), OR
 * - forceClear is explicitly requested (operator/kiosk session reset).
 * Preserves paid orders unless forceClear=true so we never silently discard a paid customer session.
 */
async function reconcileOrClearActiveOrder({ cancelIfPending = false, forceClear = false } = {}) {
  clearStaleActiveOrder();
  const orderId = activeOrderId;
  if (!orderId) return { cleared: true, previousOrderId: null, paidOrderId: null };

  if (!centralClient) {
    if (forceClear) {
      activeOrderId = null;
      activeOrderStartedAt = 0;
      return { cleared: true, previousOrderId: orderId, paidOrderId: null };
    }
    return { cleared: false, previousOrderId: orderId, paidOrderId: null };
  }

  let statusData = null;
  try {
    statusData = await centralClient.request(
      centralClient.boothPath(`/orders/${encodeURIComponent(orderId)}`),
      { timeoutMs: 5000 },
    );
  } catch (err) {
    if (err.status === 404) {
      if (activeOrderId === orderId) {
        activeOrderId = null;
        activeOrderStartedAt = 0;
      }
      return { cleared: true, previousOrderId: orderId, paidOrderId: null };
    }
    if (forceClear) {
      if (activeOrderId === orderId) {
        activeOrderId = null;
        activeOrderStartedAt = 0;
      }
      return { cleared: true, previousOrderId: orderId, paidOrderId: null };
    }
    return { cleared: false, previousOrderId: orderId, paidOrderId: null };
  }

  const paySt = statusData?.payment_status;
  const fulSt = statusData?.fulfillment_status;
  if (['failed', 'expired', 'refunded'].includes(paySt) || ['completed', 'failed'].includes(fulSt)) {
    if (activeOrderId === orderId) {
      activeOrderId = null;
      activeOrderStartedAt = 0;
    }
    return { cleared: true, previousOrderId: orderId, paidOrderId: null };
  }

  if (paySt === 'pending' && (cancelIfPending || forceClear)) {
    try {
      await centralClient.request(centralClient.boothPath(`/orders/${encodeURIComponent(orderId)}`), {
        method: 'DELETE',
        timeoutMs: 8000,
      });
      if (activeOrderId === orderId) {
        activeOrderId = null;
        activeOrderStartedAt = 0;
      }
      return { cleared: true, previousOrderId: orderId, paidOrderId: null };
    } catch (err) {
      if (err.status === 409 && !forceClear && String(err.message || '').includes('paid')) {
        return { cleared: false, previousOrderId: orderId, paidOrderId: orderId };
      }
      if (err.status === 404 || err.status === 409 || forceClear) {
        if (activeOrderId === orderId) {
          activeOrderId = null;
          activeOrderStartedAt = 0;
        }
        return { cleared: true, previousOrderId: orderId, paidOrderId: null };
      }
      return { cleared: false, previousOrderId: orderId, paidOrderId: null };
    }
  }

  if (paySt === 'paid') {
    if (!forceClear) {
      return { cleared: false, previousOrderId: orderId, paidOrderId: orderId };
    }
    // Explicit operator/kiosk reset of a stuck session
    await centralClient
      .request(centralClient.boothPath(`/orders/${encodeURIComponent(orderId)}/status`), {
        method: 'POST',
        body: { status: 'failed', error: 'cleared_at_kiosk' },
        timeoutMs: 5000,
      })
      .catch(() => {});
    if (activeOrderId === orderId) {
      activeOrderId = null;
      activeOrderStartedAt = 0;
    }
    return { cleared: true, previousOrderId: orderId, paidOrderId: null };
  }

  if (forceClear) {
    if (activeOrderId === orderId) {
      activeOrderId = null;
      activeOrderStartedAt = 0;
    }
    return { cleared: true, previousOrderId: orderId, paidOrderId: null };
  }
  return { cleared: false, previousOrderId: orderId, paidOrderId: null };
}

function computeUpdateAvailable(rel) {
  if (!rel) return false;
  if (rel.version && rel.version !== buildInfo.version) return true;
  if (rel.commitSha && buildInfo.commit && rel.commitSha !== buildInfo.commit) return true;
  return false;
}

async function checkOtaManifest() {
  if (!centralClient) return null;
  try {
    const manifest = await centralClient.request(centralClient.boothPath('/releases/latest'), {
      timeoutMs: 10_000,
    });
    lastOtaCheckAt = new Date().toISOString();
    latestReleaseInfo = manifest?.hasRelease ? manifest.release : null;
    if (typeof manifest?.forceUpdate === 'boolean') {
      pendingUpdate = manifest.forceUpdate;
    }
    return {
      hasRelease: Boolean(manifest?.hasRelease),
      channel: manifest?.channel || 'stable',
      currentVersion: buildInfo.version,
      currentCommit: buildInfo.commit,
      release: latestReleaseInfo,
      updateAvailable: computeUpdateAvailable(latestReleaseInfo),
      forceUpdate: Boolean(manifest?.forceUpdate),
      lastCheckedAt: lastOtaCheckAt,
    };
  } catch (err) {
    return {
      hasRelease: false,
      currentVersion: buildInfo.version,
      currentCommit: buildInfo.commit,
      release: latestReleaseInfo,
      updateAvailable: computeUpdateAvailable(latestReleaseInfo),
      forceUpdate: pendingUpdate,
      lastCheckedAt: lastOtaCheckAt,
      error: err.message,
    };
  }
}

function spawnWindowsOtaUpdater({ manual = false } = {}) {
  const result = otaRunner.start({
    targetReleaseId,
    manual,
  });
  if (result.ok) {
    updateOtaLiveProgress({
      status: 'downloading',
      progress: 10,
      message: 'กำลังเตรียมดาวน์โหลดเวอร์ชันใหม่...',
      version: latestReleaseInfo?.version || undefined,
    });
  }
  return result;
}

let listenPort = port;

const app = express();
app.disable('x-powered-by');

// DNS rebinding guard: allow loopback Host headers OR exact active Cloudflare Tunnel hostname.
// Non-loopback tunnel requests are restricted to read-only Kiosk viewing + PIN-protected Local Setup
// so nobody on the internet can create orders, trigger shutter, print paper, or change settings without SETUP_PIN.
app.use((req, res, next) => {
  const host = (req.get('host') || '').toLowerCase();
  const hostWithoutPort = host.replace(/:\d+$/, '');
  const loopbackHosts = new Set([
    `127.0.0.1:${listenPort}`,
    `localhost:${listenPort}`,
    `[::1]:${listenPort}`,
  ]);
  const isLoopback = loopbackHosts.has(host);
  const tunnelHosts = cfTunnel ? cfTunnel.getAllowedHostnames() : new Set();
  const isTunnelHost = !isLoopback && tunnelHosts.has(hostWithoutPort);
  if (!isLoopback && !isTunnelHost) {
    return res.status(403).json({ error: 'forbidden_host' });
  }
  req.isTunnelRequest = isTunnelHost;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store');
  if (isTunnelHost && req.path.startsWith('/api/')) {
    const isPublicReadOnly =
      req.method === 'GET' &&
      (req.path === '/api/readiness' || req.path === '/api/bootstrap' || req.path === '/api/local/status');
    const isUnlock = req.method === 'POST' && req.path === '/api/local/unlock';
    if (!isPublicReadOnly && !isUnlock && !verifySetupAuth(req)) {
      return res.status(401).json({ error: 'tunnel_setup_pin_required' });
    }
  }
  return next();
});

app.use(express.json({ limit: '45mb' }));

// Cached branding/frame assets served locally
app.get('/cached-assets/:subDir/:fileName', (req, res) => {
  const fullPath = assetCache.resolveServePath(req.params.subDir, req.params.fileName);
  if (!fullPath || !fs.existsSync(fullPath)) {
    return res.status(404).json({ error: 'asset_not_found' });
  }
  res.setHeader('Cache-Control', 'public, max-age=3600');
  return res.sendFile(fullPath);
});

// --- Local Setup, Hardware Settings (.env.agent UI) & OTA Control ---
app.get('/api/local/status', (_req, res) => {
  const configured = isConfiguredEnv(runtimeEnv);
  return res.json({
    configured,
    pinRequired: configured,
    boothId: runtimeEnv.BOOTH_ID || '',
    bridgeVersion: buildInfo.version,
    commit: buildInfo.commit,
    platform: process.platform,
    centralReachable,
    pendingUpdate,
    targetReleaseId,
    latestRelease: latestReleaseInfo,
    updateAvailable: computeUpdateAvailable(latestReleaseInfo),
    lastOtaCheckAt,
    autoOtaUpdate: runtimeEnv.AUTO_OTA_UPDATE !== 'false',
    otaState: otaRunner.getState(),
    cloudflareTunnel: cfTunnel ? cfTunnel.getPublicStatus() : null,
  });
});

app.post('/api/local/unlock', (req, res) => {
  if (!isConfiguredEnv(runtimeEnv)) {
    return res.json({ ok: true, setupToken: issueSetupToken() });
  }
  const pin = String(req.body?.pin || '').trim();
  const expected = getEffectiveSetupPin();
  const left = crypto.createHash('sha256').update(pin).digest();
  const right = crypto.createHash('sha256').update(expected).digest();
  if (!crypto.timingSafeEqual(left, right)) {
    return res.status(401).json({ error: 'invalid_setup_pin' });
  }
  return res.json({ ok: true, setupToken: issueSetupToken() });
});

app.get('/api/local/config', requireSetupUnlock, async (_req, res) => {
  const printers = await printer.listPrinters();
  return res.json({
    config: envStore.toPublicConfig(runtimeEnv),
    printers,
    platform: process.platform,
    bridgeVersion: buildInfo.version,
    commit: buildInfo.commit,
    centralReachable,
    ota: {
      currentVersion: buildInfo.version,
      currentCommit: buildInfo.commit,
      latestRelease: latestReleaseInfo,
      updateAvailable: computeUpdateAvailable(latestReleaseInfo),
      forceUpdate: pendingUpdate,
      lastCheckedAt: lastOtaCheckAt,
    },
    cloudflareTunnel: cfTunnel ? cfTunnel.getPublicStatus() : null,
  });
});

app.put('/api/local/config', requireSetupUnlock, async (req, res) => {
  try {
    const { env: nextEnv, requiresKioskRestart } = envStore.validateAndSave(req.body || {});
    reloadRuntimeAdapters(nextEnv);
    reloadCfTunnel(nextEnv, listenPort);
    // Best-effort: push saved ISO/shutter/etc to the live camera after env save.
    let cameraApply = null;
    try {
      const values = readConfiguredCameraSettings(nextEnv);
      const hasAny = Object.values(values).some(Boolean);
      if (hasAny && dslrAdapter?.applyCameraSettings) {
        cameraApply = await dslrAdapter.applyCameraSettings(values);
      }
    } catch (err) {
      cameraApply = { ok: false, error: err.message };
    }
    if (isConfiguredEnv(nextEnv)) {
      await syncHeartbeat();
      await checkOtaManifest();
    } else {
      centralReachable = false;
    }
    return res.json({
      ok: true,
      config: envStore.toPublicConfig(nextEnv),
      centralReachable,
      requiresKioskRestart,
      cameraApply,
      cloudflareTunnel: cfTunnel ? cfTunnel.getPublicStatus() : null,
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }
});

app.get('/api/local/cf-tunnel', requireSetupUnlock, (_req, res) => {
  return res.json({
    ok: true,
    cloudflareTunnel: cfTunnel ? cfTunnel.getPublicStatus() : null,
  });
});

app.post('/api/local/cf-tunnel/restart', requireSetupUnlock, async (_req, res) => {
  if (!cfTunnel) {
    reloadCfTunnel(runtimeEnv, listenPort);
  } else {
    await cfTunnel.restart();
  }
  if (centralClient) {
    void syncHeartbeat().catch(() => {});
  }
  return res.json({
    ok: true,
    cloudflareTunnel: cfTunnel ? cfTunnel.getPublicStatus() : null,
  });
});

app.post('/api/local/test-printer', requireSetupUnlock, async (req, res) => {
  try {
    const printerName = typeof req.body?.printerName === 'string' ? req.body.printerName : '';
    const result = await printer.printComposite({
      dataUrl: TEST_PRINT_PNG,
      copies: 1,
      printerName,
      paperProfile: '4x6',
    });
    return res.json({ ok: true, result });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/local/test-dslr', requireSetupUnlock, async (_req, res) => {
  try {
    const status = await dslrAdapter.checkReady();
    return res.json({ ok: status.ready, ...status });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/local/camera/settings', requireSetupUnlock, async (_req, res) => {
  try {
    if (!dslrAdapter || typeof dslrAdapter.getCameraSettings !== 'function') {
      return res
        .status(503)
        .json({ ok: false, supported: false, error: 'dslr_adapter_unavailable', fields: [] });
    }
    const live = await dslrAdapter.getCameraSettings();
    const saved = readConfiguredCameraSettings(runtimeEnv);
    const fields = Array.isArray(live.fields)
      ? live.fields.map((f) => {
          const key = f.key;
          const meta = fieldByKey(key);
          const savedVal = saved[key] || '';
          const current = f.current || savedVal || '';
          return {
            ...f,
            labelTh: f.labelTh || meta?.labelTh || key,
            hintTh: f.hintTh || meta?.hintTh || '',
            saved: savedVal,
            current,
            options: mergeOptions(current, f.options || [], key),
          };
        })
      : [];
    return res.json({
      ok: Boolean(live.ok || live.supported),
      supported: Boolean(live.supported || live.ok),
      transport: live.transport || null,
      provider: live.provider || dslrAdapter.getProvider?.() || null,
      error: live.error || null,
      saved,
      fields,
      lastApply: cameraSettingsApply.getLastApply(),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, supported: false, error: err.message, fields: [] });
  }
});

app.put('/api/local/camera/settings', requireSetupUnlock, async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const persist = body.persist !== false;
    const applyNow = body.apply !== false;
    const patch = {
      dslrIso: body.iso,
      dslrShutterSpeed: body.shutterSpeed,
      dslrAperture: body.aperture,
      dslrExposureComp: body.exposureComp,
      dslrWhiteBalance: body.whiteBalance,
    };
    // Only pass defined keys so empty omit does not wipe unrelated env on accidental {}
    const filtered = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v !== undefined) filtered[k] = v;
    }

    let savedEnv = runtimeEnv;
    if (persist && Object.keys(filtered).length > 0) {
      const result = envStore.validateAndSave(filtered);
      savedEnv = result.env;
      runtimeEnv = savedEnv;
    }

    let applyResult = null;
    if (applyNow && dslrAdapter && typeof dslrAdapter.applyCameraSettings === 'function') {
      const values = readConfiguredCameraSettings(savedEnv);
      // Prefer explicit body values over env for this request
      for (const key of ['iso', 'shutterSpeed', 'aperture', 'exposureComp', 'whiteBalance']) {
        if (body[key] !== undefined) values[key] = String(body[key] || '').trim();
      }
      applyResult = await dslrAdapter.applyCameraSettings(values);
      cameraSettingsApply.recordManualApply(
        {
          ok: Boolean(applyResult?.ok),
          skipped: false,
          reason: 'manual',
          values,
          apply: applyResult,
          error: applyResult?.error || null,
        },
        typeof dslrAdapter.getProvider === 'function' ? dslrAdapter.getProvider() : null,
      );
    }

    return res.json({
      ok: true,
      persisted: persist,
      config: envStore.toPublicConfig(savedEnv),
      apply: applyResult,
      lastApply: cameraSettingsApply.getLastApply(),
    });
  } catch (err) {
    return res.status(err.status || 500).json({ ok: false, error: err.message });
  }
});

app.get('/api/local/ota/check', requireSetupUnlock, async (_req, res) => {
  if (!centralClient) {
    return res.status(400).json({ error: 'booth_not_configured' });
  }
  const info = await checkOtaManifest();
  return res.json(info);
});

app.post('/api/local/ota/apply', requireSetupUnlock, (_req, res) => {
  clearStaleActiveOrder();
  if (activeOrderId) {
    return res.status(409).json({ error: 'session_in_progress' });
  }
  const result = spawnWindowsOtaUpdater({ manual: true });
  if (!result.ok) {
    return res.status(400).json(result);
  }
  return res.status(202).json(result);
});

// Loopback-only OTA live progress feed pushed by scripts/windows-bootstrap.ps1 so Kiosk UI can show
// a customer-facing loading bar + ETA modal while the update downloads/verifies/installs.
app.post('/api/local/ota/progress', (req, res) => {
  if (req.isTunnelRequest) {
    return res.status(403).json({ error: 'loopback_only' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const rawStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';
  const status = rawStatus === 'completed' ? 'succeeded' : rawStatus;
  if (!VALID_LOCAL_OTA_STATUSES.has(status)) {
    return res.status(400).json({ error: 'invalid_ota_status' });
  }
  if (status === 'succeeded') {
    pendingUpdate = false;
    emergencyUpdate = false;
    lastEmergencyResetKey = '';
  }
  updateOtaLiveProgress({
    status,
    progress: typeof body.progress === 'number' ? body.progress : undefined,
    message: typeof body.message === 'string' ? body.message : undefined,
    version: typeof body.version === 'string' ? body.version : undefined,
  });
  return res.json({ ok: true, otaProgress: getPublicOtaProgress() });
});

// Kiosk SPA telemetry & crash reporting (loopback only)
app.post('/api/local/events', (req, res) => {
  const rawList = Array.isArray(req.body?.events) ? req.body.events : req.body ? [req.body] : [];
  let recorded = 0;
  let shouldScanHardware = false;
  for (const item of rawList.slice(0, 30)) {
    if (!item || typeof item !== 'object') continue;
    const cat = item.category || 'kiosk_ui';
    const code = item.code || 'kiosk_event';
    telemetry.record({
      category: cat,
      severity: item.severity || 'info',
      code,
      message: item.message || '',
      orderId: item.orderId || activeOrderId || null,
      metadata: item.metadata || {},
      occurredAt: item.occurredAt || null,
    });
    if (cat === 'camera' && ['camera_lost', 'camera_error', 'dslr_capture_failed'].includes(code)) {
      shouldScanHardware = true;
    }
    if (!['system', 'ota'].includes(cat) && code !== 'idle_reset') {
      touchKioskActivity();
    }
    recorded += 1;
  }
  if (shouldScanHardware) {
    void runHardwareScan({ reason: 'camera_error_context', logAlways: true }).catch(() => {});
  }
  return res.status(202).json({ ok: true, recorded });
});

app.post('/api/local/diagnostics/scan', requireSetupUnlock, async (req, res) => {
  try {
    const browserCameras = Array.isArray(req.body?.browserCameras) ? req.body.browserCameras : [];
    const report = await runHardwareScan({
      reason: 'manual_scan',
      logAlways: true,
      browserCameras,
    });
    void syncHeartbeat();
    return res.json({ ok: true, report });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/local/logs', requireSetupUnlock, async (req, res) => {
  const limit = Math.min(200, Math.max(10, Number(req.query.limit || 60) || 60));
  const printerHealth = await printer.inspectPrinterStatus(
    latestBootstrap?.config?.printer?.printerName || '',
  );
  latestPrinterHealth = printerHealth;
  if (!latestHardwareReport) {
    await runHardwareScan({ reason: 'diagnostics_open', logAlways: false }).catch(() => {});
  }
  return res.json({
    logs: telemetry.getRecentLogs(limit),
    printerHealth,
    hardwareReport: latestHardwareReport,
    queuedUploads: centralClient ? centralClient.queuedCount() : 0,
  });
});

app.post('/api/local/printer/reset-paper', requireSetupUnlock, (req, res) => {
  const paper = printer.resetPaperRoll({
    rollCapacity: req.body?.rollCapacity,
    lowThreshold: req.body?.lowThreshold,
  });
  telemetry.record({
    category: 'printer',
    severity: 'info',
    code: 'paper_roll_reset',
    message: `รีเซ็ตม้วนกระดาษใหม่ ${paper.remaining}/${paper.rollCapacity} แผ่น`,
    metadata: paper,
  });
  if (lastReportedPrinterCode === 'paper_low' || lastReportedPrinterCode === 'paper_out') {
    lastReportedPrinterCode = 'ok';
  }
  return res.json({ ok: true, paper });
});

app.post('/api/local/printer/clear-queue', requireSetupUnlock, async (_req, res) => {
  try {
    const result = await printer.clearPrintQueue(latestBootstrap?.config?.printer?.printerName || '');
    telemetry.record({
      category: 'printer',
      severity: 'info',
      code: 'printer_recovered',
      message: `ช่างสั่งล้างคิวพิมพ์บน Windows Spooler (${result.cleared || 0} งาน)`,
      metadata: result,
    });
    lastReportedPrinterCode = 'ok';
    return res.json({ ok: true, result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Preflight readiness check before Kiosk accepts payment (warn_only policy for printer hardware)
const VALID_KIOSK_SCREENS = new Set([
  'welcome',
  'tutorial',
  'select-frame',
  'payment',
  'capture',
  'review',
  'result',
  'setup',
]);

app.get('/api/readiness', async (req, res) => {
  clearStaleActiveOrder();
  const now = Date.now();
  const reportedScreen = typeof req.query?.screen === 'string' ? req.query.screen.trim().toLowerCase() : '';
  if (VALID_KIOSK_SCREENS.has(reportedScreen)) {
    if (reportedScreen !== kioskScreen) {
      kioskScreen = reportedScreen;
      touchKioskActivity();
    }
    lastKioskScreenAt = now;
  }
  const configured = isConfiguredEnv(runtimeEnv);
  const cameraMode = latestBootstrap?.config?.studio?.cameraMode || 'webrtc';
  const dslrStatus = cameraMode === 'webrtc' ? { ready: true } : await dslrAdapter.checkReady();
  const printerEnabled = latestBootstrap?.config?.printer?.enabled !== false;
  const printerConfigured = !printerEnabled || printer.isConfigured();
  const paper = printer.getPaperState();
  const printerHealth = latestPrinterHealth || {
    ok: true,
    code: paper.isEmpty ? 'paper_out' : paper.isLow ? 'paper_low' : 'ok',
    severity: paper.isEmpty || paper.isLow ? 'warn' : 'info',
    message: 'เครื่องพิมพ์พร้อมใช้งาน',
    spoolerJobs: 0,
    paper,
  };

  const hardwareWarnings = [];
  if (printerEnabled && printerHealth.code && printerHealth.code !== 'ok') {
    hardwareWarnings.push({
      category: 'printer',
      code: printerHealth.code,
      severity: printerHealth.severity || 'warn',
      message: printerHealth.message,
    });
  }

  const maintenancePaused = Boolean(centralMaintenance?.paused);
  const otaProgress = getPublicOtaProgress(now);
  let reason = null;
  if (!configured) reason = 'ยังไม่ได้ตั้งค่าการเชื่อมต่อเครื่องตู้ (BOOTH_ID / BOOTH_TOKEN)';
  else if (!centralReachable) reason = 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์กลางได้ กรุณาตรวจสอบอินเทอร์เน็ต';
  else if (otaProgress.active) reason = otaProgress.message || 'กำลังอัปเดตระบบตู้ถ่ายรูป กรุณารอสักครู่';
  else if (maintenancePaused) reason = centralMaintenance.message || 'ระบบชำระเงินกำลังปรับปรุงชั่วคราว กรุณารอสักครู่';
  else if (cameraMode === 'dslr' && !dslrStatus.ready) {
    const provider = dslrStatus.dslrProvider || 'digicamcontrol';
    reason = dslrStatus.webserverReachable
      ? 'เปิดไดรเวอร์กล้องแล้ว แต่ยังตรวจไม่พบกล้อง DSLR ต่อสาย USB'
      : provider === 'headless'
        ? 'กล้อง DSLR ไม่พร้อมใช้งาน (ไม่พบ pb-camera-daemon พอร์ต 5514 และ digiCamControl พอร์ต 5513)'
        : 'กล้อง DSLR ไม่พร้อมใช้งาน (ไม่พบ digiCamControl Webserver พอร์ต 5513)';
  }

  const kioskIdle = computeKioskIdle(now);
  if (kioskIdle !== lastKioskIdleState) {
    lastKioskIdleState = kioskIdle;
    touchKioskActivity();
  }
  const staleIdleMs = getOtaStaleIdleMs();
  const otaEligibility = evaluateOtaEligibility({
    pendingUpdate,
    emergencyUpdate,
    autoOtaUpdate: runtimeEnv.AUTO_OTA_UPDATE !== 'false',
    platform: process.platform,
    kioskIdle,
    kioskScreen,
    activeOrderId,
    lastKioskActivityAt,
    now,
    staleIdleMs,
    abandonedSessionMs: getOtaAbandonedSessionMs(),
  });

  return res.json({
    ready:
      configured &&
      centralReachable &&
      !otaProgress.active &&
      !maintenancePaused &&
      (cameraMode !== 'dslr' || dslrStatus.ready),
    setupRequired: !configured,
    maintenancePaused,
    maintenanceMessage: maintenancePaused ? centralMaintenance.message || '' : null,
    kioskIdle,
    kioskScreen,
    lastKioskActivityAt: new Date(lastKioskActivityAt).toISOString(),
    otaWaitReason: otaEligibility.otaWaitReason,
    otaStaleIdleMs: staleIdleMs,
    otaProgress,
    centralReachable,
    dslrReachable: dslrStatus.ready,
    dslrWebserverReachable: Boolean(dslrStatus.webserverReachable),
    dslrProvider: dslrStatus.dslrProvider || dslrAdapter.getProvider?.() || null,
    dslrCameras: Array.isArray(dslrStatus.cameras) ? dslrStatus.cameras : [],
    dslrLiveView: dslrAdapter.getLiveViewStats(),
    printerConfigured,
    printerHealth,
    hardwareWarnings,
    activeOrderId,
    cameraMode,
    queuedUploads: centralClient ? centralClient.queuedCount() : 0,
    bridgeVersion: buildInfo.version,
    commit: buildInfo.commit,
    pendingUpdate,
    emergencyUpdate,
    targetReleaseId,
    updateAvailable: computeUpdateAvailable(latestReleaseInfo),
    latestReleaseVersion: latestReleaseInfo?.version || null,
    reason,
  });
});

// Fetch remote booth config + frames and cache assets locally
app.get('/api/bootstrap', async (_req, res) => {
  if (!centralClient) {
    return res.status(503).json({ error: 'booth_not_configured' });
  }
  try {
    const remote = await centralClient.request(centralClient.boothPath('/config'), { timeoutMs: 10_000 });
    centralReachable = true;
    const cached = await assetCache.localizeBootstrap(remote, centralClient);
    latestBootstrap = cached;
    return res.json(cached);
  } catch (err) {
    centralReachable = false;
    if (latestBootstrap) {
      return res.json({ ...latestBootstrap, stale: true });
    }
    return res.status(502).json({ error: err.message });
  }
});

// Proxy Voucher Preview
app.post('/api/vouchers/preview', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  touchKioskActivity();
  try {
    const data = await centralClient.request(centralClient.boothPath('/vouchers/preview'), {
      method: 'POST',
      body: req.body,
      timeoutMs: 10_000,
    });
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

// Proxy Ticket Validation
app.post('/api/tickets/validate', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  try {
    const data = await centralClient.request(centralClient.boothPath('/tickets/validate'), {
      method: 'POST',
      body: req.body,
      timeoutMs: 10_000,
    });
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

// Create Order (PromptPay Inline QR / Voucher / Ticket)
app.post('/api/orders', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  clearStaleActiveOrder();
  if (activeOrderId) {
    const check = await reconcileOrClearActiveOrder({
      cancelIfPending: true,
      forceClear: Boolean(req.body?.forceReplaceSession),
    });
    if (!check.cleared && activeOrderId) {
      return res.status(409).json({
        error: 'booth_session_already_active',
        activeOrderId,
        paymentStatus: check.paidOrderId ? 'paid' : 'pending',
        canResume: Boolean(check.paidOrderId),
      });
    }
  }
  try {
    const body = { ...(req.body || {}) };
    delete body.forceReplaceSession;
    const data = await centralClient.request(centralClient.boothPath('/orders'), {
      method: 'POST',
      body,
      timeoutMs: 15_000,
    });
    activeOrderId = data.orderId;
    activeOrderStartedAt = Date.now();
    cameraSettingsApply.markSessionNeedsApply();
    touchKioskActivity();
    return res.status(201).json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

// Explicitly clear any stuck local session lock (cancels pending Stripe QR on Central safely first)
app.post('/api/session/clear', async (_req, res) => {
  const result = await reconcileOrClearActiveOrder({ cancelIfPending: true, forceClear: true });
  touchKioskActivity();
  return res.json({
    ok: true,
    cleared: result.cleared,
    clearedOrderId: result.previousOrderId,
    activeOrderId,
  });
});

app.get('/api/orders/:orderId', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  try {
    const syncSuffix = req.query.sync === '1' ? '?sync=1' : '';
    const data = await centralClient.request(
      centralClient.boothPath(`/orders/${encodeURIComponent(req.params.orderId)}${syncSuffix}`),
      { timeoutMs: 6000 },
    );
    if (['failed', 'expired', 'refunded'].includes(data.payment_status) && activeOrderId === data.id) {
      activeOrderId = null;
      activeOrderStartedAt = 0;
    }
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/orders/:orderId/start', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  try {
    const data = await centralClient.request(
      centralClient.boothPath(`/orders/${encodeURIComponent(req.params.orderId)}/start`),
      { method: 'POST', timeoutMs: 8000 },
    );
    activeOrderId = req.params.orderId;
    activeOrderStartedAt = Date.now();
    cameraSettingsApply.markSessionNeedsApply();
    touchKioskActivity();
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.delete('/api/orders/:orderId', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  touchKioskActivity();
  try {
    const data = await centralClient.request(
      centralClient.boothPath(`/orders/${encodeURIComponent(req.params.orderId)}`),
      { method: 'DELETE', timeoutMs: 10_000 },
    );
    if (activeOrderId === req.params.orderId) {
      activeOrderId = null;
      activeOrderStartedAt = 0;
    }
    return res.json(data);
  } catch (err) {
    // Release local booth lock if Central confirms the order is no longer pending (404/409)
    // or if reconciling confirms it is not an actively paid order (prevents 15-min deadlocks on 502)
    if (activeOrderId === req.params.orderId) {
      if (err.status === 404 || err.status === 409) {
        activeOrderId = null;
        activeOrderStartedAt = 0;
      } else {
        await reconcileOrClearActiveOrder({ cancelIfPending: false, forceClear: false }).catch(() => {});
      }
    }
    return res.status(err.status || 502).json({ error: err.message });
  }
});

app.post('/api/orders/:orderId/status', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  touchKioskActivity();
  const apiPath = centralClient.boothPath(`/orders/${encodeURIComponent(req.params.orderId)}/status`);
  if (['completed', 'failed'].includes(req.body?.status) && activeOrderId === req.params.orderId) {
    activeOrderId = null;
    activeOrderStartedAt = 0;
  }
  try {
    const data = await centralClient.request(apiPath, { method: 'POST', body: req.body, timeoutMs: 8000 });
    return res.json(data);
  } catch (err) {
    if (!err.status || err.status >= 500) {
      centralClient.enqueue({ apiPath, method: 'POST', body: req.body });
      return res.status(202).json({ ok: true, queued: true });
    }
    return res.status(err.status).json({ error: err.message });
  }
});

// Real-time DSLR Live View MJPEG fallback (loopback only; primary low-latency transport is /ws/camera/liveview)
app.get('/api/camera/liveview.mjpg', async (req, res) => {
  res.setHeader('Content-Type', 'multipart/x-mixed-replace; boundary=frame');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  try {
    res.socket?.setNoDelay(true);
  } catch {
    // ignore
  }
  res.flushHeaders?.();

  try {
    await ensureCameraSettingsForSession('session_liveview');
  } catch {
    // never block Live View on exposure apply
  }

  let closed = false;
  const unsubscribe = dslrAdapter.subscribeLiveView((jpegBuffer) => {
    if (closed || res.writableEnded || res.destroyed) return;
    // Drop intermediate frames if socket hasn't flushed previous frame yet
    if ((res.socket?.writableLength || 0) > 0) return;
    try {
      res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBuffer.length}\r\n\r\n`);
      res.write(jpegBuffer);
      res.write('\r\n');
    } catch {
      cleanup();
    }
  });

  function cleanup() {
    if (closed) return;
    closed = true;
    try {
      unsubscribe();
    } catch {
      // ignore
    }
  }

  req.on('close', cleanup);
  req.on('aborted', cleanup);
  res.on('error', cleanup);
});

app.get('/api/camera/liveview/stats', (_req, res) => {
  return res.json(dslrAdapter.getLiveViewStats());
});

app.post('/api/camera/liveview/stop', async (_req, res) => {
  try {
    await dslrAdapter.stopLiveView({ force: true });
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// Hybrid DSLR capture endpoint
app.post('/api/camera/capture', async (_req, res) => {
  touchKioskActivity();
  try {
    try {
      await ensureCameraSettingsForSession('session_capture');
    } catch {
      // never block shutter on exposure apply
    }
    const result = await dslrAdapter.capturePhoto();
    return res.json(result);
  } catch (err) {
    telemetry.record({
      category: 'camera',
      severity: 'error',
      code: 'dslr_capture_failed',
      message: `ถ่ายภาพจากกล้อง DSLR ไม่สำเร็จ: ${err.message}`,
      orderId: activeOrderId,
    });
    return res.status(502).json({ error: err.message });
  }
});

// Silent Windows print endpoint
app.post('/api/print', async (req, res) => {
  touchKioskActivity();
  const printerCfg = latestBootstrap?.config?.printer || {};
  if (printerCfg.enabled === false) {
    return res.json({ status: 'skipped', reason: 'printer_disabled' });
  }
  try {
    const result = await printer.printComposite({
      dataUrl: req.body?.dataUrl,
      copies: req.body?.copies || 1,
      printerName: req.body?.printerName || printerCfg.printerName || '',
      paperProfile: req.body?.paperProfile || printerCfg.paperProfile || '4x6',
    });
    if (result.status === 'printed') {
      telemetry.record({
        category: 'printer',
        severity: 'info',
        code: 'print_ok',
        message: `พิมพ์สำเร็จ ${result.copies} แผ่น (คงเหลือ ${result.paper?.remaining ?? '?'}/${result.paper?.rollCapacity ?? '?'})`,
        orderId: req.body?.orderId || activeOrderId || null,
        metadata: { copies: result.copies, paperRemaining: result.paper?.remaining },
      });
      if (result.paper?.isEmpty) {
        telemetry.record({
          category: 'printer',
          severity: 'warn',
          code: 'paper_out',
          message: `ตัวนับกระดาษในม้วนหมดแล้ว (0/${result.paper.rollCapacity} แผ่น)`,
          metadata: result.paper,
        });
      } else if (result.paper?.isLow) {
        telemetry.record({
          category: 'printer',
          severity: 'warn',
          code: 'paper_low',
          message: `กระดาษใกล้หมด เหลือประมาณ ${result.paper.remaining}/${result.paper.rollCapacity} แผ่น`,
          metadata: result.paper,
        });
      }
    }
    return res.json(result);
  } catch (err) {
    console.error('Silent print failed:', err.message);
    telemetry.record({
      category: 'printer',
      severity: 'error',
      code: 'print_failed',
      message: `สั่งพิมพ์รูปไม่สำเร็จ: ${err.message}`,
      orderId: req.body?.orderId || activeOrderId || null,
    });
    return res.status(500).json({ status: 'failed', error: err.message });
  }
});

// Upload final composite/GIF/photos to Central Server (with local disk retry fallback)
app.post('/api/sessions', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  touchKioskActivity();
  const apiPath = centralClient.boothPath('/sessions');
  if (req.body?.orderId && activeOrderId === req.body.orderId) {
    activeOrderId = null;
    activeOrderStartedAt = 0;
  }
  try {
    const data = await centralClient.request(apiPath, {
      method: 'POST',
      body: req.body,
      timeoutMs: 30_000,
    });
    return res.status(201).json(data);
  } catch (err) {
    if (!err.status || err.status >= 500) {
      const queueId = centralClient.enqueue({ apiPath, method: 'POST', body: req.body, timeoutMs: 30_000 });
      return res.status(202).json({
        queued: true,
        queueId,
        error: 'upload_queued_for_retry',
      });
    }
    return res.status(err.status).json({ error: err.message });
  }
});

app.post('/api/sessions/:sessionId/email', async (req, res) => {
  if (!centralClient) return res.status(503).json({ error: 'booth_not_configured' });
  try {
    const data = await centralClient.request(
      centralClient.boothPath(`/sessions/${encodeURIComponent(req.params.sessionId)}/email`),
      { method: 'POST', body: req.body, timeoutMs: 12_000 },
    );
    return res.json(data);
  } catch (err) {
    return res.status(err.status || 502).json({ error: err.message });
  }
});

// Opt-in security snapshot proxy (non-blocking, server enforces booth config opt-in)
app.post('/api/security-snapshot', express.json({ limit: '2mb' }), async (req, res) => {
  if (!centralClient) return res.status(200).json({ ok: false, skipped: true });
  const img = req.body?.imageDataUrl || req.body?.dataUrl;
  if (typeof img !== 'string' || !img.startsWith('data:image/')) {
    return res.status(400).json({ ok: false, error: 'missing_image_data_url' });
  }
  try {
    const data = await centralClient.request(centralClient.boothPath('/security-snapshots'), {
      method: 'POST',
      body: req.body,
      timeoutMs: 8_000,
    });
    return res.status(data?.skipped ? 200 : 201).json(data);
  } catch (err) {
    return res.status(200).json({ ok: false, skipped: true, error: err.message });
  }
});

// Serve built React Kiosk SPA (supports both / and /setup)
if (fs.existsSync(kioskDistDir)) {
  app.use(express.static(kioskDistDir, { index: false }));
  app.get(['/', '/setup'], (_req, res) => res.sendFile(path.join(kioskDistDir, 'index.html')));
} else {
  app.get(['/', '/setup'], (_req, res) =>
    res
      .status(503)
      .type('html')
      .send('<h1>Kiosk UI not built</h1><p>Run <code>npm run build:kiosk</code> first.</p>'),
  );
}

let stopped = false;

async function syncHeartbeat() {
  const cameraMode = latestBootstrap?.config?.studio?.cameraMode || 'webrtc';
  const dslrStatus = cameraMode === 'webrtc' ? { ready: true } : await dslrAdapter.checkReady();
  const printerHealth = await printer.inspectPrinterStatus(
    latestBootstrap?.config?.printer?.printerName || '',
  );
  latestPrinterHealth = printerHealth;

  // Detect printer hardware state transitions (healthy <-> faulted)
  if (printerHealth.code !== lastReportedPrinterCode) {
    if (printerHealth.code !== 'ok') {
      telemetry.record({
        category: 'printer',
        severity: printerHealth.severity || 'error',
        code: printerHealth.code,
        message: printerHealth.message,
        metadata: {
          printerName: printerHealth.printerName,
          spoolerJobs: printerHealth.spoolerJobs,
          paper: printerHealth.paper,
        },
      });
    } else if (lastReportedPrinterCode !== 'ok') {
      telemetry.record({
        category: 'printer',
        severity: 'info',
        code: 'printer_recovered',
        message: `เครื่องพิมพ์ (${printerHealth.printerName}) กลับมาพร้อมใช้งานแล้ว`,
        metadata: { previousCode: lastReportedPrinterCode },
      });
    }
    lastReportedPrinterCode = printerHealth.code;
  }

  // Detect DSLR camera transitions
  if (cameraMode === 'dslr' && dslrStatus.ready !== lastDslrReady) {
    telemetry.record({
      category: 'camera',
      severity: dslrStatus.ready ? 'info' : 'critical',
      code: dslrStatus.ready ? 'camera_recovered' : 'camera_lost',
      message: dslrStatus.ready ? 'กล้อง DSLR กลับมาเชื่อมต่อแล้ว' : 'ไม่สามารถติดต่อกล้อง DSLR ได้',
    });
    lastDslrReady = dslrStatus.ready;
  }

  if (!centralClient) {
    centralReachable = false;
    return;
  }
  try {
    let diskFreeMb = null;
    try {
      const statfs = fs.statfsSync(dataDir);
      diskFreeMb = Math.round((Number(statfs.bavail) * Number(statfs.bsize)) / (1024 * 1024));
    } catch {
      diskFreeMb = null;
    }

    clearStaleActiveOrder();
    const hbNow = Date.now();
    const isKioskIdleBeforeHb = computeKioskIdle(hbNow);
    const staleIdleMs = getOtaStaleIdleMs();
    const abandonedSessionMs = getOtaAbandonedSessionMs();
    const preHbEligibility = evaluateOtaEligibility({
      pendingUpdate,
      emergencyUpdate,
      autoOtaUpdate: runtimeEnv.AUTO_OTA_UPDATE !== 'false',
      platform: process.platform,
      kioskIdle: isKioskIdleBeforeHb,
      kioskScreen,
      activeOrderId,
      lastKioskActivityAt,
      now: hbNow,
      staleIdleMs,
      abandonedSessionMs,
    });
    const hb = await centralClient.request(centralClient.boothPath('/heartbeat'), {
      method: 'POST',
      body: {
        cameraReady: cameraMode === 'webrtc' ? true : dslrStatus.ready,
        printerReady: printer.isConfigured() && printerHealth.ok,
        activeOrderId,
        kioskIdle: isKioskIdleBeforeHb,
        kioskScreen,
        lastKioskActivityAt: new Date(lastKioskActivityAt).toISOString(),
        otaWaitReason: preHbEligibility.otaWaitReason,
        otaStaleIdleMs: staleIdleMs,
        autoOtaUpdate: runtimeEnv.AUTO_OTA_UPDATE !== 'false',
        platform: process.platform,
        bridgeVersion: buildInfo.commit ? `${buildInfo.version}+${buildInfo.commit}` : buildInfo.version,
        hardwareHealth: {
          printerCode: printerHealth.code,
          printerMessage: printerHealth.message,
          spoolerJobs: printerHealth.spoolerJobs || 0,
          paperRemaining: printerHealth.paper?.remaining ?? null,
          paperCapacity: printerHealth.paper?.rollCapacity ?? null,
          queuedUploads: centralClient.queuedCount(),
          uploadDeadLetter: centralClient.deadLetterCount?.() || 0,
          uploadAuthHold: Boolean(centralClient.queueStats?.().authHold),
          diskFreeMb,
          dslrProvider: dslrStatus.dslrProvider || dslrAdapter.getProvider?.() || null,
          dslrReady: Boolean(dslrStatus.ready),
        },
        ...(latestHardwareReport ? { hardwareInventory: latestHardwareReport } : {}),
        ...(cfTunnel ? { cloudflareTunnel: cfTunnel.getPublicStatus() } : {}),
      },
      timeoutMs: 8000,
    });
    pendingUpdate = Boolean(hb?.pendingUpdate);
    targetReleaseId = hb?.targetReleaseId || null;
    emergencyUpdate = Boolean(hb?.emergencyUpdate);
    if (hb?.maintenance && typeof hb.maintenance === 'object') {
      centralMaintenance = {
        paused: Boolean(hb.maintenance.paused),
        pausePaymentsOnly: hb.maintenance.pausePaymentsOnly !== false,
        message: typeof hb.maintenance.message === 'string' ? hb.maintenance.message : '',
        scope: typeof hb.maintenance.scope === 'string' ? hb.maintenance.scope : 'none',
      };
    }
    centralReachable = true;
    await telemetry.flush();
    await centralClient.flushQueue();

    // Execute strictly whitelisted Admin-confirmed remote remediation command (works even when SSH is down!)
    if (hb?.pendingRemoteCommand?.id && hb?.pendingRemoteCommand?.command) {
      const pendingCmd = hb.pendingRemoteCommand;
      void remoteCommandRunner
        .execute({ id: pendingCmd.id, command: pendingCmd.command })
        .then((outcome) => {
          if (outcome && !outcome.skipped && pendingCmd.command === 'close_camera_conflicts') {
            void runHardwareScan({ reason: 'post_conflict_cleanup', logAlways: true }).catch(() => {});
          }
        })
        .catch((err) => {
          console.warn(`[remote-cmd] Execution error (${pendingCmd.command}): ${err.message}`);
        });
    }

    // Auto-apply OTA cleanly when pushed from central (or immediate/emergency override)
    if (!pendingUpdate) {
      lastReportedOtaBlock = '';
      lastEmergencyResetKey = '';
    } else {
      if (!emergencyUpdate) {
        lastEmergencyResetKey = '';
      }
      clearStaleActiveOrder();
      // Never let a ghost/already-completed order block OTA
      if (activeOrderId) {
        await reconcileOrClearActiveOrder({
          cancelIfPending: kioskScreen === 'welcome',
          forceClear: false,
        }).catch(() => {});
      }
      const otaNow = Date.now();
      const isKioskIdle = computeKioskIdle(otaNow);
      const eligibility = evaluateOtaEligibility({
        pendingUpdate,
        emergencyUpdate,
        autoOtaUpdate: runtimeEnv.AUTO_OTA_UPDATE !== 'false',
        platform: process.platform,
        kioskIdle: isKioskIdle,
        kioskScreen,
        activeOrderId,
        lastKioskActivityAt,
        now: otaNow,
        staleIdleMs,
        abandonedSessionMs,
      });

      let blockReason = eligibility.eligible ? '' : eligibility.blockReason;

      if (eligibility.eligible) {
        if (eligibility.staleIdleOverride) {
          const inactiveMins = Math.round(eligibility.inactiveMs / 60_000);
          telemetry.record({
            category: 'system',
            severity: 'warn',
            code: 'ota_stale_idle_override',
            message: eligibility.abandonedSessionOverride
              ? `ไม่มีการใช้งานหน้าตู้ครบ ${inactiveMins} นาที (ค้างเซสชัน Order ${String(activeOrderId).slice(0, 8)}) — ปลดล็อกและเริ่มอัปเดต OTA อัตโนมัติ`
              : `หน้าตู้ค้างที่ "${kioskScreen}" โดยไม่มีการใช้งานครบ ${inactiveMins} นาที — เริ่มอัปเดต OTA อัตโนมัติ`,
            metadata: {
              kioskScreen,
              inactiveMs: eligibility.inactiveMs,
              abandonedOrderId: eligibility.abandonedSessionOverride ? activeOrderId : null,
              targetReleaseId,
            },
          });
        }

        // Clear any stuck/abandoned local order lock before spawning PowerShell so
        // windows-bootstrap.ps1's readiness safety check does not abort an approved OTA.
        if ((emergencyUpdate || eligibility.abandonedSessionOverride) && activeOrderId) {
          activeOrderId = null;
          activeOrderStartedAt = 0;
        }

        const { bypassBackoff, nextEmergencyResetKey } = resolveEmergencyBackoffReset({
          pendingUpdate,
          emergencyUpdate,
          targetReleaseId,
          lastEmergencyResetKey,
        });
        lastEmergencyResetKey = nextEmergencyResetKey;

        const otaResult = spawnWindowsOtaUpdater({ manual: bypassBackoff });
        if (otaResult.ok) {
          lastReportedOtaBlock = '';
          telemetry.record({
            category: 'ota',
            severity: 'info',
            code: 'auto_ota_triggered',
            message: `เริ่มอัปเดต OTA${emergencyUpdate ? ' (บังคับทันที)' : eligibility.staleIdleOverride ? ' (ว่างเกินกำหนด)' : ''} อัตโนมัติ (target ${targetReleaseId || 'latest'})`,
          });
          console.log(
            JSON.stringify({
              event: 'auto_ota_triggered',
              targetReleaseId,
              emergencyUpdate,
              staleIdleOverride: eligibility.staleIdleOverride,
            }),
          );
          // Immediately notify Central (10%) so Admin UI shows live progress before PowerShell cold-starts
          void centralClient
            .request(centralClient.boothPath('/releases/status'), {
              method: 'POST',
              body: {
                status: 'downloading',
                progress: 10,
                message: 'ตู้รับคำสั่งแล้ว · กำลังเปิดระบบอัปเดต (PowerShell)...',
                releaseId: targetReleaseId || undefined,
              },
              timeoutMs: 6000,
            })
            .catch(() => {});
        } else if (otaResult.error === 'ota_retry_backoff') {
          blockReason = `รอ Retry อัตโนมัติหลังรอบก่อนขัดข้อง${otaResult.lastError ? `: ${otaResult.lastError.slice(0, 140)}` : ''}`;
        } else if (otaResult.error && otaResult.error !== 'ota_already_in_progress') {
          blockReason = `ไม่สามารถเริ่มตัวอัปเดตได้ (${otaResult.error})`;
        }
      }

      if (blockReason && blockReason !== lastReportedOtaBlock) {
        lastReportedOtaBlock = blockReason;
        void centralClient
          .request(centralClient.boothPath('/releases/status'), {
            method: 'POST',
            body: {
              status: 'queued',
              progress: 5,
              message: blockReason,
              releaseId: targetReleaseId || undefined,
            },
            timeoutMs: 6000,
          })
          .catch(() => {});
      }
    }
  } catch (err) {
    centralReachable = false;
    console.error('Bridge heartbeat failed:', err.message);
  }
}

const heartbeatTimer = setInterval(() => {
  if (!stopped) syncHeartbeat();
}, 8_000);
heartbeatTimer.unref();

// Periodic OTA manifest check every 30 minutes
const otaCheckTimer = setInterval(
  () => {
    if (!stopped && centralClient) checkOtaManifest();
  },
  30 * 60 * 1000,
);
otaCheckTimer.unref();

// Periodic hardware inventory & camera-conflict scan every 15 minutes (only while idle)
const hardwareScanTimer = setInterval(
  () => {
    clearStaleActiveOrder();
    if (!stopped && !activeOrderId) {
      void runHardwareScan({ reason: 'periodic', logAlways: false }).catch(() => {});
    }
  },
  15 * 60 * 1000,
);
hardwareScanTimer.unref();

const server = app.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr === 'object') {
    listenPort = addr.port;
  }
  console.log(
    JSON.stringify({
      event: 'bridge_started',
      configured: isConfiguredEnv(runtimeEnv),
      boothId: runtimeEnv.BOOTH_ID || null,
      url: `http://127.0.0.1:${listenPort}`,
    }),
  );
  reloadCfTunnel(runtimeEnv, listenPort);
  syncHeartbeat();
  // Run initial full hardware scan (logs real cameras, printers, and conflicting apps on every start/update)
  setTimeout(() => {
    if (!stopped) {
      void runHardwareScan({ reason: 'startup', logAlways: true })
        .then(() => {
          if (!stopped) syncHeartbeat();
        })
        .catch(() => {});
    }
  }, 2500).unref();
  // Re-apply Local Setup exposure (DSLR_*) with retries — digiCam/daemon may still be warming.
  cameraSettingsApply.scheduleStartupRetries({
    getAdapter: () => dslrAdapter,
    getEnv: () => runtimeEnv,
    onResult: (outcome) => {
      if (stopped) return;
      emitCameraSettingsApplyTelemetry(outcome);
    },
  });
  setTimeout(() => {
    if (!stopped && centralClient) checkOtaManifest();
  }, 5000).unref();
});

const liveViewWs = attachLiveViewWebSocket(server, {
  getDslrAdapter: () => dslrAdapter,
  beforeSubscribe: () => ensureCameraSettingsForSession('session_liveview_ws'),
});

function shutdown(signal) {
  if (stopped) return;
  stopped = true;
  cameraSettingsApply.stop();
  clearInterval(heartbeatTimer);
  clearInterval(otaCheckTimer);
  clearInterval(hardwareScanTimer);
  liveViewWs.closeAll();
  if (cfTunnel && typeof cfTunnel.stop === 'function') {
    cfTunnel.stop();
  }
  if (dslrAdapter && typeof dslrAdapter.destroy === 'function') {
    dslrAdapter.destroy();
  }
  otaRunner.stop();
  telemetry.stop();
  activeOrderId = null;
  console.log(JSON.stringify({ event: 'bridge_shutdown', signal }));
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
