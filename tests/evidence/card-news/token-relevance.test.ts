import { expect, test } from "bun:test";
import { generateCardNews } from "../../../src/content/card-news";
import { articleFacts } from "../../../src/content/card-news-grounding";
import { trendEvidence, trendEvidenceReason, trendTopicKey } from "../../../src/content/card-news-trends";
import type { TopicDecision, TrendNews, TrendTopic } from "../../../src/content/card-news-trends";
import { cardClock } from "./fixture";
import { NEWS_NOW, articleResponse, rss } from "./trends-fixture";
import { item } from "./live-shape-fixture";

const ORDINALS = ["첫째", "둘째", "셋째"] as const;
const body = (index: number) => ORDINALS[index] + " 기사는 공개된 설명 자료에 구체적인 내용과 일정을 정리해 두었다. " +
  ORDINALS[index] + " 안내 창구에서는 세부 사항을 자료와 대조해 확인할 수 있다고 밝혔다.";
function topic(title: string, titles: readonly string[], source?: TrendTopic["source"]): TrendTopic {
  const news: readonly TrendNews[] = titles.map((headline, index) => ({ title: headline, snippet: "", source: "기사견본",
    url: `https://news.example.org/token/${index}`, articleText: body(index) }));
  return { key: trendTopicKey(title), title, traffic: 1000, publishedAt: new Date(NEWS_NOW).toISOString(), news,
    ...(source === undefined ? {} : { source }) };
}
const reason = (value: TrendTopic) => trendEvidenceReason(value, articleFacts(value.news));

test("a Google Trends phrase is relevant when each article holds every token separately", () => {
  const ready = topic("야구 한일전", ["야구 대표팀 평가전 한일전 선발 공개", "한일전 앞둔 야구 대표팀 훈련", "한일전 대표팀 야구 중계 안내"]);
  expect(ready.news.some(article => article.title.includes("야구 한일전"))).toBe(false);
  expect(reason(ready)).toBe("ready");
  expect(reason(topic("야구 한일전", ["야구 대표팀 훈련", "야구 중계 안내", "야구 일정 공개"]))).toBe("off_topic_evidence");
  expect(reason(topic("한국 일본 야구", ["일본 야구 한국 대표팀 선발", "한국 일본 야구 평가전 소식", "한국 야구 일본 투수 소식"]))).toBe("ready");
});
test("generic tokens never carry a multi-word keyword and one shared token stays excluded", () => {
  expect(reason(topic("새로 나온 AI 부정행위", ["AI 시험 부정행위 적발", "부정행위 막는 AI 감독", "AI 부정행위 대책"], "community:ppomppu"))).toBe("ready");
  expect(reason(topic("새로 나온 AI 부정행위", ["새로 나온 AI 서비스", "AI 신제품 소식", "나온 AI 평가"], "community:ppomppu"))).toBe("off_topic_evidence");
  expect(reason(topic("새로 나온 AI 부정행위", ["새로 나온 서비스", "나온 소식 관련 근황", "새로 나온 제품"], "community:ppomppu"))).toBe("off_topic_evidence");
});
test("community topics need max(2, ceil(0.6 x count)) significant tokens", () => {
  const title = "국가자격시험 AI 활용 부정행위";
  expect(reason(topic(title, ["국가자격시험 AI 부정행위 적발", "AI 활용 부정행위 수사", "국가자격시험 활용 부정행위"], "community:clien"))).toBe("ready");
  expect(reason(topic(title, ["국가자격시험 AI 일정", "AI 부정행위 기술", "국가자격시험 안내"], "community:clien"))).toBe("off_topic_evidence");
  expect(reason(topic(title, ["국가자격시험 AI 부정행위 적발", "AI 활용 부정행위 수사", "국가자격시험 활용 부정행위"]))).toBe("off_topic_evidence");
});
test("a single-token keyword keeps the whole-phrase rule and two relevant articles are still required", () => {
  expect(reason(topic("한일전", ["한일전 선발 공개", "한일전 훈련", "일정 안내"]))).toBe("ready");
  expect(reason(topic("한일전", ["한일전 선발 공개", "훈련 소식", "일정 안내"]))).toBe("off_topic_evidence");
});
test("the long first article cannot starve the distinct-article evidence (샤인머스캣 cause)", () => {
  const long = Array.from({ length: 60 }, (_, index) => `첫째 기사는 ${index}번째 항목의 구체적인 일정과 세부 내용을 정리해 두었다.`).join(" ");
  const value = topic("샤인머스캣", ["샤인머스캣 가격 동향", "샤인머스캣 수확 소식", "샤인머스캣 유통 안내"]);
  const news = [{ ...value.news[0]!, articleText: long }, value.news[1]!, value.news[2]!];
  const facts = articleFacts(news);
  expect(facts).toHaveLength(48);
  expect(new Set(facts.map(fact => fact.url)).size).toBe(3);
  expect(facts.map(fact => fact.id)).toEqual(facts.map((_, index) => `f${index}`));
  expect(trendEvidence({ ...value, news }, facts)).toEqual({ reason: "ready", articles: 3, relevantArticles: 3 });
});
test("the decision event reports distinct and relevant article counts", async () => {
  const decisions: TopicDecision[] = [];
  const xml = rss(item("야구 한일전", 1000, ["야구 대표팀 한일전 선발", "한일전 앞둔 야구 대표팀", "대표팀 야구 한일전 중계"]));
  let reads = 0;
  await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(), trends: { now: () => NEWS_NOW, fetch: async () => new Response(xml) },
    articles: { fetch: async () => articleResponse(body(reads++)) },
    complete: async () => ({"skip":"insufficient_facts"}),
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => { throw new Error("no photo"); },
      fetch: async () => { throw new Error("no photo"); } },
    render: async () => { throw new Error("no render"); }, report: decision => decisions.push(decision),
  })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
  expect(decisions.find(decision => decision.decision === "selected")).toMatchObject({ topic: "야구 한일전", articles: 3, relevantArticles: 3 });
});
