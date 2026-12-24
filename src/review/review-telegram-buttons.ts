// Telegram calls behind owner decision buttons: bot identity, one update batch, answering a press and replacing its buttons.
import { isRecord as object } from "../config/record";
import type { InlineKeyboard } from "./review-callback";
import { defaultReviewTelegramTransport, reviewTelegramCall } from "./review-telegram";
import type { ReviewTelegramConfig, ReviewTelegramFailure, ReviewTelegramTransport } from "./review-telegram";
import type { VerifiedPersonaBot } from "./persona-input";

export type ButtonCallResult = { readonly kind: "done" } | ReviewTelegramFailure;
export type UpdatesResult = { readonly kind: "updates"; readonly updates: readonly unknown[] } | ReviewTelegramFailure;
const malformed: ReviewTelegramFailure = { kind: "uncertain", reason: "malformed_response", phase: "send" };

/** getMe: the token must belong to the configured bot before any of its updates are read. */
export async function verifyReviewBot(
  config: ReviewTelegramConfig, transport: ReviewTelegramTransport = defaultReviewTelegramTransport,
): Promise<({ readonly kind: "done"; readonly bot: VerifiedPersonaBot;
  readonly can_read_all_group_messages: boolean | null; readonly warning: "privacy_mode_enabled" | null }) | ReviewTelegramFailure> {
  const me = await reviewTelegramCall(config, "getMe", () => ({}), transport);
  if (me.kind !== "ok") return me;
  const username = object(me.result) && me.result["is_bot"] === true ? me.result["username"] : undefined;
  const id = object(me.result) ? me.result["id"] : undefined;
  const readsAll = object(me.result) ? me.result["can_read_all_group_messages"] : undefined;
  if (typeof username !== "string" || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return malformed;
  return username.toLowerCase() === config.expectedBotUsername.replace(/^@/, "").toLowerCase()
    ? { kind: "done", bot: { id: String(id), username: username.toLowerCase() },
      can_read_all_group_messages: typeof readsAll === "boolean" ? readsAll : null,
      warning: readsAll === false ? "privacy_mode_enabled" : null } : { kind: "rejected", reason: "bot", phase: "verify" };
}

/** One batch of callbacks and explicit-message input updates from `offset`, long-polled for up to `waitSeconds` (zero returns at once). Only for a bot the
 * config marks as a dedicated review bot; the request deadline is stretched past the wait. */
export async function getUpdates(
  config: ReviewTelegramConfig, offset: number, transport: ReviewTelegramTransport = defaultReviewTelegramTransport, waitSeconds = 0,
): Promise<UpdatesResult> {
  const held = { ...transport, timeoutMs: Math.max(transport.timeoutMs, (waitSeconds + 10) * 1000) };
  const got = await reviewTelegramCall(config, "getUpdates",
    () => ({ offset, limit: 20, timeout: waitSeconds, allowed_updates: ["callback_query", "message", "edited_message"] }), held);
  if (got.kind !== "ok") return got;
  return Array.isArray(got.result) ? { kind: "updates", updates: got.result } : malformed;
}

/** The small toast on the owner's client; Telegram refuses answers to presses older than about 15 seconds. */
export async function answerCallbackQuery(
  config: ReviewTelegramConfig, answer: { readonly queryId: string; readonly text: string },
  transport: ReviewTelegramTransport = defaultReviewTelegramTransport,
): Promise<ButtonCallResult> {
  const got = await reviewTelegramCall(config, "answerCallbackQuery",
    () => ({ callback_query_id: answer.queryId, text: answer.text.slice(0, 200) }), transport);
  return got.kind !== "ok" ? got : got.result === true ? { kind: "done" } : malformed;
}

/** Replaces a preview's buttons in the configured chat, e.g. with the recorded decision's inert label. */
export async function editMessageReplyMarkup(
  config: ReviewTelegramConfig, edit: { readonly messageId: number; readonly markup: InlineKeyboard },
  transport: ReviewTelegramTransport = defaultReviewTelegramTransport,
): Promise<ButtonCallResult> {
  const got = await reviewTelegramCall(config, "editMessageReplyMarkup",
    chat => ({ chat_id: chat, message_id: edit.messageId, reply_markup: edit.markup }), transport);
  return got.kind !== "ok" ? got : got.result === true || object(got.result) ? { kind: "done" } : malformed;
}
