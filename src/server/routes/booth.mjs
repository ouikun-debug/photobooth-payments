import crypto from 'node:crypto';
import express from 'express';
import QRCode from 'qrcode';
import { mergeBoothConfig, sanitizeSshPublicKeys } from '../defaults.mjs';
import {
  beamChargeMatchesOrder,
  createBeamClient,
  extractBeamQrPayload,
  resolvePaymentProviderConfig,
} from '../beam.mjs';
import {
  getGlobalBoothConfig,
  getStoredPaymentProviderConfig,
  nowIso,
  resolveBoothMaintenance,
} from '../db.mjs';
import { calculateOrderPricing, validateTicketUsability, validateVoucherUsability } from '../pricing.mjs';
import { sha256 } from '../auth.mjs';
import { writeBoothStatus } from '../booth-status.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_CF_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SAFE_SSH_USER_RE = /^[a-zA-Z0-9._ -]{1,64}$/;
const VALID_CF_MODES = new Set(['service', 'named', 'quick', 'stopped', 'not_installed']);
const VALID_CF_PROTOS = new Set(['ssh', 'rdp', 'tcp']);
const VALID_STANDALONE_SSH_MODES = new Set(['named', 'quick', 'stopped']);

function sanitizeCfSshUser(val) {
  if (typeof val !== 'string') return null;
  const cleaned = val.replace(/^.*\\/, '').trim().slice(0, 64);
  if (!cleaned) return null;
  const upper = cleaned.toUpperCase();
  if (
    upper === 'SYSTEM' ||
    upper === 'LOCAL SERVICE' ||
    upper === 'NETWORK SERVICE' ||
    cleaned.endsWith('$')
  ) {
    return null;
  }
  return SAFE_SSH_USER_RE.test(cleaned) ? cleaned : null;
}

function sanitizeCfHttpsUrl(val) {
  const s = typeof val === 'string' ? val.trim().slice(0, 220) : '';
  if (!s) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return null;
    if (!SAFE_CF_HOSTNAME_RE.test(u.hostname)) return null;
    return u.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function sanitizeCfHostnameToUrl(val) {
  const s = typeof val === 'string' ? val.trim().slice(0, 180) : '';
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return sanitizeCfHttpsUrl(s);
  const clean = s.replace(/\/.*$/, '').toLowerCase();
  return SAFE_CF_HOSTNAME_RE.test(clean) ? `https://${clean}` : null;
}

function parseJsonSafe(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

function isFrameAllowedForBooth(frameRow, boothId) {
  if (!frameRow.booth_ids_json) return true;
  const ids = parseJsonSafe(frameRow.booth_ids_json, null);
  return !Array.isArray(ids) || ids.length === 0 || ids.includes(boothId);
}

function isResourceAllowedForBoothOwner(resourceOwnerId, boothOwnerId, includeCentral = true) {
  if (resourceOwnerId === null || resourceOwnerId === undefined) {
    return includeCentral || !boothOwnerId;
  }
  return Boolean(boothOwnerId && resourceOwnerId === boothOwnerId);
}

export function resolveDownloadBaseUrl(effectiveConfig, fallbackPublicBaseUrl) {
  const raw = String(effectiveConfig?.download?.customBaseUrl || '').trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // fall back to default publicBaseUrl
    }
  }
  return String(fallbackPublicBaseUrl || '').replace(/\/+$/, '');
}

export function createBoothRouter({
  db,
  stripe,
  boothAuth,
  mediaStore,
  mailer,
  orderLimiter,
  alertEngine = null,
  publicBaseUrl,
  defaultPromptPayEmail = 'kiosk@photobooth.local',
  supportSshPublicKeys = '',
  beamEnv = {},
}) {
  const router = express.Router({ mergeParams: true });
  const envSupportSshKeys = sanitizeSshPublicKeys(supportSshPublicKeys);

  function getPaymentConfig() {
    return resolvePaymentProviderConfig(getStoredPaymentProviderConfig(db), beamEnv);
  }

  function getBeamClientOrNull() {
    const cfg = getPaymentConfig();
    if (!cfg.beamReady) return null;
    return createBeamClient({
      merchantId: cfg.beamMerchantId,
      apiKey: cfg.beamApiKey,
      apiBaseUrl: cfg.beamApiBaseUrl,
      fetchImpl: typeof beamEnv.fetchImpl === 'function' ? beamEnv.fetchImpl : globalThis.fetch,
    });
  }

  function resolveSupportSshPublicKeysForBooth(boothRow) {
    const globalCfg = getGlobalBoothConfig(db);
    const boothOverride = parseJsonSafe(boothRow?.config_json, {});
    return sanitizeSshPublicKeys([
      ...envSupportSshKeys,
      globalCfg?.remoteSupport?.sshPublicKeys,
      boothOverride?.remoteSupport?.sshPublicKeys,
    ]);
  }

  // --- Independent 24/7 Remote SSH Tunnel Watchdog Report ---
  // Mounted BEFORE requireBooth so it authenticates via BOOTH_ID + BOOTH_TOKEN WITHOUT
  // updating booths.last_seen_at or clearing booth_offline incidents when Bridge is down.
  const updateRemoteAccessStatus = (boothId, report) => {
    const row = db.prepare(`SELECT status_json FROM booths WHERE id = ?`).get(boothId);
    const currentStatus = parseJsonSafe(row?.status_json || '{}', {}) || {};
    const prevCf =
      currentStatus.cloudflareTunnel && typeof currentStatus.cloudflareTunnel === 'object'
        ? currentStatus.cloudflareTunnel
        : {};

    const nextCf = {
      installed: true,
      running: Boolean(prevCf.running),
      mode: VALID_CF_MODES.has(String(prevCf.mode || '')) ? String(prevCf.mode) : report.mode,
      publicUrl: sanitizeCfHttpsUrl(prevCf.publicUrl),
      remoteUrl: report.remoteUrl,
      remoteProtocol: 'ssh',
      remoteStandalone: true,
      remoteMode: report.mode,
      remoteRunning: report.running,
      remoteSshdStatus: report.sshdStatus,
      remoteSshdMode: report.sshdMode || prevCf.remoteSshdMode || null,
      remoteSshUser: report.sshUser || sanitizeCfSshUser(prevCf.remoteSshUser),
      remoteUpdatedAt: report.updatedAt,
      serviceStatus: typeof prevCf.serviceStatus === 'string' ? prevCf.serviceStatus : null,
      error: report.error ?? null,
      sshdError: report.error ?? (report.sshdStatus === 'Running' ? null : (prevCf.sshdError ?? null)),
      tunnelError: typeof prevCf.tunnelError === 'string' ? prevCf.tunnelError : null,
      ...(report.lastSshdHeal ? { lastSshdHeal: report.lastSshdHeal } : {}),
      updatedAt: typeof prevCf.updatedAt === 'string' ? prevCf.updatedAt : report.updatedAt,
    };

    const nextStatus = writeBoothStatus(db, boothId, { cloudflareTunnel: nextCf }, 'remote-access', {
      nowIso,
    });
    return nextStatus.cloudflareTunnel;
  };

  router.post('/remote-access', boothAuth.requireBoothNoTouch || boothAuth.requireBooth, (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const mode = VALID_STANDALONE_SSH_MODES.has(String(body.mode || ''))
      ? String(body.mode)
      : body.running
        ? 'quick'
        : 'stopped';
    const remoteUrl = sanitizeCfHttpsUrl(body.remoteUrl) || sanitizeCfHostnameToUrl(body.hostname);
    const running = Boolean(body.running && mode !== 'stopped');
    const sshdStatus =
      typeof body.sshdStatus === 'string' && body.sshdStatus.trim()
        ? body.sshdStatus.trim().slice(0, 32)
        : null;
    const sshdMode =
      typeof body.sshdMode === 'string' && body.sshdMode.trim() ? body.sshdMode.trim().slice(0, 32) : null;
    const sshUser = sanitizeCfSshUser(body.sshUser ?? body.remoteSshUser ?? body.windowsUsername);
    const error =
      typeof body.error === 'string' && body.error.trim() ? body.error.trim().slice(0, 360) : null;
    const updatedAt =
      typeof body.updatedAt === 'string' && body.updatedAt.trim()
        ? body.updatedAt.trim().slice(0, 40)
        : nowIso();
    const lastSshdHeal =
      body.lastSshdHeal && typeof body.lastSshdHeal === 'object'
        ? {
            ok: Boolean(body.lastSshdHeal.ok),
            sshdMode:
              typeof body.lastSshdHeal.sshdMode === 'string'
                ? body.lastSshdHeal.sshdMode.slice(0, 32)
                : sshdMode,
            diagnosticError:
              typeof body.lastSshdHeal.diagnosticError === 'string'
                ? body.lastSshdHeal.diagnosticError.slice(0, 360)
                : error,
            scmEventIds: Array.isArray(body.lastSshdHeal.scmEventIds)
              ? body.lastSshdHeal.scmEventIds.slice(0, 8).map((n) => Number(n) || 0)
              : [],
            updatedAt,
          }
        : null;

    const merged = updateRemoteAccessStatus(req.booth.id, {
      mode,
      remoteUrl,
      running,
      sshdStatus,
      sshdMode,
      sshUser,
      error,
      updatedAt,
      ...(lastSshdHeal ? { lastSshdHeal } : {}),
    });

    // When Booth Bridge heartbeats are stale, PhotoBooth-RemoteSSH may consume repair/restart commands
    // (Bridge-down recovery). Never hand close_camera_conflicts to the watchdog.
    const WATCHDOG_REMOTE_COMMANDS = new Set(['repair_ssh', 'restart_kiosk']);
    const BRIDGE_STALE_MS = 90_000;
    const lastSeenMs = Date.parse(req.booth.last_seen_at || '');
    const bridgeStale = !Number.isFinite(lastSeenMs) || Date.now() - lastSeenMs >= BRIDGE_STALE_MS;
    let pendingRemoteCommand = null;
    if (bridgeStale) {
      const staleCmdCutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
      db.prepare(
        `UPDATE booth_remote_commands
         SET status = 'failed', result_ok = 0, summary = 'หมดเวลารอตู้ดำเนินการ (เกิน 15 นาที)', completed_at = ?
         WHERE booth_id = ? AND status IN ('queued', 'running') AND created_at < ?`,
      ).run(nowIso(), req.booth.id, staleCmdCutoff);
      const queuedCmd = db
        .prepare(
          `SELECT id, command, created_at FROM booth_remote_commands
           WHERE booth_id = ? AND status = 'queued'
           ORDER BY created_at ASC LIMIT 1`,
        )
        .get(req.booth.id);
      if (queuedCmd && WATCHDOG_REMOTE_COMMANDS.has(queuedCmd.command)) {
        pendingRemoteCommand = {
          id: queuedCmd.id,
          command: queuedCmd.command,
          createdAt: queuedCmd.created_at,
          via: 'remote_ssh_watchdog',
        };
      }
    }

    return res.json({
      ok: true,
      serverTime: nowIso(),
      cloudflareTunnel: merged,
      supportSshPublicKeys: resolveSupportSshPublicKeysForBooth(req.booth),
      bridgeStale,
      pendingRemoteCommand,
    });
  });

  // Result reporting must NOT touch last_seen_at (Bridge heartbeats own liveness; RemoteSSH uses NoTouch)
  router.post(
    '/remote-commands/:commandId/result',
    boothAuth.requireBoothNoTouch || boothAuth.requireBooth,
    (req, res) => {
      const commandId = String(req.params.commandId || '').trim();
      const existing = db
        .prepare(`SELECT * FROM booth_remote_commands WHERE id = ? AND booth_id = ?`)
        .get(commandId, req.booth.id);
      if (!existing) {
        return res.status(404).json({ error: 'remote_command_not_found' });
      }

      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const status = String(body.status || '').trim();
      if (!['running', 'succeeded', 'failed'].includes(status)) {
        return res.status(400).json({ error: 'invalid_remote_command_status' });
      }

      const now = nowIso();
      const summary = typeof body.summary === 'string' ? body.summary.trim().slice(0, 500) : '';
      const detailsObj = body.details && typeof body.details === 'object' ? body.details : {};
      const detailsJson = JSON.stringify(detailsObj).slice(0, 8192);

      if (status === 'running') {
        const upd = db
          .prepare(
            `UPDATE booth_remote_commands
             SET status = 'running', started_at = COALESCE(started_at, ?), summary = CASE WHEN ? != '' THEN ? ELSE summary END
             WHERE id = ? AND booth_id = ? AND status = 'queued'`,
          )
          .run(now, summary, summary, commandId, req.booth.id);
        if (upd.changes === 0 && existing.status !== 'running') {
          return res.status(409).json({ error: 'remote_command_already_completed', status: existing.status });
        }
        return res.json({ ok: true, id: commandId, status: 'running' });
      }

      const resultOk = status === 'succeeded' ? (body.ok === false ? 0 : 1) : 0;
      const finalStatus = resultOk ? 'succeeded' : 'failed';

      const updateTx = db.transaction(() => {
        const upd = db
          .prepare(
            `UPDATE booth_remote_commands
             SET status = ?, result_ok = ?, summary = ?, details_json = ?,
                 started_at = COALESCE(started_at, ?), completed_at = ?
             WHERE id = ? AND booth_id = ? AND status IN ('queued', 'running')`,
          )
          .run(finalStatus, resultOk, summary, detailsJson, now, now, commandId, req.booth.id);
        if (upd.changes === 0) return false;

        const eventCode = finalStatus === 'succeeded' ? 'remote_command_succeeded' : 'remote_command_failed';
        const eventSeverity = finalStatus === 'succeeded' ? 'info' : 'error';
        const eventMsg = `คำสั่งระยะไกล ${existing.command} ${finalStatus === 'succeeded' ? 'สำเร็จ' : 'ล้มเหลว'}${summary ? `: ${summary}` : ''}`;

        if (alertEngine) {
          alertEngine.recordBoothEvent({
            boothId: req.booth.id,
            ownerId: req.booth.owner_id || null,
            boothName: req.booth.name,
            category: 'system',
            severity: eventSeverity,
            code: eventCode,
            message: eventMsg,
            metadata: { commandId, command: existing.command, ok: Boolean(resultOk), details: detailsObj },
          });
        } else {
          db.prepare(
            `INSERT INTO booth_events
              (id, booth_id, owner_id, category, severity, code, message, order_id, metadata_json, occurred_at, received_at)
             VALUES (?, ?, ?, 'system', ?, ?, ?, NULL, ?, ?, ?)`,
          ).run(
            crypto.randomUUID(),
            req.booth.id,
            req.booth.owner_id || null,
            eventSeverity,
            eventCode,
            eventMsg,
            JSON.stringify({
              commandId,
              command: existing.command,
              ok: Boolean(resultOk),
              details: detailsObj,
            }),
            now,
            now,
          );
        }
        return true;
      });

      const updated = updateTx();
      if (!updated) {
        return res.status(409).json({ error: 'remote_command_already_completed', status: existing.status });
      }

      return res.json({
        ok: true,
        id: commandId,
        command: existing.command,
        status: finalStatus,
        resultOk: Boolean(resultOk),
      });
    },
  );

  router.use(boothAuth.requireBooth);

  // --- Heartbeat ---
  router.post('/heartbeat', (req, res) => {
    const status = req.body && typeof req.body === 'object' ? req.body : {};
    const hardwareHealth =
      status.hardwareHealth && typeof status.hardwareHealth === 'object'
        ? {
            printerCode: String(status.hardwareHealth.printerCode || 'ok').slice(0, 64),
            printerMessage: String(status.hardwareHealth.printerMessage || '').slice(0, 240),
            spoolerJobs: Number(status.hardwareHealth.spoolerJobs || 0) || 0,
            paperRemaining:
              status.hardwareHealth.paperRemaining !== undefined &&
              status.hardwareHealth.paperRemaining !== null
                ? Number(status.hardwareHealth.paperRemaining)
                : null,
            paperCapacity:
              status.hardwareHealth.paperCapacity !== undefined &&
              status.hardwareHealth.paperCapacity !== null
                ? Number(status.hardwareHealth.paperCapacity)
                : null,
            queuedUploads: Number(status.hardwareHealth.queuedUploads || 0) || 0,
            diskFreeMb:
              status.hardwareHealth.diskFreeMb !== undefined && status.hardwareHealth.diskFreeMb !== null
                ? Number(status.hardwareHealth.diskFreeMb)
                : null,
            dslrProvider: status.hardwareHealth.dslrProvider
              ? String(status.hardwareHealth.dslrProvider).slice(0, 32)
              : null,
            dslrReady:
              status.hardwareHealth.dslrReady === undefined
                ? undefined
                : Boolean(status.hardwareHealth.dslrReady),
          }
        : undefined;

    const rawInv =
      status.hardwareInventory && typeof status.hardwareInventory === 'object'
        ? status.hardwareInventory
        : null;
    const hardwareInventory = rawInv
      ? {
          scannedAt: String(rawInv.scannedAt || nowIso()).slice(0, 40),
          platform: String(rawInv.platform || '').slice(0, 24),
          bridgeVersion: String(rawInv.bridgeVersion || '').slice(0, 48),
          cameraMode: String(rawInv.cameraMode || 'webrtc').slice(0, 24),
          severity: String(rawInv.severity || 'info').slice(0, 16),
          summaryLine: String(rawInv.summaryLine || '').slice(0, 320),
          cameras: {
            webcamCount: Math.max(0, Number(rawInv.cameras?.webcamCount || 0) || 0),
            imagingCount: Math.max(0, Number(rawInv.cameras?.imagingCount || 0) || 0),
            browserCameraCount: Math.max(0, Number(rawInv.cameras?.browserCameraCount || 0) || 0),
            totalCameraCount: Math.max(0, Number(rawInv.cameras?.totalCameraCount || 0) || 0),
            dslrReady: Boolean(rawInv.cameras?.dslrReady),
            dslrMode: String(rawInv.cameras?.dslrMode || 'none').slice(0, 24),
            dslrProvider: String(rawInv.cameras?.dslrProvider || rawInv.cameras?.dslrMode || 'none').slice(
              0,
              32,
            ),
            webcams: (Array.isArray(rawInv.cameras?.webcams) ? rawInv.cameras.webcams : [])
              .slice(0, 15)
              .map((c) => ({
                name: String(c?.name || '').slice(0, 120),
                status: String(c?.status || 'OK').slice(0, 24),
              })),
            imagingDevices: (Array.isArray(rawInv.cameras?.imagingDevices)
              ? rawInv.cameras.imagingDevices
              : []
            )
              .slice(0, 15)
              .map((c) => ({
                name: String(c?.name || '').slice(0, 120),
                status: String(c?.status || 'OK').slice(0, 24),
              })),
            browserCameras: (Array.isArray(rawInv.cameras?.browserCameras)
              ? rawInv.cameras.browserCameras
              : []
            )
              .slice(0, 15)
              .map((c) => ({
                name: String(c?.name || '').slice(0, 120),
                status: String(c?.status || 'OK').slice(0, 24),
              })),
          },
          printers: {
            totalCount: Math.max(0, Number(rawInv.printers?.totalCount || 0) || 0),
            physicalCount: Math.max(0, Number(rawInv.printers?.physicalCount || 0) || 0),
            configuredPrinterName: String(rawInv.printers?.configuredPrinterName || '').slice(0, 120),
            configuredPrinterFound: Boolean(rawInv.printers?.configuredPrinterFound),
            list: (Array.isArray(rawInv.printers?.list) ? rawInv.printers.list : [])
              .slice(0, 20)
              .map((p) => ({
                name: String(p?.name || '').slice(0, 120),
                isDefault: Boolean(p?.isDefault),
                workOffline: Boolean(p?.workOffline),
                isVirtual: Boolean(p?.isVirtual),
              })),
          },
          conflictProcesses: (Array.isArray(rawInv.conflictProcesses) ? rawInv.conflictProcesses : [])
            .slice(0, 15)
            .map((p) => ({
              processName: String(p?.processName || '').slice(0, 80),
              appLabel: String(p?.appLabel || p?.processName || '').slice(0, 80),
              pid: Number(p?.pid || 0) || null,
              reason: String(p?.reason || '').slice(0, 200),
            })),
          diagnosis: (Array.isArray(rawInv.diagnosis) ? rawInv.diagnosis : []).slice(0, 10).map((d) => ({
            severity: String(d?.severity || 'info').slice(0, 16),
            code: String(d?.code || '').slice(0, 64),
            title: String(d?.title || '').slice(0, 160),
            detail: String(d?.detail || '').slice(0, 300),
            fixHint: String(d?.fixHint || '').slice(0, 320),
          })),
        }
      : undefined;

    const prevStatus = parseJsonSafe(req.booth.status_json || '{}', {}) || {};
    const prevCf =
      prevStatus.cloudflareTunnel && typeof prevStatus.cloudflareTunnel === 'object'
        ? prevStatus.cloudflareTunnel
        : null;
    const prevStandaloneLive = Boolean(
      prevCf &&
      prevCf.remoteStandalone &&
      sanitizeCfHttpsUrl(prevCf.remoteUrl) &&
      prevCf.remoteMode !== 'stopped',
    );

    const rawCf =
      status.cloudflareTunnel && typeof status.cloudflareTunnel === 'object' ? status.cloudflareTunnel : null;
    let cloudflareTunnel = rawCf
      ? {
          installed: Boolean(rawCf.installed),
          running: Boolean(rawCf.running),
          mode: VALID_CF_MODES.has(String(rawCf.mode || '')) ? String(rawCf.mode) : 'not_installed',
          publicUrl: sanitizeCfHttpsUrl(rawCf.publicUrl),
          remoteUrl: sanitizeCfHttpsUrl(rawCf.remoteUrl),
          remoteProtocol: VALID_CF_PROTOS.has(String(rawCf.remoteProtocol || ''))
            ? String(rawCf.remoteProtocol)
            : null,
          remoteSshUser: sanitizeCfSshUser(rawCf.remoteSshUser) || sanitizeCfSshUser(prevCf?.remoteSshUser),
          ...(rawCf.remoteStandalone
            ? {
                remoteStandalone: true,
                remoteMode: VALID_STANDALONE_SSH_MODES.has(String(rawCf.remoteMode || ''))
                  ? String(rawCf.remoteMode)
                  : 'quick',
                remoteRunning: rawCf.remoteRunning !== false,
                remoteSshdStatus:
                  typeof rawCf.remoteSshdStatus === 'string'
                    ? rawCf.remoteSshdStatus.trim().slice(0, 32)
                    : typeof prevCf?.remoteSshdStatus === 'string'
                      ? prevCf.remoteSshdStatus
                      : null,
                remoteSshdMode:
                  typeof rawCf.remoteSshdMode === 'string'
                    ? rawCf.remoteSshdMode.trim().slice(0, 32)
                    : typeof prevCf?.remoteSshdMode === 'string'
                      ? prevCf.remoteSshdMode
                      : null,
                remoteUpdatedAt:
                  typeof rawCf.remoteUpdatedAt === 'string' ? rawCf.remoteUpdatedAt.slice(0, 40) : nowIso(),
              }
            : {}),
          serviceStatus:
            typeof rawCf.serviceStatus === 'string' ? rawCf.serviceStatus.trim().slice(0, 32) : null,
          error:
            typeof rawCf.error === 'string' && rawCf.error.trim()
              ? rawCf.error.trim().slice(0, 360)
              : rawCf.remoteStandalone &&
                  rawCf.remoteSshdStatus !== 'Running' &&
                  typeof prevCf?.error === 'string' &&
                  prevCf.error.trim()
                ? prevCf.error.trim().slice(0, 360)
                : null,
          tunnelError:
            typeof rawCf.tunnelError === 'string' && rawCf.tunnelError.trim()
              ? rawCf.tunnelError.trim().slice(0, 360)
              : typeof prevCf?.tunnelError === 'string'
                ? prevCf.tunnelError
                : null,
          sshdError:
            typeof rawCf.sshdError === 'string' && rawCf.sshdError.trim()
              ? rawCf.sshdError.trim().slice(0, 360)
              : typeof rawCf.error === 'string' && rawCf.error.trim() && rawCf.remoteStandalone
                ? rawCf.error.trim().slice(0, 360)
                : typeof prevCf?.sshdError === 'string'
                  ? prevCf.sshdError
                  : null,
          ...(rawCf.lastSshdHeal && typeof rawCf.lastSshdHeal === 'object'
            ? {
                lastSshdHeal: {
                  ok: Boolean(rawCf.lastSshdHeal.ok),
                  sshdMode:
                    typeof rawCf.lastSshdHeal.sshdMode === 'string'
                      ? rawCf.lastSshdHeal.sshdMode.slice(0, 32)
                      : null,
                  diagnosticError:
                    typeof rawCf.lastSshdHeal.diagnosticError === 'string'
                      ? rawCf.lastSshdHeal.diagnosticError.slice(0, 360)
                      : null,
                  scmEventIds: Array.isArray(rawCf.lastSshdHeal.scmEventIds)
                    ? rawCf.lastSshdHeal.scmEventIds.slice(0, 8).map((n) => Number(n) || 0)
                    : [],
                  updatedAt:
                    typeof rawCf.lastSshdHeal.updatedAt === 'string'
                      ? rawCf.lastSshdHeal.updatedAt.slice(0, 40)
                      : nowIso(),
                },
              }
            : prevCf?.lastSshdHeal
              ? { lastSshdHeal: prevCf.lastSshdHeal }
              : {}),
          updatedAt: typeof rawCf.updatedAt === 'string' ? rawCf.updatedAt.slice(0, 40) : nowIso(),
        }
      : undefined;

    // Never let a Bridge heartbeat without remoteUrl overwrite an active standalone 24/7 SSH tunnel report
    if (prevStandaloneLive) {
      if (!cloudflareTunnel) {
        cloudflareTunnel = {
          installed: true,
          running: Boolean(prevCf.running),
          mode: VALID_CF_MODES.has(String(prevCf.mode || '')) ? String(prevCf.mode) : 'quick',
          publicUrl: sanitizeCfHttpsUrl(prevCf.publicUrl),
          remoteUrl: sanitizeCfHttpsUrl(prevCf.remoteUrl),
          remoteProtocol: 'ssh',
          remoteStandalone: true,
          remoteMode: VALID_STANDALONE_SSH_MODES.has(String(prevCf.remoteMode || ''))
            ? String(prevCf.remoteMode)
            : 'quick',
          remoteRunning: prevCf.remoteRunning !== false,
          remoteSshdStatus: typeof prevCf.remoteSshdStatus === 'string' ? prevCf.remoteSshdStatus : null,
          remoteSshUser: sanitizeCfSshUser(prevCf.remoteSshUser),
          remoteUpdatedAt: typeof prevCf.remoteUpdatedAt === 'string' ? prevCf.remoteUpdatedAt : nowIso(),
          serviceStatus: typeof prevCf.serviceStatus === 'string' ? prevCf.serviceStatus : null,
          error: typeof prevCf.error === 'string' ? prevCf.error : null,
          updatedAt: nowIso(),
        };
      } else if (!cloudflareTunnel.remoteUrl) {
        cloudflareTunnel = {
          ...cloudflareTunnel,
          installed: true,
          remoteUrl: sanitizeCfHttpsUrl(prevCf.remoteUrl),
          remoteProtocol: 'ssh',
          remoteStandalone: true,
          remoteMode: VALID_STANDALONE_SSH_MODES.has(String(prevCf.remoteMode || ''))
            ? String(prevCf.remoteMode)
            : 'quick',
          remoteRunning: prevCf.remoteRunning !== false,
          remoteSshdStatus: typeof prevCf.remoteSshdStatus === 'string' ? prevCf.remoteSshdStatus : null,
          remoteSshUser:
            sanitizeCfSshUser(cloudflareTunnel.remoteSshUser) || sanitizeCfSshUser(prevCf.remoteSshUser),
          remoteUpdatedAt: typeof prevCf.remoteUpdatedAt === 'string' ? prevCf.remoteUpdatedAt : nowIso(),
        };
      }
    }

    boothAuth.touchLastSeen(req.booth.id, {
      cameraReady: Boolean(status.cameraReady),
      printerReady: Boolean(status.printerReady),
      activeOrderId: typeof status.activeOrderId === 'string' ? status.activeOrderId : null,
      bridgeVersion: typeof status.bridgeVersion === 'string' ? status.bridgeVersion.slice(0, 48) : '1.0.0',
      ...(typeof status.kioskIdle === 'boolean' ? { kioskIdle: status.kioskIdle } : {}),
      ...(typeof status.kioskScreen === 'string' ? { kioskScreen: status.kioskScreen.slice(0, 32) } : {}),
      ...(typeof status.lastKioskActivityAt === 'string'
        ? { lastKioskActivityAt: status.lastKioskActivityAt.slice(0, 40) }
        : {}),
      ...(typeof status.otaWaitReason === 'string'
        ? { otaWaitReason: status.otaWaitReason.slice(0, 48) }
        : status.otaWaitReason === null
          ? { otaWaitReason: null }
          : {}),
      ...(typeof status.otaStaleIdleMs === 'number' && Number.isFinite(status.otaStaleIdleMs)
        ? { otaStaleIdleMs: Math.max(10_000, Math.min(3_600_000, Math.floor(status.otaStaleIdleMs))) }
        : {}),
      ...(typeof status.autoOtaUpdate === 'boolean' ? { autoOtaUpdate: status.autoOtaUpdate } : {}),
      ...(typeof status.platform === 'string' ? { platform: status.platform.slice(0, 24) } : {}),
      ...(hardwareHealth ? { hardwareHealth } : {}),
      ...(hardwareInventory ? { hardwareInventory } : {}),
      ...(cloudflareTunnel ? { cloudflareTunnel } : {}),
      updatedAt: nowIso(),
    });

    const otaBlockReason =
      typeof status.otaBlockReason === 'string' ? status.otaBlockReason.trim().slice(0, 280) : '';
    if (req.booth.target_release_id && otaBlockReason && req.booth.ota_status === 'queued') {
      db.prepare(`UPDATE booths SET ota_message = ?, ota_updated_at = ? WHERE id = ?`).run(
        otaBlockReason,
        nowIso(),
        req.booth.id,
      );
    }

    // Auto-resolve any open booth_offline incident when heartbeat arrives
    if (alertEngine) {
      alertEngine.resolveMatchingIncidents(req.booth.id, ['booth_offline'], 'auto_recovery');
    }

    const pendingUpdate = Boolean(req.booth.target_release_id);
    const maintenance = resolveBoothMaintenance(db, req.booth);

    // Expire stale queued/running remote commands (>15m) and surface oldest queued command to Booth Bridge
    const staleCmdCutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    db.prepare(
      `UPDATE booth_remote_commands
       SET status = 'failed', result_ok = 0, summary = 'หมดเวลารอตู้ดำเนินการ (เกิน 15 นาที)', completed_at = ?
       WHERE booth_id = ? AND status IN ('queued', 'running') AND created_at < ?`,
    ).run(nowIso(), req.booth.id, staleCmdCutoff);

    const queuedCmd = db
      .prepare(
        `SELECT id, command, created_at FROM booth_remote_commands
         WHERE booth_id = ? AND status = 'queued'
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(req.booth.id);

    return res.json({
      ok: true,
      serverTime: nowIso(),
      releaseChannel: req.booth.release_channel || 'stable',
      pendingUpdate,
      targetReleaseId: req.booth.target_release_id || null,
      emergencyUpdate: Boolean(req.booth.target_release_emergency),
      maintenance,
      pendingRemoteCommand: queuedCmd
        ? { id: queuedCmd.id, command: queuedCmd.command, createdAt: queuedCmd.created_at }
        : null,
    });
  });

  // --- Telemetry & Field Incident Event Ingestion (Batched) ---
  router.post('/telemetry', (req, res) => {
    if (!alertEngine) return res.status(503).json({ error: 'telemetry_unavailable' });
    const rawEvents = Array.isArray(req.body?.events) ? req.body.events : req.body ? [req.body] : [];
    if (rawEvents.length === 0) {
      return res.status(400).json({ error: 'events_required' });
    }
    const batch = rawEvents.slice(0, 50);
    let accepted = 0;
    let incidentsTouched = 0;
    for (const item of batch) {
      if (!item || typeof item !== 'object') continue;
      const outcome = alertEngine.recordBoothEvent({
        boothId: req.booth.id,
        ownerId: req.booth.owner_id || null,
        boothName: req.booth.name,
        category: item.category,
        severity: item.severity,
        code: item.code,
        message: item.message,
        orderId: item.orderId || null,
        metadata: item.metadata || {},
        occurredAt: item.occurredAt || null,
      });
      accepted += 1;
      if (outcome.incidentId) incidentsTouched += 1;
    }
    return res.status(202).json({ ok: true, accepted, incidentsTouched });
  });

  // --- Full-System Doctor / ProvisionAll Diagnostic Scorecard Ingestion ---
  const saveDiagnosticsReport = (boothId, report) => {
    writeBoothStatus(db, boothId, { lastDiagnostics: report }, 'diagnostics', { nowIso });
    return report;
  };

  router.post('/diagnostics', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawSummary = body.summary && typeof body.summary === 'object' ? body.summary : {};
    const passCount = Math.max(0, Number(rawSummary.pass || 0) || 0);
    const warnCount = Math.max(0, Number(rawSummary.warn || 0) || 0);
    const failCount = Math.max(0, Number(rawSummary.fail || 0) || 0);
    const rawChecks = Array.isArray(body.checks) ? body.checks.slice(0, 40) : [];
    const checks = rawChecks.map((c) => ({
      id: String(c?.id || 'check').slice(0, 64),
      category: String(c?.category || 'general').slice(0, 32),
      status: ['pass', 'warn', 'fail'].includes(String(c?.status || '').toLowerCase())
        ? String(c.status).toLowerCase()
        : 'warn',
      title: String(c?.title || '').slice(0, 200),
      detail: String(c?.detail || '').slice(0, 320),
      fixHint: String(c?.fixHint || '').slice(0, 320),
    }));

    const report = {
      scannedAt:
        typeof body.scannedAt === 'string' && body.scannedAt.trim()
          ? body.scannedAt.trim().slice(0, 40)
          : nowIso(),
      receivedAt: nowIso(),
      source: String(body.source || 'doctor').slice(0, 32),
      summary: { pass: passCount, warn: warnCount, fail: failCount },
      checks,
      cameras: body.cameras && typeof body.cameras === 'object' ? body.cameras : null,
      printers: body.printers && typeof body.printers === 'object' ? body.printers : null,
      services: body.services && typeof body.services === 'object' ? body.services : null,
    };

    saveDiagnosticsReport(req.booth.id, report);

    if (alertEngine && failCount > 0) {
      const failedTitles = checks
        .filter((c) => c.status === 'fail')
        .map((c) => c.title)
        .filter(Boolean)
        .slice(0, 4)
        .join(' | ');
      alertEngine.recordBoothEvent({
        boothId: req.booth.id,
        ownerId: req.booth.owner_id || null,
        boothName: req.booth.name,
        category: 'hardware',
        severity: 'error',
        code: 'doctor_audit_failed',
        message: failedTitles || `Doctor audit reported ${failCount} failure(s)`,
        metadata: { summary: report.summary },
      });
    }

    return res.status(200).json({
      ok: true,
      serverTime: nowIso(),
      summary: report.summary,
    });
  });

  // --- Remote Booth Config + Categories + Frames ---
  router.get('/config', (req, res) => {
    const globalCfg = getGlobalBoothConfig(db);
    const boothOverride = parseJsonSafe(req.booth.config_json, {});
    const config = mergeBoothConfig(globalCfg, boothOverride);
    const boothOwnerId = req.booth.owner_id || null;
    const includeCentral = config.catalog?.includeCentralFrames !== false;

    const categories = db
      .prepare(`SELECT * FROM frame_categories WHERE enabled = 1 ORDER BY sort_order ASC, created_at ASC`)
      .all()
      .filter((c) => isResourceAllowedForBoothOwner(c.owner_id, boothOwnerId, includeCentral))
      .map((c) => ({
        id: c.id,
        name: c.name,
        description: c.description,
        priceSatang: c.price_satang,
        extraPrintEnabled: Boolean(c.extra_print_enabled),
        extraPrintPriceSatang: c.extra_print_price_satang,
        maxExtraPrints: c.max_extra_prints,
      }));

    const allowedCategoryIds = new Set(categories.map((c) => c.id));

    const frames = db
      .prepare(
        `SELECT f.* FROM frames f
         JOIN frame_categories c ON c.id = f.category_id
         WHERE f.enabled = 1 AND c.enabled = 1
         ORDER BY c.sort_order ASC, f.sort_order ASC, f.created_at ASC`,
      )
      .all()
      .filter((f) => allowedCategoryIds.has(f.category_id) && isFrameAllowedForBooth(f, req.booth.id))
      .map((f) => ({
        id: f.id,
        categoryId: f.category_id,
        name: f.name,
        overlayUrl: f.overlay_path ? `/assets/${f.overlay_path}` : '',
        thumbnailUrl: f.thumbnail_path
          ? `/assets/${f.thumbnail_path}`
          : f.overlay_path
            ? `/assets/${f.overlay_path}`
            : '',
        canvasWidth: f.canvas_width,
        canvasHeight: f.canvas_height,
        slots: parseJsonSafe(f.slots_json, []),
      }));

    const supportKeys = resolveSupportSshPublicKeysForBooth(req.booth);
    config.remoteSupport = {
      ...(config.remoteSupport && typeof config.remoteSupport === 'object' ? config.remoteSupport : {}),
      sshPublicKeys: supportKeys,
    };

    const payload = {
      boothId: req.booth.id,
      boothName: req.booth.name,
      config,
      categories,
      frames,
      emailConfigured: mailer.isConfigured,
      supportSshPublicKeys: supportKeys,
    };
    const version = sha256(JSON.stringify(payload)).slice(0, 16);
    return res.json({ ...payload, version });
  });

  // --- Voucher Preview ---
  router.post('/vouchers/preview', (req, res) => {
    const { frameId, extraPrints = 0, voucherCode } = req.body || {};
    const code = typeof voucherCode === 'string' ? voucherCode.trim().toUpperCase() : '';
    if (!code) return res.status(400).json({ error: 'voucher_code_required' });

    const boothOwnerId = req.booth.owner_id || null;
    const frame = db.prepare(`SELECT * FROM frames WHERE id = ? AND enabled = 1`).get(frameId);
    if (!frame || !isFrameAllowedForBooth(frame, req.booth.id)) {
      return res.status(400).json({ error: 'unknown_frame' });
    }
    const category = db
      .prepare(`SELECT * FROM frame_categories WHERE id = ? AND enabled = 1`)
      .get(frame.category_id);
    if (!category || !isResourceAllowedForBoothOwner(category.owner_id, boothOwnerId, true)) {
      return res.status(400).json({ error: 'unknown_category' });
    }
    const voucher = db.prepare(`SELECT * FROM vouchers WHERE code = ?`).get(code);
    if (voucher && !isResourceAllowedForBoothOwner(voucher.owner_id, boothOwnerId, true)) {
      return res.status(400).json({ error: 'invalid_voucher_code' });
    }
    const check = validateVoucherUsability(voucher, nowIso());
    if (!check.ok) return res.status(400).json({ error: check.error });

    const pricing = calculateOrderPricing({ category, extraPrints, voucher });
    return res.json({
      ok: true,
      voucher: {
        code: voucher.code,
        discountType: voucher.discount_type,
        discountValue: voucher.discount_value,
      },
      pricing,
    });
  });

  // --- Ticket Validate ---
  router.post('/tickets/validate', (req, res) => {
    const { frameId, ticketCode } = req.body || {};
    const code = typeof ticketCode === 'string' ? ticketCode.trim().toUpperCase() : '';
    if (!code) return res.status(400).json({ error: 'ticket_code_required' });

    const boothOwnerId = req.booth.owner_id || null;
    const frame = frameId
      ? db.prepare(`SELECT * FROM frames WHERE id = ? AND enabled = 1`).get(frameId)
      : null;
    const ticket = db.prepare(`SELECT * FROM tickets WHERE code = ?`).get(code);
    if (ticket && !isResourceAllowedForBoothOwner(ticket.owner_id, boothOwnerId, true)) {
      return res.status(400).json({ error: 'invalid_ticket_code' });
    }
    const check = validateTicketUsability(ticket, frame?.category_id || null, nowIso());
    if (!check.ok) return res.status(400).json({ error: check.error });

    return res.json({
      ok: true,
      ticket: {
        code: ticket.code,
        categoryId: ticket.category_id,
        extraPrints: ticket.extra_prints,
      },
    });
  });

  // --- Create Order (3-Way Paywall: PromptPay Inline QR / Voucher / Ticket) ---
  router.post('/orders', orderLimiter, async (req, res) => {
    const { frameId, extraPrints = 0, voucherCode, ticketCode } = req.body || {};
    const boothOwnerId = req.booth.owner_id || null;

    const frame = db.prepare(`SELECT * FROM frames WHERE id = ? AND enabled = 1`).get(frameId);
    if (!frame || !isFrameAllowedForBooth(frame, req.booth.id)) {
      return res.status(400).json({ error: 'unknown_frame' });
    }
    const category = db
      .prepare(`SELECT * FROM frame_categories WHERE id = ? AND enabled = 1`)
      .get(frame.category_id);
    if (!category || !isResourceAllowedForBoothOwner(category.owner_id, boothOwnerId, true)) {
      return res.status(400).json({ error: 'unknown_category' });
    }

    const normVoucher =
      typeof voucherCode === 'string' && voucherCode.trim() ? voucherCode.trim().toUpperCase() : null;
    const normTicket =
      typeof ticketCode === 'string' && ticketCode.trim() ? ticketCode.trim().toUpperCase() : null;
    if (normVoucher && normTicket) {
      return res.status(400).json({ error: 'cannot_combine_voucher_and_ticket' });
    }

    const orderId = crypto.randomUUID();
    const createdAt = nowIso();
    const maintenance = resolveBoothMaintenance(db, req.booth);
    const payCfg = getPaymentConfig();

    // Atomic transaction for validation + reservation/redemption + order creation
    const createOrderTx = db.transaction(() => {
      let voucher = null;
      let ticket = null;

      if (normVoucher) {
        voucher = db.prepare(`SELECT * FROM vouchers WHERE code = ?`).get(normVoucher);
        if (voucher && !isResourceAllowedForBoothOwner(voucher.owner_id, boothOwnerId, true)) {
          throw Object.assign(new Error('invalid_voucher_code'), { status: 400 });
        }
        const check = validateVoucherUsability(voucher, createdAt);
        if (!check.ok) throw Object.assign(new Error(check.error), { status: 400 });
      }
      if (normTicket) {
        ticket = db.prepare(`SELECT * FROM tickets WHERE code = ?`).get(normTicket);
        if (ticket && !isResourceAllowedForBoothOwner(ticket.owner_id, boothOwnerId, true)) {
          throw Object.assign(new Error('invalid_ticket_code'), { status: 400 });
        }
        const check = validateTicketUsability(ticket, category.id, createdAt);
        if (!check.ok) throw Object.assign(new Error(check.error), { status: 400 });
      }

      const pricing = calculateOrderPricing({ category, extraPrints, voucher, ticket });

      // Enforce central/booth emergency maintenance pause before mutating vouchers/tickets or calling Stripe/Beam
      if (maintenance.paused && (!maintenance.pausePaymentsOnly || pricing.paymentMethod === 'promptpay')) {
        throw Object.assign(new Error('payments_paused'), {
          status: 503,
          messageText: maintenance.message,
        });
      }

      const isInstantPaid = pricing.finalAmount === 0;
      const paymentProvider = isInstantPaid ? 'none' : payCfg.provider === 'beam' ? 'beam' : 'stripe';
      if (paymentProvider === 'beam' && !payCfg.beamReady) {
        throw Object.assign(new Error('beam_not_configured'), { status: 503 });
      }
      if (paymentProvider === 'stripe' && typeof stripe?.paymentIntents?.create !== 'function') {
        throw Object.assign(new Error('stripe_not_configured'), { status: 503 });
      }

      // Atomically claim voucher usage (guarded against concurrent exhaustion)
      if (voucher) {
        const resV = db
          .prepare(
            `UPDATE vouchers
             SET used_count = used_count + 1
             WHERE id = ? AND enabled = 1 AND (max_uses IS NULL OR used_count < max_uses)`,
          )
          .run(voucher.id);
        if (resV.changes === 0) throw Object.assign(new Error('voucher_exhausted'), { status: 409 });
      }

      // Atomically redeem ticket (guarded against double scan)
      if (ticket) {
        const resT = db
          .prepare(
            `UPDATE tickets
             SET status = 'redeemed', redeemed_order_id = ?, redeemed_at = ?
             WHERE id = ? AND status = 'unused'`,
          )
          .run(orderId, createdAt, ticket.id);
        if (resT.changes === 0) throw Object.assign(new Error('ticket_already_redeemed'), { status: 409 });
      }

      db.prepare(
        `INSERT INTO orders
           (id, booth_id, category_id, frame_id, base_amount, extra_prints, extra_print_amount,
            discount_amount, amount, currency, payment_method, voucher_id, ticket_id,
            payment_status, fulfillment_status, created_at, paid_at, payment_provider)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'thb', ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        orderId,
        req.booth.id,
        category.id,
        frame.id,
        pricing.baseAmount,
        pricing.extraPrints,
        pricing.extraPrintAmount,
        pricing.discountAmount,
        pricing.finalAmount,
        pricing.paymentMethod,
        voucher ? voucher.id : null,
        ticket ? ticket.id : null,
        isInstantPaid ? 'paid' : 'pending',
        isInstantPaid ? 'ready' : 'waiting_payment',
        createdAt,
        isInstantPaid ? createdAt : null,
        paymentProvider,
      );

      return { pricing, voucherId: voucher?.id || null, isInstantPaid, paymentProvider };
    });

    let txResult;
    try {
      txResult = createOrderTx();
    } catch (err) {
      if (err?.status === 503 && err.message === 'payments_paused') {
        return res.status(503).json({
          error: 'payments_paused',
          message: err.messageText || maintenance.message,
        });
      }
      if (
        err?.status === 503 &&
        (err.message === 'beam_not_configured' || err.message === 'stripe_not_configured')
      ) {
        return res.status(503).json({ error: err.message });
      }
      throw err;
    }
    const { pricing, voucherId, isInstantPaid, paymentProvider } = txResult;

    if (isInstantPaid) {
      return res.status(201).json({
        orderId,
        paymentMethod: pricing.paymentMethod,
        paymentStatus: 'paid',
        fulfillmentStatus: 'ready',
        paymentProvider: 'none',
        pricing,
      });
    }

    const failPaymentSetup = (error, label) => {
      db.transaction(() => {
        db.prepare(
          `UPDATE orders SET payment_status = 'failed', fulfillment_status = 'not_started', error = ? WHERE id = ?`,
        ).run(String(error.message || label).slice(0, 500), orderId);
        if (voucherId) {
          db.prepare(`UPDATE vouchers SET used_count = MAX(0, used_count - 1) WHERE id = ?`).run(voucherId);
        }
      })();
      console.error(`${label} failed:`, { orderId, error: error.message });
      return res.status(502).json({ error: 'payment_setup_failed' });
    };

    // Beam Checkout QR PromptPay charge (inline QR, same kiosk contract as Stripe)
    if (paymentProvider === 'beam') {
      try {
        const beam = getBeamClientOrNull();
        if (!beam) return failPaymentSetup(new Error('beam_not_configured'), 'Beam charge');
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
        const charge = await beam.createQrPromptPayCharge({
          amountSatang: pricing.finalAmount,
          referenceId: orderId,
          returnUrl: publicBaseUrl || 'https://photobooth.local/paid',
          expiryTimeIso: expiresAt,
          idempotencyKey: `pb-order-${orderId}`,
        });
        const qrPayload = extractBeamQrPayload(charge);
        if (!qrPayload.chargeId || charge.actionRequired !== 'ENCODED_IMAGE') {
          throw new Error(`beam_unexpected_action:${charge.actionRequired || 'none'}`);
        }
        db.prepare(`UPDATE orders SET payment_intent_id = ? WHERE id = ?`).run(qrPayload.chargeId, orderId);

        let localQrDataUrl = qrPayload.imageUrlPng;
        if (!localQrDataUrl && qrPayload.data) {
          try {
            localQrDataUrl = await QRCode.toDataURL(qrPayload.data, {
              width: 360,
              margin: 2,
              errorCorrectionLevel: 'M',
            });
          } catch {
            localQrDataUrl = null;
          }
        }

        return res.status(201).json({
          orderId,
          paymentMethod: 'promptpay',
          paymentStatus: 'pending',
          fulfillmentStatus: 'waiting_payment',
          paymentProvider: 'beam',
          paymentIntentId: qrPayload.chargeId,
          pricing,
          qr: {
            imageUrlPng: localQrDataUrl,
            imageUrlSvg: null,
            remoteImageUrlPng: null,
            data: qrPayload.data,
            hostedInstructionsUrl: null,
          },
          expiresAt: qrPayload.expiresAt || expiresAt,
        });
      } catch (error) {
        return failPaymentSetup(error, 'Beam charge');
      }
    }

    // Create & confirm Stripe PromptPay PaymentIntent for inline QR display
    try {
      const pi = await stripe.paymentIntents.create(
        {
          amount: pricing.finalAmount,
          currency: 'thb',
          payment_method_types: ['promptpay'],
          confirm: true,
          payment_method_data: {
            type: 'promptpay',
            billing_details: {
              email: defaultPromptPayEmail,
            },
          },
          metadata: {
            order_id: orderId,
            booth_id: req.booth.id,
            owner_id: boothOwnerId || '',
            category_id: category.id,
            frame_id: frame.id,
          },
        },
        { idempotencyKey: `pb-order-${orderId}` },
      );

      db.prepare(`UPDATE orders SET payment_intent_id = ? WHERE id = ?`).run(pi.id, orderId);

      const qr = pi.next_action?.promptpay_display_qr_code || {};
      let localQrDataUrl = null;
      if (qr.data) {
        try {
          localQrDataUrl = await QRCode.toDataURL(qr.data, {
            width: 360,
            margin: 2,
            errorCorrectionLevel: 'M',
          });
        } catch {
          localQrDataUrl = null;
        }
      }
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();

      return res.status(201).json({
        orderId,
        paymentMethod: 'promptpay',
        paymentStatus: 'pending',
        fulfillmentStatus: 'waiting_payment',
        paymentProvider: 'stripe',
        paymentIntentId: pi.id,
        pricing,
        qr: {
          imageUrlPng: localQrDataUrl || qr.image_url_png || null,
          imageUrlSvg: qr.image_url_svg || null,
          remoteImageUrlPng: qr.image_url_png || null,
          data: qr.data || null,
          hostedInstructionsUrl: qr.hosted_instructions_url || null,
        },
        expiresAt,
      });
    } catch (error) {
      return failPaymentSetup(error, 'Stripe PaymentIntent');
    }
  });

  // Throttled, deduplicated server-side reconciliation for pending PromptPay orders (Stripe or Beam)
  const lastStripeSyncAt = new Map();
  const stripeSyncInFlight = new Map();

  async function syncPendingPromptPayOrder(order, force = false) {
    if (
      !order ||
      order.payment_status !== 'pending' ||
      order.payment_method !== 'promptpay' ||
      !order.payment_intent_id
    ) {
      return;
    }
    const provider = order.payment_provider === 'beam' ? 'beam' : 'stripe';
    if (provider === 'stripe' && typeof stripe?.paymentIntents?.retrieve !== 'function') return;
    if (provider === 'beam' && !getBeamClientOrNull()) return;

    const minIntervalMs = force ? 1000 : 2000;
    const now = Date.now();
    const lastAt = lastStripeSyncAt.get(order.id) || 0;
    if (now - lastAt < minIntervalMs) {
      const existing = stripeSyncInFlight.get(order.id);
      if (existing) await existing;
      return;
    }

    if (lastStripeSyncAt.size > 500) {
      for (const [k, ts] of lastStripeSyncAt.entries()) {
        if (now - ts > 15 * 60 * 1000) lastStripeSyncAt.delete(k);
      }
    }
    lastStripeSyncAt.set(order.id, now);

    const run = (async () => {
      try {
        if (provider === 'beam') {
          const beam = getBeamClientOrNull();
          if (!beam) return;
          const charge = await beam.getCharge(order.payment_intent_id);
          if (!charge) return;
          const status = String(charge.status || '').toUpperCase();
          if (status === 'SUCCEEDED') {
            if (!beamChargeMatchesOrder(charge, order)) {
              console.error('Beam sync mismatch for pending order', {
                orderId: order.id,
                chargeId: charge.chargeId || order.payment_intent_id,
              });
              return;
            }
            db.prepare(
              `UPDATE orders
               SET payment_status = 'paid',
                   fulfillment_status = 'ready',
                   paid_at = COALESCE(paid_at, ?),
                   error = NULL
               WHERE id = ? AND payment_status = 'pending'`,
            ).run(nowIso(), order.id);
            lastStripeSyncAt.delete(order.id);
          } else if (status === 'FAILED' || status === 'EXPIRED' || status === 'CANCELED') {
            db.transaction(() => {
              const info = db
                .prepare(
                  `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
                   WHERE id = ? AND payment_status = 'pending'`,
                )
                .run(order.id);
              if (info.changes > 0 && order.voucher_id) {
                db.prepare(`UPDATE vouchers SET used_count = MAX(0, used_count - 1) WHERE id = ?`).run(
                  order.voucher_id,
                );
              }
            })();
            lastStripeSyncAt.delete(order.id);
          }
          return;
        }

        const pi = await stripe.paymentIntents.retrieve(order.payment_intent_id);
        if (!pi) return;

        if (pi.status === 'succeeded') {
          const valid =
            (!pi.metadata?.order_id || pi.metadata.order_id === order.id) &&
            (!pi.metadata?.booth_id || pi.metadata.booth_id === order.booth_id) &&
            pi.amount === order.amount &&
            pi.currency === order.currency;
          if (!valid) {
            console.error('Stripe sync mismatch for pending order', {
              orderId: order.id,
              paymentIntentId: pi.id,
            });
            return;
          }
          db.prepare(
            `UPDATE orders
             SET payment_status = 'paid',
                 fulfillment_status = 'ready',
                 paid_at = COALESCE(paid_at, ?),
                 error = NULL
             WHERE id = ? AND payment_status = 'pending'`,
          ).run(nowIso(), order.id);
          lastStripeSyncAt.delete(order.id);
        } else if (pi.status === 'canceled') {
          db.transaction(() => {
            const info = db
              .prepare(
                `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
                 WHERE id = ? AND payment_status = 'pending'`,
              )
              .run(order.id);
            if (info.changes > 0 && order.voucher_id) {
              db.prepare(`UPDATE vouchers SET used_count = MAX(0, used_count - 1) WHERE id = ?`).run(
                order.voucher_id,
              );
            }
          })();
          lastStripeSyncAt.delete(order.id);
        }
      } catch {
        // Keep returning DB state smoothly on transient provider errors
      } finally {
        stripeSyncInFlight.delete(order.id);
      }
    })();

    stripeSyncInFlight.set(order.id, run);
    await run;
  }

  const selectOrderForBooth = db.prepare(
    `SELECT o.id, o.booth_id, o.category_id, o.frame_id, o.base_amount, o.extra_prints,
       o.extra_print_amount, o.discount_amount, o.amount, o.currency, o.payment_method,
       o.payment_status, o.fulfillment_status, o.payment_intent_id, o.voucher_id,
       o.payment_provider, o.created_at, o.paid_at, o.started_at, o.completed_at, o.error,
       s.id AS session_id, s.download_token
     FROM orders o
     LEFT JOIN sessions s ON s.order_id = o.id
     WHERE o.id = ? AND o.booth_id = ?`,
  );

  // --- Get Order Status (with fast server-side Stripe reconciliation when pending) ---
  router.get('/orders/:orderId', async (req, res) => {
    let order = selectOrderForBooth.get(req.params.orderId, req.booth.id);
    if (!order) return res.status(404).json({ error: 'order_not_found' });

    if (
      order.payment_status === 'pending' &&
      order.payment_method === 'promptpay' &&
      order.payment_intent_id
    ) {
      await syncPendingPromptPayOrder(order, req.query.sync === '1');
      order = selectOrderForBooth.get(req.params.orderId, req.booth.id) || order;
    }

    const { payment_intent_id: _pi, voucher_id: _vid, ...publicOrder } = order;
    return res.json({
      ...publicOrder,
      download_url: order.download_token ? `${publicBaseUrl}/d/${order.download_token}` : null,
    });
  });

  // --- Cancel Pending Order ---
  router.delete('/orders/:orderId', async (req, res) => {
    const order = db
      .prepare(`SELECT * FROM orders WHERE id = ? AND booth_id = ?`)
      .get(req.params.orderId, req.booth.id);
    if (!order) return res.status(404).json({ error: 'order_not_found' });
    if (order.payment_status === 'paid') return res.status(409).json({ error: 'order_already_paid' });
    if (order.payment_status !== 'pending') return res.status(409).json({ error: 'order_not_pending' });

    const releaseOrder = () => {
      db.transaction(() => {
        const info = db
          .prepare(
            `UPDATE orders SET payment_status = 'expired', fulfillment_status = 'not_started'
             WHERE id = ? AND payment_status = 'pending'`,
          )
          .run(order.id);
        if (info.changes > 0 && order.voucher_id) {
          db.prepare(`UPDATE vouchers SET used_count = MAX(0, used_count - 1) WHERE id = ?`).run(
            order.voucher_id,
          );
        }
      })();
    };

    if (!order.payment_intent_id) {
      releaseOrder();
      return res.json({ ok: true, payment_status: 'expired' });
    }

    // Beam QR charges expire via expiryTime — cancel locally after checking live status
    if (order.payment_provider === 'beam') {
      try {
        const beam = getBeamClientOrNull();
        if (beam) {
          const charge = await beam.getCharge(order.payment_intent_id);
          const status = String(charge?.status || '').toUpperCase();
          if (status === 'SUCCEEDED' && beamChargeMatchesOrder(charge, order)) {
            db.prepare(
              `UPDATE orders
               SET payment_status = 'paid',
                   fulfillment_status = 'ready',
                   paid_at = COALESCE(paid_at, ?),
                   error = NULL
               WHERE id = ? AND payment_status = 'pending'`,
            ).run(nowIso(), order.id);
            return res.status(409).json({ error: 'order_already_paid' });
          }
        }
      } catch {
        // Still expire locally if Beam is unreachable — webhook will paid_after_cancel if needed
      }
      releaseOrder();
      return res.json({ ok: true, payment_status: 'expired' });
    }

    try {
      await stripe.paymentIntents.cancel(order.payment_intent_id);
      releaseOrder();
      return res.json({ ok: true, payment_status: 'expired' });
    } catch {
      try {
        const pi = await stripe.paymentIntents.retrieve(order.payment_intent_id);
        if (pi.status === 'succeeded') {
          const valid =
            (!pi.metadata?.order_id || pi.metadata.order_id === order.id) &&
            (!pi.metadata?.booth_id || pi.metadata.booth_id === order.booth_id) &&
            pi.amount === order.amount &&
            pi.currency === order.currency;
          if (valid) {
            db.prepare(
              `UPDATE orders
               SET payment_status = 'paid',
                   fulfillment_status = 'ready',
                   paid_at = COALESCE(paid_at, ?),
                   error = NULL
               WHERE id = ? AND payment_status = 'pending'`,
            ).run(nowIso(), order.id);
          }
          return res.status(409).json({ error: 'order_already_paid' });
        }
        if (pi.status === 'canceled') {
          releaseOrder();
          return res.json({ ok: true, payment_status: 'expired' });
        }
      } catch {
        // Fall through to 502 if Stripe cannot confirm state
      }
      return res.status(502).json({ error: 'could_not_cancel_payment' });
    }
  });

  // --- Strict Fulfillment Status Update ---
  router.post('/orders/:orderId/status', (req, res) => {
    const { status, error } = req.body || {};
    if (!['capturing', 'completed', 'failed'].includes(status)) {
      return res.status(400).json({ error: 'invalid_status' });
    }

    const order = db
      .prepare(`SELECT id, payment_status, fulfillment_status FROM orders WHERE id = ? AND booth_id = ?`)
      .get(req.params.orderId, req.booth.id);
    if (!order) return res.status(404).json({ error: 'order_not_found' });
    if (order.payment_status !== 'paid') return res.status(409).json({ error: 'order_not_paid' });
    if (order.fulfillment_status === 'completed') {
      return res.json({ ok: true, unchanged: true, fulfillment_status: 'completed' });
    }

    const allowedFrom =
      status === 'capturing'
        ? ['ready', 'capturing']
        : status === 'completed'
          ? ['ready', 'capturing']
          : ['ready', 'capturing', 'failed'];

    const placeholders = allowedFrom.map(() => '?').join(',');
    const errText = error ? String(error).slice(0, 500) : null;
    const timestamp = nowIso();

    const info = db
      .prepare(
        `UPDATE orders
         SET fulfillment_status = ?,
             started_at = CASE WHEN ? = 'capturing' AND started_at IS NULL THEN ? ELSE started_at END,
             completed_at = CASE WHEN ? = 'completed' THEN COALESCE(completed_at, ?) ELSE completed_at END,
             error = CASE WHEN ? = 'failed' THEN ? ELSE error END
         WHERE id = ? AND fulfillment_status IN (${placeholders})`,
      )
      .run(status, status, timestamp, status, timestamp, status, errText, order.id, ...allowedFrom);

    if (info.changes === 0) {
      return res.status(409).json({ error: 'invalid_state_transition', current: order.fulfillment_status });
    }
    return res.json({ ok: true, fulfillment_status: status });
  });

  // --- Upload Session Media & Complete Order ---
  router.post('/sessions', express.json({ limit: '40mb' }), async (req, res) => {
    const {
      orderId,
      compositeDataUrl,
      gifDataUrl = null,
      photoDataUrls = [],
      printStatus = 'skipped',
      filterUsed = 'normal',
    } = req.body || {};

    if (!orderId || !compositeDataUrl) {
      return res.status(400).json({ error: 'order_and_composite_required' });
    }
    if (!['printed', 'skipped', 'failed'].includes(printStatus)) {
      return res.status(400).json({ error: 'invalid_print_status' });
    }

    const order = db.prepare(`SELECT * FROM orders WHERE id = ? AND booth_id = ?`).get(orderId, req.booth.id);
    if (!order) return res.status(404).json({ error: 'order_not_found' });
    if (order.payment_status !== 'paid') return res.status(409).json({ error: 'order_not_paid' });

    const globalCfg = getGlobalBoothConfig(db);
    const effective = mergeBoothConfig(globalCfg, parseJsonSafe(req.booth.config_json, {}));
    const downloadBase = resolveDownloadBaseUrl(effective, publicBaseUrl);

    // Idempotent retry: if session already exists for this order, return it
    const existingSession = db.prepare(`SELECT * FROM sessions WHERE order_id = ?`).get(order.id);
    if (existingSession) {
      const downloadUrl = `${downloadBase}/d/${existingSession.download_token}`;
      const qrDataUrl = await QRCode.toDataURL(downloadUrl, { width: 320, margin: 1 });
      return res.json({
        sessionId: existingSession.id,
        downloadToken: existingSession.download_token,
        downloadUrl,
        qrDataUrl,
        idempotent: true,
      });
    }

    const sessionId = crypto.randomUUID();
    const downloadToken = crypto.randomBytes(16).toString('base64url');

    const composite = mediaStore.saveImage('sessions', compositeDataUrl, {
      prefix: `${sessionId}-composite`,
      maxBytes: 15 * 1024 * 1024,
    });

    let gifKey = '';
    if (gifDataUrl) {
      const gif = mediaStore.saveImage('sessions', gifDataUrl, {
        prefix: `${sessionId}-gif`,
        maxBytes: 15 * 1024 * 1024,
      });
      gifKey = gif.key;
    }

    const photoKeys = [];
    if (Array.isArray(photoDataUrls)) {
      for (let i = 0; i < Math.min(photoDataUrls.length, 12); i += 1) {
        if (typeof photoDataUrls[i] === 'string' && photoDataUrls[i].startsWith('data:image/')) {
          const saved = mediaStore.saveImage('sessions', photoDataUrls[i], {
            prefix: `${sessionId}-shot-${i}`,
            maxBytes: 10 * 1024 * 1024,
          });
          photoKeys.push(saved.key);
        }
      }
    }

    const retentionDays = Math.max(1, Math.min(365, Number(effective.download?.retentionDays || 30)));
    const completedAt = nowIso();
    const expiresAt = new Date(Date.now() + retentionDays * 86_400_000).toISOString();

    db.transaction(() => {
      db.prepare(
        `INSERT INTO sessions
           (id, order_id, booth_id, frame_id, download_token, composite_path, gif_path, photos_json,
            print_copies, print_status, filter_used, created_at, completed_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sessionId,
        order.id,
        req.booth.id,
        order.frame_id || null,
        downloadToken,
        composite.key,
        gifKey,
        JSON.stringify(photoKeys),
        1 + (order.extra_prints || 0),
        printStatus,
        String(filterUsed || 'normal').slice(0, 40),
        completedAt,
        completedAt,
        expiresAt,
      );

      db.prepare(
        `UPDATE orders
         SET fulfillment_status = 'completed',
             completed_at = COALESCE(completed_at, ?),
             error = NULL
         WHERE id = ? AND fulfillment_status != 'completed'`,
      ).run(completedAt, order.id);
    })();

    const downloadUrl = `${downloadBase}/d/${downloadToken}`;
    const qrDataUrl = await QRCode.toDataURL(downloadUrl, { width: 320, margin: 1 });

    return res.status(201).json({
      sessionId,
      downloadToken,
      downloadUrl,
      qrDataUrl,
      expiresAt,
    });
  });

  // --- Send Download Email from Kiosk ---
  router.post('/sessions/:sessionId/email', async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
    if (!EMAIL_RE.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'invalid_email' });
    }
    const session = db
      .prepare(`SELECT * FROM sessions WHERE id = ? AND booth_id = ?`)
      .get(req.params.sessionId, req.booth.id);
    if (!session) return res.status(404).json({ error: 'session_not_found' });

    const effective = mergeBoothConfig(getGlobalBoothConfig(db), parseJsonSafe(req.booth.config_json, {}));
    const downloadUrl = `${resolveDownloadBaseUrl(effective, publicBaseUrl)}/d/${session.download_token}`;

    try {
      await mailer.sendDownloadEmail({
        to: email,
        brandName: effective.branding.brandName,
        downloadUrl,
        primaryColor: effective.branding.primaryColor,
        footerText: effective.download.footerText,
      });
      db.prepare(
        `INSERT INTO email_deliveries (id, session_id, recipient_email, status, sent_at) VALUES (?, ?, ?, 'sent', ?)`,
      ).run(crypto.randomUUID(), session.id, email, nowIso());
      db.prepare(`UPDATE sessions SET email_sent_count = email_sent_count + 1 WHERE id = ?`).run(session.id);
      return res.json({ ok: true });
    } catch (error) {
      db.prepare(
        `INSERT INTO email_deliveries (id, session_id, recipient_email, status, error, sent_at) VALUES (?, ?, ?, 'failed', ?, ?)`,
      ).run(crypto.randomUUID(), session.id, email, String(error.message).slice(0, 400), nowIso());
      const status = error.status || 502;
      return res
        .status(status)
        .json({ error: error.status === 503 ? 'email_not_configured' : 'email_send_failed' });
    }
  });

  // --- Opt-in Security Snapshot (PDPA-first: server enforces booth config opt-in + auto-TTL) ---
  const VALID_SNAPSHOT_TRIGGERS = new Set(['session_start', 'payment_abandoned', 'idle_timeout']);
  router.post('/security-snapshots', express.json({ limit: '2mb' }), (req, res) => {
    const trigger = typeof req.body?.trigger === 'string' ? req.body.trigger.trim() : '';
    const imageDataUrl =
      typeof req.body?.imageDataUrl === 'string'
        ? req.body.imageDataUrl
        : typeof req.body?.dataUrl === 'string'
          ? req.body.dataUrl
          : '';
    const orderId = typeof req.body?.orderId === 'string' ? req.body.orderId.trim().slice(0, 80) : null;
    const frameId = typeof req.body?.frameId === 'string' ? req.body.frameId.trim().slice(0, 80) : null;
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : '';

    if (!VALID_SNAPSHOT_TRIGGERS.has(trigger)) {
      return res.status(400).json({ error: 'invalid_snapshot_trigger' });
    }
    if (!imageDataUrl) {
      return res.status(400).json({ error: 'missing_snapshot_image' });
    }

    const effective = mergeBoothConfig(getGlobalBoothConfig(db), parseJsonSafe(req.booth.config_json, {}));
    const sec = effective.security || {};
    const allowed =
      (trigger === 'session_start' && Boolean(sec.snapshotOnSessionEnabled)) ||
      ((trigger === 'payment_abandoned' || trigger === 'idle_timeout') &&
        Boolean(sec.snapshotOnAbandonEnabled));
    if (!allowed) {
      return res.json({ ok: false, skipped: 'security_snapshot_disabled' });
    }

    const saved = mediaStore.saveImage('snapshots', imageDataUrl, {
      prefix: req.booth.id,
      maxBytes: Math.round(1.5 * 1024 * 1024),
    });
    const retentionHours = Math.max(1, Math.min(168, Number(sec.retentionHours) || 48));
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + retentionHours * 60 * 60 * 1000).toISOString();
    const id = crypto.randomUUID();

    db.prepare(
      `INSERT INTO security_snapshots
         (id, booth_id, owner_id, trigger, order_id, frame_id, image_path, note, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      req.booth.id,
      req.booth.owner_id || null,
      trigger,
      orderId || null,
      frameId || null,
      saved.key,
      note,
      createdAt,
      expiresAt,
    );

    return res.status(201).json({ ok: true, id, expiresAt });
  });

  return router;
}
