import { KeyRound, Plus, Power } from 'lucide-react';
import { CfTunnelBadge } from '../CfTunnelBadge';
import { RemoteRemediationBar } from '../RemoteRemediationBar';
import type { BoothHardwareStatus, RemoteCommandRecord } from '../../../../shared/types';

export interface BoothListPanelBooth {
  id: string;
  name: string;
  location?: string;
  enabled: boolean;
  ownerName?: string | null;
  ownerEmail?: string | null;
  hardwareStatus?: BoothHardwareStatus;
  latestRemoteCommand?: RemoteCommandRecord | null;
}

export interface BoothListPanelProps<T extends BoothListPanelBooth = BoothListPanelBooth> {
  booths: T[];
  selectedScope: string;
  isSuperAdmin: boolean;
  busy: boolean;
  switchScope: (scope: string) => void;
  setActiveSubTab: (tab: 'booths' | 'branding' | 'welcome' | 'hardware' | 'security') => void;
  rotateToken: (b: T) => void | Promise<void>;
  toggleBooth: (b: T) => void | Promise<void>;
  loadAll: () => void | Promise<void>;
  setNotice: (msg: string | null) => void;
  onOpenRegisterModal: () => void;
}

export function BoothListPanel<T extends BoothListPanelBooth>({
  booths,
  selectedScope,
  isSuperAdmin,
  busy,
  switchScope,
  setActiveSubTab,
  rotateToken,
  toggleBooth,
  loadAll,
  setNotice,
  onOpenRegisterModal,
}: BoothListPanelProps<T>) {
  return (
    <div className="card">
      <div className="between" style={{ marginBottom: 12 }}>
        <div>
          <h2 style={{ marginBottom: 2 }}>
            {isSuperAdmin ? `รายการเครื่องบูธ (${booths.length})` : `เครื่องบูธของฉัน (${booths.length})`}
          </h2>
          <span className="muted">
            เลือก &quot;ตั้งค่าธีมเครื่องนี้&quot; เพื่อปรับแบรนด์ กล้อง ปริ้นเตอร์ และ PDPA แยกแต่ละเครื่อง
          </span>
        </div>
      </div>

      <div className="grid-2">
        {booths.map((b) => (
          <div
            key={b.id}
            style={{
              border: '1px solid var(--border)',
              borderRadius: 12,
              padding: 14,
              display: 'grid',
              gap: 10,
              background: selectedScope === b.id ? '#f0fdfa' : '#fff',
            }}
          >
            <div className="between">
              <div>
                <strong>{b.name}</strong> <code style={{ marginLeft: 4 }}>{b.id}</code>
                {b.location && (
                  <div className="muted" style={{ fontSize: 12 }}>
                    จุดตั้ง: {b.location}
                  </div>
                )}
                {isSuperAdmin && b.ownerName && (
                  <div className="muted" style={{ fontSize: 11 }}>
                    เจ้าของ: {b.ownerName} ({b.ownerEmail})
                  </div>
                )}
              </div>
              <span className={`badge ${b.enabled ? 'ok' : 'danger'}`}>
                {b.enabled ? 'เปิดใช้งาน' : 'ปิดใช้งาน'}
              </span>
            </div>
            <CfTunnelBadge cf={b.hardwareStatus?.cloudflareTunnel} />
            <RemoteRemediationBar
              boothId={b.id}
              boothName={b.name}
              latestCommand={b.latestRemoteCommand}
              lastDiagnostics={b.hardwareStatus?.lastDiagnostics}
              cloudflareTunnel={b.hardwareStatus?.cloudflareTunnel}
              onCommandQueued={() => {
                setNotice(`ส่งคำสั่งซ่อมบำรุงไปยังเครื่อง ${b.name} เรียบร้อยแล้ว (กำลังติดตามสถานะอัตโนมัติ...)`);
                void loadAll();
              }}
              onCommandCompleted={(cmd) => {
                setNotice(
                  cmd.status === 'succeeded'
                    ? `คำสั่งซ่อมบำรุงเครื่อง ${b.name} สำเร็จแล้ว${cmd.summary ? `: ${cmd.summary}` : ''}`
                    : `คำสั่งซ่อมบำรุงเครื่อง ${b.name} ไม่สำเร็จ${cmd.summary ? `: ${cmd.summary}` : ''}`,
                );
                void loadAll();
              }}
            />
            <div className="row">
              <button
                type="button"
                className="sm"
                onClick={() => {
                  switchScope(b.id);
                  setActiveSubTab('branding');
                }}
              >
                ตั้งค่าธีมเครื่องนี้
              </button>
              <button type="button" className="sm secondary" onClick={() => rotateToken(b)} disabled={busy}>
                <KeyRound size={12} /> Rotate Token
              </button>
              <button
                type="button"
                className={`sm ${b.enabled ? 'danger' : 'secondary'}`}
                onClick={() => toggleBooth(b)}
                disabled={busy}
              >
                <Power size={12} /> {b.enabled ? 'ปิดใช้งาน' : 'เปิดใช้งาน'}
              </button>
            </div>
          </div>
        ))}
        {booths.length === 0 && (
          <div className="chart-empty" style={{ gridColumn: '1 / -1', flexDirection: 'column', gap: 10 }}>
            <span>ยังไม่มีเครื่องบูธในระบบ</span>
            <button type="button" onClick={onOpenRegisterModal}>
              <Plus size={14} /> {isSuperAdmin ? 'ลงทะเบียนเครื่องแรก' : 'ผูกเครื่องบูธด้วยรหัสเปิดใช้งาน'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
