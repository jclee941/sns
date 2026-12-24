import { expect, test } from "bun:test";
import { assetPath, generateCandidate, offerCandidate, writePrivateAsset } from "../../../src/review/review-generate";
import type { ReviewContext } from "../../../src/review/review-generate";
import { approveReviewCandidate, ownerReviewValid, reviewTransitionAllowed, reviewContentHash } from "../../../src/review/review";
import { cardWorld } from "./review-fixture";
import { ACCOUNT } from "../approved-graph/fixture";
import { cardTelegramConfig } from "../../../src/review/review-cli";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData } from "../../../src/review/review-callback";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { syntheticBackground } from "./fixture";
import { NEWS_COPY } from "./trends-fixture";
import type { CardNews } from "../../../src/content/card-news";

export function previewContext(world: Awaited<ReturnType<typeof cardWorld>>, lostAnchor = false) {
  const sends: { method: string; body: RequestInit["body"] }[] = [];
  const context: ReviewContext = {
    persona: "eunji", account: ACCOUNT, dataDir: world.dataDir, store: world.store,
    now: () => new Date(world.clock.now), attemptId: () => "album-attempt",
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      const method = url.split("/").at(-1)!;
      if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      const reserved = (await world.store.read()).drafts.find(draft => draft.ownerReview?.delivery?.state === "sending");
      expect(reserved?.ownerReview?.delivery?.state).toBe("sending");
      sends.push({ method, body: init.body });
      if (method === "sendMediaGroup") return Response.json({ ok: true, result: world.slides.map((_, index) => ({
        message_id: index + 1, chat: { id: -123 }, message_thread_id: 42, media_group_id: "fixture-album", photo: [{ file_id: `slide-${index}` }],
      })) });
      if (method === "sendMessage") {
        if (lostAnchor) throw new Error("connection lost after album");
        return Response.json({ ok: true, result: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } });
      }
      throw new Error("unexpected telegram method");
    } },
  };
  return { context, sends };
}

test("private preview uploads every exact slide before the approval keyboard", async () => {
  const world = await cardWorld(false), { context, sends } = previewContext(world);
  expect((await offerCandidate(context, world.draft.id)).status).toBe("offered");
  expect(sends.map(send => send.method)).toEqual(["sendMediaGroup", "sendMessage"]);
  const form = sends[0]!.body as FormData;
  expect(form.get("message_thread_id")).toBe("42");
  expect(JSON.parse(String(form.get("media")))).toHaveLength(5);
  expect(new Set(world.slides.map(slide => slide.referenceSha256[0])).size).toBe(5);
  for (const [index, slide] of world.slides.entries()) {
    const file = form.get(`slide${index}`) as File;
    expect(new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex")).toBe(slide.sha256);
  }
  const anchor = JSON.parse(String(sends[1]!.body));
  expect(anchor.reply_parameters.message_id).toBe(1);
  expect(anchor.reply_markup.inline_keyboard[0]).toHaveLength(2);
  const draft = (await world.store.read()).drafts[0]!;
  expect(draft.ownerReview!.delivery!.messageId).toBe(99);
});
test("lost anchor preserves uncertainty and never resends the album", async () => {
  const world = await cardWorld(false), { context, sends } = previewContext(world, true);
  expect((await offerCandidate(context, world.draft.id)).status).toBe("notification_uncertain");
  expect((await offerCandidate(context, world.draft.id)).status).toBe("refused");
  expect(sends).toHaveLength(2);
  const draft = (await world.store.read()).drafts[0]!;
  expect(() => approveReviewCandidate(draft, { contentHash: draft.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "manual", text: "공개", at: new Date(world.clock.now).toISOString(),
      userId: "555", chatId: "-123", threadId: 42 } })).toThrow();
});
test("an account lock held at settlement time is waited out and the sent preview is still recorded", async () => {
  const world = await cardWorld(false), { context, sends } = previewContext(world);
  const slept: number[] = [];
  let refusals = 3;
  const store = { ...world.store, lock: async () => sends.length === 2 && refusals-- > 0 ? false : world.store.lock() };
  expect((await offerCandidate({ ...context, store, sleep: async milliseconds => { slept.push(milliseconds); } }, world.draft.id)).status).toBe("offered");
  expect(slept).toEqual([500, 500, 500]);
  expect(sends).toHaveLength(2);
  expect((await world.store.read()).drafts[0]!.ownerReview!.delivery!.messageId).toBe(99);
});
test("a lock that never frees leaves the delivery unrecorded after the bounded wait and nothing is resent", async () => {
  const world = await cardWorld(false), { context, sends } = previewContext(world);
  let waits = 0;
  const store = { ...world.store, lock: async () => sends.length === 2 ? false : world.store.lock() };
  expect(await offerCandidate({ ...context, store, sleep: async () => { waits++; } }, world.draft.id))
    .toMatchObject({ status: "notification_uncertain", reason: "settlement_unrecorded" });
  expect(waits).toBe(120);
  expect(sends).toHaveLength(2);
  expect((await world.store.read()).drafts[0]!.ownerReview!.delivery!.state).toBe("sending");
});
test("slide replacement or reorder invalidates the exact approval", async () => {
  const world = await cardWorld();
  const bytes = syntheticBackground(9), sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const replacement = { ...world.slides[2]!, path: assetPath(world.dataDir, sha256, "image/png"), sha256, referenceSha256: [sha256] };
  await writePrivateAsset(replacement, { bytes });
  const swapped = [...world.slides];
  [swapped[1], swapped[2]] = [swapped[2]!, swapped[1]!];
  for (const slides of [swapped, world.slides.map((slide, index) => index === 2 ? replacement : slide)]) {
    const changed = { ...world.draft, ownerReview: { ...world.draft.ownerReview!, slides } };
    expect(slides[0]).toEqual(world.slides[0]);
    expect(ownerReviewValid(changed)).toBe(false);
    expect(reviewTransitionAllowed(world.draft, changed)).toBe(false);
    expect(reviewContentHash({ persona: "eunji", main: world.draft.main, account: ACCOUNT,
      imageSha256: slides[0]!.sha256, imageSha256s: slides.map(slide => slide.sha256) })).not.toBe(world.draft.ownerReview!.contentHash);
  }
});
test.each([false, true])("generation binds each background separately and refuses repeated references: duplicate=%s", async duplicate => {
  const world = await cardWorld(false), { context, sends } = previewContext(world);
  const nextDay = new Date(world.clock.now + 86_400_000).toISOString();
  const card: CardNews = { copy: NEWS_COPY, images: await Promise.all(world.slides.map(async (slide, index) => ({
    bytes: await Bun.file(slide.path).bytes(), backgroundSha256: world.slides[duplicate ? 0 : index]!.referenceSha256[0]!,
  }))), provenance: { provider: "cpa", model: "gpt-image-2.5", mode: "text", scene: "card-news:fixture-cover",
    aspectRatio: "4:5", imageSize: "1024x1536", generatedAt: nextDay } };
  const result = await generateCandidate({ ...context, now: () => new Date(nextDay) },
    { kind: "card-news", backlog: 12, generate: async () => card });
  if (duplicate) {
    expect(result).toMatchObject({ status: "generation_failed", reason: "invalid_card" });
    expect(sends).toHaveLength(0);
    expect((await world.store.read()).drafts).toHaveLength(1);
  } else {
    expect(result.status).toBe("offered");
    const draft = (await world.store.read()).drafts.find(draft => draft.main === NEWS_COPY.caption)!;
    expect(draft.imageProvenance).toEqual(card.provenance);
    expect(draft.ownerReview!.slides!.map(slide => slide.referenceSha256)).toEqual(card.images.map(image => [image.backgroundSha256]));
    expect(draft.ownerReview!.contentHash).toBe(reviewContentHash({ persona: "eunji", main: NEWS_COPY.caption, account: ACCOUNT,
      imageSha256: world.slides[0]!.sha256, imageSha256s: world.slides.map(slide => slide.sha256) }));
  }
});
test("a stored card consumes the generation day even before approval when configured for one", async () => {
  const world = await cardWorld(false), { context } = previewContext(world);
  let calls = 0;
  const result = await generateCandidate(context, { kind: "card-news", backlog: 12, candidates: "1",
    generate: async () => { calls++; throw new Error("must not generate twice"); } });
  expect(result).toEqual({ status: "no_action", reason: "card_daily_generated" });
  expect(calls).toBe(0);
});
test("card topic is required with no fallback to the old review thread or General", () => {
  const file = { SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
    SNS_REVIEW_CHAT_ID: "-1001234567890", SNS_REVIEW_THREAD_ID: "5" };
  expect(() => cardTelegramConfig(file, undefined)).toThrow();
  expect(() => cardTelegramConfig(file, "1")).toThrow();
  expect(cardTelegramConfig(file, "42")).toMatchObject({ chatId: "-1001234567890", threadId: 42 });
});
test("owner callbacks bind the configured card topic, never the ordinary review topic", async () => {
  const world = await cardWorld(false), { context } = previewContext(world);
  await offerCandidate(context, world.draft.id);
  const runtime = await resolveReviewRuntime({ ...world.ports, publishTransport: "web-api" });
  const update = (threadId: number) => ({ update_id: 123, callback_query: {
    id: "card-callback", from: { id: 555 }, data: callbackData("approve", world.draft.id, world.draft.ownerReview!.contentHash),
    message: { message_id: 99, chat: { id: -123 }, message_thread_id: threadId },
  } });
  const binding = { persona: "eunji" as const, runtime: runtime.review, store: world.store, now: () => world.clock.now };
  await world.store.lock();
  try {
    expect(await recordButtonDecision(update(5), binding)).toMatchObject({ status: "refused", reason: "topic" });
    expect(await recordButtonDecision(update(42), binding)).toMatchObject({ status: "approved", duplicate: false });
  } finally { await world.store.unlock(); }
  expect((await world.store.read()).drafts[0]!.ownerReview!.approval!.selection.ownerMessage.threadId).toBe(42);
});
