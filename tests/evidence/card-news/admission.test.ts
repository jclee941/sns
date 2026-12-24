import { expect, spyOn, test } from "bun:test";
import { assessTrend, parseTrendsRss, selectTrend as selectRawTrend } from "../../../src/content/card-news-trends";
import type { TopicDecision, TrendFact, TrendTone, TrendTopic } from "../../../src/content/card-news-trends";
import { CARD_COPY_ATTEMPTS, generateCardNews, parseNewsCardCopy } from "../../../src/content/card-news";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, cpaImageResponse, cardClock } from "./fixture";
import { ARTICLE_PORTS, CULTURE_ITEM, NEWS_SELECTION, NEWS_COPY, POLITICS_ITEM, TREND, rss } from "./trends-fixture";
import { item, LIVE_SHAPE_ITEMS, LIVE_SHAPE_RSS, NEWS_NOW, selection, withArticle, supportedBody, supportedItem, supportedTopic } from "./live-shape-fixture";

// Classification/wording cases use substantive evidence; the historical thin-feed assertion stays unchanged.
const selectTrend = (rows: readonly TrendTopic[], previous: readonly string[]) => selectRawTrend(rows.map(supportedTopic), previous);

const topics = () => parseTrendsRss(LIVE_SHAPE_RSS, NEWS_NOW);
const topic = (name: string) => topics().find(topic => topic.title === name)!;
const unusedPhoto = {
  apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
  fetch: async (): Promise<never> => { throw new Error("no image request expected"); },
};
const metadataHtml = (title: string, description: string) => new Response(
  `<meta property="og:title" content="${title}"><meta property="og:description" content="${description}">`,
  { headers: { "content-type": "text/html; charset=utf-8" } });

test("the ten-topic live shape reproduces thin sports evidence and keeps Gyeonggi rail out of sports", () => {
  expect(topics()).toHaveLength(10);
  expect(assessTrend(topic("신안산선"), []).candidate?.category).toBe("society");
  expect(topic("천위페이").news.map(news => [...news.title].length)).toEqual([67, 82, 72]);
  expect(assessTrend(topic("천위페이"), []).candidate?.facts).toHaveLength(0);
  expect(assessTrend(topic("백승호"), []).candidate).toMatchObject({ category: "sports" });
  expect(assessTrend(topic("백승호"), []).candidate?.facts).toHaveLength(2);
  expect(assessTrend(topic("페드로 아빌라"), []).candidate).toMatchObject({ category: "sports" });
  expect(assessTrend(topic("페드로 아빌라"), []).candidate?.facts).toHaveLength(2);
});
test.each(["조희대", "부동산", "원자력 잠수함"])("%s qualifies as politics with neutral presentation", title => {
  expect(selectTrend([topic(title)], [])).toMatchObject({ category: "politics", tone: "neutral" });
});
test("foreign brand keywords still qualify when their actual source evidence is Korean", () => {
  expect(selectTrend([topic("nol")], [])).not.toBeNull();
});
test("an unmatched feed keyword cannot invent a person/topic association in the caption", () => {
  const candidate = { ...TREND, key: "trend:다른인물", title: "다른 인물" };
  const copy = parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, topic: candidate.key }), candidate);
  expect(copy.caption).not.toContain("다른 인물");
  expect(copy.caption).toBe(NEWS_SELECTION.caption.text);
  expect(copy.caption).not.toContain("입니다");
});
test.each(["급부상", "사고방식", "회의원칙", "진단서", "정당한"])(
  "substring %s never excludes an otherwise supported topic", phrase => {
    const rows = parseTrendsRss(rss(item("소식", 100,
      [`축구 구단의 ${phrase} 관련 소식이 공개됐다.`, "축구 구단이 자료를 게시했다.", "구단 설명 일정이 발표됐다."])), NEWS_NOW);
    const chosen = selectTrend(rows, []);
    expect(chosen).not.toBeNull();
    const grounded = withArticle(chosen!);
    expect(parseNewsCardCopy(JSON.stringify(selection(grounded)), grounded).slides).toHaveLength(5);
  });
test("political captions are neutral and tragic sets are respectful without jokes or emoji", () => {
  const political = withArticle(selectTrend([topic("조희대")], [])!);
  expect(parseNewsCardCopy(JSON.stringify(selection(political)), political).slides.at(-1)!.cta)
    .toBe(selection(political).takeaway.cta);
  const tragic = withArticle(selectTrend(parseTrendsRss(rss(item("화재", 500,
    ["화재 현장 소식이 확인됐다.", "소방 당국이 상황을 설명했다.", "현장 안내 자료가 게시됐다."])), NEWS_NOW), [])!);
  const copy = parseNewsCardCopy(JSON.stringify(selection(tragic)), tragic);
  expect(tragic.tone).toBe("respectful");
  expect(copy.slides.at(-1)!.cta).toBe(selection(tragic).takeaway.cta);
  expect(copy.slides.at(-1)!.cta).toContain("화재");
  expect(JSON.stringify(copy)).not.toMatch(/ㅋㅋ|ㅎㅎ|꿀잼|\p{Extended_Pictographic}/u);
});
test("death predicates use respectful tone without treating 홍수현 or 특별세 as tragic keywords", () => {
  const make = (title: string, text: string) => selectTrend(parseTrendsRss(rss(item(title, 100,
    [text, "관련 자료가 공개됐다.", "기관 설명이 게시됐다."])), NEWS_NOW), [])!;
  expect(make("현장 소식", "현장에서 한 사람이 숨진 사실이 확인됐다.").tone).toBe("respectful");
  expect(make("홍수현", "배우 홍수현의 새 드라마 소식이 공개됐다.").tone).toBe("casual");
  expect(make("특별세", "정부가 특별세 정책을 발표했다.").tone).toBe("neutral");
});
test("fetched description supplies article sentences rather than thin headlines to the model", async () => {
  const events: TopicDecision[] = [], facts: TrendFact[][] = [];
  let articles = 0;
  const result = await generateCardNews({ apiKey: "not-logged-secret", fontPath: "/unused" }, [], {
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(LIVE_SHAPE_ITEMS[3])) },
    articles: { fetch: async request => {
      articles++;
      return metadataHtml("배드민턴 대회 결과 공개", supportedBody("천위페이", Number(new URL(request.url).pathname.split("/").at(-1)),
        "천위페이가 다음 경기에 진출하면서 대회 참가 명단에 이름을 올렸다. 배드민턴 대회 일정은 주최 측의 공식 안내 자료를 통해 공개됐다. 경기는 도쿄에서 열렸으며 다음 경기 장소도 같은 자료에서 확인됐다."));
    } },
    judgeBackground: async () => ({ relevant: true }), complete: async messages => {
      const input = JSON.parse(String(messages[1]!.content));
      facts.push(input.facts); return {"skip":"insufficient_facts"};
    },
    photo: unusedPhoto, render: renderCards, report: event => events.push(event),
  }).then(() => null, error => error);
  expect(result?.reason).toBe("no_qualifying_topic");
  expect(articles).toBe(3);
  expect(facts[0]!.slice(0, 3).map(fact => fact.text)).toEqual([
    "천위페이가 다음 경기에 진출하면서 대회 참가 명단에 이름을 올렸다.",
    "배드민턴 대회 일정은 주최 측의 공식 안내 자료를 통해 공개됐다.",
    "경기는 도쿄에서 열렸으며 다음 경기 장소도 같은 자료에서 확인됐다.",
  ]);
  expect(facts[0]!.length).toBeGreaterThanOrEqual(5);
  expect(events[0]).toMatchObject({ decision: "selected", reason: "ready", category: "sports", facts: facts[0]!.length });
  expect(JSON.stringify(events)).not.toContain("not-logged-secret");
});

test("model skips and invalid hooks precede all per-slide CPA requests", async () => {
  const second = item("배드민턴 소식", 30000,
    ["배드민턴 대회 일정이 공개됐다.", "대회 참가 명단이 발표됐다.", "대회 장소가 공지됐다."]);
  const lower = item("후순위 소식", 10, ["안내 자료가 공개됐다.", "발표 일정이 게시됐다.", "행사 장소가 소개됐다."]);
  const events: TopicDecision[] = [], modelTopics: string[] = [], prompts: string[] = [];
  let images = 0;
  const generated = await generateCardNews({ apiKey: "fixture-secret", fontPath: "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf" }, [], {
    timing: cardClock(),
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(POLITICS_ITEM, second, CULTURE_ITEM, lower)) },
    articles: ARTICLE_PORTS,
    judgeBackground: async () => ({ relevant: true }), complete: async messages => {
      const input = JSON.parse(String(messages[1]!.content)) as { topic: string; tone: TrendTone; facts: TrendFact[] };
      modelTopics.push(input.topic);
      expect(images).toBe(0);
      prompts.push(JSON.stringify(messages.slice(2)));
      expect(String(messages[0]!.content)).not.toContain('"skip":"excluded_topic"');
      if (input.tone !== "casual") expect(String(messages[0]!.content)).not.toContain("장난스럽게");
      if (modelTopics.length === 1) return {"skip":"insufficient_facts"};
      if (modelTopics.length === 2) {
        const raw = selection({ key: input.topic, tone: input.tone, facts: input.facts });
        return { ...raw, hook: { ...raw.hook, phrase: "", subtitle: "rejected-copy-marker" } };
      }
      return selection({ key: input.topic, tone: input.tone, facts: input.facts });
    },
    photo: { ...unusedPhoto, fetch: async () => {
      images++;
      return cpaImageResponse(images - 1);
    } },
    render: renderCards, report: event => events.push(event),
  });
  // The sports topic gets a retry after the empty hook; rejected copy never enters the retry prompt.
  expect(modelTopics).toEqual(["trend:대통령선거", "trend:배드민턴소식", "trend:배드민턴소식"]);
  expect(generated.copy.topic).toBe("trend:배드민턴소식");
  expect(prompts[2]).toContain("invalid_hook");
  expect(prompts[2]).not.toContain("rejected-copy-marker");
  expect(generated.images).toHaveLength(5);
  expect(images).toBe(5);
  expect(events.filter(event => event.decision === "excluded").map(event => event.reason))
    .toEqual(["model_insufficient_facts", "model_copy_rejected", "lower_rank", "lower_rank"]);
  expect(events.find(event => event.reason === "model_copy_rejected")).toMatchObject({ detail: "invalid_hook" });
  expect(JSON.stringify(events)).not.toMatch(/fixture-secret|https:|factId|caption/);
}, 120_000);

test("the shared candidate attempt cap limits model calls and diagnoses the remaining topic", async () => {
  let calls = 0;
  const events: TopicDecision[] = [];
  const rows = Array.from({ length: CARD_COPY_ATTEMPTS + 1 }, (_, index) => supportedItem(`후보${index}`, 100 - index,
    ["안내 자료가 공개됐다."]));
  const outcome = await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(),
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(...rows)) },
    articles: ARTICLE_PORTS,
    judgeBackground: async () => ({ relevant: true }), complete: async () => { calls++; return {"skip":"insufficient_facts"}; },
    photo: unusedPhoto, render: renderCards, report: event => events.push(event),
  }).then(() => null, error => error);
  expect(outcome?.reason).toBe("no_qualifying_topic");
  expect(calls).toBe(CARD_COPY_ATTEMPTS);
  expect(events.at(-1)).toMatchObject({ decision: "excluded", reason: "attempt_limit", topic: `후보${CARD_COPY_ATTEMPTS}` });
});
test("article requests are bounded to three per topic and twenty-four overall", async () => {
  let calls = 0, models = 0;
  const long = "충분한 근거가 없는 긴 기사 제목 " + "가".repeat(70);
  const rows = Array.from({ length: 10 }, (_, index) => item(`후보${index}`, 100 - index, [long, long + "나", long + "다"]));
  await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(...rows)) },
    articles: { fetch: async () => { calls++; return metadataHtml("여전히 짧은 근거 하나", ""); } },
    judgeBackground: async () => ({ relevant: true }), complete: async () => { models++; return {}; }, photo: unusedPhoto, render: renderCards, report() {},
  }).then(() => null, () => null);
  expect(calls).toBe(24);
  expect(models).toBe(0);
});
test("thin candidates do not consume model attempts and later fetched bodies remain eligible", async () => {
  let calls = 0;
  const long = "아직 짧은 근거가 없는 제목 " + "가".repeat(70);
  const rows = Array.from({ length: 2 }, (_, index) => item(`앞선후보${index}`, 200000 - index, [long, long + "나", long + "다"]));
  await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(...rows, CULTURE_ITEM)) },
    articles: { fetch: async (request, options) => request.url.startsWith("https://example.test/")
      ? ARTICLE_PORTS.fetch(request, options) : metadataHtml("짧은 근거", "") },
    judgeBackground: async () => ({ relevant: true }), complete: async () => { calls++; return {"skip":"insufficient_facts"}; },
    photo: unusedPhoto, render: renderCards, report() {},
  }).then(() => null, () => null);
  expect(calls).toBe(1);
});
test("default diagnostics go to stderr and include decisions without credentials or source URLs", async () => {
  const logs: string[] = [], output = spyOn(console, "error").mockImplementation(value => { logs.push(String(value)); });
  try {
    await generateCardNews({ apiKey: "do-not-log-key", fontPath: "/unused" }, [], {
      trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(POLITICS_ITEM)) },
      articles: ARTICLE_PORTS,
      judgeBackground: async () => ({ relevant: true }), complete: async () => ({"skip":"insufficient_facts"}), photo: unusedPhoto, render: renderCards,
    }).then(() => null, () => null);
    expect(logs.map(line => JSON.parse(line).reason)).toEqual(["ready", "model_insufficient_facts"]);
    expect(logs.join("")).not.toMatch(/do-not-log-key|authorization|https:\/\//);
  } finally { output.mockRestore(); }
});
