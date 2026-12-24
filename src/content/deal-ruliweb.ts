import { isRecord } from "../config/record";
import { boundedDealText, decodeDealAttribute, DEAL_UA } from "./deal-algumon";
import type { DealFetch, DiscoveredDeal } from "./deal-algumon";
import { coupangProductUrl, DEAL_COMMUNITY_HOT_HEAT, DealError } from "./deal-source";

const ORIGIN = "https://bbs.ruliweb.com";
/** The hot-deal board's Coupang tab; robots.txt leaves it open while blocking search queries. */
export const RULIWEB_LIST = `${ORIGIN}/market/board/1020?hotdeal_category=1`;
/** Post pages read per run, hottest first: plain page reads, not Partners searches. */
export const RULIWEB_POST_LIMIT = 8;
/** Community engagement threshold (`recommend + replies`) treated as viral `hot` signal. */
export const RULIWEB_HOT_HEAT = DEAL_COMMUNITY_HOT_HEAT;
const COUPANG_TITLE = /^\[쿠팡(?:\s*[/·]?\s*(?:와우|로켓|로켓와우|무배|와우무배))?\]\s*/u;

const request = (url: string) => new Request(url, { redirect: "error", headers: { "user-agent": DEAL_UA },
  signal: AbortSignal.timeout(15_000) });
const text = (html: string) => decodeDealAttribute(html.replace(/<[^>]*>/gu, " ")).replace(/\s+/gu, " ").trim();

export interface RuliwebRow { readonly id: string; readonly heat: number }
/** Live Coupang rows of the tab, hottest (recommendations + replies) first. The tab also lists other shops and BEST repeats. */
export function parseRuliwebList(html: string): readonly RuliwebRow[] {
  const rows = new Map<string, RuliwebRow>();
  for (const [row] of html.matchAll(/<tr class="table_body[\s\S]*?<\/tr>/gu)) {
    const id = /\/market\/board\/1020\/read\/(\d{1,12})/u.exec(row)?.[1];
    const subject = /class="subject_link[^"]*"[^>]*>([\s\S]*?)(?:<i\b|<span class="num_reply"|<\/a>)/u.exec(row)?.[1];
    if (!id || subject === undefined || rows.has(id) || row.includes(">[종료]<") || !COUPANG_TITLE.test(text(subject))) continue;
    const count = (pattern: RegExp) => Number(pattern.exec(row)?.[1] ?? 0);
    rows.set(id, { id, heat: count(/<td class="recomd"[^>]*>\s*(\d{1,9})/u) + count(/class="num_reply"[^>]*>\s*\((\d{1,9})\)/u) });
  }
  return [...rows.values()].toSorted((a, b) => b.heat - a.heat);
}
const RULIWEB_PRICE =
  /(?<![\d.])(?:(\d{1,3})\s*만\s*(\d{1,4})\s*천\s*원?|(\d{1,3})\s*만\s*(\d,\d{3}|\d{1,4})\s*원|(\d{1,3}(?:\.\d{1,2})?)\s*만(?:\s*원|(?=\s*(?:[/()[\]]|$)|(?:\s+(?:무배|무료|와우|로켓|카드|쿠폰|할인))))|([\d,]{2,12})\s*원)(?![\p{L}\d])/u;
const RULIWEB_SLASH_PRICE = /\/\s*((?:\d{1,3}(?:,\d{3})+|\d{4,7}))(?=\s*(?:\(|$|\/|무배|무료|와우|로켓))/u;
function parseRuliwebPrice(body: string): { readonly price: number; readonly cutAt: number } | null {
  const match = RULIWEB_PRICE.exec(body);
  if (match) {
    const price = match[1] !== undefined ? Number(match[1]) * 10_000 + Number(match[2]) * 1_000
      : match[3] !== undefined ? Number(match[3]) * 10_000 + Number(match[4]!.replaceAll(",", ""))
      : match[5] !== undefined ? Math.round(Number(match[5]) * 10_000)
      : Number(match[6]!.replaceAll(",", ""));
    return Number.isSafeInteger(price) && price > 0 ? { price, cutAt: match.index } : null;
  }
  const slash = RULIWEB_SLASH_PRICE.exec(body);
  if (!slash) return null;
  const price = Number(slash[1]!.replaceAll(",", ""));
  return Number.isSafeInteger(price) && price >= 1000 ? { price, cutAt: slash.index } : null;
}
/** Ruliweb embeds replies with their own datePublished. Only the matching top-level post dates a deal. */
function publicationTime(html: string, id: string): string | null {
  for (const block of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu)) {
    let node: unknown;
    try { node = JSON.parse(block[1]!); } catch { continue; }
    if (!isRecord(node) || node["@type"] !== "DiscussionForumPosting" || typeof node.url !== "string") continue;
    const url = URL.parse(node.url);
    if (!url || (url.origin !== ORIGIN && url.origin !== "https://m.ruliweb.com") ||
      url.pathname !== "/market/board/1020/read/" + id) continue;
    const date = node.datePublished;
    if (typeof date === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(date) &&
      Number.isFinite(Date.parse(date))) return date;
  }
  return null;
}
/** A post page: its full title (the list truncates it) and the exact Coupang product page cited as its source. */
export function parseRuliwebPost(html: string, id: string, heat = 0): DiscoveredDeal | null {
  const raw = /<meta property="og:title" content="([^"]{1,300})"/u.exec(html)?.[1];
  const full = raw === undefined ? "" : text(raw);
  if (!COUPANG_TITLE.test(full)) return null;
  const cited = /class="source_url[\s\S]{0,800}?>\s*(https:\/\/(?:www\.)?coupang\.com\/vp\/products\/[^\s<"]{1,200})\s*<\/a>/u.exec(html)?.[1];
  const product = cited === undefined ? null : coupangProductUrl(decodeDealAttribute(cited));
  // "[쿠팡] 계란과자 45g 5개/3,780원 와우무배", "[쿠팡] 크라운 빅파이 ... (10,400원/무료)", or "... 3만" / "2.5만원"
  const body = full.replace(COUPANG_TITLE, "");
  const parsed = parseRuliwebPrice(body);
  const stripped = parsed === null ? body.trim() : body.slice(0, parsed.cutAt).replace(/\s*[(/]\s*$/u, "").trim();
  const hasTitleBeforePrice = parsed === null || (parsed.cutAt > 0 && stripped.length > 0);
  const title = hasTitleBeforePrice ? stripped : body.trim();
  if (!title || title.length > 200) return null;
  return { title, shop: "쿠팡", price: hasTitleBeforePrice ? (parsed?.price ?? null) : null,
    targetUrl: product ?? `${ORIGIN}/market/board/1020/read/${id}`, postedAt: publicationTime(html, id), tags: [], community: "루리웹",
    source: "ruliweb", ...(heat >= RULIWEB_HOT_HEAT ? { hot: true } : {}) };
}
export async function discoverRuliweb(fetcher: DealFetch): Promise<readonly DiscoveredDeal[]> {
  const response = await fetcher(request(RULIWEB_LIST));
  if (!response.ok) { await response.body?.cancel(); throw new DealError("ruliweb_unavailable", response.status); }
  const rows = parseRuliwebList(await boundedDealText(response));
  const deals: DiscoveredDeal[] = [];
  for (const { id, heat } of rows.slice(0, RULIWEB_POST_LIMIT)) {
    const post = await fetcher(request(`${ORIGIN}/market/board/1020/read/${id}`));
    if (!post.ok) {
      await post.body?.cancel();
      if (post.status === 403 || post.status === 429) throw new DealError("ruliweb_unavailable", post.status);
      continue;
    }
    const deal = parseRuliwebPost(await boundedDealText(post), id, heat);
    if (deal) deals.push(deal);
  }
  return deals;
}
