import { FormEvent, Suspense, lazy, useEffect, useState } from 'react';
import {
  BarChart3,
  Bell,
  ChevronRight,
  Copy,
  Download,
  HardDrive,
  Image,
  KeyRound,
  LogOut,
  Menu,
  Monitor,
  Moon,
  MonitorSmartphone,
  Shield,
  Sun,
  Ticket,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { adminApi } from './api';
import { OverviewTab } from './components/OverviewTab';
import type { AuthRole, OwnerProfile, SessionInfo } from '../../shared/types';
import {
  applyDocumentTheme,
  cycleThemePreference,
  readThemePreference,
  themePreferenceLabel,
  type ThemePreference,
  writeThemePreference,
} from './theme';

const loadBoothsTab = () =>
  import('./components/BoothsBrandingTab').then((m) => ({ default: m.BoothsBrandingTab }));
const loadFramesTab = () => import('./components/FramesTab').then((m) => ({ default: m.FramesTab }));
const loadVouchersTab = () =>
  import('./components/VouchersTicketsTab').then((m) => ({ default: m.VouchersTicketsTab }));
const loadReleasesTab = () => import('./components/ReleasesTab').then((m) => ({ default: m.ReleasesTab }));
const loadAlertsTab = () => import('./components/AlertsLogsTab').then((m) => ({ default: m.AlertsLogsTab }));
const loadOwnersTab = () => import('./components/OwnersTab').then((m) => ({ default: m.OwnersTab }));
const loadStorageTab = () =>
  import('./components/StorageBackupsTab').then((m) => ({ default: m.StorageBackupsTab }));

const BoothsBrandingTab = lazy(loadBoothsTab);
const FramesTab = lazy(loadFramesTab);
const VouchersTicketsTab = lazy(loadVouchersTab);
const ReleasesTab = lazy(loadReleasesTab);
const AlertsLogsTab = lazy(loadAlertsTab);
const OwnersTab = lazy(loadOwnersTab);
const StorageBackupsTab = lazy(loadStorageTab);

function TabFallback() {
  return (
    <div
      className="card"
      style={{ minHeight: 280, display: 'flex', alignItems: 'center', justifyContent: 'center' }}
    >
      <span className="muted">กำลังโหลดหน้าจัดการ...</span>
    </div>
  );
}

type TabKey = 'overview' | 'booths' | 'frames' | 'vouchers' | 'releases' | 'alerts' | 'owners' | 'storage';
type AuthMode = 'owner-login' | 'register' | 'superadmin';

interface RegistrationResult {
  role: AuthRole;
  owner: OwnerProfile;
  booth: {
    id: string;
    name: string;
    deviceToken: string;
  };
  installCommand: string;
  warning: string;
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined);
  const [authMode, setAuthMode] = useState<AuthMode>('owner-login');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [themePreference, setThemePreference] = useState<ThemePreference>(() => readThemePreference());
  const [tab, setTab] = useState<TabKey>(() => {
    if (typeof window !== 'undefined') {
      const p = new URLSearchParams(window.location.search).get('tab');
      if (p === 'alerts') return 'alerts';
    }
    return 'overview';
  });
  const [openIncidentCount, setOpenIncidentCount] = useState(0);
  const [moreDrawerOpen, setMoreDrawerOpen] = useState(false);

  useEffect(() => {
    applyDocumentTheme(themePreference);
    writeThemePreference(themePreference);
  }, [themePreference]);

  useEffect(() => {
    if (themePreference !== 'system' || typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyDocumentTheme('system');
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [themePreference]);

  function handleCycleTheme() {
    setThemePreference((prev) => cycleThemePreference(prev));
  }

  function ThemeToggleButton({ className = '' }: { className?: string }) {
    const Icon = themePreference === 'dark' ? Moon : themePreference === 'light' ? Sun : MonitorSmartphone;
    return (
      <button
        type="button"
        className={`theme-toggle ${className}`.trim()}
        onClick={handleCycleTheme}
        aria-label={`สลับธีมหน้าจอ (ตอนนี้: ${themePreferenceLabel(themePreference)})`}
        title="สลับ โหมดสว่าง / มืด / ตามระบบ"
      >
        <Icon size={14} />
        {themePreferenceLabel(themePreference)}
      </button>
    );
  }

  // Super Admin login state
  const [token, setToken] = useState('');

  // Owner login state
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Owner Self-Registration state
  const [regCode, setRegCode] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPassword, setRegPassword] = useState('');
  const [regDisplayName, setRegDisplayName] = useState('');
  const [regShopName, setRegShopName] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regBoothName, setRegBoothName] = useState('');
  const [regBoothId, setRegBoothId] = useState('');

  // One-time welcome token modal right after self-registration
  const [welcomeBooth, setWelcomeBooth] = useState<RegistrationResult['booth'] | null>(null);
  const [copiedOneLine, setCopiedOneLine] = useState(false);
  const [copiedUpdateOneLine, setCopiedUpdateOneLine] = useState(false);
  const [copiedSshOneLine, setCopiedSshOneLine] = useState(false);
  const [copiedToken, setCopiedToken] = useState(false);

  useEffect(() => {
    adminApi<SessionInfo>('/api/admin/session-status')
      .then((info) => setSession(info?.authenticated ? info : null))
      .catch(() => setSession(null));
  }, []);

  useEffect(() => {
    if (!session?.authenticated) return;
    adminApi<{ openCount: number }>('/api/admin/telemetry/incidents?status=active&limit=1')
      .then((res) => setOpenIncidentCount(res.openCount || 0))
      .catch(() => {});
  }, [session?.authenticated]);

  async function handleSuperAdminLogin(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setLoginError(null);
    try {
      const res = await adminApi<{ ok: boolean; role: AuthRole; owner: OwnerProfile | null }>(
        '/api/admin/login',
        {
          method: 'POST',
          body: JSON.stringify({ token: token.trim() }),
        },
      );
      setToken('');
      setSession({ authenticated: true, role: res.role, owner: res.owner });
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'เข้าสู่ระบบไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleOwnerLogin(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setLoginError(null);
    try {
      const res = await adminApi<{ ok: boolean; role: AuthRole; owner: OwnerProfile | null }>(
        '/api/admin/login',
        {
          method: 'POST',
          body: JSON.stringify({ email: loginEmail.trim(), password: loginPassword }),
        },
      );
      setLoginPassword('');
      setSession({ authenticated: true, role: res.role, owner: res.owner });
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'อีเมลหรือรหัสผ่านไม่ถูกต้อง');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleOwnerRegister(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setLoginError(null);
    try {
      const res = await adminApi<RegistrationResult>('/api/admin/register', {
        method: 'POST',
        body: JSON.stringify({
          activationCode: regCode.trim(),
          email: regEmail.trim(),
          password: regPassword,
          displayName: regDisplayName.trim(),
          shopName: regShopName.trim(),
          phone: regPhone.trim(),
          boothName: regBoothName.trim() || regShopName.trim() || regDisplayName.trim(),
          boothId: regBoothId.trim() || undefined,
        }),
      });
      setRegPassword('');
      setWelcomeBooth(res.booth);
      setCopiedOneLine(false);
      setCopiedToken(false);
      setSession({ authenticated: true, role: 'owner', owner: res.owner });
      setTab('booths');
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : 'ลงทะเบียนไม่สำเร็จ');
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLogout() {
    await adminApi('/api/admin/logout', { method: 'POST' }).catch(() => {});
    setSession(null);
    setWelcomeBooth(null);
    setTab('overview');
  }

  if (session === undefined) {
    return (
      <>
        <header className="topbar">
          <div>
            <h1 className="topbar-title">Photo Booth Studio</h1>
          </div>
          <div className="topbar-actions">
            <ThemeToggleButton />
          </div>
        </header>
        <main className="container">
          <div className="stack">
            <div className="boot-shell-bar" />
            <div className="kpi-grid">
              <div className="boot-shell-card" />
              <div className="boot-shell-card" />
              <div className="boot-shell-card" />
              <div className="boot-shell-card" />
            </div>
          </div>
        </main>
      </>
    );
  }

  if (!session) {
    return (
      <div className="auth-box stack" style={{ maxWidth: 520 }}>
        <div className="auth-theme-row">
          <ThemeToggleButton />
        </div>
        <div>
          <h2 style={{ margin: '0 0 6px' }}>Photo Booth Studio Portal</h2>
          <p className="muted" style={{ margin: 0 }}>
            ระบบจัดการตู้ถ่ายภาพสำหรับเจ้าของตู้และผู้ดูแลระบบส่วนกลาง
          </p>
        </div>

        <div className="row" style={{ gap: 6 }}>
          <button
            type="button"
            className={`sm ${authMode === 'owner-login' ? '' : 'secondary'}`}
            onClick={() => {
              setAuthMode('owner-login');
              setLoginError(null);
            }}
          >
            <KeyRound size={13} /> เจ้าของตู้เข้าสู่ระบบ
          </button>
          <button
            type="button"
            className={`sm ${authMode === 'register' ? '' : 'secondary'}`}
            onClick={() => {
              setAuthMode('register');
              setLoginError(null);
            }}
          >
            <UserPlus size={13} /> ลงทะเบียนตู้ใหม่
          </button>
          <button
            type="button"
            className={`sm ${authMode === 'superadmin' ? '' : 'secondary'}`}
            onClick={() => {
              setAuthMode('superadmin');
              setLoginError(null);
            }}
          >
            <Shield size={13} /> Super Admin
          </button>
        </div>

        {loginError && <div className="banner error">{loginError}</div>}

        {authMode === 'owner-login' && (
          <form onSubmit={handleOwnerLogin} className="stack">
            <div className="field">
              <label>อีเมลเจ้าของตู้</label>
              <input
                type="email"
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                placeholder="owner@yourshop.com"
                autoComplete="email"
                required
              />
            </div>
            <div className="field">
              <label>รหัสผ่าน</label>
              <input
                type="password"
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder="กรอกรหัสผ่าน"
                autoComplete="current-password"
                required
              />
            </div>
            <button type="submit" disabled={submitting || !loginEmail.trim() || !loginPassword}>
              {submitting ? 'กำลังเข้าสู่ระบบ...' : 'เข้าสู่ Dashboard ส่วนตัว'}
            </button>
          </form>
        )}

        {authMode === 'register' && (
          <form onSubmit={handleOwnerRegister} className="stack">
            <div className="banner ok" style={{ fontSize: 13 }}>
              สร้างบัญชีเจ้าของตู้พร้อมผูกตู้เครื่องแรกทันที (ใช้รหัสเปิดใช้งาน <code>PB-XXXX-XXXX</code> ที่ได้รับจากส่วนกลาง —
              รับเงินผ่าน PromptPay ส่วนกลาง)
            </div>
            <div className="field">
              <label>รหัสเปิดใช้งาน (Activation Code)</label>
              <input
                value={regCode}
                onChange={(e) => setRegCode(e.target.value.toUpperCase())}
                placeholder="เช่น PB-AB12-CD34"
                required
              />
            </div>
            <div className="grid-2">
              <div className="field">
                <label>อีเมลสำหรับเข้าสู่ระบบ</label>
                <input
                  type="email"
                  value={regEmail}
                  onChange={(e) => setRegEmail(e.target.value)}
                  placeholder="owner@yourshop.com"
                  required
                />
              </div>
              <div className="field">
                <label>รหัสผ่าน (อย่างน้อย 8 ตัวอักษร)</label>
                <input
                  type="password"
                  minLength={8}
                  value={regPassword}
                  onChange={(e) => setRegPassword(e.target.value)}
                  placeholder="อย่างน้อย 8 ตัวอักษร"
                  required
                />
              </div>
            </div>
            <div className="grid-2">
              <div className="field">
                <label>ชื่อผู้ดูแล / เจ้าของตู้</label>
                <input
                  value={regDisplayName}
                  onChange={(e) => setRegDisplayName(e.target.value)}
                  placeholder="เช่น คุณสมชาย"
                  required
                />
              </div>
              <div className="field">
                <label>ชื่อร้าน / แบรนด์</label>
                <input
                  value={regShopName}
                  onChange={(e) => setRegShopName(e.target.value)}
                  placeholder="เช่น Sun & Moon Studio"
                />
              </div>
            </div>
            <div className="grid-2">
              <div className="field">
                <label>ชื่อเครื่องบูธ / สาขา</label>
                <input
                  value={regBoothName}
                  onChange={(e) => setRegBoothName(e.target.value)}
                  placeholder="เช่น สาขาอารีย์ ชั้น 1"
                  required
                />
              </div>
              <div className="field">
                <label>เบอร์โทรติดต่อ (ไม่บังคับ)</label>
                <input
                  value={regPhone}
                  onChange={(e) => setRegPhone(e.target.value)}
                  placeholder="08x-xxx-xxxx"
                />
              </div>
            </div>
            <div className="field">
              <label>รหัสเครื่อง BOOTH_ID (เว้นว่างให้ระบบสร้างอัตโนมัติ)</label>
              <input
                value={regBoothId}
                onChange={(e) => setRegBoothId(e.target.value.toLowerCase())}
                placeholder="เช่น cafe-ari-01 (a-z, 0-9, -)"
              />
            </div>
            <button
              type="submit"
              disabled={
                submitting ||
                !regCode.trim() ||
                !regEmail.trim() ||
                regPassword.length < 8 ||
                !regDisplayName.trim() ||
                !regBoothName.trim()
              }
            >
              {submitting ? 'กำลังสร้างบัญชีและผูกเครื่อง...' : 'สร้างบัญชีและผูกตู้ทันที'}
            </button>
          </form>
        )}

        {authMode === 'superadmin' && (
          <form onSubmit={handleSuperAdminLogin} className="stack">
            <div className="field">
              <label>Super Admin Token</label>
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
              {submitting ? 'กำลังเข้าสู่ระบบ...' : 'เข้าสู่ระบบส่วนกลาง'}
            </button>
          </form>
        )}
      </div>
    );
  }

  const isSuperAdmin = session.role === 'superadmin';
  const effectiveTab: TabKey = !isSuperAdmin && (tab === 'owners' || tab === 'storage') ? 'overview' : tab;

  return (
    <>
      <header className="topbar">
        <div>
          <h1 className="topbar-title">
            {isSuperAdmin
              ? 'Photo Booth Studio — Central Control Center'
              : `Owner Dashboard — ${session.owner?.shopName || session.owner?.displayName || 'ร้านของฉัน'}`}
          </h1>
          <p className="topbar-sub">
            {isSuperAdmin
              ? 'สิทธิ์ Super Admin: จัดการทุกเครื่องบูธ เจ้าของตู้ รหัสเปิดใช้งาน ยอดขาย และอัปเดตซอฟต์แวร์'
              : `บัญชีเจ้าของตู้ (${session.owner?.email}) — ดูยอดขายและจัดการเฉพาะเครื่องบูธของคุณ (รับเงินผ่าน PromptPay ส่วนกลาง)`}
          </p>
        </div>
        <div className="topbar-actions">
          <ThemeToggleButton />
          <button type="button" className="secondary sm topbar-logout-desktop" onClick={handleLogout}>
            <LogOut size={14} /> ออกจากระบบ
          </button>
        </div>
      </header>

      <nav className="tabs">
        <button
          type="button"
          className={`tab ${effectiveTab === 'overview' ? 'active' : ''}`}
          onClick={() => setTab('overview')}
        >
          <BarChart3 size={15} /> {isSuperAdmin ? 'ภาพรวม & ยอดขาย' : 'ยอดขายตู้ของฉัน'}
        </button>
        <button
          type="button"
          className={`tab ${effectiveTab === 'booths' ? 'active' : ''}`}
          onPointerEnter={() => void loadBoothsTab()}
          onClick={() => setTab('booths')}
        >
          <Monitor size={15} /> {isSuperAdmin ? 'เครื่องบูธ & ธีม Kiosk' : 'ตู้ของฉัน & ธีม Kiosk'}
        </button>
        <button
          type="button"
          className={`tab ${effectiveTab === 'frames' ? 'active' : ''}`}
          onPointerEnter={() => void loadFramesTab()}
          onClick={() => setTab('frames')}
        >
          <Image size={15} /> หมวดหมู่ &amp; กรอบรูป
        </button>
        <button
          type="button"
          className={`tab ${effectiveTab === 'vouchers' ? 'active' : ''}`}
          onPointerEnter={() => void loadVouchersTab()}
          onClick={() => setTab('vouchers')}
        >
          <Ticket size={15} /> คูปอง &amp; บัตรคิว
        </button>
        <button
          type="button"
          className={`tab ${effectiveTab === 'releases' ? 'active' : ''}`}
          onPointerEnter={() => void loadReleasesTab()}
          onClick={() => setTab('releases')}
        >
          <Download size={15} /> อัปเดต &amp; ตัวติดตั้ง Windows
        </button>
        <button
          type="button"
          className={`tab ${effectiveTab === 'alerts' ? 'active' : ''}`}
          onPointerEnter={() => void loadAlertsTab()}
          onClick={() => setTab('alerts')}
        >
          <Bell size={15} /> แจ้งเตือน &amp; Log
          {openIncidentCount > 0 && (
            <span
              style={{
                marginLeft: 6,
                padding: '1px 7px',
                borderRadius: 999,
                background: '#dc2626',
                color: '#fff',
                fontSize: 11,
                fontWeight: 700,
              }}
            >
              {openIncidentCount}
            </span>
          )}
        </button>
        {isSuperAdmin && (
          <>
            <button
              type="button"
              className={`tab ${effectiveTab === 'owners' ? 'active' : ''}`}
              onClick={() => setTab('owners')}
            >
              <Users size={15} /> เจ้าของตู้ &amp; รหัสเปิดใช้งาน
            </button>
            <button
              type="button"
              className={`tab ${effectiveTab === 'storage' ? 'active' : ''}`}
              onClick={() => setTab('storage')}
            >
              <HardDrive size={15} /> พื้นที่จัดเก็บ &amp; สำรองข้อมูล
            </button>
          </>
        )}
      </nav>

      <main className="container">
        <Suspense fallback={<TabFallback />}>
          {effectiveTab === 'overview' && <OverviewTab />}
          {effectiveTab === 'booths' && <BoothsBrandingTab role={session.role} />}
          {effectiveTab === 'frames' && <FramesTab role={session.role} />}
          {effectiveTab === 'vouchers' && <VouchersTicketsTab />}
          {effectiveTab === 'releases' && <ReleasesTab role={session.role} />}
          {effectiveTab === 'alerts' && <AlertsLogsTab onOpenCountChange={setOpenIncidentCount} />}
          {effectiveTab === 'owners' && isSuperAdmin && <OwnersTab />}
          {effectiveTab === 'storage' && isSuperAdmin && <StorageBackupsTab />}
        </Suspense>
      </main>

      {/* iOS Bottom Tab Bar (Mobile <= 960px) */}
      <nav className="mobile-bottom-nav" aria-label="เมนูหลักมือถือ">
        <button
          type="button"
          className={`mobile-nav-btn ${effectiveTab === 'overview' ? 'active' : ''}`}
          onClick={() => {
            setTab('overview');
            setMoreDrawerOpen(false);
          }}
        >
          <BarChart3 size={20} />
          <span>ภาพรวม</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${effectiveTab === 'frames' ? 'active' : ''}`}
          onClick={() => {
            setTab('frames');
            setMoreDrawerOpen(false);
          }}
        >
          <Image size={20} />
          <span>กรอบรูป</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${effectiveTab === 'booths' ? 'active' : ''}`}
          onClick={() => {
            setTab('booths');
            setMoreDrawerOpen(false);
          }}
        >
          <Monitor size={20} />
          <span>เครื่องบูธ</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${effectiveTab === 'vouchers' ? 'active' : ''}`}
          onClick={() => {
            setTab('vouchers');
            setMoreDrawerOpen(false);
          }}
        >
          <Ticket size={20} />
          <span>คูปอง</span>
        </button>
        <button
          type="button"
          className={`mobile-nav-btn ${
            ['releases', 'alerts', 'owners', 'storage'].includes(effectiveTab) || moreDrawerOpen
              ? 'active'
              : ''
          }`}
          onClick={() => setMoreDrawerOpen(true)}
        >
          <Menu size={20} />
          <span>เพิ่มเติม</span>
          {openIncidentCount > 0 && <span className="mobile-nav-dot">{openIncidentCount}</span>}
        </button>
      </nav>

      {/* Mobile "More" Bottom Sheet */}
      {moreDrawerOpen && (
        <div className="sheet-backdrop" onClick={() => setMoreDrawerOpen(false)}>
          <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-header">
              <div className="sheet-header-row">
                <h2>เมนูเพิ่มเติม</h2>
                <button
                  type="button"
                  className="sheet-close"
                  onClick={() => setMoreDrawerOpen(false)}
                  aria-label="ปิดเมนู"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="sheet-body">
              <div className="more-drawer-list">
                <button
                  type="button"
                  className={`more-drawer-item ${effectiveTab === 'alerts' ? 'active' : ''}`}
                  onClick={() => {
                    setTab('alerts');
                    setMoreDrawerOpen(false);
                  }}
                >
                  <span className="row">
                    <Bell size={18} /> แจ้งเตือน &amp; Log
                    {openIncidentCount > 0 && <span className="badge danger">{openIncidentCount}</span>}
                  </span>
                  <ChevronRight size={16} />
                </button>
                <button
                  type="button"
                  className={`more-drawer-item ${effectiveTab === 'releases' ? 'active' : ''}`}
                  onClick={() => {
                    setTab('releases');
                    setMoreDrawerOpen(false);
                  }}
                >
                  <span className="row">
                    <Download size={18} /> อัปเดต &amp; ตัวติดตั้ง Windows
                  </span>
                  <ChevronRight size={16} />
                </button>
                {isSuperAdmin && (
                  <>
                    <button
                      type="button"
                      className={`more-drawer-item ${effectiveTab === 'owners' ? 'active' : ''}`}
                      onClick={() => {
                        setTab('owners');
                        setMoreDrawerOpen(false);
                      }}
                    >
                      <span className="row">
                        <Users size={18} /> เจ้าของตู้ &amp; รหัสเปิดใช้งาน
                      </span>
                      <ChevronRight size={16} />
                    </button>
                    <button
                      type="button"
                      className={`more-drawer-item ${effectiveTab === 'storage' ? 'active' : ''}`}
                      onClick={() => {
                        setTab('storage');
                        setMoreDrawerOpen(false);
                      }}
                    >
                      <span className="row">
                        <HardDrive size={18} /> พื้นที่จัดเก็บ &amp; สำรองข้อมูล
                      </span>
                      <ChevronRight size={16} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="more-drawer-item"
                  onClick={() => {
                    handleCycleTheme();
                  }}
                >
                  <span className="row">
                    {themePreference === 'dark' ? (
                      <Moon size={18} />
                    ) : themePreference === 'light' ? (
                      <Sun size={18} />
                    ) : (
                      <MonitorSmartphone size={18} />
                    )}
                    ธีมหน้าจอ: {themePreferenceLabel(themePreference)}
                  </span>
                  <ChevronRight size={16} />
                </button>
                <button
                  type="button"
                  className="more-drawer-item danger-item"
                  onClick={() => {
                    setMoreDrawerOpen(false);
                    handleLogout();
                  }}
                >
                  <span className="row">
                    <LogOut size={18} /> ออกจากระบบ
                  </span>
                  <ChevronRight size={16} />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {welcomeBooth && (
        <div className="modal-backdrop">
          <div className="modal stack" style={{ maxWidth: 640 }}>
            <h2 style={{ margin: 0 }}>ลงทะเบียนและผูกตู้เรียบร้อยแล้ว!</h2>
            <p className="muted" style={{ margin: 0 }}>
              กรุณาบันทึก <code>BOOTH_TOKEN</code> ของเครื่อง <strong>{welcomeBooth.name}</strong> (
              <code>{welcomeBooth.id}</code>) ไว้ตอนนี้ ระบบจะแสดงเพียงครั้งเดียว (หากหายสามารถกด Rotate Token
              ใหม่ได้ในแท็บตู้ของฉัน)
            </p>
            <code
              style={{
                padding: 12,
                borderRadius: 8,
                background: '#0f172a',
                color: '#38bdf8',
                wordBreak: 'break-all',
                fontSize: 13,
              }}
            >
              {welcomeBooth.deviceToken}
            </code>
            <div className="stack" style={{ gap: 6 }}>
              <label style={{ fontSize: 12, fontWeight: 600 }}>
                คำสั่งติดตั้ง Windows อัตโนมัติ (วางใน PowerShell บนเครื่องตู้):
              </label>
              <code
                style={{
                  padding: 10,
                  borderRadius: 8,
                  background: '#0f172a',
                  color: '#a7f3d0',
                  wordBreak: 'break-all',
                  fontSize: 12,
                }}
              >
                {`$env:PB_BOOTH_ID='${welcomeBooth.id}'; $env:PB_BOOTH_TOKEN='${welcomeBooth.deviceToken}'; irm ${window.location.origin}/install.ps1 | iex`}
              </code>
              <label style={{ fontSize: 12, fontWeight: 600 }}>อัปเดตอย่างเดียว (ตู้มีอยู่แล้ว):</label>
              <code
                style={{
                  padding: 10,
                  borderRadius: 8,
                  background: '#0f172a',
                  color: '#fde68a',
                  wordBreak: 'break-all',
                  fontSize: 12,
                }}
              >
                {`irm ${window.location.origin}/update.ps1 | iex`}
              </code>
              <label style={{ fontSize: 12, fontWeight: 600 }}>ซ่อม Remote SSH อย่างเดียว:</label>
              <code
                style={{
                  padding: 10,
                  borderRadius: 8,
                  background: '#0f172a',
                  color: '#93c5fd',
                  wordBreak: 'break-all',
                  fontSize: 12,
                }}
              >
                {`irm ${window.location.origin}/ssh.ps1 | iex`}
              </code>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  navigator.clipboard.writeText(welcomeBooth.deviceToken);
                  setCopiedToken(true);
                }}
              >
                <Copy size={14} /> {copiedToken ? 'คัดลอก Token แล้ว' : 'คัดลอก Token'}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  const cmd = `$env:PB_BOOTH_ID='${welcomeBooth.id}'; $env:PB_BOOTH_TOKEN='${welcomeBooth.deviceToken}'; irm ${window.location.origin}/install.ps1 | iex`;
                  navigator.clipboard.writeText(cmd);
                  setCopiedOneLine(true);
                }}
              >
                <Copy size={14} /> {copiedOneLine ? 'คัดลอกคำสั่งแล้ว' : 'คัดลอกคำสั่งติดตั้ง Windows'}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  navigator.clipboard.writeText(`irm ${window.location.origin}/update.ps1 | iex`);
                  setCopiedUpdateOneLine(true);
                }}
              >
                <Copy size={14} /> {copiedUpdateOneLine ? 'คัดลอก Update แล้ว' : 'คัดลอก Update'}
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  navigator.clipboard.writeText(`irm ${window.location.origin}/ssh.ps1 | iex`);
                  setCopiedSshOneLine(true);
                }}
              >
                <Copy size={14} /> {copiedSshOneLine ? 'คัดลอก SSH แล้ว' : 'คัดลอก SSH'}
              </button>
              <button type="button" onClick={() => setWelcomeBooth(null)}>
                บันทึกแล้ว เข้าใช้งาน Dashboard
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
