import { expect, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { isWebtoonDay, webtoonGrant } from "../../../src/content/webtoon-policy";
import { dailyFireMinutes, JOBS } from "../../../src/runtime/scheduler";
import { writeAutomaticCardPreviewPolicy } from "../../../src/review/card-auto-preview";
import { runReview, type ReviewCliPorts } from "../../../src/review/review-cli";
import { readEnv } from "../../../src/config/env";
import { cardAutoPublishOf } from "../../../src/review/card-auto-policy";
import { automaticCardQueue } from "../../../src/review/card-auto-dispatch";
import { executeGraphAutomaticCard } from "../../../src/review/graph-publish";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { assetPath, generateCandidate, writePrivateAsset } from "../../../src/review/review-generate";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, rejectReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { ACCOUNT, draftOf, graphWorld, sha256 } from "../approved-graph/fixture";
import { carouselNetwork } from "../card-news/review-fixture";
import { syntheticBackground } from "../card-news/fixture";

const AT = Date.parse("2026-11-23T21:00:00+09:00"), DAY = 86_400_000;
const MAIN = "출근길에 눈만 감았는데 종점이더라. 다들 어디까지 가봤어?";

async function setup(options: { readonly grant?: boolean; readonly lost?: boolean } = {}) {
  const world = await graphWorld();
  await appendFile(world.envPath, "SNS_CARD_REVIEW_THREAD_ID=42\nSNS_REVIEW_THREAD_ID=5\n" +
    (options.grant === false ? "" : "SNS_WEBTOON_AUTO_PUBLISH=true\n"));
  const network = carouselNetwork(world, options.lost);
  const ports = { ...world.ports, publishTransport: "graph" as const, fetch: network.fetch };
  world.clock.now = AT;
  async function draft(main = MAIN, day = AT, reject = false) {
    const createdAt = new Date(day - 30 * 60_000).toISOString();
    const slides = await Promise.all([0, 1, 2, 3].map(async index => {
      const bytes = syntheticBackground(index), sha = sha256(bytes);
      const media = { path: assetPath(world.dataDir, sha, "image/png"), sha256: sha,
        mimeType: "image/png" as const, referenceSha256: [] };
      await writePrivateAsset(media, { bytes });
      return media;
    }));
    const candidate = createReviewCandidate({ persona: "eunji", main, account: ACCOUNT, media: slides[0] ?? null, slides,
      normalTheme: "webtoon", createdAt, publicMediaRoot: join(world.dataDir, "media") });
    const sending = beginReviewDelivery(candidate, { attemptId: `preview-${candidate.id}`, chatId: "-123", threadId: 42, at: createdAt });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at: createdAt });
    if (!(await world.store.lock())) throw new Error("fixture lock");
    try {
      await world.store.save(candidate); await world.store.save(sending, candidate); await world.store.save(sent, sending);
      if (reject) {
        const selection = { contentHash: sent.ownerReview?.contentHash ?? "", ownerMessage: {
          source: "telegram-owner" as const, reference: "reject", text: "거절", at: createdAt, userId: "555",
          chatId: "-123", threadId: 42, callback: { queryId: "reject", previewMessageId: 99 },
        } };
        expect(() => approveReviewCandidate(sent, selection)).toThrow("invalid_selection");
        await world.store.save(rejectReviewCandidate(sent, selection), sent);
      }
    } finally { await world.store.unlock(); }
    return { id: sent.id, slides };
  }
  return { ...world, ports, network, draft, publishes: () => network.writes.filter(write => write.path.endsWith("/threads_publish")) };
}

test("webtoon generation uses only Monday Wednesday Friday KST and eight evening half-hours", () => {
  const midnight = Date.parse("2026-11-23T00:00:00+09:00");
  expect(Array.from({ length: 7 }, (_, index) => isWebtoonDay(midnight + index * DAY))).toEqual([
    true, false, true, false, true, false, false,
  ]);
  expect(isWebtoonDay(midnight - 1)).toBe(false);
  expect(JOBS.webtoon.schedule.split(" ")[4]).toBe("1,3,5");
  expect(dailyFireMinutes(JOBS.webtoon.schedule)).toEqual(Array.from({ length: 8 }, (_, i) => 1200 + i * 30));
});

test.each(["failed", "rejected", "published", "unresolved"] as const)(
  "scheduled webtoon refills through 23:30 only when not covered: %s", async state => {
    const world = await setup({ lost: state === "unresolved" });
    await writeAutomaticCardPreviewPolicy(world.dataDir, ACCOUNT, false, false, false, true, false);
    await appendFile(world.envPath, "SNS_OPERATION_MODE=review\nSNS_WEBTOON=true\n");
    if (state !== "failed") {
      const { id } = await world.draft(MAIN, AT, state === "rejected");
      if (state === "published" || state === "unresolved")
        expect((await executeGraphAutomaticCard(id, world.ports)).status).toBe(state === "published" ? "published" : "uncertain");
    }
    let calls = 0;
    const ports: ReviewCliPorts = {
      dataDir: world.dataDir, ambient: {}, environment: () => readEnv(world.envPath),
      telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz",
        SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot", SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5" }),
      content: () => { throw new Error("not ordinary content"); },
      transport: { timeoutMs: 1000, fetch: async url => {
        if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
        if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
        throw new Error("no delivery expected");
      } },
      now: () => new Date(world.clock.now), attemptId: () => "webtoon-refill",
      webtoon: async () => { calls++; throw new Error("provider unavailable"); },
    };
    for (const minute of dailyFireMinutes(JOBS.webtoon.schedule)) {
      if (minute < 21 * 60 && state !== "failed") continue;
      world.clock.now = AT + (minute - 21 * 60) * 60_000;
      const { value } = await runReview(["webtoon-tick"], ports);
      expect(value.status).toBe(state === "failed" ? "generation_failed" : "no_action");
    }
    world.clock.now = AT + 151 * 60_000;
    expect((await runReview(["webtoon-tick"], ports)).value).toEqual({
      status: "no_action", reason: "webtoon_outside_generation_window",
    });
    expect(calls).toBe(state === "failed" ? 8 : 0);
    expect(world.publishes()).toHaveLength(state === "published" || state === "unresolved" ? 1 : 0);
  });

test("ambient generation settings cannot grant access and can disable a file grant", () => {
  expect(webtoonGrant("SNS_WEBTOON", {}, { SNS_WEBTOON: "true" })).toBe(false);
  expect(webtoonGrant("SNS_WEBTOON", { SNS_WEBTOON: "true" }, { SNS_WEBTOON: "false" })).toBe(false);
  expect(webtoonGrant("SNS_WEBTOON", { SNS_WEBTOON: "true" }, {})).toBe(true);
});

test("21:00 admits four ordered images under immutable automatic authority and blocks a second same-day post", async () => {
  const world = await setup(), first = await world.draft(), second = await world.draft("두 번째 웹툰. 누가 봤어?");
  world.clock.now = AT - 1;
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, AT - 1)).toEqual([]);
  expect(await executeGraphAutomaticCard(first.id, world.ports)).toEqual({ status: "wait", retryAt: AT });
  expect(world.network.writes).toHaveLength(0);
  world.clock.now = AT;
  expect(await executeGraphAutomaticCard(first.id, world.ports)).toMatchObject({ status: "published" });
  const saved = draftOf(await world.store.read(), first.id);
  expect(cardAutoPublishOf(saved)).toMatchObject({ grant: "SNS_WEBTOON_AUTO_PUBLISH", requestId: "webtoon-auto-2026-11-23" });
  expect(saved.ownerReview?.approval).toBeUndefined();
  expect(saved.ownerApprovalHash).toBeUndefined();
  expect(world.network.fetched).toEqual(first.slides.map(slide => slide.sha256));
  expect(await executeGraphAutomaticCard(second.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(world.publishes()).toHaveLength(1);
});

test.each([false, true])("publisher needs a file grant not vetoed by ambient config: file=%s", async grant => {
  const world = await setup({ grant }), { id } = await world.draft();
  const ports = { ...world.ports, processEnv: { ...world.ports.processEnv, SNS_WEBTOON_AUTO_PUBLISH: grant ? "false" : "true" } };
  expect(await executeGraphAutomaticCard(id, ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.network.writes).toHaveLength(0);
});

test("rejected candidates never receive automatic authority", async () => {
  const world = await setup(), { id } = await world.draft(MAIN, AT, true);
  expect(await executeGraphAutomaticCard(id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(cardAutoPublishOf(draftOf(await world.store.read(), id))).toBeUndefined();
  expect(world.network.writes).toHaveLength(0);
});

test("Tuesday is never eligible even with a sent preview created on Tuesday", async () => {
  const world = await setup(), { id } = await world.draft(MAIN, AT + DAY);
  world.clock.now += DAY;
  expect(await executeGraphAutomaticCard(id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.network.writes).toHaveLength(0);
});

test("an unresolved carousel consumes the slot without replaying even on another dispatch", async () => {
  const world = await setup({ lost: true }), { id } = await world.draft();
  expect(await executeGraphAutomaticCard(id, world.ports)).toMatchObject({ status: "uncertain" });
  expect(await executeGraphAutomaticCard(id, world.ports)).toMatchObject({ status: "unresolved" });
  expect(world.publishes()).toHaveLength(1);
});

test("the generator offers one four-panel album and a reject-only anchor for a planned post", async () => {
  const world = await setup();
  const panels = [0, 1, 2, 3].map(syntheticBackground);
  const sent: { readonly method: string; readonly body: RequestInit["body"] }[] = [];
  const ctx = {
    persona: "eunji" as const, account: ACCOUNT, store: world.store, dataDir: world.dataDir,
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    previewPlan: async () => ({ webtoon: true }), attemptId: () => "webtoon-preview", now: () => new Date(world.clock.now),
    transport: { timeoutMs: 1000, fetch: async (url: string, init: RequestInit) => {
      const method = url.split("/").at(-1) ?? "", envelope = { chat: { id: -123 }, message_thread_id: 42 };
      if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      sent.push({ method, body: init.body });
      return Response.json({ ok: true, result: method === "sendMediaGroup"
        ? panels.map((_, index) => ({ ...envelope, message_id: index + 1, media_group_id: "album", photo: [] }))
        : { ...envelope, message_id: 10 } });
    } },
  };
  const request = { kind: "webtoon" as const, backlog: 12, generate: async () => ({
    topic: "출근길 알람", caption: MAIN, panels, referenceSha256: sha256(panels[0] ?? new Uint8Array()),
    redditSourceIds: ["t3_a1"],
  }) };
  expect(await generateCandidate(ctx, request)).toMatchObject({ status: "offered", messageId: 10 });
  expect(sent.map(call => call.method)).toEqual(["sendMediaGroup", "sendMessage"]);
  const body = sent[0]?.body;
  if (!(body instanceof FormData)) throw new Error("missing Telegram album");
  expect(body.get("message_thread_id")).toBe("42");
  expect([0, 1, 2, 3].map(index => typeof body.get(`slide${index}`))).toEqual(["object", "object", "object", "object"]);
  expect(body.has("slide4")).toBe(false);
  const anchor = String(sent[1]?.body);
  expect(JSON.parse(anchor).reply_markup.inline_keyboard.flat().map((button: { text: string }) => button.text)).toEqual(["거절"]);
  expect(anchor).not.toContain("t3_a1");
  expect((await world.store.read()).drafts[0]?.webtoonProvenance).toEqual({ redditSourceIds: ["t3_a1"] });
  expect(await generateCandidate(ctx, request)).toEqual({ status: "no_action", reason: "webtoon_generated" });
});
