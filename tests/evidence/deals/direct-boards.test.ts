import { expect, test } from "bun:test";
import { join } from "node:path";
import { DEAL_UA } from "../../../src/content/deal-algumon";
import { runDealCollect } from "../../../src/content/deal-collect-cli";
import { ARCA_LIST, BOARD_POST_LIMIT, discoverArca, discoverQuasarzone, QUASARZONE_LIST } from "../../../src/content/deal-direct";
import { dealUnitOffer } from "../../../src/content/deal-headline";
import { JIRUM_HOME, JIRUM_LIST } from "../../../src/content/deal-jirum";
import { partnersDealProduct } from "../../../src/content/deal-partners";
import { RULIWEB_LIST } from "../../../src/content/deal-ruliweb";
import { dealProductValid, readDealBatch } from "../../../src/content/deal-source";
import type { CoupangPartnersApi } from "../../../src/integrations/coupang-partners-api";
import { ACCOUNT, NOW, temporary } from "./fixture";

// Synthetic examples of the boards' public markup observed on 2026-12-17.
const iso = (age = 60_000) => new Date(NOW - age).toISOString();
const productUrl = (id: string) => `https://www.coupang.com/vp/products/${id}?itemId=100&vendorItemId=200`;
const qz = "https://quasarzone.com/bbs/qb_saleinfo/views/";
const arcaRow = (id: number, votes = 1) => `<div class="vrow hybrid"><div class="vrow-top deal">
  <span class="deal-store">쿠팡</span><a class="title hybrid-title" href="/b/hotdeal/${id}?p=1">탄산수
  <span class="info"><span class="comment-count">[3]</span></span></a></div>
  <div class="vrow-bottom deal"><span class="deal-price">16,000원</span><time datetime="${iso()}">1분 전</time>
  <span class="vcol col-rate">${votes}</span></div></div>`;
function arcaPost(id: number, link = productUrl("111")) {
  const field = (label: string, value: string) => `<tr><td class="displayName"><span>${label}</span></td>
    <td><span>${value}</span></td></tr>`;
  return `<head><meta property="og:url" content="${ARCA_LIST}/${id}"></head>
    <div class="article-head"><div class="article-info"><span class="date"><time datetime="${iso()}"></time></span></div></div>
    <div class="article-body"><table class="table article-options">
      ${field("링크", `<a href="https://unsafelink.com/${link.replaceAll("&", "&amp;")}">상품 페이지</a>`)}
      ${field("쇼핑몰", "쿠팡")}${field("상품명", "라임 &amp; 레몬 탄산수, 500ml, 24개")}${field("가격", "16,000원")}
    </table></div><a href="${productUrl("555")}">댓글</a>`;
}
const qzRow = (id: number) => `<div class="v2-list-row v2-list-row--hotdeal" data-qc-board="qb_saleinfo">
  <span class="qc-count-good">7</span><a href="/bbs/qb_saleinfo/views/${id}?shop=5" class="subject-link">[쿠팡] 물티슈</a>
  <span class="qc-count-comment">4</span><img class="v2-shop-logo" alt="쿠팡">
  <span class="v2-list-row__price">￦18,000</span><span class="v2-list-row__time">2시간 전</span></div>`;
const qzPost = (id: number, extra: Record<string, unknown> = {}) => `<head><script type="application/ld+json">${JSON.stringify({
  "@graph": [
    { "@type": "DiscussionForumPosting", url: qz + id, datePublished: "2026-11-15T16:00:00+09:00" },
    { "@type": "Product", url: qz + "999", name: "다른 상품" },
    { "@type": "Product", url: qz + id, name: "[쿠팡] 물티슈 20팩", offers: { "@type": "Offer", price: "18000",
      priceCurrency: "KRW", url: productUrl("222"), availability: "https://schema.org/InStock", seller: { name: "쿠팡" }, ...extra } },
  ],
})}</script></head>`;

test("Arca uses only fresh, numbered Coupang posts, extracts one option offline and ranks votes plus comments", async () => {
  const list = [arcaRow(11), arcaRow(12, 7), arcaRow(11), arcaRow(13).replace("쿠팡", "타사"),
    arcaRow(14).replace(iso(), iso(13 * 3_600_000)), arcaRow(15).replace("16,000원", "14,000원"),
    arcaRow(16).replace("/b/hotdeal/", "https://evil.test/b/hotdeal/"),
    arcaRow(17).replace("hybrid\"", "hybrid closed\""), arcaRow(18).replace(iso(), iso(-1000)),
    arcaRow(19, 100).replace(iso(), iso(7 * 3_600_000))].join("");
  const requests: Request[] = [];
  const result = await discoverArca(async req => {
    requests.push(req);
    return new Response(req.url === ARCA_LIST ? list :
      arcaPost(Number(req.url.split("/").at(-1)), productUrl("111") + "&traceid=SYNTHETIC_TOKEN_DO_NOT_EXPOSE"));
  }, NOW);
  expect(requests.map(r => r.url)).toEqual([ARCA_LIST, ARCA_LIST + "/12", ARCA_LIST + "/11", ARCA_LIST + "/19"]);
  for (const req of requests) {
    expect(req.method).toBe("GET");
    expect(req.redirect).toBe("manual");
    expect(Object.fromEntries(req.headers)).toEqual({ "user-agent": DEAL_UA });
  }
  expect(result[0]).toEqual({ source: "arca", shop: "쿠팡", community: "아카라이브", title: "라임 & 레몬 탄산수, 500ml, 24개",
    price: 16_000, postedAt: iso(), targetUrl: productUrl("111"), hot: true, tags: [] });
  expect(result[1]?.hot).toBeUndefined();
});

test("Arca refuses unbound, ambiguous and changed post fields without opening any purchase links", async () => {
  const page = arcaPost(41);
  for (const post of [arcaPost(42), arcaPost(41, "https://link.coupang.com/a/short"),
    arcaPost(41, "https://www.coupang.com.evil.test/vp/products/111?itemId=100"),
    arcaPost(41, productUrl("111") + "&itemId=200"), arcaPost(41, "https://www.coupang.com/vp/products/111"),
    page.replace("쿠팡", "타사"), page.replace("16,000원", "17,000원"), page.replace(iso(), iso(13 * 3_600_000)),
    page.replace("탄산수", "품절"), page.replace("</table>", "<tr><td>가격</td><td>16,000원</td></tr></table>"),
    page.replace("</a>", '</a><a href="https://example.test/extra">링크</a>')]) {
    const reads: string[] = [];
    expect(await discoverArca(async req => {
      reads.push(req.url);
      return new Response(req.url === ARCA_LIST ? arcaRow(41) : post);
    }, NOW)).toEqual([]);
    expect(reads).toEqual([ARCA_LIST, ARCA_LIST + "/41"]);
  }
  // Spaced KRW ("16,000 원") on Arca and delivery prefixes ("[쿠팡/와우]") on Quasarzone parse cleanly.
  const spaced = await discoverArca(async req =>
    new Response(req.url === ARCA_LIST ? arcaRow(41) : page.replace("16,000원", "16,000 원")), NOW);
  expect(spaced).toHaveLength(1);
  expect(spaced[0]?.price).toBe(16_000);
  const prefixed = await discoverQuasarzone(async req =>
    new Response(req.url === QUASARZONE_LIST ? qzRow(1) : qzPost(1).replace("[쿠팡] 물티슈 20팩", "[쿠팡/와우] 물티슈 20팩")), NOW);
  expect(prefixed[0]?.title).toBe("물티슈 20팩");
});

test("Quasarzone matches both structured records to the exact live post and ignores ended, ad and old rows", async () => {
  const list = [qzRow(1), qzRow(2).replace("hotdeal\"", "hotdeal is-done\""), qzRow(3).replace("쿠팡\">", "타사\">"),
    qzRow(4).replace("2시간", "13시간"), qzRow(5).replace("hotdeal\"", "hotdeal v2-partner-row\""),
    qzRow(6).replace("2시간 전", "11.13"), qzRow(7).replace("?shop=5", "/link"), qzRow(8).replace("￦", "$")].join("");
  const reads: string[] = [];
  const deals = await discoverQuasarzone(async req => {
    reads.push(req.url);
    return new Response(req.url === QUASARZONE_LIST ? list : qzPost(1));
  }, NOW);
  expect(reads).toEqual([QUASARZONE_LIST, qz + "1"]);
  expect(deals).toEqual([{ source: "quasarzone", shop: "쿠팡", title: "물티슈 20팩", price: 18000, community: "퀘이사존",
    postedAt: "2026-11-15T16:00:00+09:00", targetUrl: productUrl("222"), tags: [], hot: true }]);
  for (const post of [qzPost(2), qzPost(1, { availability: "https://schema.org/OutOfStock" }), qzPost(1, { priceCurrency: "USD" }),
    qzPost(1, { seller: { name: "기타" } }), qzPost(1, { price: "1.8e4" }), qzPost(1, { url: "https://evil.test/" }),
    qzPost(1).replace("16:00:00", "02:00:00"), qzPost(1).replace("16:00:00", "19:00:00")]) {
    expect(await discoverQuasarzone(async req => new Response(req.url === QUASARZONE_LIST ? qzRow(1) : post), NOW)).toEqual([]);
  }
});

test("public board reads are bounded and distinguish removed posts, malformed pages, redirects and refusals", async () => {
  for (const [discover, source] of [[discoverArca, "arca"], [discoverQuasarzone, "quasarzone"]] as const) {
    const row = source === "arca" ? arcaRow : qzRow;
    let reads = 0;
    const list = Array.from({ length: 20 }, (_, i) => row(i + 1)).join("");
    expect(await discover(async () => ++reads === 1 ? new Response(list) : new Response(null, { status: 404 }), NOW)).toEqual([]);
    expect(reads).toBe(BOARD_POST_LIMIT + 1);
    expect(await discover(async () => new Response(list), NOW, 50_000)).toEqual([]);
    await expect(discover(async () => new Response("<html>blocked</html>"), NOW)).rejects.toMatchObject({ reason: source + "_layout_changed" });
    await expect(discover(async () => new Response("x".repeat(1_048_577)), NOW)).rejects.toMatchObject({ reason: "source_response_too_large" });
    for (const status of [302, 403, 429]) {
      reads = 0;
      await expect(discover(async () => ++reads === 1 ? new Response(list) :
        new Response(null, { status, headers: { location: "https://evil.test" } }), NOW))
        .rejects.toMatchObject({ reason: source + "_unavailable", httpStatus: status });
      expect(reads).toBe(2);
    }
  }
});

const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
  SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true" };
const partnerRow = (productId: string, name: string, price: number) => ({
  productId, name, price, itemId: "100", vendorItemId: "200", imageUrl: "https://thumbnail.coupangcdn.com/test.jpg",
});
test("defaults use ruliweb, arca and goldbox, omit blocked quasarzone/jirum/algumon, retain a cross-post hot signal and bind only the cited option from Partners", async () => {
  const dataDir = await temporary(), queries: string[] = [], links: string[] = [], reads: string[] = [];
  const direct = partnerRow("111", "라임 & 레몬 탄산수", 16000);
  const api: CoupangPartnersApi = {
    goldbox: async () => [partnerRow("222", "물티슈 20팩", 18000)],
    search: async keyword => { queries.push(keyword); return [{ ...direct, itemId: "999" }, direct]; },
    deeplink: async url => { links.push(url); return "https://link.coupang.com/a/" + new URL(url).pathname.split("/").at(-1); },
  };
  const ruliwebList = `<tr class="table_body"><td class="id">601</td><td class="subject"><a class="subject_link" href="/market/board/1020/read/601">[쿠팡] 라임 &amp; 레몬 탄산수 500ml 24개 (16,000원/무료)</a></td><td class="recomd">12</td></tr>`;
  const ruliwebPost = `<meta property="og:title" content="[쿠팡] 라임 &amp; 레몬 탄산수 500ml 24개 (16,000원/무료)"/>`;
  // Persisted quasarzone backoff from prior runs stays readable when defaults omit quasarzone.
  await Bun.write(join(dataDir, `deal-collection-${ACCOUNT.id}.json`), JSON.stringify({
    accountId: ACCOUNT.id, day: "2026-11-14", number: 1, attemptedAt: NOW - 8 * 3_600_000,
    sourceBackoffUntil: { quasarzone: NOW + 3_600_000 },
  }));
  const result = await runDealCollect(["run"], { dataDir, environment: async () => env, now: () => NOW, partners: () => api,
    fetch: async req => {
      reads.push(req.url);
      if (req.url === RULIWEB_LIST) return new Response(ruliwebList);
      if (req.url === "https://bbs.ruliweb.com/market/board/1020/read/601") return new Response(ruliwebPost);
      if (req.url === ARCA_LIST) return new Response(arcaRow(11));
      if (req.url === ARCA_LIST + "/11") return new Response(arcaPost(11));
      if (new URL(req.url).hostname === "link.coupang.com")
        return new Response(null, { status: 302, headers: { location: productUrl(req.url.split("/").at(-1)!) } });
      throw new Error("unexpected request");
    } });
  expect(result).toMatchObject({ status: "collected", products: 2,
    dropReasons: { "ruliweb/selection/duplicate_post": 1 },
    sourceCounts: { arca: { discovered: 1, qualified: 1, selected: 1 }, goldbox: { discovered: 1, qualified: 1, selected: 1 } } });
  expect(result.sourceCounts).not.toHaveProperty("quasarzone");
  expect(reads.some(url => url.includes("algumon") || url.includes("jirum-alarm") || url.includes("quasarzone.com"))).toBe(false);
  expect(queries).toEqual(["라임 & 레몬 탄산수 500ml 24개"]);
  expect(links.sort()).toEqual([productUrl("111"), productUrl("222")]);
  const stored = (await readDealBatch(dataDir, ACCOUNT.id))!.products;
  expect(stored.every(dealProductValid)).toBe(true);
  const soda = stored.find(p => p.source === "arca")!;
  expect(soda).toMatchObject({ itemId: "100", communityHot: true, community: "아카라이브", salePrice: 16000 });
  expect(dealProductValid({ ...soda, itemId: undefined })).toBe(false);
  expect(dealProductValid({ ...soda, itemId: "999" })).toBe(false);
  expect(dealUnitOffer(soda)?.unitPrice).toContain("667원");

  // Opt-in quasarzone still runs via SNS_DEAL_SOURCE, supersedes goldbox and keeps exact direct-board identity checks.
  const optInDir = await temporary();
  const optIn = await runDealCollect(["run"], {
    dataDir: optInDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "quasarzone,goldbox" }), now: () => NOW, partners: () => api,
    fetch: async req => {
      if (req.url === QUASARZONE_LIST) return new Response(qzRow(21));
      if (req.url === qz + "21") return new Response(qzPost(21));
      if (new URL(req.url).hostname === "link.coupang.com")
        return new Response(null, { status: 302, headers: { location: productUrl(req.url.split("/").at(-1)!) } });
      throw new Error("unexpected request");
    },
  });
  expect(optIn).toMatchObject({ status: "collected", products: 1,
    dropReasons: { "goldbox/selection/duplicate_post": 1 },
    sourceCounts: { quasarzone: { discovered: 1, qualified: 1, selected: 1 } } });
  const optInProduct = (await readDealBatch(optInDir, ACCOUNT.id))!.products[0]!;
  expect(optInProduct).toMatchObject({ source: "quasarzone", itemId: "100", community: "퀘이사존", salePrice: 18000 });
  expect(dealProductValid(optInProduct)).toBe(true);
  expect(dealProductValid({ ...optInProduct, itemId: undefined })).toBe(false);
});

test("a direct deal never accepts a short link that omits or changes the verified option", async () => {
  const [deal] = await discoverQuasarzone(async req => new Response(req.url === QUASARZONE_LIST ? qzRow(1) : qzPost(1)), NOW);
  const exact = partnerRow("222", "물티슈 20팩", 18000);
  for (const landing of [productUrl("222").split("?")[0]!, productUrl("222").split("&")[0]!,
    productUrl("222").replace("100", "101"), productUrl("222").replace("200", "201")]) {
    const reasons: string[] = [];
    const result = await partnersDealProduct(deal!, {
      api: { search: async () => [exact], deeplink: async () => "https://link.coupang.com/a/valid" },
      now: () => NOW, drop: (_source, _stage, reason) => reasons.push(reason),
      fetch: async () => new Response(null, { status: 302, headers: { location: landing } }),
    });
    expect(result).toBeNull();
    expect(reasons).toEqual(["link_destination_mismatch"]);
  }
});

test("a cheaper sibling cannot revive a direct deal after its exact option went up in price", async () => {
  const dataDir = await temporary(), linked: string[] = [];
  const exact = partnerRow("111", "라임 & 레몬 탄산수", 17_270);
  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "arca" }), now: () => NOW,
    partners: () => ({
      search: async () => [{ ...exact, itemId: "999", price: 16_000 }, exact],
      deeplink: async url => { linked.push(url); throw new Error("expired offer"); },
    }),
    fetch: async req => new Response(req.url === ARCA_LIST ? arcaRow(11) : arcaPost(11)),
  });
  expect(result).toMatchObject({ status: "no_action", reason: "not_enough_historical_low",
    sourceSummary: { arca: { discovered: 1, selected: 0, dropReasons: { deal_price_gone: 1 }, goneAge: { under_60: 1 } } } });
  expect(linked).toEqual([]);
  expect(await readDealBatch(dataDir, ACCOUNT.id)).toBeNull();
});

test("same title and price do not merge distinct items and the batch keeps one product after verification", async () => {
  const dataDir = await temporary(), linked: string[] = [];
  const item = (id: string) => productUrl("111").replace("itemId=100", "itemId=" + id).replace("vendorItemId=200", "vendorItemId=2" + id);
  const api: CoupangPartnersApi = {
    bestCategories: async () => ["11", "12"].map(id => ({
      ...partnerRow("111", "라임 & 레몬 탄산수", 16000), itemId: id, vendorItemId: "2" + id,
    })),
    search: async () => { throw new Error("both options are in the catalog"); },
    deeplink: async url => {
      linked.push(url);
      return "https://link.coupang.com/a/" + new URL(url).searchParams.get("itemId");
    },
  };
  const result = await runDealCollect(["run"], { dataDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "arca" }),
    now: () => NOW, partners: () => api, fetch: async req => {
      if (req.url === ARCA_LIST) return new Response(arcaRow(11) + arcaRow(12) + arcaRow(13));
      const id = req.url.split("/").at(-1)!;
      if (req.url.startsWith(ARCA_LIST + "/")) {
        const page = arcaPost(Number(id), item(id === "13" ? "11" : id));
        return new Response(id === "13" ? page.replace("라임 &amp; 레몬 탄산수", "다른 표기") : page);
      }
      return new Response(null, { status: 302, headers: { location: item(id) } });
    } });
  expect(result).toMatchObject({ status: "collected", products: 1,
    sourceCounts: { arca: { discovered: 3, qualified: 2, selected: 1 } },
    dropReasons: { "arca/selection/duplicate_post": 1, "arca/selection/duplicate_product": 1 } });
  expect(linked).toEqual([item("11"), item("12")]);
});

test("a board refusal persists across restarts without disturbing existing backoff or another source", async () => {
  const dataDir = await temporary(), path = join(dataDir, `deal-collection-${ACCOUNT.id}.json`);
  const until = NOW + 3_600_000;
  await Bun.write(path, JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-15", number: 1, attemptedAt: null,
    sourceBackoffUntil: { algumon: until } }));
  let now = NOW, arcaCalls = 0;
  const run = (args = ["run"]) => runDealCollect(args, { dataDir,
    environment: async () => ({ ...env, SNS_DEAL_SOURCE: "arca,quasarzone" }), now: () => now,
    partners: () => ({ search: async () => [], deeplink: async () => { throw new Error("unexpected link"); } }),
    fetch: async req => {
      if (req.url === ARCA_LIST) { arcaCalls++; return new Response(null, { status: 429 }); }
      return new Response(qzRow(21).replace("2시간 전", "13시간 전"));
    } });
  expect(await run()).toMatchObject({ status: "no_action", dropReasons: { "arca/discovery/arca_unavailable": 1 } });
  expect((await Bun.file(path).json()).sourceBackoffUntil).toEqual({ algumon: until, arca: NOW + 6 * 3_600_000 });
  expect(await run(["run", "--now"])).toMatchObject({ status: "no_action", dropReasons: { "arca/discovery/source_backoff": 1 } });
  now += 30 * 60_000;
  expect(await run()).toMatchObject({ status: "no_action", dropReasons: { "arca/discovery/source_backoff": 1 } });
  expect(arcaCalls).toBe(1);
});
