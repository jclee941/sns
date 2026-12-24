import { PublicDataError } from "../integrations/public-data";
import type {
  ApartmentAnnouncement, ApartmentSupplyType, ApartmentTrade, BenefitService, PublicDataApi, PublicDataReason,
} from "../integrations/public-data";
import type { TrendFact, TrendNews } from "./card-news-trends";

export const PUBLIC_DATA_KINDS = ["subscription", "benefit", "trade"] as const;
export type PublicDataKind = (typeof PUBLIC_DATA_KINDS)[number];
export interface PublicDataCardSubject {
  readonly kind: PublicDataKind;
  /** Reuse key. It and the `news` urls are what a later call receives in `used`. */
  readonly key: string;
  readonly title: string;
  readonly facts: readonly TrendFact[];
  readonly news: readonly TrendNews[];
  readonly attribution: string;
}
export type PublicDataSubjectResult =
  | { readonly ok: true; readonly subject: PublicDataCardSubject }
  | { readonly ok: false; readonly reason: PublicDataReason | "no_subject" };
export interface TradeDistrict { readonly name: string; readonly rows: readonly ApartmentTrade[] }
export interface TradeScope { readonly id: string; readonly label: string; readonly districts: readonly string[] }
type Opening = ApartmentAnnouncement & { readonly applicationStart: string; readonly applicationEnd: string };
export interface SubscriptionSelection {
  readonly from: string;
  readonly to: string;
  /** Every apartment opening in the window, used before or not: the count the card states. */
  readonly opening: readonly Opening[];
  readonly selected: readonly Opening[];
  readonly complete?: boolean;
}

export const SEOUL_DISTRICTS: Readonly<Record<string, string>> = Object.freeze({
  "11110": "종로구", "11140": "중구", "11170": "용산구", "11200": "성동구", "11215": "광진구",
  "11230": "동대문구", "11260": "중랑구", "11290": "성북구", "11305": "강북구", "11320": "도봉구",
  "11350": "노원구", "11380": "은평구", "11410": "서대문구", "11440": "마포구", "11470": "양천구",
  "11500": "강서구", "11530": "구로구", "11545": "금천구", "11560": "영등포구", "11590": "동작구",
  "11620": "관악구", "11650": "서초구", "11680": "강남구", "11710": "송파구", "11740": "강동구",
});
const zone = (id: string, label: string, names: string): TradeScope => ({ id, label,
  districts: Object.entries(SEOUL_DISTRICTS).filter(([, name]) => names.split(" ").includes(name)).map(([code]) => code) });
/** Seoul and its living zones (서울도시기본계획; the small 도심권 is joined to 서북권 so every scope has enough trades).
 * A weekly card takes the next scope, so one month's figures are not repeated on four Saturdays. */
export const TRADE_SCOPES: readonly TradeScope[] = [
  { id: "seoul", label: "서울", districts: Object.keys(SEOUL_DISTRICTS) },
  zone("southeast", "서울 동남권", "서초구 강남구 송파구 강동구"),
  zone("northeast", "서울 동북권", "성동구 광진구 동대문구 중랑구 성북구 강북구 도봉구 노원구"),
  zone("southwest", "서울 서남권", "양천구 강서구 구로구 금천구 영등포구 동작구 관악구"),
  zone("northwest", "서울 도심·서북권", "종로구 중구 용산구 은평구 서대문구 마포구"),
];
/** Fields an office worker in their twenties or thirties can use, one per week in turn. */
export const BENEFIT_FIELDS = ["고용·창업", "주거·자립", "생활안정", "보건·의료", "임신·출산", "보육·교육", "문화·환경"] as const;

const APPLYHOME = "한국부동산원 청약홈", GOV24 = "정부24", MOLIT = "국토교통부 실거래가 공개시스템";
const MOLIT_URL = "https://rt.molit.go.kr/";
const DAY = 86_400_000, KST = 9 * 3_600_000;
const kstDay = (instant: number) => new Date(instant + KST).toISOString().slice(0, 10);
const dayLabel = (date: string) => `${Number(date.slice(5, 7))}월 ${Number(date.slice(8, 10))}일`;
const monthLabel = (month: string) => `${month.slice(0, 4)}년 ${Number(month.slice(4, 6))}월`;
const plain = (value: string) => value.replace(/\s+/gu, " ").trim();
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const article = (title: string, url: string, source: string): TrendNews => ({ title, url, source, snippet: "" });
const won = (manwon: number) => BigInt(manwon) * 10_000n;
function money(amount: bigint): string {
  const eok = amount / 100_000_000n, man = amount % 100_000_000n / 10_000n, rest = amount % 10_000n;
  return [eok ? `${eok}억` : "", man ? `${man}만${rest ? "" : "원"}` : "", rest ? `${rest}원` : ""]
    .filter(Boolean).join(" ") + (eok && !man && !rest ? "원" : "");
}
function subject(kind: PublicDataKind, key: string, title: string, source: string, now: number,
  news: readonly TrendNews[], lines: readonly { readonly text: string; readonly url: string }[]): PublicDataCardSubject | null {
  // The generator asks five facts of any card; a thinner record set is not a subject.
  if (lines.length < 5) return null;
  return { kind, key: `public-data:${kind}:${key}`, title, news, attribution: `자료: ${source} · ${dayLabel(kstDay(now))} 조회`,
    facts: lines.map(({ text, url }, at) => ({ id: `f${at}`, text, source, url })) };
}

/** The window starts tomorrow (KST): a card made in the morning is read after that day's application counter has closed.
 * Seven days ahead, or fourteen when fewer than two unused apartments open in seven. */
export function selectSubscriptions(announcements: readonly ApartmentAnnouncement[], now: number,
  used: ReadonlySet<string>, complete = true): SubscriptionSelection | null {
  const from = kstDay(now + DAY);
  for (const [days, least] of [[7, 2], [14, 1]] as const) {
    const to = kstDay(now + days * DAY);
    const opening = announcements.flatMap(row => row.applicationStart && row.applicationEnd &&
      row.applicationStart >= from && row.applicationStart <= to
      ? [{ ...row, applicationStart: row.applicationStart, applicationEnd: row.applicationEnd }] : []);
    const selected = opening.filter(row => !used.has(row.url)).sort((a, b) =>
      b.totalHouseholds - a.totalHouseholds || order(a.houseManageNo, b.houseManageNo)).slice(0, 3);
    if (selected.length >= least) return { from, to, opening, selected, ...(complete ? {} : { complete: false }) };
  }
  return null;
}
/** "084.9772A" is the exclusive area in square metres followed by the builder's type letter. */
function supplyLabel(houseType: string): string {
  const match = /^(\d+(?:\.\d+)?)(.*)$/u.exec(houseType);
  if (!match) return houseType;
  const letter = match[2]!.trim();
  return `전용 ${Number(match[1])}㎡${letter ? ` ${letter}타입` : ""}`;
}
export function buildSubscriptionCard(selection: SubscriptionSelection, types: readonly ApartmentSupplyType[],
  now: number): PublicDataCardSubject | null {
  const { from, to, opening, selected } = selection, first = selected[0];
  if (!first) return null;
  const regions = new Map<string, number>();
  for (const row of opening) regions.set(row.region, (regions.get(row.region) ?? 0) + 1);
  const byRegion = [...regions].sort(([a, x], [b, y]) => y - x || order(a, b)).map(([region, count]) => `${region} ${count}곳`);
  const lines = selection.complete === false ? [] : [
    `${dayLabel(from)}부터 ${dayLabel(to)}까지 청약 접수를 시작하는 아파트는 전국 ${opening.length}곳입니다.`,
    `접수를 시작하는 아파트를 지역별로 보면 ${byRegion.slice(0, 6).join(" · ")}${byRegion.length > 6 ? " 등" : ""}입니다.`,
  ].map(text => ({ text, url: first.url }));
  // An official name may carry a long block description in brackets; later facts drop it when the bare name is still unique.
  const bare = (row: Opening) => plain(row.name).replace(/\s*[(（].*$/u, "");
  for (const row of selected) {
    const full = plain(row.name), short = bare(row);
    const name = short && selected.filter(other => bare(other) === short).length === 1 ? short : full;
    const supplied = types.filter(type => type.houseManageNo === row.houseManageNo && type.announcementNo === row.announcementNo)
      .sort((a, b) => b.generalHouseholds + b.specialHouseholds - a.generalHouseholds - a.specialHouseholds ||
        order(a.modelNo, b.modelNo)).slice(0, 2);
    const period = row.applicationStart === row.applicationEnd ? dayLabel(row.applicationStart)
      : `${dayLabel(row.applicationStart)}부터 ${dayLabel(row.applicationEnd)}까지`;
    lines.push(...[
      `${plain(row.region)} ${full}의 총 공급 규모는 ${row.totalHouseholds}가구입니다.`,
      `${name}의 청약 접수 기간은 ${period}입니다.`,
      ...(row.firstPriorityDate ? [`${name}의 해당지역 1순위 접수일은 ${dayLabel(row.firstPriorityDate)}입니다.`] : []),
      ...(row.winnerDate ? [`${name}의 당첨자 발표일은 ${dayLabel(row.winnerDate)}입니다.`] : []),
      ...supplied.flatMap(type => type.topPriceManwon === null ? [] :
        [`${name} ${supplyLabel(type.houseType)}의 분양 최고가는 ${money(won(type.topPriceManwon))}입니다.`]),
      ...(row.moveInMonth ? [`${name}의 입주 예정 시기는 ${monthLabel(row.moveInMonth)}입니다.`] : []),
    ].map(text => ({ text, url: row.url })));
  }
  return subject("subscription", selected.map(row => row.houseManageNo).sort(order).join("+"),
    `${dayLabel(from)}~${dayLabel(to)} 아파트 청약 일정`, APPLYHOME, now,
    selected.map(row => article(plain(row.name), row.url, APPLYHOME)), lines);
}

const personal = (audience: string) => audience.split(/[|,/\s]+/u).some(group => group === "개인" || group === "가구");
/** Official conditions are quoted by whole lines: a cut inside a line would change who qualifies or by when. The first
 *  line is quoted whole however long it is; later lines follow while the quote stays within `limit`. */
function official(text: string, limit: number): string {
  const lines = text.split(/[\r\n]+/u).map(plain).filter(Boolean);
  let kept = lines[0] ?? "", quoted = Math.min(lines.length, 1);
  for (const line of lines.slice(1)) {
    if (kept.length + 1 + line.length > limit) break;
    kept = `${kept} ${line}`;
    quoted++;
  }
  return quoted < lines.length ? `${kept} (이하 생략)` : kept;
}
export function buildBenefitCard(field: string, result: { readonly rows: readonly BenefitService[]; readonly matchCount: number },
  now: number, used: ReadonlySet<string>): PublicDataCardSubject | null {
  const selected = result.rows.filter(row => row.field.includes(field) && !used.has(row.url) &&
    (row.agencyType === "중앙행정기관" || row.agencyType === "공공기관") && personal(row.audience))
    .sort((a, b) => b.views - a.views || order(a.id, b.id)).slice(0, 3);
  const first = selected[0];
  if (!first || selected.length < 2) return null;
  const lines = [
    `정부24에 등록된 ${field} 분야 서비스는 ${result.matchCount}개입니다.`,
    `이 가운데 중앙부처나 공공기관이 개인 또는 가구에 제공하는 서비스에서 고른 ${selected.length}가지는 ` +
      `${selected.map(row => plain(row.name)).join(" · ")}입니다.`,
  ].map(text => ({ text, url: first.url }));
  for (const row of selected) {
    const name = plain(row.name);
    lines.push(...[
      `${name}(${plain(row.agency)}): ${official(row.purpose, 300)}`,
      `${name} 지원 대상: ${official(row.eligibility, 500)}`,
      `${name} 지원 내용: ${official(row.support, 500)}`,
      `${name} 신청 기한: ${official(row.deadline, 300)}`,
      `${name} 신청 방법: ${row.applicationMethod.split("||").map(plain).filter(Boolean).join(", ")}`,
      `${name}의 정부24 조회수는 ${row.views}회입니다.`,
    ].map(text => ({ text, url: row.url })));
  }
  return subject("benefit", `${field}:${selected.map(row => row.id).sort(order).join("+")}`,
    `${field} 분야 정부 지원 제도 ${selected.length}가지`, GOV24, now,
    selected.map(row => article(plain(row.name), row.url, GOV24)), lines);
}

function median(prices: readonly bigint[]): bigint | null {
  if (prices.length < 5) return null;
  const sorted = [...prices].sort((a, b) => a < b ? -1 : a > b ? 1 : 0), upper = Math.floor(sorted.length / 2);
  const high = sorted[upper]!, low = sorted[upper - 1]!;
  return sorted.length % 2 ? high : (high + low) / 2n;
}
const BANDS = [[60_000, "6억원 이하"], [90_000, "6억원 초과 9억원 이하"], [150_000, "9억원 초과 15억원 이하"],
  [Number.POSITIVE_INFINITY, "15억원 초과"]] as const;
/** `month` is the contract month (YYYYMM). Sales are reported up to 30 days after the contract, so every figure says by when. */
export function buildTradeCard(scope: TradeScope, month: string, districts: readonly TradeDistrict[],
  now: number): PublicDataCardSubject | null {
  const rows = districts.flatMap(({ name, rows }) => rows
    .filter(row => !row.cancelled && row.date.slice(0, 7).replace("-", "") === month).map(row => ({ ...row, district: name })))
    .sort((a, b) => b.priceManwon - a.priceManwon || order(a.date, b.date) || order(a.districtCode, b.districtCode) ||
      order(a.dong, b.dong) || order(a.apartment, b.apartment) || a.exclusiveArea - b.exclusiveArea || a.floor - b.floor);
  if (rows.length < 30) return null;
  const label = monthLabel(month), reported = `${dayLabel(kstDay(now))}까지 신고된 ${label} 계약분`;
  const copy = [`${scope.label}의 아파트 매매 가운데 ${reported}은 해제된 계약을 빼고 ${rows.length}건입니다.`];
  if (scope.districts.length < Object.keys(SEOUL_DISTRICTS).length) {
    copy.push(`이 집계에서 ${scope.label}은 ${scope.districts.map(code => SEOUL_DISTRICTS[code]).join(" · ")}입니다.`);
  }
  rows.slice(0, 3).forEach((row, at) => copy.push(`${reported} 가운데 ${["가장", "두 번째로", "세 번째로"][at]} 비싼 거래는 ` +
    `${row.district} ${plain(row.dong)} ${plain(row.apartment)} 전용 ${row.exclusiveArea}㎡ ${row.floor}층으로 ` +
    `${dayLabel(row.date)}에 ${money(won(row.priceManwon))}에 계약됐습니다.`));
  for (const [area, min, max] of [[84, 83, 85], [59, 58, 60]] as const) {
    const prices = rows.filter(row => row.exclusiveArea >= min && row.exclusiveArea <= max).map(row => won(row.priceManwon));
    const middle = median(prices);
    if (middle !== null) copy.push(`${reported} 가운데 전용 ${area}㎡ 안팎(${min}㎡ 이상 ${max}㎡ 이하) ${prices.length}건의 ` +
      `중위가격은 ${money(middle)}입니다.`);
  }
  const bands = BANDS.map(([limit, name], at) => {
    const floor = at === 0 ? 0 : BANDS[at - 1]![0];
    return `${name} ${rows.filter(row => row.priceManwon > floor && row.priceManwon <= limit).length}건`;
  });
  copy.push(`${reported}을 가격대로 나누면 ${bands.join(" · ")}입니다.`);
  const counts = new Map<string, number>();
  for (const { district } of rows) counts.set(district, (counts.get(district) ?? 0) + 1);
  if (counts.size >= 3) {
    const busiest = [...counts].sort(([a, x], [b, y]) => y - x || order(a, b)).slice(0, 3);
    copy.push(`${reported}이 많은 곳은 ${busiest.map(([district, count]) => `${district} ${count}건`).join(" · ")}입니다.`);
  }
  const title = `${label} ${scope.label} 아파트 매매 실거래가`;
  return subject("trade", `${month}:${scope.id}`, title, MOLIT, now, [article(title, MOLIT_URL, MOLIT)],
    copy.map(text => ({ text, url: MOLIT_URL })));
}

const week = (now: number) => Math.floor((now + KST) / (7 * DAY));
const rotated = <T>(items: readonly T[], start: number): T[] => items.map((_, at) => items[(start + at) % items.length]!);
interface SubjectInput { readonly api: PublicDataApi; readonly now: number; readonly used: ReadonlySet<string> }
async function subscription({ api, now, used }: SubjectInput): Promise<PublicDataCardSubject | null> {
  const { rows, rejected } = await api.apartmentAnnouncements(kstDay(now - 45 * DAY));
  const selection = selectSubscriptions(rows, now, used, rejected === 0);
  if (!selection) return null;
  const types: ApartmentSupplyType[] = [];
  for (const row of selection.selected) types.push(...await api.apartmentSupplyTypes(row.houseManageNo));
  return buildSubscriptionCard(selection, types, now);
}
async function benefit({ api, now, used }: SubjectInput): Promise<PublicDataCardSubject | null> {
  // A field whose services recent cards used up gives way to the next one; three reads at most.
  for (const field of rotated(BENEFIT_FIELDS, week(now)).slice(0, 3)) {
    const card = buildBenefitCard(field, await api.benefitServices(field), now, used);
    if (card) return card;
  }
  return null;
}
async function trade({ api, now, used }: SubjectInput): Promise<PublicDataCardSubject | null> {
  const previous = new Date(now + KST);
  previous.setUTCDate(1);
  previous.setUTCMonth(previous.getUTCMonth() - 1);
  const month = previous.toISOString().slice(0, 7).replace("-", "");
  const scopes = rotated(TRADE_SCOPES, week(now)).filter(scope => !used.has(`public-data:trade:${month}:${scope.id}`));
  for (const scope of scopes.slice(0, 2)) {
    const districts: TradeDistrict[] = [];
    for (const code of scope.districts) districts.push({ name: SEOUL_DISTRICTS[code]!, rows: await api.apartmentTrades(code, month) });
    const card = buildTradeCard(scope, month, districts, now);
    if (card) return card;
  }
  return null;
}
/** Reads the portal and returns one subject. `used` holds the keys and record urls of recent data cards, which are skipped.
 * A portal failure is an answer, not an exception: the caller falls back to a news card. */
export async function publicDataSubject(kind: PublicDataKind, input: SubjectInput): Promise<PublicDataSubjectResult> {
  try {
    const found = await (kind === "subscription" ? subscription(input) : kind === "benefit" ? benefit(input) : trade(input));
    return found ? { ok: true, subject: found } : { ok: false, reason: "no_subject" };
  } catch (error) {
    if (error instanceof PublicDataError) return { ok: false, reason: error.reason };
    throw error;
  }
}
