import { isRecord as object } from "../config/record";
import { boundedDealText, DEAL_UA } from "./deal-algumon";
import type { DealFetch, DiscoveredDeal } from "./deal-algumon";
import { DealError } from "./deal-source";

/** Jirum-alarm's Coupang curation gathers hot-deal posts from many communities, some Algumon does not read. */
export const JIRUM_LIST = "https://jirum-alarm.com/curation/coupang";
/** Jirum-alarm's main page highlights trending/multi-community viral Coupang deals ahead of plain chronological rows. */
export const JIRUM_HOME = "https://jirum-alarm.com/";
const JIRUM_NON_PRODUCT_TITLE = /(?:오늘의\s*)?쿠팡\s*(?:핫딜|특가|골드박스)?\s*(?:best|베스트|top)\s*\d+|^(?:사이즈|옵션|색상)\s*[\p{L}\d\s]{1,16}(?:가능|추가|선택)$/iu;
const postedMs = (deal: Pick<DiscoveredDeal, "postedAt">): number =>
  deal.postedAt ? (Date.parse(deal.postedAt) || 0) : 0;

const extractDehydratedProducts = (html: string): unknown[] => {
  const products: unknown[] = [];
  for (const match of html.matchAll(/\.push\((\{"mutations":[\s\S]*?\})\);?<\/script>/gu)) {
    let value: unknown;
    try { value = JSON.parse(match[1]!); } catch { value = undefined; }
    if (!object(value) || !Array.isArray(value.queries)) continue;
    for (const query of value.queries) {
      const data = object(query) && object(query.state) ? query.state.data : undefined;
      if (Array.isArray(data)) { products.push(...data); continue; }
      if (!object(data)) continue;
      if (Array.isArray(data.pages)) {
        for (const page of data.pages) {
          if (object(page) && Array.isArray(page.products)) products.push(...page.products);
        }
      }
      for (const key of ["products", "rankingProducts", "hotDeals", "items"] as const) {
        const list = data[key];
        if (Array.isArray(list)) products.push(...list);
      }
    }
  }
  return products;
};

/** The page embeds its product queries as dehydrated JSON payloads; only live Coupang rows with literal fields are read.
 *  Their purchase links are Jirum-alarm's own affiliate short links and are never followed. */
export function parseJirum(html: string, options?: { readonly allowEmpty?: boolean }): readonly DiscoveredDeal[] {
  const products = extractDehydratedProducts(html);
  if (products.length === 0) {
    if (options?.allowEmpty) return [];
    throw new DealError("jirum_layout_changed");
  }
  const byUrl = new Map<string, { hot: boolean; deal: DiscoveredDeal }>();
  for (const row of products) {
    if (!object(row) || row.mallName !== "쿠팡" || row.isEnd !== false || typeof row.title !== "string" ||
      typeof row.url !== "string" || !URL.canParse(row.url) || new URL(row.url).protocol !== "https:") continue;
    const price = typeof row.price === "string" ? /^([\d,]{1,12})원$/u.exec(row.price.trim())?.[1] : undefined;
    // Titles often repeat the price at the end ("일리 인텐소 18개입 4팩 40,030원").
    const title = row.title.replace(/\s*[\d,]+원\s*$/u, "").trim();
    if (!title || title.length > 200 || JIRUM_NON_PRODUCT_TITLE.test(title.normalize("NFKC"))) continue;
    const community = object(row.provider) && typeof row.provider.nameKr === "string" ? row.provider.nameKr : "";
    const hot = row.isHot === true || row.isRising === true ||
      row.hotDealType === "HOT_DEAL" || row.hotDealType === "SUPER_DEAL" ||
      (typeof row.postedCommunityCount === "number" && row.postedCommunityCount >= 2);
    const existing = byUrl.get(row.url);
    if (existing !== undefined) {
      if (hot && !existing.hot) byUrl.set(row.url, { hot: true, deal: { ...existing.deal, hot: true } });
      continue;
    }
    byUrl.set(row.url, {
      hot,
      deal: {
        title, shop: "쿠팡", price: price === undefined ? null : Number(price.replaceAll(",", "")),
        targetUrl: row.url, postedAt: typeof row.postedAt === "string" && !Number.isNaN(Date.parse(row.postedAt)) ? row.postedAt : null,
        tags: [], community, source: "jirum" as const, ...(hot ? { hot: true } : {}),
      },
    });
  }
  return [...byUrl.values()]
    .toSorted((a, b) => Number(b.hot) - Number(a.hot) || postedMs(b.deal) - postedMs(a.deal))
    .map(item => item.deal)
    .slice(0, 20);
}
export async function discoverJirum(fetcher: DealFetch): Promise<readonly DiscoveredDeal[]> {
  const response = await fetcher(new Request(JIRUM_LIST, { redirect: "error", headers: { "user-agent": DEAL_UA },
    signal: AbortSignal.timeout(15_000) }));
  if (!response.ok) { await response.body?.cancel(); throw new DealError("jirum_unavailable", response.status); }
  const listDeals = parseJirum(await boundedDealText(response));
  let homeDeals: readonly DiscoveredDeal[] = [];
  try {
    const home = await fetcher(new Request(JIRUM_HOME, { redirect: "error", headers: { "user-agent": DEAL_UA },
      signal: AbortSignal.timeout(15_000) }));
    if (home.ok) homeDeals = parseJirum(await boundedDealText(home), { allowEmpty: true });
    else await home.body?.cancel();
  } catch {
    homeDeals = [];
  }
  if (homeDeals.length === 0) return listDeals;
  const merged = new Map<string, DiscoveredDeal>();
  for (const deal of [...homeDeals, ...listDeals]) {
    const prev = merged.get(deal.targetUrl);
    if (prev === undefined) merged.set(deal.targetUrl, deal);
    else if (deal.hot && !prev.hot) merged.set(deal.targetUrl, { ...prev, hot: true });
  }
  return [...merged.values()]
    .toSorted((a, b) => Number(b.hot === true) - Number(a.hot === true) || postedMs(b) - postedMs(a))
    .slice(0, 25);
}
