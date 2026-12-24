import { kstDayIndex } from "../config/kst";

/** Two full KST weeks counterbalance each weekday across slots 1 (12:00) and 3 (20:00). Slot 2 (16:00) stays untouched. */
export const DEAL_FORMAT_TRIAL_START = "2026-12-17";
export const DEAL_FORMAT_TRIAL_DAYS = 14;
const startDay = kstDayIndex(Date.parse(DEAL_FORMAT_TRIAL_START + "T00:00:00+09:00"));
export type DealFormatArm = "card" | "text";

export function dealFormatArm(now: number, slot: number | undefined): DealFormatArm | undefined {
  const day = kstDayIndex(now) - startDay;
  if ((slot !== 1 && slot !== 3) || !Number.isInteger(day) || day < 0 || day >= DEAL_FORMAT_TRIAL_DAYS) return undefined;
  const textFirst = day % 2 === 1;
  return slot === 1 ? (textFirst ? "text" : "card") : (textFirst ? "card" : "text");
}
