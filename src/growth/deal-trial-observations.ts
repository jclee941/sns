import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { kstDay } from "../config/kst";
import { DEAL_HEADLINE_TRIAL_END, DEAL_HEADLINE_TRIAL_START, dealHeadlineProduct, isDealHeadlineVariant,
  type DealHeadlineVariant } from "../content/deal-headline";
import { affiliateUrlValid } from "../content/deal-source";
import { readStoredDrafts, type StoredDraft } from "../content/draft-storage";
import { publishedDealLinks } from "./deal-link-evidence";
import { isRecord as object, threadsId } from "../config/record";
import { AGED_TOLERANCE_MS } from "./growth-state";
import { GrowthDataError, type GrowthLinkClick, type GrowthSnapshot } from "./growth";

const DAY = 86_400_000;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const trialDay = (ms: number): boolean => kstDay(ms) >= DEAL_HEADLINE_TRIAL_START && kstDay(ms) <= DEAL_HEADLINE_TRIAL_END;
const distance = (at: number, publishedAt: number): number => Math.abs(at - publishedAt - DAY);

interface TrialPost {
  readonly postId: string;
  readonly permalink: string;
  readonly publishedAt: number;
  readonly variant: DealHeadlineVariant;
  readonly url: string | null;
}

export interface DealTrialObservation extends TrialPost {
  readonly source: "graph";
  readonly capturedAt: number | null;
  readonly views: number | null;
  readonly clicks: number | null;
}

interface Sample extends TrialPost {
  readonly source: "graph";
  readonly capturedAt: number;
  readonly views: number;
  readonly clicks: number | null;
}

type TrialClicks = (window: { since: string; until: string }) => Promise<readonly GrowthLinkClick[] | undefined>;

async function trialPosts(dataDir: string, accountId: string, at = Infinity, preloadedDrafts?: readonly StoredDraft[]): Promise<TrialPost[]> {
  const posts = await publishedDealLinks(preloadedDrafts ?? await readStoredDrafts(dataDir), dataDir, accountId, at,
    (publishedAt, variant) => trialDay(publishedAt) && isDealHeadlineVariant(variant));
  return posts.flatMap(({ postId, permalink, publishedAt, variant, products, pinned }) => {
    if (!isDealHeadlineVariant(variant)) return [];
    const url = dealHeadlineProduct(products)?.affiliateUrl;
    return [{ postId, permalink, publishedAt, variant, url: url && pinned.includes(url) ? url : null }];
  });
}

function sample(value: unknown): value is Sample {
  return object(value) && value.source === "graph" && threadsId(value.postId) &&
    typeof value.permalink === "string" && isDealHeadlineVariant(value.variant) &&
    count(value.publishedAt) && value.publishedAt <= 8.64e15 - DAY && trialDay(value.publishedAt) &&
    count(value.capturedAt) && distance(value.capturedAt, value.publishedAt) <= AGED_TOLERANCE_MS &&
    count(value.views) && (value.url === null || affiliateUrlValid(value.url)) &&
    (value.clicks === null || value.url !== null && count(value.clicks));
}

function ledgerPath(dataDir: string, accountId: string): string {
  if (!threadsId(accountId)) throw new GrowthDataError("invalid_state");
  return join(dataDir, `deal-headline-observations-${accountId}.json`);
}

async function samples(path: string, accountId: string): Promise<Sample[]> {
  let value: unknown;
  try { value = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  if (!object(value) || value.version !== 1 || value.accountId !== accountId || !Array.isArray(value.posts) ||
    !value.posts.every(sample) || new Set(value.posts.map(row => row.postId)).size !== value.posts.length)
    throw new GrowthDataError("invalid_state");
  return value.posts;
}

export async function readDealTrialObservations(dataDir: string, accountId: string): Promise<readonly DealTrialObservation[]> {
  const [rows, posts] = await Promise.all([samples(ledgerPath(dataDir, accountId), accountId), trialPosts(dataDir, accountId)]);
  return posts.map(post => {
    const row = rows.find(item => item.postId === post.postId && item.publishedAt === post.publishedAt &&
      item.permalink === post.permalink && item.variant === post.variant);
    return { ...post, source: "graph", capturedAt: row?.capturedAt ?? null, views: row?.views ?? null,
      clicks: row?.url === post.url ? row?.clicks ?? null : null };
  });
}

/** Scheduled growth holds growth.lock. Both counts use the same capture; Graph clicks are account URL totals for the
 * requested publication-to-capture window (whole Graph seconds), and the provider reports them with period=day. */
export async function recordDealTrialObservations(
  snapshot: GrowthSnapshot, dataDir: string, clicks: TrialClicks, preloadedDrafts?: readonly StoredDraft[],
): Promise<void> {
  const { accountId, capturedAt } = snapshot;
  if (kstDay(capturedAt - DAY + AGED_TOLERANCE_MS) < DEAL_HEADLINE_TRIAL_START ||
    kstDay(capturedAt - DAY - AGED_TOLERANCE_MS) > DEAL_HEADLINE_TRIAL_END) return;
  const path = ledgerPath(dataDir, accountId), posts = await trialPosts(dataDir, accountId, capturedAt, preloadedDrafts);
  const rows = new Map((await samples(path, accountId)).map(row => [row.postId, row]));
  const postsById = new Map<string, GrowthSnapshot["posts"][number][]>();
  for (const item of snapshot.posts) {
    const bucket = postsById.get(item.id);
    if (bucket) bucket.push(item);
    else postsById.set(item.id, [item]);
  }
  let changed = false;
  for (const post of posts) {
    if (post.variant !== "A" && post.variant !== "B") continue;
    const ageDistance = distance(capturedAt, post.publishedAt), prior = rows.get(post.postId);
    if (ageDistance > AGED_TOLERANCE_MS || prior && prior.clicks !== null && distance(prior.capturedAt, prior.publishedAt) <= ageDistance) continue;
    const matches = (postsById.get(post.postId) ?? []).filter(item => item.permalink === post.permalink &&
      item.publishedAt === post.publishedAt);
    const graph = matches[0];
    if (matches.length !== 1 || !graph || !count(graph.views)) continue;
    const reusedInFeed = post.url !== null && snapshot.posts.some(item => item.id !== post.postId &&
      (item.text.match(/https?:\/\/[^\s<>]+/gu) ?? []).some(link => link === post.url));
    const links = post.url === null || reusedInFeed ? [] : await clicks({ since: String(Math.ceil(post.publishedAt / 1000)),
      until: String(Math.floor(capturedAt / 1000)) });
    const exact = links?.filter(link => link.url === post.url);
    const measured = exact?.length === 1 && count(exact[0]?.clicks) ? exact[0].clicks : null;
    // Prefer a complete pair within the declared age band, then the smallest distance to 24 hours.
    if (prior && measured === null &&
      (prior.clicks !== null || distance(prior.capturedAt, prior.publishedAt) <= ageDistance)) continue;
    rows.set(post.postId, { ...post, capturedAt, source: "graph", views: graph.views, clicks: measured });
    changed = true;
  }
  if (changed) await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, posts: [...rows.values()] }) + "\n",
    { sync: "file+dir" });
}
