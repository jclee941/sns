import { kstDayIndex } from "../config/kst";

/** Ended early after 8 KST days (2026-12-17..2026-12-24): text arm CTR lagged card by -62%, so 2026-12-25+ returns to card-only.
 *  Frozen historical window: `dealCandidateValid` and `readDealFormatObservations` validate saved `formatArm` values
 *  against the record's immutable `observedAt`/`publishedAt`, so keep 2026-12-17..2026-12-24 assignments intact. */
export const DEAL_FORMAT_TRIAL_START = "2026-12-17";
export const DEAL_FORMAT_TRIAL_DAYS = 8;
const startDay = kstDayIndex(Date.parse(DEAL_FORMAT_TRIAL_START + "T00:00:00+09:00"));
export type DealFormatArm = "card" | "text";

export function dealFormatArm(now: number, slot: number | undefined): DealFormatArm | undefined {
  const day = kstDayIndex(now) - startDay;
  if ((slot !== 1 && slot !== 3) || !Number.isInteger(day) || day < 0 || day >= DEAL_FORMAT_TRIAL_DAYS) return undefined;
  const textFirst = day % 2 === 1;
  return slot === 1 ? (textFirst ? "text" : "card") : (textFirst ? "card" : "text");
}
