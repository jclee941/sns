import { expect, test } from "bun:test";
import { classifyTrend, fetchTrends, parseTrendsRss, reusedCardTopic, selectTrend, storyCovered, trendTopicKey, TRENDS_KR_URL } from "../../../src/content/card-news-trends";
import { generateCardNews, parseNewsCardCopy } from "../../../src/content/card-news";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND } from "./fixture";
import { CULTURE_ITEM, NEWS_COPY, NEWS_NOW, NEWS_SELECTION, POLITICS_ITEM, RSS, TREND, rss } from "./trends-fixture";

test("strict Korean RSS prefers the most searched story; the cultural one follows by traffic", () => {
  const topics = parseTrendsRss(RSS, NEWS_NOW), selected = selectTrend(topics, []);
  expect(topics).toHaveLength(2);
  expect(topics[0]!.traffic).toBe(1_000_000);
  expect(selected?.key).toBe("trend:대통령선거");
  expect(selectTrend(topics.filter(topic => topic.key === "trend:가을극장"), [])?.key).toBe("trend:가을극장");
  expect(selectTrend(topics.filter(topic => topic.key === "trend:대통령선거"), []))
    .toMatchObject({ key: "trend:대통령선거", category: "politics", tone: "neutral" });
});
test("reused topics normalize spaces and punctuation and never re-enter the queue", () => {
  expect(trendTopicKey("가을 극장!")).toBe(TREND.key);
  expect(selectTrend(parseTrendsRss(rss(CULTURE_ITEM), NEWS_NOW), [TREND.key])).toBeNull();
  expect(selectTrend(parseTrendsRss(rss(CULTURE_ITEM), NEWS_NOW), ["가을 극장!"])).toBeNull();
});
test("different November 24 and November 29 titles continue the same impeachment story without triggering reuse", () => {
  const previous = ["조희대 대법원장 탄핵 추진에 국회랑 법원이 들썩여. 국민의힘은 중단을 촉구하고 전국법관대표회의도 반발했어."];
  const topic = { ...TREND, news: [], title: "전국 법관 대표들이 모이는 회의에 탄핵 중단 안건이 예고됐어." };
  expect(storyCovered(topic, previous)).toBe(true);
  expect(reusedCardTopic(topic, previous)).toBe(false);
});
test.each(["전국 법관 대표 회의 탄핵 안건", "법관 대표들 탄핵 중단"])(
  "article titles match the recent story across spacing variations: %s", title => {
    const topic = { ...TREND, news: TREND.news.map(article => ({ ...article, title })) };
    expect(storyCovered(topic, ["article-title:전국법관대표회의 탄핵 반대"])).toBe(true);
  });
test.each([
  ["대통령 선거 관련 발표", ["국회 예산 관련"]],
  ["대통령 선거 공약 발표", ["대통령 국회 방문 발표"]],
  ["대통령 선거 공약", ["대통령 도착", "article-title:선거 투표", "recent-closing:대통령 선거 공약?", "article-url:https://example.test/대통령-선거"]],
  ["법관 탄핵 안건", ["탄핵 국회 법관"]],
  ["법관 탄핵 안건 상정", ["법관 탄핵 안건 심사"]],
] as const)("a shared generic word, one key word, or evidence split across history cannot match: %s", (title, history) => {
  expect(storyCovered({ ...TREND, title, news: [] }, history)).toBe(false);
});
test.each(["정치인", "총선", "살인 사건", "화재 사고", "별세", "환자 치료", "건강 효능", "비트코인 투자", "체중 감량", "면역 영양제", "추천 종목"])(
  "admits %s as source subject matter without removing factual evidence", text => {
    const xml = rss(CULTURE_ITEM.replace("프로그램 소개와 감독 대화가 예정돼 있다.", `${text} 소식이 전해졌다.`));
    expect(selectTrend(parseTrendsRss(xml, NEWS_NOW), [])).not.toBeNull();
  });
test("non-Korean sources, insufficient evidence and an empty feed have no qualifying topic", () => {
  expect(selectTrend([{ ...TREND, news: [{ ...TREND.news[0]!, title: "Movie festival news", snippet: "A film was released." }] }], [])).toBeNull();
  expect(selectTrend(parseTrendsRss(rss(CULTURE_ITEM.replace("<title>가을극장</title>",
    "<title>Movie festival</title><ht:related_queries><ht:related_query>가을극장</ht:related_query></ht:related_queries>")), NEWS_NOW), [])).not.toBeNull();
  expect(selectTrend([{ ...TREND, news: [{ ...TREND.news[0]!, title: "영화 소식", snippet: "" }] }], [])).toBeNull();
  expect(selectTrend(parseTrendsRss(rss(), NEWS_NOW), [])).toBeNull();
});
test("old and future items do not qualify as recent", () => {
  expect(parseTrendsRss(RSS, NEWS_NOW + 49 * 3_600_000)).toEqual([]);
  expect(parseTrendsRss(RSS, NEWS_NOW - 2 * 3_600_000)).toEqual([]);
});
test.each([
  "<rss><channel>",
  RSS.replace('version="2.0"', 'version="1.0"'),
  RSS.replace("<title>가을극장</title>", "<title>가을극장</title><title>중복 제목</title>"),
  RSS.replace("20K+", "many"),
  RSS.replace("Thu, 12 Nov 2026 16:00:00 +0900", "not-a-date"),
  RSS.replace("https://example.test/film", "javascript:alert(1)"),
  '<!DOCTYPE rss [<!ENTITY x "unsafe">]>' + RSS,
])("malformed feed fails closed without partial selection", xml => {
  expect(() => parseTrendsRss(xml, NEWS_NOW)).toThrow();
});
test("RSS fetch is fixed-origin, bounded, cancellable and never retries", async () => {
  let calls = 0;
  const topics = await fetchTrends({ now: () => NEWS_NOW, fetch: async request => {
    calls++;
    expect(request.url).toBe(TRENDS_KR_URL);
    expect(request.redirect).toBe("error");
    expect(request.signal).toBeInstanceOf(AbortSignal);
    return new Response(RSS);
  } });
  expect(topics).toHaveLength(2);
  expect(calls).toBe(1);
  const tooLarge = await fetchTrends({ now: () => NEWS_NOW, fetch: async () => new Response(" ".repeat(1_048_577)) })
    .then(() => null, error => error);
  expect(tooLarge?.reason).toBe("trends_response_too_large");
});
test("failed RSS never calls Carbon, CPA or a tips fallback", async () => {
  let calls = 0;
  const outcome = await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    trends: { now: () => NEWS_NOW, fetch: async () => new Response("unavailable", { status: 503 }) },
    judgeBackground: async () => ({ relevant: true }), complete: async () => { calls++; return {}; }, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; throw new Error("must not dispatch"); } },
  }).then(() => null, error => error);
  expect(outcome?.reason).toBe("trends_fetch_failed");
  expect(calls).toBe(0);
});
test("no qualifying story stops before all content generation", async () => {
  let calls = 0;
  const outcome = await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss()) },
    judgeBackground: async () => ({ relevant: true }), complete: async () => { calls++; return {}; }, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; throw new Error("must not dispatch"); } },
  }).then(() => null, error => error);
  expect(outcome?.reason).toBe("no_qualifying_topic");
  expect(calls).toBe(0);
});
test("Carbon paraphrases fetched articles and the card names no outlet", () => {
  const copy = parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND);
  expect(copy).toEqual(NEWS_COPY);
  for (const slide of copy.slides.slice(1, -1)) expect(TREND.news.some(news => news.articleText.includes(slide.body))).toBe(false);
  expect(copy.slides[0]!.body).toBe("");
  expect(copy).not.toHaveProperty("sources");
  expect(copy.slides.at(-1)!.title).toBe("특별 상영을 소개해요");
  expect(copy.slides.at(-1)!.cta).toBe(NEWS_SELECTION.takeaway.cta);
  expect(copy.caption).not.toContain("하세요");
});
test.each([
  { label: "non-object caption", value: { ...NEWS_SELECTION, caption: NEWS_SELECTION.caption.text }, reason: "invalid_news_copy" },
  { label: "wrong topic", value: { ...NEWS_SELECTION, topic: "unprovided" }, reason: "invalid_news_copy" },
  { label: "missing slide body", value: { ...NEWS_SELECTION,
    slides: [{ title: "새 소식" }, ...NEWS_SELECTION.slides.slice(1)] }, reason: "invalid_news_slide" },
  { label: "blank slide body", value: { ...NEWS_SELECTION,
    slides: [{ title: "새 소식", body: " " }, ...NEWS_SELECTION.slides.slice(1)] }, reason: "invalid_news_slide" },
])("rejects a $label with $reason", ({ value, reason }) => {
  expect(() => parseNewsCardCopy(JSON.stringify(value), TREND)).toThrow(reason);
});
test("the copy model's recognized category labels the card and an unknown category is ignored", () => {
  expect(parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, category: "health" }), TREND).category).toBe("health");
  expect(parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND).category).toBeUndefined();
  expect(parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, category: "gossip" }), TREND)).toEqual(NEWS_COPY);
});
test("the model can make the voice stricter than the keyword guess but never more casual", () => {
  expect(TREND.tone).toBe("casual");
  expect(parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, tone: "neutral" }), TREND).tone).toBe("neutral");
  expect(parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, category: "health" }), TREND).tone).toBeUndefined();
  expect(parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, tone: "casual" }), TREND).tone).toBeUndefined();
  expect(parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, tone: "casual" }), { ...TREND, tone: "respectful" }).tone).toBeUndefined();
  expect(parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, tone: "silly" }), TREND)).toEqual(NEWS_COPY);
});
test("Carbon can report insufficient evidence but cannot declare a subject-category ban", () => {
  expect(() => parseNewsCardCopy('{"skip":"insufficient_facts"}', TREND)).toThrow("no_qualifying_topic");
  expect(() => parseNewsCardCopy('{"skip":"excluded_topic"}', TREND)).toThrow("invalid_news_copy");
});

const story = (title: string, headline: string, snippet: string, body: string) => ({ title,
  news: [{ title: headline, snippet, url: "https://news.example/a", source: "뉴스", articleText: body }] });
const OFFICIAL = "정부는 정책과 대책을 발표했고 장관이 외교 일정을 설명했다. 국회에서는 관련 논의가 이어졌다. ".repeat(3);
test.each([
  ["flu and a mother with dementia", story("이루", "이루 독감 걸려 자가 격리", "치매 어머니를 돌보던 가수 이루가 독감에 걸렸다.", `가수 겸 배우 이루는 독감 진단을 받았다. ${OFFICIAL}`)],
  ["actress with incidental policy words", story("윤여정", "배우 윤여정 인터뷰", "영화와 드라마 이야기를 전했다.", `${OFFICIAL}배우 윤여정은 영화 촬영 경험을 말했다.`)],
  ["drama actress with accident and society words", story("김지원", "김지원 드라마 닥터X 출연", "배우 김지원이 주연을 맡았다.", `사건 사회 교통 경찰 장면이 나온다. ${OFFICIAL}`)],
])("person-centred %s is entertainment, not politics or society", (_name, topic) => {
  expect(classifyTrend(topic).category).toBe("entertainment");
});
test("genuine political stories stay politics even with an entertainment word in the body", () => {
  const topic = story("대통령 기자회견", "대통령 국회 시정연설 예정", "여야가 정책 대결을 예고했다.", `${OFFICIAL}영화 같은 장면이라는 평가가 나왔다.`);
  expect(classifyTrend(topic).category).toBe("politics");
});
test("an infrastructure outage that mentions a government and a minister is not politics", () => {
  const outage = story("이륙", "미국 전역 항공기 이륙 전면 중단", "미 정부와 교통부 장관이 관제 시스템 장애 대책을 설명했다.",
    "관제 통신 장애로 4시간 넘게 이륙이 멈췄다. 정부는 대책을 내놓았고 장관은 외교 일정도 미뤘다.");
  expect(classifyTrend(outage).category).not.toBe("politics");
});
