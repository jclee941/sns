import { expect, onTestFinished, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sendPrivateText, sendReviewPreview } from "../../../src/review/review-telegram";
import type { ReviewMedia, ReviewTelegramConfig, ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const chatId = "-1000000000123";
const id = "review-eunji-2026-11-06-0123456789ab", contentHash = "a".repeat(64);
const main = "Copy this SNS draft.\nKeep both paragraphs.";
const keyboard = { inline_keyboard: [[
  { text: "\uc2b9\uc778", callback_data: `a:${id}:${"a".repeat(16)}` },
  { text: "\uac70\uc808", callback_data: `r:${id}:${"a".repeat(16)}` },
]] };

function fixture(threadId: number) {
  const config: ReviewTelegramConfig = {
    token: `12345:${"a".repeat(25)}`, expectedBotUsername: "fixture_bot", chatId, threadId,
  };
  const sent: { readonly method: string; readonly body: Record<string, unknown> | FormData }[] = [];
  const transport: ReviewTelegramTransport = { timeoutMs: 1000, fetch: async (url, init) => {
    const method = new URL(url).pathname.split("/").at(-1);
    if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "fixture_bot" } });
    if (method === "getChat") return Response.json({ ok: true, result: { id: Number(chatId), type: "supergroup", is_forum: true } });
    if (method === undefined) throw new TypeError("Missing fixture method");
    const body = init.body instanceof FormData ? init.body : JSON.parse(String(init.body));
    sent.push({ method, body });
    return Response.json({ ok: true, result: { message_id: 123, chat: { id: Number(chatId) },
      ...(threadId === 1 ? {} : { message_thread_id: threadId }) } });
  } };
  return { config, transport, sent };
}

test.each([
  [1, false], [1, true], [42, false], [42, true],
] as const)("SNS preview is copyable with exact approval binding in topic %i, photo %s", async (threadId, photo) => {
  const f = fixture(threadId);
  const dir = await createTempDir("sns-copy-");
  onTestFinished(() => removeTempDir(dir));
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=", "base64");
  const path = join(dir, "preview.png");
  await writeFile(path, bytes);
  const media: ReviewMedia = { path, mime: "image/png", sha256: createHash("sha256").update(bytes).digest("hex") };
  const result = await sendReviewPreview(f.config, { id, persona: "eunji", main, contentHash, buttons: true,
    at: "2026-11-24T08:30:00.000Z", ...(photo ? { media } : {}) }, f.transport);
  expect(result).toEqual({ kind: "sent", method: photo ? "sendPhoto" : "sendMessage", messageId: 123,
    chatId, threadId, previewId: id, contentHash });
  expect(f.sent).toHaveLength(1);
  const request = f.sent[0];
  if (request === undefined) throw new TypeError("Missing preview request");
  // The buttons carry the exact id and hash; the visible text keeps only the short number.
  const text = `[일상글] 게시 전에 확인해 주세요 · 11/24 17:30\n\n${main}\n\n` +
    `• 상태: 미리보기\n• 다음: 게시 또는 거절 버튼으로 선택해 주세요.\n• 계정: 은지\n• 번호: #aaaaaa`;
  if (request.body instanceof FormData) {
    expect(request.body.has("protect_content")).toBe(false);
    expect(request.body.get("chat_id")).toBe(chatId);
    expect(request.body.get("message_thread_id")).toBe(threadId === 1 ? null : String(threadId));
    expect(request.body.get("caption")).toBe(text);
    expect(JSON.parse(String(request.body.get("reply_markup")))).toEqual(keyboard);
    const image = request.body.get("photo");
    if (!(image instanceof Blob)) throw new TypeError("Missing actual preview image");
    expect(Buffer.from(await image.arrayBuffer())).toEqual(bytes);
  } else {
    expect(request.body).not.toHaveProperty("protect_content");
    expect(request.body).toEqual({ chat_id: Number(chatId), ...(threadId === 1 ? {} : { message_thread_id: threadId }),
      text, link_preview_options: { is_disabled: true }, reply_markup: keyboard });
  }
});

test.each([
  [1, false], [1, true], [42, false], [42, true],
] as const)("SNS reminder is copyable with exact text and receipt in topic %i, HTML %s", async (threadId, html) => {
  const f = fixture(threadId), text = html ? "<b>Review reminder</b>\nKeep this text." : "Review reminder\nKeep this text.";
  expect(await sendPrivateText(f.config, { id: "review-reminder", text, html }, f.transport))
    .toEqual({ kind: "sent", method: "sendMessage", messageId: 123, chatId, threadId, previewId: "review-reminder",
      contentHash: createHash("sha256").update(text).digest("hex") });
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]?.body).not.toHaveProperty("protect_content");
  expect(f.sent[0]?.body).toEqual({ chat_id: Number(chatId), ...(threadId === 1 ? {} : { message_thread_id: threadId }),
    text, ...(html ? { parse_mode: "HTML" } : {}), link_preview_options: { is_disabled: true } });
});
