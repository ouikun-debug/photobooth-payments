import { FormEvent, useCallback, useEffect, useState } from 'react';
import { CheckCircle2, CloudUpload, Copy, Download, RefreshCw, Trash2 } from 'lucide-react';
import { adminApi } from '../api';
import { formatDateTimeTh } from '../../../shared/format';
import type { AuthRole } from '../../../shared/types';

interface ReleaseRecord {
  id: string;
  platform: string;
  channel: 'stable' | 'beta';
  version: string;
  commitSha: string | null;
  sha256: string;
  sizeBytes: number;
  fileName: string;
  releaseNotes: string;
  minNodeVersion: string;
  isLatest: boolean;
  createdAt: string;
}

interface ReleasesResponse {
  releases: ReleaseRecord[];
  latestByChannel: {
    stable: ReleaseRecord | null;
    beta: ReleaseRecord | null;
  };
  installCommand: string;
}

interface BoothFleetRow {
  id: string;
  name: string;
  enabled: boolean;
  releaseChannel: 'stable' | 'beta';
  targetReleaseId: string | null;
  last_seen_at: string | null;
  hardwareStatus?: {
    bridgeVersion?: string;
    cameraReady?: boolean;
    printerReady?: boolean;
  };
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function ReleasesTab({ role }: { role: AuthRole }) {
  const isSuperAdmin = role === 'superadmin';
  const [data, setData] = useState<ReleasesResponse | null>(null);
  const [booths, setBooths] = useState<BoothFleetRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Upload form state
  const [version, setVersion] = useState('1.0.0');
  const [channel, setChannel] = useState<'stable' | 'beta'>('stable');
  const [commitSha, setCommitSha] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');
  const [zipFile, setZipFile] = useState<File | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [relRes, boothList] = await Promise.all([
        adminApi<ReleasesResponse>('/api/admin/releases'),
        adminApi<BoothFleetRow[]>('/api/admin/booths'),
      ]);
      setData(relRes);
      setBooths(boothList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูล Release ไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function handleUpload(e: FormEvent) {
    e.preventDefault();
    if (!zipFile) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      const buf = await zipFile.arrayBuffer();
      const res = await fetch('/api/admin/releases', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/zip',
          'X-Release-Version': version.trim(),
          'X-Release-Channel': channel,
          'X-Release-Commit': commitSha.trim(),
          'X-Release-Notes': encodeURIComponent(releaseNotes.trim()),
        },
        body: buf,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      setNotice(
        `อัปโหลด Release v${json.release.version} (${json.release.channel}) สำเร็จ (SHA-256: ${json.release.sha256.slice(0, 12)}...)`,
      );
      setZipFile(null);
      setReleaseNotes('');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปโหลด Release ไม่สำเร็จ');
    } finally {
      setUploading(false);
    }
  }

  async function promoteRelease(id: string) {
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/releases/${encodeURIComponent(id)}/promote`, { method: 'POST' });
      setNotice('ตั้งเป็นเวอร์ชันล่าสุดของ Channel แล้ว');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เปลี่ยนเวอร์ชันล่าสุดไม่สำเร็จ');
    }
  }

  async function deleteRelease(id: string) {
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/releases/${encodeURIComponent(id)}`, { method: 'DELETE' });
      setNotice('ลบไฟล์ Release เก่าแล้ว');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลบ Release ไม่สำเร็จ');
    }
  }

  async function updateBoothChannel(boothId: string, nextChannel: 'stable' | 'beta') {
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/booths/${encodeURIComponent(boothId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ releaseChannel: nextChannel }),
      });
      setNotice(`ตั้งช่องอัปเดตของ ${boothId} เป็น ${nextChannel} แล้ว`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เปลี่ยน Channel ไม่สำเร็จ');
    }
  }

  async function triggerBoothUpdate(boothId: string, clear = false) {
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/booths/${encodeURIComponent(boothId)}/trigger-update`, {
        method: 'POST',
        body: JSON.stringify(clear ? { clear: true } : {}),
      });
      setNotice(
        clear
          ? `ยกเลิกคำสั่งรออัปเดตของ ${boothId} แล้ว`
          : `ส่งสัญญาณแจ้งอัปเดตให้ ${boothId} แล้ว (รัน Update-PhotoBooth.bat บนเครื่องตู้เพื่อดึงเวอร์ชันล่าสุด)`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ส่งคำสั่งอัปเดตไม่สำเร็จ');
    }
  }

  const installCmd = data?.installCommand || `irm ${window.location.origin}/install.ps1 | iex`;

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      <div className="card stack">
        <div className="between">
          <div>
            <h2 style={{ margin: 0 }}>ติดตั้งตู้ Windows ใหม่ด้วยคำสั่งเดียว (Domain One-Line Installer)</h2>
            <p className="muted" style={{ margin: '4px 0 0' }}>
              รันใน PowerShell บนเครื่อง Windows 10/11 เปล่าได้ทันที — ไม่ต้องติดตั้ง Git และไม่ใช้บัญชี Cloudflare ของเรา
            </p>
          </div>
          <button type="button" className="secondary sm" onClick={loadAll} disabled={loading}>
            <RefreshCw size={14} /> รีเฟรช
          </button>
        </div>

        <div className="row">
          <input readOnly value={installCmd} style={{ flex: 1, fontFamily: 'monospace' }} />
          <button
            type="button"
            onClick={async () => {
              await navigator.clipboard.writeText(installCmd).catch(() => {});
              setCopiedCmd(true);
              setTimeout(() => setCopiedCmd(false), 2500);
            }}
          >
            <Copy size={14} /> {copiedCmd ? 'คัดลอกแล้ว' : 'คัดลอกคำสั่ง'}
          </button>
        </div>
        <div className="muted">
          สคริปต์จะถาม <code>BOOTH_ID</code> + <code>BOOTH_TOKEN</code> (สิทธิ์เฉพาะเครื่องเดียว), ดึงไฟล์ ZIP
          จากโดเมนนี้พร้อมตรวจ SHA-256, ติดตั้ง Node.js 22 ให้อัตโนมัติ และมี <code>Setup-CustomerCloudflare.bat</code>{' '}
          สำหรับกรณีลูกค้าต้องการผูก Cloudflare Tunnel ของตัวเองแยกขาด
        </div>
      </div>

      <div className={isSuperAdmin ? 'grid-split' : 'stack'}>
        {isSuperAdmin && (
          <div className="card">
            <h2>อัปโหลด Windows Release (.zip)</h2>
            <form onSubmit={handleUpload} className="stack">
              <div className="grid-2">
                <div className="field">
                  <label>เวอร์ชัน (SemVer)</label>
                  <input
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                    placeholder="เช่น 1.1.0"
                    required
                  />
                </div>
                <div className="field">
                  <label>Channel</label>
                  <select value={channel} onChange={(e) => setChannel(e.target.value as 'stable' | 'beta')}>
                    <option value="stable">stable (ตู้ใช้งานจริง)</option>
                    <option value="beta">beta (ตู้ทดสอบ)</option>
                  </select>
                </div>
              </div>

              <div className="field">
                <label>Git Commit SHA (ไม่บังคับ)</label>
                <input
                  value={commitSha}
                  onChange={(e) => setCommitSha(e.target.value)}
                  placeholder="เช่น 06534ce"
                />
              </div>

              <div className="field">
                <label>Release Notes</label>
                <textarea
                  rows={2}
                  value={releaseNotes}
                  onChange={(e) => setReleaseNotes(e.target.value)}
                  placeholder="สรุปสิ่งเปลี่ยนแปลงในเวอร์ชันนี้"
                />
              </div>

              <div className="field">
                <label>ไฟล์ photobooth-windows-booth.zip (สร้างจาก npm run pack:windows)</label>
                <input
                  type="file"
                  accept=".zip,application/zip"
                  onChange={(e) => setZipFile(e.target.files?.[0] || null)}
                  required
                />
              </div>

              <button type="submit" disabled={uploading || !zipFile || !version.trim()}>
                <CloudUpload size={15} /> {uploading ? 'กำลังอัปโหลดและคำนวณ SHA-256...' : 'เผยแพร่ Release ใหม่'}
              </button>
            </form>
          </div>
        )}

        <div className="card">
          <h2>รายการ Release ที่เผยแพร่ ({data?.releases.length || 0})</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>เวอร์ชัน</th>
                  <th>Channel</th>
                  <th>ขนาด</th>
                  <th>SHA-256</th>
                  <th>เผยแพร่เมื่อ</th>
                  {isSuperAdmin && <th>จัดการ</th>}
                </tr>
              </thead>
              <tbody>
                {(data?.releases || []).map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>v{r.version}</strong>
                      {r.commitSha && <span className="muted"> ({r.commitSha})</span>}
                      {r.isLatest && (
                        <>
                          {' '}
                          <span className="badge ok">Latest</span>
                        </>
                      )}
                      {r.releaseNotes && <div className="muted">{r.releaseNotes}</div>}
                    </td>
                    <td>
                      <code>{r.channel}</code>
                    </td>
                    <td>{formatBytes(r.sizeBytes)}</td>
                    <td>
                      <code title={r.sha256}>{r.sha256.slice(0, 12)}...</code>
                    </td>
                    <td>{formatDateTimeTh(r.createdAt)}</td>
                    {isSuperAdmin && (
                      <td>
                        <div className="row">
                          {!r.isLatest && (
                            <>
                              <button
                                type="button"
                                className="sm secondary"
                                onClick={() => promoteRelease(r.id)}
                              >
                                <CheckCircle2 size={12} /> ตั้งเป็น Latest
                              </button>
                              <button type="button" className="sm danger" onClick={() => deleteRelease(r.id)}>
                                <Trash2 size={12} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
                {data && data.releases.length === 0 && (
                  <tr>
                    <td colSpan={isSuperAdmin ? 6 : 5} className="muted">
                      ยังไม่มี Release บนเซิร์ฟเวอร์ — อัปโหลดจากฟอร์มซ้ายมือ หรือรัน <code>npm run release:publish</code>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>สถานะเวอร์ชันเครื่องบูธทั้งหมด ({booths.length} เครื่อง)</h2>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>เครื่องบูธ</th>
                <th>Channel</th>
                <th>เวอร์ชันที่ติดตั้งอยู่</th>
                <th>เวอร์ชันล่าสุดของ Channel</th>
                <th>สถานะอัปเดต</th>
                <th>ควบคุม OTA</th>
              </tr>
            </thead>
            <tbody>
              {booths.map((b) => {
                const latest = data?.latestByChannel[b.releaseChannel] || null;
                const installed = b.hardwareStatus?.bridgeVersion || 'ยังไม่รายงาน';
                const expectedTag = latest
                  ? latest.commitSha
                    ? `${latest.version}+${latest.commitSha}`
                    : latest.version
                  : null;
                const isCurrent = Boolean(
                  latest &&
                  (installed === expectedTag ||
                    installed === latest.version ||
                    installed.startsWith(`${latest.version}+${latest.commitSha || ''}`)),
                );
                return (
                  <tr key={b.id}>
                    <td>
                      <strong>{b.name}</strong> <span className="muted">({b.id})</span>
                    </td>
                    <td>
                      <select
                        value={b.releaseChannel}
                        onChange={(e) => updateBoothChannel(b.id, e.target.value as 'stable' | 'beta')}
                      >
                        <option value="stable">stable</option>
                        <option value="beta">beta</option>
                      </select>
                    </td>
                    <td>
                      <code>{installed}</code>
                    </td>
                    <td>
                      {latest ? (
                        <code>
                          v{latest.version}
                          {latest.commitSha ? `+${latest.commitSha}` : ''}
                        </code>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      {b.targetReleaseId ? (
                        <span className="badge warn">รอเครื่องดึงอัปเดต</span>
                      ) : !latest ? (
                        <span className="badge">ยังไม่มี Release</span>
                      ) : isCurrent ? (
                        <span className="badge ok">ล่าสุดแล้ว</span>
                      ) : (
                        <span className="badge warn">มีเวอร์ชันใหม่</span>
                      )}
                    </td>
                    <td>
                      <div className="row">
                        {latest && (
                          <button
                            type="button"
                            className="sm"
                            onClick={() => triggerBoothUpdate(b.id, false)}
                          >
                            <Download size={12} /> แจ้งอัปเดต
                          </button>
                        )}
                        {b.targetReleaseId && (
                          <button
                            type="button"
                            className="sm secondary"
                            onClick={() => triggerBoothUpdate(b.id, true)}
                          >
                            ยกเลิก
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {booths.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">
                    ยังไม่มีเครื่องบูธที่ลงทะเบียน
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
