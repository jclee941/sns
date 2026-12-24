import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CoupangPartnersApi } from "../../../src/integrations/coupang-partners-api";
import { runDealCollect } from "../../../src/content/deal-collect-cli";
import { readDealBatch } from "../../../src/content/deal-source";
import { ACCOUNT, NOW, temporary } from "./fixture";

const env = {
  SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
  SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true", SNS_DEAL_SOURCE: "algumon",
};
const MINUTE = 60_000;
/** Partners always sells at 20,000 won, so a post listing 15,000 won is a deal that is already gone. */
const partners: CoupangPartnersApi = {
  search: async keyword => [{ productId: keyword, itemId: "100", price: 20000, name: `상품 ${keyword}`,
    imageUrl: `https://thumbnail.coupangcdn.com/${keyword}.jpg` }],
  deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
};
const card = (id: string, price: number, postedMinutesAgo?: number) =>
  `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.coupang.com/vp/products/${id}"><span class="deal-title-text">상품 ${id}</span></a></h3><span class="deal-price-amount">${price.toLocaleString("en-US")}원</span>${
    postedMinutesAgo === undefined ? "" : `<time datetime="${new Date(NOW - postedMinutesAgo * MINUTE).toISOString()}"></time>`}</div>`;
const listing = [card("123", 20_000, 30), card("456", 20_000, 120), card("789", 15_000, 300), card("321", 15_000)].join("");
const fetchWorld = async (request: Request) => {
  const url = new URL(request.url);
  if (url.hostname === "www.algumon.com") return new Response(listing);
  if (url.hostname === "link.coupang.com") return new Response(null, { status: 302,
    headers: { location: `https://www.coupang.com/vp/products/${url.pathname.split("/").at(-1)}?itemId=100` } });
  throw new Error("unexpected HTTP request");
};

test("per-source summary buckets the age of selected and gone candidates and old history entries still parse", async () => {
  const dataDir = await temporary(), path = join(dataDir, `deal-collection-${ACCOUNT.id}.json`);
  const legacy = { at: NOW - 2 * 3_600_000, status: "no_action", sourceCounts: {}, dropReasons: {} };
  await writeFile(path, JSON.stringify({ accountId: ACCOUNT.id, day: "2026-11-14", number: 1, attemptedAt: null, history: [legacy] }));
  const result = await runDealCollect(["run"], { dataDir, environment: async () => env, now: () => NOW, partners: () => partners,
    fetch: fetchWorld });
  const summary = { algumon: { discovered: 4, selected: 2, dropReasons: { deal_price_gone: 2 },
    selectedAge: { under_60: 1, "60_180": 1 }, goneAge: { over_180: 1, unknown: 1 } } };
  expect(result).toMatchObject({ status: "collected", products: 2, sourceSummary: summary });
  expect((await readDealBatch(dataDir, ACCOUNT.id))?.products.map(product => product.productId)).toEqual(["123", "456"]);
  const history = JSON.parse(await readFile(path, "utf8")).history;
  expect(history).toHaveLength(2);
  expect(history[0]).toEqual(legacy);
  expect(history[1]).toMatchObject({ status: "collected", sourceSummary: summary });
});

test("a run that selects nothing still reports the per-source drop reasons", async () => {
  const dataDir = await temporary();
  const result = await runDealCollect(["run"], { dataDir, environment: async () => env, now: () => NOW, partners: () => partners,
    fetch: async request => new URL(request.url).hostname === "www.algumon.com"
      ? new Response(card("789", 15_000, 90) + card("321", 15_000, 10)) : fetchWorld(request) });
  expect(result).toMatchObject({ status: "no_action", reason: "not_enough_historical_low", sourceSummary: { algumon: {
    discovered: 2, selected: 0, dropReasons: { deal_price_gone: 2 }, selectedAge: {}, goneAge: { "60_180": 1, under_60: 1 } } } });
});
