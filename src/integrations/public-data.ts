// allow: SIZE_OK — wire validation and bounded transport for the four portal reads share one credential boundary.
import { isRecord as record } from "../config/record";

const APPLY = "https://api.odcloud.kr/api/ApplyhomeInfoDetailSvc/v1";
const ANNOUNCEMENTS = `${APPLY}/getAPTLttotPblancDetail`, MODELS = `${APPLY}/getAPTLttotPblancMdl`;
const BENEFITS = "https://api.odcloud.kr/api/gov24/v3/serviceList";
const TRADES = "https://apis.data.go.kr/1613000/RTMSDataSvcAptTrade/getRTMSDataSvcAptTrade";
const MAX_PAGES = 32, MAX_BYTES = 4 * 1024 * 1024, TIMEOUT_MS = 15_000;

export type PublicDataReason = "key_missing" | "key_rejected" | "rate_limited" | "unavailable" |
  "response_invalid" | "request_invalid";
export class PublicDataError extends Error {
  constructor(readonly reason: PublicDataReason) { super(`Public data API: ${reason}`); }
}
const fail = (reason: PublicDataReason): never => { throw new PublicDataError(reason); };
const text = (value: unknown): string | null => typeof value === "string" ? value.trim() || null : null;
// The trade gateway's JSON writes all-digit values as numbers: the district code always, an apartment name now and then.
const label = (value: unknown): string | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : text(value);
function keyValue(value: string | null | undefined): string | null {
  const candidate = value?.trim();
  if (!candidate || candidate.length > 1024) return null;
  // The portal supplies both encoded and decoded keys. Decode once before URLSearchParams encodes it.
  try {
    const decoded = decodeURIComponent(candidate);
    return /^[\w+/-]{16,256}={0,2}$/u.test(decoded) ? decoded : null;
  } catch { return null; }
}
/** Production credentials come only from process env. */
export function readPublicDataKey(): string | null {
  return keyValue(process.env["DATA_GO_KR_SERVICE_KEY"]);
}

export interface ApartmentAnnouncement {
  readonly houseManageNo: string; readonly announcementNo: string; readonly name: string; readonly region: string;
  readonly totalHouseholds: number; readonly applicationStart: string | null; readonly applicationEnd: string | null;
  readonly firstPriorityDate: string | null; readonly winnerDate: string | null; readonly moveInMonth: string | null;
  readonly url: string;
}
export interface ApartmentSupplyType {
  readonly houseManageNo: string; readonly announcementNo: string; readonly modelNo: string; readonly houseType: string;
  readonly generalHouseholds: number; readonly specialHouseholds: number; readonly topPriceManwon: number | null;
}
export interface BenefitService {
  readonly id: string; readonly name: string; readonly purpose: string; readonly field: string;
  readonly audience: string; readonly eligibility: string; readonly support: string; readonly deadline: string;
  readonly applicationMethod: string; readonly agency: string; readonly agencyType: string;
  readonly views: number; readonly url: string;
}
export interface ApartmentTrade {
  readonly apartment: string; readonly dong: string; readonly districtCode: string; readonly exclusiveArea: number;
  readonly floor: number; readonly date: string; readonly priceManwon: number; readonly cancelled: boolean;
}
export interface PublicDataApi {
  apartmentAnnouncements(since: string): Promise<{ readonly rows: readonly ApartmentAnnouncement[]; readonly rejected: number }>;
  apartmentSupplyTypes(houseManageNo: string): Promise<readonly ApartmentSupplyType[]>;
  benefitServices(field: string): Promise<{ readonly rows: readonly BenefitService[]; readonly matchCount: number }>;
  apartmentTrades(districtCode: string, month: string): Promise<readonly ApartmentTrade[]>;
}

type Row = Record<string, unknown>;
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const count = (value: unknown): value is number => integer(value) && value >= 0;
function manwon(value: unknown): number | null {
  const raw = text(value);
  const amount = raw && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(raw) ? Number(raw.replaceAll(",", "")) : value;
  return integer(amount) && amount > 0 ? amount : null;
}
const monthValid = (value: string) => /^(?!0000)\d{4}(?:0[1-9]|1[0-2])$/u.test(value);
function dateValid(value: string): boolean {
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value);
}
const houseId = (value: string) => /^\d{10}$/u.test(value);
const districtId = (value: string) => /^[1-9]\d{4}$/u.test(value);
function officialUrl(value: unknown): string | null {
  const raw = text(value), url = raw ? URL.parse(raw) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password &&
    ![...url.searchParams.keys()].some(k => k.toLowerCase() === "servicekey") ? url.href : null;
}
const absent = (value: unknown) => value == null || typeof value === "string" && !value.trim();
const optional = (value: unknown, valid: (value: string) => boolean): string | null | undefined => {
  const parsed = text(value);
  return parsed && valid(parsed) ? parsed : absent(value) ? null : undefined;
};
function announcement(row: Row): ApartmentAnnouncement | null {
  const houseManageNo = text(row.HOUSE_MANAGE_NO), announcementNo = text(row.PBLANC_NO);
  const name = text(row.HOUSE_NM), region = text(row.SUBSCRPT_AREA_CODE_NM), url = officialUrl(row.PBLANC_URL);
  const totalHouseholds = row.TOT_SUPLY_HSHLDCO;
  const applicationStart = optional(row.RCEPT_BGNDE, dateValid), applicationEnd = optional(row.RCEPT_ENDDE, dateValid);
  const firstPriorityDate = optional(row.GNRL_RNK1_CRSPAREA_RCPTDE, dateValid);
  const winnerDate = optional(row.PRZWNER_PRESNATN_DE, dateValid), moveInMonth = optional(row.MVN_PREARNGE_YM, monthValid);
  if (!houseManageNo || !houseId(houseManageNo) || !announcementNo || !houseId(announcementNo) || !name || !region ||
    !url || !count(totalHouseholds) || totalHouseholds === 0 || applicationStart === undefined || applicationEnd === undefined ||
    firstPriorityDate === undefined || winnerDate === undefined || moveInMonth === undefined ||
    (applicationStart && applicationEnd && applicationStart > applicationEnd)) return null;
  return { houseManageNo, announcementNo, name, region, totalHouseholds, applicationStart, applicationEnd,
    firstPriorityDate, winnerDate, moveInMonth, url };
}
function supplyType(row: Row): ApartmentSupplyType | null {
  const houseManageNo = text(row.HOUSE_MANAGE_NO), announcementNo = text(row.PBLANC_NO);
  const modelNo = text(row.MODEL_NO), houseType = text(row.HOUSE_TY);
  const generalHouseholds = row.SUPLY_HSHLDCO, specialHouseholds = row.SPSPLY_HSHLDCO;
  const topPriceManwon = manwon(row.LTTOT_TOP_AMOUNT);
  if (!houseManageNo || !houseId(houseManageNo) || !announcementNo || !houseId(announcementNo) || !modelNo ||
    !/^\d+$/u.test(modelNo) || !houseType || !/^\d{1,4}(?:\.\d+)?[A-Z0-9-]*$/iu.test(houseType) ||
    !count(generalHouseholds) || !count(specialHouseholds) || (topPriceManwon === null && !absent(row.LTTOT_TOP_AMOUNT))) return null;
  return { houseManageNo, announcementNo, modelNo, houseType, generalHouseholds, specialHouseholds, topPriceManwon };
}
function benefit(row: Row): BenefitService | null {
  const id = text(row.서비스ID), name = text(row.서비스명), purpose = text(row.서비스목적요약), field = text(row.서비스분야);
  const audience = text(row.사용자구분), eligibility = text(row.지원대상), support = text(row.지원내용);
  const deadline = text(row.신청기한), applicationMethod = text(row.신청방법);
  const agency = text(row.소관기관명), agencyType = text(row.소관기관유형), url = officialUrl(row.상세조회URL), views = row.조회수;
  if (!id || !name || !purpose || !field || !audience || !eligibility || !support || !deadline || !applicationMethod ||
    !agency || !agencyType || !url || !count(views)) return null;
  return { id, name, purpose, field, audience, eligibility, support, deadline, applicationMethod, agency, agencyType, views, url };
}
function trade(row: Row): ApartmentTrade | null {
  const apartment = label(row.aptNm), dong = text(row.umdNm), districtCode = label(row.sggCd);
  const exclusiveArea = row.excluUseAr, floor = row.floor, priceManwon = manwon(row.dealAmount);
  const year = row.dealYear, month = row.dealMonth, day = row.dealDay;
  if (!apartment || !dong || !districtCode || !districtId(districtCode) ||
    typeof exclusiveArea !== "number" || !Number.isFinite(exclusiveArea) || exclusiveArea <= 0 ||
    !integer(floor) || !priceManwon || !integer(year) || !integer(month) || !integer(day) ||
    (!absent(row.cdealType) && text(row.cdealType) !== "O")) return null;
  const date = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return dateValid(date) ? { apartment, dong, districtCode, exclusiveArea, floor, date, priceManwon,
    cancelled: text(row.cdealType) === "O" } : null;
}

function providerFailure(code: unknown): PublicDataReason | undefined {
  if (typeof code !== "string" && typeof code !== "number") return;
  switch (String(code).trim()) {
    case "20": case "30": case "31": case "32": case "-401": case "-4": return "key_rejected";
    case "22": return "rate_limited";
    case "12": return "request_invalid";
    case "99": return "unavailable";
  }
}
const child = (value: unknown, key: string): unknown => record(value) ? value[key] : undefined;
function parseResponse(raw: string, status: number): unknown {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { value = undefined; }
  const gateway = child(value, "OpenAPI_ServiceResponse") ?? value;
  const reason = providerFailure(child(child(gateway, "cmmMsgHeader") ?? gateway, "returnReasonCode") ??
    child(child(child(value, "response"), "header"), "resultCode") ?? child(value, "code") ??
    (value === undefined && /^\s*<(?:\?xml|OpenAPI_ServiceResponse\b)/u.test(raw)
      ? /<returnReasonCode>\s*(\d+)\s*<\/returnReasonCode>/u.exec(raw)?.[1] : undefined));
  if (reason) fail(reason);
  if (status === 401 || status === 403) fail("key_rejected");
  if (status >= 400 && status < 500) fail("request_invalid");
  if (status < 200 || status >= 300) fail("unavailable");
  return value;
}
async function boundedBody(response: Response, signal: AbortSignal): Promise<string> {
  const tooLarge = Number(response.headers.get("content-length")) > MAX_BYTES;
  const reader = response.body?.getReader();
  if (!reader) return tooLarge ? fail("response_invalid") : "";
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    if (tooLarge) { cancel(); return fail("response_invalid"); }
    const decoder = new TextDecoder("utf-8", { fatal: true }), chunks: string[] = [];
    let bytes = 0;
    while (true) {
      const { done, value } = await reader.read().catch(() => fail("unavailable"));
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) { cancel(); return fail("response_invalid"); }
      try { chunks.push(decoder.decode(value, { stream: true })); } catch { cancel(); return fail("response_invalid"); }
    }
    try { return chunks.join("") + decoder.decode(); } catch { return fail("response_invalid"); }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
interface Page { readonly items: readonly unknown[]; readonly count: number; readonly size: number }
function portalPage(value: unknown, page: number): Page {
  if (!record(value) || value.page !== page || !count(value.perPage) || !Array.isArray(value.data) ||
    value.currentCount !== value.data.length || !count(value.matchCount) || !count(value.totalCount) ||
    value.matchCount > value.totalCount) return fail("response_invalid");
  return { items: value.data, count: value.matchCount, size: value.perPage };
}
function tradePage(value: unknown, page: number): Page {
  const response = child(value, "response"), body = child(response, "body");
  if (child(child(response, "header"), "resultCode") !== "000" || !record(body) ||
    body.pageNo !== page || !count(body.numOfRows) || !count(body.totalCount)) return fail("response_invalid");
  const items = body.items === "" ? [] : child(body.items, "item");
  if (!Array.isArray(items) && !record(items)) return fail("response_invalid");
  return { items: Array.isArray(items) ? items : [items], count: body.totalCount, size: body.numOfRows };
}

export function createPublicDataApi(options: {
  readonly key: string | null;
  readonly fetch: (request: Request, init: RequestInit) => Promise<Response>;
  readonly now: () => number;
  /** An instant of `now`: no request starts at or after it, which bounds a lookup made of many requests. */
  readonly deadline?: number;
}): PublicDataApi {
  const key = keyValue(options.key);
  async function request(endpoint: string, query: Record<string, string>): Promise<unknown> {
    if (!key) return fail("key_missing");
    if (options.deadline !== undefined && options.now() >= options.deadline) return fail("unavailable");
    const deadline = options.now() + TIMEOUT_MS;
    const url = new URL(endpoint);
    url.search = new URLSearchParams({ ...query, serviceKey: key }).toString();
    const controller = new AbortController(), { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new PublicDataError("unavailable")); }, TIMEOUT_MS);
      });
      const transport = async () => {
        let response: Response;
        try {
          const init = { method: "GET", redirect: "error", credentials: "omit", signal } as const;
          // Pinned Bun does not retain credentials on Request; pass the policy to fetch as well.
          response = await options.fetch(new Request(url, init), init);
        } catch { return fail("unavailable"); }
        if (signal.aborted || options.now() >= deadline || response.redirected || response.status >= 500 || response.status === 429) {
          void response.body?.cancel().catch(() => {});
          return fail(response.status === 429 && !signal.aborted && options.now() < deadline ? "rate_limited" : "unavailable");
        }
        const raw = await boundedBody(response, signal);
        if (signal.aborted || options.now() >= deadline) return fail("unavailable");
        return parseResponse(raw, response.status);
      };
      return await Promise.race([timeout, transport()]);
    } finally { clearTimeout(timer); }
  }
  async function pages<T>(route: { endpoint: string; query: Record<string, string>; trade?: true },
    parse: (row: Row) => T | null): Promise<{ rows: T[]; matchCount: number; rejected: number }> {
    const rows: T[] = [];
    let matchCount = 0, pageSize = 0, rejected = 0;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const value = await request(route.endpoint, { ...route.query, [route.trade ? "pageNo" : "page"]: String(page) });
      const batch = route.trade ? tradePage(value, page) : portalPage(value, page);
      if (page === 1) { matchCount = batch.count; pageSize = batch.size; }
      if (pageSize < 1 || batch.size !== pageSize || batch.count !== matchCount || matchCount > pageSize * MAX_PAGES ||
        batch.items.length !== Math.min(pageSize, matchCount - (page - 1) * pageSize)) return fail("response_invalid");
      for (const input of batch.items) {
        if (!key || !record(input)) { rejected++; continue; }
        const row = parse(input);
        if (!row) { rejected++; continue; }
        // Do not emit credential echoes, even if a provider put one in an otherwise valid public field.
        const output = JSON.stringify(row);
        if (!output.includes(key) && !output.includes(encodeURIComponent(key)) &&
          !/https?:\/\/(?:api\.odcloud\.kr|apis\.data\.go\.kr)(?:[/:?#]|$)/iu.test(output)) rows.push(row);
        else rejected++;
      }
      if (page * pageSize >= matchCount) return { rows, matchCount, rejected };
    }
    return fail("response_invalid");
  }
  return {
    async apartmentAnnouncements(since) {
      if (!dateValid(since)) return fail("request_invalid");
      const { rows, rejected } = await pages({ endpoint: ANNOUNCEMENTS, query: { perPage: "100", "cond[RCRIT_PBLANC_DE::GTE]": since } },
        announcement);
      return { rows, rejected };
    },
    async apartmentSupplyTypes(houseManageNo) {
      if (!houseId(houseManageNo)) return fail("request_invalid");
      return (await pages({ endpoint: MODELS, query: { perPage: "100", "cond[HOUSE_MANAGE_NO::EQ]": houseManageNo } },
        row => text(row.HOUSE_MANAGE_NO) === houseManageNo ? supplyType(row) : null)).rows;
    },
    async benefitServices(field) {
      const query = field.trim();
      if (!/^[가-힣A-Za-z0-9 ·ㆍ-]{1,40}$/u.test(query)) return fail("request_invalid");
      const { rows, matchCount } = await pages({ endpoint: BENEFITS, query: { perPage: "500", "cond[서비스분야::LIKE]": query } },
        row => text(row.서비스분야)?.includes(query) ? benefit(row) : null);
      return { rows, matchCount };
    },
    async apartmentTrades(districtCode, month) {
      if (!districtId(districtCode) || !monthValid(month)) return fail("request_invalid");
      const { rows, matchCount, rejected } = await pages({ endpoint: TRADES, trade: true, query: {
        LAWD_CD: districtCode, DEAL_YMD: month, numOfRows: "1000", _type: "json",
      } }, row => {
        const parsed = trade(row);
        return parsed?.districtCode === districtCode && parsed.date.slice(0, 7).replace("-", "") === month ? parsed : null;
      });
      if (rejected > 0 || rows.length !== matchCount) return fail("response_invalid");
      return rows;
    },
  };
}
