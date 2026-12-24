import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GrowthPost, GrowthSnapshot } from "../../../src/growth/growth";
import { runGrowthCli } from "../../../src/growth/growth-cli";
import { AGED_TOLERANCE_MS, createGrowthStore } from "../../../src/growth/growth-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000, HOUR = 3_600_000, ID = "70007";
// Store admission compares with the system clock, pinned to NOW; every capture sits before it.
const NOW = 1_793_548_800_000, PUBLISHED = NOW - 6 * DAY;
let dir: string;
beforeEach(async () => { setSystemTime(NOW); dir = await createTempDir("growth-aged-"); });
afterEach(async () => { setSystemTime(); await removeTempDir(dir); });
const zero = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };
const post = (id: string, publishedAt: number, views: number): GrowthPost => ({
  ...zero, views, id, text: "t", permalink: `https://www.threads.com/@eunji/post/${id}`, publishedAt,
  kind: "normal", style: null, theme: null, audienceReplies: 0 });
const capture = (capturedAt: number, posts: readonly GrowthPost[]): GrowthSnapshot => ({
  version: 1, accountId: ID, username: "eunji", capturedAt, since: capturedAt - 7 * DAY, followers: 10,
  account: zero, posts, hasMorePosts: false });
const postsPath = () => join(dir, `growth-posts-${ID}.json`);
const stored = async (): Promise<GrowthSnapshot> => JSON.parse(await readFile(postsPath(), "utf8"));
/** Records one capture of post 1001 at the given age; its view count encodes the age so the kept capture is identifiable. */
const at = (store: ReturnType<typeof createGrowthStore>, hours: number, extra: readonly GrowthPost[] = []) =>
  store.record(capture(PUBLISHED + hours * HOUR, [post("1001", PUBLISHED, hours), ...extra]));

test("the capture closest to 24 h and to 72 h is kept and a further one never replaces it", async () => {
  const store = createGrowthStore(dir, ID);
  await at(store, 19);
  expect((await stored()).posts[0]).not.toHaveProperty("aged");
  await at(store, 22);
  expect((await stored()).posts[0]?.aged?.at24h?.views).toBe(22);
  await at(store, 25);
  await at(store, 27);
  await at(store, 46);
  const day = (await stored()).posts[0]?.aged;
  expect(day?.at24h).toEqual({ ...zero, views: 25, capturedAt: PUBLISHED + 25 * HOUR, source: "graph", audienceReplies: 0 });
  expect(day).not.toHaveProperty("at72h");
  await at(store, 70);
  await at(store, 73);
  await at(store, 74);
  const state = await at(store, 100);
  const aged = (await stored()).posts[0]?.aged;
  expect(aged?.at24h?.capturedAt).toBe(PUBLISHED + 25 * HOUR);
  expect(aged?.at72h).toEqual({ ...zero, views: 73, capturedAt: PUBLISHED + 73 * HOUR, source: "graph", audienceReplies: 0 });
  expect((await stored()).posts[0]?.views).toBe(100);
  expect(state.postObservations).toEqual({ at24h: 1, at72h: 1 });
});

test("a capture outside the tolerance is not an observation and the boundary is inclusive", async () => {
  const store = createGrowthStore(dir, ID), edge = AGED_TOLERANCE_MS / HOUR;
  const state = await at(store, 24 + edge + 1, [post("1002", PUBLISHED + (edge + 1) * HOUR - AGED_TOLERANCE_MS, 7)]);
  const [late, onEdge] = (await stored()).posts;
  expect(late).not.toHaveProperty("aged");
  expect(onEdge?.aged?.at24h?.capturedAt).toBe(PUBLISHED + (24 + edge + 1) * HOUR);
  expect(state.postObservations).toEqual({ at24h: 1, at72h: 0 });
});

test("a checkpoint written before aged observations existed still parses and gains them later", async () => {
  const store = createGrowthStore(dir, ID);
  await at(store, 24);
  const old = await stored();
  await writeFile(postsPath(), JSON.stringify({ ...old, posts: old.posts.map(({ aged: _aged, ...rest }) => rest) }));
  expect((await store.read()).postObservations).toEqual({ at24h: 0, at72h: 0 });
  await at(store, 72);
  const aged = (await stored()).posts[0]?.aged;
  expect(aged).not.toHaveProperty("at24h");
  expect(aged?.at72h?.source).toBe("graph");
  expect((await store.read()).postObservations).toEqual({ at24h: 0, at72h: 1 });
});

test("a malformed aged observation fails closed", async () => {
  const store = createGrowthStore(dir, ID);
  await at(store, 24);
  const saved = await stored();
  await writeFile(postsPath(), JSON.stringify({ ...saved,
    posts: saved.posts.map(p => ({ ...p, aged: { at24h: { ...p.aged?.at24h, source: "browser-ui" } } })) }));
  await expect(store.read()).rejects.toMatchObject({ reason: "invalid_state" });
});

test("status and trend report how many posts hold a 24 h and a 72 h observation", async () => {
  const store = createGrowthStore(dir, ID);
  await at(store, 24);
  await at(store, 72, [post("1002", PUBLISHED + 48 * HOUR, 5), post("1003", PUBLISHED + 71 * HOUR, 1)]);
  const lines: string[] = [], log = console.log, previous = process.env["SNS_DATA_DIR"];
  console.log = (value: unknown) => { lines.push(String(value)); };
  process.env["SNS_DATA_DIR"] = dir;
  try {
    const ports = { env: async () => ({ THREADS_USER_ID: ID }), now: () => NOW };
    expect(await runGrowthCli(["status"], ports)).toBe(0);
    expect(await runGrowthCli(["trend"], ports)).toBe(0);
  } finally {
    console.log = log;
    if (previous === undefined) delete process.env["SNS_DATA_DIR"]; else process.env["SNS_DATA_DIR"] = previous;
  }
  const [status, trend] = lines.map(line => JSON.parse(line));
  expect(status.state.postObservations).toEqual({ at24h: 2, at72h: 1 });
  expect(trend.postObservations).toEqual({ at24h: 2, at72h: 1 });
  expect(trend.source).toBe("graph");
});
