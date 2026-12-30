import type { QualityCache } from "./account-quality";
import type { CommenterProof } from "./browser-comments";
import type { FollowOrigin } from "./browser-followers";
import type { ReactionProof } from "./browser-reactions";
import type { DiscoverySkip } from "./discovery-skip-memory";
import { FOLLOW_RECOVERY_BACKOFF, type FollowRecoveryDeferral } from "./follow-return-recovery-state";
import type { FollowReturnEntry } from "./follow-returns-state";
import type { FollowerSnapshotStore } from "./follower-snapshot";
import type { FollowerScanPacingStore } from "./follower-scan-pacing";
import type { NativeHistory } from "./native-history";
import type { OwedSkip } from "./owed-skips";
import type { ReciprocityAcknowledgement, ReciprocityComment } from "./reciprocity-comment";
import type { FollowReturnQuarantine, ReciprocityQuarantine } from "./reciprocity-quarantine";
import type { ACTIONS } from "./reciprocity-unresolved";
import type { RelationshipProof } from "./relationship-proof";
import type { UnfollowSkip } from "./unfollow-skips";
import type { UnfollowEntry } from "./unfollow-state";

export const DAY_MS = 86_400_000;
/** Target-local inbound recovery reads: six hours, doubling to a seven-day ceiling. */
export const INBOUND_RECOVERY_BACKOFF = [DAY_MS / 4, DAY_MS / 2, DAY_MS, 2 * DAY_MS, 4 * DAY_MS, 7 * DAY_MS] as const;
export const KNOWN = ["pending", "done", "already"] as const;
export const COMPLETE = ["done", "already"] as const;
export type ReciprocityActionState = typeof KNOWN[number] | "uncertain";
export type ReciprocityActions<S extends ReciprocityActionState = ReciprocityActionState> = Readonly<Record<typeof ACTIONS[number], S>>;
export type ReciprocitySource = "inbound" | "discovery";
export type Target = {
  readonly source: ReciprocitySource;
  readonly targetUsername: string;
  readonly targetWebId?: string;
  /** Canonical numeric ID; the caller must verify its association with the observed post. */
  readonly postId: string;
  readonly attemptedAt: number;
  /** Absent on legacy attempts; never backfilled from a later relationship read. */
  readonly followOrigin?: FollowOrigin;
};
/** Immutable marker: the participation comment is confirmed before any follow/like/repost. Absent means the legacy order. */
export type ReciprocityOrder = "comment-first";
export type ReciprocityEntry = Target & { readonly comment?: ReciprocityComment; readonly proof?: CommenterProof;
  /** Like/repost/follow return evidence; mutually exclusive with `proof`. Absent for every legacy and commenter entry. */
  readonly reaction?: ReactionProof;
  readonly order?: ReciprocityOrder;
  /** Discovery only: whether admission was a re-engagement (또하리), fixed at reservation. Absent on legacy entries; never backfilled. */
  readonly reengage?: boolean } & (
  | { readonly status: "intent"; readonly actions: ReciprocityActions<typeof KNOWN[number]>; readonly completedAt?: never }
  | { readonly status: "uncertain"; readonly actions: ReciprocityActions; readonly completedAt?: never }
  | { readonly status: "succeeded"; readonly actions: ReciprocityActions<typeof COMPLETE[number]>; readonly completedAt: number }
  | { readonly status: "rejected"; readonly actions: ReciprocityActions<typeof KNOWN[number]>; readonly completedAt: number }
  /** Exact accepted private request, not an established follow; the suffix was never dispatched. */
  | { readonly status: "requested"; readonly source: "discovery";
      readonly actions: { readonly follow: "requested"; readonly like: "pending"; readonly repost: "pending" }; readonly completedAt: number }
);
export interface ReciprocityJournal {
  readonly version: 1;
  readonly accountId: string;
  readonly updatedAt: number;
  readonly entries: readonly ReciprocityEntry[];
  /** Append-only read deferrals; never settle, reset or authorize replay of the associated attempt. */
  readonly inboundRecoveryDeferrals?: readonly { readonly postId: string; readonly attemptedAt: number;
    readonly targetUsername: string; readonly failedAt: number; readonly failures: number; readonly retryAt: number }[];
  /** Exact persisted-reply receipt read deferrals; the associated comment and effects remain immutable. */
  readonly persistedReplyDeferrals?: ReciprocityJournal["inboundRecoveryDeferrals"];
  /** Negative or unavailable follow-reconciliation reads of uncertain discovery follows; the entry itself stays unchanged. */
  readonly discoveryFollowDeferrals?: ReciprocityJournal["inboundRecoveryDeferrals"];
  /** Append-only canonical web identity observations; old pending attempt bytes remain unchanged. */
  readonly actorIdentities?: readonly { readonly username: string; readonly webId: string; readonly observedAt: number;
    readonly postId: string; readonly attemptedAt: number; readonly kind: "bundle" | "like" | "reply" }[];
  /** Short replies to incoming participation comments. Absent until the first one; bundle entries never hold them. */
  readonly acknowledgements?: readonly ReciprocityAcknowledgement[];
  /** Separate reservations for likes of exact incoming comments; absent in legacy journals. */
  readonly commentLikes?: readonly CommentLike[];
  /** Real canonical non-participation observations, not reply attempts or effect receipts. */
  readonly commentObservations?: readonly CommentObservation[];
  /** Post-independent follow-backs of owner followers. Absent until the first one and never synthesized when empty. */
  readonly followReturns?: readonly FollowReturnEntry[];
  /** Reserved removals of our aged discovery follows; ambiguous attempts never replay. */
  readonly unfollows?: readonly UnfollowEntry[];
  readonly unfollowObservations?: readonly RelationshipProof[];
  /** Explicit exact-target exception; never changes an old effect outcome. */
  readonly quarantines?: readonly ReciprocityQuarantine[];
  /** Explicit exact follow reservation exception; absence in old journals stays absent. */
  readonly followQuarantines?: readonly FollowReturnQuarantine[];
  /** Immutable history from the retired native coordinator; never a grant for the replacement route. */
  readonly nativeExchange?: NativeHistory;
}
export type CommentObservation = { readonly proof: CommenterProof; readonly body: string; readonly cardAt: number };
/** A durable reservation whose unknown effect excludes its actor and exact target. */
export type CommentLike = {
  readonly proof: CommenterProof;
  readonly attemptedAt: number;
} & (
  | { readonly status: "intent" | "uncertain" }
  | { readonly status: "succeeded"; readonly completedAt: number; readonly result: "done" | "already" }
  | { readonly status: "rejected"; readonly completedAt: number }
);
export type UnresolvedReciprocityRecord = ReciprocityEntry | ReciprocityAcknowledgement | FollowReturnEntry | CommentLike | UnfollowEntry;
export interface ReciprocityInput {
  readonly accountId: string;
  readonly source: ReciprocitySource;
  readonly targetUsername: string;
  readonly targetWebId?: string;
  readonly postId: string;
  readonly now: number;
  readonly followOrigin?: FollowOrigin;
  /** Omitted means the legacy cap of 3; null explicitly disables only the bundle quota. */
  readonly cap?: number | null;
  readonly commentText?: string;
  /** Commenter-return evidence: the reply and (commenter, parent) pair deduplicate permanently. */
  readonly proof?: CommenterProof;
  /** Like/repost/follow-return evidence: (kind, actor, parent) deduplicates permanently. Cannot accompany `proof`. */
  readonly reaction?: ReactionProof;
  /** Comment-first reservation: requires commentText and a discovery source. */
  readonly order?: ReciprocityOrder;
  /** Discovery re-engagement of an actor the caller proves is still followed live: a confirmed earlier bundle no longer
   * excludes a new post, but `REENGAGE_COOLDOWN_MS` from that actor's latest terminal bundle (handle or web ID) applies. */
  readonly reengage?: true;
}
export type ReciprocityPlan =
  | { readonly status: "planned"; readonly journal: ReciprocityJournal; readonly entry: Extract<ReciprocityEntry, { readonly status: "intent" }>; readonly used: number; readonly limit: number | null }
  | { readonly status: "duplicate"; readonly entry: ReciprocityEntry }
  | { readonly status: "unresolved"; readonly entry: UnresolvedReciprocityRecord }
  | { readonly status: "author_cooldown" | "clock_rollback"; readonly retryAt: number }
  | { readonly status: "quota"; readonly used: number; readonly limit: number; readonly retryAt: number | null };
export interface AcknowledgementInput {
  readonly accountId: string;
  /** The verified incoming comment; its body travels separately as `incomingText`. */
  readonly proof: CommenterProof;
  readonly incomingText: string;
  readonly text: string;
  readonly now: number;
}
export type AcknowledgementPlan =
  | { readonly status: "planned"; readonly journal: ReciprocityJournal;
      readonly acknowledgement: Extract<ReciprocityAcknowledgement, { readonly status: "intent" }> }
  | { readonly status: "duplicate"; readonly acknowledgement: ReciprocityAcknowledgement }
  | { readonly status: "unresolved"; readonly entry: UnresolvedReciprocityRecord }
  | { readonly status: "clock_rollback"; readonly retryAt: number };
/** Follow-back of an owner follower. Admission is explicitly unlimited: no daily cap exists. `observedAt` is when the live
 * follower list showed the person; it is preserved forever with the reservation. */
export interface FollowReturnInput {
  readonly accountId: string;
  readonly targetUsername: string;
  /** Numeric web account ID of the follower. */
  readonly targetId: string;
  readonly followedBy: true;
  readonly observedAt: number;
  readonly now: number;
}
/** `planned`: save `journal` before dispatch; `followReturn` is its new intent and `limit` is always null (unlimited).
 * `duplicate` never fabricates a receipt: `reason: "follow_return"` carries the prior succeeded record (done, already or
 * requested) or the unchanged explicitly quarantined uncertain record, by ID or username.
 * Older bundle follows are not a reason: the live relation decides.
 * `unresolved`: an open reservation for the same actor or exact target. `clock_rollback`: `now` precedes the journal. */
export type FollowReturnPlan =
  | { readonly status: "planned"; readonly journal: ReciprocityJournal;
      readonly followReturn: Extract<FollowReturnEntry, { readonly status: "intent" }>; readonly limit: null }
  | { readonly status: "duplicate"; readonly reason: "follow_return"; readonly followReturn: FollowReturnEntry }
  | { readonly status: "unresolved"; readonly entry: UnresolvedReciprocityRecord }
  | { readonly status: "clock_rollback"; readonly retryAt: number };
/** Recovery-read backoff reuses the follow-return schedule: 30 min, 2 h, then 6 h. */
export const RECOVERY_SKIP_BACKOFF = FOLLOW_RECOVERY_BACKOFF;
/** All existing backoff tiers get one fresh read before terminal isolation. */
export const RECOVERY_ISOLATE_AFTER = RECOVERY_SKIP_BACKOFF.length + 1;
export type RecoverySkip = {
  readonly key: string; readonly failedAt: number; readonly failures: number; readonly retryAt: number | null;
};
export interface ReciprocityStore {
  readonly followerSnapshot?: FollowerSnapshotStore;
  readonly followerScanPacing?: FollowerScanPacingStore;
  readonly accountQuality?: QualityCache;
  readonly read: () => Promise<ReciprocityJournal>;
  /** Attempt-bound recovery read scheduling, separate from immutable effect history and under the same account lock. */
  readonly followReturnRecovery: {
    readonly read: () => Promise<readonly FollowRecoveryDeferral[]>;
    readonly save: (entries: readonly FollowRecoveryDeferral[]) => Promise<void>;
  };
  /** Per-record recovery-read backoff after a record-scoped failure; never proves, permits or replays an effect. */
  readonly recoverySkips: {
    readonly read: () => Promise<readonly RecoverySkip[]>;
    readonly save: (entries: readonly RecoverySkip[]) => Promise<void>;
  };
  /** Optional read-budget memory beside the strict journal, using this same account lock and write-health state. */
  readonly discoverySkips?: {
    readonly read: () => Promise<readonly DiscoverySkip[]>;
    readonly save: (entries: readonly DiscoverySkip[]) => Promise<void>;
  };
  /** Optional profile-check cooldown memory for stale non-returners; never enters the journal or authorizes removals. */
  readonly unfollowSkips?: {
    readonly read: () => Promise<readonly UnfollowSkip[]>;
    readonly save: (entries: readonly UnfollowSkip[]) => Promise<void>;
  };
  readonly owedSkips?: {
    readonly read: () => Promise<readonly OwedSkip[]>;
    readonly save: (entries: readonly OwedSkip[]) => Promise<void>;
  };
  /** Called once when a dedicated invitation run reaches search, under its FIFO publish turn. */
  readonly advanceDiscoveryOrder?: () => Promise<boolean>;
  /** Insertions revalidate this policy (default 3); updates preserve receipts, not historical quota policy.
   * Pass { cap: plan.limit } when inserting: entries and comment presence never encode admission policy.
   */
  readonly save: (journal: ReciprocityJournal, policy?: Pick<ReciprocityInput, "cap">) => Promise<void>;
  readonly lock: () => Promise<boolean>;
  readonly unlock: () => Promise<void>;
}
