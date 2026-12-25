import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createCoupangPartnersApi, partnersAuthorization, partnersCredentials, partnersSignedDate, PartnersApiError,
  PARTNERS_API_ORIGIN, PARTNERS_DEEPLINK_PATH, PARTNERS_GOLDBOX_BACKOFF_MS, PARTNERS_GOLDBOX_CACHE_MS,
  PARTNERS_GOLDBOX_PATH, PARTNERS_SEARCH_HOURLY_LIMIT, PARTNERS_SEARCH_PATH,
} from "../../../src/integrations/coupang-partners-api";
import type { CoupangPartnersApi, PartnersSearchProduct } from "../../../src/integrations/coupang-partners-api";
import { extractModelCode, partnersDealProduct, partnersSearchKeyword } from "../../../src/content/deal-partners";
import { dealOptionMatch } from "../../../src/content/deal-title-options";
import { DealError, dealProductValid } from "../../../src/content/deal-source";
import type { DealDrop } from "../../../src/content/deal-source";
import { NOW, temporary } from "./fixture";

// Synthetic keys only; real keys live in the k3s Secret and never in tests.
const credentials = { accessKey: "FAKE_ACCESS_KEY_FOR_TESTS", secretKey: "FAKE_SECRET_KEY_FOR_TESTS" };
const searchRow = (id: string, extra: Record<string, unknown> = {}) => ({ keyword: "물", rank: 1, isRocket: true, isFreeShipping: true,
  productId: Number(id), productName: `상품 ${id}`, productPrice: 10000,
  productImage: `https://thumbnail.coupangcdn.com/${id}.jpg`,
  productUrl: `https://link.coupang.com/re/AFFSDP?lptag=FAKE&pageKey=${id}&itemId=100&vendorItemId=200&traceid=FAKE`, ...extra });
const ok = (data: unknown) => Response.json({ rCode: "0", rMessage: "", data });

test("signature matches a fixed GMT date and secret vector", () => {
  expect(partnersSignedDate(NOW)).toBe("261115T090000Z");
  // printf '%s' '261115T090000ZGET<path>keyword=%EB%AC%BC&limit=10' | openssl dgst -sha256 -hmac FAKE_SECRET_KEY_FOR_TESTS
  expect(partnersAuthorization(credentials, "GET", PARTNERS_SEARCH_PATH, "keyword=%EB%AC%BC&limit=10", NOW)).toBe(
    "CEA algorithm=HmacSHA256, access-key=FAKE_ACCESS_KEY_FOR_TESTS, signed-date=261115T090000Z, " +
    "signature=dca5db87ee5252f065fc22322345d58abf67efbe6fec45587ae26a8b01d07de2");
  expect(partnersCredentials({ COUPANG_PARTNERS_ACCESS_KEY: "a", COUPANG_PARTNERS_SECRET_KEY: " " })).toBeNull();
  expect(partnersCredentials({ COUPANG_PARTNERS_ACCESS_KEY: "a", COUPANG_PARTNERS_SECRET_KEY: "b" })).toEqual({ accessKey: "a", secretKey: "b" });
});

test("search signs the exact sent query, parses option ids, caches and never stores keys", async () => {
  const dir = await temporary(), statePath = join(dir, "partners.json"), sent: Request[] = [];
  const api = createCoupangPartnersApi({ credentials, now: () => NOW, statePath,
    fetch: async request => { sent.push(request); return ok({ landingUrl: "https://link.coupang.com/x", productData: [searchRow("123")] }); } });
  const products = await api.search("물");
  expect(products).toEqual([{ productId: "123", itemId: "100", vendorItemId: "200", name: "상품 123", price: 10000,
    imageUrl: "https://thumbnail.coupangcdn.com/123.jpg", isRocket: true, isFreeShipping: true }]);
  expect(sent[0]!.method).toBe("GET");
  expect(sent[0]!.url).toBe(`${PARTNERS_API_ORIGIN}${PARTNERS_SEARCH_PATH}?keyword=%EB%AC%BC&limit=10`);
  expect(sent[0]!.headers.get("authorization")).toBe(partnersAuthorization(credentials, "GET", PARTNERS_SEARCH_PATH,
    "keyword=%EB%AC%BC&limit=10", NOW));
  expect(await api.search(" 물 ")).toEqual(products);
  expect(sent).toHaveLength(1);
  const state = await readFile(statePath, "utf8");
  expect(state).not.toContain(credentials.secretKey);
  expect(state).not.toContain(credentials.accessKey);
});

test("the hourly search budget is reserved before sending and survives a new process", async () => {
  const dir = await temporary(), statePath = join(dir, "partners.json");
  let now = NOW, sent = 0;
  const make = () => createCoupangPartnersApi({ credentials, now: () => now, statePath,
    fetch: async () => { sent++; return ok({ productData: [] }); } });
  for (let i = 0; i < PARTNERS_SEARCH_HOURLY_LIMIT; i++) await make().search(`검색 ${i}`);
  expect(JSON.parse(await readFile(statePath, "utf8")).searchCalls).toHaveLength(PARTNERS_SEARCH_HOURLY_LIMIT);
  await expect(make().search("하나 더")).rejects.toEqual(new PartnersApiError("partners_search_budget"));
  expect(sent).toBe(PARTNERS_SEARCH_HOURLY_LIMIT);
  now += 3_600_000;
  await make().search("하나 더");
  expect(sent).toBe(PARTNERS_SEARCH_HOURLY_LIMIT + 1);
});

test("429 pauses that endpoint durably for at least the backoff or Retry-After, without a retry loop", async () => {
  const dir = await temporary(), statePath = join(dir, "partners.json");
  let now = NOW, sent = 0;
  const make = () => createCoupangPartnersApi({ credentials, now: () => now, statePath,
    fetch: async request => {
      sent++;
      return new URL(request.url).pathname === PARTNERS_DEEPLINK_PATH
        ? new Response(null, { status: 429, headers: { "retry-after": "1800" } }) : new Response(null, { status: 429 });
    } });
  await expect(make().search("물")).rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  await expect(make().search("다른 물")).rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  expect(sent).toBe(1);
  await expect(make().deeplink("https://www.coupang.com/vp/products/123")).rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  now += 29 * 60_000;
  await expect(make().deeplink("https://www.coupang.com/vp/products/123")).rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  expect(sent).toBe(2);
  now = NOW + 3_600_000;
  await expect(make().search("물")).rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  expect(sent).toBe(3);
});

test("provider failures map to closed reasons without leaking messages", async () => {
  const dir = await temporary();
  const call = async (response: () => Response) => {
    const api = createCoupangPartnersApi({ credentials, now: () => NOW, statePath: join(dir, `${crypto.randomUUID()}.json`),
      fetch: async () => response() });
    return api.search("물").then(() => "ok", (error: PartnersApiError) => error.reason);
  };
  expect(await call(() => new Response("SECRET detail", { status: 401 }))).toBe("partners_auth_failed");
  expect(await call(() => new Response(null, { status: 503 }))).toBe("partners_unavailable");
  expect(await call(() => Response.json({ rCode: "400", rMessage: "SECRET detail" }))).toBe("partners_rejected");
  expect(await call(() => new Response("<html>"))).toBe("partners_response_invalid");
  const broken = join(dir, "broken.json");
  await writeFile(broken, "{");
  const api = createCoupangPartnersApi({ credentials, now: () => NOW, statePath: broken, fetch: async () => { throw new Error("unsent"); } });
  await expect(api.search("물")).rejects.toEqual(new PartnersApiError("partners_state_invalid"));
});

test("deeplinks send subId only when configured and cache links separately by channel", async () => {
  const dir = await temporary(), statePath = join(dir, "partners.json"), bodies: unknown[] = [];
  const productUrl = "https://www.coupang.com/vp/products/123";
  await writeFile(statePath, JSON.stringify({
    version: 1, searchCalls: [], searchBackoffUntil: null, deeplinkBackoffUntil: null, searches: {},
    deeplinks: { [`sns-deal ${productUrl}`]: { at: NOW - 1, url: "https://link.coupang.com/a/old-channel" } },
  }));
  const make = () => createCoupangPartnersApi({ credentials, now: () => NOW, statePath,
    fetch: async request => {
      expect(request.method).toBe("POST");
      expect(request.url).toBe(`${PARTNERS_API_ORIGIN}${PARTNERS_DEEPLINK_PATH}`);
      expect(request.headers.get("authorization")).toBe(partnersAuthorization(credentials, "POST", PARTNERS_DEEPLINK_PATH, "", NOW));
      bodies.push(await request.json());
      return ok([{ originalUrl: productUrl, shortenUrl: `https://link.coupang.com/a/abc-${bodies.length}`,
        landingUrl: "https://link.coupang.com/re/AFFSDP?pageKey=123" }]);
    } });
  expect(await make().deeplink(productUrl)).toBe("https://link.coupang.com/a/abc-1");
  expect(await make().deeplink(productUrl, "registered_A-1")).toBe("https://link.coupang.com/a/abc-2");
  expect(await make().deeplink(productUrl, "")).toBe("https://link.coupang.com/a/abc-1");
  expect(await make().deeplink(productUrl, "registered_A-1")).toBe("https://link.coupang.com/a/abc-2");
  for (const invalid of [" ", "x\n", "a&b", "a".repeat(51)])
    await expect(make().deeplink(productUrl, invalid)).rejects.toEqual(new PartnersApiError("partners_sub_id_invalid"));
  expect(bodies).toEqual([{ coupangUrls: [productUrl] }, { coupangUrls: [productUrl], subId: "registered_A-1" }]);
});

const partnersImage = "https://ads-partners.coupang.com/image1/replay";
const resolvedImage = "https://image13.coupangcdn.com/image/retail/images/egg-snack.jpg";
/** Coupang's own search rows are the only option and price evidence; any other host fails the candidate's test. */
function world(rows: readonly PartnersSearchProduct[], linkTarget: (id: string) => string, options: {
  readonly fail?: PartnersApiError;
  readonly keyword?: string;
  readonly imageLocation?: string;
} = {}) {
  const drops: Parameters<DealDrop>[] = [], links: string[] = [], imageRequests: Request[] = [];
  const api: CoupangPartnersApi = {
    search: async keyword => {
      if (options.fail) throw options.fail;
      return options.keyword === undefined || keyword === options.keyword ? rows : [];
    },
    deeplink: async url => { links.push(url); return `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`; },
  };
  return { drops, links, imageRequests, ports: { api, now: () => NOW, drop: ((...args) => { drops.push(args); }) as DealDrop,
    fetch: async (request: Request) => {
      const url = new URL(request.url);
      if (request.url === partnersImage) {
        imageRequests.push(request);
        return new Response(null, { status: 302, headers: { location: options.imageLocation ?? resolvedImage } });
      }
      if (url.pathname !== `/a/${links.at(-1)?.split("/").at(-1)?.split("?")[0]}`)
        throw new Error(`unexpected request: ${request.url}`);
      return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${linkTarget(url.pathname.split("/").at(-1)!)}` } });
    } } };
}
const titleDeal = (title: string) => ({ title, shop: "쿠팡", price: 10000, imageUrl: "https://thumbnail.coupangcdn.com/x.jpg",
  targetUrl: "https://fcnt.link/x", postedAt: null, tags: ["역대최저가"], community: "fallcent", source: "fallcent" as const });
const row = (id: string, name: string) => ({ productId: id, itemId: "100", name, price: 10000, imageUrl: `https://thumbnail.coupangcdn.com/${id}.jpg` });

test("a title-only listing links only a same-title result, ranked before price; no match never deeplinks", async () => {
  const miss = world([row("1", "전혀 다른 상품 이름")], id => id);
  expect(await partnersDealProduct(titleDeal("코카콜라 제로 355ml 24캔"), miss.ports)).toBeNull();
  expect(miss.drops).toEqual([["fallcent", "partners_match", "no_search_match", undefined]]);
  expect(miss.links).toEqual([]);
  const hit = world([row("1", "다른 음료"), row("2", "코카콜라 제로 355ml 24캔")], id => `${id}?itemId=100`);
  const linked = await partnersDealProduct(titleDeal("코카콜라 제로 355ml 24캔"), hit.ports);
  expect(linked).toMatchObject({ productId: "2", itemId: "100", name: "코카콜라 제로 355ml 24캔",
    affiliateUrl: "https://link.coupang.com/a/2", salePrice: 10000, aggregatorLabel: "역대최저가", searchQuery: "코카콜라 제로 355ml 24캔" });
  expect(["originalPrice", "discountRate", "priceHistory", "optionName"].filter(field => Object.hasOwn(linked!, field))).toEqual([]);
  expect(hit.links).toEqual(["https://www.coupang.com/vp/products/2?itemId=100"]);
});

test("an overpriced title match never borrows a sibling option; the option at the posted price links on its own row", async () => {
  const title = "코카콜라 제로 355ml 24캔", deal = { ...titleDeal(title), source: "jirum" as const };
  const expensive = { ...row("2", title), price: 15000 };
  const sibling = { ...row("2", title), itemId: "200" };
  const candidate = (id: string) => `${id}?itemId=200`;
  const valid = world([expensive, sibling], candidate);
  expect(await partnersDealProduct(deal, valid.ports)).toMatchObject({ productId: "2", itemId: "200", salePrice: 10000 });
  expect(valid.links).toEqual(["https://www.coupang.com/vp/products/2?itemId=200"]);
  // A sibling at the posted price whose own row names another flavor or pack never stands in for the overpriced match.
  for (const name of ["코카콜라 체리 355ml 24캔", "코카콜라 제로 라임 355ml 24캔", "코카콜라 제로 355ml 6캔", `${title} 묶음`]) {
    const other = world([expensive, { ...sibling, name }], candidate);
    expect(await partnersDealProduct(deal, other.ports)).toBeNull();
    expect(other.drops.map(([, stage, reason]) => [stage, reason])).toEqual([["partners_match", "deal_price_gone"]]);
    expect(other.links).toEqual([]);
  }
});

// 2026-11-18: Partners links often open another option of the same product. That option must pass on its own row.
test.each([
  { case: "same pack within tolerance", name: "코카콜라 제로, 355ml, 24캔", price: 9800, listed: true, result: "accepted" },
  { case: "price above the posted deal", name: "코카콜라 제로, 355ml, 24캔", price: 12000, listed: true, result: "deal_price_gone" },
  { case: "different pack", name: "코카콜라 제로, 355ml, 12캔", price: 6000, listed: true, result: "deal_option_mismatch" },
  { case: "an option the search did not list", name: "코카콜라 제로, 355ml, 24캔", price: 9800, listed: false, result: "deal_option_unverified" },
])("a link that opens another option of the same product: $case", async ({ name, price, listed, result }) => {
  const opened = { ...row("2", name), itemId: "200", price };
  const { ports, drops } = world([row("2", "코카콜라 제로 355ml 24캔"), ...listed ? [opened] : []], id => `${id}?itemId=200`);
  const product = await partnersDealProduct(titleDeal("코카콜라 제로 355ml 24캔"), ports);
  if (result === "accepted") {
    expect(product).toMatchObject({ productId: "2", itemId: "200", name, salePrice: 9800 });
    expect(drops).toEqual([]);
  } else {
    expect(product).toBeNull();
    expect(drops).toEqual([["fallcent", "partners_match", result, { productId: "2", itemId: "200" }]]);
  }
});

// An owner link names no title, so its numeric id is the only query. 2026-11-25 live: such a query can answer Partners'
// default popular list instead; the link then drops rather than linking another product.
test("an owner link is searched by its numeric id and links only its own listed option", async () => {
  const owner = { title: "", shop: "쿠팡", price: null, targetUrl: "", postedAt: null, tags: [], community: "owner", source: "owner" as const };
  const identity = { productId: "6994523654", itemId: "100" };
  const listed = world([{ ...row("6994523654", "해태제과 계란 과자, 45g, 5개"), price: 3780 }], id => `${id}?itemId=100`,
    { keyword: "6994523654" });
  expect(await partnersDealProduct(owner, listed.ports, identity)).toMatchObject({ ...identity, name: "해태제과 계란 과자, 45g, 5개",
    salePrice: 3780, source: "owner", searchQuery: "6994523654" });
  expect(listed.drops).toEqual([]);
  const popular = world([row("123", "인기 상품")], id => `${id}?itemId=100`, { keyword: "6994523654" });
  expect(await partnersDealProduct(owner, popular.ports, identity)).toBeNull();
  expect(popular.drops).toEqual([["owner", "partners_match", "no_search_match", identity]]);
  expect(popular.links).toEqual([]);
});

// 2026-12-10 review round 3: an opened option whose own row states no pack is held to the first match's rule: it must sit
// alone at the posted price, never beside the listed option that states the posted pack.
test("an unsized option the link opens is taken only when it alone sits at the posted price", async () => {
  const title = "코카콜라 제로 355ml 24캔", opened = { ...row("2", "코카콜라 제로"), itemId: "200", price: 10000 };
  const beside = world([row("2", title), opened], id => `${id}?itemId=200`);
  expect(await partnersDealProduct(titleDeal(title), beside.ports)).toBeNull();
  expect(beside.drops).toEqual([["fallcent", "partners_match", "deal_option_ambiguous", { productId: "2", itemId: "200" }]]);
  const alone = world([{ ...row("2", title), price: 9000 }, opened], id => `${id}?itemId=200`);
  expect(await partnersDealProduct(titleDeal(title), alone.ports)).toMatchObject({ productId: "2", itemId: "200",
    name: "코카콜라 제로", salePrice: 10000 });
  expect(alone.drops).toEqual([]);
});

test("a percentage on Coupang's row is no stated quantity; a different stated size or percentage still conflicts", () => {
  expect(dealOptionMatch("국산 참기름 350ml", "국산 100% 참기름")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("국산 참기름 350ml", "국산 100% 참기름 160ml")).toEqual({ compatible: false, complete: false });
  expect(dealOptionMatch("국산 참기름 350ml", "국산 100% 참기름, 350ml")).toEqual({ compatible: true, complete: false });
  // 2026-12-10 review round 4: a row naming only a percentage still names that share, so a different one is another product.
  expect(dealOptionMatch("카카오 70% 다크초콜릿 3개", "카카오 85% 다크초콜릿")).toEqual({ compatible: false, complete: false });
  expect(dealOptionMatch("카카오 70% 다크초콜릿", "카카오 85% 다크초콜릿")).toEqual({ compatible: false, complete: false });
  expect(dealOptionMatch("카카오 70% 다크초콜릿 3개", "카카오 70% 다크초콜릿")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("카카오 다크초콜릿 3개", "카카오 85% 다크초콜릿")).toEqual({ compatible: true, complete: false });
  // Partial Coupang rows omitting pack count or measure match safely (`complete: false`), `캔`/`개` align, and conflicts still drop.
  expect(dealOptionMatch("농심 사리곰탕면 컵라면 큰사발 111g 15개", "농심 사리곰탕면 컵라면 큰사발 111g")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("코카콜라 제로 355ml 24캔", "코카콜라 제로 355ml 24개")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("코카콜라 제로 355ml 24캔", "코카콜라 제로 24캔")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("코카콜라 제로 355ml 24캔", "코카콜라 제로 355ml 12개")).toEqual({ compatible: false, complete: false });
  expect(dealOptionMatch("농심 사리곰탕면 컵라면 큰사발 111g 15개", "농심 사리곰탕면 컵라면 큰사발 111g 6개")).toEqual({ compatible: false, complete: false });
  expect(dealOptionMatch("카카오 70% 다크초콜릿 3개", "카카오 85% 다크초콜릿 3개")).toEqual({ compatible: false, complete: false });
});

test("rankTitleMatches matches SEO-stuffed Coupang rows by compact token coverage at exact price while rejecting mismatches", async () => {
  const cableTitle = "AUKEY 써클릿 블링크 100W 충전 케이블 CB-SCC101";
  const seoRow = { ...row("9357281443", "아우키 써클릿 블링크 100W USB C-C 노트북 충전 초고속 충전케이블 CB-SCC101"), price: 20270 };
  const wrongRow = { ...row("111", "아우키 65W PD 어댑터"), itemId: "999", price: 20270 };
  const hit = world([wrongRow, seoRow], id => `${id}?itemId=100`);
  expect(await partnersDealProduct({ ...titleDeal(cableTitle), source: "jirum", price: 20270 }, hit.ports)).toMatchObject({
    productId: "9357281443", name: seoRow.name, salePrice: 20270,
  });
  const flavorMiss = world([{ ...row("777", "코카콜라 제로 라임 355ml 24캔"), price: 15800 }], id => `${id}?itemId=100`);
  expect(await partnersDealProduct({ ...titleDeal("코카콜라 제로 레몬 355ml 24캔"), source: "jirum", price: 15800 }, flavorMiss.ports)).toBeNull();
  expect(flavorMiss.drops.map(([, , reason]) => reason)).toEqual(["no_search_match"]);
});

test("a title without pack details cannot take a cheaper option the link opens", async () => {
  const { ports, drops } = world([row("2", "코카콜라 제로 음료"), { ...row("2", "코카콜라 제로 음료, 190ml, 6캔"), itemId: "200", price: 3500 }],
    id => `${id}?itemId=200`);
  expect(await partnersDealProduct(titleDeal("코카콜라 제로 음료"), ports)).toBeNull();
  expect(drops).toEqual([["fallcent", "partners_match", "deal_option_ambiguous", { productId: "2", itemId: "200" }]]);
});

test("an owner-listed option stays exact through the generated link; bad keys stop the run", async () => {
  const owner = { title: "", shop: "쿠팡", price: null, targetUrl: "", postedAt: null, tags: [], community: "owner", source: "owner" as const };
  const other = world([row("123", "상품 123")], id => `${id}?itemId=999`);
  expect(await partnersDealProduct(owner, other.ports, { productId: "123", itemId: "100" })).toBeNull();
  expect(other.drops).toEqual([["owner", "partners_match", "link_destination_mismatch", { productId: "123", itemId: "100" }]]);
  const denied = world([], id => id, { fail: new PartnersApiError("partners_auth_failed") });
  await expect(partnersDealProduct(owner, denied.ports, { productId: "123" })).rejects.toEqual(new DealError("partners_auth_failed"));
  expect(denied.drops).toEqual([["owner", "partners_search", "partners_auth_failed", { productId: "123" }]]);
});

// Coupang's search row often names no quantity (134 of 284 cached rows stated one, 2026-12-10); the one option listed at the
// posted price stands for the post, and a stated different quantity never does.
test.each([
  { title: "해태제과 계란 과자, 45g, 5개", name: "해태제과 계란 과자", productId: "6994523654", itemId: "19421895089", price: 3780 },
  { title: "레코비타 3.5퍼센트 멸균우유", name: "믈레코비타 3.5퍼센트 멸균우유", productId: "9536213705", itemId: "22524815698", price: 15660 },
  { title: "버블업 캡슐세제 120개", name: "버블업 딥 클린 초고농축 캡슐세탁세제 120개입",
    productId: "9522535018", itemId: "28388670216", price: 6800 },
])("replay candidate $title qualifies on Coupang's own row and Partners image", async ({ title, name, productId, itemId, price }) => {
  const otherMilk = { productId, name, imageUrl: partnersImage, itemId: "23287350107", price: 31180 };
  const matched = { productId, itemId, price, name, imageUrl: partnersImage };
  const { ports, imageRequests } = world(productId === "9536213705" ? [otherMilk, matched] : [matched], id => `${id}?itemId=${itemId}`,
    { keyword: partnersSearchKeyword(title) });
  const product = await partnersDealProduct({ ...titleDeal(title), source: "algumon", imageUrl: undefined, price }, ports);
  expect(product).toMatchObject({ productId, itemId, name, salePrice: price, imageUrl: resolvedImage, searchQuery: partnersSearchKeyword(title) });
  expect(imageRequests.map(request => [
    request.method, request.redirect, request.headers.get("cookie"), request.headers.get("authorization"),
  ])).toEqual([["GET", "manual", null, null]]);
  expect(dealProductValid({ ...product, imageUrl: partnersImage })).toBe(false);
});

test.each(["https://images.example.com/egg-snack.jpg", partnersImage, "http://image13.coupangcdn.com/egg-snack.jpg"])(
  "Partners image redirect does not accept %s", async imageLocation => {
    const title = "해태제과 계란 과자", productId = "6994523654";
    const { ports, drops, links, imageRequests } = world([
      { ...row(productId, title), price: 3780, imageUrl: partnersImage },
    ], id => `${id}?itemId=100`, { imageLocation });
    expect(await partnersDealProduct({ ...titleDeal(title), source: "algumon", imageUrl: undefined, price: 3780 }, ports)).toBeNull();
    expect(drops.map(([, stage, reason]) => [stage, reason])).toEqual([["invalid_product", "partners_image_unresolved"]]);
    expect(imageRequests).toHaveLength(1);
    expect(links).toEqual([]);
  });

test("Jirum short links are not contacted", async () => {
  const title = "버블업 캡슐세제 120개", name = "버블업 딥 클린 초고농축 캡슐세탁세제 120개입";
  const { ports } = world([{ ...row("9522535018", name), price: 6800 }], id => `${id}?itemId=100`, { keyword: title });
  expect(await partnersDealProduct({ ...titleDeal(title), price: 6800,
    source: "jirum", targetUrl: "https://link.coupang.com/a/jirum" }, ports)).toMatchObject({ productId: "9522535018" });
});

const oreo = { ...row("193435167", "오레오오즈 시리얼"), itemId: "23844263580", price: 8150 };
const biggerOreo = { ...oreo, itemId: "27113937412", price: 11680 };
/** The same options where Coupang's row names state the pack. */
const statedOreo = { ...oreo, name: `${oreo.name}, 250g, 2개` };
const rejectedOptions: readonly { title: string; price: number; rows: readonly PartnersSearchProduct[]; reason: string }[] = [
  { title: `${oreo.name}, 450g, 2개`, price: 10310, rows: [oreo, biggerOreo], reason: "no_search_match" },
  { title: `${oreo.name}, 450g, 2개`, price: 8150, rows: [statedOreo], reason: "deal_option_mismatch" },
  { title: `${oreo.name}, 250g, 3개`, price: 8150, rows: [statedOreo], reason: "deal_option_mismatch" },
  { title: `${oreo.name}, 250g, 2개`, price: 8150, rows: [oreo, { ...biggerOreo, price: 8150 }], reason: "deal_option_ambiguous" },
  { title: oreo.name, price: 9000, rows: [oreo, biggerOreo], reason: "deal_option_ambiguous" },
  { title: oreo.name, price: 8150, rows: [oreo, { ...biggerOreo, price: 8150 }], reason: "deal_option_ambiguous" },
  { title: "해태제과 맛동산 90g 10개", price: 10480, rows: [{ ...row("123", "꿀꽈배기"), price: 10460 }], reason: "no_search_match" },
];
test.each(rejectedOptions)("does not link a wrong or unconfirmed option for $title at $price ($reason)", async ({ title, price, rows, reason }) => {
  const { ports, drops, links } = world(rows, id => `${id}?itemId=23844263580`);
  expect(await partnersDealProduct({ ...titleDeal(title), source: "algumon", price }, ports)).toBeNull();
  expect(drops.map(([, , reason]) => reason)).toEqual([reason]);
  expect(links).toEqual([]);
});

test("a cited item does not borrow a sibling search price or accept a sibling deeplink", async () => {
  const deal = { ...titleDeal(`${oreo.name}, 450g, 2개`), source: "ruliweb" as const, imageUrl: undefined, price: 11680 };
  const identity = { productId: biggerOreo.productId, itemId: biggerOreo.itemId };
  // Only the sibling is in Coupang's search results, so the cited item has no row of its own to price it.
  const miss = world([oreo], id => `${id}?itemId=${oreo.itemId}`);
  expect(await partnersDealProduct(deal, miss.ports, identity)).toBeNull();
  expect(miss.drops.map(([, , reason]) => reason)).toEqual(["no_search_match"]);
  expect(miss.links).toEqual([]);
  const redirect = world([biggerOreo, oreo], id => `${id}?itemId=${oreo.itemId}`);
  expect(await partnersDealProduct(deal, redirect.ports, identity)).toBeNull();
  expect(redirect.drops.map(([, , reason]) => reason)).toEqual(["link_destination_mismatch"]);
});

test("goldbox signs the exact query, caches for 30 min, spends zero search budget, backs off on 429, and stays compatible with legacy state", async () => {
  const dir = await temporary(), statePath = join(dir, "partners.json"), sent: Request[] = [];
  let now = NOW, goldbox429 = false;
  await writeFile(statePath, JSON.stringify({
    version: 1, searchCalls: Array.from({ length: PARTNERS_SEARCH_HOURLY_LIMIT }, (_, i) => NOW - i * 1000),
    searchBackoffUntil: null, deeplinkBackoffUntil: null, searches: {}, deeplinks: {},
  }));
  const goldboxRow = {
    productId: 261192458, productName: "코멧 순백 3겹 라벤더 바닐라 롤화장지", productPrice: 21990,
    productImage: "https://img5a.coupangcdn.com/image/retail/images/101541717288379.jpg",
    productUrl: "https://link.coupang.com/re/AFFSDP?lptag=FAKE&subid=demo001&pageKey=261192458&itemId=7633145557&vendorItemId=74924265429",
    categoryName: "생활용품", isRocket: true, isFreeShipping: false,
  };
  const make = () => createCoupangPartnersApi({ credentials, now: () => now, statePath,
    fetch: async request => {
      sent.push(request);
      if (goldbox429) return new Response(null, { status: 429, headers: { "retry-after": "7200" } });
      return ok([goldboxRow]);
    } });
  // Even with search budget completely exhausted, goldbox succeeds and never touches searchCalls.
  await expect(make().search("물")).rejects.toEqual(new PartnersApiError("partners_search_budget"));
  const items = await make().goldbox!("demo001");
  expect(items).toEqual([{
    productId: "261192458", itemId: "7633145557", vendorItemId: "74924265429",
    name: "코멧 순백 3겹 라벤더 바닐라 롤화장지", price: 21990,
    imageUrl: "https://img5a.coupangcdn.com/image/retail/images/101541717288379.jpg",
    categoryName: "생활용품", isRocket: true, isFreeShipping: false,
  }]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe(`${PARTNERS_API_ORIGIN}${PARTNERS_GOLDBOX_PATH}?subId=demo001`);
  expect(sent[0]!.headers.get("authorization")).toBe(
    partnersAuthorization(credentials, "GET", PARTNERS_GOLDBOX_PATH, "subId=demo001", NOW));
  // Cached within 30 minutes; fresh or past TTL re-requests.
  now += PARTNERS_GOLDBOX_CACHE_MS - 1;
  expect(await make().goldbox!("demo001")).toEqual(items);
  expect(sent).toHaveLength(1);
  now += 2;
  expect(await make().goldbox!("demo001")).toEqual(items);
  expect(sent).toHaveLength(2);
  // 429 durably backs off goldbox without blocking fresh searches once search budget expires.
  goldbox429 = true;
  await expect(make().goldbox!("demo001", { fresh: true })).rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  expect(sent).toHaveLength(3);
  now += PARTNERS_GOLDBOX_BACKOFF_MS;
  await expect(make().goldbox!("demo001")).rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  expect(sent).toHaveLength(3);
  const saved = JSON.parse(await readFile(statePath, "utf8"));
  expect(saved.searchCalls).toHaveLength(PARTNERS_SEARCH_HOURLY_LIMIT);
  expect(saved.goldboxBackoffUntil).toBeGreaterThan(now);
});

test("dealOptionMatch aligns p/입/개입 inner counts and permits omitted inner count when outer packs agree", () => {
  expect(dealOptionMatch("청우식품 초코파이찰떡 10p, 215g, 3개", "청우식품 초코파이찰떡 215g, 3개")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("청우식품 초코파이찰떡 10p, 215g, 3개", "청우식품 초코파이찰떡 10개입, 215g, 3개")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("청우식품 초코파이찰떡 10p, 215g, 3개", "청우식품 초코파이찰떡 12개입, 215g, 3개")).toEqual({ compatible: false, complete: false });
  expect(dealOptionMatch("콜라 24개", "콜라 24입")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("콜라 24개", "콜라 24p")).toEqual({ compatible: true, complete: false });
  expect(dealOptionMatch("핫팩 50개입", "핫팩 1개")).toEqual({ compatible: false, complete: false });
  expect(dealOptionMatch("청우식품 초코파이찰떡 10p, 215g", "청우식품 초코파이찰떡 215g, 1개")).toEqual({ compatible: true, complete: false });
});

test("direct deal with model code falls back immediately to brand + model code search before numeric productId", async () => {
  expect(extractModelCode("청우식품 초코파이찰떡 215g 3개")).toBeNull();
  expect(extractModelCode("모니터 1920x1080 HDR400 DDR5-5600")).toBeNull();
  expect(extractModelCode("LG 27인치 FHD 모니터 27U421A")).toBe("27U421A");
  const searched: string[] = [];
  const productUrl = "https://www.coupang.com/vp/products/9749343740?itemId=29191524512&vendorItemId=92382843075";
  const matched = { productId: "9749343740", itemId: "29191524512", vendorItemId: "92382843075",
    name: "LG전자 27U421A FHD 모니터", price: 119000, imageUrl: "https://thumbnail.coupangcdn.com/9749343740.jpg" };
  const popular = { productId: "1", itemId: "2", name: "코카콜라 오리지널", price: 23430, imageUrl: "https://thumbnail.coupangcdn.com/1.jpg" };
  const drops: unknown[] = [];
  const found = await partnersDealProduct(
    { title: "LG 27인치 FHD 모니터 27U421A", shop: "쿠팡", price: 119000, targetUrl: productUrl,
      postedAt: null, tags: [], community: "퀘이사존", source: "quasarzone" },
    {
      api: {
        search: async keyword => {
          searched.push(keyword);
          return keyword === "LG 27U421A" ? [matched] : [popular];
        },
        deeplink: async () => "https://link.coupang.com/a/9749343740",
      },
      now: () => NOW,
      drop: (...d) => drops.push(d),
      deferIdSearch: () => { throw new Error("must not defer when model fallback succeeds"); },
      fetch: async () => new Response(null, { status: 302, headers: { location: productUrl } }),
    },
    { productId: "9749343740", itemId: "29191524512", vendorItemId: "92382843075" },
  );
  expect(searched).toEqual(["LG 27인치 FHD 모니터 27U421A", "LG 27U421A"]);
  expect(found).toMatchObject({ productId: "9749343740", itemId: "29191524512", searchQuery: "LG 27U421A" });
  expect(drops).toEqual([]);
});

test("partnersSearchKeyword strips unitless price/delivery parens and standalone prices; model code matches SEO electronics rows", async () => {
  expect(partnersSearchKeyword("삼성전자 990 PRO M.2 NVMe 2TB (219,000/무배)")).toBe("삼성전자 990 PRO M.2 NVMe 2TB");
  expect(partnersSearchKeyword("WD BLACK SN850X 2TB 219,000원 무료배송")).toBe("WD BLACK SN850X 2TB");
  expect(partnersSearchKeyword("AMD 라이젠 7800X 3D 정품")).toBe("AMD 라이젠 7800X 3D 정품");
  expect(partnersSearchKeyword("초코파이 12x2박스")).toBe("초코파이 12 2박스");
  expect(partnersSearchKeyword("로지텍 MX 마스터 3S (카드할인 10%)")).toBe("로지텍 MX 마스터 3S");

  const monitor = { ...row("9749343741", "LG전자 27GS75Q 68.5cm QHD IPS 게이밍모니터"), price: 249_000 };
  const hit = world([monitor], id => `${id}?itemId=100`);
  expect(await partnersDealProduct(
    { ...titleDeal("LG 울트라기어 27인치 모니터 27GS75Q"), source: "ruliweb", price: 249_000 },
    hit.ports,
  )).toMatchObject({ productId: "9749343741", salePrice: 249_000 });

  // Accessories, spec codes (HEPA13/ATX3/OLED4K), different families/brands, non-electronics flavors, and color mismatches never match.
  expect(extractModelCode("삼성 HEPA13 공기청정기")).toBeNull();
  expect(extractModelCode("파워서플라이 ATX3.1 OLED4K QLED8K NVME4")).toBeNull();
  for (const [postTitle, rowName, price] of [
    ["LG 울트라기어 27인치 모니터 27GS75Q", "27GS75Q 전용 시력보호 필름", 249_000],
    ["로지텍 G502 무선 마우스", "로지텍 G502 전용 충전 독", 79_000],
    ["애플 아이패드 A2696 64GB", "아이패드 A2696 전용 무선 키보드 케이스", 450_000],
    ["삼성 HEPA13 공기청정기", "샤오미 HEPA13 진공청소기", 199_000],
    ["비비고 왕교자 CJ-2026 김치맛 1kg", "비비고 왕교자 CJ-2026 고기맛 1kg", 15_900],
    ["삼성 갤럭시 버즈3 프로 화이트 SM-R630", "삼성 갤럭시 버즈3 프로 실버 SM-R630", 189_000],
    ["삼성 갤럭시 버즈3 프로 2세대 SM-R630", "삼성 갤럭시 버즈3 프로 1세대 SM-R630", 189_000],
    ["로지텍 G502 무선 마우스", "로지텍 G502 유선 마우스", 79_000],
    ["샤오미 스마트 체중계 S400", "샤오미 스마트 전등 S400", 29_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 리퍼 QHD IPS 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 공식리퍼 QHD 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 공식리퍼품 QHD 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 중고품 QHD 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 매장전시품 QHD 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 전시상품 QHD 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 반품상품 QHD 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q B급 QHD 모니터", 249_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q", "LG전자 27GS75Q 벽걸이 QHD 모니터", 249_000],
    ["삼성전자 990 PRO NVMe SSD MZ-V9P2T0", "삼성전자 990 PRO NVMe SSD MZ-V9P2T0 벌크", 219_000],
    ["삼성전자 990 PRO NVMe SSD MZ-V9P2T0", "삼성전자 990 PRO NVMe SSD MZ-V9P2T0 미국직구", 219_000],
    ["삼성전자 990 PRO NVMe SSD MZ-V9P2T0", "삼성전자 990 PRO NVMe SSD MZ-V9P2T0 병행수입품", 219_000],
    ["위닉스 제로S 공기청정기 AZSE430", "위닉스 제로S 공기청정기 AZSE430 리필팩", 149_000],
  ] as const) {
    const miss = world([{ ...row("9749343742", rowName), price }], id => `${id}?itemId=100`);
    expect(await partnersDealProduct(
      { ...titleDeal(postTitle), source: "ruliweb", price },
      miss.ports,
    )).toBeNull();
    expect(miss.drops.map(([, , reason]) => reason)).toEqual(["no_search_match"]);
  }

  // Ordinary substrings (충전시, 무료반품, RGB급, 프리필터, 클리퍼) and normalized aliases (미국직구/해외직구, 반품리퍼/리퍼) do not false-positive.
  for (const [postTitle, rowName, price] of [
    ["LG 울트라기어 27인치 모니터 27GS75Q 무료반품", "LG전자 27GS75Q 68.5cm QHD IPS 게이밍모니터", 249_000],
    ["로지텍 G502 무선 마우스 충전시 LED", "로지텍 G502 LIGHTSPEED 무선 마우스 RGB급 조명", 79_000],
    ["삼성전자 990 PRO NVMe SSD MZ-V9P2T0 미국직구", "삼성전자 990 PRO NVMe SSD MZ-V9P2T0 해외직구", 219_000],
    ["LG 울트라기어 27인치 모니터 27GS75Q 반품리퍼", "LG전자 27GS75Q 리퍼 QHD IPS 모니터", 249_000],
    ["위닉스 제로S 공기청정기 AZSE430", "위닉스 제로S 공기청정기 AZSE430 프리필터 포함", 149_000],
    ["필립스 헤어 클리퍼 HC3520", "필립스 전동 헤어 클리퍼 HC3520 본품", 39_000],
  ] as const) {
    const ok = world([{ ...row("9749343743", rowName), price }], id => `${id}?itemId=100`);
    expect(await partnersDealProduct(
      { ...titleDeal(postTitle), source: "ruliweb", price },
      ok.ports,
    )).toMatchObject({ productId: "9749343743", salePrice: price });
  }
});
