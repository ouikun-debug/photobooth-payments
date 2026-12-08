const MASCOT_SRC = '/lobfon/mascot.png';

export interface LobfonWelcomeProps {
  canStart: boolean;
  onStart: () => void;
}

export function LobfonWelcome({ canStart, onStart }: LobfonWelcomeProps) {
  return (
    <div className="lf-welcome-v2">
      <div className="lf-welcome-copy">
        <span className="lf-pill-tag">☂ RAINY DAY, HAPPY MEMORY</span>
        <h1 className="lf-hero-title">ฝนตกก็ไม่เป็นไร มาถ่ายรูปกัน!</h1>
        <p className="lf-hero-sub">แวะหลบฝน เก็บรอยยิ้ม แล้วพกความทรงจำกลับบ้าน</p>
        <div className="lf-feature-pills">
          <span>3 ช็อตสุดสนุก</span>
          <span>รับรูป + GIF</span>
        </div>
        {!canStart && <div className="err-text">ยังไม่ได้ตั้งค่าหมวดหมู่หรือกรอบรูปใน Admin</div>}
      </div>

      <div className="lf-welcome-hero-card">
        <img src={MASCOT_SRC} alt="" className="lf-welcome-mascot" />
      </div>

      <div className="lf-welcome-bottom">
        <p className="lf-welcome-hint">พร้อมแล้วใช่ไหม? แค่แตะแล้วมาเริ่มกันเลย</p>
        <button type="button" className="lf-btn-primary lf-btn-xl" disabled={!canStart} onClick={onStart}>
          แตะเพื่อเริ่มถ่ายรูป →
        </button>
      </div>
    </div>
  );
}
