import type { ThreadsBrowser } from "./browser";
import type { ReciprocityEntry, ReciprocityJournal } from "./reciprocity-journal";
import { unresolvedTarget } from "./reciprocity-unresolved";
import { quarantinedTarget, quarantinedFollowTarget } from "./reciprocity-quarantine";
import { assertNativeAvailable, nativeConflict } from "./native-history";
import type { FollowerSnapshot } from "./follower-snapshot";

export const FULL_FOLLOWER_SCAN_INTERVAL_MS = 72 * 60_000;
export const UNFOLLOW_LIMITS = {
  minimumAge: 86_400_000, automatedAge: 86_400_000, humanAge: 3 * 86_400_000,
  incomingGrace: 7 * 86_400_000, ownEngagementGrace: 2 * 86_400_000,
  disappearanceGrace: 86_400_000, minimumSpacing: 2_000, perRun: 5, daily: 200,
} as const;
/** Upper bound on profile relationship reads per unfollow run so stale-head targets cannot starve the followers queue. */
export const MAX_UNFOLLOW_CHECKS_PER_RUN = 20;
/** Wall-clock ceiling for profile relationship probes per unfollow run so slow timeouts fit inside the followers job budget. */
export const MAX_UNFOLLOW_PROBE_MS = 240_000;
/** Headroom reserved before a followers job deadline so a ~30s probe + 3-step unfollow + cleanup never trigger SIGTERM (exit 143). */
export const UNFOLLOW_SETTLEMENT_MARGIN_MS = 120_000;
/** Minimum remaining budget required before reserving and dispatching a new 3-step unfollow write (before profile + mutation + after readback) so intents are not left stranded. */
export const UNFOLLOW_EFFECT_MARGIN_MS = 90_000;
/** Pace full multi-page follower inventory scans to 72 min (and 6 h while provider/follow holds are active). */
export function fullFollowerScanDue(snapshot: FollowerSnapshot | undefined, now: number, holdUntil: number): boolean {
  if (snapshot === undefined) return true;
  const age = now - snapshot.observedAt;
  if (age < FULL_FOLLOWER_SCAN_INTERVAL_MS) return false;
  if (holdUntil > now) return age >= 6 * 3_600_000;
  return true;
}
export type UnfollowCandidate = { readonly id: string; readonly username: string; readonly followedAt: number; readonly origin?: never };
export type UnfollowPlan = {
  readonly status: "dry_run";
  readonly reason: "execution_disabled";
  readonly candidates: readonly UnfollowCandidate[];
  readonly skipped: Readonly<Record<string, number>>;
};
type Context = {
  readonly persona: "eunji" | "jieun";
  readonly ownerId: string;
  readonly ownerUsername: string;
  readonly now: number;
  /** Includes all current provider holds and follow-only restrictions. Unknown restrictions use Infinity. */
  readonly holdUntil: number;
};
/** Owner-authorized legacy discovery + done is automation provenance. Never backfill old
 * observations; `already`, inbound returns and contradictory saved provenance remain excluded. */
export function staleAutomationFollows(journal: ReciprocityJournal, context: Context): readonly UnfollowCandidate[] {
  if (context.persona !== "eunji" || context.holdUntil > context.now || context.now < journal.updatedAt ||
    journal.nativeExchange && journal.nativeExchange.binding.webId !== context.ownerId) return [];
  try { assertNativeAvailable(journal, context.now); } catch { return []; }
  const result: UnfollowCandidate[] = [], seen = new Set<string>();
  const same = (e: ReciprocityEntry, id: string, username: string) => e.targetWebId === id || e.targetUsername === username;
  for (const e of journal.entries) {
    const origin = e.followOrigin, id = e.targetWebId;
    // Completion is a conservative upper bound for the follow dispatch time.
    if (e.source !== "discovery" || e.proof || e.reaction || e.status !== "succeeded" && e.status !== "rejected" ||
      e.actions.follow !== "done" || origin && (origin.followedBy || origin.following || origin.outgoingRequest) ||
      id === undefined || seen.has(id) || e.completedAt > context.now - UNFOLLOW_LIMITS.minimumAge ||
      unresolvedTarget(journal, { targetUsername: e.targetUsername, targetWebId: id }) ||
      journal.entries.some(prior => same(prior, id, e.targetUsername) &&
        (prior.status === "uncertain" || prior.status === "intent" || prior.source === "inbound")) ||
      journal.followReturns?.some(prior => prior.targetId === id || prior.targetUsername === e.targetUsername) ||
      journal.unfollows?.some(prior => prior.targetId === id || prior.targetUsername === e.targetUsername) ||
      journal.unfollowObservations?.some(prior => prior.targetId === id && prior.observedAt >= e.completedAt &&
        (!prior.relation.following || prior.relation.outgoingRequest)) ||
      quarantinedTarget(journal, { targetUsername: e.targetUsername }) ||
      quarantinedFollowTarget(journal, { targetUsername: e.targetUsername }) ||
      nativeConflict(journal, { kind: "follow", actor: e.targetUsername, actorId: id })) continue;
    seen.add(id);
    result.push({ id, username: e.targetUsername, followedAt: e.completedAt });
  }
  return result.sort((a, b) => a.followedAt - b.followedAt);
}

/** Read-only planning is separate from the explicitly enabled execution path. */
export async function planStaleUnfollows(journal: ReciprocityJournal, context: Context,
  browser: Pick<ThreadsBrowser, "relationship">): Promise<UnfollowPlan> {
  const candidates: UnfollowCandidate[] = [], skipped: Record<string, number> = {};
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const eligible = staleAutomationFollows(journal, context);
  if (!browser.relationship) {
    if (eligible.length) skipped.relationship_unsupported = eligible.length;
    return { status: "dry_run", reason: "execution_disabled", candidates, skipped };
  }
  for (const candidate of eligible.slice(0, UNFOLLOW_LIMITS.perRun)) {
    let fresh: Awaited<ReturnType<NonNullable<ThreadsBrowser["relationship"]>>>;
    try { fresh = await browser.relationship(candidate); }
    catch { skip("relationship_unavailable"); continue; }
    if (fresh.status !== "ok") { skip("relationship_unavailable"); continue; }
    const proof = fresh.value;
    if (proof.ownerId !== context.ownerId || proof.ownerUsername !== context.ownerUsername ||
      proof.targetId !== candidate.id || proof.targetUsername !== candidate.username ||
      proof.observedAt < context.now || proof.observedAt > context.now + 60_000 || !Number.isSafeInteger(proof.observedAt) ||
      typeof proof.relation.followedBy !== "boolean" || typeof proof.relation.following !== "boolean" ||
      typeof proof.relation.outgoingRequest !== "boolean") { skip("relationship_ambiguous"); continue; }
    if (proof.relation.followedBy) { skip("followed_back"); continue; }
    if (!proof.relation.following || proof.relation.outgoingRequest) { skip("not_confirmed_following"); continue; }
    candidates.push(candidate);
  }
  return { status: "dry_run", reason: "execution_disabled", candidates, skipped };
}
