import { useState } from 'react';
import { Check, Copy, ExternalLink, Globe, Terminal, Wrench } from 'lucide-react';
import { formatLastSshdHealSummary, getCfTunnelDisplayErrors } from '../../../shared/cfTunnelDisplay';
import type { CloudflareTunnelStatus } from '../../../shared/types';

function extractHostname(rawUrl: string | null): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return rawUrl.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  }
}

export function buildCfRemoteCommand(cf: CloudflareTunnelStatus): { label: string; command: string } | null {
  if (!cf.remoteUrl) return null;
  const host = extractHostname(cf.remoteUrl);
  if (!host) return null;
  if (cf.remoteProtocol === 'rdp') {
    return {
      label: 'คำสั่ง RDP',
      command: `cloudflared access rdp --hostname ${host} --url rdp://127.0.0.1:13389`,
    };
  }
  const rawUser = typeof cf.remoteSshUser === 'string' ? cf.remoteSshUser.trim() : '';
  const safeUser = /^[a-zA-Z0-9._ -]{1,64}$/.test(rawUser) ? rawUser : '';
  const target = safeUser
    ? safeUser.includes(' ')
      ? `-l "${safeUser}" ${host}`
      : `${safeUser}@${host}`
    : host;
  const proxySubcmd = cf.remoteProtocol === 'tcp' ? 'tcp' : 'ssh';
  return {
    label: cf.remoteProtocol === 'tcp' ? 'คำสั่ง TCP' : 'คำสั่ง SSH',
    command: `ssh -o ProxyCommand="cloudflared access ${proxySubcmd} --hostname ${host}" ${target}`,
  };
}

function cfModeLabel(mode: CloudflareTunnelStatus['mode']): string {
  switch (mode) {
    case 'service':
      return 'Windows Service';
    case 'named':
      return 'Named Tunnel';
    case 'quick':
      return 'Quick Tunnel';
    case 'stopped':
      return 'หยุดทำงาน';
    default:
      return 'ไม่ได้ติดตั้ง';
  }
}

function ErrorLines({
  tunnelError,
  sshdError,
  healSummary,
  compact,
}: {
  tunnelError: string | null;
  sshdError: string | null;
  healSummary: string | null;
  compact?: boolean;
}) {
  if (!tunnelError && !sshdError && !healSummary) return null;
  const fontSize = compact ? 10.5 : 11.5;
  return (
    <div style={{ display: 'grid', gap: 2, width: '100%' }}>
      {tunnelError && (
        <div style={{ fontSize, color: '#b91c1c', wordBreak: 'break-word' }} title={tunnelError}>
          <strong>tunnel:</strong>{' '}
          {tunnelError.length > (compact ? 80 : 160)
            ? `${tunnelError.slice(0, compact ? 80 : 160)}…`
            : tunnelError}
        </div>
      )}
      {sshdError && (
        <div style={{ fontSize, color: '#9a3412', wordBreak: 'break-word' }} title={sshdError}>
          <strong>sshd:</strong>{' '}
          {sshdError.length > (compact ? 80 : 160) ? `${sshdError.slice(0, compact ? 80 : 160)}…` : sshdError}
        </div>
      )}
      {healSummary && (
        <div style={{ fontSize, color: '#7c2d12', wordBreak: 'break-word' }} title={healSummary}>
          <Wrench size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} />
          {healSummary}
        </div>
      )}
    </div>
  );
}

export function CfTunnelBadge({
  cf,
  compact = false,
}: {
  cf?: CloudflareTunnelStatus | null;
  compact?: boolean;
}) {
  const [copiedKey, setCopiedKey] = useState<'web' | 'remote' | null>(null);

  if (!cf || (!cf.installed && !cf.publicUrl && !cf.remoteUrl && !cf.sshdError && !cf.lastSshdHeal)) {
    return null;
  }

  const remoteCmd = buildCfRemoteCommand(cf);
  const { tunnelError, sshdError, lastSshdHeal } = getCfTunnelDisplayErrors(cf);
  const healSummary = formatLastSshdHealSummary(lastSshdHeal);
  const standaloneSshLive = Boolean(
    cf.remoteStandalone && cf.remoteUrl && cf.remoteMode !== 'stopped' && cf.remoteRunning !== false,
  );
  const sshdReady = cf.remoteSshdStatus === 'Running' && cf.remoteSshdMode !== 'managed_fallback';
  const sshdFallback = cf.remoteSshdMode === 'managed_fallback';
  const sshdBroken = Boolean(
    standaloneSshLive && cf.remoteSshdStatus && cf.remoteSshdStatus !== 'Running' && !sshdFallback,
  );
  const anyTunnelHealthy = Boolean(cf.running || standaloneSshLive);

  async function copyText(key: 'web' | 'remote', text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 2200);
    } catch {
      // ignore clipboard errors
    }
  }

  if (compact) {
    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4, alignItems: 'center' }}>
        {standaloneSshLive && (
          <span
            className="badge ok"
            style={{ fontSize: 11 }}
            title={`Tunnel 24/7 (${cf.remoteMode === 'named' ? 'Named Tunnel' : 'Quick Tunnel'}) — ไม่รวมสถานะ sshd`}
          >
            <Globe size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} />
            Tunnel 24/7
          </span>
        )}
        {sshdReady && (
          <span className="badge ok" style={{ fontSize: 11 }} title="Windows sshd Running + Port 22">
            <Terminal size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} />
            sshd ready
          </span>
        )}
        {sshdFallback && (
          <span
            className="badge warn"
            style={{ fontSize: 11 }}
            title={sshdError || tunnelError || 'sshd managed_fallback (loopback -D) — Windows service ยังพัง'}
          >
            <Terminal size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} />
            sshd [WARN] fallback
          </span>
        )}
        {sshdBroken && (
          <span
            className="badge"
            style={{ fontSize: 11, background: '#fee2e2', color: '#991b1b' }}
            title={sshdError || `sshd: ${cf.remoteSshdStatus}`}
          >
            <Terminal size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} />
            sshd {cf.remoteSshdStatus}
          </span>
        )}
        {(cf.running || cf.publicUrl || !standaloneSshLive) && (
          <span className={`badge ${cf.running ? 'ok' : 'warn'}`} style={{ fontSize: 11 }}>
            <Globe size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} />
            CF {cf.running ? cfModeLabel(cf.mode) : 'หยุดอยู่'}
          </span>
        )}
        {cf.publicUrl && (
          <a
            href={cf.publicUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="badge"
            style={{ fontSize: 11, textDecoration: 'none', color: '#0f766e', background: '#f0fdfa' }}
            title={`เปิดดูหน้าตู้ออนไลน์ (${cf.publicUrl})`}
          >
            <ExternalLink size={10} style={{ verticalAlign: 'middle', marginRight: 3 }} />
            ดูหน้าตู้
          </a>
        )}
        {remoteCmd && (
          <button
            type="button"
            className="sm secondary"
            style={{ fontSize: 11, padding: '2px 7px', minHeight: 'auto' }}
            title={remoteCmd.command}
            onClick={() => void copyText('remote', remoteCmd.command)}
          >
            {copiedKey === 'remote' ? <Check size={10} /> : <Terminal size={10} />}{' '}
            {copiedKey === 'remote'
              ? 'คัดลอกแล้ว'
              : cf.remoteSshUser
                ? `${remoteCmd.label} (${cf.remoteSshUser})`
                : remoteCmd.label}
          </button>
        )}
        <ErrorLines tunnelError={tunnelError} sshdError={sshdError} healSummary={healSummary} compact />
      </div>
    );
  }

  return (
    <div
      style={{
        background: anyTunnelHealthy ? '#f0fdfa' : '#fffbeb',
        border: `1px solid ${anyTunnelHealthy ? '#99f6e4' : '#fde68a'}`,
        borderRadius: 10,
        padding: '10px 12px',
        display: 'grid',
        gap: 6,
        fontSize: 12.5,
      }}
    >
      <div className="between" style={{ gap: 8, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, flexWrap: 'wrap' }}>
          <Globe size={14} color={anyTunnelHealthy ? '#0f766e' : '#b45309'} />
          <span>Cloudflare Tunnel</span>
          {standaloneSshLive && (
            <span className="badge ok" style={{ fontSize: 11 }}>
              Tunnel 24/7 ({cf.remoteMode === 'named' ? 'Named Tunnel' : 'Quick Tunnel'})
            </span>
          )}
          {sshdReady && (
            <span className="badge ok" style={{ fontSize: 11 }}>
              sshd ready
            </span>
          )}
          {sshdFallback && (
            <span className="badge warn" style={{ fontSize: 11 }} title={sshdError || undefined}>
              sshd [WARN] fallback
            </span>
          )}
          {sshdBroken && (
            <span className="badge" style={{ fontSize: 11, background: '#fee2e2', color: '#991b1b' }}>
              sshd {cf.remoteSshdStatus}
            </span>
          )}
          {(cf.running || cf.publicUrl || !standaloneSshLive) && (
            <span className={`badge ${cf.running ? 'ok' : 'warn'}`} style={{ fontSize: 11 }}>
              {cf.running ? `หน้าตู้ออนไลน์ (${cfModeLabel(cf.mode)})` : `หน้าตู้: ${cfModeLabel(cf.mode)}`}
            </span>
          )}
        </div>
        {cf.serviceStatus && (
          <span className="muted" style={{ fontSize: 11 }}>
            Service: {cf.serviceStatus}
          </span>
        )}
      </div>

      {cf.publicUrl && (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <a
            href={cf.publicUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              color: '#0f766e',
              fontWeight: 600,
              fontSize: 12,
              textDecoration: 'underline',
              wordBreak: 'break-all',
            }}
          >
            <ExternalLink size={12} style={{ verticalAlign: 'middle', marginRight: 4 }} />
            {cf.publicUrl}
          </a>
          <button
            type="button"
            className="sm secondary"
            style={{ fontSize: 11, padding: '3px 8px', minHeight: 'auto' }}
            onClick={() => void copyText('web', cf.publicUrl!)}
          >
            {copiedKey === 'web' ? <Check size={11} /> : <Copy size={11} />}{' '}
            {copiedKey === 'web' ? 'คัดลอกแล้ว' : 'คัดลอกลิงก์'}
          </button>
        </div>
      )}

      {remoteCmd && (
        <div style={{ display: 'grid', gap: 5 }}>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <code style={{ fontSize: 11, color: '#334155', wordBreak: 'break-all' }}>
              {cf.remoteSshUser ? `${cf.remoteSshUser}@` : ''}
              {extractHostname(cf.remoteUrl)} ({(cf.remoteProtocol || 'ssh').toUpperCase()}
              {cf.remoteSshdStatus
                ? ` · sshd: ${cf.remoteSshdStatus}${cf.remoteSshdMode ? `/${cf.remoteSshdMode}` : ''}`
                : ''}
              )
            </code>
            {cf.remoteSshUser && (
              <span className="badge" style={{ fontSize: 11, background: '#e2e8f0', color: '#0f172a' }}>
                User: {cf.remoteSshUser}
              </span>
            )}
            <button
              type="button"
              className="sm secondary"
              style={{ fontSize: 11, padding: '3px 8px', minHeight: 'auto' }}
              title={remoteCmd.command}
              onClick={() => void copyText('remote', remoteCmd.command)}
            >
              {copiedKey === 'remote' ? <Check size={11} /> : <Terminal size={11} />}{' '}
              {copiedKey === 'remote' ? 'คัดลอกคำสั่งแล้ว' : `คัดลอก${remoteCmd.label}`}
            </button>
          </div>
          <code
            style={{
              fontSize: 11,
              color: '#0f172a',
              background: '#e2e8f0',
              padding: '4px 7px',
              borderRadius: 6,
              wordBreak: 'break-all',
              display: 'block',
            }}
          >
            {remoteCmd.command}
          </code>
        </div>
      )}

      <ErrorLines tunnelError={tunnelError} sshdError={sshdError} healSummary={healSummary} />
    </div>
  );
}
