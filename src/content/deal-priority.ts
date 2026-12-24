import { kstDayIndex } from "../config/kst";

/** Four full KST weeks balance each weekday twice per arm in the same 16:00 slot.
 *  Frozen historical window: `dealCandidateValid` and `readDealBatch` validate saved `priorityArm` values
 *  against the record's immutable `observedAt`, so never alter or delete these constants after the trial ends. */
export const DEAL_PRIORITY_START = "2026-12-17";
export const DEAL_PRIORITY_DAYS = 28;
const startDay = kstDayIndex(Date.parse(DEAL_PRIORITY_START + "T00:00:00+09:00"));
export type DealPriorityArm = "standard" | "focus";

export function dealPriorityArm(now: number, slot: number | undefined): DealPriorityArm | undefined {
  const day = kstDayIndex(now) - startDay;
  if (slot !== 2 || !Number.isInteger(day) || day < 0 || day >= DEAL_PRIORITY_DAYS) return undefined;
  return day % 2 === 0 ? "focus" : "standard";
}
