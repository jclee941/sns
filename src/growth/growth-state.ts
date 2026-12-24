import { mkdir, open, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import { isRecord as object, threadsId } from "../config/record";
import { parseLinkClicks } from "./growth";
import type { GrowthAgedObservation, GrowthMetrics, GrowthPost, GrowthSnapshot } from "./growth";
import { kstDay } from "../config/kst";

const DAY = 86_400_000, HOUR = 3_600_000;
const day = kstDay;
/** Post ages at which formats are compared. */
const AGED_TARGETS = { at24h: 24 * HOUR, at72h: 72 * HOUR } as const;
/** Half the 6-hour collection interval: a healthy schedule always has one capture this close to each target age. */
export const AGED_TOLERANCE_MS = 3 * HOUR;
export type AgedPostCounts = { readonly at24h: number; readonly at72h: number };
export type GrowthSummary = {
  readonly capturedAt: number;
  readonly day: string;
  readonly followers: number;
  readonly account: GrowthMetrics;
  readonly linkClicks?: GrowthSnapshot["linkClicks"];
  readonly postCount: number;
  readonly hasMorePosts: boolean;
};
export type GrowthObservation = { readonly capturedAt: number; readonly followers: number; readonly source: "graph" };
export type GrowthAdjustment = {
  readonly evaluatedDay: string | null;
  readonly updatedAt: number | null;
  readonly outcome: "not_evaluated" | "updated" | "insufficient_data";
  readonly qualifyingThemes: number;
};
export type GrowthState = {
  readonly version: 1;
  readonly accountId: string;
  readonly updatedAt: number;
  readonly baseline: { readonly capturedAt: number; readonly followers: number } | null;
  readonly latest: GrowthSummary | null;
  readonly daily: readonly GrowthSummary[];
  /** Every successful sample for the last 30 days; absent in state written before observations existed. */
  readonly observations?: readonly GrowthObservation[];
  /** Posts in the current checkpoint holding a kept 24 h / 72 h Graph capture; derived from the posts file on read. */
  readonly postObservations?: AgedPostCounts;
  readonly netFollowers: number | null;
  readonly netFollowerPercent: number | null;
  readonly retryAt: number | null;
  readonly preferredThemes: readonly string[];
  readonly adjustment: GrowthAdjustment;
};
export interface GrowthStore {
  read(): Promise<GrowthState>;
  preferredThemes(): Promise<readonly string[]>;
  record(snapshot: GrowthSnapshot): Promise<GrowthState>;
  cooldown(retryAt: number): Promise<GrowthState>;
}
export class GrowthStateError extends Error {
  readonly name = "GrowthStateError";
  constructor(readonly reason: "invalid_state" | "account_mismatch" | "clock_rollback" | "io" | "account") {
    super(`Growth state failure: ${reason}`);
  }
}
function invalid(): never { throw new GrowthStateError("invalid_state"); }
function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 - DAY
    ? value : invalid();
}
function metrics(value: unknown): GrowthMetrics {
  if (!object(value)) return invalid();
  return { views: count(value["views"]), likes: count(value["likes"]), replies: count(value["replies"]),
    reposts: count(value["reposts"]), quotes: count(value["quotes"]) };
}
function optionalLinkClicks(value: unknown): Pick<GrowthSummary, "linkClicks"> {
  return value === undefined ? {} : { linkClicks: parseLinkClicks(value, "state") ?? invalid() };
}
function agedObservation(value: unknown): GrowthAgedObservation {
  if (!object(value) || value["source"] !== "graph") return invalid();
  return { ...metrics(value), capturedAt: count(value["capturedAt"]), source: "graph", audienceReplies: count(value["audienceReplies"]) };
}
function optionalAged(value: unknown): Pick<GrowthPost, "aged"> {
  if (value === undefined) return {};
  if (!object(value)) return invalid();
  return { aged: {
    ...(value["at24h"] === undefined ? {} : { at24h: agedObservation(value["at24h"]) }),
    ...(value["at72h"] === undefined ? {} : { at72h: agedObservation(value["at72h"]) }) } };
}
/** Carries each post's kept captures forward and takes this capture only where it is within tolerance and strictly closer to the target age. */
function withAged(collected: GrowthSnapshot, previous: GrowthSnapshot | undefined): GrowthSnapshot {
  const kept = new Map(previous?.posts.map(p => [p.id, p.aged] as const));
  return { ...collected, posts: collected.posts.map(p => {
    const aged: { at24h?: GrowthAgedObservation; at72h?: GrowthAgedObservation } = { ...kept.get(p.id) };
    for (const key of ["at24h", "at72h"] as const) {
      const target = p.publishedAt + AGED_TARGETS[key], distance = Math.abs(collected.capturedAt - target), prior = aged[key];
      if (distance > AGED_TOLERANCE_MS || (prior && Math.abs(prior.capturedAt - target) <= distance)) continue;
      aged[key] = { capturedAt: collected.capturedAt, source: "graph", views: p.views, likes: p.likes, replies: p.replies,
        reposts: p.reposts, quotes: p.quotes, audienceReplies: p.audienceReplies };
    }
    return aged.at24h || aged.at72h ? { ...p, aged } : p;
  }) };
}
function agedCounts(detail: GrowthSnapshot): AgedPostCounts {
  return { at24h: detail.posts.filter(p => p.aged?.at24h).length, at72h: detail.posts.filter(p => p.aged?.at72h).length };
}
function post(value: unknown): GrowthPost {
  if (!object(value) || !threadsId(value["id"]) || typeof value["text"] !== "string" ||
    typeof value["permalink"] !== "string" || !/^https:\/\/(?:www\.)?threads\.(com|net)\//.test(value["permalink"]) ||
    (value["kind"] !== "normal" && value["kind"] !== "ad" && value["kind"] !== "unknown") ||
    (value["style"] !== null && typeof value["style"] !== "string") ||
    (value["theme"] !== null && typeof value["theme"] !== "string")) return invalid();
  const counts = metrics(value);
  const audienceReplies = count(value["audienceReplies"]);
  if (audienceReplies > counts.replies) return invalid();
  return { ...counts, id: value["id"], text: value["text"], permalink: value["permalink"],
    publishedAt: count(value["publishedAt"]), kind: value["kind"], style: value["style"],
    theme: value["theme"], audienceReplies, ...optionalAged(value["aged"]) };
}
function snapshot(value: unknown, accountId: string): GrowthSnapshot {
  if (!object(value) || value["version"] !== 1 || typeof value["username"] !== "string" ||
    !Array.isArray(value["posts"]) || typeof value["hasMorePosts"] !== "boolean") return invalid();
  if (value["accountId"] !== accountId) throw new GrowthStateError("account_mismatch");
  const capturedAt = count(value["capturedAt"]), since = count(value["since"]);
  const posts = value["posts"].map(post);
  if (since > capturedAt || posts.some(p => p.publishedAt > capturedAt) ||
    new Set(posts.map(p => p.id)).size !== posts.length) return invalid();
  return { version: 1, accountId, username: value["username"], capturedAt, since,
    followers: count(value["followers"]), account: metrics(value["account"]), posts, hasMorePosts: value["hasMorePosts"],
    ...optionalLinkClicks(value["linkClicks"]) };
}
function summary(value: unknown): GrowthSummary {
  if (!object(value) || typeof value["hasMorePosts"] !== "boolean") return invalid();
  const capturedAt = count(value["capturedAt"]);
  if (value["day"] !== day(capturedAt)) return invalid();
  return { capturedAt, day: day(capturedAt), followers: count(value["followers"]),
    account: metrics(value["account"]), postCount: count(value["postCount"]), hasMorePosts: value["hasMorePosts"],
    ...optionalLinkClicks(value["linkClicks"]) };
}
function observation(value: unknown): GrowthObservation {
  if (!object(value) || value["source"] !== "graph") return invalid();
  return { capturedAt: count(value["capturedAt"]), followers: count(value["followers"]), source: "graph" };
}
function prune(list: readonly GrowthObservation[]): readonly GrowthObservation[] {
  const newest = list.reduce((max, o) => Math.max(max, o.capturedAt), 0);
  return list.filter(o => o.capturedAt >= newest - 30 * DAY).sort((a, b) => a.capturedAt - b.capturedAt);
}
function summarize(value: GrowthSnapshot): GrowthSummary {
  return { capturedAt: value.capturedAt, day: day(value.capturedAt), followers: value.followers,
    account: value.account, postCount: value.posts.length, hasMorePosts: value.hasMorePosts,
    ...(value.linkClicks === undefined ? {} : { linkClicks: value.linkClicks }) };
}
function empty(accountId: string): GrowthState {
  return { version: 1, accountId, updatedAt: 0, baseline: null, latest: null, daily: [],
    netFollowers: null, netFollowerPercent: null, retryAt: null, preferredThemes: [],
    adjustment: { evaluatedDay: null, updatedAt: null, outcome: "not_evaluated", qualifyingThemes: 0 } };
}
function parseState(value: unknown, accountId: string): GrowthState {
  if (!object(value) || value["version"] !== 1 || !Array.isArray(value["daily"]) ||
    !Array.isArray(value["preferredThemes"]) || !object(value["adjustment"])) return invalid();
  if (value["accountId"] !== accountId) throw new GrowthStateError("account_mismatch");
  const updatedAt = count(value["updatedAt"]), latest = value["latest"] === null ? null : summary(value["latest"]);
  const raw = value["baseline"];
  const baseline = raw === null ? null : object(raw)
    ? { capturedAt: count(raw["capturedAt"]), followers: count(raw["followers"]) } : invalid();
  const daily = value["daily"].map(summary);
  const rawObservations = value["observations"] === undefined ? [] : Array.isArray(value["observations"]) ? value["observations"] : invalid();
  const observations = rawObservations.map(observation);
  if (new Set(observations.map(o => o.capturedAt)).size !== observations.length) return invalid();
  const preferredThemes = value["preferredThemes"].map((v: unknown) => typeof v === "string" && v.trim() === v && v.length ? v : invalid());
  const a = value["adjustment"];
  const outcome = a["outcome"];
  if (outcome !== "not_evaluated" && outcome !== "updated" && outcome !== "insufficient_data") return invalid();
  const evaluatedDay = a["evaluatedDay"], adjustedAt = a["updatedAt"] === null ? null : count(a["updatedAt"]);
  if (evaluatedDay !== null && (typeof evaluatedDay !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(evaluatedDay) ||
    evaluatedDay > day(updatedAt))) return invalid();
  const qualifyingThemes = count(a["qualifyingThemes"]);
  const netFollowers = baseline && latest ? latest.followers - baseline.followers : null;
  const netFollowerPercent = baseline && baseline.followers > 0 && netFollowers !== null ? netFollowers / baseline.followers * 100 : null;
  if (value["netFollowers"] !== netFollowers || value["netFollowerPercent"] !== netFollowerPercent ||
    daily.length > 30 || preferredThemes.length > 2 || new Set(preferredThemes).size !== preferredThemes.length ||
    (adjustedAt !== null && (adjustedAt > updatedAt || !latest || adjustedAt > latest.capturedAt)) ||
    (outcome === "not_evaluated" ? evaluatedDay !== null || adjustedAt !== null || qualifyingThemes !== 0
      : evaluatedDay === null || !latest || evaluatedDay > latest.day) ||
    (outcome === "updated" && (adjustedAt === null || day(adjustedAt) !== evaluatedDay || qualifyingThemes === 0 || preferredThemes.length === 0)) ||
    (outcome === "insufficient_data" && qualifyingThemes !== 0)) return invalid();
  if (baseline && latest) {
    if (baseline.capturedAt > latest.capturedAt || latest.capturedAt > updatedAt ||
      JSON.stringify(daily.at(-1)) !== JSON.stringify(latest) ||
      daily.some((s, i) => s.capturedAt < baseline.capturedAt || s.capturedAt > latest.capturedAt ||
        (i > 0 && s.day <= (daily[i - 1]?.day ?? "")))) return invalid();
  } else if (baseline !== null || latest !== null || daily.length || preferredThemes.length || outcome !== "not_evaluated") return invalid();
  return { version: 1, accountId, updatedAt, baseline, latest, daily, observations: prune(observations), netFollowers, netFollowerPercent,
    retryAt: value["retryAt"] === null ? null : count(value["retryAt"]), preferredThemes,
    adjustment: { evaluatedDay, updatedAt: adjustedAt, outcome, qualifyingThemes } };
}
function experiment(value: GrowthSnapshot, state: GrowthState): Pick<GrowthState, "preferredThemes" | "adjustment"> {
  const today = day(value.capturedAt);
  if (state.adjustment.evaluatedDay === today) return { preferredThemes: state.preferredThemes, adjustment: state.adjustment };
  // Mutable accumulators are local to this evaluation; provider replies already exclude the author.
  const groups = new Map<string, { posts: number; views: number; engagement: number }>();
  for (const p of value.posts) {
    const theme = p.theme?.trim();
    if (p.kind !== "normal" || !p.style?.startsWith("charm-") || !theme ||
      value.capturedAt - p.publishedAt < DAY || p.views < 50) continue;
    const group = groups.get(theme) ?? { posts: 0, views: 0, engagement: 0 };
    group.posts++; group.views += p.views;
    group.engagement += p.likes + 3 * p.audienceReplies + 2 * p.reposts + 2 * p.quotes;
    groups.set(theme, group);
  }
  const ranked = [...groups].filter(([, g]) => g.posts >= 2 && g.engagement > 0)
    .sort(([a, x], [b, y]) => y.engagement / y.views - x.engagement / x.views || (a < b ? -1 : a > b ? 1 : 0));
  const preferredThemes = ranked.slice(0, 2).map(([theme]) => theme);
  return { preferredThemes: preferredThemes.length ? preferredThemes : state.preferredThemes,
    adjustment: { evaluatedDay: today, updatedAt: preferredThemes.length ? value.capturedAt : state.adjustment.updatedAt,
      outcome: preferredThemes.length ? "updated" : "insufficient_data", qualifyingThemes: ranked.length } };
}
async function load(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    if (error instanceof SyntaxError) return invalid();
    throw error;
  }
}
async function atomic(path: string, value: unknown): Promise<void> {
  await writeFileAtomic(path, JSON.stringify(value) + "\n", { sync: "file" });
}
/** Caller holds the exclusive flock. A torn two-file checkpoint fails closed for operator recovery. */
export function createGrowthStore(dataDir: string, accountId: string): GrowthStore {
  if (!threadsId(accountId)) throw new GrowthStateError("account");
  const path = join(dataDir, `growth-${accountId}.json`), postsPath = join(dataDir, `growth-posts-${accountId}.json`);
  const checkpoint = async (): Promise<{ readonly state: GrowthState; readonly posts?: GrowthSnapshot }> => {
    const [raw, detail] = await Promise.all([load(path), load(postsPath)]);
    if (raw === undefined) {
      if (detail !== undefined) return invalid();
      return { state: empty(accountId) };
    }
    const state = parseState(raw, accountId);
    if (state.updatedAt > Date.now()) throw new GrowthStateError("clock_rollback");
    if (state.latest) {
      const saved = snapshot(detail, accountId);
      if (JSON.stringify(summarize(saved)) !== JSON.stringify(state.latest)) return invalid();
      return { state: { ...state, postObservations: agedCounts(saved) }, posts: saved };
    }
    if (detail !== undefined) return invalid();
    return { state };
  };
  const read = async (): Promise<GrowthState> => (await checkpoint()).state;
  const save = async (state: GrowthState, detail?: GrowthSnapshot): Promise<GrowthState> => {
    await mkdir(dataDir, { recursive: true });
    if (detail) await atomic(postsPath, detail);
    await atomic(path, state);
    const directory = await open(dataDir, "r");
    try { await directory.sync(); } finally { await directory.close(); }
    return state;
  };
  return {
    read,
    async preferredThemes() {
      // The summary is published last and atomically; writers need not race the two-file collector.
      const raw = await load(path);
      if (raw === undefined) return [];
      const state = parseState(raw, accountId);
      if (state.updatedAt > Date.now()) throw new GrowthStateError("clock_rollback");
      return state.preferredThemes;
    },
    async record(input) {
      const { state, posts } = await checkpoint(), collected = withAged(snapshot(input, accountId), posts);
      if (collected.capturedAt < state.updatedAt || collected.capturedAt > Date.now()) throw new GrowthStateError("clock_rollback");
      const baseline = state.baseline ?? { capturedAt: collected.capturedAt, followers: collected.followers };
      const latest = summarize(collected), netFollowers = latest.followers - baseline.followers;
      return save({ ...state, updatedAt: collected.capturedAt, baseline, latest,
        daily: [...state.daily.filter(s => s.day !== latest.day), latest].slice(-30),
        observations: prune([...(state.observations ?? []).filter(o => o.capturedAt !== latest.capturedAt),
          { capturedAt: latest.capturedAt, followers: latest.followers, source: "graph" }]),
        netFollowers, netFollowerPercent: baseline.followers === 0 ? null : netFollowers / baseline.followers * 100,
        postObservations: agedCounts(collected), retryAt: null, ...experiment(collected, state) }, collected);
    },
    async cooldown(retryAt) {
      const state = await read(), now = Date.now();
      if (count(retryAt) < now) return invalid();
      return save({ ...state, updatedAt: now, retryAt: Math.max(retryAt, state.retryAt ?? 0) });
    },
  };
}
