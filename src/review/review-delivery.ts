import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import type { NormalDraft } from "../content/normal-posts";
import type { OwnerReview, ReviewDelivery, ReviewRoute, ReviewRuntime } from "./review-types";
import { isReviewMessageIdForChat, isSlackChannelId } from "./slack-format";

export const instant = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)) &&
  Math.abs(Date.parse(value)) <= 8.64e15 - 9 * 3_600_000;
export const thread = (value: unknown): boolean => value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
export const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
export const sameRoute = (a: ReviewRoute, b: ReviewRoute): boolean => a.chatId === b.chatId && (a.threadId ?? null) === (b.threadId ?? null);

export function reviewRouteFor(runtime: ReviewRuntime, card: boolean): ReviewRoute | null {
  if (!card) return { chatId: runtime.chatId, ...(runtime.threadId === undefined ? {} : { threadId: runtime.threadId }) };
  if (isSlackChannelId(runtime.chatId)) {
    return runtime.cardChatId === undefined ? null : { chatId: runtime.cardChatId };
  }
  return runtime.cardThreadId === undefined ? null : { chatId: runtime.chatId, threadId: runtime.cardThreadId };
}

export function isDelivery(v: unknown): v is ReviewDelivery {
  return object(v) && typeof v.attemptId === "string" && /^[\w-]+$/.test(v.attemptId) &&
    typeof v.contentHash === "string" && /^[0-9a-f]{64}$/.test(v.contentHash) &&
    typeof v.chatId === "string" && v.chatId !== "" &&
    (isSlackChannelId(v.chatId) ? v.threadId === undefined : thread(v.threadId)) &&
    instant(v.startedAt) && (v.state === "sending" || v.state === "sent" || v.state === "uncertain" || v.state === "rejected") &&
    (v.state === "sending" ? v.settledAt === undefined : instant(v.settledAt)) &&
    (v.state === "sent" ? isReviewMessageIdForChat(v.chatId, v.messageId) : v.messageId === undefined);
}
export function isSentDelivery(v: unknown): v is ReviewDelivery {
  return isDelivery(v) && v.state === "sent" && typeof v.settledAt === "string" && Date.parse(v.settledAt) >= Date.parse(v.startedAt);
}
export function deliveryHistoryValid(review: OwnerReview, hash: string): boolean {
  const history = review.deliveryHistory, delivery = review.delivery;
  if (history === undefined) return true;
  if (!isSentDelivery(delivery)) return false;
  const receipts = [...history, delivery];
  return new Set(receipts.map(receipt => receipt.attemptId)).size === receipts.length &&
    history.every((receipt, index) => receipt.contentHash === hash && !sameRoute(receipt, receipts[index + 1] ?? delivery));
}
export function deliveryAdvances(before: ReviewDelivery | undefined, after: ReviewDelivery | undefined): boolean {
  if (before === undefined) return after === undefined || after.state === "sending";
  if (after === undefined) return false;
  const fixed = (d: ReviewDelivery): readonly unknown[] => [d.attemptId, d.contentHash, d.chatId, d.threadId ?? null, d.startedAt];
  return same(fixed(before), fixed(after)) && (same(before, after) ||
    (before.state === "sending" && after.state !== "sending") || (before.state === "uncertain" && after.state === "sent"));
}

/** The caller first validates the complete draft; this transition changes only its positively sent delivery. */
export function adoptedReview(draft: NormalDraft, delivery: ReviewDelivery | undefined): OwnerReview | null {
  const review = draft.ownerReview, current = review?.delivery;
  if (review === undefined || draft.status !== "draft" || review.approval !== undefined || review.rejection !== undefined ||
    (["publishChannel", "mainAttemptedAt", "ownerApprovalHash", "mainId", "mainPermalink", "mainPublishedAt", "replyId", "publishedAt", "photoDispatch", "photoReceipt"] as const)
      .some(key => draft[key] !== undefined) ||
    !isSentDelivery(current) || !isSentDelivery(delivery) || delivery.contentHash !== review.contentHash) return null;
  const history = review.deliveryHistory;
  if (history !== undefined && isDeepStrictEqual(current, delivery)) return review;
  if (sameRoute(current, delivery) || [current, ...(history ?? [])].some(receipt => receipt.attemptId === delivery.attemptId)) return null;
  return { ...review, delivery: { ...delivery }, deliveryHistory: [...(history ?? []), { ...current }] };
}
