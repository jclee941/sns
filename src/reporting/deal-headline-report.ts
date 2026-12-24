import type { DealRevenueState } from "../growth/deal-revenue";
import { kstDay } from "../config/kst";
import { DEAL_HEADLINE_TRIAL_START, DEAL_HEADLINE_TRIAL_END } from "../content/deal-headline";
import { readDealTrialObservations, type DealTrialObservation } from "../growth/deal-trial-observations";
import type { PerformanceConfig } from "./performance-report";

const DAY = 86_400_000;

function armLine(arm: "A" | "B", observations: readonly DealTrialObservation[], now: number): string {
  let eligible = 0, matched = 0, clicks = 0, views = 0, skipped = 0;
  for (const row of observations) {
    if (row.variant === `${arm}_skipped`) skipped++;
    if (row.variant !== arm) continue;
    eligible++;
    if (row.capturedAt === null || row.capturedAt > now || row.views === null || row.clicks === null) continue;
    matched++;
    clicks += row.clicks;
    views += row.views;
  }
  const label = arm === "A" ? "A 기존형" : "B 단가형";
  const totals = matched ? `대표 링크 클릭 ${clicks}회 · 조회 ${views.toLocaleString("ko-KR")}회` : "대표 링크 클릭·조회 미수집";
  const rate = views > 0 ? `${(clicks * 1000 / views).toFixed(1)}회` : "산출 불가";
  return `${label} · 측정 ${matched}/${eligible}건 · 단가 표기 제외 ${skipped}건 · ${totals} · 조회 1,000회당 클릭 ${rate}`;
}

function channelLine(state: DealRevenueState | undefined, now: number): string {
  const yesterday = kstDay(now - DAY);
  if (yesterday < DEAL_HEADLINE_TRIAL_START) return "실험 기간 채널 집계는 첫 게시일 다음 날부터 표시해요.";
  const end = yesterday < DEAL_HEADLINE_TRIAL_END ? yesterday : DEAL_HEADLINE_TRIAL_END;
  const expected = (Date.parse(end) - Date.parse(DEAL_HEADLINE_TRIAL_START)) / DAY + 1;
  const channel = state?.channel;
  const rows = state && channel ? state.days.filter(row =>
    row.day >= channel.since && row.day >= DEAL_HEADLINE_TRIAL_START && row.day <= end) : [];
  const total = (metric: "orders" | "commission", unit: string): string => {
    const observed = rows.flatMap(row => row.deal?.[metric] === undefined ? [] : [row.deal[metric]]);
    const amount = observed.length ? observed.reduce((sum, value) => sum + value, 0).toLocaleString("ko-KR") + unit : "미수집";
    return `${amount} (${observed.length}/${expected}일)`;
  };
  return `실험 기간 채널${channel ? " " + channel.id : ""} 합계 (${DEAL_HEADLINE_TRIAL_START.slice(5)}~${end.slice(5)}) · 주문 ${total("orders", "건")} · 수수료 ${total("commission", "원")}`;
}

/** Include the two following evening reports so the last post's 24-hour observation can mature. */
export async function readHeadlineTrialReport(account: PerformanceConfig["account"], now: number, revenue: DealRevenueState | undefined): Promise<string | undefined> {
  const day = kstDay(now);
  if (account.persona !== "eunji" || day < DEAL_HEADLINE_TRIAL_START || kstDay(now - 2 * DAY) > DEAL_HEADLINE_TRIAL_END) return;
  const title = `특가 첫 줄 실험 (${DEAL_HEADLINE_TRIAL_START.slice(5)}~${DEAL_HEADLINE_TRIAL_END.slice(5)} KST 게시분 · 게시 후 24±3시간까지의 Graph 조회·링크별 클릭)`;
  const channel = channelLine(revenue, now);
  let observations: readonly DealTrialObservation[];
  try { observations = await readDealTrialObservations(account.dataDir, account.accountId); }
  catch { return `${title}\n실험 측정 자료를 읽을 수 없어요.\n${channel}`; } // no-excuse-ok: catch (a failed optional data source leaves the daily report available)
  const rows = observations.filter(row => row.publishedAt <= now);
  return [title, armLine("A", rows, now), armLine("B", rows, now), "문구의 우열은 보류해요.", channel].join("\n");
}
