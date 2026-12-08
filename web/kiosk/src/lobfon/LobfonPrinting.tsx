export interface LobfonPrintingProps {
  printStatus: 'idle' | 'printing' | 'printed' | 'skipped' | 'failed';
  copies: number;
}

export function LobfonPrinting({ printStatus, copies }: LobfonPrintingProps) {
  const label =
    printStatus === 'printing'
      ? 'กำลังพิมพ์รูป…'
      : printStatus === 'printed'
        ? `พิมพ์เรียบร้อย ${copies} ใบ`
        : printStatus === 'failed'
          ? 'พิมพ์ไม่สำเร็จ — ยังรับไฟล์ดิจิทัลได้'
          : printStatus === 'skipped'
            ? 'โหมดไฟล์ดิจิทัล (ไม่พิมพ์)'
            : 'กำลังประมวลผลรูป…';

  return (
    <div className="lf-printing">
      <div className="lf-printing-spinner" aria-hidden="true" />
      <h2>{label}</h2>
      <p>รอสักครู่ ระบบจะพาไปหน้ารับรูปอัตโนมัติ</p>
      <div className="lf-printing-bar">
        <div
          className={`lf-printing-fill ${printStatus === 'printing' || printStatus === 'idle' ? 'pulse' : 'done'}`}
        />
      </div>
    </div>
  );
}
