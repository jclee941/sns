// Published Coupang deal posts' Graph counts per KST publication day, optionally joined with that day's account-wide Partners row.
// Same receipt + observation join as card-performance.ts; an absent count or revenue row stays absent, never 0.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEAL_THEME } from "../content/deal-source";
import { ownerDeleted } from "../content/publication-absence";
import { readStoredDrafts, type StoredDraft } from "../content/draft-storage";
import { kstDay } from "../config/kst";
import { isRecord as object, threadsId } from "../config/record";
import type { DealRevenueDay } from "./deal-revenue";
import { GrowthDataError, parseLinkClicks, type GrowthPost, type GrowthSnapshot } from "./growth";
import { publishedDealLinks } from "./deal-link-evidence";

const DAY = 86_400_000;
export interface DealPerformanceDay {
  readonly day: string;
  readonly posts: number; readonly views: number; readonly likes: number; readonly replies: number; readonly reposts: number;
  /** Account-wide Partners report row for the same KST day; not revenue attributed to these posts. */
  readonly revenue: DealRevenueDay | null;
}
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Exact published, not owner-deleted deal receipts of this account join mature (>= 24 h) Graph observations. */
export async function dealPerformance(
  snapshot: GrowthSnapshot, dataDir: string, revenue: readonly DealRevenueDay[] = [],
): Promise<readonly DealPerformanceDay[]> {
  return groupByDay(snapshot, await readStoredDrafts(dataDir), revenue);
}

function groupByDay(snapshot: GrowthSnapshot, drafts: readonly StoredDraft[], revenue: readonly DealRevenueDay[]) {
  const days = new Map<string, { posts: number; views: number; likes: number; replies: number; reposts: number }>();
  const seen = new Set<string>();
  const draftsByPost = new Map<string, Record<string, unknown>>();
  for (const { value } of drafts) {
    if (!object(value) || value.normalTheme !== DEAL_THEME || typeof value.mainId !== "string" || typeof value.mainPermalink !== "string") continue;
    const key = `${value.mainId}\0${value.mainPermalink}`;
    if (!draftsByPost.has(key)) draftsByPost.set(key, value);
  }
  const revenueByDay = new Map<string, DealRevenueDay>();
  for (const row of revenue) {
    if (!revenueByDay.has(row.day)) revenueByDay.set(row.day, row);
  }
  for (const post of snapshot.posts) {
    if (snapshot.capturedAt - post.publishedAt < DAY || seen.has(post.id) ||
      !count(post.views) || !count(post.likes) || !count(post.audienceReplies) || !count(post.reposts)) continue;
    const draft = draftsByPost.get(`${post.id}\0${post.permalink}`);
    if (!object(draft) || draft.kind !== "normal" || draft.status !== "published" || ownerDeleted(draft) ||
      !object(draft.ownerReview) || !object(draft.ownerReview.account) ||
      draft.ownerReview.account.namespace !== "app" || draft.ownerReview.account.id !== snapshot.accountId) continue;
    seen.add(post.id);
    const day = kstDay(post.publishedAt);
    const group = days.get(day) ?? { posts: 0, views: 0, likes: 0, replies: 0, reposts: 0 };
    group.posts++; group.views += post.views; group.likes += post.likes;
    group.replies += post.audienceReplies; group.reposts += post.reposts;
    days.set(day, group);
  }
  return [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, group]) =>
    ({ day, ...group, revenue: revenueByDay.get(day) ?? null }));
}

async function checkpoint(dataDir: string, accountId: string): Promise<GrowthSnapshot | null> {
  if (!threadsId(accountId)) throw new GrowthDataError("invalid_state");
  let value: unknown;
  try { value = JSON.parse(await readFile(join(dataDir, `growth-posts-${accountId}.json`), "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!object(value) || value.accountId !== accountId || !Number.isSafeInteger(value.capturedAt) || !Array.isArray(value.posts))
    throw new GrowthDataError("invalid_state");
  const posts = value.posts.filter((post: unknown): post is GrowthPost => object(post) && typeof post.id === "string" &&
    typeof post.permalink === "string" && Number.isSafeInteger(post.publishedAt));
  return { ...(value as unknown as GrowthSnapshot), posts };
}

export async function readDealPerformance(
  dataDir: string, accountId: string, revenue: readonly DealRevenueDay[] = [],
): Promise<readonly DealPerformanceDay[]> {
  const snapshot = await checkpoint(dataDir, accountId);
  return snapshot ? dealPerformance(snapshot, dataDir, revenue) : [];
}

/** Both counts must describe the same posts at the same Graph capture. A missing URL is never a measured zero. */
export async function matchedDealRows(snapshot: GrowthSnapshot, dataDir: string, drafts: readonly StoredDraft[]) {
  const rows = parseLinkClicks(snapshot.linkClicks, "state");
  if (!rows?.length || snapshot.capturedAt - snapshot.since !== 7 * DAY) return [];
  const clicksByUrl = new Map(rows.map(row => [row.url, row.clicks]));
  const eligible = await publishedDealLinks(drafts, dataDir, snapshot.accountId, snapshot.capturedAt,
    at => at >= snapshot.since && snapshot.capturedAt - at >= DAY);
  const postsById = new Map<string, GrowthPost[]>();
  for (const post of snapshot.posts) {
    const bucket = postsById.get(post.id);
    if (bucket) bucket.push(post);
    else postsById.set(post.id, [post]);
  }
  const matched = [];
  for (const deal of eligible) {
    const matches = postsById.get(deal.postId) ?? [];
    const post = matches[0];
    if (!post || matches.length !== 1 || post.permalink !== deal.permalink || post.publishedAt !== deal.publishedAt ||
      !count(post.views) || post.views === 0 || deal.products.length === 0) continue;
    const urls = deal.products.map(p => p.affiliateUrl);
    if (urls.some(url => !deal.pinned.includes(url) || !clicksByUrl.has(url))) continue;
    if (snapshot.posts.some(other => other.id !== post.id && typeof other.text === "string" &&
      (other.text.match(/https?:\/\/[^\s<>]+/gu) ?? []).some(url => urls.includes(url)))) continue;
    matched.push({ deal, views: post.views, clicks: urls.reduce((sum, url) => sum + clicksByUrl.get(url)!, 0),
      ...(count(post.audienceReplies) ? { audienceReplies: post.audienceReplies } : {}) });
  }
  return matched;
}

export function dealClickTotals(rows: readonly { views: number; clicks: number }[]) {
  if (!rows.length) return null;
  return { posts: rows.length, views: rows.reduce((n, row) => n + row.views, 0), clicks: rows.reduce((n, row) => n + row.clicks, 0) };
}

export async function readDealEngagement(dataDir: string, accountId: string, capturedAt?: number) {
  const snapshot = await checkpoint(dataDir, accountId);
  if (!snapshot) return { days: [], matched: null, linkFirst: null };
  const drafts = await readStoredDrafts(dataDir);
  const days = groupByDay(snapshot, drafts, []);
  const rows = snapshot.capturedAt === capturedAt ? await matchedDealRows(snapshot, dataDir, drafts) : [];
  return { days, matched: dealClickTotals(rows), linkFirst: dealClickTotals(rows.filter(row => row.deal.linkFirst)) };
}
