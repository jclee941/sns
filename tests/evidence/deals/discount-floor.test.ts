import { expect, test } from "bun:test";
import { PartnersApiError } from "../../../src/integrations/coupang-partners-api";
import type { CoupangPartnersApi } from "../../../src/integrations/coupang-partners-api";
import { dealCopy } from "../../../src/content/deal-card";
import { runDealCollect } from "../../../src/content/deal-collect-cli";
import { dealProductValid, readDealBatch } from "../../../src/content/deal-source";
import { ACCOUNT, legacyProduct, NOW, product, temporary } from "./fixture";

const env = {
  SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
  SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true", SNS_DEAL_SOURCE: "algumon",
};
const POSTED = 16000;
/** One community post at 16,000원 whose Coupang row now sells at `price`; no Lowchart page exists in this world. */
async function collect(price: number) {
  const dataDir = await temporary();
  const partners: CoupangPartnersApi = {
    search: async keyword => {
      // The post's cleaned title lists the row; any other search would spend a budget this world does not have.
      if (keyword !== "상품 123") throw new PartnersApiError("partners_search_budget");
      return [{ productId: "123", itemId: "100", price, name: "상품 123", imageUrl: "https://thumbnail.coupangcdn.com/123.jpg",
        isRocket: true, isFreeShipping: true }];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const result = await runDealCollect(["run"], { dataDir, environment: async () => env, now: () => NOW, partners: () => partners,
    fetch: async (request: Request) => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com") {
        return new Response(`<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.coupang.com/vp/products/123"><span class="deal-title-text">상품 123</span></a></h3><span class="deal-price-amount">${POSTED.toLocaleString("en-US")}원</span></div>`);
      }
      if (url.hostname === "link.coupang.com") {
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/123?itemId=100" } });
      }
      throw new Error(`unexpected HTTP request ${request.url}`);
    } });
  return { result, batch: await readDealBatch(dataDir, ACCOUNT.id) };
}

test.each([POSTED - 160, POSTED, POSTED + 160])("a community deal Coupang still sells within the posted tolerance is collected (%d원)", async price => {
  const { result, batch } = await collect(price);
  expect(result).toMatchObject({ status: "collected", products: 1 });
  expect(batch?.products).toEqual([expect.objectContaining({ productId: "123", salePrice: price, isRocket: true, isFreeShipping: true,
    searchQuery: "상품 123" })]);
  for (const key of ["priceHistory", "originalPrice", "discountRate", "optionName"]) expect(batch?.products[0]).not.toHaveProperty(key);
});

test("a Coupang price above the posted price and its tolerance means the deal ended", async () => {
  const { result, batch } = await collect(POSTED + 161);
  expect(result).toMatchObject({ status: "no_action", reason: "not_enough_historical_low",
    dropReasons: { "algumon/partners_match/deal_price_gone": 1 } });
  expect(batch).toBeNull();
});

test("a stored product with a sub-0.5% Lowchart saving renders without any percentage", () => {
  const stored = legacyProduct("123", { originalPrice: 10030, discountRate: 0,
    priceHistory: { ...legacyProduct().priceHistory!, average: 10030 } });
  const copy = dealCopy([stored], "deal-2026-11-15-1");
  expect(JSON.stringify(copy)).not.toMatch(/\d+%/u);
  expect(copy.slides[0]!.title).toBe("쿠팡 핫딜\n10,000원에 떴어");
  expect(copy.slides[1]!.body).toBe("쿠팡 판매가");
});

test("stored rates validate against the real saving and a sub-0.5% saving is never rounded up", () => {
  const history = { ...legacyProduct().priceHistory!, average: 10030 };
  const at = (rate: number) => legacyProduct("1", { originalPrice: 10030, discountRate: rate, priceHistory: history });
  expect(dealProductValid(at(0))).toBe(true);
  expect(dealProductValid(at(1))).toBe(false);
  expect(dealProductValid(legacyProduct())).toBe(true);
  expect(dealProductValid(legacyProduct("1", { discountRate: 49 }))).toBe(false);
  expect(dealProductValid(product())).toBe(true);
});
