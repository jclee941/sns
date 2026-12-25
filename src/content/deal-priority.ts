import { kstDayIndex } from "../config/kst";

/** Ended early after 8 KST days (2026-12-17..2026-12-24) when the 16:00 automatic slot was retired.
 *  Historical validators must use `historicalDealPriorityArm` (original 28-day schedule) so drafts, batches, and
 *  observations already persisted on 2026-12-25 before rollout stay readable and valid. */
export const DEAL_PRIORITY_START = "2026-12-17";
export const DEAL_PRIORITY_DAYS = 8;
export const DEAL_PRIORITY_HISTORICAL_DAYS = 28;
const startDay = kstDayIndex(Date.parse(DEAL_PRIORITY_START + "T00:00:00+09:00"));
export type DealPriorityArm = "standard" | "focus";

function priorityArmWithin(now: number, slot: number | undefined, days: number): DealPriorityArm | undefined {
  const day = kstDayIndex(now) - startDay;
  if (slot !== 2 || !Number.isInteger(day) || day < 0 || day >= days) return undefined;
  return day % 2 === 0 ? "focus" : "standard";
}

/** Active assignment for new deal collection (ended after 2026-12-24). */
export function dealPriorityArm(now: number, slot: number | undefined): DealPriorityArm | undefined {
  return priorityArmWithin(now, slot, DEAL_PRIORITY_DAYS);
}

/** Frozen historical validator covering the original 28-day window (2026-12-17..2027-01-13), including records saved on 2026-12-25. */
export function historicalDealPriorityArm(now: number, slot: number | undefined): DealPriorityArm | undefined {
  return priorityArmWithin(now, slot, DEAL_PRIORITY_HISTORICAL_DAYS);
}
