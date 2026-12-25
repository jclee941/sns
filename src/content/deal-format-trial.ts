import { kstDayIndex } from "../config/kst";

/** Ended early after 8 KST days (2026-12-17..2026-12-24): text arm CTR lagged card by -62%, so 2026-12-25+ returns to card-only.
 *  Historical validators must use `historicalDealFormatArm` (original 14-day schedule) so drafts, batches, and observations
 *  already persisted on 2026-12-25 before rollout stay readable and valid. */
export const DEAL_FORMAT_TRIAL_START = "2026-12-17";
export const DEAL_FORMAT_TRIAL_DAYS = 8;
export const DEAL_FORMAT_TRIAL_HISTORICAL_DAYS = 14;
const startDay = kstDayIndex(Date.parse(DEAL_FORMAT_TRIAL_START + "T00:00:00+09:00"));
export type DealFormatArm = "card" | "text";

function formatArmWithin(now: number, slot: number | undefined, days: number): DealFormatArm | undefined {
  const day = kstDayIndex(now) - startDay;
  if ((slot !== 1 && slot !== 3) || !Number.isInteger(day) || day < 0 || day >= days) return undefined;
  const textFirst = day % 2 === 1;
  return slot === 1 ? (textFirst ? "text" : "card") : (textFirst ? "card" : "text");
}

/** Active assignment for new deal generation (ended after 2026-12-24). */
export function dealFormatArm(now: number, slot: number | undefined): DealFormatArm | undefined {
  return formatArmWithin(now, slot, DEAL_FORMAT_TRIAL_DAYS);
}

/** Frozen historical validator covering the original 14-day window (2026-12-17..2026-12-30), including records saved on 2026-12-25. */
export function historicalDealFormatArm(now: number, slot: number | undefined): DealFormatArm | undefined {
  return formatArmWithin(now, slot, DEAL_FORMAT_TRIAL_HISTORICAL_DAYS);
}
