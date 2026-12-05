import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Database, Download, HardDrive, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { adminApi } from '../api';
import { formatDateTimeTh } from '../../../shared/format';

interface StorageResponse {
  filesystem: {
    totalBytes: number;
    usedBytes: number;
    freeBytes: number;
    usedPercent: number;
  } | null;
  media: {
    sessions: { files: number; bytes: number };
    branding: { files: number; bytes: number };
    frames: { files: number; bytes: number };
    totalFiles: number;
    totalBytes: number;
  };
  activeMediaSessions: number;
  releases: { files: number; bytes: number };
  database: {
    mainBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
  };
  backups: {
    count: number;
    totalBytes: number;
    retentionCount: number;
    items: Array<{
      fileName: string;
      sizeBytes: number;
      createdAt: string;
    }>;
  };
  policy: {
    maxMediaGb: number;
    maxMediaBytes: number;
    backupIntervalHours: number;
  };
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function StorageBackupsTab() {
  const [data, setData] = useState<StorageResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [olderThanDays, setOlderThanDays] = useState('14');
  const [cleanOrphans, setCleanOrphans] = useState(true);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await adminApi<StorageResponse>('/api/admin/storage');
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลพื้นที่จัดเก็บไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function runPurge(e: FormEvent) {
    e.preventDefault();
    const days = Number(olderThanDays);
    if (
      !window.confirm(
        `ยืนยันลบไฟล์ภาพลูกค้าที่เก่ากว่า ${days} วัน${cleanOrphans ? ' และกวาดไฟล์ขยะที่ไม่ได้ใช้งาน' : ''}?\n(ข้อมูลยอดขายและออเดอร์ในฐานข้อมูลจะไม่ถูกลบ)`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi<{
        sessionsCleared: number;
        filesDeleted: number;
        orphansDeleted: number;
        bytesFreed: number;
      }>('/api/admin/storage/purge', {
        method: 'POST',
        body: JSON.stringify({ olderThanDays: days, cleanOrphans }),
      });
      setNotice(
        `เคลียร์ภาพเรียบร้อย: ล้าง ${res.sessionsCleared} รอบถ่าย (${res.filesDeleted} ไฟล์) + ไฟล์ขยะ ${res.orphansDeleted} ไฟล์ — คืนพื้นที่ ${formatBytes(res.bytesFreed)}`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เคลียร์ไฟล์ภาพไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function createBackupNow() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi<{ backup: { fileName: string; sizeBytes: number } }>('/api/admin/backups', {
        method: 'POST',
      });
      setNotice(`สำรองฐานข้อมูลสำเร็จ: ${res.backup.fileName} (${formatBytes(res.backup.sizeBytes)})`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'สำรองฐานข้อมูลไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function deleteBackup(fileName: string) {
    if (!window.confirm(`ต้องการลบไฟล์สำรอง ${fileName} ใช่หรือไม่?`)) return;
    setBusy(true);
    setError(null);
    try {
      await adminApi(`/api/admin/backups/${encodeURIComponent(fileName)}`, { method: 'DELETE' });
      setNotice(`ลบไฟล์สำรอง ${fileName} แล้ว`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลบไฟล์สำรองไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  const fsPct = data?.filesystem?.usedPercent ?? 0;
  const mediaQuotaPct = data?.policy.maxMediaBytes
    ? Math.min(100, Math.round(((data.media.sessions.bytes || 0) / data.policy.maxMediaBytes) * 1000) / 10)
    : 0;

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      <div className="card stack">
        <div className="between">
          <div>
            <h2 style={{ marginBottom: 4 }}>
              <HardDrive size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              สถานะพื้นที่ดิสก์และโควต้าไฟล์ภาพ (Storage Guard)
            </h2>
            <span className="muted">
              ระบบลบภาพหมดอายุทุก 5 นาที และจำกัดเพดานภาพลูกค้าสูงสุดอัตโนมัติ (FIFO) ที่{' '}
              <strong>{data?.policy.maxMediaGb ?? 150} GB</strong> เพื่อป้องกันดิสก์เต็ม
            </span>
          </div>
          <button type="button" className="sm secondary" onClick={loadAll} disabled={loading}>
            <RefreshCw size={12} /> รีเฟรช
          </button>
        </div>

        {data?.filesystem && (
          <div className="stack" style={{ gap: 6 }}>
            <div className="between" style={{ fontSize: 13 }}>
              <span>
                ดิสก์เซิร์ฟเวอร์ทั้งหมด: ใช้ไป <strong>{formatBytes(data.filesystem.usedBytes)}</strong> /{' '}
                {formatBytes(data.filesystem.totalBytes)} (ว่าง{' '}
                <strong>{formatBytes(data.filesystem.freeBytes)}</strong>)
              </span>
              <span className={`badge ${fsPct >= 90 ? 'danger' : fsPct >= 75 ? 'warn' : 'ok'}`}>
                ใช้ไป {fsPct}%
              </span>
            </div>
            <div
              style={{
                height: 10,
                borderRadius: 999,
                background: '#e2e8f0',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${Math.min(100, fsPct)}%`,
                  height: '100%',
                  background: fsPct >= 90 ? '#ef4444' : fsPct >= 75 ? '#f59e0b' : '#10b981',
                }}
              />
            </div>
          </div>
        )}

        <div className="grid-4">
          <div className="kpi">
            <div className="kpi-label">ภาพลูกค้า (/media/sessions)</div>
            <div className="kpi-val">{formatBytes(data?.media.sessions.bytes || 0)}</div>
            <div className="muted">
              {data?.activeMediaSessions || 0} รอบถ่าย · {data?.media.sessions.files || 0} ไฟล์ ({mediaQuotaPct}
              % ของเพดาน)
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-label">กรอบรูป &amp; ธีม (frames/branding)</div>
            <div className="kpi-val">
              {formatBytes((data?.media.frames.bytes || 0) + (data?.media.branding.bytes || 0))}
            </div>
            <div className="muted">
              {(data?.media.frames.files || 0) + (data?.media.branding.files || 0)} ไฟล์
            </div>
          </div>
          <div className="kpi">
            <div className="kpi-label">Windows Releases (.zip)</div>
            <div className="kpi-val">{formatBytes(data?.releases.bytes || 0)}</div>
            <div className="muted">{data?.releases.files || 0} เวอร์ชัน</div>
          </div>
          <div className="kpi">
            <div className="kpi-label">SQLite DB + Backups</div>
            <div className="kpi-val">{formatBytes(data?.database.totalBytes || 0)}</div>
            <div className="muted">
              Backup {data?.backups.count || 0} ไฟล์ ({formatBytes(data?.backups.totalBytes || 0)})
            </div>
          </div>
        </div>
      </div>

      <div className="grid-split">
        <div className="card">
          <h2>
            <ShieldAlert size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
            ล้างไฟล์ภาพด่วน (Manual Purge)
          </h2>
          <p className="muted" style={{ marginTop: 0 }}>
            ใช้ลบไฟล์ภาพลูกค้าเก่าก่อนกำหนดเมื่อพื้นที่เหลือน้อย{' '}
            <strong>(ประวัติยอดขาย ออเดอร์ และรายการชำระเงินจะยังอยู่ครบ 100%)</strong>
          </p>
          <form onSubmit={runPurge} className="stack">
            <div className="field">
              <label>ลบภาพลูกค้าที่เก่ากว่า (จำนวนวัน — ใส่ 0 เพื่อลบทั้งหมด)</label>
              <input
                type="number"
                min={0}
                max={3650}
                value={olderThanDays}
                onChange={(e) => setOlderThanDays(e.target.value)}
                required
              />
            </div>
            <label className="row" style={{ cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={cleanOrphans}
                onChange={(e) => setCleanOrphans(e.target.checked)}
              />
              <span>กวาดไฟล์ขยะ (Orphan Files) ที่ไม่มีอ้างอิงในฐานข้อมูลและเก่ากว่า 24 ชม. ด้วย</span>
            </label>
            <button type="submit" className="danger" disabled={busy}>
              <Trash2 size={14} /> {busy ? 'กำลังล้างไฟล์...' : 'ล้างไฟล์ภาพตามเงื่อนไข'}
            </button>
          </form>
        </div>

        <div className="card">
          <div className="between" style={{ marginBottom: 10 }}>
            <div>
              <h2 style={{ marginBottom: 4 }}>
                <Database size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                สำรองฐานข้อมูล SQLite (WAL-Safe Hot Backup)
              </h2>
              <span className="muted">
                สำรองอัตโนมัติทุก {data?.policy.backupIntervalHours ?? 24} ชม. · เก็บย้อนหลังล่าสุด{' '}
                {data?.backups.retentionCount ?? 14} ไฟล์
              </span>
            </div>
            <button type="button" className="sm" onClick={createBackupNow} disabled={busy}>
              <Database size={13} /> สำรองข้อมูลเดี๋ยวนี้
            </button>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>ชื่อไฟล์สำรอง</th>
                  <th>ขนาด</th>
                  <th>สร้างเมื่อ</th>
                  <th>จัดการ</th>
                </tr>
              </thead>
              <tbody>
                {(data?.backups.items || []).map((b) => (
                  <tr key={b.fileName}>
                    <td>
                      <code>{b.fileName}</code>
                    </td>
                    <td>{formatBytes(b.sizeBytes)}</td>
                    <td className="muted">{formatDateTimeTh(b.createdAt)}</td>
                    <td>
                      <div className="row">
                        <a
                          href={`/api/admin/backups/${encodeURIComponent(b.fileName)}/download`}
                          className="badge ok"
                          style={{ textDecoration: 'none', padding: '5px 9px' }}
                        >
                          <Download size={12} /> ดาวน์โหลด
                        </a>
                        <button
                          type="button"
                          className="sm danger"
                          onClick={() => deleteBackup(b.fileName)}
                          disabled={busy}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {data && data.backups.items.length === 0 && (
                  <tr>
                    <td colSpan={4} className="muted">
                      ยังไม่มีไฟล์สำรอง — กดปุ่ม &quot;สำรองข้อมูลเดี๋ยวนี้&quot; เพื่อสร้าง Snapshot แรกทันที
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
