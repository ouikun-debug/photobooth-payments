import type { KioskScreenName } from '../utils/inactivity';

export type LobfonJourneyId = 'frame' | 'pay' | 'shoot' | 'receive';

export const LOBFON_JOURNEY: Array<{ id: LobfonJourneyId; label: string }> = [
  { id: 'frame', label: 'เลือกกรอบ' },
  { id: 'pay', label: 'ชำระเงิน' },
  { id: 'shoot', label: 'ถ่ายรูป' },
  { id: 'receive', label: 'รับรูป' },
];

const SCREEN_TO_JOURNEY: Record<KioskScreenName, LobfonJourneyId | null> = {
  welcome: null,
  tutorial: 'frame',
  'select-category': 'frame',
  'select-frame': 'frame',
  payment: 'pay',
  paid: 'pay',
  countdown: 'shoot',
  capture: 'shoot',
  review: 'shoot',
  printing: 'receive',
  result: 'receive',
};

export function lobfonJourneyIdForScreen(screen: KioskScreenName): LobfonJourneyId | null {
  return SCREEN_TO_JOURNEY[screen] ?? null;
}

export function lobfonJourneyIndex(screen: KioskScreenName): number {
  const id = lobfonJourneyIdForScreen(screen);
  if (!id) return -1;
  return LOBFON_JOURNEY.findIndex((j) => j.id === id);
}

/** Default howto copy when Admin tutorial steps are empty/short (Figma 02). */
export const LOBFON_DEFAULT_HOWTO = [
  {
    title: 'เลือกกรอบที่ชอบ',
    description: 'เลือกหมวดและดีไซน์กรอบ แล้วตั้งจำนวนใบปริ้น',
  },
  {
    title: 'สแกนจ่าย PromptPay',
    description: 'ชำระผ่าน QR หรือใช้คูปอง / บัตรคิวได้ทันที',
  },
  {
    title: 'ถ่าย 3 ช็อต แล้วรับรูป',
    description: 'โพสท่าตามจังหวะ แต่งโทน แล้วรับไฟล์ผ่าน QR',
  },
] as const;
