import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord as record } from "../config/record";
import { parseUnfollowObservations } from "./back-delete";
import { parseCommenterProof, type CommenterProof } from "./browser-comments";
import type { FollowOrigin } from "./browser-followers";
import { parseReactionProof, type ReactionProof } from "./browser-reactions";
import { parseFollowReturn, validFollowTarget, type FollowReturnEntry } from "./follow-returns-state";
import { nativeConflict, nativeIsolation, parseNativeHistory } from "./native-history";
import { parseAcknowledgement, parseCommentReceipt, type ReciprocityAcknowledgement, type ReciprocityComment } from "./reciprocity-comment";
import {
  COMPLETE,
  DAY_MS,
  INBOUND_RECOVERY_BACKOFF,
  KNOWN,
  RECOVERY_ISOLATE_AFTER,
  RECOVERY_SKIP_BACKOFF,
  type CommentLike,
  type CommentObservation,
  type ReciprocityActionState,
  type ReciprocityEntry,
  type ReciprocityJournal,
  type ReciprocityOrder,
  type ReciprocitySource,
  type RecoverySkip,
  type UnresolvedReciprocityRecord,
} from "./reciprocity-journal-types";
import { followQuarantineReceipt, parseFollowQuarantines, parseQuarantines, quarantineReceipt } from "./reciprocity-quarantine";
import { ReciprocityStateError } from "./reciprocity-state-error";
import { ACTIONS, exhaustive, invalid, recordEffects, recordTarget, reservationTime, targetKeys, unresolvedRecords } from "./reciprocity-unresolved";
import { parseUnfollows } from "./unfollow-state";

export function numericId(value: unknown): value is string { return typeof value === "string" && /^[1-9]\d{0,63}$/.test(value); }
export function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER - DAY_MS;
}
export function member<T>(value: unknown, allowed: readonly T[]): value is T { return allowed.some((item) => item === value); }
function actions<S extends ReciprocityActionState | "requested">(value: unknown, allowed: readonly S[]): Readonly<Record<typeof ACTIONS[number], S>> {
  if (!record(value) || Object.keys(value).length !== 3 ||
    !member(value["follow"], allowed) || !member(value["like"], allowed) || !member(value["repost"], allowed)) return invalid();
  return { follow: value["follow"], like: value["like"], repost: value["repost"] };
}
function parseProof(entry: Record<string, unknown>): { readonly proof?: CommenterProof } {
  if (!("proof" in entry)) return {};
  const proof = parseCommenterProof(entry["proof"]);
  return proof ? { proof } : invalid();
}
function parseReaction(entry: Record<string, unknown>): { readonly reaction?: ReactionProof } {
  if (!("reaction" in entry)) return {};
  const reaction = parseReactionProof(entry["reaction"]);
  return reaction && !("proof" in entry) && entry["source"] === "inbound" && reaction.actor === entry["targetUsername"] ? { reaction } : invalid();
}
/** Comment-first entries are discovery-only, always carry a comment, and never move an action before the comment is confirmed. */
function parseOrder(entry: Record<string, unknown>, base: { readonly source: ReciprocitySource; readonly comment?: ReciprocityComment }): { readonly order?: ReciprocityOrder } {
  if (!("order" in entry)) return {};
  if (entry["order"] !== "comment-first" || base.source !== "discovery" || base.comment === undefined) return invalid();
  return { order: "comment-first" };
}
/** The exact incoming comment across transports: its canonical numeric ID or its canonical permalink. */
export function sameComment(a: Pick<CommenterProof, "replyId" | "replyPermalink">, b: Pick<CommenterProof, "replyId" | "replyPermalink">): boolean {
  return a.replyId === b.replyId || a.replyPermalink === b.replyPermalink;
}
/** Known no-effect attempts may precede a later attempt; at most one other record exists per exact comment. */
function uniqueAttempts(records: readonly { readonly status: string; readonly proof: CommenterProof }[]): boolean {
  const open: CommenterProof[] = [];
  for (const item of records) {
    if (open.some(prior => sameComment(prior, item.proof))) return false;
    if (item.status !== "rejected") open.push(item.proof);
  }
  return true;
}
export function sameReturn(a: CommenterProof | undefined, b: CommenterProof | undefined): boolean {
  return a !== undefined && b !== undefined && (a.replyId === b.replyId || (a.commenter === b.commenter && a.parentId === b.parentId));
}
export function parseFollowOrigin(value: unknown, attemptedAt: number): FollowOrigin | null {
  if (!record(value) || Object.keys(value).length !== 4 || typeof value.followedBy !== "boolean" ||
    typeof value.following !== "boolean" || typeof value.outgoingRequest !== "boolean" ||
    value.following && value.outgoingRequest || !timestamp(value.observedAt) ||
    value.observedAt > attemptedAt || attemptedAt - value.observedAt > 300_000) return null;
  return { followedBy: value.followedBy, following: value.following,
    outgoingRequest: value.outgoingRequest, observedAt: value.observedAt };
}
/** The entries each deferral list may point at: inbound bundles, reply recovery, or discovery follows. */
export function deferralOwner(field: "inboundRecoveryDeferrals" | "persistedReplyDeferrals" | "discoveryFollowDeferrals", entry: ReciprocityEntry): boolean {
  switch (field) {
    case "inboundRecoveryDeferrals": return entry.source === "inbound";
    // A comment later confirmed by its canonical receipt keeps owning the backoff rows written while it was uncertain
    // (2026-11-27: the first confirmation after a deferral made every exchange save fail as invalid_journal).
    case "persistedReplyDeferrals": return entry.source === "discovery" && entry.comment !== undefined &&
      (entry.order === "comment-first" || (entry.comment.status === "uncertain" || entry.comment.status === "done") &&
        Object.values(entry.actions).every(action => action === "done" || action === "already"));
    case "discoveryFollowDeferrals": return entry.source === "discovery";
    default: return exhaustive(field);
  }
}
function parseEntry(value: unknown): ReciprocityEntry {
  if (!record(value) || !member(value["source"], ["inbound", "discovery"] as const) ||
    typeof value["targetUsername"] !== "string" || !/^[a-z0-9._]{1,30}$/.test(value["targetUsername"]) ||
    !numericId(value["postId"]) || !timestamp(value["attemptedAt"])) return invalid();
  const base = { source: value["source"], targetUsername: value["targetUsername"], postId: value["postId"], attemptedAt: value["attemptedAt"],
    ...("targetWebId" in value ? { targetWebId: numericId(value["targetWebId"]) ? value["targetWebId"] : invalid() } : {}),
    ...(parseCommentReceipt(value) ?? invalid()), ...parseProof(value), ...parseReaction(value),
    ...("followOrigin" in value ? { followOrigin: parseFollowOrigin(value["followOrigin"], value["attemptedAt"]) ?? invalid() } : {}) };
  if (base.followOrigin !== undefined && base.targetWebId === undefined) return invalid();
  const optional = Number("comment" in value) + Number("proof" in value) + Number("reaction" in value) + Number("order" in value) + Number("targetWebId" in value) + Number("followOrigin" in value) + Number("reengage" in value);
  const order = { ...parseOrder(value, base),
    ...("reengage" in value ? { reengage: typeof value["reengage"] === "boolean" && base.source === "discovery" ? value["reengage"] : invalid() } : {}) };
  const entry = ((): ReciprocityEntry => {
    switch (value["status"]) {
      case "intent": case "uncertain":
        if ("completedAt" in value || Object.keys(value).length !== 6 + optional) return invalid();
        return value["status"] === "intent"
          ? { ...base, ...order, status: "intent", actions: actions(value["actions"], KNOWN) }
          : { ...base, ...order, status: "uncertain", actions: actions(value["actions"], [...KNOWN, "uncertain"]) };
      case "succeeded": case "rejected":
        if (!timestamp(value["completedAt"]) || value["completedAt"] < base.attemptedAt || Object.keys(value).length !== 7 + optional) return invalid();
        return value["status"] === "succeeded"
          ? { ...base, ...order, status: "succeeded", completedAt: value["completedAt"], actions: actions(value["actions"], COMPLETE) }
          : { ...base, ...order, status: "rejected", completedAt: value["completedAt"], actions: actions(value["actions"], KNOWN) };
      case "requested": {
        if (base.source !== "discovery" || !timestamp(value["completedAt"]) || value["completedAt"] < base.attemptedAt ||
          Object.keys(value).length !== 7 + optional) return invalid();
        const requested = actions(value["actions"], [...KNOWN, "requested"] as const);
        if (requested.follow !== "requested" || requested.like !== "pending" || requested.repost !== "pending") return invalid();
        return { ...base, ...order, source: "discovery", status: "requested", completedAt: value["completedAt"],
          actions: { follow: "requested", like: "pending", repost: "pending" } };
      }
      default: return invalid();
    }
  })();
  if (entry.order !== undefined && entry.comment?.status !== "done" && entry.comment?.status !== "already" &&
    ACTIONS.some(action => entry.actions[action] !== "pending")) return invalid();
  return entry;
}
/** A confirmed follow/like/repost or comment: that person was engaged, whatever the entry's final status. */
export function confirmedEffect(entry: ReciprocityEntry): boolean {
  return entry.status === "requested" || ACTIONS.some(action => entry.actions[action] === "done" || entry.actions[action] === "already") ||
    entry.comment?.status === "done" || entry.comment?.status === "already";
}
/** Succeeded discovery bundles by their stored admission kind; entries written before `reengage` existed count only as untagged. */
export function reengageCounts(journal: ReciprocityJournal): { readonly reengage: number; readonly notReengage: number; readonly untagged: number } {
  const confirmed = journal.entries.filter(entry => entry.source === "discovery" && entry.status === "succeeded");
  return { reengage: confirmed.filter(entry => entry.reengage === true).length,
    notReengage: confirmed.filter(entry => entry.reengage === false).length,
    untagged: confirmed.filter(entry => entry.reengage === undefined).length };
}
/** Permanent exclusions: confirmed engagement or explicit quarantine (which never claims a confirmed effect). */
export function handledActors(journal: ReciprocityJournal): ReadonlySet<string> {
  return new Set([...journal.entries.filter(entry => confirmedEffect(entry) || quarantineReceipt(journal, entry) !== undefined).map(entry => entry.targetUsername),
    ...(journal.nativeExchange?.events.filter(event => nativeConflict(journal, { kind: "bundle", actor: event.actor }))
      .map(event => event.actor) ?? []), ...(journal.nativeExchange?.legacyIsolations?.map(row => row.actor) ?? []),
    ...(journal.followQuarantines ?? []).map(receipt => receipt.targetUsername)]);
}
/** Progressive cooldown for re-engaged actors: 24 h after the first engagement, 3 d after the second, 7 d from the third onward. */
export const REENGAGE_COOLDOWN_MS = DAY_MS;
export const reengageCooldownMs = (confirmedCount: number): number =>
  confirmedCount <= 1 ? REENGAGE_COOLDOWN_MS : confirmedCount === 2 ? 3 * DAY_MS : 7 * DAY_MS;
export function actorEntries(state: ReciprocityJournal, target: { readonly targetUsername: string; readonly targetWebId?: string }):
  readonly ReciprocityEntry[] {
  const keys = targetKeys(state), selected = new Set(keys({ ...target, targetUsername: target.targetUsername.toLowerCase() }, ["follow"]));
  return state.entries.filter(entry => keys(entry, ["follow"]).some(key => selected.has(key)));
}
/** The actor (by handle or web ID) has a confirmed bundle effect: a new discovery post may only re-engage them. */
export function engagedActor(journal: ReciprocityJournal, target: { readonly targetUsername: string; readonly targetWebId?: string }): boolean {
  return actorEntries(journal, target).some(confirmedEffect);
}
function parseAcknowledgements(value: unknown, updatedAt: number): readonly ReciprocityAcknowledgement[] {
  if (!Array.isArray(value)) return invalid();
  const replies = Array.from<unknown, ReciprocityAcknowledgement>(value, item => parseAcknowledgement(item) ?? invalid());
  for (const reply of replies) {
    if (!timestamp(reply.attemptedAt) || reply.attemptedAt > updatedAt ||
      (reply.completedAt !== undefined && (!timestamp(reply.completedAt) || reply.completedAt < reply.attemptedAt || reply.completedAt > updatedAt))) {
      return invalid();
    }
  }
  return uniqueAttempts(replies) ? replies : invalid();
}
function parseCommentLikes(value: unknown, updatedAt: number): readonly CommentLike[] {
  if (!Array.isArray(value)) return invalid();
  const likes = value.map((item: unknown): CommentLike => {
    if (!record(item)) return invalid();
    const proof = parseCommenterProof(item["proof"]);
    const attemptedAt = item["attemptedAt"];
    if (proof === null || !timestamp(attemptedAt) || attemptedAt > updatedAt ||
        proof.observedAt > attemptedAt || proof.repliedAt > attemptedAt) return invalid();
    const base = { proof, attemptedAt };
    if ((item["status"] === "intent" || item["status"] === "uncertain") && Object.keys(item).length === 3)
      return { ...base, status: item["status"] };
    if (!timestamp(item["completedAt"]) || item["completedAt"] < attemptedAt || item["completedAt"] > updatedAt) return invalid();
    if (item["status"] === "rejected" && Object.keys(item).length === 4)
      return { ...base, status: "rejected", completedAt: item["completedAt"] };
    if (item["status"] === "succeeded" && Object.keys(item).length === 5 &&
        (item["result"] === "done" || item["result"] === "already"))
      return { ...base, status: "succeeded", completedAt: item["completedAt"], result: item["result"] };
    return invalid();
  });
  return uniqueAttempts(likes) ? likes : invalid();
}
function parseCommentObservations(value: unknown, updatedAt: number, likes: readonly CommentLike[]): readonly CommentObservation[] {
  if (!Array.isArray(value)) return invalid();
  let previous = 0;
  return value.map((item: unknown): CommentObservation => {
    if (!record(item) || Object.keys(item).length !== 3 || typeof item["body"] !== "string" || item["body"].length > 8_388_608 ||
      !timestamp(item["cardAt"])) return invalid();
    const proof = parseCommenterProof(item["proof"]);
    if (proof === null || proof.observedAt < previous || proof.observedAt > updatedAt || item["cardAt"] > proof.observedAt ||
      !likes.some(like => like.status === "succeeded" && like.proof.replyId === proof.replyId &&
        like.proof.commenter === proof.commenter && like.proof.parentId === proof.parentId &&
        like.proof.replyPermalink === proof.replyPermalink && like.proof.parentPermalink === proof.parentPermalink &&
        like.proof.repliedAt === proof.repliedAt)) return invalid();
    previous = proof.observedAt;
    return { proof, body: item["body"], cardAt: item["cardAt"] };
  });
}
function parseFollowReturns(value: unknown, updatedAt: number): readonly FollowReturnEntry[] {
  if (!Array.isArray(value)) return invalid();
  const follows = Array.from<unknown, FollowReturnEntry>(value, item => parseFollowReturn(item) ?? invalid());
  const succeeded = new Set<string>();
  for (const follow of follows) {
    if (!timestamp(follow.observedAt) || !timestamp(follow.attemptedAt) || follow.attemptedAt > updatedAt ||
      (follow.completedAt !== undefined && (!timestamp(follow.completedAt) || follow.completedAt > updatedAt))) return invalid();
    // Rejected history may repeat; only one confirmed successful effect exists per person.
    if (follow.status === "succeeded") {
      if (succeeded.has(follow.targetId) || succeeded.has(`@${follow.targetUsername}`)) return invalid();
      succeeded.add(follow.targetId).add(`@${follow.targetUsername}`);
    }
  }
  return follows;
}
/** Earlier pending effects cannot overlap a later conflicting effect. Terminal bundle completion time is not
 * a timestamp for each constituent action: independent work may finish while an older frontier is still pending. */
function sequential(records: readonly UnresolvedReciprocityRecord[], state: ReciprocityJournal): boolean {
  const end = (item: UnresolvedReciprocityRecord) =>
    "postId" in item ? quarantineReceipt(state, item)?.recordedAt ??
      (nativeIsolation(state, item) ? state.nativeExchange?.initializedAt ?? Infinity : reservationTime(item)) :
      "targetId" in item && !("action" in item && item.action === "unfollow")
        ? followQuarantineReceipt(state, item)?.recordedAt ?? reservationTime(item) : reservationTime(item);
  const keys = targetKeys(state), ends = new Map<string, number>(), actors = new Map<string, number>();
  for (const item of [...records].sort((a, b) => {
    const start = a.attemptedAt - b.attemptedAt;
    if (start !== 0) return start;
    const left = end(a), right = end(b);
    return left === right ? 0 : left < right ? -1 : 1;
  })) {
    const target = keys(recordTarget(item), recordEffects(item));
    if (target.some(key => item.attemptedAt < (ends.get(key) ?? 0))) return false;
    const actor = keys(recordTarget(item), ["follow"]);
    if (("postId" in item || "targetId" in item) && actor.some(key => item.attemptedAt < (actors.get(key) ?? 0))) return false;
    if (item.status === "intent" || item.status === "uncertain") {
      for (const key of target) ends.set(key, Math.max(ends.get(key) ?? 0, end(item)));
      for (const key of actor) actors.set(key, Math.max(actors.get(key) ?? 0, end(item)));
    }
  }
  return true;
}
export function parseJournal(value: unknown, accountId: string): ReciprocityJournal {
  const replied = record(value) && "acknowledgements" in value, followed = record(value) && "followReturns" in value;
  const quarantined = record(value) && "quarantines" in value;
  const followQuarantined = record(value) && "followQuarantines" in value;
  const liked = record(value) && "commentLikes" in value;
  const observed = record(value) && "commentObservations" in value;
  const native = record(value) && "nativeExchange" in value;
  const identities = record(value) && "actorIdentities" in value;
  const inboundDeferred = record(value) && "inboundRecoveryDeferrals" in value;
  const replyDeferred = record(value) && "persistedReplyDeferrals" in value;
  const followDeferred = record(value) && "discoveryFollowDeferrals" in value;
  const unfollowed = record(value) && "unfollows" in value;
  const unfollowObserved = record(value) && "unfollowObservations" in value;
  if (!record(value) || value["version"] !== 1 || !numericId(value["accountId"]) ||
    !timestamp(value["updatedAt"]) || !Array.isArray(value["entries"]) ||
    Object.keys(value).length !== 4 + Number(replied) + Number(followed) + Number(quarantined) + Number(followQuarantined) + Number(liked) + Number(observed) + Number(native) + Number(identities) + Number(inboundDeferred) + Number(replyDeferred) + Number(followDeferred) + Number(unfollowed) + Number(unfollowObserved)) return invalid();
  if (value["accountId"] !== accountId) throw new ReciprocityStateError("account_mismatch");
  const entries = Array.from<unknown, ReciprocityEntry>(value["entries"], parseEntry);
  const inboundRecoveryDeferrals: NonNullable<ReciprocityJournal["inboundRecoveryDeferrals"]>[number][] = [];
  const persistedReplyDeferrals: typeof inboundRecoveryDeferrals = [];
  const discoveryFollowDeferrals: typeof inboundRecoveryDeferrals = [];
  for (const [field, deferrals] of [
    ["inboundRecoveryDeferrals", inboundRecoveryDeferrals], ["persistedReplyDeferrals", persistedReplyDeferrals],
    ["discoveryFollowDeferrals", discoveryFollowDeferrals],
  ] as const) {
    if (!(field in value)) continue;
    if (!Array.isArray(value[field])) return invalid();
    for (const row of value[field]) {
      if (!record(row) || Object.keys(row).length !== 6 || !numericId(row["postId"]) || !timestamp(row["attemptedAt"]) ||
        typeof row["targetUsername"] !== "string" ||
        !timestamp(row["failedAt"]) || !timestamp(row["retryAt"]) ||
        typeof row["failures"] !== "number" || !Number.isInteger(row["failures"]) || row["failures"] < 1 ||
        row["failures"] > INBOUND_RECOVERY_BACKOFF.length ||
        row["retryAt"] !== row["failedAt"] + INBOUND_RECOVERY_BACKOFF[row["failures"] - 1]! ||
        row["failedAt"] > value["updatedAt"] || row["failedAt"] < (deferrals.at(-1)?.failedAt ?? 0) ||
        !entries.some(entry => deferralOwner(field, entry) && entry.postId === row["postId"] &&
          entry.attemptedAt === row["attemptedAt"] && entry.targetUsername === row["targetUsername"]) ||
        row["failedAt"] < row["attemptedAt"]) return invalid();
      const prior = deferrals.findLast(item => item.postId === row["postId"] && item.attemptedAt === row["attemptedAt"]);
      if (row["failures"] !== Math.min((prior?.failures ?? 0) + 1, INBOUND_RECOVERY_BACKOFF.length) ||
        prior !== undefined && row["failedAt"] < prior.retryAt) return invalid();
      deferrals.push({ postId: row["postId"], attemptedAt: row["attemptedAt"],
        targetUsername: row["targetUsername"], failedAt: row["failedAt"], failures: row["failures"], retryAt: row["retryAt"] });
    }
  }
  const actorIdentities: NonNullable<ReciprocityJournal["actorIdentities"]>[number][] = [];
  if (identities) {
    if (!Array.isArray(value["actorIdentities"])) return invalid();
    for (const row of value["actorIdentities"]) {
      if (!record(row) || Object.keys(row).length !== 6 || !validFollowTarget(row["username"], row["webId"]) ||
        typeof row["username"] !== "string" || typeof row["webId"] !== "string" || !timestamp(row["observedAt"]) ||
        !member(row["kind"], ["bundle", "like", "reply"] as const) ||
        !numericId(row["postId"]) || !timestamp(row["attemptedAt"]) || row["observedAt"] < row["attemptedAt"] ||
        row["observedAt"] > value["updatedAt"] || row["observedAt"] < (actorIdentities.at(-1)?.observedAt ?? 0) ||
        actorIdentities.some(prior => prior.kind === row["kind"] && prior.postId === row["postId"] && prior.attemptedAt === row["attemptedAt"])) return invalid();
      actorIdentities.push({ username: row["username"], webId: row["webId"], observedAt: row["observedAt"],
        postId: row["postId"], attemptedAt: row["attemptedAt"], kind: row["kind"] });
    }
  }
  const base = { version: 1, accountId, updatedAt: value["updatedAt"], entries,
    ...(inboundDeferred ? { inboundRecoveryDeferrals } : {}),
    ...(replyDeferred ? { persistedReplyDeferrals } : {}),
    ...(followDeferred ? { discoveryFollowDeferrals } : {}),
    ...(identities ? { actorIdentities } : {}) } as const;
  const followReturns = followed ? parseFollowReturns(value["followReturns"], value["updatedAt"]) : undefined;
  const legacy: ReciprocityJournal = { ...base,
    ...(quarantined ? { quarantines: parseQuarantines(value["quarantines"], base) ?? invalid() } : {}),
    ...(followQuarantined ? { followQuarantines: parseFollowQuarantines(value["followQuarantines"], { ...base, followReturns }) ?? invalid() } : {}) };
  const state: ReciprocityJournal = native ? { ...legacy, nativeExchange: parseNativeHistory(value["nativeExchange"], legacy) } : legacy;
  const seen = new Set<string>();
  let previous = 0;
  for (const entry of entries) {
    if (seen.has(entry.postId) || entry.attemptedAt < previous || entry.attemptedAt > value["updatedAt"] ||
      (entry.completedAt !== undefined && entry.completedAt > value["updatedAt"])) return invalid();
    seen.add(entry.postId);
    previous = entry.attemptedAt;
  }
  const acknowledgements = replied ? parseAcknowledgements(value["acknowledgements"], value["updatedAt"]) : undefined;
  const commentLikes = liked ? parseCommentLikes(value["commentLikes"], value["updatedAt"]) : undefined;
  const commentObservations = observed ? parseCommentObservations(value["commentObservations"], value["updatedAt"], commentLikes ?? []) : undefined;
  const withFollows = { ...state, ...(followReturns === undefined ? {} : { followReturns }) };
  const withObservations = { ...withFollows,
    ...(unfollowObserved ? { unfollowObservations: parseUnfollowObservations(value["unfollowObservations"], withFollows) } : {}) };
  const complete = { ...withObservations,
    ...(unfollowed ? { unfollows: parseUnfollows(value["unfollows"], withObservations) } : {}),
    ...(acknowledgements === undefined ? {} : { acknowledgements }), ...(followReturns === undefined ? {} : { followReturns }),
    ...(commentLikes === undefined ? {} : { commentLikes }), ...(commentObservations === undefined ? {} : { commentObservations }) };
  for (const row of actorIdentities) {
    const records = row.kind === "bundle" ? entries : row.kind === "reply" ? acknowledgements ?? [] : commentLikes ?? [];
    if (!records.some(item => {
      const target = recordTarget(item);
      return target.postId === row.postId && item.attemptedAt === row.attemptedAt && target.targetUsername === row.username &&
        (target.targetWebId === undefined || target.targetWebId === row.webId);
    })) return invalid();
  }
  if (!sequential([...entries, ...(acknowledgements ?? []), ...(followReturns ?? []), ...(commentLikes ?? []),
    ...(complete.unfollows ?? [])], complete)) return invalid();
  return complete;
}

const RECOVERY_SKIP_LIMIT = 1000;
/** Terminal receipts do not expire or compete with the bounded retry cache. */
export function updateRecoverySkips(rows: readonly RecoverySkip[], next: RecoverySkip): readonly RecoverySkip[] {
  const terminal = rows.filter(row => row.retryAt === null);
  if (terminal.some(row => row.key === next.key)) return rows;
  const active = rows.filter(row => row.retryAt !== null && row.key !== next.key);
  return next.retryAt === null ? [...terminal, next, ...active] : [...terminal, ...[...active, next].slice(-RECOVERY_SKIP_LIMIT)];
}
/** Immutable attempt identity of a reconcilable uncertain record: kind, exact resource and attempt time. */
export function recoverySkipKey(record: ReciprocityAcknowledgement | CommentLike | FollowReturnEntry | ReciprocityEntry): string {
  return "postId" in record ? `bundle:${record.postId}:${record.attemptedAt}`
    : "targetId" in record ? `follow:${record.targetId}:${record.attemptedAt}`
    : "comment" in record ? `acknowledgement:${record.proof.replyId}:${record.attemptedAt}`
    : `like:${record.proof.replyId}:${record.attemptedAt}`;
}
export function parseRecoverySkips(value: unknown, accountId: string): readonly RecoverySkip[] | null {
  if (!record(value) || Object.keys(value).length !== 3 || value["version"] !== 1 || value["accountId"] !== accountId ||
    !Array.isArray(value["entries"])) return null;
  const entries: RecoverySkip[] = [], seen = new Set<string>();
  let active = 0;
  for (const row of value["entries"]) {
    if (!record(row) || Object.keys(row).length !== 4 || typeof row["key"] !== "string" ||
      !/^(acknowledgement|like|follow|bundle):[1-9]\d{0,63}:\d{1,16}$/.test(row["key"]) || seen.has(row["key"]) ||
      typeof row["failedAt"] !== "number" || !Number.isSafeInteger(row["failedAt"]) || row["failedAt"] <= 0 ||
      typeof row["failures"] !== "number" || !Number.isInteger(row["failures"]) || row["failures"] < 1) return null;
    const { key, failedAt, failures, retryAt } = row;
    if (retryAt === null) {
      if (failures !== RECOVERY_ISOLATE_AFTER) return null;
    } else {
      const delay = RECOVERY_SKIP_BACKOFF[failures - 1];
      if (typeof retryAt !== "number" || delay === undefined || retryAt !== failedAt + delay || ++active > RECOVERY_SKIP_LIMIT) return null;
    }
    seen.add(key);
    entries.push({ key, failedAt, failures, retryAt });
  }
  return entries;
}
/** A missing, corrupt or cross-account sidecar only forgets backoff: the record is read again, never replayed. */
export async function readRecoverySkipFile(path: string, accountId: string): Promise<readonly RecoverySkip[]> {
  try { return parseRecoverySkips(JSON.parse(await readFile(path, "utf8")), accountId) ?? []; }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}
export async function writeRecoverySkipFile(path: string, accountId: string, entries: readonly RecoverySkip[]): Promise<void> {
  await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, entries }) + "\n", { sync: "file+dir" });
}
export function unresolvedRecord(state: ReciprocityJournal): UnresolvedReciprocityRecord | undefined {
  return unresolvedRecords(state)[0];
}
/** Caller holds the account lock and has just read the exact canonical actor. No effect or attempt is rewritten. */
export function observeActorIdentity(state: ReciprocityJournal, entry: UnresolvedReciprocityRecord, webId: string | undefined, now: number): ReciprocityJournal {
  if (webId === undefined) return state;
  const target = recordTarget(entry), username = target.targetUsername, postId = target.postId;
  const kind = "postId" in entry ? "bundle" : "comment" in entry ? "reply" : "like";
  if (postId === undefined) throw new ReciprocityStateError("invalid_input");
  if (!validFollowTarget(username, webId) || !timestamp(now)) throw new ReciprocityStateError("invalid_input");
  if (now < state.updatedAt) throw new ReciprocityStateError("clock_rollback");
  if (target.targetWebId !== undefined) {
    if (target.targetWebId !== webId) throw new ReciprocityStateError("history_conflict");
    return state;
  }
  const prior = state.actorIdentities?.find(row => row.kind === kind && row.postId === postId && row.attemptedAt === entry.attemptedAt);
  if (prior !== undefined) {
    if (prior.username !== username || prior.webId !== webId) throw new ReciprocityStateError("history_conflict");
    return state;
  }
  return { ...state, updatedAt: now, actorIdentities: [...(state.actorIdentities ?? []),
    { username, webId, observedAt: now, postId, attemptedAt: entry.attemptedAt, kind }] };
}
export function pendingActorIdentities(state: ReciprocityJournal): readonly UnresolvedReciprocityRecord[] {
  return unresolvedRecords(state).filter(entry => {
    const target = recordTarget(entry), kind = "postId" in entry ? "bundle" : "comment" in entry ? "reply" : "like";
    return target.targetWebId === undefined &&
      !state.actorIdentities?.some(row => row.kind === kind && row.postId === target.postId && row.attemptedAt === entry.attemptedAt);
  });
}
