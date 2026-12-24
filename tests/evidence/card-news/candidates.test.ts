import { expect, test } from "bun:test";
import { cardCandidateLimit, cardPublicationDay, cardGenerationGate, cardCandidateExpired,
  cardCandidateValid, cardCandidateDay, recentCardTopics } from "../../../src/content/card-news-policy";
import { dailyPostGate } from "../../../src/content/invitation-photo";
import { assessTrend, type TrendCategory } from "../../../src/content/card-news-trends";
import { CardNewsError, generateCardNews, parseNewsCardCopy } from "../../../src/content/card-news";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { TREND, NEWS_SELECTION, RSS, NEWS_NOW } from "./trends-fixture";
import { cardWorld, carouselNetwork } from "./review-fixture";
import { syntheticBackground } from "./fixture";
import { generateCandidate } from "../../../src/review/review-generate";
import type { ReviewContext } from "../../../src/review/review-generate";
import type { CardNews } from "../../../src/content/card-news";
import { approveReviewCandidate, rejectReviewCandidate, reviewTransitionAllowed } from "../../../src/review/review";
import { dispatchApproved } from "../../../src/review/approved-dispatch";
import { executeApproved, resolveReviewRuntime } from "../../../src/review/review-publish";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData } from "../../../src/review/review-callback";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const START = Date.parse("2026-11-13T08:00:00+09:00"), TICK = 600_000, SLOT = 3 * 3_600_000;
const CATEGORY_ORDER = ["food", "entertainment", "sports", "culture", "consumer-tech"] as const;
const draft = (index: number, at = START + index * SLOT): NormalDraft => ({
  id: `card-${index}`, createdAt: new Date(at).toISOString(), kind: "normal", persona: "eunji",
  normalTheme: "card-news", main: `후보 ${index}`, topic: `trend:주제${index}`,
  reply: "", images: [], links: [], status: "draft",
});
test.each([undefined, "1", "5", "", "0", "6", "-1", "1.5", "05", "no", " 5"])(
  "candidate count fails closed: %s", value => {
    expect(cardCandidateLimit(value)).toBe(value === undefined ? 5 : value === "5" ? 5 : 1);
  });
test("fifth candidate is admitted and sixth refused using the persistent daily history", async () => {
  const dir = await createTempDir("card-candidates-");
  try {
    const store = createNormalPostStore(dir, "123");
    await store.lock();
    try {
      for (let index = 0; index < 5; index++) {
        expect(cardGenerationGate((await store.read()).drafts, START + index * SLOT, 5)).toBeNull();
        await store.save(draft(index));
        expect(cardGenerationGate((await store.read()).drafts, START + index * SLOT + TICK, 5)).toBe(index === 4 ? "card_daily_generated" : null);
      }
      expect(cardGenerationGate((await store.read()).drafts, START + 4 * SLOT + TICK, 5)).toBe("card_daily_generated");
    } finally { await store.unlock(); }
  } finally { await removeTempDir(dir); }
});
test.each([0, 3, 8, 11, 14, 17, 20, 23])("an explicit request is eligible at KST hour %s", hour => {
  const now = Date.parse(`2026-11-13T${String(hour).padStart(2, "0")}:00:00+09:00`);
  expect(cardGenerationGate([], now, 5)).toBeNull();
  expect(cardGenerationGate([draft(0, now)], now, 5)).toBeNull();
  expect(cardGenerationGate([draft(0, now)], now, 1)).toBe("card_daily_generated");
});
test("generation and publication quotas reset at KST calendar midnight while old candidates expire at 01:00", () => {
  const midnight = Date.parse("2026-11-14T00:30:00+09:00");
  expect(cardPublicationDay(midnight)).toBe("2026-11-14");
  const history = Array.from({ length: 5 }, (_, i) => draft(i));
  expect(cardGenerationGate(history, midnight, 5)).toBeNull();
  expect(cardGenerationGate(history, START + 86_400_000, 5)).toBeNull();
  const published = history.map(draft => ({ ...draft, status: "published" as const, publishedAt: draft.createdAt }));
  expect(dailyPostGate({ drafts: published, protectedMains: [] }, midnight, { draft: draft(5), candidates: 5 })).toBeNull();
  expect(cardCandidateExpired(draft(4), midnight)).toBe(false);
  expect(cardCandidateExpired(draft(4), midnight + 30 * 60_000)).toBe(true);
});
test("historical evening-day metadata remains readable but quota and expiry use its actual creation date", () => {
  const at = Date.parse("2026-11-14T00:30:00+09:00");
  const old = { ...draft(0, at), cardCandidate: { day: "2026-11-13", number: 1, total: 5,
    tick: Math.floor(at / TICK), articles: [] } };
  expect(cardCandidateValid(old.cardCandidate, old.createdAt)).toBe(true);
  expect(cardCandidateValid({ ...old.cardCandidate, slot: null }, old.createdAt)).toBe(false);
  expect(cardCandidateDay(old)).toBe("2026-11-14");
  expect(cardCandidateExpired(old, Date.parse("2026-11-14T01:00:00+09:00"))).toBe(false);
});
test("card publication admits fifth and refuses sixth; ordinary originals keep their old cap", () => {
  const published = Array.from({ length: 4 }, (_, i) => ({ ...draft(i), status: "published" as const,
    publishedAt: new Date(START + i * TICK).toISOString() }));
  expect(dailyPostGate({ drafts: published, protectedMains: [] }, START + 5 * TICK, { draft: draft(4), candidates: 5 })).toBeNull();
  const all = [...published, { ...draft(4), mainAttemptedAt: new Date(START + 4 * TICK).toISOString() }];
  expect(dailyPostGate({ drafts: all, protectedMains: [] }, START + 5 * TICK, { draft: draft(5), candidates: 5 })).toBe("daily_cap_reached");
  expect(dailyPostGate({ drafts: published, protectedMains: [] }, START + 5 * TICK)).toBe("daily_cap_reached");
});
test("recent topic exclusions include pending and rejected cards for exactly seven days", () => {
  const recent = draft(0, START - 7 * 86_400_000);
  const older = draft(1, START - 7 * 86_400_000 - 1);
  expect(recentCardTopics([recent, older], START)).toEqual(["trend:주제0"]);
});
test("a category both previous days published is marked for variety and the three newest published closings are carried", () => {
  const DAY = 86_400_000;
  const published = (index: number, at: number, category: typeof CATEGORY_ORDER[number], closing: string): NormalDraft => ({
    ...draft(index, at), status: "published", main: `사실 한 줄\n\n${closing}`,
    cardCandidate: { day: cardPublicationDay(at), number: 1, total: 1, tick: 0, category, hard: false, articles: [] } });
  const history = [published(0, START - 3 * DAY, "food", "첫 질문일까?"), published(1, START - 2 * DAY, "sports", "둘째 질문일까?"),
    published(2, START - DAY, "sports", "셋째 질문일까?"), published(3, START - DAY + SLOT, "food", "넷째 질문일까?")];
  const marks = recentCardTopics(history, START);
  expect(marks.filter(value => value.startsWith("recent-category:"))).toEqual(["recent-category:sports"]);
  expect(marks.filter(value => value.startsWith("recent-closing:")))
    .toEqual(["recent-closing:둘째 질문일까?", "recent-closing:셋째 질문일까?", "recent-closing:넷째 질문일까?"]);
  // Only published cards count: a preview that never went out neither covers a category nor carries a closing.
  expect(recentCardTopics(history.map(card => ({ ...card, status: "draft" as const })), START).some(value => value.startsWith("recent-"))).toBe(false);
  // The marks are never read as topics, so they cannot make an unrelated trend look reused.
  expect(assessTrend({ ...TREND, title: "recent-category:sports" }, marks.filter(value => value.startsWith("recent-"))).reason).not.toBe("reused_topic");
});
test("non-data news days detect consecutive categories across public-data days and flag politics right away", () => {
  const DAY = 86_400_000;
  const newsDraft = (index: number, at: number, category: TrendCategory, kind?: "trade" | "subscription"): NormalDraft => ({
    ...draft(index, at), status: "published", main: "본문\n\n질문일까?",
    cardCandidate: { day: cardPublicationDay(at), number: 1, total: 1, tick: 0, category, hard: false, articles: [],
      ...(kind === undefined ? {} : { data: { kind, key: `public-data:${kind}:${index}` } }) },
  });
  const withPolitics = recentCardTopics([
    newsDraft(0, START - 3 * DAY, "society"),
    newsDraft(1, START - 2 * DAY, "finance", "trade"),
    newsDraft(2, START - DAY, "politics"),
  ], START);
  expect(withPolitics.filter(value => value.startsWith("recent-category:"))).toEqual(["recent-category:politics"]);
  const acrossData = recentCardTopics([
    newsDraft(3, START - 3 * DAY, "culture"),
    newsDraft(4, START - 2 * DAY, "finance", "trade"),
    newsDraft(5, START - DAY, "culture"),
  ], START);
  expect(acrossData.filter(value => value.startsWith("recent-category:"))).toEqual(["recent-category:culture"]);
});
test("near-identical article URLs and titles exclude a new trend name", () => {
  const news = TREND.news[0]!;
  for (const history of [`article-url:${news.url}#tracking`, `article-title:${news.title} 속보`]) {
    expect(assessTrend(TREND, [history])).toMatchObject({ candidate: null, reason: "reused_topic" });
  }
});
test("closing questions use polite Korean for casual and neutral news", () => {
  expect(parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND).slides.at(-1)!.cta).toBe("어떤 상영작이 궁금하세요?");
  const neutral = { ...NEWS_SELECTION, hook: { ...NEWS_SELECTION.hook, question: "어떤 내용일까요?" } };
  expect(parseNewsCardCopy(JSON.stringify(neutral), { ...TREND, tone: "neutral" }).slides.at(-1)!.cta).toBe("어떤 상영작이 궁금하세요?");
});

async function candidatesWorld(fresh = 5) {
  const world = await cardWorld(false);
  world.clock.now = START;
  const previews: string[] = [], anchors: string[] = [];
  let sequence = 100, calls = 0;
  const context: ReviewContext = {
    persona: "eunji", account: world.draft.ownerReview!.account, dataDir: world.dataDir, store: world.store,
    now: () => new Date(world.clock.now), attemptId: () => `candidate-${calls}`,
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      if (url.endsWith("/sendMediaGroup")) {
        const items = JSON.parse(String((init.body as FormData).get("media")));
        previews.push(items[0].caption);
        return Response.json({ ok: true, result: items.map(() => ({
          message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42, media_group_id: `album-${calls}`, photo: [{ file_id: "photo" }],
        })) });
      }
      if (url.endsWith("/sendMessage")) {
        anchors.push(JSON.parse(String(init.body)).text);
        return Response.json({ ok: true, result: { message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42 } });
      }
      throw new Error("unexpected private preview request");
    } },
  };
  const generate = async (previous: readonly string[]): Promise<CardNews> => {
    const index = Array.from({ length: fresh }, (_, i) => i).find(i => !previous.includes(`trend:새주제${i}`));
    if (index === undefined) throw new CardNewsError("no_qualifying_topic");
    calls++;
    const copy = parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND);
    return { copy: { ...copy, topic: `trend:새주제${index}`, caption: `새주제${index} 소식이야.\n상영작은 어떻게 봐?` },
      category: CATEGORY_ORDER[index]!, hard: false,
      images: Array.from({ length: 5 }, (_, slide) => ({ bytes: syntheticBackground(20 + index * 5 + slide),
        backgroundSha256: String(index * 5 + slide + 20).padStart(64, "0") })),
      articles: [{ url: `https://example.test/fresh/${index}`, title: `새로운 주제 ${index}에 대한 상세 보도` }],
      provenance: { provider: "cpa", model: "gpt-image-2.5", mode: "text", scene: "card-news:candidates",
        aspectRatio: "4:5", imageSize: "1024x1536", generatedAt: new Date(world.clock.now).toISOString() } };
  };
  const run = () => generateCandidate(context, { kind: "card-news", backlog: 1, generate });
  return { ...world, context, run, generate, previews, anchors, calls: () => calls };
}
test("a requested generation crossing an old slot boundary is offered without slot metadata", async () => {
  const world = await candidatesWorld();
  world.clock.now = START + SLOT - TICK;
  const result = await generateCandidate(world.context, { kind: "card-news", backlog: 1, generate: async previous => {
    const card = await world.generate(previous);
    world.clock.now = START + SLOT;
    return card;
  } });
  expect(result.status).toBe("offered");
  expect((await world.store.read()).drafts.filter(draft => draft.cardCandidate !== undefined)).toHaveLength(1);
  expect(world.previews).toHaveLength(1);
  expect((await world.store.read()).drafts.find(draft => draft.cardCandidate !== undefined)!.cardCandidate!.slot).toBeUndefined();
});
test("card generation releases the account lock during provider work", async () => {
  const world = await candidatesWorld();
  const concurrent = createNormalPostStore(world.dataDir, world.context.account.id);
  const result = await generateCandidate(world.context, { kind: "card-news", backlog: 1, generate: async previous => {
    expect(await concurrent.lock()).toBe(true);
    await concurrent.unlock();
    return world.generate(previous);
  } });
  expect(result.status).toBe("offered");
});
test("a daily slot filled during generation refuses the output before writing private assets", async () => {
  const world = await candidatesWorld();
  const concurrent = createNormalPostStore(world.dataDir, world.context.account.id);
  const assets = await readdir(join(world.dataDir, "review-assets"));
  const result = await generateCandidate(world.context, { kind: "card-news", backlog: 1, candidates: "1", generate: async previous => {
    const card = await world.generate(previous);
    expect(await concurrent.lock()).toBe(true);
    try { await concurrent.save(draft(99, START)); } finally { await concurrent.unlock(); }
    return card;
  } });
  expect(result).toEqual({ status: "no_action", reason: "card_daily_generated" });
  expect((await world.store.read()).drafts.filter(draft => draft.cardCandidate !== undefined)).toHaveLength(0);
  expect(await readdir(join(world.dataDir, "review-assets"))).toEqual(assets);
  expect(world.previews).toHaveLength(0);
});
test("a topic saved during generation is rechecked against the latest history", async () => {
  const world = await candidatesWorld();
  const concurrent = createNormalPostStore(world.dataDir, world.context.account.id);
  const result = await generateCandidate(world.context, { kind: "card-news", backlog: 1, generate: async previous => {
    const card = await world.generate(previous);
    expect(await concurrent.lock()).toBe(true);
    try { await concurrent.save({ ...draft(99, START), topic: card.copy.topic }); } finally { await concurrent.unlock(); }
    return card;
  } });
  expect(result).toEqual({ status: "generation_failed", kind: "photo", stage: "card-news", reason: "invalid_card" });
  expect(world.previews).toHaveLength(0);
});
test("saving generated cards waits for a short account-lock holder through the sleep port", async () => {
  const world = await candidatesWorld();
  const concurrent = createNormalPostStore(world.dataDir, world.context.account.id);
  const waits: number[] = [];
  const result = await generateCandidate({ ...world.context, sleep: async milliseconds => {
    waits.push(milliseconds);
    await concurrent.unlock();
  } }, { kind: "card-news", backlog: 1, generate: async previous => {
    const card = await world.generate(previous);
    expect(await concurrent.lock()).toBe(true);
    return card;
  } });
  expect(result.status).toBe("offered");
  expect(waits).toEqual([500]);
});
test("a save lock timeout is a terminal generation failure and writes no private assets", async () => {
  const world = await candidatesWorld();
  const concurrent = createNormalPostStore(world.dataDir, world.context.account.id);
  const assets = await readdir(join(world.dataDir, "review-assets"));
  let waited = 0;
  try {
    const result = await generateCandidate({ ...world.context, sleep: async milliseconds => { waited += milliseconds; } },
      { kind: "card-news", backlog: 1, generate: async previous => {
        const card = await world.generate(previous);
        expect(await concurrent.lock()).toBe(true);
        return card;
      } });
    expect(result).toEqual({ status: "generation_failed", kind: "photo", stage: "card-news", reason: "account_lock_timeout" });
    expect(waited).toBe(60_000);
    expect(await readdir(join(world.dataDir, "review-assets"))).toEqual(assets);
  } finally { await concurrent.unlock(); }
});
test("five distinct labelled previews are generated one per tick and only two selected callbacks publish", async () => {
  const world = await candidatesWorld();
  for (let index = 0; index < 5; index++) {
    world.clock.now = START + index * SLOT;
    expect(await world.run()).toMatchObject({ status: "offered", candidate: { number: index + 1, total: 5 } });
  }
  expect(world.calls()).toBe(5);
  const candidates = (await world.store.read()).drafts.filter(draft => draft.cardCandidate !== undefined);
  expect(new Set(candidates.map(draft => draft.topic)).size).toBe(5);
  for (const [index, candidate] of candidates.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)).entries()) {
    expect(candidate.cardCandidate).toMatchObject({ day: "2026-11-13", number: index + 1, total: 5,
      category: CATEGORY_ORDER[index], hard: false });
    expect(world.previews[index]).toContain(`• 후보: 2026-11-13 · ${index + 1}/5`);
    expect(world.anchors[index]).toContain(`• 후보: 2026-11-13 · ${index + 1}/5`);
    expect(reviewTransitionAllowed(candidate, { ...candidate, cardCandidate: { ...candidate.cardCandidate!, number: 1 + (index + 1) % 5 } })).toBe(false);
  }
  world.clock.now += TICK;
  expect(recentCardTopics(candidates, world.clock.now)).toEqual(expect.arrayContaining(CATEGORY_ORDER.map(category => `day-category:${category}`)));
  expect(await world.run()).toEqual({ status: "no_action", reason: "card_daily_generated" });
  const runtime = await resolveReviewRuntime({ ...world.ports, publishTransport: "web-api" });
  const selected = [candidates[1]!, candidates[3]!];
  for (const candidate of selected) {
    await world.store.lock();
    try {
      expect(await recordButtonDecision({ update_id: 200, callback_query: {
        id: `choice-${candidate.cardCandidate!.number}`, from: { id: 555 },
        data: callbackData("approve", candidate.id, candidate.ownerReview!.contentHash),
        message: { message_id: candidate.ownerReview!.delivery!.messageId, chat: { id: -123 }, message_thread_id: 42 },
      } }, { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now }))
        .toMatchObject({ status: "approved" });
    } finally { await world.store.unlock(); }
    const network = carouselNetwork(world);
    expect((await dispatchApproved(candidate.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch })).outcome.status).toBe("published");
    expect(network.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(1);
    expect(network.writes.find(write => write.params.get("media_type") === "CAROUSEL")!.params.get("text")).toBe(candidate.main);
  }
  const unselected = candidates.filter(candidate => !selected.includes(candidate));
  for (const candidate of unselected) {
    const network = carouselNetwork(world);
    expect(await executeApproved(candidate.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch }))
      .toEqual({ status: "refused", reason: "no_approval" });
    expect(network.writes).toHaveLength(0);
  }
  expect((await world.store.read()).drafts.filter(draft => draft.status === "published").map(draft => draft.id).sort())
    .toEqual(selected.map(draft => draft.id).sort());
  world.clock.now = Date.parse("2026-11-14T01:00:00+09:00");
  const expired = unselected[0]!;
  expect(() => approveReviewCandidate(expired, { contentHash: expired.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "callback-now-expired", text: "공개", at: new Date(world.clock.now).toISOString(),
      userId: "555", chatId: "-123", threadId: 42,
      callback: { queryId: "expired", previewMessageId: expired.ownerReview!.delivery!.messageId! } } })).toThrow();
});
test("fewer fresh grounded topics leaves fewer candidates without quota-filling repeats", async () => {
  const world = await candidatesWorld(2);
  for (let index = 0; index < 5; index++) {
    world.clock.now = START + index * SLOT;
    expect(await world.run()).toMatchObject(index < 2 ? { status: "offered" } : { status: "no_action", reason: "no_qualifying_topic" });
    if (index === 1) {
      const candidate = (await world.store.read()).drafts.find(draft => draft.cardCandidate?.number === 1)!;
      const rejected = rejectReviewCandidate(candidate, { contentHash: candidate.ownerReview!.contentHash,
        ownerMessage: { source: "telegram-owner", reference: "callback-reject-first", text: "보류", at: new Date(world.clock.now).toISOString(),
          userId: "555", chatId: "-123", threadId: 42,
          callback: { queryId: "reject-first", previewMessageId: candidate.ownerReview!.delivery!.messageId! } } });
      await world.store.lock();
      try { await world.store.save(rejected, candidate); } finally { await world.store.unlock(); }
    }
  }
  expect(world.calls()).toBe(2);
  expect(world.previews).toHaveLength(2);
  expect(recentCardTopics((await world.store.read()).drafts, world.clock.now)).toContain("article-url:https://example.test/fresh/0");
});
test("a 20:00 candidate approved at 00:30 publishes immediately against the new calendar day's quota", async () => {
  const world = await candidatesWorld();
  world.clock.now = START + 4 * SLOT;
  expect((await world.run()).status).toBe("offered");
  const candidate = (await world.store.read()).drafts.find(draft => draft.cardCandidate !== undefined)!;
  await world.store.lock();
  try {
    for (let index = 0; index < 5; index++)
      await world.store.save({ ...draft(index), id: `prior-day-${index}`, status: "published", publishedAt: new Date(START + index * SLOT).toISOString() });
  } finally { await world.store.unlock(); }
  expect(dailyPostGate(await world.store.read(), world.clock.now, { draft: candidate, candidates: 5 })).toBe("daily_cap_reached");
  world.clock.now = Date.parse("2026-11-14T00:30:00+09:00");
  const runtime = await resolveReviewRuntime({ ...world.ports, publishTransport: "web-api" });
  await world.store.lock();
  try {
    expect(await recordButtonDecision({ update_id: 500, callback_query: {
      id: "midnight-choice", from: { id: 555 }, data: callbackData("approve", candidate.id, candidate.ownerReview!.contentHash),
      message: { message_id: candidate.ownerReview!.delivery!.messageId, chat: { id: -123 }, message_thread_id: 42 },
    } }, { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now })).toMatchObject({ status: "approved" });
  } finally { await world.store.unlock(); }
  const network = carouselNetwork(world);
  expect((await dispatchApproved(candidate.id, { ...world.ports, publishTransport: "web-api", fetch: network.fetch })).outcome.status).toBe("published");
  const snapshot = await world.store.read(), saved = snapshot.drafts.find(draft => draft.id === candidate.id)!;
  expect(cardPublicationDay(Date.parse(saved.publishedAt!))).toBe("2026-11-14");
  expect(dailyPostGate(snapshot, world.clock.now, { draft: candidate, candidates: 5 })).toBeNull();
  expect(dailyPostGate(snapshot, world.clock.now, { draft: candidate, candidates: 1 })).toBe("daily_cap_reached");
  expect(dailyPostGate(snapshot, world.clock.now)).toBe("daily_cap_reached");
  expect(network.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(1);
});
test("a feed exhausted by recent topics makes no model or image request and records why", async () => {
  const reasons: string[] = [];
  await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, ["trend:가을극장", "trend:대통령선거"], {
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(RSS) },
    judgeBackground: async () => ({ relevant: true }), complete: async () => { throw new Error("no fresh topic may reach the model"); },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => { throw new Error("no image"); },
      fetch: async () => { throw new Error("no image"); } },
    render: async () => { throw new Error("no render"); },
    report: event => reasons.push(event.reason),
  })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
  expect(reasons).toEqual(["reused_topic", "reused_topic"]);
});
