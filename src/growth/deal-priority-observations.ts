import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { KST_OFFSET_MS, kstDay } from "../config/kst";
import { historicalDealPriorityArm, type DealPriorityArm } from "../content/deal-priority";
import { readStoredDrafts, type StoredDraft } from "../content/draft-storage";
import { isRecord as object, threadsId } from "../config/record";
import { publishedDealLinks } from "./deal-link-evidence";
import { matchedDealRows } from "./deal-performance";
import { GrowthDataError, type GrowthSnapshot } from "./growth";

const HOUR = 3_600_000;
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const measuredAge = (at: number, publication: number) => at - publication >= 24 * HOUR && at - publication < 30 * HOUR;
const publishedArm = (at: number) => new Date(at + KST_OFFSET_MS).getUTCHours() === 16 ? historicalDealPriorityArm(at, 2) : undefined;

interface Observation {
  readonly postId: string;
  readonly publishedAt: number;
  readonly capturedAt: number;
  readonly pinProof: string;
  readonly arm: DealPriorityArm;
  readonly views: number;
  readonly clicks: number;
}
function valid(value: unknown): value is Observation {
  return object(value) && threadsId(value.postId) && count(value.publishedAt) && count(value.capturedAt) &&
    measuredAge(value.capturedAt, value.publishedAt) && (value.arm === "focus" || value.arm === "standard") &&
    value.arm === publishedArm(value.publishedAt) && typeof value.pinProof === "string" && /^[a-f0-9]{64}$/u.test(value.pinProof) &&
    count(value.views) && value.views > 0 && count(value.clicks);
}
function pathFor(dir: string, accountId: string) {
  if (!threadsId(accountId)) throw new GrowthDataError("invalid_state");
  return join(dir, `deal-priority-observations-${accountId}.json`);
}
async function load(dir: string, accountId: string): Promise<Observation[]> {
  let value: unknown;
  try { value = JSON.parse(await readFile(pathFor(dir, accountId), "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  if (!object(value) || value.version !== 1 || value.source !== "graph" || value.accountId !== accountId ||
    !Array.isArray(value.posts) || !value.posts.every(valid) ||
    new Set(value.posts.map(p => p.postId)).size !== value.posts.length ||
    new Set(value.posts.map(p => kstDay(p.publishedAt))).size !== value.posts.length) throw new GrowthDataError("invalid_state");
  return value.posts;
}

/** growth.lock serializes captures. Keep the first complete pair from the same six-hour observation band per KST day. */
export async function recordDealPriorityObservations(snapshot: GrowthSnapshot, dir: string, preloadedDrafts?: readonly StoredDraft[]) {
  const { capturedAt, accountId } = snapshot;
  if (!snapshot.linkClicks?.length || !snapshot.posts.some(p => measuredAge(capturedAt, p.publishedAt) && publishedArm(p.publishedAt))) return;
  const matched = await matchedDealRows(snapshot, dir, preloadedDrafts ?? await readStoredDrafts(dir));
  const observed = matched.filter(({ deal }) => deal.priorityArm && deal.pinProof && measuredAge(capturedAt, deal.publishedAt) &&
    deal.priorityArm === publishedArm(deal.publishedAt));
  // All eligible posts in this age band are from the same slot. Multiple matches mean an ambiguous allocation.
  if (observed.length !== 1) return;
  const { deal, views, clicks } = observed[0]!;
  const posts = await load(dir, accountId);
  if (posts.some(row => row.postId === deal.postId || kstDay(row.publishedAt) === kstDay(deal.publishedAt))) return;
  posts.push({ postId: deal.postId, publishedAt: deal.publishedAt, capturedAt, pinProof: deal.pinProof!, arm: deal.priorityArm!, views, clicks });
  await writeFileAtomic(pathFor(dir, accountId), JSON.stringify({ version: 1, source: "graph", accountId, posts }) + "\n",
    { sync: "file+dir" });
}

export async function readDealPriorityObservations(dir: string, accountId: string, now: number) {
  const rows = (await load(dir, accountId)).filter(row => row.capturedAt <= now);
  if (!rows.length) return [];
  const current = await publishedDealLinks(await readStoredDrafts(dir), dir, accountId, now,
    at => rows.some(row => row.publishedAt === at));
  return rows.filter(row => current.some(p => p.postId === row.postId && p.publishedAt === row.publishedAt &&
    p.priorityArm === row.arm && p.pinProof === row.pinProof && p.pinned.length === 1));
}
