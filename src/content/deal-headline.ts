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

/** Only the structured name of the final exact SKU supplies quantities: Lowchart's option name on a product collected before
 *  2026-12-10, or Coupang's own row name ("립톤 홍차, 2g, 100개입, 8개") on a newer one, which alone stores no Lowchart
 *  average (`originalPrice`); an older product without an option name keeps none. When a community-discovered Partners SKU
 *  omits pack details from its title, the compatible `searchQuery` supplies the verified pack and unit price. */
function resolvedOffer(product: DealProduct, preferCount: boolean): ParsedOffer | undefined {
  if (!product.itemId) return undefined;
  const food = isFoodDealProduct(product);
  const structured = product.optionName ?? (product.originalPrice === undefined ? product.name : undefined);
  const direct = structured === undefined ? undefined : parseStructuredOffer(structured, product.salePrice, food, preferCount);
  if (direct && (!preferCount || direct.pieces)) return direct;
  if (product.originalPrice !== undefined || product.optionName !== undefined ||
    !COMMUNITY_SOURCES.has(product.source) || typeof product.searchQuery !== "string" || product.searchQuery.length === 0) {
    return direct;
  }
  if (hasCountPackToken(product.name) || !dealOptionMatch(product.searchQuery, product.name).compatible) return direct;
  const fromQuery = parseStructuredOffer(product.searchQuery, product.salePrice, food, preferCount);
  if (!fromQuery || direct && !fromQuery.pieces) return direct;
  const { name: cleanName } = stripTrailingOfferTokens(product.name.split(",")[0] ?? "");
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
