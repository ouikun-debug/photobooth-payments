const MASCOT_SRC = '/lobfon/mascot.png';

export interface LobfonCountdownProps {
  value: number;
}

export function LobfonCountdown({ value }: LobfonCountdownProps) {
  return (
    <div className="lf-countdown">
      <img src={MASCOT_SRC} alt="" className="lf-mascot lf-mascot-countdown" />
      <div className="lf-countdown-num" key={value}>
        {value}
      </div>
      <h2>เตรียมตัว!</h2>
      <p>เริ่มถ่ายในอีก… มองกล้อง แล้วยิ้มได้เลย</p>
    </div>
  );
}
