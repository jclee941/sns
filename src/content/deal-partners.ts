import { PartnersApiError } from "../integrations/coupang-partners-api";
import type { CoupangPartnersApi, PartnersGoldboxProduct, PartnersSearchProduct } from "../integrations/coupang-partners-api";
import { resolveDealUrl } from "./deal-algumon";
import type { DealFetch, DiscoveredDeal } from "./deal-algumon";
import { dealExpandedTitleMatch, dealOptionMatch } from "./deal-title-options";
import { affiliateUrlValid, canonicalCoupangUrl, coupangIdentity, DealError, dealCommunityValid, dealElectronicsBrand,
  dealImageUrlValid, dealPriceTolerance, dealProductFamily, dealProductValid, historicalLowLabel, isDirectDealBoard,
  isElectronicsDealTitle, matchesCoupangIdentity } from "./deal-source";
import type { CoupangIdentity, DealDrop, DealDropStage, DealProduct } from "./deal-source";

export interface PartnersDealPorts {
  readonly api: CoupangPartnersApi;
  readonly channelId?: string;
  readonly catalog?: readonly PartnersGoldboxProduct[];
  readonly fetch: DealFetch;
  readonly now: () => number;
  readonly drop: DealDrop;
  /** A batch lets every eligible title use the shared search budget before lower-yield numeric queries. */
  readonly deferIdSearch?: (lookup: () => Promise<DealProduct | null>) => void;
}
const titleWords = (name: string) => new Set(name.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
/** Strip community noise tags/notes from the Partners search query while keeping the original title for matching/option checks. */
export function partnersSearchKeyword(raw: string): string {
  const normalized = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const cleaned = normalized
    .replace(/\[[^\]]{1,24}\]/gu, " ")
    .replace(/\(\s*(?:최종가|체감가|할인가|쿠폰가|카드가|와우가|최대혜택가|정가|최저가|역대가|무배|무료배송|와우|카드\s*할인|카할|쿠폰\s*할인|쿠폰\s*적용|즉시\s*할인|로켓\s*와우|로켓\s*직구|로켓\s*프레시)[^)]{0,32}\)/gu, " ")
    .replace(/\(\s*[\d,.]+\s*(?:만\s*\d[\d,.]*\s*천?|만|천)?\s*원(?:\s*[/·,|]\s*[^)]{0,28})?\)/gu, " ")
    .replace(/\(\s*[\d,]{4,10}\s*[/·,|]\s*[^)]{0,28}\)/gu, " ")
    .replace(/\(\s*(?:무료\s*배송|무배|와우\s*무배|로켓\s*배송)[^)]{0,24}\)/gu, " ")
    .replace(/\(\s*[^\d()]{1,24}\s*\)/gu, " ")
    .replace(/(?:^|\s)(?:쿠팡\s*캐시|캐시\s*적립|포인트\s*적립|네이버\s*포인트|카드\s*캐시백|즉시\s*캐시백|캐시백)(?:\s*\d+(?:,\d{3})*(?:\.\d+)?\s*(?:만|천)?\s*원?)?(?=$|\s)/gu, " ")
    .replace(/(?:^|\s)(?:\d{1,3}(?:,\d{3})+|\d{4,8})\s*원(?=$|\s)/gu, " ")
    .replace(/(?:^|\s)(?:한박스|1박스|무료\s*배송|배송비\s*무료|무배|와우\s*무배|로켓\s*무배|와우\s*할인가|와우\s*할인|와우\s*적용|와우\s*회원|와우\s*특가|와우\s*쿠폰|와우\s*가|와우\s*전용|로켓\s*와우|로켓\s*배송|로켓\s*프레시|로켓\s*직구|무료\s*반품|카드\s*할인|카드\s*적용|카드\s*즉시할인|카드\s*가|즉시\s*할인가|즉시\s*할인|카할|네페|네이버\s*페이|토스\s*페이|카카오\s*페이|삼성\s*카드|국민\s*카드|신한\s*카드|현대\s*카드|롯데\s*카드|우리\s*카드|하나\s*카드|농협\s*카드|비씨\s*카드|체크\s*카드|적립|사은품|증정|최대\s*혜택가|체감가|쿠폰가|쿠폰\s*적용|쿠폰\s*할인|해외\s*직구|직구|최종가|할인가|역대가|역대\s*최저가|최저가|초특가|단독\s*특가|한정\s*특가|오늘만\s*특가|재고\s*할인|연말\s*특가|깜짝\s*특가|핫딜|특가)(?=$|\s)/gu, " ")
    .replace(/(?<=\d\s*(?:g|kg|mg|ml|l|cm|mm|m|개|입|개입|매|매입|팩|롤|봉|캔|병|p))\s*[x×]\s*(?=\d)|(?<=(?<![a-z0-9])\d+)(?:\s+x\s+|\s*×\s*|x(?=\d))(?=\d)/giu, " ")
    .replace(/[,+/]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned && (!/\p{L}/u.test(normalized) || /\p{L}/u.test(cleaned)) ? cleaned : normalized;
}
const NON_MODEL_CODE =
  /^(?:\d+(?:\.\d+)?(?:g|kg|mg|ml|l|cl|dl|mm|cm|m|gb|tb|mb|kb|hz|khz|mhz|ghz|mah|wh|w|v|a|p|k|in|inch|oz|lb|iu|kcal|cal|ea|pcs|fps|dpi|db|rpm|lm|h|hr|min|ms|s|d)|\d+(?:\.\d+)?x\d+(?:\.\d+)?|(?:usb|pd|ddr|gen|pcie|bt|wi-?fi|hdmi|dp|type|cat|ver|ip|ipx|hdr|spf|qc|hepa|atx|nvme|sata|gan|thunderbolt|m|v)\d+[\w-]*|(?:oled|qled|uhd|fhd|qhd)\d+k?|\d+in\d+|pd\d+w)$/iu;
/** Extracts the most specific alphanumeric model code (e.g. `27U421A`, `CB-SCC101`, `SN7100`) while ignoring pure specs/units. */
export function extractModelCode(title: string): string | null {
  const matches = title.normalize("NFKC").match(/(?<![a-z0-9])[a-z0-9]+(?:-[a-z0-9]+)*(?![a-z0-9])/giu) ?? [];
  let best: string | null = null;
  let bestLen = 0;
  for (const token of matches) {
    const compact = token.replaceAll("-", "");
    if (compact.length < 4 || !/[a-z]/iu.test(compact) || !/\d/u.test(compact) || NON_MODEL_CODE.test(token)) continue;
    if (compact.length > bestLen) {
      best = token;
      bestLen = compact.length;
    }
  }
  return best;
}
function modelFallbackQuery(titleQuery: string): string | undefined {
  const words = titleQuery.split(/\s+/u).filter(Boolean);
  if (words.length < 4) return undefined;
  const code = extractModelCode(titleQuery);
  if (code === null) return undefined;
  const first = words[0]!;
  const fallback = first.toLowerCase() === code.toLowerCase() || first.toLowerCase().includes(code.toLowerCase())
    ? code : `${first} ${code}`;
  return fallback === titleQuery ? undefined : fallback;
}
/** Dice overlap of the word sets; 1 means the same words. */
export function titleSimilarity(productName: string, dealTitle: string): number {
  const title = titleWords(dealTitle), tokens = titleWords(productName);
  return 2 * [...tokens].filter(word => title.has(word)).length / Math.max(1, title.size + tokens.size);
}
/** A search result stands in for a title-only listing only when it names the same product. */
export const SAME_TITLE = 0.8;
/** A community title often adds the size or count; a near-price match can proceed to the exact-option check. */
export const SAME_TITLE_AT_SAME_PRICE = 0.6;
const thumbnail = (url: string) => URL.parse(url)?.pathname.split("/").at(-1);
const samePostedPrice = (deal: DiscoveredDeal, price: number) =>
  deal.price !== null && Math.abs(price - deal.price) <= dealPriceTolerance(deal.price);
/** A row that does not state exactly the post's pack or size must be the one option of its product (or of its exact name)
 *  that the same search listed at the posted price. */
const singledOut = (deal: DiscoveredDeal, row: PartnersSearchProduct, rows: readonly PartnersSearchProduct[]): boolean =>
  samePostedPrice(deal, row.price) && !rows.some(other =>
    (other.productId === row.productId || titleSimilarity(other.name, row.name) === 1) &&
    (other.productId !== row.productId || other.itemId !== row.itemId || other.vendorItemId !== row.vendorItemId) &&
    samePostedPrice(deal, other.price));
const PACK_TOKEN_FOR_MATCH =
  /(?<![\d.])\d+(?:,\d{3})*(?:\.\d+)?\s*(?:개입|매입|퍼센트|밀리리터|리터|킬로그램|그램|kg|mg|ml|cl|dl|mm|cm|g|l|m|개|캔|팩|봉|병|세트|포|매|롤|장|정|입|p|박스|통|켤레|구)(?![a-z\d])/giu;
const stripPackForMatch = (name: string): string =>
  partnersSearchKeyword(name)
    .replace(PACK_TOKEN_FOR_MATCH, " ")
    .replace(/(?:^|\s)(?:세트|콤보팩|단품)(?=$|\s)/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
const compactTokenText = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const isCharSubseq = (needle: string, haystack: string): boolean => {
  let pos = 0;
  for (const ch of needle) {
    pos = haystack.indexOf(ch, pos);
    if (pos === -1) return false;
    pos += ch.length;
  }
  return true;
};
const hasHangulVariantConflict = (titleBase: string, rowBase: string): boolean => {
  const titleCompact = compactTokenText(titleBase), rowCompact = compactTokenText(rowBase);
  const titleHangul = [...titleWords(titleBase)].filter(w => /\p{Script=Hangul}/u.test(w));
  const rowHangul = [...titleWords(rowBase)].filter(w => /\p{Script=Hangul}/u.test(w));
  return titleHangul.some(w => !isCharSubseq(w, rowCompact)) && rowHangul.some(w => !isCharSubseq(w, titleCompact));
};
const ELECTRONICS_ACCESSORY_CUE = /전용|호환|케이스|필름|커버|파우치|충전\s*독|거치대|보호|스트랩|밴드|받침대|리시버|수신기|마우스\s*패드|키캡|이어팁|이어패드|대체품|\bcompatible\b/iu;
const ELECTRONICS_CONDITION_OR_FORM_CUE =
  /(?<![가-힣])(?:(?:공식|제조사|정품|반품|단순|인증|매장|애플|삼성|엘지)?리퍼(?:비시|브|상품|제품|품)?|(?:매장|진열)?전시(?:상품|제품|품)?|(?:단순)?반품(?:상품|제품|품)|리필(?:팩|용|품|형|캡|통|병|교체)?)(?![가-힣])|(?:해외|미국|중국|일본|독일|유럽|영국|호주)?직구|병행(?:수입)?|벽걸이형?|스탠드형|매립형?|빌트인|중고|스크래치|벌크|업소용|렌탈|합본|본체만|본품만|(?<![a-z0-9])(?:b급|refurbished|refurb|openbox|used|bulk|oem)(?![a-z0-9])/giu;
const normalizeConditionCue = (raw: string): string => {
  if (raw.includes("리퍼") || raw.includes("refurb")) return "리퍼";
  if (raw.includes("전시")) return "전시";
  if (raw.includes("반품") || raw === "openbox") return "반품";
  if (raw.includes("중고") || raw === "used") return "중고";
  if (raw.includes("직구")) return "직구";
  if (raw.includes("병행")) return "병행";
  if (raw.includes("벌크") || raw === "bulk" || raw === "oem") return "벌크";
  if (raw.includes("벽걸이")) return "벽걸이";
  if (raw.includes("스탠드")) return "스탠드";
  if (raw.includes("매립") || raw === "빌트인") return "매립";
  if (raw === "본체만" || raw === "본품만") return "본체만";
  if (raw.includes("리필")) return "리필";
  return raw;
};
const hasElectronicsConditionConflict = (title: string, rowName: string): boolean => {
  const extract = (text: string) => new Set(
    (text.normalize("NFKC").toLowerCase().match(ELECTRONICS_CONDITION_OR_FORM_CUE) ?? []).map(normalizeConditionCue),
  );
  const a = extract(title), b = extract(rowName);
  return a.size !== b.size || [...a].some(token => !b.has(token));
};
const VARIANT_TOKEN_ALIAS: ReadonlyMap<string, string> = new Map([
  ["white", "화이트"], ["black", "블랙"], ["silver", "실버"], ["gray", "그레이"], ["grey", "그레이"],
  ["navy", "네이비"], ["pink", "핑크"], ["blue", "블루"], ["green", "그린"], ["purple", "퍼플"],
  ["red", "레드"], ["gold", "골드"], ["beige", "베이지"],
  ["ultra", "울트라"], ["pro", "프로"], ["max", "맥스"], ["plus", "플러스"], ["mini", "미니"],
  ["lite", "라이트"], ["air", "에어"], ["wi-fi", "와이파이"], ["wifi", "와이파이"], ["cellular", "셀룰러"],
]);
const ELECTRONICS_VARIANT_GROUPS: readonly RegExp[] = [
  /화이트|블랙|실버|그레이|그라파이트|티타늄|네이비|핑크|블루|그린|퍼플|레드|골드|베이지|크림|미드나잇|스타라이트|민트|옐로우|오렌지|브라운|차콜|아이보리|(?<![a-z])(?:white|black|silver|gray|grey|navy|pink|blue|green|purple|red|gold|beige)(?![a-z])/giu,
  /울트라|프로|맥스|플러스|미니|라이트|에어|에센셜|(?<![a-z])(?:ultra|pro|max|plus|mini|lite|air)(?![a-z])/giu,
  /유선|무선|셀룰러|와이파이|(?<![a-z])(?:wi-?fi|cellular|lte)(?![a-z])/giu,
  /적축|청축|갈축|흑축|저소음|광축/giu,
  /\d+\s*세대/giu,
  /(?<![a-z0-9])\d+\s*(?:gb|tb)(?![a-z0-9])/giu,
];
const hasElectronicsVariantConflict = (title: string, rowName: string): boolean => {
  const normA = title.normalize("NFKC").toLowerCase(), normB = rowName.normalize("NFKC").toLowerCase();
  const extract = (text: string, pattern: RegExp) => new Set(
    (text.match(pattern) ?? []).map(token => {
      const compact = token.replace(/\s+/gu, "");
      return VARIANT_TOKEN_ALIAS.get(compact) ?? compact;
    }),
  );
  return ELECTRONICS_VARIANT_GROUPS.some(pattern => {
    const a = extract(normA, pattern), b = extract(normB, pattern);
    return a.size > 0 && b.size > 0 && (a.size !== b.size || [...a].some(token => !b.has(token)));
  });
};
function rankTitleMatches(rows: readonly PartnersSearchProduct[], deal: DiscoveredDeal): PartnersSearchProduct[] {
  const sourceImage = deal.imageUrl && thumbnail(deal.imageUrl);
  const title = deal.title;
  const titleBase = stripPackForMatch(title);
  const titleBaseWords = [...titleWords(titleBase)].filter(w => [...w].length >= 2);
  const titleModelCode = extractModelCode(title)?.toLowerCase();
  const titleElectronic = isElectronicsDealTitle(title);
  const titleAccessory = ELECTRONICS_ACCESSORY_CUE.test(title);
  const titleFamily = dealProductFamily({ name: title });
  const titleBrand = titleElectronic ? dealElectronicsBrand({ name: title }) : null;
  const titleNonCodeWords = titleModelCode === undefined ? [] : titleBaseWords.filter(w => w !== titleModelCode);
  return rows.map((row, index) => {
    const similarity = titleSimilarity(row.name, title);
    const priceMatch = samePostedPrice(deal, row.price);
    const rowBase = stripPackForMatch(row.name);
    const hangulConflict = hasHangulVariantConflict(titleBase, rowBase);
    const rowCompact = priceMatch ? compactTokenText(rowBase) : "";
    const rowElectronic = titleElectronic && isElectronicsDealTitle(row.name);
    const rowFamily = rowElectronic ? dealProductFamily({ name: row.name }) : null;
    const rowBrand = rowElectronic ? dealElectronicsBrand({ name: row.name }) : null;
    const sharedCore = (titleBrand !== null && titleBrand === rowBrand) ||
      titleNonCodeWords.some(w => rowCompact.includes(w));
    const conditionConflict = hasElectronicsConditionConflict(title, row.name);
    const modelCodeMatch = priceMatch && titleElectronic && rowElectronic &&
      titleModelCode !== undefined && extractModelCode(row.name)?.toLowerCase() === titleModelCode &&
      titleAccessory === ELECTRONICS_ACCESSORY_CUE.test(row.name) &&
      titleFamily !== null && titleFamily === rowFamily &&
      (titleBrand === null || rowBrand === null || titleBrand === rowBrand) &&
      sharedCore &&
      !hasElectronicsVariantConflict(title, row.name);
    const baseMatch = priceMatch && titleWords(rowBase).size >= 2 && titleSimilarity(rowBase, titleBase) >= SAME_TITLE;
    const hitCount = priceMatch ? titleBaseWords.filter(w => rowCompact.includes(w)).length : 0;
    const compactMatch = priceMatch && titleBaseWords.length >= 3 && hitCount / titleBaseWords.length >= 0.75;
    return { row, index, similarity, priceMatch, hangulConflict, conditionConflict, modelCodeMatch, baseMatch, compactMatch,
      distance: deal.price === null ? 0 : Math.abs(row.price - deal.price),
      sameImage: Number(Boolean(sourceImage && sourceImage === thumbnail(row.imageUrl))) };
  })
    .filter(entry => !entry.conditionConflict && (entry.modelCodeMatch || (!entry.hangulConflict && (entry.similarity >= SAME_TITLE || entry.priceMatch &&
      (entry.similarity >= SAME_TITLE_AT_SAME_PRICE || dealExpandedTitleMatch(title, entry.row.name) || entry.baseMatch || entry.compactMatch)))))
    .sort((a, b) => b.similarity - a.similarity || Number(b.modelCodeMatch) - Number(a.modelCodeMatch) ||
      Number(b.baseMatch) - Number(a.baseMatch) || Number(b.compactMatch) - Number(a.compactMatch) ||
      a.distance - b.distance || b.sameImage - a.sameImage || a.index - b.index)
    .map(({ row }) => row);
}
async function resolvePartnersImage(input: unknown, fetcher: DealFetch): Promise<string | null> {
  if (dealImageUrlValid(input)) return input;
  if (typeof input !== "string" || input.length > 2048) return null;
  const url = URL.parse(input);
  if (!url || url.protocol !== "https:" || url.hostname !== "ads-partners.coupang.com" ||
    url.username || url.password || url.port || !url.pathname.startsWith("/image1/")) return null;
  try {
    const response = await fetcher(new Request(url, {
      method: "GET", redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(10_000),
    }));
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (response.status !== 302 || !dealImageUrlValid(location) || !new URL(location).hostname.endsWith(".coupangcdn.com"))
      return null;
    return location;
  } catch {
    return null; // Image outages drop only this candidate.
  }
}

/**
 * One candidate through the official Partners API: identity (source URL, else one budgeted search), the exact option on
 * Coupang's own search row, then one deeplink whose short URL must resolve back to the same product. `known` is the listed
 * identity (owner links); an owner-listed option stays exact. Every stop reports exactly one closed drop. Owner 2026-12-10
 * ("로우차트는 빼버리고"): no third-party price history is read; a community deal must still sell at its posted price on
 * Coupang's own row.
 */
export function partnersDealProduct(deal: DiscoveredDeal, ports: PartnersDealPorts,
  known?: CoupangIdentity): Promise<DealProduct | null> {
  return resolveProduct(deal, ports, known);
}

async function resolveProduct(deal: DiscoveredDeal, ports: PartnersDealPorts, known?: CoupangIdentity,
  titleMiss?: { anyRows: boolean }): Promise<DealProduct | null> {
  let stage: DealDropStage = "link_resolve", identity = known;
  const drop = (reason: string) => { ports.drop(deal.source, stage, reason, identity); return null; };
  try {
    // Direct board links and Jirum citations are parsed offline. Never visit a community's affiliate redirects.
    const direct = isDirectDealBoard(deal.source);
    if (direct || !identity && deal.source === "jirum") {
      identity = coupangIdentity(deal.targetUrl) ?? undefined;
    } else if (!identity && deal.source !== "owner") {
      const targetUrl = await resolveDealUrl(deal.targetUrl, ports.fetch);
      identity = (targetUrl && coupangIdentity(targetUrl)) || undefined;
    }
    if ((direct && !identity?.itemId) || (!identity && deal.source === "owner")) {
      stage = "partners_match";
      return drop("source_identity_missing");
    }
    const citedOption = identity?.itemId;
    let match: PartnersSearchProduct | undefined;
    let searchQuery: string | undefined;
    let listedRows: readonly PartnersSearchProduct[] = [];
    // Every community deal needs an official Partners row for the option and current price, including exact citations.
    const community = deal.source !== "goldbox" && deal.source !== "owner";
    if (community || !identity || !deal.title || (!dealImageUrlValid(deal.imageUrl) && deal.source !== "goldbox") || deal.price === null) {
      stage = "partners_search";
      const target = identity;
      // An option named with exactly the advertised words at the posted price already ranks first; an overpriced first row
      // never borrows a sibling option (2026-12-10: without Lowchart's exact option name, a sibling's own row is all that
      // could vouch for it, and a row with other words than the post is no such evidence).
      const pick = (rows: readonly PartnersSearchProduct[]) => {
        if (!target) return rankTitleMatches(rows, deal)[0];
        const listed = rows.filter(row => matchesCoupangIdentity(target, row));
        // A post citing the product but not its option ranks the listed options by its own words and price, as a title-only
        // post ranks rows; the first listed option is kept only when none matches the title.
        return target.itemId === undefined && deal.title ? rankTitleMatches(listed, deal)[0] ?? listed[0] : listed[0];
      };
      const title = deal.title;
      // A numeric product-id query usually answers Partners' default popular list instead of that product (2026-11-22,
      // 2026-11-25), so the cleaned title goes first and the id only follows a miss (an owner link has no title at all).
      const titleQuery = title ? partnersSearchKeyword(title) : "";
      const modelFallback = target !== undefined && titleQuery ? modelFallbackQuery(titleQuery) : undefined;
      const queries = [...new Set([titleMiss ? undefined : titleQuery, titleMiss ? undefined : modelFallback, target?.productId]
        .filter((query): query is string => query !== undefined && query !== ""))];
      let anyRows = titleMiss?.anyRows ?? false;
      if (!titleMiss && ports.catalog && ports.catalog.length > 0 && deal.price !== null) {
        const catalogMatch = pick(ports.catalog);
        if (catalogMatch && samePostedPrice(deal, catalogMatch.price)) {
          const catalogOptionOk = !community || (() => {
            const { compatible, complete } = dealOptionMatch(deal.title, catalogMatch.name);
            return compatible && (citedOption !== undefined || complete || singledOut(deal, catalogMatch, ports.catalog));
          })();
          if (catalogOptionOk) {
            match = catalogMatch;
            searchQuery = titleQuery || target?.productId;
            listedRows = ports.catalog;
            anyRows = true;
          }
        }
      }
      if (!match) {
        for (const [index, query] of queries.entries()) {
          if (index > 0 && query === target?.productId && community && ports.deferIdSearch) {
            ports.deferIdSearch(() => resolveProduct(deal, ports, target, { anyRows }));
            return null;
          }
          const rows = await ports.api.search(query);
          if (rows.length > 0) anyRows = true;
          match = pick(rows);
          if (match) {
            searchQuery = query;
            listedRows = rows;
            break;
          }
        }
      }
      if (!anyRows) return drop("no_search_results");
      if (!match) { stage = "partners_match"; return drop("no_search_match"); }
      const selected = match;
      identity = { productId: selected.productId,
        ...(selected.itemId === undefined ? {} : { itemId: selected.itemId }),
        ...(selected.vendorItemId === undefined ? {} : { vendorItemId: selected.vendorItemId }) };
    }
    // The current Partners price wins over a possibly stale listing price.
    let salePrice = match?.price ?? deal.price!;
    // A community hot deal is real only while Coupang still sells at the posted price; a higher price means the deal ended
    // or needed a coupon or card discount the post cannot show.
    if (deal.source !== "owner" && (deal.price === null || salePrice > deal.price + dealPriceTolerance(deal.price))) {
      stage = "partners_match";
      return drop("deal_price_gone");
    }
    if (community && match !== undefined) {
      // A pack or size Coupang's row states must be the one the post states. A row that does not state exactly it (none of
      // it, more of it, or a 120개입 pack for a posted 120개) must be singled out at the posted price, unless the post cited
      // that exact item.
      const { compatible, complete } = dealOptionMatch(deal.title, match.name);
      if (!compatible) {
        stage = "partners_match";
        return drop("deal_option_mismatch");
      }
      if (citedOption === undefined && !complete && !singledOut(deal, match, listedRows)) {
        stage = "partners_match";
        return drop("deal_option_ambiguous");
      }
    }
    const imageUrl = dealImageUrlValid(deal.imageUrl) ? deal.imageUrl : await resolvePartnersImage(match?.imageUrl ?? deal.imageUrl, ports.fetch);
    if (!imageUrl) { stage = "invalid_product"; return drop("partners_image_unresolved"); }
    stage = "partners_link";
    const url = canonicalCoupangUrl(identity);
    const affiliateUrl = await (ports.channelId === undefined ? ports.api.deeplink(url) : ports.api.deeplink(url, ports.channelId));
    if (!affiliateUrlValid(affiliateUrl)) return drop("partners_response_invalid");
    stage = "link_resolve";
    const productUrl = await resolveDealUrl(affiliateUrl, ports.fetch).catch(() => null);
    const resolved = productUrl && coupangIdentity(productUrl);
    if (!productUrl || !resolved) return drop("link_destination_mismatch");
    // Partners links often open another option of the same product (2026-11-18). An owner link or a cited option stays
    // exact; a title-matched deal takes the opened option only when the same search listed it on its own row with the
    // posted pack/size and a current price within the posted tolerance, which then becomes the sale price.
    const switched = resolved.productId === identity.productId && resolved.itemId !== undefined &&
      resolved.itemId !== identity.itemId;
    if ((direct && !matchesCoupangIdentity(identity, resolved)) || resolved.productId !== identity.productId ||
      switched && (deal.source === "owner" || citedOption !== undefined) ||
      !switched && identity.vendorItemId !== undefined && resolved.vendorItemId !== undefined &&
        resolved.vendorItemId !== identity.vendorItemId) {
      stage = "partners_match";
      return drop("link_destination_mismatch");
    }
    if (switched) {
      identity = resolved;
      stage = "partners_match";
      const opened = listedRows.find(row => row.productId === resolved.productId && row.itemId === resolved.itemId &&
        (resolved.vendorItemId === undefined || row.vendorItemId === undefined || row.vendorItemId === resolved.vendorItemId));
      if (opened === undefined) return drop("deal_option_unverified");
      const openedMatch = dealOptionMatch(deal.title, opened.name);
      if (!openedMatch.compatible) return drop("deal_option_mismatch");
      if (deal.price === null || opened.price > deal.price + dealPriceTolerance(deal.price)) return drop("deal_price_gone");
      // An opened option that does not state exactly the post's pack must be singled out at the posted price, as the first
      // match must: a title without its pack details cannot vouch for a cheaper option (a small pack) or for one of several.
      if (!openedMatch.complete && !singledOut(deal, opened, listedRows)) return drop("deal_option_ambiguous");
      salePrice = opened.price;
      match = opened;
    }
    const name = match?.name ?? deal.title;
    const aggregatorLabel = deal.tags.map(historicalLowLabel).find(label => label !== undefined);
    // Coupang's row states the delivery; a Goldbox or catalog row also states its category.
    const delivery = match ?? deal;
    const matchedCategory = match !== undefined && "categoryName" in match && typeof match.categoryName === "string"
      ? match.categoryName : undefined;
    const categoryName = deal.categoryName ?? matchedCategory;
    const product: DealProduct = { productId: identity.productId, productUrl,
      ...(identity.itemId === undefined ? {} : { itemId: identity.itemId }),
      name, imageUrl, salePrice, affiliateUrl, ...(ports.channelId === undefined ? {} : { channelId: ports.channelId }),
      category: "쿠팡 특가", source: deal.source, observedAt: new Date(ports.now()).toISOString(),
      ...(aggregatorLabel === undefined ? {} : { aggregatorLabel }),
      ...(community && dealCommunityValid(deal.community) ? { community: deal.community } : {}),
      ...(community && deal.hot === true ? { communityHot: true } : {}),
      ...(categoryName !== undefined ? { categoryName } : {}),
      ...(delivery.isRocket === undefined ? {} : { isRocket: delivery.isRocket }),
      ...(delivery.isFreeShipping === undefined ? {} : { isFreeShipping: delivery.isFreeShipping }),
      ...(match === undefined || searchQuery === undefined ? {} : { searchQuery }) };
    if (dealProductValid(product)) return product;
    stage = "invalid_product";
    return drop("invalid_partners_product");
  } catch (error) {
    if (error instanceof PartnersApiError) {
      drop(error.reason);
      // Bad keys or an unreadable budget file stop the run; throttling and outages only skip this candidate.
      if (error.reason === "partners_auth_failed" || error.reason === "partners_state_invalid") throw new DealError(error.reason);
      return null;
    }
    drop(error instanceof DealError ? error.reason : "partners_operation_failed");
    throw error;
  }
}
