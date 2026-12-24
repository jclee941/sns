import { createHmac } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname } from "node:path";
import { isRecord as record } from "../config/record";

/** Official Coupang Partners Open API: HMAC-signed product search and affiliate deeplinks. No browser, no page scraping. */
export const PARTNERS_API_ORIGIN = "https://api-gateway.coupang.com";
const BASE = "/v2/providers/affiliate_open_api/apis/openapi/v1";
export const PARTNERS_SEARCH_PATH = `${BASE}/products/search`;
export const PARTNERS_GOLDBOX_PATH = `${BASE}/products/goldbox`;
export const PARTNERS_BEST_CATEGORIES_PREFIX = `${BASE}/products/bestcategories/`;
export const PARTNERS_COUPANG_PL_PATH = `${BASE}/products/coupangPL`;
export const PARTNERS_DEEPLINK_PATH = `${BASE}/deeplink`;
/**
 * Daily performance reports, shapes observed live on 2026-11-21: `clicks` and `commission` rows carry one numeric
 * field per row (summed per date); `orders` and `cancels` rows are single order lines (`orderId`, `quantity`, ...),
 * so the day's value is its count of distinct `orderId`s. Any other shape is `partners_response_invalid`, never a guess.
 */
export const PARTNERS_REPORT_FIELDS = { clicks: "click", orders: "orderId", cancels: "orderId", commission: "commission" } as const;
const ORDER_LINE_KINDS: ReadonlySet<string> = new Set(["orders", "cancels"]);
export type PartnersReportKind = keyof typeof PARTNERS_REPORT_FIELDS;
export const partnersReportPath = (kind: PartnersReportKind) => `${BASE}/reports/${kind}`;
export const PARTNERS_REPORT_MAX_DAYS = 30;
export const PARTNERS_REPORT_BACKOFF_MS = 3_600_000;
/** Coupang allows only a few searches per hour; every sent search counts, cached answers do not. */
export const PARTNERS_SEARCH_HOURLY_LIMIT = 10;
export const PARTNERS_SEARCH_CACHE_MS = 6 * 3_600_000;
export const PARTNERS_GOLDBOX_CACHE_MS = 30 * 60_000;
export const PARTNERS_CATALOG_CACHE_MS = 30 * 60_000;
export const PARTNERS_DEEPLINK_CACHE_MS = 24 * 3_600_000;
/** A 429 pauses that endpoint at least this long (or longer when Retry-After says so); no retry inside one run. */
export const PARTNERS_SEARCH_BACKOFF_MS = 3_600_000;
export const PARTNERS_GOLDBOX_BACKOFF_MS = 3_600_000;
export const PARTNERS_CATALOG_BACKOFF_MS = 3_600_000;
export const PARTNERS_DEEPLINK_BACKOFF_MS = 10 * 60_000;
const CACHE_ENTRIES = 200;

export type PartnersApiReason = "partners_auth_failed" | "partners_rate_limited" | "partners_search_budget" |
  "partners_unavailable" | "partners_rejected" | "partners_response_invalid" | "partners_state_invalid" |
  "partners_range_invalid" | "partners_sub_id_invalid";
/** Closed reasons only: raw provider messages, keys and URLs never leave this module. */
export class PartnersApiError extends Error {
  constructor(readonly reason: PartnersApiReason) { super(`Coupang Partners API: ${reason}`); }
}
/** An empty process setting leaves requests account-wide. Do not trim malformed values into valid IDs. */
export function parsePartnersChannelId(value: unknown): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,50}$/u.test(value))
    throw new PartnersApiError("partners_sub_id_invalid");
  return value;
}
export interface PartnersCredentials { readonly accessKey: string; readonly secretKey: string }
/** Keys come only from the process environment (k3s Secret `coupang-partners-api`), never from runtime.env or Git. */
export function partnersCredentials(env: Readonly<Record<string, string | undefined>>): PartnersCredentials | null {
  const accessKey = env["COUPANG_PARTNERS_ACCESS_KEY"]?.trim(), secretKey = env["COUPANG_PARTNERS_SECRET_KEY"]?.trim();
  return accessKey && secretKey ? { accessKey, secretKey } : null;
}
/** `yyMMddTHHmmssZ` in GMT, as the gateway expects. */
export function partnersSignedDate(now: number): string {
  const iso = new Date(now).toISOString();
  return `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}
/** `query` is the exact encoded query string sent, without `?`. */
export function partnersAuthorization(credentials: PartnersCredentials, method: "GET" | "POST", path: string,
  query: string, now: number): string {
  const signedDate = partnersSignedDate(now);
  const signature = createHmac("sha256", credentials.secretKey).update(signedDate + method + path + query).digest("hex");
  return `CEA algorithm=HmacSHA256, access-key=${credentials.accessKey}, signed-date=${signedDate}, signature=${signature}`;
}

export interface PartnersSearchProduct {
  readonly productId: string;
  readonly itemId?: string;
  readonly vendorItemId?: string;
  readonly name: string;
  readonly price: number;
  readonly imageUrl: string;
  /** Coupang's delivery badges; absent from answers cached before 2026-12-10. */
  readonly isRocket?: boolean;
  readonly isFreeShipping?: boolean;
}
export interface PartnersGoldboxProduct extends PartnersSearchProduct {
  readonly categoryName?: string;
}
export interface CoupangPartnersApi {
  /** `fresh` skips the cached answer (the fresh answer is still cached and still spends the hourly budget). */
  search(keyword: string, options?: { readonly fresh?: boolean }): Promise<readonly PartnersSearchProduct[]>;
  /** Coupang Goldbox curated deals; does not spend the hourly search budget. */
  goldbox?(subId?: string, options?: { readonly fresh?: boolean }): Promise<readonly PartnersGoldboxProduct[]>;
  /** Coupang category bestsellers (`limit=100`); does not spend the hourly search budget. */
  bestCategories?(categoryId: string, subId?: string, options?: { readonly fresh?: boolean }): Promise<readonly PartnersGoldboxProduct[]>;
  /** Coupang PL brand products (`limit=100`); does not spend the hourly search budget. */
  coupangPL?(subId?: string, options?: { readonly fresh?: boolean }): Promise<readonly PartnersGoldboxProduct[]>;
  /** Returns the generated short affiliate URL for one canonical Coupang product URL. */
  deeplink(productUrl: string, subId?: string): Promise<string>;
}
/** One summed value per reported `yyyyMMdd` date; a date with no row is absent, never 0. */
export interface PartnersReportDay { readonly date: string; readonly value: number }
export interface CoupangPartnersReports {
  /** Read-only GET over an inclusive `yyyyMMdd` range of at most 30 days, optionally scoped to a channel. */
  report(kind: PartnersReportKind, startDate: string, endDate: string, subId?: string): Promise<readonly PartnersReportDay[]>;
}
/** Calendar-valid `yyyyMMdd` as a UTC day index, or null. */
function reportDayIndex(value: string): number | null {
  if (!/^\d{8}$/u.test(value)) return null;
  const at = Date.UTC(Number(value.slice(0, 4)), Number(value.slice(4, 6)) - 1, Number(value.slice(6, 8)));
  return new Date(at).toISOString().slice(0, 10).replaceAll("-", "") === value ? at / 86_400_000 : null;
}
interface PartnersState {
  readonly version: 1;
  searchCalls: number[];
  searchBackoffUntil: number | null;
  deeplinkBackoffUntil: number | null;
  /** Absent in files written before reports existed. */
  reportBackoffUntil?: number | null;
  /** Absent in files written before Goldbox existed. */
  goldboxBackoffUntil?: number | null;
  /** Absent in files written before bestCategories/coupangPL catalog lookup existed. */
  catalogBackoffUntil?: number | null;
  searches: Record<string, { at: number; products: PartnersSearchProduct[] }>;
  goldbox?: Record<string, { at: number; products: PartnersGoldboxProduct[] }>;
  bestCategories?: Record<string, { at: number; products: PartnersGoldboxProduct[] }>;
  coupangPL?: Record<string, { at: number; products: PartnersGoldboxProduct[] }>;
  deeplinks: Record<string, { at: number; url: string }>;
}
const instantOrNull = (value: unknown) => value === null || Number.isSafeInteger(value) && Number(value) >= 0;
const digits = (value: unknown) => typeof value === "string" && /^\d{1,64}$/u.test(value);
function searchProductValid(value: unknown): value is PartnersSearchProduct {
  return record(value) && typeof value.productId === "string" && /^[1-9]\d{0,63}$/u.test(value.productId) &&
    (value.itemId === undefined || digits(value.itemId)) && (value.vendorItemId === undefined || digits(value.vendorItemId)) &&
    typeof value.name === "string" && value.name.length > 0 && value.name.length <= 200 &&
    Number.isSafeInteger(value.price) && Number(value.price) > 0 &&
    typeof value.imageUrl === "string" && value.imageUrl.startsWith("https://") && value.imageUrl.length <= 2048 &&
    (value.isRocket === undefined || typeof value.isRocket === "boolean") &&
    (value.isFreeShipping === undefined || typeof value.isFreeShipping === "boolean");
}
function goldboxProductValid(value: unknown): value is PartnersGoldboxProduct {
  if (!searchProductValid(value)) return false;
  const candidate = value as unknown as Record<string, unknown>;
  return candidate.categoryName === undefined ||
    typeof candidate.categoryName === "string" && candidate.categoryName.length > 0 && candidate.categoryName.length <= 80;
}
/** Delivery badges exactly as Coupang states them; anything but a boolean is left out. */
const deliveryBadges = (row: Record<string, unknown>) => ({
  ...(typeof row.isRocket === "boolean" ? { isRocket: row.isRocket } : {}),
  ...(typeof row.isFreeShipping === "boolean" ? { isFreeShipping: row.isFreeShipping } : {}),
});
function parseState(value: unknown): PartnersState {
  if (!record(value) || value.version !== 1 || !Array.isArray(value.searchCalls) ||
    !value.searchCalls.every(at => Number.isSafeInteger(at) && at >= 0) ||
    !instantOrNull(value.searchBackoffUntil) || !instantOrNull(value.deeplinkBackoffUntil) ||
    value.reportBackoffUntil !== undefined && !instantOrNull(value.reportBackoffUntil) ||
    value.goldboxBackoffUntil !== undefined && !instantOrNull(value.goldboxBackoffUntil) ||
    value.catalogBackoffUntil !== undefined && !instantOrNull(value.catalogBackoffUntil) ||
    !record(value.searches) || !record(value.deeplinks) ||
    !Object.values(value.searches).every(entry => record(entry) && Number.isSafeInteger(entry.at) &&
      Array.isArray(entry.products) && entry.products.every(searchProductValid)) ||
    value.goldbox !== undefined && (!record(value.goldbox) ||
      !Object.values(value.goldbox).every(entry => record(entry) && Number.isSafeInteger(entry.at) &&
        Array.isArray(entry.products) && entry.products.every(goldboxProductValid))) ||
    value.bestCategories !== undefined && (!record(value.bestCategories) ||
      !Object.values(value.bestCategories).every(entry => record(entry) && Number.isSafeInteger(entry.at) &&
        Array.isArray(entry.products) && entry.products.every(goldboxProductValid))) ||
    value.coupangPL !== undefined && (!record(value.coupangPL) ||
      !Object.values(value.coupangPL).every(entry => record(entry) && Number.isSafeInteger(entry.at) &&
        Array.isArray(entry.products) && entry.products.every(goldboxProductValid))) ||
    !Object.values(value.deeplinks).every(entry => record(entry) && Number.isSafeInteger(entry.at) &&
      typeof entry.url === "string" && entry.url.startsWith("https://")))
    throw new PartnersApiError("partners_state_invalid");
  return value as unknown as PartnersState;
}
async function saveState(path: string, state: PartnersState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, JSON.stringify(state) + "\n", { sync: "file" });
}
const prune = <T extends { at: number }>(entries: Record<string, T>, now: number, ttl: number) =>
  Object.fromEntries(Object.entries(entries).filter(([, entry]) => now - entry.at < ttl && entry.at <= now)
    .sort(([, a], [, b]) => b.at - a.at).slice(0, CACHE_ENTRIES));
const retryAfter = (response: Response, now: number, minimum: number): number => {
  const header = response.headers.get("retry-after"), seconds = Number(header);
  const delay = header !== null && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 :
    header !== null && Number.isFinite(Date.parse(header)) ? Date.parse(header) - now : 0;
  return now + Math.max(minimum, Math.min(delay, 24 * 3_600_000));
};
/** The search result's tracking URL carries the option identity as query parameters; it is parsed, never fetched. */
function optionIds(url: unknown): { itemId?: string; vendorItemId?: string } {
  const parsed = typeof url === "string" ? URL.parse(url) : null;
  if (!parsed) return {};
  const itemId = parsed.searchParams.get("itemId"), vendorItemId = parsed.searchParams.get("vendorItemId");
  return { ...(digits(itemId) ? { itemId: itemId! } : {}), ...(digits(vendorItemId) ? { vendorItemId: vendorItemId! } : {}) };
}

export function createCoupangPartnersApi(options: {
  readonly credentials: PartnersCredentials;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly now: () => number;
  /** Durable budget, backoff and cache file; the caller holds the collection lock, so there is one writer. */
  readonly statePath: string;
}): CoupangPartnersApi & CoupangPartnersReports {
  let state: PartnersState | undefined;
  const load = async (): Promise<PartnersState> => {
    if (state) return state;
    try { state = parseState(JSON.parse(await readFile(options.statePath, "utf8"))); }
    catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        if (error instanceof PartnersApiError) throw error;
        throw new PartnersApiError("partners_state_invalid");
      }
      state = { version: 1, searchCalls: [], searchBackoffUntil: null, deeplinkBackoffUntil: null, searches: {}, deeplinks: {} };
    }
    return state;
  };
  const persist = async (current: PartnersState) => {
    const now = options.now();
    current.searchCalls = current.searchCalls.filter(at => now - at < 3_600_000 && at <= now);
    current.searches = prune(current.searches, now, PARTNERS_SEARCH_CACHE_MS);
    if (current.goldbox !== undefined) current.goldbox = prune(current.goldbox, now, PARTNERS_GOLDBOX_CACHE_MS);
    if (current.bestCategories !== undefined) current.bestCategories = prune(current.bestCategories, now, PARTNERS_CATALOG_CACHE_MS);
    if (current.coupangPL !== undefined) current.coupangPL = prune(current.coupangPL, now, PARTNERS_CATALOG_CACHE_MS);
    current.deeplinks = prune(current.deeplinks, now, PARTNERS_DEEPLINK_CACHE_MS);
    await saveState(options.statePath, current);
  };
  const parseCatalogRows = (value: unknown): PartnersGoldboxProduct[] => {
    const rows = record(value) ? value.data : undefined;
    if (!Array.isArray(rows) || rows.length > 100) throw new PartnersApiError("partners_response_invalid");
    return rows.flatMap((row): PartnersGoldboxProduct[] => {
      if (!record(row)) return [];
      const productId = typeof row.productId === "number" && Number.isSafeInteger(row.productId) ? String(row.productId) :
        row.productId;
      const categoryName = typeof row.categoryName === "string" ? row.categoryName.trim() : undefined;
      const product = { productId, ...optionIds(row.productUrl),
        name: typeof row.productName === "string" ? row.productName.replace(/\s+/gu, " ").trim() : "",
        price: row.productPrice, imageUrl: row.productImage,
        ...(categoryName ? { categoryName } : {}), ...deliveryBadges(row) };
      return goldboxProductValid(product) ? [product] : [];
    });
  };
  const send = async (method: "GET" | "POST", path: string, query: string, body?: unknown): Promise<{ response: Response; value?: unknown }> => {
    const now = options.now();
    let response: Response;
    try {
      response = await options.fetch(new Request(`${PARTNERS_API_ORIGIN}${path}${query ? `?${query}` : ""}`, {
        method, redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15_000),
        headers: { authorization: partnersAuthorization(options.credentials, method, path, query, now),
          ...(body === undefined ? {} : { "content-type": "application/json;charset=UTF-8" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
    } catch { throw new PartnersApiError("partners_unavailable"); }
    if (response.status === 429) { await response.body?.cancel(); return { response }; }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new PartnersApiError("partners_auth_failed");
    }
    if (!response.ok) { await response.body?.cancel(); throw new PartnersApiError("partners_unavailable"); }
    const text = await response.text().catch(() => { throw new PartnersApiError("partners_unavailable"); });
    if (text.length > 1_048_576) throw new PartnersApiError("partners_response_invalid");
    let value: unknown;
    try { value = JSON.parse(text); } catch { throw new PartnersApiError("partners_response_invalid"); }
    if (!record(value) || typeof value.rCode !== "string") throw new PartnersApiError("partners_response_invalid");
    if (value.rCode !== "0") throw new PartnersApiError("partners_rejected");
    return { response, value };
  };
  return {
    async search(keyword, searchOptions) {
      const query = keyword.normalize("NFKC").replace(/\s+/gu, " ").trim().slice(0, 100);
      if (!query) return [];
      const current = await load(), now = options.now();
      const cached = current.searches[query];
      if (!searchOptions?.fresh && cached && now - cached.at < PARTNERS_SEARCH_CACHE_MS && cached.at <= now) return cached.products;
      if (current.searchBackoffUntil !== null && now < current.searchBackoffUntil) throw new PartnersApiError("partners_rate_limited");
      current.searchCalls = current.searchCalls.filter(at => now - at < 3_600_000 && at <= now);
      if (current.searchCalls.length >= PARTNERS_SEARCH_HOURLY_LIMIT) throw new PartnersApiError("partners_search_budget");
      // Reserve the call before sending it: a crash after the request still spends the hourly budget.
      current.searchCalls.push(now);
      await persist(current);
      const { response, value } = await send("GET", PARTNERS_SEARCH_PATH, `keyword=${encodeURIComponent(query)}&limit=10`);
      if (response.status === 429) {
        current.searchBackoffUntil = retryAfter(response, options.now(), PARTNERS_SEARCH_BACKOFF_MS);
        await persist(current);
        throw new PartnersApiError("partners_rate_limited");
      }
      const data = record(value) ? value.data : undefined;
      const rows = record(data) ? data.productData : undefined;
      if (!Array.isArray(rows) || rows.length > 50) throw new PartnersApiError("partners_response_invalid");
      const products = rows.flatMap((row): PartnersSearchProduct[] => {
        if (!record(row)) return [];
        const productId = typeof row.productId === "number" && Number.isSafeInteger(row.productId) ? String(row.productId) :
          row.productId;
        const product = { productId, ...optionIds(row.productUrl),
          name: typeof row.productName === "string" ? row.productName.replace(/\s+/gu, " ").trim() : "",
          price: row.productPrice, imageUrl: row.productImage, ...deliveryBadges(row) };
        return searchProductValid(product) ? [product] : [];
      });
      current.searches[query] = { at: options.now(), products };
      await persist(current);
      return products;
    },
    async goldbox(subId, goldboxOptions) {
      subId = parsePartnersChannelId(subId);
      const current = await load(), now = options.now(), key = subId ?? "";
      const cached = current.goldbox?.[key];
      if (!goldboxOptions?.fresh && cached && now - cached.at < PARTNERS_GOLDBOX_CACHE_MS && cached.at <= now) return cached.products;
      if (current.goldboxBackoffUntil != null && now < current.goldboxBackoffUntil) throw new PartnersApiError("partners_rate_limited");
      const query = subId === undefined ? "" : `subId=${encodeURIComponent(subId)}`;
      const { response, value } = await send("GET", PARTNERS_GOLDBOX_PATH, query);
      if (response.status === 429) {
        current.goldboxBackoffUntil = retryAfter(response, options.now(), PARTNERS_GOLDBOX_BACKOFF_MS);
        await persist(current);
        throw new PartnersApiError("partners_rate_limited");
      }
      const products = parseCatalogRows(value);
      if (current.goldboxBackoffUntil != null) current.goldboxBackoffUntil = null;
      (current.goldbox ??= {})[key] = { at: options.now(), products };
      await persist(current);
      return products;
    },
    async bestCategories(categoryId, subId, catOptions) {
      if (!/^\d{4}$/u.test(categoryId)) throw new PartnersApiError("partners_rejected");
      subId = parsePartnersChannelId(subId);
      const current = await load(), now = options.now(), key = `${categoryId}:${subId ?? ""}`;
      const cached = current.bestCategories?.[key];
      if (!catOptions?.fresh && cached && now - cached.at < PARTNERS_CATALOG_CACHE_MS && cached.at <= now) return cached.products;
      if (current.catalogBackoffUntil != null && now < current.catalogBackoffUntil) throw new PartnersApiError("partners_rate_limited");
      const query = `limit=100${subId === undefined ? "" : `&subId=${encodeURIComponent(subId)}`}`;
      const { response, value } = await send("GET", `${PARTNERS_BEST_CATEGORIES_PREFIX}${categoryId}`, query);
      if (response.status === 429) {
        current.catalogBackoffUntil = retryAfter(response, options.now(), PARTNERS_CATALOG_BACKOFF_MS);
        await persist(current);
        throw new PartnersApiError("partners_rate_limited");
      }
      const products = parseCatalogRows(value);
      if (current.catalogBackoffUntil != null) current.catalogBackoffUntil = null;
      (current.bestCategories ??= {})[key] = { at: options.now(), products };
      await persist(current);
      return products;
    },
    async coupangPL(subId, plOptions) {
      subId = parsePartnersChannelId(subId);
      const current = await load(), now = options.now(), key = subId ?? "";
      const cached = current.coupangPL?.[key];
      if (!plOptions?.fresh && cached && now - cached.at < PARTNERS_CATALOG_CACHE_MS && cached.at <= now) return cached.products;
      if (current.catalogBackoffUntil != null && now < current.catalogBackoffUntil) throw new PartnersApiError("partners_rate_limited");
      const query = `limit=100${subId === undefined ? "" : `&subId=${encodeURIComponent(subId)}`}`;
      const { response, value } = await send("GET", PARTNERS_COUPANG_PL_PATH, query);
      if (response.status === 429) {
        current.catalogBackoffUntil = retryAfter(response, options.now(), PARTNERS_CATALOG_BACKOFF_MS);
        await persist(current);
        throw new PartnersApiError("partners_rate_limited");
      }
      const products = parseCatalogRows(value);
      if (current.catalogBackoffUntil != null) current.catalogBackoffUntil = null;
      (current.coupangPL ??= {})[key] = { at: options.now(), products };
      await persist(current);
      return products;
    },
    async deeplink(productUrl, subId) {
      subId = parsePartnersChannelId(subId);
      const current = await load(), now = options.now(), key = `${subId ?? ""} ${productUrl}`;
      const cached = current.deeplinks[key];
      if (cached && now - cached.at < PARTNERS_DEEPLINK_CACHE_MS && cached.at <= now) return cached.url;
      if (current.deeplinkBackoffUntil !== null && now < current.deeplinkBackoffUntil) throw new PartnersApiError("partners_rate_limited");
      const { response, value } = await send("POST", PARTNERS_DEEPLINK_PATH, "",
        { coupangUrls: [productUrl], ...(subId === undefined ? {} : { subId }) });
      if (response.status === 429) {
        current.deeplinkBackoffUntil = retryAfter(response, options.now(), PARTNERS_DEEPLINK_BACKOFF_MS);
        await persist(current);
        throw new PartnersApiError("partners_rate_limited");
      }
      const rows = record(value) ? value.data : undefined;
      const row = Array.isArray(rows) && rows.length === 1 && record(rows[0]) ? rows[0] : undefined;
      const url = row?.shortenUrl;
      if (typeof url !== "string" || url.length > 2048 || !url.startsWith("https://")) throw new PartnersApiError("partners_response_invalid");
      current.deeplinks[key] = { at: options.now(), url };
      await persist(current);
      return url;
    },
    async report(kind, startDate, endDate, subId) {
      subId = parsePartnersChannelId(subId);
      if (!Object.hasOwn(PARTNERS_REPORT_FIELDS, kind)) throw new PartnersApiError("partners_response_invalid");
      const start = reportDayIndex(startDate), end = reportDayIndex(endDate);
      if (start === null || end === null || end < start || end - start + 1 > PARTNERS_REPORT_MAX_DAYS)
        throw new PartnersApiError("partners_range_invalid");
      const current = await load(), now = options.now();
      if (current.reportBackoffUntil != null && now < current.reportBackoffUntil) throw new PartnersApiError("partners_rate_limited");
      const query = `startDate=${startDate}&endDate=${endDate}${subId === undefined ? "" : `&subId=${encodeURIComponent(subId)}`}`;
      const { response, value } = await send("GET", partnersReportPath(kind), query);
      if (response.status === 429) {
        current.reportBackoffUntil = retryAfter(response, options.now(), PARTNERS_REPORT_BACKOFF_MS);
        await persist(current);
        throw new PartnersApiError("partners_rate_limited");
      }
      const rows = record(value) ? value.data : undefined;
      if (!Array.isArray(rows) || rows.length > 10_000) throw new PartnersApiError("partners_response_invalid");
      const field = PARTNERS_REPORT_FIELDS[kind], orderLines = ORDER_LINE_KINDS.has(kind);
      const sums = new Map<string, number>(), orders = new Map<string, Set<number>>();
      for (const row of rows) {
        const date = record(row) ? row.date : undefined, amount = record(row) ? row[field] : undefined;
        const index = typeof date === "string" ? reportDayIndex(date) : null;
        const valid = typeof amount === "number" && Number.isFinite(amount) &&
          (kind === "commission" || Number.isSafeInteger(amount) && amount >= (orderLines ? 1 : 0));
        if (index === null || index < start || index > end || !valid) throw new PartnersApiError("partners_response_invalid");
        if (orderLines) orders.set(date as string, (orders.get(date as string) ?? new Set<number>()).add(amount));
        else sums.set(date as string, (sums.get(date as string) ?? 0) + amount);
      }
      for (const [date, ids] of orders) sums.set(date, ids.size);
      if (current.reportBackoffUntil != null) { current.reportBackoffUntil = null; await persist(current); }
      return [...sums].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, total]) => ({ date, value: total }));
    },
  };
}
