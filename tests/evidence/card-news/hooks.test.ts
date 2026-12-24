import { expect, test } from "bun:test";
import { generateCardNews } from "../../../src/content/card-news";
import { rankTrends, trendHookScore } from "../../../src/content/card-news-trends";
import type { SelectedTrend } from "../../../src/content/card-news-trends";
import { ARTICLE_PORTS, CULTURE_ITEM, NEWS_NOW, POLITICS_ITEM, TREND, rss } from "./trends-fixture";
import { cardClock } from "./fixture";

const story = (text: string, traffic = 1000, key = "trend:견본"): SelectedTrend => ({
  ...TREND, key, traffic, facts: [{ id: "f0", text, url: TREND.news[0]!.url, source: "기사견본" }],
});
test.each([
  ["일반 안내문을 게시하며 운영 절차에 관한 자료를 공개했다.", 0],
  ["관객 100만 명을 기록했다.", 2],
  ["가격은 기존보다 20% 인상됐으며 처음 적용된다고 밝혔다.", 3],
  ["배우 김지원이 출연 계약을 맺었다.", 1],
  ["Samsung 제품이 공개됐다.", 1],
  ["삼성전자가 신제품의 세부 사양을 공개했다.", 1],
  ["역대 최초의 역전 기록으로 깜짝 반전이 일어났다.", 1],
  ["구독 가격이 오른 이유와 적용 시기를 공개했다.", 1],
])("accepted facts supply bounded hook signals: %s", (text, score) => {
  expect(trendHookScore(story(text))).toBe(score);
});
test("signals saturate at four and discovery titles cannot create hook points", () => {
  const all = "배우 김지원이 역대 최초로 관객 100만 명을 기록했고 기존보다 20% 늘었다.";
  expect(trendHookScore(story(all.repeat(100)))).toBe(4);
  const titleOnly: SelectedTrend = { ...story("안내 자료를 게시했다."), title: all };
  expect(trendHookScore(titleOnly)).toBe(0);
});
test("hook signals break near traffic ties and demote a zero-hook announcement", () => {
  const dry = story("설명 자료를 공개했다.", 1050, "trend:건조");
  const hook = story("역대 최초로 관객 100만 명을 기록했다.", 1000, "trend:반전");
  expect(rankTrends([dry, hook], []).map(row => row.key)).toEqual([hook.key, dry.key]);
  expect(rankTrends([hook, dry], []).map(row => row.key)).toEqual([hook.key, dry.key]);
});
test("larger search demand beats hook points across traffic tiers", () => {
  const popular = story("안내 자료를 게시했다.", 10_000, "trend:인기");
  const hook = story("역대 최초로 관객 100만 명을 기록했다.", 1000, "trend:반전");
  expect(rankTrends([hook, popular], [])[0]!.key).toBe(popular.key);
});
test("equal hook scores keep exact traffic order and stable ties", () => {
  const first = story("처음 공개한 자료다.", 1050, "trend:가");
  const second = story("처음 설명한 내용이다.", 1000, "trend:나");
  expect(rankTrends([second, first], [])[0]!.key).toBe(first.key);
  expect(rankTrends([{ ...second, traffic: 1050 }, first], [])[0]!.key).toBe(first.key);
});
test.each([
  [CULTURE_ITEM, "casual", "banmal", true],
  [POLITICS_ITEM, "neutral", "haeyoche", false],
  [CULTURE_ITEM.replaceAll("가을극장", "화재 소식"), "respectful", "haeyoche", false],
] as const)("copy input exposes factual hook policies as structured fields: %s", async (xml, tone, register, hypeAllowed) => {
  const inputs: Record<string, unknown>[] = [];
  await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(), trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(xml)) }, articles: ARTICLE_PORTS,
    complete: async messages => { inputs.push(JSON.parse(String(messages[1]!.content))); return {"skip":"insufficient_facts"}; },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), fetch: async () => { throw new Error("no photo"); },
      readFile: async () => { throw new Error("no photo"); } },
    render: async () => { throw new Error("no render"); }, report() {},
  })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
  expect(inputs).toHaveLength(1);
  expect(inputs[0]!.editorialPolicy).toEqual({
    cover: { style: "curiosity_gap", register, lead: "most_surprising_sourced_action_or_change", follow: "sourced_twist_or_change" },
    narrative: ["기", "승", "전", "결"], strikingFactsPerSlide: 1, closing: "topic_specific_question_or_takeaway",
      captionLayout: ["lines", "blank", "question"],
    cardClosing: tone === "respectful" ? "topic_specific_question" : "gentle_share_question",
    grounding: { factsOnly: true, inventFacts: false, exaggerateNumbers: false, addOpinionOrAccusation: false },
    skipWithoutInterestingFacts: "insufficient_facts", skipPhotoOnlyFacts: "insufficient_facts",
    sensitiveTone: tone, hypeAllowed,
  });
});
