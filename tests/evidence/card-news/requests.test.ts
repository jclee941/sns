import { expect, test } from "bun:test";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { graphWorld } from "../approved-graph/fixture";
import { readEnv } from "../../../src/config/env";
import { writeAutomaticCardPreviewPolicy } from "../../../src/review/card-auto-preview";
import { runReview } from "../../../src/review/review-cli";
import type { ReviewCliPorts } from "../../../src/review/review-cli";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import type { ButtonCliPorts } from "../../../src/review/review-buttons-cli";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { cardAutoDailyEnabled, CARD_AUTO_SLOT_KST_HOURS, CARD_AUTO_SLOT_KST_HOUR, CARD_AUTO_RETRY_DELAY_MS, CARD_AUTO_MAX_ATTEMPTS,
  cardRequests, cardRequestInput, parseCardRequests, processCardRequest } from "../../../src/review/card-news-requests";
import { CARD_CLAIM_EXPIRY_MS } from "../../../src/review/card-news-requests";
import type { CardRequest } from "../../../src/review/card-news-requests";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { CARD_REQUEST_DATA, callbackData } from "../../../src/review/review-callback";
import { carouselNetwork } from "./review-fixture";
import { dispatchApproved } from "../../../src/review/approved-dispatch";
import { executeGraphAutomaticCard } from "../../../src/review/graph-publish";
import { COPY, syntheticBackground } from "./fixture";
import type { CardNews } from "../../../src/content/card-news";
import { CardNewsError } from "../../../src/content/card-news";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
import { cardPublicDataEnabled, cardPublicDataKind, cardPublicationDay } from "../../../src/content/card-news-policy";

const START = Date.parse("2026-11-13T03:00:00+09:00");
const text = (id: number, value = "생성", owner = 555, thread = 42) => ({
  update_id: id, message: { message_id: id, from: { id: owner }, chat: { id: -123 },
    message_thread_id: thread, text: value },
});
const press = (id: number, owner = 555, thread = 42) => ({
  update_id: id, callback_query: { id: `create-${id}`, from: { id: owner }, data: CARD_REQUEST_DATA,
    message: { message_id: 77, chat: { id: -123 }, message_thread_id: thread } },
});
test.each(["생성해", "/card now", "카드뉴스", "새 카드뉴스 만들기", "생성\n부탁"])(
  "only exact owner command text is recognised: %s", command => expect(cardRequestInput(text(1, command))).toBeNull());
test("a command addressed to this bot counts, one addressed to another bot does not", () => {
  expect(cardRequestInput(text(1, "/card@Synthetic_Bot"), "synthetic_bot")).toMatchObject({ id: "card-1", source: "text" });
  expect(cardRequestInput(text(1, "/card@other_bot"), "synthetic_bot")).toBeNull();
  expect(cardRequestInput(text(1, "/card@synthetic_bot"))).toBeNull();
});
async function requestWorld() {
  const world = await graphWorld();
  world.clock.now = START;
  await writeFile(world.envPath, (await readFile(world.envPath, "utf8")) +
    "SNS_OPERATION_MODE=review\nSNS_REVIEW_THREAD_ID=5\nSNS_CARD_REVIEW_THREAD_ID=42\nSNS_CARD_NEWS_ENABLED=true\n");
  const bot = { SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
    SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5", SNS_REVIEW_BOT_DEDICATED: "true" };
  const messages: Record<string, any>[] = [], albums: unknown[][] = [], answers: Record<string, any>[] = [];
  let updates: unknown[] = [], sequence = 100, modelCalls = 0, failure: string | null = null, uncertain = false;
  const transport = { timeoutMs: 1000, fetch: async (url: string, init: RequestInit) => {
    const method = url.split("/").at(-1), body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    if (method === "getMe") return Response.json({ ok: true, result: { id: 123456, is_bot: true, username: "synthetic_bot" } });
    if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
    if (method === "getUpdates") { const result = updates; updates = []; return Response.json({ ok: true, result }); }
    if (method === "answerCallbackQuery") { answers.push(body); return Response.json({ ok: true, result: true }); }
    if (method === "editMessageReplyMarkup") return Response.json({ ok: true, result: true });
    if (method === "sendMessage") {
      messages.push(body);
      if (uncertain) throw new Error("lost acknowledgement");
      return Response.json({ ok: true, result: { message_id: ++sequence, chat: { id: -123 }, message_thread_id: body.message_thread_id } });
    }
    if (method === "sendMediaGroup") {
      const form = init.body as FormData, items = JSON.parse(String(form.get("media")));
      albums.push(items);
      return Response.json({ ok: true, result: items.map(() => ({ message_id: ++sequence, chat: { id: -123 },
        message_thread_id: Number(form.get("message_thread_id")), media_group_id: `group-${modelCalls}`, photo: [{ file_id: "fixture" }] })) });
    }
    throw new Error(`unexpected Telegram method ${method}`);
  } };
  const generator: ReviewCliPorts = {
    dataDir: world.dataDir, ambient: {}, environment: async () => ({ ...await readEnv(world.envPath),
      CLIPROXY_API_KEY: "fixture", SNS_CARD_FONT_PATH: "/unused/font.ttf" }),
    telegramEnvironment: async () => bot, transport,
    now: () => new Date(world.clock.now), attemptId: () => `request-preview-${modelCalls}`,
    content: () => { throw new Error("card generation must not use ordinary content"); },
    card: async (): Promise<CardNews> => {
      modelCalls++;
      if (failure !== null) throw new CardNewsError(failure);
      return { copy: { ...COPY, topic: `trend:요청${modelCalls}`, caption: `요청 ${modelCalls} 소식이야.\n어떤 상영작이 궁금해?` },
        images: COPY.slides.map((_, slide) => ({ bytes: syntheticBackground(modelCalls * 10 + slide),
          backgroundSha256: String(modelCalls * 10 + slide).padStart(64, "0") })),
        provenance: { provider: "cpa", model: "gpt-image-2.5", mode: "text", scene: "card-news:request",
          aspectRatio: "4:5", imageSize: "1024x1536", generatedAt: new Date(world.clock.now).toISOString() } };
    },
  };
  const buttons: ButtonCliPorts = { ...world.ports, publishTransport: "web-api", telegramEnvironment: async () => bot,
    transport, now: () => world.clock.now, offsetPath: join(world.root, "buttons", "offset.json"), stdin: async () => "" };
  const runtime = await resolveReviewRuntime(buttons), queue = cardRequests(world.dataDir, runtime.review);
  return { ...world, generator, buttons, queue, runtime: runtime.review, messages, albums, answers, modelCalls: () => modelCalls,
    fail: (reason: string | null) => { failure = reason; }, uncertain: () => { uncertain = true; },
    poll: async (...batch: unknown[]) => { updates = batch; return runReviewButtons(["poll"], buttons); },
    tick: () => runReview(["card-news-tick"], generator) };
}

test("the public-data schedule uses KST dates and only the runtime file can grant it", () => {
  const monday = Date.parse("2026-11-30T14:59:59.999Z");
  expect(cardPublicDataKind(cardPublicationDay(monday))).toBeUndefined();
  expect(cardPublicDataKind(cardPublicationDay(monday + 1))).toBe("subscription");
  expect(Array.from({ length: 7 }, (_, index) => cardPublicDataKind(`2026-12-0${index + 1}`)))
    .toEqual(["subscription", undefined, "benefit", undefined, "trade", undefined, undefined]);
  const grant = { SNS_CARD_PUBLIC_DATA: "true" };
  expect([cardPublicDataEnabled({}, grant), cardPublicDataEnabled(grant, {}),
    cardPublicDataEnabled(grant, grant), cardPublicDataEnabled(grant, { SNS_CARD_PUBLIC_DATA: "false" })])
    .toEqual([false, true, true, false]);
});

test.each([
  ["2026-12-01", "true", undefined, "subscription"],
  ["2026-12-02", "true", undefined, undefined],
  ["2026-12-03", "true", undefined, "benefit"],
  ["2026-12-05", "true", undefined, "trade"],
  ["2026-12-01", undefined, "true", undefined],
  ["2026-12-01", "true", "false", undefined],
] as const)("automatic slot kind follows %s with file %s and ambient %s", async (day, file, ambient, expected) => {
  const w = await requestWorld();
  await writeAutomaticCardPreviewPolicy(w.dataDir, w.runtime.account, true);
  w.clock.now = Date.parse(`${day}T11:00:00+09:00`);
  const seen: unknown[] = [];
  const ports: ReviewCliPorts = { ...w.generator, ambient: { SNS_CARD_PUBLIC_DATA: ambient },
    environment: async () => ({ ...await w.generator.environment(), SNS_CARD_AUTO_DAILY: "true",
      ...(file === undefined ? {} : { SNS_CARD_PUBLIC_DATA: file }) }),
    card: async config => { seen.push(config.requestedData); throw new CardNewsError("no_qualifying_topic"); } };
  await runReview(["card-news-tick"], ports);
  expect(seen).toEqual([expected]);
  const requests = (await w.queue.read()).requests;
  expect(requests.map(request => [request.id, request.dataKind])).toEqual([[`card-auto-${day}-1`, expected]]);
  if (expected !== undefined) {
    w.clock.now += CARD_AUTO_RETRY_DELAY_MS;
    await runReview(["card-news-tick"], ports);
    w.clock.now = Date.parse(`${day}T15:00:00+09:00`);
    await runReview(["card-news-tick"], ports);
    expect((await w.queue.read()).requests.map(request => [request.id, request.dataKind]))
      .toEqual([1, 2, 3].map(index => [`card-auto-${day}-${index}`, expected]));
    expect(seen).toEqual([expected, expected, expected]);
  }
});

test("owner can queue and drain --data without a schedule grant; invalid combinations leave the queue empty", async () => {
  const w = await requestWorld(), day = cardPublicationDay(w.clock.now);
  for (const args of [["--data", "unknown"], ["--topic", "주거지원", "--data", "benefit"]])
    expect(await runReview(["request-card", ...args], w.generator))
      .toEqual({ code: 1, value: { status: "error", reason: "invalid_arguments" } });
  expect((await w.queue.read()).requests).toEqual([]);
  const requestId = `card-owner-${day}-1`;
  expect(await runReview(["request-card", "--data", "benefit"], w.generator))
    .toEqual({ code: 0, value: { status: "requested", requestId, dataKind: "benefit" } });
  expect((await w.queue.read()).requests).toMatchObject([{ id: requestId, dataKind: "benefit", status: "pending" }]);
  expect(w.modelCalls()).toBe(0);
  const received: unknown[] = [];
  const result = await runReview(["card-news-tick"], { ...w.generator, card: async config => {
    received.push(config.requestedData, [...(config.publicDataUsed ?? [])]);
    return w.generator.card!(config, []);
  } });
  expect(result.value.status).toBe("offered");
  expect(received).toEqual(["benefit", []]);
  expect((await w.store.read()).drafts[0]?.cardCandidate?.requestId).toBe(requestId);
});

test.each(["생성", " 생성 ", "/card", "카드뉴스 생성"])("owner text %s queues exactly one candidate with decision buttons", async command => {
  const world = await requestWorld();
  expect((await world.poll(text(1, command))).code).toBe(0);
  expect((await world.queue.read()).requests).toMatchObject([{ status: "pending", source: "text", requesterId: "555" }]);
  expect(world.modelCalls()).toBe(0);
  expect((await world.tick()).value.status).toBe("offered");
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests[0]!.status).toBe("done");
  expect((await world.store.read()).drafts[0]!.cardCandidate!.requestId).toBe("card-1");
  expect(world.albums).toHaveLength(1);
  const anchor = world.messages.find(message => message.reply_parameters);
  expect(anchor!.reply_markup.inline_keyboard[0].map((button: any) => button.text)).toEqual(["승인", "거절"]);
  expect(anchor!.reply_markup.inline_keyboard[1][0].text).toBe("새 카드뉴스 만들기");
  expect(anchor!.message_thread_id).toBe(42);
  expect((await world.tick()).value).toEqual({ status: "no_action", reason: "no_card_request" });
});
test("the owner inline control queues a request and answers the press", async () => {
  const world = await requestWorld();
  await world.poll(press(1));
  expect(world.answers).toEqual([{ callback_query_id: "create-1", text: "요청 접수: 생성 중" }]);
  expect((await world.queue.read()).requests[0]).toMatchObject({ source: "button", status: "pending" });
  expect((await world.tick()).value.status).toBe("offered");
});
test("approving a requested candidate immediately publishes exactly its carousel and caption", async () => {
  const world = await requestWorld();
  await world.poll(text(1));
  await world.tick();
  const candidate = (await world.store.read()).drafts[0]!;
  const update = { update_id: 2, callback_query: { id: "requested-approval", from: { id: 555 },
    data: callbackData("approve", candidate.id, candidate.ownerReview!.contentHash),
    message: { message_id: candidate.ownerReview!.delivery!.messageId, chat: { id: -123 }, message_thread_id: 42 } } };
  expect((await world.poll(update)).value).toMatchObject({ status: "polled", decisions: [{ status: "approved" }] });
  const network = carouselNetwork(world);
  expect((await dispatchApproved(candidate.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch })).outcome.status).toBe("published");
  expect(network.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(1);
  expect(network.writes.find(write => write.params.get("media_type") === "CAROUSEL")!.params.get("text")).toBe(candidate.main);
  expect((await world.store.read()).drafts[0]!.status).toBe("published");
});
test("non-owner and wrong-topic commands never queue or generate", async () => {
  const world = await requestWorld();
  await world.poll(text(1, "생성", 777), text(2, "생성", 555, 5), press(3, 777), press(4, 555, 5));
  expect((await world.queue.read()).requests).toEqual([]);
  expect((await world.tick()).value).toEqual({ status: "no_action", reason: "no_card_request" });
  expect(world.modelCalls()).toBe(0);
  expect(world.answers.every(answer => answer.text.includes("소유자"))).toBe(true);
});
test("two queued requests generate on successive minute ticks, never in one tick", async () => {
  const world = await requestWorld();
  await world.poll(text(1), press(2));
  await world.tick();
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests.map(request => request.status)).toEqual(["done", "pending"]);
  world.clock.now += 60_000;
  await world.tick();
  expect(world.modelCalls()).toBe(2);
  expect((await world.store.read()).drafts.map(draft => draft.cardCandidate!.number).sort((a, b) => a - b)).toEqual([1, 2]);
});
test("no request means no model, image, preview or generation at any hour", async () => {
  const world = await requestWorld();
  for (let hour = 0; hour < 24; hour++) {
    world.clock.now = START + hour * 3_600_000;
    expect((await world.tick()).value).toEqual({ status: "no_action", reason: "no_card_request" });
  }
  expect(world.modelCalls()).toBe(0);
  expect(world.messages).toEqual([]);
  expect(world.albums).toEqual([]);
});
test("the sixth queued request is immediately refused and cannot reach a model", async () => {
  const world = await requestWorld();
  await world.poll(...Array.from({ length: 6 }, (_, index) => text(index + 1)));
  expect((await world.queue.read()).requests.map(request => request.status)).toEqual(["pending", "pending", "pending", "pending", "pending", "failed"]);
  expect(world.messages.at(-1)!.text).toContain("오늘 카드뉴스 후보 수");
  for (let index = 0; index < 6; index++) { await world.tick(); world.clock.now += 60_000; }
  expect(world.modelCalls()).toBe(5);
  await world.poll(text(7));
  expect((await world.queue.read()).requests.at(-1)).toMatchObject({ status: "failed", reason: "card_daily_generated" });
});
test("an unclaimed request expires after thirty minutes with one reserved reply", async () => {
  const world = await requestWorld();
  await world.poll(text(1));
  world.clock.now += 30 * 60_000;
  expect((await world.tick()).value).toEqual({ status: "no_action", reason: "card_request_expired" });
  expect(world.messages.at(-1)!.text).toContain("30분");
  const count = world.messages.length;
  await world.tick();
  expect(world.messages).toHaveLength(count);
  expect(world.modelCalls()).toBe(0);
});
test("the standing control message is sent once and its verified id persists", async () => {
  const world = await requestWorld();
  await world.poll();
  await world.poll();
  expect(world.messages).toHaveLength(1);
  expect(world.messages[0]!.reply_markup.inline_keyboard[0][0].callback_data).toBe(CARD_REQUEST_DATA);
  expect((await world.queue.read()).control).toEqual({ state: "sent", messageId: 101 });
});
test("an uncertain standing control is reserved and never automatically resent", async () => {
  const world = await requestWorld();
  world.uncertain();
  await world.poll();
  await world.poll();
  expect(world.messages).toHaveLength(1);
  expect((await world.queue.read()).control).toEqual({ state: "reserved", messageId: null });
});
test.each(["no_qualifying_topic", "background_policy", "background_budget_exhausted"])("failed request %s gets one Korean outcome", async reason => {
  const world = await requestWorld();
  await world.poll(text(1));
  world.fail(reason);
  await world.tick();
  expect((await world.queue.read()).requests[0]).toMatchObject({ status: "failed", reason });
  const count = world.messages.length;
  expect(world.messages.at(-1)!.text).toMatch(/[가-힣]/u);
  await world.tick();
  expect(world.messages).toHaveLength(count);
  expect(world.modelCalls()).toBe(1);
});
test("request files round-trip strictly; corruption stops generation without deleting the file", async () => {
  const world = await requestWorld();
  await world.poll(text(1));
  const state = await world.queue.read(), bytes = await readFile(world.queue.path, "utf8");
  expect(parseCardRequests(bytes, state.binding)).toEqual(state);
  for (const invalid of ["{", JSON.stringify({ ...state, extra: true }),
    JSON.stringify({ ...state, binding: "wrong-account" }),
    JSON.stringify({ ...state, requests: [{ ...state.requests[0], status: "retry" }] }),
    JSON.stringify({ ...state, requests: [{ ...state.requests[0], claimedAt: "invalid" }] }),
    JSON.stringify({ ...state, requests: [{ ...state.requests[0], claimedAt: new Date(START - 1).toISOString() }] }),
    JSON.stringify({ ...state, requests: [{ ...state.requests[0], extra: true }] }),
    JSON.stringify({ ...state, requests: [...state.requests, ...state.requests] })])
    expect(() => parseCardRequests(invalid, state.binding)).toThrow("Invalid card request state");
  await writeFile(world.queue.path, "{");
  expect((await world.tick()).value).toEqual({ status: "error", reason: "invalid_card_requests" });
  expect(await readFile(world.queue.path, "utf8")).toBe("{");
  expect(world.modelCalls()).toBe(0);
});
test("an orphaned legacy claim expires and frees its slot without replaying model or preview work", async () => {
  const world = await requestWorld();
  await world.poll(text(1));
  const state = await world.queue.read();
  await world.store.lock();
  try { await world.queue.save({ ...state, requests: state.requests.map(request => ({ ...request, status: "claimed" })) }); }
  finally { await world.store.unlock(); }
  expect(parseCardRequests(JSON.stringify({ ...state, requests: [{ ...state.requests[0], status: "claimed" }] }), state.binding)
    .requests[0]!.claimedAt).toBeUndefined();
  world.clock.now += CARD_CLAIM_EXPIRY_MS - 1;
  await world.tick();
  expect((await world.queue.read()).requests[0]!.status).toBe("claimed");
  world.clock.now++;
  await world.tick();
  expect(world.modelCalls()).toBe(0);
  expect((await world.queue.read()).requests[0]).toMatchObject({ status: "failed", reason: "claim_expired" });
  await world.poll(...Array.from({ length: 5 }, (_, index) => text(index + 2)));
  expect((await world.queue.read()).requests.filter(request => request.status === "pending")).toHaveLength(5);
  expect(world.modelCalls()).toBe(0);
});
test("claim expiry uses claimedAt and preserves claims with an associated draft", async () => {
  const world = await requestWorld();
  await world.poll(text(1));
  await world.tick();
  const state = await world.queue.read();
  expect(state.requests[0]!.claimedAt).toBe(new Date(START).toISOString());
  expect(await world.store.lock()).toBe(true);
  try {
    await world.queue.save({ ...state, requests: [
      { ...state.requests[0]!, status: "claimed" },
      { id: "card-2", source: "text", requesterId: "555", requestedAt: new Date(START).toISOString(),
        claimedAt: new Date(START + 20 * 60_000).toISOString(), status: "claimed", reason: null },
    ] });
  } finally { await world.store.unlock(); }
  world.clock.now += CARD_CLAIM_EXPIRY_MS;
  await world.tick();
  expect((await world.queue.read()).requests.map(request => request.status)).toEqual(["claimed", "claimed"]);
  world.clock.now += 20 * 60_000;
  await world.tick();
  expect((await world.queue.read()).requests.map(request => request.status)).toEqual(["claimed", "failed"]);
  expect(world.modelCalls()).toBe(1);
});
test("a stored candidate and its unsettled request count once toward request admission", async () => {
  const world = await requestWorld();
  await world.poll(text(1));
  await world.tick();
  const state = await world.queue.read();
  await world.store.lock();
  try { await world.queue.save({ ...state, requests: state.requests.map(request => ({ ...request, status: "claimed" })) }); }
  finally { await world.store.unlock(); }
  await world.poll(text(2), text(3), text(4), text(5), text(6));
  const requests = (await world.queue.read()).requests;
  expect(requests.filter(request => request.status === "pending")).toHaveLength(4);
  expect(requests.at(-1)).toMatchObject({ id: "card-6", status: "failed", reason: "card_daily_generated" });
});
test("operator generate remains immediate at night, while the daily cap still applies", async () => {
  const world = await requestWorld();
  expect((await runReview(["generate", "--kind", "card-news"], world.generator)).value.status).toBe("offered");
  expect((await world.queue.read()).requests).toEqual([]);
  expect(world.modelCalls()).toBe(1);
});
test("operator generation uses the same default fonts as samples when runtime paths are absent", async () => {
  const world = await requestWorld();
  let observed: { fontPath: string; serifFontPath?: string } | undefined;
  const ports: ReviewCliPorts = { ...world.generator,
    environment: async () => {
      const env = await world.generator.environment();
      delete env.SNS_CARD_FONT_PATH;
      delete env.SNS_CARD_SERIF_FONT_PATH;
      return env;
    },
    card: async (config, history) => {
      observed = config;
      return world.generator.card!(config, history);
    } };
  expect((await runReview(["generate", "--kind", "card-news"], ports)).value.status).toBe("offered");
  expect(observed!.fontPath).toBe("/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf");
  expect(observed!.serifFontPath).toBe("/usr/share/fonts/truetype/nanum/NanumMyeongjo.ttf");
});

async function automaticWorld() {
  const world = await requestWorld();
  await writeAutomaticCardPreviewPolicy(world.dataDir, world.runtime.account, true);
  await writeFile(world.envPath, (await readFile(world.envPath, "utf8")) + "SNS_CARD_AUTO_DAILY=true\n");
  world.clock.now = Date.parse(`2026-11-13T${CARD_AUTO_SLOT_KST_HOUR}:00:00+09:00`);
  return world;
}
test("automatic cards require the exact trusted flag and ambient configuration can only tighten it", () => {
  expect(cardAutoDailyEnabled({}, { SNS_CARD_AUTO_DAILY: "true" })).toBe(false);
  for (const value of ["false", "", "TRUE"])
    expect(cardAutoDailyEnabled({ SNS_CARD_AUTO_DAILY: value }, {})).toBe(false);
  expect(cardAutoDailyEnabled({ SNS_CARD_AUTO_DAILY: "true" }, {})).toBe(true);
  expect(cardAutoDailyEnabled({ SNS_CARD_AUTO_DAILY: "true" }, { SNS_CARD_AUTO_DAILY: "false" })).toBe(false);
});
test("before 11:00 has no automatic request; 11:00 previews a scheduled candidate with its rejection button", async () => {
  const world = await automaticWorld();
  world.clock.now--;
  expect((await world.tick()).value).toEqual({ status: "no_action", reason: "no_card_request" });
  expect((await world.queue.read()).requests).toEqual([]);
  expect(world.modelCalls()).toBe(0);
  world.clock.now++;
  expect((await world.tick()).value.status).toBe("offered");
  expect((await world.queue.read()).requests).toMatchObject([
    { id: "card-auto-2026-11-13-1", source: "auto", requesterId: "auto", status: "done" },
  ]);
  const draft = (await world.store.read()).drafts[0]!;
  expect(draft.cardCandidate!.requestId).toBe("card-auto-2026-11-13-1");
  expect(draft.status).toBe("draft");
  expect(draft.ownerApprovalHash).toBeUndefined();
  expect(world.albums).toHaveLength(1);
  const anchor = world.messages.find(message => message.reply_parameters)!;
  expect(anchor.message_thread_id).toBe(42);
  expect(anchor.reply_markup.inline_keyboard[0].map((button: any) => button.text)).toEqual(["거절"]);
  expect(anchor.text).toContain("18:00 KST");
});
test("an account mismatch, missing projection or disabled auto grant never schedules or sends an automatic preview", async () => {
  const w = await requestWorld();
  await appendFile(w.envPath, "SNS_CARD_AUTO_DAILY=true\n");
  w.clock.now = Date.parse("2026-11-13T11:00:00+09:00");
  await w.tick();
  await writeAutomaticCardPreviewPolicy(w.dataDir, { ...w.runtime.account, username: "other" }, true);
  await w.tick();
  await writeAutomaticCardPreviewPolicy(w.dataDir, w.runtime.account, false);
  await w.tick();
  await writeAutomaticCardPreviewPolicy(w.dataDir, w.runtime.account, true);
  await runReview(["card-news-tick"], { ...w.generator, ambient: { SNS_CARD_AUTO_PUBLISH: "false" } });
  expect((await w.queue.read()).requests).toEqual([]);
  expect(w.modelCalls()).toBe(0);
  expect(w.albums).toHaveLength(0);
  expect(w.messages).toHaveLength(0);
});
test("an automatic plan withdrawn during rendering leaves no delivery intent or notification", async () => {
  const w = await automaticWorld();
  const result = await runReview(["card-news-tick"], { ...w.generator, card: async (...args) => {
    const card = await w.generator.card!(...args);
    await writeAutomaticCardPreviewPolicy(w.dataDir, w.runtime.account, false);
    return card;
  } });
  expect(result.value).toMatchObject({ status: "generated", notification: { status: "refused", reason: "scheduled_preview_disabled" } });
  expect((await w.queue.read()).requests[0]).toMatchObject({ status: "done", reason: "scheduled_preview_disabled" });
  expect((await w.store.read()).drafts[0]?.ownerReview?.delivery).toBeUndefined();
  expect(w.albums).toHaveLength(0);
  expect(w.messages).toHaveLength(0);
});
test("second tick and a restarted CLI read the same durable daily reservation", async () => {
  const world = await automaticWorld();
  await world.tick();
  world.clock.now += 60_000;
  await world.tick();
  await runReview(["card-news-tick"], { ...world.generator });
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests).toHaveLength(1);
  expect(world.albums).toHaveLength(1);
});
test("concurrent ticks share the real account lock and never reserve two automatic requests", async () => {
  const world = await automaticWorld();
  await Promise.all([world.tick(), runReview(["card-news-tick"], { ...world.generator })]);
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests).toHaveLength(1);
});
test("the next KST day admits a new request only after its own 11:00 slot", async () => {
  const world = await automaticWorld();
  await world.tick();
  world.clock.now = Date.parse("2026-11-13T15:00:00Z"); // November 14 midnight KST.
  await world.tick();
  expect((await world.queue.read()).requests).toHaveLength(1);
  world.clock.now = Date.parse("2026-11-14T11:00:00+09:00");
  await runReview(["card-news-tick"], { ...world.generator });
  expect((await world.queue.read()).requests.map(request => request.id)).toEqual([
    "card-auto-2026-11-13-1", "card-auto-2026-11-14-1",
  ]);
  expect(world.modelCalls()).toBe(2);
});
test("fixed slots retry once, then card refill runs every 30 minutes through 23:30", async () => {
  const world = await automaticWorld();
  expect(CARD_AUTO_SLOT_KST_HOURS).toEqual([11, 15, 17]);
  world.fail("no_qualifying_topic");
  for (const [slot, hour] of CARD_AUTO_SLOT_KST_HOURS.entries()) {
    world.clock.now = Date.parse(`2026-11-13T${hour}:00:00+09:00`);
    await world.tick();
    expect(world.modelCalls()).toBe(slot * CARD_AUTO_MAX_ATTEMPTS + 1);
    world.clock.now += CARD_AUTO_RETRY_DELAY_MS - 1;
    await world.tick();
    expect(world.modelCalls()).toBe(slot * CARD_AUTO_MAX_ATTEMPTS + 1);
    world.clock.now++;
    await runReview(["card-news-tick"], { ...world.generator });
    expect(world.modelCalls()).toBe((slot + 1) * CARD_AUTO_MAX_ATTEMPTS);
  }
  const refill = Date.parse("2026-11-13T18:00:00+09:00");
  for (let n = 0; n < 12; n++) {
    world.clock.now = refill + n * CARD_AUTO_RETRY_DELAY_MS - 1;
    await world.tick();
    expect(world.modelCalls()).toBe(6 + n);
    world.clock.now++;
    await world.tick();
    expect(world.modelCalls()).toBe(7 + n);
  }
  world.clock.now = Date.parse("2026-11-13T23:59:59+09:00");
  await world.tick();
  expect(world.modelCalls()).toBe(18);
  expect((await world.queue.read()).requests.map(request => request.id)).toEqual([
    "card-auto-2026-11-13-1", "card-auto-2026-11-13-2", "card-auto-2026-11-13-3", "card-auto-2026-11-13-4",
    "card-auto-2026-11-13-5", "card-auto-2026-11-13-6",
    ...Array.from({ length: 12 }, (_, i) => `card-auto-2026-11-13-${7 + i}`),
  ]);
  world.clock.now = Date.parse("2026-11-14T11:00:00+09:00");
  await world.tick();
  expect(world.modelCalls()).toBe(19);
});
test("a recovered evening refill stores one preview and suppresses later refills", async () => {
  const world = await automaticWorld();
  world.clock.now = Date.parse("2026-11-13T18:00:00+09:00");
  world.fail("no_qualifying_topic");
  await world.tick();
  world.fail(null);
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  expect((await world.tick()).value.status).toBe("offered");
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  expect((await world.tick()).value).toEqual({ status: "no_action", reason: "no_card_request" });
  expect(world.albums).toHaveLength(1);
  expect((await world.store.read()).drafts.map(draft => draft.cardCandidate?.requestId)).toEqual(["card-auto-2026-11-13-8"]);
});
test.each([false, true])("a refill ID dispatches at most once, including a lost publication acknowledgement: %s", async lost => {
  const world = await automaticWorld(), network = carouselNetwork(world, lost);
  await appendFile(world.envPath, "SNS_CARD_AUTO_PUBLISH=true\n");
  const ports = { ...world.ports, fetch: network.fetch, publishTransport: "graph" as const };
  world.clock.now = Date.parse("2026-11-13T18:00:00+09:00");
  expect((await world.tick()).value.status).toBe("offered");
  const [draft] = (await world.store.read()).drafts;
  expect(draft?.cardCandidate?.requestId).toBe("card-auto-2026-11-13-7");
  if (!draft) throw new Error("missing refill draft");
  expect((await executeGraphAutomaticCard(draft.id, ports)).status).toBe(lost ? "uncertain" : "published");
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  expect((await world.tick()).value.status).toBe("no_action");
  expect((await executeGraphAutomaticCard(draft.id, ports)).status).toBe(lost ? "unresolved" : "already_published");
  expect(network.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(1);
});
test("the 17:00 slot generates card-auto-5 when both earlier slots and their retries failed", async () => {
  const world = await automaticWorld();
  world.fail("no_qualifying_topic");
  for (const [hour, calls] of [[11, 1], [15, 3]] as const) {
    world.clock.now = Date.parse(`2026-11-13T${hour}:00:00+09:00`);
    await world.tick();
    world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
    await world.tick();
    expect(world.modelCalls()).toBe(calls + 1);
  }
  world.fail(null);
  world.clock.now = Date.parse("2026-11-13T17:00:00+09:00");
  expect((await world.tick()).value.status).toBe("offered");
  expect(world.modelCalls()).toBe(5);
  expect((await world.queue.read()).requests.at(-1)).toMatchObject({ id: "card-auto-2026-11-13-5", status: "done", reason: null });
  expect((await world.store.read()).drafts.map(draft => draft.cardCandidate!.requestId)).toEqual(["card-auto-2026-11-13-5"]);
});
test("the 17:00 slot is only a backup: a card already waiting records card_daily_covered without generating", async () => {
  const world = await automaticWorld();
  expect((await world.tick()).value.status).toBe("offered");
  world.clock.now = Date.parse("2026-11-13T15:00:00+09:00");
  await world.tick();
  world.clock.now = Date.parse("2026-11-13T17:00:00+09:00");
  expect((await world.tick()).value).toEqual({ status: "no_action", reason: "no_card_request" });
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests.map(request => [request.id, request.status, request.reason])).toEqual([
    ["card-auto-2026-11-13-1", "done", null], ["card-auto-2026-11-13-3", "done", "card_daily_covered"],
    ["card-auto-2026-11-13-5", "done", "card_daily_covered"],
  ]);
});
test("a failed request stores its step and elapsed time next to the reason, and records without detail still parse", async () => {
  const world = await automaticWorld();
  world.fail("no_qualifying_topic");
  await world.tick();
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  world.fail("invalid_hook");
  await world.tick();
  const state = await world.queue.read();
  expect(state.requests).toMatchObject([
    { id: "card-auto-2026-11-13-1", status: "failed", reason: "no_qualifying_topic", detail: { step: "topic_selection", elapsedMs: 0 } },
    { id: "card-auto-2026-11-13-2", status: "failed", reason: "invalid_hook", detail: { step: "generate", elapsedMs: 0 } },
  ]);
  const old: CardRequest = { id: "card-auto-2026-11-13-1", requestedAt: new Date(START).toISOString(), source: "auto",
    requesterId: "auto", status: "failed", reason: "no_qualifying_topic" };
  const parse = (request: object) => parseCardRequests(JSON.stringify({ ...state, requests: [request] }), state.binding);
  expect(parse(old).requests).toEqual([old]);
  const exclusions = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`reason_${String.fromCharCode(97 + index)}`, index]));
  expect(parse({ ...old, detail: { step: "topic_selection", elapsedMs: 5, exclusions } }).requests).toHaveLength(1);
  for (const detail of [{ step: "Not A Token" }, { step: "generate", elapsedMs: -1 }, { step: "generate", extra: 1 },
    { step: "topic_selection", exclusions: { ...exclusions, reason_u: 1 } }, { step: "topic_selection", exclusions: { "Bad Key": 1 } }])
    expect(() => parse({ ...old, detail })).toThrow();
});
test("coverage stops backups and an owner rejection stops both backups and evening refills", async () => {
  const world = await automaticWorld();
  expect((await world.tick()).value.status).toBe("offered");
  world.clock.now = Date.parse("2026-11-13T15:00:00+09:00");
  expect((await world.tick()).value).toEqual({ status: "no_action", reason: "no_card_request" });
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  await world.tick();
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests.map(request => [request.id, request.status, request.reason])).toEqual([
    ["card-auto-2026-11-13-1", "done", null], ["card-auto-2026-11-13-3", "done", "card_daily_covered"],
  ]);

  const other = await automaticWorld();
  expect((await other.tick()).value.status).toBe("offered");
  const offered = (await other.store.read()).drafts[0]!;
  expect((await other.poll({ update_id: 2, callback_query: { id: "automatic-reject", from: { id: 555 },
    data: callbackData("reject", offered.id, offered.ownerReview!.contentHash),
    message: { message_id: offered.ownerReview!.delivery!.messageId, chat: { id: -123 }, message_thread_id: 42 } } })).value)
    .toMatchObject({ status: "polled", decisions: [{ status: "rejected" }] });
  other.clock.now = Date.parse("2026-11-13T15:00:00+09:00");
  expect((await other.tick()).value.status).toBe("no_action");
  other.clock.now = Date.parse("2026-11-13T18:00:00+09:00");
  expect((await other.tick()).value.status).toBe("no_action");
  expect(other.modelCalls()).toBe(1);
  expect((await other.store.read()).drafts.map(draft => draft.cardCandidate!.requestId))
    .toEqual(["card-auto-2026-11-13-1"]);
});
test("a late failed automatic request does not carry its retry into tomorrow", async () => {
  const world = await automaticWorld();
  // Late enough that the retry delay ends after midnight KST.
  world.clock.now = Date.parse("2026-11-13T23:30:00+09:00");
  world.fail("no_qualifying_topic");
  await world.tick();
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  await world.tick();
  expect((await world.queue.read()).requests).toHaveLength(1);
  expect(world.modelCalls()).toBe(1);
});
test("owner requests do not consume the automatic slot and remain usable after it", async () => {
  const world = await automaticWorld();
  world.clock.now -= 60_000;
  await world.poll(text(1));
  await world.tick();
  world.clock.now += 60_000;
  await world.tick();
  await world.poll(press(2));
  await world.tick();
  expect((await world.queue.read()).requests.map(request => [request.source, request.status])).toEqual([
    ["text", "done"], ["auto", "done"], ["button", "done"],
  ]);
  expect(world.modelCalls()).toBe(3);
});
test("turning off the trusted flag skips pending automatic work but processes owner requests", async () => {
  const world = await automaticWorld();
  await world.poll(text(1));
  await world.tick(); // Enqueue the auto request while serving the earlier owner request.
  expect((await world.queue.read()).requests.at(-1)!.status).toBe("pending");
  await writeFile(world.envPath, (await readFile(world.envPath, "utf8")).replace("SNS_CARD_AUTO_DAILY=true", "SNS_CARD_AUTO_DAILY=false"));
  await world.poll(text(2));
  await world.tick();
  expect(world.modelCalls()).toBe(2);
  expect((await world.queue.read()).requests.map(request => request.status)).toEqual(["done", "pending", "done"]);
});
test("an interrupted automatic claim never authorizes a retry", async () => {
  const world = await automaticWorld();
  await world.poll(text(1));
  await world.tick();
  const state = await world.queue.read();
  await world.store.lock();
  try { await world.queue.save({ ...state, requests: state.requests.map(request => request.source === "auto"
    ? { ...request, status: "claimed" } : request) }); }
  finally { await world.store.unlock(); }
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  await world.tick();
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests).toHaveLength(2);
});
test("the 15:00 slot generates even when the 11:00 request remains claimed", async () => {
  const world = await automaticWorld();
  const state = await world.queue.read();
  expect(await world.store.lock()).toBe(true);
  try {
    await world.queue.save({ ...state, requests: [{ id: "card-auto-2026-11-13-1",
      requestedAt: new Date(world.clock.now).toISOString(), source: "auto", requesterId: "auto",
      status: "claimed", reason: null }] });
  } finally { await world.store.unlock(); }
  world.clock.now = Date.parse("2026-11-13T14:59:59+09:00");
  expect((await world.tick()).value.status).toBe("no_action");
  world.clock.now += 1000;
  expect((await world.tick()).value.status).toBe("offered");
  expect((await world.queue.read()).requests).toMatchObject([
    { id: "card-auto-2026-11-13-1", status: "failed", reason: "claim_expired" },
    { id: "card-auto-2026-11-13-3", status: "done" },
  ]);
  expect((await world.store.read()).drafts[0]!.cardCandidate!.requestId).toBe("card-auto-2026-11-13-3");
  expect(world.modelCalls()).toBe(1);
});
test("a successful delayed retry produces only one candidate for its automatic slot", async () => {
  const world = await automaticWorld();
  world.fail("no_qualifying_topic");
  await world.tick();
  world.fail(null);
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  expect((await world.tick()).value.status).toBe("offered");
  world.clock.now += 30 * 60_000;
  await world.tick();
  expect(world.modelCalls()).toBe(2);
  expect(world.albums).toHaveLength(1);
  expect((await world.store.read()).drafts).toHaveLength(1);
  expect((await world.queue.read()).requests.map(request => request.status)).toEqual(["failed", "done"]);
});
test("a stored automatic candidate prevents a retry even if request settlement records failure", async () => {
  const world = await automaticWorld();
  await world.tick();
  const state = await world.queue.read();
  await world.store.lock();
  try { await world.queue.save({ ...state, requests: state.requests.map(request =>
    ({ ...request, status: "failed", reason: "operation_failed" })) }); }
  finally { await world.store.unlock(); }
  world.clock.now += CARD_AUTO_RETRY_DELAY_MS;
  await world.tick();
  expect(world.modelCalls()).toBe(1);
  expect((await world.queue.read()).requests).toHaveLength(1);
});
test("automatic request parsing binds its date attempt and non-owner origin", async () => {
  const world = await automaticWorld();
  await world.tick();
  const state = await world.queue.read(), request = state.requests[0]!;
  for (const number of [3, 4, 5, 6, 7, 18]) {
    const extended = { ...state, requests: [{ ...request, id: `card-auto-2026-11-13-${number}` }] };
    expect(parseCardRequests(JSON.stringify(extended), state.binding)).toEqual(extended);
  }
  for (const update of [{ id: "card-auto-2026-11-14-1" }, { id: "card-auto-2026-11-13-07" },
    { source: "text" }, { requesterId: "555" }])
    expect(() => parseCardRequests(JSON.stringify({ ...state, requests: [{ ...request, ...update }] }), state.binding))
      .toThrow("Invalid card request state");
});

test.each(["busy", "offered", "generation_failed"] as const)(
  "a %s result waits for the account lock before settling its claim", async status => {
  const dir = await createTempDir("card-busy-");
  try {
    const runtime = { account: { namespace: "app", id: "111", username: "u", browserUserId: "222" } as const,
      ownerUserIds: ["555"], chatId: "-123", cardThreadId: 42 };
    const queue = cardRequests(dir, runtime);
    await queue.save({ ...await queue.read(), requests: [{ id: "card-7", requestedAt: new Date(START).toISOString(),
      source: "text", requesterId: "555", status: "pending", reason: null }] });
    const store = createNormalPostStore(dir, runtime.account.id), concurrent = createNormalPostStore(dir, runtime.account.id);
    const waits: number[] = [];
    const result = await processCardRequest({ queue, store, runtime, now: () => START,
      telegram: { token: "x", expectedBotUsername: "b", chatId: "-123", threadId: 42 },
      transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: true,
        result: { message_id: 1, chat: { id: -123 }, message_thread_id: 42 } }) },
      sleep: async milliseconds => { waits.push(milliseconds); await concurrent.unlock(); },
      generate: async () => {
        expect(await concurrent.lock()).toBe(true);
        switch (status) {
          case "busy": return { status: "busy" };
          case "offered": return { status: "offered", candidateId: "fixture", contentHash: "fixture", messageId: 1, method: "sendMediaGroup" };
          case "generation_failed": return { status: "generation_failed", kind: "photo", stage: "card-news", reason: "operation_failed" };
        }
      } });
    expect(result.status).toBe(status);
    expect(waits).toEqual([500]);
    expect((await queue.read()).requests[0]).toMatchObject({ id: "card-7",
      status: status === "busy" ? "pending" : status === "offered" ? "done" : "failed",
      reason: status === "generation_failed" ? "operation_failed" : null });
  } finally { await removeTempDir(dir); }
});

test("request-card appends one owner request, rejects bad topics and the tick generates it from the named topic", async () => {
  const world = await requestWorld();
  for (const bad of ["a", "x".repeat(41), "ai\n안경", " "]) {
    expect(await runReview(["request-card", "--topic", bad], world.generator)).toEqual({ code: 1, value: { status: "error", reason: "invalid_arguments" } });
  }
  expect((await runReview(["request-card"], world.generator)).code).toBe(1);
  expect((await world.queue.read()).requests).toEqual([]);
  const first = await runReview(["request-card", "--topic", " ai안경 "], world.generator);
  expect(first).toEqual({ code: 0, value: { status: "requested", requestId: "card-owner-2026-11-13-1", topic: "ai안경" } });
  expect((await world.queue.read()).requests).toEqual([{ id: "card-owner-2026-11-13-1", requestedAt: new Date(START).toISOString(),
    source: "owner", requesterId: "owner", topic: "ai안경", status: "pending", reason: null }]);
  expect((await runReview(["request-card", "--topic", "ai안경"], world.generator)).value).toMatchObject({ requestId: "card-owner-2026-11-13-2" });
  expect(world.modelCalls()).toBe(0);
  const topics: (string | undefined)[] = [];
  const generator = { ...world.generator, card: async (config: { requestedTopic?: string }, previous: readonly string[]) => {
    topics.push(config.requestedTopic);
    return world.generator.card!(config as never, previous);
  } };
  expect((await runReview(["card-news-tick"], generator)).value.status).toBe("offered");
  expect(topics).toEqual(["ai안경"]);
  const draft = (await world.store.read()).drafts[0]!;
  expect(draft.cardCandidate!.requestId).toBe("card-owner-2026-11-13-1");
  expect("autoPublish" in draft).toBe(false);
  expect(draft.ownerReview!.approval).toBeUndefined();
  expect((await world.queue.read()).requests.map(request => request.status)).toEqual(["done", "pending"]);
});
test("a sixth owner request in one KST day is refused without a new entry", async () => {
  const world = await requestWorld();
  for (let index = 1; index <= 5; index++)
    expect((await runReview(["request-card", "--topic", "ai안경"], world.generator)).value).toMatchObject({ status: "requested" });
  const sixth = await runReview(["request-card", "--topic", "ai안경"], world.generator);
  expect(sixth).toEqual({ code: 1, value: { status: "refused", reason: "owner_requests_exhausted" } });
  expect((await world.queue.read()).requests).toHaveLength(5);
});

test("request-card waits out a briefly held account lock and appends exactly one request", async () => {
  const world = await requestWorld();
  expect(await world.store.lock()).toBe(true);
  const waits: number[] = [];
  const sleep = async (milliseconds: number) => { waits.push(milliseconds); if (waits.length === 3) await world.store.unlock(); };
  const result = await runReview(["request-card", "--topic", "ai안경"], { ...world.generator, sleep });
  expect(result).toEqual({ code: 0, value: { status: "requested", requestId: "card-owner-2026-11-13-1", topic: "ai안경" } });
  expect(waits).toEqual([500, 500, 500]);
  expect((await world.queue.read()).requests).toHaveLength(1);
  expect(await world.store.lock()).toBe(true);
});
test("request-card returns busy after the bounded wait when the lock never frees and appends nothing", async () => {
  const world = await requestWorld();
  expect(await world.store.lock()).toBe(true);
  const waits: number[] = [];
  const result = await runReview(["request-card", "--topic", "ai안경"], { ...world.generator, sleep: async milliseconds => { waits.push(milliseconds); } });
  expect(result).toEqual({ code: 75, value: { status: "busy" } });
  expect(waits.reduce((sum, ms) => sum + ms, 0)).toBe(60_000);
  expect((await world.queue.read()).requests).toEqual([]);
});
