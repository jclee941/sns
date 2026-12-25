import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { CoupangPartnersApi, PartnersGoldboxProduct, PartnersSearchProduct } from "../../../src/integrations/coupang-partners-api";
import { PartnersApiError } from "../../../src/integrations/coupang-partners-api";
import { checkDealCoupangPrices, dealConfirmQueries, dealCoupangGate, dealDraftsToCheck, DEAL_COUPANG_CHECK_MAX_AGE_MS,
  readDealCoupangCheck } from "../../../src/content/deal-coupang-check";
import { dealPriceChangedIds, readReplacementDealBatch } from "../../../src/content/deal-publication-policy";
import { finalPriceRequest, signalFinalPrice, FINAL_PRICE_TIMEOUT_MS } from "../../../src/content/deal-price-signal";
import type { DealProduct } from "../../../src/content/deal-source";
import { saveDealBatch, selectDealProducts } from "../../../src/content/deal-source";
import { ACCOUNT, batch, dealWorld, legacyProduct, product, products } from "./fixture";

const KST = (time: string) => Date.parse(`2026-11-15T${time}:00+09:00`);
/** Coupang's search: each priced product is listed under the one query that ranks it (by default its own name). */
function coupang(prices: Record<string, number | null>, failure?: PartnersApiError, listedBy: Record<string, string> = {}) {
  const queries: { keyword: string; fresh: boolean }[] = [];
  const api: CoupangPartnersApi = {
    async search(keyword, options) {
      queries.push({ keyword, fresh: options?.fresh === true });
      if (failure) throw failure;
      return Object.entries(prices).flatMap(([productId, price]) => price == null || (listedBy[productId] ?? `상품 ${productId}`) !== keyword
        ? [] : [{ productId, itemId: "100", name: keyword, price, imageUrl: "https://thumbnail.coupangcdn.com/x.jpg" } satisfies PartnersSearchProduct]);
    },
    deeplink: async () => { throw new Error("no deeplink expected"); },
  };
  return { api, queries };
}
async function world(at = KST("19:55"), selected: DealProduct[] = products()) {
  const created = await dealWorld(false, true, false, at, selected);
  created.coupangConfirm.auto = false;
  await rm(created.coupangCheckPath, { force: true });
  return created;
}

test("only exact Coupang prices pass on one fresh search per product", async () => {
  const w = await world(), { api, queries } = coupang({ "123": 10000, "456": 10000, "789": 10000 });
  const check = await checkDealCoupangPrices(w.draft, w.dataDir, api, w.clock.now);
  expect(check).toMatchObject({ result: "passed", reasons: [], sources: ["123:coupang", "456:coupang", "789:coupang"],
    contentHash: w.draft.ownerReview!.contentHash });
  expect(queries).toEqual(w.draft.dealCandidate!.products.map(product => ({ keyword: product.name, fresh: true })));
  expect(await dealCoupangGate(w.draft, w.dataDir, w.clock.now + DEAL_COUPANG_CHECK_MAX_AGE_MS)).toBeNull();
});

test("a publish signal only finds the exact prepared container, account, hash and current attempt", async () => {
  const w = await world(), now = w.clock.now, nonce = "a".repeat(32);
  const draft = { ...w.draft, status: "publishing" as const, publishChannel: "graph" as const,
    mainAttemptedAt: new Date(now).toISOString(), graphDispatch: { version: 1 as const, source: "graph-container" as const,
      containerId: "7001", attemptedAt: now, appUserId: ACCOUNT.id, imageSha256: w.draft.ownerReview!.media!.sha256 } };
  await signalFinalPrice(draft, w.dataDir, nonce, now);
  expect(await finalPriceRequest(w.dataDir, ACCOUNT.id, [draft], now)).toEqual({ draft, nonce });
  expect(await finalPriceRequest(w.dataDir, ACCOUNT.id, [w.draft], now)).toBeNull();
  expect(await finalPriceRequest(w.dataDir, "999", [draft], now)).toBeNull();
  expect(await finalPriceRequest(w.dataDir, ACCOUNT.id, [draft], now - 1)).toBeNull();
  expect(await finalPriceRequest(w.dataDir, ACCOUNT.id, [draft], now + FINAL_PRICE_TIMEOUT_MS)).toBeNull();
  expect(await finalPriceRequest(w.dataDir, ACCOUNT.id, [{ ...draft,
    ownerReview: { ...draft.ownerReview!, contentHash: "b".repeat(64) } }], now)).toBeNull();
  for (const patch of [{ containerId: "7002" }, { appUserId: "22222" }, { mediaId: "8001" }, { attemptedAt: now + 1 }])
    expect(await finalPriceRequest(w.dataDir, ACCOUNT.id, [{ ...draft, graphDispatch: { ...draft.graphDispatch, ...patch } }], now)).toBeNull();
});

test.each([9999, 10001])("a one-won change to %d invalidates the entire candidate", async price => {
  const w = await world(), { api } = coupang({ "123": 10000, "456": price, "789": 10000 });
  expect(await checkDealCoupangPrices(w.draft, w.dataDir, api, w.clock.now))
    .toMatchObject({ result: "changed", reasons: ["456:price_mismatch"] });
});

test("an unbound option stays out of the preview and a different seller or conflicting price cannot pass", async () => {
  const w = await world(KST("19:55"), [product("123", {
    salePrice: 20000,
    productUrl: "https://www.coupang.com/vp/products/123?itemId=100&vendorItemId=900",
  })]);
  const item = w.draft.dealCandidate!.products[0]!;
  const drops: string[] = [];
  const missing = product("456", { salePrice: 20000, itemId: undefined, observedAt: new Date(w.clock.now).toISOString() });
  expect(selectDealProducts([missing, item], [], w.clock.now, (_source, _stage, reason) => drops.push(reason)))
    .toEqual([item]);
  expect(drops).toEqual(["deal_option_unverified"]);
  const row = { productId: "123", itemId: "100", vendorItemId: "900", price: item.salePrice, name: item.name, imageUrl: item.imageUrl };
  const check = (rows: readonly PartnersSearchProduct[]) => checkDealCoupangPrices(w.draft, w.dataDir,
    { ...coupang({}).api, search: async () => rows }, w.clock.now);
  expect(await check([row])).toMatchObject({ result: "passed" });
  expect(await check([{ ...row, vendorItemId: "901" }])).toMatchObject({ result: "changed", reasons: ["123:not_listed"] });
  expect(await check([row, { ...row, price: row.price + 1 }])).toMatchObject({ result: "changed", reasons: ["123:price_mismatch"] });
});

test("direct board confirmation requires the exact item and cited vendor, even at an identical price", async () => {
  const selected = products().map((p, index): DealProduct => index === 2 ? p : {
    ...p, source: index === 0 ? "arca" : "quasarzone", productUrl: p.productUrl + "?itemId=100&vendorItemId=200",
  });
  const w = await world(KST("19:55"), selected);
  const rows = selected.map(p => ({
    productId: p.productId, name: p.name, price: p.salePrice, imageUrl: p.imageUrl, itemId: p.itemId, vendorItemId: "200",
  }));
  const other = rows.map((row, i) => i === 1 ? { ...row, vendorItemId: "300" } : { ...row, itemId: undefined });
  const api: CoupangPartnersApi = {
    search: async (_keyword, options) => {
      expect(options?.fresh).toBe(true);
      return [...other, ...rows];
    },
    deeplink: async () => { throw new Error("confirmation cannot create a link"); },
  };
  expect(await checkDealCoupangPrices(w.draft, w.dataDir, api, w.clock.now)).toMatchObject({ result: "passed" });
  expect(await checkDealCoupangPrices(w.draft, w.dataDir, { ...api, search: async () => other }, w.clock.now))
    .toMatchObject({ result: "changed", reasons: ["123:not_listed", "456:not_listed", "789:not_listed"], sources: [] });
  expect(await dealCoupangGate(w.draft, w.dataDir, w.clock.now)).toMatchObject({ status: "blocked" });
});

test("the collection query is asked first and the cleaned name second, so Coupang's ranking does not lose the product", async () => {
  // 2026-12-10 live shape: the cleaned name of "[로켓프레시] 하림 한입쏙 닭안심 블랙페퍼" ranked ten other rows, while the
  // collector's own query had listed this exact option.
  const hen = (extra: Partial<DealProduct> = {}) =>
    product("456", { name: "[로켓프레시] 하림 한입쏙 닭안심 블랙페퍼", searchQuery: "하림 닭안심 블랙페퍼 1kg", ...extra });
  expect(dealConfirmQueries(hen())).toEqual(["하림 닭안심 블랙페퍼 1kg", "하림 한입쏙 닭안심 블랙페퍼"]);
  expect(dealConfirmQueries(hen({ searchQuery: "하림 한입쏙 닭안심 블랙페퍼" }))).toEqual(["하림 한입쏙 닭안심 블랙페퍼"]);
  expect(dealConfirmQueries(legacyProduct("456", { name: "[로켓프레시] 하림 한입쏙 닭안심 블랙페퍼" })))
    .toEqual(["하림 한입쏙 닭안심 블랙페퍼"]);
  const w = await world(KST("19:55"), [product("123"), hen(), product("789")]);
  const collected = coupang({ "123": 10000, "456": 10000, "789": 10000 }, undefined, { "456": "하림 닭안심 블랙페퍼 1kg" });
  expect(await checkDealCoupangPrices(w.draft, w.dataDir, collected.api, w.clock.now))
    .toMatchObject({ result: "passed", reasons: [], sources: ["123:coupang", "456:coupang", "789:coupang"] });
  expect(collected.queries.map(query => query.keyword)).toEqual(["상품 123", "하림 닭안심 블랙페퍼 1kg", "상품 789"]);
  const named = coupang({ "123": 10000, "456": 10000, "789": 10000 }, undefined, { "456": "하림 한입쏙 닭안심 블랙페퍼" });
  expect(await checkDealCoupangPrices(w.draft, w.dataDir, named.api, w.clock.now)).toMatchObject({ result: "passed", reasons: [] });
  expect(named.queries.map(query => query.keyword))
    .toEqual(["상품 123", "하림 닭안심 블랙페퍼 1kg", "하림 한입쏙 닭안심 블랙페퍼", "상품 789"]);
});

test("a different Coupang price, or a product its answers no longer list, blocks the draft for good and the batch offers the rest", async () => {
  for (const [prices, reason] of [[{ "123": 10000, "456": 12900, "789": 10000 }, "456:price_mismatch"],
    [{ "123": 10000, "456": null, "789": 10000 }, "456:not_listed"]] as const) {
    const w = await world(), { api } = coupang(prices);
    expect(await checkDealCoupangPrices(w.draft, w.dataDir, api, w.clock.now))
      .toMatchObject({ result: "changed", reasons: [reason], sources: ["123:coupang", "789:coupang"] });
    expect(await dealCoupangGate(w.draft, w.dataDir, w.clock.now))
      .toEqual({ status: "blocked", draftId: w.draft.id, reason: "deal_price_changed" } as const);
    expect([...await dealPriceChangedIds(w.dataDir)]).toEqual([w.draft.id]);
    expect(await dealDraftsToCheck([w.draft], w.dataDir, w.clock.now + 3_600_000, {})).toEqual([]);
    await saveDealBatch(w.dataDir, batch(ACCOUNT.id, { status: "consumed", draftId: w.draft.id }));
    expect(await readReplacementDealBatch(w.dataDir, ACCOUNT.id)).toMatchObject({ status: "available",
      products: [{ productId: "123" }, { productId: "789" }] });
  }
});

test("a failed read waits and names why; it never settles a product either way", async () => {
  const limited = await world(), throttled = coupang({}, new PartnersApiError("partners_search_budget"));
  expect(await checkDealCoupangPrices(limited.draft, limited.dataDir, throttled.api, limited.clock.now))
    .toMatchObject({ result: "unavailable",
      reasons: ["123:partners_search_budget", "456:partners_search_budget", "789:partners_search_budget"], sources: [] });
  expect(throttled.queries).toHaveLength(3);
  expect(await dealCoupangGate(limited.draft, limited.dataDir, limited.clock.now))
    .toEqual({ status: "wait", retryAt: limited.clock.now + 120_000 } as const);
  expect([...await dealPriceChangedIds(limited.dataDir)]).toEqual([]);
  // The collection query answered without the product, then the name query was throttled: not a verdict of absence.
  const second = await world(KST("19:55"), [product("123", { searchQuery: "상품 123 묶음" }), product("456"), product("789")]);
  const asked: string[] = [];
  const api: CoupangPartnersApi = {
    async search(keyword) {
      asked.push(keyword);
      if (keyword === "상품 123") throw new PartnersApiError("partners_rate_limited");
      return keyword === "상품 123 묶음" ? [] : [{ productId: keyword.replace(/^상품 /u, ""), itemId: "100", name: keyword,
        price: 10000, imageUrl: "https://thumbnail.coupangcdn.com/x.jpg" }];
    },
    deeplink: async () => { throw new Error("no deeplink expected"); },
  };
  expect(await checkDealCoupangPrices(second.draft, second.dataDir, api, second.clock.now))
    .toMatchObject({ result: "unavailable", reasons: ["123:partners_rate_limited"], sources: ["456:coupang", "789:coupang"] });
  expect(asked).toEqual(["상품 123 묶음", "상품 123", "상품 456", "상품 789"]);
});

test("the publisher never dispatches on a missing, stale or foreign check", async () => {
  const w = await world(), { api } = coupang({ "123": 10000, "456": 10000, "789": 10000 });
  const wait = (at: number) => ({ status: "wait", retryAt: at + 120_000 } as const);
  expect(await dealCoupangGate(w.draft, w.dataDir, w.clock.now)).toEqual(wait(w.clock.now));
  await checkDealCoupangPrices(w.draft, w.dataDir, api, w.clock.now);
  const stale = w.clock.now + DEAL_COUPANG_CHECK_MAX_AGE_MS + 1;
  expect(await dealCoupangGate(w.draft, w.dataDir, stale)).toEqual(wait(stale));
  const edited = { ...w.draft, ownerReview: { ...w.draft.ownerReview!, contentHash: "0".repeat(64) } };
  expect(await dealCoupangGate(edited, w.dataDir, w.clock.now)).toEqual(wait(w.clock.now));
});

test("an automatic deal is first checked at 19:50 KST, then again once its answer is five minutes old", async () => {
  const w = await world(KST("19:49")), { api } = coupang({ "123": 10000, "456": 10000, "789": 10000 });
  expect(await dealDraftsToCheck([w.draft], w.dataDir, KST("19:49"), {})).toEqual([]);
  expect((await dealDraftsToCheck([w.draft], w.dataDir, KST("19:50"), {})).map(draft => draft.id)).toEqual([w.draft.id]);
  await checkDealCoupangPrices(w.draft, w.dataDir, api, KST("19:50"));
  expect(await dealDraftsToCheck([w.draft], w.dataDir, KST("19:54"), {})).toEqual([]);
  expect(await dealDraftsToCheck([w.draft], w.dataDir, KST("19:55"), {})).toHaveLength(1);
  const early = await world(KST("17:30"));
  expect(await dealDraftsToCheck([early.draft], early.dataDir, KST("17:30"), { SNS_DEAL_PUBLISH_NOW: "2026-11-15" })).toHaveLength(1);
});

test("daytime and afternoon automatic deal slots are checked starting 10 minutes before 12:00 and 16:00 KST", async () => {
  const w = await world(KST("11:49"));
  const slot1 = { ...w.draft, id: "slot-1", dealCandidate: { ...w.draft.dealCandidate!, requestId: "deal-auto-2026-11-15-s1" } };
  const slot2 = { ...w.draft, id: "slot-2", dealCandidate: { ...w.draft.dealCandidate!, requestId: "deal-auto-2026-11-15-s2" } };
  expect(await dealDraftsToCheck([slot1], w.dataDir, KST("11:49"), {})).toEqual([]);
  expect((await dealDraftsToCheck([slot1], w.dataDir, KST("11:50"), {})).map(draft => draft.id)).toEqual([slot1.id]);
  expect(await dealDraftsToCheck([slot2], w.dataDir, KST("15:49"), {})).toEqual([]);
  expect((await dealDraftsToCheck([slot2], w.dataDir, KST("15:50"), {})).map(draft => draft.id)).toEqual([slot2.id]);
});

test("owner and approved deals are checked at once; rejected, published or other days' drafts never", async () => {
  const owner = await dealWorld(false, false, true);
  owner.coupangConfirm.auto = false;
  await rm(owner.coupangCheckPath, { force: true });
  expect(await dealDraftsToCheck([owner.draft], owner.dataDir, owner.clock.now, {})).toHaveLength(1);
  const approved = await dealWorld(true, false, false, KST("17:10"));
  approved.coupangConfirm.auto = false;
  await rm(approved.coupangCheckPath, { force: true });
  expect(await dealDraftsToCheck([approved.draft], approved.dataDir, KST("17:10"), {})).toHaveLength(1);
  expect(await dealDraftsToCheck([approved.draft], approved.dataDir, Date.parse("2026-11-16T17:10:00+09:00"), {})).toHaveLength(0);
  const review = approved.draft.ownerReview!;
  for (const draft of [{ ...approved.draft, status: "published" as const }, { ...approved.draft, mainAttemptedAt: approved.draft.createdAt },
    { ...approved.draft, ownerReview: { ...review, rejection: { at: approved.draft.createdAt } } } as unknown as typeof approved.draft])
    expect(await dealDraftsToCheck([draft], approved.dataDir, KST("17:10"), {})).toHaveLength(0);
  expect(existsSync(approved.coupangCheckPath)).toBe(false);
  expect(await readDealCoupangCheck(approved.dataDir, approved.draft.id)).toBeNull();
});

test("goldbox deals confirm via a fresh Goldbox lookup without spending search budget, falling back to search", async () => {
  const w = await world();
  const goldboxDraft = {
    ...w.draft,
    dealCandidate: {
      ...w.draft.dealCandidate!,
      products: w.draft.dealCandidate!.products.map(p => ({ ...p, source: "goldbox" as const, channelId: "demo001" })),
    },
  };
  const searches: string[] = [];
  const goldboxCalls: (string | undefined)[] = [];
  let goldboxRows: PartnersGoldboxProduct[] = goldboxDraft.dealCandidate.products.map(p => ({
    productId: p.productId, itemId: p.itemId, name: p.name, price: p.salePrice, imageUrl: p.imageUrl,
  }));
  let goldboxError: PartnersApiError | undefined;
  const api: CoupangPartnersApi = {
    async search(keyword) {
      searches.push(keyword);
      return keyword.includes("456") ? [{ productId: "456", itemId: "100", name: keyword, price: 10000, imageUrl: "https://thumbnail.coupangcdn.com/x.jpg" }] : [];
    },
    async goldbox(subId, opts) {
      expect(opts?.fresh).toBe(true);
      goldboxCalls.push(subId);
      if (goldboxError) throw goldboxError;
      return goldboxRows;
    },
    deeplink: async () => { throw new Error("no deeplink expected"); },
  };
  expect(await checkDealCoupangPrices(goldboxDraft, w.dataDir, api, w.clock.now)).toMatchObject({
    result: "passed", sources: ["123:coupang", "456:coupang", "789:coupang"],
  });
  expect(goldboxCalls).toEqual(["demo001"]);
  expect(searches).toEqual([]);

  // Price mismatch in Goldbox blocks immediately without falling back.
  goldboxRows = [{ ...goldboxRows[0]!, price: 15000 }, ...goldboxRows.slice(1)];
  expect(await checkDealCoupangPrices(goldboxDraft, w.dataDir, api, w.clock.now)).toMatchObject({
    result: "changed", reasons: ["123:price_mismatch"], sources: ["456:coupang", "789:coupang"],
  });
  expect(searches).toEqual([]);

  // A product that rotated out of Goldbox is searched; one neither lists is no longer offered as collected.
  goldboxRows = goldboxRows.slice(1).map(row => ({ ...row, price: 10000 }));
  expect(await checkDealCoupangPrices(goldboxDraft, w.dataDir, api, w.clock.now)).toMatchObject({
    result: "changed", reasons: ["123:not_listed"], sources: ["456:coupang", "789:coupang"],
  });
  expect(searches).toEqual(["상품 123"]);

  // A Goldbox outage leaves what search cannot list waiting: the outage, not absence, is the reason.
  goldboxError = new PartnersApiError("partners_rate_limited");
  searches.length = 0;
  expect(await checkDealCoupangPrices(goldboxDraft, w.dataDir, api, w.clock.now)).toMatchObject({
    result: "unavailable", reasons: ["123:partners_rate_limited", "789:partners_rate_limited"], sources: ["456:coupang"],
  });
  expect(searches).toEqual(["상품 123", "상품 456", "상품 789"]);
});
