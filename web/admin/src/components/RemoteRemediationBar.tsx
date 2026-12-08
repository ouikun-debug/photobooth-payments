import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import { adminApi } from '../api';
import { formatLastSshdHealSummary, getCfTunnelDisplayErrors } from '../../../shared/cfTunnelDisplay';
import { formatDateTimeTh } from '../../../shared/format';
import type {
  CloudflareTunnelStatus,
  DiagnosticScorecardReport,
  RemoteCommandRecord,
  RemoteCommandType,
} from '../../../shared/types';

const STATUS_RANK: Record<RemoteCommandRecord['status'], number> = {
  queued: 0,
  running: 1,
  succeeded: 2,
  failed: 2,
};

export function selectLatestRemoteCommand(
  localCmd: RemoteCommandRecord | null,
  serverCmd?: RemoteCommandRecord | null,
): RemoteCommandRecord | null {
  if (!localCmd) return serverCmd || null;
  if (!serverCmd) return localCmd;
  if (localCmd.id === serverCmd.id) {
    const localRank = STATUS_RANK[localCmd.status] ?? 0;
    const serverRank = STATUS_RANK[serverCmd.status] ?? 0;
    if (localRank > serverRank) return localCmd;
    return serverCmd;
  }
  const localTs = Date.parse(localCmd.createdAt) || 0;
  const serverTs = Date.parse(serverCmd.createdAt) || 0;
  return localTs > serverTs ? localCmd : serverCmd;
}

interface CommandSpec {
  command: RemoteCommandType;
  buttonLabel: string;
  modalTitle: string;
  description: string;
  bullets: string[];
  accentBg: string;
  accentBorder: string;
  accentColor: string;
}

const COMMAND_SPECS: Record<RemoteCommandType, CommandSpec> = {
  close_camera_conflicts: {
    command: 'close_camera_conflicts',
    buttonLabel: 'ปิดโปรแกรมแย่งกล้อง',
    modalTitle: 'ยืนยันปิดโปรแกรมแย่งพอร์ตกล้องระยะไกล',
    description: 'ส่งคำสั่งที่อนุญาตเฉพาะรายการ (Whitelisted) ไปยังเครื่องตู้ผ่านช่องทาง Heartbeat โดยไม่ต้องใช้ SSH:',
    bullets: [
      'ปิดเฉพาะโปรแกรมที่แย่งกล้องตามรายการที่กำหนดเท่านั้น (LumaBooth, dslrBooth, EOSUtility, CaptureOne, Lightroom, Teams) — ไม่ยุ่งกับโปรแกรมระบบอื่น',
      'สำรองรายการ Auto-Start เดิมลงไฟล์ data/bridge/startup-backup.json ก่อนปิดเปิดอัตโนมัติ (กู้คืนได้ 100%)',
      'ตรวจสอบ digiCamControl (127.0.0.1:5513) และสแกนกล้องใหม่อัตโนมัติทันทีหลังปิด',
    ],
    accentBg: '#fffbeb',
    accentBorder: '#fcd34d',
    accentColor: '#92400e',
  },
  repair_ssh: {
    command: 'repair_ssh',
    buttonLabel: 'ซ่อม OpenSSH (พอร์ต 22)',
    modalTitle: 'ยืนยันซ่อมแซม OpenSSH Server (พอร์ต 22) ระยะไกล',
    description:
      'เหมาะสำหรับกรณี sshd ค้างสถานะ StartPending หรือพอร์ต 22 ไม่ตอบสนองจนไม่สามารถรีโมต SSH เข้าไปแก้เองได้:',
    bullets: [
      'ตรวจจับ service sshd ที่มีอยู่ก่อน (ข้าม Win32-OpenSSH MSI เพื่อป้องกัน error 1603)',
      'ซ่อมสิทธิ์ ACL ของ ssh_host_*_key และ administrators_authorized_keys (ไม่ลบคีย์ผู้ใช้เดิม), ตรวจ sshd -t และปลดล็อกโปรเซสที่ค้าง StartPending',
      'เปิด Firewall พอร์ต 22, รีสตาร์ต PhotoBooth-RemoteSSH และยืนยัน TCP 127.0.0.1:22 LISTENING',
    ],
    accentBg: '#eff6ff',
    accentBorder: '#93c5fd',
    accentColor: '#1e40af',
  },
  restart_kiosk: {
    command: 'restart_kiosk',
    buttonLabel: 'รีสตาร์ท Kiosk',
    modalTitle: 'ยืนยันรีสตาร์ท Booth Bridge และหน้าจอ Kiosk',
    description: 'สั่งรีสตาร์ทหน้าจอ Kiosk และ Booth Bridge ใหม่อย่างปลอดภัยจากส่วนกลาง:',
    bullets: [
      'หยุด Booth Bridge และหน้าต่างเบราว์เซอร์ Kiosk ที่ค้างอยู่แล้วเปิดใหม่ทั้งหมด',
      'ไม่แตะและไม่ตัดบริการ PhotoBooth-RemoteSSH 24/7 (SSH ยังคงออนไลน์ต่อเนื่อง)',
      'แนะนำใช้เมื่อหน้าจอตู้ค้าง หรือไม่มีลูกค้ากำลังถ่ายรูปอยู่หน้าตู้',
    ],
    accentBg: '#f0fdfa',
    accentBorder: '#99f6e4',
    accentColor: '#115e59',
  },
};

function commandThaiLabel(cmd: RemoteCommandType): string {
  return COMMAND_SPECS[cmd]?.buttonLabel || cmd;
}

function statusPillStyle(status: RemoteCommandRecord['status']) {
  if (status === 'succeeded') {
    return { background: '#dcfce7', color: '#166534', borderColor: '#86efac', label: 'สำเร็จ' };
  }
  if (status === 'failed') {
    return { background: '#fee2e2', color: '#991b1b', borderColor: '#fca5a5', label: 'ไม่สำเร็จ' };
  }
  if (status === 'running') {
    return { background: '#dbeafe', color: '#1e40af', borderColor: '#93c5fd', label: 'กำลังทำงาน' };
  }
  return { background: '#fef3c7', color: '#92400e', borderColor: '#fcd34d', label: 'รอตู้รับคำสั่ง' };
}

export function RemoteRemediationBar({
  boothId,
  boothName,
  latestCommand,
  lastDiagnostics,
  cloudflareTunnel,
  onCommandQueued,
  onCommandCompleted,
}: {
  boothId: string;
  boothName: string;
  latestCommand?: RemoteCommandRecord | null;
  lastDiagnostics?: DiagnosticScorecardReport | null;
  cloudflareTunnel?: CloudflareTunnelStatus | null;
  onCommandQueued?: (cmd: RemoteCommandRecord) => void;
  onCommandCompleted?: (cmd: RemoteCommandRecord) => void;
}) {
  const [confirmSpec, setConfirmSpec] = useState<CommandSpec | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [localCmd, setLocalCmd] = useState<RemoteCommandRecord | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const onCompletedRef = useRef(onCommandCompleted);
  onCompletedRef.current = onCommandCompleted;

  const displayedCmd = selectLatestRemoteCommand(localCmd, latestCommand);
  const isPending = displayedCmd?.status === 'queued' || displayedCmd?.status === 'running';
  const pendingCmdId = isPending ? displayedCmd?.id || null : null;

  useEffect(() => {
    if (!pendingCmdId) return;
    let cancelled = false;
    let attempts = 0;

    const pollOnce = async () => {
      if (cancelled || attempts >= 30) return;
      attempts += 1;
      try {
        const res = await adminApi<{ commands: RemoteCommandRecord[] }>(
          `/api/admin/booths/${encodeURIComponent(boothId)}/remote-commands?limit=5`,
        );
        if (cancelled) return;
        const fresh = res.commands?.find((c) => c.id === pendingCmdId) || res.commands?.[0] || null;
        if (fresh) {
          setLocalCmd(fresh);
          if (fresh.status === 'succeeded' || fresh.status === 'failed') {
            onCompletedRef.current?.(fresh);
            return;
          }
        }
      } catch {
        // transient network error; retry on next tick
      }
      if (!cancelled && attempts < 30) {
        timerId = window.setTimeout(pollOnce, 4000);
      }
    };

    let timerId = window.setTimeout(pollOnce, 3500);
    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [boothId, pendingCmdId]);

  async function handleConfirm() {
    if (!confirmSpec) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await adminApi<{ ok: boolean; command: RemoteCommandRecord }>(
        `/api/admin/booths/${encodeURIComponent(boothId)}/remote-command`,
        {
          method: 'POST',
          body: JSON.stringify({
            command: confirmSpec.command,
            confirmed: true,
          }),
        },
      );
      setLocalCmd(res.command);
      setConfirmSpec(null);
      onCommandQueued?.(res.command);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'ส่งคำสั่งไม่สำเร็จ';
      setErrorMsg(
        msg === 'remote_command_already_pending'
          ? 'มีคำสั่งชนิดนี้ค้างรอตู้ดำเนินการอยู่แล้ว กรุณารอสักครู่ (Heartbeat ทำงานทุก ~15–30 วินาที)'
          : msg,
      );
    } finally {
      setSubmitting(false);
    }
  }

  const diagSummary = lastDiagnostics?.summary;
  const cfErrors = getCfTunnelDisplayErrors(cloudflareTunnel);
  const healSummary = formatLastSshdHealSummary(cfErrors.lastSshdHeal);

  return (
    <div
      style={{
        border: '1px solid var(--border)',
        borderRadius: 10,
        padding: '10px 12px',
        background: '#f8fafc',
        display: 'grid',
        gap: 8,
      }}
    >
      <div className="between" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <div className="row" style={{ gap: 6, fontSize: 12, fontWeight: 600, color: '#334155' }}>
          <Wrench size={13} />
          <span>คำสั่งซ่อมบำรุงระยะไกล (ไม่ต้องใช้ SSH)</span>
        </div>
        {diagSummary && (
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: '2px 8px',
              borderRadius: 999,
              border: `1px solid ${
                diagSummary.fail > 0 ? '#fca5a5' : diagSummary.warn > 0 ? '#fcd34d' : '#86efac'
              }`,
              background: diagSummary.fail > 0 ? '#fee2e2' : diagSummary.warn > 0 ? '#fef3c7' : '#dcfce7',
              color: diagSummary.fail > 0 ? '#991b1b' : diagSummary.warn > 0 ? '#92400e' : '#166534',
            }}
          >
            Doctor: PASS {diagSummary.pass} · WARN {diagSummary.warn} · FAIL {diagSummary.fail}
          </span>
        )}
      </div>

      {(cfErrors.tunnelError || cfErrors.sshdError || healSummary) && (
        <div
          style={{
            fontSize: 11,
            color: '#7c2d12',
            background: '#fff7ed',
            border: '1px solid #fed7aa',
            borderRadius: 8,
            padding: '6px 8px',
            display: 'grid',
            gap: 3,
          }}
        >
          {cfErrors.tunnelError && (
            <div style={{ wordBreak: 'break-word' }}>
              <strong>tunnelError:</strong> {cfErrors.tunnelError}
            </div>
          )}
          {cfErrors.sshdError && (
            <div style={{ wordBreak: 'break-word' }}>
              <strong>sshdError:</strong> {cfErrors.sshdError}
            </div>
          )}
          {healSummary && (
            <div style={{ wordBreak: 'break-word' }}>
              <strong>lastSshdHeal:</strong> {healSummary}
              {cfErrors.lastSshdHeal?.updatedAt
                ? ` (${formatDateTimeTh(cfErrors.lastSshdHeal.updatedAt)})`
                : ''}
            </div>
          )}
        </div>
      )}

      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="sm secondary"
          onClick={() => {
            setErrorMsg(null);
            setConfirmSpec(COMMAND_SPECS.close_camera_conflicts);
          }}
        >
          <ShieldAlert size={12} /> ปิดโปรแกรมแย่งกล้อง
        </button>
        <button
          type="button"
          className="sm secondary"
          onClick={() => {
            setErrorMsg(null);
            setConfirmSpec(COMMAND_SPECS.repair_ssh);
          }}
        >
          <Terminal size={12} /> ซ่อม OpenSSH (พอร์ต 22)
        </button>
        <button
          type="button"
          className="sm secondary"
          onClick={() => {
            setErrorMsg(null);
            setConfirmSpec(COMMAND_SPECS.restart_kiosk);
          }}
        >
          <RefreshCw size={12} /> รีสตาร์ท Kiosk
        </button>
      </div>

      {displayedCmd &&
        (() => {
          const pill = statusPillStyle(displayedCmd.status);
          return (
            <div
              style={{
                fontSize: 12,
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
                paddingTop: 4,
                borderTop: '1px dashed var(--border)',
                color: '#334155',
              }}
            >
              <span
                className="badge"
                style={{
                  background: pill.background,
                  color: pill.color,
                  borderColor: pill.borderColor,
                  fontSize: 11,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                }}
              >
                {(displayedCmd.status === 'queued' || displayedCmd.status === 'running') && (
                  <Loader2 size={10} className="spin" />
                )}
                {pill.label}
              </span>
              <strong>{commandThaiLabel(displayedCmd.command)}</strong>
              {displayedCmd.summary && (
                <span style={{ color: '#475569', wordBreak: 'break-word' }}>— {displayedCmd.summary}</span>
              )}
              <span className="muted" style={{ fontSize: 11 }}>
                ({formatDateTimeTh(displayedCmd.completedAt || displayedCmd.createdAt)})
              </span>
              {(() => {
                const details = displayedCmd.details || {};
                const diag = typeof details.diagnosticError === 'string' ? details.diagnosticError : null;
                const mode = typeof details.sshdMode === 'string' ? details.sshdMode : null;
                const scm = Array.isArray(details.scmEventIds)
                  ? details.scmEventIds.filter((n) => typeof n === 'number' || typeof n === 'string')
                  : [];
                const probe = typeof details.foregroundProbe === 'string' ? details.foregroundProbe : null;
                const fallback = Boolean(details.fallbackRunning);
                if (!diag && !mode && scm.length === 0 && !probe && !fallback) return null;
                return (
                  <div
                    style={{
                      width: '100%',
                      fontSize: 11,
                      color: '#7c2d12',
                      background: '#fff7ed',
                      border: '1px solid #fed7aa',
                      borderRadius: 8,
                      padding: '6px 8px',
                      display: 'grid',
                      gap: 3,
                    }}
                  >
                    {mode && (
                      <div>
                        <strong>sshdMode:</strong> {mode}
                        {fallback ? ' (loopback fallback active)' : ''}
                      </div>
                    )}
                    {scm.length > 0 && (
                      <div>
                        <strong>SCM Events:</strong> {scm.join(', ')}
                      </div>
                    )}
                    {probe && (
                      <div style={{ wordBreak: 'break-word' }}>
                        <strong>probe:</strong> {probe.length > 180 ? `${probe.slice(0, 180)}…` : probe}
                      </div>
                    )}
                    {diag && (
                      <div style={{ wordBreak: 'break-word' }}>
                        <strong>diagnosticError:</strong>{' '}
                        {diag.length > 280 ? `${diag.slice(0, 280)}…` : diag}
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          );
        })()}

      {confirmSpec && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={`remote-cmd-title-${boothId}`}
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            zIndex: 1000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
          onClick={() => {
            if (!submitting) setConfirmSpec(null);
          }}
        >
          <div
            className="card"
            style={{
              width: '100%',
              maxWidth: 460,
              padding: 18,
              display: 'grid',
              gap: 12,
              background: '#fff',
              boxShadow: '0 20px 50px rgba(15, 23, 42, 0.28)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="between" style={{ alignItems: 'flex-start', gap: 10 }}>
              <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                <AlertTriangle size={18} color={confirmSpec.accentColor} />
                <h3 id={`remote-cmd-title-${boothId}`} style={{ margin: 0, fontSize: 16 }}>
                  {confirmSpec.modalTitle}
                </h3>
              </div>
              <button
                type="button"
                className="sm secondary"
                aria-label="ปิดหน้าต่างยืนยัน"
                onClick={() => setConfirmSpec(null)}
                disabled={submitting}
              >
                <X size={14} />
              </button>
            </div>

            <div
              style={{
                background: confirmSpec.accentBg,
                border: `1px solid ${confirmSpec.accentBorder}`,
                color: confirmSpec.accentColor,
                borderRadius: 10,
                padding: '10px 12px',
                fontSize: 13,
              }}
            >
              <div>
                <strong>เครื่องตู้เป้าหมาย:</strong> {boothName} (<code>{boothId}</code>)
              </div>
              <div style={{ marginTop: 4 }}>{confirmSpec.description}</div>
            </div>

            <ul
              style={{ margin: 0, paddingLeft: 18, fontSize: 13, color: '#334155', display: 'grid', gap: 6 }}
            >
              {confirmSpec.bullets.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>

            {errorMsg && (
              <div
                style={{
                  background: '#fee2e2',
                  border: '1px solid #fca5a5',
                  color: '#991b1b',
                  borderRadius: 8,
                  padding: '8px 10px',
                  fontSize: 12,
                }}
              >
                {errorMsg}
              </div>
            )}

            <div className="row" style={{ justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                className="secondary"
                onClick={() => setConfirmSpec(null)}
                disabled={submitting}
              >
                ยกเลิก
              </button>
              <button type="button" onClick={handleConfirm} disabled={submitting}>
                {submitting ? (
                  <>
                    <Loader2 size={14} className="spin" /> กำลังส่งคำสั่ง...
                  </>
                ) : (
                  <>
                    <CheckCircle2 size={14} /> ยืนยันสั่งทำงาน
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
