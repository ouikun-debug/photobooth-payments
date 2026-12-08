import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  Power,
  Save,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { adminApi, uploadBrandAsset } from '../api';
import { CfTunnelBadge } from './CfTunnelBadge';
import { RemoteRemediationBar } from './RemoteRemediationBar';
import { readFileAsDataUrl } from '../../../shared/format';
import { getContrastTextColor, KIOSK_THEME_PRESETS, resolveKioskUi } from '../../../shared/kioskThemes';
import type {
  AuthRole,
  BoothConfig,
  CloudflareTunnelStatus,
  DiagnosticScorecardReport,
  KioskButtonStyle,
  KioskFontStyle,
  KioskLayoutOrientation,
  KioskThemePreset,
  KioskUiConfig,
  RemoteCommandRecord,
} from '../../../shared/types';

interface BoothRecord {
  id: string;
  name: string;
  location?: string;
  enabled: boolean;
  ownerId?: string | null;
  ownerName?: string | null;
  ownerEmail?: string | null;
  last_seen_at: string | null;
  configOverride: Partial<BoothConfig>;
  effectiveConfig: BoothConfig;
  hardwareStatus?: {
    cameraReady?: boolean;
    printerReady?: boolean;
    bridgeVersion?: string;
    cloudflareTunnel?: CloudflareTunnelStatus;
    lastDiagnostics?: DiagnosticScorecardReport;
  };
  latestRemoteCommand?: RemoteCommandRecord | null;
}

export function BoothsBrandingTab({ role }: { role: AuthRole }) {
  const isSuperAdmin = role === 'superadmin';
  const [booths, setBooths] = useState<BoothRecord[]>([]);
  const [globalConfig, setGlobalConfig] = useState<BoothConfig | null>(null);
  const [selectedScope, setSelectedScope] = useState<string>(isSuperAdmin ? 'global' : '');
  const [draft, setDraft] = useState<BoothConfig | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<
    'booths' | 'branding' | 'welcome' | 'hardware' | 'security'
  >('booths');
  const [registerModalOpen, setRegisterModalOpen] = useState(false);

  const [newBoothId, setNewBoothId] = useState('');
  const [newBoothName, setNewBoothName] = useState('');
  const [newBoothLocation, setNewBoothLocation] = useState('');
  const [activationCode, setActivationCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [tokenModal, setTokenModal] = useState<{ boothId: string; token: string; warning: string } | null>(
    null,
  );
  const [copied, setCopied] = useState(false);
  const selectedScopeRef = useRef(selectedScope);
  selectedScopeRef.current = selectedScope;

  const loadAll = useCallback(async () => {
    setError(null);
    try {
      const [boothList, settingsRes] = await Promise.all([
        adminApi<BoothRecord[]>('/api/admin/booths'),
        adminApi<{ config: BoothConfig }>('/api/admin/settings'),
      ]);
      setBooths(boothList);
      setGlobalConfig(settingsRes.config);
      const currentScope = selectedScopeRef.current;
      if (isSuperAdmin && currentScope === 'global') {
        setDraft(structuredClone(settingsRes.config));
      } else {
        const found = boothList.find((b) => b.id === currentScope) || boothList[0];
        if (found) {
          if (currentScope !== found.id) setSelectedScope(found.id);
          setDraft(structuredClone(found.effectiveConfig));
        } else {
          setDraft(isSuperAdmin ? structuredClone(settingsRes.config) : null);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'โหลดข้อมูลไม่สำเร็จ');
    }
  }, [isSuperAdmin]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!notice) return undefined;
    const t = window.setTimeout(() => setNotice(null), 4500);
    return () => window.clearTimeout(t);
  }, [notice]);

  function switchScope(scope: string) {
    setSelectedScope(scope);
    if (scope === 'global' && isSuperAdmin && globalConfig) {
      setDraft(structuredClone(globalConfig));
    } else {
      const found = booths.find((b) => b.id === scope);
      if (found) setDraft(structuredClone(found.effectiveConfig));
    }
  }

  async function registerBooth() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = isSuperAdmin
        ? await adminApi<{ id: string; deviceToken: string; warning: string }>('/api/admin/booths', {
            method: 'POST',
            body: JSON.stringify({
              id: newBoothId.trim(),
              name: newBoothName.trim(),
              location: newBoothLocation.trim(),
            }),
          })
        : await adminApi<{ id: string; deviceToken: string; warning: string }>('/api/admin/booths/activate', {
            method: 'POST',
            body: JSON.stringify({
              activationCode: activationCode.trim(),
              boothId: newBoothId.trim() || undefined,
              boothName: newBoothName.trim(),
            }),
          });
      setNewBoothId('');
      setNewBoothName('');
      setNewBoothLocation('');
      setActivationCode('');
      setRegisterModalOpen(false);
      setTokenModal({ boothId: res.id, token: res.deviceToken, warning: res.warning });
      setCopied(false);
      setSelectedScope(res.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ลงทะเบียนบูธไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function toggleBooth(b: BoothRecord) {
    setBusy(true);
    setError(null);
    try {
      await adminApi(`/api/admin/booths/${encodeURIComponent(b.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ enabled: !b.enabled }),
      });
      setNotice(`${b.enabled ? 'ปิดใช้งาน' : 'เปิดใช้งาน'}เครื่อง ${b.name} แล้ว`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปเดตบูธไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function rotateToken(b: BoothRecord) {
    setBusy(true);
    setError(null);
    try {
      const res = await adminApi<{ id: string; deviceToken: string; warning: string }>(
        `/api/admin/booths/${encodeURIComponent(b.id)}/rotate-token`,
        { method: 'POST' },
      );
      setTokenModal({ boothId: res.id, token: res.deviceToken, warning: res.warning });
      setCopied(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เปลี่ยน token ไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  async function saveConfig() {
    if (!draft) return;
    setBusy(true);
    setBusyLabel('กำลังบันทึกตั้งค่า...');
    setError(null);
    setNotice(null);
    try {
      if (selectedScope === 'global') {
        await adminApi('/api/admin/settings', { method: 'PUT', body: JSON.stringify(draft) });
        setGlobalConfig(structuredClone(draft));
        setNotice('บันทึกค่าธีมและตั้งค่าหลัก (Global) แล้ว — ทุกบูธจะซิงค์อัตโนมัติ');
      } else {
        await adminApi(`/api/admin/booths/${encodeURIComponent(selectedScope)}`, {
          method: 'PATCH',
          body: JSON.stringify({ configOverride: draft }),
        });
        setBooths((prev) =>
          prev.map((b) =>
            b.id === selectedScope
              ? { ...b, configOverride: structuredClone(draft), effectiveConfig: structuredClone(draft) }
              : b,
          ),
        );
        setNotice(`บันทึกตั้งค่าเฉพาะเครื่อง ${selectedScope} แล้ว`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'บันทึกตั้งค่าไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  async function handleImageUpload(file: File | undefined, kind: string, onUrl: (url: string) => void) {
    if (!file) return;
    setBusy(true);
    setBusyLabel(`กำลังอัปโหลดรูป (${(file.size / (1024 * 1024)).toFixed(1)} MB)...`);
    setError(null);
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const url = await uploadBrandAsset(dataUrl, kind);
      onUrl(url);
      setNotice('อัปโหลดรูปเรียบร้อย (อย่าลืมกดบันทึกตั้งค่า)');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'อัปโหลดรูปไม่สำเร็จ');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  }

  return (
    <div className="stack">
      {error && <div className="banner error">{error}</div>}
      {notice && <div className="banner ok">{notice}</div>}
      {busy && (
        <div className="toast-floating busy" role="status" aria-live="polite">
          <Loader2 size={16} className="spin" />
          <span>{busyLabel || 'กำลังบันทึกข้อมูล...'}</span>
        </div>
      )}
      {!busy && notice && (
        <div className="toast-floating ok" role="status" aria-live="polite">
          <CheckCircle2 size={16} />
          <span>{notice}</span>
        </div>
      )}
      {!busy && error && (
        <div className="toast-floating error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {/* Top Segmented Sub-tabs + Add Booth Modal Trigger */}
      <div className="page-action-bar">
        <div className="seg-tabs" role="tablist" aria-label="หมวดตั้งค่าเครื่องบูธและธีม">
          {(
            [
              ['booths', `เครื่องบูธ (${booths.length})`],
              ['branding', 'แบรนด์ & สี'],
              ['welcome', 'หน้าแรก & กติกา'],
              ['hardware', 'กล้อง & ปริ้น'],
              ['security', 'ดาวน์โหลด & PDPA'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={activeSubTab === key}
              className={`seg-tab ${activeSubTab === key ? 'active' : ''}`}
              onClick={() => setActiveSubTab(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <button type="button" onClick={() => setRegisterModalOpen(true)}>
          <Plus size={14} /> {isSuperAdmin ? 'เพิ่มเครื่องบูธ' : 'ผูกเครื่องเพิ่ม'}
        </button>
      </div>

      {/* Sub-tab 1: Booths List */}
      {activeSubTab === 'booths' && (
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
                  <button
                    type="button"
                    className="sm secondary"
                    onClick={() => rotateToken(b)}
                    disabled={busy}
                  >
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
                <button type="button" onClick={() => setRegisterModalOpen(true)}>
                  <Plus size={14} /> {isSuperAdmin ? 'ลงทะเบียนเครื่องแรก' : 'ผูกเครื่องบูธด้วยรหัสเปิดใช้งาน'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Sub-tabs 2–5: Focused Remote Settings + Sticky Save Bar */}
      {activeSubTab !== 'booths' && draft && (
        <>
          <div className="card">
            <div
              className="between"
              style={{ marginBottom: 14, paddingBottom: 12, borderBottom: '1px solid var(--border)' }}
            >
              <div>
                <h2 style={{ marginBottom: 2 }}>ตั้งค่าหน้าจอ Kiosk แบบรีโมต</h2>
                <span className="muted">เลือกขอบเขตที่ต้องการแก้ไข แล้วกดบันทึกที่แถบด้านล่างได้ทันที</span>
              </div>
              <select
                aria-label="ขอบเขตการตั้งค่าเครื่องบูธ"
                value={selectedScope}
                onChange={(e) => switchScope(e.target.value)}
              >
                {isSuperAdmin && <option value="global">ค่าหลักทุกเครื่อง (Global Default)</option>}
                {booths.map((b) => (
                  <option key={b.id} value={b.id}>
                    เฉพาะเครื่อง: {b.name} ({b.id})
                  </option>
                ))}
              </select>
            </div>

            <div className="stack">
              {(activeSubTab === 'branding' || activeSubTab === 'welcome') &&
                (() => {
                  const ui = resolveKioskUi(draft);
                  const btnBg = draft.welcome.startButtonColor || draft.branding.primaryColor;
                  const btnFg = getContrastTextColor(btnBg);
                  const fontCssMap: Record<KioskFontStyle, string> = {
                    'modern-sans': 'Inter, "Noto Sans Thai", system-ui, sans-serif',
                    'editorial-serif': 'Georgia, "Times New Roman", "Noto Serif Thai", serif',
                    'playful-rounded':
                      '"SF Pro Rounded", ui-rounded, "Noto Sans Thai", system-ui, sans-serif',
                    'mono-retro': 'ui-monospace, "SF Mono", Menlo, monospace',
                  };
                  const btnRadius =
                    ui.buttonStyle === 'pill' || ui.buttonStyle === 'glass'
                      ? 999
                      : ui.buttonStyle === 'brutal'
                        ? 10
                        : 12;
                  return (
                    <div className="kiosk-preview-wrap">
                      <div className="between" style={{ marginBottom: 8 }}>
                        <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)' }}>
                          <Sparkles size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
                          LIVE KIOSK PREVIEW (ตัวอย่างหน้าตู้จริงแบบเรียลไทม์)
                        </span>
                        <div className="row" style={{ gap: 6 }}>
                          <span className="badge">
                            {ui.layoutOrientation === 'portrait'
                              ? 'แนวตั้ง (Portrait)'
                              : ui.layoutOrientation === 'landscape'
                                ? 'แนวนอน (Landscape)'
                                : 'อัตโนมัติ (Auto)'}
                          </span>
                          <span className="badge">{ui.themePreset}</span>
                        </div>
                      </div>
                      <div
                        className={`kiosk-mini-screen pos-${draft.welcome.startButtonPosition} ${
                          ui.layoutOrientation === 'portrait' ? 'orient-portrait' : ''
                        }`}
                        style={{
                          backgroundColor: draft.branding.backgroundColor,
                          backgroundImage: draft.branding.backgroundUrl
                            ? `url("${draft.branding.backgroundUrl}")`
                            : undefined,
                          color: draft.branding.textColor,
                        }}
                      >
                        {draft.branding.backgroundUrl && ui.overlayOpacity > 0 && (
                          <div
                            className="kiosk-mini-dim"
                            style={{ background: `rgba(10,14,24,${ui.overlayOpacity / 100})` }}
                          />
                        )}
                        <div className="kiosk-mini-content">
                          {draft.branding.logoUrl ? (
                            <img src={draft.branding.logoUrl} alt="" className="kiosk-mini-logo" />
                          ) : (
                            ui.showWelcomeText && (
                              <span className="kiosk-mini-chip">{draft.branding.brandName}</span>
                            )
                          )}

                          {ui.showWelcomeText && (
                            <div>
                              <div
                                className="kiosk-mini-title"
                                style={{ fontFamily: fontCssMap[ui.fontStyle] }}
                              >
                                {draft.welcome.title || 'SNAP YOUR MOMENT'}
                              </div>
                              {draft.welcome.subtitle && (
                                <div className="kiosk-mini-sub">{draft.welcome.subtitle}</div>
                              )}
                              {ui.showPriceBadge && (
                                <div className="kiosk-mini-price">เริ่มต้น ฿100 · PromptPay / คูปอง</div>
                              )}
                            </div>
                          )}

                          <div>
                            <span
                              className="kiosk-mini-btn"
                              style={{
                                background: btnBg,
                                color: btnFg,
                                borderRadius: btnRadius,
                                border:
                                  ui.buttonStyle === 'brutal'
                                    ? '2px solid #111827'
                                    : ui.buttonStyle === 'glass'
                                      ? '1px solid rgba(255,255,255,0.4)'
                                      : 'none',
                                boxShadow: ui.buttonStyle === 'brutal' ? '3px 3px 0 #111827' : 'none',
                              }}
                            >
                              <Camera size={12} /> {draft.welcome.startButtonText || 'แตะเพื่อเริ่มถ่ายรูป'}
                            </span>
                            {ui.touchAnywhereToStart && (
                              <div className="kiosk-mini-hint">TAP ANYWHERE TO START</div>
                            )}
                          </div>
                        </div>

                        {ui.showWelcomeShowcase && draft.welcome.startButtonPosition !== 'right' && (
                          <div className="kiosk-mini-showcase" aria-hidden="true">
                            <div className="kiosk-mini-strip a">
                              <span />
                              <span />
                              <span />
                            </div>
                            <div className="kiosk-mini-strip b">
                              <span />
                              <span />
                              <span />
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

              {activeSubTab === 'branding' &&
                (() => {
                  const ui = resolveKioskUi(draft);
                  const patchUi = (patch: Partial<KioskUiConfig>) =>
                    setDraft({ ...draft, kioskUi: { ...ui, ...patch } });
                  const applyPreset = (presetId: KioskThemePreset) => {
                    const p = KIOSK_THEME_PRESETS.find((t) => t.id === presetId);
                    if (!p) return;
                    setDraft({
                      ...draft,
                      branding: {
                        ...draft.branding,
                        backgroundColor: p.branding.backgroundColor,
                        primaryColor: p.branding.primaryColor,
                        secondaryColor: p.branding.secondaryColor,
                        textColor: p.branding.textColor,
                      },
                      welcome: {
                        ...draft.welcome,
                        startButtonColor: p.startButtonColor,
                      },
                      kioskUi: {
                        ...ui,
                        themePreset: p.id,
                        buttonStyle: p.buttonStyle,
                        fontStyle: p.fontStyle,
                        overlayOpacity: p.overlayOpacity,
                      },
                    });
                  };
                  return (
                    <>
                      <h3>สไตล์หน้าตู้ Gen Z (เลือก 1 คลิก แล้วปรับแต่งต่อได้)</h3>
                      <div className="preset-grid">
                        {KIOSK_THEME_PRESETS.map((preset) => (
                          <button
                            key={preset.id}
                            type="button"
                            className={`preset-card ${ui.themePreset === preset.id ? 'active' : ''}`}
                            onClick={() => applyPreset(preset.id)}
                          >
                            <div className="preset-swatches">
                              <span style={{ background: preset.branding.backgroundColor }} />
                              <span style={{ background: preset.branding.primaryColor }} />
                              <span style={{ background: preset.branding.secondaryColor }} />
                            </div>
                            <strong>{preset.name}</strong>
                            <small>{preset.tagline}</small>
                          </button>
                        ))}
                      </div>

                      <div className="grid-2">
                        <div className="field">
                          <label>การจัดวางหน้าจอตู้ (Screen Layout)</label>
                          <select
                            value={ui.layoutOrientation}
                            onChange={(e) =>
                              patchUi({ layoutOrientation: e.target.value as KioskLayoutOrientation })
                            }
                          >
                            <option value="landscape">คอลัมน์คู่ ซ้าย–ขวา (Landscape — แนะนำสำหรับจอแนวนอน)</option>
                            <option value="portrait">แนวตั้ง บน–ล่าง (Portrait — สำหรับจอตั้ง 9:16)</option>
                            <option value="auto">อัตโนมัติตามสัดส่วนหน้าจอ (Auto)</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>ทรงปุ่มหน้าตู้ (Button Style)</label>
                          <select
                            value={ui.buttonStyle}
                            onChange={(e) => patchUi({ buttonStyle: e.target.value as KioskButtonStyle })}
                          >
                            <option value="pill">แคปซูลมน (Pill — Korean Minimal)</option>
                            <option value="brutal">ขอบดำหนา + เงาแข็ง (Gen Z Brutal)</option>
                            <option value="glass">กระจกฝ้าโปร่งแสง (Y2K Glass)</option>
                            <option value="rounded">เหลี่ยมมนเรียบ (Editorial Rounded)</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>สไตล์ฟอนต์หัวข้อ (Typography)</label>
                          <select
                            value={ui.fontStyle}
                            onChange={(e) => patchUi({ fontStyle: e.target.value as KioskFontStyle })}
                          >
                            <option value="editorial-serif">Editorial Serif (หรูสไตล์เกาหลี)</option>
                            <option value="modern-sans">Modern Sans (ทันสมัยอ่านง่าย)</option>
                            <option value="playful-rounded">Playful Rounded (น่ารักสดใส)</option>
                            <option value="mono-retro">Retro Mono (ฟีลกล้องฟิล์ม / Y2K)</option>
                          </select>
                        </div>
                        <div className="field">
                          <label>ความเข้มฟิล์มทับพื้นหลัง: {ui.overlayOpacity}%</label>
                          <input
                            type="range"
                            min={0}
                            max={80}
                            step={2}
                            value={ui.overlayOpacity}
                            onChange={(e) => patchUi({ overlayOpacity: Number(e.target.value) })}
                          />
                        </div>
                      </div>

                      <h3>สีและสื่อแบรนด์ (Branding)</h3>
                      <div className="grid-2">
                        <div className="field">
                          <label>ชื่อแบรนด์</label>
                          <input
                            value={draft.branding.brandName}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                branding: { ...draft.branding, brandName: e.target.value },
                              })
                            }
                          />
                        </div>
                        <div className="row">
                          <div className="field">
                            <label>สีพื้นหลัง</label>
                            <input
                              type="color"
                              value={draft.branding.backgroundColor}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  branding: { ...draft.branding, backgroundColor: e.target.value },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label>สีหลัก (Primary)</label>
                            <input
                              type="color"
                              value={draft.branding.primaryColor}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  branding: { ...draft.branding, primaryColor: e.target.value },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label>สีรอง (Secondary)</label>
                            <input
                              type="color"
                              value={draft.branding.secondaryColor}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  branding: { ...draft.branding, secondaryColor: e.target.value },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label>สีตัวอักษร</label>
                            <input
                              type="color"
                              value={draft.branding.textColor}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  branding: { ...draft.branding, textColor: e.target.value },
                                })
                              }
                            />
                          </div>
                        </div>
                      </div>

                      <div className="grid-2">
                        <div className="field">
                          <label>โลโก้แบรนด์ (PNG/WebP)</label>
                          <div className="row">
                            <input
                              style={{ flex: 1 }}
                              value={draft.branding.logoUrl}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  branding: { ...draft.branding, logoUrl: e.target.value },
                                })
                              }
                              placeholder="/assets/branding/..."
                            />
                            <label className="secondary" style={{ cursor: 'pointer' }}>
                              <input
                                type="file"
                                accept="image/*"
                                style={{ display: 'none' }}
                                onChange={(e) =>
                                  handleImageUpload(e.target.files?.[0], 'logo', (url) =>
                                    setDraft((d) =>
                                      d ? { ...d, branding: { ...d.branding, logoUrl: url } } : d,
                                    ),
                                  )
                                }
                              />
                              <span className="badge" style={{ padding: '7px 10px' }}>
                                <Upload size={12} /> อัปโหลด
                              </span>
                            </label>
                          </div>
                        </div>
                        <div className="field">
                          <label>ภาพพื้นหลังหน้า Welcome</label>
                          <div className="row">
                            <input
                              style={{ flex: 1 }}
                              value={draft.branding.backgroundUrl}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  branding: { ...draft.branding, backgroundUrl: e.target.value },
                                })
                              }
                              placeholder="/assets/branding/..."
                            />
                            <label style={{ cursor: 'pointer' }}>
                              <input
                                type="file"
                                accept="image/*"
                                style={{ display: 'none' }}
                                onChange={(e) =>
                                  handleImageUpload(e.target.files?.[0], 'bg', (url) =>
                                    setDraft((d) =>
                                      d ? { ...d, branding: { ...d.branding, backgroundUrl: url } } : d,
                                    ),
                                  )
                                }
                              />
                              <span className="badge" style={{ padding: '7px 10px' }}>
                                <Upload size={12} /> อัปโหลด
                              </span>
                            </label>
                          </div>
                        </div>
                      </div>
                    </>
                  );
                })()}

              {activeSubTab === 'welcome' &&
                (() => {
                  const ui = resolveKioskUi(draft);
                  const patchUi = (patch: Partial<KioskUiConfig>) =>
                    setDraft({ ...draft, kioskUi: { ...ui, ...patch } });
                  return (
                    <>
                      <h3>ตั้งค่าหน้าแรกสไตล์ dslrBooth & ลูกเล่น Gen Z</h3>
                      <div className="grid-2">
                        <label className="row" style={{ cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={ui.touchAnywhereToStart}
                            onChange={(e) => patchUi({ touchAnywhereToStart: e.target.checked })}
                          />
                          <span>แตะตรงไหนก็ได้บนหน้า Welcome เพื่อเริ่ม (dslrBooth Touch-Anywhere)</span>
                        </label>
                        <label className="row" style={{ cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={ui.showWelcomeShowcase}
                            onChange={(e) => patchUi({ showWelcomeShowcase: e.target.checked })}
                          />
                          <span>โชว์แถบรูปตัวอย่างลอยบนหน้า Welcome (Animated Strip Showcase)</span>
                        </label>
                        <label className="row" style={{ cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={ui.showWelcomeText}
                            onChange={(e) => patchUi({ showWelcomeText: e.target.checked })}
                          />
                          <span>แสดงหัวข้อและคำอธิบายทับภาพพื้นหลัง (ปิดได้ถ้าทำโปสเตอร์เต็มจอเอง)</span>
                        </label>
                        <label className="row" style={{ cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={ui.showPriceBadge}
                            onChange={(e) => patchUi({ showPriceBadge: e.target.checked })}
                          />
                          <span>แสดงป้ายราคาเริ่มต้นบนหน้า Welcome</span>
                        </label>
                        <label className="row" style={{ cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={ui.soundEnabled}
                            onChange={(e) => patchUi({ soundEnabled: e.target.checked })}
                          />
                          <span>เปิดเสียงนับถอยหลังและเสียงชัตเตอร์ (Web Audio)</span>
                        </label>
                        <label className="row" style={{ cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={ui.dateStampDefault}
                            onChange={(e) => patchUi({ dateStampDefault: e.target.checked })}
                          />
                          <span>เปิดประทับวันที่กล้องฟิล์ม (YYYY.MM.DD) เป็นค่าเริ่มต้น</span>
                        </label>
                      </div>

                      <h3>ข้อความและปุ่มหน้า Welcome</h3>
                      <div className="grid-2">
                        <div className="field">
                          <label>หัวข้อหลัก (Welcome Title)</label>
                          <input
                            value={draft.welcome.title}
                            onChange={(e) =>
                              setDraft({ ...draft, welcome: { ...draft.welcome, title: e.target.value } })
                            }
                          />
                        </div>
                        <div className="field">
                          <label>คำอธิบายรอง (Subtitle)</label>
                          <input
                            value={draft.welcome.subtitle}
                            onChange={(e) =>
                              setDraft({ ...draft, welcome: { ...draft.welcome, subtitle: e.target.value } })
                            }
                          />
                        </div>
                        <div className="field">
                          <label>ข้อความบนปุ่มเริ่ม</label>
                          <input
                            value={draft.welcome.startButtonText}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                welcome: { ...draft.welcome, startButtonText: e.target.value },
                              })
                            }
                          />
                        </div>
                        <div className="row">
                          <div className="field">
                            <label>สีปุ่มเริ่ม</label>
                            <input
                              type="color"
                              value={draft.welcome.startButtonColor}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  welcome: { ...draft.welcome, startButtonColor: e.target.value },
                                })
                              }
                            />
                          </div>
                          <div className="field" style={{ flex: 1 }}>
                            <label>ตำแหน่งปุ่มเริ่ม</label>
                            <select
                              value={draft.welcome.startButtonPosition}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  welcome: {
                                    ...draft.welcome,
                                    startButtonPosition: e.target
                                      .value as BoothConfig['welcome']['startButtonPosition'],
                                  },
                                })
                              }
                            >
                              <option value="bottom">ด้านล่างตรงกลาง (Bottom)</option>
                              <option value="center">กลางหน้าจอ (Center)</option>
                              <option value="left">ชิดซ้าย (Left)</option>
                              <option value="right">ชิดขวา (Right)</option>
                            </select>
                          </div>
                        </div>
                      </div>

                      <h3>3. แบนเนอร์โปรโมชัน Pop-up</h3>
                      <label className="row" style={{ cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={draft.promoPopup.enabled}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              promoPopup: { ...draft.promoPopup, enabled: e.target.checked },
                            })
                          }
                        />
                        <span>แสดง Pop-up โปรโมชันบนหน้า Welcome</span>
                      </label>
                      {draft.promoPopup.enabled && (
                        <div className="grid-2">
                          <div className="field">
                            <label>หัวข้อ Pop-up</label>
                            <input
                              value={draft.promoPopup.title}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  promoPopup: { ...draft.promoPopup, title: e.target.value },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label>ข้อความปุ่มปิด</label>
                            <input
                              value={draft.promoPopup.ctaText}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  promoPopup: { ...draft.promoPopup, ctaText: e.target.value },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label>รายละเอียดโปรโมชัน</label>
                            <input
                              value={draft.promoPopup.body}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  promoPopup: { ...draft.promoPopup, body: e.target.value },
                                })
                              }
                            />
                          </div>
                          <div className="field">
                            <label>รูปแบนเนอร์โปรโมชัน</label>
                            <div className="row">
                              <input
                                style={{ flex: 1 }}
                                value={draft.promoPopup.imageUrl}
                                onChange={(e) =>
                                  setDraft({
                                    ...draft,
                                    promoPopup: { ...draft.promoPopup, imageUrl: e.target.value },
                                  })
                                }
                              />
                              <label style={{ cursor: 'pointer' }}>
                                <input
                                  type="file"
                                  accept="image/*"
                                  style={{ display: 'none' }}
                                  onChange={(e) =>
                                    handleImageUpload(e.target.files?.[0], 'promo', (url) =>
                                      setDraft((d) =>
                                        d ? { ...d, promoPopup: { ...d.promoPopup, imageUrl: url } } : d,
                                      ),
                                    )
                                  }
                                />
                                <span className="badge" style={{ padding: '7px 10px' }}>
                                  <Upload size={12} /> อัปโหลด
                                </span>
                              </label>
                            </div>
                          </div>
                        </div>
                      )}

                      <h3>4. หน้าแนะนำวิธีใช้งาน (Tutorial / User Guide)</h3>
                      <label className="row" style={{ cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={draft.tutorial.enabled}
                          onChange={(e) =>
                            setDraft({ ...draft, tutorial: { ...draft.tutorial, enabled: e.target.checked } })
                          }
                        />
                        <span>แสดงหน้าแนะนำวิธีใช้งานก่อนเลือกกรอบรูป</span>
                      </label>
                      {draft.tutorial.enabled && (
                        <div className="stack">
                          {draft.tutorial.steps.map((step, idx) => (
                            <div key={idx} className="row">
                              <input
                                style={{ flex: '0 1 200px' }}
                                value={step.title}
                                placeholder="หัวข้อขั้นตอน"
                                onChange={(e) => {
                                  const steps = [...draft.tutorial.steps];
                                  steps[idx] = { ...steps[idx], title: e.target.value };
                                  setDraft({ ...draft, tutorial: { ...draft.tutorial, steps } });
                                }}
                              />
                              <input
                                style={{ flex: 1 }}
                                value={step.description}
                                placeholder="คำอธิบาย"
                                onChange={(e) => {
                                  const steps = [...draft.tutorial.steps];
                                  steps[idx] = { ...steps[idx], description: e.target.value };
                                  setDraft({ ...draft, tutorial: { ...draft.tutorial, steps } });
                                }}
                              />
                              <button
                                type="button"
                                className="sm secondary"
                                onClick={() => {
                                  const steps = draft.tutorial.steps.filter((_, i) => i !== idx);
                                  setDraft({ ...draft, tutorial: { ...draft.tutorial, steps } });
                                }}
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          ))}
                          <div>
                            <button
                              type="button"
                              className="sm secondary"
                              onClick={() =>
                                setDraft({
                                  ...draft,
                                  tutorial: {
                                    ...draft.tutorial,
                                    steps: [...draft.tutorial.steps, { title: 'ขั้นตอนใหม่', description: '' }],
                                  },
                                })
                              }
                            >
                              <Plus size={12} /> เพิ่มขั้นตอน
                            </button>
                          </div>
                        </div>
                      )}
                    </>
                  );
                })()}

              {activeSubTab === 'hardware' && (
                <>
                  <h3>กล้อง สตูดิโอ และเครื่องปริ้น</h3>
                  <div className="grid-3">
                    <div className="field">
                      <label>โหมดกล้อง</label>
                      <select
                        value={draft.studio.cameraMode}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            studio: {
                              ...draft.studio,
                              cameraMode: e.target.value as BoothConfig['studio']['cameraMode'],
                            },
                          })
                        }
                      >
                        <option value="webrtc">WebRTC / Capture Card</option>
                        <option value="hybrid">Hybrid (WebRTC Preview + DSLR Shutter)</option>
                        <option value="dslr">DSLR USB Tethered Only</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>โหมดหลายกล้อง (Multi-Cam)</label>
                      <select
                        value={draft.studio.multiCameraMode}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            studio: {
                              ...draft.studio,
                              multiCameraMode: e.target.value as BoothConfig['studio']['multiCameraMode'],
                            },
                          })
                        }
                      >
                        <option value="manual">ลูกค้าสลับกล้องเอง</option>
                        <option value="auto">สลับมุมกล้องอัตโนมัติทุกรูป</option>
                        <option value="single">ใช้กล้องเดียว</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>นับถอยหลังก่อนถ่าย (วินาที)</label>
                      <input
                        type="number"
                        min={1}
                        max={15}
                        value={draft.studio.countdownSeconds}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            studio: {
                              ...draft.studio,
                              countdownSeconds: Math.max(1, Number(e.target.value) || 3),
                            },
                          })
                        }
                      />
                    </div>
                  </div>

                  <div className="row" style={{ gap: 18 }}>
                    <label className="row" style={{ cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={draft.studio.retakeEnabled}
                        onChange={(e) =>
                          setDraft({ ...draft, studio: { ...draft.studio, retakeEnabled: e.target.checked } })
                        }
                      />
                      <span>เปิดให้ Retake รายรูป</span>
                    </label>
                    <label className="row" style={{ cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={draft.studio.filtersEnabled}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            studio: { ...draft.studio, filtersEnabled: e.target.checked },
                          })
                        }
                      />
                      <span>เปิดให้เลือกฟิลเตอร์</span>
                    </label>
                    <label className="row" style={{ cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={draft.studio.gifEnabled}
                        onChange={(e) =>
                          setDraft({ ...draft, studio: { ...draft.studio, gifEnabled: e.target.checked } })
                        }
                      />
                      <span>สร้างไฟล์ GIF / Live</span>
                    </label>
                    <label className="row" style={{ cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={draft.printer.enabled}
                        onChange={(e) =>
                          setDraft({ ...draft, printer: { ...draft.printer, enabled: e.target.checked } })
                        }
                      />
                      <span>สั่งปริ้นอัตโนมัติ</span>
                    </label>
                  </div>

                  <div className="grid-3">
                    <div className="field">
                      <label>ชื่อ Windows Printer (ว่าง = Default)</label>
                      <input
                        value={draft.printer.printerName}
                        onChange={(e) =>
                          setDraft({ ...draft, printer: { ...draft.printer, printerName: e.target.value } })
                        }
                        placeholder="เช่น DNP DS-RX1"
                      />
                    </div>
                    <div className="field">
                      <label>ขนาดกระดาษปริ้น</label>
                      <select
                        value={draft.printer.paperProfile}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            printer: { ...draft.printer, paperProfile: e.target.value as '2x6' | '4x6' },
                          })
                        }
                      >
                        <option value="4x6">4x6 นิ้ว</option>
                        <option value="2x6">2x6 Strip</option>
                      </select>
                    </div>
                  </div>
                </>
              )}

              {activeSubTab === 'security' && (
                <>
                  <h3>หน้าดาวน์โหลดรูป &amp; แคตตาล็อกกรอบ</h3>
                  <div className="grid-2">
                    <div className="field">
                      <label>เก็บรูปบนเซิร์ฟเวอร์ (วัน)</label>
                      <input
                        type="number"
                        min={1}
                        max={365}
                        value={draft.download.retentionDays}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            download: {
                              ...draft.download,
                              retentionDays: Math.max(1, Number(e.target.value) || 30),
                            },
                          })
                        }
                      />
                    </div>
                  </div>

                  <div className="grid-2">
                    <div className="field">
                      <label>ข้อความท้ายหน้าดาวน์โหลด / อีเมล</label>
                      <input
                        value={draft.download.footerText}
                        onChange={(e) =>
                          setDraft({ ...draft, download: { ...draft.download, footerText: e.target.value } })
                        }
                      />
                    </div>
                    <div className="field">
                      <label>โดเมนดาวน์โหลดของลูกค้าเอง (Custom Domain HTTPS — เว้นว่างใช้โดเมนหลัก)</label>
                      <input
                        value={draft.download.customBaseUrl || ''}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            download: { ...draft.download, customBaseUrl: e.target.value },
                          })
                        }
                        placeholder="เช่น https://photo.customershop.com"
                      />
                    </div>
                  </div>

                  <label className="row" style={{ cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={draft.download.emailEnabled}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          download: { ...draft.download, emailEnabled: e.target.checked },
                        })
                      }
                    />
                    <span>เปิดให้ลูกค้าส่งลิงก์รูปเข้าอีเมล</span>
                  </label>

                  <label className="row" style={{ cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={draft.catalog?.includeCentralFrames !== false}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          catalog: { ...(draft.catalog || {}), includeCentralFrames: e.target.checked },
                        })
                      }
                    />
                    <span>แสดงกรอบรูปมาตรฐานจากส่วนกลางร่วมกับกรอบรูปของร้านฉัน</span>
                  </label>

                  <h3>6. ความปลอดภัยหน้าตู้ &amp; ภาพบันทึกเซสชั่น (PDPA Opt-in)</h3>
                  <div className="banner warn" style={{ marginBottom: 4 }}>
                    ปิดไว้เป็นค่าเริ่มต้นเพื่อความปลอดภัยด้านข้อมูลส่วนบุคคล (PDPA) — เมื่อเปิดใช้งาน หน้าจอ Kiosk
                    จะแสดงข้อความแจ้งเตือนให้ลูกค้าทราบโดยอัตโนมัติ และระบบจะลบภาพอัตโนมัติเมื่อครบกำหนด
                  </div>

                  <label className="row" style={{ cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={Boolean(draft.security?.snapshotOnSessionEnabled)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          security: {
                            snapshotOnSessionEnabled: e.target.checked,
                            snapshotOnAbandonEnabled: Boolean(draft.security?.snapshotOnAbandonEnabled),
                            retentionHours: draft.security?.retentionHours || 48,
                            noticeText: draft.security?.noticeText || 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ',
                          },
                        })
                      }
                    />
                    <span>บันทึกภาพหน้าตู้ 1 เฟรมเมื่อมีคนกดเริ่มเซสชั่นใหม่ (Walk-in)</span>
                  </label>

                  <label className="row" style={{ cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={Boolean(draft.security?.snapshotOnAbandonEnabled)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          security: {
                            snapshotOnSessionEnabled: Boolean(draft.security?.snapshotOnSessionEnabled),
                            snapshotOnAbandonEnabled: e.target.checked,
                            retentionHours: draft.security?.retentionHours || 48,
                            noticeText: draft.security?.noticeText || 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ',
                          },
                        })
                      }
                    />
                    <span>บันทึกภาพหน้าตู้เมื่อลูกค้ายกเลิกหน้าชำระเงิน / QR หมดเวลา (ไม่จ่ายเงิน)</span>
                  </label>

                  <div className="grid-2">
                    <div className="field">
                      <label>ระยะเวลาเก็บรักษาก่อนลบอัตโนมัติ</label>
                      <select
                        value={draft.security?.retentionHours || 48}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            security: {
                              snapshotOnSessionEnabled: Boolean(draft.security?.snapshotOnSessionEnabled),
                              snapshotOnAbandonEnabled: Boolean(draft.security?.snapshotOnAbandonEnabled),
                              retentionHours: Number(e.target.value) || 48,
                              noticeText: draft.security?.noticeText || 'พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ',
                            },
                          })
                        }
                      >
                        <option value={24}>24 ชั่วโมง</option>
                        <option value={48}>48 ชั่วโมง (แนะนำ)</option>
                        <option value={72}>72 ชั่วโมง</option>
                      </select>
                    </div>
                    <div className="field">
                      <label>ข้อความแจ้งเตือนบนหน้าจอ Kiosk (PDPA Notice)</label>
                      <input
                        value={draft.security?.noticeText || ''}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            security: {
                              snapshotOnSessionEnabled: Boolean(draft.security?.snapshotOnSessionEnabled),
                              snapshotOnAbandonEnabled: Boolean(draft.security?.snapshotOnAbandonEnabled),
                              retentionHours: draft.security?.retentionHours || 48,
                              noticeText: e.target.value,
                            },
                          })
                        }
                        placeholder="พื้นที่นี้มีการบันทึกภาพเพื่อความปลอดภัยของระบบ"
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Sticky Save Bar so user never scrolls back to top */}
          <div className="sticky-save-bar">
            <span style={{ fontSize: 13 }}>
              กำลังตั้งค่า:{' '}
              <strong>
                {selectedScope === 'global'
                  ? 'ค่าหลักทุกเครื่อง (Global)'
                  : booths.find((b) => b.id === selectedScope)?.name || selectedScope}
              </strong>
            </span>
            <button type="button" onClick={saveConfig} disabled={busy || !selectedScope}>
              {busy ? <Loader2 size={14} className="spin" /> : <Save size={14} />}{' '}
              {busy ? 'กำลังบันทึก...' : 'บันทึกตั้งค่า'}
            </button>
          </div>
        </>
      )}

      {/* Quick 1-Step Modal for Registering / Activating a Booth */}
      {registerModalOpen && (
        <div
          className="sheet-backdrop"
          onClick={() => setRegisterModalOpen(false)}
          role="dialog"
          aria-modal="true"
        >
          <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-header">
              <div className="sheet-header-row">
                <h2>{isSuperAdmin ? 'ลงทะเบียนเครื่องบูธใหม่' : 'ผูกเครื่องบูธเพิ่มด้วยรหัสเปิดใช้งาน'}</h2>
                <button
                  type="button"
                  className="sheet-close"
                  onClick={() => setRegisterModalOpen(false)}
                  aria-label="ปิด"
                >
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="sheet-body">
              <div className="stack">
                {!isSuperAdmin && (
                  <div className="field">
                    <label>รหัสเปิดใช้งาน (Activation Code)</label>
                    <input
                      value={activationCode}
                      onChange={(e) => setActivationCode(e.target.value.toUpperCase())}
                      placeholder="เช่น PB-AB12-CD34"
                    />
                  </div>
                )}
                <div className="field">
                  <label>
                    รหัสเครื่อง (ตัวพิมพ์เล็ก a-z, 0-9, -{!isSuperAdmin ? ' — เว้นว่างให้ระบบสร้างเอง' : ''})
                  </label>
                  <input
                    value={newBoothId}
                    onChange={(e) => setNewBoothId(e.target.value.toLowerCase())}
                    placeholder="เช่น booth-01"
                  />
                </div>
                <div className="field">
                  <label>ชื่อที่แสดง / สาขา</label>
                  <input
                    value={newBoothName}
                    onChange={(e) => setNewBoothName(e.target.value)}
                    placeholder="เช่น Siam Center ชั้น 2"
                  />
                </div>
                {isSuperAdmin && (
                  <div className="field">
                    <label>จุดตั้ง / พื้นที่ (ใช้จัดอันดับจุดขายดี)</label>
                    <input
                      value={newBoothLocation}
                      onChange={(e) => setNewBoothLocation(e.target.value)}
                      placeholder="เช่น โซนคาเฟ่ ชั้น 1 / อีเวนต์หน้าลาน"
                    />
                  </div>
                )}
              </div>
            </div>
            <div className="sheet-footer">
              <button type="button" className="secondary" onClick={() => setRegisterModalOpen(false)}>
                ยกเลิก
              </button>
              <button
                type="button"
                onClick={registerBooth}
                disabled={
                  busy || !newBoothName.trim() || (isSuperAdmin ? !newBoothId.trim() : !activationCode.trim())
                }
              >
                <Plus size={14} /> {isSuperAdmin ? 'ลงทะเบียนเครื่อง' : 'ผูกเครื่องบูธเข้าบัญชี'}
              </button>
            </div>
          </div>
        </div>
      )}

      {tokenModal && (
        <div className="modal-backdrop">
          <div className="modal stack">
            <h2>Device Token สำหรับเครื่อง {tokenModal.boothId}</h2>
            <div className="banner warn">{tokenModal.warning}</div>
            <div className="field">
              <label>BOOTH_TOKEN (นำไปใส่ในไฟล์ .env.agent ของเครื่องบูธนี้)</label>
              <div className="row">
                <input readOnly value={tokenModal.token} style={{ flex: 1, fontFamily: 'monospace' }} />
                <button
                  type="button"
                  onClick={async () => {
                    await navigator.clipboard.writeText(tokenModal.token).catch(() => {});
                    setCopied(true);
                  }}
                >
                  <Copy size={14} /> {copied ? 'คัดลอกแล้ว' : 'คัดลอก'}
                </button>
              </div>
            </div>
            <div className="field">
              <label>คำสั่งติดตั้ง Windows แบบ 1 คลิก (วางใน PowerShell บนเครื่องตู้ได้ทันที)</label>
              <div className="row">
                <input
                  readOnly
                  value={`$env:PB_BOOTH_ID="${tokenModal.boothId}"; $env:PB_BOOTH_TOKEN="${tokenModal.token}"; irm ${window.location.origin}/install.ps1 | iex`}
                  style={{ flex: 1, fontFamily: 'monospace', fontSize: 12 }}
                />
                <button
                  type="button"
                  className="secondary"
                  onClick={async () => {
                    const cmd = `$env:PB_BOOTH_ID="${tokenModal.boothId}"; $env:PB_BOOTH_TOKEN="${tokenModal.token}"; irm ${window.location.origin}/install.ps1 | iex`;
                    await navigator.clipboard.writeText(cmd).catch(() => {});
                    setCopied(true);
                  }}
                >
                  <Copy size={14} /> คัดลอกคำสั่ง
                </button>
              </div>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" onClick={() => setTokenModal(null)}>
                บันทึกเรียบร้อย ปิดหน้าต่าง
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
