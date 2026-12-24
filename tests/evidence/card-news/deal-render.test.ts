import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cleanDealName, dealCopy, dealFacts, dealSlideHtml, renderDealCards } from "../../../src/content/deal-card";
import { FONT, syntheticBackground } from "../card-news/fixture";
import { products } from "../deals/fixture";

test("deal images show Coupang's own delivery and facts with a long product name and never name a community", async () => {
  const items = products();
  items[0] = { ...items[0]!, name: "쿠팡 베이직 천연펄프 부드러운 프리미엄 3겹 롤 화장지, 30m, 30개입, 1개" };
  items[1] = { ...items[1]!, name: "코카콜라 제로, 355ml, 24개", source: "ruliweb", community: undefined, isFreeShipping: false };
  items[2] = { ...items[2]!, source: "goldbox", community: "골드박스", isRocket: false, isFreeShipping: false };
  const copy = dealCopy(items, "deal-2026-11-15-1");
  for (let index = 0; index <= 4; index++) {
    const html = dealSlideHtml(copy, index, `/background/${index}.png`, "/sans.ttf");
    // Owner 2026-12-10 ("뽐뿌핫딜 ㄴㄴ"): no card names the community or source that surfaced a deal.
    expect(html).not.toMatch(/뽐뿌|루리웹|커뮤니티|골드박스|알구몬|price-chart|low-tag|역대|평균|최고 /u);
    if (index === 0 || index === 4) continue;
    const facts = dealFacts(items[index - 1]!);
    expect(html).toContain('<dl class="deal-facts">');
    for (const fact of facts) expect(html).toContain(`<dt>${fact.label}</dt><dd>${fact.value}</dd>`);
    expect(facts.at(-1)).toEqual({ label: "가격 기준", value: "11월 15일" });
  }
  expect(dealFacts(items[1]!)).toEqual([{ label: "단가", value: "355ml당 약 417원" },
    { label: "가격 기준", value: "11월 15일" }]);
  const dealsDoc = await readFile(resolve(import.meta.dir, "../../../docs/coupang-deals.md"), "utf8");
  expect(dealsDoc).not.toMatch(/where the deal surfaced/iu);
  const communityDocLines = dealsDoc.split("\n").filter(line => /뽐뿌|루리웹|커뮤니티/u.test(line));
  expect(communityDocLines.every(line => /뽐뿌핫딜 ㄴㄴ|no card or caption names the community|stored `community` is evidence only/u.test(line))).toBe(true);
  expect(copy.slides.slice(1, 4).map(slide => [slide.body, slide.highlight])).toEqual([
    ["로켓배송 · 무료배송", "로켓배송 · 무료배송"], ["로켓배송", "로켓배송"], ["쿠팡 판매가", "쿠팡 판매가"]]);
  const recap = dealSlideHtml(copy, 4, "/background/5.png", "/sans.ttf");
  expect(recap.match(/class="recap-delivery"/gu)).toHaveLength(2);
  expect(recap).toContain("word-break:keep-all");
  const coverHtml = dealSlideHtml(copy, 0, "/background/0.png", "/sans.ttf");
  expect(coverHtml).toContain("--accent:#d94326");
  expect(coverHtml).toContain('<div class="cover-photo-frame">');
  expect(coverHtml).toContain('<p class="dek">');
  const prodHtml = dealSlideHtml(copy, 1, "/background/1.png", "/sans.ttf");
  expect(prodHtml).toContain("justify-content:center");
  expect(cleanDealName({ name: "[로켓프레시] 키루에 수납 정리함 정리함, 1개" })).toBe("키루에 수납 정리함");
  expect(cleanDealName({ name: "연말재고할인특가이벤트 긱스타 조립PC 데스크탑 (무료배송), 1개" })).toBe("긱스타 조립PC 데스크탑");
  expect(cleanDealName({ name: "[단독특가] 앤커 무선 이어폰, 1개" })).toBe("앤커 무선 이어폰");
  const images = await renderDealCards(copy, Array.from({ length: 5 }, (_, index) => syntheticBackground(index)),
    FONT,
    { editionDate: "2026.11.17", accountHandle: "demo_acct" });
  expect(images).toHaveLength(5);
  for (const [index, bytes] of images.entries()) {
    const metadata = await new Bun.Image(bytes).metadata();
    expect([metadata.width, metadata.height]).toEqual([1080, 1350]);
    if (process.env.SNS_DEAL_SAMPLE_DIR) {
      await mkdir(process.env.SNS_DEAL_SAMPLE_DIR, { recursive: true });
      await Bun.write(join(process.env.SNS_DEAL_SAMPLE_DIR, `test-${index + 1}.png`), bytes);
    }
  }
}, 120_000);
test.each([1, 2])("a card with %i hot deal(s) renders its own cover grid, product slides and recap", async count => {
  const copy = dealCopy(products().slice(0, count), "deal-2026-11-15-1");
  const images = await renderDealCards(copy, Array.from({ length: count + 2 }, (_, index) => syntheticBackground(index)),
    FONT, { editionDate: "2026.11.17", accountHandle: "demo_acct" });
  expect(images).toHaveLength(count + 2);
  for (const [index, bytes] of images.entries()) {
    if (process.env.SNS_DEAL_SAMPLE_DIR) await Bun.write(join(process.env.SNS_DEAL_SAMPLE_DIR, `count${count}-${index + 1}.png`), bytes);
  }
}, 120_000);
test("a three-product cover fits seven-digit electronics prices on its narrow tiles", async () => {
  const names = ["소니 WH-1000XM6 헤드폰, 1개", "LG전자 그램 노트북 16인치, 512GB, 1개", "삼성전자 오디세이 G7 모니터, 1개"];
  const prices = [459_000, 1_990_000, 1_290_000];
  const items = products().map((product, index) => ({ ...product, name: names[index]!, salePrice: prices[index]! }));
  const copy = dealCopy(items, "deal-2026-11-15-1");
  expect(copy.slides[0]).toMatchObject({ title: "전자기기 핫딜 3개\n같이 떴어" });
  const images = await renderDealCards(copy, Array.from({ length: 5 }, (_, index) => syntheticBackground(index)),
    FONT, { editionDate: "2026.11.17", accountHandle: "demo_acct" });
  expect(images).toHaveLength(5);
  if (process.env.SNS_DEAL_SAMPLE_DIR) {
    for (const [index, bytes] of images.entries()) await Bun.write(join(process.env.SNS_DEAL_SAMPLE_DIR, `electronics-${index + 1}.png`), bytes);
  }
  // One product hero: unit price, delivery, subtitle dek, and seven-digit price/recap render cleanly without overlap.
  const singleHero = dealCopy([{
    ...items[1]!, name: "LG전자 그램 프로 360 노트북 16인치 울트라 슬림, 512GB, 1개",
    isRocket: true, isFreeShipping: true,
  }], "deal-2026-11-15-1");
  expect(singleHero.slides).toHaveLength(3);
  const singleImages = await renderDealCards(singleHero, Array.from({ length: 3 }, (_, index) => syntheticBackground(index)),
    FONT, { editionDate: "2026.11.17", accountHandle: "demo_acct" });
  expect(singleImages).toHaveLength(3);
  if (process.env.SNS_DEAL_SAMPLE_DIR) {
    for (const [index, bytes] of singleImages.entries())
      await Bun.write(join(process.env.SNS_DEAL_SAMPLE_DIR, `electronics-single-${index + 1}.png`), bytes);
  }
  const bulkSingle = dealCopy([{
    ...products()[0]!, name: "코카콜라 제로, 355ml, 24개", salePrice: 15_900,
    isRocket: true, isFreeShipping: true,
  }], "deal-2026-12-15-1");
  const bulkSingleImages = await renderDealCards(bulkSingle, Array.from({ length: 3 }, (_, index) => syntheticBackground(index)),
    FONT, { editionDate: "2026.12.15", accountHandle: "demo_acct" });
  expect(bulkSingleImages).toHaveLength(3);
  const singleCoverHtml = dealSlideHtml(bulkSingle, 0, "/background/0.png", "/sans.ttf");
  const singleClosingHtml = dealSlideHtml(bulkSingle, 2, "/background/2.png", "/sans.ttf");
  expect(singleCoverHtml).not.toContain('class="cover-no"');
  expect(singleCoverHtml).toContain('<h1><mark>개당 약 663원</mark></h1>');
  expect(singleCoverHtml).toContain('355ml × 24개 · 총 <strong>15,900원</strong>');
  expect(singleCoverHtml).toContain('<strong class="cover-chip-main">구매 링크는 고정댓글에</strong>');
  expect(singleCoverHtml).toContain('<span class="cover-chip-sub">로켓배송 · 무료배송</span>');
  expect(singleClosingHtml).not.toContain('class="recap-no"');
  if (process.env.SNS_DEAL_SAMPLE_DIR) {
    for (const [index, bytes] of bulkSingleImages.entries())
      await Bun.write(join(process.env.SNS_DEAL_SAMPLE_DIR, `bulk-single-${index + 1}.png`), bytes);
  }
}, 120_000);
