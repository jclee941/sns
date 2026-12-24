// Daily performance report: one Telegram message per KST day from stored Graph growth samples and the reciprocity journal.
// Planning reads only; execution reserves the day in its own ledger before the single send and never resends a recorded day.
import { mkdir, readFile, readdir } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname, isAbsolute, join } from "node:path";
import { readChannelTrendLines } from "./channel-trend-report";
import { readDealReport } from "./deal-report";
import { readReciprocityReport, type ReciprocityReport } from "./reciprocity-report";
import type { DealRevenueDay } from "../growth/deal-revenue";
import { createGrowthStore, type GrowthState } from "../growth/growth-state";
import { computeTrend, journalActivity } from "../growth/growth-trend";
import type { TrendActivity, TrendDay, TrendReport } from "../growth/growth-trend";
import { readPostRepetition } from "../growth/post-repetition";
import type { TrendCategory } from "../content/card-news-trends";
import { formatTelegram, isSlackChannelId, isSlackTs, sendPrivateText, type NotifyMessageId as ReviewMessageId, type NotifyTargetConfig as ReviewTargetConfig, type NotifyTransport as ReviewTelegramTransport } from "../integrations/notify";
import { causeKorean, jobLabel } from "../runtime/alert-korean";
import { formatPerformanceSlackPayload } from "./report-slack-blocks";
import { OUTCOME_CLOCK_SKEW_MS } from "../runtime/job-outcomes";
import { jobFailureKey, readJobOutcome } from "../runtime/job-outcomes";
import { PUBLISH_MEDIA_BLOCK_THRESHOLD, readPublishMediaHealth } from "../review/publish-media-health";
import { KST_OFFSET_MS, kstDay, kstStamp } from "../config/kst";
import { isRecord as record } from "../config/record";

const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000, KEEP_DAYS = 60;
const DUE_AFTER = 18.5 * HOUR, MISSING_AFTER = 20 * HOUR;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"] as const;
const UNAVAILABLE = "확인 불가";
// Match the category labels in card-news-render.ts, where the map is private to the renderer.
const CARD_CATEGORY_LABELS: Readonly<Record<TrendCategory, string>> = {
  entertainment: "연예·문화", sports: "스포츠", culture: "문화", lifestyle: "라이프", food: "푸드",
  "consumer-tech": "테크", politics: "정치", society: "사회", health: "건강", finance: "경제", general: "뉴스",
};

export class PerformanceReportError extends Error {
  readonly name = "PerformanceReportError";
  constructor(readonly reason: "invalid_config" | "invalid_ledger" | "route_mismatch") { super(`Performance report refused: ${reason}`); }
}
export type TelegramPerformanceConfig = {
  readonly provider?: "telegram";
  readonly version: 1;
  readonly chatId: string;
  readonly topicId: number;
  readonly ledgerPath: string;
  readonly outcomesDir?: string;
  readonly account: { readonly persona: "eunji" | "jieun"; readonly accountId: string; readonly username: string; readonly dataDir: string };
};
export type SlackPerformanceConfig = {
  readonly provider: "slack";
  readonly version: 1;
  readonly channelId: string;
  readonly ledgerPath: string;
  readonly outcomesDir?: string;
  readonly account: { readonly persona: "eunji" | "jieun"; readonly accountId: string; readonly username: string; readonly dataDir: string };
};
export type PerformanceConfig = TelegramPerformanceConfig | SlackPerformanceConfig;
export type DayState = "sending" | "sent" | "uncertain" | "rejected";
export type LedgerDay = { readonly day: string; readonly state: DayState; readonly at: number; readonly messageId?: ReviewMessageId; readonly reason?: string };
export type PerformanceLedger =
  | { readonly version: 1; readonly provider?: "telegram"; readonly chatId: string; readonly topicId: number; readonly days: readonly LedgerDay[] }
  | { readonly version: 1; readonly provider: "slack"; readonly channelId: string; readonly days: readonly LedgerDay[] };
export type ReportFacts = {
  readonly kind: "measured" | "missing";
  readonly source: "graph";
  readonly capturedAt: number | null;
  readonly staleMinutes: number | null;
  readonly followers: number | null;
  readonly net: number | null;
  readonly netPercent: number | null;
  readonly baselineAt: number | null;
  readonly gapDays: number | null;
  readonly last7Net: number | null;
  readonly last7AveragePerDay: number | null;
  readonly bundles: number | null;
  readonly comments: number | null;
  readonly replies: number | null;
  readonly unresolved: number | null;
  /** Of those, the ones attempted in the last seven days; older uncertain records never resolve by design. */
  readonly unresolvedRecent: number | null;
};
export type JobHealth = { readonly status: "healthy" | "failing" | "unavailable";
  readonly failures: readonly { readonly job: string; readonly count: number; readonly reason: string | null }[];
  /** Jobs whose receipt was malformed or future-dated; the other jobs keep their own state. */
  readonly unavailableJobs: readonly string[] };
export type PlannedReport = { readonly id: string; readonly facts: ReportFacts; readonly text: string; readonly jobHealth: JobHealth;
  /** Previous KST day's stored Partners report row; null when not collected or unreadable. */
  readonly revenue: DealRevenueDay | null;
  /** Detailed reciprocity breakdown and mature follow-back cohort; null when the journal is unavailable. */
  readonly reciprocity?: ReciprocityReport | null };
export type PerformanceResult = {
  readonly status: "no_action" | "due" | "sent" | "uncertain" | "rejected" | "error";
  readonly day: string;
  readonly at: number;
  readonly reason?: string;
  readonly report?: PlannedReport;
  readonly ledger?: LedgerDay;
};
export interface PerformancePorts {
  readonly now: () => number;
  readonly transport: ReviewTelegramTransport;
  /** Bot credentials from the separately mounted activity Telegram secret; the route comes from this report's config. */
  readonly telegram?: { readonly token: string; readonly expectedBotUsername: string };
  readonly slack?: { readonly token: string; readonly expectedBotUser: string };
}

const kstClock = (time: number) => new Date(time + KST_OFFSET_MS).toISOString().slice(11, 16);
const dayStart = (day: string) => Date.parse(`${day}T00:00:00+09:00`);
const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);
const shown = (n: number | null) => (n === null ? UNAVAILABLE : String(n));

/** Strict parse; unknown keys, relative paths, non-numeric account IDs or non-positive topic IDs are refused. */
export function parsePerformanceConfig(value: unknown): PerformanceConfig {
  const bad = (): never => { throw new PerformanceReportError("invalid_config"); };
  if (!record(value) || value["version"] !== 1 ||
    (value["outcomesDir"] !== undefined && (typeof value["outcomesDir"] !== "string" || !isAbsolute(value["outcomesDir"]))) ||
    typeof value["ledgerPath"] !== "string" || !isAbsolute(value["ledgerPath"]) || !record(value["account"])) return bad();
  const account = value["account"], { persona, accountId, username, dataDir } = account;
  const typedPersona: "eunji" | "jieun" = persona === "eunji" ? "eunji" : persona === "jieun" ? "jieun" : bad();
  if (Object.keys(account).sort().join() !== "accountId,dataDir,persona,username" ||
    typeof accountId !== "string" || !/^[1-9]\d{0,63}$/.test(accountId) ||
    typeof username !== "string" || !/^[a-zA-Z0-9._]{1,30}$/.test(username) || typeof dataDir !== "string" || !isAbsolute(dataDir)) return bad();
  const parsedAccount = { persona: typedPersona, accountId, username, dataDir };
  if (value["provider"] === "slack") {
    if (Object.keys(value).filter(key => key !== "outcomesDir").sort().join() !== "account,channelId,ledgerPath,provider,version" ||
      !isSlackChannelId(value["channelId"])) return bad();
    return { provider: "slack", version: 1, channelId: value["channelId"], ledgerPath: value["ledgerPath"], account: parsedAccount,
      ...(value["outcomesDir"] === undefined ? {} : { outcomesDir: value["outcomesDir"] as string }) };
  }
  if ((value["provider"] !== undefined && value["provider"] !== "telegram") ||
    Object.keys(value).filter(key => key !== "outcomesDir" && key !== "provider").sort().join() !== "account,chatId,ledgerPath,topicId,version" ||
    typeof value["chatId"] !== "string" || !/^-?[1-9]\d{0,15}$/.test(value["chatId"]) ||
    typeof value["topicId"] !== "number" || !Number.isSafeInteger(value["topicId"]) || value["topicId"] <= 0) return bad();
  return { version: 1, chatId: value["chatId"], topicId: value["topicId"], ledgerPath: value["ledgerPath"], account: parsedAccount,
    ...(value["outcomesDir"] === undefined ? {} : { outcomesDir: value["outcomesDir"] as string }) };
}

/** Observation only; absent, empty, future-dated or unreadable receipts never imply healthy jobs. One bad receipt marks only its job unavailable. */
async function readJobHealth(directory: string | undefined, now: number, account?: PerformanceConfig["account"]): Promise<JobHealth> {
  const failures: JobHealth["failures"][number][] = [], unavailableJobs: string[] = [];
  let readable = 0;
  if (directory !== undefined) {
    let files: string[] = [];
    try { files = (await readdir(directory)).filter(file => /^[a-z][a-z-]*\.json$/.test(file)).sort(); }
    catch { files = []; } // no-excuse-ok: catch (an unreadable directory leaves outcome jobs unavailable while still checking publish media)
    for (const file of files) {
      const job = file.slice(0, -5);
      let outcome: Awaited<ReturnType<typeof readJobOutcome>>;
      try { outcome = await readJobOutcome(directory, job); }
      catch { outcome = null; } // no-excuse-ok: catch (an unreadable receipt marks only this job unavailable)
      if (outcome === null || outcome.finishedAt > now + OUTCOME_CLOCK_SKEW_MS) { unavailableJobs.push(job); continue; }
      readable++;
      if (outcome.consecutiveFailures > 0) failures.push({ job: outcome.job, count: outcome.consecutiveFailures,
        reason: outcome.repeatedFailure?.key ?? jobFailureKey(outcome) });
    }
  }
  if (account !== undefined) {
    try {
      const media = await readPublishMediaHealth(account.dataDir, account.accountId);
      if (media !== null) {
        if (media.observedAt > now + OUTCOME_CLOCK_SKEW_MS) unavailableJobs.push("approved-post");
        else if (media.status === "blocked" && media.count >= PUBLISH_MEDIA_BLOCK_THRESHOLD)
          failures.push({ job: "approved-post", count: media.count, reason: media.reason });
      }
    } catch { // no-excuse-ok: catch (corrupt or mismatched media health marks only approved-post unavailable)
      unavailableJobs.push("approved-post");
    }
  }
  return { status: failures.length ? "failing" : readable > 0 ? "healthy" : "unavailable", failures, unavailableJobs };
}
function renderJobHealth(health: JobHealth): string {
  const failures = health.failures.slice(0, 3).map(failure =>
    `${jobLabel(failure.job)} ${failure.count}회 연속 실패${failure.reason === null ? "" : ` (${causeKorean(failure.reason.split(/[/:]/).reverse()) ?? "자세한 원인 확인 필요"})`}`);
  if (health.failures.length > 3) failures.push(`외 ${health.failures.length - 3}개`);
  if (health.unavailableJobs.length > 0) failures.push(`상태 정보 없음: ${health.unavailableJobs.map(jobLabel).join(", ")}`);
  else if (health.status === "unavailable") failures.push("상태 정보 없음");
  return failures.length ? failures.join(", ") : "정상";
}

function parseLedger(value: unknown, config: PerformanceConfig): PerformanceLedger {
  const bad = (): never => { throw new PerformanceReportError("invalid_ledger"); };
  if (!record(value) || value["version"] !== 1 || !Array.isArray(value["days"])) return bad();
  const slack = config.provider === "slack";
  if (slack) {
    if (value["provider"] !== "slack" || value["channelId"] !== config.channelId) throw new PerformanceReportError("route_mismatch");
  } else {
    if ((value["provider"] !== undefined && value["provider"] !== "telegram") ||
      typeof value["chatId"] !== "string" || typeof value["topicId"] !== "number") return bad();
    if (value["chatId"] !== config.chatId || value["topicId"] !== config.topicId) throw new PerformanceReportError("route_mismatch");
  }
  const days = value["days"].map((raw: unknown): LedgerDay => {
    if (!record(raw) || typeof raw["day"] !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw["day"]) ||
      (raw["state"] !== "sending" && raw["state"] !== "sent" && raw["state"] !== "uncertain" && raw["state"] !== "rejected") ||
      typeof raw["at"] !== "number" || !Number.isSafeInteger(raw["at"]) ||
      (raw["reason"] !== undefined && typeof raw["reason"] !== "string")) return bad();
    const rawMsgId = raw["messageId"];
    const messageId: ReviewMessageId | undefined = rawMsgId === undefined ? undefined : slack
      ? (isSlackTs(rawMsgId) ? rawMsgId : bad())
      : (typeof rawMsgId === "number" && Number.isSafeInteger(rawMsgId) ? rawMsgId : bad());
    return { day: raw["day"], state: raw["state"], at: raw["at"], ...(messageId === undefined ? {} : { messageId }),
      ...(raw["reason"] === undefined ? {} : { reason: raw["reason"] }) };
  });
  if (new Set(days.map(d => d.day)).size !== days.length) return bad();
  return slack
    ? { version: 1, provider: "slack", channelId: config.channelId, days }
    : { version: 1, chatId: config.chatId, topicId: config.topicId, days };
}
async function readLedger(config: PerformanceConfig): Promise<PerformanceLedger> {
  let raw: string;
  try { raw = await readFile(config.ledgerPath, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return config.provider === "slack"
        ? { version: 1, provider: "slack", channelId: config.channelId, days: [] }
        : { version: 1, chatId: config.chatId, topicId: config.topicId, days: [] };
    }
    throw error;
  }
  try { return parseLedger(JSON.parse(raw), config); }
  catch (error) { if (error instanceof SyntaxError) throw new PerformanceReportError("invalid_ledger"); throw error; }
}
/** Temp file (0600) + fsync + rename + directory fsync; the newest 60 days are kept. */
async function saveLedger(path: string, ledger: PerformanceLedger): Promise<void> {
  const value = { ...ledger, days: [...ledger.days].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)).slice(-KEEP_DAYS) };
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, JSON.stringify(value) + "\n", { sync: "file+dir" });
}

/** Unreadable or malformed journal: engagement and unresolved counts become unavailable, never zero. */
async function readJournal(config: PerformanceConfig, now: number): Promise<{ readonly raw: unknown; readonly activity: readonly TrendActivity[];
  readonly unresolved: number; readonly unresolvedRecent: number } | null> {
  let journal: unknown;
  try { journal = JSON.parse(await readFile(join(config.account.dataDir, `reciprocity-${config.account.accountId}.json`), "utf8")); }
  catch { return null; } // no-excuse-ok: catch (an unreadable journal is reported as unavailable)
  if (!record(journal) || !Array.isArray(journal["entries"])) return null;
  // Uncertain effects are kept forever so nothing replays; the all-time count only grows, so the recent share is shown first.
  const uncertain = journal["entries"].filter(entry => record(entry) && entry["status"] === "uncertain");
  const unresolvedRecent = uncertain.filter(entry => record(entry) && typeof entry["attemptedAt"] === "number" &&
    entry["attemptedAt"] >= now - 7 * DAY && entry["attemptedAt"] <= now).length;
  return { raw: journal, activity: journalActivity(journal), unresolved: uncertain.length, unresolvedRecent };
}

function render(facts: ReportFacts, previousDay: string, mode: "daily" | "snapshot" = "daily", day?: string): string[] {
  const unresolved = `미해결 교류 ${facts.unresolved === null || facts.unresolvedRecent === null ? UNAVAILABLE
    : `최근 7일 ${facts.unresolvedRecent}건 (누적 ${facts.unresolved}건)`}`;
  if (facts.kind === "missing") {
    const headline = mode === "snapshot"
      ? "저장된 Graph 측정 없음 · 팔로워 수치 확인 불가"
      : "오늘 18:37 측정 없음 · 팔로워 수치 확인 불가";
    return [headline, unresolved,
      facts.capturedAt === null ? "마지막 측정: 없음" : `마지막 측정: Graph ${kstDay(facts.capturedAt).slice(5)} ${kstClock(facts.capturedAt)} · ${facts.staleMinutes}분 전`];
  }
  const capturedAt = facts.capturedAt ?? 0;
  const baseline = facts.baselineAt === null ? null
    : `${kstDay(facts.baselineAt) === previousDay ? "전날" : kstDay(facts.baselineAt).slice(5)} ${kstClock(facts.baselineAt)}`;
  const change = facts.net === null || baseline === null ? `비교 ${UNAVAILABLE}`
    : `${baseline} 대비 ${signed(facts.net)}${facts.netPercent === null ? "" : `, ${facts.netPercent >= 0 ? "+" : ""}${facts.netPercent.toFixed(1)}%`}`;
  const lines = [`팔로워 ${facts.followers}명 (${change})`];
  if (facts.gapDays !== null && facts.gapDays > 0) lines.push(`측정 공백 ${facts.gapDays}일 포함`);
  lines.push(facts.last7Net === null ? `최근 7일 ${UNAVAILABLE}`
    : `최근 7일 ${signed(facts.last7Net)} · 하루 평균 ${facts.last7AveragePerDay === null ? UNAVAILABLE : signed(Math.round(facts.last7AveragePerDay))}`);
  const interval = facts.baselineAt === null ? "직전 측정 이후" : `${kstStamp(facts.baselineAt)}~${kstStamp(capturedAt)}`;
  const engagement = facts.bundles === null ? UNAVAILABLE
    : `스하리 묶음 ${shown(facts.bundles)} · 댓글 ${shown(facts.comments)} · 답글 ${shown(facts.replies)}`;
  lines.push(`교류 (${interval}) · ${engagement}`);
  const measuredStamp = day !== undefined && kstDay(capturedAt) !== day
    ? `${kstDay(capturedAt).slice(5)} ${kstClock(capturedAt)}`
    : kstClock(capturedAt);
  lines.push(unresolved, `측정: Graph ${measuredStamp} · ${facts.staleMinutes}분 전`);
  return lines;
}

/** A rejection that sent nothing and only reflects the connection or a Telegram wait is retried by a later run the same day;
 * definitive rejections (bad route, bad request) stay final. 2026-11-24: one transport failure at 18:40 lost the day's report. */
function retryableRejection(recorded: LedgerDay, now: number): boolean {
  if (recorded.state !== "rejected") return false;
  if (recorded.reason === "transport") return true;
  const wait = /^retry_after_(\d+)$/.exec(recorded.reason ?? "");
  return wait !== null && now >= recorded.at + Number(wait[1]) * 1000;
}

async function composePerformanceReport(input: {
  readonly config: PerformanceConfig;
  readonly state: GrowthState;
  readonly trend: TrendReport;
  readonly journal: Awaited<ReturnType<typeof readJournal>>;
  readonly index: number;
  readonly now: number;
  readonly mode: "daily" | "snapshot";
}): Promise<PlannedReport> {
  const { config, state, trend, journal, index, now, mode } = input;
  const day = kstDay(now), start = dayStart(day);
  const unresolved = journal?.unresolved ?? null, unresolvedRecent = journal?.unresolvedRecent ?? null;
  const blank = { source: "graph", net: null, netPercent: null, baselineAt: null, gapDays: null, last7Net: null, last7AveragePerDay: null,
    bundles: null, comments: null, replies: null, unresolved, unresolvedRecent } as const;
  let facts: ReportFacts;
  if (index < 0) {
    const last = trend.daily.at(-1);
    facts = { ...blank, kind: "missing", followers: null, capturedAt: last?.capturedAt ?? null,
      staleMinutes: last ? Math.max(0, Math.floor((now - last.capturedAt) / MINUTE)) : null };
  } else {
    const point = trend.daily[index] as TrendDay, previous = trend.daily[index - 1], engagement = point.engagement ?? null;
    // The 7-day window is anchored at today's sample; later samples cannot exist on the same KST day after the evening one.
    const last7 = index === trend.daily.length - 1 ? trend.last7Days : { net: null, averagePerDay: null };
    facts = { ...blank, kind: "measured", capturedAt: point.capturedAt, followers: point.followers,
      staleMinutes: Math.max(0, Math.floor((now - point.capturedAt) / MINUTE)),
      net: point.net, baselineAt: previous?.capturedAt ?? null, gapDays: point.gapDays,
      netPercent: point.net !== null && previous && previous.followers > 0 ? point.net / previous.followers * 100 : null,
      last7Net: last7.net, last7AveragePerDay: last7.averagePerDay,
      bundles: engagement?.bundlesDone ?? null, comments: engagement?.commentsDone ?? null, replies: engagement?.repliesDone ?? null };
  }
  const jobHealth = await readJobHealth(config.outcomesDir, now, config.account);
  const previousDay = kstDay(start - DAY);
  const reciprocity = journal === null ? null : await readReciprocityReport(config.account, journal.raw, {
    now,
    capturedAt: facts.kind === "measured" ? facts.capturedAt : null,
    baselineAt: facts.kind === "measured" ? facts.baselineAt : null,
    clockSkewMs: OUTCOME_CLOCK_SKEW_MS,
  });
  const { partners, revenue, trial } = await readDealReport(config.account, now, state.latest);
  const repetition = await readPostRepetition(config.account.dataDir, config.account.accountId, now);
  const channelTrend = facts.kind === "measured" && facts.capturedAt !== null
    ? await readChannelTrendLines({
      state,
      daily: index >= 0 ? trend.daily.slice(0, index + 1) : [],
      account: config.account,
      capturedAt: facts.capturedAt,
      selectedDay: index >= 0 ? (trend.daily[index] as TrendDay).day : day,
    })
    : [];
  const weekday = WEEKDAYS[new Date(`${day}T00:00:00Z`).getUTCDay()];
  const id = mode === "snapshot" ? `performance-snapshot-${day}` : `performance-${day}`;
  const action = mode === "snapshot" ? "현재 시점 성과를 정리했어요" : "하루 성과를 정리했어요";
  const details: readonly (readonly [string, string])[] = mode === "snapshot"
    ? [["기준 시각", `${day} (${weekday}) ${kstClock(now)} KST`], ["정규 보고", "매일 18:40 KST"], ["작업 상태", renderJobHealth(jobHealth)]]
    : [["보고일", `${day} (${weekday})`], ["작업 상태", renderJobHealth(jobHealth)]];
  const [summary, ...metrics] = render(facts, previousDay, mode, day);
  const sections = [metrics.join("\n")];
  if (reciprocity !== null) sections.push(reciprocity.lines.join("\n"));
  sections.push(partners.join("\n"));
  if (trial) sections.push(trial);
  if (repetition && repetition.posts > 0) {
    const lines = [`글 끝맺음 최근 7일: 질문 ${repetition.questions}/${repetition.posts}건 (독자 호칭 ${repetition.readerQuestions}건)`];
    const top = repetition.topCategory;
    if (top) lines.push(`카드 분야 최근 7일: ${CARD_CATEGORY_LABELS[top.category]} ${top.count}/${repetition.cards}건`);
    sections.push(lines.join("\n"));
  }
  if (channelTrend.length > 0) sections.push(channelTrend.join("\n"));
  const text = formatTelegram({ kind: "성과", action, at: now, id, summary,
    body: sections.join("\n\n"), status: facts.kind === "missing" ? "측정값 없음" : "측정 완료", details });
  return { id, facts, jobHealth, revenue, reciprocity, text };
}

/** Read-only: decides whether the current KST day's report is due and renders it from stored data only. */
export async function planPerformanceReport(config: PerformanceConfig, now: number): Promise<PerformanceResult> {
  const day = kstDay(now), start = dayStart(day);
  try {
    const ledger = await readLedger(config), recorded = ledger.days.find(d => d.day === day);
    if (recorded && !retryableRejection(recorded, now)) return { status: "no_action", day, at: now, reason: `already_${recorded.state}`, ledger: recorded };
    if (now < start + DUE_AFTER) return { status: "no_action", day, at: now, reason: "before_window" };
    const state = await createGrowthStore(config.account.dataDir, config.account.accountId).read();
    const journal = await readJournal(config, now);
    const trend = computeTrend(state, now, journal?.activity);
    const index = trend.daily.findIndex(p => p.day === day && p.capturedAt >= start + DUE_AFTER);
    if (index < 0 && now < start + MISSING_AFTER) return { status: "no_action", day, at: now, reason: "awaiting_measurement" };
    const report = await composePerformanceReport({ config, state, trend, journal, index, now, mode: "daily" });
    return { status: "due", day, at: now, report };
  } catch (error) {
    return { status: "error", day, at: now, reason: error instanceof PerformanceReportError ? error.reason
      : error instanceof Error && "reason" in error && typeof error.reason === "string" ? `growth_${error.reason}` : "io" };
  }
}

/** Read-only: builds an immediate snapshot report from the latest stored measurement without reading or writing the ledger. */
export async function planPerformanceSnapshot(config: PerformanceConfig, now: number): Promise<PerformanceResult> {
  const day = kstDay(now);
  try {
    const state = await createGrowthStore(config.account.dataDir, config.account.accountId).read();
    const journal = await readJournal(config, now);
    const trend = computeTrend(state, now, journal?.activity);
    const index = trend.daily.length - 1;
    const report = await composePerformanceReport({ config, state, trend, journal, index, now, mode: "snapshot" });
    return { status: "due", day, at: now, report };
  } catch (error) {
    return { status: "error", day, at: now, reason: error instanceof PerformanceReportError ? error.reason
      : error instanceof Error && "reason" in error && typeof error.reason === "string" ? `growth_${error.reason}` : "io" };
  }
}

/** The caller holds the report flock. A recorded day (any state) is never sent again; an interrupted reservation becomes uncertain. */
export async function executePerformanceReport(config: PerformanceConfig, ports: PerformancePorts): Promise<PerformanceResult> {
  const now = ports.now(), day = kstDay(now);
  if (config.provider === "slack" ? ports.slack === undefined : ports.telegram === undefined) {
    return { status: "error", day, at: now, reason: config.provider === "slack" ? "slack_config" : "telegram_config" };
  }
  let ledger: PerformanceLedger;
  try {
    ledger = await readLedger(config);
    if (ledger.days.some(d => d.state === "sending")) {
      ledger = { ...ledger, days: ledger.days.map(d => (d.state === "sending" ? { ...d, state: "uncertain", reason: "interrupted" } : d)) };
      await saveLedger(config.ledgerPath, ledger);
    }
  } catch (error) {
    return { status: "error", day, at: now, reason: error instanceof PerformanceReportError ? error.reason : "ledger_io" };
  }
  const plan = await planPerformanceReport(config, now);
  if (plan.status !== "due" || plan.report === undefined) return plan;
  const report = plan.report;
  const reserved: LedgerDay = { day, state: "sending", at: now };
  // A retried rejection is replaced: the ledger keeps one entry per day.
  ledger = { ...ledger, days: ledger.days.filter(d => d.day !== day) };
  try { await saveLedger(config.ledgerPath, { ...ledger, days: [...ledger.days, reserved] }); }
  catch { return { status: "error", day, at: now, reason: "ledger_io", report }; } // no-excuse-ok: catch (nothing was sent)
  const target: ReviewTargetConfig = config.provider === "slack"
    ? { provider: "slack", ...ports.slack!, channelId: config.channelId, chatId: config.channelId, threadId: null }
    : { ...ports.telegram!, chatId: config.chatId, threadId: config.topicId };
  const result = await sendPrivateText(target, {
    id: report.id,
    text: report.text,
    ...(config.provider === "slack" ? { slackPayload: formatPerformanceSlackPayload(report.text) } : {}),
  }, ports.transport);
  const at = Math.max(ports.now(), now);
  // Rejections, 429 waits and verify-phase failures transmitted no content; only a dispatched send without a receipt is uncertain.
  const settled: LedgerDay = result.kind === "sent" ? { day, state: "sent", at, messageId: result.messageId }
    : result.kind === "uncertain" && result.phase === "send" ? { day, state: "uncertain", at, reason: result.reason }
    : { day, state: "rejected", at, reason: result.kind === "wait" ? `retry_after_${result.retryAfterSeconds}` : result.reason };
  try { await saveLedger(config.ledgerPath, { ...ledger, days: [...ledger.days, settled] }); }
  catch { return { status: "error", day, at, reason: "ledger_io", report, ledger: reserved }; } // no-excuse-ok: catch (the reservation stays and becomes uncertain)
  return { status: settled.state === "sent" ? "sent" : settled.state === "uncertain" ? "uncertain" : "rejected", day, at, report, ledger: settled,
    ...(settled.reason === undefined ? {} : { reason: settled.reason }) };
}
