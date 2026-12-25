import { cardPublicationDay } from "./card-news-policy";
import { DEAL_THEME, dealAutomaticRequest, dealAutomaticSlot } from "./deal-source";
import type { NormalDraft } from "./normal-posts";

/** Two peak automatic deal slots per KST day (12:00, 20:00), with collection eligibility starting one hour earlier.
 *  The 16:00 slot (slot 2) is retired from automatic scheduling; `dealSlotPublishHour` and `dealAutomaticSlot` keep s2 readable for historical records. */
export const DEAL_AUTO_SLOTS = [
  { slot: 1, collectHour: 11, publishHour: 12 },
  { slot: 3, collectHour: 19, publishHour: 20 },
] as const;

export const slotTime = (day: string, hour: number): number =>
  Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00+09:00`);

export function dealSlotPublishHour(requestId: string | undefined): 12 | 16 | 20 {
  const slot = dealAutomaticSlot(requestId);
  return slot === 1 ? 12 : slot === 2 ? 16 : 20;
}

export function dealSlotCheckAt(requestId: string | undefined, day: string): number {
  const hour = dealSlotPublishHour(requestId);
  return Date.parse(`${day}T${String(hour - 1).padStart(2, "0")}:50:00+09:00`);
}

export const dealOwnerRequest = (requestId: string | undefined, now: number): boolean =>
  requestId !== undefined && new RegExp(`^deal-owner-${cardPublicationDay(now)}-[1-5]$`).test(requestId);
export const dealGrantedRequest = (requestId: string | undefined, now: number): boolean =>
  dealAutomaticRequest(requestId, cardPublicationDay(now)) || dealOwnerRequest(requestId, now);

/** Owner 2026-11-20 ("수정"): an unattempted automatic deal built from a batch collected before its own KST day never
 * publishes automatically and is replaced like a rejection by the same day's batch. */
export const dealCarriedOver = (draft: NormalDraft): boolean =>
  draft.normalTheme === DEAL_THEME && draft.status === "draft" && draft.dealCandidate !== undefined &&
  draft.dealCandidate.requestId?.startsWith("deal-auto-") === true &&
  cardPublicationDay(Date.parse(draft.dealCandidate.observedAt)) !== cardPublicationDay(Date.parse(draft.createdAt));
