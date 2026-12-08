const MASCOT_SRC = '/lobfon/mascot.png';

export interface LobfonCountdownProps {
  value: number;
  totalShots: number;
}

export function LobfonCountdown({ value, totalShots }: LobfonCountdownProps) {
  return (
    <div className="lf-countdown-v2">
      <div className="lf-cam-stage">
        <div className="lf-cam-label">CAMERA / ภาพตัวอย่าง</div>
        <div className="lf-cam-hint-top">มองกล้องด้านบน ↑</div>
        <div className="lf-cam-corners" aria-hidden="true" />
        <div className="lf-big-count">{value}</div>
        <div className="lf-cam-hint-bot">ยืนให้อยู่กลางภาพ แล้วโพสได้เลย</div>
      </div>
      <aside className="lf-countdown-side">
        <div className="lf-status-pill ok">✓ ชำระเงินสำเร็จ</div>
        <h1 className="lf-screen-title">พร้อมนะ… ยิ้มให้กล้อง!</h1>
        <p className="lf-screen-sub">กำลังนับถอยหลังก่อนช็อตแรก ถ่ายต่อเนื่องทั้งหมด {totalShots} ช็อต</p>
        <img src={MASCOT_SRC} alt="" className="lf-mascot-side" />
        <p className="lf-foot-note">ไม่ต้องแตะหน้าจอ • ระบบจะถ่ายให้อัตโนมัติ</p>
        <p className="lf-shot-meta">ช็อตที่ 1 จาก {totalShots}</p>
      </aside>
    </div>
  );
}
