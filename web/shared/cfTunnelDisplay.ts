import type { CloudflareTunnelStatus, LastSshdHealReport } from './types';

export interface CfTunnelDisplayErrors {
  /** Tunnel / cloudflared path error (not sshd). */
  tunnelError: string | null;
  /** OpenSSH / sshd path error. */
  sshdError: string | null;
  lastSshdHeal: LastSshdHealReport | null;
}

/**
 * Prefer split SSOT fields (`tunnelError` / `sshdError`). Only fall back to legacy
 * `error` when neither split field is present — never collapse sshd into tunnel.
 */
export function getCfTunnelDisplayErrors(
  cf: Pick<CloudflareTunnelStatus, 'error' | 'tunnelError' | 'sshdError' | 'lastSshdHeal'> | null | undefined,
): CfTunnelDisplayErrors {
  if (!cf) {
    return { tunnelError: null, sshdError: null, lastSshdHeal: null };
  }
  const tunnelSplit =
    typeof cf.tunnelError === 'string' && cf.tunnelError.trim() ? cf.tunnelError.trim() : null;
  const sshdSplit = typeof cf.sshdError === 'string' && cf.sshdError.trim() ? cf.sshdError.trim() : null;
  const legacy = typeof cf.error === 'string' && cf.error.trim() ? cf.error.trim() : null;
  return {
    tunnelError: tunnelSplit || (!sshdSplit && legacy ? legacy : null),
    sshdError: sshdSplit,
    lastSshdHeal: cf.lastSshdHeal ?? null,
  };
}

export function formatLastSshdHealSummary(heal: LastSshdHealReport | null | undefined): string | null {
  if (!heal) return null;
  const parts: string[] = [];
  parts.push(heal.ok ? 'heal ok' : 'heal failed');
  if (heal.sshdMode) parts.push(`mode=${heal.sshdMode}`);
  if (Array.isArray(heal.scmEventIds) && heal.scmEventIds.length > 0) {
    parts.push(`SCM ${heal.scmEventIds.join(',')}`);
  }
  if (heal.diagnosticError) {
    const diag =
      heal.diagnosticError.length > 160 ? `${heal.diagnosticError.slice(0, 160)}…` : heal.diagnosticError;
    parts.push(diag);
  }
  return parts.join(' · ');
}
