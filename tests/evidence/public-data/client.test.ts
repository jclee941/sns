import { expect, spyOn, test } from "bun:test";
import { publicDataSubject } from "../../../src/content/card-news-public-data";
import { createPublicDataApi, PublicDataError, readPublicDataKey } from "../../../src/integrations/public-data";
import type { PublicDataReason } from "../../../src/integrations/public-data";

const KEY = "SYNTHETIC_DATA_KEY_DO_NOT_EXPOSE";
const NOW = Date.UTC(2026, 10, 30);
const client = (fetch: (request: Request, init: RequestInit) => Promise<Response>, key: string | null = KEY) =>
  createPublicDataApi({ key, fetch, now: () => NOW });
const od = (page: number, perPage: number, matchCount: number, data: readonly unknown[]) =>
  Response.json({ page, perPage, currentCount: data.length, matchCount, totalCount: 10895, data });
const trades = (items: unknown, totalCount: number, pageNo = 1, numOfRows = 1000) =>
  Response.json({ response: { header: { resultCode: "000", resultMsg: "OK" }, body: { items, totalCount, pageNo, numOfRows } } });
const announcement = (id: string) => ({
  HOUSE_MANAGE_NO: id, PBLANC_NO: id, HOUSE_NM: " 서울한강 ", SUBSCRPT_AREA_CODE_NM: " 서울 ",
  TOT_SUPLY_HSHLDCO: 250, RCEPT_BGNDE: " 2026-12-09 ", RCEPT_ENDDE: "2026-12-10",
  GNRL_RNK1_CRSPAREA_RCPTDE: " ", PRZWNER_PRESNATN_DE: null, MVN_PREARNGE_YM: "202903",
  PBLANC_URL: `https://www.applyhome.co.kr/ai/aia/selectAPTLttotPblancDetailView.do?houseManageNo=${id}`,
});
// The gateway's JSON carries the district code as a number (measured 2026-11-30); a string code read every row as invalid.
const transaction = { aptNm: " 한강 ", umdNm: " 삼성동 ", sggCd: 11680, excluUseAr: 84.98, floor: 10,
  dealYear: 2026, dealMonth: 10, dealDay: 9, dealAmount: "315,000", cdealType: " " };
const service = { 서비스ID: "A1", 서비스명: " 주거 지원 ", 서비스목적요약: "주거비 지원", 서비스분야: "주거·자립",
  사용자구분: "가구", 지원대상: "○ 기준 확인\r\n- 자격 확인", 지원내용: "지원금 지급", 신청기한: "상시신청",
  신청방법: "온라인 신청", 소관기관명: "기관", 소관기관유형: "공공기관", 조회수: 42, 선정기준: null,
  상세조회URL: "https://www.gov.kr/portal/rcvfvrSvc/dtlEx/A1" };

async function rejectsClosed(work: Promise<unknown>, reason: PublicDataReason) {
  const error: unknown = await work.then(() => null, error => error);
  expect(error).toBeInstanceOf(PublicDataError);
  if (!(error instanceof PublicDataError)) return;
  expect(error.reason).toBe(reason);
  expect(error.cause).toBeUndefined();
  expect(`${error}\n${error.stack}\n${JSON.stringify(error)}`).not.toMatch(/SYNTHETIC_DATA_KEY_DO_NOT_EXPOSE|https?:\/\//u);
}

test("credential reader accepts encoded service keys and rejects absent or malformed values", () => {
  const variable = "DATA_GO_KR_SERVICE_KEY";
  const previous = process.env[variable];
  try {
    delete process.env[variable];
    expect(readPublicDataKey()).toBeNull();
    for (const invalid of [" ", "a", `${KEY}%ZZ`, `${KEY}&x=1`]) {
      process.env[variable] = invalid;
      expect(readPublicDataKey()).toBeNull();
    }
    process.env[variable] = `${KEY}%2B%2F%3D`;
    expect(readPublicDataKey()).toBe(`${KEY}+/=`);
  } finally {
    if (previous === undefined) delete process.env[variable];
    else process.env[variable] = previous;
  }
});

test("announcement pagination follows raw matchCount even after dropping a malformed row", async () => {
  const seen: Request[] = [];
  const credentialModes: RequestInit["credentials"][] = [];
  const { rows, rejected } = await client(async (request, init) => {
    seen.push(request);
    credentialModes.push(init.credentials);
    return new URL(request.url).searchParams.get("page") === "1"
      ? od(1, 2, 3, [announcement("2026000612"), { ...announcement("2026000613"), RCEPT_BGNDE: "2026-02-30" }])
      : od(2, 2, 3, [announcement("2026000614")]);
  }).apartmentAnnouncements("2026-11-15");
  expect(rejected).toBe(1);
  expect(rows.map(row => row.houseManageNo)).toEqual(["2026000612", "2026000614"]);
  expect(rows[0]).toMatchObject({ name: "서울한강", region: "서울", totalHouseholds: 250, applicationStart: "2026-12-09",
    firstPriorityDate: null, winnerDate: null, moveInMonth: "202903" });
  expect(seen.map(request => [request.method, request.redirect, request.headers.get("authorization"), request.headers.get("cookie")]))
    .toEqual([["GET", "error", null, null], ["GET", "error", null, null]]);
  expect(credentialModes).toEqual(["omit", "omit"]);
  expect(seen.map(request => new URL(request.url).searchParams.get("serviceKey"))).toEqual([KEY, KEY]);
  expect(seen.every(request => request.url.includes("cond%5BRCRIT_PBLANC_DE%3A%3AGTE%5D=2026-11-15"))).toBe(true);
  expect(JSON.stringify(rows)).not.toContain(KEY);
});

test("supply reads are scoped to the requested announcement management number", async () => {
  const model = { HOUSE_MANAGE_NO: "2026000612", PBLANC_NO: "2026000612", MODEL_NO: "01", HOUSE_TY: "059.9800A",
    SUPLY_HSHLDCO: 40, SPSPLY_HSHLDCO: 60, LTTOT_TOP_AMOUNT: "43390" };
  let sent: URL | undefined;
  const rows = await client(async request => {
    sent = new URL(request.url);
    return od(1, 100, 2, [model, { ...model, HOUSE_MANAGE_NO: "2026000613" }]);
  }).apartmentSupplyTypes("2026000612");
  expect(sent?.pathname.endsWith("/getAPTLttotPblancMdl")).toBe(true);
  expect(sent?.searchParams.get("cond[HOUSE_MANAGE_NO::EQ]")).toBe("2026000612");
  expect(rows).toEqual([{ houseManageNo: "2026000612", announcementNo: "2026000612", modelNo: "01", houseType: "059.9800A",
    generalHouseholds: 40, specialHouseholds: 60, topPriceManwon: 43390 }]);
});

test("benefit count is the portal matchCount and a key echo is not emitted as a record", async () => {
  const fields: (string | null)[] = [];
  const result = await client(async request => {
    fields.push(new URL(request.url).searchParams.get("cond[서비스분야::LIKE]"));
    return od(1, 500, 3, [service, { ...service, 서비스목적요약: KEY }, { ...service, 조회수: "bad" }]);
  }).benefitServices(" 주거 ");
  expect(fields).toEqual(["주거"]);
  expect(result.matchCount).toBe(3);
  expect(result.rows.map(row => [row.id, row.views, row.eligibility])).toEqual([["A1", 42, service.지원대상]]);
  expect(JSON.stringify(result)).not.toContain(KEY);
});

test("trade pagination accepts a final single object and normalises price and cancellation", async () => {
  const seen: URL[] = [];
  const rows = await client(async request => {
    const url = new URL(request.url);
    seen.push(url);
    return url.searchParams.get("pageNo") === "1" ? trades({ item: [transaction] }, 2, 1, 1) :
      trades({ item: { ...transaction, aptNm: 2001, cdealType: "O", dealDay: 10 } }, 2, 2, 1);
  }).apartmentTrades("11680", "202610");
  expect(rows.map(row => [row.apartment, row.dong, row.priceManwon, row.date, row.cancelled]))
    .toEqual([["한강", "삼성동", 315000, "2026-10-09", false], ["2001", "삼성동", 315000, "2026-10-10", true]]);
  expect(seen.map(url => ["LAWD_CD", "DEAL_YMD", "pageNo", "numOfRows", "_type"].map(key => url.searchParams.get(key))))
    .toEqual([["11680", "202610", "1", "1000", "json"], ["11680", "202610", "2", "1000", "json"]]);
  expect(JSON.stringify(rows)).not.toContain(KEY);
});

test("trade envelope accepts an empty items string for zero records", async () => {
  expect(await client(async () => trades("", 0)).apartmentTrades("11680", "202610")).toEqual([]);
});

test("no request starts at or after the caller's deadline", async () => {
  let clock = NOW, calls = 0;
  const api = createPublicDataApi({ key: KEY, now: () => clock, deadline: NOW + 1000,
    fetch: async () => { calls++; clock += 600; return od(1, 100, 0, []); } });
  expect(await api.apartmentAnnouncements("2026-11-15")).toEqual({ rows: [], rejected: 0 });
  expect(await api.apartmentAnnouncements("2026-11-15")).toEqual({ rows: [], rejected: 0 });
  await rejectsClosed(api.apartmentAnnouncements("2026-11-15"), "unavailable");
  expect(calls).toBe(2);
});

test("invalid requests and absent credentials never reach transport", async () => {
  let calls = 0;
  const fetch = async () => { calls++; return od(1, 100, 0, []); };
  await rejectsClosed(client(fetch, null).apartmentAnnouncements("2026-11-15"), "key_missing");
  await rejectsClosed(client(fetch).apartmentAnnouncements("2026-11-31"), "request_invalid");
  await rejectsClosed(client(fetch).apartmentSupplyTypes("12/"), "request_invalid");
  await rejectsClosed(client(fetch).benefitServices(" \n "), "request_invalid");
  await rejectsClosed(client(fetch).apartmentTrades("11680", "202613"), "request_invalid");
  expect(calls).toBe(0);
});

const failures: readonly (readonly [string, () => Response, PublicDataReason])[] = [
  ["JSON gateway code 30", () => Response.json({ OpenAPI_ServiceResponse: { cmmMsgHeader: { returnReasonCode: "30", errMsg: KEY } } }, { status: 403 }), "key_rejected"],
  ["XML gateway code 30 on HTTP 200", () => new Response(`<?xml version="1.0"?><OpenAPI_ServiceResponse><cmmMsgHeader><errMsg>${KEY}</errMsg><returnReasonCode>30</returnReasonCode></cmmMsgHeader></OpenAPI_ServiceResponse>`), "key_rejected"],
  ["unknown service", () => Response.json({ returnReasonCode: 12, errMsg: KEY }, { status: 400 }), "request_invalid"],
  ["access denied", () => Response.json({ returnReasonCode: 20 }), "key_rejected"],
  ["gateway quota", () => Response.json({ returnReasonCode: 22 }), "rate_limited"],
  ["expired credential", () => Response.json({ returnReasonCode: 31 }), "key_rejected"],
  ["unregistered address", () => Response.json({ returnReasonCode: 32 }), "key_rejected"],
  ["gateway internal error", () => Response.json({ returnReasonCode: 99 }), "unavailable"],
  ["odcloud authorization", () => Response.json({ code: -401, msg: KEY }), "key_rejected"],
  ["odcloud key rejection", () => Response.json({ code: -4, msg: KEY }), "key_rejected"],
  ["HTTP auth fallback", () => new Response(KEY, { status: 403 }), "key_rejected"],
  ["HTTP rate limit", () => new Response(KEY, { status: 429 }), "rate_limited"],
  ["HTTP unavailable", () => new Response(KEY, { status: 503 }), "unavailable"],
  ["non-JSON success", () => new Response(KEY), "response_invalid"],
  ["short non-final page", () => od(1, 100, 3, [announcement("2026000612")]), "response_invalid"],
  ["beyond page cap", () => od(1, 1, 33, [announcement("2026000612")]), "response_invalid"],
];
test.each(failures)("%s maps to a closed error", async (_name, response, reason) => {
  await rejectsClosed(client(async () => response()).apartmentAnnouncements("2026-11-15"), reason);
});

test("transport rejection does not expose the request URL", async () => {
  await rejectsClosed(client(async request => { throw new Error(request.url); }).benefitServices("주거"), "unavailable");
});

test("15-second deadline aborts a pending request even when fetch ignores the signal", async () => {
  let expire: (() => void) | undefined, signal: AbortSignal | undefined;
  const nativeTimer = globalThis.setTimeout;
  const timer = spyOn(globalThis, "setTimeout");
  timer.mockImplementation(new Proxy(nativeTimer, {
    apply(target, receiver, args: unknown[]) {
      const [callback, delay] = args;
      if (delay !== 15_000 || typeof callback !== "function") return Reflect.apply(target, receiver, args);
      expire = () => callback();
      return nativeTimer(() => {}, delay);
    },
  }));
  try {
    const pending = client(request => {
      signal = request.signal;
      return new Promise<Response>(() => {});
    }).apartmentAnnouncements("2026-11-15");
    expect(expire).toBeFunction();
    expire?.();
    await rejectsClosed(pending, "unavailable");
    expect(signal?.aborted).toBe(true);
  } finally { timer.mockRestore(); }
});

test("oversized streamed bytes are refused and the stream is cancelled without a content length", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(4 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
    },
    cancel() { cancelled = true; },
  });
  await rejectsClosed(client(async () => new Response(body)).benefitServices("주거"), "response_invalid");
  expect(cancelled).toBe(true);
});

test("a trade page with a row the parser rejects or filters out fails instead of shrinking the official count", async () => {
  await rejectsClosed(
    client(async () => trades({ item: [transaction, { ...transaction, aptNm: null }] }, 2, 1, 2)).apartmentTrades("11680", "202610"),
    "response_invalid",
  );
  await rejectsClosed(
    client(async () => trades({ item: [transaction, { ...transaction, sggCd: 11650 }] }, 2, 1, 2)).apartmentTrades("11680", "202610"),
    "response_invalid",
  );
  await rejectsClosed(
    client(async () => trades({ item: [transaction, { ...transaction, dealMonth: 9 }] }, 2, 1, 2)).apartmentTrades("11680", "202610"),
    "response_invalid",
  );
});

test("an announcement page with a malformed row omits nationwide and regional counts from publicDataSubject", async () => {
  const api = client(async request => {
    const pathname = new URL(request.url).pathname;
    if (pathname.endsWith("/getAPTLttotPblancDetail")) {
      return od(1, 100, 4, [
        announcement("2026000612"),
        { ...announcement("2026000613"), RCEPT_BGNDE: "2026-02-30" },
        announcement("2026000614"),
        announcement("2026000615"),
      ]);
    }
    return od(1, 100, 0, []);
  });
  const result = await publicDataSubject("subscription", { api, now: NOW, used: new Set() });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.subject.facts.some(fact => /전국\s*\d+곳|지역별로 보면/.test(fact.text))).toBe(false);
  expect(result.subject.facts.length).toBeGreaterThanOrEqual(5);
});
