import { expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { readFileSync, watch } from "node:fs";
import { join } from "node:path";
import { PartnersApiError } from "../../../src/integrations/coupang-partners-api";
import type { CoupangPartnersApi, PartnersApiReason } from "../../../src/integrations/coupang-partners-api";
import { dealCollectExitCode, runDealCollect } from "../../../src/content/deal-collect-cli";
import { partnersDealProduct, partnersSearchKeyword } from "../../../src/content/deal-partners";
import { atomicDealJson, readDealBatch, saveDealBatch, selectDealProducts } from "../../../src/content/deal-source";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { ACCOUNT, NOW, temporary, batch, historicalChannelBatch, product } from "./fixture";

const env = {
  SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
  SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true",
  SNS_DEAL_SOURCE: "algumon",
};
const counts = (discovered: number, qualified: number, selected: number, dropped: number) => ({ discovered, qualified, selected, dropped });
/** Fake official API port: a numeric query finds that product; a title finds the mapped or embedded id. */
function fakePartners(options: { readonly idsByTitle?: ReadonlyMap<string, string>; readonly names?: ReadonlyMap<string, string>;
  readonly itemId?: string; readonly price?: number; readonly fail?: PartnersApiReason; readonly empty?: boolean;
  /** Like the real client: only sent searches spend this budget; `cached` keywords answer for free. */
  readonly budget?: number; readonly cached?: ReadonlySet<string> } = {}) {
  const searches: string[] = [], links: Parameters<CoupangPartnersApi["deeplink"]>[] = [];
  let sent = 0;
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      if (options.fail) throw new PartnersApiError(options.fail);
      if (!options.cached?.has(keyword) && options.budget !== undefined && sent++ >= options.budget)
        throw new PartnersApiError("partners_search_budget");
      if (options.empty) return [];
      const id = options.idsByTitle?.get(keyword) ?? /\d+/u.exec(keyword)?.[0] ?? "123";
      return [{ productId: id, itemId: options.itemId ?? "100", price: options.price ?? 15600,
        name: options.names?.get(keyword) ?? (/^\d+$/u.test(keyword) ? `상품 ${keyword}` : keyword),
        imageUrl: `https://thumbnail.coupangcdn.com/${id}.jpg` }];
    },
    deeplink: async (...args) => {
      links.push(args);
      const [url] = args;
      return `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`;
    },
  };
  return { partners: () => api, searches, links };
}
function syntheticListing() {
  return ["123", "456", "789"].map(id => `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.coupang.com/vp/products/${id}"><span class="deal-title-text">상품 ${id}</span></a></h3><span class="deal-price-amount">15,600원</span><span class="deal-tag">역대가</span></div>`).join("");
}

test.each([[17, 11, undefined, "스텐 프라이팬"], [17, 15, undefined, "스텐 프라이팬"],
  [18, 15, undefined, "스텐 프라이팬"], [17, 19, undefined, "스텐 프라이팬"]] as const)(
  "2-slot peak schedule leaves slot-2 priorityArm unassigned on Dec %d at %d KST and keeps hot community items first", async (day, hour, arm, first) => {
    const dataDir = await temporary(), now = Date.parse(`2026-12-${day}T${hour}:07:00+09:00`);
    const titles = ["스텐 프라이팬", "크리넥스 화장지 30롤"];
    const rows = titles.map((title, i) => ({ title, isHot: i === 0, price: "18,000원", mallName: "쿠팡", isEnd: false,
      url: "https://arca.live/b/hotdeal/" + (i + 1), postedAt: new Date(now - 60_000).toISOString() }));
    const html = `<script>window["__RQ__"].push(${JSON.stringify({ mutations: [], queries: [{ state: { data: rows } }] })});</script>`;
    const fake = fakePartners({ price: 18000, budget: 1, idsByTitle: new Map(titles.map((title, i) => [title, String(100 + i)])) });
    const result = await runDealCollect(["run"], { dataDir, now: () => now, partners: fake.partners,
      environment: async () => ({ ...env, SNS_DEAL_SOURCE: "jirum" }), fetch: async request =>
        new URL(request.url).hostname === "jirum-alarm.com" ? new Response(html) : shortLinkTo(id => id)(request) });
    expect(result).toMatchObject({ status: "collected", products: 1 });
    expect(fake.searches[0]).toBe(first);
    const saved = await readDealBatch(dataDir, ACCOUNT.id);
    expect(saved?.priorityArm).toBe(arm);
    expect(saved?.products[0]?.name).toBe(first);
  });
test("evening collection refills empty supply without bypassing source spacing and stops on batch, attempt or cutoff", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id);
  const first = Date.parse("2026-11-15T19:07:00+09:00");
  let now = first, requests = 0;
  const run = (args: readonly string[]) => runDealCollect(args, {
    dataDir, environment: async () => env, partners: fakePartners().partners, now: () => now,
    fetch: async () => { requests++; return new Response(""); },
  });
  await run(["run"]);
  expect(requests).toBe(1);
  now += 15 * 60_000;
  expect(await run(["run", "--refill"])).toMatchObject({ status: "no_action", reason: "collection_hourly_limit" });
  expect(requests).toBe(1);
  now += 15 * 60_000;
  await run(["run", "--refill"]);
  expect(requests).toBe(2);
  const fresh = batch(ACCOUNT.id, {
    observedAt: new Date(now).toISOString(),
    products: ["123", "456", "789"].map(id => product(id, { salePrice: 16_000, observedAt: new Date(now).toISOString() })),
  });
  await saveDealBatch(dataDir, fresh);
  now += 30 * 60_000;
  expect(await run(["run", "--refill"])).toEqual({ status: "no_action", reason: "deal_batch_available" });
  const cheapId = "review-eunji-2026-11-15-111111111111";
  const cheapBatch = batch(ACCOUNT.id, {
    observedAt: new Date(now).toISOString(), status: "consumed", draftId: cheapId,
    products: [
      product("123", { salePrice: 16_000, observedAt: new Date(now).toISOString() }),
      product("456", { salePrice: 4750, observedAt: new Date(now).toISOString() }),
    ],
  });
  await saveDealBatch(dataDir, cheapBatch);
  await atomicDealJson(join(dataDir, "deal-coupang-checks", `${cheapId}.json`), {
    version: 1, draftId: cheapId, contentHash: "1".repeat(64), at: new Date(now).toISOString(),
    result: "changed", reasons: ["123:price_mismatch"], sources: ["456:coupang"],
  });
  now += 60 * 60_000;
  await run(["run", "--refill"]);
  expect(requests).toBe(3);
  await saveDealBatch(dataDir, { ...fresh, observedAt: new Date(now).toISOString() });
  const at = new Date(now).toISOString();
  const id = "review-eunji-2026-11-15-abcdef123456";
  await saveDealBatch(dataDir, { ...fresh, observedAt: at, status: "consumed", draftId: id });
  now += 60 * 60_000;
  expect(await store.lock()).toBe(true);
  try {
    for (const [index, suffix] of ["1", "2", "3"].entries()) {
      await store.save({ id: `review-eunji-2026-11-15-abcdef12345${suffix}`, createdAt: at, kind: "normal", persona: "eunji",
        normalTheme: "coupang-deal", main: `unresolved deal ${index}`, reply: "", images: [], links: [], status: "publishing",
        mainAttemptedAt: at, dealCandidate: { batchId: fresh.batchId, observedAt: at, products: fresh.products,
          requestId: `deal-auto-2026-11-15-s${index + 1}` } });
    }
  } finally { await store.unlock(); }
  expect(await run(["run", "--refill"])).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  now = Date.parse("2026-11-15T23:31:00+09:00");
  expect(await run(["run", "--refill"])).toEqual({ status: "no_action", reason: "deal_refill_closed" });
  expect(requests).toBe(3);
});
test("a briefly held account lock delays collection instead of losing the slot, and a held one stays busy", async () => {
  const dataDir = await temporary(), holder = createNormalPostStore(dataDir, ACCOUNT.id);
  let requests = 0, waited = 0;
  const run = (sleep: (milliseconds: number) => Promise<void>) => runDealCollect(["run"], {
    dataDir, environment: async () => env, partners: fakePartners().partners, now: () => NOW, sleep,
    fetch: async () => { requests++; return new Response(""); },
  });
  expect(await holder.lock()).toBe(true);
  expect(await run(async milliseconds => { waited += milliseconds; })).toEqual({ status: "busy" });
  expect(waited).toBe(10_000);
  expect(requests).toBe(0);
  waited = 0;
  const result = await run(async milliseconds => { waited += milliseconds; if (waited === 1_000) await holder.unlock(); });
  expect(result.status).not.toBe("busy");
  expect(waited).toBe(1_000);
  expect(requests).toBe(1);
});
test("missing trusted enable configuration is no_action without the Partners API or HTTP", async () => {
  const result = await runDealCollect(["run"], { dataDir: await temporary(), environment: async () => ({ ...env, SNS_DEAL_ENABLED: "false" }),
    now: () => NOW, fetch: async () => { throw new Error("unexpected HTTP"); }, partners: () => { throw new Error("unexpected Partners API"); } });
  expect(result).toEqual({ status: "no_action", reason: "deal_source_unconfigured" });
});
test("collector maps one local batch to API deeplinks without a sub ID and enforces its hourly Algumon reservation", async () => {
  const root = await temporary(), fake = fakePartners();
  let reads = 0;
  const ports = { dataDir: root, environment: async () => ({ ...env, SNS_DEAL_CHANNEL_ID: "runtime-only" }), processEnv: {}, now: () => NOW,
    fetch: async (request: Request) => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com") { reads++; return new Response(syntheticListing()); }
      if (url.hostname === "link.coupang.com") return new Response(null, { status: 302,
        headers: { location: `https://www.coupang.com/vp/products/${url.pathname.split("/").at(-1)}?itemId=100` } });
      throw new Error("unexpected community or product HTTP request");
    }, partners: fake.partners };
  expect(await runDealCollect(["run"], ports)).toEqual({ status: "collected", batchId: "deal-2026-11-15-1", products: 3,
    sourceCounts: { algumon: counts(3, 3, 3, 0) }, sourceSummary: expect.any(Object) });
  expect(JSON.parse(await readFile(join(root, `deal-collection-${ACCOUNT.id}.json`), "utf8")).history).toEqual([
    { at: NOW, status: "collected", sourceCounts: { algumon: counts(3, 3, 3, 0) }, dropReasons: {}, sourceSummary: expect.any(Object) },
  ]);
  expect(fake.links).toEqual(["123", "456", "789"].map(id => [`https://www.coupang.com/vp/products/${id}?itemId=100`]));
  // A cited product is searched by the post's cleaned title first (its numeric id usually answers Partners' popular list);
  // Coupang's own row is the price and option, and no third-party price history is read (any other host would fail this run).
  expect(fake.searches).toEqual(["상품 123", "상품 456", "상품 789"]);
  expect((await readDealBatch(root, ACCOUNT.id))?.products.every(product =>
    product.coupangBadge === undefined && product.aggregatorLabel === "역대가" && !Object.hasOwn(product, "channelId") &&
    product.salePrice === 15600 && product.searchQuery === `상품 ${product.productId}` && product.category === "쿠팡 특가" &&
    ["originalPrice", "discountRate", "priceHistory", "optionName"].every(field => !Object.hasOwn(product, field)))).toBe(true);
  expect(await runDealCollect(["run"], ports)).toMatchObject({ status: "no_action", reason: "collection_hourly_limit" });
  expect(JSON.parse(await readFile(join(root, `deal-collection-${ACCOUNT.id}.json`), "utf8"))).toMatchObject({
    number: 1, history: [
      { at: NOW, status: "collected", sourceCounts: { algumon: counts(3, 3, 3, 0) }, dropReasons: {} },
      { at: NOW, status: "no_action", sourceCounts: { algumon: { ...counts(0, 0, 0, 0), skipped: "collection_hourly_limit" } },
        dropReasons: {} },
    ],
  });
  expect(reads).toBe(2);
});
test("collector uses the process channel ID for each link and stores it with each product", async () => {
  const root = await temporary(), fake = fakePartners(), channelId = "registered_A-1";
  expect(await runDealCollect(["run"], { dataDir: root, environment: async () => env, now: () => NOW,
    processEnv: { SNS_DEAL_CHANNEL_ID: channelId }, partners: fake.partners,
    fetch: async request => new URL(request.url).hostname === "www.algumon.com"
      ? new Response(syntheticListing()) : shortLinkTo(id => id)(request) })).toMatchObject({ status: "collected", products: 3 });
  expect(fake.links).toEqual(["123", "456", "789"].map(id => [`https://www.coupang.com/vp/products/${id}?itemId=100`, channelId]));
  expect((await readDealBatch(root, ACCOUNT.id))?.products.map(product => product.channelId)).toEqual([channelId, channelId, channelId]);
});

test("collector blocks a malformed process channel before discovery or Partners requests", async () => {
  const root = await temporary(), fake = fakePartners();
  let requests = 0;
  expect(await runDealCollect(["run"], { dataDir: root, environment: async () => env, now: () => NOW,
    processEnv: { SNS_DEAL_CHANNEL_ID: "invalid channel" }, partners: fake.partners,
    fetch: async () => { requests++; throw new Error("unexpected request"); } }))
    .toEqual({ status: "blocked", reason: "partners_sub_id_invalid" });
  expect({ requests, searches: fake.searches, links: fake.links }).toEqual({ requests: 0, searches: [], links: [] });
});
test("a title-only Algumon post links a same-title search result and every post is checked so selection can rank them", async () => {
  const fake = fakePartners(), dataDir = await temporary();
  const interstitial = await Bun.file(new URL("./fixtures/algumon-sanitized.html", import.meta.url)).text();
  const result = await runDealCollect(["run"], { dataDir, environment: async () => env, now: () => NOW,
    partners: fake.partners, fetch: async request => new URL(request.url).hostname === "www.algumon.com"
      ? new Response(interstitial + syntheticListing()) : shortLinkTo(id => id)(request) });
  // The 24-can bulk deal ranks first; the rest keep the qualifying order, so the fourth drops after it was checked.
  expect(result).toEqual({ status: "collected", batchId: "deal-2026-11-15-1", products: 3,
    sourceCounts: { algumon: counts(4, 4, 3, 1) }, sourceSummary: expect.any(Object), dropped: { selection: 1 },
    dropReasons: { "algumon/selection/outside_top_three": 1 },
    dropDetails: [{ source: "algumon", stage: "selection", reason: "outside_top_three", productId: "789", itemId: "100" }] });
  expect((await readDealBatch(dataDir, ACCOUNT.id))?.products.map(product => product.productId)).toEqual(["350", "123", "456"]);
  expect(fake.links).toHaveLength(4);
});
test("owner-listed links are not held by the hourly Algumon limit", async () => {
  const root = await temporary();
  await writeFile(join(root, `deal-collection-${ACCOUNT.id}.json`), JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-15", number: 1, attemptedAt: NOW }));
  const run = (source: string) => runDealCollect(["run"], { dataDir: root, environment: async () => ({ ...env, SNS_DEAL_SOURCE: source }), now: () => NOW,
    fetch: async () => { throw new Error("unexpected HTTP"); }, partners: () => { throw new Error("unexpected Partners API"); } }).catch(error => ({ error: String(error) }));
  expect(await run("algumon")).toMatchObject({ status: "no_action", reason: "collection_hourly_limit" });
  expect(await run("owner")).not.toEqual({ status: "no_action", reason: "collection_hourly_limit" });
});
test("rejected Partners keys return a typed block and no candidate batch", async () => {
  const root = await temporary(), fake = fakePartners({ fail: "partners_auth_failed" });
  expect(await runDealCollect(["run"], { dataDir: root, environment: async () => env, now: () => NOW,
    fetch: async () => new Response(syntheticListing()), partners: fake.partners }))
    .toEqual({ status: "blocked", reason: "partners_auth_failed", sourceCounts: { algumon: counts(3, 0, 0, 1) }, sourceSummary: expect.any(Object),
      dropped: { partners_search: 1 }, dropReasons: { "algumon/partners_search/partners_auth_failed": 1 }, dropDetails: [
      { source: "algumon", stage: "partners_search", reason: "partners_auth_failed", productId: "123", candidateIndex: 0 },
    ] });
  expect(await readDealBatch(root, ACCOUNT.id)).toBeNull();
  expect(fake.links).toHaveLength(0);
});
test("a throttled Partners API skips each candidate with a closed reason instead of blocking the run", async () => {
  const root = await temporary(), fake = fakePartners({ fail: "partners_rate_limited" });
  expect(await runDealCollect(["run"], { dataDir: root, environment: async () => env, now: () => NOW,
    fetch: async () => new Response(syntheticListing()), partners: fake.partners }))
    .toMatchObject({ status: "no_action", reason: "not_enough_historical_low", sourceCounts: { algumon: counts(3, 0, 0, 3) },
      dropped: { partners_search: 3 } });
  expect(fake.links).toHaveLength(0);
  expect(await readDealBatch(root, ACCOUNT.id)).toBeNull();
});
test("stored batches with legacy channel IDs still round-trip", async () => {
  const root = await temporary(), stored = historicalChannelBatch();
  await saveDealBatch(root, stored);
  expect(await readDealBatch(root, ACCOUNT.id)).toEqual(stored);
});
// Owner links are searched on the Partners home; the short link it generates must resolve back to the listed product.
const shortLinkTo = (target: (id: string) => string) => async (request: Request) => {
  const url = new URL(request.url);
  if (url.hostname !== "link.coupang.com") throw new Error("unexpected HTTP");
  return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${target(url.pathname.split("/").at(-1)!)}?itemId=100` } });
};
test("owner links are loaded only from the shared data root and linked through the same API", async () => {
  const root = await temporary(), fake = fakePartners();
  await writeFile(join(root, "deal-links.json"), JSON.stringify(["123", "456", "789"].map(id => `https://www.coupang.com/vp/products/${id}`)));
  expect((await runDealCollect(["run"], { dataDir: root, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "owner" }),
    now: () => NOW, fetch: shortLinkTo(id => id), partners: fake.partners })).status).toBe("collected");
  // An owner link names no price or title: its own Coupang row (searched by product id) states both, with no history read.
  expect((await readDealBatch(root, ACCOUNT.id))?.products.map(product => [product.source, product.name, product.salePrice,
    product.searchQuery, product.originalPrice, product.priceHistory])).toEqual(["123", "456", "789"].map(id =>
    ["owner", `상품 ${id}`, 15600, id, undefined, undefined]));
});
test("owner runs keep the Algumon clock and unique local batch numbers", async () => {
  const root = await temporary(), fake = fakePartners(), path = join(root, `deal-collection-${ACCOUNT.id}.json`);
  const attemptedAt = NOW - 2 * 3_600_000;
  await writeFile(path, JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-15", number: 1, attemptedAt }));
  await writeFile(join(root, "deal-links.json"), JSON.stringify(["123", "456", "789"].map(id => `https://www.coupang.com/vp/products/${id}`)));
  const ports = { dataDir: root, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "owner" }),
    now: () => NOW, fetch: shortLinkTo(id => id), partners: fake.partners };
  expect(await runDealCollect(["run"], ports)).toMatchObject({ status: "collected", batchId: "deal-2026-11-15-2" });
  expect(await runDealCollect(["run"], ports)).toMatchObject({ status: "collected", batchId: "deal-2026-11-15-3" });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ attemptedAt, number: 3 });
});
test("missing Partners keys cannot reserve the Algumon hour", async () => {
  const root = await temporary(), fake = fakePartners();
  let first = true, requests = 0;
  const ports = { dataDir: root, environment: async () => env, now: () => NOW,
    fetch: async () => { requests++; return new Response(syntheticListing()); },
    partners: () => { if (first) { first = false; return null; } return fake.partners(); } };
  expect(await runDealCollect(["run"], ports)).toMatchObject({ status: "blocked", reason: "partners_credentials_missing" });
  expect(requests).toBe(0);
  expect(JSON.parse(await readFile(join(root, `deal-collection-${ACCOUNT.id}.json`), "utf8"))).toMatchObject({
    attemptedAt: null, history: [{ at: NOW, status: "blocked", sourceCounts: { algumon: counts(0, 0, 0, 0) }, dropReasons: {} }],
  });
  await runDealCollect(["run"], ports);
  expect(requests).toBeGreaterThan(0);
  expect(JSON.parse(await readFile(join(root, `deal-collection-${ACCOUNT.id}.json`), "utf8")).attemptedAt).toBe(NOW);
});
test("collection history stays bounded at thirty runs and reads files without history", async () => {
  const root = await temporary(), path = join(root, `deal-collection-${ACCOUNT.id}.json`);
  await writeFile(path, JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-15", number: 1, attemptedAt: null }));
  const ports = { dataDir: root, environment: async () => env, now: () => NOW,
    fetch: async () => { throw new Error("unexpected HTTP"); }, partners: () => null };
  for (let index = 0; index < 31; index++) await runDealCollect(["run"], ports);
  const state = JSON.parse(await readFile(path, "utf8"));
  expect(state.history).toHaveLength(30);
  expect(state.history.every((entry: { at: number; status: string; sourceCounts: unknown; dropReasons: unknown }) =>
    entry.at === NOW && entry.status === "blocked" && !!entry.sourceCounts && !!entry.dropReasons)).toBe(true);
  expect(JSON.stringify(state.history)).not.toMatch(/productId|itemId|vendorItemId|title/u);
});
test("malformed collection state blocks without rewriting its bytes", async () => {
  const root = await temporary(), path = join(root, `deal-collection-${ACCOUNT.id}.json`), original = "{\"broken\":true}\n";
  await writeFile(path, original);
  const result = await runDealCollect(["run"], { dataDir: root, environment: async () => env, now: () => NOW,
    fetch: async () => { throw new Error("unexpected HTTP"); }, partners: () => null });
  expect(result).toMatchObject({ status: "blocked", reason: "invalid_collection_state" });
  expect(await readFile(path, "utf8")).toBe(original);
});
test("sent Algumon failure reserves the hour and scheduled empty slots exit 2", async () => {
  const root = await temporary(), fake = fakePartners();
  const ports = { dataDir: root, environment: async () => env, now: () => NOW,
    fetch: async () => { throw new Error("sent request failed"); }, partners: fake.partners };
  expect(await runDealCollect(["run"], ports)).toMatchObject({ status: "blocked" });
  const limited = await runDealCollect(["run"], ports);
  expect(limited).toMatchObject({ status: "no_action", reason: "collection_hourly_limit" });
  expect(dealCollectExitCode(limited)).toBe(2);
  expect(dealCollectExitCode({ status: "no_action", reason: "not_enough_historical_low", sourceCounts: {}, sourceSummary: {}, dropped: {}, dropReasons: {}, dropDetails: [] })).toBe(2);
  expect(dealCollectExitCode({ status: "no_action", reason: "deal_source_unconfigured" })).toBe(0);
  expect(dealCollectExitCode({ status: "busy" })).toBe(75);
  expect(dealCollectExitCode({ status: "blocked", reason: "algumon_unavailable" })).toBe(1);
});
test("run --now bypasses only Algumon admission and advances the scheduled throttle even on a failed request", async () => {
  const root = await temporary(), fake = fakePartners(), path = join(root, `deal-collection-${ACCOUNT.id}.json`);
  await writeFile(path, JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-15", number: 1, attemptedAt: NOW - 10 * 60_000 }));
  let now = NOW, reads = 0;
  const ports = { dataDir: root, environment: async () => env, now: () => now,
    fetch: async () => { reads++; throw new Error("sent request failed"); }, partners: fake.partners };
  expect(await runDealCollect(["run"], ports)).toMatchObject({ reason: "collection_hourly_limit" });
  expect(await runDealCollect(["run", "--now", "--now"], ports)).toMatchObject({ reason: "invalid_arguments" });
  expect(await runDealCollect(["run", "--now"], ports)).toMatchObject({ status: "blocked", reason: "deal_collection_failed" });
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ attemptedAt: NOW, number: 2 });
  now += 15 * 60_000; // The original reservation would have expired by now.
  expect(await runDealCollect(["run"], ports)).toMatchObject({ reason: "collection_hourly_limit" });
  expect(reads).toBe(1);
});
test("an Algumon request reserves its hour on disk before sending even the first HTTP request", async () => {
  const root = await temporary(), fake = fakePartners(), name = `deal-collection-${ACCOUNT.id}.json`;
  const reservedAt: number[] = [];
  const result = await runDealCollect(["run"], { dataDir: root, environment: async () => env, now: () => NOW,
    fetch: async () => {
      reservedAt.push(JSON.parse(readFileSync(join(root, name), "utf8")).attemptedAt);
      throw new Error("sent request failed");
    }, partners: fake.partners });
  expect(reservedAt).toEqual([NOW]);
  expect(result).toEqual({ status: "blocked", reason: "deal_collection_failed", sourceCounts: { algumon: counts(0, 0, 0, 1) }, sourceSummary: expect.any(Object),
    dropped: { discovery: 1 }, dropReasons: { "algumon/discovery/source_unavailable": 1 },
    dropDetails: [{ source: "algumon", stage: "discovery", reason: "source_unavailable" }] });
});
test("an owner link whose Partners short link resolves to another product is dropped and the rest still collect", async () => {
  const root = await temporary(), fake = fakePartners();
  await writeFile(join(root, "deal-links.json"), JSON.stringify(["123", "456", "789"].map(id => `https://www.coupang.com/vp/products/${id}`)));
  expect(await runDealCollect(["run"], { dataDir: root, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "owner" }),
    now: () => NOW, fetch: shortLinkTo(id => id === "456" ? "999" : id), partners: fake.partners }))
    .toEqual({ status: "collected", batchId: "deal-2026-11-15-1", products: 2, sourceCounts: { owner: counts(3, 2, 2, 1) }, sourceSummary: expect.any(Object),
      dropped: { partners_match: 1 }, dropReasons: { "owner/partners_match/link_destination_mismatch": 1 }, dropDetails: [
      { source: "owner", stage: "partners_match", reason: "link_destination_mismatch", productId: "456", itemId: "100" },
    ] });
  expect((await readDealBatch(root, ACCOUNT.id))?.products.map(product => product.productId)).toEqual(["123", "789"]);
});
test("unknown source never falls back to scraping or a model", async () => {
  expect(await runDealCollect(["run"], { dataDir: await temporary(), environment: async () => ({ ...env, SNS_DEAL_SOURCE: "unknown" }),
    now: () => NOW, fetch: async () => { throw new Error("unexpected HTTP"); }, partners: () => { throw new Error("unexpected Partners API"); } }))
    .toEqual({ status: "no_action", reason: "deal_source_unconfigured" });
});

test("owner candidate drops are JSON stderr lines with stage counts and no input URLs or tracking secrets", async () => {
  const root = await temporary(), fake = fakePartners({ empty: true });
  await writeFile(join(root, "deal-links.json"), JSON.stringify([
    "https://www.coupang.com/vp/products/123?tracking=SECRET", "https://evil.invalid/?secret=SECRET",
  ]));
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    const details = [
      { source: "owner", stage: "link_resolve", reason: "unresolved_owner_link", candidateIndex: 1 },
      { source: "owner", stage: "partners_search", reason: "no_search_results", productId: "123" },
    ] as const;
    const result = await runDealCollect(["run"], { dataDir: root, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "owner" }),
      now: () => NOW, fetch: shortLinkTo(id => id), partners: fake.partners });
    expect(result).toEqual({
        status: "no_action", reason: "not_enough_historical_low", sourceCounts: { owner: counts(2, 0, 0, 2) }, sourceSummary: expect.any(Object),
        dropped: { link_resolve: 1, partners_search: 1 },
        dropReasons: { "owner/link_resolve/unresolved_owner_link": 1, "owner/partners_search/no_search_results": 1 },
        dropDetails: [...details],
      });
    const lines = stderr.mock.calls.map(call => String(call[0]));
    expect(lines.map(line => JSON.parse(line))).toEqual(details.map(detail => ({ event: "deal_candidate_dropped", ...detail })));
    expect(lines.join("") + JSON.stringify(result)).not.toContain("SECRET");
    expect(lines.join("") + JSON.stringify(result)).not.toContain("https://");
  } finally { stderr.mockRestore(); }
});
function hotDeals(prices: readonly (number | null)[]) {
  return prices.map((price, index) => `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.coupang.com/vp/products/${500 + index}"><span class="deal-title-text">핫딜 ${500 + index}</span></a></h3>${price === null ? "" : `<span class="deal-price-amount">${price.toLocaleString("en-US")}원</span>`}</div>`).join("");
}
// Owner 2026-11-25 ("진짜특가를수집할수잇는구조로", "폴센트: 발굴에서 빼기"): Algumon is the only discovery source.
// 2026-11-25 live: every run re-searched the same failing hot posts from cache and stopped after ten, so newer posts were
// never checked. Only the API's sent-search budget refuses a search, one candidate at a time.
test("hot deals without a price or above the cap spend no search, cached answers are free, only the sent budget refuses searches, and retired clocks are dropped", async () => {
  // Coupang answers 18,000원 for every posted 16,000원, so each answered hot deal drops before a deeplink.
  const dataDir = await temporary(), fake = fakePartners({ budget: 10, cached: new Set(["핫딜 502", "핫딜 503"]), price: 18_000 }),
    path = join(dataDir, `deal-collection-${ACCOUNT.id}.json`);
  await writeFile(path, JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-14", number: 3, attemptedAt: NOW - 7_200_000,
    lowchartAttemptedAt: NOW - 60_000, fallcentAttemptedAt: NOW - 60_000 }));
  const requests: string[] = [];
  const result = await runDealCollect(["run"], { dataDir, environment: async () => env,
    now: () => NOW, partners: fake.partners, fetch: async request => {
      const url = new URL(request.url);
      requests.push(url.hostname);
      if (url.hostname === "www.algumon.com") return new Response(hotDeals([null, 110_000, ...Array(14).fill(16_000)]));
      throw new Error("unexpected HTTP");
    } });
  expect(result).toMatchObject({ status: "no_action", reason: "not_enough_historical_low", sourceCounts: { algumon: counts(16, 0, 0, 16) },
    dropReasons: { "algumon/selection/deal_price_unknown": 1, "algumon/selection/price_above_cap": 1,
      "algumon/partners_match/deal_price_gone": 12, "algumon/partners_search/partners_search_budget": 2 } });
  // Two cached answers plus ten sent searches; the two posts past the budget are refused, not silently skipped.
  expect(fake.searches).toHaveLength(14);
  expect(requests).toEqual(["www.algumon.com", "www.algumon.com"]);
  const state = JSON.parse(await readFile(path, "utf8"));
  expect(state).toMatchObject({ day: "2026-11-15", number: 1, attemptedAt: NOW });
  expect(Object.keys(state)).not.toContain("lowchartAttemptedAt");
  expect(Object.keys(state)).not.toContain("fallcentAttemptedAt");
});
test("a hot deal Coupang no longer sells at the posted price drops; one within the tolerance is kept", async () => {
  const run = async (posted: number) => {
    const dataDir = await temporary(), fake = fakePartners({ price: 20_000 });
    return runDealCollect(["run"], { dataDir, environment: async () => env, now: () => NOW, partners: fake.partners,
      fetch: async request => new URL(request.url).hostname === "www.algumon.com"
        ? new Response(hotDeals([posted])) : shortLinkTo(id => id)(request) });
  };
  expect(await run(14_900)).toMatchObject({ status: "no_action", reason: "not_enough_historical_low",
    dropReasons: { "algumon/selection/price_below_floor": 1 } });
  expect(await run(17_000)).toMatchObject({ status: "no_action", reason: "not_enough_historical_low",
    dropReasons: { "algumon/partners_match/deal_price_gone": 1 } });
  expect(await run(19_700)).toMatchObject({ status: "no_action", reason: "not_enough_historical_low",
    dropReasons: { "algumon/partners_match/deal_price_gone": 1 } });
  expect(await run(19_850)).toMatchObject({ status: "collected", products: 1, sourceCounts: { algumon: counts(1, 1, 1, 0) } });
});
test("a community title with an added size matches a shorter Coupang name only at the same price", async () => {
  const title = "크라운제과 참쌀 선과, 253g, 2개";
  const match = async (price: number) => {
    const query = partnersSearchKeyword(title);
    const fake = fakePartners({ idsByTitle: new Map([[query, "555"]]), names: new Map([[query, "크라운제과 참쌀 선과"]]), price: 16_000 });
    const drops: string[] = [];
    const product = await partnersDealProduct({ title, price, shop: "쿠팡", targetUrl: "https://www.algumon.com/n/d/1?v=a",
      postedAt: null, tags: [], community: "아카라이브", source: "algumon" },
    { api: fake.partners(), fetch: shortLinkTo(id => id), now: () => NOW, drop: (_source, _stage, reason) => drops.push(reason) });
    return { product: product?.productId, drops };
  };
  expect(await match(16_000)).toEqual({ product: "555", drops: [] });
  expect(await match(18_000)).toEqual({ product: undefined, drops: ["no_search_match"] });
});
test("retired discovery sources are not configurable", async () => {
  for (const source of ["lowchart", "fallcent", "algumon,lowchart"]) {
    expect(await runDealCollect(["run"], { dataDir: await temporary(), environment: async () => ({ ...env, SNS_DEAL_SOURCE: source }),
      now: () => NOW, fetch: async () => { throw new Error("unexpected HTTP"); }, partners: () => { throw new Error("unexpected Partners API"); } }))
      .toEqual({ status: "no_action", reason: "deal_source_unconfigured" });
  }
});
test("three qualifying products all posted this week do not end the run; it keeps searching for a fresh one", async () => {
  const dataDir = await temporary(), fake = fakePartners(), store = createNormalPostStore(dataDir, ACCOUNT.id);
  const at = new Date(NOW - 3_600_000).toISOString(), old = batch(ACCOUNT.id);
  expect(await store.lock()).toBe(true);
  try {
    await store.save({ id: "review-eunji-2026-11-15-abcdef123456", createdAt: at, kind: "normal", persona: "eunji",
      normalTheme: "coupang-deal", main: "posted deal", reply: "", images: [], links: [], status: "published",
      dealCandidate: { batchId: old.batchId, observedAt: old.observedAt, products: old.products } });
  } finally { await store.unlock(); }
  const result = await runDealCollect(["run"], { dataDir, environment: async () => env, now: () => NOW, partners: fake.partners,
    fetch: async request => new URL(request.url).hostname === "www.algumon.com"
      ? new Response(syntheticListing() + hotDeals([15_600])) : shortLinkTo(id => id)(request) });
  expect(result).toMatchObject({ status: "collected", products: 1, sourceCounts: { algumon: counts(4, 1, 1, 3) },
    dropReasons: { "algumon/selection/recently_used": 3 } });
  expect((await readDealBatch(dataDir, ACCOUNT.id))?.products.map(product => product.productId)).toEqual(["500"]);
});
test("saved batch observedAt never lags behind products discovered while the clock advances, including across KST midnight", async () => {
  const runAcross = async (startIso: string, advanceMs: number) => {
    const dataDir = await temporary(), fake = fakePartners();
    let clock = Date.parse(startIso);
    const result = await runDealCollect(["run"], {
      dataDir, environment: async () => env, now: () => clock, partners: fake.partners,
      fetch: async request => {
        if (new URL(request.url).hostname === "www.algumon.com") {
          clock += advanceMs;
          return new Response(hotDeals([15_600]));
        }
        clock += 500;
        return shortLinkTo(id => id)(request);
      },
    });
    return { result, saved: await readDealBatch(dataDir, ACCOUNT.id), state: JSON.parse(await readFile(join(dataDir, `deal-collection-${ACCOUNT.id}.json`), "utf8")) };
  };
  const daytime = await runAcross("2026-12-06T16:07:44.423+09:00", 3_000);
  expect(daytime.result).toMatchObject({ status: "collected", batchId: "deal-2026-12-06-1", products: 1 });
  expect(daytime.saved).not.toBeNull();
  const batchAt = Date.parse(daytime.saved!.observedAt);
  expect(batchAt).toBeGreaterThanOrEqual(Date.parse(daytime.saved!.products[0]!.observedAt));
  expect(selectDealProducts(daytime.saved!.products, [], batchAt).map(item => item.productId)).toEqual(["500"]);

  const midnight = await runAcross("2026-12-06T23:59:58.000+09:00", 4_000);
  expect(midnight.result).toMatchObject({ status: "collected", batchId: "deal-2026-12-07-1", products: 1 });
  expect(midnight.saved).toMatchObject({ batchId: "deal-2026-12-07-1" });
  expect(Date.parse(midnight.saved!.observedAt)).toBeGreaterThanOrEqual(Date.parse(midnight.saved!.products[0]!.observedAt));
  expect(midnight.state).toMatchObject({ day: "2026-12-07", number: 1 });

  // Before the midnight batch is exposed on disk, deal-collection already reserves the new KST day/number so a crash never reissues -1.
  const crashDir = await temporary(), crashFake = fakePartners();
  const collectionPath = join(crashDir, `deal-collection-${ACCOUNT.id}.json`), batchFile = `deal-candidates-${ACCOUNT.id}.json`;
  let clock = Date.parse("2026-12-06T23:59:58.000+09:00"), stateWhenBatchAppeared: { day?: string; number?: number } | null = null;
  const watcher = watch(crashDir, (_event, file) => {
    if (file?.toString() !== batchFile || stateWhenBatchAppeared !== null) return;
    stateWhenBatchAppeared = JSON.parse(readFileSync(collectionPath, "utf8")) as { day?: string; number?: number };
  });
  try {
    const first = await runDealCollect(["run"], {
      dataDir: crashDir, environment: async () => env, now: () => clock, partners: crashFake.partners,
      fetch: async request => {
        if (new URL(request.url).hostname === "www.algumon.com") { clock += 4_000; return new Response(hotDeals([15_600])); }
        clock += 500;
        return shortLinkTo(id => id)(request);
      },
    });
    expect(first).toMatchObject({ status: "collected", batchId: "deal-2026-12-07-1" });
  } finally { watcher.close(); }
  expect(stateWhenBatchAppeared).toMatchObject({ day: "2026-12-07", number: 1 });
  clock = Date.parse("2026-12-07T10:07:00.000+09:00");
  const next = await runDealCollect(["run"], {
    dataDir: crashDir, environment: async () => env, now: () => clock, partners: fakePartners().partners,
    fetch: async request => new URL(request.url).hostname === "www.algumon.com"
      ? new Response(hotDeals([15_600])) : shortLinkTo(id => id)(request),
  });
  expect(next).toMatchObject({ status: "collected", batchId: "deal-2026-12-07-2" });
});

test("algumon fetches high-price deals non-fatally, checks preferred electronics before ordinary items, and keeps the 2M cap for flagships", async () => {
  const root = await temporary(), searches: string[] = [];
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      return keyword === "LG 그램 노트북 16인치"
        ? [{ productId: "901", itemId: "100", price: 1_200_000, name: "LG전자 그램 노트북 16인치",
          imageUrl: "https://thumbnail.coupangcdn.com/901.jpg" }]
        : [];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const card = (title: string, price: number, href: string) =>
    `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="${href}"><span class="deal-title-text">${title}</span></a></h3><span class="deal-price-amount">${price.toLocaleString("en-US")}원</span></div>`;
  const result = await runDealCollect(["run"], {
    dataDir: root, environment: async () => ({ ...env, SNS_DEAL_MIN_PRICE: "5000" }), now: () => Date.parse("2026-11-15T11:37:00+09:00"),
    partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com") {
        if (url.search.includes("minPrice=50000")) return new Response("unavailable", { status: 503 });
        return new Response(card("생필품 일반", 10_000, "https://www.coupang.com/vp/products/801") +
          card("LG 그램 노트북 16인치", 1_200_000, "https://www.coupang.com/vp/products/901") +
          card("소니 무선 이어폰", 60_000, "https://www.coupang.com/vp/products/802"));
      }
      if (url.hostname === "link.coupang.com") {
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/901?itemId=100" } });
      }
      throw new Error(`unexpected ${request.url}`);
    },
  });
  expect(result).toMatchObject({ status: "collected", products: 1 });
  expect(searches).toEqual(["소니 무선 이어폰", "생필품 일반", "LG 그램 노트북 16인치", "802", "801"]);
  // The electronics cap applies to the product Coupang's row names, with no third-party category read.
  expect((await readDealBatch(root, ACCOUNT.id))?.products.map(product => [product.productId, product.salePrice]))
    .toEqual([["901", 1_200_000]]);
});

test("delayed :07 collection finishing at :12 allows the :37 refill without hitting the collection interval", async () => {
  const dataDir = await temporary(), fake = fakePartners();
  let now = Date.parse("2026-11-15T15:12:00+09:00");
  const run = (args: readonly string[], listingHtml: string) => runDealCollect(args, {
    dataDir, environment: async () => env, partners: fake.partners, now: () => now,
    fetch: async request => new URL(request.url).hostname === "www.algumon.com"
      ? new Response(listingHtml) : shortLinkTo(id => id)(request),
  });
  expect(await run(["run"], "")).toMatchObject({ status: "blocked", reason: "algumon_layout_changed" });
  now = Date.parse("2026-11-15T15:37:00+09:00");
  expect(await run(["run", "--refill"], syntheticListing())).toMatchObject({ status: "collected", products: 3 });
});

test("HTTP 403 puts a source into 6-hour backoff without stopping other sources, clears on recovery, and stays compatible with legacy state", async () => {
  const dataDir = await temporary(), statePath = join(dataDir, `deal-collection-${ACCOUNT.id}.json`);
  const multiEnv = { ...env, SNS_DEAL_SOURCE: "algumon,ruliweb,jirum" };
  // Legacy collection state without sourceBackoffUntil loads cleanly.
  await writeFile(statePath, JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-15", number: 1, attemptedAt: NOW - 30 * 60_000 }));
  let now = NOW, algumonCalls = 0, algumonStatus = 403;
  const fake = fakePartners();
  const ruliwebHtml = `<tr class="table_body"><td class="id">601</td><td class="subject"><a class="subject_link" href="/market/board/1020/read/601">[쿠팡] 상품 601 (15,600원/무료)</a></td><td class="recomd">3</td></tr>`;
  const ruliwebPostHtml = `<meta property="og:title" content="[쿠팡] 상품 601 (15,600원/무료)"/><div class="source_url"><a href="https://www.coupang.com/vp/products/601?itemId=100">https://www.coupang.com/vp/products/601?itemId=100</a></div>`;
  const jirumHtml = `<script>window.__RQ__.push(${JSON.stringify({ mutations: [], queries: [{ state: { data: { pages: [{ products: [
    { id: "1", title: "상품 601 15,600원", mallName: "쿠팡", isEnd: false, isHot: false, price: "15,600원", url: "https://arca.live/b/hotdeal/1" },
  ] }] } } }] })});</script>`;
  const run = (args: readonly string[] = ["run"]) => runDealCollect(args, {
    dataDir, environment: async () => multiEnv, now: () => now, partners: fake.partners,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com") {
        algumonCalls++;
        return algumonStatus === 403 ? new Response(null, { status: 403 }) : new Response(syntheticListing());
      }
      if (url.hostname === "bbs.ruliweb.com") {
        return new Response(url.pathname.includes("/read/601") ? ruliwebPostHtml : ruliwebHtml);
      }
      if (url.hostname === "jirum-alarm.com") return new Response(jirumHtml);
      return shortLinkTo(id => id)(request);
    },
  });
  expect(await run()).toMatchObject({ status: "collected", dropReasons: { "algumon/discovery/algumon_unavailable": 1 } });
  expect(algumonCalls).toBe(1);
  const saved1 = JSON.parse(await readFile(statePath, "utf8"));
  expect(saved1.sourceBackoffUntil?.algumon).toBe(now + 6 * 3_600_000);
  const callsAfterFirst = algumonCalls;
  now += 30 * 60_000;
  expect(await run()).toMatchObject({ status: "collected", dropReasons: { "algumon/discovery/source_backoff": 1 } });
  expect(algumonCalls).toBe(callsAfterFirst);
  now += 6 * 3_600_000;
  algumonStatus = 200;
  expect(await run()).toMatchObject({ status: "collected" });
  expect(algumonCalls).toBeGreaterThan(callsAfterFirst);
  const savedAfterRecovery = JSON.parse(await readFile(statePath, "utf8"));
  expect(savedAfterRecovery.sourceBackoffUntil).toBeUndefined();
});

test("tier 0 bulk/preferred and tier 1 preferred-price electronics interleave 1:1 ahead of >150k flagships", async () => {
  const dataDir = await temporary(), searches: string[] = [];
  let sent = 0;
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      if (sent++ >= 4) throw new PartnersApiError("partners_search_budget");
      if (keyword.includes("동원샘물")) {
        return [{ productId: "701", itemId: "100", price: 18_000, name: "동원샘물 무라벨 500ml 100개",
          imageUrl: "https://thumbnail.coupangcdn.com/701.jpg" }];
      }
      return [];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const card = (title: string, price: number, href: string) =>
    `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="${href}"><span class="deal-title-text">${title}</span></a></h3><span class="deal-price-amount">${price.toLocaleString("en-US")}원</span></div>`;
  const html = [
    card("삼성 SSD 1TB", 120_000, "https://www.algumon.com/n/d/1?v=a"),
    card("LG 모니터 27인치", 320_000, "https://www.algumon.com/n/d/2?v=a"),
    card("로지텍 마우스 G502", 79_000, "https://www.algumon.com/n/d/3?v=a"),
    card("에어팟 프로 2세대", 280_000, "https://www.algumon.com/n/d/4?v=a"),
    card("동원샘물 무라벨 500ml 100개", 18_000, "https://www.algumon.com/n/d/5?v=a"),
  ].join("");
  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => env, now: () => NOW, partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com") return new Response(html);
      if (url.hostname === "link.coupang.com") {
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/701?itemId=100" } });
      }
      throw new Error(`unexpected ${request.url}`);
    },
  });
  expect(result).toMatchObject({ status: "collected", products: 1 });
  expect(searches.slice(0, 3)).toEqual(["동원샘물 무라벨 500ml 100개", "삼성 SSD 1TB", "로지텍 마우스 G502"]);
});

test("a shortened Coupang search product name matches the full community title only at the matching price", async () => {
  const title = "코카콜라 오리지널 300ml 24개 1박스";
  const run = async (postedPrice: number) => {
    const drops: string[] = [];
    const api: CoupangPartnersApi = {
      search: async () => [{ productId: "555", itemId: "100", price: 19_650, name: "코카콜라 오리지널",
        imageUrl: "https://thumbnail.coupangcdn.com/555.jpg" }],
      deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
    };
    const found = await partnersDealProduct(
      { title, price: postedPrice, shop: "쿠팡", targetUrl: "https://jirum-alarm.com/deal/1",
        postedAt: null, tags: [], community: "펨코", source: "jirum" },
      { api, now: () => NOW, drop: (_source, _stage, reason) => drops.push(reason), fetch: shortLinkTo(id => id) },
    );
    return { product: found?.productId, drops };
  };
  expect(await run(19_650)).toEqual({ product: "555", drops: [] });
  expect(await run(22_000)).toEqual({ product: undefined, drops: ["no_search_match"] });
});

test("SNS_DEAL_SOURCE=goldbox reserves attemptedAt, collects electronics via categoryName without search, and blocks when unavailable", async () => {
  const dataDir = await temporary(), searches: string[] = [];
  const api: CoupangPartnersApi = {
    search: async keyword => { searches.push(keyword); return []; },
    goldbox: async () => [
      { productId: "901", itemId: "100", price: 1_200_000, name: "특수 전자제품 901",
        imageUrl: "https://thumbnail.coupangcdn.com/901.jpg", categoryName: "가전디지털", isRocket: true, isFreeShipping: true },
    ],
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "goldbox" }), now: () => NOW, partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "link.coupang.com")
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/901?itemId=100" } });
      throw new Error(`unexpected ${request.url}`);
    },
  });
  expect(result).toMatchObject({ status: "collected", products: 1, sourceCounts: { goldbox: counts(1, 1, 1, 0) } });
  expect(searches).toEqual([]);
  // Coupang's own Goldbox row states the category and delivery the card shows; it is no community post.
  const [stored] = (await readDealBatch(dataDir, ACCOUNT.id))!.products;
  expect(stored).toMatchObject({ source: "goldbox", categoryName: "가전디지털", isRocket: true, isFreeShipping: true });
  expect(Object.hasOwn(stored!, "community") || Object.hasOwn(stored!, "searchQuery")).toBe(false);
  const state = JSON.parse(await readFile(join(dataDir, `deal-collection-${ACCOUNT.id}.json`), "utf8"));
  expect(state.attemptedAt).toBe(NOW);

  // Without api.goldbox, explicit SNS_DEAL_SOURCE=goldbox blocks cleanly.
  const noGoldbox = await runDealCollect(["run"], {
    dataDir: await temporary(), environment: async () => ({ ...env, SNS_DEAL_SOURCE: "goldbox" }), now: () => NOW,
    partners: fakePartners().partners, fetch: async () => { throw new Error("unexpected HTTP"); },
  });
  expect(noGoldbox).toMatchObject({ status: "blocked", reason: "goldbox_unavailable",
    dropReasons: { "goldbox/discovery/goldbox_unavailable": 1 } });
});
