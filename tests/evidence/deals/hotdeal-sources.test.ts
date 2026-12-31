import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runDealCollect } from "../../../src/content/deal-collect-cli";
import { ALGUMON_HIGH_PRICE_LIST, ALGUMON_LIST, ALGUMON_UA, DEAL_UA, discoverAlgumon } from "../../../src/content/deal-algumon";
import { JIRUM_HOME, JIRUM_LIST, discoverJirum, parseJirum } from "../../../src/content/deal-jirum";
import { discoverRuliweb, parseRuliwebList, parseRuliwebPost, RULIWEB_LIST } from "../../../src/content/deal-ruliweb";
import { readDealBatch } from "../../../src/content/deal-source";
import { createCoupangPartnersApi, PartnersApiError, type CoupangPartnersApi } from "../../../src/integrations/coupang-partners-api";
import { partnersDealProduct } from "../../../src/content/deal-partners";
import { ACCOUNT, NOW, temporary } from "./fixture";

// Shapes copied from the live pages read on 2026-11-25 (bbs.ruliweb.com/market/board/1020?hotdeal_category=1 and
// jirum-alarm.com/curation/coupang); writer names and member ids are left out.
const ruliwebRow = (id: number, title: string, { recommend = 0, replies, ended = false, best = false }:
  { recommend?: number; replies?: number; ended?: boolean; best?: boolean } = {}) => `<tr class="table_body${best ? " best inside" : ""} blocktarget">
  <td class="id"> ${best ? "" : id} </td>
  <td class="subject"><div class="relative">${ended ? `<span style="background-color: #ff4444">[종료]</span>` : ""}<a class="subject_link deco" href="https://bbs.ruliweb.com/market/board/1020/read/${id}?hotdeal_category=1"> ${title} <i class="icon-picture"></i>${replies === undefined ? "" : ` <span class="num_reply" data-href="#cmt"> (${replies})</span>`} </a></div></td>
  <td class="recomd"${recommend > 0 ? ` style="color: #ef618f;font-weight: bold;"` : ""}>${recommend}</td><td class="hit"> 7627 </td><td class="time"> 18:46 </td></tr>`;
const ruliwebPost = (title: string, cited?: string) => `<meta property="og:title" content="${title}"/>
  <div class="source_url box_line_with_shadow"><span class="text_bar">출처 : </span>
  ${cited === undefined ? "" : `<a href="https://web.ruliweb.com/link.php?ol=${encodeURIComponent(cited)}&bbs=1020" target="_blank">${cited.replaceAll("&", "&amp;")}</a>`}</div>`;
const jirumPage = (products: readonly Record<string, unknown>[]) => `<script>window["__RQ_R_1lb_"] = window["__RQ_R_1lb_"] || [];` +
  `window["__RQ_R_1lb_"].push(${JSON.stringify({ mutations: [], queries: [{ state: { data: { pages: [{ products }] } } }] })});</script>`;
const jirum = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id, title, mallId: 48,
  url: `https://arca.live/b/hotdeal/${id}`, isHot: false, isEnd: false, price: "16,000원", mallName: "쿠팡",
  provider: { nameKr: "아카라이브" }, postedAt: "2026-11-24T15:05:07.000Z", ...extra });

test("Ruliweb keeps live Coupang rows once, hottest first, and reads the full title, price and cited Coupang page", () => {
  const list = [ruliwebRow(109345, "[스팀] 파라노마사이트 시리즈 할인", { recommend: 11, replies: 4, best: true }),
    ruliwebRow(109330, "[쿠팡] 크라운 빅파이 딸기 324g 4개 (10,400원/무료)", { recommend: 1, replies: 4 }),
    ruliwebRow(109333, "[쿠팡] 계란과자 45g 5개/3,780원 와우무배", { recommend: 5, replies: 12 }),
    ruliwebRow(109333, "[쿠팡] 계란과자 45g 5개/3,780원 와우무배", { recommend: 5, replies: 12, best: true }),
    ruliwebRow(109322, "[쿠팡와우] 하늘보리 에코 무라벨, 1.5L, 12개 (11,120원/무...", { recommend: 9 }),
    ruliwebRow(109338, "[쿠팡] 끝난 상품 (7,700원/무료)", { recommend: 50, replies: 24, ended: true })].join("\n");
  expect(parseRuliwebList(list)).toEqual([{ id: "109333", heat: 17 }, { id: "109322", heat: 9 }, { id: "109330", heat: 5 }]);
  const cited = "https://www.coupang.com/vp/products/6994523654?itemId=19421895089";
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 계란과자 45g 5개/3,780원 와우무배", cited), "109333")).toEqual({
    title: "계란과자 45g 5개", shop: "쿠팡", price: 3780, targetUrl: cited, postedAt: null, tags: [], community: "루리웹",
    source: "ruliweb" });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡와우] 하늘보리 에코 무라벨, 1.5L, 12개 (11,120원/무료)"), "109322")).toMatchObject({
    title: "하늘보리 에코 무라벨, 1.5L, 12개", price: 11120, targetUrl: "https://bbs.ruliweb.com/market/board/1020/read/109322" });
  // A look-alike host is not a Coupang page; the post then links only a same-title search result.
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 계란과자 (3,780원)", "https://www.coupang.com.evil.test/vp/products/1"), "1")?.targetUrl)
    .toBe("https://bbs.ruliweb.com/market/board/1020/read/1");
  expect(parseRuliwebPost(ruliwebPost("[예스24] LP 플레이어"), "2")).toBeNull();
  expect(parseRuliwebPost(ruliwebPost("[쿠팡로켓] 테일즈 오브 어라이즈 에디션 3만"), "109727")).toMatchObject({
    title: "테일즈 오브 어라이즈 에디션", price: 30_000 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡/와우] 대용량 멀티탭 (2.5만원/무배)"), "109728")).toMatchObject({
    title: "대용량 멀티탭", price: 25_000 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 무선 마우스 1만9천원/무료"), "109729")).toMatchObject({
    title: "무선 마우스", price: 19_000 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡 무배] 키보드 (1만9800원/로켓)"), "109730")).toMatchObject({
    title: "키보드", price: 19_800 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 100만 화소 웹캠 (19,900원/무배)"), "109731")).toMatchObject({
    title: "100만 화소 웹캠", price: 19_900 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 홈플래닛 물티슈 10팩 (12,900원/무료, 정가 3만원)"), "109732")).toMatchObject({
    title: "홈플래닛 물티슈 10팩", price: 12_900 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 물티슈 10팩 (9,900원/와우무배, 1.9만원 이상 무료)"), "109733")).toMatchObject({
    title: "물티슈 10팩", price: 9_900 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 1만원대 가성비 이어폰 QCY T13 (12,900원)"), "109734")).toMatchObject({
    title: "1만원대 가성비 이어폰 QCY T13", price: 12_900 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 키보드 (1만9,800원/무배)"), "109735")).toMatchObject({
    title: "키보드", price: 19_800 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 에어팟 프로3 /264,350(최종가 255,236)"), "109736")).toMatchObject({
    title: "에어팟 프로3", price: 264_350 });
  expect(parseRuliwebPost(ruliwebPost("[쿠팡] 100만 화소 웹캠 /19,900/무배"), "109737")).toMatchObject({
    title: "100만 화소 웹캠", price: 19_900 });
});
test("Ruliweb uses the original publication clock for stale admission, independent of later comments and edits", async () => {
  const stamp = (age: number) => new Date(NOW - age * 3_600_000).toISOString();
  const post = (id: string, age: number) => ruliwebPost("[쿠팡] 생수 " + id + " (15,000원/무배)") +
    '<script type="application/ld+json">' + JSON.stringify({
      "@type": "DiscussionForumPosting", url: "https://m.ruliweb.com/market/board/1020/read/" + id,
      comment: [{ datePublished: stamp(1) }], dateModified: stamp(2), datePublished: stamp(age),
    }) + "</script>";
  expect(parseRuliwebPost(post("160", 24), "160")?.postedAt).toBe(stamp(24));
  expect(parseRuliwebPost(post("160", 24), "161")?.postedAt).toBeNull();
  const queries: string[] = [];
  const result = await runDealCollect(["run"], {
    dataDir: await temporary(), now: () => NOW,
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true", SNS_DEAL_SOURCE: "ruliweb" }),
    partners: () => ({ search: async q => { queries.push(q); return []; }, deeplink: async () => { throw new Error("unexpected link"); } }),
    fetch: async req => {
      if (req.url === RULIWEB_LIST) return new Response([160, 161].map(id =>
        ruliwebRow(id, "[쿠팡] 생수 " + id, { recommend: id === 160 ? 30 : 2 })).join(""));
      return new Response(req.url.endsWith("/160") ? post("160", 24) : post("161", 2));
    },
  });
  expect(queries).toEqual(["생수 161"]);
  expect(result).toMatchObject({ dropReasons: { "ruliweb/selection/stale_deal_post": 1 } });
});

test("a forbidden post stops all remaining reads on that board", async () => {
  const calls: string[] = [];
  await expect(discoverRuliweb(async req => {
    calls.push(req.url);
    return req.url === RULIWEB_LIST
      ? new Response(ruliwebRow(110, "[쿠팡] 첫 상품") + ruliwebRow(111, "[쿠팡] 다음 상품"))
      : new Response(null, { status: 403 });
  })).rejects.toMatchObject({ reason: "ruliweb_unavailable", httpStatus: 403 });
  expect(calls).toHaveLength(2);
});

test("Jirum-alarm reads live Coupang rows of its embedded page, hot rows first, and never its own purchase links", () => {
  const deals = parseJirum(jirumPage([jirum("1", "일리 인텐소 18개입 4팩 40,030원", { price: "40,030원", provider: { nameKr: "맘이베베" },
    url: "https://cafe.naver.com/f-e/cafes/29434212/articles/15033191?menuid=2", detailUrl: "https://link.coupang.com/a/abc" }),
  jirum("2", "티로그 납작복숭아 아이스티", { isHot: true, price: "14,460원" }), jirum("3", "끝난 딜", { isEnd: true }),
  jirum("4", "다른 몰", { mallName: "11번가" }), jirum("5", "가격 없음", { price: "원글 확인" })]));
  expect(deals.map(deal => [deal.title, deal.price, deal.community])).toEqual([["티로그 납작복숭아 아이스티", 14460, "아카라이브"],
    ["일리 인텐소 18개입 4팩", 40030, "맘이베베"], ["가격 없음", null, "아카라이브"]]);
  expect(deals.every(deal => deal.source === "jirum" && !deal.targetUrl.includes("link.coupang.com"))).toBe(true);
  expect(() => parseJirum("<html></html>")).toThrow("jirum_layout_changed");
});

test("sources take turns, a post two sources offer is read once, and one failing source does not stop the others", async () => {
  const dataDir = await temporary(), searches: string[] = [];
  const api: CoupangPartnersApi = {
    search: async keyword => { searches.push(keyword);
      const id = /^\d+$/u.test(keyword) ? keyword : String(700 + Number(/(\d)$/u.exec(keyword)?.[1] ?? 0));
      return [{ productId: id, itemId: "100", price: 16000, name: /^\d+$/u.test(keyword) ? `상품 ${id}` : keyword,
        imageUrl: `https://thumbnail.coupangcdn.com/${id}.jpg` }]; },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const requests: string[] = [];
  const result = await runDealCollect(["run"], { dataDir, now: () => NOW, partners: () => api,
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true", SNS_DEAL_SOURCE: "algumon,ruliweb,jirum" }),
    fetch: async request => {
      const url = new URL(request.url);
      requests.push(url.hostname);
      if (url.hostname === "www.algumon.com") return new Response(null, { status: 403 });
      if (request.url === RULIWEB_LIST) return new Response(ruliwebRow(601, "[쿠팡] 핫딜 1 (16,000원/무료)", { recommend: 3 }));
      if (url.pathname === "/market/board/1020/read/601")
        return new Response(ruliwebPost("[쿠팡] 핫딜 1 (16,000원/무료)", "https://www.coupang.com/vp/products/601?itemId=100"));
      if (request.url === JIRUM_LIST) return new Response(jirumPage([jirum("11", "핫딜 1 16,000원"), jirum("12", "핫딜 2"), jirum("13", "핫딜 3")]));
      if (request.url === JIRUM_HOME) return new Response(null, { status: 404 });
      if (url.hostname === "link.coupang.com")
        return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${url.pathname.split("/").at(-1)}?itemId=100` } });
      throw new Error(`unexpected HTTP ${request.url}`);
    } });
  expect(result).toMatchObject({ status: "collected", products: 3, sourceCounts: {
    algumon: { discovered: 0, dropped: 1 }, ruliweb: { discovered: 1, qualified: 1, selected: 1 },
    jirum: { discovered: 3, qualified: 2, selected: 2, dropped: 1 } },
    dropReasons: { "algumon/discovery/algumon_unavailable": 1, "jirum/selection/duplicate_post": 1 } });
  expect((await readDealBatch(dataDir, ACCOUNT.id))?.products.map(product => [product.source, product.productId]))
    .toEqual([["ruliweb", "601"], ["jirum", "702"], ["jirum", "703"]]);
  // Numeric lookup follows all eligible titles. Its verified match keeps the original selection position.
  expect(searches).toEqual(["핫딜 1", "핫딜 2", "핫딜 3", "601"]);
  expect(requests.filter(host => host === "jirum-alarm.com")).toHaveLength(2);
  expect(JSON.parse(await readFile(join(dataDir, `deal-collection-${ACCOUNT.id}.json`), "utf8")).attemptedAt).toBe(NOW);
});

test("Algumon uses browser ALGUMON_UA while Ruliweb and Jirum-alarm keep DEAL_UA", async () => {
  const seen: { url: string; ua: string | null }[] = [];
  const algumonHtml = `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.coupang.com/vp/products/1"><span class="deal-title-text">상품 1</span></a></h3><span class="deal-price-amount">10,000원</span></div>`;
  const ruliwebHtml = ruliwebRow(601, "[쿠팡] 핫딜 1 (10,000원/무료)", { recommend: 3 });
  const ruliwebPostHtml = ruliwebPost("[쿠팡] 핫딜 1 (10,000원/무료)", "https://www.coupang.com/vp/products/601?itemId=100");
  await discoverAlgumon(async req => {
    seen.push({ url: req.url, ua: req.headers.get("user-agent") });
    return new Response(algumonHtml);
  });
  await discoverRuliweb(async req => {
    seen.push({ url: req.url, ua: req.headers.get("user-agent") });
    return new Response(req.url.includes("/read/601") ? ruliwebPostHtml : ruliwebHtml);
  });
  await discoverJirum(async req => {
    seen.push({ url: req.url, ua: req.headers.get("user-agent") });
    return new Response(jirumPage([jirum("11", "핫딜 1 10,000원")]));
  });
  expect(seen.find(e => e.url === ALGUMON_LIST)?.ua).toBe(ALGUMON_UA);
  expect(seen.find(e => e.url === ALGUMON_HIGH_PRICE_LIST)?.ua).toBe(ALGUMON_UA);
  expect(seen.find(e => e.url === RULIWEB_LIST)?.ua).toBe(DEAL_UA);
  expect(seen.find(e => e.url === JIRUM_LIST)?.ua).toBe(DEAL_UA);
});

test("discoverAlgumon interleaves base Coupang deals ahead of high-price deals while deduplicating both", async () => {
  const card = (id: number, title: string, price: number) =>
    `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.algumon.com/n/d/${id}"><span class="deal-title-text">${title}</span></a></h3><span class="deal-price-amount">${price.toLocaleString("en-US")}원</span></div>`;
  const baseHtml = card(1, "코멧 물티슈 100매 10팩", 15900) + card(2, "로지텍 무선 마우스", 89000);
  const highHtml = card(2, "로지텍 무선 마우스", 89000) + card(3, "다이슨 청소기", 490000);
  const deals = await discoverAlgumon(async req =>
    new Response(req.url === ALGUMON_HIGH_PRICE_LIST ? highHtml : baseHtml));
  expect(deals.map(deal => deal.title)).toEqual(["코멧 물티슈 100매 10팩", "로지텍 무선 마우스", "다이슨 청소기"]);
});

test("Goldbox participates in default sources without searches, supersedes title-only duplicates, and rescues scrape outages", async () => {
  const dataDir = await temporary(), searches: string[] = [];
  const goldboxItems = [
    { productId: "777", itemId: "100", vendorItemId: "200", name: "코멧 순백 롤화장지 30롤", price: 16000,
      imageUrl: "https://thumbnail.coupangcdn.com/777.jpg", categoryName: "생활용품" },
  ];
  const api: CoupangPartnersApi = {
    search: async keyword => { searches.push(keyword); return []; },
    goldbox: async () => goldboxItems,
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const env = {
    SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
    SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true",
  };
  // Scenario 1: Algumon has the same title without identity before Goldbox; Goldbox supersedes it so zero searches run.
  const dedup = await runDealCollect(["run"], {
    dataDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "algumon,ruliweb,jirum,goldbox" }), now: () => NOW, partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com")
        return new Response(`<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.algumon.com/n/d/1"><span class="deal-title-text">코멧 순백 롤화장지 30롤</span></a></h3><span class="deal-price-amount">16,000원</span></div>`);
      if (url.hostname === "bbs.ruliweb.com" || url.hostname === "jirum-alarm.com") return new Response(null, { status: 403 });
      if (url.hostname === "link.coupang.com")
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/777?itemId=100&vendorItemId=200" } });
      throw new Error(`unexpected ${request.url}`);
    },
  });
  expect(dedup).toMatchObject({ status: "collected", products: 1,
    sourceCounts: { goldbox: { discovered: 1, qualified: 1, selected: 1 } },
    dropReasons: expect.objectContaining({ "algumon/selection/duplicate_post": 1 }) });
  expect(searches).toEqual([]);

  // Scenario 2: All default community sources return 403 and Goldbox still collects (algumon/jirum/quasarzone are opt-in only).
  const dataDir2 = await temporary();
  const rescue = await runDealCollect(["run"], {
    dataDir: dataDir2, environment: async () => env, now: () => NOW, partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (["arca.live", "bbs.ruliweb.com"].includes(url.hostname))
        return new Response(null, { status: 403 });
      if (url.hostname === "link.coupang.com")
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/777?itemId=100&vendorItemId=200" } });
      throw new Error(`unexpected ${request.url}`);
    },
  });
  expect(rescue).toMatchObject({ status: "collected", products: 1, sourceCounts: { goldbox: { selected: 1 } },
    dropReasons: { "arca/discovery/arca_unavailable": 1, "ruliweb/discovery/ruliweb_unavailable": 1 } });
  expect(rescue.sourceCounts).not.toHaveProperty("algumon");
  expect(rescue.sourceCounts).not.toHaveProperty("jirum");
  expect(rescue.sourceCounts).not.toHaveProperty("quasarzone");
  expect((await readDealBatch(dataDir2, ACCOUNT.id))?.products.map(p => [p.source, p.productId])).toEqual([["goldbox", "777"]]);

  // Scenario 3: Zero-search Goldbox rows do not displace community tier-0 essentials in search-budget interleaving.
  const dataDir3 = await temporary(), budgetedSearches: string[] = [];
  let sentSearches = 0;
  const manyGoldbox = Array.from({ length: 4 }, (_, i) => ({
    productId: String(800 + i), itemId: "100", name: `골드박스 생필품 ${i}`, price: 20_000,
    imageUrl: `https://thumbnail.coupangcdn.com/${800 + i}.jpg`, categoryName: "생활용품",
  }));
  const budgetApi: CoupangPartnersApi = {
    search: async keyword => {
      budgetedSearches.push(keyword);
      if (sentSearches++ >= 2) throw new PartnersApiError("partners_search_budget");
      const id = keyword.includes("생수") ? "901" : "902";
      return [{ productId: id, itemId: "100", price: keyword.includes("생수") ? 18_000 : 80_000, name: keyword,
        imageUrl: `https://thumbnail.coupangcdn.com/${id}.jpg` }];
    },
    goldbox: async () => manyGoldbox,
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const budgetRun = await runDealCollect(["run"], {
    dataDir: dataDir3, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "jirum,goldbox" }), now: () => NOW, partners: () => budgetApi,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "jirum-alarm.com") {
        return new Response(jirumPage([
          jirum("1", "로지텍 게이밍 마우스 80,000원", { price: "80,000원" }),
          jirum("2", "소니 무선 헤드폰 90,000원", { price: "90,000원" }),
          jirum("3", "탐사수 생수 2L 12개 18,000원", { price: "18,000원" }),
        ]));
      }
      if (url.hostname === "link.coupang.com") {
        const id = url.pathname.split("/").at(-1);
        return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${id}?itemId=100` } });
      }
      throw new Error(`unexpected ${request.url}`);
    },
  });
  expect(budgetRun).toMatchObject({ status: "collected", products: 3 });
  expect(budgetedSearches.slice(0, 2)).toEqual(["탐사수 생수 2L 12개", "로지텍 게이밍 마우스"]);
  expect((await readDealBatch(dataDir3, ACCOUNT.id))?.products.map(p => [p.source, p.productId]))
    .toEqual([["jirum", "901"], ["jirum", "902"], ["goldbox", "800"]]);
});

test("bestCategories and coupangPL sign HMAC requests, cache 30m, track 429 backoff without spending search budget, and preserve old state", async () => {
  const dataDir = await temporary(), statePath = join(dataDir, "partners.json");
  await Bun.write(statePath, JSON.stringify({
    version: 1, searchCalls: [], searchBackoffUntil: null, deeplinkBackoffUntil: null, searches: {}, deeplinks: {},
  }));
  let clock = NOW;
  const calls: { url: string; auth: string | null }[] = [];
  const api = createCoupangPartnersApi({
    credentials: { accessKey: "test-ak", secretKey: "test-sk" },
    now: () => clock,
    statePath,
    fetch: async req => {
      calls.push({ url: req.url, auth: req.headers.get("authorization") });
      const u = new URL(req.url);
      if (u.pathname.endsWith("/products/bestcategories/1014")) {
        return Response.json({ rCode: "0", data: [{
          productId: 8366355412, productName: "코멧 순백 롤화장지 30롤", productPrice: 14900.0,
          categoryName: "생활용품", isRocket: true, isFreeShipping: false,
          productImage: "https://thumbnail.coupangcdn.com/8366355412.jpg",
          productUrl: "https://link.coupang.com/re/AFFSDP?productId=8366355412&itemId=111&vendorItemId=222",
        }] });
      }
      if (u.pathname.endsWith("/products/coupangPL")) {
        return new Response(null, { status: 429, headers: { "retry-after": "1800" } });
      }
      throw new Error(`unexpected ${req.url}`);
    },
  });
  const cat1 = await api.bestCategories!("1014", "demo001");
  expect(cat1).toEqual([{
    productId: "8366355412", itemId: "111", vendorItemId: "222",
    name: "코멧 순백 롤화장지 30롤", price: 14900,
    imageUrl: "https://thumbnail.coupangcdn.com/8366355412.jpg",
    categoryName: "생활용품", isRocket: true, isFreeShipping: false,
  }]);
  expect(calls[0]!.url).toBe("https://api-gateway.coupang.com/v2/providers/affiliate_open_api/apis/openapi/v1/products/bestcategories/1014?limit=100&subId=demo001");
  expect(calls[0]!.auth).toContain("CEA algorithm=HmacSHA256");
  // Cached within 30 minutes
  expect(await api.bestCategories!("1014", "demo001")).toEqual(cat1);
  expect(calls).toHaveLength(1);
  // 429 sets catalogBackoffUntil (respecting 1h minimum) without touching searchCalls
  await expect(api.coupangPL!("demo001")).rejects.toThrow("partners_rate_limited");
  const saved = JSON.parse(await readFile(statePath, "utf8"));
  expect(saved.searchCalls).toEqual([]);
  expect(saved.catalogBackoffUntil).toBe(NOW + 3_600_000);
  // Cached bestCategories still answers during backoff, while uncached bestCategories/coupangPL respects backoff
  expect(await api.bestCategories!("1014", "demo001")).toEqual(cat1);
  await expect(api.bestCategories!("1016", "demo001")).rejects.toThrow("partners_rate_limited");
  expect(calls).toHaveLength(2);
  await expect(api.bestCategories!("bad", "demo001")).rejects.toThrow("partners_rejected");
});

test("partnersDealProduct reverse-matches official catalog before spending search budget and falls back cleanly on mismatch", async () => {
  const searches: string[] = [];
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      return [{ productId: "555", itemId: "99", name: "사조 참치 100g 12캔", price: 19900,
        imageUrl: "https://thumbnail.coupangcdn.com/555.jpg" }];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const catalog = [
    { productId: "333", itemId: "10", name: "코멧 순백 3겹 롤화장지 30롤", price: 15900,
      imageUrl: "https://thumbnail.coupangcdn.com/333.jpg", categoryName: "생활용품", isRocket: true, isFreeShipping: true },
    { productId: "555", itemId: "88", name: "사조 참치 100g 12캔", price: 25900,
      imageUrl: "https://thumbnail.coupangcdn.com/555.jpg", categoryName: "식품" },
  ];
  const fetch: Parameters<typeof partnersDealProduct>[1]["fetch"] = async req => {
    const id = new URL(req.url).pathname.split("/").at(-1);
    const item = id === "333" ? "10" : "99";
    return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${id}?itemId=${item}` } });
  };
  // Exact catalog match: 0 searches spent + categoryName & communityHot propagated
  const matched = await partnersDealProduct(
    { title: "코멧 순백 3겹 롤화장지 30롤", shop: "쿠팡", price: 15900, targetUrl: "https://arca.live/b/hotdeal/1",
      postedAt: null, tags: [], community: "아카라이브", source: "jirum", hot: true },
    { api, catalog, fetch, now: () => NOW, drop: () => {} },
  );
  expect(searches).toEqual([]);
  expect(matched).toMatchObject({ productId: "333", categoryName: "생활용품", communityHot: true });

  // Price mismatch in catalog falls through cleanly to api.search instead of dropping prematurely
  const fallback = await partnersDealProduct(
    { title: "사조 참치 100g 12캔", shop: "쿠팡", price: 19900, targetUrl: "https://arca.live/b/hotdeal/2",
      postedAt: null, tags: [], community: "아카라이브", source: "jirum" },
    { api, catalog, fetch, now: () => NOW, drop: () => {} },
  );
  expect(searches).toEqual(["사조 참치 100g 12캔"]);
  expect(fallback?.productId).toBe("555");
});

test("discoverJirum merges JIRUM_HOME viral hot deals ahead of JIRUM_LIST and Ruliweb marks high heat as hot", async () => {
  const homeHtml = `<script>window["__RQ__"].push(${JSON.stringify({
    mutations: [],
    queries: [{ state: { data: { products: [
      jirum("101", "핫딜 배지 상품 15,000원", { isHot: true, hotDealType: "HOT_DEAL", price: "15,000원" }),
      jirum("102", "멀티 커뮤니티 상품 25,000원", { postedCommunityCount: 3, price: "25,000원" }),
      jirum("103", "라이징 상품 19,000원", { isRising: true, price: "19,000원" }),
    ] } } }],
  })});</script>`;
  const listHtml = jirumPage([
    jirum("104", "일반 딜 상품 12,000원", { price: "12,000원" }),
    jirum("101", "핫딜 배지 상품 15,000원", { isHot: false, price: "15,000원" }),
  ]);
  const merged = await discoverJirum(async req => new Response(req.url === JIRUM_HOME ? homeHtml : listHtml));
  expect(merged.map(d => [d.title, d.hot === true])).toEqual([
    ["핫딜 배지 상품", true],
    ["멀티 커뮤니티 상품", true],
    ["라이징 상품", true],
    ["일반 딜 상품", false],
  ]);
  const graceful = await discoverJirum(async req =>
    req.url === JIRUM_HOME ? new Response(null, { status: 404 }) : new Response(listHtml));
  expect(graceful).toHaveLength(2);

  const ruliHtml = [
    ruliwebRow(801, "[쿠팡] 인기 폭발 상품 (29,000원/무배)", { recommend: 7, replies: 5 }),
    ruliwebRow(802, "[쿠팡] 일반 상품 (19,000원/무배)", { recommend: 2, replies: 3 }),
  ].join("\n");
  const ruliDeals = await discoverRuliweb(async req => {
    if (req.url === RULIWEB_LIST) return new Response(ruliHtml);
    if (req.url.endsWith("/801")) return new Response(ruliwebPost("[쿠팡] 인기 폭발 상품 (29,000원/무배)"));
    return new Response(ruliwebPost("[쿠팡] 일반 상품 (19,000원/무배)"));
  });
  expect(ruliDeals.map(d => [d.title, d.hot === true])).toEqual([["인기 폭발 상품", true], ["일반 상품", false]]);
});

test("Algumon anti-bot challenge redirect trips 6h backoff politely without following challenge, and Jirum filters digests and sorts by recency", async () => {
  const seenUrls: string[] = [];
  await expect(discoverAlgumon(async req => {
    seenUrls.push(req.url);
    return new Response(null, { status: 303, headers: { location: "/n/challenge?returnTo=%2Fn%2Fdeal&reason=GUEST_COOKIE_REQUIRED" } });
  })).rejects.toMatchObject({ reason: "algumon_challenge_blocked", httpStatus: 403 });
  expect(seenUrls).toEqual([ALGUMON_LIST]);

  const dataDir = await temporary(), statePath = join(dataDir, `deal-collection-${ACCOUNT.id}.json`);
  let now = NOW, algumonCalls = 0;
  const catalog = [{
    productId: "444", itemId: "400", name: "유한락스 주방청소용 600ml 2개", price: 15_730,
    imageUrl: "https://thumbnail.coupangcdn.com/444.jpg", categoryName: "생활용품", isRocket: true,
  }];
  const searches: string[] = [];
  const api: CoupangPartnersApi = {
    search: async kw => { searches.push(kw); return []; },
    bestCategories: async id => id === "1014" ? catalog : [],
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const jirumList = jirumPage([
    jirum("1", "오늘의 쿠팡 핫딜 BEST 10 (12월 17일)", { price: "34,650원", isHot: true }),
    jirum("2", "사이즈 100 가능", { price: "16,000원" }),
    jirum("3", "예전 핫딜 상품 16,000원", { isHot: true, postedAt: "2026-11-24T12:00:00.000Z" }),
    jirum("4", "유한락스 주방청소용 600ml 2개 15,730원", {
      price: "15,730원", isHot: true, postedAt: "2026-11-24T16:00:00.000Z",
      url: "https://www.coupang.com/vp/products/444?itemId=400",
    }),
  ]);
  const parsed = parseJirum(jirumList);
  expect(parsed.map(d => d.title)).toEqual(["유한락스 주방청소용 600ml 2개", "예전 핫딜 상품"]);
  const run = () => runDealCollect(["run"], {
    dataDir, now: () => now, partners: () => api,
    environment: async () => ({
      SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true", SNS_DEAL_SOURCE: "algumon,jirum",
    }),
    fetch: async req => {
      const url = new URL(req.url);
      if (url.hostname === "www.algumon.com") {
        algumonCalls++;
        return new Response(null, { status: 303, headers: { location: "/n/challenge?reason=GUEST_COOKIE_REQUIRED" } });
      }
      if (url.hostname === "jirum-alarm.com") return new Response(jirumList);
      if (url.hostname === "link.coupang.com")
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/444?itemId=400" } });
      throw new Error(`unexpected ${req.url}`);
    },
  });
  expect(await run()).toMatchObject({ status: "collected", products: 1,
    dropReasons: expect.objectContaining({ "algumon/discovery/algumon_challenge_blocked": 1 }) });
  expect(searches).toEqual(["예전 상품"]);
  expect(JSON.parse(await readFile(statePath, "utf8")).sourceBackoffUntil?.algumon).toBe(now + 6 * 3_600_000);
  now += 30 * 60_000;
  expect(await run()).toMatchObject({ status: "collected",
    dropReasons: expect.objectContaining({ "algumon/discovery/source_backoff": 1 }) });
  expect(algumonCalls).toBe(1);
});
