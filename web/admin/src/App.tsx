import { FormEvent, useEffect, useState } from 'react';
import { BarChart3, Download, Image, LogOut, Monitor, Ticket } from 'lucide-react';
import { adminApi } from './api';
import { OverviewTab } from './components/OverviewTab';
import { BoothsBrandingTab } from './components/BoothsBrandingTab';
import { FramesTab } from './components/FramesTab';
import { VouchersTicketsTab } from './components/VouchersTicketsTab';
import { ReleasesTab } from './components/ReleasesTab';

type TabKey = 'overview' | 'booths' | 'frames' | 'vouchers' | 'releases';

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [token, setToken] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [tab, setTab] = useState<TabKey>('overview');

  useEffect(() => {
    adminApi('/api/admin/session')
      .then(() => setAuthed(true))
      .catch(() => setAuthed(false));
  }, []);

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setLoginError(null);
    try {
      await adminApi('/api/admin/login', {
        method: 'POST',
        body: JSON.stringify({ token: token.trim() }),
      });
      setToken('');
      setAuthed(true);
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'เข้าสู่ระบบไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    await adminApi('/api/admin/logout', { method: 'POST' }).catch(() => {});
    setAuthed(false);
  }

  if (authed === null) {
    return <div className="auth-box">กำลังตรวจสอบสิทธิ์ผู้ดูแลระบบ...</div>;
  }

  if (!authed) {
    return (
      <div className="auth-box stack">
        <div>
          <h2 style={{ margin: '0 0 6px' }}>Photo Booth Studio Admin</h2>
          <p className="muted" style={{ margin: 0 }}>
            กรอก Admin Token เพื่อเข้าสู่ระบบจัดการหลังบ้าน (เก็บเซสชันด้วย HttpOnly Cookie)
          </p>
        </div>
        {loginError && <div className="banner error">{loginError}</div>}
        <form onSubmit={handleLogin} className="stack">
          <div className="field">
            <label>Admin Token</label>
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="กรอก ADMIN_TOKEN"
              autoComplete="current-password"
              required
            />
          </div>
          <button type="submit" disabled={submitting || !token.trim()}>
            {submitting ? 'กำลังเข้าสู่ระบบ...' : 'เข้าใช้งาน'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <>
      <header className="topbar">
        <div>
          <h1>Photo Booth Studio — Multi-Booth Control Center</h1>
          <p>จัดการรายได้, เครื่องบูธ, ธีมหน้าจอ Kiosk, กรอบรูป, คูปอง และบัตรคิวจากระยะไกล</p>
        </div>
        <button type="button" className="secondary sm" onClick={handleLogout}>
          <LogOut size={14} /> ออกจากระบบ
        </button>
      </header>

      <nav className="tabs">
        <button
          type="button"
          className={`tab ${tab === 'overview' ? 'active' : ''}`}
          onClick={() => setTab('overview')}
        >
          <BarChart3 size={15} /> ภาพรวม &amp; ยอดขาย
        </button>
        <button
          type="button"
          className={`tab ${tab === 'booths' ? 'active' : ''}`}
          onClick={() => setTab('booths')}
        >
          <Monitor size={15} /> เครื่องบูธ &amp; ธีม Kiosk
        </button>
        <button
          type="button"
          className={`tab ${tab === 'frames' ? 'active' : ''}`}
          onClick={() => setTab('frames')}
        >
          <Image size={15} /> หมวดหมู่ &amp; กรอบรูป
        </button>
        <button
          type="button"
          className={`tab ${tab === 'vouchers' ? 'active' : ''}`}
          onClick={() => setTab('vouchers')}
        >
          <Ticket size={15} /> คูปอง &amp; บัตรคิว QR
        </button>
        <button
          type="button"
          className={`tab ${tab === 'releases' ? 'active' : ''}`}
          onClick={() => setTab('releases')}
        >
          <Download size={15} /> อัปเดต &amp; ตัวติดตั้ง Windows
        </button>
      </nav>

      <main className="container">
        {tab === 'overview' && <OverviewTab />}
        {tab === 'booths' && <BoothsBrandingTab />}
        {tab === 'frames' && <FramesTab />}
        {tab === 'vouchers' && <VouchersTicketsTab />}
        {tab === 'releases' && <ReleasesTab />}
      </main>
    </>
  );
}
