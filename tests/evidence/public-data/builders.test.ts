import { expect, test } from "bun:test";
import {
  BENEFIT_FIELDS, buildBenefitCard, buildSubscriptionCard, buildTradeCard, publicDataSubject, selectSubscriptions, TRADE_SCOPES,
} from "../../../src/content/card-news-public-data";
import type { PublicDataCardSubject, PublicDataSubjectResult, TradeDistrict } from "../../../src/content/card-news-public-data";
import { PublicDataError, createPublicDataApi } from "../../../src/integrations/public-data";
import type {
  ApartmentAnnouncement, ApartmentSupplyType, ApartmentTrade, BenefitService, PublicDataApi,
} from "../../../src/integrations/public-data";

const NOW = Date.parse("2026-11-30T15:00:00Z"); // 2026-12-01 00:00 in Seoul.
const WEEK = 7 * 86_400_000;
const NONE: ReadonlySet<string> = new Set();
const RT = "https://rt.molit.go.kr/";
const figures = (text: string): string[] => [...(text.match(/\d+(?:\.\d+)?/gu) ?? [])];
function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error("expected a value");
  return value;
}
function subjectOf(result: PublicDataSubjectResult): PublicDataCardSubject {
  if (!result.ok) throw new Error(`expected a subject, got ${result.reason}`);
  return result.subject;
}
function checkSubject(subject: PublicDataCardSubject) {
  expect(subject.facts.map(fact => fact.id)).toEqual(subject.facts.map((_, at) => `f${at}`));
  expect(subject.facts.filter(fact => !subject.news.some(news => news.url === fact.url && news.source === fact.source))).toEqual([]);
  expect(subject.facts.filter(fact => /[\r\n]/u.test(fact.text))).toEqual([]);
  expect(figures(subject.attribution.split("·").at(-1) ?? "")).toEqual(["12", "1"]);
}

const announcement = (n: number, households: number, day: string, region = "서울"): ApartmentAnnouncement => ({
  houseManageNo: `202600000${n}`, announcementNo: `202600000${n}`, name: `한강 ${n}단지`, region,
  totalHouseholds: households, applicationStart: `2026-${day}`, applicationEnd: `2026-${day}`,
  firstPriorityDate: null, winnerDate: null, moveInMonth: null, url: `https://www.applyhome.co.kr/?id=${n}`,
});
const large: ApartmentAnnouncement = { ...announcement(1, 2400, "12-09"), name: "한강, 센트럴(A1블록 9단지)", applicationEnd: "2026-12-11",
  firstPriorityDate: "2026-12-10", winnerDate: "2026-12-19", moveInMonth: "202903" };
const supply = (modelNo: string, houseType: string, generalHouseholds: number, specialHouseholds: number,
  topPriceManwon: number): ApartmentSupplyType => ({
  houseManageNo: large.houseManageNo, announcementNo: large.announcementNo, modelNo, houseType,
  generalHouseholds, specialHouseholds, topPriceManwon,
});

test("subscriptions open from tomorrow, count a used apartment without selecting it, and take the three largest", () => {
  const rows = [announcement(2, 250, "12-02"), announcement(3, 800, "12-08"), announcement(4, 9999, "12-01"),
    announcement(5, 9999, "12-09"), announcement(6, 500, "12-05"), announcement(7, 300, "12-03"), announcement(8, 100, "12-04", "부산")];
  const selection = present(selectSubscriptions(rows, NOW, new Set([rows[4].url])));
  expect([selection.from, selection.to]).toEqual(["2026-12-02", "2026-12-08"]);
  expect(selection.opening.map(row => row.url)).toEqual([rows[0], rows[1], rows[4], rows[5], rows[6]].map(row => row.url));
  expect(selection.selected.map(row => row.url)).toEqual([rows[1], rows[5], rows[0]].map(row => row.url));
});

test("a thin week widens to fourteen days and the card states every official figure of the selected apartments", () => {
  const rows = [announcement(2, 250, "12-02"), large, announcement(3, 800, "12-10"), announcement(4, 100, "12-15", "부산"),
    announcement(5, 9999, "12-01"), announcement(6, 9999, "12-16")];
  const types = [supply("03", "074.0012C", 100, 0, 57123), supply("01", "059.9800A", 51, 151, 43390),
    supply("02", "084.9000B", 101, 20, 66001),
    { ...supply("04", "093.0345D", 900, 0, 99999), announcementNo: rows[0].announcementNo }];
  const result = present(buildSubscriptionCard(present(selectSubscriptions(rows, NOW, NONE)), types, NOW));
  expect(result.key).toBe("public-data:subscription:2026000001+2026000002+2026000003");
  expect(result.news.map(news => [news.title, news.url])).toEqual([[large.name, large.url], [rows[2].name, rows[2].url],
    [rows[0].name, rows[0].url]]);
  expect(result.facts.map(fact => figures(fact.text))).toEqual([
    ["12", "2", "12", "15", "4"], ["3", "1"],
    ["1", "9", "2400"], ["12", "9", "12", "11"], ["1", "12", "10"], ["12", "19"], ["59.98", "4", "3390"], ["84.9", "6", "6001"], ["2029", "3"],
    ["3", "800"], ["3", "12", "10"],
    ["2", "250"], ["2", "12", "2"],
  ]);
  expect(result.facts[6].text).toContain("4억 3390만원");
  expect(buildSubscriptionCard(present(selectSubscriptions([...rows].reverse(), NOW, NONE)), [...types].reverse(), NOW)).toEqual(result);
  checkSubject(result);
});

test("no unused apartment within fourteen days, or too little to say about one, is no subject", () => {
  const only = announcement(1, 15, "12-10");
  expect(selectSubscriptions([announcement(1, 15, "12-16")], NOW, NONE)).toBeNull();
  expect(selectSubscriptions([only], NOW, new Set([only.url]))).toBeNull();
  const thin = present(selectSubscriptions([only], NOW, NONE));
  expect(thin.selected.map(row => row.url)).toEqual([only.url]);
  expect(buildSubscriptionCard(thin, [], NOW)).toBeNull();
});

const benefit = (n: number, views: number, agencyType = "공공기관", audience = "가구"): BenefitService => ({
  id: `ID${n}`, name: `주거 지원 ${n}`, purpose: "주거비 지원", field: "주거·자립", audience,
  eligibility: "○ 만 19세 이상\r\n- 29세 이하", support: "○ 연 1,200,000원 지원\r\n- 다음 회차 700만원",
  deadline: "12월 9일까지", applicationMethod: "온라인신청||방문신청", agency: "주거 지원 기관", agencyType, views,
  url: `https://www.gov.kr/portal/rcvfvrSvc/dtlEx/${n}`,
});

test("benefits take nationwide personal services by views, skip a used one and keep the official text whole", () => {
  const rows = [benefit(1, 80), benefit(2, 120, "중앙행정기관", "개인"), benefit(3, 350, "지방자치단체"),
    benefit(4, 500, "공공기관", "법인/시설/단체"), benefit(5, 100, "공공기관", "개인||가구"), benefit(6, 20), benefit(7, 900)];
  const result = present(buildBenefitCard("주거", { rows, matchCount: 1089 }, NOW, new Set([rows[6].url])));
  expect(result.key).toBe("public-data:benefit:주거:ID1+ID2+ID5");
  expect(result.news.map(news => news.url)).toEqual([rows[1].url, rows[4].url, rows[0].url]);
  expect(result.facts).toHaveLength(20);
  expect(figures(result.facts[0].text)).toEqual(["24", "1089"]);
  expect(result.facts.slice(2, 8).map(fact => fact.url)).toEqual(Array(6).fill(rows[1].url));
  expect(result.facts[3].text.endsWith("○ 만 19세 이상 - 29세 이하")).toBe(true);
  expect(result.facts[4].text.endsWith("○ 연 1,200,000원 지원 - 다음 회차 700만원")).toBe(true);
  expect(result.facts[5].text.endsWith(rows[1].deadline)).toBe(true);
  expect(result.facts[6].text.endsWith("온라인신청, 방문신청")).toBe(true);
  expect(figures(result.facts[7].text)).toEqual(["2", "24", "120"]);
  checkSubject(result);
});

test("official text is never cut inside a line: a long first line stays whole and dropped lines are announced", () => {
  const condition = `${"소득 요건을 충족한 가구 ".repeat(60)}단, 주택 소유자는 제외`;
  const long = { ...benefit(8, 50), purpose: "지원한다. ".repeat(80).trim(),
    eligibility: `○ 만 19세 이상\r\n- ${"추가 조건 ".repeat(120)}\r\n- 29세 이하`, support: `${condition}\r\n- 월 20만원` };
  const result = present(buildBenefitCard("주거", { rows: [long, benefit(9, 40)], matchCount: 2 }, NOW, NONE));
  expect(result.facts[2].text.endsWith(`: ${long.purpose}`)).toBe(true);
  expect(result.facts[3].text.endsWith(": ○ 만 19세 이상 (이하 생략)")).toBe(true);
  expect(result.facts[4].text.endsWith(`: ${condition} (이하 생략)`)).toBe(true);
});

test("fewer than two eligible services is no subject", () => {
  expect(buildBenefitCard("주거", { rows: [benefit(1, 80, "지방자치단체"), benefit(2, 70, "시군구")], matchCount: 2 }, NOW, NONE)).toBeNull();
  expect(buildBenefitCard("주거", { rows: [benefit(1, 80), benefit(2, 70, "공공기관", "소상공인")], matchCount: 2 }, NOW, NONE)).toBeNull();
});

const transaction = (area: number, priceManwon: number, districtCode = "11680", date = "2026-10-09"): ApartmentTrade => ({
  apartment: "한강, 센트럴", dong: "삼성동", districtCode, exclusiveArea: area, priceManwon, floor: 12, date, cancelled: false,
});
const ranges = (count: number, area: number, price: number, code: string, date = "2026-10-09") =>
  Array.from({ length: count }, (_, i) => transaction(area, price + i, code, date));
const scope = (id: string) => present(TRADE_SCOPES.find(candidate => candidate.id === id));

test("trade counts uncancelled contracts of the month and states prices, medians, bands and the busiest districts", () => {
  const southeast = scope("southeast");
  expect(southeast.districts).toEqual(["11650", "11680", "11710", "11740"]);
  const districts: TradeDistrict[] = [
    { name: "강남구", rows: [{ ...transaction(88.1201, 315000), apartment: "한강", floor: 18 },
      ...ranges(6, 84.98, 10000, "11680"), ...ranges(4, 59.5, 8000, "11680"),
      { ...transaction(84, 900000), cancelled: true }, transaction(84, 800000, "11680", "2026-09-30")] },
    { name: "서초구", rows: [transaction(99, 280000, "11650"), ...ranges(8, 102, 40000, "11650")] },
    { name: "송파구", rows: [transaction(90, 260000, "11710"), ...ranges(4, 65, 30000, "11710"), transaction(58, 8009, "11710")] },
    { name: "강동구", rows: ranges(4, 75, 25000, "11740") },
  ];
  const result = present(buildTradeCard(southeast, "202610", districts, NOW));
  const reported = ["12", "1", "2026", "10"];
  expect(result.key).toBe("public-data:trade:202610:southeast");
  expect(result.news.map(news => news.url)).toEqual([RT]);
  expect(result.facts.map(fact => figures(fact.text))).toEqual([
    [...reported, "30"], [],
    [...reported, "88.1201", "18", "10", "9", "31", "5000"], [...reported, "99", "12", "10", "9", "28"],
    [...reported, "90", "12", "10", "9", "26"],
    [...reported, "84", "83", "85", "6", "1", "2", "5000"], [...reported, "59", "58", "60", "5", "8002"],
    [...reported, "6", "27", "6", "9", "0", "9", "15", "0", "15", "3"], [...reported, "11", "9", "6"],
  ]);
  expect(result.facts[2].text).toContain("31억 5000만원");
  expect(result.facts[5].text).toContain("1억 2만 5000원");
  expect(buildTradeCard(southeast, "202610", [...districts].reverse(), NOW)).toEqual(result);
  checkSubject(result);
});

test("trade leaves out a median of fewer than five contracts and a ranking of fewer than three districts", () => {
  const result = present(buildTradeCard(scope("seoul"), "202610", [{ name: "강남구", rows: [
    ...ranges(4, 83, 10000, "11680"), ...ranges(4, 60, 20000, "11680"), ...ranges(22, 70, 30000, "11680"),
  ] }], NOW));
  expect(result.facts).toHaveLength(5);
});

test("fewer than thirty reported contracts is no subject", () => {
  expect(buildTradeCard(scope("seoul"), "202610", [{ name: "강남구", rows: ranges(29, 84, 50000, "11680") }], NOW)).toBeNull();
});

const refuse = (name: string) => async (): Promise<never> => { throw new Error(`unexpected ${name} read`); };
const portal = (parts: Partial<PublicDataApi>): PublicDataApi => ({
  apartmentAnnouncements: refuse("announcement"), apartmentSupplyTypes: refuse("supply type"),
  benefitServices: refuse("benefit"), apartmentTrades: refuse("trade"), ...parts,
});

test("the subscription subject reads 45 days of announcements and the supply types of the selected apartments only", async () => {
  const rows = [announcement(2, 250, "12-02"), large, announcement(3, 800, "12-03"), announcement(4, 100, "12-04")];
  const since: string[] = [], typeReads: string[] = [];
  const result = subjectOf(await publicDataSubject("subscription", { now: NOW, used: NONE, api: portal({
    apartmentAnnouncements: async day => { since.push(day); return { rows, rejected: 0 }; },
    apartmentSupplyTypes: async id => { typeReads.push(id); return []; },
  }) }));
  expect(since).toEqual(["2026-10-17"]);
  expect(typeReads).toEqual(["2026000003", "2026000002", "2026000004"]);
  expect(result.key).toBe("public-data:subscription:2026000002+2026000003+2026000004");
});

test("a benefit field whose services are used up gives way to the next, and each week starts one field later", async () => {
  const all: readonly string[] = BENEFIT_FIELDS, fields: string[] = [];
  const api = portal({ benefitServices: async field => {
    fields.push(field);
    return { matchCount: 3, rows: [1, 2, 3].map(n => ({ ...benefit(n, 100 - n), field, url: `https://www.gov.kr/${all.indexOf(field)}/${n}` })) };
  } });
  const first = subjectOf(await publicDataSubject("benefit", { api, now: NOW, used: NONE }));
  const used = new Set(first.news.map(news => news.url));
  const second = subjectOf(await publicDataSubject("benefit", { api, now: NOW, used }));
  const nextWeek = subjectOf(await publicDataSubject("benefit", { api, now: NOW + WEEK, used: NONE }));
  const next = all[(all.indexOf(fields[0]) + 1) % all.length];
  expect(fields).toEqual([fields[0], fields[0], next, next]);
  expect([first.key, second.key, nextWeek.key]).toEqual([fields[0], next, next].map(field => `public-data:benefit:${field}:ID1+ID2+ID3`));
});

test("benefits stop after three fields without a subject", async () => {
  const fields: string[] = [];
  const result = await publicDataSubject("benefit", { now: NOW, used: NONE, api: portal({
    benefitServices: async field => { fields.push(field); return { rows: [], matchCount: 0 }; },
  }) });
  expect(result).toEqual({ ok: false, reason: "no_subject" });
  expect(new Set(fields).size).toBe(3);
});

test("the trade subject reads last month for one scope, skips a used scope and moves on each week", async () => {
  const calls: string[][] = [];
  const api = portal({ apartmentTrades: async (code, month) => {
    calls.push([code, month]);
    return ranges(8, 84, 50000, code, `${month.slice(0, 4)}-${month.slice(4)}-09`);
  } });
  const first = subjectOf(await publicDataSubject("trade", { api, now: NOW, used: NONE }));
  const at = TRADE_SCOPES.findIndex(candidate => first.key === `public-data:trade:202611:${candidate.id}`);
  const after = TRADE_SCOPES[(at + 1) % TRADE_SCOPES.length];
  expect(calls).toEqual(present(TRADE_SCOPES[at]).districts.map(code => [code, "202611"]));
  const second = subjectOf(await publicDataSubject("trade", { api, now: NOW, used: new Set([first.key]) }));
  const nextWeek = subjectOf(await publicDataSubject("trade", { api, now: NOW + WEEK, used: NONE }));
  expect([second.key, nextWeek.key]).toEqual(Array(2).fill(`public-data:trade:202611:${after.id}`));
  calls.length = 0;
  subjectOf(await publicDataSubject("trade", { api, now: Date.parse("2027-01-04T15:00:00Z"), used: NONE }));
  expect(new Set(calls.map(([, month]) => month))).toEqual(new Set(["202612"]));
});

test("a portal failure is an answer with its closed reason; any other error is not swallowed", async () => {
  const failing = (reason: "rate_limited" | "key_missing") => async (): Promise<never> => { throw new PublicDataError(reason); };
  expect(await publicDataSubject("subscription", { now: NOW, used: NONE, api: portal({ apartmentAnnouncements: failing("rate_limited") }) }))
    .toEqual({ ok: false, reason: "rate_limited" });
  expect(await publicDataSubject("benefit", { now: NOW, used: NONE, api: portal({ benefitServices: failing("key_missing") }) }))
    .toEqual({ ok: false, reason: "key_missing" });
  expect(await publicDataSubject("subscription", { now: NOW, used: NONE, api: portal({ apartmentAnnouncements: async () => ({ rows: [], rejected: 0 }) }) }))
    .toEqual({ ok: false, reason: "no_subject" });
  await expect(publicDataSubject("trade", { now: NOW, used: NONE, api: portal({}) })).rejects.toThrow("unexpected trade read");
});

test("publicDataSubject('trade') returns response_invalid when any trade row is rejected", async () => {
  const api = createPublicDataApi({
    key: "SYNTHETIC_DATA_KEY_DO_NOT_EXPOSE",
    now: () => NOW,
    fetch: async () => Response.json({
      response: {
        header: { resultCode: "000", resultMsg: "OK" },
        body: {
          pageNo: 1,
          numOfRows: 2,
          totalCount: 2,
          items: {
            item: [
              { aptNm: "한강", umdNm: "삼성동", sggCd: 11680, excluUseAr: 84.98, floor: 10, dealYear: 2026, dealMonth: 11, dealDay: 9, dealAmount: "315,000", cdealType: " " },
              { aptNm: null, umdNm: "삼성동", sggCd: 11680, excluUseAr: 84.98, floor: 10, dealYear: 2026, dealMonth: 11, dealDay: 9, dealAmount: "315,000", cdealType: " " },
            ],
          },
        },
      },
    }),
  });
  expect(await publicDataSubject("trade", { now: NOW, used: NONE, api })).toEqual({ ok: false, reason: "response_invalid" });
});

test("buildSubscriptionCard drops count sentences when selection completeness is false", () => {
  const rows = [announcement(2, 250, "12-02"), announcement(3, 800, "12-03"), announcement(4, 100, "12-04")];
  const selection = present(selectSubscriptions(rows, NOW, NONE, false));
  const result = present(buildSubscriptionCard(selection, [], NOW));
  expect(result.facts.some(fact => /전국\s*\d+곳|지역별로 보면/.test(fact.text))).toBe(false);
  expect(result.facts.some(fact => fact.text.includes("총 공급 규모는"))).toBe(true);
  const thin = present(selectSubscriptions(rows.slice(0, 2), NOW, NONE, false));
  expect(buildSubscriptionCard(thin, [], NOW)).toBeNull();
});
