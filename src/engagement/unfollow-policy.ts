import type { ReciprocityJournal } from "./reciprocity-journal";
import { QUALITY_TTL, type QualityCacheEntry } from "./account-quality";
import { backDeleteCandidates, BACK_DELETE_OBSERVATION_GAP, type BackDeleteCandidate } from "./back-delete";
import { staleAutomationFollows, UNFOLLOW_LIMITS, type UnfollowCandidate } from "./unfollow-planning";
import { webhookChanges } from "../integrations/threads-webhook";
import { createThreadsWebhookInbox } from "../integrations/threads-webhook-inbox";
import type { FollowerSnapshot } from "./follower-snapshot";

export type IncomingInteraction = { readonly username: string; readonly at: number };
export type RankedUnfollow = {
  readonly target: UnfollowCandidate | BackDeleteCandidate; readonly kind: "non-returner" | "back-delete";
  readonly quality: QualityCacheEntry["verdict"]; readonly eligibleAt: number;
  readonly reasons: readonly string[]; readonly ready: boolean;
};
/** Signed inbox data only tightens admission; it never grants an effect or an identity. */
export async function readUnfollowInbox(dataDir: string, appId: string | undefined, owner: string, now: number): Promise<IncomingInteraction[]> {
  if (!appId) return [];
  const receipts = await createThreadsWebhookInbox(dataDir).recent(appId, now - UNFOLLOW_LIMITS.incomingGrace);
  return receipts.flatMap(receipt => (webhookChanges(receipt.payload.values) ?? []).flatMap(({ field, value }) =>
    ["replies", "comments", "likes", "reposts", "mentions"].includes(field) && typeof value.username === "string" &&
      /^[a-z0-9._]{1,30}$/i.test(value.username) && value.username.toLowerCase() !== owner
      ? [{ username: value.username.toLowerCase(), at: receipt.receivedAt }] : []));
}
export function engagementTimes(journal: ReciprocityJournal, target: { id: string; username: string },
  inbox: readonly IncomingInteraction[]): { incoming: number; own: number } {
  let incoming = 0, own = 0;
  const person = (username: string, id?: string) => username === target.username || id === target.id;
  for (const e of journal.entries) if (person(e.targetUsername, e.targetWebId)) {
    if (e.proof) incoming = Math.max(incoming, e.proof.repliedAt);
    if (e.reaction && e.reaction.kind !== "follow") incoming = Math.max(incoming, e.reaction.cardAt);
    if (e.completedAt !== undefined && (Object.values(e.actions).includes("done") || e.comment?.status === "done"))
      own = Math.max(own, e.completedAt);
  }
  for (const e of [...(journal.acknowledgements ?? []), ...(journal.commentLikes ?? [])]) if (person(e.proof.commenter, e.proof.commenterWebId)) {
    incoming = Math.max(incoming, e.proof.repliedAt);
    if (e.status === "succeeded") own = Math.max(own, e.completedAt);
  }
  for (const e of journal.commentObservations ?? []) if (person(e.proof.commenter, e.proof.commenterWebId))
    incoming = Math.max(incoming, e.proof.repliedAt);
  for (const e of journal.followReturns ?? []) if (person(e.targetUsername, e.targetId) && e.status === "succeeded" && e.action === "done")
    own = Math.max(own, e.completedAt);
  for (const e of journal.nativeExchange?.actions ?? []) {
    const event = journal.nativeExchange?.events.find(event => event.id === e.eventId);
    if (event && person(event.actor, event.actorId) && e.status === "done")
      own = Math.max(own, e.proof?.observedAt ?? e.armedAt ?? e.createdAt);
  }
  for (const e of inbox) if (e.username === target.username) incoming = Math.max(incoming, e.at);
  return { incoming, own };
}
export function rankUnfollows(journal: ReciprocityJournal, context: {
  readonly persona: "eunji" | "jieun"; readonly ownerId: string; readonly ownerUsername: string;
  readonly now: number; readonly holdUntil: number;
  readonly snapshot?: FollowerSnapshot;
}, quality: readonly QualityCacheEntry[] = [], inbox: readonly IncomingInteraction[] = []): readonly RankedUnfollow[] {
  const back = backDeleteCandidates(journal, context);
  // A known former/current follower cannot fall through to the single-read non-returner route.
  const targets = [...back, ...staleAutomationFollows(journal, context).filter(e => !back.some(b => b.id === e.id) &&
    !context.snapshot?.members.some(member => member.id === e.id))];
  const latest = journal.unfollows?.at(-1)?.attemptedAt;
  return targets.map(target => {
    const backDelete = "origin" in target && target.origin === "back-delete";
    const cached = quality.find(e => e.authorId === target.id && e.assessedAt <= context.now &&
      e.assessedAt + QUALITY_TTL[e.verdict] > context.now);
    const verdict = cached?.verdict ?? "unknown", activity = engagementTimes(journal, target, inbox);
    const minimum = verdict === "likely_automated" ? UNFOLLOW_LIMITS.automatedAge : UNFOLLOW_LIMITS.humanAge;
    let eligibleAt = Math.max(backDelete ? target.disappearedAt + UNFOLLOW_LIMITS.disappearanceGrace : target.followedAt + minimum,
      activity.own ? activity.own + UNFOLLOW_LIMITS.ownEngagementGrace : 0,
      activity.incoming ? activity.incoming + UNFOLLOW_LIMITS.incomingGrace : 0,
      latest === undefined ? 0 : latest + UNFOLLOW_LIMITS.minimumSpacing);
    const reasons: string[] = [];
    if (activity.incoming && context.now < activity.incoming + UNFOLLOW_LIMITS.incomingGrace) reasons.push("recent_incoming_interaction");
    if (activity.own && context.now < activity.own + UNFOLLOW_LIMITS.ownEngagementGrace) reasons.push("recent_own_engagement");
    if (!backDelete && context.now < target.followedAt + minimum) reasons.push(`${verdict}_follow_age`);
    if (backDelete) {
      const first = journal.unfollowObservations?.find(p => p.targetId === target.id && p.targetUsername === target.username &&
        p.observedAt >= target.disappearedAt && p.observedAt > target.followedByAt && p.relation.following &&
        !p.relation.followedBy && !p.relation.outgoingRequest &&
        !journal.unfollowObservations?.some(later => later.targetId === p.targetId && later.observedAt > p.observedAt &&
          (later.relation.followedBy || !later.relation.following || later.relation.outgoingRequest)));
      if (!first) reasons.push("first_relationship_confirmation_required");
      else {
        eligibleAt = Math.max(eligibleAt, first.observedAt + BACK_DELETE_OBSERVATION_GAP);
        if (context.now < first.observedAt + BACK_DELETE_OBSERVATION_GAP) reasons.push("six_hour_confirmation_gap");
        else reasons.push("second_relationship_confirmation_required");
      }
      if (context.now < target.disappearedAt + UNFOLLOW_LIMITS.disappearanceGrace) reasons.push("disappearance_grace");
    } else reasons.push("fresh_relationship_confirmation_required");
    if (latest !== undefined && context.now < latest + UNFOLLOW_LIMITS.minimumSpacing) reasons.push("minimum_spacing");
    if ((journal.unfollows?.filter(e => e.attemptedAt > context.now - UNFOLLOW_LIMITS.minimumAge).length ?? 0) >= UNFOLLOW_LIMITS.daily) {
      reasons.push("daily_cap");
      eligibleAt = Math.max(eligibleAt, Math.min(...journal.unfollows!.filter(e => e.attemptedAt > context.now - UNFOLLOW_LIMITS.minimumAge)
        .map(e => e.attemptedAt)) + UNFOLLOW_LIMITS.minimumAge);
    }
    return { target, kind: backDelete ? "back-delete" as const : "non-returner" as const,
      quality: verdict, eligibleAt, reasons, ready: eligibleAt <= context.now };
  }).sort((a, b) => Number(b.kind === "back-delete") - Number(a.kind === "back-delete") ||
    a.target.followedAt - b.target.followedAt);
}
