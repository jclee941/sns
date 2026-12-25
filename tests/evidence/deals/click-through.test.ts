import { expect, test } from "bun:test";
import { join } from "node:path";
import { dealCopy, dealSlideHtml, dealTextCopy, linkFirstDealReply } from "../../../src/content/deal-card";
import { dealDisplayOffer, dealUnitOffer } from "../../../src/content/deal-headline";
import { DEAL_PRIORITY_HISTORICAL_DAYS, dealPriorityArm, historicalDealPriorityArm } from "../../../src/content/deal-priority";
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

test("only unambiguous units are promoted, including sheet packs, real Coupang pack formats and food measures", () => {
  expect(dealDisplayOffer(product("2", { name: "물티슈 100매 10팩" }))).toMatchObject({ unitPrice: "매당 10원", pack: "100매입 × 10팩" });
  expect(dealDisplayOffer(product("3", { name: "크리넥스 화장지 30롤", salePrice: 18000 }))?.unitPrice).toBe("롤당 600원");
  expect(dealDisplayOffer(product("4", { name: "두유, 1L, 1개", categoryName: "식품" }))?.unitPrice).toBe("100ml당 1000원");
  expect(dealDisplayOffer(product("5", { name: "콜라, 350ml, 20캔" }))?.unitPrice).toBe("캔당 500원");
  expect(dealDisplayOffer({ ...noodles, searchQuery: "농심 튀김우동 큰사발면 120g 16개" })?.pieces).toBeUndefined();

  // Real-world Coupang titles: roll length (30m), trailing ", 1개"/1팩/1박스, multiplication (x/×/*),
  // descriptor options (향/리필/뚱캔), inline sizes before packaging descriptors, 입 units, and >48-char SEO titles.
  expect(dealDisplayOffer(product("30", {
    name: "깨끗한나라 촉앤감 시그니처 쉬폰 천연펄프 3겹 고급롤화장지 30m 30롤", salePrice: 18000,
  }))).toMatchObject({ unitPrice: "롤당 600원", pack: "30롤", pieces: { count: 30, unit: "롤" } });
  expect(dealDisplayOffer(product("31", {
    name: "깨끗한나라 촉앤감 시그니처 쉬폰 천연펄프 3겹 고급롤화장지, 30m, 30롤, 1팩", salePrice: 18000,
  }))).toMatchObject({ unitPrice: "롤당 600원", pack: "30롤", pieces: { count: 30, unit: "롤" } });
  expect(dealDisplayOffer(product("32", {
    name: "깨끗한나라 촉앤감 시그니처 쉬폰 천연펄프 3겹 고급롤화장지, 30m, 30롤, 2팩", salePrice: 36000,
  }))).toMatchObject({ unitPrice: "롤당 600원", pack: "30롤 × 2팩", pieces: { count: 60, unit: "롤" } });
  expect(dealDisplayOffer(product("33", {
    name: "팔도 밥알없는 비락식혜 175ml 60개", salePrice: 24000,
  }))).toMatchObject({ unitPrice: "개당 400원", pack: "175ml × 60개", pieces: { count: 60, unit: "개" } });
  expect(dealDisplayOffer(product("34", {
    name: "팔도 밥알없는 비락식혜 175ml 60개, 1개", salePrice: 24000,
  }))).toMatchObject({ unitPrice: "개당 400원", pack: "175ml × 60개", pieces: { count: 60, unit: "개" } });
  expect(dealDisplayOffer(product("35", {
    name: "코카콜라 오리지널 (뚱캔), 350ml, 24캔, 1박스", salePrice: 16800,
  }))).toMatchObject({ unitPrice: "캔당 700원", pack: "350ml × 24캔", pieces: { count: 24, unit: "캔" } });
  expect(dealDisplayOffer(product("36", {
    name: "다우니 초고농축 섬유유연제 실내건조, 프레시클린향, 1L, 3개", salePrice: 15000,
  }))).toMatchObject({ unitPrice: "개당 5000원", pack: "1L × 3개", pieces: { count: 3, unit: "개" } });
  expect(dealDisplayOffer(product("37", {
    name: "다우니 초고농축 섬유유연제 실내건조 1L 리필, 3개", salePrice: 15000,
  }))).toMatchObject({ unitPrice: "개당 5000원", pack: "1L × 3개", pieces: { count: 3, unit: "개" } });
  expect(dealDisplayOffer(product("38", {
    name: "오리온 초코파이 12개 x 2박스", salePrice: 12000,
  }))).toMatchObject({ unitPrice: "개당 500원", pack: "12개 × 2박스", pieces: { count: 24, unit: "개" } });
  expect(dealDisplayOffer(product("39", {
    name: "100% 천연펄프 코디 순수 시그니처 3겹 데코 두루마리 롤화장지 대용량 30m 30롤 x 2팩", salePrice: 30000,
  }))).toMatchObject({ unitPrice: "롤당 500원", pack: "30롤 × 2팩", pieces: { count: 60, unit: "롤" } });
  expect(dealDisplayOffer(product("40", {
    name: "동서 카누 마일드 로스트 아메리카노 미니 100입, 2박스", salePrice: 30000,
  }))).toMatchObject({ unitPrice: "개당 150원", pack: "100개입 × 2박스", pieces: { count: 200, unit: "개" } });
  // Community searchQuery fallback still works when the Partners title is >48 chars or carries benign parens.
  expect(dealDisplayOffer(product("41", {
    name: "깨끗한나라 촉앤감 시그니처 쉬폰 천연펄프 3겹 고급 두루마리 롤화장지 (무향)",
    salePrice: 18000, source: "ruliweb",
    searchQuery: "깨끗한나라 촉앤감 시그니처 화장지 30m 30롤",
  }))).toMatchObject({ unitPrice: "롤당 600원", pack: "30롤", pieces: { count: 30, unit: "롤" } });

  // P2 regressions: x 1, length x count, and 1++ beef grade must neither leak stray tokens nor fail closed wrongly.
  expect(dealDisplayOffer(product("42", {
    name: "코카콜라 355ml x 1", categoryName: "식품", salePrice: 1500,
  }))).toMatchObject({ name: "코카콜라", pack: "355ml", unitPrice: "100ml당 약 423원" });
  expect(dealDisplayOffer(product("43", {
    name: "고속충전 USB-C 케이블 2m x 3개", salePrice: 12000,
  }))).toMatchObject({ name: "고속충전 USB-C 케이블 2m", pack: "3개", unitPrice: "개당 4000원", pieces: { count: 3, unit: "개" } });
  expect(dealDisplayOffer(product("44", {
    name: "한우 1++ 등심 500g", categoryName: "식품", salePrice: 35000,
  }))).toMatchObject({ name: "한우 1++ 등심", pack: "500g", unitPrice: "100g당 7000원" });

  for (const name of [
    "모니터 1080p", "스마트 홈 카메라 144p", "삼성 인덕션 3구", "주방 혼합 세트 18개",
    "물티슈 50매 4팩 2개", "과자 12개 택1", "스텐 냄비 3종", "세제 1L 본품+리필",
    "과자 1+1 24개", "과자, 1 2개", "유니자장면 총 297g, 4개", "감귤, 6개, 1.2kg",
    "쿠크다스 케이크 과자, 1개, 2개", "제이피농장 구운계란, 1개, 60구", "필립스 에어프라이어 6.2L",
    "주방 매트 200 x 150", "과자 12 x", "케이블 2m x", "코카콜라 355ml x 1.5",
    // P1 regressions: non-adjacent counts in the same title and mixed 본품+리필 bundles must never multiply.
    "다우니 본품 2병 리필 3팩", "케라시스 샴푸 2통 린스 2개",
    "비비고 만두 2봉 김치만두 3팩", "다우니 1L 본품 2개 리필 2팩",
    "다우니 본품 리필, 1L, 2개",
  ]) {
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

test("the 16:00 priority trial spans 8 KST days (Dec 17-24), ends Dec 25+, and keeps historical assignments valid", () => {
  expect(dealPriorityArm(start - 1, 2)).toBeUndefined();
  expect(dealPriorityArm(start, 2)).toBe("focus");
  expect(dealPriorityArm(start + 8 * DAY - 1, 2)).toBe("standard");
  expect(dealPriorityArm(start + 8 * DAY, 2)).toBeUndefined();
  for (const slot of [1, 3, undefined]) expect(dealPriorityArm(start, slot)).toBeUndefined();
  const arms = Array.from({ length: 8 }, (_, day) => dealPriorityArm(start + day * DAY, 2));
  expect(arms.filter(arm => arm === "focus")).toHaveLength(4);
  expect(arms.filter(arm => arm === "standard")).toHaveLength(4);
  // Historical validator still recognizes records persisted on 2026-12-25 before rollout (original 28-day window).
  expect(DEAL_PRIORITY_HISTORICAL_DAYS).toBe(28);
  expect(historicalDealPriorityArm(Date.parse("2026-12-25T15:59:00+09:00"), 2)).toBe("focus");
  expect(historicalDealPriorityArm(start + DEAL_PRIORITY_HISTORICAL_DAYS * DAY - 1, 2)).toBe("standard");
  expect(historicalDealPriorityArm(start + DEAL_PRIORITY_HISTORICAL_DAYS * DAY, 2)).toBeUndefined();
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
  for (const patch of [{ source: "goldbox" as const }, { salePrice: 14999 }, { salePrice: 100001 },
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
  // Pre-rollout 2026-12-25 records saved under the original 14d/28d windows remain valid after early trial end.
  const dec25s1At = "2026-12-25T03:00:00.000Z"; // 12:00 KST
  const dec25s2At = "2026-12-25T06:59:00.000Z"; // 15:59 KST
  const dec25Batch = batch(ACCOUNT.id, { batchId: "deal-2026-12-25-2", observedAt: dec25s2At, priorityArm: "focus",
    products: [product("25", { observedAt: dec25s2At })] });
  await saveDealBatch(dir, dec25Batch);
  expect(await readDealBatch(dir, ACCOUNT.id)).toEqual(dec25Batch);
  expect(dealCandidateValid({ batchId: "deal-2026-12-25-1", observedAt: dec25s1At, requestId: "deal-auto-2026-12-25-s1",
    formatArm: "card", products: [product("26", { observedAt: dec25s1At })],
    pinnedReply: linkFirstDealReply(product("26", { observedAt: dec25s1At })) })).toBe(true);
  expect(dealCandidateValid({ batchId: "deal-2026-12-25-2", observedAt: dec25s2At, requestId: "deal-auto-2026-12-25-s2",
    priorityArm: "focus", products: [product("25", { observedAt: dec25s2At })],
    pinnedReply: linkFirstDealReply(product("25", { observedAt: dec25s2At })) })).toBe(true);
});

test("pack-ambiguous beverage copy avoids generic margin tips and keeps pinned-reply pointer deduplicated", () => {
  const coke = product("20", { source: "goldbox", community: undefined, categoryName: "식품",
    name: "코카콜라 오리지널", salePrice: 23430, isRocket: true, isFreeShipping: false });
  const card = dealCopy([coke], batch().batchId);
  const text = dealTextCopy([coke], batch().batchId);
  expect(card.caption).toContain("옵션마다 용량이랑 개수가 다르니까 평소 마시던 구성이랑 맞는지부터 확인해 봐.");
  expect(text.caption).toContain("옵션마다 용량이랑 개수가 다르니까 평소 마시던 구성이랑 맞는지부터 확인해 봐.");
  for (const caption of [card.caption, text.caption]) {
    expect(caption.match(/고정댓글/gu)).toHaveLength(1);
    expect(caption).not.toContain(",");
    expect(caption).not.toMatch(/https?:|최저가|할인율|뽐뿌|루리웹|커뮤니티/u);
  }
  expect(card.caption).not.toContain("배송비");
  expect(text.caption).not.toContain("배송비");
});

test("conversion-focused buying reasons ground in verified pack, delivery and category while upholding all copy invariants", () => {
  const cases = [
    product("51", { name: "다우니 초고농축 섬유유연제 실내건조, 1L, 3개", salePrice: 15900, categoryName: "생활용품" }),
    product("52", { name: "로지텍 MX 마스터 3S 무선 마우스", salePrice: 99000, categoryName: "가전디지털" }),
    product("53", { name: "원목 데스크 트레이", salePrice: 19900, isRocket: true, isFreeShipping: true }),
    product("54", { name: "수입 원목 도마", salePrice: 24900, isRocket: false, isFreeShipping: false }),
  ];
  for (const item of cases) {
    const copy = dealCopy([item], batch().batchId);
    const lines = copy.caption.split("\n");
    expect(lines[0]).toStartWith("광고 · ");
    expect(copy.caption.match(/고정댓글/gu)).toHaveLength(1);
    expect(copy.caption).not.toContain("옵션에 따라 가격 차이가 크니까");
    expect(copy.caption).not.toContain(",");
    expect(copy.caption).not.toMatch(/link\.coupang\.com|https?:|뽐뿌|루리웹|아카|커뮤니티|최저가|역대가|할인율|평균|절약/u);
    expect([...copy.caption].length).toBeLessThanOrEqual(500);
    const reply = linkFirstDealReply(item);
    expect(reply.split("\n")).toHaveLength(3);
    expect(pinnedDealReplyValid(reply, item)).toBe(true);
  }
  const detergentCaption = dealCopy([cases[0]!], batch().batchId).caption;
  expect(detergentCaption).toStartWith("광고 · 다우니 초고농축 섬유유연제 실내건조 개당 5300원 · 1L × 3개 총 15900원");
  expect(detergentCaption).toContain("1L × 3개 기준이라");
  expect(dealCopy([cases[2]!], batch().batchId).caption).toContain("로켓배송에 무료배송");
  expect(dealCopy([cases[3]!], batch().batchId).caption).not.toMatch(/로켓배송|무료배송/u);
});
