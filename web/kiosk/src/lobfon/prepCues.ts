/**
 * LobFon prep screen (before Live View opens): replace cold 3-2-1 digits
 * with short Gen Z Thai cues. Keys match remaining seconds in App prep timer.
 */
export type PrepCue = {
  main: string;
  hint: string;
};

const PREP_CUES: Record<number, PrepCue> = {
  3: { main: 'เตรียมตัว~', hint: 'จัดทรง + โพสได้เลย' },
  2: { main: 'มองกล้อง!', hint: 'Chin up นิดนึง~' },
  1: { main: 'ยิ้ม!', hint: 'Cheese~ พร้อมถ่าย' },
};

export function prepCueForSecond(value: number): PrepCue {
  const n = Math.max(1, Math.floor(Number(value) || 1));
  return PREP_CUES[n] || PREP_CUES[1];
}

export function prepCueSequence(): PrepCue[] {
  return [3, 2, 1].map((s) => prepCueForSecond(s));
}
