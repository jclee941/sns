import { expect, test } from "bun:test";
import { assessTrend, parseTrendsRss, rankTrends, trendAccessibility } from "../../../src/content/card-news-trends";
import type { SelectedTrend, TopicDecision } from "../../../src/content/card-news-trends";
import { generateCardNews } from "../../../src/content/card-news";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { recentCardTopics } from "../../../src/content/card-news-policy";
import { BACKGROUND, cardClock, cpaImageResponse, syntheticBackground } from "./fixture";
import { NEWS_NOW, articleResponse, rss } from "./trends-fixture";
import { item, selection, supportedBody, supportedItem } from "./live-shape-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const INDUSTRY = supportedItem("회사 가스터빈 실적", 1_000_000, ["회사가 산업 설비 관련 자료를 공개했다."]);
const CONSUMER = supportedItem("장보기 할인 가격", 100, ["마트가 장보기 할인 가격을 안내했다."]);
const ENTERTAINMENT = supportedItem("배우의 새 영화", 200, ["배우가 새 영화의 상영 일정을 공개했다."]);
const INDUSTRY_BODY = "회사가 가스터빈 공급 계약에 관한 내용을 공개하며 발표 자료를 게시했다. 발표 자료에는 설비 납품 일정과 회사의 사업 계획이 함께 담겨 있다. 회사는 다음 설명회에서 계약의 세부 내용을 소개할 예정이라고 밝혔다.";
const CONSUMER_BODY = "마트가 장보기 할인 가격을 공개하며 매장에 행사 안내문을 게시했다. 할인 행사는 다음 안내가 나올 때까지 같은 매장에서 진행된다고 설명했다. 매장에서는 행사 품목과 이용 방법을 안내문을 통해 확인할 수 있다고 밝혔다.";
const ENTERTAINMENT_BODY = "배우가 새 영화의 상영 일정을 공개하며 영화제에 관한 설명 자료를 게시했다. 영화 상영 뒤 관객과 배우가 함께 작품에 관해 이야기하는 행사가 열린다. 행사 참여 방법은 영화제 홈페이지의 안내문에서 확인할 수 있다고 밝혔다.";
const topics = (xml: string): SelectedTrend[] => parseTrendsRss(xml, NEWS_NOW).flatMap(topic => assessTrend(topic, []).candidate ?? []);
async function generate(xml: string, previous: readonly string[] = [], hiddenIndustry = false) {
  const decisions: TopicDecision[] = [];
  const prompts: string[] = [];
  let image = 0;
  const result = await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, previous, {
    timing: cardClock(), trends: { now: () => NEWS_NOW, fetch: async () => new Response(xml) },
    articles: { fetch: async request => {
      const [, title, index] = decodeURIComponent(new URL(request.url).pathname).split("/");
      return articleResponse(supportedBody(title!, Number(index), request.url.includes(encodeURIComponent("회사")) ||
      hiddenIndustry && request.url.includes(encodeURIComponent("새로운"))
      ? INDUSTRY_BODY : request.url.includes(encodeURIComponent("장보기")) ? CONSUMER_BODY : ENTERTAINMENT_BODY));
    } },
    judgeBackground: async () => ({ relevant: true }), complete: async messages => {
      prompts.push(String(messages[0]!.content));
      const input = JSON.parse(String(messages[1]!.content));
      const raw = selection({ key: input.topic, tone: input.tone, facts: input.facts });
      raw.caption.text = `${input.facts[0].text.split(" ")[0]} 소식이야.\n\n${input.facts[0].text.split(" ")[0]} 소식은 어떻게 봐?`;
      return raw;
    },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
      fetch: async () => cpaImageResponse(image++) },
    render: async () => Array.from({ length: 5 }, (_, i) => syntheticBackground(i + 50)),
    report: event => decisions.push(event),
  });
  return { result, decisions, prompts };
}
test("easy consumer and entertainment topics outrank single-company finance regardless of traffic", () => {
  const ranked = rankTrends(topics(rss(INDUSTRY, CONSUMER, ENTERTAINMENT)), []);
  expect(ranked[0]!.key).not.toContain("회사");
  expect(ranked.at(-1)!.key).toContain("회사");
  expect(trendAccessibility(ranked.at(-1)!).hard).toBe(true);
  expect(trendAccessibility(ranked[0]!).hard).toBe(false);
});
test.each(["NASDAQ:TSLA", "기업 (005930)", "$AAPL", "기업의 가스터빈 공급", "기업의 DB형 사외적립", "기업의 지배구조"])(
  "specialist signal %s ranks down without exclusion", title => {
    const candidate: SelectedTrend = { ...topics(rss(CONSUMER))[0]!, title, facts: [], category: "general" };
    expect(trendAccessibility(candidate).hard).toBe(true);
    expect(rankTrends([candidate], [])).toEqual([candidate]);
  });
test.each(["국민연금 수령 안내", "버스 요금 변경", "건강 검진 안내", "마트 장보기 할인"])(
  "widely felt everyday notice %s receives an accessibility preference", title => {
    const candidate = { category: "general" as const, title, facts: [] };
    expect(trendAccessibility(candidate)).toMatchObject({ hard: false });
    expect(trendAccessibility(candidate).score).toBeGreaterThan(40);
  });
test("health and plain finance count as familiar without promoting specialist corporate finance", () => {
  expect(trendAccessibility({ category: "health", title: "수면 습관 변화", facts: [] })).toEqual({ score: 40, hard: false });
  expect(trendAccessibility({ category: "finance", title: "기준금리 동결 소식", facts: [] })).toEqual({ score: 40, hard: false });
  expect(trendAccessibility({ category: "finance", title: "기업의 주가와 영업이익 공시", facts: [] })).toEqual({ score: -100, hard: true });
});
test("grounded easy copy is selected and the hard topic gets an easier_preferred diagnostic", async () => {
  const { result, decisions, prompts } = await generate(rss(INDUSTRY, CONSUMER));
  expect(result.copy.topic).toBe("trend:장보기할인가격");
  expect(result.category).toBeDefined();
  expect(result.hard).toBe(false);
  expect(decisions).toContainEqual(expect.objectContaining({ reason: "easier_preferred", topic: "회사 가스터빈 실적" }));
  expect(prompts[0]).toContain("한 장에는 한 가지");
  expect(prompts[0]).toContain("전문용어");
});
test("the only grounded hard topic remains eligible and still produces a card", async () => {
  const { result } = await generate(rss(INDUSTRY), ["day-hard", "day-category:general"]);
  expect(result.copy.topic).toBe("trend:회사가스터빈실적");
  expect(result.hard).toBe(true);
});
test("a fresh category beats a repeated category and records category_variety_preferred", async () => {
  const { result, decisions } = await generate(rss(CONSUMER, ENTERTAINMENT), ["day-category:entertainment"]);
  expect(result.copy.topic).toBe("trend:장보기할인가격");
  expect(decisions).toContainEqual(expect.objectContaining({ topic: "배우의 새 영화", reason: "category_variety_preferred" }));
});
const COVERED_FILM = ["article-title:인기 배우의 영화 상영 일정 조정"];
test("a lower-traffic fresh story beats a continuing story and records why", async () => {
  const { result, decisions } = await generate(rss(ENTERTAINMENT, CONSUMER), COVERED_FILM);
  expect(result.copy.topic).toBe("trend:장보기할인가격");
  expect(decisions).toContainEqual(expect.objectContaining({
    topic: "배우의 새 영화", decision: "excluded", reason: "story_variety_preferred",
  }));
});
test("a continuing story still produces a card when it is the only grounded choice", async () => {
  const { result } = await generate(rss(ENTERTAINMENT), COVERED_FILM);
  expect(result.copy.topic).toBe("trend:배우의새영화");
});
test("a ready fresh-category top topic leaves lower-demand topics unread as lower_rank", async () => {
  const { result, decisions } = await generate(rss(CONSUMER, ENTERTAINMENT), ["day-category:general"]);
  expect(result.copy.topic).toBe("trend:배우의새영화");
  expect(decisions).toContainEqual(expect.objectContaining({ topic: "장보기 할인 가격", reason: "lower_rank" }));
});
test("after a hard candidate the next hard story cannot displace even a repeated easy category", async () => {
  const { result, decisions } = await generate(rss(INDUSTRY, ENTERTAINMENT), ["day-hard", "day-category:entertainment"]);
  expect(result.copy.topic).toBe("trend:배우의새영화");
  expect(result.hard).toBe(false);
  expect(decisions).toContainEqual(expect.objectContaining({ topic: "회사 가스터빈 실적", reason: "easier_preferred" }));
});
test("article facts can rank down an apparently easy discovery headline before copy selection", async () => {
  const hidden = supportedItem("새로운 제품 소식", 2_000_000, ["회사가 새로운 제품을 공개했다."]);
  const { result } = await generate(rss(hidden, CONSUMER), [], true);
  expect(result.copy.topic).toBe("trend:장보기할인가격");
  expect(result.hard).toBe(false);
  // RSS topic labels cannot make technical article facts easy.
  const measured = { ...topics(rss(hidden))[0]!, facts: [{ id: "f0", text: INDUSTRY_BODY, source: "기사견본", url: "https://example.test/article" }] };
  expect(trendAccessibility(measured).hard).toBe(true);
});
test("daily persisted categories rotate and a second hard group loses to an easy alternative", async () => {
  const dir = await createTempDir("card-category-spread-");
  const at = Date.parse("2026-11-12T08:00:00+09:00");
  try {
    const store = createNormalPostStore(dir, "123");
    const pool = [
      { ...topics(rss(CONSUMER))[0]!, category: "food" as const },
      { ...topics(rss(ENTERTAINMENT))[0]!, category: "entertainment" as const },
      ...topics(rss(
        supportedItem("아이돌 콘서트", 9_000_000, ["아이돌이 콘서트 일정을 알렸다."]),
        supportedItem("프로야구 시범경기", 500, ["프로야구 시범경기가 열렸다."]),
        supportedItem("휴대폰 수리", 400, ["휴대폰 수리 센터가 문을 열었다."]),
      )),
      ...topics(rss(INDUSTRY)),
    ];
    await store.lock();
    try {
      // The day's first candidate was already a specialist finance story.
      await store.save({ id: "hard-first", kind: "normal", normalTheme: "card-news", persona: "eunji",
        createdAt: new Date(at).toISOString(), topic: "trend:기업연금적립", main: "기업 연금 적립 소식", reply: "", links: [], images: [], status: "draft",
        cardCandidate: { day: "2026-11-12", number: 1, total: 5, tick: Math.floor(at / 600_000), slot: 8, articles: [],
          category: "finance", hard: true } });
      for (let i = 1; i < 5; i++) {
        const now = at + i * 3 * 3_600_000, history = recentCardTopics((await store.read()).drafts, now);
        const available = pool.filter(topic => !history.includes(topic.key));
        const chosen = rankTrends(available, history)[0]!, hard = trendAccessibility(chosen).hard;
        expect(hard).toBe(false);
        await store.save({ id: `easy-${i}`, kind: "normal", normalTheme: "card-news", persona: "eunji",
          createdAt: new Date(now).toISOString(), topic: chosen.key, main: `새 주제 ${i}`, reply: "", links: [], images: [], status: "draft",
          cardCandidate: { day: "2026-11-12", number: i + 1, total: 5, tick: Math.floor(now / 600_000), slot: 8 + i * 3, articles: [],
            category: chosen.category, hard } });
      }
    } finally { await store.unlock(); }
    const saved = (await store.read()).drafts;
    expect(new Set(saved.map(draft => draft.cardCandidate!.category)).size).toBe(5);
    expect(saved.filter(draft => draft.cardCandidate!.hard)).toHaveLength(1);
    expect(recentCardTopics(saved, at + 86_400_000).filter(value => value.startsWith("day-"))).toEqual([]);
    expect(rankTrends(topics(rss(INDUSTRY)), ["day-hard"])).toHaveLength(1);
  } finally { await removeTempDir(dir); }
});
