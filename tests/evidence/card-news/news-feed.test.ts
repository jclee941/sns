import { expect, test } from "bun:test";
import { fetchNewsTopics, GOOGLE_NEWS_KR_URL, mergeCardTopics, parseNewsTopStories, selectNewsStories } from "../../../src/content/card-news-community";
import { articleMetadata } from "../../../src/content/card-news-article";
import { assessTrend, rankTrends, trendEvidence, trendTopicKey } from "../../../src/content/card-news-trends";
import type { TopicDecision, TrendTopic } from "../../../src/content/card-news-trends";
import { generateCardNews } from "../../../src/content/card-news";
import type { Message } from "../../../src/content/writer";
import { ARTICLE_BODIES, NEWS_NOW, NEWS_SELECTION, TREND, rss } from "./trends-fixture";
import { cardClock, cpaImageResponse, requestedPrompt, syntheticBackground } from "./fixture";

const NOW = Date.parse("2026-11-15T10:00:00Z");
const fixture = () => Bun.file(new URL("./fixtures/google-news-top.xml", import.meta.url)).text();

test("top-stories RSS becomes google_news topics with clustered coverage, dropping photo galleries, stale and community links", async () => {
  const topics = await parseNewsTopStories(await fixture(), NOW);
  expect(topics.map(topic => topic.title)).toEqual(["운전대 없는 테슬라 ‘사이버캡’, 美서 4000만원에 개인 판매", "수도권 지하철 요금 다음 달부터 150원 인상"]);
  const [tesla, metro] = topics;
  expect(tesla).toMatchObject({ key: trendTopicKey(tesla!.title), source: "google_news", traffic: 20_000 });
  expect(metro?.traffic).toBe(16_667);
  expect(tesla?.news.map(article => article.source)).toEqual(["조선일보", "전자신문", "지디넷코리아"]);
  expect(tesla?.news[1]?.title).toBe("테슬라 2인승 로보택시 '사이버캡' 개인판매 시작");
  expect(metro?.news.map(article => article.source)).toEqual(["한겨레", "경향신문"]);
  for (const article of topics.flatMap(topic => topic.news)) {
    expect(new URL(article.url).hostname).toBe("news.google.com");
    expect(article.snippet).toBe("");
    expect(article.articleText).toBeUndefined();
  }
  expect(await parseNewsTopStories("<!DOCTYPE rss>" + await fixture(), NOW)).toEqual([]);
  expect(await parseNewsTopStories(await fixture(), NOW + 3 * 86_400_000)).toEqual([]);
});

test("feed read is one bounded GET of the fixed KR URL and links resolve through the Google batchexecute resolver", async () => {
  const requests: Request[] = [];
  const topics = await fetchNewsTopics({ now: () => NOW, fetch: async request => {
    requests.push(request);
    if (request.url === GOOGLE_NEWS_KR_URL) return new Response(await fixture());
    const resolver = request.method === "POST";
    return new Response(resolver ? JSON.stringify([["wrb.fr", "Fbv4je", JSON.stringify(["garturlres", `https://www.publisher.example/${requests.length}`, 1])]])
      : '<c-wiz data-n-a-sg="SIGNATURE" data-n-a-ts="1763100000"></c-wiz>');
  } });
  expect(requests[0]?.url).toBe(GOOGLE_NEWS_KR_URL);
  expect(requests[0]?.redirect).toBe("error");
  expect(requests.filter(request => request.url === GOOGLE_NEWS_KR_URL)).toHaveLength(1);
  expect(requests.filter(request => request.url.startsWith("https://news.google.com/_/DotsSplashUi/data/batchexecute"))).toHaveLength(5);
  expect(topics.flatMap(topic => topic.news).every(article => new URL(article.url).hostname === "www.publisher.example")).toBe(true);
  expect(await fetchNewsTopics({ now: () => NOW, fetch: async () => new Response("down", { status: 503 }) })).toEqual([]);
});

test("google_news merges with Trends by key, ranks by the same traffic rule and uses partial headline-token relevance", () => {
  const story: TrendTopic = { ...TREND, source: "google_news", traffic: 20_000 };
  const merged = mergeCardTopics([{ ...TREND, traffic: 1000 }], [story], []);
  expect(merged).toHaveLength(1);
  expect(merged[0]?.source).toBe("google_news");
  const rival = { ...TREND, key: "trend:다른영화", title: "다른 영화", traffic: 10_000 };
  expect(rankTrends([rival, { ...TREND, source: "google_news" as const, traffic: 20_000 }], [])[0]?.source).toBe("google_news");
  expect(rankTrends([rival, { ...TREND, source: "google_news" as const, traffic: 1000 }], [])[0]?.key).toBe(rival.key);
  // A full headline is not a search keyword: 60% of its significant tokens establish relevance, as for community titles.
  const headline = "가을극장 특별 상영 프로그램 공개";
  const asNews = { ...TREND, title: headline, source: "google_news" as const };
  expect(trendEvidence(asNews, TREND.facts).relevantArticles).toBeGreaterThanOrEqual(2);
  expect(trendEvidence({ ...asNews, source: "google_trends" }, TREND.facts).relevantArticles).toBeLessThan(2);
  // Google's coverage cluster paraphrases the headline: two shared tokens suffice there, not for a community title.
  const paraphrased = { ...asNews, title: "가을극장 영화제 관객 열기 뜨거운 현장 분위기 전해져" };
  expect(trendEvidence(paraphrased, TREND.facts).relevantArticles).toBeGreaterThanOrEqual(2);
  expect(trendEvidence({ ...paraphrased, source: "community:clien" }, TREND.facts).relevantArticles).toBeLessThan(2);
  expect(trendEvidence({ ...asNews, title: "가을극장 주변 맛집 거리 새단장 마쳤" }, TREND.facts).reason).toBe("off_topic_evidence");
  expect(assessTrend(asNews, [asNews.title]).reason).toBe("reused_topic");
});

test("article reader keeps one og:image URL as metadata and nothing else", async () => {
  const page = (meta: string) => new Response(`<html><head>${meta}</head><body><article><p>${ARTICLE_BODIES["/film"]}</p></article></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8" } });
  const news = { title: "가을극장", snippet: "", source: "문화소식(견본)", url: "https://example.test/film" };
  const one = await articleMetadata(news, { fetch: async () => page('<meta property="og:image" content="/lead.jpg">') });
  expect(one.status === "ok" && one.news.leadImage).toBe("https://example.test/lead.jpg");
  const two = await articleMetadata(news, { fetch: async () =>
    page('<meta property="og:image" content="https://example.test/a.jpg"><meta property="og:image" content="https://example.test/b.jpg">') });
  expect(two.status === "ok" && two.news.leadImage).toBeUndefined();
  const unsafe = await articleMetadata(news, { fetch: async () => page('<meta property="og:image" content="http://127.0.0.1/x.jpg">') });
  expect(unsafe.status === "ok" && unsafe.news.leadImage).toBeUndefined();
});

const LEAD = syntheticBackground(7), LEAD_URL = "https://example.test/lead-photo.png";
const LEAD_BASE64 = Buffer.from(LEAD).toString("base64");
const SCENE = "A quiet cinema auditorium with rows of red velvet seats under warm dim light and an empty stage";
const STORY = [["/film", "가을극장 영화제 특별 상영 소식", "문화소식(견본)"], ["/event", "가을극장 감독과 만나는 행사 공개", "상영노트(견본)"],
  ["/guide", "가을극장 특별 상영 회차별 좌석 운영과 관객 안내 공개", "상영노트(견본)"]] as const;
const topStories = `<rss version="2.0"><channel><item><title>가을극장 - 문화소식(견본)</title><link>https://example.test/film</link>
<pubDate>${new Date(NEWS_NOW).toUTCString()}</pubDate><description>${Bun.escapeHTML(`<ol>${STORY.map(([path, title, source]) =>
  `<li><a href="https://example.test${path}" target="_blank">${title}</a>&nbsp;&nbsp;<font color="#6f6f6f">${source}</font></li>`).join("")}</ol>`)}</description>
<source url="https://example.test">문화소식(견본)</source></item></channel></rss>`;

async function newsCard(options: { readonly leadImage: boolean; readonly describe?: () => Promise<unknown> }) {
  const imageBodies: string[] = [], describeCalls: Message[][] = [], events: TopicDecision[] = [], articleUrls: string[] = [];
  let images = 0;
  const card = await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(),
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss()) },
    news: { now: () => NEWS_NOW, fetch: async request => {
      expect(request.url).toBe(GOOGLE_NEWS_KR_URL);
      return new Response(topStories);
    } },
    articles: { fetch: async request => {
      articleUrls.push(request.url);
      if (request.url === LEAD_URL) return new Response(new Uint8Array(LEAD), { headers: { "content-type": "image/png" } });
      const body = ARTICLE_BODIES[new URL(request.url).pathname as keyof typeof ARTICLE_BODIES];
      return new Response(`<html><head>${options.leadImage ? `<meta property="og:image" content="${LEAD_URL}">` : ""}</head>` +
        `<body><article><p>${body}</p></article></body></html>`, { headers: { "content-type": "text/html; charset=utf-8" } });
    } },
    complete: async () => NEWS_SELECTION,
    judgeBackground: async () => ({ relevant: true }), detectText: async () => "clear",
    describeLeadPhoto: async messages => { describeCalls.push(messages); return options.describe ? options.describe() : { scene: SCENE }; },
    backgroundProgress() {}, backgroundError() {}, report: event => events.push(event),
    render: async (_copy, backgrounds) => backgrounds.map(bytes => new Uint8Array(bytes ?? [])),
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => LEAD,
      fetch: async (_url, init) => { imageBodies.push(String(init.body)); return cpaImageResponse(images++); } },
  });
  return { card, imageBodies, describeCalls, events, articleUrls };
}

test("a google_news card describes the lead photo in words; its URL and pixels never reach the image generator", async () => {
  const { card, imageBodies, describeCalls, events, articleUrls } = await newsCard({ leadImage: true });
  expect(card.copy.topic).toBe("trend:가을극장");
  expect(events.find(event => event.decision === "selected" && event.reason === "ready")).toMatchObject({ source: "google_news" });
  expect(articleUrls.filter(url => url === LEAD_URL)).toHaveLength(1);
  expect(describeCalls).toHaveLength(1);
  const content = describeCalls[0]![1]!.content as unknown as { type: string; image_url?: { url: string } }[];
  expect(content[0]?.image_url?.url).toBe(`data:image/png;base64,${LEAD_BASE64}`);
  expect(imageBodies).toHaveLength(card.copy.slides.length);
  for (const body of imageBodies) {
    expect(requestedPrompt(body)).toContain(JSON.stringify({ leadScene: SCENE }));
    expect(body).not.toContain(LEAD_URL);
    expect(body).not.toContain("lead-photo");
    expect(body).not.toContain(LEAD_BASE64.slice(0, 64));
    expect(JSON.parse(body).contents?.[0]?.parts ?? [{}]).toHaveLength(1);
  }
  expect(JSON.stringify(card)).not.toContain(LEAD_URL);
}, 120_000);

test.each([
  ["no og:image", { leadImage: false }],
  ["a failed description", { leadImage: true, describe: async () => { throw new Error("vision down"); } }],
  ["a description carrying a URL", { leadImage: true, describe: async () => ({ scene: `A stage seen at ${LEAD_URL}` }) }],
] as const)("%s keeps the current text-only background prompt", async (_label, options) => {
  const { imageBodies } = await newsCard(options);
  expect(imageBodies.length).toBeGreaterThan(0);
  for (const body of imageBodies) {
    expect(requestedPrompt(body)).not.toContain("leadScene");
    expect(body).not.toContain(LEAD_URL);
  }
}, 120_000);

test("selectNewsStories caps politics at two when diverse categories exist and backfills only if non-politics run short", () => {
  const mk = (index: number, title: string): TrendTopic => ({
    key: `news:${index}`, title, traffic: 20_000 - index * 1000, publishedAt: new Date(NOW).toISOString(),
    source: "google_news", news: [{ title, snippet: "", source: "언론", url: `https://example.test/${index}` }],
  });
  const mixed = [
    mk(1, "국회 본회의 예산안 표결"),
    mk(2, "대통령실 국정 과제 발표"),
    mk(3, "총선 선거 공약 발표"),
    mk(4, "여야 정당 대선 경선 일정"),
    mk(5, "가을 극장 신작 개봉"),
    mk(6, "프로야구 한국시리즈 일정"),
    mk(7, "봄맞이 마트 할인 행사"),
    mk(8, "스마트폰 신제품 출시"),
  ];
  expect(selectNewsStories(mixed).map(story => story.key))
    .toEqual(["news:1", "news:2", "news:5", "news:6", "news:7", "news:8"]);
  const mostlyPolitics = mixed.slice(0, 6);
  expect(selectNewsStories(mostlyPolitics).map(story => story.key))
    .toEqual(["news:1", "news:2", "news:5", "news:6", "news:3", "news:4"]);
});
