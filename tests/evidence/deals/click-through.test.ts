import { expect, test } from "bun:test";
import { join } from "node:path";
import { dealCopy, dealSlideHtml, dealTextCopy, linkFirstDealReply } from "../../../src/content/deal-card";
import { dealDisplayOffer, dealUnitOffer } from "../../../src/content/deal-headline";
import { dealPriorityArm } from "../../../src/content/deal-priority";
import { readReplacementDealBatch } from "../../../src/content/deal-publication-policy";
import { atomicDealJson, dealBuyerPriority, dealCandidateValid, pinnedDealReplyValid, readDealBatch,
  saveDealBatch, selectDealProducts } from "../../../src/content/deal-source";
import { ACCOUNT, NOW, batch, product, temporary } from "./fixture";

const start = Date.parse("2026-12-17T00:00:00+09:00"), DAY = 86_400_000;
const noodles = product("1", { name: "농심 튀김우동 큰사발면 111g", categoryName: "식품", salePrice: 26260,
  searchQuery: "농심 튀김우동 큰사발면 111g 32개" });

test("one verified piece cost, pack, total and a practical split reach the cover and caption without repeating the price", () => {
  const copy = dealCopy([noodles], batch().batchId);
  expect(copy.slides[0]).toMatchObject({ title: "개당 약 821원", subtitle: "농심 튀김우동 큰사발면" });
  expect(copy.singleCover).toMatchObject({ pack: "111g × 32개", total: "26,260원" });
  expect(dealSlideHtml(copy, 1, "/background/1.png", "/sans.ttf")).toContain("<dd>개당 약 821원</dd>");
  expect(copy.caption.split("\n")[0]).toBe("광고 · 농심 튀김우동 큰사발면 개당 약 821원 · 111g × 32개 총 26260원");
  expect(copy.caption.split("\n")[1]).toContain("고정댓글");
  expect(copy.caption).toContain("4명이 나누면 한 사람당 8개씩이야.");
  expect(copy.caption.match(/821원|26260원/gu)).toHaveLength(2);
  expect(copy.caption).not.toMatch(/배송|https?:|최저가|할인율/u);
  expect(dealUnitOffer(noodles)?.unitPrice).toBe("100g당 약 23658원");
  expect(linkFirstDealReply(noodles)).toContain("111g × 32개 · 총 26260원 (개당 약 821원");
});

test("only unambiguous units are promoted, including sheet packs and food measures", () => {
  expect(dealDisplayOffer(product("2", { name: "물티슈 100매 10팩" }))).toMatchObject({ unitPrice: "매당 10원", pack: "100매입 × 10팩" });
  expect(dealDisplayOffer(product("3", { name: "크리넥스 화장지 30롤", salePrice: 18000 }))?.unitPrice).toBe("롤당 600원");
  expect(dealDisplayOffer(product("4", { name: "두유, 1L, 1개", categoryName: "식품" }))?.unitPrice).toBe("100ml당 1000원");
  expect(dealDisplayOffer(product("5", { name: "콜라, 350ml, 20캔" }))?.unitPrice).toBe("캔당 500원");
  expect(dealDisplayOffer({ ...noodles, searchQuery: "농심 튀김우동 큰사발면 120g 16개" })?.pieces).toBeUndefined();
  for (const name of ["모니터 1080p", "스마트 홈 카메라 144p", "삼성 인덕션 3구", "주방 혼합 세트 18개", "물티슈 50매 4팩 2개"]) {
    const p = product("5", { name });
    const copy = dealCopy([p], batch().batchId);
    expect(copy.singleCover?.pack).toBeUndefined();
    expect(copy.slides[0]!.title).toContain("10,000원");
    expect(dealSlideHtml(copy, 1, "/background/1.png", "/sans.ttf")).not.toContain("<dt>단가</dt>");
    expect(linkFirstDealReply(p)).not.toMatch(/당 (?:약 )?\d+원/u);
  }
});

test("reply validation rejects switched links, extra text and prices outside the verified offer", () => {
  const reply = linkFirstDealReply(noodles);
  for (const changed of [reply.replace(noodles.affiliateUrl, product("9").affiliateUrl), reply.replace("26260원", "20000원"),
    reply + "\n다른 문구", reply + " 다른 문구", reply.replace("농심", "https://example.org"), "\n" + reply])
    expect(pinnedDealReplyValid(changed, noodles)).toBe(false);
  const long = { ...noodles, affiliateUrl: noodles.affiliateUrl + "x".repeat(360) };
  const compact = linkFirstDealReply(long);
  expect(compact.length).toBeLessThanOrEqual(500);
  expect(compact.split("\n")[1]).toBe(long.affiliateUrl);
  expect(compact).toEndWith("총 26260원");
  expect(() => linkFirstDealReply({ ...long, affiliateUrl: long.affiliateUrl + "x".repeat(100) })).toThrow("invalid_deal_products");
});

test("the 16:00 trial balances each weekday twice per arm and ends on its own", () => {
  expect(dealPriorityArm(start - 1, 2)).toBeUndefined();
  expect(dealPriorityArm(start, 2)).toBe("focus");
  expect(dealPriorityArm(start + 28 * DAY - 1, 2)).toBe("standard");
  expect(dealPriorityArm(start + 28 * DAY, 2)).toBeUndefined();
  for (const slot of [1, 3, undefined]) expect(dealPriorityArm(start, slot)).toBeUndefined();
  for (let i = 0; i < 7; i++) {
    const arms = [0, 1, 2, 3].map(week => dealPriorityArm(start + (i + 7 * week) * DAY, 2));
    expect(arms.sort()).toEqual(["focus", "focus", "standard", "standard"]);
  }
});

test("familiar replenishable products win ties. Focus can precede heat, never eligibility, cooldown or source", () => {
  const hot = product("2", { name: "스텐 프라이팬", salePrice: 23000, communityHot: true });
  const generic = product("3", { name: "순면 물티슈 10팩", salePrice: 23000 });
  const branded = product("4", { name: "크리넥스 화장지 30롤", salePrice: 23000 });
  expect([hot, generic, branded, noodles].map(dealBuyerPriority)).toEqual([0, 1, 2, 2]);
  expect(dealBuyerPriority({ name: "로지텍 호환 마우스 패드" })).toBe(0);
  expect(dealBuyerPriority({ name: "로지텍 무선 마우스" })).toBe(1);
  expect(selectDealProducts([generic, branded], [], NOW)[0]).toEqual(branded);
  const choices = [hot, branded];
  expect(selectDealProducts(choices, [], NOW, undefined, { priorityArm: "standard" })[0]).toEqual(hot);
  const focus = { priorityArm: "focus" as const };
  expect(selectDealProducts(choices, [], NOW, undefined, focus)[0]).toEqual(branded);
  for (const patch of [{ source: "goldbox" as const }, { salePrice: 4999 }, { salePrice: 50001 },
    { categoryName: "유아용품" }, { observedAt: new Date(NOW - DAY).toISOString() }])
    expect(selectDealProducts([hot, { ...branded, ...patch }], [], NOW, undefined, focus)[0]).toEqual(hot);
  const history = [{ createdAt: new Date(NOW - DAY).toISOString(), dealCandidate: batch(ACCOUNT.id, { products: [generic] }) }];
  expect(selectDealProducts(choices, history, NOW, undefined, focus)[0]).toEqual(hot);
});

test("a price replacement retains the batch assignment. Wrong day, arm, slot and owner overrides cannot enter the trial", async () => {
  const dir = await temporary(), draftId = "review-eunji-2026-12-17-abcdef123456";
  const observedAt = new Date(start + 15 * 3_600_000).toISOString();
  const input = batch(ACCOUNT.id, { batchId: "deal-2026-12-17-1", observedAt, priorityArm: "focus",
    status: "consumed", draftId, products: [product("1", { observedAt }), product("2", { observedAt })] });
  await saveDealBatch(dir, input);
  await atomicDealJson(join(dir, "deal-coupang-checks", draftId + ".json"), { version: 1, draftId,
    contentHash: "a".repeat(64), at: observedAt, result: "changed", reasons: ["1:price_mismatch"], sources: ["2:coupang"] });
  const replacement = await readReplacementDealBatch(dir, ACCOUNT.id);
  expect(replacement).toMatchObject({ status: "available", priorityArm: "focus", products: [{ productId: "2" }] });
  const candidate = { ...replacement, requestId: "deal-auto-2026-12-17-s2-r2", pinnedReply: linkFirstDealReply(input.products[1]!) };
  expect(dealCandidateValid(candidate)).toBe(true);
  for (const requestId of ["deal-owner-2026-12-17-1", "deal-auto-2026-12-17-s3", "deal-auto-2026-12-18-s2"])
    expect(dealCandidateValid({ ...candidate, requestId })).toBe(false);
  expect(dealCandidateValid({ ...candidate, priorityArm: "standard" })).toBe(false);
  await saveDealBatch(dir, { ...input, priorityArm: "standard" });
  await expect(readDealBatch(dir, ACCOUNT.id)).rejects.toThrow("invalid_deal_batch");
  // Restore valid trial record and verify historical readability stays anchored to observedAt (independent of current wall clock).
  await saveDealBatch(dir, input);
  expect(await readDealBatch(dir, ACCOUNT.id)).toEqual(input);
});

test("pack-ambiguous beverage copy avoids generic margin tips and directs readers to check options in the pinned reply", () => {
  const coke = product("20", { source: "goldbox", community: undefined, categoryName: "식품",
    name: "코카콜라 오리지널", salePrice: 23430, isRocket: true, isFreeShipping: false });
  const card = dealCopy([coke], batch().batchId);
  const text = dealTextCopy([coke], batch().batchId);
  expect(card.caption).toContain("옵션마다 용량이랑 개수가 다르니까 고정댓글 링크에서 구성부터 확인해 봐.");
  expect(text.caption).toContain("옵션마다 용량이랑 개수가 다르니까 고정댓글 링크에서 구성부터 확인해 봐.");
  for (const caption of [card.caption, text.caption]) {
    expect(caption).not.toContain(",");
    expect(caption).not.toMatch(/https?:|최저가|할인율|뽐뿌|루리웹|커뮤니티/u);
  }
  expect(card.caption).not.toContain("배송비");
  expect(text.caption).not.toContain("배송비");
});
