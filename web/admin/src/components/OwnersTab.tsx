import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Copy, KeyRound, Plus, Power, RefreshCw, Trash2, Users } from 'lucide-react';
import { adminApi } from '../api';
import { formatBaht, formatDateTimeTh } from '../../../shared/format';

interface ActivationCodeRow {
  id: string;
  code: string;
  note: string;
  maxBooths: number;
  usedBooths: number;
  ownerId: string | null;
  ownerEmail: string | null;
  ownerName: string | null;
  ownerShop: string | null;
  expiresAt: string | null;
  enabled: boolean;
  createdAt: string;
}

interface OwnerRow {
  id: string;
  email: string;
  displayName: string;
  shopName: string;
  phone: string;
  status: 'active' | 'suspended';
  boothCount: number;
  grossSatang: number;
  paidOrders: number;
  createdAt: string;
  lastLoginAt: string | null;
}

export function OwnersTab() {
  const [codes, setCodes] = useState<ActivationCodeRow[]>([]);
  const [owners, setOwners] = useState<OwnerRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // New Activation Code form
  const [note, setNote] = useState('');
  const [maxBooths, setMaxBooths] = useState('1');
  const [expiresDays, setExpiresDays] = useState('30');

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [codeList, ownerList] = await Promise.all([
        adminApi<ActivationCodeRow[]>('/api/admin/activation-codes'),
        adminApi<OwnerRow[]>('/api/admin/owners'),
      ]);
      setCodes(codeList);
      setOwners(ownerList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลเจ้าของตู้ไม่สำเร็จ');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function createCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const days = Number(expiresDays);
      const expiresAt =
        Number.isFinite(days) && days > 0 ? new Date(Date.now() + days * 86_400_000).toISOString() : null;
      const created = await adminApi<ActivationCodeRow>('/api/admin/activation-codes', {
        method: 'POST',
        body: JSON.stringify({
          note: note.trim(),
          maxBooths: Math.max(1, Number(maxBooths) || 1),
          expiresAt,
        }),
      });
      setNote('');
      setNotice(`สร้างรหัสเปิดใช้งาน ${created.code} เรียบร้อยแล้ว`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'สร้างรหัสเปิดใช้งานไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function toggleCode(c: ActivationCodeRow) {
    setBusy(true);
    setError(null);
    try {
      await adminApi(`/api/admin/activation-codes/${encodeURIComponent(c.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !c.enabled }),
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตรหัสไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function deleteCode(c: ActivationCodeRow) {
    setBusy(true);
    setError(null);
    try {
      await adminApi(`/api/admin/activation-codes/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลบรหัสไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function toggleOwnerStatus(o: OwnerRow) {
    const nextStatus = o.status === 'active' ? 'suspended' : 'active';
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await adminApi(`/api/admin/owners/${encodeURIComponent(o.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: nextStatus }),
      });
      setNotice(
        `${nextStatus === 'suspended' ? 'ระงับบัญชี' : 'เปิดใช้งานบัญชี'} ${o.displayName} (${o.email}) แล้ว`,
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตสถานะเจ้าของตู้ไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  function copyInviteMessage(c: ActivationCodeRow) {
    const origin = window.location.origin;
    const msg = `ลงทะเบียนบัญชีเจ้าของตู้และผูกเครื่องบูธที่ ${origin}\nเลือกแท็บ "ลงทะเบียนตู้ใหม่" และใช้รหัสเปิดใช้งาน: ${c.code}`;
    navigator.clipboard.writeText(msg);
    setCopiedId(c.id);
    setTimeout(() => setCopiedId((prev) => (prev === c.id ? null : prev)), 2500);
  }

  const totalOwnerRevenue = owners.reduce((acc, o) => acc + o.grossSatang, 0);

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      <div className="grid-split">
        <div className="card">
          <div className="between" style={{ marginBottom: 10 }}>
            <h2 style={{ margin: 0 }}>
              <KeyRound size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              สร้างรหัสเปิดใช้งานตู้ (Activation Code)
            </h2>
            <button type="button" className="sm secondary" onClick={loadAll} disabled={loading}>
              <RefreshCw size={12} /> รีเฟรช
            </button>
          </div>
          <p className="muted" style={{ marginTop: 0 }}>
            ส่งรหัสให้ลูกค้าที่ซื้อ/เช่าตู้ เพื่อนำไปสมัครบัญชีเจ้าของตู้และผูกเครื่องด้วยตัวเองที่หน้าแรก (ยังรับเงินผ่าน Stripe ส่วนกลาง)
          </p>
          <form onSubmit={createCode} className="stack">
            <div className="field">
              <label>หมายเหตุ / ชื่อลูกค้าหรือสาขา</label>
              <input
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="เช่น ร้านคาเฟ่สาขาอารีย์ (1 ตู้)"
              />
            </div>
            <div className="grid-2">
              <div className="field">
                <label>จำนวนตู้ที่ผูกได้สูงสุด</label>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={maxBooths}
                  onChange={(e) => setMaxBooths(e.target.value)}
                />
              </div>
              <div className="field">
                <label>หมดอายุภายใน (วัน, 0 = ไม่หมดอายุ)</label>
                <input
                  type="number"
                  min={0}
                  max={3650}
                  value={expiresDays}
                  onChange={(e) => setExpiresDays(e.target.value)}
                />
              </div>
            </div>
            <button type="submit" disabled={busy}>
              <Plus size={14} /> สร้างรหัสเปิดใช้งานใหม่
            </button>
          </form>
        </div>

        <div className="card">
          <h2>รายการรหัสเปิดใช้งาน ({codes.length})</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>รหัส</th>
                  <th>หมายเหตุ / ผูกกับ</th>
                  <th>ใช้แล้ว</th>
                  <th>สถานะ</th>
                  <th>จัดการ</th>
                </tr>
              </thead>
              <tbody>
                {codes.map((c) => {
                  const exhausted = c.usedBooths >= c.maxBooths;
                  const expired = Boolean(c.expiresAt && new Date(c.expiresAt).getTime() < Date.now());
                  return (
                    <tr key={c.id}>
                      <td>
                        <code style={{ fontWeight: 700 }}>{c.code}</code>
                        {c.expiresAt && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            หมดอายุ: {formatDateTimeTh(c.expiresAt)}
                          </div>
                        )}
                      </td>
                      <td>
                        <div>{c.note || '-'}</div>
                        {c.ownerEmail && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {c.ownerName} ({c.ownerEmail})
                          </div>
                        )}
                      </td>
                      <td>
                        {c.usedBooths} / {c.maxBooths}
                      </td>
                      <td>
                        {!c.enabled ? (
                          <span className="badge danger">ปิดใช้งาน</span>
                        ) : exhausted ? (
                          <span className="badge">ใช้ครบแล้ว</span>
                        ) : expired ? (
                          <span className="badge warn">หมดอายุ</span>
                        ) : (
                          <span className="badge ok">พร้อมใช้</span>
                        )}
                      </td>
                      <td>
                        <div className="row">
                          <button type="button" className="sm secondary" onClick={() => copyInviteMessage(c)}>
                            <Copy size={12} /> {copiedId === c.id ? 'คัดลอกแล้ว' : 'คัดลอกข้อความเชิญ'}
                          </button>
                          <button
                            type="button"
                            className="sm secondary"
                            onClick={() => toggleCode(c)}
                            disabled={busy}
                          >
                            {c.enabled ? 'ปิด' : 'เปิด'}
                          </button>
                          {c.usedBooths === 0 && (
                            <button
                              type="button"
                              className="sm danger"
                              onClick={() => deleteCode(c)}
                              disabled={busy}
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {codes.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      ยังไม่มีรหัสเปิดใช้งาน — สร้างรหัสใหม่จากฟอร์มซ้ายมือเพื่อส่งให้เจ้าของตู้
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="between" style={{ marginBottom: 12 }}>
          <div>
            <h2 style={{ marginBottom: 4 }}>
              <Users size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              บัญชีเจ้าของตู้ทั้งหมด ({owners.length})
            </h2>
            <span className="muted">
              ยอดขายรวมของเจ้าของตู้ทุกบัญชีผ่าน Stripe ส่วนกลาง: <strong>{formatBaht(totalOwnerRevenue)}</strong>
            </span>
          </div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>เจ้าของตู้ / ร้าน</th>
                <th>อีเมล / โทร</th>
                <th>จำนวนตู้</th>
                <th className="num">ออเดอร์ที่ชำระแล้ว</th>
                <th className="num">ยอดขายรวม (Stripe กลาง)</th>
                <th>เข้าใช้งานล่าสุด</th>
                <th>สถานะ</th>
                <th>จัดการ</th>
              </tr>
            </thead>
            <tbody>
              {owners.map((o) => (
                <tr key={o.id}>
                  <td>
                    <strong>{o.displayName}</strong>
                    {o.shopName && <div className="muted">{o.shopName}</div>}
                  </td>
                  <td>
                    <div>{o.email}</div>
                    {o.phone && <div className="muted">{o.phone}</div>}
                  </td>
                  <td>{o.boothCount} ตู้</td>
                  <td className="num">{o.paidOrders}</td>
                  <td className="num">
                    <strong>{formatBaht(o.grossSatang)}</strong>
                  </td>
                  <td className="muted">{o.lastLoginAt ? formatDateTimeTh(o.lastLoginAt) : '-'}</td>
                  <td>
                    <span className={`badge ${o.status === 'active' ? 'ok' : 'danger'}`}>
                      {o.status === 'active' ? 'ใช้งานปกติ' : 'ถูกระงับ'}
                    </span>
                  </td>
                  <td>
                    <button
                      type="button"
                      className={`sm ${o.status === 'active' ? 'danger' : 'secondary'}`}
                      onClick={() => toggleOwnerStatus(o)}
                      disabled={busy}
                    >
                      <Power size={12} /> {o.status === 'active' ? 'ระงับสิทธิ์' : 'เปิดใช้งาน'}
                    </button>
                  </td>
                </tr>
              ))}
              {owners.length === 0 && (
                <tr>
                  <td colSpan={8} className="muted">
                    ยังไม่มีเจ้าของตู้ลงทะเบียน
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
