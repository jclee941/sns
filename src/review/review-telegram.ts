// Review candidate preview adapter over src/integrations/notify/ (Telegram & Slack).
import { callbackData, cardRequestButton, decisionKeyboard } from "./review-callback";
import { isRecord } from "../config/record";
import { sendSlackPreview, type ReviewSlackConfig } from "./slack";
import { WEBTOON_PANEL_COUNT } from "../content/webtoon-policy";
import { dealSlideCountValid } from "../content/deal-source";
import { defaultReviewTelegramTransport, previewText, readImage, reject } from "./review-preview";
import type { ReviewPreview, ReviewTelegramTransport } from "./review-preview";
import {
  callTelegramApi,
  checkTelegramConfig,
  checkTelegramReceipt,
  failedNotify,
  hasCardDestination,
  isSlackConfig,
  MAX_TELEGRAM_CAPTION,
  MAX_TELEGRAM_PHOTO,
  MAX_TELEGRAM_TEXT,
  NOTIFY_HASH,
  NOTIFY_PREVIEW_ID,
  sendPrivateText,
  telegramBotCall,
  uncertainNotify,
  verifyPrivateTarget,
  verifyTelegramTarget,
  type NotifyFailure,
  type NotifyPhase,
  type NotifySendResult,
  type NotifySlackSendResult,
  type NotifySlackSent,
  type NotifyTargetConfig,
  type NotifyTargetSent,
  type NotifyTargetVerification,
  type NotifyTelegramConfig,
  type NotifyTelegramSendResult,
  type NotifyTelegramSent,
  type TelegramButtonMethod,
  type TelegramCallResult,
  type TelegramSession,
} from "../integrations/notify";

export { checkedImage, defaultReviewTelegramTransport, previewText, readImage } from "./review-preview";
export type { RejectReason, ReviewMedia, ReviewPersona, ReviewPreview, ReviewTelegramFetch,
  ReviewTelegramTransport, UncertainReason } from "./review-preview";
export { hasCardDestination, sendPrivateText };
export { telegramBotCall as reviewTelegramCall, verifyPrivateTarget as verifyPrivateReviewTarget };

export type ReviewTelegramConfig = NotifyTelegramConfig;
export type ReviewTargetConfig = NotifyTargetConfig;
export type ReviewTelegramPhase = NotifyPhase;
export type ReviewTelegramFailure = NotifyFailure;
export type ReviewTargetVerification = NotifyTargetVerification;
export type ReviewTelegramSent = NotifyTelegramSent;
export type ReviewSlackSent = NotifySlackSent;
export type ReviewTargetSent = NotifyTargetSent;
export type ReviewTelegramSendResult = NotifyTelegramSendResult;
export type ReviewSlackSendResult = NotifySlackSendResult;
export type ReviewSendResult = NotifySendResult;
export type ButtonMethod = TelegramButtonMethod;
export type ReviewTelegramCall = TelegramCallResult;

type Json = Readonly<Record<string, unknown>>;
type Prepared = { readonly method: ReviewTelegramSent["method"]; readonly body: Json | FormData };

/** Local validation only (no network). The recipient comes from config; preview text is just a payload field. */
async function prepare(preview: ReviewPreview, session: TelegramSession, chat: number, at: string | number): Promise<Prepared> {
  const { id, persona, main, contentHash, media } = preview;
  const rejectOnly = preview.slides === undefined && (preview.story === true || preview.automatic === true && (preview.daily === true || preview.deal === true));
  const markup = rejectOnly ? (() => {
    const rejection = callbackData("reject", id, contentHash);
    return rejection === null ? null : { inline_keyboard: [[{ text: "거절", callback_data: rejection }]] };
  })() : preview.buttons === true ? decisionKeyboard(id, contentHash) : undefined;
  if (!NOTIFY_PREVIEW_ID.test(id) || !NOTIFY_HASH.test(contentHash) || main.trim() === "" || (persona !== "eunji" && persona !== "jieun") ||
    markup === null) return reject("preview");
  const text = previewText(preview, at, preview.slides === undefined ? "single" : "album", preview.slides?.length);
  const { threadId } = session.config;
  if (media === undefined) {
    if (text.length > MAX_TELEGRAM_TEXT) return reject("preview");
    const thread = threadId === null || threadId === 1 ? {} : { message_thread_id: threadId };
    return { method: "sendMessage", body: { chat_id: chat, ...thread, text, link_preview_options: { is_disabled: true },
      ...(markup === undefined ? {} : { reply_markup: markup }) } };
  }
  if (text.length > MAX_TELEGRAM_CAPTION) return reject("preview");
  const bytes = await readImage(media);
  const method = bytes.length <= MAX_TELEGRAM_PHOTO ? "sendPhoto" : "sendDocument";
  const form = new FormData();
  form.set("chat_id", String(chat));
  if (threadId !== null && threadId !== 1) form.set("message_thread_id", String(threadId));
  form.set("caption", text);
  if (markup !== undefined) form.set("reply_markup", JSON.stringify(markup));
  form.set(method === "sendPhoto" ? "photo" : "document", new Blob([bytes], { type: media.mime }), media.mime === "image/png" ? "preview.png" : "preview.jpg");
  return { method, body: form };
}

/** One actual candidate preview, one send request, no retry. The target is re-verified immediately before every send. */
export function sendReviewPreview(
  config: ReviewTelegramConfig,
  preview: ReviewPreview,
  transport?: ReviewTelegramTransport,
): Promise<ReviewTelegramSendResult>;
export function sendReviewPreview(
  config: ReviewSlackConfig,
  preview: ReviewPreview,
  transport?: ReviewTelegramTransport,
): Promise<ReviewSlackSendResult>;
export function sendReviewPreview(
  config: ReviewTargetConfig,
  preview: ReviewPreview,
  transport?: ReviewTelegramTransport,
): Promise<ReviewSendResult>;
export async function sendReviewPreview(
  config: ReviewTargetConfig,
  preview: ReviewPreview,
  transport: ReviewTelegramTransport = defaultReviewTelegramTransport,
): Promise<ReviewSendResult> {
  if (isSlackConfig(config)) return sendSlackPreview(config, preview, transport);
  let phase: ReviewTelegramPhase = "verify";
  let albumDispatched = false;
  try {
    const session: TelegramSession = { config, transport };
    const chat = checkTelegramConfig(config);
    const at = preview.at ?? Date.now();
    const prepared = await prepare(preview, session, chat, at);
    let album: FormData | undefined;
    if (preview.slides !== undefined) {
      if (preview.persona !== "eunji" ||
        (preview.webtoon === true ? preview.slides.length !== WEBTOON_PANEL_COUNT : preview.deal === true
          ? !dealSlideCountValid(preview.slides.length) : preview.slides.length < 5 || preview.slides.length > 7) ||
        preview.buttons !== true ||
        preview.media?.sha256 !== preview.slides[0]?.sha256) return reject("preview");
      album = new FormData();
      album.set("chat_id", String(chat));
      if (config.threadId !== null && config.threadId !== 1) album.set("message_thread_id", String(config.threadId));
      const items: Json[] = [];
      for (const [index, slide] of preview.slides.entries()) {
        const bytes = await readImage(slide);
        if (bytes.length > MAX_TELEGRAM_PHOTO) return reject("media");
        const key = `slide${index}`;
        album.set(key, new Blob([bytes], { type: slide.mime }), `${key}.${slide.mime === "image/png" ? "png" : "jpg"}`);
        items.push({ type: "photo", media: `attach://${key}`,
          ...(index === 0 ? { caption: prepared.body instanceof FormData ? prepared.body.get("caption") : undefined } : {}) });
      }
      album.set("media", JSON.stringify(items));
    }
    await verifyTelegramTarget(session, chat);
    phase = "send";
    if (album !== undefined) {
      albumDispatched = true;
      const receipts = await callTelegramApi(session, "sendMediaGroup", album);
      if (!Array.isArray(receipts) || receipts.length !== preview.slides!.length) return uncertainNotify("receipt_mismatch");
      const ids = receipts.map(receipt => checkTelegramReceipt(receipt, session, chat));
      const group = isRecord(receipts[0]) ? receipts[0]["media_group_id"] : undefined;
      if (typeof group !== "string" || !group || new Set(ids).size !== ids.length ||
        receipts.some(receipt => !isRecord(receipt) || receipt["media_group_id"] !== group || !Array.isArray(receipt["photo"])))
        return uncertainNotify("receipt_mismatch");
      const thread = config.threadId === null || config.threadId === 1 ? {} : { message_thread_id: config.threadId };
      const rejection = callbackData("reject", preview.id, preview.contentHash);
      const webtoon = preview.webtoon === true;
      const automatic = webtoon || preview.automatic === true;
      if (automatic && rejection === null) return reject("preview");
      // Telegram albums cannot carry inline keyboards. This anchor is sent only after every slide has a verified receipt.
      const result = await callTelegramApi(session, "sendMessage", { chat_id: chat, ...thread,
        text: previewText(preview, at, "anchor", ids.length),
        reply_parameters: { message_id: ids[0], allow_sending_without_reply: false },
        reply_markup: automatic ? { inline_keyboard: [[{ text: "거절", callback_data: rejection }], ...(webtoon ? [] : [[cardRequestButton]])] }
          : decisionKeyboard(preview.id, preview.contentHash, true) });
      return { kind: "sent", method: "sendMediaGroup", messageId: checkTelegramReceipt(result, session, chat),
        chatId: config.chatId, threadId: config.threadId, previewId: preview.id, contentHash: preview.contentHash };
    }
    const result = await callTelegramApi(session, prepared.method, prepared.body);
    const messageId = checkTelegramReceipt(result, session, chat);
    return { kind: "sent", method: prepared.method, messageId, chatId: config.chatId, threadId: config.threadId, previewId: preview.id, contentHash: preview.contentHash };
  } catch (error) { // no-excuse-ok: catch
    if (albumDispatched) return { kind: "uncertain", reason: "receipt_mismatch", phase: "send" };
    return failedNotify(error, phase);
  }
}
