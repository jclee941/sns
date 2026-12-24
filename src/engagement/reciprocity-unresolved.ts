import { ReciprocityStateError } from "./reciprocity-state-error";
import { quarantineReceipt, followQuarantineReceipt } from "./reciprocity-quarantine";
import { nativeIsolation } from "./native-history";
import type { CommenterProof } from "./browser-comments";
import type { ReciprocityJournal, UnresolvedReciprocityRecord } from "./reciprocity-journal";

export const ACTIONS = ["follow", "like", "repost"] as const;
export function invalid(): never { throw new ReciprocityStateError("invalid_journal"); }
export function exhaustive(_value: never): never { return invalid(); }
export function reservationTime(entry: UnresolvedReciprocityRecord): number {
  switch (entry.status) {
    case "intent": case "uncertain": return Infinity;
    case "succeeded": case "rejected": case "requested": return entry.completedAt;
    default: return exhaustive(entry);
  }
}
export type Effect = "follow" | "like" | "repost" | "reply";
export type TargetIdentity = { readonly targetUsername: string; readonly targetWebId?: string; readonly postId?: string;
  readonly attemptedAt?: number; readonly proof?: CommenterProof; readonly effect?: Effect };
export function recordTarget(item: UnresolvedReciprocityRecord): TargetIdentity {
  return "postId" in item ? item : "targetId" in item
    ? { targetUsername: item.targetUsername, targetWebId: item.targetId }
    : { targetUsername: item.proof.commenter, targetWebId: item.proof.commenterWebId,
      postId: item.proof.replyId, attemptedAt: item.attemptedAt, proof: item.proof, effect: "comment" in item ? "reply" : "like" };
}
/** A follow belongs to an actor; every other effect belongs to its exact resource and action. */
export function recordEffects(item: UnresolvedReciprocityRecord): readonly Effect[] {
  if ("targetId" in item) return item.status === "rejected" ? [] : ["follow"];
  if (!("postId" in item)) return item.status === "rejected" ? [] : ["comment" in item ? "reply" : "like"];
  if (item.status === "requested") return ["follow",
    ...(item.comment?.status === "done" || item.comment?.status === "already" ? ["reply" as const] : [])];
  if (item.status === "succeeded" || item.status === "rejected")
    return [...ACTIONS.filter(step => item.actions[step] === "done" || item.actions[step] === "already"),
      ...(item.comment?.status === "done" || item.comment?.status === "already" ? ["reply" as const] : [])];
  if (item.order === "comment-first" && (item.comment?.status === "pending" || item.comment?.status === "uncertain") &&
    ACTIONS.every(step => item.actions[step] === "pending")) return ["reply"];
  const frontier = ACTIONS.findIndex(step => item.actions[step] === (item.status === "intent" ? "pending" : "uncertain"));
  const frontierStep = ACTIONS[frontier];
  if (frontierStep !== undefined && ACTIONS.every((step, index) => index < frontier
    ? item.actions[step] === "done" || item.actions[step] === "already"
    : index === frontier || item.actions[step] === "pending"))
    return [frontierStep];
  // Unsupported legacy shapes cannot prove which pending steps were never dispatched.
  return [...ACTIONS.filter(step => item.actions[step] === "pending" || item.actions[step] === "uncertain"),
    ...(item.comment?.status === "pending" || item.comment?.status === "uncertain" ? ["reply" as const] : [])];
}
/** Web PKs share follow keys only with explicit web PKs; resource IDs never become actor identities. */
export function targetKeys(state: ReciprocityJournal): (target: TargetIdentity, effects?: readonly Effect[]) => readonly string[] {
  const identities = new Map((state.actorIdentities ?? []).map(row =>
    [`${row.kind}:${row.postId}:${row.attemptedAt}:${row.username}`, row.webId]));
  return (target, effects = target.effect === undefined ? ["follow", "like", "repost", "reply"] : [target.effect]) =>
    effects.flatMap(effect => effect === "follow" ? [
      `follow-name:${target.targetUsername}`,
      ...(target.targetWebId === undefined ? [] : [`follow-web:${target.targetWebId}`]),
      ...(target.targetWebId !== undefined || target.attemptedAt === undefined ||
        !identities.has(`${target.effect ?? "bundle"}:${target.postId}:${target.attemptedAt}:${target.targetUsername}`)
        ? [] : [`follow-web:${identities.get(`${target.effect ?? "bundle"}:${target.postId}:${target.attemptedAt}:${target.targetUsername}`)}`]),
    ] : [
      ...(target.postId === undefined ? [] : [`${effect}:${target.postId}`]),
      ...(!("postId" in target) || target.proof === undefined || target.postId !== target.proof.replyId
        ? [] : [`${effect}-comment:${target.proof.replyPermalink}`]),
    ]);
}
export function unresolvedRecords(state: ReciprocityJournal): readonly UnresolvedReciprocityRecord[] {
  return [...state.entries.filter(entry => reservationTime(entry) === Infinity && quarantineReceipt(state, entry) === undefined &&
    nativeIsolation(state, entry) === undefined),
    ...(state.acknowledgements ?? []).filter(reply => reservationTime(reply) === Infinity),
    ...(state.followReturns ?? []).filter(follow => reservationTime(follow) === Infinity && followQuarantineReceipt(state, follow) === undefined),
    ...(state.commentLikes ?? []).filter(like => reservationTime(like) === Infinity),
    ...(state.unfollows ?? []).filter(unfollow => reservationTime(unfollow) === Infinity)];
}
export function unresolvedTarget(state: ReciprocityJournal, target: TargetIdentity): UnresolvedReciprocityRecord | undefined {
  const keys = targetKeys(state), selected = new Set(keys(target));
  const broad = target.effect === undefined || target.effect === "follow";
  return unresolvedRecords(state).find(entry => keys(recordTarget(entry),
    broad ? [...recordEffects(entry), "follow"] : recordEffects(entry)).some(key => selected.has(key)));
}
