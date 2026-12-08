const MASCOT_SRC = '/lobfon/mascot.png';

export interface LobfonPrintingProps {
  printStatus: 'idle' | 'printing' | 'printed' | 'skipped' | 'failed';
  copies: number;
}

export function LobfonPrinting({ printStatus, copies }: LobfonPrintingProps) {
  const pct =
    printStatus === 'printed' || printStatus === 'skipped' || printStatus === 'failed'
      ? 100
      : printStatus === 'printing'
        ? 60
        : 25;

  return (
    <div className="lf-printing-v2">
      <div className="lf-print-hero">
        <div className="lf-print-icon" aria-hidden="true">
          ⎙
        </div>
        <p>กำลังส่งรอยยิ้มออกมา…</p>
        <img src={MASCOT_SRC} alt="" className="lf-mascot-print" />
      </div>
      <aside className="lf-print-side">
        <span className="lf-section-chip soft">04 / รับรูป</span>
        <h1 className="lf-screen-title">รูปสวยกำลังมา!</h1>
        <p className="lf-screen-sub">กำลังพิมพ์รูปของคุณ กรุณารอรับที่ช่องด้านล่าง</p>
        <div className="lf-progress-meta">
          <span>กำลังพิมพ์</span>
          <span>{pct}%</span>
        </div>
        <div className="lf-progress-track">
          <div className="lf-progress-fill" style={{ width: `${pct}%` }} />
        </div>
        <p className="lf-print-checks">
          ✓ จัดรูปพร้อมแล้ว •{' '}
          {printStatus === 'skipped'
            ? 'โหมดไฟล์ดิจิทัล'
            : printStatus === 'failed'
              ? 'พิมพ์ไม่สำเร็จ — รับไฟล์ผ่าน QR ได้'
              : `กำลังพิมพ์ ${copies} ใบ`}
        </p>
        <p className="lf-warn-line">อย่าดึงกระดาษระหว่างพิมพ์นะ</p>
        <p className="lf-foot-note">โปรดอยู่ที่ตู้จนกว่าจะพิมพ์เสร็จ</p>
        <p className="lf-foot-note dim">ไม่ต้องแตะหน้าจอ ระบบจะไปต่ออัตโนมัติ</p>
      </aside>
    </div>
  );
}
