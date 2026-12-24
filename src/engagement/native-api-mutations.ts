import type { BrowserActionResult, BrowserBlocked, BrowserCandidate, BrowserCommentResult, BrowserResult, FollowBackResult, FollowBackTarget,
  IncomingComment, ProfileFollowState, UnfollowResult } from "./browser";
import { scopedReadFailure } from "./browser";
import type { NativeApiContext, NativeApiEffectPort, NativeApiIncoming, NativeApiPost, NativeApiReader } from "./native-api-types";
import { executeNativeMutation } from "./native-api-mutation-page";
import { executeNativeReply } from "./native-api-reply-page";
import type { NativeEffectFailure, NativeMutationInput, NativeMutationReceipt } from "./native-api-mutation-page";
import type { NativeReplyReceipt } from "./native-api-reply-page";
import { postReference, sameIncomingComment, sameWebPost, WEB_ID, WEB_USERNAME, webBlocked } from "./web-api-contracts";
import { validAcknowledgementText } from "./reciprocity-comment";
import { operationErrorDiagnostic } from "./operation-diagnostic";
import { NATIVE_UNFOLLOW_CONTRACT } from "./native-unfollow-contract";
import { FOLLOW_HOLD_BASE_MS } from "./provider-holds";
import { EXCHANGE, ExchangeDeadline, exchangeActive, exchangeRead, requireExchange } from "./exchange-budget";

/** Pauses before each extra post-follow profile read; the follow itself is never repeated. */
export const FOLLOW_READBACK_BACKOFF_MS: readonly number[] = [1_000, 2_000];
/** Last like/repost persisted IDs read from the live bundle (2026-11-21); a different accepted ID is logged as a rotation. */
const KNOWN_EFFECT_OPERATION_IDS = { like: "29134644422857818", repost: "28937686075934491" } as const;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
/** One lowercase-token event per failed mutation. Provider facts are structural flat fields (code, errorSubcode, httpStatus,
 * errors, dataPresent, severity, category, pathHead); message text, ids, URLs and payloads never leave the page. */
function effectFailureEvent(action: string, failure: NativeEffectFailure): Record<string, unknown> {
  const raw = failure.providerDiagnostic;
  const integer = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const { errors, dataPresent, severity, pathHead, ...nested } = raw ?? {};
  const code = integer(raw?.code), errorSubcode = integer(raw?.errorSubcode), httpStatus = integer(raw?.httpStatus);
  const count = integer(errors), level = severity === "error" || severity === "warning" || severity === "critical" ? severity : undefined;
  return { event: "native_effect_failure", action, stage: "mutation", status: "failed", reason: failure.reason,
    detail: raw?.origin ?? (failure.identity === undefined ? failure.errorKind ?? "none" : `identity_${failure.identity.field}`),
    dispatched: failure.dispatched, ...(failure.rateLimited ? { rateLimited: true } : {}),
    ...(failure.identity === undefined ? {} : { identity: failure.identity }),
    ...(failure.errorKind === undefined ? {} : { errorKind: failure.errorKind }),
    ...(raw === undefined ? {} : { providerDiagnostic: nested }),
    ...(code === undefined ? {} : { code }), ...(errorSubcode === undefined ? {} : { errorSubcode }),
    ...(httpStatus === undefined ? {} : { httpStatus }), ...(count === undefined ? {} : { errors: count }),
    ...(typeof dataPresent === "boolean" ? { dataPresent } : {}), ...(level === undefined ? {} : { severity: level }),
    ...(raw === undefined ? {} : { category: raw.origin === "payload_errors" ? "graphql_errors" : "transport_error" }),
    ...(typeof pathHead === "string" && /^[a-z_]{1,40}$/.test(pathHead) ? { pathHead } : {}) };
}
const token = (value: string | undefined) => value !== undefined && /^[a-z0-9_]{1,100}$/.test(value) ? value : "unretained";

/** Uses the existing controller reservation and the factory's single gate/account namespace. */
export function createNativeApiEffects(context: NativeApiContext, reader: NativeApiReader,
  delay: (ms: number) => Promise<void> = sleep): NativeApiEffectPort {
  const { account, uncertain } = context;
  type FollowConfirmation = { readonly mutationRelation: "following" | "requested" | "none";
    readonly confirmRelation: "already" | "requested" | "ready" | "blocked"; readonly confirmReads: number;
    readonly blockedDetail?: string };
  type Note = { (stage: string, status: string, reason: string, detail?: string, confirmation?: FollowConfirmation): void; covered(): void; sent(): void };
  /** Every follow/like/repost that ends uncertain leaves exactly one lowercase-token event for the scheduler diagnostics. */
  async function reported<T extends { readonly status: string }>(action: "follow" | "like" | "repost",
    work: (note: Note) => Promise<T>): Promise<T> {
    let emitted = false, dispatched = false;
    const note = Object.assign((stage: string, status: string, reason: string, detail?: string, confirmation?: FollowConfirmation) => {
      emitted = true;
      console.error(JSON.stringify({ event: "native_effect_failure", action, stage, status, reason: token(reason),
        ...(detail === undefined ? {} : { detail: token(detail) }),
        ...(confirmation === undefined ? {} : { ...confirmation,
          ...(confirmation.blockedDetail === undefined ? {} : { blockedDetail:
            /^native_read_[a-z0-9_]{1,52}$/.test(confirmation.blockedDetail) ? confirmation.blockedDetail : "unretained" }) }) }));
    }, { covered: () => { emitted = true; }, sent: () => { dispatched = true; } });
    const result = await work(note);
    if (result.status === "uncertain" && dispatched && !emitted) note("dispatch", "uncertain", "unconfirmed");
    return result;
  }
  let followRetryAt = context.followRetryAt ?? 0;
  // One bundle plans the same post twice (admission, then again under the account lock) and repost() reads the
  // menu a third time at dispatch. Threads rate-limits that query, so the second plan reuses the first answer while
  // the fresh post still agrees; repost() always reads it again and drops the answer.
  const REPOST_PLAN_TTL_MS = 120_000;
  const repostPlans = new Map<string, { readonly at: number; readonly value: "ready" | "already" }>();
  const origins = new Map<string, import("./browser-followers").FollowOrigin>();
  const ok = <T>(value: T): BrowserResult<T> => ({ status: "ok", value });
  const missing = (detail: string) => scopedReadFailure(webBlocked("missing_data", `native_${detail}`), "target");
  const actorPending = (id: string, username: string) => [...uncertain].some(key =>
    key.startsWith(`pending-actor:${id}:`) || key.startsWith(`pending-name:${username}:`));
  const markActor = (keys: string[], id: string, username: string) => {
    // Each actor marker belongs to one exact effect. Narrow comment calls do not test these markers.
    const effect = keys[0];
    keys.push(`pending-actor:${id}:${effect}`, `pending-name:${username}:${effect}`);
  };
  async function checked(candidate: BrowserCandidate): Promise<BrowserResult<NativeApiPost>> {
    if (!WEB_ID.test(candidate.id) || !postReference(candidate.permalink)) return webBlocked("invalid_input", "native_candidate");
    const fresh = await reader.post(candidate.permalink);
    if (fresh.status === "blocked") return fresh;
    const found = fresh.value.candidate;
    return found.id === candidate.id && found.permalink === candidate.permalink && found.username === candidate.username &&
      found.text === candidate.text && !fresh.value.isReply && found.evidence?.quoted === false &&
      (candidate.webActorId === undefined || fresh.value.user.id === candidate.webActorId) &&
      fresh.value.user.id !== account.webId && found.username !== account.username ? fresh : missing("candidate_changed");
  }
  async function profileState(target: FollowBackTarget, follower: boolean): Promise<BrowserResult<ProfileFollowState>> {
    if (!WEB_ID.test(target.id) || !WEB_USERNAME.test(target.username) || target.id === account.webId ||
      target.username === account.username) return webBlocked("invalid_input", "native_follow_target");
    const fresh = await reader.profile(target);
    if (fresh.status === "blocked") return fresh;
    const { relation } = fresh.value;
    if (fresh.value.id !== target.id || fresh.value.username !== target.username ||
      (relation.following && relation.outgoingRequest) || (follower && !relation.followedBy)) return missing("follow_relation");
    origins.set(target.id, { ...relation, observedAt: context.now() });
    if (!relation.following && !relation.outgoingRequest && followRetryAt > context.now())
      return scopedReadFailure({ ...webBlocked("missing_data", "follow_provider_wait"), retryAt: followRetryAt }, "target");
    return ok(relation.following ? "already" : relation.outgoingRequest ? "requested" : "ready");
  }
  async function incoming(comment: IncomingComment, reply: boolean): Promise<BrowserResult<NativeApiIncoming>> {
    const reference = postReference(comment.evidence.replyPermalink);
    if (reference === null) return webBlocked("invalid_input", "native_comment");
    const fresh = await reader.incoming({ commenter: comment.evidence.commenter,
      replyPath: new URL(comment.evidence.replyPermalink).pathname, cardAt: comment.evidence.repliedAt }, true);
    if (fresh.status === "blocked") return fresh;
    const v = fresh.value;
    if (!sameIncomingComment(v.comment, comment) || v.child.candidate.id !== comment.evidence.replyId ||
      v.parent.candidate.id !== comment.evidence.parentId || v.parent.user.id !== account.webId ||
      v.parent.candidate.username !== account.username) return missing("comment_changed");
    // A direct comment (level 1) under the original, or one more answer to a reply under the owner's own comment or reply (2-3).
    const level = v.replyLevel;
    if (reply && (!(level === 1 || level === 2 || level === 3) || v.comment.replyLevel !== level || comment.replyLevel !== level ||
      v.child.replyLevel !== level || v.parent.isReply !== (level > 1) || v.parent.replyLevel !== level - 1 || !v.replyable)) {
      return missing("comment_reply_depth");
    }
    return fresh;
  }
  // run may sanitize a thrown read/evaluate exception. A local dispatch marker survives that sanitization.
  async function effect<T extends BrowserActionResult | BrowserCommentResult | FollowBackResult>(
    keys: readonly string[], work: (attempt: () => void, reject: (failure: NativeEffectFailure) => BrowserBlocked) => Promise<T>,
  ): Promise<T | BrowserBlocked | { readonly status: "uncertain" }> {
    if (keys.some(key => uncertain.has(key))) return { status: "uncertain" };
    let attempted = false;
    let rejected: BrowserBlocked | undefined;
    try {
      const result = await context.run(() => work(() => {
        // Reject a slow preflight before arming dispatch; never shorten the page receipt
        // timer once dispatched. Leave at least ten more seconds for canonical readback.
        requireExchange(EXCHANGE.dispatch + 10_000);
        attempted = true;
        for (const key of keys) uncertain.add(key);
      }, failure => {
        rejected = { ...webBlocked(failure.rateLimited ? "rate_limit" :
          failure.reason === "identity" ? "identity_mismatch" : "missing_data", `native_${failure.reason}`),
          ...(failure.rateLimited && failure.retryAt !== undefined ? { retryAt: failure.retryAt } : {}) };
        return rejected;
      }), true);
      // Only the exact returned no-dispatch proof may release this call's markers.
      if (result === rejected) for (const key of keys) uncertain.delete(key);
      else if (attempted && result.status === "blocked") {
        for (const key of keys) uncertain.add(key);
        return { status: "uncertain" };
      }
      return result;
    } catch (error) {
      if (!attempted && error instanceof ExchangeDeadline) return webBlocked("browser_error", "native_pre_dispatch_deadline");
      if (attempted) for (const key of keys) uncertain.add(key);
      return attempted ? { status: "uncertain" } : webBlocked("browser_error",
        error instanceof Error ? "native_effect_exception" : "native_effect_non_error");
    }
  }
  async function mutation(input: Omit<NativeMutationInput, "account" | "now" | "timeoutMs">):
    Promise<NativeMutationReceipt | NativeEffectFailure> {
    const result = await exchangeRead(() => context.page.evaluate(executeNativeMutation, { ...input, account,
      ...(exchangeActive() ? { sendBy: Date.now() + 5_000 } : {}), now: context.now(), timeoutMs: 15_000 }), EXCHANGE.dispatch);
    if (result.status === "failed") console.error(JSON.stringify(effectFailureEvent(input.action, result)));
    // The page accepts a rotated like/repost/unfollow ID only when its receipt structure is intact; record the rotation for operators.
    if (result.status === "accepted" && (
      (result.action === "like" || result.action === "repost") && result.operationId !== KNOWN_EFFECT_OPERATION_IDS[result.action] ||
      result.action === "unfollow" && input.unfollowContract && result.operationId !== input.unfollowContract.id
    )) {
      console.error(JSON.stringify({ event: "native_mutation_id_rotated", action: result.action, operationId: result.operationId }));
    }
    if (result.status === "failed" && (input.action === "follow" || input.action === "unfollow") && result.dispatched &&
      (result.providerDiagnostic?.code === 1675030 || result.providerDiagnostic?.errorCode === 1675030)) {
      const observedAt = context.now();
      followRetryAt = Math.max(followRetryAt, observedAt + FOLLOW_HOLD_BASE_MS);
      const persisted = await context.onFollowRateLimit?.(followRetryAt, observedAt);
      if (persisted !== undefined) followRetryAt = Math.max(followRetryAt, persisted);
      console.error(JSON.stringify({ event: "follow_provider_wait", retryAt: followRetryAt }));
    }
    if (result.status === "failed" && result.rateLimited) await context.onRateLimit(result.retryAt);
    return result;
  }
  function follow(input: FollowBackTarget | BrowserCandidate, follower: boolean): Promise<FollowBackResult> {
    const keys = [`follow-name:${input.username}`];
    if (!("permalink" in input)) keys.push(`follow:${input.id}`);
    return reported("follow", note => effect(keys, async (attempt, reject): Promise<FollowBackResult> => {
      let post: NativeApiPost | undefined;
      let target: FollowBackTarget;
      if ("permalink" in input) {
        const fresh = await checked(input);
        if (fresh.status === "blocked") return fresh;
        post = fresh.value;
        target = post.user;
        keys.push(`follow:${target.id}`);
        if (uncertain.has(`follow:${target.id}`)) return { status: "uncertain" };
      } else target = input;
      if (actorPending(target.id, target.username)) return missing("pending_actor");
      markActor(keys, target.id, target.username);
      const before = await profileState(target, follower);
      if (before.status === "blocked") return before;
      if (before.value !== "ready") return before.value === "requested" && !follower
        ? missing("follow_pending") : { status: before.value };
      const path = post === undefined ? `/@${target.username}` : new URL(post.candidate.permalink).pathname;
      // Profile proof prepares follow-back's document; a post-attributed follow must prepare its
      // post again. A bare navigation would discard the reader's fresh viewer preparation.
      if (post !== undefined) {
        const prepared = await checked(post.candidate);
        if (prepared.status === "blocked") return prepared;
        if (!sameWebPost(post, prepared.value)) return missing("candidate_changed");
      }
      attempt();
      note.sent();
      const response = await mutation({ action: "follow", path, targetId: target.id,
        ...(post === undefined ? {} : { mediaId: post.mediaId }) });
      if (response.status === "failed" && response.dispatched === false) return reject(response);
      if (response.status === "failed") note.covered();
      else if (response.status !== "accepted" || response.action !== "follow" || response.id !== target.id)
        note("mutation", "mismatch", "association", "follow_response");
      if (response.status !== "accepted" || response.action !== "follow" || response.id !== target.id) return { status: "uncertain" };
      // Only the profile readback repeats, a few times while replication or hydration lags; the follow was sent once.
      let confirmReads = 1;
      let after = await profileState(target, follower);
      for (const wait of FOLLOW_READBACK_BACKOFF_MS) {
        const lagging = after.status === "blocked" ? after.reason !== "identity_mismatch" && after.reason !== "rate_limit" :
          after.value === "ready";
        if (!lagging) break;
        await exchangeRead(() => delay(wait));
        confirmReads++;
        after = await profileState(target, follower);
      }
      const confirmation: FollowConfirmation = {
        mutationRelation: response.following === true ? "following" : response.requested === true ? "requested" : "none",
        confirmRelation: after.status === "blocked" ? "blocked" : after.value, confirmReads,
        ...(after.status === "blocked" ? { blockedDetail: after.detail } : {}) };
      if (after.status === "blocked") {
        note("readback", "blocked", after.reason, after.detail, confirmation);
        return { status: "uncertain" };
      }
      const status = response.following === true && response.requested === false && after.value === "already" ? "done" :
        response.following === false && response.requested === true && after.value === "requested" ? "requested" : "uncertain";
      if (status === "uncertain") note("readback", "mismatch", "association", "follow_relation", confirmation);
      else for (const key of keys) uncertain.delete(key);
      return { status };
    }));
  }
  function unfollow(target: FollowBackTarget): Promise<UnfollowResult> {
    const contract = NATIVE_UNFOLLOW_CONTRACT;
    if (contract === null) return Promise.resolve(webBlocked("missing_data", "native_unfollow_contract_unproven"));
    const keys = [`unfollow:${target.id}`, `unfollow-name:${target.username}`];
    return effect(keys, async (attempt, reject): Promise<UnfollowResult> => {
      if (!WEB_ID.test(target.id) || !WEB_USERNAME.test(target.username) || target.id === account.webId ||
        target.username === account.username) return webBlocked("invalid_input", "native_unfollow_target");
      if (followRetryAt > context.now())
        return { ...webBlocked("rate_limit", "follow_provider_wait"), retryAt: followRetryAt };
      if (actorPending(target.id, target.username)) return missing("pending_actor");
      markActor(keys, target.id, target.username);
      const before = await reader.profile(target);
      if (before.status === "blocked") return before;
      if (before.value.id !== target.id || before.value.username !== target.username ||
        before.value.relation.following !== true || before.value.relation.followedBy !== false ||
        before.value.relation.outgoingRequest !== false) return missing("unfollow_relation");
      attempt();
      const response = await mutation({ action: "unfollow", path: `/@${target.username}`, targetId: target.id,
        unfollowContract: contract });
      if (response.status === "failed" && response.dispatched === false) return reject(response);
      if (response.status !== "accepted" || response.action !== "unfollow" || response.id !== target.id ||
        response.following !== false || response.requested !== false) return { status: "uncertain" };
      const after = await reader.profile(target);
      if (after.status === "blocked" || after.value.id !== target.id || after.value.username !== target.username ||
        after.value.relation.following !== false || after.value.relation.outgoingRequest !== false) return { status: "uncertain" };
      for (const key of keys) uncertain.delete(key);
      return { status: "done", proof: { ownerId: account.webId, ownerUsername: account.username,
        targetId: target.id, targetUsername: target.username, observedAt: context.now(), relation: after.value.relation } };
    });
  }
  function like(candidate: BrowserCandidate, comment?: IncomingComment): Promise<BrowserActionResult> {
    const key = `like:${candidate.id}`, keys = [key];
    return reported("like", note => effect(keys, async (attempt, reject): Promise<BrowserActionResult> => {
      const fresh = comment === undefined ? await checked(candidate) : await incoming(comment, false);
      if (fresh.status === "blocked") return fresh;
      let before = "child" in fresh.value ? fresh.value.child : fresh.value;
      // incoming() finishes on the separately verified owner parent, not the comment document.
      if (comment !== undefined) {
        const prepared = await reader.post(before.candidate.permalink);
        if (prepared.status === "blocked") return prepared;
        if (!sameWebPost(before, prepared.value) ||
          prepared.value.candidate.evidence.publishedAt !== comment.evidence.repliedAt) return missing("comment_changed");
        before = prepared.value;
      }
      markActor(keys, before.user.id, before.user.username);
      if (before.candidate.evidence.liked) return { status: "already" };
      const path = new URL(before.candidate.permalink).pathname;
      attempt();
      note.sent();
      const response = await mutation({ action: "like", path, mediaId: before.mediaId, providerId: before.providerId });
      if (response.status === "failed" && response.dispatched === false) return reject(response);
      if (response.status === "failed") note.covered();
      else if (response.status !== "accepted" || response.action !== "like" || response.id !== before.providerId)
        note("mutation", "mismatch", "association", "like_response");
      if (response.status !== "accepted" || response.action !== "like" || response.id !== before.providerId) return { status: "uncertain" };
      const after = comment === undefined ? await reader.post(candidate.permalink) : await incoming(comment, false);
      if (after.status === "blocked") {
        note("readback", "blocked", after.reason, after.detail);
        return { status: "uncertain" };
      }
      const observed = "child" in after.value ? after.value.child : after.value;
      if (!sameWebPost(before, observed) || observed.candidate.evidence.liked !== true) {
        note("readback", "mismatch", "association", "like_state");
        return { status: "uncertain" };
      }
      for (const key of keys) uncertain.delete(key);
      return { status: "done" };
    }));
  }
  function repost(candidate: BrowserCandidate): Promise<BrowserActionResult> {
    const key = `repost:${candidate.id}`, keys = [key];
    return reported("repost", note => effect(keys, async (attempt, reject): Promise<BrowserActionResult> => {
      repostPlans.delete(candidate.id);
      const before = await checked(candidate);
      if (before.status === "blocked") return before;
      markActor(keys, before.value.user.id, before.value.user.username);
      const permission = await reader.repostState(before.value);
      if (permission.status === "blocked") return permission;
      if (permission.value === "already") return { status: "already" };
      const path = new URL(candidate.permalink).pathname;
      attempt();
      note.sent();
      const response = await mutation({ action: "repost", path, mediaId: before.value.mediaId, providerId: before.value.providerId });
      if (response.status === "failed" && response.dispatched === false) return reject(response);
      const unproven = response.status !== "accepted" || response.action !== "repost" || response.id !== before.value.providerId ||
        !/^[1-9]\d*(?:_[1-9]\d*)?$/.test(response.wrapperId) || response.wrapperId === response.id;
      if (response.status === "failed") note.covered();
      else if (unproven) note("mutation", "mismatch", "association", "repost_response");
      if (unproven) return { status: "uncertain" };
      const after = await reader.post(candidate.permalink);
      if (after.status === "blocked") {
        note("readback", "blocked", after.reason, after.detail);
        return { status: "uncertain" };
      }
      if (!sameWebPost(before.value, after.value) || after.value.candidate.evidence.reposted !== true) {
        note("readback", "mismatch", "association", "repost_state");
        return { status: "uncertain" };
      }
      for (const key of keys) uncertain.delete(key);
      return { status: "done" };
    }));
  }
  async function replyPermission(parent: NativeApiPost): Promise<BrowserResult<true>> {
    if (parent.candidate.evidence.canReply !== true || parent.candidate.evidence.replied !== false) return missing("reply_permission");
    const inventory = await reader.ownRepliesTo(parent);
    if (inventory.status === "blocked") return inventory;
    if (inventory.value.length > 0) return missing("reply_already_sent");
    return ok(true);
  }
  async function dispatchReply(parent: NativeApiPost, text: string, keys: string[], attempt: () => void,
    reject: (failure: NativeEffectFailure) => BrowserBlocked): Promise<BrowserCommentResult> {
    markActor(keys, parent.user.id, parent.user.username);
    const permission = await replyPermission(parent);
    if (permission.status === "blocked") return permission;
    const path = new URL(parent.candidate.permalink).pathname, since = Math.floor(context.now() / 1000) * 1000;
    attempt();
    const response: NativeReplyReceipt | NativeEffectFailure = await exchangeRead(() => context.page.evaluate(executeNativeReply, {
      account, path, now: context.now(), mediaId: parent.mediaId, text, timeoutMs: 15_000,
      ...(exchangeActive() ? { sendBy: Date.now() + 5_000 } : {}),
    }), EXCHANGE.dispatch).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "native_effect_failure", action: "reply", stage: "mutation",
        status: "exception", ...operationErrorDiagnostic(error) }));
      throw error;
    });
    if (response.status === "failed") {
      console.error(JSON.stringify(effectFailureEvent("reply", response)));
      if (response.rateLimited) await context.onRateLimit(response.retryAt);
      return response.dispatched === false ? reject(response) : { status: "uncertain" };
    }
    const reference = postReference(response.permalink);
    const receiptMismatch = !reference ? "permalink" : reference.username !== account.username ? "owner" :
      reference.mediaId !== response.pk ? "media_id" : reference.code !== response.code ? "shortcode" :
      response.pk === parent.mediaId ? "parent" : undefined;
    if (receiptMismatch) {
      console.error(JSON.stringify({ event: "native_effect_failure", action: "reply", stage: "receipt",
        status: "mismatch", reason: "association", field: receiptMismatch }));
      return { status: "uncertain" };
    }
    const after = await reader.replyReceipt(response.permalink, parent, text, since).catch((error: unknown) => {
      console.error(JSON.stringify({ event: "native_effect_failure", action: "reply", stage: "readback",
        status: "exception", ...operationErrorDiagnostic(error) }));
      throw error;
    });
    if (after.status === "blocked") {
      console.error(JSON.stringify({ event: "native_effect_failure", action: "reply", stage: "readback",
        status: "blocked", reason: after.reason,
        detail: /^native_read_[a-z_]{1,100}$/.test(after.detail) ? after.detail : "unretained" }));
      return { status: "uncertain" };
    }
    const observed = after.value;
    const readbackMismatch = observed.mediaId !== response.pk ? "media_id" : observed.code !== response.code ? "shortcode" :
      observed.candidate.permalink !== response.permalink ? "permalink" : observed.user.id !== account.webId ? "viewer_id" :
      observed.candidate.username !== account.username ? "username" : observed.candidate.text !== text ? "text" :
      observed.candidate.evidence.publishedAt < since ? "created_before" :
      observed.candidate.evidence.publishedAt > context.now() ? "created_future" : !observed.isReply ? "reply_type" : undefined;
    if (readbackMismatch) {
      console.error(JSON.stringify({ event: "native_effect_failure", action: "reply", stage: "readback",
        status: "mismatch", reason: "association", field: readbackMismatch }));
      return { status: "uncertain" };
    }
    for (const key of keys) uncertain.delete(key);
    return { status: "done", permalink: after.value.candidate.permalink };
  }
  return {
    unfollow,
    planFollowBack: target => context.run(() => profileState(target, true)),
    followBack: target => follow(target, true),
    plan: (candidate, intent) => context.run(async () => {
      const post = await checked(candidate);
      if (post.status === "blocked") return post;
      if (actorPending(post.value.user.id, post.value.user.username)) return missing("pending_actor");
      if (intent?.reply === "comment-first") {
        const permission = await replyPermission(post.value);
        if (permission.status === "blocked") return permission;
      }
      const state = await profileState(post.value.user, false);
      return state.status === "blocked" ? state : state.value === "requested" ? missing("follow_pending") :
        ok({ follow: state.value, like: post.value.candidate.evidence.liked ? "already" as const : "ready" as const,
          followOrigin: origins.get(post.value.user.id)! });
    }),
    planRepost: candidate => context.run(async () => {
      const post = await checked(candidate);
      if (post.status === "blocked") return post;
      const planned = repostPlans.get(candidate.id), at = context.now();
      if (planned && at >= planned.at && at - planned.at < REPOST_PLAN_TTL_MS &&
        post.value.candidate.evidence.reposted === (planned.value === "already")) return ok(planned.value);
      const state = await reader.repostState(post.value);
      if (state.status === "ok") repostPlans.set(candidate.id, { at, value: state.value });
      return state;
    }),
    follow: candidate => follow(candidate, false),
    like: candidate => like(candidate),
    likeComment: comment => like({ id: comment.evidence.replyId, username: comment.evidence.commenter,
      text: comment.body, permalink: comment.evidence.replyPermalink }, comment),
    repost,
    reply: (candidate, text) => {
      const keys = [`reply:${candidate.id}`];
      return effect(keys, async (attempt, reject) => {
      if (!text.trim() || text.length > 500) return webBlocked("invalid_input", "native_reply_text");
      const parent = await checked(candidate);
      return parent.status === "blocked" ? parent : dispatchReply(parent.value, text, keys, attempt, reject);
    }); },
    replyToComment: (comment, text) => {
      const keys = [`reply:${comment.evidence.replyId}`];
      return effect(keys, async (attempt, reject) => {
      if (!validAcknowledgementText(text)) return webBlocked("invalid_input", "native_acknowledgement_text");
      const fresh = await incoming(comment, true);
      return fresh.status === "blocked" ? fresh : dispatchReply(fresh.value.child, text, keys, attempt, reject);
    }); },
  };
}
