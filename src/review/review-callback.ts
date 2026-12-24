import { isRecord as record } from "../config/record";
import type { ReviewMessageId } from "./review-types";
// Inline-button callback format for private review previews, and the boundary parse of one Telegram Update. Pure: no IO.

export type ButtonAction = "approve" | "reject" | "status";
/** What the button itself claims; nothing here is trusted until the decision checks owner, room, message and hash. */
export interface ButtonData { readonly action: ButtonAction; readonly candidateId: string; readonly hashPrefix: string }
/** One callback press exactly as Telegram reported it. */
export interface ButtonPress {
  readonly queryId: string;
  readonly fromId: string;
  readonly chatId: string;
  readonly threadId: number | null;
  readonly messageId: ReviewMessageId;
  readonly data: string;
}
export type ParsedUpdate =
  | { readonly kind: "press"; readonly updateId: number; readonly press: ButtonPress }
  | { readonly kind: "other"; readonly updateId: number; readonly queryId: string | null };
export interface InlineKeyboard {
  readonly inline_keyboard: readonly (readonly { readonly text: string; readonly callback_data: string }[])[];
}
export const CARD_REQUEST_DATA = "card:create";
export const cardRequestButton = { text: "새 카드뉴스 만들기", callback_data: CARD_REQUEST_DATA } as const;

export const HASH_PREFIX_LENGTH = 16;
const LETTER = { approve: "a", reject: "r", status: "s" } as const satisfies Record<ButtonAction, string>;
const DATA = /^([ars]):(review-(?:eunji|jieun)-\d{4}-\d{2}-\d{2}-[0-9a-f]{12}):([0-9a-f]{16})$/;
const QUERY_ID = /^[\w-]{1,128}$/;
const int = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

/** `<a|r|s>:<review candidate id>:<first 16 hex of its content hash>`, 55 bytes; null for anything else. */
export function callbackData(action: ButtonAction, candidateId: string, contentHash: string): string | null {
  const data = `${LETTER[action]}:${candidateId}:${contentHash.slice(0, HASH_PREFIX_LENGTH)}`;
  return DATA.test(data) && new TextEncoder().encode(data).length <= 64 ? data : null;
}
export function parseButtonData(data: string): ButtonData | null {
  const match = DATA.exec(data);
  const [, letter, candidateId, hashPrefix] = match ?? [];
  const action = letter === "a" ? "approve" : letter === "r" ? "reject" : letter === "s" ? "status" : null;
  return action === null || candidateId === undefined || hashPrefix === undefined ? null : { action, candidateId, hashPrefix };
}

/** Approve and reject buttons for one preview; null when the id or hash is not a review candidate's. */
export function decisionKeyboard(candidateId: string, contentHash: string, card = false): InlineKeyboard | null {
  const approve = callbackData("approve", candidateId, contentHash), reject = callbackData("reject", candidateId, contentHash);
  return approve === null || reject === null ? null
    : { inline_keyboard: [[{ text: "승인", callback_data: approve }, { text: "거절", callback_data: reject }],
      ...(card ? [[cardRequestButton]] : [])] };
}
/** The single inert label that replaces the buttons once a decision is recorded. */
export function statusKeyboard(decision: "approved" | "rejected", candidateId: string, contentHash: string): InlineKeyboard | null {
  const data = callbackData("status", candidateId, contentHash);
  return data === null ? null : { inline_keyboard: [[{ text: decision === "approved" ? "승인됨 · 게시 대기" : "거절됨", callback_data: data }]] };
}

/** Null when the value is not an Update at all; `other` keeps the update id (offset) and any query id (to answer it). */
export function parseUpdate(value: unknown): ParsedUpdate | null {
  if (!record(value) || !int(value["update_id"]) || value["update_id"] < 0) return null;
  const updateId = value["update_id"], query = value["callback_query"];
  if (!record(query)) return { kind: "other", updateId, queryId: null };
  const queryId = typeof query["id"] === "string" && QUERY_ID.test(query["id"]) ? query["id"] : null;
  const from = query["from"], message = query["message"], data = query["data"];
  const chat = record(message) ? message["chat"] : undefined, thread = record(message) ? message["message_thread_id"] : undefined;
  const threadId = int(thread) && thread > 0 ? thread : null, messageId = record(message) ? message["message_id"] : undefined;
  if (queryId === null || !record(from) || !int(from["id"]) || !int(messageId) || messageId <= 0 || !record(chat) || !int(chat["id"]) ||
    typeof data !== "string" || (thread !== undefined && threadId === null)) return { kind: "other", updateId, queryId };
  return { kind: "press", updateId, press: { queryId, fromId: String(from["id"]), chatId: String(chat["id"]), threadId, messageId, data } };
}
