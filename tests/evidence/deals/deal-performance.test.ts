import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dealPerformance, readDealPerformance } from "../../../src/growth/deal-performance";
import type { DealRevenueDay } from "../../../src/growth/deal-revenue";
import type { GrowthPost, GrowthSnapshot } from "../../../src/growth/growth";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000, ID = "70007", NOW = Date.parse("2026-11-21T12:00:00Z"), directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await removeTempDir(dir); });
const post = (id: string, publishedAt: number, extra: Partial<GrowthPost> = {}): GrowthPost => ({
  id, text: "특가", permalink: `https://www.threads.com/@fixture/post/${id}`, publishedAt, kind: "normal", style: null,
  theme: "coupang-deal", views: 100, likes: 10, replies: 3, audienceReplies: 2, reposts: 1, quotes: 0, ...extra,
});
const sample = (posts: readonly GrowthPost[]): GrowthSnapshot => ({
  version: 1, accountId: ID, username: "fixture", capturedAt: NOW, since: NOW - 7 * DAY,
  followers: 1, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts, hasMorePosts: false,
});
const deleted = { version: 1, at: "2026-11-20T01:00:00.000Z", ownerUserId: "1", ownerText: "삭제", verifiedAt: "2026-11-20T01:01:00.000Z", mediaId: "104" };
async function world(posts: readonly GrowthPost[], overrides: Record<string, Record<string, unknown>> = {}) {
  const dir = await createTempDir("deal-performance-");
  directories.push(dir);
  await mkdir(join(dir, "drafts"));
  for (const p of posts) await writeFile(join(dir, "drafts", `${p.id}.json`), JSON.stringify({
    id: p.id, kind: "normal", normalTheme: "coupang-deal", mainId: p.id, mainPermalink: p.permalink, status: "published",
    ownerReview: { account: { namespace: "app", id: ID, username: "fixture" } }, ...overrides[p.id],
  }));
  return dir;
}

test("mature published deal receipts aggregate per KST publication day and join that day's Partners row", async () => {
  const at19 = Date.parse("2026-11-19T11:00:00Z"), at20 = Date.parse("2026-11-20T11:00:00Z");
  const posts = [post("101", at19), post("102", at20, { views: 250, likes: 20, audienceReplies: 4, reposts: 2 })];
  const dir = await world(posts), row: DealRevenueDay = { day: "2026-11-19", observedAt: NOW, clicks: 12, commission: 340, deal: { clicks: 9, orders: 1, commission: 300 } };
  expect(await dealPerformance(sample(posts), dir, [row])).toEqual([
    { day: "2026-11-19", posts: 1, views: 100, likes: 10, replies: 2, reposts: 1, revenue: row },
    { day: "2026-11-20", posts: 1, views: 250, likes: 20, replies: 4, reposts: 2, revenue: null },
  ]);
});

test("young, deleted, unobserved, foreign-account, card and unreceipted posts cannot create evidence", async () => {
  const old = NOW - 3 * DAY;
  const posts = [post("101", old), post("102", NOW - DAY + 1), post("103", old), post("104", old), post("105", old),
    post("106", old), post("107", old, { views: Number.NaN }), post("108", old)];
  const dir = await world(posts.filter(p => p.id !== "108"), {
    "103": { ownerReview: { account: { namespace: "browser", id: ID, username: "fixture" } } },
    "104": { ownerDeleted: deleted },
    "105": { status: "draft" },
    "106": { normalTheme: "card-news" },
  });
  expect((await dealPerformance(sample(posts), dir)).map(({ day, posts: n, views }) => [day, n, views]))
    .toEqual([[ "2026-11-18", 1, 100 ]]);
});

test("stored Graph checkpoint is read for the account; no checkpoint is no evidence rather than zero", async () => {
  const posts = [post("101", NOW - 2 * DAY)], dir = await world(posts);
  expect(await readDealPerformance(dir, ID)).toEqual([]);
  await writeFile(join(dir, `growth-posts-${ID}.json`), JSON.stringify(sample(posts)));
  expect((await readDealPerformance(dir, ID)).map(({ day, views }) => [day, views])).toEqual([["2026-11-19", 100]]);
  await expect(readDealPerformance(dir, "70008")).resolves.toEqual([]);
});
