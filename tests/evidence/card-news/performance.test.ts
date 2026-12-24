import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cardPerformance, readCardPerformance, recordCardPerformance } from "../../../src/growth/card-performance";
import { collectGrowth, type GrowthSnapshot, type GrowthPost } from "../../../src/growth/growth";
import { rankTrends, type SelectedTrend } from "../../../src/content/card-news-trends";
import { TREND, NEWS_NOW } from "./trends-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000, ID = "70007", directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await removeTempDir(dir); });
const post = (id: string, age = 2 * DAY): GrowthPost => ({
  id, text: "카드 소식", permalink: `https://www.threads.com/@fixture/post/${id}`, publishedAt: NEWS_NOW - age,
  kind: "normal", style: null, theme: "card-news", views: 100, likes: 10, replies: 2,
  audienceReplies: 1, reposts: 1, quotes: 0,
});
const sample = (posts: readonly GrowthPost[]): GrowthSnapshot => ({
  version: 1, accountId: ID, username: "fixture", capturedAt: NEWS_NOW, since: NEWS_NOW - 7 * DAY,
  followers: 1, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts, hasMorePosts: false,
});
async function world(posts: readonly GrowthPost[]) {
  const dir = await createTempDir("card-performance-");
  directories.push(dir);
  await mkdir(join(dir, "drafts"));
  for (const p of posts) await writeFile(join(dir, "drafts", `${p.id}.json`), JSON.stringify({
    id: p.id, kind: "normal", normalTheme: "card-news", mainId: p.id, mainPermalink: p.permalink, status: "published",
    ownerReview: { account: { namespace: "app", id: ID, username: "fixture" } },
    cardCandidate: { category: "culture" },
  }));
  return dir;
}
test("three exact mature published cards retain Graph counts and supply only a bounded category bonus", async () => {
  const posts = [post("101"), post("102"), post("103")], dir = await world(posts);
  expect((await cardPerformance(sample(posts), dir)).categories).toEqual([
    { category: "culture", posts: 3, views: 300, likes: 30, replies: 3, reposts: 3 },
  ]);
  await recordCardPerformance(sample(posts), dir);
  expect(JSON.parse(await readFile(join(dir, `card-performance-${ID}.json`), "utf8")).accountId).toBe(ID);
  expect(await readCardPerformance(dir, ID, "@fixture", NEWS_NOW)).toEqual({ culture: 1.1 });
  expect(await readCardPerformance(dir, ID, "fixture", NEWS_NOW + 7 * DAY + 1)).toEqual({});
  expect(await readCardPerformance(dir, ID, "other", NEWS_NOW)).toEqual({ culture: 1.1 });
});
test("legacy handle-keyed record is read only when the account id file is absent", async () => {
  const dir = await world([]), legacy = {
    version: 1, source: "graph", accountId: ID, username: "fixture", capturedAt: NEWS_NOW,
    categories: [{ category: "culture", posts: 3, views: 300, likes: 30, replies: 3, reposts: 3 }],
  };
  await writeFile(join(dir, "card-performance-fixture.json"), JSON.stringify(legacy));
  expect(await readCardPerformance(dir, ID, "fixture", NEWS_NOW)).toEqual({ culture: 1.1 });
  await writeFile(join(dir, `card-performance-${ID}.json`), JSON.stringify({ ...legacy, categories: [] }));
  expect(await readCardPerformance(dir, ID, "fixture", NEWS_NOW)).toEqual({});
});
test("immature, low-view, missing, foreign-account and unconfirmed cards cannot create evidence", async () => {
  const posts = [post("101"), post("102"), post("103", DAY - 1), { ...post("104"), views: 49 }, post("105")];
  const dir = await world(posts);
  await writeFile(join(dir, "drafts", "105.json"), JSON.stringify({
    kind: "normal", normalTheme: "card-news", mainId: "105", mainPermalink: posts[4]!.permalink,
    status: "published", ownerReview: { account: { namespace: "browser", id: ID, username: "fixture" } },
    cardCandidate: { category: "culture" },
  }));
  await recordCardPerformance(sample([...posts, post("106")]), dir);
  expect(await readCardPerformance(dir, ID, "fixture", NEWS_NOW)).toEqual({});
  expect((await cardPerformance(sample(posts), dir)).categories[0]!.posts).toBe(2);
  await recordCardPerformance(sample([]), dir);
  expect(await readCardPerformance(dir, ID, "fixture", NEWS_NOW)).toEqual({});
});
test("feedback can move only similar traffic and never override hard-story or category-variety order", () => {
  const culture: SelectedTrend = { ...TREND, category: "culture", traffic: 1000 };
  const sports: SelectedTrend = { ...TREND, category: "sports", key: "trend:야구", traffic: 1050 };
  expect(rankTrends([sports, culture], [], { culture: 1.1 })[0]).toBe(culture);
  expect(rankTrends([sports, culture], [])[0]).toBe(sports);
  expect(rankTrends([{ ...sports, traffic: 1200 }, culture], [], { culture: 1.1 })[0]!.category).toBe("sports");
  expect(rankTrends([sports, culture], ["day-category:culture"], { culture: 1.1 })[0]).toBe(sports);
  expect(rankTrends([sports, { ...culture, title: "기업 가스터빈 실적" }], [], { culture: 1.1 })[0]).toBe(sports);
});
test("existing Graph collector reads the published card insight endpoint before feedback persistence", async () => {
  const posts = [post("101"), post("102"), post("103")], dir = await world(posts), calls: string[] = [];
  const metrics = (value: number) => ["views", "likes", "replies", "reposts", "quotes"].map(name =>
    ({ name, values: [{ value: name === "views" ? 100 : value }], total_value: { value } }));
  const collected = await collectGrowth({ account: { id: ID, token: "fixture" }, dataDir: dir, now: () => NEWS_NOW,
    fetch: async request => {
      const url = new URL(request.url), path = url.pathname.replace("/v1.0/", "");
      calls.push(path);
      if (path === "me") return Response.json({ id: ID, username: "fixture" });
      if (path === `${ID}/threads`) return Response.json({ data: posts.map(p => ({
        id: p.id, text: p.text, permalink: p.permalink, timestamp: new Date(p.publishedAt).toISOString(),
      })) });
      if (url.searchParams.get("metric") === "followers_count")
        return Response.json({ data: [{ name: "followers_count", total_value: { value: 1 } }] });
      return Response.json({ data: metrics(1) });
    } });
  expect(collected.status).toBe("collected");
  if (collected.status !== "collected") throw new Error("expected Graph observations");
  await recordCardPerformance(collected.snapshot, dir);
  expect(calls.filter(path => /^\d+\/insights$/u.test(path))).toEqual(["101/insights", "102/insights", "103/insights"]);
  expect(await readCardPerformance(dir, ID, "fixture", NEWS_NOW)).toEqual({ culture: 1.06 });
});
