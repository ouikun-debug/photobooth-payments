import { useCallback, useEffect, useState } from 'react';
import { Plus, Printer, Trash2, X } from 'lucide-react';
import { adminApi } from '../api';
import { formatBaht, formatDateTimeTh } from '../../../shared/format';

interface VoucherRow {
  id: string;
  code: string;
  discount_type: 'free' | 'fixed' | 'percent';
  discount_value: number;
  max_uses: number | null;
  used_count: number;
  valid_until: string | null;
  enabled: boolean;
}

interface TicketRow {
  id: string;
  code: string;
  category_name: string | null;
  extra_prints: number;
  note: string;
  status: 'unused' | 'redeemed' | 'revoked';
  redeemed_at: string | null;
  created_at: string;
}

interface GeneratedTicket {
  id: string;
  code: string;
  extraPrints: number;
  note: string;
  qrDataUrl: string;
}

export function VouchersTicketsTab() {
  const [vouchers, setVouchers] = useState<VoucherRow[]>([]);
  const [tickets, setTickets] = useState<TicketRow[]>([]);
  const [categories, setCategories] = useState<Array<{ id: string; name: string }>>([]);
  const [activeSubTab, setActiveSubTab] = useState<'vouchers' | 'tickets'>('vouchers');
  const [voucherModalOpen, setVoucherModalOpen] = useState(false);
  const [ticketModalOpen, setTicketModalOpen] = useState(false);

  // Voucher form
  const [vCode, setVCode] = useState('');
  const [vType, setVType] = useState<'free' | 'fixed' | 'percent'>('percent');
  const [vVal, setVVal] = useState('20');
  const [vMax, setVMax] = useState('100');

  // Ticket form
  const [tQty, setTQty] = useState('5');
  const [tCatId, setTCatId] = useState('');
  const [tExtra, setTExtra] = useState('0');
  const [tNote, setTNote] = useState('');
  const [printBatch, setPrintBatch] = useState<GeneratedTicket[] | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [vs, ts, cats] = await Promise.all([
        adminApi<VoucherRow[]>('/api/admin/vouchers'),
        adminApi<TicketRow[]>('/api/admin/tickets'),
        adminApi<Array<{ id: string; name: string }>>('/api/admin/categories'),
      ]);
      setVouchers(vs);
      setTickets(ts);
      setCategories(cats);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลไม่สำเร็จ');
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  async function createVoucher() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const discountValue =
        vType === 'free'
          ? 100
          : vType === 'fixed'
            ? Math.round(Number(vVal) * 100)
            : Math.round(Number(vVal));
      await adminApi('/api/admin/vouchers', {
        method: 'POST',
        body: JSON.stringify({
          code: vCode.trim().toUpperCase(),
          discountType: vType,
          discountValue,
          maxUses: vMax.trim() ? Number(vMax) : null,
        }),
      });
      setVCode('');
      setVoucherModalOpen(false);
      setNotice('สร้างโค้ดคูปองเรียบร้อย');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'สร้างคูปองไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function toggleVoucher(v: VoucherRow) {
    await adminApi(`/api/admin/vouchers/${encodeURIComponent(v.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ enabled: !v.enabled }),
    });
    await loadAll();
  }

  async function deleteVoucher(v: VoucherRow) {
    await adminApi(`/api/admin/vouchers/${encodeURIComponent(v.id)}`, { method: 'DELETE' });
    await loadAll();
  }

  async function generateTickets() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await adminApi<{ tickets: GeneratedTicket[] }>('/api/admin/tickets', {
        method: 'POST',
        body: JSON.stringify({
          quantity: Number(tQty),
          categoryId: tCatId || null,
          extraPrints: Number(tExtra) || 0,
          note: tNote.trim(),
        }),
      });
      setTicketModalOpen(false);
      setPrintBatch(res.tickets);
      setNotice(`ออกบัตรคิว QR จำนวน ${res.tickets.length} ใบแล้ว`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ออกบัตรคิวไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function revokeTicket(id: string) {
    await adminApi(`/api/admin/tickets/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
    await loadAll();
  }

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}

      {/* Top Segmented Sub-tabs + Quick Action */}
      <div className="page-action-bar">
        <div className="seg-tabs" role="tablist" aria-label="คูปองและบัตรคิว">
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'vouchers'}
            className={`seg-tab ${activeSubTab === 'vouchers' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('vouchers')}
          >
            คูปองส่วนลด ({vouchers.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'tickets'}
            className={`seg-tab ${activeSubTab === 'tickets' ? 'active' : ''}`}
            onClick={() => setActiveSubTab('tickets')}
          >
            บัตรคิว QR ({tickets.length})
          </button>
        </div>

        <div className="row">
          <button type="button" className="secondary" onClick={() => setVoucherModalOpen(true)}>
            <Plus size={14} /> สร้างคูปอง
          </button>
          <button type="button" onClick={() => setTicketModalOpen(true)}>
            <Printer size={14} /> ออกบัตรคิว QR
          </button>
        </div>
      </div>

      {/* Sub-tab 1: Vouchers List */}
      {activeSubTab === 'vouchers' && (
        <div className="card">
          <div className="between" style={{ marginBottom: 10 }}>
            <h2 style={{ margin: 0 }}>รายการโค้ดส่วนลด ({vouchers.length})</h2>
            <button type="button" className="sm" onClick={() => setVoucherModalOpen(true)}>
              <Plus size={13} /> สร้างคูปองใหม่
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>โค้ด</th>
                  <th>ส่วนลด</th>
                  <th>ใช้แล้ว</th>
                  <th>สถานะ</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {vouchers.map((v) => (
                  <tr key={v.id}>
                    <td>
                      <code>{v.code}</code>
                    </td>
                    <td>
                      {v.discount_type === 'free'
                        ? 'ฟรี 100%'
                        : v.discount_type === 'fixed'
                          ? `ลด ${formatBaht(v.discount_value)}`
                          : `ลด ${v.discount_value}%`}
                    </td>
                    <td>
                      {v.used_count} / {v.max_uses ?? '∞'}
                    </td>
                    <td>
                      <span className={`badge ${v.enabled ? 'ok' : 'danger'}`}>
                        {v.enabled ? 'เปิด' : 'ปิด'}
                      </span>
                    </td>
                    <td>
                      <div className="row">
                        <button type="button" className="sm secondary" onClick={() => toggleVoucher(v)}>
                          {v.enabled ? 'ปิด' : 'เปิด'}
                        </button>
                        <button type="button" className="sm secondary" onClick={() => deleteVoucher(v)}>
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {vouchers.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      ยังไม่มีคูปอง กด &quot;+ สร้างคูปอง&quot; ด้านบน
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Sub-tab 2: Tickets List */}
      {activeSubTab === 'tickets' && (
        <div className="card">
          <div className="between" style={{ marginBottom: 10 }}>
            <h2 style={{ margin: 0 }}>รายการบัตรคิวล่าสุด ({tickets.length})</h2>
            <button type="button" className="sm" onClick={() => setTicketModalOpen(true)}>
              <Printer size={13} /> ออกบัตรคิว QR
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>รหัสบัตร</th>
                  <th>หมวดหมู่ / หมายเหตุ</th>
                  <th>สถานะ</th>
                  <th>เวลาใช้</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {tickets.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <code>{t.code}</code>
                    </td>
                    <td className="muted">
                      {t.category_name || 'ทุกหมวด'}
                      {t.note ? ` · ${t.note}` : ''}
                    </td>
                    <td>
                      <span className={`badge ${t.status}`}>{t.status}</span>
                    </td>
                    <td>{formatDateTimeTh(t.redeemed_at)}</td>
                    <td>
                      {t.status === 'unused' && (
                        <button type="button" className="sm secondary" onClick={() => revokeTicket(t.id)}>
                          ยกเลิกบัตร
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {tickets.length === 0 && (
                  <tr>
                    <td colSpan={5} className="muted">
                      ยังไม่มีบัตรคิว กด &quot;ออกบัตรคิว QR&quot; ด้านบน
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Quick 1-Step Modal: Create Voucher */}
      {voucherModalOpen && (
        <div
          className="sheet-backdrop"
          onClick={() => setVoucherModalOpen(false)}
          role="dialog"
          aria-modal="true"
        >
          <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-header">
              <div className="sheet-header-row">
                <h2>สร้างโค้ดส่วนลด (Voucher)</h2>
                <button
                  type="button"
                  className="sheet-close"
                  onClick={() => setVoucherModalOpen(false)}
                  aria-label="ปิด"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="sheet-body">
              <div className="stack">
                <div className="field">
                  <label>รหัสโค้ด (A-Z, 0-9, -, _)</label>
                  <input
                    value={vCode}
                    onChange={(e) => setVCode(e.target.value.toUpperCase())}
                    placeholder="เช่น FREEVIP หรือ SAVE20"
                  />
                </div>
                <div className="field">
                  <label>ประเภทส่วนลด</label>
                  <select
                    value={vType}
                    onChange={(e) => setVType(e.target.value as 'free' | 'fixed' | 'percent')}
                  >
                    <option value="free">ฟรี 100% (ไม่ต้องสแกน PromptPay)</option>
                    <option value="fixed">ลดเป็นจำนวนเงิน (บาท)</option>
                    <option value="percent">ลดเป็นเปอร์เซ็นต์ (%)</option>
                  </select>
                </div>
                <div className="grid-2">
                  {vType !== 'free' && (
                    <div className="field">
                      <label>{vType === 'fixed' ? 'ส่วนลด (บาท)' : 'ส่วนลด (%)'}</label>
                      <input
                        type="number"
                        min={1}
                        max={vType === 'percent' ? 100 : 100000}
                        value={vVal}
                        onChange={(e) => setVVal(e.target.value)}
                      />
                    </div>
                  )}
                  <div className="field">
                    <label>จำกัดจำนวนครั้ง (ว่าง = ไม่จำกัด)</label>
                    <input type="number" min={1} value={vMax} onChange={(e) => setVMax(e.target.value)} />
                  </div>
                </div>
              </div>
            </div>
            <div className="sheet-footer">
              <button type="button" className="secondary" onClick={() => setVoucherModalOpen(false)}>
                ยกเลิก
              </button>
              <button type="button" onClick={createVoucher} disabled={busy || vCode.trim().length < 3}>
                <Plus size={14} /> สร้าง Voucher
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick 1-Step Modal: Generate Cashier Tickets */}
      {ticketModalOpen && (
        <div
          className="sheet-backdrop"
          onClick={() => setTicketModalOpen(false)}
          role="dialog"
          aria-modal="true"
        >
          <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-header">
              <div className="sheet-header-row">
                <h2>ออกบัตรคิวแคชเชียร์ (Cashier Ticket QR)</h2>
                <button
                  type="button"
                  className="sheet-close"
                  onClick={() => setTicketModalOpen(false)}
                  aria-label="ปิด"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="sheet-body">
              <div className="stack">
                <div className="grid-2">
                  <div className="field">
                    <label>จำนวนใบ (1–50)</label>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={tQty}
                      onChange={(e) => setTQty(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>แถมใบปริ้นเพิ่ม</label>
                    <input
                      type="number"
                      min={0}
                      max={20}
                      value={tExtra}
                      onChange={(e) => setTExtra(e.target.value)}
                    />
                  </div>
                </div>
                <div className="field">
                  <label>หมวดหมู่ (ไม่เลือก = ทุกหมวด)</label>
                  <select value={tCatId} onChange={(e) => setTCatId(e.target.value)}>
                    <option value="">ใช้ได้ทุกหมวด</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label>หมายเหตุ (เช่น รอบแคชเชียร์ / ชื่องาน)</label>
                  <input
                    value={tNote}
                    onChange={(e) => setTNote(e.target.value)}
                    placeholder="เช่น Event VIP"
                  />
                </div>
              </div>
            </div>
            <div className="sheet-footer">
              <button type="button" className="secondary" onClick={() => setTicketModalOpen(false)}>
                ยกเลิก
              </button>
              <button type="button" onClick={generateTickets} disabled={busy}>
                <Printer size={14} /> สร้างและแสดงบัตร QR
              </button>
            </div>
          </div>
        </div>
      )}

      {printBatch && (
        <div className="modal-backdrop">
          <div className="modal">
            <div className="between no-print">
              <h2>บัตรคิว QR พร้อมพิมพ์ ({printBatch.length} ใบ)</h2>
              <div className="row">
                <button type="button" onClick={() => window.print()}>
                  <Printer size={14} /> พิมพ์บัตร
                </button>
                <button type="button" className="secondary" onClick={() => setPrintBatch(null)}>
                  ปิด
                </button>
              </div>
            </div>
            <div className="ticket-grid">
              {printBatch.map((t) => (
                <div key={t.id} className="ticket-card">
                  <strong>PHOTO BOOTH TICKET</strong>
                  <img src={t.qrDataUrl} alt={t.code} />
                  <code>{t.code}</code>
                  {t.extraPrints > 0 && <div className="muted">+{t.extraPrints} ใบปริ้น</div>}
                  {t.note && <div className="muted">{t.note}</div>}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
