import type { KioskScreenName } from '../utils/inactivity';

export type LobfonJourneyId = 'frame' | 'pay' | 'shoot' | 'receive';

export const LOBFON_JOURNEY: Array<{ id: LobfonJourneyId; label: string; num: string }> = [
  { id: 'frame', label: 'เลือกกรอบ', num: '1' },
  { id: 'pay', label: 'ชำระเงิน', num: '2' },
  { id: 'shoot', label: 'ถ่ายรูป', num: '3' },
  { id: 'receive', label: 'รับรูป', num: '4' },
];

const SCREEN_TO_JOURNEY: Record<KioskScreenName, LobfonJourneyId | null> = {
  welcome: 'frame',
  tutorial: 'frame',
  'select-category': 'frame',
  'select-frame': 'frame',
  payment: 'pay',
  paid: 'shoot',
  countdown: 'shoot',
  capture: 'shoot',
  review: 'shoot',
  printing: 'receive',
  result: 'receive',
};

/** Figma page counter 01–10 */
export const LOBFON_PAGE: Partial<Record<KioskScreenName, string>> = {
  welcome: '01 / 10',
  tutorial: '02 / 10',
  'select-category': '03 / 10',
  'select-frame': '04 / 10',
  payment: '05 / 10',
  countdown: '06 / 10',
  capture: '07 / 10',
  review: '08 / 10',
  printing: '09 / 10',
  result: '10 / 10',
  paid: '05 / 10',
};

export function lobfonJourneyIdForScreen(screen: KioskScreenName): LobfonJourneyId | null {
  return SCREEN_TO_JOURNEY[screen] ?? null;
}

export function lobfonJourneyIndex(screen: KioskScreenName): number {
  const id = lobfonJourneyIdForScreen(screen);
  if (!id) return -1;
  return LOBFON_JOURNEY.findIndex((j) => j.id === id);
}

export const LOBFON_TAGLINE = 'TAKE A LITTLE MEMORY HOME / แวะหลบฝน แล้วเก็บรอยยิ้มกลับบ้าน';

export const LOBFON_DEFAULT_HOWTO = [
  {
    title: 'เลือกกรอบที่ชอบ',
    description: 'เลือกดีไซน์และจำนวนพิมพ์ เลือกได้ตามสไตล์คุณ',
  },
  {
    title: 'ชำระเงิน',
    description: 'สแกน QR หรือชำระที่แคชเชียร์ ใช้คูปองได้ก่อนชำระ',
  },
  {
    title: 'โพสให้เต็มที่',
    description: 'ถ่าย 3 ช็อต แล้วแต่งรูป รับรูปพิมพ์ + รูปและ GIF',
  },
] as const;

export const LOBFON_CATEGORY_BLURBS: Record<string, string> = {
  default: 'เลือกหมวดนี้แล้วไปดูดีไซน์กรอบ',
};
