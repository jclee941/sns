import { callbackData, cardRequestButton, decisionKeyboard, type InlineKeyboard } from "./review-callback";
import { defaultReviewTelegramTransport, previewNotice, readImage, type ReviewMedia, type ReviewPreview, type ReviewTelegramTransport } from "./review-preview";
import { formatTelegram } from "../integrations/notify/telegram-format";
import { formatStructuredNoticeToSlack, plainToSlackMrkdwn } from "../integrations/notify/slack-format";
import {
  checkSlackConfig,
  MAX_SLACK_FILE_BYTES,
  MAX_SLACK_TEXT,
  openSlackSocketUrl,
  postSlackBlocks,
  postSlackEphemeral,
  sendSlackText,
  updateSlackMessageStatus,
  uploadImagesToSlack,
  verifySlackBot,
  verifySlackChannelTarget,
  verifySlackTarget,
} from "../integrations/notify/slack";
import { NOTIFY_HASH, NOTIFY_PREVIEW_ID } from "../integrations/notify/telegram";
import {
  failedNotify,
  isSlackConfig,
  rejectNotify,
  type NotifyPhase,
  type NotifySlackConfig,
  type NotifySlackSendResult,
} from "../integrations/notify/types";
import { WEBTOON_PANEL_COUNT } from "../content/webtoon-policy";
import { dealSlideCountValid } from "../content/deal-source";

export type ReviewSlackConfig = NotifySlackConfig;
export {
  isSlackConfig,
  openSlackSocketUrl,
  postSlackEphemeral,
  sendSlackText,
  updateSlackMessageStatus,
  verifySlackBot,
  verifySlackTarget,
};

function previewMarkup(preview: ReviewPreview): InlineKeyboard | undefined {
  if (preview.slides !== undefined) {
    const rejection = callbackData("reject", preview.id, preview.contentHash);
    const webtoon = preview.webtoon === true;
    const automatic = webtoon || preview.automatic === true;
    if (automatic) {
      if (rejection === null) return rejectNotify("preview");
      return { inline_keyboard: [[{ text: "거절", callback_data: rejection }], ...(webtoon ? [] : [[cardRequestButton]])] };
    }
    return decisionKeyboard(preview.id, preview.contentHash, true) ?? undefined;
  }
  const rejectOnly = preview.story === true || preview.automatic === true && (preview.daily === true || preview.deal === true);
  if (rejectOnly) {
    const rejection = callbackData("reject", preview.id, preview.contentHash);
    if (rejection === null) return rejectNotify("preview");
    return { inline_keyboard: [[{ text: "거절", callback_data: rejection }]] };
  }
  return preview.buttons === true ? (decisionKeyboard(preview.id, preview.contentHash) ?? undefined) : undefined;
}

export async function sendSlackPreview(
  config: ReviewSlackConfig,
  preview: ReviewPreview,
  transport: ReviewTelegramTransport = defaultReviewTelegramTransport,
): Promise<NotifySlackSendResult> {
  let phase: NotifyPhase = "verify";
  let imagesDispatched = false;
  try {
    checkSlackConfig(config);
    const { id, persona, main, contentHash, media, slides } = preview;
    if (!NOTIFY_PREVIEW_ID.test(id) || !NOTIFY_HASH.test(contentHash) || main.trim() === "" || (persona !== "eunji" && persona !== "jieun")) {
      return rejectNotify("preview");
    }
    const markup = previewMarkup(preview);
    if (slides !== undefined) {
      if (persona !== "eunji" ||
        (preview.webtoon === true ? slides.length !== WEBTOON_PANEL_COUNT : preview.deal === true
          ? !dealSlideCountValid(slides.length) : slides.length < 5 || slides.length > 7) ||
        preview.buttons !== true || media?.sha256 !== slides[0]?.sha256) return rejectNotify("preview");
    }
    const at = preview.at ?? Date.now();
    const notice = previewNotice(preview, at, slides === undefined ? "single" : "anchor", slides?.length);
    const anchorText = formatTelegram(notice);
    if (anchorText.length > MAX_SLACK_TEXT) return rejectNotify("preview");
    const mediaList = slides ?? (media === undefined ? [] : [media]);
    const images: { readonly bytes: Uint8Array; readonly mime: ReviewMedia["mime"]; readonly name: string }[] = [];
    for (const [index, item] of mediaList.entries()) {
      const bytes = await readImage(item);
      if (bytes.length > MAX_SLACK_FILE_BYTES) return rejectNotify("media");
      images.push({ bytes, mime: item.mime, name: `${slides ? `slide${index + 1}` : "preview"}.${item.mime === "image/png" ? "png" : "jpg"}` });
    }
    const payload = formatStructuredNoticeToSlack(notice, markup);
    await verifySlackChannelTarget(config, transport);
    phase = "send";
    if (images.length > 0) {
      const kindLabel = preview.webtoon === true ? "웹툰"
        : preview.deal === true ? "특가"
        : preview.slides !== undefined ? "카드뉴스"
        : "미리보기";
      const slot = preview.candidate !== undefined ? ` ${preview.candidate.number}/${preview.candidate.total}` : "";
      const count = preview.slides !== undefined || images.length > 1 ? ` (${images.length}장)` : "";
      const firstLine = preview.main.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
      const shortTitle = firstLine !== "" ? ` · ${[...firstLine].length > 28 ? `${[...firstLine].slice(0, 27).join("")}…` : firstLine}` : "";
      const label = `🖼️ ${kindLabel}${slot}${count}${shortTitle}`;
      await uploadImagesToSlack(config, images, plainToSlackMrkdwn(label), transport, () => {
        imagesDispatched = true;
      });
    }
    const ts = await postSlackBlocks(config, payload.fallbackText, payload.blocks, transport);
    return {
      kind: "sent",
      method: images.length > 0 ? "files.completeUploadExternal" : "chat.postMessage",
      messageId: ts,
      chatId: config.channelId,
      threadId: null,
      previewId: preview.id,
      contentHash: preview.contentHash,
    };
  } catch (error) { // no-excuse-ok: catch
    if (imagesDispatched) return { kind: "uncertain", reason: "receipt_mismatch", phase: "send" };
    return failedNotify(error, phase);
  }
}
