import { kstDayIndex } from "../config/kst";

/** Ended early after 8 KST days (2026-12-17..2026-12-24) when the 16:00 automatic slot was retired.
 *  Frozen historical window: `dealCandidateValid`, `readDealBatch`, and `readDealPriorityObservations` validate saved
 *  `priorityArm` values against the record's immutable `observedAt`/`publishedAt`, so keep 2026-12-17..2026-12-24 intact. */
export const DEAL_PRIORITY_START = "2026-12-17";
export const DEAL_PRIORITY_DAYS = 8;
const startDay = kstDayIndex(Date.parse(DEAL_PRIORITY_START + "T00:00:00+09:00"));
export type DealPriorityArm = "standard" | "focus";

export function dealPriorityArm(now: number, slot: number | undefined): DealPriorityArm | undefined {
  const day = kstDayIndex(now) - startDay;
  if (slot !== 2 || !Number.isInteger(day) || day < 0 || day >= DEAL_PRIORITY_DAYS) return undefined;
  return day % 2 === 0 ? "focus" : "standard";
}
