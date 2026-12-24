import type { NormalDraft, NormalSnapshot } from "../content/normal-posts";
import type { PersonaId } from "../config/personas";
import type { ReviewBacklog } from "./review-types";

const reviewed = (snapshot: NormalSnapshot, persona: PersonaId): readonly NormalDraft[] =>
  snapshot.drafts.filter(draft => draft.ownerReview !== undefined && draft.persona === persona);

/** Undecided or approved-but-unpublished candidates; never changes a decision or delivery. */
export function reviewBacklog(snapshot: NormalSnapshot, persona: PersonaId, limit: number): ReviewBacklog {
  const pending = reviewed(snapshot, persona).filter(draft => draft.status === "draft" && draft.ownerReview?.rejection === undefined).length;
  return { pending, limit, available: Math.max(0, limit - pending), full: pending >= limit };
}
/** Candidates never offered: no delivery intent, decision or publication. Oldest first. */
export function offerableReviewCandidates(snapshot: NormalSnapshot, persona: PersonaId): readonly NormalDraft[] {
  return reviewed(snapshot, persona).filter(draft => draft.status === "draft" && draft.ownerReview?.delivery === undefined && draft.ownerReview?.rejection === undefined)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}
