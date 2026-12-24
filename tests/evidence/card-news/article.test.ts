import { expect, test } from "bun:test";
import { articleMetadata, safeArticleUrl } from "../../../src/content/card-news-article";
import { trendFacts } from "../../../src/content/card-news-trends";

const news = { title: "배드민턴 경기 소식", snippet: "", source: "기사견본", url: "https://news.example.org/article" };
const html = '<html><head><meta property="og:title" content="배드민턴 결과 공개"><meta property="og:description" content="다음 경기가 공개됐다. 대회 일정이 발표됐다."></head><body><script>throw 1</script></body></html>';
const response = (text = html) => new Response(text, { headers: { "content-type": "text/html; charset=utf-8" } });

test("bounded metadata supplies separate verbatim title and description facts", async () => {
  let calls = 0;
  const result = await articleMetadata(news, { fetch: async (request, options) => {
    calls++;
    expect(request.url).toBe(news.url);
    expect(request.redirect).toBe("manual");
    expect(options.credentials).toBe("omit");
    expect(request.headers.has("authorization")).toBe(false);
    expect(request.headers.has("cookie")).toBe(false);
    expect(request.signal).toBeInstanceOf(AbortSignal);
    return response();
  } });
  expect(result.status).toBe("ok");
  if (result.status !== "ok") throw new Error("expected metadata");
  expect(result.news.title).toBe("배드민턴 결과 공개");
  expect(result.news.snippet).toBe("다음 경기가 공개됐다. 대회 일정이 발표됐다.");
  const facts = trendFacts([{ ...news, extraTexts: [result.news.title, result.news.snippet] }]);
  expect(facts.map(fact => fact.text)).toEqual(["배드민턴 경기 소식", "배드민턴 결과 공개", "다음 경기가 공개됐다.", "대회 일정이 발표됐다."]);
  expect(calls).toBe(1);
});
test.each(["http://news.example.org/a", "https://localhost/a", "https://127.0.0.1/a", "https://[::1]/a",
  "https://2130706433/a", "https://news.local/a", "https://news.internal/a", "https://user:secret@news.example.org/a", "https://news.example.org:8443/a"])(
  "unsafe article URL refuses before the network port: %s", async url => {
    expect(safeArticleUrl(url)).toBe(false);
    let calls = 0;
    expect(await articleMetadata({ ...news, url }, { fetch: async () => { calls++; return response(); } }))
      .toEqual({ status: "unavailable", reason: "article_unsafe_url" });
    expect(calls).toBe(0);
  });
test("article bodies containing void line breaks are extracted instead of failing the fetch", async () => {
  const result = await articleMetadata(news, { fetch: async () => response(
    '<html><head><meta property="og:title" content="배드민턴 결과 공개"><meta property="og:description" content="요약 문장이다."></head>' +
    '<body><article><p>첫 문장이다.<br>둘째 문장이다.<br/>셋째 문장이다.</p></article></body></html>') });
  expect(result.status).toBe("ok");
  if (result.status !== "ok") throw new Error("expected article");
  expect(result.news.articleText).toContain("첫 문장이다.");
  expect(result.news.articleText).toContain("셋째 문장이다.");
});
test("one same-origin HTTPS redirect is allowed without forwarding credentials", async () => {
  const urls: string[] = [];
  const result = await articleMetadata(news, { fetch: async request => {
    urls.push(request.url);
    return urls.length === 1 ? new Response(null, { status: 302, headers: { location: "/canonical" } }) : response();
  } });
  expect(result.status).toBe("ok");
  expect(urls).toEqual([news.url, "https://news.example.org/canonical"]);
});
test("metadata entities decode once into the publisher's visible Korean text", async () => {
  const result = await articleMetadata(news, { fetch: async () => response(
    '<meta property="og:title" content="새 &quot;소식&quot; 공개"><meta property="og:description" content="가수 A&amp;B 소식이 전해졌다. &#xD55C;&#44397; 기사다.">') });
  expect(result).toMatchObject({ status: "ok", news: { title: '새 "소식" 공개', snippet: "가수 A&B 소식이 전해졌다. 한국 기사다." } });
});
test.each(["https://other.example.org/a", "http://news.example.org/a", "https://127.0.0.1/a"])(
  "redirects cannot cross origin or reach an unsafe destination: %s", async location => {
    let calls = 0;
    expect(await articleMetadata(news, { fetch: async () => { calls++; return new Response(null, { status: 302, headers: { location } }); } }))
      .toMatchObject({ status: "unavailable" });
    expect(calls).toBe(1);
  });
test("redirect chains stop after the one allowed hop", async () => {
  let calls = 0;
  const result = await articleMetadata(news, { fetch: async () => {
    calls++; return new Response(null, { status: 302, headers: { location: `/hop-${calls}` } });
  } });
  expect(result).toEqual({ status: "unavailable", reason: "article_fetch_failed" });
  expect(calls).toBe(2);
});
test("oversized, ambiguous, missing and non-HTML metadata fail closed", async () => {
  expect(await articleMetadata(news, { fetch: async () => response("x".repeat(1_048_577)) }))
    .toEqual({ status: "unavailable", reason: "article_too_large" });
  for (const body of ["<html>no metadata</html>", html.replace("</head>", '<meta property="og:title" content="다른 제목"></head>')]) {
    expect(await articleMetadata(news, { fetch: async () => response(body) }))
      .toEqual({ status: "unavailable", reason: "article_metadata_missing" });
  }
  expect(await articleMetadata(news, { fetch: async () => new Response(html, { headers: { "content-type": "application/json" } }) }))
    .toEqual({ status: "unavailable", reason: "article_fetch_failed" });
});
const body = "남대문시장 상인회가 야간 장터 운영 계획을 공개했다. 시장 골목에는 먹거리 판매 공간이 마련됐으며 안내 창구도 설치됐다. 행사 일정과 운영 시간은 시장 입구의 안내 자료에서 확인할 수 있다.";
test.each([
  `<article><p>${body}</p></article>`,
  `<main><div itemprop="articleBody"><p>${body}</p></div></main>`,
  `<script type="application/ld+json">${JSON.stringify({ "@graph": [{ "@type": "NewsArticle", articleBody: body }] })}</script>`,
  `<meta property="og:description" content="${body}">`,
  `<meta name="description" content="${body}">`,
])("extracts bounded publisher body without needing headline metadata", async text => {
  const result = await articleMetadata(news, { fetch: async () => response(text) });
  expect(result).toMatchObject({ status: "ok", news: { articleText: body } });
});
test("visible article text excludes navigation, hidden text and executable content", async () => {
  const result = await articleMetadata(news, { fetch: async () => response(
    `<nav>없는 기관 이름</nav><article><p>${body}</p><script>fetch("https://evil.test")</script><aside>광고 기사</aside><span hidden>비밀 이름</span><footer>운영사</footer></article>`) });
  expect(result).toMatchObject({ status: "ok", news: { articleText: body } });
});
test("nested article containers do not repeat text and paragraph boundaries do not join words", async () => {
  const result = await articleMetadata(news, { fetch: async () => response(
    `<article><p>첫 설명이다.</p><article><p>둘째 설명이다.</p></article><p>셋째 설명이다.</p></article>`) });
  expect(result).toMatchObject({ status: "ok", news: { articleText: "첫 설명이다. 둘째 설명이다. 셋째 설명이다." } });
});
test("malformed or unrelated JSON-LD cannot supply article evidence", async () => {
  for (const json of ['{"broken"', JSON.stringify({ "@type": "Product", articleBody: body })]) {
    const result = await articleMetadata(news, { fetch: async () => response(`<script type="application/ld+json">${json}</script>`) });
    expect(result).toEqual({ status: "unavailable", reason: "article_metadata_missing" });
  }
});
test("oversized article text cannot be truncated into a claim", async () => {
  const result = await articleMetadata(news, { fetch: async () => response(`<article>${"한".repeat(16_001)}</article>`) });
  expect(result).toEqual({ status: "unavailable", reason: "article_metadata_missing" });
});
