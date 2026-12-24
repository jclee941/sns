import { expect, test } from "bun:test";
import {
  COMMUNITY_SITES, communityNewsUrl, communityQuery, fetchCommunityTopics, mergeCardTopics,
  parseCommunityListing, parseCommunityNews, resolveCommunityArticle,
} from "../../../src/content/card-news-community";
import { assessTrend, rankTrends, trendEvidenceReason, trendTopicKey } from "../../../src/content/card-news-trends";
import type { TopicDecision, TrendsPorts } from "../../../src/content/card-news-trends";
import { generateCardNews } from "../../../src/content/card-news";
import { ARTICLE_PORTS, articleResponse, CULTURE_ITEM, NEWS_NOW, rss, TREND } from "./trends-fixture";
import { cardClock } from "./fixture";

const NOW = Date.parse("2026-11-15T10:00:00Z");
const fixture = (name: string) => Bun.file(new URL(`./fixtures/community/${name}`, import.meta.url)).text();
const listing = (title: string) => `<a href="/talk/123" title="${title}">${title}</a>`;
const TITLE = "속보) 가을극장 영화 축제 ㄷㄷㄷ";
const QUERY = "가을극장 영화 축제";
const feed = (articles = true) => `<rss version="2.0"><channel>${articles ? TREND.news.map((news, index) =>
  `<item><title>${news.title}</title><link>https://news.example/${index}</link><pubDate>${new Date(NEWS_NOW).toUTCString()}</pubDate><source url="https://news.example">${news.source}</source><description>커뮤니티 주장: 관객 천만 명</description></item>`).join("") : ""}</channel></rss>`;

test.each(COMMUNITY_SITES)("parses captured $id title anchors without writer or reply metadata", async site => {
  const signals = await parseCommunityListing(site.id, await fixture(`${site.id}.html`));
  expect(signals.length).toBeGreaterThan(0);
  expect(signals.length).toBeLessThanOrEqual(3);
  for (const signal of signals) {
    expect(Object.keys(signal).sort()).toEqual(["demand", "query", "rank", "site"]);
    expect(signal.site).toBe(site.id);
    expect(signal.demand).toBeGreaterThan(0);
    expect(signal.demand).toBeLessThanOrEqual(20_000);
    expect(signal.query).not.toMatch(/조회|댓글|모공|nbsp|x2705|특갤|싱갤/);
  }
});
test.each([
  "김민수 씨의 가격 폭로", "김민수 3억원 사건", "친구 남편이 배우를 닮았어요", "알바비로 해외여행 다니는 딸 지원을 끊어도 될까요?",
  "회사동기 사생활 드라마", "일반인 연애 신상 공개", "아이돌 비키니 몸매", "19금 영화 노출",
  "성폭행 사건 잔혹 시신", "여혐 아이돌", "중녀 경제 소식", "자살 사건", "다 늙어서 축구선수가 되겠답니다.",
  "분명 청순상인데 수상하게 스모", "공공연하게 퍼진 수법", "어제 점심 먹었어요",
])("drops private, unsafe or non-news title %s before search", title => {
  expect(communityQuery(title)).toBeNull();
});
test("extracts a bounded key-noun query and decodes listing entities once", async () => {
  expect(communityQuery("속보) [경제] 테슬라 사이버캡 구매시 약관 ㄷㄷ.jpg")).toBe("테슬라 사이버캡 약관");
  expect(communityQuery(TITLE)).toBe(QUERY);
  expect(communityQuery("가수 아이돌 앨범 콘서트 기록 발표 소식")).toBe("가수 아이돌 앨범 콘서트");
  const signals = await parseCommunityListing("pann", listing("테슬라 &amp; 사이버캡 발표") +
    '<span class="writer">private-writer</span><a href="/talk/123">개인 본문은 수집하지 않음</a>');
  expect(signals[0]?.query).toBe("테슬라 사이버캡 발표");
  expect(JSON.stringify(signals)).not.toContain("private-writer");
});
test("real news-search RSS is article discovery only, recent and bounded", async () => {
  const xml = await fixture("google-news.xml"), articles = parseCommunityNews(xml, NOW);
  expect(articles).toHaveLength(3);
  expect(articles[0]?.source).toBe("조선일보");
  expect(articles[0]?.title).not.toContain(" - 조선일보");
  expect(articles.every(article => article.snippet === "" && article.articleText === undefined)).toBe(true);
  expect(parseCommunityNews(xml, NOW + 3 * 86_400_000)).toEqual([]);
  expect(parseCommunityNews('<!DOCTYPE rss>' + xml, NOW)).toEqual([]);
  expect(parseCommunityNews(xml.replace("<link>", "<link>javascript:"), NOW)).toHaveLength(2);
  expect(parseCommunityNews(" ".repeat(1_048_577), NOW)).toEqual([]);
  expect(new URL(communityNewsUrl("테슬라 사이버캡")).searchParams.get("q")).toBe("테슬라 사이버캡 when:2d");
});
test("opaque Google links resolve to publishers using two bounded public reads, without accepting landing-page text", async () => {
  const [article] = parseCommunityNews(await fixture("google-news.xml"), NOW), requests: Request[] = [];
  const resolved = await resolveCommunityArticle(article!, { now: () => NOW, fetch: async request => {
    requests.push(request);
    return new Response(await fixture(request.method === "GET" ? "google-article.html" : "google-resolution.json"));
  } });
  expect(requests).toHaveLength(2);
  expect(requests[0]?.method).toBe("GET");
  expect(new URL(requests[0]!.url).searchParams.get("hl")).toBe("ko");
  expect(requests[1]?.url).toBe("https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je");
  expect(requests[1]?.method).toBe("POST");
  const payload = JSON.parse(new URLSearchParams(await requests[1]!.text()).get("f.req")!);
  expect(payload[0][0][0]).toBe("Fbv4je");
  expect(JSON.parse(payload[0][0][1])[0]).toBe("garturlreq");
  expect(resolved).toEqual({ ...article!, url: "https://www.chosun.com/economy/auto/2026/11/15/JGEXT5S2XNBRDHZSLUU7GS2TLQ/" });
  expect(resolved?.articleText).toBeUndefined();
  expect(resolved?.snippet).toBe("");
});
test.each(["https://www.fmkorea.com/123", "https://theqoo.net/hot/123", "https://pann.nate.com/talk/123",
  "https://127.0.0.1/private", "http://news.example/a", "https://news.google.com/rss/articles/ABCDEFGHIJKLMN"])(
  "Google resolution cannot authorize unsafe or community destination %s", async url => {
    const [article] = parseCommunityNews(await fixture("google-news.xml"), NOW);
    const resolved = await resolveCommunityArticle(article!, { now: () => NOW, fetch: async request =>
      new Response(request.method === "GET" ? await fixture("google-article.html") :
        JSON.stringify([["wrb.fr", "Fbv4je", JSON.stringify(["garturlres", url, 1])]])) });
    expect(resolved).toBeNull();
  });
test("missing or duplicate Google signatures and malformed RPC stop without retries", async () => {
  const [article] = parseCommunityNews(await fixture("google-news.xml"), NOW);
  for (const html of ["<main>Google landing-page headline is not article evidence.</main>",
    (await fixture("google-article.html")).repeat(2)]) {
    let calls = 0;
    expect(await resolveCommunityArticle(article!, { now: () => NOW, fetch: async () => { calls++; return new Response(html); } })).toBeNull();
    expect(calls).toBe(1);
  }
  let calls = 0;
  expect(await resolveCommunityArticle(article!, { now: () => NOW, fetch: async () =>
    new Response(++calls === 1 ? await fixture("google-article.html") : '{"unknown":"format"}') })).toBeNull();
  expect(calls).toBe(2);
});
test.each(["https://www.fmkorea.com/123", "https://theqoo.net/hot/123", "https://pann.nate.com/talk/123",
  "https://www.instiz.net/pt/123", "https://gall.dcinside.com/board/view/?id=dcbest&no=123",
  "https://bbs.ruliweb.com/best/board/300143/read/123", "https://www.clien.net/service/board/park/123",
  "https://www.ppomppu.co.kr/zboard/view.php?id=freeboard&no=123"])("news search never authorizes individual community post %s", url => {
  const xml = feed().replace(/https:\/\/news\.example\/\d/gu, url.replaceAll("&", "&amp;"));
  expect(parseCommunityNews(xml, NEWS_NOW)).toEqual([]);
});
test("one bounded GET per allowlisted listing and at most six news searches, with no post requests", async () => {
  const requests: Request[] = [];
  const topics = await fetchCommunityTopics({ now: () => NEWS_NOW, fetch: async request => {
    requests.push(request);
    const site = COMMUNITY_SITES.find(site => site.url === request.url);
    if (site) return new Response(site.id === "pann" ? listing(TITLE) : "");
    expect(new URL(request.url).origin + new URL(request.url).pathname).toBe("https://news.google.com/rss/search");
    return new Response(feed());
  } });
  expect(requests).toHaveLength(7);
  expect(new Set(requests.slice(0, 6).map(request => request.url))).toEqual(new Set(COMMUNITY_SITES.map(site => site.url)));
  expect(topics[0]).toMatchObject({ key: trendTopicKey(QUERY), title: QUERY, traffic: 20_000, source: "community:pann" });
  for (const request of requests) {
    expect(request.method).toBe("GET");
    expect(request.redirect).toBe("error");
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(request.headers.get("user-agent")).toContain("Mozilla/5.0");
    expect(request.url).not.toMatch(/theqoo|fmkorea|\/talk\/123/);
  }
});
test("failed, oversize and redirected listings are not retried or used", async () => {
  let calls = 0;
  expect(await fetchCommunityTopics({ now: () => NOW, fetch: async request => {
    calls++;
    if (request.url === COMMUNITY_SITES[0].url) return new Response(" ".repeat(1_048_577));
    if (request.url === COMMUNITY_SITES[1].url) return new Response(null, { status: 302, headers: { location: "/private" } });
    throw new Error("unavailable");
  } })).toEqual([]);
  expect(calls).toBe(6);
});
test("site rank normalizes demand and merge keeps maximum demand without counting twice", async () => {
  const signals = await parseCommunityListing("pann", listing("테슬라 사이버캡 발표") + listing("삼성 갤럭시 출시"));
  expect(signals.map(signal => signal.demand)).toEqual([20_000, 16_667]);
  const community = { ...TREND, source: "community:pann" as const, traffic: 20_000 };
  const merged = mergeCardTopics([{ ...TREND, traffic: 1000 }], [community]);
  expect(merged).toHaveLength(1);
  expect(merged[0]?.traffic).toBe(20_000);
  expect(merged[0]?.source).toBe("community:pann");
  expect(merged[0]?.news).toHaveLength(TREND.news.length);
  const rival = { ...TREND, key: "trend:다른영화", title: "다른 영화", traffic: 10_000 };
  expect(rankTrends([rival, community], [])[0]?.source).toBe("community:pann");
  expect(rankTrends([rival, { ...community, traffic: 1000 }], [])[0]?.key).toBe(rival.key);
});
test("community signal with no article facts cannot qualify and reused query stays excluded", () => {
  const topic = { ...TREND, source: "community:pann" as const, news: parseCommunityNews(feed(), NEWS_NOW) };
  const assessment = assessTrend(topic, []);
  expect(assessment.reason).toBe("insufficient_facts");
  expect(assessment.candidate?.facts.every(fact => topic.news.some(article => article.title === fact.text))).toBe(true);
  expect(trendEvidenceReason(topic, [])).toBe("off_topic_evidence");
  expect(assessTrend(topic, [topic.key]).reason).toBe("reused_topic");
});

async function generateFromCommunity(newsFeed: string, articles: boolean) {
  const decisions: TopicDecision[] = [], prompts: Record<string, unknown>[] = [];
  const community: TrendsPorts = { now: () => NEWS_NOW, fetch: async request => {
    if (request.url === COMMUNITY_SITES[0].url) return new Response(listing(TITLE));
    if (COMMUNITY_SITES.some(site => site.url === request.url)) return new Response("");
    return new Response(newsFeed);
  } };
  await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(), community, trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss()) },
    ...(articles ? { articles: { fetch: async (request: Request) =>
      articleResponse(TREND.news[Number(new URL(request.url).pathname.slice(1))]!.articleText) } } : {}),
    complete: async messages => { prompts.push(JSON.parse(String(messages[1]!.content))); return {"skip":"insufficient_facts"}; },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), fetch: async () => { throw new Error("no image"); },
      readFile: async () => { throw new Error("no image"); } },
    render: async () => { throw new Error("no render"); }, report: event => decisions.push(event),
  })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
  return { decisions, prompts };
}
test("community-only title without media coverage is excluded before copy", async () => {
  const { decisions, prompts } = await generateFromCommunity(feed(false), false);
  expect(prompts).toEqual([]);
  expect(decisions).toContainEqual(expect.objectContaining({ source: "community:pann", reason: "insufficient_facts", decision: "excluded" }));
});
test("copy sees publisher facts only, never community body, popularity or RSS description claims", async () => {
  const { decisions, prompts } = await generateFromCommunity(feed(), true);
  expect(prompts).toHaveLength(1);
  expect(decisions).toContainEqual(expect.objectContaining({ source: "community:pann", reason: "ready" }));
  const prompt = JSON.stringify(prompts[0]);
  expect(prompt).not.toContain("커뮤니티 주장");
  expect(prompt).not.toContain("천만");
  expect(prompt).not.toContain("ㄷ");
  expect(prompt).not.toContain("traffic");
  expect(prompt).not.toContain("community:pann");
  expect(prompts[0]?.facts).toEqual(expect.any(Array));
  for (const fact of prompts[0]?.facts as { text: string; url: string }[]) {
    expect(fact.url).toStartWith("https://news.example/");
    expect(TREND.news.some(article => article.articleText.includes(fact.text))).toBe(true);
  }
});
test("Google Trends topics are read before a community topic even when its demand is higher", async () => {
  const order: string[] = [];
  const community: TrendsPorts = { now: () => NEWS_NOW, fetch: async request => {
    if (request.url === COMMUNITY_SITES[0].url) return new Response(listing(TITLE));
    if (COMMUNITY_SITES.some(site => site.url === request.url)) return new Response("");
    return new Response(feed());
  } };
  await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(), community, trends: { now: () => NEWS_NOW, fetch: async () => new Response(rss(CULTURE_ITEM.replace("20K+", "1K+"))) },
    articles: { fetch: async (request: Request, options: { readonly credentials: "omit" }) => new URL(request.url).hostname === "example.test"
      ? ARTICLE_PORTS.fetch(request, options) : articleResponse(TREND.news[Number(new URL(request.url).pathname.slice(1))]!.articleText) },
    complete: async messages => { order.push(JSON.parse(String(messages[1]!.content)).topic); return {"skip":"insufficient_facts"}; },
    photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), fetch: async () => { throw new Error("no image"); },
      readFile: async () => { throw new Error("no image"); } },
    render: async () => { throw new Error("no render"); }, report: () => {},
  })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
  expect(order[0]).toBe("trend:가을극장");
  expect(order.length).toBeGreaterThan(1);
});
