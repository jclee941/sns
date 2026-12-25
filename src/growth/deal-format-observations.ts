import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { KST_OFFSET_MS, kstDay } from "../config/kst";
import { historicalDealFormatArm, type DealFormatArm } from "../content/deal-format-trial";
import { readStoredDrafts, type StoredDraft } from "../content/draft-storage";
import { isRecord as object, threadsId } from "../config/record";
import { publishedDealLinks } from "./deal-link-evidence";
import { matchedDealRows } from "./deal-performance";
import { GrowthDataError, type GrowthSnapshot } from "./growth";

const HOUR = 3_600_000;
const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const measuredAge = (at: number, publication: number) => at - publication >= 24 * HOUR && at - publication < 30 * HOUR;
const publishedSlot = (at: number): 1 | 3 | undefined => {
  const hour = new Date(at + KST_OFFSET_MS).getUTCHours();
  return hour === 12 ? 1 : hour === 20 ? 3 : undefined;
};
const publishedArm = (at: number): DealFormatArm | undefined => {
  const slot = publishedSlot(at);
  return slot === undefined ? undefined : historicalDealFormatArm(at, slot);
};

export interface DealFormatObservation {
  readonly postId: string;
  readonly publishedAt: number;
  readonly capturedAt: number;
  readonly pinProof: string;
  readonly slot: 1 | 3;
  readonly arm: DealFormatArm;
  readonly views: number;
  readonly clicks: number;
  readonly audienceReplies?: number;
}
function valid(value: unknown): value is DealFormatObservation {
  return object(value) && threadsId(value.postId) && count(value.publishedAt) && count(value.capturedAt) &&
    measuredAge(value.capturedAt, value.publishedAt) &&
    (value.slot === 1 || value.slot === 3) && value.slot === publishedSlot(value.publishedAt) &&
    (value.arm === "card" || value.arm === "text") && value.arm === historicalDealFormatArm(value.publishedAt, value.slot) &&
    typeof value.pinProof === "string" && /^[a-f0-9]{64}$/u.test(value.pinProof) &&
    count(value.views) && value.views > 0 && count(value.clicks) &&
    (value.audienceReplies === undefined || count(value.audienceReplies));
}
function pathFor(dir: string, accountId: string) {
  if (!threadsId(accountId)) throw new GrowthDataError("invalid_state");
  return join(dir, `deal-format-observations-${accountId}.json`);
}
async function load(dir: string, accountId: string): Promise<DealFormatObservation[]> {
  let value: unknown;
  try { value = JSON.parse(await readFile(pathFor(dir, accountId), "utf8")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  if (!object(value) || value.version !== 1 || value.source !== "graph" || value.accountId !== accountId ||
    !Array.isArray(value.posts) || !value.posts.every(valid) ||
    new Set(value.posts.map(p => p.postId)).size !== value.posts.length ||
    new Set(value.posts.map(p => `${kstDay(p.publishedAt)}:${p.slot}`)).size !== value.posts.length)
    throw new GrowthDataError("invalid_state");
  return value.posts;
}

/** growth.lock serializes captures. Keep the first complete pair from the 24–30 h band per (KST day, slot 1|3). */
export async function recordDealFormatObservations(snapshot: GrowthSnapshot, dir: string, preloadedDrafts?: readonly StoredDraft[]) {
  const { capturedAt, accountId } = snapshot;
  if (!snapshot.linkClicks?.length || !snapshot.posts.some(p => measuredAge(capturedAt, p.publishedAt) && publishedArm(p.publishedAt))) return;
  const matched = await matchedDealRows(snapshot, dir, preloadedDrafts ?? await readStoredDrafts(dir));
  const observed = matched.filter(({ deal }) => deal.formatArm && deal.pinProof && measuredAge(capturedAt, deal.publishedAt) &&
    deal.formatArm === publishedArm(deal.publishedAt));
  // Slots 1 (12:00) and 3 (20:00) are 8 hours apart so their 6-hour observation bands never overlap; multiple matches are ambiguous.
  if (observed.length !== 1) return;
  const { deal, views, clicks, audienceReplies } = observed[0]!;
  const slot = publishedSlot(deal.publishedAt);
  if (slot === undefined) return;
  const posts = await load(dir, accountId);
  if (posts.some(row => row.postId === deal.postId ||
    kstDay(row.publishedAt) === kstDay(deal.publishedAt) && row.slot === slot)) return;
  posts.push({
    postId: deal.postId, publishedAt: deal.publishedAt, capturedAt, pinProof: deal.pinProof!,
    slot, arm: deal.formatArm!, views, clicks,
    ...(audienceReplies === undefined ? {} : { audienceReplies }),
  });
  await writeFileAtomic(pathFor(dir, accountId), JSON.stringify({ version: 1, source: "graph", accountId, posts }) + "\n",
    { sync: "file+dir" });
}

export async function readDealFormatObservations(dir: string, accountId: string, now: number) {
  const rows = (await load(dir, accountId)).filter(row => row.capturedAt <= now);
  if (!rows.length) return [];
  const current = await publishedDealLinks(await readStoredDrafts(dir), dir, accountId, now,
    at => rows.some(row => row.publishedAt === at));
  return rows.filter(row => current.some(p => p.postId === row.postId && p.publishedAt === row.publishedAt &&
    p.formatArm === row.arm && p.pinProof === row.pinProof && p.pinned.length === 1));
}
