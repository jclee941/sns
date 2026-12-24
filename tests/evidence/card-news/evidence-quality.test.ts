import { expect, test } from "bun:test";
import { articleMetadata } from "../../../src/content/card-news-article";
import { articleFacts } from "../../../src/content/card-news-grounding";
import { generateCardNews } from "../../../src/content/card-news";
import { assessTrend, parseTrendsRss, photoEvidence, trendEvidenceReason, trendTopicKey } from "../../../src/content/card-news-trends";
import type { TopicDecision, TrendNews, TrendTopic } from "../../../src/content/card-news-trends";
import { cardClock } from "./fixture";
import { NEWS_NOW, articleResponse, rss } from "./trends-fixture";
import { item } from "./live-shape-fixture";

const BODIES = [
  "웨이브가 기존보다 구독 요금을 20% 인상하는 새 요금제를 공개했다. 새 요금제의 적용 시기는 가입자의 기존 결제일을 기준으로 정한다고 밝혔다.",
  "웨이브는 처음 도입한 요금제의 적용 대상과 할인 조건을 자세히 설명했다. 기존 가입자의 이용 기록과 저장한 콘텐츠는 변경 없이 유지된다고 안내했다.",
  "이용자는 변경된 요금제의 결제 금액을 가입 화면에서 미리 확인할 수 있다. 해지 신청은 다음 결제일 전에 계정 설정에서 접수할 수 있다고 공지했다.",
];
const news: readonly TrendNews[] = BODIES.map((articleText, index) => ({
  title: index < 2 ? "웨이브 구독 요금제 변경 안내" : "구독 서비스 변경 절차 안내", snippet: "",
  source: "기사견본", url: `https://news.example.org/evidence/${index}`, articleText,
}));
const topic: TrendTopic = { key: trendTopicKey("웨이브"), title: "웨이브", traffic: 1000,
  publishedAt: new Date(NEWS_NOW).toISOString(), news };
const reason = (value: TrendTopic) => trendEvidenceReason(value, articleFacts(value.news));

test.each(["[사진]", "[포토]", "[화보]", "[SE★포토]", "(사진)", "포토뉴스", "［포토］"])(
  "photo marker anywhere in the title is excluded before article reads: %s", async marker => {
    const photo = { ...news[0]!, title: `웨이브 소식 ${marker} 공개` };
    expect(photoEvidence(photo)).toBe(true);
    expect(assessTrend({ ...topic, news: [photo] }, []).candidate?.news).toEqual([]);
    expect(articleFacts([photo])).toEqual([]);
    let reads = 0;
    expect(await articleMetadata(photo, { fetch: async () => { reads++; return articleResponse(BODIES[0]!); } }))
      .toEqual({ status: "unavailable", reason: "article_metadata_missing" });
    expect(reads).toBe(0);
  });
test.each([
  "https://www.newsis.com/view/NISI20261115_0021533395",
  "https://www.chosun.com/entertainments/entertain_photo/2026/11/15/example/",
  "https://www.yna.co.kr/photo/20261115/example",
  "https://news.example.org/photo/a", "https://news.example.org/gallery/a", "https://news.example.org/pic/a",
])("photo URLs never become article evidence: %s", url => {
  const photo = { ...news[0]!, url };
  expect(photoEvidence(photo)).toBe(true);
  expect(articleFacts([photo])).toEqual([]);
});
test("ordinary article URLs and substantive news about photography remain accepted", () => {
  const article = { ...news[0]!, title: "웨이브 다큐멘터리 사진 저작권 계약 체결",
    snippet: "웨이브는 다큐멘터리 사진의 저작권 계약 조건을 처음 공개했다." };
  expect(photoEvidence(article)).toBe(false);
  expect(articleFacts([article])).toHaveLength(2);
});
test("caption-only snippets and event-description sentences do not count as facts", () => {
  const snippet = "그룹 아일릿이 시상식 레드카펫에 참석해 포즈를 취하고 있다.";
  expect(photoEvidence({ ...news[0]!, snippet })).toBe(true);
  const mixed = { ...news[0]!, articleText: `${BODIES[0]} ${snippet}` };
  expect(articleFacts([mixed]).map(fact => fact.text)).toEqual(articleFacts([news[0]!]).map(fact => fact.text));
});
test("appearance and emcee descriptions cannot pad substantive evidence", () => {
  const captions = [
    "배우가 행사장에 마련된 카메라 앞에서 아름다운 미모를 과시했다.",
    "방송인이 이번 시상식의 무대에서 행사를 맡은 사회자로 나섰다.",
    "가수가 취재진을 향해 밝은 미소를 지었고 카메라 앞에 섰다.",
  ];
  const rows = news.map((row, index) => ({ ...row, articleText: `${BODIES[index]} ${captions.join(" ")}` }));
  expect(articleFacts(rows).map(fact => fact.text)).toEqual(articleFacts(news).map(fact => fact.text));
});
test("downloaded photo titles and redirects into galleries are rejected", async () => {
  for (const photo of ["title", "redirect"] as const) {
    let reads = 0;
    const result = await articleMetadata(news[0]!, { fetch: async () => {
      reads++;
      return photo === "redirect" && reads === 1
        ? new Response(null, { status: 302, headers: { location: "/gallery/item" } })
        : new Response(`<meta property="og:title" content="${photo === "title" ? "[사진] 웨이브 행사" : "웨이브 소식"}"><article>${BODIES[0]}</article>`,
          { headers: { "content-type": "text/html" } });
    } });
    expect(result).toEqual({ status: "unavailable", reason: "article_metadata_missing" });
  }
});
test("three distinct articles with five or more substantive facts qualify", () => {
  expect(articleFacts(news)).toHaveLength(6);
  expect(reason(topic)).toBe("ready");
});
test("two articles remain insufficient even with six long facts", () => {
  const two = { ...topic, news: [{ ...news[0]!, articleText: BODIES.join(" ") }, news[1]!] };
  expect(articleFacts(two.news)).toHaveLength(6);
  expect(reason(two)).toBe("insufficient_facts");
});
test("URL tracking aliases cannot manufacture a third accepted article", () => {
  const duplicate = { ...topic, news: [news[0]!, news[1]!, { ...news[0]!, url: news[0]!.url + "?utm_source=duplicate#photo" }] };
  expect(reason(duplicate)).toBe("insufficient_facts");
});
test("five distinct facts at the 25-character boundary are required", () => {
  const facts = Array.from({ length: 5 }, (_, index) => ({
    id: `f${index}`, text: ["가", "나", "다", "라", "마"][index]! + "웨이브" + "설".repeat(21),
    url: news[index % 3]!.url, source: "기사견본",
  }));
  expect(facts.every(fact => [...fact.text].length === 25)).toBe(true);
  expect(trendEvidenceReason(topic, facts)).toBe("ready");
  expect(trendEvidenceReason(topic, facts.slice(0, 4))).toBe("insufficient_facts");
  expect(trendEvidenceReason(topic, facts.map(fact => ({ ...fact, text: fact.text.slice(0, -1) })))).toBe("insufficient_facts");
  expect(trendEvidenceReason(topic, facts.map(fact => ({ ...fact, text: facts[0]!.text })))).toBe("insufficient_facts");
});
test("relevance needs two distinct accepted articles, using titles or actual facts", () => {
  const offTopic = { ...topic, title: "무관한 인물" };
  expect(reason(offTopic)).toBe("off_topic_evidence");
  expect(reason({ ...offTopic, news: [{ ...news[0]!, title: "무관한 인물 인터뷰" }, ...news.slice(1)] })).toBe("off_topic_evidence");
  expect(reason({ ...topic, news: news.map(row => ({ ...row, title: "서비스 이용 안내" })) })).toBe("ready");
});
test("Korean spacing and Latin case/width normalize; related queries can establish relevance", () => {
  expect(reason({ ...topic, title: "웨 이 브" })).toBe("ready");
  expect(reason({ ...topic, title: "별개 검색어", relatedQueries: ["웨 이 브"] })).toBe("ready");
  const latin = news.map(row => ({ ...row, title: row.title.replace("웨이브", "WAVE") }));
  expect(reason({ ...topic, title: "ｗａ ｖｅ", news: latin })).toBe("ready");
  const parsed = parseTrendsRss(rss(item("별개 검색어", 1000, ["한국 기사 안내"]).replace("</item>",
    "<ht:related_queries><ht:related_query>웨이브</ht:related_query></ht:related_queries></item>")), NEWS_NOW);
  expect(parsed[0]!.relatedQueries).toEqual(["웨이브"]);
});
async function inspect(xml: string, bodies: readonly string[]) {
  const decisions: TopicDecision[] = [];
  let reads = 0, models = 0;
  await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(), trends: { now: () => NEWS_NOW, fetch: async () => new Response(xml) },
    articles: { fetch: async () => articleResponse(bodies[reads++]!) },
    complete: async () => { models++; return {"skip":"insufficient_facts"}; },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => { throw new Error("no photo"); },
      fetch: async () => { throw new Error("no photo"); } },
    render: async () => { throw new Error("no render"); }, report: decision => decisions.push(decision),
  })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
  return { decisions, reads, models };
}
test("the reported 웨이브 photo-gallery incident stops before article/model/image work", async () => {
  const xml = rss(item("웨이브", 1000, ["매력적인 아일릿", "[사진]미미미누, 2026 멜론뮤직어워드 사회 맡았어요"])
    .replace("https://news.example.org/%EC%9B%A8%EC%9D%B4%EB%B8%8C/0", "https://www.newsis.com/view/NISI20261115_0021533395"));
  const result = await inspect(xml, []);
  expect(result.reads).toBe(0);
  expect(result.models).toBe(0);
  expect(result.decisions).toContainEqual(expect.objectContaining({ event: "card_topic_decision", decision: "excluded",
    reason: "off_topic_evidence", topic: "웨이브" }));
});
test("off-topic and thin-body decisions never consume a copy attempt", async () => {
  const offTopic = await inspect(rss(item("다른 인물", 1000, ["서비스 안내 기사", "요금제 안내 기사", "계정 설정 안내"])), BODIES);
  expect(offTopic.models).toBe(0);
  expect(offTopic.decisions[0]!.reason).toBe("off_topic_evidence");
  const thin = await inspect(rss(item("웨이브", 1000, ["웨이브 안내 기사", "웨이브 요금 기사", "웨이브 계정 안내"])),
    [BODIES[0]!, BODIES[1]!, BODIES[0]!]);
  expect(thin.models).toBe(0);
  expect(thin.decisions[0]!.reason).toBe("insufficient_facts");
});
