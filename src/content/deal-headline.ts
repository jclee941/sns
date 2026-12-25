import { kstDay } from "../config/kst";
import { COMMUNITY_DEAL_SOURCES, isElectronicsDealProduct, isFoodDealProduct } from "./deal-source";
import type { DealProduct } from "./deal-source";
import { dealOptionMatch, hasCountPackToken } from "./deal-title-options";

export const DEAL_HEADLINE_TRIAL_START = "2026-12-01";
/** Ended early on 2026-12-05 after zero clicks on B-arm posts; A-arm price-and-saving lead resumes. */
export const DEAL_HEADLINE_TRIAL_END = "2026-12-04";
export { isDealHeadlineVariant, type DealHeadlineVariant } from "./deal-source";

export function dealHeadlineArm(at: number): "A" | "B" | undefined {
  const day = kstDay(at);
  if (day < DEAL_HEADLINE_TRIAL_START || day > DEAL_HEADLINE_TRIAL_END) return undefined;
  return Number(day.slice(-2)) % 2 === 1 ? "A" : "B";
}

/** Saving against a stored Lowchart average; products collected since 2026-12-10 carry none and read 0. Only the
 *  historical headline-trial observations still rank by it. */
export function dealProductSaving(product: DealProduct): { won: number; percent: number } {
  const average = product.priceHistory?.average ?? 0;
  const won = Math.max(0, average - product.salePrice);
  return { won, percent: average > 0 ? Math.round(won * 100 / average) : 0 };
}

/** The trial-era headline product: the largest rounded saving, retaining the first item on ties. */
export function dealHeadlineProduct(products: readonly DealProduct[]): DealProduct | undefined {
  return products.reduce<DealProduct | undefined>((best, product) =>
    !best || dealProductSaving(product).percent > dealProductSaving(best).percent ? product : best, undefined);
}

/** A display resolution (1080p) is no piece count. */
const INNER_COUNT = /^(?!(?:480|720|1080|1440|2160)p$)([1-9]\d{0,5})(p|개입|매입|구)$/iu;
const OUTER_COUNT = /^([1-9]\d{0,5})(개|캔|병|봉|팩|매|롤|포)$/u;
const SIZE = /^(\d+(?:\.\d+)?)(kg|g|ml|l)$/iu;
const TRAILING_TOKEN = /\s+((?!(?:480|720|1080|1440|2160)p$)[1-9]\d{0,5}(?:p|개입|매입|구|개|캔|병|봉|팩|매|롤|포)|\d+(?:\.\d+)?\s*(?:kg|g|ml|l))$/iu;
const NAME_ALLOWED = /^[\p{L}\p{N} &.'·-]+$/u;
const NAME_FORBIDDEN = /최저가|(?:^|\s)(?:총(?:량|중량|용량)?|합계|약|택일|또는)(?:$|\s)|\d\s*x$|\d\s*(?:개|입|팩|매|캔|병|봉|롤|포|세트|박스|묶음|p\b|kg\b|g\b|ml\b|l\b)/iu;
const validOfferName = (name: string): boolean =>
  Boolean(name) && [...name].length <= 48 && NAME_ALLOWED.test(name) && !NAME_FORBIDDEN.test(name);
const cleanOfferIdentity = (raw: string): string =>
  raw.normalize("NFKC").replace(/^(?:\[[^\]]{1,24}\]\s*)+/u, "").replace(/\s*\((?:냉동|냉장|상온)\)$/u, "").trim();
const amountPer = (price: number, amount: number): string | undefined => {
  const quotient = price / amount, won = Math.round(quotient);
  return won >= 1 && Number.isSafeInteger(won) ? `${Number.isInteger(quotient) ? "" : "약 "}${won}원` : undefined;
};

interface ParsedOffer {
  readonly name: string;
  readonly packLabel: string;
  readonly unitPrice: string;
  readonly eachPrice: string;
  readonly pieces?: { readonly count: number; readonly unit: string };
}

function stripTrailingOfferTokens(raw: string): { readonly name: string; readonly tokens: string[] } {
  let identity = cleanOfferIdentity(raw);
  const tokens: string[] = [];
  for (let i = 0; i < 2; i++) {
    const suffix = TRAILING_TOKEN.exec(identity);
    if (!suffix) break;
    tokens.unshift(suffix[1]!.replace(/\s+/gu, ""));
    identity = identity.slice(0, suffix.index).trim();
  }
  return { name: identity.trim(), tokens };
}

function parseStructuredOffer(structured: string, salePrice: number, food: boolean, display: boolean): ParsedOffer | undefined {
  const [title = "", ...options] = structured.normalize("NFKC").split(",").map(part => part.trim());
  const { name, tokens: extracted } = stripTrailingOfferTokens(title);
  if (!validOfferName(name)) return undefined;
  const tokens = options.map(part => part.replace(/(\d)\s+(?=[a-z가-힣])/iu, "$1"));
  if (extracted.length > 0) {
    // A structured name can repeat the title's size as the first option. Other duplicate or conflicting sizes stay ambiguous.
    const repeatedSize = extracted.length === 1 && SIZE.test(extracted[0]!) && extracted[0]!.toLowerCase() === tokens[0]?.toLowerCase();
    if (!repeatedSize) tokens.unshift(...extracted);
  }
  // "물티슈 100매 10팩" states the sheet count per pack. Bare "매" alone keeps its original unit.
  if (display && tokens.length === 2 && /^[1-9]\d{0,5}매$/u.test(tokens[0]!) && /^[1-9]\d{0,5}팩$/u.test(tokens[1]!))
    tokens[0] += "입";
  let inner: RegExpExecArray | undefined, outer: RegExpExecArray | undefined, size: RegExpExecArray | undefined;
  for (const value of tokens) {
    const pieces = INNER_COUNT.exec(value), packs = OUTER_COUNT.exec(value), measure = SIZE.exec(value);
    if (pieces && !inner && !outer) inner = pieces;
    else if (packs && !outer) outer = packs;
    // A size after a count can describe the whole bundle rather than each pack.
    else if (measure && !size && !outer && Number(measure[1]) > 0) size = measure;
    else return undefined;
  }
  const packs = Number(outer?.[1] ?? 1);
  let packLabel: string, unit: string, amount: number;
  if (inner) {
    const count = Number(inner[1]);
    if (count < 2 || outer && outer[2] !== "개" && outer[2] !== "팩") return undefined;
    const rawUnit = inner[2]!.toLowerCase();
    unit = rawUnit === "매입" ? "매" : rawUnit === "구" ? "구" : "개";
    packLabel = packs === 1 ? `${count}${unit}` : `${count}${unit === "구" ? "구" : `${unit}입`} × ${packs}팩`;
    amount = count * packs;
  } else if (outer && packs > 1) {
    packLabel = `${size ? size[0] + " × " : ""}${outer[0]}`;
    unit = size && outer[2] === "개" ? size[0] : outer[2]!;
    amount = packs;
  } else if (size && food) {
    packLabel = size[0];
    const sizeUnit = size[2]!.toLowerCase();
    unit = ["kg", "g"].includes(sizeUnit) ? "100g" : "100ml";
    amount = Number(size[1]) * (["kg", "l"].includes(sizeUnit) ? 10 : 0.01);
  } else return undefined;
  const per = amountPer(salePrice, amount);
  if (!per) return undefined;
  // A "111g × 32개" pack is priced by piece. Keep 111g in the pack and preserve the old basis for saved replies.
  const each = !inner && outer && packs > 1 ? outer[2]! : unit;
  return { name, packLabel, unitPrice: `${unit}당 ${per}`, eachPrice: `${each}당 ${per}`,
    ...((inner || packs > 1) ? { pieces: { count: amount, unit: each } } : {}) };
}

const COMMUNITY_SOURCES: ReadonlySet<DealProduct["source"]> = new Set(COMMUNITY_DEAL_SOURCES);

const DISPLAY_INNER_COUNT = /^(?!(?:480|720|1080|1440|2160)p$)([1-9]\d{0,5})(p|개입|매입|입|구)$/iu;
const DISPLAY_PRIMARY_COUNT = /^([1-9]\d{0,5})(개|캔|병|봉|팩|매|롤|포|통|장|정|캡슐|스틱|티백)$/u;
const DISPLAY_CONTAINER_COUNT = /^([1-9]\d{0,5})(박스|상자|묶음|판)$/u;
const DISPLAY_SIZE = /^(\d+(?:\.\d+)?)(kg|g|ml|l)$/iu;
const DISPLAY_LENGTH = /^([1-9]\d{0,4}(?:\.\d+)?)m$/iu;
const DISPLAY_ZERO_TOKEN = /^0(?:\.0+)?(?:kg|g|ml|l|개|캔|병|봉|팩|매|롤|포|통|장|정|캡슐|스틱|티백|박스|상자|묶음|판|입|개입|매입|구|p)$/iu;
const DISPLAY_AMBIGUOUS = /최저가|(?:^|[\s,(])(?:총(?:량|중량|용량)?|합계|약|택\s*\d|택일|또는|랜덤|증정|사은품)(?:$|[\s,)])|세트|혼합|모음|\d+\s*종/u;
const DISPLAY_SPLIT_NUMBER = /(?:^|[\s,(])\d+\s+\d+(?:개|캔|병|봉|팩|매|롤|포|통|장|정|캡슐|스틱|티백|박스|상자|묶음|판|입|개입|매입|구|p(?![a-z\d])|kg(?![a-z\d])|g(?![a-z\d])|ml(?![a-z\d])|l(?![a-z\d]))/iu;
const DISPLAY_BENIGN_PAREN = /\s*\((?:냉동|냉장|상온|리필|본품|무라벨|캡형|리필형|업소용|캔|뚱캔|슬림캔|페트|PET|대용량|무향|신형|박스포장|정품|무료배송|무배|공식|국내정발|당일발송|실내건조|일반|드럼)\)/giu;
const DISPLAY_NAME_ALLOWED = /^[\p{L}\p{N} &.'·%/_()-]+$/u;
const DISPLAY_NAME_FORBIDDEN = /(?:^|\s)[x×*](?:$|\s)|\d\s*[x×*](?:$|\s)|\d\s*(?:개|입|팩|매|캔|병|봉|롤|포|통|장|정|캡슐|스틱|티백|세트|박스|상자|묶음|p\b|kg\b|g\b|ml\b|l\b)/iu;
const DISPLAY_UNIT_SPACE = /(?<![\d.])(\d+(?:\.\d+)?)\s+(개입|매입|입|구|개|캔|병|봉|팩|매|롤|포|통|장|정|캡슐|스틱|티백|박스|상자|묶음|판|p|kg|g|ml|l|m)(?![a-z가-힣\d])/giu;
const DISPLAY_MULTIPLY_EXPLICIT = /((?:\d+(?:\.\d+)?)(?:kg|g|ml|l|m|개입|매입|입|구|개|캔|병|봉|팩|매|롤|포|통|장|정|캡슐|스틱|티백|p))\s*[x×*]\s*([1-9]\d{0,5}(?:\.\d+)?(?:개입|매입|입|구|개|캔|병|봉|팩|매|롤|포|통|장|정|캡슐|스틱|티백|박스|상자|묶음|판|p|kg|g|ml|l))(?![a-z가-힣\d])/giu;
const DISPLAY_MULTIPLY_BARE_SIZE = /((?:\d+(?:\.\d+)?)(?:kg|g|ml|l))\s*[x×*]\s*([1-9]\d{0,4})(?![a-z가-힣\d.])/giu;
const DISPLAY_MULTIPLY_BARE_COUNT = /([1-9]\d{0,5}(?:개입|매입|입|구|개|캔|병|봉|팩|매|롤|포|통|장|정|캡슐|스틱|티백|p))\s*[x×*]\s*([1-9]\d{0,2})(?![a-z가-힣\d.])/giu;

type DisplayToken =
  | { readonly kind: "size"; readonly raw: string; readonly value: number; readonly unit: string; readonly fromOption: boolean; readonly wordIndex?: number }
  | { readonly kind: "length"; readonly raw: string; readonly fromOption: boolean; readonly wordIndex?: number }
  | { readonly kind: "inner" | "primary" | "container"; readonly raw: string; readonly count: number; readonly unit: string; readonly fromOption: boolean; readonly wordIndex?: number };

function normalizeDisplayChunk(chunk: string): string {
  let text = chunk
    .replace(/(\d+(?:\.\d+)?)\s*밀리리터(?![a-z가-힣\d])/gu, "$1ml")
    .replace(/(\d+(?:\.\d+)?)\s*리터(?![a-z가-힣\d])/gu, "$1L")
    .replace(/(\d+(?:\.\d+)?)\s*킬로그램(?![a-z가-힣\d])/gu, "$1kg")
    .replace(/(\d+(?:\.\d+)?)\s*그램(?![a-z가-힣\d])/gu, "$1g")
    .replace(DISPLAY_UNIT_SPACE, "$1$2");
  for (let pass = 0; pass < 2; pass++) {
    text = text
      .replace(DISPLAY_MULTIPLY_EXPLICIT, "$1 $2")
      .replace(DISPLAY_MULTIPLY_BARE_SIZE, "$1 $2개")
      .replace(DISPLAY_MULTIPLY_BARE_COUNT, "$1 $2팩");
  }
  return text.replace(/\s+/gu, " ").trim();
}

function classifyDisplayWord(word: string, fromOption: boolean, wordIndex?: number): DisplayToken | "zero" | null {
  if (DISPLAY_ZERO_TOKEN.test(word)) return "zero";
  const indexProp = wordIndex === undefined ? {} : { wordIndex };
  const inner = DISPLAY_INNER_COUNT.exec(word);
  if (inner) return { kind: "inner", raw: word, count: Number(inner[1]), unit: inner[2]!.toLowerCase(), fromOption, ...indexProp };
  const primary = DISPLAY_PRIMARY_COUNT.exec(word);
  if (primary) return { kind: "primary", raw: word, count: Number(primary[1]), unit: primary[2]!, fromOption, ...indexProp };
  const container = DISPLAY_CONTAINER_COUNT.exec(word);
  if (container) return { kind: "container", raw: word, count: Number(container[1]), unit: container[2]!, fromOption, ...indexProp };
  const size = DISPLAY_SIZE.exec(word);
  if (size && Number(size[1]) > 0) return { kind: "size", raw: word, value: Number(size[1]), unit: size[2]!.toLowerCase(), fromOption, ...indexProp };
  if (DISPLAY_LENGTH.test(word)) return { kind: "length", raw: word, fromOption, ...indexProp };
  return null;
}

function validDisplayOfferName(name: string): boolean {
  const withoutBeefGrade = name.replace(/(?:^|\s)1\+\+(?=\s|$)/gu, " ").trim();
  return Boolean(name) && [...name].length <= 160 && !/\([^)]*\d[^)]*\)/u.test(name) &&
    DISPLAY_NAME_ALLOWED.test(withoutBeefGrade) && !DISPLAY_NAME_FORBIDDEN.test(name);
}

function cleanDisplayBaseName(rawTitle: string): { readonly name: string; readonly tokens: DisplayToken[]; readonly invalid: boolean } {
  const stripped = rawTitle
    .normalize("NFKC")
    .replace(/^(?:\[[^\]]{1,32}\]\s*)+/gu, "")
    .replace(DISPLAY_BENIGN_PAREN, "")
    .trim();
  const normalized = normalizeDisplayChunk(stripped);
  const nameWords: string[] = [];
  const tokens: DisplayToken[] = [];
  const words = normalized.split(/\s+/u).filter(Boolean);
  for (let wordIndex = 0; wordIndex < words.length; wordIndex++) {
    const word = words[wordIndex]!;
    const classified = classifyDisplayWord(word, false, wordIndex);
    if (classified === "zero") return { name: "", tokens: [], invalid: true };
    if (classified === null || classified.kind === "length") nameWords.push(word);
    else tokens.push(classified);
  }
  return { name: nameWords.join(" ").trim(), tokens, invalid: false };
}

function parseDisplayOffer(structured: string, salePrice: number, food: boolean): ParsedOffer | undefined {
  const normalized = structured.normalize("NFKC").trim();
  if (!normalized || DISPLAY_AMBIGUOUS.test(normalized) || DISPLAY_SPLIT_NUMBER.test(normalized) ||
    (/본품/u.test(normalized) && /리필/u.test(normalized)) ||
    normalized.replace(/(?:^|\s)1\+\+(?=\s|$)/gu, " ").includes("+")) return undefined;
  const [rawTitle = "", ...rawOptions] = normalized.split(",").map(part => part.trim());
  const { name, tokens: titleTokens, invalid } = cleanDisplayBaseName(rawTitle);
  if (invalid || !validDisplayOfferName(name)) return undefined;

  const optionTokens: DisplayToken[] = [];
  for (const rawOption of rawOptions) {
    if (!rawOption) continue;
    const chunk = normalizeDisplayChunk(rawOption);
    // Pure non-digit option attributes (scent, flavor, color, packaging type) do not conflict with verified quantities.
    if (!/\d/u.test(chunk)) continue;
    for (const word of chunk.split(/\s+/u).filter(Boolean)) {
      const classified = classifyDisplayWord(word, true);
      if (classified === null || classified === "zero") return undefined;
      optionTokens.push(classified);
    }
  }

  // Coupang rows often repeat the title's single size as the first option. Deduplicate that exact repeat once.
  const combined = [...titleTokens, ...optionTokens];
  if (titleTokens.length === 1 && titleTokens[0]!.kind === "size" && optionTokens[0]?.kind === "size" &&
    titleTokens[0]!.raw.toLowerCase() === optionTokens[0]!.raw.toLowerCase()) {
    combined.splice(1, 1);
  }

  let size: Extract<DisplayToken, { kind: "size" }> | undefined;
  let sawLength = false;
  const counts: Extract<DisplayToken, { kind: "inner" | "primary" | "container" }>[] = [];
  for (const token of combined) {
    if (token.kind === "length") {
      if (sawLength) return undefined;
      sawLength = true;
    } else if (token.kind === "size") {
      if (size || counts.some(count => count.kind !== "inner")) return undefined;
      size = token;
    } else {
      counts.push(token);
      if (counts.length > 2) return undefined;
    }
  }
  if (sawLength && counts.length === 0) return undefined;

  let packLabel: string, unit: string, amount: number, isPieces = false;
  if (counts.length === 0) {
    if (!size || !food) return undefined;
    packLabel = size.raw;
    unit = ["kg", "g"].includes(size.unit) ? "100g" : "100ml";
    amount = size.value * (["kg", "l"].includes(size.unit) ? 10 : 0.01);
  } else if (counts.length === 1) {
    const c = counts[0]!;
    if (c.kind === "container") return undefined;
    if (c.kind === "inner") {
      if (c.count < 2) return undefined;
      unit = c.unit === "매입" ? "매" : c.unit === "구" ? "구" : "개";
      packLabel = `${c.count}${unit}`;
      amount = c.count;
      isPieces = true;
    } else if (c.count > 1) {
      packLabel = `${size ? `${size.raw} × ` : ""}${c.raw}`;
      unit = c.unit;
      amount = c.count;
      isPieces = true;
    } else if (size && food) {
      packLabel = size.raw;
      unit = ["kg", "g"].includes(size.unit) ? "100g" : "100ml";
      amount = size.value * (["kg", "l"].includes(size.unit) ? 10 : 0.01);
    } else return undefined;
  } else {
    const [c1, c2] = [counts[0]!, counts[1]!];
    // Two counts inside the same title segment must be adjacent (e.g. "100매 10팩", "12개 x 2박스"); non-adjacent
    // counts like "샴푸 2통 린스 2개" or "만두 2봉 김치만두 3팩" describe distinct items, never a nested multipack.
    if (!c1.fromOption && !c2.fromOption &&
      (c1.wordIndex === undefined || c2.wordIndex === undefined || c2.wordIndex !== c1.wordIndex + 1)) {
      return undefined;
    }
    if (c1.kind === "container" || c1.count < 2 || c2.kind === "inner") return undefined;
    if (c1.kind === "inner") {
      const allowedOuter = c1.unit === "구"
        ? new Set(["개", "팩", "박스", "상자", "묶음", "판"])
        : new Set(["개", "팩", "박스", "상자", "묶음", "통", "봉", "병"]);
      if (!allowedOuter.has(c2.unit)) return undefined;
      unit = c1.unit === "매입" ? "매" : c1.unit === "구" ? "구" : "개";
      amount = c1.count * c2.count;
      const outerUnit = c2.unit === "개" ? "팩" : c2.unit;
      packLabel = c2.count === 1 ? `${c1.count}${unit}`
        : `${c1.count}${unit === "구" ? "구" : `${unit}입`} × ${c2.count}${outerUnit}`;
      isPieces = true;
    } else {
      const validContainer =
        c2.kind === "container" && c2.unit !== "판" ||
        c2.unit === "팩" && c1.unit !== "팩" ||
        (c2.unit === "통" || c2.unit === "병") && ["정", "캡슐", "포", "스틱", "티백", "매"].includes(c1.unit) ||
        c2.unit === "개" && c1.unit !== "개" ||
        c2.unit === "개" && c1.unit === "개" && c2.count === 1 && c2.fromOption && !c1.fromOption;
      if (!validContainer) return undefined;
      unit = c1.unit;
      amount = c1.count * c2.count;
      if (c2.count === 1) {
        packLabel = `${size ? `${size.raw} × ` : ""}${c1.count}${c1.unit}`;
      } else if (c1.unit === "매" && c2.unit === "팩") {
        packLabel = `${c1.count}매입 × ${c2.count}팩`;
      } else {
        const outerUnit = c2.unit === "개" ? "팩" : c2.unit;
        packLabel = `${size ? `${size.raw} × ` : ""}${c1.count}${c1.unit} × ${c2.count}${outerUnit}`;
      }
      isPieces = true;
    }
  }

  const per = amountPer(salePrice, amount);
  if (!per) return undefined;
  return { name, packLabel, unitPrice: `${unit}당 ${per}`, eachPrice: `${unit}당 ${per}`,
    ...(isPieces ? { pieces: { count: amount, unit } } : {}) };
}

/** Only the structured name of the final exact SKU supplies quantities: Lowchart's option name on a product collected before
 *  2026-12-10, or Coupang's own row name ("립톤 홍차, 2g, 100개입, 8개") on a newer one, which alone stores no Lowchart
 *  average (`originalPrice`); an older product without an option name keeps none. When a community-discovered Partners SKU
 *  omits pack details from its title, the compatible `searchQuery` supplies the verified pack and unit price. */
function resolvedOffer(product: DealProduct, preferCount: boolean): ParsedOffer | undefined {
  if (!product.itemId) return undefined;
  const food = isFoodDealProduct(product);
  const parse = preferCount ? parseDisplayOffer : (text: string, price: number, isFood: boolean) =>
    parseStructuredOffer(text, price, isFood, false);
  const structured = product.optionName ?? (product.originalPrice === undefined ? product.name : undefined);
  const direct = structured === undefined ? undefined : parse(structured, product.salePrice, food);
  if (direct && (!preferCount || direct.pieces)) return direct;
  if (product.originalPrice !== undefined || product.optionName !== undefined ||
    !COMMUNITY_SOURCES.has(product.source) || typeof product.searchQuery !== "string" || product.searchQuery.length === 0) {
    return direct;
  }
  if (hasCountPackToken(product.name) || !dealOptionMatch(product.searchQuery, product.name).compatible) return direct;
  const fromQuery = parse(product.searchQuery, product.salePrice, food);
  if (!fromQuery || direct && !fromQuery.pieces) return direct;
  const baseTitle = product.name.split(",")[0] ?? "";
  if (preferCount) {
    const { name: cleanName, invalid } = cleanDisplayBaseName(baseTitle);
    if (invalid || !validDisplayOfferName(cleanName)) return direct;
    return { ...fromQuery, name: cleanName };
  }
  const { name: cleanName } = stripTrailingOfferTokens(baseTitle);
  if (!validOfferName(cleanName)) return direct;
  return { ...fromQuery, name: cleanName };
}

/** The legacy formatter is also used to validate immutable replies from before the link-first format. */
export function dealUnitOffer(product: DealProduct): { readonly label: string; readonly item: string; readonly unitPrice: string } | undefined {
  const offer = resolvedOffer(product, false);
  if (!offer) return undefined;
  const label = `${offer.name} ${offer.packLabel}`;
  return { label, item: `${label} ${product.salePrice}원`, unitPrice: offer.unitPrice };
}

/** One verified basis for the cover, caption, pinned reply and responses to readers. */
export function dealDisplayOffer(product: DealProduct) {
  const offer = resolvedOffer(product, true);
  // A mixed set has no interchangeable pieces. "3구" on a hob and "144p" on a camera are specifications.
  if (!offer || /세트|혼합|모음|택\s*\d|\d+종/u.test(offer.name) ||
    offer.pieces?.unit === "구" && !/계란|달걀|메추리알|구운란|유정란|특란|대란|왕란/u.test(offer.name) ||
    isElectronicsDealProduct(product) && /\d+\s*p\b/iu.test(product.name)) return undefined;
  return { label: `${offer.name} ${offer.packLabel}`, name: offer.name, pack: offer.packLabel,
    unitPrice: offer.eachPrice, pieces: offer.pieces };
}
