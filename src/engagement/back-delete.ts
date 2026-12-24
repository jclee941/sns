import type { ReciprocityJournal } from "./reciprocity-journal";
import { unresolvedTarget } from "./reciprocity-unresolved";
import { ReciprocityStateError } from "./reciprocity-state-error";
import { assertNativeAvailable, nativeProviderHolds } from "./native-history";
import { quarantinedFollowTarget, quarantinedTarget } from "./reciprocity-quarantine";
import { relationshipProof, sameRelationship, type RelationshipProof } from "./relationship-proof";
import { isDeepStrictEqual } from "node:util";
import { UNFOLLOW_LIMITS } from "./unfollow-planning";
import type { FollowerSnapshot } from "./follower-snapshot";

export const BACK_DELETE_OBSERVATION_GAP = 6 * 60 * 60_000;
type FollowReference = {
  readonly id: string; readonly username: string; readonly followedAt: number; readonly originAttemptedAt: number;
} & (
  | { readonly followSource: "bundle"; readonly originPostId: string }
  | { readonly followSource: "follow-return"; readonly originPostId?: never }
);
export type BackDeleteCandidate = FollowReference & {
  readonly origin: "back-delete"; readonly followedByAt: number; readonly disappearedAt: number;
  readonly followedBySource?: "snapshot";
};
export type BackDeleteOrigin = {
  readonly origin: "back-delete"; readonly followedByAt: number; readonly firstMissing: RelationshipProof; readonly disappearedAt: number;
  readonly followedAt: number; readonly originAttemptedAt: number; readonly followedBySource?: "snapshot";
} & (
  | { readonly followSource: "bundle"; readonly originPostId: string }
  | { readonly followSource: "follow-return"; readonly originPostId?: never }
);
function confirmedFollows(journal: ReciprocityJournal): FollowReference[] {
  return [
    ...journal.entries.flatMap((e): FollowReference[] => e.targetWebId !== undefined &&
      (e.status === "succeeded" || e.status === "rejected") && e.actions.follow === "done"
      ? [{ id: e.targetWebId, username: e.targetUsername, followedAt: e.completedAt,
          originAttemptedAt: e.attemptedAt, followSource: "bundle", originPostId: e.postId }] : []),
    ...(journal.followReturns ?? []).flatMap((e): FollowReference[] => e.status === "succeeded" && e.action === "done"
      ? [{ id: e.targetId, username: e.targetUsername, followedAt: e.completedAt,
          originAttemptedAt: e.attemptedAt, followSource: "follow-return" }] : []),
  ];
}
function followedByTimes(journal: ReciprocityJournal, target: { id: string; username: string }): number[] {
  return [
    ...journal.entries.flatMap(e => e.targetWebId !== target.id || e.targetUsername !== target.username ? [] :
      [...(e.followOrigin?.followedBy ? [e.followOrigin.observedAt] : []),
        ...(e.reaction?.kind === "follow" ? [e.reaction.observedAt] : [])]),
    ...(journal.followReturns ?? []).filter(e => e.targetId === target.id && e.targetUsername === target.username &&
      e.status === "succeeded").map(e => e.observedAt),
    ...(journal.nativeExchange?.relations ?? []).filter(e => e.actorId === target.id && e.followedBy).map(e => e.observedAt),
    ...(journal.unfollowObservations ?? []).filter(e => e.targetId === target.id && e.targetUsername === target.username &&
      e.relation.followedBy).map(e => e.observedAt),
  ];
}
type BackDeleteContext = {
  readonly persona: "eunji" | "jieun"; readonly ownerId: string; readonly ownerUsername: string;
  readonly now: number; readonly holdUntil: number;
};
/** Latest confirmed automation follow per target ID/username eligible for back-delete verification. */
export function eligibleConfirmedFollows(journal: ReciprocityJournal, context: BackDeleteContext): readonly FollowReference[] {
  const holds = nativeProviderHolds(journal, { web: 0, graph: 0 });
  if (context.persona !== "eunji" || Math.max(context.holdUntil, holds.web, holds.graph) > context.now ||
    context.now < journal.updatedAt || journal.nativeExchange &&
    journal.nativeExchange.binding.webId !== context.ownerId)
    return [];
  try { assertNativeAvailable(journal, context.now, "web"); } catch { return []; }
  const seen = new Set<string>(), eligible: FollowReference[] = [];
  for (const target of confirmedFollows(journal).sort((a, b) => b.followedAt - a.followedAt)) {
    if (seen.has(target.id) || seen.has(`@${target.username}`)) continue;
    seen.add(target.id).add(`@${target.username}`);
    if (target.followedAt > context.now ||
      unresolvedTarget(journal, { targetUsername: target.username, targetWebId: target.id }) ||
      journal.unfollows?.some(e => e.targetId === target.id || e.targetUsername === target.username) ||
      journal.unfollowObservations?.some(e => e.targetId === target.id && e.observedAt >= target.followedAt &&
        (!e.relation.following || e.relation.outgoingRequest)) ||
      journal.entries.some(e => (e.targetWebId === target.id || e.targetUsername === target.username) &&
        (e.status === "intent" || e.status === "uncertain")) ||
      journal.followReturns?.some(e => (e.targetId === target.id || e.targetUsername === target.username) &&
        (e.status !== "succeeded" || e.action === "requested")) ||
      quarantinedTarget(journal, { targetUsername: target.username }) ||
      quarantinedFollowTarget(journal, { targetId: target.id, targetUsername: target.username }) ||
      journal.nativeExchange?.legacyIsolations?.some(e => e.actor === target.username) ||
      journal.nativeExchange?.actions.some(e => ["intent", "armed", "unknown"].includes(e.status) &&
        journal.nativeExchange?.events.some(event => event.id === e.eventId &&
          (event.actorId === target.id || event.actor === target.username)))) continue;
    eligible.push(target);
  }
  return eligible.sort((a, b) => a.followedAt - b.followedAt);
}
export function reciprocalFollows(journal: ReciprocityJournal, context: BackDeleteContext):
  readonly (FollowReference & { readonly origin: "back-delete"; readonly followedByAt: number })[] {
  return eligibleConfirmedFollows(journal, context).flatMap(target => {
    const times = followedByTimes(journal, target).filter(t => t <= context.now);
    return times.length ? [{ ...target, origin: "back-delete" as const, followedByAt: Math.max(...times) }] : [];
  });
}
function earliestActiveMissing(journal: ReciprocityJournal, ownerId: string,
  target: { readonly id: string; readonly username: string; readonly followedAt: number },
  followedByAt: number): number | undefined {
  const obs = journal.unfollowObservations ?? [];
  return obs.find(e => e.ownerId === ownerId && e.targetId === target.id && e.targetUsername === target.username &&
    e.observedAt > followedByAt && e.observedAt >= target.followedAt &&
    e.relation.following && !e.relation.followedBy && !e.relation.outgoingRequest &&
    !obs.some(later => later.ownerId === ownerId && later.targetId === target.id && later.observedAt > e.observedAt &&
      (later.relation.followedBy || !later.relation.following || later.relation.outgoingRequest)))?.observedAt;
}
export function backDeleteCandidates(journal: ReciprocityJournal, context: BackDeleteContext & {
  readonly snapshot?: FollowerSnapshot;
}): readonly BackDeleteCandidate[] {
  const snapshot = context.snapshot;
  // Snapshots written under an older handle stay valid; the stable web ID binds ownership.
  if (!snapshot || snapshot.ownerId !== context.ownerId || snapshot.observedAt > context.now) return [];
  const members = new Map(snapshot.members.map(e => [e.id, e]));
  return eligibleConfirmedFollows(journal, context).flatMap((target): BackDeleteCandidate[] => {
    const member = members.get(target.id);
    if (member && member.disappearedAt === undefined) return [];
    const journalTimes = followedByTimes(journal, target).filter(t => t <= context.now);
    if (journalTimes.length > 0) {
      const followedByAt = Math.max(...journalTimes);
      if (member?.disappearedAt !== undefined) {
        const disappearedAt = followedByAt > member.disappearedAt
          ? earliestActiveMissing(journal, context.ownerId, target, followedByAt) ?? context.now
          : member.disappearedAt;
        return [{ ...target, origin: "back-delete", followedByAt, disappearedAt }];
      }
      if (snapshot.observedAt > followedByAt) {
        const disappearedAt = earliestActiveMissing(journal, context.ownerId, target, followedByAt) ?? snapshot.observedAt;
        return [{ ...target, origin: "back-delete", followedByAt, disappearedAt }];
      }
      return [];
    }
    if (target.followSource === "bundle" && member?.disappearedAt !== undefined) {
      return [{ ...target, origin: "back-delete", followedByAt: member.lastSeen, disappearedAt: member.disappearedAt,
        followedBySource: "snapshot" }];
    }
    return [];
  });
}
/** A new positive observation ends the previous loss episode. A read failure never calls this function. */
export function observeBackDelete(journal: ReciprocityJournal, candidate: BackDeleteCandidate, proof: RelationshipProof,
  now: number): { readonly journal: ReciprocityJournal; readonly firstMissing?: RelationshipProof } {
  if (!relationshipProof(proof) || proof.targetId !== candidate.id || proof.targetUsername !== candidate.username ||
    proof.observedAt > now || proof.observedAt < now - 60_000 || now < journal.updatedAt)
    throw new ReciprocityStateError("invalid_input");
  const prior = (journal.unfollowObservations ?? []).filter(e => sameRelationship(e, proof));
  const last = prior.at(-1);
  if (proof.relation.followedBy || !proof.relation.following || proof.relation.outgoingRequest) {
    return !last || !last.relation.followedBy && last.relation.following
      ? { journal: { ...journal, updatedAt: now, unfollowObservations: [...(journal.unfollowObservations ?? []), proof] } }
      : { journal };
  }
  const first = prior.find(e => e.observedAt > candidate.followedByAt && e.observedAt >= candidate.followedAt &&
    e.observedAt >= candidate.disappearedAt &&
    e.relation.following && !e.relation.followedBy && !e.relation.outgoingRequest &&
    !prior.some(later => later.observedAt > e.observedAt &&
      (later.relation.followedBy || !later.relation.following || later.relation.outgoingRequest)));
  if (first && proof.observedAt - first.observedAt < BACK_DELETE_OBSERVATION_GAP) return { journal };
  if (first && now < candidate.disappearedAt + UNFOLLOW_LIMITS.disappearanceGrace) return { journal };
  return { journal: { ...journal, updatedAt: now, unfollowObservations: [...(journal.unfollowObservations ?? []), proof] },
    ...(first === undefined ? {} : { firstMissing: first }) };
}
export function validBackDeleteOrigin(journal: ReciprocityJournal, entry: {
  readonly targetId: string; readonly targetUsername: string; readonly proof: RelationshipProof;
} & BackDeleteOrigin): boolean {
  const target = { id: entry.targetId, username: entry.targetUsername };
  const first = entry.firstMissing, second = entry.proof;
  const followedByValid = entry.followedBySource === "snapshot"
    ? entry.followSource === "bundle" && Number.isSafeInteger(entry.followedByAt) && entry.followedByAt >= 0 &&
      Number.isSafeInteger(entry.disappearedAt) && entry.followedByAt < entry.disappearedAt
    : entry.followedBySource === undefined && followedByTimes(journal, target).includes(entry.followedByAt);
  return confirmedFollows(journal).some(e => e.id === target.id && e.username === target.username &&
    e.followSource === entry.followSource && e.originAttemptedAt === entry.originAttemptedAt &&
    e.followedAt === entry.followedAt && e.originPostId === entry.originPostId) &&
    followedByValid &&
    relationshipProof(first) && sameRelationship(first, second) && first.relation.following &&
    !first.relation.followedBy && !first.relation.outgoingRequest &&
    first.observedAt > entry.followedByAt && first.observedAt >= entry.followedAt &&
    Number.isSafeInteger(entry.disappearedAt) && entry.disappearedAt >= 0 && first.observedAt >= entry.disappearedAt &&
    second.observedAt >= entry.disappearedAt + UNFOLLOW_LIMITS.disappearanceGrace &&
    second.observedAt - first.observedAt >= BACK_DELETE_OBSERVATION_GAP &&
    (journal.unfollowObservations ?? []).some(e => isDeepStrictEqual(e, first)) &&
    (journal.unfollowObservations ?? []).some(e => isDeepStrictEqual(e, second)) &&
    !(journal.unfollowObservations ?? []).some(e => sameRelationship(e, second) &&
      e.observedAt > first.observedAt && e.observedAt < second.observedAt &&
      (e.relation.followedBy || !e.relation.following || e.relation.outgoingRequest));
}
export function parseUnfollowObservations(value: unknown, journal: ReciprocityJournal): readonly RelationshipProof[] {
  if (!Array.isArray(value)) throw new ReciprocityStateError("invalid_journal");
  let previous = 0;
  for (const proof of value) {
    if (!relationshipProof(proof) || proof.observedAt < previous || proof.observedAt > journal.updatedAt ||
      !confirmedFollows(journal).some(e => e.id === proof.targetId && e.username === proof.targetUsername &&
        e.followedAt <= proof.observedAt) || journal.nativeExchange &&
      journal.nativeExchange.binding.webId !== proof.ownerId)
      throw new ReciprocityStateError("invalid_journal");
    previous = proof.observedAt;
  }
  return value;
}
export function preserveUnfollowObservations(before: ReciprocityJournal, after: ReciprocityJournal): void {
  const prior = before.unfollowObservations ?? [], next = after.unfollowObservations ?? [];
  if (next.length < prior.length || next.length > prior.length + 1 ||
    before.unfollowObservations !== undefined && after.unfollowObservations === undefined ||
    prior.some((e, i) => !isDeepStrictEqual(e, next[i]))) throw new ReciprocityStateError("history_conflict");
  const added = next[prior.length];
  if (added && (added.observedAt < before.updatedAt || added.observedAt < after.updatedAt - 60_000 ||
    !eligibleConfirmedFollows(before, { persona: "eunji", ownerId: added.ownerId, ownerUsername: added.ownerUsername,
      now: after.updatedAt, holdUntil: 0 }).some(e => e.id === added.targetId && e.username === added.targetUsername)))
    throw new ReciprocityStateError("history_conflict");
}
