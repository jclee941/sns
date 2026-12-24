import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import { isRecord as object, threadsId } from "../config/record";
import { readStoredDrafts, type StoredDraft } from "../content/draft-storage";
import { isTrendCategory, type CardPerformanceWeights, type TrendCategory } from "../content/card-news-trends";
export type { CardPerformanceWeights } from "../content/card-news-trends";
import { isCardCoverHook, type CardCoverHook } from "../content/card-news-policy";
import { GrowthDataError, type GrowthSnapshot } from "./growth";

const DAY = 86_400_000;
interface Totals { posts: number; views: number; likes: number; replies: number; reposts: number }
export interface CardPerformance {
  readonly version: 1;
  readonly source: "graph";
  readonly accountId: string;
  readonly username: string;
  readonly capturedAt: number;
  readonly categories: readonly {
    readonly category: TrendCategory; readonly posts: number; readonly views: number;
    readonly likes: number; readonly replies: number; readonly reposts: number;
  }[];
  /** Cover-hook experiment groups; cards stored before the experiment carry no cover hook and are left out. */
  readonly coverHooks: readonly ({ readonly coverHook: CardCoverHook } & Readonly<Totals>)[];
}
const add = (group: Totals, post: GrowthSnapshot["posts"][number]) => {
  group.posts++; group.views += post.views; group.likes += post.likes;
  group.replies += post.audienceReplies; group.reposts += post.reposts;
};
const usernameKey = (username: string) => {
  const key = username.replace(/^@/u, "").toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/u.test(key)) throw new GrowthDataError("invalid_state");
  return key;
};
const pathFor = (dataDir: string, accountId: string) => {
  if (!threadsId(accountId)) throw new GrowthDataError("invalid_state");
  return join(dataDir, `card-performance-${accountId}.json`);
};
const legacyPathFor = (dataDir: string, username: string) => join(dataDir, `card-performance-${usernameKey(username)}.json`);

/** Exact published draft receipts join Graph observations; absent insights never become zero observations. */
export async function cardPerformance(snapshot: GrowthSnapshot, dataDir: string, preloadedDrafts?: readonly StoredDraft[]): Promise<CardPerformance> {
  const categories = new Map<TrendCategory, { category: TrendCategory } & Totals>();
  const coverHooks = new Map<CardCoverHook, { coverHook: CardCoverHook } & Totals>();
  const drafts = preloadedDrafts ?? await readStoredDrafts(dataDir), seen = new Set<string>();
  const draftsByPost = new Map<string, Record<string, unknown>>();
  for (const { value } of drafts) {
    if (!object(value) || value.normalTheme !== "card-news" || typeof value.mainId !== "string" || typeof value.mainPermalink !== "string") continue;
    const key = `${value.mainId}\0${value.mainPermalink}`;
    if (!draftsByPost.has(key)) draftsByPost.set(key, value);
  }
  for (const post of snapshot.posts) {
    if (snapshot.capturedAt - post.publishedAt < DAY || post.views < 50 || seen.has(post.id)) continue;
    const draft = draftsByPost.get(`${post.id}\0${post.permalink}`);
    if (!object(draft) || draft.kind !== "normal" || draft.status !== "published" ||
      !object(draft.ownerReview) || !object(draft.ownerReview.account) ||
      draft.ownerReview.account.namespace !== "app" ||
      // The numeric account ID binds the receipt; a renamed handle keeps its earlier cards.
      draft.ownerReview.account.id !== snapshot.accountId ||
      !object(draft.cardCandidate) || !isTrendCategory(draft.cardCandidate.category)) continue;
    seen.add(post.id);
    const category = draft.cardCandidate.category;
    const group = categories.get(category) ?? { category, posts: 0, views: 0, likes: 0, replies: 0, reposts: 0 };
    add(group, post);
    categories.set(category, group);
    const coverHook = draft.cardCandidate.coverHook;
    if (!isCardCoverHook(coverHook)) continue;
    const hookGroup = coverHooks.get(coverHook) ?? { coverHook, posts: 0, views: 0, likes: 0, replies: 0, reposts: 0 };
    add(hookGroup, post);
    coverHooks.set(coverHook, hookGroup);
  }
  return { version: 1, source: "graph", accountId: snapshot.accountId, username: usernameKey(snapshot.username),
    capturedAt: snapshot.capturedAt, categories: [...categories.values()].sort((a, b) => a.category.localeCompare(b.category)),
    coverHooks: [...coverHooks.values()].sort((a, b) => a.coverHook.localeCompare(b.coverHook)) };
}

/** Called by the existing read-only Graph collector under its growth flock, after its checkpoint succeeds. */
export async function recordCardPerformance(snapshot: GrowthSnapshot, dataDir: string, preloadedDrafts?: readonly StoredDraft[]): Promise<void> {
  const value = await cardPerformance(snapshot, dataDir, preloadedDrafts), path = pathFor(dataDir, value.accountId);
  await mkdir(dataDir, { recursive: true });
  await writeFileAtomic(path, JSON.stringify(value) + "\n");
}

/** At least three mature, viewed cards; a bounded 10% bonus can only reorder nearby search demand.
 * The seven-day freshness limit matches the existing collector's observation window. */
export async function readCardPerformance(dataDir: string, accountId: string, username: string, now: number): Promise<CardPerformanceWeights> {
  if (!threadsId(accountId)) throw new GrowthDataError("invalid_state");
  let value: unknown;
  try { value = JSON.parse(await readFile(pathFor(dataDir, accountId), "utf8")); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    try { value = JSON.parse(await readFile(legacyPathFor(dataDir, username), "utf8")); }
    catch (legacyError) {
      if (legacyError instanceof Error && "code" in legacyError && legacyError.code === "ENOENT") return {};
      throw legacyError;
    }
  }
  const invalid = (): never => { throw new GrowthDataError("invalid_state"); };
  if (!object(value) || value.version !== 1 || value.source !== "graph" || !threadsId(value.accountId) ||
    value.accountId !== accountId || typeof value.username !== "string" || usernameKey(value.username) !== value.username ||
    !Number.isSafeInteger(value.capturedAt) ||
    typeof value.capturedAt !== "number" || value.capturedAt > now || !Array.isArray(value.categories)) return invalid();
  const weights: Partial<Record<TrendCategory, number>> = {}, seen = new Set<TrendCategory>();
  for (const row of value.categories) {
    if (!object(row) || !isTrendCategory(row.category) || seen.has(row.category) ||
      !["posts", "views", "likes", "replies", "reposts"].every(key =>
        typeof row[key] === "number" && Number.isSafeInteger(row[key]) && row[key] >= 0)) return invalid();
    seen.add(row.category);
    const { posts, views, likes, replies, reposts } = row as {
      posts: number; views: number; likes: number; replies: number; reposts: number;
    };
    if (posts >= 3 && views >= posts * 50)
      weights[row.category] = 1 + Math.min(0.1, (likes + 3 * replies + 2 * reposts) / views);
  }
  return now - value.capturedAt > 7 * DAY ? {} : weights;
}
