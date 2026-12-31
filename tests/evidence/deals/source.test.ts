import { expect, test } from "bun:test";
import { algumonDealSource, parseAlgumon, resolveDealUrl } from "../../../src/content/deal-algumon";
import { COMMUNITY_DEAL_SOURCES, coupangIdentity, DEAL_PREFERRED_PRICE, DEFAULT_DEAL_BOARDS, historicalLowLabel,
  selectDealProducts, dealMaxPrice, dealMinPrice, DEFAULT_DEAL_MAX_PRICE, DEFAULT_DEAL_MIN_PRICE, dealProductValid,
  readDealBatch, saveDealBatch, DealError, dealCategoryAllowed, dealElectronicsBrand, dealProductConflictKeys,
  dealProductFamily, isElectronicsDealProduct, isElectronicsDealTitle, isPreferredElectronicsPrice,
  nonEssentialDealProduct } from "../../../src/content/deal-source";
import { DEAL_CLOSING_QUESTIONS, DEAL_SINGLE_POINTERS, dealCopy, dealFacts } from "../../../src/content/deal-card";
import { DEAL_DISCLOSURE } from "../../../src/content/deal-source";
import { product, products, batch, legacyProduct, temporary, NOW, ACCOUNT } from "./fixture";

const deal = (id = "123", extra: Parameters<typeof product>[1] = {}) => product(id, { salePrice: 16_000, ...extra });
const deals = () => ["123", "456", "789"].map(id => deal(id));

test("real sanitized Algumon HTML parses offline without treating the keyword filter as shop evidence", async () => {
  const html = await Bun.file(new URL("./fixtures/algumon-sanitized.html", import.meta.url)).text();
  expect(await parseAlgumon(html)).toEqual([{ title: "코카콜라 제로제로, 350ml, 24개", shop: "아카라이브", price: 15580,
    targetUrl: "https://www.algumon.com/n/d/1072183", postedAt: null, tags: [], community: "아카라이브", source: "algumon" }]);
});
test("embedded Algumon state supplies live Coupang hot deals, hottest first, once per title", async () => {
  const deal = (id: number, title: string, likes: number, fields: Record<string, string> = {}) => {
    const value = { storeName: '"쿠팡"', ended: "false", removed: "false", isAd: "false", ...fields };
    return `{id:${id},siteName:"뽐뿌",siteType:"PPOMPPU",storeName:${value.storeName},rankNum:null,title:"${title}",price:"12,340원",` +
      `outboundUrl:"/n/d/${id}?v=a&t=b",originalLikes:${likes},originalComments:1,createdAt:"2026-11-21T09:44:27.338396",` +
      `ended:${value.ended},removed:${value.removed},isAd:${value.isAd}}`;
  };
  const html = `<html><script>window.__NUXT__={contents:[${[
    deal(1, "차가운 상품", 1), deal(2, "뜨거운 상품 [역대가]", 9), deal(3, "끝난 상품", 50, { ended: "true" }),
    deal(4, "다른 몰", 50, { storeName: '"11번가"' }), deal(5, "광고", 50, { isAd: "true" }), deal(6, "뜨거운  상품 [역대가]", 2),
  ].join(",")}]}</script></html>`;
  expect(await parseAlgumon(html)).toEqual([
    { title: "뜨거운 상품 [역대가]", shop: "쿠팡", price: 12340, targetUrl: "https://www.algumon.com/n/d/2?v=a&t=b",
      postedAt: "2026-11-21T09:44:27.338396+09:00", tags: ["역대가"], community: "뽐뿌", source: "algumon" },
    { title: "차가운 상품", shop: "쿠팡", price: 12340, targetUrl: "https://www.algumon.com/n/d/1?v=a&t=b",
      postedAt: "2026-11-21T09:44:27.338396+09:00", tags: [], community: "뽐뿌", source: "algumon" },
  ]);
});
test("missing listing layout is a typed failure", async () => {
  await expect(parseAlgumon("<html>login</html>")).rejects.toMatchObject({ reason: "algumon_layout_changed" });
});
test("exact historical-low label parsing preserves the observed display", () => {
  for (const label of ["역대가", "역대 최저가", "역대최저가", "역대 가격"]) expect(historicalLowLabel(label)).toBe(label);
  expect(historicalLowLabel("인기 상품")).toBeUndefined();
  expect(historicalLowLabel("역대가 아님")).toBeUndefined();
  expect(historicalLowLabel("역대 최저가 도전")).toBeUndefined();
  expect(historicalLowLabel("역대　최저가")).toBe("역대　최저가");
});
test("only the exact Coupang product destination can resolve", async () => {
  let reads = 0;
  const fetcher = async () => { reads++; return new Response(null, { status: 302, headers: { location: product().productUrl } }); };
  expect(await resolveDealUrl("https://link.coupang.com/a/123", fetcher)).toBe(product().productUrl);
  expect(reads).toBe(1);
  expect(await resolveDealUrl("https://coupang.com.evil.test/vp/products/1", fetcher)).toBeNull();
  expect(await resolveDealUrl("https://127.0.0.1/", fetcher)).toBeNull();
});
test("Coupang identity preserves numeric strings and rejects malformed or duplicate variant parameters", () => {
  const base = "https://m.coupang.com/vm/products/9007199254740993";
  expect(coupangIdentity(`${base}?itemId=9007199254740995&vendorItemId=71&tracking=ignore`))
    .toEqual({ productId: "9007199254740993", itemId: "9007199254740995", vendorItemId: "71" });
  for (const query of ["?itemId=1&itemId=2", "?vendorItemId=oops", "?itemId="])
    expect(coupangIdentity(base + query)).toBeNull();
});
test("the Algumon listing accepts direct allowlisted Coupang short links as identity evidence", async () => {
  const url = "https://link.coupang.com/a/test";
  const html = `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="${url}"><span class="deal-title-text">상품</span></a></h3></div>`;
  expect((await parseAlgumon(html))[0]?.targetUrl).toBe(url);
  expect(await parseAlgumon(html.replace("link.coupang.com", "link.coupang.com.evil.test"))).toEqual([]);
});
test("community and private redirect destinations are not followed", async () => {
  const seen: string[] = [];
  const fetcher = async (request: Request) => {
    seen.push(request.url);
    return new Response(null, { status: 302, headers: { location: "https://community.invalid/product" } });
  };
  expect(await resolveDealUrl("https://link.coupang.com/a/123", fetcher)).toBeNull();
  expect(seen).toHaveLength(1);
});
test("Algumon attributes decode ampersand and numeric entities exactly once", async () => {
  const html = `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="/n/d/123?v=a&amp;t=b&#38;enc=c&#x26;literal=&amp;amp;"><span class="deal-title-text">상품</span></a></h3></div>`;
  expect((await parseAlgumon(html))[0]!.targetUrl).toBe("https://www.algumon.com/n/d/123?v=a&t=b&enc=c&literal=&amp;");
});
test("Algumon interstitials and community destinations are never fetched by discovery resolution", async () => {
  const interstitial = await Bun.file(new URL("./fixtures/algumon-interstitial.html", import.meta.url)).text();
  expect(interstitial).toContain("const destination");
  const requests: string[] = [], searched: string[] = [];
  const source = algumonDealSource(async request => {
    requests.push(request.url);
    if (new URL(request.url).hostname !== "www.algumon.com" || new URL(request.url).pathname !== "/n/deal")
      throw new Error("interstitial/community requests are forbidden");
    return new Response(await Bun.file(new URL("./fixtures/algumon-sanitized.html", import.meta.url)).text());
  }, async deal => { searched.push(deal.title); return null; });
  expect(await source.candidates()).toEqual([]);
  expect(requests).toHaveLength(2);
  expect(searched).toEqual(["코카콜라 제로제로, 350ml, 24개"]);
  expect(await resolveDealUrl("https://www.algumon.com/n/d/1072183", async () => {
    throw new Error("must not fetch the interstitial");
  })).toBeNull();
});
test("redirect loops have a hard request bound", async () => {
  let calls = 0;
  expect(await resolveDealUrl("https://link.coupang.com/a/loop", async () => {
    calls++; return new Response(null, { status: 302, headers: { location: "https://link.coupang.com/a/loop" } });
  })).toBeNull();
  expect(calls).toBe(4);
});
test("selection keeps discovery order within a source, puts the configured source first and drops duplicates", () => {
  const a = deal("1", { coupangBadge: undefined, aggregatorLabel: "역대가" });
  const b = deal("2"), c = deal("3", { source: "owner", coupangBadge: undefined });
  expect(selectDealProducts([c, a, b, b], [], NOW, undefined, { sourceOrder: ["algumon", "owner"] }).map(item => item.productId)).toEqual(["1", "2", "3"]);
});
test("equal ranks keep the hottest-first discovery order, and no reference history judges a product", () => {
  const drops: unknown[] = [];
  const selected = selectDealProducts(["1", "2", "3", "4"].map(id => deal(id)), [], NOW,
    (_source, stage, reason, identity) => drops.push([stage, reason, identity?.productId]));
  expect(selected.map(item => item.productId)).toEqual(["1", "2", "3"]);
  expect(drops).toEqual([["selection", "outside_top_three", "4"]]);
  // A stored product priced above its old Lowchart average, or under an inflated one, no longer drops for it.
  const above = legacyProduct("5", { salePrice: 16_000, originalPrice: 20_000, discountRate: 20,
    priceHistory: { ...legacyProduct().priceHistory!, lowest: 9000, average: 9000, highest: 9000 } });
  const inflated = legacyProduct("6", { salePrice: 16_000, originalPrice: 20_000, discountRate: 20,
    priceHistory: { ...legacyProduct().priceHistory!, average: 25000, highest: 30000 } });
  expect(selectDealProducts([above, inflated], [], NOW).map(item => item.productId)).toEqual(["5", "6"]);
});
test("sale prices inside the preferred band rank first, and the rest keep discovery order", () => {
  const priced = (id: string, salePrice: number) => product(id, { salePrice });
  const drops: unknown[] = [];
  const selected = selectDealProducts([priced("1", 11000), priced("2", 12000), priced("3", 16000), priced("4", 80000)], [], NOW,
    (_source, stage, reason, identity) => drops.push([stage, reason, identity?.productId]), { minPrice: 5_000 });
  expect(selected.map(item => item.productId)).toEqual(["3", "4", "1"]);
  expect(drops).toEqual([["selection", "outside_top_three", "2"]]);
  // Both band edges are inside: 15,000원 and the 100,000원 cap rank ahead of 14,999원.
  expect(DEAL_PREFERRED_PRICE).toEqual({ min: 15_000, max: 100_000 });
  expect(selectDealProducts([priced("5", 14999), priced("6", 15000), priced("7", 100000)], [], NOW, undefined, { minPrice: 5_000 })
    .map(item => item.productId)).toEqual(["6", "7", "5"]);
  expect(selectDealProducts([priced("8", 12000), priced("9", 11000)], [], NOW, undefined, { minPrice: 5_000 })
    .map(item => item.productId)).toEqual(["8", "9"]);
});
test("deals below the price floor drop for community sources while owner links remain exempt", () => {
  const drops: unknown[] = [];
  const cheap = product("1", { salePrice: 14_999 });
  expect(() => selectDealProducts([cheap], [], NOW, (_s, stage, reason, id) => drops.push([stage, reason, id?.productId])))
    .toThrow(DealError);
  expect(drops).toEqual([["selection", "price_below_floor", "1"]]);
  const capDrops: unknown[] = [];
  expect(() => selectDealProducts([cheap], [], NOW, (_s, stage, reason, id) => capDrops.push([stage, reason, id?.productId]), { maxPrice: 14_000 }))
    .toThrow(DealError);
  expect(capDrops).toEqual([["selection", "price_above_cap", "1"]]);
  expect(selectDealProducts([{ ...cheap, source: "owner" }], [], NOW).map(item => item.productId)).toEqual(["1"]);
  expect(selectDealProducts([product("15", { salePrice: 15_000 })], [], NOW).map(item => item.productId)).toEqual(["15"]);
  expect(DEFAULT_DEAL_MIN_PRICE).toBe(15_000);
  expect(DEFAULT_DEAL_MAX_PRICE).toBe(100_000);
  expect(DEFAULT_DEAL_BOARDS).toEqual(["ruliweb", "arca"]);
  expect(COMMUNITY_DEAL_SOURCES).toContain("jirum");
  expect(COMMUNITY_DEAL_SOURCES).toContain("algumon");
  expect(COMMUNITY_DEAL_SOURCES).toContain("quasarzone");
  expect(dealMinPrice(undefined)).toBe(DEFAULT_DEAL_MIN_PRICE);
  expect(dealMinPrice("5000")).toBe(5_000);
  expect(dealMinPrice("0")).toBe(0);
  expect(dealMinPrice("-1")).toBe(DEFAULT_DEAL_MIN_PRICE);
  expect(dealMinPrice("abc")).toBe(DEFAULT_DEAL_MIN_PRICE);
});
test("Coupang's own Goldbox category admits essentials and electronics, and electronics come from Coupang or the name", () => {
  for (const name of [undefined, "식품", "로켓프레시", "생활용품", "주방용품", "가전디지털", "뷰티", "홈인테리어", "가구/홈인테리어"])
    expect(dealCategoryAllowed(name)).toBe(true);
  for (const name of ["국내투어", "반려/애완용품", "패션잡화", "패션의류", "출산/유아동", "완구/취미", "constructor"])
    expect(dealCategoryAllowed(name)).toBe(false);
  expect(isElectronicsDealProduct(product("1", { categoryName: "가전디지털" }))).toBe(true);
  expect(isElectronicsDealProduct(product("2", { name: "소니 무선 헤드폰" }))).toBe(true);
  expect(isElectronicsDealProduct(legacyProduct("3", { priceHistory: { ...legacyProduct().priceHistory!, category: ["주방용품", "주방가전"] } })))
    .toBe(true);
  for (const name of ["애플망고 2kg", "리스테린 마우스워시 1L", "브라운슈가 시럽"])
    expect(isElectronicsDealProduct(product("4", { name, categoryName: "식품" }))).toBe(false);
});
// 2026-12-10 review: without Lowchart's category the name alone sets a community deal's cap, rank and 전자기기 핫딜 cover.
test("the name decides electronics only without Coupang's own category, never across Hangul or for goods named after an appliance", () => {
  for (const name of ["LG전자 그램 노트북 16인치", "LG 울트라기어 모니터", "LG그램 15", "삼성TV 55인치", "게이밍PC 본체",
    "샌디스크 마이크로SD 256GB", "의류건조기 10kg", "삼성 건조기 용량 20kg", "김치냉장고 300L", "인덕션 전기레인지 3구",
    "브라운 면도기 시리즈9", "MSI RTX4060 벤투스",
    // Hardware and spec tokens still count when Hangul follows; a bundled gift after "+" does not unmake the appliance.
    "PS5프로 디지털 에디션", "SSD외장하드 1TB", "DDR5램 16GB", "USB-C허브 7in1", "OLED티비 65인치", "ASUS젠북 14",
    "XBOX패드 무선 컨트롤러", "삼성 인덕션 3구 + 냄비세트 증정", "에어프라이어 5.5L 바스켓형", "WD 블루 SN580 1TB",
    // A predicate further along still describes the appliance (round 3).
    "쿠쿠 인덕션 3구 설치 가능", "LG 디오스 냉장고 4도어 김치 전용칸", "인덕션 전기레인지 2구 사용 편리"])
    expect(isElectronicsDealTitle(name)).toBe(true);
  for (const name of ["LG생활건강 페리오 치약 3개", "TV홈쇼핑 히트 LA갈비", "PC방 의자", "마이크로화이바 행주 10매", "마이크로 모달 드로즈 3종",
    "건조기 시트 80매", "건조기용 양모볼", "에어프라이어 종이호일 100매", "인덕션 프라이팬 28cm", "냉장고 정리함 6개",
    "세탁기 클리너 450g", "전자레인지 용기 5종", "보스턴백 대형", "필립스 아벤트 젖병 260ml", "질레트 퓨전 면도기 날 8입",
    // 2026-12-10 review round 2: goods for an appliance further along the same name, clothing and other homonyms.
    "인덕션 후라이팬 28cm", "인덕션 스텐 냄비 3종", "IH 후라이팬 28cm 인덕션", "스텐 냄비 인덕션 가능", "냉장고 바지 여름",
    "남성 냉장고 팬츠", "에어프라이어 바스켓 교체용", "WD-40 방청윤활제 450ml", "휴고보스 보틀드 EDT 100ml"])
    expect(isElectronicsDealTitle(name)).toBe(false);
  // A cosmetic of LG생활건강 is no longer exempt from the non-essential filter as an "LG" product.
  expect(nonEssentialDealProduct({ name: "LG생활건강 수분크림" })).toBe(true);
  // Coupang's own category decides alone; 주방용품 also holds kitchen appliances, so that one falls back to the name.
  expect(isElectronicsDealProduct(product("5", { name: "필립스 소닉케어 전동칫솔", categoryName: "뷰티" }))).toBe(false);
  expect(isElectronicsDealProduct(product("6", { name: "필립스 에어프라이어 6.2L", categoryName: "주방용품" }))).toBe(true);
  expect(isElectronicsDealProduct(product("7", { name: "스텐 냄비 3종", categoryName: "주방용품" }))).toBe(false);
  expect(isElectronicsDealProduct(legacyProduct("8", { name: "소니 무선 헤드폰" }))).toBe(false);
});
test("selection judges eligibility again on Coupang's own row, its Goldbox category and its name, except for owner links", () => {
  const drops: string[] = [];
  const selected = selectDealProducts([
    deal("1", { name: "해피바스 바디워시 900g" }),
    deal("2", { name: "LG생활건강 수분크림 50ml" }),
    deal("3", { name: "제주 감귤 체험 입장권", source: "goldbox", community: undefined, categoryName: "국내투어" }),
    deal("4", { name: "딥티크 향수 50ml", source: "owner", community: undefined }),
  ], [], NOW, (source, stage, reason) => drops.push(`${source}/${stage}/${reason}`));
  expect(selected.map(item => item.productId)).toEqual(["1", "4"]);
  expect(drops).toEqual(["algumon/selection/non_essential_title", "goldbox/selection/non_essential_category"]);
});
test("products above the sale-price cap are dropped before selection; the cap is configurable", () => {
  const drops: unknown[] = [];
  const four = [deal("1", { salePrice: 20_000 }), deal("2", { salePrice: 20_000 }), deal("3", { salePrice: 20_000 }), deal("4", { salePrice: 20_000 })];
  expect(() => selectDealProducts(four, [], NOW, (_source, stage, reason, identity) => drops.push([stage, reason, identity?.productId]),
    { maxPrice: 19_999 })).toThrow(DealError);
  expect(drops).toEqual(["1", "2", "3", "4"].map(id => ["selection", "price_above_cap", id]));
  expect(selectDealProducts(four, [], NOW)).toHaveLength(3);
  expect(dealMaxPrice(undefined)).toBe(DEFAULT_DEAL_MAX_PRICE);
  expect(dealMaxPrice("30000")).toBe(30000);
  expect(dealMaxPrice("-1")).toBe(DEFAULT_DEAL_MAX_PRICE);
  expect(dealMaxPrice("abc")).toBe(DEFAULT_DEAL_MAX_PRICE);
});
test("a product without a Lowchart reference qualifies, and no qualifying deal is an empty batch", () => {
  expect(selectDealProducts([deal("1"), deal("2"), deal("3", { salePrice: 80_000, categoryName: "홈인테리어" })], [], NOW)
    .map(item => item.productId)).toEqual(["1", "2", "3"]);
  expect(() => selectDealProducts([deal("3", { salePrice: 100_001 })], [], NOW)).toThrow("not_enough_historical_low");
});
test("selection reports validation and selection drops individually", () => {
  const drops: unknown[] = [];
  expect(() => selectDealProducts([
    deal("1", { salePrice: 0 }), deal("2", { discountRate: 99 }),
    deal("3", { observedAt: new Date(NOW + 1).toISOString() }),
  ], [], NOW, (source, stage, reason) => drops.push({ source, stage, reason }))).toThrow("not_enough_historical_low");
  expect(drops).toEqual([
    { source: "algumon", stage: "invalid_product", reason: "invalid_product" },
    { source: "algumon", stage: "invalid_product", reason: "invalid_product" },
    { source: "algumon", stage: "selection", reason: "future_observation" },
  ]);
});
test("seven-day exclusion includes rejected/pending history and the boundary", () => {
  const data = batch(ACCOUNT.id, { products: deals() });
  expect(() => selectDealProducts(deals(), [{ createdAt: new Date(NOW - 7 * 86400000).toISOString(),
    dealCandidate: { ...data, products: data.products } }], NOW)).toThrow("not_enough_historical_low");
  expect(selectDealProducts(deals(), [{ createdAt: new Date(NOW - 7 * 86400000 - 1).toISOString(),
    dealCandidate: { ...data, products: data.products } }], NOW)).toHaveLength(3);
});
test("price math, CDN, timestamps and exact product identity fail closed", () => {
  expect(dealProductValid(product())).toBe(true);
  expect(dealProductValid(product("123", { salePrice: 1 }))).toBe(true);
  expect(dealProductValid(legacyProduct())).toBe(true);
  for (const extra of [{ discountRate: 99 }, { originalPrice: 20000 }, { salePrice: 0 }, { imageUrl: "https://127.0.0.1/a.png" },
    { productUrl: "https://www.coupang.com/vp/products/999" }, { coupangBadge: "인기" }, { community: "뽐뿌<b>" }, { community: "" },
    { categoryName: " 식품" }, { searchQuery: "" }] satisfies Partial<Parameters<typeof product>[1]>[])
    expect(dealProductValid(product("123", extra))).toBe(false);
  for (const extra of [{ isRocket: "true" }, { isFreeShipping: 1 }])
    expect(dealProductValid({ ...product("123"), ...extra })).toBe(false);
  // A stored Lowchart saving must still be internally consistent.
  expect(dealProductValid(legacyProduct("123", { discountRate: 99 }))).toBe(false);
  expect(dealProductValid(legacyProduct("123", { originalPrice: 9000 }))).toBe(false);
  expect(() => selectDealProducts(deals().map(item => ({ ...item, observedAt: new Date(NOW + 1).toISOString() })), [], NOW))
    .toThrow("not_enough_historical_low");
});
test("batch persistence is real, account-bound and retains consumed evidence", async () => {
  const root = await temporary(), data = batch();
  expect(await readDealBatch(root, ACCOUNT.id)).toBeNull();
  await saveDealBatch(root, data);
  expect(await readDealBatch(root, ACCOUNT.id)).toEqual(data);
  const consumed = { ...data, status: "consumed" as const, draftId: "review-eunji-2026-11-15-abcdef123456" };
  await saveDealBatch(root, consumed);
  expect(await readDealBatch(root, ACCOUNT.id)).toEqual(consumed);
});
test("copy discloses with the 광고 label in the caption and the full sentence on the closing slide, without any reference saving", () => {
  const copy = dealCopy(products(), batch().batchId);
  expect(copy.caption.startsWith("광고 · ")).toBe(true);
  expect(copy.caption).not.toContain(DEAL_DISCLOSURE);
  expect(copy.slides.at(-1)!.body).toBe(DEAL_DISCLOSURE);
  expect(copy.slides[0]!.title).toBe("쿠팡 핫딜 3개\n같이 떴어");
  expect(copy.slides[0]!.highlight).toBe("핫딜");
  // Owner 2026-12-10 ("뽐뿌핫딜 ㄴㄴ"): Coupang's own delivery badges sit beside the price; no community is ever named.
  expect(copy.slides[1]!.body).toBe("로켓배송 · 무료배송");
  expect(copy.slides[1]!.highlight).toBe("로켓배송 · 무료배송");
  expect(`${copy.caption}${JSON.stringify(copy.slides)}`).not.toMatch(/평균|절약|로우차트|역대|뽐뿌|루리웹|커뮤니티/u);
  const ruliweb = dealCopy([product("1", { source: "ruliweb", community: undefined, isFreeShipping: false })], batch().batchId);
  expect(ruliweb.slides[1]!.body).toBe("로켓배송");
  expect(ruliweb.caption.split("\n")[0]).toBe("광고 · 상품 1 10000원 (로켓배송) 떴어.");
  const owner = dealCopy(products().map(item => ({ ...item, community: undefined, source: "owner" as const,
    isRocket: undefined, isFreeShipping: undefined })), batch().batchId);
  expect(owner.slides[1]!.body).toBe("쿠팡 판매가");
  expect(owner.caption.split("\n")[0]).toBe("광고 · 상품 123 10000원 외 2개 떴어.");
  expect(owner.caption.split("\n")[4]).toBe("10000원");
});
test("product slides state the unit price of the exact option and the day of the price under the delivery tag", () => {
  const item = product("1", { name: "코카콜라 제로, 350ml, 24개" });
  expect(dealFacts(item)).toEqual([{ label: "단가", value: "350ml당 약 417원" }, { label: "가격 기준", value: "11월 15일" }]);
  expect(dealFacts(product("2", { isRocket: false, isFreeShipping: undefined, name: "수건" })))
    .toEqual([{ label: "가격 기준", value: "11월 15일" }]);
  // A per-100g price needs Coupang's food category; a stored Lowchart option name still supplies quantities.
  expect(dealFacts(product("3", { name: "닭안심, 800g, 1개", isRocket: undefined, isFreeShipping: undefined })))
    .toEqual([{ label: "가격 기준", value: "11월 15일" }]);
  expect(dealFacts(product("4", { name: "닭안심, 800g, 1개", categoryName: "식품", isRocket: undefined, isFreeShipping: undefined })))
    .toEqual([{ label: "단가", value: "100g당 1250원" }, { label: "가격 기준", value: "11월 15일" }]);
  expect(dealFacts(legacyProduct("5", { optionName: "탄산수, 500ml, 6병" })))
    .toEqual([{ label: "단가", value: "병당 약 1667원" }, { label: "가격 기준", value: "11월 15일" }]);
});
test("a stored Lowchart-referenced product still renders, stating only what Coupang showed", () => {
  const copy = dealCopy([legacyProduct("1")], batch().batchId);
  expect(copy.slides[0]!.title).toBe("쿠팡 핫딜\n10,000원에 떴어");
  expect(copy.slides[1]!.body).toBe("쿠팡 판매가");
  expect(`${copy.caption}${JSON.stringify(copy.slides)}`).not.toMatch(/평균|절약|-23%/u);
});
test("caption opens with 광고 and the hook on one line, then product lines matching the slides", () => {
  const items = [product("1", { name: "코카콜라 제로, 350ml, 24개" }), product("2", { name: "핸드크림" + "가".repeat(40) }),
    product("3", { name: "수건" })];
  const copy = dealCopy(items, batch().batchId), lines = copy.caption.split("\n");
  expect(copy.caption.length).toBeLessThanOrEqual(500);
  expect(copy.caption).not.toContain("최저가");
  expect(lines).toHaveLength(14);
  expect(copy.caption).not.toContain("link.coupang.com");
  expect(lines[1]).toBe("고정댓글 1번 링크에서 지금 가격을 확인해 봐.");
  expect(DEAL_CLOSING_QUESTIONS[3]).toContain(lines.at(-2)!);
  expect([lines[2], lines[5], lines[8], lines[11]]).toEqual(["", "", "", ""]);
  expect(lines.at(-1)).toBe("다른 상품 링크도 고정댓글에 같은 번호로 모아뒀어.");
  expect(copy.caption).not.toContain(",");
  // The first line is the 광고 label, then the lead offer with Coupang's price, unit price, and bundle count.
  expect(lines[0]).toBe("광고 · 코카콜라 제로 350ml × 24개 10000원 (350ml당 약 417원) 외 2개 떴어.");
  expect(lines[3]).toBe("1. 코카콜라 제로 350ml × 24개");
  expect(lines[4]).toBe("10000원 · 로켓배송 · 무료배송 · 350ml당 약 417원");
  for (const [index, at] of [3, 6, 9].entries()) {
    const slide = copy.slides[index + 1]!, name = lines[at]!, line = lines[at + 1]!;
    expect(line.length).toBeLessThanOrEqual(60);
    expect(name.startsWith(`${index + 1}. ${slide.title.slice(0, 10)}`)).toBe(true);
    expect(line).toContain(slide.highlight);
  }
});
test("one or two qualifying deals make a shorter card whose wording counts them", () => {
  const two = dealCopy(products().slice(0, 2), batch().batchId), one = dealCopy(products().slice(0, 1), batch().batchId);
  expect(two.slides.map(slide => slide.role)).toEqual(["cover", "tip", "tip", "closing"]);
  expect(one.slides.map(slide => slide.role)).toEqual(["cover", "tip", "closing"]);
  expect(two.slides[0]!.title).toBe("쿠팡 핫딜 2개\n같이 떴어");
  expect(two.caption).toContain("고정댓글 1번 링크에서 지금 가격을 확인해 봐.");
  expect(DEAL_CLOSING_QUESTIONS[2]).toContain(two.caption.split("\n").at(-2)!);
  expect(one.slides[0]).toMatchObject({ title: "10,000원", subtitle: "상품 123" });
  expect(one.slides[0]!.highlight).toBe("10,000원");
  expect(DEAL_SINGLE_POINTERS).toContain(one.caption.split("\n")[1]!);
  expect(DEAL_CLOSING_QUESTIONS[1]).toContain(one.caption.split("\n").at(-1)!);
  // The batch ID decides the question, so a stored candidate renders the same caption again and other batches differ.
  const questions = new Set(Array.from({ length: 6 }, (_, n) => dealCopy(products().slice(0, 1), `deal-2026-11-2${n}-1`).caption.split("\n").at(-1)));
  expect(questions.size).toBe(DEAL_CLOSING_QUESTIONS[1].length);
  expect(dealCopy(products().slice(0, 1), batch().batchId).caption).toBe(one.caption);
  expect(() => dealCopy([], batch().batchId)).toThrow("invalid_deal_products");
  expect(() => dealCopy([...products(), product("999")], batch().batchId)).toThrow("invalid_deal_products");
});

test("electronics cap, bulk detection, high-impact ranking, topic tag, and slot request IDs work end-to-end", async () => {
  const { DEAL_CARD_PRODUCTS, DEAL_TOPIC_TAG, DEFAULT_ELECTRONICS_MAX_PRICE, dealAutomaticRequest, dealAutomaticSlot,
    dealElectronicsMaxPrice, dealTopicTag, isBulkDealTitle } = await import("../../../src/content/deal-source");
  const { dealSlideHtml } = await import("../../../src/content/deal-card");
  expect(DEAL_TOPIC_TAG).toBe("핫딜");
  expect(DEAL_CARD_PRODUCTS).toBe(1);
  expect(dealTopicTag([])).toBe("핫딜");
  expect(dealTopicTag([product("1", { name: "로지텍 마우스" })])).toBe("전자기기");
  expect(dealTopicTag([product("2", { name: "코멧 화장지 30롤", categoryName: "생활용품" })])).toBe("자취템");
  expect(dealTopicTag([product("3", { name: "쿠크다스 케이크 과자" })])).toBe("핫딜");
  expect(DEFAULT_ELECTRONICS_MAX_PRICE).toBe(2_000_000);
  expect(dealElectronicsMaxPrice(undefined)).toBe(2_000_000);
  expect(dealElectronicsMaxPrice("1500000")).toBe(1_500_000);
  expect(isBulkDealTitle("물티슈 100개")).toBe(true);
  expect(isBulkDealTitle("칫솔 100매 대용량")).toBe(true);
  expect(isBulkDealTitle("생수 한박스 20입")).toBe(true);
  expect(isBulkDealTitle("게이밍 모니터 1080p 24인치")).toBe(false);
  expect(isBulkDealTitle("수세미 50p")).toBe(true);
  expect(isBulkDealTitle("종이컵 200입")).toBe(true);
  expect(dealAutomaticSlot("deal-auto-2026-12-08-s1")).toBe(1);
  expect(dealAutomaticSlot("deal-auto-2026-12-08-s2-r2")).toBe(2);
  expect(dealAutomaticSlot("deal-auto-2026-12-08-s3")).toBe(3);
  expect(dealAutomaticSlot("deal-auto-2026-12-08")).toBe(3); // legacy slot compatibility
  expect(dealAutomaticRequest("deal-auto-2026-12-08-s2", "2026-12-08")).toBe(true);

  const laptop = product("901", { name: "애플 맥북 에어 M3", salePrice: 1_200_000 });
  const expensiveFood = product("902", { salePrice: 110_000, categoryName: "식품" });
  const bulk = product("903", { name: "일회용 칫솔 100개 대용량", salePrice: 16_000 });
  const ordinary = product("904", { salePrice: 80_000 });
  const drops: unknown[] = [];
  const picked = selectDealProducts([ordinary, expensiveFood, bulk, laptop], [], NOW,
    (_source, stage, reason, identity) => drops.push([stage, reason, identity?.productId]));
  expect(picked.map(item => item.productId)).toEqual(["903", "904", "901"]);
  expect(drops).toEqual([["selection", "price_above_cap", "902"]]);

  const electronicsCopy = dealCopy([laptop], batch().batchId);
  expect(electronicsCopy.slides[0]!.title).toBe("1,200,000원");
  expect(dealSlideHtml(electronicsCopy, 0, "/background/0.png", "/sans.ttf")).toContain('<span class="section-label">전자기기 핫딜</span>');
  const generalCopy = dealCopy([bulk], batch().batchId);
  expect(dealSlideHtml(generalCopy, 0, "/background/0.png", "/sans.ttf")).toContain('<span class="section-label">쿠팡 핫딜</span>');

  const goldboxItem = product("905", { source: "goldbox", community: undefined, categoryName: "생활용품" });
  expect(dealProductValid(goldboxItem)).toBe(true);
  const goldboxCopy = dealCopy([goldboxItem], batch().batchId);
  expect(goldboxCopy.slides[0]!.title).toBe("10,000원");
  expect(goldboxCopy.slides[1]!.body).toBe("로켓배송 · 무료배송");
  expect(goldboxCopy.caption.split("\n")[0]).toBe("광고 · 상품 905 10000원 (로켓배송 · 무료배송) 떴어.");
  const goldboxHtml = dealSlideHtml(goldboxCopy, 0, "/background/0.png", "/sans.ttf");
  expect(goldboxHtml).toContain('<span class="section-label">쿠팡 골드박스</span>');
  expect(goldboxHtml).toContain('<strong class="cover-chip-main">구매 링크는 고정댓글에</strong>');
  expect(goldboxHtml).toContain('<span class="cover-chip-sub">로켓배송 · 무료배송</span>');
  expect(goldboxHtml).toContain('<h1><mark>10,000원</mark></h1>');
  expect(goldboxHtml).not.toContain('<p class="unit-bundle">');
  expect(goldboxHtml).not.toContain('class="cover-no"');
  const unitHtml = dealSlideHtml(dealCopy([{ ...goldboxItem, name: "탄산수, 500ml, 20병" }], batch().batchId), 0,
    "/background/0.png", "/sans.ttf");
  expect(unitHtml).toContain('<h1><mark>병당 500원</mark></h1>');
  expect(unitHtml).toContain('500ml × 20병 · 총 <strong>10,000원</strong>');
  expect(unitHtml).toContain('<span class="section-label">쿠팡 골드박스</span>');
  expect(unitHtml).toContain('<span class="cover-chip-sub">로켓배송 · 무료배송</span>');

  const goldboxPair = dealCopy([goldboxItem, { ...goldboxItem, productId: "907", productUrl: "https://www.coupang.com/vp/products/907" }],
    batch().batchId);
  expect(goldboxPair.slides[0]!.title).toBe("쿠팡 골드박스 2개\n같이 떴어");
  expect(goldboxPair.slides[0]!.highlight).toBe("골드박스");
  expect(dealSlideHtml(goldboxPair, 0, "/background/0.png", "/sans.ttf")).toContain("<mark>골드박스</mark>");

  const goldboxElectronics = dealCopy([{ ...laptop, source: "goldbox", community: undefined }], batch().batchId);
  expect(goldboxElectronics.slides[0]!.title).toBe("1,200,000원");
});

test("product family, electronics brand, rejection immunity, and lead-based cover titles behave consistently", () => {
  expect(dealProductFamily({ name: "로지텍 MX 마스터 3S 무선 마우스" })).toBe("mouse");
  expect(dealProductFamily({ name: "리스테린 마우스워시 750ml" })).toBeNull();
  expect(dealElectronicsBrand({ name: "로지텍 MX 마스터 3S" })).toBe("logitech");
  expect(dealElectronicsBrand({ name: "애플망고 2kg", categoryName: "식품" })).toBeNull();
  expect(dealProductConflictKeys({ name: "로지텍 G304 무선 마우스" })).toEqual(["family:mouse", "brand:logitech"]);
  expect(isPreferredElectronicsPrice(149_000)).toBe(true);
  expect(isPreferredElectronicsPrice(150_001)).toBe(false);

  const rejectedHistory = [{
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    ownerReview: { rejection: { at: new Date(NOW - 3_500_000).toISOString() } },
    dealCandidate: batch(ACCOUNT.id, { products: [product("990", { name: "로지텍 G102 마우스", salePrice: 25000 })] }),
  }];
  const mouse = product("991", { name: "로지텍 G304 무선 마우스", salePrice: 39000 });
  const plain = product("992", { name: "일반 단품", salePrice: 11000 });
  expect(selectDealProducts([plain, mouse], rejectedHistory, NOW, undefined, { minPrice: 5_000 }).map(p => p.productId))
    .toEqual(["991", "992"]);

  const nonLeadElectronics = dealCopy([product("993", { salePrice: 19900 }), mouse], batch().batchId);
  expect(nonLeadElectronics.slides[0]!.title).toBe("쿠팡 핫딜 2개\n같이 떴어");
  const leadElectronics = dealCopy([mouse, product("993", { salePrice: 19900 })], batch().batchId);
  expect(leadElectronics.slides[0]!.title).toBe("전자기기 핫딜 2개\n같이 떴어");
});
