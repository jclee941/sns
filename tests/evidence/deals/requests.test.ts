import { expect, test } from "bun:test";
import { dealRequestInput, dealDailyEnabled, acceptDealRequest, processDealRequest, dealRequests, requestOwnerDeal } from "../../../src/review/deal-requests";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { atomicDealJson, dealCandidateValid, dealSlideCount, readDealBatch, saveDealBatch } from "../../../src/content/deal-source";
import { ACCOUNT, NOW, temporary, batch, dealWorld, product } from "./fixture";
import { dealCopy } from "../../../src/content/deal-card";
import { syntheticBackground } from "../card-news/fixture";
import { runReview, type ReviewCliPorts } from "../../../src/review/review-cli";
import { graphWorld } from "../approved-graph/fixture";
import { readEnv } from "../../../src/config/env";
import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeAutomaticCardPreviewPolicy } from "../../../src/review/card-auto-preview";
import { dealCarriedOver, dealOwnerRequest, dealGrantedRequest } from "../../../src/content/deal-publication-policy";
import { rejectReviewCandidate } from "../../../src/review/review";
import { cardPublicationDay } from "../../../src/content/card-news-policy";

/** 19:30 KST: the automatic deal is generated only from a batch collected at or after 19:00. */
const EVENING = Date.parse("2026-11-15T19:30:00+09:00");
const qualifiedBatch = (extra: Parameters<typeof batch>[1] = {}) => {
  const base = batch(ACCOUNT.id, extra);
  return { ...base, products: base.products.map(item => item.salePrice >= 15000 ? item : { ...item, salePrice: 20000 }) };
};
const evening = () => qualifiedBatch({ observedAt: new Date(EVENING).toISOString() });
const update = (text: string, id = 1, owner = 555) => ({ update_id: id, message: { text,
  from: { id: owner }, chat: { id: -123 }, message_thread_id: 42 } });
const runtime = { account: ACCOUNT, ownerUserIds: ["555"], chatId: "-123", threadId: 5, cardThreadId: 42 };
const telegram = { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 };
test("deal command parsing accepts the exact command and configured bot only", () => {
  for (const text of ["/deal", " /deal ", "/deal@synthetic_bot", "/deal@SYNTHETIC_BOT"])
    expect(dealRequestInput(update(text), "synthetic_bot")).toMatchObject({ id: "deal-1", requesterId: "555" });
  for (const text of ["/deal@other_bot", "/deal today", "/deals", "deal", "/deal@synthetic_bot@x"])
    expect(dealRequestInput(update(text), "synthetic_bot")).toBeNull();
});
test("ambient configuration cannot grant daily deal generation", () => {
  expect(dealDailyEnabled({}, { SNS_DEAL_DAILY: "true" })).toBe(false);
  expect(dealDailyEnabled({ SNS_DEAL_DAILY: "true" }, {})).toBe(true);
  expect(dealDailyEnabled({ SNS_DEAL_DAILY: "true" }, { SNS_DEAL_DAILY: "false" })).toBe(false);
});
test("owner topic request is durable, deduplicated and independently daily limited", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id), sent: string[] = [];
  const transport = { timeoutMs: 1000, fetch: async (url: string, init: RequestInit) => {
    if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
    if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
    sent.push(String(init.body)); return Response.json({ ok: true, result: { message_id: 10, chat: { id: -123 }, message_thread_id: 42 } });
  } };
  const options = { dataDir, store, runtime, telegram, transport, now: NOW, enabled: true };
  await store.lock();
  try {
    await acceptDealRequest(update("/deal"), options);
    await acceptDealRequest(update("/deal"), options);
    await acceptDealRequest(update("/deal", 2), options);
    await acceptDealRequest(update("/deal", 3, 666), options);
  } finally { await store.unlock(); }
  const state = await dealRequests(dataDir, runtime).read();
  expect(state).toHaveLength(2);
  expect(state[0]!.status).toBe("pending");
  expect(state[1]!.reason).toBe("deal_daily_generated");
  expect(sent).toHaveLength(2);
});
test("daily generation queues once and never fabricates owner approval", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id);
  const generated: string[] = [];
  const options = { dataDir, store, runtime, telegram, now: () => EVENING, automaticDaily: true,
    transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
    generate: async (id: string) => { generated.push(id); return { status: "offered" as const, candidateId: "fixture",
      contentHash: "fixture", messageId: 99, method: "sendMediaGroup" }; } };
  expect(await processDealRequest(options)).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(await dealRequests(dataDir, runtime).read()).toEqual([]);
  for (const candidate of [
    batch(ACCOUNT.id, { observedAt: new Date(EVENING + 1).toISOString() }),
    batch(ACCOUNT.id, { observedAt: new Date(EVENING - 6 * 3_600_000 - 1).toISOString() }),
    // 2026-11-22: a morning batch's prices had moved by 19:50, so only the evening collection becomes the 20:00 deal.
    batch(ACCOUNT.id, { observedAt: new Date(Date.parse("2026-11-15T10:14:00+09:00")).toISOString() }),
    batch(ACCOUNT.id, { status: "consumed", draftId: "review-eunji-2026-11-15-abcdef123456" }),
  ]) {
    await saveDealBatch(dataDir, candidate);
    expect(await processDealRequest(options)).toEqual({ status: "no_action", reason: "no_deal_request" });
    expect(await dealRequests(dataDir, runtime).read()).toEqual([]);
  }
  // Shortly after KST midnight, the previous evening's batch is inside six hours but belongs to another day.
  const midnight = Date.parse(`${cardPublicationDay(NOW)}T00:00:00+09:00`);
  await saveDealBatch(dataDir, batch(ACCOUNT.id, { batchId: "deal-2026-11-14-1", observedAt: new Date(midnight - 60_000).toISOString() }));
  expect(await processDealRequest({ ...options, now: () => midnight })).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(await dealRequests(dataDir, runtime).read()).toEqual([]);
  await saveDealBatch(dataDir, evening());
  expect((await processDealRequest(options)).status).toBe("offered");
  expect(await processDealRequest(options)).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(generated).toEqual(["deal-auto-2026-11-15-s3"]);
  expect((await dealRequests(dataDir, runtime).read())[0]!.status).toBe("done");
  expect((await store.read()).drafts).toHaveLength(0);
});
test("owner deal ids are current-day only and share the deal grant parser", () => {
  expect(dealOwnerRequest("deal-owner-2026-11-15-1", NOW)).toBe(true);
  expect(dealGrantedRequest("deal-owner-2026-11-15-5", NOW)).toBe(true);
  for (const id of ["deal-owner-2026-11-15-6", "deal-owner-2026-11-14-1", "deal-123"])
    expect(dealGrantedRequest(id, NOW)).toBe(false);
  const candidate = { batchId: batch().batchId, observedAt: batch().observedAt, products: batch().products };
  for (const requestId of ["deal-owner-2026-11-15-1", "deal-owner-2026-11-15-5", "deal-auto-2026-11-15",
    "deal-auto-2026-11-15-r1", "deal-auto-2026-11-15-r2", "deal-123"])
    expect(dealCandidateValid({ ...candidate, requestId })).toBe(true);
  for (const requestId of ["deal-owner-2026-11-15-0", "deal-owner-2026-11-15-6", "deal-owner-2026-11-15-01",
    "deal-owner-2026-11-15", "deal-owner-2026-11-15-x"])
    expect(dealCandidateValid({ ...candidate, requestId })).toBe(false);
});
test.each([false, true])("request-deal queues once and the minute tick drains only its lane, dedicated lane %s", async dedicated => {
  const world = await graphWorld();
  await appendFile(world.envPath, "SNS_OPERATION_MODE=review\nSNS_DEAL_ENABLED=true\nSNS_CARD_REVIEW_THREAD_ID=42\nSNS_REVIEW_THREAD_ID=5\n");
  await saveDealBatch(world.dataDir, qualifiedBatch());
  await writeAutomaticCardPreviewPolicy(world.dataDir, ACCOUNT, false, true);
  const anchors: string[] = [];
  let sequence = 100, renders = 0;
  const ports: ReviewCliPorts = {
    dataDir: world.dataDir, ambient: {}, environment: () => readEnv(world.envPath),
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: telegram.token,
      SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot", SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5" }),
    now: () => new Date(NOW), attemptId: () => "owner-deal-preview",
    content: () => { throw new Error("no ordinary content"); },
    deal: async (products, batchId) => {
      renders++;
      return { copy: dealCopy(products, batchId), images: Array.from({ length: dealSlideCount(products.length) }, (_, index) =>
        ({ bytes: syntheticBackground(index), backgroundSha256: String(index).repeat(64) })) };
    },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      if (url.endsWith("/sendMediaGroup")) {
        const media: unknown[] = JSON.parse(String(init.body instanceof FormData ? init.body.get("media") : JSON.parse(String(init.body)).media));
        return Response.json({ ok: true,
          result: media.map(() => ({ message_id: ++sequence, chat: { id: -123 },
            message_thread_id: 42, media_group_id: "owner-deal-album", photo: [{ file_id: "fixture" }] })) });
      }
      anchors.push(String(init.body));
      return Response.json({ ok: true, result: { message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42 } });
    } },
  };
  if (dedicated) {
    const marker = join(world.root, "deal-generate.enabled");
    await writeFile(marker, "");
    await appendFile(world.envPath, `SNS_DEAL_LANE_MARKER=${marker}\nSNS_CARD_NEWS_ENABLED=true\n`);
  }
  for (const args of [["request-deal", "extra"], ["request-deal", "--topic", "anything"]])
    expect((await runReview(args, ports)).value).toEqual({ status: "error", reason: "invalid_arguments" });
  expect(await runReview(["request-deal"], ports)).toEqual({ code: 0,
    value: { status: "requested", requestId: "deal-owner-2026-11-15-1" } });
  expect(renders).toBe(0);
  expect(await runReview(["request-deal"], ports)).toEqual({ code: 1,
    value: { status: "refused", reason: "deal_daily_generated" } });
  if (dedicated) {
    expect((await runReview(["card-news-tick"], ports)).value).toEqual({ status: "no_action", reason: "no_card_request" });
    expect(renders).toBe(0);
    for (const args of [["deal-tick", "extra"], ["deal-tick", "--kind", "deal"]])
      expect((await runReview(args, ports)).value).toEqual({ status: "error", reason: "invalid_arguments" });
  }
  const verb = dedicated ? "deal-tick" : "card-news-tick";
  expect((await runReview([verb], ports)).value.status).toBe("offered");
  expect(renders).toBe(1);
  const draft = (await world.store.read()).drafts.find(draft => draft.dealCandidate !== undefined)!;
  expect(draft.dealCandidate!.requestId).toBe("deal-owner-2026-11-15-1");
  expect(draft.dealCandidate!.batchId).toBe(batch().batchId);
  expect(draft.ownerReview!.approval).toBeUndefined();
  expect(JSON.parse(anchors[0]!).text).toContain("바로 자동 게시");
  expect((await dealRequests(world.dataDir, runtime).read())[0]!.status).toBe("done");
  expect((await runReview([verb], ports)).value).toEqual({ status: "no_action", reason: "no_deal_request" });
});
test.each(["published", "publishing"] as const)("request-deal refuses today's third %s deal even when generated yesterday", async status => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  const at = new Date(NOW).toISOString();
  await store.lock();
  try {
    for (const index of [1, 2, 3]) {
      await store.save({ id: `prior-day-deal-${index}`, createdAt: new Date(NOW - 86_400_000).toISOString(), kind: "normal",
        persona: "eunji", normalTheme: "coupang-deal", main: `prior ${index}`, reply: "", links: [], images: [], status,
        dealCandidate: { batchId: batch().batchId, observedAt: batch().observedAt, products: batch().products },
        mainAttemptedAt: at, ...(status === "published" ? { publishedAt: at } : {}) });
    }
  } finally { await store.unlock(); }
  expect(await requestOwnerDeal(queue, store, NOW)).toEqual({ status: "refused", reason: "daily_cap_reached" });
  expect(await queue.read()).toEqual([]);
});

test("automatic deal retries stay 30 minutes apart through 23:30 and retain their grant", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id);
  await saveDealBatch(dataDir, evening());
  const generated: string[] = [];
  let now = EVENING;
  const options = { dataDir, store, runtime, telegram, now: () => now, automaticDaily: true,
    transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
    generate: async (id: string) => {
      generated.push(id);
      return { status: "generation_failed" as const, kind: "photo" as const, stage: "deal", reason: "deal_render_failed" };
    } };
  for (let n = 0; n <= 8; n++) {
    if (n > 0) {
      now = EVENING + n * 30 * 60_000 - 1;
      await processDealRequest(options);
      expect(generated).toHaveLength(n);
      now++;
    }
    await processDealRequest(options);
    expect(generated).toHaveLength(n + 1);
  }
  now += 30 * 60_000 - 1;
  await processDealRequest(options);
  expect(generated).toEqual(["deal-auto-2026-11-15-s3", ...Array.from({ length: 8 }, (_, i) => `deal-auto-2026-11-15-s3-r${i + 1}`)]);
  for (const id of generated) {
    expect(dealGrantedRequest(id, NOW)).toBe(true);
    expect(dealCandidateValid({ ...batch(), requestId: id })).toBe(true);
  }
  for (const id of ["deal-auto-2026-11-15-r0", "deal-auto-2026-11-15-r03", "deal-auto-2026-11-14-r1"]) {
    expect(dealGrantedRequest(id, NOW)).toBe(false);
    if (!id.includes("11-14")) expect(dealCandidateValid({ ...batch(), requestId: id })).toBe(false);
  }
});

test.each([false, true])("a 45-minute expired claim gets a new id and one topic notice, legacy timestamp %s", async legacy => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  const expiredAt = new Date(EVENING - 45 * 60_000).toISOString();
  await queue.save([{ id: "deal-auto-2026-11-15-s3", at: legacy ? expiredAt : new Date(EVENING - 60 * 60_000).toISOString(),
    status: "claimed", reason: null, ...(legacy ? {} : { claimedAt: expiredAt }) }]);
  await saveDealBatch(dataDir, evening());
  const notices: Record<string, unknown>[] = [], ids: string[] = [];
  const options = { dataDir, store, runtime, telegram, now: () => EVENING, automaticDaily: true,
    transport: { timeoutMs: 1000, fetch: async (url: string, init: RequestInit) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      notices.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, result: { message_id: 10, chat: { id: -123 }, message_thread_id: 42 } });
    } },
    generate: async (id: string) => { ids.push(id); return { status: "offered" as const, candidateId: "fixture",
      contentHash: "fixture", messageId: 99, method: "sendMediaGroup" }; } };
  await processDealRequest(options);
  await processDealRequest(options);
  expect(ids).toEqual(["deal-auto-2026-11-15-s3-r1"]);
  expect(await queue.read()).toMatchObject([{ status: "failed", reason: "claim_expired" },
    { id: ids[0], status: "done", claimedAt: new Date(EVENING).toISOString() }]);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ chat_id: -123, message_thread_id: 42 });
  expect(String(notices[0]!.text)).toContain("특가 생성 대기 시간이 만료됐어요.\n\n• 상태: 생성하지 못했어요.\n• 다음: 새 요청으로 다시 시도해요.");
});

test("claim expiry cannot replay a stored candidate", async () => {
  const { dataDir, store } = await dealWorld(false, true), queue = dealRequests(dataDir, runtime);
  const id = "deal-auto-2026-11-15", at = new Date(NOW - 46 * 60_000).toISOString();
  await queue.save([{ id, at, claimedAt: at, status: "claimed", reason: null }]);
  await saveDealBatch(dataDir, evening());
  expect(await processDealRequest({ dataDir, store, runtime, telegram, now: () => EVENING, automaticDaily: true,
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("no notice or second preview"); } },
    generate: async () => { throw new Error("must not replay"); } })).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(await queue.read()).toMatchObject([{ id, status: "claimed" }]);
});

test("claim and settlement wait out short lock holders with a bounded injected clock", async () => {
  const dataDir = await temporary(), realStore = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  await queue.save([{ id: "deal-1", at: new Date(NOW).toISOString(), status: "pending", reason: null }]);
  let lockedUntil = 750, elapsed = 0, calls = 0;
  const store = { ...realStore, lock: async () => { calls++; return elapsed >= lockedUntil && await realStore.lock(); } };
  expect((await processDealRequest({ dataDir, store, runtime, telegram, now: () => NOW, automaticDaily: false,
    sleep: async ms => { elapsed += ms; }, transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
    generate: async () => { lockedUntil = elapsed + 1500; return { status: "offered", candidateId: "fixture",
      contentHash: "fixture", messageId: 99, method: "sendMediaGroup" }; } })).status).toBe("offered");
  expect(elapsed).toBe(2250);
  expect(calls).toBe(8);
  expect(await queue.read()).toMatchObject([{ status: "done" }]);
  const quietStore = { ...realStore, lock: async () => { throw new Error("quiet tick must not lock"); } };
  expect(await processDealRequest({ dataDir, store: quietStore, runtime, telegram, now: () => NOW, automaticDaily: false,
    transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
    generate: async () => { throw new Error("quiet tick must not generate"); } })).toEqual({ status: "no_action", reason: "no_deal_request" });
});

test("the owner queue admits a replacement for a rejected generated deal", async () => {
  const world = await dealWorld(false, true), queue = dealRequests(world.dataDir, runtime);
  await queue.save([{ id: world.draft.dealCandidate!.requestId!, at: new Date(NOW).toISOString(), status: "done", reason: null }]);
  expect(await requestOwnerDeal(queue, world.store, NOW)).toEqual({ status: "refused", reason: "deal_daily_generated" });
  const rejected = rejectReviewCandidate(world.draft, { contentHash: world.draft.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "reject-auto", text: "거절", at: new Date(NOW).toISOString(),
      userId: "555", chatId: "-123", threadId: 42, callback: { queryId: "reject-auto", previewMessageId: 99 } } });
  await world.store.lock();
  try { await world.store.save(rejected, world.draft); } finally { await world.store.unlock(); }
  await saveDealBatch(world.dataDir, evening());
  expect(await processDealRequest({ dataDir: world.dataDir, store: world.store, runtime, telegram,
    now: () => EVENING, automaticDaily: true, transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
    generate: async () => { throw new Error("automatic refill must respect rejection"); } }))
    .toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(await requestOwnerDeal(queue, world.store, NOW)).toEqual({ status: "requested", requestId: "deal-owner-2026-11-15-1" });
});

// 2026-11-24: the 19:18 automatic deal failed its Coupang price check, yet the operator request still refused deal_daily_generated.
test("the operator request admits a replacement for a generated deal whose price check found a change", async () => {
  const world = await dealWorld(false, true), queue = dealRequests(world.dataDir, runtime);
  await queue.save([{ id: world.draft.dealCandidate!.requestId!, at: new Date(NOW).toISOString(), status: "done", reason: null }]);
  expect(await requestOwnerDeal(queue, world.store, NOW)).toEqual({ status: "refused", reason: "deal_daily_generated" });
  expect(await requestOwnerDeal(queue, world.store, NOW, undefined, new Set([world.draft.id])))
    .toEqual({ status: "requested", requestId: "deal-owner-2026-11-15-1" });
});

// 2026-11-24: the 19:18 automatic deal failed Coupang's 19:50 check on one of three products and its replacement waited for
// the 21:08 refill (published 21:11). The two confirmed products now become the replacement at the next minute tick, also
// when the first request was under 30 minutes earlier (a 19:37 refill batch).
test.each(["19:16:59", "19:37:10"])("a price-blocked automatic deal is replaced at once from the rest of its batch collected %s", async collected => {
  const world = await graphWorld(), marker = join(world.root, "deal-generate.enabled");
  await writeFile(marker, "");
  await appendFile(world.envPath, "SNS_OPERATION_MODE=review\nSNS_DEAL_ENABLED=true\nSNS_DEAL_DAILY=true\nSNS_CARD_NEWS_ENABLED=true\n" +
    `SNS_CARD_REVIEW_THREAD_ID=42\nSNS_REVIEW_THREAD_ID=5\nSNS_DEAL_LANE_MARKER=${marker}\n`);
  await writeAutomaticCardPreviewPolicy(world.dataDir, ACCOUNT, false, true);
  const at = (time: string) => Date.parse(`2026-11-15T${time}+09:00`), observedAt = new Date(at(collected)).toISOString();
  await saveDealBatch(world.dataDir, batch(ACCOUNT.id, { batchId: "deal-2026-11-15-4", observedAt,
    products: ["123", "456", "789"].map(id => product(id, { observedAt, salePrice: 20000 })) }));
  const renders: string[][] = [];
  let now = at(collected) + 60_000, sequence = 100, attempt = 0;
  const ports: ReviewCliPorts = {
    dataDir: world.dataDir, ambient: {}, environment: () => readEnv(world.envPath),
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: telegram.token,
      SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot", SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5" }),
    now: () => new Date(now), attemptId: () => `deal-preview-${++attempt}`,
    content: () => { throw new Error("no ordinary content"); },
    deal: async (products, batchId) => {
      renders.push(products.map(item => item.productId));
      return { copy: dealCopy(products, batchId), images: Array.from({ length: products.length + 2 }, (_, index) =>
        ({ bytes: syntheticBackground(index), backgroundSha256: String(index).repeat(64) })) };
    },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      if (url.endsWith("/sendMediaGroup")) {
        const media: unknown[] = JSON.parse(String(init.body instanceof FormData ? init.body.get("media") : JSON.parse(String(init.body)).media));
        return Response.json({ ok: true, result: media.map(() => ({ message_id: ++sequence, chat: { id: -123 },
          message_thread_id: 42, media_group_id: "deal-album", photo: [{ file_id: "fixture" }] })) });
      }
      return Response.json({ ok: true, result: { message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42 } });
    } },
  };
  const tick = async () => (await runReview(["deal-tick"], ports)).value;
  const changed = async (draftId: string, contentHash: string, reasons: string[]) =>
    atomicDealJson(join(world.dataDir, "deal-coupang-checks", `${draftId}.json`), { version: 1, draftId, contentHash,
      at: new Date(now).toISOString(), result: "changed", reasons, sources: [] });
  expect((await tick()).status).toBe("offered");
  const blocked = (await world.store.read()).drafts.find(draft => draft.dealCandidate !== undefined)!;
  now = at("19:50:00");
  expect(await tick()).toEqual({ status: "no_action", reason: "no_deal_request" });
  await changed(blocked.id, blocked.ownerReview!.contentHash, ["123:price_mismatch"]);
  now = at("19:51:00");
  expect((await tick()).status).toBe("offered");
  expect(renders).toEqual([["123"], ["456"]]);
  const replacement = (await world.store.read()).drafts.find(draft => draft.dealCandidate !== undefined && draft.id !== blocked.id)!;
  expect(replacement.dealCandidate).toMatchObject({ requestId: "deal-auto-2026-11-15-s3-r1", batchId: "deal-2026-11-15-4", observedAt });
  expect(replacement.ownerReview!.approval).toBeUndefined();
  // With every product of the batch changed it stays consumed and the next collection supplies the replacement.
  now = at("19:55:00");
  await changed(replacement.id, replacement.ownerReview!.contentHash, ["456:price_mismatch", "789:price_mismatch"]);
  now = at("19:56:00");
  expect(await tick()).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(renders).toHaveLength(2);
  expect(await readDealBatch(world.dataDir, ACCOUNT.id)).toMatchObject({ status: "consumed", draftId: replacement.id });
});

test("a busy claim stops after ten seconds and leaves its request pending", async () => {
  const dataDir = await temporary(), real = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  await queue.save([{ id: "deal-1", at: new Date(NOW).toISOString(), status: "pending", reason: null }]);
  let elapsed = 0;
  expect(await processDealRequest({ dataDir, store: { ...real, lock: async () => false }, runtime, telegram,
    now: () => NOW, automaticDaily: false, sleep: async ms => { elapsed += ms; },
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("no notice for temporary contention"); } },
    generate: async () => { throw new Error("no generation without lock"); } })).toEqual({ status: "busy" });
  expect(elapsed).toBe(10_000);
  expect(await queue.read()).toMatchObject([{ status: "pending" }]);
});

test("an automatic deal carried over from a previous day's batch is replaced by today's batch", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  const yesterday = new Date(NOW - 86_400_000).toISOString();
  const carried = { id: "review-eunji-2026-11-15-aaaaaaaaaaaa", createdAt: new Date(Date.parse(`${cardPublicationDay(NOW)}T00:00:03+09:00`)).toISOString(),
    kind: "normal" as const, persona: "eunji" as const, normalTheme: "coupang-deal", main: "carried", reply: "", links: [], images: [],
    status: "draft" as const, dealCandidate: { batchId: "deal-2026-11-14-7", observedAt: yesterday, products: batch().products,
      requestId: "deal-auto-2026-11-15-s3" } };
  await store.lock();
  try { await store.save(carried); } finally { await store.unlock(); }
  await queue.save([{ id: "deal-auto-2026-11-15-s3", at: carried.createdAt, status: "done", reason: null }]);
  expect(dealCarriedOver(carried)).toBe(true);
  expect(dealCarriedOver({ ...carried, dealCandidate: { ...carried.dealCandidate, observedAt: carried.createdAt } })).toBe(false);
  expect(dealCarriedOver({ ...carried, status: "publishing" })).toBe(false);
  await saveDealBatch(dataDir, evening());
  const generated: string[] = [];
  const result = await processDealRequest({ dataDir, store, runtime, telegram, now: () => EVENING, automaticDaily: true,
    transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
    generate: async (id: string) => { generated.push(id); return { status: "offered" as const, candidateId: "fixture",
      contentHash: "fixture", messageId: 99, method: "sendMediaGroup" }; } });
  expect(result.status).toBe("offered");
  expect(generated).toEqual(["deal-auto-2026-11-15-s3-r1"]);
});

test("a replacement batch whose only leftover fails the price floor queues no doomed retry", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id);
  const blockedId = "review-eunji-2026-11-15-bbbbbbbbbbbb", observedAt = new Date(EVENING).toISOString();
  await saveDealBatch(dataDir, batch(ACCOUNT.id, {
    observedAt, status: "consumed", draftId: blockedId,
    products: [
      product("123", { observedAt }),
      product("456", { salePrice: 4750, originalPrice: 5159, discountRate: 8, observedAt,
        priceHistory: { lowest: 4250, average: 5159, highest: 5680, current: 4750, allTimeLow: false,
          observedAt, source: "lowchart", category: ["식품", "반찬/간편식/대용식"] } }),
    ],
  }));
  await atomicDealJson(join(dataDir, "deal-coupang-checks", `${blockedId}.json`), {
    version: 1, draftId: blockedId, contentHash: "b".repeat(64), at: observedAt,
    result: "changed", reasons: ["123:price_mismatch"], sources: ["456:coupang"],
  });
  const generated: string[] = [];
  const result = await processDealRequest({ dataDir, store, runtime, telegram, now: () => EVENING + 60_000, automaticDaily: true,
    transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
    generate: async (id: string) => { generated.push(id); return { status: "offered" as const, candidateId: "fixture",
      contentHash: "fixture", messageId: 99, method: "sendMediaGroup" }; } });
  expect(result).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(generated).toEqual([]);
  expect(await dealRequests(dataDir, runtime).read()).toEqual([]);
});

test("two peak daily slots (11/19 KST collection -> 12/20 publish) skip 16:00 slot 2 and rejected owner deals can be replaced", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  const generated: string[] = [];
  const runAt = async (kstTime: string, observedTime: string) => {
    const now = Date.parse(`2026-11-15T${kstTime}+09:00`);
    const observedIso = new Date(Date.parse(`2026-11-15T${observedTime}+09:00`)).toISOString();
    const base = qualifiedBatch({ batchId: `deal-2026-11-15-${kstTime.slice(0, 2)}`, observedAt: observedIso });
    await saveDealBatch(dataDir, { ...base, products: base.products.map(product => ({ ...product, observedAt: observedIso })) });
    return processDealRequest({ dataDir, store, runtime, telegram, now: () => now, automaticDaily: true,
      transport: { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) },
      generate: async (id: string) => { generated.push(id); return { status: "offered" as const, candidateId: "fixture",
        contentHash: "fixture", messageId: 99, method: "sendMediaGroup" }; } });
  };
  expect(await runAt("10:59:00", "10:50:00")).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(await runAt("11:30:00", "10:59:00")).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect((await runAt("11:30:00", "11:10:00")).status).toBe("offered");
  // Slot 2 (16:00) is retired: once slot 1 is covered, afternoon batches do not queue a second automatic slot.
  expect(await runAt("15:30:00", "14:50:00")).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(await runAt("15:30:00", "15:10:00")).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect(await runAt("19:30:00", "18:50:00")).toEqual({ status: "no_action", reason: "no_deal_request" });
  expect((await runAt("19:30:00", "19:10:00")).status).toBe("offered");
  expect(generated).toEqual(["deal-auto-2026-11-15-s1", "deal-auto-2026-11-15-s3"]);

  // Owner request replacement after a rejected done owner draft is admitted (regression for dealGenerationGate).
  const w = await dealWorld(false, false, true, Date.parse("2026-11-16T08:00:00+09:00"));
  const q2 = dealRequests(w.dataDir, runtime);
  await q2.save([{ id: w.draft.dealCandidate!.requestId!, at: new Date(w.clock.now).toISOString(), status: "done", reason: null }]);
  const rej = rejectReviewCandidate(w.draft, { contentHash: w.draft.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "reject-owner", text: "거절", at: new Date(w.clock.now).toISOString(),
      userId: "555", chatId: "-123", threadId: 42, callback: { queryId: "reject-owner", previewMessageId: 99 } } });
  await w.store.lock();
  try { await w.store.save(rej, w.draft); } finally { await w.store.unlock(); }
  expect(await requestOwnerDeal(q2, w.store, w.clock.now)).toEqual({ status: "requested", requestId: "deal-owner-2026-11-16-2" });
});
