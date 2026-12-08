const MASCOT_SRC = '/lobfon/mascot.png';

export function LobfonPaid() {
  return (
    <div className="lf-paid">
      <div className="lf-paid-badge" aria-hidden="true">
        ✓
      </div>
      <img src={MASCOT_SRC} alt="" className="lf-mascot lf-mascot-paid" />
      <h2>ชำระเงินสำเร็จ</h2>
      <p>รับชำระเรียบร้อยแล้ว · เตรียมตัวถ่ายรูปได้เลย</p>
    </div>
  );
}
