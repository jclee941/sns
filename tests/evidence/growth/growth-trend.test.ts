import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GrowthSnapshot } from "../../../src/growth/growth";
import { runGrowth, runGrowthCli } from "../../../src/growth/growth-cli";
import { createGrowthStore } from "../../../src/growth/growth-state";
import type { GrowthState } from "../../../src/growth/growth-state";
import { computeTrend, journalActivity } from "../../../src/growth/growth-trend";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000, ID = "70007", HOUR = 3_600_000;
// 2026-01-01 00:00 KST; every sample sits on a KST day boundary plus an offset.
const START = Date.UTC(2025, 11, 31, 15);
const zero = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };
const kst = (time: number) => new Date(time + 9 * HOUR).toISOString().slice(0, 10);
const summary = (capturedAt: number, followers: number) => ({ capturedAt, day: kst(capturedAt), followers, account: zero, postCount: 0, hasMorePosts: false });
const stateOf = (samples: readonly (readonly [number, number])[]): GrowthState => {
  const daily = samples.map(([t, f]) => summary(t, f));
  const base = samples[0], last = daily.at(-1);
  return { version: 1, accountId: ID, updatedAt: last?.capturedAt ?? 0,
    baseline: base ? { capturedAt: base[0], followers: base[1] } : null, latest: last ?? null, daily,
    netFollowers: null, netFollowerPercent: null, retryAt: null, preferredThemes: [],
    adjustment: { evaluatedDay: null, updatedAt: null, outcome: "not_evaluated", qualifyingThemes: 0 } };
};

const NOW = 1_793_548_800_000;
let dir: string;
beforeEach(async () => { setSystemTime(NOW); dir = await createTempDir("growth-trend-"); });
afterEach(async () => { setSystemTime(); await removeTempDir(dir); });

test("net is the difference to the previous point and gapDays counts missing KST days", () => {
  const report = computeTrend(stateOf([[START + HOUR, 10], [START + DAY + HOUR, 14], [START + 4 * DAY + HOUR, 13]]), START + 5 * DAY);
  expect(report.daily.map(d => [d.net, d.gapDays])).toEqual([[null, null], [4, 0], [-1, 2]]);
  expect(report.source).toBe("graph");
  expect(report.account).toBe(ID);
});

test("staleMinutes derives from the injected clock and is null without a sample", () => {
  const now = START + 90 * 60_000 + 59_000;
  const report = computeTrend(stateOf([[START, 10]]), now);
  expect(report.staleMinutes).toBe(90);
  expect(report.latest).toEqual({ capturedAt: START, followers: 10 });
  expect(report.generatedAt).toBe(now);
  const empty = computeTrend(stateOf([]), START);
  expect([empty.latest, empty.staleMinutes, empty.observations, empty.last7Days, empty.daily])
    .toEqual([null, null, null, { net: null, averagePerDay: null }, []]);
});

test("a zero-follower weekly baseline yields numeric net, while a single point yields null", () => {
  const grown = computeTrend(stateOf([[START, 0], [START + 7 * DAY, 6]]), START + 7 * DAY);
  expect(grown.last7Days).toEqual({ net: 6, averagePerDay: 6 / 7 });
  const single = computeTrend(stateOf([[START, 0]]), START + DAY);
  expect(single.last7Days).toEqual({ net: null, averagePerDay: null });
});

test.each([
  { hour: 6, expectedNet: 70 },
  { hour: 18, expectedNet: 30 },
])("the weekly delta uses the matching $hour:37 KST observation despite 14 ms of scheduler drift", ({ hour, expectedNet }) => {
  const base = START + DAY + 37 * 60_000 + 14;
  const latest = START + 8 * DAY + hour * HOUR + 37 * 60_000;
  const state = stateOf([[START + 18 * HOUR, 90], [base + 18 * HOUR, 140], [latest, 170]]);
  const report = computeTrend({ ...state, observations: [
    { capturedAt: base + 6 * HOUR, followers: 100, source: "graph" },
  ] }, latest);
  expect(report.last7Days).toEqual({ net: expectedNet, averagePerDay: expectedNet / 7 });
});

test("a legacy summary from the target KST date takes precedence over a closer sample from the preceding night", () => {
  const latest = START + 8 * DAY + 37 * 60_000;
  const state = stateOf([[START + DAY - 60_000, 90], [START + DAY + 18 * HOUR, 140], [latest, 170]]);
  expect(computeTrend(state, latest).last7Days).toEqual({ net: 30, averagePerDay: 30 / 7 });
});

test.each([
  { history: "short", days: [3, 6, 8] },
  { history: "missing the baseline date", days: [0, 3, 6, 8] },
])("weekly growth is unavailable when history is $history", ({ days }) => {
  const report = computeTrend(stateOf(days.map(d => [START + d * DAY, 100 + d])), START + 8 * DAY);
  expect(report.last7Days).toEqual({ net: null, averagePerDay: null });
});

test("observations override daily with the last sample of each KST day and are counted", () => {
  const state = { ...stateOf([[START + 2 * HOUR, 10], [START + DAY + HOUR, 12]]),
    observations: [{ capturedAt: START + 2 * HOUR, followers: 10, source: "graph" as const },
      { capturedAt: START + 20 * HOUR, followers: 11, source: "graph" as const },
      { capturedAt: START + DAY + HOUR, followers: 12, source: "graph" as const }] };
  const report = computeTrend(state, START + 2 * DAY);
  expect(report.observations).toBe(3);
  expect(report.daily.map(d => [d.capturedAt, d.followers, d.net])).toEqual([[START + 20 * HOUR, 11, null], [START + DAY + HOUR, 12, 1]]);
});

test("journal activity is aligned to the same (previous capturedAt, capturedAt] windows", () => {
  const journal = {
    entries: [
      { attemptedAt: START + 2 * HOUR, status: "succeeded", comment: { status: "done" } },
      { attemptedAt: START + DAY, status: "succeeded" },
      { attemptedAt: START + DAY + HOUR, status: "intent" },
      { attemptedAt: START + DAY + 2 * HOUR, status: "succeeded", comment: { status: "already" } },
      { attemptedAt: "bad", status: "succeeded" }, null],
    acknowledgements: [
      { completedAt: START + DAY + 3 * HOUR, status: "succeeded", comment: { status: "done" } },
      { completedAt: START + 3 * DAY, status: "succeeded" },
      { status: "intent", attemptedAt: START }] };
  const report = computeTrend(stateOf([[START, 10], [START + DAY + 4 * HOUR, 12], [START + 3 * DAY, 15]]), START + 4 * DAY, journalActivity(journal));
  expect(report.daily.map(d => d.engagement)).toEqual([null,
    { bundlesDone: 3, commentsDone: 2, repliesDone: 1 }, { bundlesDone: 0, commentsDone: 0, repliesDone: 1 }]);
  expect(journalActivity("garbage")).toEqual([]);
  expect(computeTrend(stateOf([[START, 1]]), START).daily[0]).not.toHaveProperty("engagement");
});

const snapshot = (capturedAt: number, followers: number): GrowthSnapshot => ({
  version: 1, accountId: ID, username: "eunji", capturedAt, since: capturedAt - 7 * DAY, followers, account: zero, posts: [], hasMorePosts: false });
const list = async () => (await readdir(dir, { recursive: true })).sort();
const run = async (args: string[]) => {
  const lines: string[] = [], log = console.log;
  console.log = (value: unknown) => { lines.push(String(value)); };
  try { return { code: await runGrowthCli(args, { env: async () => ({ THREADS_USER_ID: ID }), now: () => NOW }), out: lines.map(l => JSON.parse(l)) }; }
  finally { console.log = log; }
};

test("the trend runner prints JSON and writes nothing", async () => {
  const origin = Math.floor((NOW - 5 * DAY + 9 * HOUR) / DAY) * DAY - 9 * HOUR + HOUR;
  const store = createGrowthStore(dir, ID);
  await store.record(snapshot(origin, 10));
  await store.record(snapshot(origin + 2 * DAY, 15));
  const journalPath = join(dir, "journal.json");
  await writeFile(journalPath, JSON.stringify({ entries: [{ attemptedAt: origin + DAY, status: "succeeded" }] }));
  const before = await list(), previous = process.env["SNS_DATA_DIR"];
  process.env["SNS_DATA_DIR"] = dir;
  try {
    const plain = await run(["trend"]), withJournal = await run(["trend", "--journal", journalPath]);
    expect(plain.code).toBe(0);
    expect(plain.out[0].daily.map((d: { net: number | null }) => d.net)).toEqual([null, 5]);
    expect(plain.out[0].daily[1]).not.toHaveProperty("engagement");
    expect(withJournal.out[0].daily[1].engagement).toEqual({ bundlesDone: 1, commentsDone: 0, repliesDone: 0 });
    expect((await run(["trend", "--journal", join(dir, "missing.json")])).out[0]).toEqual({ status: "error", reason: "journal" });
    expect((await run(["trend", "extra"])).out[0]).toEqual({ status: "error", reason: "usage" });
  } finally {
    if (previous === undefined) delete process.env["SNS_DATA_DIR"]; else process.env["SNS_DATA_DIR"] = previous;
  }
  expect(await list()).toEqual(before);
});

test("runGrowth honors injected now() for cooldown checks and returns structured output", async () => {
  const store = createGrowthStore(dir, ID);
  await store.cooldown(NOW + 60_000);
  const previous = process.env["SNS_DATA_DIR"];
  process.env["SNS_DATA_DIR"] = dir;
  try {
    const waiting = await runGrowth(["collect"], {
      env: async () => ({ THREADS_USER_ID: ID }),
      now: () => NOW,
    });
    expect(waiting).toEqual({
      code: 0,
      value: { status: "wait", reason: "cooldown", retryAt: NOW + 60_000 },
    });
  } finally {
    if (previous === undefined) delete process.env["SNS_DATA_DIR"]; else process.env["SNS_DATA_DIR"] = previous;
  }
});
