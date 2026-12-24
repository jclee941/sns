import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readHeadlineTrialReport } from "./deal-headline-report";
import { kstDay } from "../config/kst";
import { COMMUNITY_DEAL_SOURCES } from "../content/deal-source";
import { dealPriorityArm, type DealPriorityArm } from "../content/deal-priority";
import { dealFormatArm, type DealFormatArm } from "../content/deal-format-trial";
import { dealClickTotals, readDealEngagement } from "../growth/deal-performance";
import { readDealPriorityObservations } from "../growth/deal-priority-observations";
import { readDealFormatObservations } from "../growth/deal-format-observations";
import { readDealRevenue } from "../growth/deal-revenue";
import type { DealRevenueDay, DealRevenueState } from "../growth/deal-revenue";
import type { GrowthSnapshot } from "../growth/growth";
import type { PerformanceConfig } from "./performance-report";

/** An unreadable revenue file is reported as not collected. */
async function readRevenue(account: PerformanceConfig["account"]): Promise<DealRevenueState | undefined> {
  try { return await readDealRevenue(account.dataDir, account.accountId); }
  catch { return undefined; } // no-excuse-ok: catch (an unreadable revenue file is reported as not collected)
}
/** The recent 7-day deal view summary plus the newest mature (>= 24 h) deal post's views; missing checkpoints add nothing. */
async function readDealViews(account: PerformanceConfig["account"], week: readonly string[], capturedAt?: number): Promise<string[]> {
  try {
    const { days: all, matched, linkFirst } = await readDealEngagement(account.dataDir, account.accountId, capturedAt);
    const lines: string[] = [];
    const recent = all.filter(row => week.includes(row.day));
    if (recent.length > 0) {
      const posts = recent.reduce((sum, row) => sum + row.posts, 0);
      const recentViews = recent.reduce((sum, row) => sum + row.views, 0);
      const avgViews = posts > 0 ? Math.round(recentViews / posts) : 0;
      lines.push(`특가 글 최근 7일(${posts.toLocaleString("ko-KR")}편): 조회 ${recentViews.toLocaleString("ko-KR")}회 (편당 평균 ${avgViews.toLocaleString("ko-KR")}회)`);
    }
    if (matched) {
      lines.push(`특가 고정댓글 CTR ${(matched.clicks * 100 / matched.views).toFixed(2)}% · 최근 7일 확인된 ${matched.posts}편` +
        ` (클릭 ${matched.clicks.toLocaleString("ko-KR")}회 / 조회 ${matched.views.toLocaleString("ko-KR")}회)`);
    }
    if (linkFirst && linkFirst.posts !== matched?.posts) lines.push(`그중 링크 두 번째 줄 ${clickSummary(linkFirst)}`);
    const latest = all.at(-1);
    if (latest !== undefined) {
      lines.push(`특가 글 조회 ${latest.day.slice(5)}: ${latest.views.toLocaleString("ko-KR")}회`);
    }
    return lines;
  } catch { return []; } // no-excuse-ok: catch (an unreadable checkpoint leaves the block without views)
}
function clickSummary(total: ReturnType<typeof dealClickTotals>) {
  return total ? `${total.posts}편 CTR ${(100 * total.clicks / total.views).toFixed(2)}% (클릭 ${total.clicks} / 조회 ${total.views.toLocaleString("ko-KR")})`
    : "미수집";
}

async function priorityLines(account: PerformanceConfig["account"], now: number) {
  // The last post matures the following evening. Include the next full daily report too.
  if (account.persona !== "eunji" || ![0, 1, 2].some(days => dealPriorityArm(now - days * 86_400_000, 2))) return [];
  try {
    const rows = await readDealPriorityObservations(account.dataDir, account.accountId, now);
    if (!rows.length) return [];
    const summary = (arm: DealPriorityArm) => clickSummary(dealClickTotals(rows.filter(row => row.arm === arm)));
    return ["16시 상품 선정 실험 누적 (게시 후 24~30시간)", `기본 ${summary("standard")} · 우선 ${summary("focus")}`];
  } catch { return ["16시 상품 선정 실험 자료를 읽을 수 없어요."]; } // no-excuse-ok: catch (keep other report sources available)
}
function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}
async function formatLines(account: PerformanceConfig["account"], now: number) {
  // The last post matures the following evening. Include the next full daily report too.
  if (account.persona !== "eunji" || ![0, 1, 2].some(days =>
    dealFormatArm(now - days * 86_400_000, 1) || dealFormatArm(now - days * 86_400_000, 3))) return [];
  try {
    const rows = await readDealFormatObservations(account.dataDir, account.accountId, now);
    if (!rows.length) return [];
    const summary = (arm: DealFormatArm) => {
      const group = rows.filter(row => row.arm === arm);
      const total = dealClickTotals(group);
      if (!total) return "미수집";
      return `${clickSummary(total)} · 중앙조회 ${median(group.map(row => row.views)).toLocaleString("ko-KR")}`;
    };
    return ["12/20시 형식 실험 누적 (게시 후 24~30시간)", `카드 ${summary("card")} · 텍스트 ${summary("text")}`];
  } catch { return ["12/20시 형식 실험 자료를 읽을 수 없어요."]; } // no-excuse-ok: catch (keep other report sources available)
}
const COLLECTION_FAILURE_REASONS = new Set([
  "algumon_challenge_blocked",
  ...COMMUNITY_DEAL_SOURCES.flatMap(source => [`${source}_unavailable`, `${source}_layout_changed`]),
  "source_response_too_large",
  "source_backoff",
  "source_unavailable",
]);

async function readDealSourceHealth(dataDir: string, accountId: string): Promise<readonly string[]> {
  try {
    const raw = JSON.parse(await readFile(join(dataDir, `deal-collection-${accountId}.json`), "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || !Array.isArray((raw as { history?: unknown }).history)) return [];
    const history = (raw as { history: unknown[] }).history;
    if (history.length < 2) return [];
    const lastTwo = history.slice(-2);
    const issues: string[] = [];
    for (const source of COMMUNITY_DEAL_SOURCES) {
      let consecutiveFailed = true;
      let lastReason: string | undefined;
      for (const entry of lastTwo) {
        if (typeof entry !== "object" || entry === null) { consecutiveFailed = false; break; }
        const summary = (entry as { sourceSummary?: unknown }).sourceSummary;
        if (typeof summary !== "object" || summary === null) { consecutiveFailed = false; break; }
        const src = (summary as Record<string, unknown>)[source];
        if (typeof src !== "object" || src === null) { consecutiveFailed = false; break; }
        const discovered = (src as { discovered?: unknown }).discovered;
        const dropReasons = (src as { dropReasons?: unknown }).dropReasons;
        if (discovered !== 0 || typeof dropReasons !== "object" || dropReasons === null) { consecutiveFailed = false; break; }
        const failure = Object.keys(dropReasons as Record<string, unknown>).find(reason => COLLECTION_FAILURE_REASONS.has(reason));
        if (failure === undefined) { consecutiveFailed = false; break; }
        lastReason = failure;
      }
      if (consecutiveFailed && lastReason !== undefined) issues.push(`${source} 연속 실패(${lastReason})`);
    }
    return issues.length > 0 ? [`특가 수집 소스 주의: ${issues.join(", ")}`] : [];
  } catch { return []; } // no-excuse-ok: catch (missing or unreadable collection log adds no health warning)
}
const REVENUE_METRICS = [["clicks", "클릭", ""], ["orders", "주문", "건"], ["cancels", "취소", "건"], ["commission", "수수료", "원"]] as const;
const CHANNEL_METRICS = REVENUE_METRICS.filter(([metric]) => metric !== "cancels");
type RevenueMetric = typeof REVENUE_METRICS[number];
type RevenueValues = Readonly<Partial<Record<RevenueMetric[0], number>>>;

function revenueMetrics(metrics: readonly RevenueMetric[], rows: readonly RevenueValues[], expectedDays?: number): string {
  return metrics.map(([metric, label, unit]) => {
    const values = rows.flatMap(row => row[metric] === undefined ? [] : [row[metric]]);
    const amount = values.length === 0 ? "미수집" : values.reduce((sum, n) => sum + n, 0).toLocaleString("ko-KR") + unit;
    const coverage = expectedDays !== undefined && values.length < expectedDays ? ` (${values.length}/${expectedDays}일)` : "";
    return `${label} ${amount}${coverage}`;
  }).join(" · ");
}

function monthDaysUntil(yesterday: string): string[] {
  const start = Date.parse(`${yesterday.slice(0, 8)}01T00:00:00Z`), end = Date.parse(`${yesterday}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];
  const days: string[] = [];
  for (let at = start; at <= end; at += 86_400_000) days.push(new Date(at).toISOString().slice(0, 10));
  return days;
}

function weeklyRevenue(metrics: readonly RevenueMetric[], days: readonly string[], rows: readonly RevenueValues[]): string {
  const first = days[0], last = days.at(-1);
  if (first === undefined || last === undefined) return "최근 7일: 집계 시작 전";
  return `최근 7일(${first.slice(5)}~${last.slice(5)}): ${revenueMetrics(metrics, rows, days.length)}`;
}

function monthlyRevenue(metrics: readonly RevenueMetric[], days: readonly string[], rows: readonly RevenueValues[]): string {
  const first = days[0], last = days.at(-1);
  if (first === undefined || last === undefined) return "이번 달 누적: 집계 시작 전";
  return `이번 달 누적(${first.slice(5)}~${last.slice(5)}): ${revenueMetrics(metrics, rows, days.length)}`;
}

function renderRevenue(
  days: readonly string[],
  rows: readonly DealRevenueDay[],
  monthDays: readonly string[],
  monthRows: readonly DealRevenueDay[],
  channel?: DealRevenueState["channel"],
): readonly string[] {
  const yesterday = days.at(-1);
  if (yesterday === undefined) return [];
  const row = rows.find(r => r.day === yesterday);
  const lines = [`쿠팡 파트너스 어제(${yesterday.slice(5)}): ${row === undefined ? "미수집" : revenueMetrics(REVENUE_METRICS, [row])}`];
  if (rows.length > 0) lines.push(weeklyRevenue(REVENUE_METRICS, days, rows));
  if (monthRows.length > 0) lines.push(monthlyRevenue(REVENUE_METRICS, monthDays, monthRows));
  if (channel !== undefined) {
    const eligibleDays = days.filter(day => day >= channel.since);
    const scoped = rows.flatMap(r => eligibleDays.includes(r.day) && r.deal !== undefined ? [r.deal] : []);
    const latest = yesterday < channel.since ? undefined : row?.deal;
    const eligibleMonthDays = monthDays.filter(day => day >= channel.since);
    const scopedMonth = monthRows.flatMap(r => eligibleMonthDays.includes(r.day) && r.deal !== undefined ? [r.deal] : []);
    lines.push(
      `특가 채널 ${channel.id} 어제(${yesterday.slice(5)}): ${latest === undefined ? "미수집" : revenueMetrics(CHANNEL_METRICS, [latest])}`,
      `특가 채널 ${channel.id} ${weeklyRevenue(CHANNEL_METRICS, eligibleDays, scoped)}`,
      `특가 채널 ${channel.id} ${monthlyRevenue(CHANNEL_METRICS, eligibleMonthDays, scopedMonth)}`,
    );
  }
  return lines;
}

export async function readDealReport(account: PerformanceConfig["account"], now: number,
  latest: Pick<GrowthSnapshot, "capturedAt" | "linkClicks"> | null) {
  const week = Array.from({ length: 7 }, (_, i) => kstDay(now - (7 - i) * 86_400_000));
  const yesterday = week.at(-1)!;
  const monthDays = monthDaysUntil(yesterday);
  const revenueState = await readRevenue(account);
  const rows = revenueState?.days.filter(row => week.includes(row.day)) ?? [], revenue = rows.find(row => row.day === yesterday) ?? null;
  const monthRows = revenueState?.days.filter(row => monthDays.includes(row.day)) ?? [];
  const partners = [...renderRevenue(week, rows, monthDays, monthRows, revenueState?.channel)];
  if (latest?.linkClicks !== undefined) {
    const total = latest.linkClicks.reduce((sum, { url, clicks }) => new URL(url).host === "link.coupang.com" ? sum + clicks : sum, 0);
    partners.push(`특가 링크 클릭(스레드 집계) 최근 7일: ${total}회`);
  }
  partners.push(...await readDealViews(account, week, latest?.linkClicks === undefined ? undefined : latest.capturedAt));
  partners.push(...await priorityLines(account, now));
  partners.push(...await formatLines(account, now));
  partners.push(...await readDealSourceHealth(account.dataDir, account.accountId));
  const trial = await readHeadlineTrialReport(account, now, revenueState);
  return { partners, revenue, trial };
}
