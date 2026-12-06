import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Copy, KeyRound, Loader2, Plus, Power, Save, Trash2, Upload } from 'lucide-react';
import { adminApi, uploadBrandAsset } from '../api';
import { readFileAsDataUrl } from '../../../shared/format';
import type { AuthRole, BoothConfig } from '../../../shared/types';

interface BoothRecord {
  id: string;
  name: string;
  enabled: boolean;
  ownerId?: string | null;
  ownerName?: string | null;
  ownerEmail?: string | null;
  last_seen_at: string | null;
  configOverride: Partial<BoothConfig>;
  effectiveConfig: BoothConfig;
}

export function BoothsBrandingTab({ role }: { role: AuthRole }) {
  const isSuperAdmin = role === 'superadmin';
  const [booths, setBooths] = useState<BoothRecord[]>([]);
  const [globalConfig, setGlobalConfig] = useState<BoothConfig | null>(null);
  const [selectedScope, setSelectedScope] = useState<string>(isSuperAdmin ? 'global' : '');
  const [draft, setDraft] = useState<BoothConfig | null>(null);

  const [newBoothId, setNewBoothId] = useState('');
  const [newBoothName, setNewBoothName] = useState('');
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
            body: JSON.stringify({ id: newBoothId.trim(), name: newBoothName.trim() }),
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
      setActivationCode('');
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

      <div className="grid-split">
        <div className="stack">
          <div className="card">
            <h2>{isSuperAdmin ? 'ลงทะเบียนเครื่องบูธใหม่' : 'ผูกเครื่องบูธเพิ่มด้วยรหัสเปิดใช้งาน'}</h2>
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
                <label>รหัสเครื่อง (ตัวพิมพ์เล็ก a-z, 0-9, -{!isSuperAdmin ? ' — เว้นว่างให้ระบบสร้างเอง' : ''})</label>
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

          <div className="card">
            <h2>{isSuperAdmin ? `รายการเครื่องบูธ (${booths.length})` : `เครื่องบูธของฉัน (${booths.length})`}</h2>
            <div className="stack">
              {booths.map((b) => (
                <div
                  key={b.id}
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: 12,
                    display: 'grid',
                    gap: 8,
                  }}
                >
                  <div className="between">
                    <div>
                      <strong>{b.name}</strong> <code style={{ marginLeft: 4 }}>{b.id}</code>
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
                  <div className="row">
                    <button type="button" className="sm secondary" onClick={() => switchScope(b.id)}>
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
              {booths.length === 0 && <div className="muted">ยังไม่มีเครื่องบูธ</div>}
            </div>
          </div>
        </div>

        {draft && (
          <div className="card">
            <div className="between" style={{ marginBottom: 14 }}>
              <div>
                <h2 style={{ marginBottom: 4 }}>ตั้งค่าหน้าจอ Kiosk, ธีม และฮาร์ดแวร์แบบรีโมต</h2>
                <span className="muted">ปรับแต่งได้จากที่นี่โดยไม่ต้องเดินไปแก้ที่เครื่องบูธ</span>
              </div>
              <div className="row">
                <select value={selectedScope} onChange={(e) => switchScope(e.target.value)}>
                  {isSuperAdmin && <option value="global">ค่าหลักทุกเครื่อง (Global Default)</option>}
                  {booths.map((b) => (
                    <option key={b.id} value={b.id}>
                      เฉพาะเครื่อง: {b.name} ({b.id})
                    </option>
                  ))}
                </select>
                <button type="button" onClick={saveConfig} disabled={busy || !selectedScope}>
                  {busy ? <Loader2 size={14} className="spin" /> : <Save size={14} />}{' '}
                  {busy ? 'กำลังบันทึก...' : 'บันทึกตั้งค่า'}
                </button>
              </div>
            </div>

            <div className="stack">
              <h3>1. แบรนด์และสี (Branding)</h3>
              <div className="grid-2">
                <div className="field">
                  <label>ชื่อแบรนด์</label>
                  <input
                    value={draft.branding.brandName}
                    onChange={(e) =>
                      setDraft({ ...draft, branding: { ...draft.branding, brandName: e.target.value } })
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
                        setDraft({ ...draft, branding: { ...draft.branding, primaryColor: e.target.value } })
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
                        setDraft({ ...draft, branding: { ...draft.branding, textColor: e.target.value } })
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
                        setDraft({ ...draft, branding: { ...draft.branding, logoUrl: e.target.value } })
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
                            setDraft((d) => (d ? { ...d, branding: { ...d.branding, logoUrl: url } } : d)),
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
                        setDraft({ ...draft, branding: { ...draft.branding, backgroundUrl: e.target.value } })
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

              <h3>2. หน้า Welcome & ปุ่มเริ่มต้น</h3>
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
                      setDraft({ ...draft, welcome: { ...draft.welcome, startButtonText: e.target.value } })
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
                    setDraft({ ...draft, promoPopup: { ...draft.promoPopup, enabled: e.target.checked } })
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
                        setDraft({ ...draft, promoPopup: { ...draft.promoPopup, title: e.target.value } })
                      }
                    />
                  </div>
                  <div className="field">
                    <label>ข้อความปุ่มปิด</label>
                    <input
                      value={draft.promoPopup.ctaText}
                      onChange={(e) =>
                        setDraft({ ...draft, promoPopup: { ...draft.promoPopup, ctaText: e.target.value } })
                      }
                    />
                  </div>
                  <div className="field">
                    <label>รายละเอียดโปรโมชัน</label>
                    <input
                      value={draft.promoPopup.body}
                      onChange={(e) =>
                        setDraft({ ...draft, promoPopup: { ...draft.promoPopup, body: e.target.value } })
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

              <h3>5. กล้อง สตูดิโอ เครื่องปริ้น และหน้าดาวน์โหลด</h3>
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
                      setDraft({ ...draft, studio: { ...draft.studio, filtersEnabled: e.target.checked } })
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
                    setDraft({ ...draft, download: { ...draft.download, emailEnabled: e.target.checked } })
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
            </div>
          </div>
        )}
      </div>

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
