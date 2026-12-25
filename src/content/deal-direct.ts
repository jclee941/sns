import { isRecord } from "../config/record";
import { boundedDealText, DEAL_UA, decodeDealAttribute } from "./deal-algumon";
import type { DealFetch, DiscoveredDeal } from "./deal-algumon";
import { canonicalCoupangUrl, coupangIdentity, DEAL_COMMUNITY_AGING_MS, DEAL_COMMUNITY_HOT_HEAT, DEAL_COMMUNITY_MAX_AGE_MS,
  DealError, DEFAULT_DEAL_MIN_PRICE, type DirectDealBoard } from "./deal-source";

export const ARCA_LIST = "https://arca.live/b/hotdeal";
const QUASARZONE_BOARD = "https://quasarzone.com/bbs/qb_saleinfo";
export const QUASARZONE_LIST = QUASARZONE_BOARD + "?shop=5";
export const BOARD_POST_LIMIT = 6;
interface Listing { id: string; store: string; price: string; votes: string; replies: string; time: string; closed: boolean }
interface BoardPost { id: string; price: number; age: number; heat: number }
interface Offer { title: string; price: number; url: string; postedAt: string }

const clean = (s: string) => decodeDealAttribute(s).replace(/\s+/gu, " ").trim();
const heat = (row: Listing) => (Number.parseInt(row.votes, 10) || 0) + (Number.parseInt(row.replies.replace("[", ""), 10) || 0);
const won = (raw: string) => {
  const amount = /^(?:([0-9,]+)\s*원|[￦₩]\s*([0-9,]+))$/u.exec(raw.trim());
  const digits = amount?.[1] ?? amount?.[2] ?? "";
  return /^(?:\d{1,3}(?:,\d{3})+|\d+)$/u.test(digits) ? Number(digits.replaceAll(",", "")) : 0;
};
const posted = (text: string) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/u.test(text)
  ? Date.parse(text) : Number.NaN;
const fresh = (date: string, now: number) => {
  const age = now - posted(date);
  return age >= 0 && age <= DEAL_COMMUNITY_MAX_AGE_MS;
};
function relativeAge(text: string): number {
  if (/^방금\s*전$/u.test(text)) return 0;
  const match = /^(\d{1,2})\s*(초|분|시간)\s*전$/u.exec(text);
  if (!match) return Number.NaN;
  return Number(match[1]) * (match[2] === "시간" ? 3_600_000 : match[2] === "분" ? 60_000 : 1_000);
}

/** Only numbered board posts may cause a request. A relative clock on the list is a hint to skip old pages.
 * The exact publication time comes from the post itself. */
async function listings(board: DirectDealBoard, html: string, now: number, minPrice: number): Promise<BoardPost[]> {
  const arca = board === "arca";
  const rows: Listing[] = [];
  let row: Listing | undefined;
  const rewriter = new HTMLRewriter()
    .on(arca ? ".vrow.hybrid" : '.v2-list-row--hotdeal[data-qc-board="qb_saleinfo"]', { element(e) {
      row = { id: "", store: "", price: "", time: "", votes: "", replies: "",
        closed: /\b(?:is-done|v2-partner-row|expired|closed)\b/u.test(e.getAttribute("class") ?? "") };
      rows.push(row);
      e.onEndTag(() => { row = undefined; });
    } })
    .on(arca ? "a.hybrid-title" : "a.subject-link", { element(e) {
      if (!row) return;
      const path = e.getAttribute("href") ?? "";
      const match = (arca ? /^\/b\/hotdeal\/([1-9]\d{0,11})(?:\?p=\d+)?$/u :
        /^\/bbs\/qb_saleinfo\/views\/([1-9]\d{0,11})(?:\?shop=5)?$/u).exec(path);
      row.id = match?.[1] ?? "";
    } })
    .on(arca ? ".deal-price" : ".v2-list-row__price", { text(t) { if (row) row.price += t.text; } })
    .on(arca ? ".col-rate" : ".qc-count-good", { text(t) { if (row) row.votes += t.text; } })
    .on(arca ? ".comment-count" : ".qc-count-comment", { text(t) { if (row) row.replies += t.text; } });
  if (arca) {
    rewriter.on(".deal-store", { text(t) { if (row) row.store += t.text; } })
      .on(".vrow-bottom.deal time[datetime]", { element(e) { if (row) row.time = e.getAttribute("datetime")!; } })
      .on('a.badge[href="/b/hotdeal?category=viral"]', { element() { if (row) row.closed = true; } });
  } else {
    rewriter.on(".v2-shop-logo", { element(e) { if (row) row.store = e.getAttribute("alt") ?? ""; } })
      .on(".v2-list-row__time", { text(t) { if (row) row.time += t.text; } })
      .on(".v2-thumb-done", { element() { if (row) row.closed = true; } });
  }
  await rewriter.transform(new Response(html)).text();
  if (!rows.some(r => r.id && r.time && r.store && r.price)) throw new DealError(board + "_layout_changed");
  const candidates = new Map<string, BoardPost>();
  for (const r of rows) {
    if (!r.id || r.closed || r.store.trim() !== "쿠팡" || candidates.has(r.id)) continue;
    const price = won(r.price);
    const age = arca ? now - posted(r.time) : relativeAge(r.time.trim());
    if (!price || price < minPrice || !(age >= 0 && age <= DEAL_COMMUNITY_MAX_AGE_MS)) continue;
    candidates.set(r.id, { id: r.id, price, age, heat: heat(r) });
  }
  return [...candidates.values()].sort((a, b) =>
    Number(a.age > DEAL_COMMUNITY_AGING_MS) - Number(b.age > DEAL_COMMUNITY_AGING_MS) ||
    b.heat - a.heat || a.age - b.age).slice(0, BOARD_POST_LIMIT);
}

/** The only accepted reference is the product link in the post's own options table. No redirect or comment is read. */
async function arcaOffer(html: string, post: string): Promise<Offer | null> {
  let canonical = "", postedAt = "";
  const fields = new Map<string, string>();
  let cells: string[] = [], links: string[] = [];
  const rewriter = new HTMLRewriter()
    .on('head meta[property="og:url"]', { element(e) { canonical = e.getAttribute("content") ?? ""; } })
    .on(".article-head .article-info .date time[datetime]", { element(e) { postedAt ||= e.getAttribute("datetime")!; } })
    .on(".article-body > table.article-options tr", { element(e) {
      cells = [];
      links = [];
      e.onEndTag(() => {
        if (cells.length !== 2) return;
        const key = clean(cells[0]!);
        const value = key === "링크" ? (links.length === 1 ? links[0]! : "") : clean(cells[1]!);
        fields.set(key, fields.has(key) ? "" : value);
      });
    } })
    .on(".article-body > table.article-options tr td", {
      element() { cells.push(""); },
      text(t) { cells[cells.length - 1] += t.text; },
    })
    .on(".article-body > table.article-options tr td a[href]", { element(e) {
      if (cells.length === 2) links.push(decodeDealAttribute(e.getAttribute("href")!));
    } });
  await rewriter.transform(new Response(html)).text();
  if (canonical !== post || fields.get("쇼핑몰") !== "쿠팡") return null;
  return { title: fields.get("상품명") ?? "", price: won(fields.get("가격") ?? ""), postedAt,
    url: (fields.get("링크") ?? "").replace(/^https:\/\/unsafelink\.com\//u, "") };
}

/** Match both JSON-LD records to this exact post. The page also contains unrelated recommendations and ads. */
async function quasarzoneOffer(html: string, post: string): Promise<Offer | null> {
  const scripts: string[] = [];
  await new HTMLRewriter().on('head script[type="application/ld+json"]', {
    element() { scripts.push(""); },
    text(t) { scripts[scripts.length - 1] += t.text; },
  }).transform(new Response(html)).text();
  for (const script of scripts) {
    let data: unknown;
    try { data = JSON.parse(script); } catch { continue; }
    if (!isRecord(data) || !Array.isArray(data["@graph"])) continue;
    const entries = data["@graph"].filter(isRecord).filter(e => e.url === post);
    const product = entries.find(e => e["@type"] === "Product");
    const article = entries.find(e => e["@type"] === "DiscussionForumPosting");
    const offer = product?.offers;
    if (!article || typeof article.datePublished !== "string" || typeof product?.name !== "string" ||
      !isRecord(offer) || offer["@type"] !== "Offer" || offer.priceCurrency !== "KRW" ||
      offer.availability !== "https://schema.org/InStock" || !isRecord(offer.seller) || offer.seller.name !== "쿠팡" ||
      typeof offer.url !== "string" || typeof offer.price !== "number" &&
        (typeof offer.price !== "string" || !/^\d+$/u.test(offer.price))) continue;
    return { title: clean(product.name).replace(/^\[쿠팡(?:\s*[/·]?\s*(?:와우|로켓|로켓와우|무배|와우무배))?\]\s*/u, ""),
      price: Number(offer.price), url: offer.url, postedAt: article.datePublished };
  }
  return null;
}

async function discoverBoard(board: DirectDealBoard, fetcher: DealFetch, now: number, minPrice: number): Promise<readonly DiscoveredDeal[]> {
  const arca = board === "arca";
  // The entire board shares one deadline while the collector holds the publish lock.
  const signal = AbortSignal.timeout(15_000);
  const read = async (url: string, post = false) => {
    const response = await fetcher(new Request(url, { signal, redirect: "manual", credentials: "omit",
      headers: { "user-agent": DEAL_UA } }));
    if (response.ok) return boundedDealText(response);
    await response.body?.cancel();
    if (post && (response.status === 404 || response.status === 410)) return "";
    throw new DealError(board + "_unavailable", response.status);
  };
  const rows = await listings(board, await read(arca ? ARCA_LIST : QUASARZONE_LIST), now, minPrice);
  const deals: DiscoveredDeal[] = [];
  for (const row of rows) {
    const post = (arca ? ARCA_LIST + "/" : QUASARZONE_BOARD + "/views/") + row.id;
    const html = await read(post, true);
    if (!html) continue;
    const offer = await (arca ? arcaOffer : quasarzoneOffer)(html, post);
    if (!offer || offer.price !== row.price || !fresh(offer.postedAt, now) || !offer.title || offer.title.length > 200 ||
      /[<>\u0000-\u001f]|품절|마감|종료/u.test(offer.title) || !Number.isSafeInteger(offer.price) || offer.price < 1 ||
      offer.url.length > 2048) continue;
    const id = coupangIdentity(offer.url);
    if (!id?.itemId) continue;
    deals.push({ title: offer.title, shop: "쿠팡", price: offer.price, targetUrl: canonicalCoupangUrl(id),
      postedAt: offer.postedAt, tags: [], community: arca ? "아카라이브" : "퀘이사존", source: board,
      ...(row.heat >= DEAL_COMMUNITY_HOT_HEAT ? { hot: true } : {}) });
  }
  return deals;
}

export const discoverArca = (fetcher: DealFetch, now = Date.now(), minPrice = DEFAULT_DEAL_MIN_PRICE) =>
  discoverBoard("arca", fetcher, now, minPrice);
export const discoverQuasarzone = (fetcher: DealFetch, now = Date.now(), minPrice = DEFAULT_DEAL_MIN_PRICE) =>
  discoverBoard("quasarzone", fetcher, now, minPrice);
