import { expect, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { cardPublicationDay } from "../../../src/content/card-news-policy";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import { storyGrant, TEXT_STORY_THEME } from "../../../src/content/story-policy";
import { generateCandidate } from "../../../src/review/review-generate";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, rejectReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { cardAutoPublishOf } from "../../../src/review/card-auto-policy";
import { AUTO_RECONCILE_WINDOW_MS, automaticCardQueue, automaticReconcileQueue, runAutomaticCardDispatch } from "../../../src/review/card-auto-dispatch";
import { reconcileAutoArgv, startApprovedDispatchWorker, type DispatchPorts } from "../../../src/review/approved-dispatch-cli";
import { executeGraphAutomaticCard, reconcileAutomaticCard } from "../../../src/review/graph-publish";
import { writeAutomaticCardPreviewPolicy } from "../../../src/review/card-auto-preview";
import { runReview, type ReviewCliPorts } from "../../../src/review/review-cli";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { dailyFireMinutes, JOBS } from "../../../src/runtime/scheduler";
import { ACCOUNT, CONTAINER_ID, draftOf, exists, fakeGraph, graphWorld, MEDIA_ID, PERMALINK } from "../approved-graph/fixture";

const AT = Date.parse("2026-12-08T22:00:00+09:00"), DAY = 86_400_000;
const MAIN = "지하철에서 이어폰 낀 줄 알고 영상 틀었다가 옆자리 분이랑 눈 마주쳐서 그냥 같이 보고 내렸잖아.";

async function setup(options: { readonly grant?: boolean; readonly lost?: boolean } = {}) {
  const world = await graphWorld();
  await appendFile(world.envPath, "SNS_CARD_REVIEW_THREAD_ID=42\nSNS_REVIEW_THREAD_ID=5\nSNS_DAILY_LIFE=false\nSNS_DAILY_AUTO_PUBLISH=false\n" +
    (options.grant === false ? "" : "SNS_TEXT_STORY_AUTO_PUBLISH=true\n"));
  const graph = fakeGraph(world, options.lost ? { publish: "lost" } : {});
  const ports = { ...world.ports, publishTransport: "graph" as const, fetch: graph.fetch };
  world.clock.now = AT;
  async function draft(main = MAIN, when = AT, reject = false) {
    const createdAt = new Date(when - 30 * 60_000).toISOString();
    const candidate = { ...createReviewCandidate({ persona: "eunji", main, account: ACCOUNT, media: null,
      normalTheme: TEXT_STORY_THEME, createdAt, publicMediaRoot: join(world.dataDir, "media") }), topic: "지하철 해프닝" };
    const sending = beginReviewDelivery(candidate, { attemptId: `story-${candidate.id}`, chatId: "-123", threadId: 42, at: createdAt });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at: createdAt });
    if (!(await world.store.lock())) throw new Error("fixture lock");
    try {
      await world.store.save(candidate);
      await world.store.save(sending, candidate);
      await world.store.save(sent, sending);
      if (reject) {
        const selection = { contentHash: sent.ownerReview?.contentHash ?? "", ownerMessage: {
          source: "telegram-owner" as const, reference: "reject", text: "거절", at: createdAt, userId: "555",
          chatId: "-123", threadId: 42, callback: { queryId: "reject", previewMessageId: 99 },
        } };
        expect(() => approveReviewCandidate(sent, selection)).toThrow("invalid_selection");
        await world.store.save(rejectReviewCandidate(sent, selection), sent);
      }
    } finally { await world.store.unlock(); }
    return { id: sent.id };
  }
  return { ...world, ports, graph, draft, publishes: () => graph.writes().filter(write => write.path.endsWith("/threads_publish")) };
}

test("text-story scheduler runs daily every 30 minutes from 21:00 through 23:30 KST", () => {
  expect(JOBS["text-story"].schedule).toBe("*/30 21-23 * * *");
  expect(dailyFireMinutes(JOBS["text-story"].schedule)).toEqual(Array.from({ length: 6 }, (_, i) => 21 * 60 + i * 30));
});

test("storyGrant accepts only file=true unless ambient=false tightens it", () => {
  expect(storyGrant("SNS_TEXT_STORY", {}, { SNS_TEXT_STORY: "true" })).toBe(false);
  expect(storyGrant("SNS_TEXT_STORY", { SNS_TEXT_STORY: "true" }, { SNS_TEXT_STORY: "false" })).toBe(false);
  expect(storyGrant("SNS_TEXT_STORY", { SNS_TEXT_STORY: "true" }, {})).toBe(true);
});

test.each(["failed", "rejected", "published", "unresolved"] as const)(
  "story-tick refills 21:00-23:30 only when today's text-story slot is uncovered: %s", async state => {
    const world = await setup({ lost: state === "unresolved" });
    await writeAutomaticCardPreviewPolicy(world.dataDir, ACCOUNT, false, false, false, false, true);
    await appendFile(world.envPath, "SNS_OPERATION_MODE=review\nSNS_TEXT_STORY=true\n");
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
      now: () => new Date(world.clock.now), attemptId: () => "story-refill",
      textStory: async () => { calls++; throw new Error("provider unavailable"); },
    };
    const startOfDay = Date.parse("2026-12-08T00:00:00+09:00");
    for (const minute of dailyFireMinutes(JOBS["text-story"].schedule)) {
      if (minute < 22 * 60 && state !== "failed") continue;
      world.clock.now = startOfDay + minute * 60_000;
      const { value } = await runReview(["story-tick"], ports);
      expect(value.status).toBe(state === "failed" ? "generation_failed" : "no_action");
    }
    world.clock.now = startOfDay + (20 * 60 + 59) * 60_000;
    expect((await runReview(["story-tick"], ports)).value).toEqual({
      status: "no_action", reason: "text_story_outside_generation_window",
    });
    world.clock.now = startOfDay + (23 * 60 + 31) * 60_000;
    expect((await runReview(["story-tick"], ports)).value).toEqual({
      status: "no_action", reason: "text_story_outside_generation_window",
    });
    expect(calls).toBe(state === "failed" ? 6 : 0);
    expect(world.publishes()).toHaveLength(state === "published" || state === "unresolved" ? 1 : 0);
  });

test("story-tick refuses when SNS_TEXT_STORY is absent or disabled even while daily-life is paused", async () => {
  const world = await setup({ grant: false });
  await appendFile(world.envPath, "SNS_OPERATION_MODE=review\n");
  const ports: ReviewCliPorts = {
    dataDir: world.dataDir, ambient: {}, environment: () => readEnv(world.envPath),
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz",
      SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot", SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5" }),
    content: () => { throw new Error("unused"); },
    transport: { timeoutMs: 1, fetch: async () => { throw new Error("unused"); } },
    now: () => new Date(AT), attemptId: () => "story-off",
    textStory: async () => { throw new Error("must not generate when disabled"); },
  };
  expect((await runReview(["story-tick"], ports)).value).toEqual({ status: "no_action", reason: "text_story_disabled" });
});

test("22:00 KST publishes text-only Graph original without media staging, even while daily-life is paused", async () => {
  const world = await setup(), first = await world.draft(), second = await world.draft("두 번째 썰인데 편의점 점원분이랑 인사 타이밍 꼬였잖아.");
  world.clock.now = AT - 1;
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, AT - 1)).toEqual([]);
  expect(await executeGraphAutomaticCard(first.id, world.ports)).toEqual({ status: "wait", retryAt: AT });
  expect(world.graph.calls).toHaveLength(0);
  world.clock.now = AT;
  expect(await automaticCardQueue(runtime, world.ports.processEnv, AT)).toEqual([first.id, second.id].sort());
  expect(await executeGraphAutomaticCard(first.id, world.ports)).toMatchObject({ status: "published" });
  const createCall = world.graph.writes().find(call => call.path.endsWith(`/${ACCOUNT.id}/threads`))!;
  expect(createCall.params.get("media_type")).toBe("TEXT");
  expect(world.graph.state.created?.media_type).toBe("TEXT_POST");
  expect(createCall.params.get("text")).toBe(MAIN);
  expect(createCall.params.has("image_url")).toBe(false);
  expect(world.graph.fetched).toEqual([]);
  expect(await exists(world.stageDir)).toBe(false);
  const saved = draftOf(await world.store.read(), first.id);
  expect(saved.photoReceipt).toMatchObject({ source: "threads-graph", id: MEDIA_ID, mediaType: "TEXT" });
  expect(cardAutoPublishOf(saved)).toMatchObject({ grant: "SNS_TEXT_STORY_AUTO_PUBLISH", requestId: "story-auto-2026-12-08" });
  expect(saved.ownerReview?.approval).toBeUndefined();
  expect(saved.ownerApprovalHash).toBeUndefined();
  expect(await executeGraphAutomaticCard(second.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(world.publishes()).toHaveLength(1);

  // An unrelated daily-life draft does not wake when only text-story grants are active.
  const dailyAt = new Date(AT - 60_000).toISOString();
  const daily = createReviewCandidate({ persona: "eunji", main: "오늘 일상글 초안", account: ACCOUNT, media: null,
    normalTheme: "daily-life", createdAt: dailyAt, publicMediaRoot: join(world.dataDir, "media") });
  const dailySending = beginReviewDelivery(daily, { attemptId: "daily-ignored", chatId: "-123", threadId: 42, at: dailyAt });
  const dailySent = settleReviewDelivery(dailySending, { state: "sent", messageId: 100, at: dailyAt });
  await world.store.lock();
  try {
    await world.store.save(daily);
    await world.store.save(dailySending, daily);
    await world.store.save(dailySent, dailySending);
  } finally { await world.store.unlock(); }
  expect(await executeGraphAutomaticCard(dailySent.id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
});

test.each([false, true])("publisher needs SNS_TEXT_STORY_AUTO_PUBLISH in file and not vetoed by ambient: file=%s", async grant => {
  const world = await setup({ grant }), { id } = await world.draft();
  const ports = { ...world.ports, processEnv: { ...world.ports.processEnv, SNS_TEXT_STORY_AUTO_PUBLISH: grant ? "false" : "true" } };
  expect(await executeGraphAutomaticCard(id, ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.graph.calls).toHaveLength(0);
});

test("rejected, yesterday, and unresolved text-story candidates handle safety boundaries", async () => {
  const rejectedWorld = await setup(), rejected = await rejectedWorld.draft(MAIN, AT, true);
  expect(await executeGraphAutomaticCard(rejected.id, rejectedWorld.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(cardAutoPublishOf(draftOf(await rejectedWorld.store.read(), rejected.id))).toBeUndefined();

  const oldWorld = await setup(), old = await oldWorld.draft(MAIN, AT - DAY);
  oldWorld.clock.now = AT;
  expect(await executeGraphAutomaticCard(old.id, oldWorld.ports)).toEqual({ status: "refused", reason: "not_pending" });

  const lostWorld = await setup({ lost: true }), lost = await lostWorld.draft();
  expect(await executeGraphAutomaticCard(lost.id, lostWorld.ports)).toMatchObject({ status: "uncertain" });
  expect(await executeGraphAutomaticCard(lost.id, lostWorld.ports)).toMatchObject({ status: "unresolved" });
  expect(lostWorld.publishes()).toHaveLength(1);
  // Read-only reconciliation settles the text-only post without resubmitting.
  lostWorld.graph.state.ownPosts.push(lostWorld.graph.state.created!);
  expect(await reconcileAutomaticCard(lost.id, lostWorld.ports)).toMatchObject({ status: "published" });
  expect(lostWorld.publishes()).toHaveLength(1);
});

test("text-story cap is independent from card-news, deals, and webtoon", async () => {
  const world = await setup(), story = await world.draft();
  const publishedAt = new Date(AT - 30 * 60_000).toISOString();
  await world.store.lock();
  try {
    for (const [id, theme] of [["other-card", "card-news"], ["other-webtoon", "webtoon"]] as const) {
      await world.store.save({ id, createdAt: publishedAt, kind: "normal", persona: "eunji", normalTheme: theme,
        main: `${id} published`, reply: "", links: [], images: [], status: "published",
        mainAttemptedAt: publishedAt, publishedAt });
    }
  } finally { await world.store.unlock(); }
  expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, AT)).toEqual([story.id]);
  expect(await executeGraphAutomaticCard(story.id, world.ports)).toMatchObject({ status: "published" });
});

test("generator offers a single Telegram text preview with only a 거절 button for a planned post", async () => {
  const world = await setup();
  const sent: { readonly method: string; readonly body: string }[] = [];
  const ctx = {
    persona: "eunji" as const, account: ACCOUNT, store: world.store, dataDir: world.dataDir,
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    previewPlan: async () => ({ story: true }), attemptId: () => "story-preview", now: () => new Date(world.clock.now),
    transport: { timeoutMs: 1000, fetch: async (url: string, init: RequestInit) => {
      const method = url.split("/").at(-1) ?? "", envelope = { chat: { id: -123 }, message_thread_id: 42 };
      if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      sent.push({ method, body: String(init.body) });
      return Response.json({ ok: true, result: { ...envelope, message_id: 10 } });
    } },
  };
  expect(await generateCandidate(ctx, {
    kind: "text-story", backlog: 12,
    generate: async () => ({ main: MAIN, topic: "지하철 해프닝", inspiration: "persona" }),
  })).toMatchObject({ status: "offered", messageId: 10 });
  expect(sent.map(call => call.method)).toEqual(["sendMessage"]);
  const body = JSON.parse(sent[0]!.body);
  expect(body.message_thread_id).toBe(42);
  expect(body.text).toContain("[썰]");
  expect(body.text).toContain("22:00 KST");
  expect(body.reply_markup.inline_keyboard.flat().map((button: { text: string }) => button.text)).toEqual(["거절"]);
  expect(await generateCandidate(ctx, {
    kind: "text-story", backlog: 12,
    generate: async () => ({ main: MAIN, topic: "두 번째", inspiration: "persona" }),
  })).toEqual({ status: "no_action", reason: "text_story_generated" });
});

test("read-only reconciliation settles a recorded mediaId text-story on TEXT_POST or TEXT and rejects non-text readbacks", async () => {
  for (const badMediaType of ["IMAGE", "CAROUSEL_ALBUM", "REPOST_FACADE"] as const) {
    const world = await setup(), { id } = await world.draft();
    const fetch: typeof world.ports.fetch = async request => {
      const response = await world.graph.fetch(request);
      if (request.method === "GET" && new URL(request.url).pathname === `/v1.0/${MEDIA_ID}`) {
        const body = await response.json() as Record<string, unknown>;
        return Response.json({ ...body, media_type: badMediaType });
      }
      return response;
    };
    expect(await executeGraphAutomaticCard(id, { ...world.ports, fetch })).toEqual({ status: "uncertain", draftId: id });
    expect(draftOf(await world.store.read(), id)).toMatchObject({
      status: "publishing",
      graphDispatch: { containerId: CONTAINER_ID, mediaId: MEDIA_ID },
    });
    expect(await reconcileAutomaticCard(id, { ...world.ports, fetch })).toEqual({ status: "unresolved", draftId: id });
    expect(world.publishes()).toHaveLength(1);
  }

  for (const readbackType of ["TEXT_POST", "TEXT"] as const) {
    const world = await setup(), { id } = await world.draft();
    let failReadback = true;
    const fetch: typeof world.ports.fetch = async request => {
      if (request.method === "GET" && new URL(request.url).pathname === `/v1.0/${MEDIA_ID}`) {
        if (failReadback) return new Response(JSON.stringify({ error: { message: "transient" } }), { status: 500 });
        const response = await world.graph.fetch(request);
        const body = await response.json() as Record<string, unknown>;
        return Response.json({ ...body, media_type: readbackType });
      }
      return world.graph.fetch(request);
    };
    expect(await executeGraphAutomaticCard(id, { ...world.ports, fetch })).toEqual({ status: "uncertain", draftId: id });
    expect(draftOf(await world.store.read(), id)).toMatchObject({
      status: "publishing",
      graphDispatch: { containerId: CONTAINER_ID, mediaId: MEDIA_ID },
    });
    expect(world.publishes()).toHaveLength(1);
    failReadback = false;
    expect(await reconcileAutomaticCard(id, { ...world.ports, fetch }))
      .toMatchObject({ status: "published", id: MEDIA_ID, permalink: PERMALINK });
    expect(draftOf(await world.store.read(), id)).toMatchObject({
      status: "published", mainId: MEDIA_ID, mainPermalink: PERMALINK,
      photoReceipt: { source: "threads-graph", id: MEDIA_ID, mediaType: "TEXT" },
    });
    expect(world.publishes()).toHaveLength(1);
  }
});

test("approved-dispatch worker reconciles a stuck auto-publish draft read-only across midnight without consuming the next day's quota", async () => {
  const world = await setup(), { id } = await world.draft(), sentNotices: string[] = [];
  let failReadback = true;
  const fetch: typeof world.ports.fetch = async request => {
    if (request.method === "GET" && new URL(request.url).pathname === `/v1.0/${MEDIA_ID}` && failReadback)
      return new Response(JSON.stringify({ error: { message: "transient" } }), { status: 500 });
    return world.graph.fetch(request);
  };
  const ports = { ...world.ports, fetch };
  const dispatch: DispatchPorts = {
    publish: ports,
    telegramEnvironment: async () => ({
      SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz",
      SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
      SNS_REVIEW_CHAT_ID: "-123",
      SNS_CARD_REVIEW_THREAD_ID: "42",
    }),
    transport: {
      timeoutMs: 1000,
      fetch: async (url, init) => {
        const method = url.slice(url.lastIndexOf("/") + 1), body = typeof init.body === "string" ? JSON.parse(init.body) : {};
        if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
        if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
        if (method === "sendMessage") {
          sentNotices.push(String(body.text));
          return Response.json({ ok: true, result: { message_id: 77, message_thread_id: 42, chat: { id: -123 } } });
        }
        return Response.json({ ok: false }, { status: 400 });
      },
    },
  };
  // Day 1 (2026-12-08 22:00 KST): publish succeeds on Threads, readback fails, single receipt is reserved.
  expect(await runAutomaticCardDispatch(id, dispatch)).toMatchObject({ status: "uncertain", draftId: id, receipt: "sent" });
  expect(sentNotices).toHaveLength(1);
  expect(world.publishes()).toHaveLength(1);
  expect(await automaticCardQueue(await resolveReviewRuntime(ports), ports.processEnv, world.clock.now)).toEqual([]);

  // Day 2 (2026-12-09 09:30 KST): readback recovers, and even with the auto-publish grant revoked, the worker reconciles read-only.
  const nextMorning = Date.parse("2026-12-09T09:30:00+09:00");
  world.clock.now = nextMorning;
  failReadback = false;
  await appendFile(world.envPath, "SNS_TEXT_STORY_AUTO_PUBLISH=false\n");
  const commands: string[][] = [], logs: Record<string, unknown>[] = [];
  let pinTick = () => {};
  const worker = await startApprovedDispatchWorker({
    publish: ports,
    log: event => { logs.push(event); },
    pinTick: fire => { pinTick = fire; return () => {}; },
    spawn: argv => {
      commands.push([...argv]);
      expect(argv).toEqual(reconcileAutoArgv(ports.paths.eunji.lockPath, id));
      return { exited: reconcileAutomaticCard(argv.at(-1)!, ports).then(result => result.status === "busy" ? 1 : 0) };
    },
  });
  try {
    await worker.idle();
    expect(commands).toHaveLength(1);
    expect(logs).toContainEqual(expect.objectContaining({ event: "reconcile_auto_finish", draftId: id, exitCode: 0 }));
    const settled = draftOf(await world.store.read(), id);
    expect(settled).toMatchObject({ status: "published", mainId: MEDIA_ID, mainPermalink: PERMALINK });
    // Published timestamp keeps Day 1 (2026-12-08) from the verified provider observation, not Day 2 reconciliation time.
    expect(cardPublicationDay(Date.parse(settled.publishedAt!))).toBe("2026-12-08");
    expect(cardPublicationDay(Date.parse(settled.mainPublishedAt!))).toBe("2026-12-08");
    expect(world.publishes()).toHaveLength(1);
    expect(sentNotices).toHaveLength(1);

    // Subsequent 10-minute sweep spawns nothing once settled.
    world.clock.now += 10 * 60_000;
    pinTick();
    await worker.idle();
    expect(commands).toHaveLength(1);
  } finally { await worker.stop(); }

  // Day 2 (2026-12-09 22:00 KST) quota and generation remain open because Day 1's reconciled receipt stays on 2026-12-08.
  const nextNight = AT + DAY;
  const second = await world.draft("다음 날 지하철에서 내릴 역 놓치고 한 정거장 더 갔는데 그 역 붕어빵이 진짜 맛있었어.", nextNight);
  const snapshot = await world.store.read();
  expect(dailyPostGate(snapshot, nextNight, { draft: draftOf(snapshot, second.id), candidates: 1 })).toBeNull();
});

test("automaticReconcileQueue filters un-reconcilable drafts and reconcileGraph retains Graph rate-limit and restriction holds", async () => {
  const world = await setup(), { id } = await world.draft();
  let responseMode: "500" | "429" | "2207051" | "ok" = "500";
  const fetch: typeof world.ports.fetch = async request => {
    if (request.method === "GET" && new URL(request.url).pathname === `/v1.0/${MEDIA_ID}`) {
      if (responseMode === "500") return new Response(JSON.stringify({ error: { message: "transient" } }), { status: 500 });
      if (responseMode === "429") return new Response(JSON.stringify({ error: { code: 4 } }), { status: 429, headers: { "retry-after": "120" } });
      if (responseMode === "2207051") return new Response(JSON.stringify({ error: { code: 10, error_subcode: 2207051 } }), { status: 400 });
    }
    return world.graph.fetch(request);
  };
  const ports = { ...world.ports, fetch };
  expect(await executeGraphAutomaticCard(id, ports)).toEqual({ status: "uncertain", draftId: id });
  const runtime = await resolveReviewRuntime(ports);

  // Valid unresolved draft is queued inside 72h, excluded in the future or past 72h.
  expect(await automaticReconcileQueue(runtime, ports.processEnv, world.clock.now)).toEqual([id]);
  expect(await automaticReconcileQueue(runtime, ports.processEnv, AT - 1)).toEqual([]);
  expect(await automaticReconcileQueue(runtime, ports.processEnv, AT + AUTO_RECONCILE_WINDOW_MS + 10_000)).toEqual([]);

  // Pre-publish refusals and attempts that never recorded a containerId are never queued.
  const refusedWorld = await setup(), refusedDraft = await refusedWorld.draft("컨테이너 오류로 거절된 초안이야.");
  const refusedGraph = fakeGraph(refusedWorld, { statuses: ["ERROR"] });
  expect(await executeGraphAutomaticCard(refusedDraft.id, { ...refusedWorld.ports, fetch: refusedGraph.fetch }))
    .toEqual({ status: "refused", draftId: refusedDraft.id, reason: "graph_container_error" });
  expect(await automaticReconcileQueue(await resolveReviewRuntime(refusedWorld.ports), refusedWorld.ports.processEnv, refusedWorld.clock.now))
    .toEqual([]);

  const noContainerWorld = await setup(), noContainerDraft = await noContainerWorld.draft("컨테이너 생성 전 중단된 초안이야.");
  const before = draftOf(await noContainerWorld.store.read(), noContainerDraft.id);
  const hash = before.ownerReview!.contentHash;
  const granted = {
    ...before,
    autoPublish: { grant: "SNS_TEXT_STORY_AUTO_PUBLISH" as const, at: new Date(AT).toISOString(), contentHash: hash, requestId: "story-auto-2026-12-08" },
  };
  const reserved = {
    ...granted,
    status: "publishing" as const,
    publishChannel: "graph" as const,
    mainAttemptedAt: new Date(AT).toISOString(),
    graphDispatch: { version: 1 as const, source: "graph-container" as const, appUserId: ACCOUNT.id, attemptedAt: AT, imageSha256: null, textContentHash: hash },
  };
  expect(await noContainerWorld.store.lock()).toBe(true);
  try {
    await noContainerWorld.store.save(granted, before);
    await noContainerWorld.store.save(reserved, granted);
  } finally { await noContainerWorld.store.unlock(); }
  expect(await automaticReconcileQueue(await resolveReviewRuntime(noContainerWorld.ports), noContainerWorld.ports.processEnv, AT))
    .toEqual([]);

  // 429 during read-only reconciliation persists SNS_GRAPH_RETRY_AT and pauses queue sweeps until retryAt.
  responseMode = "429";
  const retryAt = world.clock.now + 120_000;
  expect(await reconcileAutomaticCard(id, ports)).toEqual({ status: "wait", retryAt });
  expect((await readEnv(world.envPath))["SNS_GRAPH_RETRY_AT"]).toBe(String(retryAt));
  expect(await automaticReconcileQueue(await resolveReviewRuntime(ports), ports.processEnv, world.clock.now)).toEqual([]);

  // 2207051 persists SNS_WRITES_PAUSED_REASON once the rate-limit wait passes.
  world.clock.now = retryAt;
  responseMode = "2207051";
  expect(await reconcileAutomaticCard(id, ports)).toEqual({ status: "paused", reason: "meta_activity_restriction_2207051" });
  expect((await readEnv(world.envPath))["SNS_WRITES_PAUSED_REASON"]).toBe("meta_activity_restriction_2207051");

  // Once Graph readback succeeds (even while writes remain paused), reconciliation settles the draft read-only.
  responseMode = "ok";
  expect(await automaticReconcileQueue(await resolveReviewRuntime(ports), ports.processEnv, world.clock.now)).toEqual([id]);
  expect(await reconcileAutomaticCard(id, ports)).toMatchObject({ status: "published", id: MEDIA_ID, permalink: PERMALINK });
  expect(await automaticReconcileQueue(await resolveReviewRuntime(ports), ports.processEnv, world.clock.now)).toEqual([]);
  expect(world.publishes()).toHaveLength(1);
});
