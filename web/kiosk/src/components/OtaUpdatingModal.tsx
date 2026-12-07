import { CheckCircle2, Clock, Download, RefreshCw } from 'lucide-react';
import type { BridgeOtaProgress } from '../../../shared/types';

export function formatOtaEtaTh(etaSeconds: number | null | undefined): string {
  if (etaSeconds === null || etaSeconds === undefined || !Number.isFinite(etaSeconds)) {
    return 'คาดว่าใช้เวลาประมาณ ~30–45 วินาที';
  }
  const sec = Math.max(0, Math.round(etaSeconds));
  if (sec === 0) return 'อัปเดตเสร็จแล้ว · กำลังเปิดหน้าจอพร้อมถ่ายรูป';
  if (sec <= 10) return 'ใกล้เสร็จแล้ว (อีกไม่เกิน ~10 วินาที)';
  if (sec < 60) return `คาดว่าเสร็จในอีกประมาณ ~${sec} วินาที`;
  const mins = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem >= 10 ? `คาดว่าเสร็จในอีกประมาณ ~${mins} นาที ${rem} วินาที` : `คาดว่าเสร็จในอีกประมาณ ~${mins} นาที`;
}

export function getOtaStageIndex(progress: number, status: BridgeOtaProgress['status']): number {
  if (status === 'succeeded' || progress >= 100) return 3;
  if (status === 'restarting' || progress >= 78) return 2;
  if (status === 'verifying' || progress >= 60) return 1;
  return 0;
}

const STAGES = ['ดาวน์โหลด', 'ตรวจสอบ', 'ติดตั้ง & รีสตาร์ต', 'พร้อมใช้งาน'];

interface Props {
  otaProgress: BridgeOtaProgress;
}

export function OtaUpdatingModal({ otaProgress }: Props) {
  const pct = Math.max(0, Math.min(100, Math.round(otaProgress.progress || 0)));
  const isDone = otaProgress.status === 'succeeded' || pct >= 100;
  const activeStage = getOtaStageIndex(pct, otaProgress.status);
  const etaText = formatOtaEtaTh(isDone ? 0 : otaProgress.etaSeconds);

  return (
    <div
      className="modal-mask ota-modal-mask"
      role="dialog"
      aria-modal="true"
      aria-label="กำลังอัปเดตระบบตู้ถ่ายรูป"
    >
      <div className="modal-card ota-modal-card">
        <div className="ota-modal-icon" aria-hidden="true">
          {isDone ? (
            <CheckCircle2 size={36} />
          ) : otaProgress.status === 'restarting' ? (
            <RefreshCw size={34} className="ota-spin" />
          ) : (
            <Download size={34} />
          )}
        </div>

        <div className="ota-modal-eyebrow-row">
          <span className="kiosk-eyebrow">SYSTEM UPDATE</span>
          {otaProgress.targetVersion && (
            <span className="ota-version-pill">v{otaProgress.targetVersion}</span>
          )}
        </div>

        <h2 className="ota-modal-title">{isDone ? 'อัปเดตระบบเสร็จเรียบร้อย!' : 'กำลังอัปเดตระบบตู้ถ่ายรูป'}</h2>
        <p className="ota-modal-subtitle">
          {isDone
            ? 'กำลังเปิดหน้าจอพร้อมถ่ายรูปให้อัตโนมัติในอีกสักครู่ครับ'
            : 'ระบบกำลังอัปเดตอัตโนมัติเพื่อเพิ่มความเสถียรของกล้องและภาพถ่าย กรุณารอสักครู่ ตู้จะกลับมาพร้อมใช้งานโดยอัตโนมัติครับ'}
        </p>

        <div className="ota-progress-header">
          <span className="ota-eta-pill">
            <Clock size={15} /> {etaText}
          </span>
          <strong className="ota-pct-num">{pct}%</strong>
        </div>

        <div
          className="ota-bar-track"
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="ความคืบหน้าการอัปเดตระบบ"
        >
          <div className={`ota-bar-fill ${isDone ? 'done' : ''}`} style={{ width: `${Math.max(4, pct)}%` }} />
        </div>

        <div className="ota-stage-row">
          {STAGES.map((label, idx) => {
            const state = idx < activeStage ? 'done' : idx === activeStage ? 'active' : 'pending';
            return (
              <div key={label} className={`ota-stage-pill ${state}`}>
                <span className="ota-stage-dot">{idx < activeStage || isDone ? '✓' : idx + 1}</span>
                <span>{label}</span>
              </div>
            );
          })}
        </div>

        {otaProgress.message && <div className="ota-step-message">{otaProgress.message}</div>}
      </div>
    </div>
  );
}
