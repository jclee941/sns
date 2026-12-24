import { readFile } from "node:fs/promises";
import type { GrowthState } from "./growth-state";
import { kstDay, kstDayIndex } from "../config/kst";
import { isRecord } from "../config/record";

const DAY = 86_400_000, MINUTE = 60_000;
const stamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export type TrendPoint = { readonly day: string; readonly capturedAt: number; readonly followers: number };
export type TrendEngagement = { readonly bundlesDone: number; readonly commentsDone: number; readonly repliesDone: number };
export type TrendDay = TrendPoint & { readonly net: number | null; readonly gapDays: number | null; readonly engagement?: TrendEngagement | null };
export type TrendActivity = { readonly at: number; readonly kind: "bundle" | "comment" | "reply" };
export type TrendReport = {
  readonly account: string;
  readonly source: "graph";
  readonly generatedAt: number;
  readonly latest: { readonly capturedAt: number; readonly followers: number } | null;
  readonly staleMinutes: number | null;
  readonly daily: readonly TrendDay[];
  readonly observations: number | null;
  /** Posts with a kept Graph capture near 24 h / 72 h after publication; null when no posts checkpoint was read. */
  readonly postObservations: { readonly at24h: number; readonly at72h: number } | null;
  readonly last7Days: { readonly net: number | null; readonly averagePerDay: number | null };
};

/** Defensive, read-only extraction of completed engagement from a reciprocity journal: malformed rows are skipped, never thrown. */
export function journalActivity(journal: unknown): readonly TrendActivity[] {
  if (!isRecord(journal)) return [];
  const out: TrendActivity[] = [];
  if (Array.isArray(journal["entries"])) for (const entry of journal["entries"]) {
    if (!isRecord(entry) || !stamp(entry["attemptedAt"])) continue;
    if (entry["status"] === "succeeded") out.push({ at: entry["attemptedAt"], kind: "bundle" });
    const comment = entry["comment"];
    if (isRecord(comment) && (comment["status"] === "done" || comment["status"] === "already")) out.push({ at: entry["attemptedAt"], kind: "comment" });
  }
  if (Array.isArray(journal["acknowledgements"])) for (const ack of journal["acknowledgements"]) {
    if (!isRecord(ack) || !stamp(ack["completedAt"])) continue;
    const comment = ack["comment"];
    if (ack["status"] === "succeeded" || (isRecord(comment) && (comment["status"] === "done" || comment["status"] === "already")))
      out.push({ at: ack["completedAt"], kind: "reply" });
  }
  return out;
}

/** Daily points: the last observation of each KST day, falling back to the stored daily summary where no observation exists. */
function points(state: GrowthState): readonly TrendPoint[] {
  const byDay = new Map<string, TrendPoint>();
  for (const s of state.daily) byDay.set(s.day, { day: s.day, capturedAt: s.capturedAt, followers: s.followers });
  for (const o of state.observations ?? []) {
    const day = kstDay(o.capturedAt), prior = byDay.get(day);
    if (!prior || o.capturedAt >= prior.capturedAt) byDay.set(day, { day, capturedAt: o.capturedAt, followers: o.followers });
  }
  return [...byDay.values()].sort((a, b) => a.capturedAt - b.capturedAt);
}

function weeklyChange(state: GrowthState, last: TrendPoint | undefined): TrendReport["last7Days"] {
  if (!last) return { net: null, averagePerDay: null };
  const target = last.capturedAt - 7 * DAY;
  const targetDay = kstDayIndex(target);
  let base = state.baseline && kstDayIndex(state.baseline.capturedAt) === targetDay ? state.baseline : null;
  for (const sample of [...state.daily, ...(state.observations ?? [])]) {
    if (kstDayIndex(sample.capturedAt) !== targetDay) continue;
    if (!base || Math.abs(sample.capturedAt - target) <= Math.abs(base.capturedAt - target)) base = sample;
  }
  if (!base) return { net: null, averagePerDay: null };
  const net = last.followers - base.followers;
  return { net, averagePerDay: net / 7 };
}

export function computeTrend(state: GrowthState, now: number, activity?: readonly TrendActivity[]): TrendReport {
  const list = points(state);
  const daily = list.map((point, i): TrendDay => {
    const previous = list[i - 1];
    const base = { ...point, net: previous ? point.followers - previous.followers : null,
      gapDays: previous ? Math.max(0, kstDayIndex(point.capturedAt) - kstDayIndex(previous.capturedAt) - 1) : null };
    if (!activity) return base;
    if (!previous) return { ...base, engagement: null };
    const inWindow = activity.filter(a => a.at > previous.capturedAt && a.at <= point.capturedAt);
    const done = (kind: TrendActivity["kind"]) => inWindow.filter(a => a.kind === kind).length;
    return { ...base, engagement: { bundlesDone: done("bundle"), commentsDone: done("comment"), repliesDone: done("reply") } };
  });
  const last = list.at(-1);
  const latest = state.latest ?? (last ? { capturedAt: last.capturedAt, followers: last.followers } : null);
  return { account: state.accountId, source: "graph", generatedAt: now,
    latest: latest ? { capturedAt: latest.capturedAt, followers: latest.followers } : null,
    staleMinutes: latest ? Math.max(0, Math.floor((now - latest.capturedAt) / MINUTE)) : null, daily,
    observations: state.observations === undefined ? null : state.observations.length,
    postObservations: state.postObservations ?? null,
    last7Days: weeklyChange(state, last) };
}

/** Reads one journal file without locking or writing; an unreadable journal is reported by the CLI boundary. */
export async function readJournalActivity(path: string): Promise<readonly TrendActivity[]> {
  return journalActivity(JSON.parse(await readFile(path, "utf8")));
}
