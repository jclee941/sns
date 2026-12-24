// Daily Coupang Partners report rows (clicks, orders, cancels, commission) per account, read-only against the Open API.
// A metric the report did not answer for a day stays absent; it is never written as 0.
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { kstDay } from "../config/kst";
import { isRecord as record } from "../config/record";
import { createCoupangPartnersApi, parsePartnersChannelId, PartnersApiError, partnersCredentials } from "../integrations/coupang-partners-api";
import type { CoupangPartnersReports } from "../integrations/coupang-partners-api";

export const DEAL_REVENUE_SOURCE = "coupang-partners-report";
/** Separate from the collector's `coupang-partners-api.json`: this job holds /state/growth.lock, not the publish lock, so it must not share a writer. */
export const PARTNERS_REPORT_STATE_FILE = "coupang-partners-report-api.json";
/** Reports refresh daily around 15:00 KST for the previous day; a week of trailing days picks up late revisions. */
export const DEAL_REVENUE_LOOKBACK_DAYS = 7;
const KEEP_DAYS = 60, DAY = 86_400_000;
/** One account-wide request per metric, at most four per run. */
const METRICS = ["clicks", "orders", "cancels", "commission"] as const;
/** Order-line reports list only days with an order, so a day of an answered range without a row had none. */
const ORDER_LINE_METRICS: ReadonlySet<string> = new Set(["orders", "cancels"]);
const DEAL_METRICS = ["clicks", "orders", "commission"] as const;
type Metric = typeof METRICS[number];
type DealMetric = typeof DEAL_METRICS[number];
type DealChannelDay = Partial<Record<DealMetric, number>>;

/** Whether the provider answered that report's range with a row for the day; absent on days stored before this field, meaning unknown coverage. */
export type DealRevenueRows = Partial<Record<Metric, boolean>>;
/** `deal` holds channel figures; only dates covered by the state's channel marker belong to that ID. */
export type DealRevenueDay = {
  readonly day: string; readonly observedAt: number; readonly rows?: DealRevenueRows; readonly deal?: DealChannelDay;
} & Partial<Record<Metric, number>>;
export type DealRevenueState = {
  readonly version: 1; readonly source: typeof DEAL_REVENUE_SOURCE; readonly accountId: string; readonly days: readonly DealRevenueDay[];
  readonly channel?: { readonly id: string; readonly since: string };
};
export class DealRevenueError extends Error {
  constructor(readonly reason: "invalid_account" | "invalid_state") { super(`Deal revenue: ${reason}`); }
}
export const dealRevenuePath = (dataDir: string, accountId: string) => join(dataDir, `deal-revenue-${accountId}.json`);
const accountValid = (accountId: string) => /^[1-9]\d{0,63}$/u.test(accountId);

function parseState(value: unknown, accountId: string): DealRevenueState {
  const bad = (): never => { throw new DealRevenueError("invalid_state"); };
  if (!record(value) || value.version !== 1 || value.source !== DEAL_REVENUE_SOURCE || value.accountId !== accountId ||
    !Array.isArray(value.days)) return bad();
  let channel: DealRevenueState["channel"];
  if (value.channel !== undefined) {
    const raw = value.channel;
    if (!record(raw) || Object.keys(raw).length !== 2 || typeof raw.since !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(raw.since)) return bad();
    const at = Date.parse(`${raw.since}T00:00:00Z`);
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== raw.since) return bad();
    let id: string | undefined;
    try { id = parsePartnersChannelId(raw.id); }
    catch (error) { if (error instanceof PartnersApiError) return bad(); throw error; }
    if (id === undefined) return bad();
    channel = { id, since: raw.since };
  }
  const days = value.days.map((raw: unknown): DealRevenueDay => {
    if (!record(raw) || typeof raw.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(raw.day) || !Number.isSafeInteger(raw.observedAt) ||
      Object.keys(raw).some(key => key !== "day" && key !== "observedAt" && key !== "rows" && key !== "deal" && !METRICS.some(metric => metric === key)) ||
      METRICS.some(metric => raw[metric] !== undefined && (typeof raw[metric] !== "number" || !Number.isFinite(raw[metric]))) ||
      (raw.rows !== undefined && (!record(raw.rows) || Object.entries(raw.rows).some(([key, flag]) => !METRICS.some(metric => metric === key) || typeof flag !== "boolean"))) ||
      (raw.deal !== undefined && (!record(raw.deal) || Object.keys(raw.deal).some(key => !(DEAL_METRICS as readonly string[]).includes(key)) ||
        DEAL_METRICS.some(metric => { const n = (raw.deal as Record<string, unknown>)[metric]; return n !== undefined && (typeof n !== "number" || !Number.isFinite(n)); })))) return bad();
    return raw as DealRevenueDay;
  });
  if (new Set(days.map(day => day.day)).size !== days.length) return bad();
  return { version: 1, source: DEAL_REVENUE_SOURCE, accountId, days, ...(channel === undefined ? {} : { channel }) };
}
/** Missing file is an empty store; a malformed or foreign file is refused, never overwritten. */
export async function readDealRevenue(dataDir: string, accountId: string): Promise<DealRevenueState> {
  if (!accountValid(accountId)) throw new DealRevenueError("invalid_account");
  let raw: string;
  try { raw = await readFile(dealRevenuePath(dataDir, accountId), "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 1, source: DEAL_REVENUE_SOURCE, accountId, days: [] };
    throw error;
  }
  try { return parseState(JSON.parse(raw), accountId); }
  catch (error) { if (error instanceof SyntaxError) throw new DealRevenueError("invalid_state"); throw error; }
}
async function saveDealRevenue(dataDir: string, state: DealRevenueState): Promise<void> {
  const path = dealRevenuePath(dataDir, state.accountId);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const days = [...state.days].sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-KEEP_DAYS);
  await writeFileAtomic(path, JSON.stringify({ ...state, days }) + "\n", { sync: "file+dir" });
}

const trailingDays = (now: number, count: number) => Array.from({ length: count }, (_, at) => kstDay(now - (count - at) * DAY));
export type DealRevenueCoverage = Record<Metric, { readonly expected: number; readonly withRow: number; readonly withoutRow: number; readonly unknown: number }>;
/** Per report over the trailing complete KST days: the provider returned a row, answered without one, or coverage is unknown (never queried or stored before row tracking). Missing is never counted as 0. */
export function dealRevenueCoverage(state: DealRevenueState, now: number, window = DEAL_REVENUE_LOOKBACK_DAYS): DealRevenueCoverage {
  const days = trailingDays(now, window), byDay = new Map(state.days.map(day => [day.day, day]));
  const coverage = {} as { -readonly [M in Metric]: { expected: number; withRow: number; withoutRow: number; unknown: number } };
  for (const metric of METRICS) {
    const tally = { expected: days.length, withRow: 0, withoutRow: 0, unknown: 0 };
    for (const day of days) {
      const flag = byDay.get(day)?.rows?.[metric];
      if (flag === undefined) tally.unknown += 1; else if (flag) tally.withRow += 1; else tally.withoutRow += 1;
    }
    coverage[metric] = tally;
  }
  return coverage;
}

export type DealRevenueResult =
  | { readonly status: "collected"; readonly days: number; readonly metrics: readonly string[] }
  | { readonly status: "wait" | "error"; readonly reason: string; readonly metrics: readonly string[] };

/** The caller holds /state/growth.lock. Metrics answered before a failure are still stored; the failed one keeps its prior value. */
export async function collectDealRevenue(options: {
  readonly api: CoupangPartnersReports; readonly dataDir: string; readonly accountId: string; readonly now: number;
  readonly channelId?: string;
}): Promise<DealRevenueResult> {
  const state = await readDealRevenue(options.dataDir, options.accountId);
  const compact = (day: string) => day.replaceAll("-", "");
  const endDay = kstDay(options.now - DAY), startDay = kstDay(options.now - DEAL_REVENUE_LOOKBACK_DAYS * DAY);
  const observed = new Map<string, Partial<Record<Metric, number>>>(), seen = new Map<string, DealRevenueRows>(), done: string[] = [];
  const deal = new Map<string, DealChannelDay>();
  const id = options.channelId, sameChannel = state.channel !== undefined && state.channel.id === id;
  // A new ID starts with the latest complete report day, never with retroactive attribution of the trailing week.
  const channel = id === undefined ? undefined : { id, since: sameChannel ? state.channel!.since : endDay };
  let channelCollected = false;
  let failure: PartnersApiError | undefined;
  const range = trailingDays(options.now, DEAL_REVENUE_LOOKBACK_DAYS);
  const put = (day: string, metric: Metric, value: number) => {
    observed.set(day, { ...observed.get(day), [metric]: value });
    seen.set(day, { ...seen.get(day), [metric]: true });
  };
  for (const metric of METRICS) {
    try {
      const rows = await options.api.report(metric, compact(startDay), compact(endDay));
      for (const day of range) seen.set(day, { ...seen.get(day), [metric]: false });
      if (ORDER_LINE_METRICS.has(metric)) for (const day of range) observed.set(day, { ...observed.get(day), [metric]: 0 });
      for (const row of rows) put(`${row.date.slice(0, 4)}-${row.date.slice(4, 6)}-${row.date.slice(6, 8)}`, metric, row.value);
      done.push(metric);
    } catch (error) {
      if (!(error instanceof PartnersApiError)) throw error;
      failure = error;
      break;
    }
  }
  if (!failure && channel !== undefined) {
    const channelRange = range.filter(day => day >= channel.since);
    const channelStart = channelRange[0];
    if (channelStart !== undefined) for (const metric of DEAL_METRICS) {
      try {
        const rows = await options.api.report(metric, compact(channelStart), compact(endDay), channel.id);
        if (metric === "orders") for (const day of channelRange) deal.set(day, { ...deal.get(day), orders: 0 });
        for (const { date, value } of rows) {
          const day = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}`;
          deal.set(day, { ...deal.get(day), [metric]: value });
        }
        channelCollected = true;
        done.push(`deal.${metric}`);
      } catch (error) {
        if (!(error instanceof PartnersApiError)) throw error;
        failure = error;
        break;
      }
    }
  }
  if (seen.size > 0) {
    const byDay = new Map(state.days.map(day => [day.day, day]));
    if (channelCollected && channel !== undefined && !sameChannel) {
      // Same-day rotations must not fill missing metrics with the previous ID's values.
      for (const [day, { deal: priorDeal, ...prior }] of byDay)
        if (priorDeal !== undefined && day >= channel.since) byDay.set(day, prior);
    }
    for (const [day, rows] of seen) {
      const prior = byDay.get(day), scoped = deal.get(day);
      byDay.set(day, { ...prior, ...observed.get(day), rows: { ...prior?.rows, ...rows },
        ...(scoped === undefined ? {} : { deal: { ...prior?.deal, ...scoped } }), day, observedAt: options.now });
    }
    await saveDealRevenue(options.dataDir, { ...state, days: [...byDay.values()],
      ...(channelCollected && channel !== undefined ? { channel } : {}) });
  }
  if (failure === undefined) return { status: "collected", days: seen.size, metrics: done };
  return { status: failure.reason === "partners_rate_limited" ? "wait" : "error", reason: failure.reason, metrics: done };
}

/** `collect` only. Keys come from the process environment (k3s Secret `coupang-partners-api`); output never carries them. */
export async function runDealRevenueCli(args: readonly string[] = Bun.argv.slice(2), ports: {
  readonly env?: () => Promise<Record<string, string>>; readonly processEnv?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: (request: Request) => Promise<Response>; readonly now?: () => number; readonly dataDir?: string;
} = {}): Promise<{ readonly code: number; readonly value: Readonly<Record<string, unknown>> }> {
  if (args.length !== 1 || args[0] !== "collect") return { code: 1, value: { status: "error", reason: "usage" } };
  const processEnv = ports.processEnv ?? process.env;
  const dataDir = ports.dataDir ?? process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, now = ports.now ?? Date.now;
  try {
    const channelId = parsePartnersChannelId(processEnv["SNS_DEAL_CHANNEL_ID"]);
    const credentials = partnersCredentials(processEnv);
    if (credentials === null) return { code: 1, value: { status: "blocked", reason: "partners_credentials_missing" } };
    const accountId = (await (ports.env ?? readEnv)())["THREADS_USER_ID"] ?? "";
    const api = createCoupangPartnersApi({ credentials, fetch: ports.fetch ?? (request => fetch(request)), now,
      statePath: join(dataDir, PARTNERS_REPORT_STATE_FILE) });
    const result = await collectDealRevenue({ api, dataDir, accountId, now: now(), ...(channelId === undefined ? {} : { channelId }) });
    const coverage = dealRevenueCoverage(await readDealRevenue(dataDir, accountId), now());
    return { code: result.status === "error" ? 1 : 0, value: { ...result, coverage, source: DEAL_REVENUE_SOURCE } };
  } catch (error) {
    const reason = error instanceof DealRevenueError || error instanceof PartnersApiError ? error.reason : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

if (import.meta.main) {
  const { code, value } = await runDealRevenueCli();
  console.log(JSON.stringify(value));
  process.exitCode = code;
}
