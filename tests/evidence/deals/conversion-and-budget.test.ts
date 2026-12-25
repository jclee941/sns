import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEAL_ELECTRONICS_CLOSING_QUESTIONS, DEAL_FOOD_CLOSING_QUESTIONS, DEAL_LIVING_CLOSING_QUESTIONS,
  DEAL_SINGLE_POINTERS, dealCopy } from "../../../src/content/deal-card";
import { DEAL_COMMUNITY_AGING_MS, DEAL_COMMUNITY_MAX_AGE_MS, runDealCollect } from "../../../src/content/deal-collect-cli";
import { ARCA_LIST, QUASARZONE_LIST } from "../../../src/content/deal-direct";
import { JIRUM_HOME, JIRUM_LIST } from "../../../src/content/deal-jirum";
import { partnersDealProduct, partnersSearchKeyword } from "../../../src/content/deal-partners";
import { DEAL_DISCLOSURE, dealProductFamily, isPackAmbiguousConsumable, isSlowConversionDeal,
  nonEssentialDealProduct, selectDealProducts } from "../../../src/content/deal-source";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { PartnersApiError, type CoupangPartnersApi } from "../../../src/integrations/coupang-partners-api";
import { dealReplyPath, publishDealReply } from "../../../src/review/deal-reply";
import { executeApproved } from "../../../src/review/review-publish";
import { ACCOUNT, graphTimestamp, MEDIA_ID } from "../approved-graph/fixture";
import { carouselNetwork } from "../card-news/review-fixture";
import { batch, dealWorld, legacyProduct, NOW, product, temporary } from "./fixture";

const env = {
  SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
  SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_DEAL_ENABLED: "true", SNS_DEAL_SOURCE: "algumon",
};

test("partnersSearchKeyword cleans community noise while keeping numeric packs and preventing numeric-only collapse", () => {
  expect(partnersSearchKeyword("[역대가] 오징어 땅콩 (오땅), 98g 4개 한박스 무배")).toBe("오징어 땅콩 98g 4개");
  expect(partnersSearchKeyword("벡셀 베이직 알카라인 건전지 AA 24개 + AAA 24개 콤보팩")).toBe("벡셀 베이직 알카라인 건전지 AA 24개 AAA 24개 콤보팩");
  expect(partnersSearchKeyword("코카콜라 제로 (24입) 쿠폰가")).toBe("코카콜라 제로 (24입)");
  expect(partnersSearchKeyword("핫딜 2")).toBe("핫딜 2");
  expect(partnersSearchKeyword("동원샘물 무라벨 500ml 100개 1박스 로켓프레시 무료반품 최대혜택가")).toBe("동원샘물 무라벨 500ml 100개");
  expect(partnersSearchKeyword("코카콜라 제로 무라벨 370ml 24개 와우 할인가")).toBe("코카콜라 제로 무라벨 370ml 24개");
  expect(partnersSearchKeyword("에어팟 프로3 (최종가 255 236)")).toBe("에어팟 프로3");
  expect(partnersSearchKeyword("WD BLACK SN7100 직구 2TB/1TB")).toBe("WD BLACK SN7100 2TB 1TB");
  expect(partnersSearchKeyword("아이패드 에어 M2 카할 네페 초특가 단독특가")).toBe("아이패드 에어 M2");
});

test("nonEssentialDealProduct rejects clear non-essentials without touching everyday essentials or electronics", () => {
  for (const drop of ["스팀 게임 코드", "강아지 사료 5kg", "하기스 아기 기저귀", "나이키 런닝화 270", "보쉬 전동드릴", "원터치 캠핑 텐트",
    "제이엠솔루션 탄력 마스크팩 30개입", "콜라겐 탄력 세럼 30ml", "OXFORD 크라프트 노트 B5 50매", "랄라비 양말 12켤레 세트",
    "올림머리 집게핀 3종 세트", "첵스초코 시리얼 1.2kg", "크래프트 아보카도 오일 마요네즈 354ml", "불닭 소스 오리지널 200g",
    "에디슨 2단계 스텐 젓가락 스푼 포크 케이스 세트", "유아용 스텐 수저 세트", "어린이 칫솔 6입",
    "주름 롱스커트 차콜", "바이오메라 프로바이오틱스 베이비드롭D 유산균 9ml 1개",
    "이니스프리 청보리 필링 토너 250ml 2개", "구달 어성초 히알루론 수딩 겔 마스크 1개입 7개",
    "피지오겔 레드 수딩 에이아이 릴리프 마스크 5개", "피지오겔 레드 수딩 에이아이 리페어 에센스 50ml 2개",
    "쥬얼스타 캐치! 티니핑 한글 색칠 놀이", "루나 픽서 파우더팩트 8g 뉴트럴 베이지 2개",
    "유동 번데기 통조림 130g 6개", "사이즈 100 가능"]) {
    expect(nonEssentialDealProduct({ name: drop })).toBe(true);
  }
  for (const keep of ["삼성 NVMe SSD 2TB", "로지텍 게이밍 마우스", "LG 그램 노트북", "벡셀 알카라인 건전지 AA 24개", "메디힐 클렌징패드 100매",
    "디펜드 성인용기저귀 대형", "크리넥스 3겹 화장지 30롤", "글라스락 밀폐용기 세트", "핸드크림 50ml", "바디로션 400ml",
    "헤어에센스 150ml", "불닭볶음면 140g 10개", "해태제과 계란과자 45g 5개", "스텐 젓가락 5벌 세트", "칫솔 10개입",
    "USB 시리얼 케이블", "갤럭시 S25 맥세이프 젤리 케이스", "노트북 백팩 16인치", "메디폼 상처 드레싱", "밀크씨슬 간장 건강 영양제",
    "앰플리파이어 스피커", "스마트워치 벨트 스트랩"]) {
    expect(nonEssentialDealProduct({ name: keep })).toBe(false);
  }
  // Coupang's own category decides electronics alone, here as for the cap: a 가전디지털 row is never non-essential, and a
  // brand name cannot exempt a 뷰티 row.
  expect(nonEssentialDealProduct({ name: "차량용 거치대 벨트 클립" })).toBe(true);
  expect(nonEssentialDealProduct({ name: "차량용 거치대 벨트 클립", categoryName: "가전디지털" })).toBe(false);
  expect(nonEssentialDealProduct({ name: "보스 향수 100ml" })).toBe(false);
  expect(nonEssentialDealProduct({ name: "보스 향수 100ml", categoryName: "뷰티" })).toBe(true);
});

// 2026-12-10 review round 3: a post citing the product page without its option once took the first listed option.
test("a post citing the product but not its option takes the listed option its own words and price name", async () => {
  const image = "https://thumbnail.coupangcdn.com/6994523654.jpg";
  const rows = [
    { productId: "6994523654", itemId: "100", vendorItemId: "1", name: "해태제과 계란 과자, 45g, 1개", price: 1000, imageUrl: image },
    { productId: "6994523654", itemId: "200", vendorItemId: "2", name: "해태제과 계란 과자, 45g, 5개", price: 3780, imageUrl: image },
  ];
  const drops: unknown[] = [];
  const found = await partnersDealProduct(
    { title: "해태제과 계란 과자 45g 5개", shop: "쿠팡", price: 3780, targetUrl: "https://www.coupang.com/vp/products/6994523654",
      postedAt: null, tags: [], community: "루리웹", source: "ruliweb" },
    {
      api: { search: async () => rows, deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}` },
      now: () => NOW, drop: (...drop) => drops.push(drop),
      fetch: async request => {
        if (new URL(request.url).hostname !== "link.coupang.com") throw new Error(`unexpected request ${request.url}`);
        return new Response(null, { status: 302,
          headers: { location: "https://www.coupang.com/vp/products/6994523654?itemId=200&vendorItemId=2" } });
      },
    },
    { productId: "6994523654" },
  );
  expect(found).toMatchObject({ productId: "6994523654", itemId: "200", salePrice: 3780, name: "해태제과 계란 과자, 45g, 5개" });
  expect(drops).toEqual([]);
});

test("cited Ruliweb deals ask the cleaned title first, try the numeric productId only after a miss and keep the listing query", async () => {
  const cited = async (listedBy: string) => {
    const searched: string[] = [];
    const api: CoupangPartnersApi = {
      search: async keyword => {
        searched.push(keyword);
        // A numeric id usually answers Partners' unrelated popular list; Coupang's row names the exact option.
        return keyword === listedBy
          ? [{ productId: "6994523654", itemId: "100", name: "해태제과 계란 과자, 45g, 5개", price: 3780,
            imageUrl: "https://thumbnail.coupangcdn.com/6994523654.jpg", isRocket: true, isFreeShipping: false }]
          : [{ productId: "1", itemId: "2", name: "인기 상품", price: 9900, imageUrl: "https://thumbnail.coupangcdn.com/1.jpg" }];
      },
      deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
    };
    const found = await partnersDealProduct(
      { title: "계란과자 45g 5개", shop: "쿠팡", price: 3780, targetUrl: "https://www.coupang.com/vp/products/6994523654?itemId=100",
        postedAt: null, tags: [], community: "루리웹", source: "ruliweb" },
      {
        api, now: () => NOW, drop: () => {},
        fetch: async request => {
          const url = new URL(request.url);
          if (url.hostname === "link.coupang.com") {
            return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/6994523654?itemId=100" } });
          }
          throw new Error(`unexpected request ${request.url}`);
        },
      },
      { productId: "6994523654", itemId: "100" },
    );
    return { found, searched };
  };
  const byTitle = await cited("계란과자 45g 5개");
  expect(byTitle.found).toMatchObject({ productId: "6994523654", itemId: "100", salePrice: 3780, name: "해태제과 계란 과자, 45g, 5개",
    community: "루리웹", isRocket: true, isFreeShipping: false, searchQuery: "계란과자 45g 5개" });
  expect(byTitle.found).not.toHaveProperty("priceHistory");
  expect(byTitle.found).not.toHaveProperty("originalPrice");
  // One search: the id query that usually answers the popular list is never spent when the title lists the cited item.
  expect(byTitle.searched).toEqual(["계란과자 45g 5개"]);
  const byId = await cited("6994523654");
  expect(byId.found).toMatchObject({ productId: "6994523654", itemId: "100", searchQuery: "6994523654" });
  expect(byId.searched).toEqual(["계란과자 45g 5개", "6994523654"]);
});

test("runDealCollect skips non-essentials, under-floor and recently used items before spending search budget, and checks essentials before snacks", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id);
  const old = batch(ACCOUNT.id, { products: [product("777", { name: "이미 올린 생필품", salePrice: 16_000 })] });
  expect(await store.lock()).toBe(true);
  try {
    await store.save({
      id: "review-eunji-2026-11-15-abcdef123456", createdAt: new Date(NOW - 3_600_000).toISOString(),
      kind: "normal", persona: "eunji", normalTheme: "coupang-deal", main: "old", reply: "", images: [], links: [],
      status: "published", dealCandidate: { batchId: old.batchId, observedAt: old.observedAt, products: old.products },
    });
  } finally { await store.unlock(); }

  const searches: string[] = [];
  let sent = 0;
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      if (sent++ >= 1) throw new PartnersApiError("partners_search_budget");
      return [{ productId: "888", itemId: "100", price: 16000, name: "유한락스 멀티액션 세정제 1L 2개",
        imageUrl: "https://thumbnail.coupangcdn.com/888.jpg" }];
    },
    deeplink: async () => "https://link.coupang.com/a/888",
  };
  const card = (title: string, price: number, href: string) =>
    `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="${href}"><span class="deal-title-text">${title}</span></a></h3><span class="deal-price-amount">${price.toLocaleString("en-US")}원</span></div>`;
  const html = [
    card("강아지 사료 5kg", 25000, "https://www.algumon.com/n/d/1?v=a"),
    card("이미 올린 생필품", 16000, "https://www.algumon.com/n/d/2?v=a"),
    card("해태제과 계란과자 45g 20개", 16000, "https://www.algumon.com/n/d/3?v=a"),
    card("초저가 생수 6입", 14900, "https://www.algumon.com/n/d/5?v=a"),
    card("유한락스 멀티액션 세정제 1L 2개", 16000, "https://www.algumon.com/n/d/4?v=a"),
  ].join("");

  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => env, now: () => NOW, partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com") return new Response(html);
      if (url.hostname === "link.coupang.com") {
        return new Response(null, { status: 302, headers: { location: "https://www.coupang.com/vp/products/888?itemId=100" } });
      }
      throw new Error(`unexpected request ${request.url}`);
    },
  });
  expect(result).toMatchObject({
    status: "collected", products: 1,
    dropReasons: {
      "algumon/selection/non_essential_title": 1,
      "algumon/selection/recently_used": 1,
      "algumon/selection/price_below_floor": 1,
      "algumon/partners_search/partners_search_budget": 1,
    },
  });
  expect(searches).toEqual(["유한락스 멀티액션 세정제 1L 2개", "해태제과 계란과자 45g 20개"]);
});

test("selectDealProducts ranks mass-market essentials and bulk before 15k-150k electronics, and never judges a Lowchart saving", () => {
  const plain = product("1", { salePrice: 12100 });
  const preferred = product("2", { salePrice: 15660 });
  const electronics = product("3", { name: "소니 무선 이어폰", salePrice: 60000 });
  const bulk = product("4", { name: "물티슈 100매 10팩", salePrice: 9000 });
  // The replenishable bulk item now leads over an unclassified preferred-price item in the same tier.
  expect(selectDealProducts([plain, preferred, electronics, bulk], [], NOW, undefined, { minPrice: 5_000 }).map(p => p.productId))
    .toEqual(["4", "2", "3"]);
  // A stored product 87 won under its Lowchart average no longer drops for its saving.
  const tiny = legacyProduct("5", { salePrice: 18730, originalPrice: 18817, discountRate: 0,
    priceHistory: { ...legacyProduct().priceHistory!, lowest: 18730, average: 18817, highest: 20817, current: 18730 } });
  expect(selectDealProducts([tiny], [], NOW).map(p => p.productId)).toEqual(["5"]);
});

test("selectDealProducts balances daily electronics, cools down recent families/brands, demotes snacks & ambiguous consumables, and diversifies within a batch", () => {
  const tissue = product("1", { name: "코멧 순백 롤화장지 30롤", salePrice: 16900 });
  const kitchen = product("2", { name: "바칠레 홈세트 4인 18p", salePrice: 39900 });
  const midElectronics = product("3", { name: "타포 홈 카메라 C220", salePrice: 45900, categoryName: "가전디지털" });
  const flagship = product("4", { name: "다이슨 로봇청소기 V1", salePrice: 890000, categoryName: "가전디지털" });
  expect(selectDealProducts([flagship, midElectronics, tissue], [], NOW).map(p => p.productId)).toEqual(["1", "3", "4"]);

  const todayElectronicsHistory = [{
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    dealCandidate: batch(ACCOUNT.id, { products: [product("99", { name: "로지텍 MX 마스터 3S 마우스", salePrice: 93000 })] }),
  }];
  // With today's electronics slot already filled and Logitech mouse on 3-day cooldown:
  // non-electronics outrank electronics, and a repeated mouse/Logitech trails even further.
  const plainFood = product("5", { name: "농심 신라면 20입", salePrice: 15800 });
  const plainItem = product("6", { name: "밀폐용기 6종 세트", salePrice: 16000 });
  const otherAudio = product("7", { name: "QCY 무선 이어폰", salePrice: 25000 });
  const anotherMouse = product("8", { name: "로지텍 G102 무선 마우스", salePrice: 29900 });
  expect(selectDealProducts([anotherMouse, otherAudio, plainItem, plainFood], todayElectronicsHistory, NOW).map(p => p.productId))
    .toEqual(["5", "6", "7"]);
  // If only a cooldown item exists, it is still selected instead of failing with not_enough_historical_low.
  expect(selectDealProducts([anotherMouse], todayElectronicsHistory, NOW).map(p => p.productId)).toEqual(["8"]);

  // Intra-batch diversity avoids stacking two products from the same family when another family is available.
  const mouseA = product("10", { name: "레이저 게이밍 마우스", salePrice: 49000 });
  const mouseB = product("11", { name: "커세어 무선 마우스", salePrice: 59000 });
  const pan = product("12", { name: "테팔 스텐 프라이팬 28cm", salePrice: 24900 });
  expect(selectDealProducts([mouseA, mouseB, pan, kitchen], [], NOW).map(p => p.productId)).toEqual(["12", "2", "10"]);

  // Practical essentials and unsaturated 15k-150k electronics (including Goldbox quality rows) beat snacks,
  // and pack-clear deals beat pack-ambiguous consumables even when the ambiguous item is community-hot.
  const gbDetergent = product("20", { source: "goldbox", name: "르샤트라 섬유유연제 본품", salePrice: 20700, categoryName: "생활용품" });
  const gbBedding = product("21", { source: "goldbox", name: "아망떼 극세사 침대패드", salePrice: 67920, categoryName: "가구/홈인테리어" });
  const communitySnack = product("22", { source: "ruliweb", name: "쿠크다스 케이크 과자 77g 15개", salePrice: 16660, communityHot: true });
  const viralCommunity = product("24", { source: "jirum", name: "코카콜라 제로 355ml 24캔", salePrice: 15900, communityHot: true });
  const gbElectronics = product("25", { source: "goldbox", name: "로지텍 MX 버티컬 마우스", salePrice: 89000, categoryName: "가전디지털" });
  const communityAmbiguous = product("26", { source: "ruliweb", name: "코카콜라 오리지널", salePrice: 23430, communityHot: true });
  expect(selectDealProducts([gbDetergent, communityAmbiguous, communitySnack, gbElectronics, viralCommunity, gbBedding], [], NOW).map(p => p.productId))
    .toEqual(["24", "21", "25"]);
  expect(selectDealProducts([gbDetergent, communityAmbiguous, communitySnack], [], NOW).map(p => p.productId))
    .toEqual(["22", "26", "20"]);
  // When today's electronics slot is already saturated, a snack still beats a second electronics item.
  expect(selectDealProducts([otherAudio, communitySnack], todayElectronicsHistory, NOW).map(p => p.productId))
    .toEqual(["22", "7"]);

  // Slow-conversion large installation appliances and >500k electronics trail impulse deals while preserving electronics identity.
  const midAirpods = product("30", { name: "애플 에어팟 프로 3", salePrice: 264_350, categoryName: "가전디지털" });
  const fridge = product("31", { name: "LG 디오스 냉장고 4도어", salePrice: 1_200_000, categoryName: "가전디지털" });
  const vacuum = product("32", { name: "다이슨 스팟앤스크럽 Ai 로봇 청소기", salePrice: 862_060, categoryName: "가전디지털" });
  expect(isSlowConversionDeal(fridge)).toBe(true);
  expect(isSlowConversionDeal(vacuum)).toBe(true);
  expect(isSlowConversionDeal(midAirpods)).toBe(false);
  expect(isSlowConversionDeal({ name: "냉장고 정리함 6개", salePrice: 25_000 })).toBe(false);
  expect(isSlowConversionDeal({ name: "연말재고할인특가이벤트 긱스타 조립PC 데스크탑 사무용 컴퓨터 본체", salePrice: 377_300 })).toBe(true);
  expect(selectDealProducts([vacuum, fridge, midAirpods, gbDetergent], [], NOW).map(p => p.productId))
    .toEqual(["30", "20", "32"]);
});

test("runDealCollect spends search budget on mass-market items ahead of today's electronics and 3-day repeated families", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id);
  const old = batch(ACCOUNT.id, { products: [product("777", { name: "로지텍 G304 무선 마우스", salePrice: 39000 })] });
  expect(await store.lock()).toBe(true);
  try {
    await store.save({
      id: "review-eunji-2026-11-15-abcdef123456", createdAt: new Date(NOW - 3_600_000).toISOString(),
      kind: "normal", persona: "eunji", normalTheme: "coupang-deal", main: "old", reply: "", images: [], links: [],
      status: "published", dealCandidate: { batchId: old.batchId, observedAt: old.observedAt, products: old.products },
    });
  } finally { await store.unlock(); }

  const searches: string[] = [];
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      const id = keyword.includes("화장지") ? "881" : keyword.includes("이어폰") ? "882" : "883";
      const price = keyword.includes("화장지") ? 18900 : keyword.includes("이어폰") ? 39000 : 25000;
      return [{ productId: id, itemId: "100", price, name: keyword,
        imageUrl: `https://thumbnail.coupangcdn.com/${id}.jpg` }];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const card = (id: number, title: string, price: number) =>
    `<div class="deal-feed-card"><h3 class="deal-card-title"><a href="https://www.algumon.com/n/d/${id}?v=a"><span class="deal-title-text">${title}</span></a></h3><span class="deal-price-amount">${price.toLocaleString("en-US")}원</span></div>`;
  const html = [
    card(1, "로지텍 G102 유선 마우스", 25000),
    card(2, "앤커 블루투스 이어폰", 39000),
    card(3, "크리넥스 3겹 화장지 30롤", 18900),
  ].join("");

  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => env, now: () => NOW, partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "www.algumon.com") return new Response(html);
      if (url.hostname === "link.coupang.com") {
        const id = url.pathname.split("/").at(-1);
        return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${id}?itemId=100` } });
      }
      throw new Error(`unexpected request ${request.url}`);
    },
  });
  expect(result).toMatchObject({ status: "collected", products: 3 });
  expect(searches).toEqual(["크리넥스 3겹 화장지 30롤", "앤커 블루투스 이어폰", "로지텍 G102 유선 마우스"]);
});

test("dealCopy places sale price on line 1 without naming the community, and a stored saving-badge reply stays bound", async () => {
  const copy = dealCopy([product("123")], "deal-2026-11-15-1");
  expect(copy.caption.split("\n")[0]).toBe("광고 · 상품 123 10000원 (로켓배송 · 무료배송) 떴어.");
  expect(DEAL_SINGLE_POINTERS).toContain(copy.caption.split("\n")[1]!);
  expect(copy.caption).not.toContain("평균");
  expect(copy.caption).not.toContain(",");
  expect(copy.caption).not.toContain("1. ");
  expect(copy.slides.at(-1)!.cta).toBe("고정댓글에서 바로 확인해");
  const multiElectronics = dealCopy([
    product("910", { name: "로지텍 무선 마우스", salePrice: 93840 }),
    product("911", { name: "쿠크다스 케이크 과자", salePrice: 16660, searchQuery: "쿠크다스 케이크 과자 77g 15개" }),
  ], "deal-2026-12-15-1");
  expect(multiElectronics.caption.split("\n")[0]).toBe("광고 · 로지텍 무선 마우스 93840원 외 1개 떴어.");
  expect(multiElectronics.slides[0]!.subtitle).toBe("로지텍 무선 마우스 · 쿠크다스 케이크 과자");
  expect(multiElectronics.slides[2]!.title).toBe("쿠크다스 케이크 과자 77g × 15개");
  const singleElectronics = dealCopy([product("912", { name: "로지텍 무선 마우스", salePrice: 93840 })], "deal-2026-12-15-2");
  expect(DEAL_ELECTRONICS_CLOSING_QUESTIONS).toContain(singleElectronics.caption.split("\n").at(-1)!);
  const singleFood = dealCopy([product("913", { name: "팔도 비락식혜, 175ml, 60개", salePrice: 14350, categoryName: "식품" })], "deal-2026-12-15-3");
  expect(DEAL_FOOD_CLOSING_QUESTIONS).toContain(singleFood.caption.split("\n").at(-1)!);
  const singleLiving = dealCopy([product("914", { name: "코멧 3겹 화장지 30롤", salePrice: 15900, categoryName: "생활용품" })], "deal-2026-12-15-4");
  expect(DEAL_LIVING_CLOSING_QUESTIONS).toContain(singleLiving.caption.split("\n").at(-1)!);

  const replyWorld = async (selected: Parameters<typeof dealWorld>[4], replyId: string) => {
    const world = await dealWorld(true, false, false, NOW, selected), carousel = carouselNetwork(world), replies: string[] = [];
    const fetch = async (request: Request) => {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname.endsWith("/threads")) {
        const params = new URLSearchParams(await request.clone().text());
        if (params.has("reply_to_id")) { replies.push(params.get("text")!); return Response.json({ id: replyId }); }
      }
      if (url.pathname === `/v1.0/${replyId}`) return Response.json({
        id: replyId, username: ACCOUNT.username, text: replies.at(-1), is_reply: true,
        replied_to: { id: MEDIA_ID }, timestamp: graphTimestamp(world.clock.now),
        permalink: `https://www.threads.com/@${ACCOUNT.username}/post/R${replyId}`,
      });
      return carousel.fetch(request);
    };
    await executeApproved(world.draft.id, { ...world.ports, publishTransport: "web-api", fetch });
    return { world, replies };
  };
  const fresh = await replyWorld(undefined, "99999999");
  expect(fresh.replies[0]).toContain("1. 상품 123 · 10000원\n");
  expect(fresh.replies[0]).not.toContain("(-23%)");
  const freshSingle = await replyWorld([product("123")], "99999998");
  expect(freshSingle.replies[0]).toContain("상품 123 · 10000원 (로켓배송 · 무료배송)\n");
  expect(freshSingle.replies[0]).not.toContain("1. 상품 123");

  // A product stored before 2026-12-10 keeps its Lowchart saving badge, and a saved reply without it keeps its exact text.
  const legacy = await replyWorld(["123", "456", "789"].map(id => legacyProduct(id)), "88888888");
  expect(legacy.replies[0]).toContain("1. 상품 123 · 10000원 (-23%)");
  const legacyPath = dealReplyPath(legacy.world.dataDir, legacy.world.draft.id);
  const savedLegacy = JSON.parse(await readFile(legacyPath, "utf8")) as Record<string, unknown>;
  const legacyText = String(savedLegacy.text).replaceAll(" (-23%)", "");
  await writeFile(legacyPath, JSON.stringify({ ...savedLegacy, text: legacyText }));
  const publishedDraft = (await legacy.world.store.read()).drafts.find(item => item.id === legacy.world.draft.id)!;
  let resent = false;
  const outcome = await publishDealReply(publishedDraft, legacy.world.dataDir, {
    replyText: async () => { resent = true; throw new Error("must not resend"); },
    post: async () => { throw new Error("must not reread"); },
  }, () => NOW);
  expect(outcome).toBe("published");
  expect(resent).toBe(false);
  expect(JSON.parse(await readFile(legacyPath, "utf8")).text).toBe(legacyText);
});

test("runDealCollect drops stale >12h community deals before search and checks fresh deals ahead of >6h aging deals", async () => {
  const dataDir = await temporary(), searches: string[] = [];
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      const id = keyword.includes("신선한") ? "901" : "902";
      return [{ productId: id, itemId: "100", price: 18_000, name: keyword,
        imageUrl: `https://thumbnail.coupangcdn.com/${id}.jpg` }];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const isoAgo = (ms: number) => new Date(NOW - ms).toISOString();
  const jirumHtml = `<script>window["__RQ__"].push(${JSON.stringify({
    mutations: [],
    queries: [{ state: { data: { pages: [{ products: [
      { id: "1", title: "너무 오래된 핫딜 생수 20개 18,000원", mallName: "쿠팡", isEnd: false, isHot: true, price: "18,000원",
        url: "https://arca.live/b/hotdeal/1", postedAt: isoAgo(DEAL_COMMUNITY_MAX_AGE_MS + 60_000) },
      { id: "2", title: "조금 지난 핫딜 휴지 30롤 18,000원", mallName: "쿠팡", isEnd: false, isHot: true, price: "18,000원",
        url: "https://arca.live/b/hotdeal/2", postedAt: isoAgo(DEAL_COMMUNITY_AGING_MS + 60_000) },
      { id: "3", title: "신선한 방금 뜬 물티슈 20팩 18,000원", mallName: "쿠팡", isEnd: false, isHot: false, price: "18,000원",
        url: "https://arca.live/b/hotdeal/3", postedAt: isoAgo(20 * 60_000) },
    ] }] } } }] })});</script>`;
  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "jirum" }), now: () => NOW, partners: () => api,
    fetch: async request => {
      const url = new URL(request.url);
      if (url.hostname === "jirum-alarm.com") return new Response(jirumHtml);
      if (url.hostname === "link.coupang.com") {
        const id = url.pathname.split("/").at(-1);
        return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${id}?itemId=100` } });
      }
      throw new Error(`unexpected ${request.url}`);
    },
  });
  expect(result).toMatchObject({ status: "collected", products: 2,
    dropReasons: expect.objectContaining({ "jirum/selection/stale_deal_post": 1 }) });
  expect(searches).toEqual(["신선한 방금 뜬 물티슈 20팩", "조금 지난 휴지 30롤"]);
});

test("search normalization, non-essential filters, family cooldowns, and pack-explicit consumable ranking tighten deal quality", () => {
  expect(partnersSearchKeyword("보스 QC 울트라 이어버드 (308,000원/무료배송)")).toBe("보스 QC 울트라 이어버드");
  expect(partnersSearchKeyword("보스 QC 울트라 이어버드 2세대 쿠팡캐시 3만")).toBe("보스 QC 울트라 이어버드 2세대");
  expect(partnersSearchKeyword("퀘이커 마시는 오트밀 50g x 20개")).toBe("퀘이커 마시는 오트밀 50g 20개");
  expect(partnersSearchKeyword("로지텍 G 프로 X 슈퍼라이트 2 SE")).toBe("로지텍 G 프로 X 슈퍼라이트 2 SE");

  for (const drop of ["상하목장 유기농 인증 아기치즈 2단계 10매입 170g 6개", "플레인 16개", "오리지널 24개"]) {
    expect(nonEssentialDealProduct({ name: drop })).toBe(true);
  }
  for (const keep of ["코카콜라 오리지널 350ml 24개", "동호식품 명태 배추김치 2kg"]) {
    expect(nonEssentialDealProduct({ name: keep })).toBe(false);
  }

  expect(dealProductFamily({ name: "롯데웰푸드 명가 찰떡파이" })).toBe("snack");
  expect(dealProductFamily({ name: "크라운 콘초 초코가나슈" })).toBe("snack");
  expect(dealProductFamily({ name: "오리온 포카칩 어니언맛" })).toBe("snack");
  expect(dealProductFamily({ name: "뿌셔뿌셔 양념치킨맛" })).toBe("snack");
  expect(dealProductFamily({ name: "삼양 나가사끼 짬뽕 115g" })).toBe("ramen_noodle");
  expect(dealProductFamily({ name: "팔도 밥알없는 비락식혜" })).toBe("beverage");
  expect(dealProductFamily({ name: "파워에이드 마운틴 블라스트" })).toBe("beverage");
  expect(dealProductFamily({ name: "조지아 크래프트 아메리카노" })).toBe("beverage");
  expect(dealProductFamily({ name: "부리나 포켓형 손난로" })).toBe("heating");
  expect(dealProductFamily({ name: "동호명태배추김치 2kg" })).toBe("pantry_meal");
  expect(dealProductFamily({ name: "CJ 햇반 210g 24개" })).toBe("pantry_meal");
  expect(dealProductFamily({ name: "애플 M3 칩 맥북 에어" })).not.toBe("snack");
  expect(dealProductFamily({ name: "LG 디오스 김치냉장고 300L" })).not.toBe("pantry_meal");

  const ambiguous = product("101", { source: "goldbox", community: undefined, categoryName: "식품",
    name: "코카콜라 오리지널", salePrice: 23430 });
  const explicit = product("102", { source: "goldbox", community: undefined, categoryName: "식품",
    name: "코카콜라 제로 350ml 24캔", salePrice: 18900 });
  const unbrandedExplicit = product("103", { source: "goldbox", community: undefined, categoryName: "식품",
    name: "스파클링 워터 500ml 20개", salePrice: 15900 });
  expect(isPackAmbiguousConsumable(ambiguous)).toBe(true);
  expect(isPackAmbiguousConsumable(explicit)).toBe(false);
  expect(selectDealProducts([ambiguous, unbrandedExplicit, explicit], [], NOW).map(p => p.productId))
    .toEqual(["102", "103", "101"]);
});

test("runDealCollect prioritizes direct links under search budget, interleaves 150k-500k electronics, and deduplicates by model code", async () => {
  const dataDir = await temporary();
  const iso = new Date(NOW - 30 * 60_000).toISOString();
  const searches: string[] = [];
  let searchCount = 0;
  const monitorUrl = "https://www.coupang.com/vp/products/9749343740?itemId=29191524512&vendorItemId=92382843075";
  const boseUrl = "https://www.coupang.com/vp/products/8903883649?itemId=26002473575&vendorItemId=95091408618";
  const ramenUrl = "https://www.coupang.com/vp/products/7460681274?itemId=15899188096&vendorItemId=85068703542";
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      if (++searchCount > 4) throw new PartnersApiError("partners_search_budget");
      if (keyword === "불닭볶음면 140g 20개") {
        return [{ productId: "7460681274", itemId: "15899188096", vendorItemId: "85068703542",
          name: "삼양 불닭볶음면 140g 20개", price: 15900, imageUrl: "https://thumbnail.coupangcdn.com/ramen.jpg" }];
      }
      if (keyword === "LG 27인치 FHD 모니터 27U421A") {
        return [{ productId: "9749343740", itemId: "29191524512", vendorItemId: "92382843075",
          name: "LG전자 27U421A FHD 모니터", price: 119000, imageUrl: "https://thumbnail.coupangcdn.com/lg.jpg" }];
      }
      if (keyword === "보스 QC 울트라 이어버드") {
        return [{ productId: "8903883649", itemId: "26002473575", vendorItemId: "95091408618",
          name: "보스 QC 울트라 이어버드", price: 308000, imageUrl: "https://thumbnail.coupangcdn.com/bose.jpg" }];
      }
      if (keyword === "동호식품 명태 배추김치 2kg") {
        return [{ productId: "666111222", itemId: "333", name: "동호식품 명태 배추김치 2kg", price: 30500,
          imageUrl: "https://thumbnail.coupangcdn.com/kimchi.jpg" }];
      }
      return [];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const arcaListHtml = `<div class="vrow hybrid"><div class="vrow-top deal"><span class="deal-store">쿠팡</span>` +
    `<a class="title hybrid-title" href="/b/hotdeal/101">불닭볶음면 140g 20개 <span class="info"><span class="comment-count">[1]</span></span></a></div>` +
    `<div class="vrow-bottom deal"><span class="deal-price">15,900원</span><time datetime="${iso}">30분 전</time><span class="vcol col-rate">1</span></div></div>`;
  const arcaPostHtml = `<head><meta property="og:url" content="${ARCA_LIST}/101"></head>` +
    `<div class="article-head"><div class="article-info"><span class="date"><time datetime="${iso}"></time></span></div></div>` +
    `<div class="article-body"><table class="table article-options">` +
    `<tr><td>링크</td><td><a href="${ramenUrl.replaceAll("&", "&amp;")}">쿠팡</a></td></tr>` +
    `<tr><td>쇼핑몰</td><td>쿠팡</td></tr><tr><td>상품명</td><td>불닭볶음면 140g 20개</td></tr><tr><td>가격</td><td>15,900원</td></tr>` +
    `</table></div>`;
  const qzPostBase = "https://quasarzone.com/bbs/qb_saleinfo/views/";
  const qzListHtml = [
    `<div class="v2-list-row v2-list-row--hotdeal" data-qc-board="qb_saleinfo"><span class="qc-count-good">3</span>` +
      `<a href="/bbs/qb_saleinfo/views/201?shop=5" class="subject-link">LG 27U421A</a><span class="qc-count-comment">2</span>` +
      `<img class="v2-shop-logo" alt="쿠팡"><span class="v2-list-row__price">￦119,000</span><span class="v2-list-row__time">30분 전</span></div>`,
    `<div class="v2-list-row v2-list-row--hotdeal" data-qc-board="qb_saleinfo"><span class="qc-count-good">4</span>` +
      `<a href="/bbs/qb_saleinfo/views/202?shop=5" class="subject-link">보스 QC 울트라</a><span class="qc-count-comment">3</span>` +
      `<img class="v2-shop-logo" alt="쿠팡"><span class="v2-list-row__price">￦308,000</span><span class="v2-list-row__time">30분 전</span></div>`,
  ].join("");
  const qzPost = (id: number, title: string, price: number, url: string) => `<head><script type="application/ld+json">${JSON.stringify({
    "@graph": [
      { "@type": "DiscussionForumPosting", url: qzPostBase + id, datePublished: iso },
      { "@type": "Product", url: qzPostBase + id, name: title, offers: { "@type": "Offer", price: String(price),
        priceCurrency: "KRW", url, availability: "https://schema.org/InStock", seller: { name: "쿠팡" } } },
    ],
  })}</script></head>`;
  const jirumHtml = `<script>window.q.push(${JSON.stringify({
    mutations: [],
    queries: [{ state: { data: { pages: [{ products: [
      { id: "1", title: "LG PC모니터 27U421A 119,000원", mallName: "쿠팡", isEnd: false, isHot: true, price: "119,000원",
        url: "https://example.invalid/dup", postedAt: iso },
      { id: "2", title: "동호식품 명태 배추김치 2kg 30,500원", mallName: "쿠팡", isEnd: false, isHot: true, price: "30,500원",
        url: "https://example.invalid/kimchi", postedAt: iso },
      { id: "3", title: "무명 생필품 20개 18,000원", mallName: "쿠팡", isEnd: false, isHot: false, price: "18,000원",
        url: "https://example.invalid/extra", postedAt: iso },
    ] }] } } }] })});</script>`;

  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "jirum,arca,quasarzone" }), now: () => NOW, partners: () => api,
    fetch: async req => {
      const url = new URL(req.url);
      if (req.url === JIRUM_LIST) return new Response(jirumHtml);
      if (req.url === JIRUM_HOME) return new Response("");
      if (req.url === ARCA_LIST) return new Response(arcaListHtml);
      if (req.url === `${ARCA_LIST}/101`) return new Response(arcaPostHtml);
      if (req.url === QUASARZONE_LIST) return new Response(qzListHtml);
      if (req.url === `${qzPostBase}201`) return new Response(qzPost(201, "LG 27인치 FHD 모니터 27U421A", 119000, monitorUrl));
      if (req.url === `${qzPostBase}202`) return new Response(qzPost(202, "보스 QC 울트라 이어버드", 308000, boseUrl));
      if (url.hostname === "link.coupang.com") {
        const id = url.pathname.split("/").at(-1)!;
        const loc = id === "7460681274" ? ramenUrl : id === "9749343740" ? monitorUrl :
          id === "8903883649" ? boseUrl : `https://www.coupang.com/vp/products/${id}?itemId=333`;
        return new Response(null, { status: 302, headers: { location: loc } });
      }
      throw new Error(`unexpected ${req.url}`);
    },
  });
  expect(result).toMatchObject({
    status: "collected", products: 3,
    dropReasons: expect.objectContaining({
      "jirum/selection/duplicate_post": 1,
      "jirum/partners_search/partners_search_budget": 1,
    }),
  });
  expect(searches).toEqual([
    "불닭볶음면 140g 20개",
    "LG 27인치 FHD 모니터 27U421A",
    "동호식품 명태 배추김치 2kg",
    "보스 QC 울트라 이어버드",
    "무명 생필품 20개",
  ]);
});

test("runDealCollect demotes snacks and pack-ambiguous consumables behind practical essentials and unsaturated electronics in search budget", async () => {
  const dataDir = await temporary();
  const searches: string[] = [];
  let sent = 0;
  const api: CoupangPartnersApi = {
    search: async keyword => {
      searches.push(keyword);
      if (++sent > 2) throw new PartnersApiError("partners_search_budget");
      const id = keyword.includes("화장지") ? "911" : "912";
      const price = keyword.includes("화장지") ? 18900 : 79000;
      return [{ productId: id, itemId: "100", price, name: keyword,
        imageUrl: `https://thumbnail.coupangcdn.com/${id}.jpg` }];
    },
    deeplink: async url => `https://link.coupang.com/a/${new URL(url).pathname.split("/").at(-1)}`,
  };
  const iso = new Date(NOW - 10 * 60_000).toISOString();
  const jirumHtml = `<script>window.q.push(${JSON.stringify({
    mutations: [],
    queries: [{ state: { data: { pages: [{ products: [
      { id: "1", title: "쿠크다스 케이크 과자 77g 15개 16,660원", mallName: "쿠팡", isEnd: false, isHot: true, price: "16,660원",
        url: "https://example.invalid/snack", postedAt: iso },
      { id: "2", title: "코카콜라 오리지널 23,430원", mallName: "쿠팡", isEnd: false, isHot: true, price: "23,430원",
        url: "https://example.invalid/ambig", postedAt: iso },
      { id: "3", title: "크리넥스 3겹 화장지 30롤 18,900원", mallName: "쿠팡", isEnd: false, isHot: false, price: "18,900원",
        url: "https://example.invalid/tissue", postedAt: iso },
      { id: "4", title: "로지텍 게이밍 마우스 79,000원", mallName: "쿠팡", isEnd: false, isHot: false, price: "79,000원",
        url: "https://example.invalid/mouse", postedAt: iso },
    ] }] } } }] })});</script>`;
  const result = await runDealCollect(["run"], {
    dataDir, environment: async () => ({ ...env, SNS_DEAL_SOURCE: "jirum" }), now: () => NOW, partners: () => api,
    fetch: async req => {
      const url = new URL(req.url);
      if (req.url === JIRUM_LIST) return new Response(jirumHtml);
      if (req.url === JIRUM_HOME) return new Response("");
      if (url.hostname === "link.coupang.com") {
        const id = url.pathname.split("/").at(-1)!;
        return new Response(null, { status: 302, headers: { location: `https://www.coupang.com/vp/products/${id}?itemId=100` } });
      }
      throw new Error(`unexpected ${req.url}`);
    },
  });
  expect(result).toMatchObject({ status: "collected", products: 2,
    dropReasons: expect.objectContaining({ "jirum/partners_search/partners_search_budget": 2 }) });
  expect(searches).toEqual([
    "크리넥스 3겹 화장지 30롤",
    "로지텍 게이밍 마우스",
    "쿠크다스 케이크 과자 77g 15개",
    "코카콜라 오리지널",
  ]);
});
