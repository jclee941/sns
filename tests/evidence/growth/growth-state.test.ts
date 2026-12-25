import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectGrowth, MAX_THREADS_PAGES } from "../../../src/growth/growth";
import type { GrowthSnapshot } from "../../../src/growth/growth";
import { createGrowthStore } from "../../../src/growth/growth-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000, ID = "70007";
// Store admission compares with the system clock, pinned to NOW, so samples sit in the past relative to it.
const NOW = 1_793_548_800_000;
const START = Math.floor((NOW - 40 * DAY + 9 * 3_600_000) / DAY) * DAY - 9 * 3_600_000;
let dir: string;
beforeEach(async () => { setSystemTime(NOW); dir = await createTempDir("growth-"); });
afterEach(async () => { setSystemTime(); await removeTempDir(dir); });
const zero = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };
const sample = (capturedAt: number, followers: number): GrowthSnapshot => ({
  version: 1, accountId: ID, username: "eunji", capturedAt, since: capturedAt - 7 * DAY, followers,
  account: zero, posts: [], hasMorePosts: false });

test("same-KST-day samples are all observed while daily keeps one", async () => {
  const store = createGrowthStore(dir, ID);
  await store.record(sample(START + 3_600_000, 10));
  const state = await store.record(sample(START + 7 * 3_600_000, 12));
  expect(state.daily).toHaveLength(1);
  expect(state.daily[0]?.followers).toBe(12);
  expect(state.observations).toEqual([
    { capturedAt: START + 3_600_000, followers: 10, source: "graph" },
    { capturedAt: START + 7 * 3_600_000, followers: 12, source: "graph" }]);
  expect(state.netFollowers).toBe(2);
  expect((await store.read()).observations).toEqual(state.observations);
});

test("a repeated capturedAt is not duplicated", async () => {
  const store = createGrowthStore(dir, ID);
  await store.record(sample(START, 10));
  expect((await store.record(sample(START, 11))).observations).toHaveLength(1);
});

test("observations older than 30 days from the newest sample are pruned", async () => {
  const store = createGrowthStore(dir, ID);
  await store.record(sample(START, 10));
  await store.record(sample(START + 10 * DAY, 11));
  const state = await store.record(sample(START + 31 * DAY, 12));
  expect(state.observations?.map(o => o.capturedAt)).toEqual([START + 10 * DAY, START + 31 * DAY]);
});

test("state written before observations existed still parses and stays empty", async () => {
  const store = createGrowthStore(dir, ID);
  await store.record(sample(START, 10));
  const path = join(dir, `growth-${ID}.json`), raw = JSON.parse(await readFile(path, "utf8"));
  delete raw.observations;
  await writeFile(path, JSON.stringify(raw));
  const old = await store.read();
  expect(old.observations ?? []).toEqual([]);
  expect(old.daily).toHaveLength(1);
  expect(old.latest).not.toHaveProperty("linkClicks");
  expect(old.daily[0]).not.toHaveProperty("linkClicks");
  const next = await store.record(sample(START + 3_600_000, 11));
  expect(next.observations).toEqual([{ capturedAt: START + 3_600_000, followers: 11, source: "graph" }]);
});

type Page = { ids: string[]; replies?: string[]; old?: string[]; next: string | null };
function graph(pages: Record<string, Page>, now: number, calls: string[] = [],
  clickResponse = (_url: URL) => Response.json({ data: [] }),
  seenThreadsUrls: URL[] = [], insightIds: string[] = []) {
  const series = (name: string, value: number) => ({ name, values: [{ value }], total_value: { value } });
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url), path = url.pathname.replace("/v1.0/", "");
    const json = (body: unknown) => Response.json(body);
    if (path === "me") return json({ id: ID, username: "eunji" });
    if (path === `${ID}/threads_insights`) {
      if (url.searchParams.get("metric") === "followers_count") return json({ data: [{ name: "followers_count", total_value: { value: 42 } }] });
      if (url.searchParams.get("metric") === "clicks") return clickResponse(url);
      return json({ data: ["views", "likes", "replies", "reposts", "quotes"].map(n => series(n, 1)) });
    }
    if (path === `${ID}/threads`) {
      seenThreadsUrls.push(url);
      const after = url.searchParams.get("after") ?? "";
      calls.push(after);
      const page = pages[after];
      if (!page) return new Response("{}", { status: 500 });
      const row = (id: string, at: number, isReply = false) => ({ id, text: "t", timestamp: new Date(at).toISOString(),
        permalink: `https://www.threads.com/@eunji/post/${id}`, media_type: "TEXT_POST", is_reply: isReply });
      return json({
        data: [
          ...page.ids.map(id => row(id, now - 3_600_000, false)),
          ...(page.replies ?? []).map(id => row(id, now - 3_600_000, true)),
          ...(page.old ?? []).map(id => row(id, now - 20 * DAY, false)),
        ],
        ...(page.next ? { paging: { next: "https://graph.threads.com/next", cursors: { after: page.next } } } : {}),
      });
    }
    if (path.endsWith("/insights")) {
      insightIds.push(path.slice(0, -"/insights".length));
      return json({ data: ["views", "likes", "replies", "reposts", "quotes"].map(n => series(n, 1)) });
    }
    return new Response("{}", { status: 404 });
  };
  return fetch;
}
const collect = (fetch: (r: Request) => Promise<Response>, now: number) =>
  collectGrowth({ account: { id: ID, token: "token" }, dataDir: dir, fetch, now: () => now });

const links = [
  { link_url: "https://link.coupang.com/a/first", value: 0 },
  { link_url: "https://link.coupang.com/a/second", value: 4 },
];
const clicksBody = (values: unknown) => ({ data: [{ name: "clicks", period: "day", link_total_values: values }] });

test("one 7-day Graph clicks insight is saved in the growth checkpoint", async () => {
  const requests: URL[] = [];
  const result = await collect(graph({ "": { ids: [], next: null } }, START, [], url => {
    requests.push(url);
    return Response.json(clicksBody(links));
  }), START);
  if (result.status !== "collected") throw new Error(result.status);
  expect(requests.map(url => [url.searchParams.get("since"), url.searchParams.get("until")])).toEqual([
    [String((START - 7 * DAY) / 1000), String(START / 1000)],
  ]);
  await createGrowthStore(dir, ID).record(result.snapshot);
  const state = await createGrowthStore(dir, ID).read();
  expect(state.latest?.linkClicks).toEqual([
    { url: "https://link.coupang.com/a/first", clicks: 0 },
    { url: "https://link.coupang.com/a/second", clicks: 4 },
  ]);
});

test.each([
  ["network failure", () => { throw new Error("fixture network failure"); }],
  ["refusal", () => Response.json({ error: { code: 200 } }, { status: 403 })],
  ["missing clicks row", () => Response.json({ data: [] })],
  ["missing list", () => Response.json(clicksBody(undefined))],
  ["duplicate link", () => Response.json(clicksBody([...links, links[0]]))],
  ["non-HTTPS link", () => Response.json(clicksBody([{ link_url: "http://example.test/path", value: 1 }]))],
  ["overlong URL", () => Response.json(clicksBody([{ link_url: `https://example.test/${"x".repeat(2048)}`, value: 1 }]))],
  ["unsafe count", () => Response.json(clicksBody([{ link_url: "https://example.test/path", value: 2 ** 53 }]))],
  ["negative count", () => Response.json(clicksBody([{ link_url: "https://example.test/path", value: -1 }]))],
  ["oversized list", () => Response.json(clicksBody(Array.from({ length: 501 }, (_, i) =>
    ({ link_url: `https://example.test/${i}`, value: 1 }))))],
] as const)("growth still collects without link clicks after %s", async (_label, clickResponse) => {
  const result = await collect(graph({ "": { ids: [], next: null } }, START, [], clickResponse), START);
  if (result.status !== "collected") throw new Error(result.status);
  expect(result.snapshot).not.toHaveProperty("linkClicks");
});

test("Graph pages are followed, deduplicated and stop at the 7-day window", async () => {
  const now = START + 20 * DAY, calls: string[] = [];
  const result = await collect(graph({
    "": { ids: ["1001", "1002"], next: "c1" },
    c1: { ids: ["1002", "1003"], next: "c2" },
    c2: { ids: [], old: ["1004"], next: "c3" },
  }, now, calls), now);
  if (result.status !== "collected") throw new Error(result.status);
  expect(calls).toEqual(["", "c1", "c2"]);
  expect(result.snapshot.posts.map(p => p.id)).toEqual(["1001", "1002", "1003"]);
  expect(result.snapshot.hasMorePosts).toBe(false);
});

test("the 25-page cap keeps hasMorePosts true and passes since on every threads page", async () => {
  const now = START + 20 * DAY, calls: string[] = [], pages: Record<string, Page> = {}, threadsUrls: URL[] = [];
  for (let i = 0; i < MAX_THREADS_PAGES + 3; i++) pages[i ? `c${i}` : ""] = { ids: [String(2000 + i)], next: `c${i + 1}` };
  const result = await collect(graph(pages, now, calls, undefined, threadsUrls), now);
  if (result.status !== "collected") throw new Error(result.status);
  expect(calls).toHaveLength(MAX_THREADS_PAGES);
  expect(result.snapshot.posts).toHaveLength(MAX_THREADS_PAGES);
  expect(result.snapshot.hasMorePosts).toBe(true);
  const expectedSince = String(Math.floor((now - 7 * DAY) / 1000));
  expect(threadsUrls.map(url => url.searchParams.get("since"))).toEqual(Array(MAX_THREADS_PAGES).fill(expectedSince));
});

test("own authored posts beyond page 5 within the 7-day window are collected even when early pages are full of replies", async () => {
  const now = START + 20 * DAY, calls: string[] = [], threadsUrls: URL[] = [], insightIds: string[] = [];
  const pages: Record<string, Page> = {
    "": { ids: [], replies: ["9001", "9002"], next: "c1" },
    c1: { ids: [], replies: ["9003", "9004"], next: "c2" },
    c2: { ids: [], replies: ["9005", "9006"], next: "c3" },
    c3: { ids: [], replies: ["9007", "9008"], next: "c4" },
    c4: { ids: [], replies: ["9009", "9010"], next: "c5" },
    c5: { ids: ["5001"], replies: ["9011"], next: "c6" },
    c6: { ids: ["5002", "5003"], replies: ["9012"], next: "c7" },
    c7: { ids: ["5004"], old: ["5005"], next: "c8" },
  };
  const result = await collect(graph(pages, now, calls, undefined, threadsUrls, insightIds), now);
  if (result.status !== "collected") throw new Error(result.status);
  expect(calls).toEqual(["", "c1", "c2", "c3", "c4", "c5", "c6", "c7"]);
  expect(result.snapshot.posts.map(p => p.id)).toEqual(["5001", "5002", "5003", "5004"]);
  expect(insightIds).toEqual(["5001", "5002", "5003", "5004"]);
  expect(result.snapshot.hasMorePosts).toBe(false);
  const expectedSince = String(Math.floor((now - 7 * DAY) / 1000));
  expect(threadsUrls.every(url => url.searchParams.get("since") === expectedSince)).toBe(true);
});

test("repeated cursor stops safely with hasMorePosts true instead of looping", async () => {
  const now = START + 20 * DAY, calls: string[] = [];
  const result = await collect(graph({
    "": { ids: ["6001"], next: "c1" },
    c1: { ids: ["6002"], next: "c1" },
  }, now, calls), now);
  if (result.status !== "collected") throw new Error(result.status);
  expect(calls).toEqual(["", "c1"]);
  expect(result.snapshot.posts.map(p => p.id)).toEqual(["6001", "6002"]);
  expect(result.snapshot.hasMorePosts).toBe(true);
});

test("a final page without next reports complete", async () => {
  const now = START + 20 * DAY;
  const result = await collect(graph({ "": { ids: ["3001"], next: "c1" }, c1: { ids: ["3002"], next: null } }, now), now);
  if (result.status !== "collected") throw new Error(result.status);
  expect(result.snapshot.posts).toHaveLength(2);
  expect(result.snapshot.hasMorePosts).toBe(false);
});

test("a failed sample is not collected and adds no observation", async () => {
  const store = createGrowthStore(dir, ID);
  await store.record(sample(START, 10));
  const result = await collect(async () => new Response("{}", { status: 500 }), START + DAY);
  expect(result.status).not.toBe("collected");
  const after = await store.cooldown(NOW + 60_000);
  expect(after.observations).toEqual([{ capturedAt: START, followers: 10, source: "graph" }]);
  expect(after.latest?.followers).toBe(10);
});
