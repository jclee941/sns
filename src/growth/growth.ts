import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { isRecord as object, threadsId } from "../config/record";
import { createApi, EngagementConfigError, integer } from "../engagement/api";
import type { EngagementFailure, EngagementFetch } from "../engagement/api";
import { readStoredDrafts } from "../content/normal-posts";

export interface GrowthMetrics {
  readonly views: number;
  readonly likes: number;
  readonly replies: number;
  readonly reposts: number;
  readonly quotes: number;
}

/** One collector capture of a post kept for a fixed age after publication; its own time and source stay with it. */
export interface GrowthAgedObservation extends GrowthMetrics {
  readonly capturedAt: number;
  readonly source: "graph";
  readonly audienceReplies: number;
}

export interface GrowthPost extends GrowthMetrics {
  readonly id: string;
  readonly text: string;
  readonly permalink: string;
  readonly publishedAt: number;
  readonly kind: "ad" | "normal" | "unknown";
  readonly style: string | null;
  readonly theme: string | null;
  readonly audienceReplies: number;
  /** Kept by the growth store across captures; absent from a fresh collection and from checkpoints written before it existed. */
  readonly aged?: { readonly at24h?: GrowthAgedObservation; readonly at72h?: GrowthAgedObservation };
}

export type GrowthLinkClick = { readonly url: string; readonly clicks: number };

export interface GrowthSnapshot {
  readonly version: 1;
  readonly accountId: string;
  readonly username: string;
  readonly capturedAt: number;
  readonly since: number;
  readonly followers: number;
  readonly account: GrowthMetrics;
  readonly linkClicks?: readonly GrowthLinkClick[];
  readonly posts: readonly GrowthPost[];
  readonly hasMorePosts: boolean;
}

export interface GrowthOptions {
  readonly account?: { readonly id: string; readonly token: string };
  readonly dataDir?: string;
  readonly limit?: number;
  readonly fetch?: EngagementFetch;
  readonly now?: () => number;
}

export class GrowthDataError extends Error {
  constructor(readonly reason: "invalid_response" | "invalid_draft" | "invalid_state" | "clock_rollback") {
    super(`Growth data failure: ${reason}`);
  }
}

function count(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new GrowthDataError("invalid_response");
  }
  return value;
}

function metricRows(body: unknown): readonly Record<string, unknown>[] {
  if (!object(body) || !Array.isArray(body["data"])) throw new GrowthDataError("invalid_response");
  const rows: readonly unknown[] = body["data"];
  return rows.map(row => {
    if (!object(row) || typeof row["name"] !== "string") throw new GrowthDataError("invalid_response");
    return row;
  });
}

function metric(rows: readonly Record<string, unknown>[], name: string): Record<string, unknown> {
  const matches = rows.filter(row => row["name"] === name);
  const row = matches[0];
  if (matches.length !== 1 || !row) throw new GrowthDataError("invalid_response");
  return row;
}

function total(row: Record<string, unknown>): number {
  const value = row["total_value"];
  if (!object(value)) throw new GrowthDataError("invalid_response");
  return count(value["value"]);
}

function series(row: Record<string, unknown>, lifetime: boolean): number {
  const values: unknown = row["values"];
  if (!Array.isArray(values) || values.length === 0 || (lifetime && values.length !== 1)) {
    throw new GrowthDataError("invalid_response");
  }
  const items: readonly unknown[] = values;
  return items.reduce<number>((sum, item) => {
    if (!object(item)) throw new GrowthDataError("invalid_response");
    return count(sum + count(item["value"]));
  }, 0);
}

function metrics(body: unknown, account: boolean): GrowthMetrics {
  const rows = metricRows(body);
  const read = (name: keyof GrowthMetrics) => {
    const row = metric(rows, name);
    return account && name !== "views" ? total(row) : series(row, !account);
  };
  return {
    views: read("views"), likes: read("likes"), replies: read("replies"),
    reposts: read("reposts"), quotes: read("quotes"),
  };
}

export function parseLinkClicks(value: unknown, source: "graph" | "state"): readonly GrowthLinkClick[] | undefined {
  if (!Array.isArray(value) || value.length > 500) return undefined;
  const links: GrowthLinkClick[] = [], seen = new Set<string>();
  const entries: readonly unknown[] = value;
  for (const entry of entries) {
    if (!object(entry)) return undefined;
    const url = entry[source === "graph" ? "link_url" : "url"];
    const clicks = entry[source === "graph" ? "value" : "clicks"];
    if (typeof url !== "string" || url.length > 2048 || !/^https:\/\/[^/\\?#]/i.test(url) || /[\s\\\x00-\x1f\x7f]/.test(url) ||
      seen.has(url) || typeof clicks !== "number" || !Number.isSafeInteger(clicks) || clicks < 0) return undefined;
    const parsed = URL.parse(url);
    if (!parsed || parsed.username || parsed.password || parsed.searchParams.has("access_token")) return undefined;
    seen.add(url);
    links.push({ url, clicks });
  }
  return links;
}

export async function graphLinkClicks(api: ReturnType<typeof createApi>, accountId: string,
  window: { since: string; until: string }, requiredPeriod?: "day"): Promise<readonly GrowthLinkClick[] | undefined> {
  const result = await api("GET", `${accountId}/threads_insights`, { metric: "clicks", ...window });
  if (result.status !== "ok") return undefined;
  try {
    const row = metric(metricRows(result.body), "clicks");
    return requiredPeriod === undefined || row.period === requiredPeriod ? parseLinkClicks(row.link_total_values, "graph") : undefined;
  }
  catch (error) {
    if (error instanceof GrowthDataError) return undefined;
    throw error;
  }
}

interface DraftMetadata {
  readonly kind: GrowthPost["kind"];
  readonly style: string | null;
  readonly theme: string | null;
  readonly selfReply: boolean;
}

async function draftMetadata(dataDir: string): Promise<ReadonlyMap<string, DraftMetadata>> {
  const result = new Map<string, DraftMetadata>();
  for (const { value } of await readStoredDrafts(dataDir)) {
    const draft: unknown = value;
    if (!object(draft)) throw new GrowthDataError("invalid_draft");
    if (!threadsId(draft["mainId"])) continue;
    const kind = draft["kind"] === "normal" ? "normal"
      : draft["kind"] === "ad" || (Array.isArray(draft["links"]) && draft["links"].length > 0) ? "ad" : "unknown";
    result.set(draft["mainId"], {
      kind,
      style: typeof draft["normalStyle"] === "string" ? draft["normalStyle"] : null,
      theme: typeof draft["normalTheme"] === "string" ? draft["normalTheme"] : null,
      selfReply: threadsId(draft["replyId"]),
    });
  }
  return result;
}

export const MAX_THREADS_PAGES = 25;

/** Read-only provider requests. No pagination URLs, tokens or raw API errors are retained. */
export async function collectGrowth(options: GrowthOptions = {}): Promise<
  { readonly status: "collected"; readonly snapshot: GrowthSnapshot } | EngagementFailure
> {
  const env = options.account ? undefined : await readEnv();
  const account = options.account ?? { id: env?.THREADS_USER_ID ?? "", token: env?.THREADS_ACCESS_TOKEN ?? "" };
  if (!threadsId(account.id) || !account.token.trim()) throw new EngagementConfigError("account");
  const now = options.now ?? Date.now;
  const capturedAt = now();
  const since = capturedAt - 7 * 86_400_000;
  const limit = integer(options.limit ?? 100, "growthLimit", 100);
  const api = createApi({ token: account.token, timeoutMs: 10_000, fetch: options.fetch ?? fetch, now });
  const me = await api("GET", "me", { fields: "id,username" });
  if (me.status !== "ok") return me;
  if (!object(me.body) || !threadsId(me.body["id"]) || typeof me.body["username"] !== "string") {
    throw new GrowthDataError("invalid_response");
  }
  if (me.body["id"] !== account.id) return { status: "account_mismatch" };

  const followers = await api("GET", `${account.id}/threads_insights`, { metric: "followers_count" });
  if (followers.status !== "ok") return followers;
  const window = { since: String(Math.floor(since / 1000)), until: String(Math.floor(capturedAt / 1000)) };
  const week = await api("GET", `${account.id}/threads_insights`, { metric: "views,likes,replies,reposts,quotes", ...window });
  if (week.status !== "ok") return week;
  const linkClicks = await graphLinkClicks(api, account.id, window);
  // Follow the same endpoint's cursor within the 7-day since bound until the window edge or the page cap; the cap keeps hasMorePosts true.
  const items: unknown[] = [], known = new Set<string>(), seenCursors = new Set<string>();
  let hasMorePosts = false;
  for (let page = 1, after = ""; ; page++) {
    const listed = await api("GET", `${account.id}/threads`, {
      fields: "id,text,timestamp,permalink,media_type,is_reply", limit: String(limit), since: window.since,
      ...(after ? { after } : {}),
    });
    if (listed.status !== "ok") return listed;
    if (!object(listed.body) || !Array.isArray(listed.body["data"])) throw new GrowthDataError("invalid_response");
    const rows: readonly unknown[] = listed.body["data"].slice(0, limit);
    const earlier = new Set(known);
    for (const row of rows) {
      if (object(row) && typeof row["id"] === "string") known.add(row["id"]);
      if (!(object(row) && typeof row["id"] === "string" && earlier.has(row["id"]))) items.push(row);
    }
    const paging = listed.body["paging"], cursors = object(paging) ? paging["cursors"] : undefined;
    if (rows.length === 0 || !object(paging) || typeof paging["next"] !== "string") break;
    const cursor = object(cursors) ? cursors["after"] : undefined;
    if (rows.some(row => object(row) && typeof row["timestamp"] === "string" && Date.parse(row["timestamp"]) < since)) break;
    if (page >= MAX_THREADS_PAGES || typeof cursor !== "string" || !cursor || seenCursors.has(cursor)) { hasMorePosts = true; break; }
    seenCursors.add(cursor);
    after = cursor;
  }
  const metadata = await draftMetadata(options.dataDir ?? process.env.SNS_DATA_DIR ?? DEFAULT_DATA_DIR);
  const posts: GrowthPost[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    // Provider repost facades have no authored-post insight rows; never replace them with zeroes.
    if (object(item) && item["media_type"] === "REPOST_FACADE") {
      if (!threadsId(item["id"]) || seen.has(item["id"])) throw new GrowthDataError("invalid_response");
      seen.add(item["id"]);
      continue;
    }
    if (!object(item) || !threadsId(item["id"]) || typeof item["timestamp"] !== "string" ||
      typeof item["permalink"] !== "string" || !/^https:\/\/(?:www\.)?threads\.(?:com|net)\//.test(item["permalink"]) ||
      (item["text"] !== undefined && typeof item["text"] !== "string")) throw new GrowthDataError("invalid_response");
    const publishedAt = Date.parse(item["timestamp"]);
    if (!Number.isFinite(publishedAt) || seen.has(item["id"])) throw new GrowthDataError("invalid_response");
    seen.add(item["id"]);
    if (item["is_reply"] === true || publishedAt < since) continue;
    const result = await api("GET", `${item["id"]}/insights`, { metric: "views,likes,replies,reposts,quotes" });
    if (result.status !== "ok") return result;
    const counts = metrics(result.body, false);
    const draft = metadata.get(item["id"]);
    posts.push({
      id: item["id"], text: item["text"] ?? "", permalink: item["permalink"], publishedAt,
      ...counts, kind: draft?.kind ?? "unknown", style: draft?.style ?? null, theme: draft?.theme ?? null,
      audienceReplies: Math.max(0, counts.replies - (draft?.selfReply ? 1 : 0)),
    });
  }
  return {
    status: "collected",
    snapshot: {
      version: 1, accountId: account.id, username: me.body["username"], capturedAt, since,
      followers: total(metric(metricRows(followers.body), "followers_count")),
      account: metrics(week.body, true), posts,
      ...(linkClicks === undefined ? {} : { linkClicks }),
      hasMorePosts,
    },
  };
}
