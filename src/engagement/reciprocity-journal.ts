// Reciprocity journal facade: types, strict parsers, pure admission transitions, and lock-bound persistence.
export { ReciprocityStateError } from "./reciprocity-state-error";
export { evaluateUnfollow } from "./unfollow-state";
export { unresolvedRecords, unresolvedTarget } from "./reciprocity-unresolved";
export type { ReciprocityAcknowledgement, ReciprocityComment } from "./reciprocity-comment";
export type { FollowReturnEntry, FollowReturnOutcome } from "./follow-returns-state";
export {
  DAY_MS,
  INBOUND_RECOVERY_BACKOFF,
  RECOVERY_ISOLATE_AFTER,
  RECOVERY_SKIP_BACKOFF,
} from "./reciprocity-journal-types";
export type {
  AcknowledgementInput,
  AcknowledgementPlan,
  CommentLike,
  CommentObservation,
  FollowReturnInput,
  FollowReturnPlan,
  ReciprocityActionState,
  ReciprocityActions,
  ReciprocityEntry,
  ReciprocityInput,
  ReciprocityJournal,
  ReciprocityOrder,
  ReciprocityPlan,
  ReciprocitySource,
  ReciprocityStore,
  RecoverySkip,
  UnresolvedReciprocityRecord,
} from "./reciprocity-journal-types";
export {
  REENGAGE_COOLDOWN_MS,
  confirmedEffect,
  engagedActor,
  handledActors,
  observeActorIdentity,
  parseJournal,
  parseRecoverySkips,
  pendingActorIdentities,
  recoverySkipKey,
  reengageCooldownMs,
  reengageCounts,
  sameComment,
  sameReturn,
  unresolvedRecord,
  updateRecoverySkips,
} from "./reciprocity-journal-parse";
export {
  evaluateAcknowledgement,
  evaluateCommentLike,
  evaluateFollowReturn,
  evaluateFollowReturnQuarantine,
  evaluateReciprocity,
} from "./reciprocity-journal-transitions";
export { createReciprocityStore, hasReciprocityJournal } from "./reciprocity-journal-store";
