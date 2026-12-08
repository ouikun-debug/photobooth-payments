const MASCOT_SRC = '/lobfon/mascot.png';

export function LobfonPaid() {
  return (
    <div className="lf-paid-v2">
      <div className="lf-status-pill ok">✓ ชำระเงินสำเร็จ</div>
      <h1 className="lf-screen-title">พร้อมนะ… ยิ้มให้กล้อง!</h1>
      <p className="lf-screen-sub">กำลังพาไปหน้าเตรียมตัวถ่ายรูป</p>
      <img src={MASCOT_SRC} alt="" className="lf-mascot-mid" />
    </div>
  );
}
