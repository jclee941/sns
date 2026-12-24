import { createHash } from "node:crypto";
import { isRecord } from "../../config/record";
import type { SlackFormattedPayload } from "./slack-format";
import {
  defaultNotifyTransport,
  failedNotify,
  NotifyError,
  rejectNotify,
  uncertainNotify,
  type InlineKeyboard,
  type NotifyFailure,
  type NotifyPhase,
  type NotifyTelegramConfig,
  type NotifyTelegramSendResult,
  type NotifyTransport,
} from "./types";

type Json = Readonly<Record<string, unknown>>;
export type TelegramSession = { readonly config: NotifyTelegramConfig; readonly transport: NotifyTransport };
export type TelegramButtonMethod = "getMe" | "getUpdates" | "answerCallbackQuery" | "editMessageReplyMarkup";
export type TelegramCallResult = { readonly kind: "ok"; readonly result: unknown } | NotifyFailure;

const API = "https://api.telegram.org/bot";
export const MAX_TELEGRAM_CAPTION = 1024;
export const MAX_TELEGRAM_TEXT = 4096;
export const MAX_TELEGRAM_PHOTO = 10 * 1024 * 1024;
const TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{20,}$/;
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;
const CHAT_ID = /^-?[1-9]\d{0,15}$/;
export const NOTIFY_PREVIEW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const NOTIFY_HASH = /^[A-Za-z0-9:_-]{16,128}$/;

const isPositiveInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function checkTelegramConfig(config: NotifyTelegramConfig): number {
  const chat = Number(config.chatId);
  const threadOk = config.threadId === null || isPositiveInt(config.threadId);
  const valid = TOKEN.test(config.token) && USERNAME.test(config.expectedBotUsername.replace(/^@/, ""))
    && CHAT_ID.test(config.chatId) && Number.isSafeInteger(chat) && threadOk;
  return valid ? chat : rejectNotify("config");
}

export async function callTelegramApi(session: TelegramSession, method: string, payload: Json | FormData): Promise<unknown> {
  const body = payload instanceof FormData ? { body: payload } : { body: JSON.stringify(payload), headers: { "content-type": "application/json" } };
  let status = 0;
  let text = "";
  try {
    const response = await session.transport.fetch(`${API}${session.config.token}/${method}`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(session.transport.timeoutMs), ...body,
    });
    status = response.status;
    text = await response.text();
  } catch { // no-excuse-ok: catch (transport errors can embed the token-bearing URL)
    return uncertainNotify("transport");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch { // no-excuse-ok: catch (an unparsable body is classified by HTTP status below)
    parsed = undefined;
  }
  const envelope: Json = isRecord(parsed) ? parsed : {};
  if (status === 429) {
    const parameters = envelope["parameters"];
    const retryAfter = isRecord(parameters) ? parameters["retry_after"] : undefined;
    if (!isPositiveInt(retryAfter)) return rejectNotify("provider");
    throw new NotifyError({ kind: "wait", retryAfterSeconds: retryAfter });
  }
  if (status === 401) return rejectNotify("auth");
  if (status >= 400 && status < 500) return rejectNotify("provider");
  if (status >= 500) return uncertainNotify("server");
  if (status !== 200 || envelope["ok"] !== true) return uncertainNotify("malformed_response");
  return envelope["result"];
}

/** getMe + getChat: bot identity, exact chat, non-public type and forum topic agreement. Sends no content. */
export async function verifyTelegramTarget(session: TelegramSession, chat: number): Promise<void> {
  const me = await callTelegramApi(session, "getMe", {});
  if (!isRecord(me) || me["is_bot"] !== true || typeof me["username"] !== "string") return uncertainNotify("malformed_response");
  if (me["username"].toLowerCase() !== session.config.expectedBotUsername.replace(/^@/, "").toLowerCase()) return rejectNotify("bot");
  const info = await callTelegramApi(session, "getChat", { chat_id: chat });
  if (!isRecord(info) || typeof info["type"] !== "string" || !Number.isSafeInteger(info["id"])) return uncertainNotify("malformed_response");
  if (info["id"] !== chat) return rejectNotify("chat");
  if (info["type"] !== "private") {
    if (info["type"] !== "group" && info["type"] !== "supergroup" && info["type"] !== "channel") return rejectNotify("chat");
    const aliases = info["active_usernames"];
    const hasAliases = aliases !== undefined && !(Array.isArray(aliases) && aliases.length === 0);
    if (info["username"] !== undefined || hasAliases) return rejectNotify("privacy");
  }
  if ((info["is_forum"] === true) !== (session.config.threadId !== null)) return rejectNotify("topic");
}

export function checkTelegramReceipt(result: unknown, session: TelegramSession, chat: number): number {
  const messageId = isRecord(result) ? result["message_id"] : undefined;
  const receiptChat = isRecord(result) ? result["chat"] : undefined;
  if (!isRecord(result) || !isPositiveInt(messageId) || !isRecord(receiptChat) || !Number.isSafeInteger(receiptChat["id"])) {
    return uncertainNotify("malformed_response");
  }
  const expected = session.config.threadId, actual = result["message_thread_id"];
  const threadMatches = actual === (expected ?? undefined) || (expected === 1 && actual === undefined); // General topic omits its id
  return receiptChat["id"] === chat && threadMatches ? messageId : uncertainNotify("receipt_mismatch");
}

export async function telegramBotCall(
  config: NotifyTelegramConfig,
  method: TelegramButtonMethod,
  payload: (chat: number) => Json,
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<TelegramCallResult> {
  try {
    return { kind: "ok", result: await callTelegramApi({ config, transport }, method, payload(checkTelegramConfig(config))) };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, method === "getMe" ? "verify" : "send");
  }
}

export async function sendTelegramText(
  config: NotifyTelegramConfig,
  message: { readonly id: string; readonly text: string; readonly html?: boolean; readonly markup?: InlineKeyboard; readonly slackPayload?: SlackFormattedPayload },
  transport: NotifyTransport = defaultNotifyTransport,
): Promise<NotifyTelegramSendResult> {
  let phase: NotifyPhase = "verify";
  try {
    const session: TelegramSession = { config, transport };
    const chat = checkTelegramConfig(config);
    if (!NOTIFY_PREVIEW_ID.test(message.id) || message.text.trim() === "" || message.text.length > MAX_TELEGRAM_TEXT) return rejectNotify("preview");
    await verifyTelegramTarget(session, chat);
    phase = "send";
    // General (1) stays an explicitly verified forum destination; its wire request omits the thread field.
    const thread = config.threadId === null || config.threadId === 1 ? {} : { message_thread_id: config.threadId };
    const result = await callTelegramApi(session, "sendMessage", {
      chat_id: chat, ...thread, text: message.text, ...(message.html === true ? { parse_mode: "HTML" } : {}),
      link_preview_options: { is_disabled: true }, ...(message.markup === undefined ? {} : { reply_markup: message.markup }),
    });
    const messageId = checkTelegramReceipt(result, session, chat);
    return {
      kind: "sent", method: "sendMessage", messageId, chatId: config.chatId, threadId: config.threadId,
      previewId: message.id, contentHash: createHash("sha256").update(message.text).digest("hex"),
    };
  } catch (error) { // no-excuse-ok: catch
    return failedNotify(error, phase);
  }
}
