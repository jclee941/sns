import type { BrowserBlocked, BrowserCommentResult, IncomingComment, ThreadsBrowser } from "./browser";
import { evaluateAcknowledgement, evaluateCommentLike, ReciprocityStateError, sameComment } from "./reciprocity-journal";
import type { AcknowledgementPlan, CommentLike, ReciprocityAcknowledgement, ReciprocityStore, UnresolvedReciprocityRecord } from "./reciprocity-journal";
import { isPositiveParticipation, validateCommenterProof } from "./reciprocity-source";
import { incomingReplyHistory, replyTextsForDeduplication, validAcknowledgementText } from "./reciprocity-comment";
import { assertNativeAvailable, nativeConflict } from "./native-history";
import { isDuplicateReply } from "../content/writer";
import type { IncomingCommentPorts } from "./incoming-comment-types";

export type AcknowledgementResult =
  | Extract<AcknowledgementPlan, { readonly status: "unresolved" | "clock_rollback" }>
  | { readonly status: "reply_not_requested" | "reply_busy" | "reply_already_handled" | "reply_duplicate_text" }
  | { readonly status: "reply_planned" | "reply_duplicate"; readonly acknowledgement: ReciprocityAcknowledgement }
  | { readonly status: "reply_duplicate"; readonly history: "native" }
  | { readonly status: "reply_recorded"; readonly acknowledgement: ReciprocityAcknowledgement;
      readonly outcome?: BrowserBlocked | { readonly status: "uncertain" } };

export type CommentLikeResult =
  | { readonly status: "comment_like_unsupported" | "comment_like_busy" }
  | { readonly status: "comment_like_planned" | "comment_like_duplicate"; readonly like: CommentLike }
  | { readonly status: "comment_like_duplicate"; readonly history: "native" }
  | { readonly status: "comment_like_recorded"; readonly like: CommentLike; readonly outcome?: BrowserBlocked | { readonly status: "uncertain" } }
  | { readonly status: "unresolved"; readonly entry: UnresolvedReciprocityRecord }
  | { readonly status: "clock_rollback"; readonly retryAt: number };

/** Like the observed comment itself, independently from replies and author-post likes. */
export async function likeIncomingComment(
  comment: IncomingComment, options: { readonly owner: string; readonly execute: boolean },
  ports: { readonly browser: Pick<ThreadsBrowser, "likeComment">; readonly store: ReciprocityStore; readonly now: () => number },
): Promise<CommentLikeResult> {
  const proof = { ...comment.evidence, observedAt: ports.now() };
  if (validateCommenterProof(proof, { owner: options.owner, now: ports.now(), maxAge: null }).status !== "eligible")
    throw new ReciprocityStateError("invalid_input");
  if (ports.browser.likeComment === undefined) return { status: "comment_like_unsupported" };
  const held = options.execute ? await ports.store.lock() : false;
  if (options.execute && !held) return { status: "comment_like_busy" };
  try {
    const journal = await ports.store.read();
    assertNativeAvailable(journal, ports.now(), "web");
    if (nativeConflict(journal, { kind: "comment_like", postId: proof.replyId, path: new URL(proof.replyPermalink).pathname }))
      return { status: "comment_like_duplicate", history: "native" };
    const plan = evaluateCommentLike(journal, { accountId: journal.accountId, proof, now: ports.now() });
    if (plan.status === "duplicate") return { status: "comment_like_duplicate", like: plan.like };
    if (plan.status !== "planned") return plan;
    if (!options.execute) return { status: "comment_like_planned", like: plan.like };
    await ports.store.save(plan.journal);
    const result = await ports.browser.likeComment(comment);
    const completedAt = Math.max(plan.journal.updatedAt, ports.now());
    const like: CommentLike = result.status === "done" || result.status === "already"
      ? { ...plan.like, status: "succeeded", completedAt, result: result.status }
      : result.status === "blocked"
        ? { ...plan.like, status: "rejected", completedAt }
        : { ...plan.like, status: "uncertain" };
    await ports.store.save({ ...plan.journal, updatedAt: completedAt,
      commentLikes: [...(plan.journal.commentLikes ?? []).slice(0, -1), like] });
    return { status: "comment_like_recorded", like,
      ...(result.status === "blocked" ? { outcome: result } :
        result.status === "uncertain" ? { outcome: { status: "uncertain" as const } } : {}) };
  } finally {
    if (held) await ports.store.unlock();
  }
}

/** One dispatch through the transport chosen before the reservation; its outcome is never retried on another transport. */
export type ReplyDispatch = (comment: IncomingComment, text: string) => Promise<BrowserCommentResult>;

/** Participation-only replies for the scheduled exchange. A known refusal stays terminal here: fresh attempts belong to the
 * incoming-comment batch, which first proves the comment is still open for a reply. */
export async function acknowledgeParticipation(
  comment: IncomingComment, options: { readonly owner: string; readonly execute: boolean },
  ports: { readonly browser: Pick<ThreadsBrowser, "replyToComment">; readonly store: ReciprocityStore; readonly now: () => number;
    readonly writeReply?: IncomingCommentPorts["writeReply"] },
): Promise<AcknowledgementResult> {
  if (comment.replyLevel !== 1 || !isPositiveParticipation(comment.body)) return { status: "reply_not_requested" };
  const journal = await ports.store.read();
  const refused = journal.acknowledgements?.some(reply => reply.status === "rejected" &&
    sameComment(reply.proof, comment.evidence));
  if (refused) return { status: "reply_already_handled" };
  // Only the account-bound caller supplies generation authority; absence never dispatches a fixed acknowledgement.
  if (ports.writeReply === undefined || comment.parentText === undefined) return { status: "reply_not_requested" };
  const written = await ports.writeReply(comment.body, { originalPostText: comment.parentText,
    originalPostPermalink: comment.evidence.parentPermalink, originalPostUsername: options.owner,
    previousReplies: incomingReplyHistory(journal, comment.evidence) });
  if (written.source === "no_reply") return { status: "reply_not_requested" };
  return replyToIncomingComment(comment, written.text, options,
    { reply: (incoming, reply) => ports.browser.replyToComment(incoming, reply), store: ports.store, now: ports.now });
}

/** A reply is a distinct effect. It never rewrites a completed follow/like/repost bundle and has no comment-age gate. */
export async function replyToIncomingComment(
  comment: IncomingComment, text: string, options: { readonly owner: string; readonly execute: boolean; readonly provider?: "web" | "graph" },
  ports: { readonly reply: ReplyDispatch; readonly store: ReciprocityStore; readonly now: () => number },
): Promise<AcknowledgementResult> {
  const proof = { ...comment.evidence, observedAt: ports.now() };
  if (!validAcknowledgementText(text) ||
    validateCommenterProof(proof, { owner: options.owner, now: ports.now(), maxAge: null }).status !== "eligible") {
    throw new ReciprocityStateError("invalid_input");
  }
  const held = options.execute ? await ports.store.lock() : false;
  if (options.execute && !held) return { status: "reply_busy" };
  try {
    const journal = await ports.store.read();
    assertNativeAvailable(journal, ports.now(), options.provider ?? "web");
    if (nativeConflict(journal, { kind: "reply", postId: proof.replyId, path: new URL(proof.replyPermalink).pathname }))
      return { status: "reply_duplicate", history: "native" };
    const plan = evaluateAcknowledgement(journal, {
      accountId: journal.accountId, proof, incomingText: comment.body, text, now: ports.now(),
    });
    switch (plan.status) {
      case "duplicate": return { status: "reply_duplicate", acknowledgement: plan.acknowledgement };
      case "unresolved": case "clock_rollback": return plan;
      case "planned": break;
      default: { const impossible: never = plan; return impossible; }
    }
    const previous = replyTextsForDeduplication(journal);
    if (isDuplicateReply(text, previous)) return { status: "reply_duplicate_text" };
    if (!options.execute) return { status: "reply_planned", acknowledgement: plan.acknowledgement };
    await ports.store.save(plan.journal);
    const result = await ports.reply(comment, text);
    const completedAt = Math.max(plan.journal.updatedAt, ports.now());
    const ownReceipt = (result.status === "done" || result.status === "already") &&
      new RegExp(`^https://www\\.threads\\.com/@${options.owner.replaceAll(".", "\\.")}/post/[\\w-]+$`).test(result.permalink);
    const acknowledgement: ReciprocityAcknowledgement = ownReceipt && (result.status === "done" || result.status === "already")
      ? { ...plan.acknowledgement, status: "succeeded", completedAt,
          comment: { status: result.status, text, permalink: result.permalink } }
      : result.status === "blocked"
        ? { ...plan.acknowledgement, status: "rejected", completedAt, comment: { status: "pending", text } }
        : { ...plan.acknowledgement, status: "uncertain", comment: { status: "uncertain", text } };
    await ports.store.save({
      ...plan.journal, updatedAt: completedAt,
      acknowledgements: [...(plan.journal.acknowledgements ?? []).slice(0, -1), acknowledgement],
    });
    return { status: "reply_recorded", acknowledgement,
      ...(acknowledgement.status === "uncertain" ? { outcome: { status: "uncertain" as const } } :
        result.status === "blocked" ? { outcome: result } : {}) };
  } finally {
    if (held) await ports.store.unlock();
  }
}
