import { expect, onTestFinished, test } from "bun:test";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sendPrivateText, sendReviewPreview } from "../../../src/review/review-telegram";
import type { ReviewTelegramConfig, ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const chatId = "-1000000000123";
const config: ReviewTelegramConfig = {
  token: `12345:${"a".repeat(25)}`, expectedBotUsername: "fixture_bot", chatId, threadId: 1,
};
function fixture(forum = true, receiptThread?: number) {
  const sent: { method: string; body: Record<string, unknown> | FormData }[] = [];
  const transport: ReviewTelegramTransport = {
    timeoutMs: 1000,
    fetch: async (url, init) => {
      const method = url.split("/").at(-1)!;
      const json = (result: unknown, status = 200) => Response.json({ ok: status === 200, result }, { status });
      if (method === "getMe") return json({ is_bot: true, username: "fixture_bot" });
      if (method === "getChat") return json({ id: Number(chatId), type: "supergroup", is_forum: forum });
      const body = init.body instanceof FormData ? init.body : JSON.parse(String(init.body));
      sent.push({ method, body });
      const thread = body instanceof FormData ? body.get("message_thread_id") : body.message_thread_id;
      if (Number(thread) === 1) return json({}, 400);
      const selected = receiptThread ?? (thread === undefined || thread === null ? undefined : Number(thread));
      return json({ message_id: 123, chat: { id: Number(chatId) },
        ...(selected === undefined ? {} : { message_thread_id: selected }) });
    },
  };
  return { sent, transport };
}

test("explicit General selection is verified as a forum but uses the default-thread request form", async () => {
  const f = fixture();
  expect(await sendPrivateText(config, { id: "general-error", text: "error" }, f.transport))
    .toMatchObject({ kind: "sent", chatId, threadId: 1, messageId: 123 });
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]!.body).not.toHaveProperty("message_thread_id");
});

test("General text and photo previews use the same request mapping without changing displayed content", async () => {
  const f = fixture(), preview = { id: "general-preview", persona: "eunji" as const, main: "preview", contentHash: "a".repeat(64) };
  expect(await sendReviewPreview(config, preview, f.transport)).toMatchObject({ kind: "sent", threadId: 1 });
  expect(f.sent[0]!.body).not.toHaveProperty("message_thread_id");
  const dir = await createTempDir("general-preview-");
  onTestFinished(() => removeTempDir(dir));
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=", "base64");
  const path = join(dir, "preview.png");
  await writeFile(path, bytes);
  expect(await sendReviewPreview(config, { ...preview, media: { path, mime: "image/png",
    sha256: createHash("sha256").update(bytes).digest("hex") } }, f.transport))
    .toMatchObject({ kind: "sent", method: "sendPhoto", threadId: 1 });
  expect(f.sent[1]!.body).toBeInstanceOf(FormData);
  const form = f.sent[1]!.body as FormData;
  expect(form.has("message_thread_id")).toBe(false);
  expect(form.get("caption")).toContain(preview.main);
});

test("a named non-General topic retains its explicit thread id", async () => {
  const f = fixture();
  expect(await sendPrivateText({ ...config, threadId: 42 }, { id: "named-topic", text: "error" }, f.transport))
    .toMatchObject({ kind: "sent", threadId: 42 });
  expect(f.sent[0]!.body).toMatchObject({ message_thread_id: 42 });
});

test("General never falls back to a non-forum or accepts a different topic receipt", async () => {
  const nonForum = fixture(false);
  expect(await sendPrivateText(config, { id: "wrong-forum", text: "error" }, nonForum.transport))
    .toMatchObject({ kind: "rejected", reason: "topic", phase: "verify" });
  expect(nonForum.sent).toHaveLength(0);
  const wrongReceipt = fixture(true, 42);
  expect(await sendPrivateText(config, { id: "wrong-topic", text: "error" }, wrongReceipt.transport))
    .toMatchObject({ kind: "uncertain", reason: "receipt_mismatch", phase: "send" });
  expect(wrongReceipt.sent).toHaveLength(1);
});
