import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname, join } from "node:path";
import { isRecord as object } from "../config/record";
import { kstDay as cardPublicationDay } from "../config/kst";
import { historicalDealPriorityArm, type DealPriorityArm } from "./deal-priority";
import { historicalDealFormatArm, type DealFormatArm } from "./deal-format-trial";
import { hasQuantityPackToken } from "./deal-title-options";

export const DEAL_THEME = "coupang-deal";
/** Owner 2026-11-27 asked to reach beyond reciprocity followers, so the deal carousel joins a topic. Owner 2026-12-04
 *  ("다진행 ㄱㄱ") moved deals to 자취템; Owner 2026-12-08 expanded deals to electronics and deep-discount steals
 *  under the broad 핫딜 topic. */
export const DEAL_TOPIC_TAG = "핫딜";
export const DEAL_DISCLOSURE = "이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.";
/** Owner 2026-11-26 ("고지 문구: '광고' 짧게+가격 첫줄"): the caption opens with this label, then the price hook on the same
 *  line. Coupang's Threads guidance accepts "광고" at the very start of the post; the reply and last slide keep the sentence. */
export const DEAL_CAPTION_LABEL = "광고";
const firstLine = (text: string): string | undefined => text.split("\n").find(line => line.trim() !== "")?.trim();
/** Pre-send check: any text carrying a Partners short link must start with the exact disclosure sentence. */
export const disclosureFirst = (text: string): boolean =>
  !text.includes("link.coupang.com") || firstLine(text) === DEAL_DISCLOSURE;
/** Caption form: the first line may instead start with the exact label as its own word ("광고 · ...", never "광고주").
 *  Captions saved before 2026-11-26 open with the sentence and still pass. */
export const captionDisclosureFirst = (text: string): boolean => disclosureFirst(text) ||
  new RegExp(`^${DEAL_CAPTION_LABEL}(?![\\p{L}\\p{N}])`, "u").test(firstLine(text) ?? "");
export class DealError extends Error {
  constructor(readonly reason: string, readonly httpStatus?: number) { super(`Deal: ${reason}`); }
}
/** The two direct boards always cite the exact item. Existing sources and historical records can be title-only. */
export const DIRECT_DEAL_BOARDS = ["arca", "quasarzone"] as const;
export type DirectDealBoard = (typeof DIRECT_DEAL_BOARDS)[number];
export const isDirectDealBoard = (source: unknown): source is DirectDealBoard => DIRECT_DEAL_BOARDS.some(board => board === source);
export const DEFAULT_DEAL_BOARDS = ["ruliweb", ...DIRECT_DEAL_BOARDS] as const;
export const COMMUNITY_DEAL_SOURCES = ["algumon", "jirum", ...DEFAULT_DEAL_BOARDS] as const;
export type CommunityDealSource = (typeof COMMUNITY_DEAL_SOURCES)[number];
const PRODUCT_SOURCES = [...COMMUNITY_DEAL_SOURCES, "lowchart", "fallcent", "goldbox", "owner"] as const;
/** Community deals older than 6 h trail fresh deals. Those older than 12 h never reach Partners. */
export const DEAL_COMMUNITY_AGING_MS = 6 * 3_600_000;
export const DEAL_COMMUNITY_MAX_AGE_MS = 12 * 3_600_000;
export const DEAL_COMMUNITY_HOT_HEAT = 10;
export interface DealProduct {
  readonly productId: string;
  readonly itemId?: string;
  /** Lowchart reference history; only on products collected before owner 2026-12-10 ("로우차트는 빼버리고"). */
  readonly priceHistory?: DealPriceHistory;
  /** Coupang's own name of the exact listed option: its Partners search or Goldbox row (community posts and owner links
   *  always search). Products collected before 2026-12-10 may carry the community title, with `optionName` naming the option. */
  readonly name: string;
  /** Lowchart's structured name of the final linked product/item; only on products collected before 2026-12-10. */
  readonly optionName?: string;
  readonly imageUrl: string;
  /** The Lowchart average and the saving against it; only on products collected before 2026-12-10. */
  readonly originalPrice?: number;
  readonly salePrice: number;
  readonly discountRate?: number;
  readonly reviewCount?: number;
  readonly category: string;
  readonly productUrl: string;
  readonly affiliateUrl: string;
  /** Partners channel ID used to generate this affiliate link, when configured or retained from history. */
  readonly channelId?: string;
  readonly observedAt: string;
  readonly aggregatorLabel?: string;
  readonly coupangBadge?: string;
  /** `lowchart` and `fallcent` remain only on stored products from their retired discovery. */
  readonly source: (typeof PRODUCT_SOURCES)[number];
  /** Hot-deal community whose post surfaced the deal (뽐뿌, 루리웹 ...); absent for Goldbox, owner links and older products.
   *  Evidence only: no card or caption names it (owner 2026-12-10 "뽐뿌핫딜 ㄴㄴ"). */
  readonly community?: string;
  /** Virality signal from the discovering community (Jirum highlights or board votes and comments). */
  readonly communityHot?: boolean;
  /** Coupang's own top category of a Goldbox or catalog row. */
  readonly categoryName?: string;
  /** Coupang's delivery badges on the matched Partners row. */
  readonly isRocket?: boolean;
  readonly isFreeShipping?: boolean;
  /** The Partners search keyword that listed this exact option at collection; the confirm job asks it again first. */
  readonly searchQuery?: string;
}
/** Stored Lowchart reading of a product collected before 2026-12-10; read for compatibility, never fetched again. */
export interface DealPriceHistory {
  readonly lowest: number;
  readonly highest: number;
  readonly average: number;
  readonly current?: number;
  readonly allTimeLow?: boolean;
  readonly observedAt: string;
  readonly source: "lowchart";
  /** Lowchart's own top and second category for the exact product, from its breadcrumb. Absent on older readings. */
  readonly category?: readonly [string, string];
}
export function dealPriceHistoryValid(value: unknown): value is DealPriceHistory {
  return object(value) && value.source === "lowchart" && instant(value.observedAt) &&
    (value.allTimeLow === undefined || typeof value.allTimeLow === "boolean") &&
    (value.category === undefined || Array.isArray(value.category) && value.category.length === 2 &&
      value.category.every(name => typeof name === "string" && name.length > 0 && name.length <= 40)) &&
    (value.current === undefined || Number.isSafeInteger(value.current) && Number(value.current) > 0) &&
    [value.lowest, value.highest, value.average].every(price => Number.isSafeInteger(price) && Number(price) > 0) &&
    Number(value.lowest) <= Number(value.average) && Number(value.average) <= Number(value.highest);
}
/** Discovery only, for comparing a board listing to Partners. A prepared post requires exact equality. */
export const dealPriceTolerance = (current: number): number => Math.max(100, Math.floor(current / 100));
/** Owner 2026-12-08: up to 3 Coupang deal publications per KST day (12:00 / 16:00 / 20:00 slots). */
export const DEAL_DAILY_CAP = 3;
/** Owner 2026-11-25 ("1~3개 허용"): stored batches and historical drafts allow up to three products. */
export const DEAL_MAX_PRODUCTS = 3;
/** Newly rendered deal cards focus on a single hero product to eliminate choice overload and maximize click concentration,
 *  leaving two backup products in the 3-item batch. */
export const DEAL_CARD_PRODUCTS = 1;
/** A deal card has two slides more than products (cover and closing). */
export const dealSlideCount = (products: number): number => products + 2;
export const dealSlideCountValid = (slides: number): boolean =>
  slides >= dealSlideCount(1) && slides <= dealSlideCount(DEAL_MAX_PRODUCTS);
export interface DealSource { candidates(): Promise<readonly DealProduct[]> }
export type DealDropStage = "discovery" | "product_read" | "partners_search" | "partners_match" |
  "partners_link" | "link_resolve" | "invalid_product" | "selection";
export interface CoupangIdentity {
  readonly productId: string;
  readonly itemId?: string;
  readonly vendorItemId?: string;
}
export type DealDrop = (source: DealProduct["source"], stage: DealDropStage, reason: string,
  identity?: CoupangIdentity) => void;
export interface DealBatch {
  readonly priorityArm?: DealPriorityArm;
  readonly version: 1;
  readonly accountId: string;
  readonly batchId: string;
  readonly observedAt: string;
  readonly status: "available" | "consumed";
  readonly draftId?: string;
  readonly products: readonly DealProduct[];
}
export type DealHeadlineVariant = "A" | "B" | "A_skipped" | "B_skipped";
export const isDealHeadlineVariant = (value: unknown): value is DealHeadlineVariant =>
  value === "A" || value === "B" || value === "A_skipped" || value === "B_skipped";
export interface DealCandidate {
  readonly priorityArm?: DealPriorityArm;
  readonly formatArm?: DealFormatArm;
  readonly headlineVariant?: DealHeadlineVariant;
  /** Exact single-product reply included in the preview and review hash. Absent on historical candidates. */
  readonly pinnedReply?: string;
  readonly batchId: string;
  readonly observedAt: string;
  readonly requestId?: string;
  readonly products: readonly DealProduct[];
}
export const historicalLowLabel = (text: string): string | undefined => {
  const value = text.trim();
  return value.length <= 80 && /^(?:쿠팡\s*)?역대\s*(?:최저\s*가(?:격)?|가(?:격)?)(?:\s*(?:달성|갱신|특가))?$/u
    .test(value.normalize("NFKC")) ? value : undefined;
};
const instant = (value: unknown): value is string => typeof value === "string" &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const safeText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= max &&
  !/[\u0000-\u001f<>]/u.test(value);
export const dealOptionNameValid = (value: unknown): value is string => safeText(value, 300);
export function coupangProductUrl(input: string): string | null {
  try {
    const url = new URL(input);
    return url.protocol === "https:" && ["www.coupang.com", "m.coupang.com", "coupang.com"].includes(url.hostname) &&
      !url.username && !url.password && !url.port && /^\/(?:vp|vm)\/products\/[1-9]\d{0,63}$/u.test(url.pathname)
      ? url.href : null;
  } catch { return null; }
}
export function coupangIdentity(input: string): CoupangIdentity | null {
  const canonical = coupangProductUrl(input);
  if (!canonical) return null;
  const url = new URL(canonical);
  const identity: { productId: string; itemId?: string; vendorItemId?: string } = {
    productId: url.pathname.split("/").at(-1)!,
  };
  for (const key of ["itemId", "vendorItemId"] as const) {
    const values = url.searchParams.getAll(key);
    if (values.length === 0) continue;
    if (values.length !== 1 || !/^\d{1,64}$/u.test(values[0]!)) return null;
    identity[key] = values[0]!;
  }
  return identity;
}
export const matchesCoupangIdentity = (cited: CoupangIdentity, row: CoupangIdentity): boolean =>
  row.productId === cited.productId && (cited.itemId === undefined || row.itemId === cited.itemId) &&
  (cited.vendorItemId === undefined || row.vendorItemId === cited.vendorItemId);

/** Only product and option identifiers travel from the board to Partners. */
export function canonicalCoupangUrl(identity: CoupangIdentity): string {
  const url = new URL(`https://www.coupang.com/vp/products/${identity.productId}`);
  if (identity.itemId !== undefined) url.searchParams.set("itemId", identity.itemId);
  if (identity.vendorItemId !== undefined) url.searchParams.set("vendorItemId", identity.vendorItemId);
  return url.href;
}
export function affiliateUrlValid(input: unknown): input is string {
  if (typeof input !== "string" || input.length > 2048) return false;
  try {
    const url = new URL(input);
    return url.protocol === "https:" && ["link.coupang.com", "coupa.ng"].includes(url.hostname) &&
      !url.username && !url.password && !url.port && url.pathname.length > 1;
  } catch { return false; }
}
export function dealImageUrlValid(input: unknown): input is string {
  if (typeof input !== "string" || input.length > 2048) return false;
  const url = URL.parse(input);
  return url !== null && url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (url.hostname === "coupangcdn.com" || url.hostname.endsWith(".coupangcdn.com"));
}
/** A community name as the source wrote it: short letters, digits and spaces only (뽐뿌, 루리웹, 아카라이브 ...). */
export const dealCommunityValid = (value: unknown): value is string =>
  safeText(value, 20) && /^[\p{L}\p{N}][\p{L}\p{N} ]*$/u.test(value);
export function dealProductValid(value: unknown): value is DealProduct {
  if (!object(value) || !safeText(value.productId, 64) || !/^[1-9]\d*$/u.test(value.productId) ||
    (value.itemId !== undefined && (typeof value.itemId !== "string" || !/^\d{1,64}$/u.test(value.itemId))) ||
    (value.priceHistory !== undefined && !dealPriceHistoryValid(value.priceHistory)) ||
    !safeText(value.name, 200) || !safeText(value.category, 80) || !instant(value.observedAt) ||
    value.optionName !== undefined && (value.itemId === undefined || !dealOptionNameValid(value.optionName)) ||
    !PRODUCT_SOURCES.some(source => source === value.source) ||
    typeof value.productUrl !== "string" ||
    coupangProductUrl(value.productUrl) === null || !new URL(value.productUrl).pathname.endsWith(`/${value.productId}`) ||
    isDirectDealBoard(value.source) && (value.itemId === undefined || coupangIdentity(value.productUrl)?.itemId !== value.itemId) ||
    !affiliateUrlValid(value.affiliateUrl) || value.channelId !== undefined && !safeText(value.channelId, 80) ||
    !Number.isSafeInteger(value.salePrice) || Number(value.salePrice) < 1 ||
    // Products collected before 2026-12-10 state a Lowchart average and the saving against it; newer ones state neither.
    (value.originalPrice !== undefined || value.discountRate !== undefined) && (
      !Number.isSafeInteger(value.originalPrice) || Number(value.originalPrice) <= Number(value.salePrice) ||
      !Number.isInteger(value.discountRate) || Number(value.discountRate) < 0 || Number(value.discountRate) > 99 ||
      ![Math.floor, Math.round].some(round =>
        round((Number(value.originalPrice) - Number(value.salePrice)) * 100 / Number(value.originalPrice)) === value.discountRate)) ||
    (value.reviewCount !== undefined && (!Number.isSafeInteger(value.reviewCount) || Number(value.reviewCount) < 0)) ||
    (value.aggregatorLabel !== undefined && (typeof value.aggregatorLabel !== "string" || historicalLowLabel(value.aggregatorLabel) !== value.aggregatorLabel)) ||
    (value.coupangBadge !== undefined && (typeof value.coupangBadge !== "string" || historicalLowLabel(value.coupangBadge) !== value.coupangBadge)) ||
    value.community !== undefined && !dealCommunityValid(value.community) ||
    value.communityHot !== undefined && typeof value.communityHot !== "boolean" ||
    value.categoryName !== undefined && !safeText(value.categoryName, 80) ||
    value.isRocket !== undefined && typeof value.isRocket !== "boolean" ||
    value.isFreeShipping !== undefined && typeof value.isFreeShipping !== "boolean" ||
    value.searchQuery !== undefined && !safeText(value.searchQuery, 200) ||
    !dealImageUrlValid(value.imageUrl)) return false;
  return true;
}
const DEAL_AUTO_ID = /^deal-auto-(\d{4}-\d{2}-\d{2})(?:-s([1-3]))?(?:-r[1-9]\d*)?$/u;
export function dealAutomaticSlot(id: string | undefined): 1 | 2 | 3 | null {
  if (id === undefined) return null;
  const match = DEAL_AUTO_ID.exec(id);
  if (match === null) return null;
  return match[2] === undefined ? 3 : Number(match[2]) as 1 | 2 | 3;
}
export const dealAutomaticRequest = (id: string | undefined, day: string): boolean =>
  id !== undefined && DEAL_AUTO_ID.exec(id)?.[1] === day;
export function pinnedDealReplyValid(text: unknown, product: DealProduct): text is string {
  if (typeof text !== "string" || text.length > 500 || /[\r\u2028\u2029]/u.test(text)) return false;
  const lines = text.split("\n"), details = lines[2];
  return lines.length === 3 && lines[0] === DEAL_DISCLOSURE && lines[1] === product.affiliateUrl &&
    !/\s/u.test(product.affiliateUrl) && safeText(details, 500) && !/(?:https?:\/\/|www\.|link\.coupang\.com|coupa\.ng)/iu.test(details) &&
    details.split(" · 총 ").length === 2 &&
    new RegExp(` · 총 ${product.salePrice}원(?: \\([^()]+\\))?$`, "u").test(details);
}
export const isTextDealCandidate = (candidate: unknown): boolean =>
  object(candidate) && candidate.formatArm === "text";
export function dealCandidateValid(value: unknown): value is DealCandidate {
  return object(value) && (value.headlineVariant === undefined || isDealHeadlineVariant(value.headlineVariant)) &&
    typeof value.batchId === "string" && /^deal-\d{4}-\d{2}-\d{2}-[1-9]\d*$/u.test(value.batchId) &&
    instant(value.observedAt) && (value.requestId === undefined || typeof value.requestId === "string" &&
      (DEAL_AUTO_ID.test(value.requestId) || /^deal-(?:\d+|owner-\d{4}-\d{2}-\d{2}-[1-5])$/u.test(value.requestId))) &&
    (value.priorityArm === undefined || value.pinnedReply !== undefined && typeof value.requestId === "string" &&
      dealAutomaticRequest(value.requestId, cardPublicationDay(Date.parse(value.observedAt))) &&
      value.priorityArm === historicalDealPriorityArm(Date.parse(value.observedAt), dealAutomaticSlot(value.requestId) ?? undefined)) &&
    (value.formatArm === undefined || value.pinnedReply !== undefined && typeof value.requestId === "string" &&
      dealAutomaticRequest(value.requestId, cardPublicationDay(Date.parse(value.observedAt))) &&
      value.formatArm === historicalDealFormatArm(Date.parse(value.observedAt), dealAutomaticSlot(value.requestId) ?? undefined)) &&
    Array.isArray(value.products) && value.products.length >= 1 && value.products.length <= DEAL_MAX_PRODUCTS &&
    value.products.every(dealProductValid) && new Set(value.products.map(product => product.productId)).size === value.products.length &&
    (value.pinnedReply === undefined || value.products.length === 1 && value.headlineVariant === undefined &&
      pinnedDealReplyValid(value.pinnedReply, value.products[0]!));
}
/** Non-electronics cap: raised to 100,000 won so higher-commission living/kitchen/interior Goldbox and community deals qualify. */
export const DEFAULT_DEAL_MAX_PRICE = 100_000;
/** Owner 2026-12-08: electronics (`가전디지털`) carry a separate higher cap up to 2,000,000 won. */
export const DEFAULT_ELECTRONICS_MAX_PRICE = 2_000_000;
/** Default minimum sale price for community/Goldbox deals (`SNS_DEAL_MIN_PRICE` overrides; `owner` links stay exempt). */
export const DEFAULT_DEAL_MIN_PRICE = 15_000;
/** `SNS_DEAL_MAX_PRICE` may set another positive whole-won cap for non-electronics; anything else keeps the default. */
export function dealMaxPrice(value: string | undefined): number {
  const parsed = Number(value);
  return value !== undefined && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_DEAL_MAX_PRICE;
}
/** `SNS_DEAL_ELECTRONICS_MAX_PRICE` may set another positive whole-won cap for electronics; anything else keeps the default. */
export function dealElectronicsMaxPrice(value: string | undefined): number {
  const parsed = Number(value);
  return value !== undefined && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_ELECTRONICS_MAX_PRICE;
}
/** `SNS_DEAL_MIN_PRICE` may override the non-negative whole-won floor; anything else keeps the default. */
export function dealMinPrice(value: string | undefined): number {
  const parsed = Number(value);
  return value !== undefined && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_DEAL_MIN_PRICE;
}
/** Coupang's own top categories (Goldbox rows) that may post: everyday essentials and electronics. Pets, baby, toys,
 *  fashion, travel tickets and everything else never post. Community posts carry no category and rely on the title filter. */
export const DEAL_COUPANG_CATEGORIES: readonly string[] = ["식품", "로켓프레시", "생활용품", "주방용품", "가전디지털", "뷰티",
  "홈인테리어", "가구/홈인테리어"];
export const dealCategoryAllowed = (categoryName: string | undefined): boolean =>
  categoryName === undefined || DEAL_COUPANG_CATEGORIES.includes(categoryName);
/** Electronics by a known category (a stored Lowchart category of an older product, or a Goldbox row's top category), which
 *  decides alone: the name cannot make a 뷰티 or 생활용품 row electronics. `주방용품` holds kitchen appliances too, so that
 *  category, like a community deal without one, is judged by the product's own name. */
export const isElectronicsDealProduct = (product: Pick<DealProduct, "name" | "categoryName" | "priceHistory">): boolean => {
  const lowchart = product.priceHistory?.category;
  if (lowchart !== undefined) return lowchart[0] === "가전디지털" || lowchart[0] === "주방용품" && lowchart[1] === "주방가전";
  if (product.categoryName === "가전디지털") return true;
  if (product.categoryName !== undefined && product.categoryName !== "주방용품") return false;
  return isElectronicsDealTitle(product.name);
};
/** Food by Coupang's category or a stored Lowchart category; a per-100g unit price is stated only for food. */
export const isFoodDealProduct = (product: Pick<DealProduct, "categoryName" | "priceHistory">): boolean =>
  product.categoryName === "식품" || product.categoryName === "로켓프레시" || product.priceHistory?.category?.[0] === "식품";
/** Product-name electronics signal. Since Lowchart left (2026-12-10) it is final for community deals: it sets the price cap,
 *  the ranking and the 전자기기 핫딜 cover, and exempts the name from the non-essential filter. Hardware and spec tokens count
 *  even when Hangul follows (PS5프로, SSD외장하드, DDR5램), but short abbreviations that begin other words stand alone
 *  (LG생활건강, TV홈쇼핑, PC방, WD-40; JavaScript's \b treats Hangul as a boundary). Goods named after an appliance stay out
 *  (마이크로화이바, 건조기 시트, 에어프라이어 종이호일, 인덕션 스텐 냄비, 후라이팬 인덕션 가능, 냉장고 바지), and so do food,
 *  toiletry and fashion homonyms (애플망고, 마우스워시, 브라운슈가, 보스턴백, 휴고보스, 질레트 면도기). */
const applianceWord = (word: string, goods: string, predicates = "전용", before = ""): string =>
  // Goods made for the appliance follow within the same name segment; a predicate (전용, 호환, 가능 ...) or "<appliance>용"
  // must follow at once, since "설치 가능" further on still describes the appliance, while 용량 is its own capacity.
  String.raw`${before}${word}(?![^,/()\[\]+]{0,8}?(?:${goods})|\s*(?:${predicates})|용(?!량))`;
const ELECTRONICS_TITLE = new RegExp([
  String.raw`(?<![a-z0-9])(?:ssd|nvme|hdd|rtx|gtx|gpu|cpu|ddr[45]|ps5|xbox|oled|qhd|uhd|fhd|usb-?c|pd\d+w|\d{2,3}hz|wi-?fi|asus|msi)(?![a-z0-9])`,
  String.raw`(?<![a-z0-9])(?:tv|pc|lg|hp|ram|wd(?![\s-]?40))(?![a-z0-9]|\p{Script=Hangul})`,
  String.raw`lg\s*(?:전자|그램|올레드|울트라기어|스탠바이미|퓨리케어|코드제로|트롬|디오스|휘센|시네빔)|마이크로\s*sd`,
  applianceWord("전자레인지", "용기|찜기|덮개|커버"),
  applianceWord("에어프라이어", "종이|용지|호일|트레이|기름|석쇠|그릴|바스켓(?!형)|틀|라이너"),
  applianceWord("인덕션", "프라이팬|후라이팬|냄비|웍|주전자", "팬|전용|호환|겸용|가능|사용|대응",
    String.raw`(?<!(?:프라이팬|후라이팬|냄비|웍|주전자)[^,/()\[\]+]{0,12})`),
  applianceWord("냉장고", "정리|수납|탈취|용기|바구니|트레이|선반|자석|냄새|바지|팬츠|잠옷|레깅스"),
  applianceWord("세탁기", "클리너|세정제|받침|커버", "전용|청소"),
  applianceWord("건조기", "시트|볼"),
  String.raw`노트북|데스크탑|모니터|태블릿|아이패드|갤럭시|아이폰|애플(?!\s*(?:망고|사이다|민트|파이|수박|주스|잼|청))|맥북|에어팟|버즈|이어폰|헤드폰|헤드셋|스피커|키보드|마우스(?!\s*(?:워시|피스|가드))|그래픽카드|메인보드|파워서플라이|공유기|보조배터리|고속충전기|충전기|충전\s*케이블|가습기|청소기|로봇청소기|공기청정기|제습기|선풍기|히터|드라이기|고데기|(?:전기|전동)\s*면도기|전동칫솔|커피머신|밥솥|스마트워치|워치|카메라|프린터|복합기|마이크(?!로)|웹캠|마사지기|블루투스|닌텐도\s*스위치|플레이스테이션|로지텍|소니|(?<!휴고\s?)보스(?!턴)|앤커|샤오미|필립스(?!\s*아벤트)|다이슨|브라운(?!\s*(?:슈가|라이스|브레드|쌀))|유그린|베이스어스|삼성전자|엘지전자|기가바이트|하이퍼엑스|레노버|벤큐`,
].join("|"), "iu");
export const isElectronicsDealTitle = (title: string): boolean => ELECTRONICS_TITLE.test(title.normalize("NFKC"));
const BULK_DEAL_TITLE = /(?:(?<![\d.])(?:(?:1\d|[2-9]\d|\d{3,})\s*(?:개입?|매입?|입|팩|캔|병|봉|롤|포|정|캡슐)|(?!(?:480|720|1080|1440|2160)p(?![\p{L}\d]))(?:1\d|[2-9]\d|\d{3,})\s*p)(?![\p{L}\d])|대용량|한박스)/iu;
export const isBulkDealTitle = (title: string): boolean => BULK_DEAL_TITLE.test(title.normalize("NFKC"));
export const isBulkDealProduct = (product: Pick<DealProduct, "name" | "optionName">): boolean =>
  isBulkDealTitle(product.optionName ?? product.name) || isBulkDealTitle(product.name);
/** Owner 2026-11-27 ("가격대 우선 정렬"): sale prices inside this band rank first. Owner 2026-12-04 ("다진행 ㄱㄱ", moving to
 *  pricier products): Partners pays about 3% of the order, so a 5,000 won snack earns 150 won; the band now runs from
 *  15,000 won to the default cap, and cheaper deals only fill the card. */
export const DEAL_PREFERRED_PRICE = { min: 15_000, max: DEFAULT_DEAL_MAX_PRICE } as const;
export const isPreferredDealPrice = (salePrice: number): boolean =>
  salePrice >= DEAL_PREFERRED_PRICE.min && salePrice <= DEAL_PREFERRED_PRICE.max;
const preferredPrice = (product: DealProduct): boolean => isPreferredDealPrice(product.salePrice);
/** Electronics convert best below 150k won (accessories, small appliances, peripherals); flagships > 150k stay eligible up to 2M won but rank lower. */
export const DEAL_ELECTRONICS_PREFERRED_PRICE = { min: 15_000, max: 150_000 } as const;
export const isPreferredElectronicsPrice = (salePrice: number): boolean =>
  salePrice >= DEAL_ELECTRONICS_PREFERRED_PRICE.min && salePrice <= DEAL_ELECTRONICS_PREFERRED_PRICE.max;
/** Cooldown window for repeating the same product family or electronics brand across deal batches. */
export const DEAL_FAMILY_COOLDOWN_MS = 3 * 86_400_000;
const DEAL_PRODUCT_FAMILIES: readonly (readonly [string, RegExp])[] = [
  ["mouse", /마우스(?!\s*(?:워시|피스|가드))/iu],
  ["keyboard", /키보드/iu],
  ["audio", /이어폰|헤드폰|헤드셋|에어팟|버즈|스피커/iu],
  ["vacuum", /로봇\s*청소기|청소기/iu],
  ["monitor", /모니터/iu],
  ["laptop", /노트북|맥북/iu],
  ["tablet", /태블릿|아이패드/iu],
  ["storage", /(?<![a-z0-9])(?:ssd|nvme|hdd)(?![a-z0-9])|외장하드|마이크로\s*sd/iu],
  ["charger", /보조배터리|고속충전기|충전기|충전\s*케이블/iu],
  ["printer", /포토프린터|프린터|복합기/iu],
  ["camera", /홈\s*카메라|웹캠|카메라/iu],
  ["air_care", /가습기|공기청정기|제습기/iu],
  ["kettle_coffee", /전기\s*주전자|커피포트|커피머신|에스프레소/iu],
  ["heating", /전기방석|전기장판|전기요|온열\s*매트|히터|온풍기|핫팩|손난로|발난로/iu],
  ["hair_tool", /드라이기|고데기/iu],
  ["cookware", /프라이팬|후라이팬|냄비|웍/iu],
  ["tableware", /홈세트|식기\s*세트|그릇\s*세트|접시\s*세트/iu],
  ["tissue", /롤\s*화장지|화장지|두루마리|키친타올|키친타월|물티슈|소독티슈|미용티슈|각티슈/iu],
  ["detergent", /세탁\s*세제|액상\s*세제|가루\s*세제|분말\s*세제|섬유유연제|주방\s*세제|캡슐\s*세제|락스/iu],
  ["kitchen_supply", /위생(?:장갑|백|팩)|지퍼백|종량제\s*봉투|쓰레기\s*봉투|주방\s*수세미|주방용\s*랩|종이호일/iu],
  ["battery", /건전지|알카라인\s*(?:AA|AAA)\b/iu],
  ["bedding", /침대패드|매트리스\s*패드|차렵이불|이불|베개|토퍼|담요/iu],
  ["storage_box", /수납\s*정리함|수납함|정리함|리빙박스|멀티박스/iu],
  ["snack", /과자|쿠키|크래커|비스킷|초코파이|찰떡파이|모찌\s*파이|콘초|포카칩|뿌셔뿌셔|새우깡|꼬깔콘|프링글스|홈런볼|해태\s*에이스|에이스\s*(?:크래커|과자)|다이제|오예스|몽쉘|빈츠|칸쵸|스윙칩|치토스|오징어\s*땅콩|계란과자|빅파이|스낵|빼빼로|감자알칩|웨하스|(?:감자|포카|스윙|콘|나초|바나나|고구마|양파)칩/iu],
  ["oral_care", /칫솔|치약|가글|구강청결제|치실/iu],
  ["body_hair", /샴푸|린스|트리트먼트|바디워시|바디로션|아토\s*로션|바디\s*스크럽/iu],
  ["water", /생수|샘물|탄산수/iu],
  ["beverage", /콜라|사이다|환타|주스|아이스티|커피믹스|캔커피|두유|멸균우유|우유|식혜|비락식혜|파워에이드|포카리|게토레이|이온음료|아메리카노|라떼|콜드브루|커피(?!\s*(?:머신|포트|메이커|그라인더|드리퍼))|보리차|옥수수수염차|녹차|홍차|헛개차|둥굴레차|레몬즙|착즙\s*주스|탄산음료|에너지\s*드링크|몬스터\s*에너지|핫식스|박카스|비타500/iu],
  ["ramen_noodle", /라면|사발면|컵누들|튀김우동|컵우동|볶음면|짜장면|자장면|파스타|스파게티|리가토니|파파델리|짬뽕|우동|칼국수|비빔면|냉면|쫄면|쌀국수|국수|소면|당면|마라탕면|짜파게티|신라면|진라면|불닭볶음면|너구리|안성탕면|삼양라면/iu],
  ["pantry_meal", /즉석밥|햇반|오뚜기밥|참치\s*캔|(?:동원|사조|오뚜기)\s*참치|스팸|리챔|런천미트|배추김치|포기김치|총각김치|열무김치|김치(?!\s*냉장고)(?=\s*\d|\s|$)|만두|교자|곰탕|설렁탕|육개장|갈비탕|삼계탕|카레|국밥|오트밀|닭가슴살|닭안심/iu],
];
const DEAL_ELECTRONICS_BRANDS: readonly (readonly [string, RegExp])[] = [
  ["logitech", /로지텍|logitech/iu],
  ["dyson", /다이슨|dyson/iu],
  ["apple", /애플(?!\s*(?:망고|사이다|민트|파이|수박|주스|잼|청))|맥북|아이패드|아이폰|에어팟/iu],
  ["samsung", /삼성전자|삼성|갤럭시/iu],
  ["lg", /엘지전자|lg\s*(?:전자|그램|올레드|울트라기어|스탠바이미|퓨리케어|코드제로|트롬|디오스|휘센|시네빔)|(?<![a-z0-9])lg(?![a-z0-9]|\p{Script=Hangul})/iu],
  ["sony", /소니|sony/iu],
  ["philips", /필립스(?!\s*아벤트)/iu],
  ["xiaomi", /샤오미/iu],
  ["anker", /앤커|anker/iu],
  ["ugreen", /유그린|ugreen/iu],
  ["baseus", /베이스어스|baseus/iu],
  ["kodak", /코닥|kodak/iu],
  ["tapo", /타포|tapo/iu],
  ["lenovo", /레노버|lenovo/iu],
  ["benq", /벤큐|benq/iu],
];
export const dealProductFamily = (product: Pick<DealProduct, "name" | "optionName">): string | null => {
  const title = (product.optionName ?? product.name).normalize("NFKC");
  return DEAL_PRODUCT_FAMILIES.find(([, pattern]) => pattern.test(title))?.[0] ?? null;
};
export const dealElectronicsBrand = (product: Pick<DealProduct, "name" | "categoryName" | "priceHistory">): string | null => {
  if (!isElectronicsDealProduct(product)) return null;
  const title = product.name.normalize("NFKC");
  return DEAL_ELECTRONICS_BRANDS.find(([, pattern]) => pattern.test(title))?.[0] ?? null;
};
// Editorial brand cues for ordering only. A compatible accessory cannot borrow the device maker's name.
const HOUSEHOLD_BRAND = /^(?:크리넥스|깨끗한나라|모나리자|코멧|탐사|유한킴벌리|유한락스|다우니|피죤|퍼실|리큐|테크|페브리즈|온더바디|려|미쟝센|엘라스틴|도브|오랄비|페리오|애경|크린랩|듀라셀|에너자이저|농심|오뚜기|삼양|팔도|동원|제주삼다수|삼다수|아이시스|코카콜라|코카-콜라|펩시|칠성사이다|서울우유|매일유업|롯데웰푸드|풀무원|하림|테팔|락앤락|브리타|동서|맥심|카누|조지아|파워에이드|포카리스웨트|광동|빙그레|비비고|햇반|씨제이|CJ|오리온|해태제과|해태|크라운|청우|청우식품|사조|청정원|샘표|대상|세타필|해피바스|일리|네스카페|네스프레소|코렐|글라스락|휘슬러|스탠리|써모스|벡셀|테라브레스|리스테린|센소다인|피지오겔|아비노|뉴트로지나)(?=$|[\s,(-])/iu;
const REPLENISHABLE = new Set(["tissue", "detergent", "kitchen_supply", "battery", "oral_care", "body_hair",
  "water", "beverage", "ramen_noodle", "pantry_meal"]);
const PRACTICAL_ESSENTIAL_FAMILIES = new Set([
  "tissue", "detergent", "water", "beverage", "body_hair", "oral_care",
  "kitchen_supply", "ramen_noodle", "pantry_meal", "bedding", "storage_box",
  "cookware", "battery",
]);
type DealInterest = Pick<DealProduct, "name" | "categoryName" | "priceHistory" | "optionName">;
export const isSnackDealProduct = (product: Pick<DealProduct, "name" | "optionName">): boolean =>
  dealProductFamily(product) === "snack";
export const isPracticalEssentialDeal = (product: DealInterest): boolean =>
  !isElectronicsDealProduct(product) && PRACTICAL_ESSENTIAL_FAMILIES.has(dealProductFamily(product) ?? "");
export function dealBuyerPriority(product: DealInterest): number {
  const name = product.name.normalize("NFKC").replace(/^(?:\[[^\]]{1,22}\]\s*)+/u, "").trim();
  const electronic = isElectronicsDealProduct(product);
  const replenishable = !electronic && REPLENISHABLE.has(dealProductFamily(product) ?? "");
  const branded = !/호환|전용\s*(?:케이스|필름|커버|보호|파우치)|대체품|\bcompatible\b/iu.test(name) &&
    (electronic ? dealElectronicsBrand(product) !== null || /^Apple\s/iu.test(name) : HOUSEHOLD_BRAND.test(name));
  return Number(replenishable) + Number(branded);
}
export const isConsumableDeal = (product: DealInterest): boolean =>
  !isElectronicsDealProduct(product) && (
    isFoodDealProduct(product) ||
    product.categoryName === "생활용품" ||
    REPLENISHABLE.has(dealProductFamily(product) ?? "") ||
    isSnackDealProduct(product)
  );
export const isPackAmbiguousConsumable = (
  product: DealInterest & { readonly searchQuery?: string },
): boolean => isConsumableDeal(product) &&
  !hasQuantityPackToken(product.optionName ?? product.name) &&
  !hasQuantityPackToken(product.searchQuery ?? "");
export const dealProductConflictKeys = (
  product: Pick<DealProduct, "name" | "optionName" | "categoryName" | "priceHistory">,
): readonly string[] => {
  const family = dealProductFamily(product), brand = dealElectronicsBrand(product);
  return [...family ? [`family:${family}`] : [], ...brand ? [`brand:${brand}`] : []];
};
const NON_ESSENTIAL_TITLE = new RegExp([
  String.raw`스팀\s*게임`,
  String.raw`강아지\s*(?:사료|간식|패드|배변)|고양이\s*(?:사료|간식|모래|스낵|캔)|반려견|반려묘|캣타워|배변패드|애견`,
  String.raw`(?:아기|유아|신생아|하기스|팸퍼스|보솜이|마미포코)\s*기저귀|조제분유|산양분유|분유|유모차|카시트|젖병|레고|장난감|피규어|보드게임|임산부|산모방석|티니핑|뽀로로|색칠\s*놀이|스티커\s*북|동화책|(?:유아|어린이|아동)\s*도서|학습지|에디슨\s*(?:(?:[1-3]단계|유아|아기|어린이|교정|스텐|실리콘)\s*){0,2}(?:젓가락|스푼|포크|수저|식기)|(?:아기|유아|어린이|키즈|아동)(?:용)?\s*(?:(?:스텐|실리콘|교정)\s*)?(?:젓가락|스푼|포크|수저|식기|칫솔|치약)|[1-3]단계\s*(?:스텐\s*)?젓가락|베이비\s*드롭|아기\s*유산균|유아\s*유산균|키즈\s*비타민|어린이\s*비타민|아기\s*(?:치즈|과자|음료|간식|물티슈|로션|워시)|유아\s*(?:치즈|과자|음료|간식)|이유식|키즈\s*(?:치즈|과자|음료|간식)`,
  String.raw`운동화|런닝화|러닝화|트레킹화|슬리퍼|크록스|구스다운|롱패딩|숏패딩|맨투맨|후드티|청바지|스커트|치마|원피스|블라우스|가디건|자켓|재킷|트렌치\s*코트|롱코트|티셔츠|슬랙스|레깅스|트레이닝복|파자마|잠옷|전동드릴|임팩트드릴|캠핑\s*(?:텐트|의자|체어|테이블|랜턴)|원터치\s*텐트`,
  String.raw`마스크팩|시트마스크|(?:탄력|수분|미백|레티놀|콜라겐|비타민|진정|히알루론산)?\s*세럼|앰플(?!리)|아이크림|수분크림|탄력\s*크림|선크림|선스틱|쿠션\s*팩트|파우더\s*팩트|메이크업\s*픽서|픽서(?!\s*(?:스프레이\s*접착|페인트))|립\s*틴트|프라이머(?!\s*(?:페인트|방수|접착|도료))|하이라이터|쉐딩|아이브로우|립밤|립스틱|립글로스|마스카라|아이라이너|파운데이션|향수|퍼퓸|매니큐어|아이섀도|블러셔|컨실러|(?:필링|수딩|진정|수분|시카|어성초|히알루론|청보리|페이셜)\s*(?:토너|에센스|크림|젤|겔|패드|마스크)|릴리프\s*마스크|리페어\s*(?:에센스|크림)|클렌징\s*(?:폼|오일|워터|밤|젤|밀크)|스킨케어|필링\s*젤|각질\s*패드|겔\s*마스크|수딩\s*마스크|페이셜\s*(?:미스트|로션)|토너\s*패드`,
  String.raw`양말|덧신|스타킹|집게핀|머리핀|헤어클립|헤어밴드|볼캡|비니|에코백|벨트|드로즈|브라렛|속옷`,
  String.raw`(?:스프링|크라프트|무선|유선)?\s*노트\s*[AB][456]|공책|볼펜|형광펜|샤프심|연필|지우개|스케치북|다이어리|클리어파일`,
  String.raw`첵스\s*초코|콘푸로스트|오레오\s*오즈|그래놀라\s*시리얼|켈로그\s*시리얼|포스트\s*시리얼|초콜릿|크런키볼|하리보\s*젤리|사탕|캔디|마요네즈|케첩|(?:샐러드|오리엔탈|발사믹|참깨|시저)\s*드레싱|고추장|된장|쌈장|(?:양조|진|국|맛)\s*간장|참기름|들기름|사과\s*식초|현미\s*식초|불닭\s*소스|굴소스|돈까스\s*소스|번데기|골뱅이\s*통조림|홍어|선지|닭발|(?:소|돼지)?(?:곱창|막창|대창)`,
  String.raw`^(?:사이즈|옵션|색상)\s*[\p{L}\d\s]{1,16}(?:가능|추가|선택)$|^(?:플레인|오리지널|화이트|블랙|그레이|베이지|네이비|스몰|미디엄|라지|대형|중형|소형|단품|혼합|랜덤)\s+\d+(?:\.\d+)?\s*(?:개|입|개입|팩|매|봉|캔|병|세트|박스|포|구|p)$`,
].join("|"), "iu");
/** High-precision filter for an unambiguously non-essential name that is not electronics. Electronics is decided as everywhere
 *  else (`isElectronicsDealProduct`): a known category decides alone, so a 가전디지털 row is never non-essential and a 뷰티 row
 *  named after a brand is. Before search it reads the post title (and a Goldbox category) so such posts never spend the hourly
 *  Partners search budget; selection reads Coupang's own row. */
export const nonEssentialDealProduct = (product: Pick<DealProduct, "name" | "categoryName" | "priceHistory">): boolean =>
  !isElectronicsDealProduct(product) && NON_ESSENTIAL_TITLE.test(product.name.normalize("NFKC"));

const SLOW_CONVERSION_APPLIANCE_PRICE = 500_000;
const LARGE_APPLIANCE_TITLE =
  /(?:양문형|비스포크|오브제|김치|일반|4도어|2도어)?\s*냉장고(?!\s*(?:정리|수납|바지|팬츠|트레이|매트|탈취))|(?:드럼|통돌이|트롬|그랑데)?\s*세탁기(?!\s*(?:용|세정|클리너|필터|거름망|세제))|의류\s*건조기|히트펌프\s*건조기|스타일러|에어드레서|(?:벽걸이|스탠드|시스템|창문형)?\s*에어컨(?!\s*(?:필터|세정|커버|바람막이))|식기세척기(?!\s*(?:세제|캡슐|타블렛|린스|클리너))|안마의자|조립\s*pc|조립\s*컴퓨터|컴퓨터\s*본체|데스크탑\s*(?:본체|pc)|사무용\s*(?:pc|컴퓨터)/iu;
/** Large installation appliances and >500k electronics have long research cycles beyond Partners' 24h cookie window,
 *  so they trail impulse/everyday deals in ranking and search budgeting while remaining eligible when nothing better exists. */
export const isSlowConversionDeal = (
  product: Pick<DealProduct, "name" | "categoryName" | "priceHistory"> & { readonly salePrice?: number | null },
): boolean => isElectronicsDealProduct(product) && (
  LARGE_APPLIANCE_TITLE.test(product.name.normalize("NFKC")) ||
  (typeof product.salePrice === "number" && product.salePrice > SLOW_CONVERSION_APPLIANCE_PRICE)
);

const LIVING_TOPIC_CATEGORIES: ReadonlySet<string> = new Set(["생활용품", "주방용품", "홈인테리어", "가구/홈인테리어"]);
const LIVING_TOPIC_FAMILIES: ReadonlySet<string> = new Set([
  "kettle_coffee", "heating", "hair_tool", "cookware", "tableware",
  "tissue", "detergent", "kitchen_supply", "battery", "bedding", "storage_box", "oral_care", "body_hair",
]);
/** Context-matched Threads topic tag for a deal carousel; keeps `DEAL_TOPIC_TAG` ("핫딜") for food/general/unclassified deals. */
export function dealTopicTag(products: readonly Pick<DealProduct, "name" | "categoryName" | "priceHistory">[]): string {
  const lead = products[0];
  if (lead === undefined) return DEAL_TOPIC_TAG;
  if (isElectronicsDealProduct(lead)) return "전자기기";
  const family = dealProductFamily(lead);
  if ((lead.categoryName !== undefined && LIVING_TOPIC_CATEGORIES.has(lead.categoryName)) ||
    (family !== null && LIVING_TOPIC_FAMILIES.has(family))) return "자취템";
  return DEAL_TOPIC_TAG;
}
/**
 * Owner 2026-12-10 ("로우차트는 빼버리고 다른컨텐츠"): a deal is a community hot-deal post or a Goldbox row whose price
 * Coupang's own Partners API still shows; no third-party price history decides eligibility or ranking. Eligibility is judged
 * here on Coupang's own row, as Lowchart's category was before: the pre-search filter only saved searches on post titles.
 */
export function selectDealProducts(products: readonly DealProduct[],
  history: readonly {
    readonly createdAt: string;
    readonly dealCandidate?: DealCandidate;
    readonly ownerReview?: { readonly rejection?: unknown };
    readonly ownerDeleted?: unknown;
  }[], now: number,
  dropped?: DealDrop, options: { readonly sourceOrder?: readonly DealProduct["source"][]; readonly maxPrice?: number;
    readonly minPrice?: number; readonly electronicsMaxPrice?: number; readonly priorityArm?: DealPriorityArm } = {}): readonly DealProduct[] {
  const { sourceOrder = [], maxPrice = DEFAULT_DEAL_MAX_PRICE, minPrice = DEFAULT_DEAL_MIN_PRICE,
    electronicsMaxPrice = DEFAULT_ELECTRONICS_MAX_PRICE, priorityArm } = options;
  const used = new Set(history.filter(draft => Date.parse(draft.createdAt) >= now - 7 * 86_400_000)
    .flatMap(draft => draft.dealCandidate?.products.map(product => product.productId) ?? []));
  const activeHistory = history.filter(draft => draft.ownerReview?.rejection === undefined && draft.ownerDeleted === undefined);
  const today = cardPublicationDay(now);
  const todayHasElectronics = activeHistory.some(draft => cardPublicationDay(Date.parse(draft.createdAt)) === today &&
    (draft.dealCandidate?.products.some(isElectronicsDealProduct) ?? false));
  const recentConflictKeys = new Set(activeHistory.filter(draft => Date.parse(draft.createdAt) >= now - DEAL_FAMILY_COOLDOWN_MS)
    .flatMap(draft => draft.dealCandidate?.products.flatMap(dealProductConflictKeys) ?? []));
  const unique = new Map<string, DealProduct>();
  const dropProduct = (product: DealProduct, stage: DealDropStage, reason: string) =>
    dropped?.(product.source, stage, reason, coupangIdentity(product.productUrl) ?? product);
  const productCap = (product: DealProduct) =>
    isElectronicsDealProduct(product) ? Math.max(maxPrice, electronicsMaxPrice) : maxPrice;
  // Within a source the discovery order stands: Algumon lists the hottest community deals first.
  for (const product of products.toSorted((a, b) => sourceOrder.indexOf(a.source) - sourceOrder.indexOf(b.source))) {
    const reason = !dealProductValid(product) ? "invalid_product" : used.has(product.productId) ? "recently_used" :
      product.itemId === undefined ? "deal_option_unverified" :
      product.source !== "owner" && !dealCategoryAllowed(product.categoryName) ? "non_essential_category" :
      product.source !== "owner" && nonEssentialDealProduct(product) ? "non_essential_title" :
      product.salePrice > productCap(product) ? "price_above_cap" :
      product.source !== "owner" && product.salePrice < minPrice ? "price_below_floor" :
      Date.parse(product.observedAt) > now ? "future_observation" :
      now - Date.parse(product.observedAt) > 6 * 3_600_000 ? "stale_observation" :
      unique.has(product.productId) ? "duplicate_product" : undefined;
    if (reason) dropProduct(product, reason === "invalid_product" ? "invalid_product" : "selection", reason);
    else unique.set(product.productId, product);
  }
  // The reason keeps its historical name: collection records and alerts already store it.
  if (unique.size === 0) throw new DealError("not_enough_historical_low");
  const conflictKeys = new Map(
    [...unique.values()].map(product => [product.productId, dealProductConflictKeys(product)]),
  );
  const priceTier = (product: DealProduct): 0 | 1 | 2 | 3 => {
    const electronics = isElectronicsDealProduct(product);
    if (!electronics && !isSnackDealProduct(product) && (preferredPrice(product) || isBulkDealProduct(product))) return 0;
    if (electronics && isPreferredElectronicsPrice(product.salePrice)) return 1;
    if (isSlowConversionDeal(product)) return 3;
    return 2;
  };
  const packAmbiguous = new Map([...unique.values()].map(p => [p.productId, isPackAmbiguousConsumable(p)]));
  const snack = new Map([...unique.values()].map(p => [p.productId, isSnackDealProduct(p)]));
  const practical = new Map([...unique.values()].map(p => [p.productId, isPracticalEssentialDeal(p)]));
  const priority = new Map([...unique.values()].map(p => {
    const raw = p.source === "owner" ? 0 : dealBuyerPriority(p);
    return [p.productId, packAmbiguous.get(p.productId) ? Math.max(0, raw - 1) : raw];
  }));
  // Pack-clear practical essentials and unsaturated 15k-150k electronics lead ahead of snacks and pack-ambiguous
  // consumables (including Goldbox quality items ahead of snacks/ambiguous rows); within non-snack clear deals,
  // community-verified offers lead over Goldbox catalog rows, while slow-conversion >500k/large appliances and
  // 3-day family/brand repeats trail.
  const ranked = [...unique.values()].toSorted((a, b) => {
    const aRepeat = (conflictKeys.get(a.productId) ?? []).some(key => recentConflictKeys.has(key)) ? 1 : 0;
    const bRepeat = (conflictKeys.get(b.productId) ?? []).some(key => recentConflictKeys.has(key)) ? 1 : 0;
    const aOverflow = todayHasElectronics && isElectronicsDealProduct(a) ? 1 : 0;
    const bOverflow = todayHasElectronics && isElectronicsDealProduct(b) ? 1 : 0;
    const aSlow = isSlowConversionDeal(a) ? 1 : 0;
    const bSlow = isSlowConversionDeal(b) ? 1 : 0;
    const aAmbiguous = Number(packAmbiguous.get(a.productId)!), bAmbiguous = Number(packAmbiguous.get(b.productId)!);
    const aSnack = Number(snack.get(a.productId)!), bSnack = Number(snack.get(b.productId)!);
    const aGoldbox = a.source === "goldbox" ? 1 : 0;
    const bGoldbox = b.source === "goldbox" ? 1 : 0;
    const aHot = a.communityHot ? 0 : 1;
    const bHot = b.communityHot ? 0 : 1;
    const aFit = priority.get(a.productId)!, bFit = priority.get(b.productId)!;
    const aPractical = Number(practical.get(a.productId)!), bPractical = Number(practical.get(b.productId)!);
    // 16:00 focus arm moves familiar, everyday offers ahead of heat only in the preferred price/bulk tiers.
    const focus = priorityArm === "focus" ? (priceTier(b) < 2 ? bFit : 0) - (priceTier(a) < 2 ? aFit : 0) : 0;
    return aRepeat - bRepeat || aOverflow - bOverflow || aSlow - bSlow || aAmbiguous - bAmbiguous ||
      aSnack - bSnack || aGoldbox - bGoldbox || focus || aHot - bHot ||
      priceTier(a) - priceTier(b) || bPractical - aPractical || bFit - aFit;
  });
  const chosen: DealProduct[] = [], chosenIds = new Set<string>(), batchKeys = new Set<string>();
  for (const product of ranked) {
    if (chosen.length >= DEAL_MAX_PRODUCTS) break;
    const keys = conflictKeys.get(product.productId) ?? [];
    if (keys.some(key => batchKeys.has(key))) continue;
    chosen.push(product);
    chosenIds.add(product.productId);
    for (const key of keys) batchKeys.add(key);
  }
  for (const product of ranked) {
    if (chosen.length >= DEAL_MAX_PRODUCTS) break;
    if (chosenIds.has(product.productId)) continue;
    chosen.push(product);
    chosenIds.add(product.productId);
  }
  for (const product of ranked) {
    if (!chosenIds.has(product.productId)) dropProduct(product, "selection", "outside_top_three");
  }
  return chosen;
}
export const dealBatchPath = (dataDir: string, accountId: string): string => join(dataDir, `deal-candidates-${accountId}.json`);
/** Callers hold the existing account store lock. Sync both data and rename before exposing a handoff. */
export async function atomicDealJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, JSON.stringify(value) + "\n", { sync: "file+dir" });
}
export async function readDealBatch(dataDir: string, accountId: string): Promise<DealBatch | null> {
  let text: string;
  try { text = await readFile(dealBatchPath(dataDir, accountId), "utf8"); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new DealError("invalid_deal_batch"); }
  if (!object(value) || value.version !== 1 || value.accountId !== accountId || !instant(value.observedAt) ||
    value.priorityArm !== undefined && value.priorityArm !== historicalDealPriorityArm(Date.parse(value.observedAt), 2) ||
    typeof value.batchId !== "string" || !new RegExp(`^deal-${cardPublicationDay(Date.parse(value.observedAt))}-[1-9]\\d*$`).test(value.batchId) ||
    !(value.status === "available" && value.draftId === undefined || value.status === "consumed" &&
      typeof value.draftId === "string" && /^review-eunji-\d{4}-\d{2}-\d{2}-[a-f0-9]{12}$/u.test(value.draftId)) ||
    !Array.isArray(value.products) || value.products.length < 1 || value.products.length > 30 ||
    !value.products.every(dealProductValid)) throw new DealError("invalid_deal_batch");
  return value as unknown as DealBatch;
}
export const saveDealBatch = (dataDir: string, batch: DealBatch): Promise<void> => atomicDealJson(dealBatchPath(dataDir, batch.accountId), batch);
