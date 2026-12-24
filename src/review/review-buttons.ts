// Owner decision buttons: one Telegram Update in, one recorded approve/reject or a typed refusal out. No network.
import { approveReviewCandidate, cardTopicCandidate, rejectReviewCandidate, ReviewError, validateReviewAuthorization } from "./review";
import { sameReviewAccount } from "./review-types";
import type { OwnerMessage, ReviewMessageId, ReviewRuntime } from "./review";
import { reviewRouteFor } from "./review-delivery";
import { isSlackChannelId } from "./slack-format";
import type { NormalDraft } from "../content/normal-posts";
import type { PersonaId } from "../config/personas";
import { parseButtonData, parseUpdate, statusKeyboard } from "./review-callback";
import type { ButtonPress, InlineKeyboard } from "./review-callback";
import type { NormalStore } from "./review-publish";
import { IMMEDIATE_CALLBACK_PREFIX } from "./approved-dispatch";

export type ButtonRefusal = "malformed" | "owner" | "chat" | "topic" | "status_button" | "persona" | "unknown_candidate" | "account" |
  "preview_message" | "content_changed" | "already_decided" | "invalid_selection";
export type ButtonDecision =
  | { readonly status: "approved" | "rejected"; readonly duplicate: boolean; readonly candidateId: string; readonly contentHash: string;
      readonly press: ButtonPress }
  | { readonly status: "refused"; readonly reason: ButtonRefusal; readonly queryId: string | null };
export interface ButtonBinding {
  readonly persona: PersonaId;
  readonly runtime: ReviewRuntime;
  /** Locked by the caller: the candidate is read and the decision saved under the account lock. */
  readonly store: NormalStore;
  readonly now: () => number;
}
export interface ButtonFeedback {
  readonly queryId: string | null;
  readonly toast: string;
  readonly mark: { readonly messageId: ReviewMessageId; readonly markup: InlineKeyboard } | null;
}

/** Forum topic agreement; Telegram omits the General topic's id (1) on its messages. */
const sameTopic = (pressed: number | null, configured: number | undefined): boolean =>
  pressed === (configured ?? null) || (configured === 1 && pressed === null);

export async function recordNormalizedButtonDecision(press: ButtonPress, binding: ButtonBinding): Promise<ButtonDecision> {
  const { runtime } = binding;
  const refuse = (reason: ButtonRefusal): ButtonDecision => ({ status: "refused", reason, queryId: press.queryId });
  if (!runtime.ownerUserIds.includes(press.fromId)) return refuse("owner");
  const slack = isSlackChannelId(runtime.chatId);
  if (slack) {
    if (press.threadId !== null) return refuse("topic");
    if (press.chatId !== runtime.chatId && press.chatId !== runtime.cardChatId) return refuse("chat");
  } else {
    if (press.chatId !== runtime.chatId) return refuse("chat");
    if (!sameTopic(press.threadId, runtime.threadId) && press.threadId !== runtime.cardThreadId) return refuse("topic");
  }
  const data = parseButtonData(press.data);
  if (data === null) return refuse("malformed");
  if (data.action === "status") return refuse("status_button");
  if (!data.candidateId.startsWith(`review-${binding.persona}-`)) return refuse("persona");
  const draft = (await binding.store.read()).drafts.find(item => item.id === data.candidateId), review = draft?.ownerReview;
  if (draft === undefined || review === undefined) return refuse("unknown_candidate");
  const targetRoute = reviewRouteFor(runtime, cardTopicCandidate(draft));
  if (targetRoute === null) return refuse(slack ? "chat" : "topic");
  if (slack) {
    if (press.chatId !== targetRoute.chatId || press.threadId !== null) return refuse("chat");
  } else if (!sameTopic(press.threadId, targetRoute.threadId)) {
    return refuse("topic");
  }
  if (!sameReviewAccount(review.account, runtime.account)) return refuse("account");
  if (review.delivery?.state !== "sent" || review.delivery.messageId !== press.messageId) return refuse("preview_message");
  if (!review.contentHash.startsWith(data.hashPrefix)) return refuse("content_changed");
  const approve = data.action === "approve";
  const decided = { status: approve ? "approved" : "rejected", candidateId: draft.id, contentHash: review.contentHash, press } as const;
  if (approve ? review.approval !== undefined : review.rejection !== undefined) return { ...decided, duplicate: true };
  if (approve ? review.rejection !== undefined : review.approval !== undefined) return refuse("already_decided");
  const ownerMessage: OwnerMessage = {
    source: slack ? "slack-owner" : "telegram-owner",
    reference: `${approve ? IMMEDIATE_CALLBACK_PREFIX : "callback-"}${press.queryId}`,
    text: press.data,
    at: new Date(binding.now()).toISOString(),
    userId: press.fromId,
    chatId: targetRoute.chatId,
    ...(targetRoute.threadId === undefined ? {} : { threadId: targetRoute.threadId }),
    callback: { queryId: press.queryId, previewMessageId: press.messageId },
  };
  let next: NormalDraft;
  try { next = (approve ? approveReviewCandidate : rejectReviewCandidate)(draft, { contentHash: review.contentHash, ownerMessage }); }
  catch (error) { if (error instanceof ReviewError) return refuse("invalid_selection"); throw error; }
  if (approve && validateReviewAuthorization(next, runtime).status !== "approved") return refuse("invalid_selection");
  await binding.store.save(next, draft);
  return { ...decided, duplicate: false };
}

/**
 * Accepts only a configured owner pressing a button on the candidate's recorded preview message in the review chat and topic,
 * carrying the candidate's unchanged content hash. A repeated press is idempotent and a recorded decision never flips.
 */
export async function recordButtonDecision(update: unknown, binding: ButtonBinding): Promise<ButtonDecision> {
  const parsed = parseUpdate(update);
  if (parsed === null) return { status: "refused", reason: "malformed", queryId: null };
  if (parsed.kind === "other") return { status: "refused", reason: "malformed", queryId: parsed.queryId };
  return recordNormalizedButtonDecision(parsed.press, binding);
}

const REFUSAL_TOAST = {
  malformed: "처리할 수 없는 버튼이에요.", owner: "승인 권한이 없어요.", chat: "이 방의 버튼이 아니에요.", topic: "이 주제의 버튼이 아니에요.",
  status_button: "이미 처리된 글이에요.", persona: "다른 계정의 후보예요.", unknown_candidate: "후보를 찾지 못했어요.", account: "다른 계정의 후보예요.",
  preview_message: "이 미리보기의 버튼이 아니에요.", content_changed: "내용이 바뀐 후보예요.", already_decided: "이미 다른 결정이 기록됐어요.",
  invalid_selection: "결정을 기록하지 못했어요.",
} as const satisfies Record<ButtonRefusal, string>;

/** What the owner sees after the decision is durable: a toast, and for a recorded decision its inert label instead of the buttons. */
export function buttonFeedback(decision: ButtonDecision): ButtonFeedback {
  switch (decision.status) {
    case "approved": case "rejected": {
      const markup = statusKeyboard(decision.status, decision.candidateId, decision.contentHash);
      const toast = decision.status === "approved"
        ? (decision.duplicate ? "이미 승인된 글이에요." : "승인했어요. 바로 게시 대기열에 넣었어요.")
        : (decision.duplicate ? "이미 거절된 글이에요." : "거절했어요. 올리지 않아요.");
      // The publisher owns the approved button's final label. A late queued-label edit from the bot could otherwise
      // overwrite an already published/blocked result while its toast request was in flight.
      return { queryId: decision.press.queryId, toast,
        mark: decision.status === "approved" || decision.duplicate || markup === null ? null : { messageId: decision.press.messageId, markup } };
    }
    case "refused": return { queryId: decision.queryId, toast: REFUSAL_TOAST[decision.reason], mark: null };
    default: { const unexpected: never = decision; return unexpected; }
  }
}
