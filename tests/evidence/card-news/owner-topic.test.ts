import { expect, spyOn, test } from "bun:test";
import { generateCardNews, parseNewsCardCopy } from "../../../src/content/card-news";
import type { CardNews } from "../../../src/content/card-news";
import { renderCards } from "../../../src/content/card-news-render";
import type { TopicDecision } from "../../../src/content/card-news-trends";
import { generateCandidate } from "../../../src/review/review-generate";
import type { ReviewContext } from "../../../src/review/review-generate";
import { runReview } from "../../../src/review/review-cli";
import type { ReviewCliPorts } from "../../../src/review/review-cli";
import { cpaImageResponse, cardClock, syntheticBackground } from "./fixture";
import { cardWorld } from "./review-fixture";
import { ARTICLE_PORTS, articleResponse, NEWS_NOW, NEWS_SELECTION, TREND } from "./trends-fixture";
import { BACKGROUND, FONT } from "./fixture";
import { expectStrictChat } from "../shared/chat-format";

const ARTICLES = [
  ["/film", "가을극장 영화제 특별 상영 소식", "문화소식(견본)"],
  ["/event", "가을극장 감독과 만나는 행사 공개", "상영노트(견본)"],
  ["/guide", "가을극장 특별 상영 회차별 좌석 운영과 관객 안내 공개", "상영노트(견본)"],
] as const;
const newsFeed = (count: number) => `<rss version="2.0"><channel>${ARTICLES.slice(0, count).map(([path, title, source]) =>
  `<item><title>${title} - ${source}</title><link>https://example.test${path}</link><pubDate>${new Date(NEWS_NOW).toUTCString()}</pubDate>` +
  `<source url="https://example.test">${source}</source></item>`).join("")}</channel></rss>`;

function pipeline(articleCount: number) {
  const requests: string[] = [], events: TopicDecision[] = [], prompts: string[] = [];
  let images = 0;
  const ports = {
    timing: cardClock(),
    trends: { now: () => NEWS_NOW, fetch: async (request: Request) => { requests.push(request.url); throw new Error("no Google Trends request expected"); } },
    community: { now: () => NEWS_NOW, fetch: async (request: Request) => { requests.push(request.url); return new Response(newsFeed(articleCount)); } },
    articles: ARTICLE_PORTS, judgeBackground: async () => ({ relevant: true }),
    complete: async () => { prompts.push("copy"); return NEWS_SELECTION; },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
      fetch: async () => cpaImageResponse(images++) },
    render: renderCards, report: (event: TopicDecision) => events.push(event),
  };
  return { ports, requests, events, prompts };
}

test("a requested topic reads only its own news search and ships a card from the same evidence pipeline", async () => {
  const { ports, requests, events } = pipeline(3);
  const card = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports);
  expect(card.copy.topic).toBe("trend:가을극장");
  expect(card.images).toHaveLength(5);
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0]!).origin + new URL(requests[0]!).pathname).toBe("https://news.google.com/rss/search");
  expect(new URL(requests[0]!).searchParams.get("q")).toBe("가을극장 when:2d");
  expect(events.find(event => event.decision === "selected" && event.reason === "ready")).toMatchObject({ source: "owner_request" });
}, 120_000);

test("hot copy retries invalid JSON and all background judgments request strict schemas", async () => {
  const { ports: { complete: _copy, judgeBackground: _judge, ...ports }, events } = pipeline(3);
  const schemaNames = ["card_news_copy", "card_news_copy", ...Array<string>(5).fill("card_background_relevance")];
  const models: unknown[] = [];
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/models")) return new Response(null, { status: 404 });
    const index = models.length;
    models.push(JSON.parse(String(init?.body)).model);
    expectStrictChat(JSON.parse(String(init?.body)), schemaNames[index]!,
      schemaNames[index] === "card_background_relevance" ? { relevant: { type: "boolean" }, reason: { type: "string" } } : undefined);
    const content = index === 0 ? "not JSON" : JSON.stringify(index === 1
      ? { result: { ...NEWS_SELECTION, category: "culture", tone: "casual" } } : { relevant: true, reason: "ok" });
    return Response.json({ choices: [{ message: { content } }] });
  }, { preconnect: () => undefined }));
  try {
    const card = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports);
    expect(card.images).toHaveLength(5);
    expect(models).toHaveLength(schemaNames.length);
    // Since 2026-11-27 the invalid copy hands over to the next chain model inside one card attempt.
    expect(models[1]).not.toBe(models[0]);
  } finally { transport.mockRestore(); }
}, 120_000);

test("a recently used topic or article is still allowed when the owner asks for it", async () => {
  const { ports } = pipeline(3);
  const used = ["trend:가을극장", "article-url:https://example.test/film", "article-title:가을극장 영화제 특별 상영 소식", "day-category:culture"];
  const card = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, used, ports);
  expect(card.copy.topic).toBe("trend:가을극장");
}, 120_000);

test("insufficient evidence ends with no_qualifying_topic, no model call and no fallback topic", async () => {
  const { ports, requests, events, prompts } = pipeline(2);
  const error = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports).then(() => null, reason => reason);
  expect(error?.reason).toBe("no_qualifying_topic");
  expect(prompts).toEqual([]);
  expect(requests).toHaveLength(1);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ source: "owner_request", decision: "excluded" });
});

const ports = (calls: string[]): ReviewCliPorts => ({
  dataDir: "/unused", ambient: {}, environment: async () => { calls.push("environment"); throw new Error("stop after parsing"); },
  telegramEnvironment: async () => ({}), transport: { timeoutMs: 1, fetch: async () => { calls.push("network"); throw new Error("network"); } },
  content: () => { throw new Error("unused"); }, now: () => new Date(NEWS_NOW), attemptId: () => "attempt",
  card: async () => { calls.push("card"); throw new Error("unused"); },
});
test.each([
  ["a"], ["x".repeat(41)], ["   "], ["ai\n안경"], ["ai\u0000안경"], ["ai\t안경"], ["ai\u2028안경"], [""],
])("invalid topic %j is rejected before any configuration or network access", async topic => {
  const calls: string[] = [];
  const result = await runReview(["generate", "--kind", "card-news", "--topic", topic], ports(calls));
  expect(result).toEqual({ code: 1, value: { status: "error", reason: "invalid_arguments" } });
  expect(calls).toEqual([]);
});
test.each([
  [["generate", "--kind", "card-news", "--mode", "tips", "--topic", "ai안경"]],
  [["generate", "--kind", "photo", "--topic", "ai안경"]],
  [["generate", "--kind", "deal", "--topic", "ai안경"]],
  [["card-news-tick", "--topic", "ai안경"]],
])("--topic is only valid for hot card-news generation: %j", async args => {
  const calls: string[] = [];
  expect((await runReview(args, ports(calls))).value).toEqual({ status: "error", reason: "invalid_arguments" });
  expect(calls).toEqual([]);
});
test("a valid topic, trimmed with inner spaces and boundary lengths, passes argument parsing", async () => {
  for (const topic of ["  ai안경  ", "가나", "가".repeat(40), "AI 안경 출시"]) {
    const calls: string[] = [];
    expect((await runReview(["generate", "--kind", "card-news", "--topic", topic], ports(calls))).value)
      .toEqual({ status: "error", reason: "config_unreadable" });
    expect(calls).toEqual(["environment"]);
  }
});

const START = Date.parse("2026-11-13T08:00:00+09:00");
async function world() {
  const base = await cardWorld(false);
  base.clock.now = START;
  const previews: string[] = [];
  let sequence = 100;
  const context: ReviewContext = {
    persona: "eunji", account: base.draft.ownerReview!.account, dataDir: base.dataDir, store: base.store,
    now: () => new Date(base.clock.now), attemptId: () => `owner-topic-${sequence}`,
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      if (url.endsWith("/sendMediaGroup")) {
        const items = JSON.parse(String((init.body as FormData).get("media")));
        previews.push(items[0].caption);
        return Response.json({ ok: true, result: items.map(() => ({
          message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42, media_group_id: "album", photo: [{ file_id: "photo" }] })) });
      }
      if (url.endsWith("/sendMessage"))
        return Response.json({ ok: true, result: { message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42 } });
      throw new Error("unexpected private preview request");
    } },
  };
  const card = (): CardNews => ({
    copy: { ...parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND), topic: "trend:가을극장" }, category: "culture", hard: false,
    images: Array.from({ length: 5 }, (_, slide) => ({ bytes: syntheticBackground(40 + slide), backgroundSha256: String(slide + 40).padStart(64, "0") })),
    articles: [{ url: "https://example.test/film", title: "가을극장 영화제 특별 상영 소식" }],
    provenance: { provider: "cpa", model: "gpt-image-2.5", mode: "text", scene: "card-news:owner-topic",
      aspectRatio: "4:5", imageSize: "1024x1536", generatedAt: new Date(START).toISOString() } });
  return { ...base, context, card, previews };
}
const recent = (at: number) => ({ id: "card-used", createdAt: new Date(at).toISOString(), kind: "normal" as const, persona: "eunji" as const,
  normalTheme: "card-news", main: "이전 후보", topic: "trend:가을극장", reply: "", images: [], links: [], status: "draft" as const });

test("an owner-requested card for a recently used topic is an ordinary on-demand candidate", async () => {
  const w = await world();
  await w.store.lock();
  try { await w.store.save(recent(START - 3_600_000)); } finally { await w.store.unlock(); }
  const refused = await generateCandidate(w.context, { kind: "card-news", backlog: 1, generate: async () => w.card() });
  expect(refused).toMatchObject({ status: "generation_failed", reason: "invalid_card" });
  const offered = await generateCandidate(w.context, { kind: "card-news", backlog: 1, ownerRequested: true, generate: async () => w.card() });
  expect(offered.status).toBe("offered");
  const saved = (await w.store.read()).drafts.find(draft => draft.cardCandidate !== undefined)!;
  expect(saved.topic).toBe("trend:가을극장");
  expect(saved.cardCandidate!.requestId).toBeUndefined();
  expect("autoPublish" in saved).toBe(false);
  expect(saved.ownerReview!.approval).toBeUndefined();
  expect(w.previews).toHaveLength(1);
});

test("the daily candidate limit still applies to an owner-requested topic", async () => {
  const w = await world();
  await w.store.lock();
  try { await w.store.save(recent(START - 3_600_000)); } finally { await w.store.unlock(); }
  let generated = 0;
  const result = await generateCandidate(w.context, { kind: "card-news", backlog: 1, candidates: "1", ownerRequested: true,
    generate: async () => { generated++; return w.card(); } });
  expect(result).toEqual({ status: "no_action", reason: "card_daily_generated" });
  expect(generated).toBe(0);
  expect(w.previews).toHaveLength(0);
});

function readLimitPipeline(items: readonly (readonly [string, string, string])[]) {
  const base = pipeline(3), reads: string[] = [];
  const feed = `<rss version="2.0"><channel>${items.map(([path, title, source]) =>
    `<item><title>${title} - ${source}</title><link>https://example.test${path}</link><pubDate>${new Date(NEWS_NOW).toUTCString()}</pubDate>` +
    `<source url="https://example.test">${source}</source></item>`).join("")}</channel></rss>`;
  const ports = { ...base.ports, community: { now: () => NEWS_NOW, fetch: async () => new Response(feed) },
    articles: { fetch: async (request: Request, options: { readonly credentials: "omit" }) => {
      const path = new URL(request.url).pathname;
      reads.push(path);
      return path.startsWith("/dead") ? new Response("gone", { status: 404 }) :
        path.startsWith("/short") ? articleResponse("요약만 있는 짧은 본문") : ARTICLE_PORTS.fetch(request, options);
    } } };
  return { ports, reads, events: base.events };
}
test("an owner topic whose first result is unreadable is ready after four reads", async () => {
  const { ports, reads } = readLimitPipeline([["/dead1", "가을극장 접속 불가 기사", "죽은소식"], ...ARTICLES]);
  const card = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports);
  expect(card.copy.topic).toBe("trend:가을극장");
  expect(reads).toEqual(["/dead1", "/film", "/event", "/guide"]);
}, 120_000);
// Live 2026-11-16 "AI 안경": ten readable results, yet only two ever counted because the first three read articles held every fact slot.
test("articles without usable text do not occupy the three evidence slots of an owner topic", async () => {
  const short = [1, 2, 3].map(index => [`/short${index}`, `가을극장 본문 없는 기사 ${index}`, `짧은소식${index}`] as const);
  const { ports, reads } = readLimitPipeline([...short, ...ARTICLES]);
  const card = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports);
  expect(card.copy.topic).toBe("trend:가을극장");
  expect(reads).toEqual(["/short1", "/short2", "/short3", "/film", "/event", "/guide"]);
}, 120_000);
test("the topic decision counts dropped articles by token reason", async () => {
  const { ports, events } = readLimitPipeline([["/dead1", "가을극장 접속 불가 기사", "죽은소식"], ["/short1", "가을극장 짧은 기사", "짧은소식"],
    ARTICLES[0], ARTICLES[1]]);
  const error = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports).then(() => null, reason => reason);
  expect(error?.reason).toBe("no_qualifying_topic");
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ reason: "article_fetch_failed", articles: 2, relevantArticles: 2,
    dropped: { article_fetch_failed: 1, no_facts: 1 } });
});
test("owner topic reads never exceed ten and stop with no_qualifying_topic", async () => {
  const dead = Array.from({ length: 12 }, (_, index) => [`/dead${index}`, `가을극장 접속 불가 기사 ${index}`, `죽은소식${index}`] as const);
  const { ports, reads } = readLimitPipeline(dead);
  const error = await generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports).then(() => null, reason => reason);
  expect(error?.reason).toBe("no_qualifying_topic");
  expect(reads).toHaveLength(10);
});
