import { PERSONAS } from "../config/personas";
import { readBoundedBytes } from "../integrations/http-utils";
import type { CardCopy, CardImage, CardSlide } from "./card-news";
import { bindKoreanDependentNouns as bindKoreanNouns, composeSlides, escapeHtml } from "./compositor";
import {
  CARD_FIT_SCALES,
  CARD_HEIGHT,
  CARD_WIDTH,
  DEFAULT_CARD_SERIF_FONT,
  cardEditionDate,
  type CardRenderOptions,
} from "./card-news-render";
import { cardPublicationDay } from "./card-news-policy";
import { captionDisclosureFirst, DEAL_CAPTION_LABEL, DEAL_DISCLOSURE, DEAL_MAX_PRODUCTS, DealError, dealProductFamily,
  dealProductValid, dealSlideCount, dealSlideCountValid, dealTopicTag, isElectronicsDealProduct, isFoodDealProduct,
  pinnedDealReplyValid } from "./deal-source";
import type { DealProduct } from "./deal-source";
import { dealDisplayOffer, dealHeadlineArm, dealUnitOffer, type DealHeadlineVariant } from "./deal-headline";
import { originalPostLength } from "./writer";
import { EMOJI } from "./emoji";

const MIN_CARD_FONT = 34;

/** One labelled fact on a product slide, such as 단가 · 100g당 500원. */
export interface DealFact { readonly label: string; readonly value: string }
/** Product slides carry Coupang's own delivery badges and fact rows; nothing is a third-party price history or a community name. */
type DealSlide = CardSlide & { readonly dealDelivery?: string; readonly dealFacts?: readonly DealFact[] };

type DealCopy = CardCopy & {
  readonly headlineVariant?: DealHeadlineVariant;
  readonly singleCover?: { readonly section: string; readonly pack?: string; readonly total: string };
};
export interface DealCard { readonly copy: DealCopy; readonly images: readonly CardImage[] }
export interface DealTextPost { readonly topic: string; readonly caption: string; readonly deal: true }
export interface DealCaptionTail { readonly tip: string; readonly question: string }
export interface DealCopyOptions {
  readonly recentCaptions?: readonly string[];
  readonly tail?: DealCaptionTail;
}

function captionName(product: Pick<DealProduct, "name">, max = 26): string {
  const name = cleanDealName(product);
  const chars = [...name];
  if (chars.length <= max) return name;
  const words = name.split(/\s+/u);
  let acc = "";
  for (const word of words) {
    const next = acc ? `${acc} ${word}` : word;
    if ([...next].length > max - 1) break;
    acc = next;
  }
  return acc ? `${acc}…` : `${chars.slice(0, max - 1).join("")}…`;
}

export function formatDealWon(amount: number): string {
  if (!Number.isSafeInteger(amount) || amount < 0) throw new DealError("invalid_deal_products");
  return amount.toLocaleString("ko-KR");
}

export const shortDealName = (product: Pick<DealProduct, "name">): string => product.name.split(",")[0]!.trim() || product.name;

/** Display-ready name: strips leading store/delivery/promo tags and consecutive duplicate words while keeping shortDealName stable for saved replies. */
export function cleanDealName(product: Pick<DealProduct, "name">): string {
  const cleaned = shortDealName(product)
    .normalize("NFKC")
    .replace(/^(?:\[(?:로켓프레시|로켓배송|본사직영|본사공식|공식|정품|무료배송|무배|단독|한정|특가|쿠팡수입|당일발송|국내정발|할인|이벤트|증정|신상)[^\]]{0,16}\]\s*)+/iu, "")
    .replace(/^(?:(?:연말|신년|봄|여름|가을|겨울|오늘만|깜짝|한정|단독|긴급|초)?(?:재고|창고)?(?:할인|특가|세일|이벤트|기획전|타임특가|초특가)+(?:이벤트|특가|할인|세일)*\s+)+/iu, "")
    .replace(/\s*\((?:무료배송|무배|당일발송|국내정발|본사직영|정품|공식정품)\)\s*$/iu, "")
    .replace(/(?<![\p{L}\p{N}])([\p{L}\p{N}]{2,})\s+\1(?![\p{L}\p{N}])/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned || shortDealName(product);
}

/** Compact card text drops a trailing option note such as "(한입 와플 약 300개)"; the full name stays on the product slide. */
const compactName = (title: string): string => title.replace(/\s*\([^)]*\)\s*$/u, "").trim() || title;

/** Coupang's own delivery badges for the exact option, exactly as its Partners row states them. */
export function dealDeliveryLabel(product: Pick<DealProduct, "isRocket" | "isFreeShipping">): string | undefined {
  const badges = [...product.isRocket === true ? ["로켓배송"] : [], ...product.isFreeShipping === true ? ["무료배송"] : []];
  return badges.length > 0 ? badges.join(" · ") : undefined;
}

/** Freeze the exact reply before delivery. The disclosure stays first and the purchase URL immediately follows it. */
export function linkFirstDealReply(product: DealProduct): string {
  const offer = dealDisplayOffer(product);
  const label = offer?.label ?? cleanDealName(product);
  const base = [DEAL_DISCLOSURE, product.affiliateUrl, `${label} · 총 ${product.salePrice}원`].join("\n");
  const meta = [offer?.unitPrice, dealDeliveryLabel(product)].filter(Boolean);
  const text = meta.length ? `${base} (${meta.join(" · ")})` : base;
  const reply = originalPostLength(text) <= 500 && text.length <= 500 ? text : base;
  if (!pinnedDealReplyValid(reply, product) || originalPostLength(reply) > 500) throw new DealError("invalid_deal_products");
  return reply;
}
/** Owner 2026-12-10 ("로우차트는 빼버리고 다른컨텐츠", then "뽐뿌핫딜 ㄴㄴ"): the Lowchart saving beside the price gives way
 *  to Coupang's own delivery badges, never to the community that surfaced the deal; without a badge it says the big number
 *  is Coupang's own price. */
export const dealPriceTag = (product: Pick<DealProduct, "isRocket" | "isFreeShipping">): string =>
  dealDeliveryLabel(product) ?? "쿠팡 판매가";
/** The fact rows under the price: the unit price when Coupang's option name states its quantity, then the day Coupang's
 *  price was read, which every product has. Delivery (else 쿠팡 판매가) already sits beside the price. */
export function dealFacts(product: DealProduct, offer: { readonly unitPrice: string } | null = dealUnitOffer(product) ?? null): readonly DealFact[] {
  const [, month, day] = cardPublicationDay(Date.parse(product.observedAt)).split("-").map(Number);
  return [
    ...offer === null ? [] : [{ label: "단가", value: offer.unitPrice }],
    { label: "가격 기준", value: `${month}월 ${day}일` },
  ];
}

export const DEAL_SINGLE_POINTERS: readonly [string, ...string[]] = [
  "지금 가격이랑 옵션은 고정댓글 링크에서 바로 확인해 봐.",
  "고정댓글에 이 구성 그대로 가는 링크 남겨뒀어.",
  "고정댓글 링크에서 결제 전에 최종 가격 한 번 확인해 봐.",
  "이 옵션은 고정댓글 링크에서 바로 볼 수 있어.",
  "구성 상세랑 현재가는 고정댓글 링크에 바로 연결해 뒀어.",
  "고정댓글 링크 눌러보면 이 구성 그대로 뜰 거야.",
  "현재 가격 변동 없는지 고정댓글 링크에서 먼저 봐 봐.",
];
/** The closing question changes from post to post (2026-11-30: seven deal captions in a row ended the same way); the batch
 *  ID picks one, and recent captions rotate past already-used wording so consecutive posts avoid mechanical repetition. */
export const DEAL_CLOSING_QUESTIONS: Readonly<Record<1 | 2 | 3, readonly [string, ...string[]]>> = {
  // Owner 2026-12-08: natural Threads-user tone for electronics & deep-discount hot deals. Since 2026-12-10 the post states no
  // saving, so no question presumes one.
  1: [
    "이거 평소에도 쟁여두고 쓰는 사람 있어?",
    "비슷한 제품 중에 다들 뭐 정착해서 써?",
    "이 정도 조건이면 장바구니 바로 담을 만해?",
    "이런 품목은 한 번에 넉넉히 사두는 편이야?",
    "요즘 쓰는 브랜드 따로 정해두고 사?",
    "필요할 때 바로 사 아니면 딜 뜰 때 채워둬?",
  ],
  2: ["1번이랑 2번 중에 지금 필요한 거 있어?", "둘 중에 먼저 장바구니 넣을 건 몇 번이야?", "둘 중에 더 끌리는 건 몇 번?"],
  3: ["이 중에 지금 제일 필요한 건 몇 번이야?", "셋 중에 하나만 쟁인다면 뭐 고를래?", "이 중에 눈여겨보던 거 있어?"],
};
export const DEAL_FOOD_CLOSING_QUESTIONS: readonly [string, ...string[]] = [
  "이런 건 한 번 들여두면 은근 금방 먹지 않아?",
  "집에 떨어지지 않게 쟁여두는 간식이나 음료 뭐 있어?",
  "이 단가면 한 박스 미리 채워둘 만해 보여?",
  "요즘 마트 장볼 때 이거 보통 얼마쯤 하더라?",
  "한 번 사두면 며칠이나 버티는 편이야?",
  "비슷한 맛 중에 제일 자주 손 가는 건 뭐야?",
];
export const DEAL_LIVING_CLOSING_QUESTIONS: readonly [string, ...string[]] = [
  "자취하면서 제일 자주 떨어지는 생필품이 뭐야?",
  "이 브랜드 평소에도 정착해서 쓰는 사람 있어?",
  "생필품은 떨어지기 전에 미리 쟁여두는 편이야?",
  "이 조건이면 지금 미리 채워둘 만해 보여?",
  "생필품 살 때 용량부터 봐 아니면 익숙한 브랜드부터 봐?",
  "대용량 묶음 사두면 집에서 보관 공간 괜찮아?",
];
export const DEAL_ELECTRONICS_CLOSING_QUESTIONS: readonly [string, ...string[]] = [
  "이 라인업 실제로 써본 사람 만족도 어때?",
  "비슷한 가격대에 더 추천하는 모델 있어?",
  "지금 장바구니에 담아둔 거랑 비교하면 어때?",
  "가성비 쪽으로 볼 때 이 스펙이면 괜찮아 보여?",
  "비슷한 기기 고를 때 제일 먼저 따지는 기준이 뭐야?",
  "지금 쓰는 모델에서 넘어갈 타이밍으로 괜찮아 보여?",
];
const FOOD_CLOSING_FAMILIES: ReadonlySet<string> = new Set(["snack", "beverage", "water", "ramen_noodle", "pantry_meal"]);
const recentCaptionLines = (captions?: readonly string[]): ReadonlySet<string> => {
  const lines = new Set<string>();
  for (const caption of captions ?? []) {
    for (const line of caption.split(/\n+/u)) {
      const trimmed = line.trim();
      if (trimmed !== "") lines.add(trimmed);
    }
  }
  return lines;
};
function batchSeed(batchId: string): number {
  const dated = /(\d{4})-(\d{2})-(\d{2})-(\d+)$/u.exec(batchId);
  if (dated !== null) {
    const [, year, month, day, seq] = dated;
    // Consecutive dates and slot numbers advance monotonically without commutative digit-sum collisions (e.g. "01" vs "10").
    return Number(year) * 372 + Number(month) * 31 + Number(day) + Number(seq) - 1;
  }
  let hash = 0;
  for (const char of batchId) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return hash;
}
const pickByBatch = (
  options: readonly [string, ...string[]],
  batchId: string,
  salt = 0,
  recentLines?: ReadonlySet<string>,
): string => {
  const start = (batchSeed(batchId) + salt) % options.length;
  if (recentLines && recentLines.size > 0) {
    for (let step = 0; step < options.length; step++) {
      const candidate = options[(start + step) % options.length]!;
      if (!recentLines.has(candidate)) return candidate;
    }
  }
  return options[start] ?? options[0];
};
function closingQuestion(
  count: number,
  batchId: string,
  electronics = false,
  product?: DealProduct,
  recentLines?: ReadonlySet<string>,
): string {
  if (count === 1 && electronics) return pickByBatch(DEAL_ELECTRONICS_CLOSING_QUESTIONS, batchId, 0, recentLines);
  if (count === 1 && product !== undefined) {
    const family = dealProductFamily(product);
    if (isFoodDealProduct(product) || (family !== null && FOOD_CLOSING_FAMILIES.has(family)))
      return pickByBatch(DEAL_FOOD_CLOSING_QUESTIONS, batchId, 0, recentLines);
    if (dealTopicTag([product]) === "자취템") return pickByBatch(DEAL_LIVING_CLOSING_QUESTIONS, batchId, 0, recentLines);
  }
  const options = DEAL_CLOSING_QUESTIONS[count === 1 ? 1 : count === 2 ? 2 : 3];
  return pickByBatch(options, batchId, 0, recentLines);
}

/** One shopping consideration, grounded in the verified pack, delivery or product use. No invented comparisons or ownership. */
function buyingReason(
  product: DealProduct,
  offer: ReturnType<typeof dealDisplayOffer>,
  batchId: string,
  recentLines?: ReadonlySet<string>,
): string {
  // Salt 1 aligns index 0 with historical fixture batchId "deal-2026-11-15-1" (sum=977) while rotating across consecutive days.
  const pick = (options: readonly [string, ...string[]]) => pickByBatch(options, batchId, 1, recentLines);
  const family = dealProductFamily(product);
  const pieces = offer?.pieces;
  if (pieces && pieces.count >= 12 && ["개", "캔", "병", "봉", "팩", "롤", "포", "구"].includes(pieces.unit) &&
    ["water", "beverage", "snack", "ramen_noodle", "tissue"].includes(family ?? "")) {
    const share = [4, 3, 2].find(n => pieces.count % n === 0);
    if (share) {
      const each = pieces.count / share;
      return pick([
        `${share}명이 나누면 한 사람당 ${each}${pieces.unit}씩이야.`,
        `${pieces.count}${pieces.unit} 묶음이라 ${share}명이서 ${each}${pieces.unit}씩 나눠 갖기 딱 맞아.`,
        `혼자 쓰기 많으면 ${share}명이 ${each}${pieces.unit}씩 소분해서 채워두기 편해.`,
      ]);
    }
  }
  switch (family) {
    case "tissue":
      return pieces ? pick([
        `${pieces.count}${pieces.unit} 대용량이라 쟁여두면 한동안 신경 안 써도 돼.`,
        `${pieces.count}${pieces.unit} 묶음이라 자주 떨어지는 집이면 한 번에 채워두기 편해.`,
        `${pieces.count}${pieces.unit} 구성이라 보관 자리만 맞으면 장볼 때마다 안 챙겨도 돼.`,
      ]) : pick([
        "휴지나 물티슈는 떨어질 때쯤 급하게 사면 아까워서 매수랑 두께 구성부터 보게 돼.",
        "매일 꺼내 쓰는 소모품이라 겹수랑 매수 옵션이 평소 쓰던 거랑 맞는지 먼저 봐.",
        "생필품은 두께랑 매수 차이가 체감돼서 상세 규격부터 확인하고 고르면 실패가 적어.",
      ]);
    case "detergent":
      return offer ? pick([
        `${offer.pack} 기준이라 자주 쓰는 세제면 평소 사던 한 통 값이랑 비교해 보기 좋아.`,
        `${offer.pack} 기준이라 리필 주기 짧은 집이면 용량 구성부터 맞춰보기 편해.`,
        `${offer.pack} 기준이라 드럼이랑 일반 겸용 여부랑 향 옵션만 확인하면 바로 쓰기 좋아.`,
      ]) : pick([
        "자주 쓰는 세제는 용량이랑 리필 여부에 따라 체감가가 달라서 구성부터 챙겨보게 돼.",
        "세제는 일반용이랑 드럼용이 나뉘는 경우가 많아서 향이랑 용량 옵션부터 확인해 봐.",
        "매일 쓰는 세탁 소모품이라 본품인지 리필인지 구성부터 먼저 맞춰보면 편해.",
      ]);
    case "battery": return pick([
      "리모컨이나 무선 마우스용으로 쟁여두기 좋은 소모품이라 규격 맞으면 챙겨두기 좋아.",
      "집에 건전지 떨어지면 은근 귀찮아서 AA랑 AAA 규격만 맞으면 미리 채워두기 편해.",
      "생활 가전마다 은근 자주 쓰이는 소모품이라 수량이랑 사이즈부터 확인해 두면 좋아.",
    ]);
    case "kitchen_supply": return pick([
      "매일 꺼내 쓰는 주방 소모품이라 평소 쓰던 사이즈랑 매수 맞는지 보고 고르면 딱이야.",
      "주방 소모품은 크기랑 매수가 딱 맞아야 편해서 규격 옵션부터 먼저 확인해 봐.",
      "금방 줄어드는 주방 품목이라 평소 쓰는 사이즈랑 구성이 같은지부터 보면 실패가 적어.",
    ]);
    case "body_hair":
      return offer ? pick([
        `매일 쓰는 용품이라 ${offer.pack} 구성이면 한동안 넉넉하게 쓸 수 있어.`,
        `${offer.pack} 구성이라 욕실에 미리 채워두고 쓰기 편한 용량이야.`,
        `자주 비는 욕실 품목이라 ${offer.pack} 구성에 향 옵션만 맞으면 바로 챙기기 좋아.`,
      ]) : pick([
        "매일 쓰는 용품은 용량 대비 체감가가 중요해서 향이랑 용량 구성부터 체크하게 돼.",
        "욕실 소모품은 본품이랑 리필 구성 차이가 커서 용량이랑 향 옵션부터 맞춰봐.",
        "피부나 두피에 매일 닿는 품목이라 타입이랑 용량 구성부터 확인해 두면 편해.",
      ]);
    case "oral_care":
      return offer ? pick([
        `${offer.pack} 묶음이라 집이랑 회사에 나눠 두고 쓰기 딱 좋아.`,
        `${offer.pack} 구성이라 가족이나 자취방 비상용으로 나눠 챙겨두기 편해.`,
        `매일 쓰는 구강 용품이라 ${offer.pack} 묶음이면 한동안 다시 안 사도 돼.`,
      ]) : pick([
        "집이랑 회사에 따로 두고 쓰기 좋은 품목이라 수량이랑 옵션을 미리 맞춰두면 편해.",
        "매일 쓰는 소모품이라 수량 구성이랑 타입 옵션부터 먼저 확인해 보면 좋아.",
        "떨어지기 전에 챙겨두면 편한 품목이라 구성이랑 개수를 먼저 살펴봐.",
      ]);
    case "water":
      return offer ? pick([
        `무겁게 마트에서 안 들고 와도 되는 ${offer.pack} 구성이라 평소 한 병 값이랑 비교해 보기 좋아.`,
        `${offer.pack} 묶음이라 집 앞까지 받아두면 한동안 물 사러 나갈 일이 줄어.`,
        `${offer.pack} 구성이라 보관 자리만 괜찮으면 평소 마시는 용량 기준으로 비교해 보기 좋아.`,
      ]) : pick([
        "옵션마다 용량이랑 개수가 다르니까 평소 마시던 규격이랑 맞는지부터 확인해 봐.",
        "생수는 병당 용량이랑 묶음 수량 차이가 커서 옵션 표기부터 먼저 보는 게 좋아.",
        "무겁게 들고 오기 번거로운 품목이라 병 용량이랑 수량 구성부터 확인해 봐.",
      ]);
    case "beverage":
      return offer ? pick([
        `냉장고에 채워두기 좋은 ${offer.pack} 구성이라 평소 편의점이나 마트 값이랑 비교해 보기 좋아.`,
        `${offer.pack} 묶음이라 집이나 사무실에 두고 꺼내 마시기 편한 구성이야.`,
        `음료는 낱개랑 묶음 체감 차이가 커서 ${offer.pack} 구성으로 한 번 따져보기 좋아.`,
      ]) : pick([
        "옵션마다 용량이랑 개수가 다르니까 평소 마시던 구성이랑 맞는지부터 확인해 봐.",
        "음료는 캔이랑 페트 용량 차이가 꽤 나서 상세 옵션의 수량부터 먼저 확인해 봐.",
        "자주 마시는 음료라도 맛이랑 용량 옵션이 갈리니까 상세 표기부터 체크해 봐.",
      ]);
    case "ramen_noodle":
      return offer ? pick([
        `야식이나 주말 한 끼로 딱인 ${offer.pack} 묶음이라 평소 마트 봉지 값이랑 비교해 보기 좋아.`,
        `${offer.pack} 구성이라 비상식량처럼 찬장에 채워두면 든든한 묶음이야.`,
        `자주 찾는 면류라 ${offer.pack} 기준이면 평소 장볼 때 사던 가격대랑 바로 비교돼.`,
      ]) : pick([
        "야식이나 주말 한 끼용으로 쟁여두기 좋으니까 묶음 수량이랑 맛 구성부터 확인해 봐.",
        "면류는 봉지랑 컵 구성 차이가 커서 수량이랑 유통기한 안내부터 챙겨보면 좋아.",
        "찬장에 채워두기 좋은 품목이라 개수랑 맛 옵션이 맞는지부터 먼저 확인해 봐.",
      ]);
    case "snack":
      return offer ? pick([
        `${offer.pack} 구성이라 간식으로 쟁여두기 좋고 맛 옵션이랑 유통기한 안내도 챙겨보기 좋아.`,
        `${offer.pack} 묶음이라 회사 서랍이나 집에 두고 하나씩 꺼내 먹기 편한 구성이야.`,
        `${offer.pack} 구성이라 평소 편의점 낱개 값이랑 비교해 보고 고르기 좋아.`,
      ]) : pick([
        "간식으로 쟁여두기 전에 들어 있는 개수랑 맛 옵션부터 확인해 보면 실패가 적어.",
        "간식 묶음은 개별 포장 여부랑 중량 차이가 커서 상세 구성부터 챙겨보면 좋아.",
        "맛 옵션이랑 수량에 따라 체감이 달라지니까 상세 구성부터 한 번 살펴봐.",
      ]);
    case "pantry_meal":
      return offer ? pick([
        `${offer.pack} 구성이라 자취 반찬이나 한 끼로 쟁여두기 좋고 보관 방법만 맞으면 딱이야.`,
        `요리 귀찮은 날 꺼내 먹기 좋은 ${offer.pack} 구성이라 냉장·냉동 자리부터 보면 편해.`,
        `${offer.pack} 묶음이라 평일 저녁 대비용으로 챙겨두기 좋고 보관 조건만 확인하면 돼.`,
      ]) : pick([
        "집밥이나 자취 반찬으로 챙겨두기 좋으니까 용량이랑 보관 방법부터 확인해 봐.",
        "간편식은 냉장인지 상온인지 보관 방식이 중요해서 용량이랑 같이 먼저 체크해 봐.",
        "한 끼 대용으로 자주 찾는 품목이라 팩 수량이랑 보관 안내부터 확인하면 편해.",
      ]);
    case "tableware": return pick([
      "식기 한 번에 맞추거나 바꿔둘 타이밍이면 구성품 개수랑 사이즈부터 맞춰보기 좋아.",
      "매일 쓰는 그릇이라 식기세척기나 전자레인지 사용 가능 여부부터 확인하면 편해.",
      "세트 구성이랑 사이즈가 쓰임에 맞는지 상세 치수부터 먼저 따져보면 실패가 적어.",
    ]);
    case "cookware": return pick([
      "인덕션이랑 가스레인지 호환 여부부터 코팅 스펙까지 먼저 맞춰보면 오래 쓰기 좋아.",
      "주방 기구는 열원 호환이랑 손잡이·크기 규격이 중요해서 상세 스펙부터 확인해 봐.",
      "매일 불 위에 올리는 품목이라 인덕션 지원 여부랑 무게감 후기부터 챙겨보면 좋아.",
    ]);
    case "mouse": return pick([
      "손에 맞는 무게랑 버튼 배열이 중요해서 실물 스펙이랑 실사용 후기부터 챙겨보게 돼.",
      "매일 쥐는 기기라 그립감이랑 연결 방식이 작업 환경에 맞는지부터 확인해 봐.",
      "무선 연결 방식이랑 클릭감 취향이 갈려서 상세 스펙이랑 후기부터 같이 보면 좋아.",
    ]);
    case "printer": return pick([
      "본체 값만큼 잉크나 토너 유지비도 중요해서 호환 소모품 가격까지 같이 따져보면 좋아.",
      "프린터는 설치 공간이랑 무선 인쇄 지원 여부가 중요해서 스펙표부터 먼저 확인해 봐.",
      "출력 방식이랑 소모품 교체 비용까지 같이 챙겨보면 오래 쓸 때 부담이 적어.",
    ]);
    case "heating": return pick([
      "놓을 자리 크기랑 소비전력만 맞으면 바로 꺼내 쓰기 좋아서 상세 치수부터 보게 돼.",
      "계절 가전은 소비전력이랑 소음 체감이 중요해서 스펙표랑 실사용 후기부터 확인해 봐.",
      "안전 기능이나 타이머 유무가 은근 편해서 상세 옵션부터 먼저 따져보면 좋아.",
    ]);
    case "vacuum": return pick([
      "무게랑 흡입력에 배터리 사용 시간까지 스펙 균형만 맞으면 매일 손이 자주 가.",
      "청소기는 손목 부담이랑 먼지통 비우는 방식이 중요해서 구성품이랑 무게부터 확인해 봐.",
      "거치대 포함 여부랑 필터 교체 방식까지 같이 살펴보면 관리할 때 훨씬 편해.",
    ]);
    case "camera": return pick([
      "화각이랑 저장 방식이 용도에 맞는지 상세 스펙부터 먼저 따져보면 선택이 쉬워져.",
      "설치 위치에 맞는 전원 방식이랑 앱 연동 지원을 먼저 확인해 두면 깔끔해.",
      "화질 스펙이랑 저장 매체 호환 여부를 상세표에서 먼저 맞춰보면 실패가 적어.",
    ]);
    case "monitor": return pick([
      "책상 깊이에 맞는 화면 크기랑 주사율 스펙이 중요해서 상세 스펙표부터 챙겨보게 돼.",
      "모니터는 패널 종류랑 포트 구성이 작업 환경에 맞는지부터 확인하면 선택이 빨라져.",
      "스탠드 조절 범위랑 베사홀 지원 여부까지 같이 체크해 두면 책상 세팅이 편해.",
    ]);
    case "keyboard": return pick([
      "축 종류랑 키 배열이 취향에 맞는지 타건 후기랑 옵션을 먼저 비교해 보면 좋아.",
      "키보드는 배열이랑 연결 방식에 따라 손에 익는 느낌이 달라서 스펙부터 체크해 봐.",
      "사무실이랑 집 용도에 따라 소음 체감이 달라서 스위치 옵션부터 확인해 두면 편해.",
    ]);
    case "audio": return pick([
      "출퇴근용으로 무게랑 노이즈캔슬링 스펙이 맞는지 실사용 후기랑 같이 따져보면 좋아.",
      "이어폰이나 헤드폰은 착용감이랑 멀티포인트 지원 여부가 중요해서 스펙부터 확인해 봐.",
      "통화 품질이랑 배터리 스펙은 용도마다 중요도가 달라서 상세 스펙표부터 맞춰봐.",
    ]);
    case "charger": case "storage": return pick([
      "쓰는 기기 출력이나 단자 규격이랑 맞는지 호환 표부터 확인해 두면 안전해.",
      "포트 구성이랑 최대 출력 스펙이 쓰는 기기랑 맞는지 상세표부터 체크해 봐.",
      "규격이랑 속도 등급이 기기마다 달라서 호환 안내를 먼저 맞춰보면 헛걸음이 없어.",
    ]);
    case "bedding": case "storage_box": return pick([
      "침대나 수납 자리 치수만 맞으면 바로 쓰기 좋아서 사이즈 옵션을 먼저 맞춰보게 돼.",
      "집에 놓을 공간 폭이랑 길이를 먼저 재보고 사이즈 옵션 맞추면 실패가 적어.",
      "소재랑 세탁·관리 방법까지 같이 확인해 두면 계절 바뀔 때도 편하게 쓸 수 있어.",
    ]);
  }
  if (isElectronicsDealProduct(product)) {
    return pick([
      "같은 라인업도 세부 모델마다 스펙 차이가 꽤 커서 모델명 끝자리랑 실사용 후기까지 꼭 확인해 봐.",
      "전자기기는 옵션마다 용량이나 구성품이 달라지니까 모델명 끝자리랑 스펙표부터 체크해 봐.",
      "국내 정식 AS 여부랑 상세 스펙이 쓰는 환경에 맞는지 먼저 확인해 두면 안심돼.",
    ]);
  }
  if (pieces) {
    if (product.isRocket === true) return pick([
      `${offer.pack} 묶음에 로켓배송까지 붙은 구성이라 자주 쓰는 품목이면 타이밍 맞추기 좋아.`,
      `로켓배송으로 받아볼 수 있는 ${offer.pack} 묶음이라 평소 쓰던 품목이면 비교해 보기 편해.`,
      `${offer.pack} 구성에 로켓배송 조건이라 급하게 채워야 할 때도 챙겨두기 좋아.`,
    ]);
    if (product.isFreeShipping === true) return pick([
      `${offer.pack} 묶음에 무료배송 조건이라 평소 사던 단가랑 바로 비교해 보기 좋아.`,
      `무료배송 붙은 ${offer.pack} 구성이라 수량만 맞으면 부담 없이 따져보기 좋아.`,
      `${offer.pack} 묶음에 무료배송이라 평소 사던 가격대랑 구성 비교해 보기 편해.`,
    ]);
    return pick([
      `${offer.pack} 묶음 기준이라 평소 사던 단가랑 바로 비교해 보기 좋아.`,
      `${offer.pack} 구성이라 수량만 맞으면 한 번에 채워두기 편한 조건이야.`,
      `${offer.pack} 묶음 기준이라 상세 옵션이랑 평소 구매가랑 비교해 보기 좋아.`,
    ]);
  }
  if (offer) return pick([
    `${offer.pack} 용량 기준이라 평소 장볼 때 사던 가격대랑 바로 비교해 보기 좋아.`,
    `${offer.pack} 구성이라 보관 자리랑 소비 속도만 맞으면 챙겨두기 편해.`,
    `${offer.pack} 용량 기준이라 상세 구성이랑 평소 사던 단가를 같이 비교해 봐.`,
  ]);
  if (isFoodDealProduct(product)) {
    if (product.isRocket === true) return pick([
      "로켓배송으로 바로 받아볼 수 있어서 장보기 귀찮을 때 챙겨두기 좋아.",
      "로켓배송 조건이라 냉장고 비었을 때 맞춰두기 편하고 용량 옵션부터 보면 돼.",
      "로켓배송 식품이라 보관 방법이랑 용량 구성만 맞으면 바로 챙겨두기 좋아.",
    ]);
    return pick([
      "간편하게 쟁여두기 좋은 식품이라 용량이랑 상세 구성부터 확인해 보면 딱이야.",
      "식품은 중량이랑 보관 조건이 중요해서 상세 구성부터 먼저 살펴보면 실패가 적어.",
      "집에서 두고 먹기 좋은 품목이라 용량이랑 유통기한 안내부터 챙겨보면 편해.",
    ]);
  }
  if (dealTopicTag([product]) === "자취템") {
    if (product.isRocket === true) return pick([
      "자취방에서 자주 쓰는 생활템에 로켓배송 조건이라 필요하던 타이밍이면 챙겨두기 좋아.",
      "로켓배송 붙은 생활용품이라 자취방에서 떨어졌을 때 바로 채워두기 편해.",
      "자취 생활에서 자주 손 가는 품목에 로켓배송이라 규격 옵션부터 맞춰보면 좋아.",
    ]);
    return pick([
      "자취방에서 자주 쓰게 되는 생활템이라 상세 옵션이랑 후기부터 확인해 보면 좋아.",
      "생활용품은 크기랑 구성 차이가 체감돼서 상세 스펙이랑 후기부터 살펴보면 편해.",
      "집에서 매일 쓰게 되는 품목이라 사이즈랑 옵션 구성부터 먼저 맞춰봐.",
    ]);
  }
  if (product.isRocket === true && product.isFreeShipping === true) {
    return pick([
      "로켓배송에 무료배송 조건까지 붙어서 필요하던 품목이면 옵션이랑 후기 챙겨보기 좋아.",
      "로켓배송에 무료배송 조합이라 고민하던 품목이면 상세 옵션부터 살펴보기 편해.",
      "로켓배송에 무료배송으로 받아볼 수 있어서 구성이랑 실사용 후기만 맞으면 딱이야.",
    ]);
  }
  if (product.isRocket === true) {
    return pick([
      "로켓배송으로 바로 받아볼 수 있는 품목이라 고민하던 거면 옵션이랑 후기 챙겨보기 좋아.",
      "로켓배송 조건이라 급하게 필요하던 품목이면 상세 구성부터 먼저 확인해 봐.",
      "로켓배송으로 빠르게 받을 수 있어서 평소 눈여겨보던 거면 옵션부터 체크해 봐.",
    ]);
  }
  if (product.isFreeShipping === true) {
    return pick([
      "무료배송 조건이라 부담 없이 보기 좋고 상세 옵션이랑 실사용 후기만 맞으면 딱이야.",
      "무료배송이라 단품으로 챙겨도 부담 적고 상세 구성만 맞는지 확인해 보면 돼.",
      "무료배송 붙은 구성이라 필요하던 품목이면 옵션이랑 후기부터 살펴보기 좋아.",
    ]);
  }
  return pick([
    "인기 옵션은 금방 빠지는 편이라 필요하던 품목이면 상세 구성이랑 후기부터 챙겨보면 좋아.",
    "옵션마다 구성 차이가 있을 수 있어서 상세 표기랑 실사용 후기부터 확인해 보면 편해.",
    "평소 필요하던 품목이면 규격이랑 상세 옵션을 먼저 맞춰보고 결정하면 실패가 적어.",
  ]);
}

function usableCustomTail(tail: DealCaptionTail | undefined): DealCaptionTail | undefined {
  if (tail === undefined) return undefined;
  const tip = tail.tip.trim(), question = tail.question.trim();
  if (!tip || !question || !question.endsWith("?") ||
    [tip, question].some(line => /[\r\n,，]|https?:\/\/|www\.|link\.coupang\.com|coupa\.ng|coupang\.com|고정\s*댓글/iu.test(line))) {
    return undefined;
  }
  return { tip, question };
}

export function dealCopy(
  products: readonly DealProduct[],
  batchId: string,
  candidateAt?: number,
  options?: DealCopyOptions,
): DealCopy {
  const count = products.length;
  if (count < 1 || count > DEAL_MAX_PRODUCTS || !products.every(dealProductValid) ||
    products.some(product => /최저가/u.test(product.name)) ||
    products.map((product, index) => `${index + 1}. ${product.name}\n${product.affiliateUrl}`).join("\n").length > 500)
    throw new DealError("invalid_deal_products");
  // Selection ranks the lead product first.
  const best = products[0]!;
  const electronics = isElectronicsDealProduct(best);
  const goldboxLead = !electronics && best.source === "goldbox";
  // Owner 2026-11-25 ("진짜특가"): community hot deals, not 역대가 claims. Owner 2026-12-08: cover names 전자기기 핫딜 when
  // the lead product is electronics, else 쿠팡 핫딜 (or 쿠팡 골드박스 for Goldbox leads). Owner 2026-12-10: a single product's cover
  // leads with Coupang's own price.
  const label = electronics ? "전자기기 핫딜" : goldboxLead ? "쿠팡 골드박스" : "쿠팡 핫딜";
  const leadPrice = `${formatDealWon(best.salePrice)}원`;
  const hook = count === 1 ? `${label}\n${leadPrice}에 떴어` : `${label} ${count}개\n같이 떴어`;
  const productLines = (product: DealProduct, index: number): string[] => {
    const offer = dealUnitOffer(product), delivery = dealDeliveryLabel(product);
    // Reference deal accounts lead with the final price, then how it ships, then the unit price; no community is named.
    return [`${index + 1}. ${offer?.label ?? captionName(product)}`, [`${product.salePrice}원`,
      ...delivery === undefined ? [] : [delivery], ...offer ? [offer.unitPrice] : []].join(" · ")];
  };
  const arm = candidateAt === undefined ? undefined : dealHeadlineArm(candidateAt);
  const single = count === 1 && !arm && best.originalPrice === undefined && best.optionName === undefined;
  const display = single ? dealDisplayOffer(best) : undefined;
  const leadOffer = single ? display : dealUnitOffer(best);
  const leadDelivery = dealDeliveryLabel(best);
  const firstLine = (() => {
    if (count === 1) {
      if (display) {
        const name = captionName({ ...best, name: display.name }, 26);
        return `${DEAL_CAPTION_LABEL} · ${name} ${display.unitPrice} · ${display.pack} 총 ${best.salePrice}원`;
      }
      if (leadOffer) {
        const withPack = `${DEAL_CAPTION_LABEL} · ${leadOffer.label} ${best.salePrice}원 (${leadOffer.unitPrice}) 떴어.`;
        if ([...withPack].length <= 68) return withPack;
        return `${DEAL_CAPTION_LABEL} · ${captionName(best, 22)} ${best.salePrice}원 (${leadOffer.unitPrice}) 떴어.`;
      }
      return `${DEAL_CAPTION_LABEL} · ${captionName(best, 26)} ${best.salePrice}원${leadDelivery === undefined ? "" : ` (${leadDelivery})`} 떴어.`;
    }
    const extra = ` 외 ${count - 1}개`;
    if (leadOffer) {
      const withPack = `${DEAL_CAPTION_LABEL} · ${leadOffer.label} ${best.salePrice}원 (${leadOffer.unitPrice})${extra} 떴어.`;
      if ([...withPack].length <= 68) return withPack;
      return `${DEAL_CAPTION_LABEL} · ${captionName(best, 22)} ${best.salePrice}원 (${leadOffer.unitPrice})${extra} 떴어.`;
    }
    return `${DEAL_CAPTION_LABEL} · ${captionName(best, 24)} ${best.salePrice}원${extra} 떴어.`;
  })();
  const recentLines = recentCaptionLines(options?.recentCaptions);
  const customTail = single ? usableCustomTail(options?.tail) : undefined;
  // Owner 2026-11-29: keep main body free of affiliate URLs (pinned-reply-only) to avoid feed reach suppression.
  // 은지 tells a friend in plain 반말 that it dropped cheap; no usage claims and no commas, so caption amounts carry no digit grouping.
  const pointer = count === 1
    ? pickByBatch(DEAL_SINGLE_POINTERS, batchId, 1, recentLines)
    : "고정댓글 1번 링크에서 지금 가격을 확인해 봐.";
  const opening = [
    // Owner 2026-11-26 ("고지 문구: '광고' 짧게+가격 첫줄"): the short label opens the first line and the price hook follows on it.
    firstLine,
    // Threads folds the caption after its first lines; the link pointer sits there so a feed reader sees where to tap
    // (2026-11-21: 348 views and 88 replies on a deal post brought 2 clicks while the pointer was the last line).
    pointer,
    "",
  ];
  const question = customTail?.question ?? closingQuestion(count, batchId, electronics, best, recentLines);
  const singleBody = single ? [customTail?.tip ?? buyingReason(best, display, batchId, recentLines)] : [];
  const detailed = count === 1
    ? [...opening, ...(singleBody.length > 0 ? [...singleBody, ""] : []), question]
    : [...opening, ...products.flatMap((product, index) => [...productLines(product, index), ""]),
      // An easy question leaves room to reply; replies weigh more than likes for reach.
      question,
      "다른 상품 링크도 고정댓글에 같은 번호로 모아뒀어.",
    ];
  const compactFallback = count === 1
    ? [firstLine, pointer, "", question]
    : [...opening, ...products.map((product, index) => `${index + 1}. ${captionName(product)} · ${product.salePrice}원`)];
  const lines = originalPostLength(detailed.join("\n")) <= 500 ? detailed : compactFallback;
  const controlCaption = lines.join("\n");
  if (originalPostLength(controlCaption) > 500 || !captionDisclosureFirst(controlCaption)) throw new DealError("invalid_deal_products");
  const treatment = arm && dealUnitOffer(best);
  const treatmentCaption = treatment && [`${DEAL_CAPTION_LABEL} · ${treatment.item}. ${treatment.unitPrice}.`, ...lines.slice(1)].join("\n");
  const eligible = treatmentCaption !== undefined && originalPostLength(treatmentCaption) <= 500;
  const caption = arm === "B" && eligible ? treatmentCaption : controlCaption;
  const headlineVariant = arm && (eligible ? arm : `${arm}_skipped` as const);
  const coverSubtitle = display ? captionName({ ...best, name: display.name }, 26)
    : count === 1 ? (leadOffer ? `${captionName(best, 16)} · ${leadOffer.unitPrice}` : captionName(best, 26))
    : products.slice(0, 2).map(product => captionName(product, 14)).join(" · ");
  const headline = display?.unitPrice.replace(/(\d+)원$/u, (_, digits) => formatDealWon(Number(digits)) + "원");
  return { topic: batchId, caption, ...(headlineVariant ? { headlineVariant } : {}), deal: true,
    ...(single ? { singleCover: { section: label, ...(display ? { pack: display.pack } : {}), total: leadPrice } } : {}), slides: [
    { role: "cover", act: "기", title: headline ?? (single ? leadPrice : hook), subtitle: coverSubtitle, body: "",
      highlight: headline ?? (count === 1 ? leadPrice : goldboxLead ? "골드박스" : "핫딜") },
    ...products.map((product, index) => {
      const tag = dealPriceTag(product), delivery = dealDeliveryLabel(product), offer = single ? display : dealUnitOffer(product);
      return { role: "tip" as const, act: index < count - 1 ? "승" as const : "전" as const,
        title: offer?.label ?? cleanDealName(product), body: tag, highlight: tag, ...delivery === undefined ? {} : { dealDelivery: delivery },
        dealFacts: dealFacts(product, offer ?? null), dealPrice: { sale: product.salePrice } };
    }),
    { role: "closing", act: "결", title: "링크는 고정댓글에", highlight: "고정댓글", cta: "고정댓글에서 바로 확인해", body: DEAL_DISCLOSURE },
  ] };
}

/** Text-only single-product deal post for the 14-day format trial: same verified facts, disclosure and pinned-link split, zero images. */
export function dealTextCopy(
  products: readonly DealProduct[],
  batchId: string,
  options?: DealCopyOptions,
): DealTextPost {
  if (products.length !== 1 || !products.every(dealProductValid) ||
    products.some(product => /최저가/u.test(product.name)) ||
    products.map((product, index) => `${index + 1}. ${product.name}\n${product.affiliateUrl}`).join("\n").length > 500)
    throw new DealError("invalid_deal_products");
  const best = products[0]!;
  const electronics = isElectronicsDealProduct(best);
  const display = dealDisplayOffer(best);
  const delivery = dealDeliveryLabel(best);
  const recentLines = recentCaptionLines(options?.recentCaptions);
  const customTail = usableCustomTail(options?.tail);
  const firstLine = display
    ? `${DEAL_CAPTION_LABEL} · ${captionName({ ...best, name: display.name }, 26)} ${display.unitPrice} · ${display.pack} 총 ${best.salePrice}원`
    : `${DEAL_CAPTION_LABEL} · ${captionName(best, 26)} ${best.salePrice}원${delivery === undefined ? "" : ` (${delivery})`} 떴어.`;
  const deliveryLine = display && delivery !== undefined ? [`${delivery} 기준이야.`] : [];
  const pointer = pickByBatch(DEAL_SINGLE_POINTERS, batchId, 1, recentLines);
  const tip = customTail?.tip ?? buyingReason(best, display, batchId, recentLines);
  const question = customTail?.question ?? closingQuestion(1, batchId, electronics, best, recentLines);
  const detailed = [firstLine, pointer, "", ...deliveryLine, tip, "", question];
  const compact = [firstLine, pointer, "", question];
  const caption = (originalPostLength(detailed.join("\n")) <= 500 ? detailed : compact).join("\n");
  if (originalPostLength(caption) > 500 || !captionDisclosureFirst(caption) ||
    /[,，]|https?:\/\/|www\.|link\.coupang\.com|coupa\.ng|coupang\.com/iu.test(caption))
    throw new DealError("invalid_deal_products");
  return { topic: batchId, caption, deal: true };
}

function preventOrphan(html: string, maxTail = 8): string {
  const markStart = html.indexOf("<mark>"), markEnd = html.indexOf("</mark>");
  const space = html.lastIndexOf(" ");
  if (space < 0 || (markStart >= 0 && space > markStart && space < markEnd)) return html;
  const tail = html.slice(space + 1).replace(/<\/?mark>/gu, "");
  return [...tail].length <= maxTail ? `${html.slice(0, space)}&#160;${html.slice(space + 1)}` : html;
}

function highlightCopy(text: string, phrase: string, bindTail = false): string {
  const index = text.indexOf(phrase);
  if (!phrase || index < 0 || /[\n#<>]/u.test(phrase)) throw new DealError("invalid_deal_copy");
  const prefix = bindKoreanNouns(escapeHtml(text.slice(0, index)));
  const suffix = bindKoreanNouns(escapeHtml(text.slice(index + phrase.length)));
  const marked = `${prefix}<mark>${escapeHtml(phrase)}</mark>${suffix}`;
  return bindTail ? preventOrphan(marked) : marked;
}


/** The fact rows replacing the Lowchart price-position chart: label left, value right, one line each. */
function dealFactsHtml(facts: readonly DealFact[]): string {
  if (facts.length < 1 || facts.length > 2) throw new DealError("invalid_deal_products");
  return `<dl class="deal-facts">${facts.map(fact =>
    `<div class="deal-fact"><dt>${escapeHtml(fact.label)}</dt><dd>${escapeHtml(fact.value)}</dd></div>`).join("")}</dl>`;
}

function renderCoverPreviewCard(slide: DealSlide, imageSrc: string, number: number, count: number, singleCover: boolean): string {
  const price = slide.dealPrice;
  if (!price) throw new DealError("invalid_deal_products");
  // Current single-item covers lead with the product and price. The chip points directly to the pinned link.
  const unitPrice = slide.dealFacts?.find(fact => fact.label === "단가")?.value;
  const unitHero = count === 1 && unitPrice !== undefined && [...unitPrice].length <= 15;
  const main = singleCover ? "구매 링크는 고정댓글에" : count === 1 ? (unitHero ? unitPrice : slide.body) : `${formatDealWon(price.sale)}원`;
  const sub = singleCover ? slide.dealDelivery : count === 1 ? (unitHero ? slide.body : unitPrice)
    : count === 2 ? (unitPrice ?? slide.dealDelivery)
    : (unitPrice && [...unitPrice].length <= 10 ? unitPrice : slide.dealDelivery);
  return `<article class="cover-card">
    <div class="cover-photo-frame"><img alt="" src="${imageSrc}"></div>
    ${count === 1 ? "" : `<span class="cover-no">${number}</span>`}
    <div class="cover-chip">
      <strong class="cover-chip-main">${escapeHtml(main)}</strong>
      ${sub === undefined ? "" : `<span class="cover-chip-sub">${escapeHtml(sub)}</span>`}
    </div>
  </article>`;
}

function renderClosingRecapRow(slide: DealSlide, imageSrc: string, number: number, count: number): string {
  const price = slide.dealPrice;
  if (!price) throw new DealError("invalid_deal_products");
  return `<div class="recap-item">
    ${count === 1 ? "" : `<span class="recap-no">${number}</span>`}
    <div class="recap-thumb"><img alt="" src="${imageSrc}"></div>
    <div class="recap-info">
      <span class="recap-name">${escapeHtml(compactName(slide.title))}</span>
      ${slide.dealDelivery === undefined ? "" : `<span class="recap-delivery">${escapeHtml(slide.dealDelivery)}</span>`}
    </div>
    <strong class="recap-price">${formatDealWon(price.sale)}원</strong>
  </div>`;
}

export function dealSlideHtml(copy: DealCopy, index: number, background: string, font: string,
  options: CardRenderOptions = {}, scale: number = CARD_FIT_SCALES[0]): string {
  if (!(CARD_FIT_SCALES as readonly number[]).includes(scale)) throw new DealError("invalid_deal_scale");
  const slide = copy.slides[index] as DealSlide | undefined;
  if (!copy.deal || !dealSlideCountValid(copy.slides.length) || slide === undefined) throw new DealError("invalid_deal_copy");
  const productSlides = copy.slides.slice(1, -1) as DealSlide[];
  if (productSlides.some(item => item.role !== "tip" || item.dealPrice === undefined || item.body === "" ||
    item.dealFacts === undefined)) throw new DealError("invalid_deal_products");
  // Threads shows the card at about 36%: no text may shrink below 34px at any fit scale.
  const px = (size: number) => `${Math.max(MIN_CARD_FONT, Number((size * scale).toFixed(2)))}px`;
  const date = options.editionDate ?? cardEditionDate(new Date());
  const handle = (options.accountHandle ?? PERSONAS.eunji.username).replace(/^@/u, "").toLowerCase();
  const parsedDate = Date.parse(date.replaceAll(".", "-") + "T00:00:00Z");
  if (!/^[a-z0-9._]{1,30}$/u.test(handle) || !/^\d{4}\.\d{2}\.\d{2}$/u.test(date) || !Number.isFinite(parsedDate) ||
    new Date(parsedDate).toISOString().slice(0, 10).replaceAll("-", ".") !== date) throw new DealError("invalid_deal_metadata");
  const visible = [slide.title, slide.body, slide.subtitle ?? "", slide.cta ?? ""];
  if (visible.some(text => text.includes("#") || EMOJI.test(text))) throw new DealError("invalid_deal_copy");
  const cover = slide.role === "cover", closing = slide.role === "closing";
  const pageNumber = String(index + 1).padStart(2, "0"), pageTotal = String(copy.slides.length).padStart(2, "0");

  let mainContent: string;
  if (cover) {
    const titleHtml = highlightCopy(slide.title, slide.highlight);
    const dekHtml = slide.subtitle ? preventOrphan(bindKoreanNouns(escapeHtml(slide.subtitle)), 6) : "";
    const previewCards = productSlides.map((item, idx) =>
      renderCoverPreviewCard(item, `/background/${idx + 1}.png`, idx + 1, productSlides.length, !!copy.singleCover)).join("");
    const headline = copy.singleCover
      ? `<p class="dek single-name">${dekHtml}</p>
        <h1>${titleHtml}</h1>
        ${copy.singleCover.pack ? `<p class="unit-bundle">${escapeHtml(copy.singleCover.pack)} · 총 <strong>${escapeHtml(copy.singleCover.total)}</strong></p>` : ""}`
      : `<h1>${titleHtml}</h1>${dekHtml ? `<p class="dek">${dekHtml}</p>` : ""}`;
    mainContent = `<section class="copy cover-hero">
      ${headline}
    </section>
    <section class="cover-showcase" aria-label="오늘의 핫딜 ${productSlides.length}종 미리보기">
      <div class="cover-cards-grid count-${productSlides.length}" data-count="${productSlides.length}">${previewCards}</div>
    </section>`;
  } else if (closing) {
    const titleHtml = highlightCopy(slide.title, slide.highlight, true);
    const ctaHtml = slide.cta ? preventOrphan(bindKoreanNouns(escapeHtml(slide.cta)), 6) : "";
    const recapRows = productSlides.map((item, idx) => renderClosingRecapRow(item, `/background/${idx + 1}.png`, idx + 1, productSlides.length)).join("");
    mainContent = `<section class="copy closing-card">
      <h1>${titleHtml}</h1>
      ${ctaHtml ? `<p class="cta">${ctaHtml}</p>` : ""}
    </section>
    <section class="closing-recap">
      <div class="recap-list count-${productSlides.length}">${recapRows}</div>
    </section>
    <div class="copy disclosure-box">
      <div class="disclosure-head">파트너스 활동 고지</div>
      <p class="disclosure">${preventOrphan(bindKoreanNouns(escapeHtml(slide.body)), 6)}</p>
    </div>`;
  } else {
    const price = slide.dealPrice!;
    const titleHtml = preventOrphan(bindKoreanNouns(escapeHtml(slide.title)), 6);
    const bodyHtml = highlightCopy(slide.body, slide.highlight, true);
    mainContent = `<div class="photo product-stage">
      <div class="stage-image-wrap"><img alt="" src="${background}"></div>
    </div>
    <section class="copy product-card">
      <h1>${titleHtml}</h1>
      <div class="deal-price price-row">
        <strong class="sale-price"><span class="sale-digits">${formatDealWon(price.sale)}</span><span class="sale-won">원</span></strong>
        <p class="body">${bodyHtml}</p>
      </div>
      ${dealFactsHtml(slide.dealFacts!)}
    </section>`;
  }

  return `<!doctype html><html lang="ko"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; font-src 'self'; style-src 'unsafe-inline'">
<style>
@font-face{font-family:CardSans;src:url("${font}");font-weight:400;font-style:normal;font-display:block}
@font-face{font-family:CardSans;src:url("/sans-bold.ttf");font-weight:700;font-style:normal;font-display:block}
@font-face{font-family:CardSerif;src:url("/serif.ttf");font-weight:400;font-style:normal;font-display:block}
*{box-sizing:border-box}html,body{margin:0;width:1080px;height:1350px;overflow:hidden}
body{
  --paper:#fcfaf6;
  --card:#ffffff;
  --ink:#22251f;
  --muted:#4d4f48;
  --accent:#d94326;
  --accent-ink:#b83214;
  --accent-tint:#fdece8;
  --rule:#e9e4da;
  --track:#d8d4c9;
  --tile:#efebe2;
  --quiet:#6b6d65;
  --page-top:56px;
  --page-x:80px;
  --page-bottom:58px;
  --bar-h:52px;
  --space-1:8px;
  --space-2:16px;
  --space-3:24px;
  --space-4:32px;
  --radius-sm:16px;
  --radius-md:28px;
  --radius-lg:36px;
  --radius-pill:999px;
  --font-sm:34px;
  --font-md:${px(40)};
  --font-lg:${px(44)};
  --font-body:${px(50)};
  --font-chip:${px(72)};
  --font-chip-pair:${px(60)};
  --font-chip-trio:${px(52)};
  --font-title:${px(56)};
  --font-name:${px(48)};
  --font-price:${px(112)};
  --font-display:${px(112)};
  --shadow-card:0 20px 40px -28px rgba(34,37,31,.3);
  background:var(--paper);
  color:var(--ink);
  font-family:CardSans,sans-serif;
  font-weight:400;
  font-synthesis:none;
  text-rendering:optimizeLegibility;
  -webkit-font-smoothing:antialiased;
}
.page,footer{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:var(--space-2)}
.page{position:absolute;inset:0;padding:var(--page-top) var(--page-x) var(--page-bottom);grid-template-rows:var(--bar-h) minmax(0,1fr) var(--bar-h);z-index:1}
.masthead{grid-column:1/-1;grid-row:1;display:flex;justify-content:space-between;align-items:center}
.section-label,.edition{font-size:var(--font-sm);line-height:1.35;color:var(--muted);white-space:nowrap}
.section-label{color:var(--accent-ink);font-weight:700}
.layout{grid-column:1/-1;grid-row:2;min-height:0;display:flex;flex-direction:column;gap:var(--space-3);padding:var(--space-2) 0 var(--space-3)}
h1{font-family:CardSans,sans-serif;font-weight:700;margin:0;word-break:keep-all;overflow-wrap:anywhere;text-wrap:balance}
p{margin:0;font-weight:400;word-break:keep-all;overflow-wrap:anywhere;text-wrap:pretty}
mark{color:var(--accent-ink);background:linear-gradient(180deg,transparent 62%,var(--accent-tint) 62%);font-weight:700;white-space:nowrap}
footer{grid-column:1/-1;grid-row:3;align-items:center;font-size:var(--font-sm);line-height:1.35;color:var(--quiet)}
.wordmark{grid-column:1/5;white-space:nowrap}
.image-note{grid-column:5/10;font-size:var(--font-sm);text-align:center;white-space:nowrap}
.folio{grid-column:10/-1;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}

/* COVER */
.cover-hero{flex:none;display:flex;flex-direction:column;gap:var(--space-2)}
.cover h1{font-size:${px(100)};line-height:1.2;letter-spacing:-2px;white-space:pre-line}
.cover mark{color:var(--accent)}
.cover .dek{font-size:var(--font-lg);line-height:1.4;color:var(--muted)}
.cover .single-name{font-size:${px(55)};line-height:1.22;font-weight:700;color:var(--ink)}
.single-cover h1{font-size:${px(116)};line-height:1.14;font-variant-numeric:tabular-nums}
.unit-bundle{font-size:${px(48)};line-height:1.35;font-variant-numeric:tabular-nums}
.single-cover .cover-chip-main{font-size:var(--font-lg)}
.cover-showcase{flex:1;min-height:0}
.cover-cards-grid{height:100%;display:grid;grid-template-columns:1.5fr 1fr;grid-template-rows:minmax(0,1fr) minmax(0,1fr);gap:var(--space-2)}
.cover-card{position:relative;min-height:0;min-width:0;background:var(--tile);border-radius:var(--radius-md);overflow:hidden;display:flex;flex-direction:column;padding:12px;gap:var(--space-1)}
.cover-card:first-child{grid-row:span 2}
.count-2{grid-template-columns:1fr 1fr;grid-template-rows:minmax(0,1fr)}
.count-1{grid-template-columns:1fr;grid-template-rows:minmax(0,1fr)}
.count-2 .cover-card:first-child,.count-1 .cover-card:first-child{grid-row:auto}
.cover-photo-frame{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:4px}
.cover-photo-frame img{mix-blend-mode:multiply;max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain}
.cover-no{position:absolute;top:12px;left:12px;z-index:1;min-width:52px;height:52px;border-radius:var(--radius-pill);background:var(--ink);color:#fff;font-size:var(--font-sm);line-height:52px;text-align:center;font-weight:700;font-variant-numeric:tabular-nums}
.cover-chip{position:static;flex:none;align-self:flex-start;max-width:100%;display:flex;flex-direction:column;gap:2px;background:var(--ink);color:#fff;border-radius:var(--radius-sm);padding:var(--space-1) var(--space-3)}
.count-3 .cover-chip{padding:var(--space-1) 18px}
.cover-chip-main{font-size:var(--font-chip);font-weight:700;line-height:1.1;color:#fff;letter-spacing:-1px;font-variant-numeric:tabular-nums;white-space:nowrap}
/* Several products put Coupang's price on each tile; seven digits (electronics up to 2,000,000 won) fit the narrowest tile. */
.count-2 .cover-chip-main{font-size:var(--font-chip-pair)}
.count-3 .cover-chip-main{font-size:var(--font-chip-trio)}
.cover-chip-sub{font-size:var(--font-sm);line-height:1.3;color:#fff;font-variant-numeric:tabular-nums;white-space:nowrap}
.cover-hint{font-size:var(--font-sm);color:var(--muted);text-align:right}
.cover-vs{font-size:var(--font-sm);line-height:1.3;color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}

/* PRODUCT */
.product-stage{flex:1;min-height:0;position:relative;display:flex;justify-content:center}
.stage-image-wrap{position:relative;width:100%;height:100%;background:var(--tile);border-radius:var(--radius-lg);overflow:hidden;display:flex;align-items:center;justify-content:center;padding:24px}
.stage-image-wrap img{max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;mix-blend-mode:multiply}
.product-card{display:flex;flex-direction:column;gap:var(--space-2)}
.product-card h1{font-size:var(--font-name);line-height:1.25;letter-spacing:-1px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.price-row{display:flex;align-items:flex-end;justify-content:space-between;gap:var(--space-3);width:100%}
.sale-price{display:inline-flex;align-items:baseline;gap:4px;font-weight:700;line-height:1;white-space:nowrap}
.sale-digits{font-size:var(--font-price);letter-spacing:-3px;font-variant-numeric:tabular-nums}
.sale-won{font-size:var(--font-title)}
.list-compare{display:flex;flex-direction:column;align-items:flex-end;gap:var(--space-1)}
.list-line{line-height:1.35;display:inline-flex;align-items:baseline;gap:var(--space-1);font-size:var(--font-sm);color:var(--muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.regular-price{font-size:var(--font-sm);text-decoration:line-through;text-decoration-thickness:1.5px}
.discount-num{font-size:var(--font-md);color:var(--accent-ink);font-weight:700}
.product-card .body{flex:1;min-width:0;text-align:right;font-size:var(--font-lg);line-height:1.3;color:var(--accent-ink);padding-bottom:8px}
.product-card .body mark{background:none;color:inherit;white-space:normal}
.deal-facts{margin:0;display:flex;flex-direction:column;border-top:2px solid var(--ink)}
.deal-fact{display:flex;justify-content:space-between;align-items:baseline;gap:var(--space-3);padding:var(--space-2) 0;border-bottom:1px solid var(--rule)}
.deal-fact dt{font-size:var(--font-sm);line-height:1.35;color:var(--muted);white-space:nowrap}
.deal-fact dd{margin:0;font-size:var(--font-md);line-height:1.35;font-weight:700;color:var(--ink);white-space:nowrap;font-variant-numeric:tabular-nums}

/* CLOSING */
.closing-card{display:flex;flex-direction:column;gap:var(--space-1);padding-top:var(--space-2)}
.closing-card h1{font-size:var(--font-display);line-height:1.2;letter-spacing:-2px}
.closing-card .cta{font-size:var(--font-lg);line-height:1.4;color:var(--accent-ink);font-weight:700}
.closing-recap{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:center;gap:var(--space-1)}
.recap-note{font-size:var(--font-sm);color:var(--muted)}
.recap-no{font-size:var(--font-sm);color:var(--accent-ink);font-weight:700;font-variant-numeric:tabular-nums}
.recap-item{display:grid;grid-template-columns:24px 120px minmax(0,1fr) auto;align-items:center;column-gap:var(--space-3);padding:var(--space-2) 0;border-bottom:1px solid var(--rule)}
.recap-item:last-child{border-bottom:none}
.recap-thumb{width:120px;height:120px;background:var(--tile);border-radius:var(--radius-sm);overflow:hidden}
.recap-thumb img{width:100%;height:100%;object-fit:cover;mix-blend-mode:multiply}
.recap-info{display:flex;flex-direction:column;gap:4px;min-width:0}
.recap-name{font-size:var(--font-md);font-weight:700;line-height:1.3;word-break:keep-all;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.recap-delivery{font-size:var(--font-sm);color:var(--accent-ink);font-weight:700;word-break:keep-all}
.recap-price{font-size:var(--font-lg);color:var(--ink);font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}
.recap-list.count-1 .recap-item{background:var(--card);border:1.5px solid var(--rule);border-radius:var(--radius-md);padding:28px 32px;grid-template-columns:176px minmax(0,1fr) auto;border-bottom:none}
.recap-list.count-1 .recap-thumb{width:176px;height:176px}
.recap-list.count-1 .recap-name{font-size:var(--font-lg)}
.recap-list.count-1 .recap-price{font-size:var(--font-title)}
.disclosure-box{background:var(--accent-tint);border-radius:var(--radius-md);padding:var(--space-3) var(--space-4);display:flex;flex-direction:column;gap:var(--space-1)}
.disclosure-head{font-size:var(--font-sm);color:var(--accent-ink);font-weight:700}
.disclosure{font-size:var(--font-md);line-height:1.45;color:var(--ink)}
</style>
<body class="${cover ? (copy.singleCover ? "cover deal-cover single-cover" : "cover deal-cover") : closing ? "inner closing deal-closing" : "inner product deal-product"}" data-role="${slide.role}">
<main class="page">
  <header class="masthead">
    <span class="section-label">${copy.singleCover ? escapeHtml(copy.singleCover.section) : copy.slides[0]?.title.startsWith("전자기기 핫딜") ? "전자기기 핫딜" : copy.slides[0]?.title.startsWith("쿠팡 골드박스") ? "쿠팡 골드박스" : "쿠팡 핫딜"}</span>
    <span class="edition">${date}</span>
  </header>
  <div class="layout">${mainContent}</div>
  <footer>
    <span class="wordmark">@${escapeHtml(handle)}</span>
    <span class="image-note">쿠팡 상품 사진 · 광고</span>
    <span class="folio">${pageNumber} / ${pageTotal}</span>
  </footer>
</main>
</body></html>`;
}

export async function renderDealCards(copy: CardCopy, backgrounds: readonly Uint8Array[], fontPath: string,
  options: CardRenderOptions = {}): Promise<readonly Uint8Array[]> {
  if (!copy.deal || !dealSlideCountValid(copy.slides.length) || backgrounds.length !== copy.slides.length)
    throw new Error("card_backgrounds_invalid");
  const normalized = await Promise.all(backgrounds.map(bytes => new Bun.Image(bytes).png().bytes()));
  const edition = { ...options, editionDate: options.editionDate ?? cardEditionDate(new Date()) };
  const pages = CARD_FIT_SCALES.map(scale =>
    copy.slides.map((_, index) => dealSlideHtml(copy, index, `/background/${index}.png`, "/sans.ttf", edition, scale)));
  return composeSlides({
    fontPath,
    serifFontPath: options.serifFontPath ?? DEFAULT_CARD_SERIF_FONT,
    pages,
    backgrounds: normalized,
    width: CARD_WIDTH,
    height: CARD_HEIGHT,
  }, async (view, load) => {
    const images: Uint8Array[] = [];
    for (let index = 0; index < copy.slides.length; index++) {
      let fitted = false, lastMeasures = "[]";
      for (let step = 0; step < CARD_FIT_SCALES.length && !fitted; step++) {
        await load(index, step);
        const check = await view.evaluate(`(async () => {
          await Promise.all([...document.images].map(image => image.decode()));
          const rect = el => el.getBoundingClientRect();
          // The extent of an element's own text, which may overflow its box on either side.
          const textRect = el => { const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect(); };
          const lines = el => rect(el).height / parseFloat(getComputedStyle(el).lineHeight);
          const title = document.querySelector('h1');
          const section = document.querySelector('.copy');
          const footer = document.querySelector('footer');
          const masthead = document.querySelector('.masthead');
          const role = document.body.dataset.role || '';
          const paragraphs = [...document.querySelectorAll('.copy p')];
          const singleLine = [...document.querySelectorAll('.section-label,.edition,.wordmark,.image-note,.folio,.discount-num,.sale-digits')];
          const titleOk = title !== null && lines(title) <= (role === 'closing' ? 1.2 : 2.15) && title.scrollWidth <= title.clientWidth + 1;
          const paragraphOk = p => lines(p) <= (p.classList.contains('disclosure') ? 3.2 : p.classList.contains('body') || p.classList.contains('dek') ? 2.2 : 1.3) &&
            p.scrollWidth <= p.clientWidth + 1;
          const singleOk = singleLine.every(el => lines(el) <= 1.15 && el.scrollWidth <= el.clientWidth + 1);
          const facts = [...document.querySelectorAll('.deal-facts,.deal-fact')];
          const minFont = ${MIN_CARD_FONT};
          const textTooSmall = [...document.querySelectorAll('.page *')].some(el =>
            [...el.childNodes].some(node => node.nodeType === 3 && node.textContent.trim() !== '') && parseFloat(getComputedStyle(el).fontSize) < minFont);
          const boundsOk = [title, ...paragraphs, ...facts].every(el => {
            const r = rect(el);
            return r.left >= 79 && r.right <= 1001 && r.top >= rect(masthead).bottom && r.bottom <= rect(footer).top;
          });
          let roleOk = rect(section).bottom + 16 <= rect(footer).top && rect(footer).bottom <= 1293;
          const fontPx = el => parseFloat(getComputedStyle(el).fontSize);
          if (role === 'cover') {
            const showcase = document.querySelector('.cover-showcase');
            const cards = [...document.querySelectorAll('.cover-card')];
            roleOk = roleOk && showcase !== null && cards.length === Number(document.querySelector('.cover-cards-grid')?.dataset.count) &&
              rect(showcase).top >= rect(section).bottom + 12 &&
              rect(showcase).bottom + 16 <= rect(footer).top &&
              cards.every(card => [...card.children].every(child => rect(child).bottom <= rect(card).bottom + 1 && child.scrollWidth <= child.clientWidth + 1 && rect(child).right <= rect(card).right)) &&
              [...document.querySelectorAll('.cover-photo-frame')].every(frame => rect(frame).height >= 150);
          } else if (role === 'tip') {
            const photo = document.querySelector('.product-stage');
            const sale = document.querySelector('.sale-digits');
            const price = document.querySelector('.sale-price');
            const list = document.querySelector('.deal-facts');
            const body = document.querySelector('.body');
            const row = document.querySelector('.price-row');
            const factsOk = [...document.querySelectorAll('.deal-fact')].every(fact => {
              const [term, value] = [fact.querySelector('dt'), fact.querySelector('dd')];
              return term !== null && value !== null && rect(term).right < rect(value).left && lines(value) <= 1.15;
            });
            roleOk = roleOk && photo !== null && list !== null && body !== null && row !== null && sale !== null && price !== null &&
              rect(section).top >= rect(photo).bottom + 12 &&
              rect(row).bottom <= rect(list).top + 1 && textRect(body).right <= rect(row).right + 1 &&
              rect(price).right < textRect(body).left &&
              rect(list).bottom <= rect(section).bottom + 1 && facts.every(el => el.scrollWidth <= el.clientWidth + 1) && factsOk &&
              rect(document.querySelector('.stage-image-wrap')).height >= 300 &&
              fontPx(sale) >= 72 && fontPx(sale) > fontPx(body);
          } else if (role === 'closing') {
            const recap = document.querySelector('.closing-recap');
            const box = document.querySelector('.disclosure-box');
            const disc = document.querySelector('.disclosure');
            // Each recap row keeps its delivery inside its column, clear of the price (the clamped name clips its own overflow).
            const recapOk = [...document.querySelectorAll('.recap-item')].every(item => {
              const info = item.querySelector('.recap-info'), price = item.querySelector('.recap-price');
              const delivery = item.querySelector('.recap-delivery');
              return info !== null && price !== null && rect(info).right <= rect(price).left && (delivery === null ||
                delivery.scrollWidth <= delivery.clientWidth + 1 && textRect(delivery).right <= rect(info).right + 1);
            });
            roleOk = roleOk && recap !== null && box !== null && disc !== null && recapOk &&
              rect(section).bottom + 12 <= rect(recap).top && rect(recap).bottom + 12 <= rect(box).top &&
              rect(box).bottom + 16 <= rect(footer).top && fontPx(disc) >= minFont;
          }
          const fits = !textTooSmall && titleOk && paragraphs.every(paragraphOk) && singleOk && boundsOk && roleOk;
          const measures = [...document.querySelectorAll('h1,.copy,.product-stage,.deal-facts,.cover-showcase,.closing-recap,.body,.dek,.cta,.disclosure,footer')]
            .map(e => ({ tag: e.tagName, kind: e.className, top: Math.round(rect(e).top), bottom: Math.round(rect(e).bottom),
              height: Math.round(rect(e).height), width: Math.round(rect(e).width), scroll: e.scrollWidth }));
          return JSON.stringify({ fits, measures });
        })()`);
        const parsed = JSON.parse(String(check)) as { fits: boolean; measures: unknown };
        if (!parsed.fits) {
          lastMeasures = JSON.stringify(parsed.measures);
          continue;
        }
        fitted = true;
        const bytes = new Uint8Array(await (await view.screenshot()).arrayBuffer());
        const metadata = await new Bun.Image(bytes).metadata();
        if (metadata.width !== CARD_WIDTH || metadata.height !== CARD_HEIGHT) throw new Error("card_dimensions");
        images.push(bytes);
      }
      if (!fitted) throw new Error("card_layout_overflow:" + lastMeasures);
    }
    return images;
  });
}

export interface DealCardPorts {
  readonly photo: (product: DealProduct) => Promise<Uint8Array>;
  readonly render?: typeof renderDealCards;
}
/** Product photo downloads are restricted to the validated source CDN, with no redirects or credentials. */
async function productPhoto(product: DealProduct): Promise<Uint8Array> {
  if (!dealProductValid(product)) throw new DealError("invalid_product_image");
  // The listing carries a 212px thumbnail; the CDN serves the same image at 492px for a sharp full-width stage, and the listed size stays the fallback.
  const sharpUrl = product.imageUrl.replace("/212x212ex/", "/492x492ex/");
  const fetchImage = (url: string) => fetch(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  const sharp = sharpUrl === product.imageUrl ? null : await fetchImage(sharpUrl).catch(() => null);
  const response = sharp?.ok ? sharp : await fetchImage(product.imageUrl);
  if (!response.ok || !response.body || !["image/jpeg", "image/png", "image/webp"].includes(response.headers.get("content-type")?.split(";")[0] ?? ""))
    throw new DealError("invalid_product_image");
  const bytes = await readBoundedBytes(response, 10_485_760).catch(() => { throw new DealError("invalid_product_image"); });
  const image = new Bun.Image(bytes), metadata = await image.metadata();
  if (metadata.width < 100 || metadata.height < 100 || metadata.width > 8192 || metadata.height > 8192)
    throw new DealError("invalid_product_image");
  return image.png().bytes();
}
export async function generateDealCard(products: readonly DealProduct[], batchId: string, now: number,
  fontPath: string, serifFontPath?: string, accountHandle?: string,
  ports: DealCardPorts = { photo: productPhoto, render: renderDealCards },
  options?: DealCopyOptions): Promise<DealCard> {
  const copy = dealCopy(products, batchId, now, options);
  const photos = await Promise.all(products.map(product => ports.photo(product)));
  // The cover and closing deliberately reuse actual product photographs, without pretending to be distinct news photos.
  const backgrounds = [photos[0]!, ...photos, photos.at(-1)!];
  const render = ports.render ?? renderDealCards;
  const rendered = await render(copy, backgrounds, fontPath, { serifFontPath, accountHandle,
    category: "lifestyle", editionDate: cardEditionDate(new Date(now)) });
  if (rendered.length !== dealSlideCount(products.length)) throw new DealError("invalid_deal_images");
  return { copy, images: rendered.map((bytes, index) => ({ bytes,
    backgroundSha256: new Bun.CryptoHasher("sha256").update(backgrounds[index]!).digest("hex") })) };
}
