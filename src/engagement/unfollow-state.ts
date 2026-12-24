import type { ReciprocityJournal } from "./reciprocity-journal";
import { ReciprocityStateError } from "./reciprocity-state-error";
import { staleAutomationFollows, UNFOLLOW_LIMITS } from "./unfollow-planning";
import { nativeProviderHolds } from "./native-history";
import { validFollowTarget } from "./follow-returns-state";
import { isDeepStrictEqual } from "node:util";
import { eligibleConfirmedFollows, reciprocalFollows, validBackDeleteOrigin, type BackDeleteOrigin } from "./back-delete";
import { isRecord as object } from "../config/record";
import { relationshipProof, sameRelationship, time, type RelationshipProof } from "./relationship-proof";
export { relationshipProof, sameRelationship, type RelationshipProof } from "./relationship-proof";

type UnfollowProvenance = {
  readonly origin?: never; readonly originPostId: string; readonly originAttemptedAt: number; readonly followedAt: number;
} | BackDeleteOrigin;
type UnfollowOrigin = {
  readonly action: "unfollow";
  readonly targetId: string; readonly targetUsername: string;
  readonly proof: RelationshipProof; readonly attemptedAt: number;
} & UnfollowProvenance;
export type UnfollowEntry = UnfollowOrigin & (
  | { readonly status: "intent"; readonly completedAt?: never; readonly confirmation?: never }
  | { readonly status: "uncertain"; readonly completedAt?: never; readonly confirmation?: never }
  | { readonly status: "rejected"; readonly completedAt: number; readonly confirmation?: never }
  | { readonly status: "succeeded"; readonly completedAt: number; readonly confirmation: RelationshipProof }
);
const id = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,63}$/.test(v);
export function parseUnfollows(value: unknown, journal: ReciprocityJournal): readonly UnfollowEntry[] {
  const invalid = (): never => { throw new ReciprocityStateError("invalid_journal"); };
  if (!Array.isArray(value)) return invalid();
  const seen = new Set<string>();
  let previous = 0;
  return value.map((v: unknown): UnfollowEntry => {
    if (!object(v) || v.action !== "unfollow" || !validFollowTarget(v.targetUsername, v.targetId) ||
      typeof v.targetId !== "string" || typeof v.targetUsername !== "string" ||
      !time(v.originAttemptedAt) || !time(v.followedAt) || !time(v.attemptedAt) ||
      v.attemptedAt < previous || v.attemptedAt > journal.updatedAt ||
      !relationshipProof(v.proof) || v.proof.targetId !== v.targetId || v.proof.targetUsername !== v.targetUsername ||
      !v.proof.relation.following || v.proof.relation.followedBy || v.proof.relation.outgoingRequest ||
      v.proof.observedAt > v.attemptedAt || v.proof.observedAt < v.attemptedAt - 60_000 ||
      seen.has(v.targetId) || seen.has(`@${v.targetUsername}`)) return invalid();
    let provenance: UnfollowProvenance;
    if (v.origin === "back-delete") {
      if (!time(v.followedByAt) || !time(v.disappearedAt) || !relationshipProof(v.firstMissing) ||
        ("followedBySource" in v && v.followedBySource !== "snapshot") ||
        (v.followSource === "bundle" ? !id(v.originPostId) : v.followSource !== "follow-return" || "originPostId" in v)) return invalid();
      const reference = v.followSource === "bundle" && id(v.originPostId)
        ? { followSource: "bundle" as const, originPostId: v.originPostId } : { followSource: "follow-return" as const };
      provenance = { ...reference, origin: "back-delete", originAttemptedAt: v.originAttemptedAt,
        followedAt: v.followedAt, followedByAt: v.followedByAt, disappearedAt: v.disappearedAt, firstMissing: v.firstMissing,
        ...(v.followedBySource === "snapshot" ? { followedBySource: "snapshot" as const } : {}) };
      if (!validBackDeleteOrigin(journal, { ...provenance, targetId: v.targetId, targetUsername: v.targetUsername, proof: v.proof }))
        return invalid();
    } else {
      if ("origin" in v || !id(v.originPostId) || v.followedAt > v.attemptedAt - UNFOLLOW_LIMITS.minimumAge) return invalid();
      const origin = journal.entries.find(e => e.postId === v.originPostId && e.attemptedAt === v.originAttemptedAt);
      if (!origin || origin.source !== "discovery" || origin.proof || origin.reaction ||
        origin.actions.follow !== "done" || origin.completedAt !== v.followedAt ||
        origin.targetWebId !== v.targetId || origin.targetUsername !== v.targetUsername ||
        origin.followOrigin && (origin.followOrigin.following || origin.followOrigin.followedBy || origin.followOrigin.outgoingRequest))
        return invalid();
      provenance = { originPostId: v.originPostId, originAttemptedAt: v.originAttemptedAt, followedAt: v.followedAt };
    }
    previous = v.attemptedAt;
    seen.add(v.targetId).add(`@${v.targetUsername}`);
    const base: UnfollowOrigin = { action: "unfollow", targetId: v.targetId, targetUsername: v.targetUsername,
      ...provenance, proof: v.proof, attemptedAt: v.attemptedAt };
    const fields = 6 + Object.keys(provenance).length;
    if (v.status === "intent" || v.status === "uncertain")
      return Object.keys(v).length === fields ? { ...base, status: v.status } : invalid();
    if (!time(v.completedAt) || v.completedAt < v.attemptedAt || v.completedAt > journal.updatedAt) return invalid();
    if (v.status === "rejected")
      return Object.keys(v).length === fields + 1 ? { ...base, status: v.status, completedAt: v.completedAt } : invalid();
    if (v.status !== "succeeded" || Object.keys(v).length !== fields + 2 || !relationshipProof(v.confirmation) ||
      !sameRelationship(v.proof, v.confirmation) || v.confirmation.relation.following || v.confirmation.relation.outgoingRequest ||
      v.confirmation.observedAt < v.attemptedAt || v.confirmation.observedAt > v.completedAt) return invalid();
    return { ...base, status: "succeeded", completedAt: v.completedAt, confirmation: v.confirmation };
  });
}
export type UnfollowInput = { readonly accountId: string; readonly now: number; readonly targetId: string;
  readonly targetUsername: string; readonly proof: RelationshipProof } & UnfollowProvenance;
export function evaluateUnfollow(journal: ReciprocityJournal, input: UnfollowInput):
  | { readonly status: "planned"; readonly journal: ReciprocityJournal; readonly unfollow: Extract<UnfollowEntry, { status: "intent" }> }
  | { readonly status: "duplicate" | "ineligible" | "quota" | "spacing" | "clock_rollback" } {
  if (input.accountId !== journal.accountId) throw new ReciprocityStateError("account_mismatch");
  if (!time(input.now) || !relationshipProof(input.proof)) throw new ReciprocityStateError("invalid_input");
  if (input.now < journal.updatedAt) return { status: "clock_rollback" };
  if (journal.unfollows?.some(e => e.targetId === input.targetId || e.targetUsername === input.targetUsername))
    return { status: "duplicate" };
  if ((journal.unfollows?.filter(e => e.attemptedAt > input.now - UNFOLLOW_LIMITS.minimumAge).length ?? 0) >= UNFOLLOW_LIMITS.daily)
    return { status: "quota" };
  const latest = journal.unfollows?.at(-1);
  if (latest && input.now < latest.attemptedAt + UNFOLLOW_LIMITS.minimumSpacing) return { status: "spacing" };
  const holds = nativeProviderHolds(journal, { web: 0, graph: 0 });
  const context = { persona: "eunji" as const, ownerId: input.proof.ownerId,
    ownerUsername: input.proof.ownerUsername, now: input.now, holdUntil: Math.max(holds.web, holds.graph) };
  const candidate = input.origin === "back-delete"
    ? input.followedBySource === "snapshot"
      ? eligibleConfirmedFollows(journal, context).find(e => e.id === input.targetId && e.username === input.targetUsername &&
          e.followedAt === input.followedAt && e.followSource === "bundle")
      : reciprocalFollows(journal, context).find(e => e.id === input.targetId && e.username === input.targetUsername &&
          e.followedAt === input.followedAt && e.followedByAt === input.followedByAt)
    : staleAutomationFollows(journal, context).find(e => e.id === input.targetId && e.username === input.targetUsername &&
        e.followedAt === input.followedAt);
  if (!candidate) return { status: "ineligible" };
  const now = input.now;
  const provenance: UnfollowProvenance = input.origin === "back-delete" ? {
    ...(input.followSource === "bundle" ? { followSource: "bundle" as const, originPostId: input.originPostId } :
      { followSource: "follow-return" as const }), origin: "back-delete", originAttemptedAt: input.originAttemptedAt,
    followedAt: input.followedAt, followedByAt: input.followedByAt, disappearedAt: input.disappearedAt, firstMissing: input.firstMissing,
    ...(input.followedBySource === "snapshot" ? { followedBySource: "snapshot" as const } : {}),
  } : { originPostId: input.originPostId, originAttemptedAt: input.originAttemptedAt, followedAt: input.followedAt };
  const unfollow: Extract<UnfollowEntry, { status: "intent" }> = { action: "unfollow", targetId: input.targetId, targetUsername: input.targetUsername,
    ...provenance, proof: input.proof, attemptedAt: now, status: "intent" };
  const next = { ...journal, updatedAt: now, unfollows: [...(journal.unfollows ?? []), unfollow] };
  parseUnfollows(next.unfollows, next);
  return { status: "planned", journal: next, unfollow };
}
export function preserveUnfollows(before: ReciprocityJournal, after: ReciprocityJournal): UnfollowEntry | undefined {
  const invalid = (): never => { throw new ReciprocityStateError("history_conflict"); };
  const previous = before.unfollows ?? [], next = after.unfollows ?? [];
  if (next.length < previous.length || next.length > previous.length + 1 ||
    before.unfollows !== undefined && after.unfollows === undefined) return invalid();
  for (const [i, old] of previous.entries()) {
    const updated = next[i];
    if (!updated) return invalid();
    const { status: s1, completedAt: c1, confirmation: p1, ...a } = old;
    const { status: s2, completedAt: c2, confirmation: p2, ...b } = updated;
    if (!isDeepStrictEqual(a, b) ||
      (s1 === "succeeded" || s1 === "rejected") && !isDeepStrictEqual(old, updated) ||
      s1 === "uncertain" && s2 !== "uncertain" && s2 !== "succeeded" ||
      c2 !== undefined && c1 === undefined && c2 < before.updatedAt) return invalid();
  }
  const added = next[previous.length];
  if (added) {
    const plan = evaluateUnfollow(before, { ...added, accountId: after.accountId, now: added.attemptedAt });
    if (plan.status !== "planned" || added.attemptedAt !== after.updatedAt ||
      !isDeepStrictEqual(plan.unfollow, added)) return invalid();
  }
  return added;
}
