import { expect, test } from "bun:test";
import { dealCopy } from "../../../src/content/deal-card";
import { dealHeadlineProduct, dealUnitOffer } from "../../../src/content/deal-headline";
import { legacyProduct, product } from "./fixture";

const batch = "deal-2026-11-30-1";
const clock = (day: number) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T00:00:00+09:00`);
// The 2026-12-01..04 trial ran on Lowchart-referenced products whose exact option name came from Lowchart.
const hero = legacyProduct("456", { name: "배스킨라빈스 피스타치오 크림 모찌 파이 12p", optionName: "배스킨라빈스 피스타치오 크림 모찌 파이 12p, 264g, 1개",
  productUrl: "https://www.coupang.com/vp/products/456?itemId=100", salePrice: 9900, discountRate: 51 });
const items = [hero, legacyProduct("123")];
const subject = "광고 · 배스킨라빈스 피스타치오 크림 모찌 파이 12개 9900원. 개당 825원.";

test("only the first line alternates over four KST dates, using the control's same lead product", () => {
  const baseline = dealCopy(items, batch);
  // The trial observations still name the trial-era hero by its largest Lowchart saving; cards lead with the selection order.
  expect(dealHeadlineProduct([...items].reverse())?.productId).toBe(hero.productId);
  const baselineLines = baseline.caption.split("\n");
  expect(baselineLines[0]).toBe("광고 · 배스킨라빈스 피스타치오 크림 모찌 파이 12개 9900원 (개당 825원) 외 1개 떴어.");
  for (let day = 1; day <= 4; day++) {
    const treatment = day % 2 === 0;
    const copy = dealCopy(items, batch, clock(day));
    expect(copy.headlineVariant).toBe(treatment ? "B" : "A");
    expect(copy.caption.split("\n")).toEqual([treatment ? subject : baselineLines[0], ...baselineLines.slice(1)]);
    expect(copy.slides).toEqual(baseline.slides);
  }
  expect(dealCopy(items, batch, clock(1) - 1)).toEqual(baseline);
  expect(dealCopy(items, batch, clock(5))).toEqual(baseline);
  expect(dealCopy(items, batch, clock(15))).toEqual(baseline);
});

test.each([
  ["과자 12p, 264g, 3개", "과자 12개입 × 3팩 9900원. 개당 275원."],
  ["과자 12p (냉동), 264g, 1개", "과자 12개 9900원. 개당 825원."],
  ["우유, 1L, 12개", "우유 1L × 12개 9900원. 1L당 825원."],
  ["제로콜라, 355ml, 24캔", "제로콜라 355ml × 24캔 9900원. 캔당 약 413원."],
  ["원두, 1.5kg, 1개", "원두 1.5kg 9900원. 100g당 660원."],
  ["물티슈, 30매입, 1팩", "물티슈 30매 9900원. 매당 330원."],
])("B computes a unit from the exact package %s", (optionName, line) => {
  const copy = dealCopy([{ ...hero, optionName }], batch, clock(2));
  expect(copy.headlineVariant).toBe("B");
  expect(copy.caption.split("\n")[0]).toBe("광고 · " + line);
});

test.each([
  "더미식 유니자장면 297g, 4개",
  "더미식 유니자장면 297g, 297g, 4개",
])("the verified label includes a trailing SKU measure once with the actual pack count (%s)", optionName => {
  expect(dealUnitOffer({ ...hero, optionName, salePrice: 8700 })).toEqual({
    label: "더미식 유니자장면 297g × 4개",
    item: "더미식 유니자장면 297g × 4개 8700원", unitPrice: "297g당 2175원",
  });
});

test.each([undefined, "과자 12p, 1개, 2개", "과자 12p, 2세트+사은품", "세제, 500ml, 1L, 3개", "감귤, 6개, 1.2kg",
  "커피, 0g, 3개", "과자 총 12p, 2개", "과자, 1 2개", "과자 6개입 12p, 1개", "생수, 500ml, 0개", "과자 12p, 1박스 또는 2박스",
  "우유 200ml, 400ml, 4개", "우유 200ml, 4개, 200ml", "우유 200ml, 200ml, 200ml, 4개",
  "유니자장면 총 297g, 4개", "유니자장면 총중량 297g, 4개",
])("both arms keep the original copy and exclude an unconfirmed or ambiguous offer (%s)", optionName => {
  const products = [{ ...hero, optionName }], baseline = dealCopy(products, batch);
  for (const [day, expected] of [[1, "A_skipped"], [2, "B_skipped"]] as const) {
    const copy = dealCopy(products, batch, clock(day));
    expect(copy.headlineVariant).toBe(expected);
    expect(copy.caption).toBe(baseline.caption);
  }
});

test("newer products take quantities from Coupang's own row name; an older product without a Lowchart option offers none", () => {
  expect(dealUnitOffer(product("1", { name: "과자 12p, 264g, 3개", salePrice: 9900 }))).toEqual({
    label: "과자 12개입 × 3팩", item: "과자 12개입 × 3팩 9900원", unitPrice: "개당 275원" });
  expect(dealUnitOffer(product("2", { name: "과자 12p, 264g, 3개", itemId: undefined }))).toBeUndefined();
  expect(dealUnitOffer(legacyProduct("3", { name: "과자 12p, 264g, 3개" }))).toBeUndefined();
  // Collected before Lowchart (2026-11-25): no history, but a stored list price marks it older than Coupang-row names.
  expect(dealUnitOffer(legacyProduct("4", { name: "과자 12p, 264g, 3개", priceHistory: undefined }))).toBeUndefined();
  // A display resolution is no piece count.
  for (const name of ["샤오미 스마트 홈캠, 1080p, 1개", "벤큐 모니터 FHD 1080p", "웹캠 720P"])
    expect(dealUnitOffer(product("5", { name }))).toBeUndefined();
});

test("space-separated packs, & names, 구 counts, and compatible community searchQuery supply verified unit offers", () => {
  expect(dealUnitOffer(product("10", { name: "코카콜라 제로 355ml 24캔", salePrice: 9900 }))).toEqual({
    label: "코카콜라 제로 355ml × 24캔", item: "코카콜라 제로 355ml × 24캔 9900원", unitPrice: "캔당 약 413원",
  });
  expect(dealUnitOffer(product("11", { name: "크리넥스 3겹 화장지 30롤", salePrice: 18000 }))).toEqual({
    label: "크리넥스 3겹 화장지 30롤", item: "크리넥스 3겹 화장지 30롤 18000원", unitPrice: "롤당 600원",
  });
  expect(dealUnitOffer(product("12", { name: "실바트 인덕션 벨리나 단조 티타늄 IH 냄비 세트 3개", salePrice: 111000 }))).toEqual({
    label: "실바트 인덕션 벨리나 단조 티타늄 IH 냄비 세트 3개",
    item: "실바트 인덕션 벨리나 단조 티타늄 IH 냄비 세트 3개 111000원", unitPrice: "개당 37000원",
  });
  expect(dealUnitOffer(product("13", { name: "롯데제과 퀘이커 마시는오트밀 오트&그레인, 50g, 20개", salePrice: 29080 }))).toEqual({
    label: "롯데제과 퀘이커 마시는오트밀 오트&그레인 50g × 20개",
    item: "롯데제과 퀘이커 마시는오트밀 오트&그레인 50g × 20개 29080원", unitPrice: "50g당 1454원",
  });
  expect(dealUnitOffer(product("14", { name: "구운계란, 60구", salePrice: 24000 }))).toEqual({
    label: "구운계란 60구", item: "구운계란 60구 24000원", unitPrice: "구당 400원",
  });
  expect(dealUnitOffer(product("15", { name: "구운계란, 30구, 2개", salePrice: 24000 }))).toEqual({
    label: "구운계란 30구 × 2팩", item: "구운계란 30구 × 2팩 24000원", unitPrice: "구당 400원",
  });
  // Live Partners rows like "쿠크다스 케이크 과자" omit pack details that the compatible searchQuery carried.
  expect(dealUnitOffer(product("16", {
    name: "쿠크다스 케이크 과자", salePrice: 16660, source: "ruliweb",
    searchQuery: "쿠크다스 케이크 과자 77g 15개",
  }))).toEqual({
    label: "쿠크다스 케이크 과자 77g × 15개",
    item: "쿠크다스 케이크 과자 77g × 15개 16660원", unitPrice: "77g당 약 1111원",
  });
  // Goldbox, owner, and rows that already state a pack never borrow quantities from searchQuery.
  expect(dealUnitOffer(product("17", {
    name: "쿠크다스 케이크 과자", salePrice: 16660, source: "goldbox",
    searchQuery: "쿠크다스 케이크 과자 77g 15개",
  }))).toBeUndefined();
  expect(dealUnitOffer(product("18", {
    name: "쿠크다스 케이크 과자, 1개, 2개", salePrice: 16660, source: "algumon",
    searchQuery: "쿠크다스 케이크 과자 77g 15개",
  }))).toBeUndefined();
  expect(dealUnitOffer(product("19", {
    name: "제이피농장 구운계란, 1개, 60구", salePrice: 23800, source: "algumon",
    searchQuery: "구운계란 60구",
  }))).toBeUndefined();
  // When Coupang's row states size without pack count, compatible community searchQuery supplies the verified count and unit price.
  expect(dealUnitOffer(product("20", {
    name: "농심 사리곰탕면 컵라면 큰사발 111g", salePrice: 13940, source: "jirum",
    searchQuery: "농심 사리곰탕면 컵라면 큰사발 111g 15개",
  }))).toEqual({
    label: "농심 사리곰탕면 컵라면 큰사발 111g × 15개",
    item: "농심 사리곰탕면 컵라면 큰사발 111g × 15개 13940원",
    unitPrice: "111g당 약 929원",
  });
});
