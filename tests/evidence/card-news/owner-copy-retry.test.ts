import { expect, test } from "bun:test";
import { CARD_COPY_ATTEMPTS, generateCardNews } from "../../../src/content/card-news";
import { renderCards } from "../../../src/content/card-news-render";
import type { Message } from "../../../src/content/writer";
import type { TopicDecision } from "../../../src/content/card-news-trends";
import { BACKGROUND, FONT, cpaImageResponse, cardClock } from "./fixture";
import { ARTICLE_PORTS, CULTURE_ITEM, NEWS_NOW, NEWS_SELECTION, RSS, rss } from "./trends-fixture";

const ARTICLES = [
  ["/film", "가을극장 영화제 특별 상영 소식", "문화소식(견본)"],
  ["/event", "가을극장 감독과 만나는 행사 공개", "상영노트(견본)"],
  ["/guide", "가을극장 특별 상영 회차별 좌석 운영과 관객 안내 공개", "상영노트(견본)"],
] as const;
const feed = `<rss version="2.0"><channel>${ARTICLES.map(([path, title, source]) =>
  `<item><title>${title} - ${source}</title><link>https://example.test${path}</link><pubDate>${new Date(NEWS_NOW).toUTCString()}</pubDate>` +
  `<source url="https://example.test">${source}</source></item>`).join("")}</channel></rss>`;
const VALID = NEWS_SELECTION;
const TOO_FEW_SLIDES = { ...VALID, slides: VALID.slides.slice(0, 2),
  hook: { ...VALID.hook, subtitle: "rejected-copy-marker" } };
const EMPTY_HOOK = { ...VALID, hook: { ...VALID.hook, phrase: "" } };

function run(copies: readonly unknown[]) {
  const prompts: Message[][] = [], events: TopicDecision[] = [];
  let images = 0;
  const ports = {
    timing: cardClock(),
    trends: { now: () => NEWS_NOW, fetch: async () => { throw new Error("no Google Trends request expected"); } },
    community: { now: () => NEWS_NOW, fetch: async () => new Response(feed) },
    articles: ARTICLE_PORTS, judgeBackground: async () => ({ relevant: true }),
    complete: async (messages: Message[]) => { prompts.push(messages); return copies[prompts.length - 1]; },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND, fetch: async () => cpaImageResponse(images++) },
    render: renderCards, report: (event: TopicDecision) => events.push(event),
  };
  return { ports, prompts, events };
}
const generate = (ports: ReturnType<typeof run>["ports"]) =>
  generateCardNews({ apiKey: "fixture", fontPath: FONT, requestedTopic: "가을극장" }, [], ports);

test("an owner topic with too few body slides is requested again and accepted", async () => {
  const { ports, prompts, events } = run([TOO_FEW_SLIDES, VALID]);
  const card = await generate(ports);
  expect(card.copy.topic).toBe("trend:가을극장");
  expect(prompts).toHaveLength(2);
  expect(events.find(event => event.reason === "model_copy_rejected")).toMatchObject({
    source: "owner_request", detail: "invalid_news_copy", attempt: 1 });
  expect(events.at(-1)).toMatchObject({ decision: "selected", reason: "accepted", attempt: 2 });
  expect(prompts[1]?.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("invalid_news_copy") });
  expect(prompts[1]?.slice(0, -1)).toEqual(prompts[0]);
  expect(JSON.stringify(prompts[1])).not.toContain("rejected-copy-marker");
}, 120_000);

test("rejected copies end an owner topic with no draft after exactly CARD_COPY_ATTEMPTS requests", async () => {
  const { ports, prompts, events } = run(Array.from({ length: CARD_COPY_ATTEMPTS }, () => TOO_FEW_SLIDES));
  const error = await generate(ports).then(() => null, reason => reason);
  expect(error?.reason).toBe("no_qualifying_topic");
  expect(prompts).toHaveLength(CARD_COPY_ATTEMPTS);
  expect(events.filter(event => event.reason === "model_copy_rejected")).toHaveLength(CARD_COPY_ATTEMPTS);
  expect(events.some(event => event.reason === "accepted")).toBe(false);
});

function runAutomatic(copies: readonly unknown[]) {
  const { ports, prompts, events } = run(copies);
  return { prompts, events, ports: { ...ports, community: undefined,
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(CULTURE_ITEM)) } } };
}
const generateAutomatic = (ports: ReturnType<typeof runAutomatic>["ports"]) =>
  generateCardNews({ apiKey: "fixture", fontPath: FONT }, [], ports);

test("an automatic topic with an empty hook is regenerated once with the reason code", async () => {
  const { ports, prompts, events } = runAutomatic([EMPTY_HOOK, VALID]);
  const card = await generateAutomatic(ports);
  expect(card.copy.topic).toBe("trend:가을극장");
  expect(prompts).toHaveLength(2);
  expect(events.find(event => event.reason === "model_copy_rejected")).toMatchObject({ detail: "invalid_hook", attempt: 1 });
  expect(events.at(-1)).toMatchObject({ decision: "selected", reason: "accepted", attempt: 2 });
  expect(String(prompts[1]?.at(-1)?.content)).toContain("invalid_hook");
}, 120_000);

test("an automatic topic gets one regeneration only, for any rejection", async () => {
  const twice = runAutomatic([TOO_FEW_SLIDES, EMPTY_HOOK, VALID]);
  expect((await generateAutomatic(twice.ports).then(() => null, reason => reason))?.reason).toBe("no_qualifying_topic");
  expect(twice.prompts).toHaveLength(2);
  expect(twice.events.filter(event => event.reason === "model_copy_rejected").map(event => event.detail))
    .toEqual(["invalid_news_copy", "invalid_hook"]);
});

test("an automatic topic with an empty hook retries once before the next topic gets an attempt", async () => {
  const prompts: string[] = [], events: TopicDecision[] = [];
  let images = 0;
  const error = await generateCardNews({ apiKey: "fixture", fontPath: FONT }, [], {
    timing: cardClock(), articles: ARTICLE_PORTS, judgeBackground: async () => ({ relevant: true }),
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(RSS) },
    complete: async (messages: Message[]) => {
      const topic = JSON.parse(String(messages[1]!.content)).topic as string;
      prompts.push(topic);
      return { ...EMPTY_HOOK, topic };
    },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND, fetch: async () => cpaImageResponse(images++) },
    render: renderCards, report: (event: TopicDecision) => events.push(event),
  }).then(() => null, reason => reason);
  expect(error?.reason).toBe("no_qualifying_topic");
  // Each fixture topic gets one regeneration; the run ends when the fixture's ready topics run out, below CARD_COPY_ATTEMPTS.
  expect(prompts).toHaveLength(4);
  expect(prompts[1]).toBe(prompts[0]);
  expect(prompts[2]).not.toBe(prompts[0]);
  expect(prompts[3]).toBe(prompts[2]);
  const rejections = events.filter(event => event.reason === "model_copy_rejected");
  expect(rejections.map(event => [event.detail, event.attempt])).toEqual(prompts.map((_, index) => ["invalid_hook", index + 1]));
}, 120_000);
