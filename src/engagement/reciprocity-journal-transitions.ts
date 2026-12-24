import { isDeepStrictEqual } from "node:util";
import { preserveUnfollowObservations } from "./back-delete";
import { parseCommenterProof, type CommenterProof } from "./browser-comments";
import { parseReactionProof, sameReaction } from "./browser-reactions";
import { parseFollowReturn, preservesFollowReturn, validFollowTarget, type FollowReturnEntry } from "./follow-returns-state";
import { assertNativeAvailable, assertNativeTarget, nativeIsolation } from "./native-history";
import { preservesAcknowledgement, preservesComment, validAcknowledgementText, validCommentText, validIncomingText,
  type ReciprocityAcknowledgement } from "./reciprocity-comment";
import {
  actorEntries,
  confirmedEffect,
  deferralOwner,
  engagedActor,
  member,
  numericId,
  parseFollowOrigin,
  parseJournal,
  reengageCooldownMs,
  sameComment,
  sameReturn,
  timestamp,
} from "./reciprocity-journal-parse";
import {
  DAY_MS,
  type AcknowledgementInput,
  type AcknowledgementPlan,
  type CommentLike,
  type FollowReturnInput,
  type FollowReturnPlan,
  type ReciprocityEntry,
  type ReciprocityInput,
  type ReciprocityJournal,
  type ReciprocityPlan,
  type UnresolvedReciprocityRecord,
} from "./reciprocity-journal-types";
import {
  followQuarantineReceipt,
  preservesFollowQuarantines,
  preservesQuarantines,
  quarantinedFollowTarget,
  quarantinedTarget,
  type FollowReturnQuarantine,
} from "./reciprocity-quarantine";
import { ReciprocityStateError } from "./reciprocity-state-error";
import { ACTIONS, exhaustive, reservationTime, unresolvedTarget } from "./reciprocity-unresolved";
import { preserveUnfollows } from "./unfollow-state";

/** Pure exact-selection planner, never an authorization or an effect observation. The caller owns policy, the account
 * lock and any required live proof. Reread under that lock, pass the unchanged expected follow, then save only `planned`.
 * All journal/receipt validation remains at the existing parser boundary; `recorded` is an idempotent local receipt. */
export function evaluateFollowReturnQuarantine(journal: ReciprocityJournal, input: {
  readonly accountId: string; readonly expected: FollowReturnEntry; readonly now: number;
}):
  | { readonly status: "planned"; readonly journal: ReciprocityJournal; readonly quarantine: FollowReturnQuarantine;
      readonly entry: Extract<FollowReturnEntry, { readonly status: "uncertain" }> }
  | { readonly status: "recorded"; readonly quarantine: FollowReturnQuarantine;
      readonly entry: Extract<FollowReturnEntry, { readonly status: "uncertain" }> }
  | { readonly status: "clock_rollback"; readonly retryAt: number } {
  const expected = parseFollowReturn(input.expected);
  if (!numericId(input.accountId) || !timestamp(input.now) || expected?.status !== "uncertain")
    throw new ReciprocityStateError("invalid_input");
  const state = parseJournal(journal, input.accountId);
  if (input.now < state.updatedAt) return { status: "clock_rollback", retryAt: state.updatedAt };
  const entry = state.followReturns?.find(item => item.targetId === expected.targetId && item.attemptedAt === expected.attemptedAt);
  if (entry?.status !== "uncertain" || JSON.stringify(entry) !== JSON.stringify(expected))
    throw new ReciprocityStateError("history_conflict");
  const existing = followQuarantineReceipt(state, entry);
  if (existing) return { status: "recorded", quarantine: existing, entry };
  const quarantine = { accountId: state.accountId, targetId: entry.targetId, targetUsername: entry.targetUsername,
    attemptedAt: entry.attemptedAt, recordedAt: input.now };
  const next = parseJournal({ ...state, updatedAt: input.now, followQuarantines: [...(state.followQuarantines ?? []), quarantine] }, input.accountId);
  return { status: "planned", journal: next, quarantine, entry };
}

/** Pure reservation planner. Hold the account lock, read, plan, then save before any UI dispatch.
 * All reservations count; terminal entries expire 24h after completion, unresolved entries never expire.
 * Post deduplication is permanent. Author cooldown is 24h after completion, including rejections.
 */
export function evaluateReciprocity(journal: ReciprocityJournal, input: ReciprocityInput): ReciprocityPlan {
  const cap = input.cap === undefined ? 3 : input.cap;
  if (!numericId(input.accountId) || !numericId(input.postId) || !timestamp(input.now) ||
    (input.targetWebId !== undefined && !numericId(input.targetWebId)) ||
    (input.followOrigin !== undefined && (input.targetWebId === undefined || parseFollowOrigin(input.followOrigin, input.now) === null)) ||
    (input.commentText !== undefined && !validCommentText(input.commentText)) ||
    (input.proof !== undefined && parseCommenterProof(input.proof) === null) ||
    (input.reaction !== undefined && (input.proof !== undefined || input.source !== "inbound" || parseReactionProof(input.reaction) === null)) ||
    (input.order !== undefined && (input.order !== "comment-first" || input.commentText === undefined || input.source !== "discovery")) ||
    (input.reengage !== undefined && (input.reengage !== true || input.source !== "discovery")) ||
    !member(input.source, ["inbound", "discovery"] as const) || typeof input.targetUsername !== "string" ||
    !/^[a-zA-Z0-9._]{1,30}$/.test(input.targetUsername) ||
    (input.reaction !== undefined && input.reaction.actor !== input.targetUsername.toLowerCase()) || (cap !== null && (!Number.isInteger(cap) || cap < 0 || cap > 3))) {
    throw new ReciprocityStateError("invalid_input");
  }
  const state = parseJournal(journal, input.accountId);
  if (input.now < state.updatedAt) return { status: "clock_rollback", retryAt: state.updatedAt };
  assertNativeAvailable(state, input.now, "web");
  assertNativeTarget(state, { kind: "bundle", actor: input.targetUsername.toLowerCase(),
    actorId: input.targetWebId, postId: input.postId });
  const unresolved = unresolvedTarget(state, { ...input, targetUsername: input.targetUsername.toLowerCase() });
  if (unresolved) return { status: "unresolved", entry: unresolved };
  const proof = input.proof === undefined ? undefined : parseCommenterProof(input.proof) ?? undefined;
  const reaction = input.reaction === undefined ? undefined : parseReactionProof(input.reaction) ?? undefined;
  const prior = state.entries.find((entry) => entry.postId === input.postId || sameReturn(entry.proof, proof) || sameReaction(entry.reaction, reaction));
  if (prior) return { status: "duplicate", entry: prior };
  const targetUsername = input.targetUsername.toLowerCase();
  const quarantined = quarantinedTarget(state, { targetUsername, postId: input.postId });
  if (quarantined) return { status: "duplicate", entry: quarantined };
  const quarantinedFollow = quarantinedFollowTarget(state, { targetUsername });
  if (quarantinedFollow) return { status: "unresolved", entry: quarantinedFollow };
  // A person already engaged is not engaged again unless the caller re-engages a still-followed actor's new discovery post.
  const actor = actorEntries(state, { ...input, targetUsername });
  const engaged = actor.find(confirmedEffect);
  if (engaged && input.reengage !== true) return { status: "duplicate", entry: engaged };
  if (input.reengage === true) {
    const cooldown = reengageCooldownMs(actor.filter(confirmedEffect).length);
    const latest = Math.max(0, ...actor.map(reservationTime));
    if (latest > input.now - cooldown) return { status: "author_cooldown", retryAt: latest + cooldown };
  }
  const recent = state.entries.filter((entry) => reservationTime(entry) > input.now - DAY_MS);
  const author = recent.findLast((entry) => entry.targetUsername === targetUsername);
  if (author) return { status: "author_cooldown", retryAt: reservationTime(author) + DAY_MS };
  if (cap !== null && recent.length >= cap) {
    const expiry = recent.map(reservationTime).sort((a, b) => a - b)[recent.length - cap];
    return { status: "quota", used: recent.length, limit: cap, retryAt: cap === 0 || expiry === undefined ? null : expiry + DAY_MS };
  }
  const entry: ReciprocityEntry = { source: input.source, targetUsername, postId: input.postId, attemptedAt: input.now,
    ...(input.targetWebId === undefined ? {} : { targetWebId: input.targetWebId }),
    ...(input.commentText === undefined ? {} : { comment: { status: "pending" as const, text: input.commentText } }),
    ...(proof === undefined ? {} : { proof }), ...(reaction === undefined ? {} : { reaction }),
    ...(input.followOrigin === undefined ? {} : { followOrigin: input.followOrigin }),
    ...(input.order === undefined ? {} : { order: input.order }),
    ...(input.source === "discovery" ? { reengage: engaged !== undefined } : {}),
    status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } };
  return { status: "planned", entry, used: recent.length + 1, limit: cap,
    journal: { ...state, updatedAt: input.now, entries: [...state.entries, entry] } };
}

/** One reply per exact incoming comment under the bundle lock and clock; a known no-effect refusal may be followed by a fresh
 * attempt that leaves the refused record untouched. Unresolved effects block it; completed author-return bundles are never
 * rewritten or replayed. */
export function evaluateAcknowledgement(journal: ReciprocityJournal, input: AcknowledgementInput): AcknowledgementPlan {
  const proof = parseCommenterProof(input.proof);
  if (!numericId(input.accountId) || proof === null || !validIncomingText(input.incomingText) || !validAcknowledgementText(input.text) ||
    !timestamp(input.now) || proof.observedAt > input.now || proof.repliedAt > input.now) throw new ReciprocityStateError("invalid_input");
  const state = parseJournal(journal, input.accountId);
  if (input.now < state.updatedAt) return { status: "clock_rollback", retryAt: state.updatedAt };
  assertNativeAvailable(state, input.now);
  assertNativeTarget(state, { kind: "reply", postId: proof.replyId, path: new URL(proof.replyPermalink).pathname });
  const unresolved = unresolvedTarget(state, { targetUsername: proof.commenter, targetWebId: proof.commenterWebId,
    postId: proof.replyId, proof, effect: "reply" });
  if (unresolved) return { status: "unresolved", entry: unresolved };
  const quarantined = quarantinedTarget(state, { targetUsername: proof.commenter, postId: proof.parentId });
  if (quarantined) return { status: "unresolved", entry: quarantined };
  const replies = state.acknowledgements ?? [];
  const prior = replies.find(reply => reply.status !== "rejected" && sameComment(reply.proof, proof));
  if (prior) return { status: "duplicate", acknowledgement: prior };
  const acknowledgement = { targetUsername: proof.commenter, proof, incomingText: input.incomingText, attemptedAt: input.now,
    status: "intent" as const, comment: { status: "pending" as const, text: input.text } };
  return { status: "planned", acknowledgement, journal: { ...state, updatedAt: input.now, acknowledgements: [...replies, acknowledgement] } };
}

export function evaluateCommentLike(journal: ReciprocityJournal, input: {
  readonly accountId: string; readonly proof: CommenterProof; readonly now: number;
}):
  | { readonly status: "planned"; readonly journal: ReciprocityJournal; readonly like: CommentLike }
  | { readonly status: "duplicate"; readonly like: CommentLike }
  | { readonly status: "unresolved"; readonly entry: UnresolvedReciprocityRecord }
  | { readonly status: "clock_rollback"; readonly retryAt: number } {
  const proof = parseCommenterProof(input.proof);
  if (!numericId(input.accountId) || proof === null || !timestamp(input.now) ||
      proof.observedAt > input.now || proof.repliedAt > input.now) throw new ReciprocityStateError("invalid_input");
  const state = parseJournal(journal, input.accountId);
  if (input.now < state.updatedAt) return { status: "clock_rollback", retryAt: state.updatedAt };
  assertNativeAvailable(state, input.now, "web");
  assertNativeTarget(state, { kind: "comment_like", postId: proof.replyId, path: new URL(proof.replyPermalink).pathname });
  const unresolved = unresolvedTarget(state, { targetUsername: proof.commenter, targetWebId: proof.commenterWebId,
    postId: proof.replyId, proof, effect: "like" });
  if (unresolved) return { status: "unresolved", entry: unresolved };
  const quarantined = quarantinedTarget(state, { targetUsername: proof.commenter, postId: proof.parentId });
  if (quarantined) return { status: "unresolved", entry: quarantined };
  const likes = state.commentLikes ?? [];
  const prior = likes.find(like => like.status !== "rejected" && sameComment(like.proof, proof));
  if (prior) return { status: "duplicate", like: prior };
  const like: CommentLike = { proof, attemptedAt: input.now, status: "intent" };
  return { status: "planned", like, journal: { ...state, updatedAt: input.now, commentLikes: [...likes, like] } };
}

/** Pure follow-back reservation under the same lock and clock as bundles and replies. The caller passes only followers whose
 * live relation is followed-by, not following and no outgoing request, so that relation wins over an earlier bundle that
 * recorded its follow as done or already (the follow may since have been removed). Loop protection is the follow-return
 * record alone: after a succeeded follow-return (done, already or requested) the person is never planned again, so a removed
 * follow is restored at most once. An unresolved record for this actor blocks. A rejected (no-effect) follow-return may be retried later by
 * appending a new reservation. Bundle and reply history is read, never rewritten, and the person is not added to `handledActors`.
 */
export function evaluateFollowReturn(journal: ReciprocityJournal, input: FollowReturnInput): FollowReturnPlan {
  const targetUsername = typeof input.targetUsername === "string" ? input.targetUsername.toLowerCase() : "";
  if (!numericId(input.accountId) || input.followedBy !== true || !validFollowTarget(targetUsername, input.targetId) ||
    !timestamp(input.observedAt) || !timestamp(input.now) || input.observedAt > input.now) throw new ReciprocityStateError("invalid_input");
  const state = parseJournal(journal, input.accountId);
  if (input.now < state.updatedAt) return { status: "clock_rollback", retryAt: state.updatedAt };
  assertNativeAvailable(state, input.now, "web");
  assertNativeTarget(state, { kind: "follow", actor: targetUsername, actorId: input.targetId });
  const unresolved = unresolvedTarget(state, { targetUsername, targetWebId: input.targetId, effect: "follow" });
  if (unresolved) return { status: "unresolved", entry: unresolved };
  const quarantined = quarantinedTarget(state, { targetUsername });
  if (quarantined) return { status: "unresolved", entry: quarantined };
  const quarantinedFollow = quarantinedFollowTarget(state, { targetUsername, targetId: input.targetId });
  if (quarantinedFollow) return { status: "duplicate", reason: "follow_return", followReturn: quarantinedFollow };
  const returned = state.followReturns?.find(follow => follow.status === "succeeded" &&
    (follow.targetId === input.targetId || follow.targetUsername === targetUsername));
  if (returned) return { status: "duplicate", reason: "follow_return", followReturn: returned };
  const followReturn = { source: "owner-followers", targetUsername, targetId: input.targetId, followedBy: true,
    observedAt: input.observedAt, attemptedAt: input.now, status: "intent", action: "pending" } as const;
  return { status: "planned", followReturn, limit: null,
    journal: { ...state, updatedAt: input.now, followReturns: [...(state.followReturns ?? []), followReturn] } };
}

function preserveFollowReturns(previous: ReciprocityJournal, next: ReciprocityJournal): FollowReturnEntry | undefined {
  const before = previous.followReturns ?? [], after = next.followReturns ?? [];
  if (after.length < before.length || after.length > before.length + 1) throw new ReciprocityStateError("history_conflict");
  for (const [index, follow] of before.entries()) {
    const updated = after[index];
    if (!preservesFollowReturn(follow, updated)) throw new ReciprocityStateError("history_conflict");
    if (follow.completedAt === undefined && updated?.completedAt !== undefined && updated.completedAt < previous.updatedAt) {
      throw new ReciprocityStateError("clock_rollback");
    }
  }
  const added = after[before.length];
  if (added === undefined) return undefined;
  const plan = evaluateFollowReturn(previous, { accountId: next.accountId, targetUsername: added.targetUsername, targetId: added.targetId,
    followedBy: added.followedBy, observedAt: added.observedAt, now: added.attemptedAt });
  switch (plan.status) {
    case "planned":
      if (added.attemptedAt !== next.updatedAt || JSON.stringify(plan.followReturn) !== JSON.stringify(added)) throw new ReciprocityStateError("history_conflict");
      return added;
    case "duplicate": case "unresolved": case "clock_rollback": throw new ReciprocityStateError("history_conflict");
    default: return exhaustive(plan);
  }
}

function preserveAcknowledgements(previous: ReciprocityJournal, next: ReciprocityJournal): ReciprocityAcknowledgement | undefined {
  const before = previous.acknowledgements ?? [], after = next.acknowledgements ?? [];
  if (after.length < before.length || after.length > before.length + 1) throw new ReciprocityStateError("history_conflict");
  for (const [index, reply] of before.entries()) {
    const updated = after[index];
    if (!preservesAcknowledgement(reply, updated)) throw new ReciprocityStateError("history_conflict");
    if (reply.completedAt === undefined && updated?.completedAt !== undefined && updated.completedAt < previous.updatedAt) {
      throw new ReciprocityStateError("clock_rollback");
    }
  }
  const added = after[before.length];
  if (added === undefined) return undefined;
  const plan = evaluateAcknowledgement(previous, { accountId: next.accountId, proof: added.proof, incomingText: added.incomingText,
    text: added.comment.text, now: added.attemptedAt });
  switch (plan.status) {
    case "planned":
      if (added.attemptedAt !== next.updatedAt || JSON.stringify(plan.acknowledgement) !== JSON.stringify(added)) throw new ReciprocityStateError("history_conflict");
      return added;
    case "duplicate": case "unresolved": case "clock_rollback": throw new ReciprocityStateError("history_conflict");
    default: return exhaustive(plan);
  }
}

export function preserve(previous: ReciprocityJournal, next: ReciprocityJournal, policy: Pick<ReciprocityInput, "cap">): void {
  if (next.updatedAt < previous.updatedAt) throw new ReciprocityStateError("clock_rollback");
  if (!isDeepStrictEqual(previous.nativeExchange, next.nativeExchange)) throw new ReciprocityStateError("history_conflict");
  assertNativeAvailable(previous, next.updatedAt);
  for (const field of ["inboundRecoveryDeferrals", "persistedReplyDeferrals", "discoveryFollowDeferrals"] as const) {
    const beforeDeferrals = previous[field] ?? [], afterDeferrals = next[field] ?? [];
    // A rate-limited receipt read backs off every pending receipt in one save; each appended row still needs its owner.
    const appendable = field === "persistedReplyDeferrals" ? afterDeferrals.length - beforeDeferrals.length : 1;
    if (afterDeferrals.length < beforeDeferrals.length || afterDeferrals.length > beforeDeferrals.length + appendable ||
      beforeDeferrals.some((item, index) => !isDeepStrictEqual(item, afterDeferrals[index])) ||
      afterDeferrals.slice(beforeDeferrals.length).some(item => item.failedAt < previous.updatedAt ||
        !previous.entries.some(entry => deferralOwner(field, entry) && entry.status === "uncertain" &&
          entry.postId === item.postId && entry.attemptedAt === item.attemptedAt && entry.targetUsername === item.targetUsername) ||
        !isDeepStrictEqual(previous.entries, next.entries)))
      throw new ReciprocityStateError("history_conflict");
  }
  const beforeIdentities = previous.actorIdentities ?? [], afterIdentities = next.actorIdentities ?? [];
  if (afterIdentities.length < beforeIdentities.length ||
    beforeIdentities.some((item, index) => !isDeepStrictEqual(item, afterIdentities[index])) ||
    afterIdentities.slice(beforeIdentities.length).some(item => item.observedAt < previous.updatedAt || item.observedAt > next.updatedAt))
    throw new ReciprocityStateError("history_conflict");
  const beforeObservations = previous.commentObservations ?? [], afterObservations = next.commentObservations ?? [];
  if (afterObservations.length < beforeObservations.length || afterObservations.length > beforeObservations.length + 1 ||
    beforeObservations.some((item, index) => JSON.stringify(item) !== JSON.stringify(afterObservations[index])))
    throw new ReciprocityStateError("history_conflict");
  if (!preservesQuarantines(previous, next)) throw new ReciprocityStateError("history_conflict");
  if (!preservesFollowQuarantines(previous, next)) throw new ReciprocityStateError("history_conflict");
  if (next.entries.length < previous.entries.length || next.entries.length > previous.entries.length + 1) throw new ReciprocityStateError("history_conflict");
  for (const [index, before] of previous.entries.entries()) {
    const after = next.entries[index];
    if (nativeIsolation(previous, before) !== undefined && !isDeepStrictEqual(before, after))
      throw new ReciprocityStateError("history_conflict");
    if (!after || before.postId !== after.postId || before.source !== after.source || before.targetUsername !== after.targetUsername ||
      before.attemptedAt !== after.attemptedAt || !preservesComment(before.comment, after.comment) ||
      JSON.stringify(before.proof) !== JSON.stringify(after.proof) || JSON.stringify(before.reaction) !== JSON.stringify(after.reaction) ||
      before.order !== after.order || before.reengage !== after.reengage || before.targetWebId !== after.targetWebId ||
      !isDeepStrictEqual(before.followOrigin, after.followOrigin)) throw new ReciprocityStateError("history_conflict");
    switch (before.status) {
      case "succeeded": case "rejected": case "requested":
        if (JSON.stringify(before) !== JSON.stringify(after)) throw new ReciprocityStateError("history_conflict");
        continue;
      case "intent": case "uncertain":
        if (before.status === "uncertain" && !member(after.status, ["uncertain", "succeeded", "rejected", "requested"] as const)) throw new ReciprocityStateError("history_conflict");
        break;
      default: exhaustive(before);
    }
    if (after.completedAt !== undefined && after.completedAt < previous.updatedAt) throw new ReciprocityStateError("clock_rollback");
    for (const action of ACTIONS) {
      const state = before.actions[action], updated = after.actions[action];
      switch (state) {
        case "pending": break;
        case "uncertain":
          // Only a rejected entry may return an uncertain action to pending: the caller observed live evidence that it had no effect.
          // The store cannot check that evidence; a rewrite without it is the anti-pattern this transition exists to avoid.
          if (updated === "pending" && after.status !== "rejected") throw new ReciprocityStateError("history_conflict");
          break;
        case "done": case "already":
          if (updated !== state) throw new ReciprocityStateError("history_conflict");
          break;
        default: exhaustive(state);
      }
    }
  }
  const reply = preserveAcknowledgements(previous, next);
  const follow = preserveFollowReturns(previous, next);
  preserveUnfollowObservations(previous, next);
  const unfollow = preserveUnfollows(previous, next);
  const beforeLikes = previous.commentLikes ?? [], afterLikes = next.commentLikes ?? [];
  if (afterLikes.length < beforeLikes.length || afterLikes.length > beforeLikes.length + 1)
    throw new ReciprocityStateError("history_conflict");
  for (const [index, before] of beforeLikes.entries()) {
    const after = afterLikes[index];
    if (!after || JSON.stringify(before.proof) !== JSON.stringify(after.proof) || before.attemptedAt !== after.attemptedAt)
      throw new ReciprocityStateError("history_conflict");
    if (before.status !== "intent" && JSON.stringify(before) !== JSON.stringify(after) &&
      !(before.status === "uncertain" && after.status === "succeeded" && after.result === "already"))
      throw new ReciprocityStateError("history_conflict");
    if ((before.status === "intent" || before.status === "uncertain") && after.status !== "intent" &&
      "completedAt" in after && after.completedAt < previous.updatedAt)
      throw new ReciprocityStateError("clock_rollback");
  }
  const like = afterLikes[beforeLikes.length];
  if (like) {
    const plan = evaluateCommentLike(previous, { accountId: next.accountId, proof: like.proof, now: like.attemptedAt });
    if (plan.status !== "planned" || like.attemptedAt !== next.updatedAt || JSON.stringify(plan.like) !== JSON.stringify(like))
      throw new ReciprocityStateError("history_conflict");
  }
  const added = next.entries[previous.entries.length];
  // One reservation per save: a bundle, a reply and a follow-return are never inserted together.
  if (Number(added !== undefined) + Number(reply !== undefined) + Number(follow !== undefined) + Number(like !== undefined) +
    Number(unfollow !== undefined) > 1) throw new ReciprocityStateError("history_conflict");
  if (added) {
    // A discovery bundle for an already engaged actor can only have been admitted as a re-engagement (cooldown included);
    // the plan then stores that recomputed value, so a stored `reengage` that disagrees fails the comparison below.
    const reengage = added.source === "discovery" && engagedActor(previous, added) ? true as const : undefined;
    const plan = evaluateReciprocity(previous, { ...added, ...policy, reengage, ...(added.comment === undefined ? {} : { commentText: added.comment.text }), ...(added.proof === undefined ? {} : { proof: added.proof }), ...(added.reaction === undefined ? {} : { reaction: added.reaction }), accountId: next.accountId, now: added.attemptedAt });
    switch (plan.status) {
      case "planned":
        if (added.attemptedAt !== next.updatedAt || JSON.stringify(plan.entry) !== JSON.stringify(added)) throw new ReciprocityStateError("history_conflict");
        break;
      case "duplicate": case "unresolved": case "author_cooldown": case "clock_rollback": case "quota": throw new ReciprocityStateError("history_conflict");
      default: exhaustive(plan);
    }
  }
}
