import type { PersonaId } from "../config/personas";
import type { PersonaContextReader } from "../content/persona-generation-context";
import type { BrowserBlocked, BrowserCandidate, CommenterProof, ReactionProof } from "./browser";
import type { ReciprocityResult } from "./reciprocity";
import type { BrowserReciprocityPorts, FollowReturnTarget } from "./reciprocity-browser";
import { unresolvedRecords } from "./reciprocity-journal";
import type { FollowReturnEntry, ReciprocityEntry } from "./reciprocity-journal";
import type { AcknowledgementResult, CommentLikeResult } from "./reciprocity-responses";

/** Follower-list read summary: counts only, never member names. `skipped` maps a reason to how many people it covered. */
export type FollowerSummary = { readonly members: number; readonly pages: number; readonly complete: boolean; readonly malformed: number;
  readonly skipped: Readonly<Record<string, number>> };
/** Observed activity events by type after duplicate removal; `ignored` counts cards that never qualified. */
export type Collected = { readonly reply: number; readonly like: number; readonly repost: number; readonly follow: number; readonly ignored: number };
export type ReturnEvidence = { readonly proof: CommenterProof; readonly reaction?: undefined } | { readonly reaction: ReactionProof; readonly proof?: undefined };
export type RunValue = (ReciprocityResult | BrowserBlocked | AcknowledgementResult | CommentLikeResult |
  { readonly status: "deferred"; readonly reason: "target_pending"; readonly pending: ReturnType<typeof unresolvedRecords>;
    readonly checkedPosts: number; readonly skipped: readonly { readonly username: string; readonly reason: string }[];
    readonly unavailable: readonly { readonly source: string; readonly detail: string }[] } |
  { readonly status: "deferred"; readonly reason: "deadline"; readonly detail: "bundle_settlement_unbounded"; readonly owed: number } |
  { readonly status: "deferred"; readonly reason: "native_read_resource_timeout"; readonly detail: string } |
  { readonly status: "invalid_response" } |
  { readonly status: "follow_back_planned"; readonly target: FollowReturnTarget; readonly limit: null } |
  { readonly status: "follow_back_recorded"; readonly followReturn: FollowReturnEntry;
    readonly outcome?: BrowserBlocked | { readonly status: "uncertain"; readonly reason: "browser_confirmation" } } |
  { readonly status: "selection_changed"; readonly selectedPostId: string } |
  { readonly status: "planned"; readonly candidate: BrowserCandidate; readonly used: number; readonly limit: number | null;
    readonly commentPlanned: boolean; readonly proof?: CommenterProof; readonly reaction?: ReactionProof;
    readonly collected?: Collected } |
  { readonly status: "no_action"; readonly checkedPosts: number;
    readonly skipped: readonly { readonly username: string; readonly reason: string }[];
    readonly unavailable: readonly { readonly source: string; readonly detail: string }[]; readonly collected?: Collected;
    readonly followers?: FollowerSummary; readonly invitations?: { readonly checkedPosts: number } }) &
  { readonly response?: AcknowledgementResult; readonly skipped?: readonly { readonly username: string; readonly reason: string }[];
    readonly pending?: ReturnType<typeof unresolvedRecords>; readonly entries?: readonly ReciprocityEntry[];
    readonly stopReason?: "deadline" | "follow_back_start_budget" | "quiet_scan_budget" };
export type RunResult = { readonly code: 0 | 1; readonly value: RunValue };
export type FollowerRunResult = RunResult & { readonly value: {
  readonly followers?: FollowerSummary; readonly followReturns?: readonly FollowReturnEntry[];
  readonly stopReason?: RunValue["stopReason"];
} };
export type AllInteractionsOptions = {
  readonly owner: string;
  readonly persona: PersonaId;
  readonly personaContext?: PersonaContextReader;
  readonly queries: readonly string[];
  readonly limit: number;
  readonly execute: boolean;
  readonly invitations: boolean;
  readonly followRetryAt?: number;
  /** Executing runs start no owed return or rotation phase at or after this instant; started work still settles.
   * Deliberately not `deadlineAt`, which would change the owed-return and invitation semantics these options feed. */
  readonly admissionDeadlineAt?: number;
  /** The job's kill deadline: the invitation phase starts no comment generation or bundle that could not settle before it. */
  readonly jobDeadlineAt?: number;
};

/** Raw reply cards collected before durable handled replies are removed and the verification scan limit applies. */
export const RAW_CARD_LIMIT = 50;
/** Limit scheduled read-only exploration, not effect count, policy or pacing. */
export const QUIET_SCAN_MS = 45_000;
/** Owner decision 2026-11-23: "탐색 시간 45→60초". */
export const DISCOVERY_QUIET_SCAN_MS = 60_000;

export function unreachable(value: never): never { throw new TypeError(`Unexpected browser run result: ${typeof value}`); }

export async function pendingResult(result: RunResult, ports: BrowserReciprocityPorts, deferNoAction = true): Promise<RunResult> {
  const pending = unresolvedRecords(await ports.store.read());
  if (pending.length === 0) return result;
  return { code: result.code, value: deferNoAction && result.code === 0 && result.value.status === "no_action"
    ? { ...result.value, status: "deferred", reason: "target_pending", pending }
    : { ...result.value, pending } };
}

export function settled(result: ReciprocityResult): RunResult {
  switch (result.status) {
    case "recorded": return { code: result.entry.status === "succeeded" || result.entry.status === "requested" ||
      result.entry.status === "rejected" && result.outcome === undefined && result.entry.actions.follow === "done" &&
      result.entry.actions.like === "pending" && result.entry.actions.repost === "pending" ? 0 : 1, value: result };
    case "quota": case "clock_rollback": case "duplicate": case "author_cooldown": return { code: 0, value: result };
    case "blocked": case "unresolved": return { code: 1, value: result };
    default: return unreachable(result);
  }
}
