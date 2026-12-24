import { publicBaseUrl } from "../config/served-models";
import { DealError, affiliateUrlValid, coupangProductUrl, historicalLowLabel } from "./deal-source";
import type { DealProduct, DealSource } from "./deal-source";

export interface DiscoveredDeal {
  readonly title: string;
  readonly shop: string;
  readonly price: number | null;
  readonly imageUrl?: string;
  readonly targetUrl: string;
  readonly postedAt: string | null;
  readonly tags: readonly string[];
  readonly community: string;
  readonly source: DealProduct["source"];
  /** Community virality signal (e.g. Jirum trending/hot badge or Ruliweb heat >= threshold). */
  readonly hot?: boolean;
  /** Coupang's own top category and delivery badges, stated only by a Goldbox row. */
  readonly categoryName?: string;
  readonly isRocket?: boolean;
  readonly isFreeShipping?: boolean;
}
const ORIGIN = "https://www.algumon.com";
export const ALGUMON_LIST = `${ORIGIN}/n/deal?keyword=%EC%BF%A0%ED%8C%A1`;
export const ALGUMON_HIGH_PRICE_LIST = `${ORIGIN}/n/deal?keyword=%EC%BF%A0%ED%8C%A1&minPrice=50000`;
export const DEAL_UA = `SNSDealCollector/1.0 (+${publicBaseUrl()})`;
/** Algumon's nginx returns HTTP 403 to custom bot UAs, while Jirum-alarm blocks bare browser UAs; keep them separate. */
export const ALGUMON_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export type DealFetch = (request: Request) => Promise<Response>;
export const decodeDealAttribute = (value: string): string =>
  value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[0-9a-f]+);/giu, entity => {
    const named: Readonly<Record<string, string>> = { "&amp;": "&", "&quot;": '"', "&apos;": "'", "&lt;": "<", "&gt;": ">" };
    if (Object.hasOwn(named, entity.toLowerCase())) return named[entity.toLowerCase()]!;
    const code = /^&#x/iu.test(entity) ? Number.parseInt(entity.slice(3, -1), 16) : Number(entity.slice(2, -1));
    return Number.isSafeInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : entity;
  });
/** The listing is inert HTML; only one bounded page and up to 20 outbound links are read. */
export async function parseAlgumon(html: string): Promise<readonly DiscoveredDeal[]> {
  if (Buffer.byteLength(html) > 1_048_576) throw new DealError("algumon_response_too_large");
  const rows: { title: string; link: string; price: string; community: string; tags: string[]; postedAt: string | null; shop: string }[] = [];
  let row: typeof rows[number] | null = null;
  const rewriter = new HTMLRewriter()
    .on(".deal-feed-card", { element(element) {
      row = { title: "", link: "", price: "", community: "", tags: [], postedAt: null, shop: "" };
      if (rows.length < 40) rows.push(row);
      element.onEndTag(() => { row = null; });
    } })
    .on(".deal-card-title a", { element(element) {
      if (row) row.link = decodeDealAttribute(element.getAttribute("href") ?? "");
    } })
    .on(".deal-title-text", { text(text) { if (row) row.title += text.text; } })
    .on(".deal-price-amount", { text(text) { if (row) row.price += text.text; } })
    .on(".deal-source-site", { element(element) { if (row) row.community = element.getAttribute("title") ?? ""; } })
    .on(".deal-card-store", { text(text) { if (row) row.shop += text.text; } })
    .on(".deal-feed-card time[datetime]", { element(element) { if (row) row.postedAt = element.getAttribute("datetime"); } })
    .on(".deal-feed-card .badge, .deal-feed-card .deal-tag", { text(text) {
      if (row && historicalLowLabel(text.text)) row.tags.push(historicalLowLabel(text.text)!);
    } });
  await rewriter.transform(new Response(html)).text();
  const embedded = embeddedAlgumon(html);
  if (rows.length === 0 && embedded.length === 0) throw new DealError("algumon_layout_changed");
  const cards = rows.flatMap(value => {
    const title = value.title.trim(), price = /^\s*([\d,]+)원/u.exec(value.price);
    // A keyword filter is not product evidence. The Partners search port verifies the actual product.
    if (!title || title.length > 200 || !value.link) return [];
    let url: URL;
    try { url = new URL(value.link, ORIGIN); } catch { return []; }
    if (url.origin !== ORIGIN && coupangProductUrl(url.href) === null && !affiliateUrlValid(url.href)) return [];
    const displayedTag = /[\[(](역대\s*(?:최저\s*가(?:격)?|가(?:격)?))[\])]/u.exec(title)?.[1];
    const label = displayedTag === undefined ? undefined : historicalLowLabel(displayedTag);
    return [{ title, shop: value.shop.trim(), price: price ? Number(price[1]!.replaceAll(",", "")) : null,
      targetUrl: url.href, postedAt: value.postedAt, tags: label ? [...value.tags, label] : value.tags,
      community: value.community, source: "algumon" as const }];
  });
  // Owner 2026-11-21 ("알구몬등핫딜데이터위주로서치"): the hottest community deals come first so they get the Partners search budget.
  const known = new Set(embedded.map(deal => outboundId(deal.targetUrl)));
  return [...embedded, ...cards.filter(deal => !known.has(outboundId(deal.targetUrl)))].slice(0, 20);
}
const outboundId = (url: string): string => /\/n\/d\/(\d+)/u.exec(url)?.[1] ?? url;
/** The server-rendered card list shows only a few deals; the page's embedded state carries the whole first page. Only live
 * (not ended, removed or advertised) Coupang deals with literal fields are read, hottest first by community likes and comments. */
function embeddedAlgumon(html: string): readonly DiscoveredDeal[] {
  const starts = [...html.matchAll(/\{id:(\d{1,12}),siteName:/gu)].map(match => match.index);
  const text = (segment: string, key: string): string | null => {
    const found = new RegExp(`[,{]${key}:"((?:[^"\\\\]|\\\\.){0,600})"`, "u").exec(segment)?.[1];
    if (found === undefined) return null;
    try { return JSON.parse(`"${found}"`) as string; } catch { return null; }
  };
  const flag = (segment: string, key: string) => new RegExp(`[,{]${key}:(true|false)[,}]`, "u").exec(segment)?.[1];
  const count = (segment: string, key: string) => Number(new RegExp(`[,{]${key}:(\\d{1,9})[,}]`, "u").exec(segment)?.[1] ?? 0);
  const deals: { deal: DiscoveredDeal; heat: number }[] = [];
  for (const [index, start] of starts.entries()) {
    const segment = html.slice(start, Math.min(starts[index + 1] ?? html.length, start + 4_000));
    const title = text(segment, "title")?.trim(), outbound = text(segment, "outboundUrl");
    if (text(segment, "storeName") !== "쿠팡" || flag(segment, "ended") !== "false" || flag(segment, "removed") !== "false" ||
      flag(segment, "isAd") !== "false" || !title || title.length > 200 || !outbound || !/^\/n\/d\/\d+\?/u.test(outbound)) continue;
    const price = /^\s*([\d,]+)원/u.exec(text(segment, "price") ?? ""), created = text(segment, "createdAt");
    const displayedTag = /[\[(](역대\s*(?:최저\s*가(?:격)?|가(?:격)?))[\])]/u.exec(title)?.[1];
    const label = displayedTag === undefined ? undefined : historicalLowLabel(displayedTag);
    deals.push({ heat: count(segment, "originalLikes") + count(segment, "originalComments"), deal: {
      title, shop: "쿠팡", price: price ? Number(price[1]!.replaceAll(",", "")) : null, targetUrl: new URL(outbound, ORIGIN).href,
      // Algumon writes Korean wall-clock times without an offset.
      postedAt: created && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/u.test(created) ? `${created}+09:00` : null,
      tags: label ? [label] : [], community: text(segment, "siteName") ?? "", source: "algumon" } });
  }
  // The same product posted on several communities is searched once, keeping its hottest post.
  const seen = new Set<string>();
  return deals.toSorted((a, b) => b.heat - a.heat).map(item => item.deal).filter(deal => {
    const key = deal.title.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
    return !seen.has(key) && seen.add(key) !== undefined;
  });
}
export async function boundedDealText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new DealError("source_unavailable");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.length;
      if (size > 1_048_576) throw new DealError("source_response_too_large");
      chunks.push(part.value);
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks).toString("utf8");
}
export async function discoverAlgumon(fetcher: DealFetch = request => fetch(request)): Promise<readonly DiscoveredDeal[]> {
  const response = await fetcher(new Request(ALGUMON_LIST, { redirect: "manual",
    headers: { "user-agent": ALGUMON_UA }, signal: AbortSignal.timeout(15_000) }));
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location") ?? "";
    await response.body?.cancel();
    if (/\/challenge(?:\?|$|\/)/iu.test(location)) throw new DealError("algumon_challenge_blocked", 403);
    throw new DealError("algumon_unavailable", response.status);
  }
  if (!response.ok) { await response.body?.cancel(); throw new DealError("algumon_unavailable", response.status); }
  const baseDeals = await parseAlgumon(await boundedDealText(response));
  let highDeals: readonly DiscoveredDeal[] = [];
  try {
    const highResponse = await fetcher(new Request(ALGUMON_HIGH_PRICE_LIST, { redirect: "manual",
      headers: { "user-agent": ALGUMON_UA }, signal: AbortSignal.timeout(15_000) }));
    if (highResponse.ok) highDeals = await parseAlgumon(await boundedDealText(highResponse));
    else await highResponse.body?.cancel();
  } catch {
    // Secondary high-price feed failures never break base Coupang hot-deal discovery.
  }
  const seenIds = new Set<string>(), seenTitles = new Set<string>(), merged: DiscoveredDeal[] = [];
  const add = (deal: DiscoveredDeal) => {
    const id = outboundId(deal.targetUrl);
    const title = deal.title.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
    if (seenIds.has(id) || seenTitles.has(title)) return;
    seenIds.add(id);
    seenTitles.add(title);
    merged.push(deal);
  };
  for (let i = 0; i < Math.max(highDeals.length, baseDeals.length); i++) {
    if (baseDeals[i] !== undefined) add(baseDeals[i]!);
    if (highDeals[i] !== undefined) add(highDeals[i]!);
  }
  return merged.slice(0, 30);
}
/** Never follow arbitrary aggregator/community links or accept a lookalike Coupang hostname. */
export async function resolveDealUrl(input: string, fetcher: DealFetch): Promise<string | null> {
  let url: URL;
  try { url = new URL(input); } catch { return null; }
  for (let hop = 0; hop < 4; hop++) {
    const product = coupangProductUrl(url.href);
    if (product) return product;
    const allowed = url.protocol === "https:" && !url.username && !url.password && !url.port &&
      ["link.coupang.com", "coupa.ng", "www.coupang.com", "m.coupang.com", "coupang.com"].includes(url.hostname);
    if (!allowed) return null;
    const response = await fetcher(new Request(url, { redirect: "manual",
      headers: { "user-agent": DEAL_UA }, signal: AbortSignal.timeout(15_000) }));
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status)) return null;
    const location = response.headers.get("location");
    if (!location) return null;
    try { url = new URL(location, url); } catch { return null; }
  }
  return null;
}

export type EnrichDeal = (deal: DiscoveredDeal, productUrl: string) => Promise<DealProduct | null>;
async function sourceProducts(deals: readonly DiscoveredDeal[], fetcher: DealFetch, enrich: EnrichDeal): Promise<readonly DealProduct[]> {
  const products: DealProduct[] = [], urls = new Set<string>();
  for (const deal of deals.slice(0, 20)) {
    const url = await resolveDealUrl(deal.targetUrl, fetcher);
    if (!url || urls.has(url)) continue;
    urls.add(url);
    const product = await enrich(deal, url);
    if (product) products.push(product);
    if (urls.size === 10) break;
  }
  return products;
}
/** Algumon links lead to community interstitials, not product redirects. Never fetch them. */
export const algumonDealSource = (fetcher: DealFetch, search: (deal: DiscoveredDeal) => Promise<DealProduct | null>): DealSource =>
  ({ candidates: async () => {
    const products: DealProduct[] = [], seen = new Set<string>();
    for (const deal of (await discoverAlgumon(fetcher)).slice(0, 10)) {
      const key = deal.title.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
      if (seen.has(key)) continue;
      seen.add(key);
      const product = await search(deal);
      if (product) products.push(product);
    }
    return products;
  } });
export const ownerLinkListDealSource = (urls: readonly string[], fetcher: DealFetch, enrich: EnrichDeal): DealSource =>
  ({ candidates: async () => sourceProducts(urls.map(targetUrl => ({ targetUrl, title: "", shop: "쿠팡", price: null,
    postedAt: null, tags: [], community: "owner", source: "owner" })), fetcher, enrich) });
