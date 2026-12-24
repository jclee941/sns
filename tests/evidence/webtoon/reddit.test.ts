import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { parseRedditTop, redditInspiration } from "../../../src/content/webtoon-reddit";
import { graphWorld } from "../approved-graph/fixture";

const MONDAY = Date.parse("2026-11-23T20:00:00+09:00");
const ATOM = `<feed xmlns="http://www.w3.org/2005/Atom">
  <entry><id>t3_a1</id><title>Cold coffee &amp; a new rule</title>
    <content type="html">&lt;span&gt;submitted by /u/person&lt;/span&gt;&lt;div class="md"&gt;&lt;p&gt;The new rule had an odd loophole.&lt;/p&gt;&lt;/div&gt;</content></entry>
  <entry><id>t3_a2</id><title>Weekly megathread</title><stickied>true</stickied></entry>
  <entry><id>t3_a3</id><title>Marked content</title><category term="nsfw"/></entry>
  <entry><id>t3_a4</id><title>Deleted story</title><content>[removed]</content></entry>
</feed>`;
const json = (rows: readonly Record<string, unknown>[]) => JSON.stringify({ data: { children: rows.map(data => ({ data })) } });

test("Atom keeps the story text but drops the author metadata and marked posts", async () => {
  expect(await parseRedditTop(ATOM)).toEqual([
    { id: "t3_a1", title: "Cold coffee & a new rule", excerpt: "The new rule had an odd loophole." },
  ]);
});

test("JSON excludes provider-flagged posts and bounds the excerpt", async () => {
  const row = { name: "t3_b1", title: "Office story", selftext: "x".repeat(450) };
  expect(await parseRedditTop(json([
    row, { ...row, name: "t3_b2", over_18: true }, { ...row, name: "t3_b3", stickied: true },
    { ...row, name: "t3_b4", removed_by_category: "moderator" },
  ]))).toEqual([{ id: "t3_b1", title: "Office story", excerpt: "x".repeat(400) }]);
});

test("the private cache prevents another fetch on the same KST day", async () => {
  const { dataDir } = await graphWorld();
  let requests = 0;
  const ports = { fetch: async () => { requests++; return new Response(ATOM); } };
  const ids = (items: Awaited<ReturnType<typeof redditInspiration>>) => items.map(item => item.id).sort();
  const first = await redditInspiration({ dataDir, now: MONDAY }, ports);
  const reused = await redditInspiration({ dataDir, now: MONDAY + 60_000 }, ports);
  expect(ids(first)).toEqual(["t3_a1"]);
  expect(ids(reused)).toEqual(ids(first));
  expect(requests).toBe(4);
  expect((await stat(join(dataDir, "webtoon-reddit.json"))).mode & 0o777).toBe(0o600);
});

test("blocked or unreachable feeds leave no inspiration and are not retried that day", async () => {
  const { dataDir } = await graphWorld();
  let requests = 0;
  const ports = { fetch: async () => {
    if (++requests === 1) return new Response(null, { status: 429 });
    throw new TypeError("connection reset");
  } };
  expect(await redditInspiration({ dataDir, now: MONDAY }, ports)).toEqual([]);
  expect(await redditInspiration({ dataDir, now: MONDAY + 60_000 }, ports)).toEqual([]);
  expect(requests).toBe(4);
});
