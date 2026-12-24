import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scopedReadFailure } from "../../../src/engagement/browser";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import {
  DISCOVERY_FOLLOW_RECONCILIATIONS_PER_RUN, executeBrowserReciprocity, resetDiscoveryFollowReconciliations, resumeCommentFirst,
} from "../../../src/engagement/reciprocity-browser";
import { runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, evaluateReciprocity, handledActors, parseJournal, unresolvedRecords } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { effectFixture } from "../native-api/mutation-fixture";
import { executeReciprocity } from "../../../src/engagement/reciprocity";
import { checkEngagementCapabilities, type ThreadsEngagement } from "../../../src/engagement/engagement";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "fixture_owner", START = 1793773800000, HOUR = 3_600_000;
const directories: string[] = [];
beforeEach(() => resetDiscoveryFollowReconciliations());
afterEach(async () => { for (const path of directories.splice(0)) await removeTempDir(path); });

const legacy = (n: number): ReciprocityEntry => ({ source: "discovery", targetUsername: `target_${n}`, targetWebId: String(200 + n),
  postId: String(8000 + n), attemptedAt: START - 100_000 + n, status: "uncertain",
  actions: { follow: "uncertain", like: "pending", repost: "pending" } } as ReciprocityEntry);
const commentFirst = (n: number): ReciprocityEntry => ({ ...legacy(n), order: "comment-first",
  comment: { status: "done", text: "sent text", permalink: `https://www.threads.com/@${OWNER}/post/Reply${n}` } } as ReciprocityEntry);
const candidate = (e: ReciprocityEntry) => ({ id: e.postId, username: e.targetUsername, text: "fixture", webActorId: e.targetWebId,
  permalink: `https://www.threads.com/@${e.targetUsername}/post/Fix${e.postId}`, evidence: { quoted: false } }) as unknown as BrowserCandidate;
const following = { followedBy: false, following: true, outgoingRequest: false };
const notFollowing = { followedBy: true, following: false, outgoingRequest: false };

async function setup(entries: readonly ReciprocityEntry[], relations: Record<string, unknown>) {
  const dir = await createTempDir("discovery-backoff-");
  directories.push(dir);
  // Historical uncertain records predate today's admission rules, so the fixture writes the journal file itself.
  await writeFile(join(dir, "reciprocity-7001.json"), JSON.stringify({ version: 1, accountId: "7001", updatedAt: START - 50_000, entries }), { mode: 0o600 });
  const store = createReciprocityStore(dir, "7001"), calls: string[] = [];
  let clock = START;
  const browser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    relationship: async (target: { id: string; username: string }) => {
      calls.push(`relationship:${target.username}`);
      const relation = relations[target.username];
      if (relation === "rate_limit") return { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", retryAt: clock + 60_000 };
      if (relation === "blocked") return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_navigation" }, "target");
      if (relation === "instance") return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_navigation" }, "instance");
      return { status: "ok", value: { ownerId: "10", ownerUsername: OWNER, observedAt: clock, targetId: target.id,
        targetUsername: target.username, relation } };
    },
    like: async () => { calls.push("like"); return { status: "done" }; },
    repost: async () => { calls.push("repost"); return { status: "done" }; },
    reply: async () => { throw new Error("a stored comment must never be sent again"); },
    follow: async () => { throw new Error("follow must never be sent again"); },
  } as unknown as ThreadsBrowser;
  const originalPost = async ({ username, postId }: { username: string; postId: string }) => ({ status: "ok" as const,
    value: candidate(entries.find(e => e.targetUsername === username && e.postId === postId)!) });
  const ports = { browser, store, owner: OWNER, now: () => clock, originalPost };
  const run = () => { resetDiscoveryFollowReconciliations(); return runInvitationFirst({ owner: OWNER, persona: "eunji", queries: [],
    limit: 3, execute: true } as never, ports); };
  const reads = () => calls.filter(call => call.startsWith("relationship:")).map(call => call.slice(13));
  return { ports, store, calls, run, reads, setClock: (at: number) => { clock = at; }, clear: () => { calls.length = 0; } };
}
const deferrals = async (f: Awaited<ReturnType<typeof setup>>) => (await f.store.read()).discoveryFollowDeferrals ?? [];

test.each(["browser", "legacy"] as const)("%s accepted and confirmed private requests are terminal across store reloads and later discovery", async route => {
  const dir = await createTempDir("discovery-requested-");
  directories.push(dir);
  const store = createReciprocityStore(dir, "7001"), f = effectFixture();
  const api = createNativeApiEffects(f.context, f.reader, async () => { throw new Error("unexpected retry"); });
  const calls: string[] = [];
  const browser = { plan: api.plan, planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: api.follow,
    like: async () => { calls.push("like"); throw new Error("like after requested"); },
    repost: async () => { calls.push("repost"); throw new Error("repost after requested"); },
    reply: async () => { calls.push("reply"); throw new Error("reply after requested"); },
  } as unknown as ThreadsBrowser;
  f.page.sequence(observer => {
    observer.next({ data: { data: { user: { id: "20", friendship_status: { following: false, outgoing_request: true } } } } });
    f.profile({ ...f.page.root.user, relation: { followedBy: false, following: false, outgoingRequest: true } });
    observer.complete();
  });
  const target = { ...f.page.root.candidate, webActorId: "20", source: "discovery" as const };
  const ports = { browser, store, now: f.context.now };
  const reposts: ThreadsEngagement = { accountId: "7001",
    capabilities: checkEngagementCapabilities(["threads_basic", "threads_content_publish"]),
    findKeywordCandidates: async () => { throw new Error("unexpected search"); },
    planRepost: async postId => ({ status: "planned", accountId: "7001", postId, used: 0, limit: 3 }),
    executeRepost: async () => { calls.push("apiRepost"); throw new Error("repost after requested"); } };
  const execute = (selected: typeof target, selectedPorts: typeof ports) => route === "browser"
    ? executeBrowserReciprocity(selected, "A contextual reply", selectedPorts)
    : executeReciprocity(selected, { ...selectedPorts, reposts });
  const result = await execute(target, ports);
  expect(result).toMatchObject({ status: "recorded", entry: { status: "requested",
    actions: { follow: "requested", like: "pending", repost: "pending" } } });
  if (route === "browser") expect(result).toMatchObject({ entry: { comment: { status: "pending" } } });
  expect(calls).toEqual([]);
  expect(f.page.counts.subscribeCount).toBe(1);
  const reloaded = createReciprocityStore(dir, "7001");
  const saved = await reloaded.read();
  expect(unresolvedRecords(saved)).toEqual([]);
  expect(handledActors(saved).has("author")).toBe(true);
  expect(await execute({ ...target, id: "500099" },
    { ...ports, store: reloaded, now: () => START + 48 * HOUR })).toMatchObject({ status: "duplicate", entry: { status: "requested" } });
  expect(evaluateReciprocity(saved, { accountId: "7001", source: "discovery", targetUsername: "renamed",
    targetWebId: "20", postId: "600099", now: START + 48 * HOUR, cap: null }).status).toBe("duplicate");
  expect(f.page.counts.subscribeCount).toBe(1);
  expect(calls).toEqual([]);
  const entry = saved.entries[0]!;
  for (const patch of [{ source: "inbound" }, { actions: { follow: "requested", like: "done", repost: "pending" } },
    { completedAt: undefined }, { extra: true }]) {
    expect(() => parseJournal({ ...saved, entries: [{ ...entry, ...patch }] }, "7001")).toThrow();
  }
  expect(await reloaded.lock()).toBe(true);
  try {
    await expect(reloaded.save({ ...saved, updatedAt: saved.updatedAt + 1, entries: [{ ...entry, status: "uncertain",
      actions: { follow: "uncertain", like: "pending", repost: "pending" }, completedAt: undefined }] } as never)).rejects.toThrow();
  } finally { await reloaded.unlock(); }
});

test("negative reads defer one run's budget of entries and the next run reaches the entries after it", async () => {
  const budget = DISCOVERY_FOLLOW_RECONCILIATIONS_PER_RUN;
  const negatives = Array.from({ length: budget }, (_, i) => `target_${i + 1}`);
  const negative = `target_${budget + 1}`, positive = `target_${budget + 2}`;
  const entries = Array.from({ length: budget + 2 }, (_, i) => legacy(i + 1));
  const f = await setup(entries, { ...Object.fromEntries(negatives.map(name => [name, notFollowing])),
    [negative]: notFollowing, [positive]: following });
  const before = await f.store.read();
  await f.run();
  expect(f.reads()).toEqual(negatives);
  const after = await f.store.read();
  expect(after.entries).toEqual(before.entries);
  expect((after.discoveryFollowDeferrals ?? []).map(row => [row.targetUsername, row.failures, row.retryAt - row.failedAt]))
    .toEqual(negatives.map(name => [name, 1, 6 * HOUR]));
  f.clear(); f.setClock(START + 60_000);
  const second = await f.run();
  expect(f.reads()).toEqual([negative, positive]);
  expect(f.calls.slice(2)).toEqual(["like", "repost"]);
  expect(second.value).toMatchObject({ status: "recorded", entry: { targetUsername: positive, status: "succeeded",
    actions: { follow: "done", like: "done", repost: "done" } } });
  expect((await deferrals(f)).map(row => row.targetUsername)).toEqual([...negatives, negative]);
});

test("a deferred entry is skipped until retryAt and read again after it", async () => {
  const f = await setup([legacy(1), legacy(2)], { target_1: notFollowing, target_2: notFollowing });
  await f.run();
  f.clear(); f.setClock(START + 6 * HOUR - 1);
  await f.run();
  expect(f.reads()).toEqual([]);
  f.setClock(START + 6 * HOUR);
  await f.run();
  expect(f.reads()).toEqual(["target_1", "target_2"]);
  expect((await deferrals(f)).map(row => [row.targetUsername, row.failures])).toEqual([
    ["target_1", 1], ["target_2", 1], ["target_1", 2], ["target_2", 2]]);
});

test("after every backoff tier a final negative read isolates recovery but preserves duplicate admission", async () => {
  const entry = legacy(1), f = await setup([entry], { target_1: notFollowing });
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) {
    resetDiscoveryFollowReconciliations();
    expect(await resumeCommentFirst(f.ports)).toBeNull();
    const row = (await deferrals(f)).at(-1)!;
    delays.push(row.retryAt - row.failedAt);
    f.setClock(row.retryAt);
  }
  expect(delays).toEqual([6, 12, 24, 48, 96, 168].map(hours => hours * HOUR));
  await f.run();
  expect(f.reads()).toHaveLength(7);
  f.clear();
  f.setClock((await deferrals(f)).at(-1)!.retryAt + 168 * HOUR);
  await f.run();
  expect(f.reads()).toEqual([]);
  const journal = await f.store.read();
  expect(journal.entries).toEqual([entry]);
  expect(evaluateReciprocity(journal, { accountId: "7001", source: "discovery", targetUsername: "renamed",
    targetWebId: entry.targetWebId, postId: "600099", now: journal.updatedAt + 1, cap: null }).status).toBe("unresolved");
});

test("a positive read on a comment-first entry settles follow, continues like and repost and never sends a comment", async () => {
  const entry = commentFirst(1), f = await setup([entry], { target_1: following });
  const result = await f.run();
  expect(f.calls).toEqual(["relationship:target_1", "like", "repost"]);
  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", comment: entry.comment,
    actions: { follow: "done", like: "done", repost: "done" } } });
  expect(unresolvedRecords(await f.store.read())).toEqual([]);
});

test("a rate limit is a stop and records no deferral", async () => {
  const f = await setup([legacy(1), legacy(2)], { target_1: "rate_limit", target_2: notFollowing });
  const result = await f.run();
  expect(result.code).toBe(1);
  expect(f.reads()).toEqual(["target_1"]);
  expect((await f.store.read()).discoveryFollowDeferrals).toBeUndefined();
});

test("journals without the list still parse and a tampered list is rejected", async () => {
  const f = await setup([legacy(1)], { target_1: notFollowing });
  expect((await f.store.read()).discoveryFollowDeferrals).toBeUndefined();
  await f.run();
  const saved = await f.store.read();
  expect(saved.discoveryFollowDeferrals).toHaveLength(1);
  const dir = directories[0]!, path = join(dir, "reciprocity-7001.json");
  const tampered = { ...saved, discoveryFollowDeferrals: [{ ...saved.discoveryFollowDeferrals![0]!, retryAt: saved.discoveryFollowDeferrals![0]!.retryAt + 1 }] };
  await writeFile(path, JSON.stringify(tampered), { mode: 0o600 });
  await expect(createReciprocityStore(dir, "7001").read()).rejects.toThrow();
});

test("only a target-scoped blocked read schedules a recheck", async () => {
  const f = await setup([legacy(1), legacy(2)], { target_1: "blocked", target_2: "instance" });
  const before = JSON.stringify((await f.store.read()).entries);
  await f.run();
  expect(f.reads()).toEqual(["target_1", "target_2"]);
  expect((await deferrals(f)).map(row => row.targetUsername)).toEqual(["target_1"]);
  expect(JSON.stringify((await f.store.read()).entries)).toBe(before);
});

test("an account-scoped post failure still stops the run after preserving positive follow evidence", async () => {
  const f = await setup([legacy(1), legacy(2)], { target_1: following, target_2: following });
  const postReads: string[] = [];
  f.ports.originalPost = async ({ username }) => {
    postReads.push(username);
    return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_posts_pagination" }, "instance") as never;
  };
  expect(await f.run()).toMatchObject({ code: 1, value: { status: "blocked", outcome: { detail: "native_read_posts_pagination" } } });
  expect(postReads).toEqual(["target_1"]);
  expect((await f.store.read()).entries).toMatchObject([
    { status: "rejected", actions: { follow: "done", like: "pending", repost: "pending" } },
    { status: "uncertain", actions: { follow: "uncertain" } },
  ]);
  expect(f.calls).toEqual(["relationship:target_1"]);
});

test("store lock prunes only stale matching orphan temp files older than both one hour and the live journal", async () => {
  const dir = await createTempDir("journal-orphan-");
  directories.push(dir);
  const clock = START;
  const liveSec = (clock - 10_000) / 1000;
  const staleSec = (clock - 2 * HOUR) / 1000;
  const recentSec = (clock - 30 * 60_000) / 1000;
  const newerThanLiveSec = (clock - 5_000) / 1000;
  const livePath = join(dir, "reciprocity-7001.json");
  const staleOrphan = "reciprocity-7001.json.37b2c7f1-1111-4222-8333-444455556666.tmp";
  const recentOrphan = "reciprocity-7001.json.aaaaaaaa-1111-4222-8333-444455556666.tmp";
  const newerOrphan = "reciprocity-7001.json.bbbbbbbb-1111-4222-8333-444455556666.tmp";
  const otherAccount = "reciprocity-9999.json.cccccccc-1111-4222-8333-444455556666.tmp";
  const nonUuid = "reciprocity-7001.json.not-a-uuid.tmp";
  await writeFile(livePath, JSON.stringify({ version: 1, accountId: "7001", updatedAt: clock - 20_000, entries: [] }), { mode: 0o600 });
  await utimes(livePath, liveSec, liveSec);
  for (const [name, sec] of [
    [staleOrphan, staleSec], [recentOrphan, recentSec], [newerOrphan, newerThanLiveSec],
    [otherAccount, staleSec], [nonUuid, staleSec],
  ] as const) {
    const file = join(dir, name);
    await writeFile(file, "{}\n", { mode: 0o600 });
    await utimes(file, sec, sec);
  }
  await mkdir(join(dir, ".recovered-locks"), { mode: 0o700 });
  const store = createReciprocityStore(dir, "7001", { now: () => clock - 90 * 60_000 });
  expect(await store.lock()).toBe(true);
  await store.unlock();
  // At clock - 90m, staleOrphan is only 30m old (< 1h), so it stays; at clock it is 2h old and older than live, so it goes.
  expect((await readdir(dir)).includes(staleOrphan)).toBe(true);
  const laterStore = createReciprocityStore(dir, "7001", { now: () => clock });
  expect(await laterStore.lock()).toBe(true);
  await laterStore.unlock();
  const remaining = (await readdir(dir)).toSorted();
  expect(remaining).toEqual([".recovered-locks", nonUuid, "reciprocity-7001.json", newerOrphan, recentOrphan, otherAccount].toSorted());
});

test("consecutive runInvitationFirst runs get independent reconciliation budgets without global reset", async () => {
  const budget = DISCOVERY_FOLLOW_RECONCILIATIONS_PER_RUN;
  const entries = Array.from({ length: budget + 1 }, (_, i) => legacy(i + 1));
  const f = await setup(entries, Object.fromEntries(entries.map(e => [e.targetUsername, notFollowing])));
  await runInvitationFirst({ owner: OWNER, persona: "eunji", queries: [], limit: 3, execute: true } as never, f.ports);
  expect(f.reads()).toHaveLength(budget);
  f.clear();
  f.setClock(START + 60_000);
  // Second run without calling resetDiscoveryFollowReconciliations() still gets its own fresh budget.
  await runInvitationFirst({ owner: OWNER, persona: "eunji", queries: [], limit: 3, execute: true } as never, f.ports);
  expect(f.reads()).toEqual([`target_${budget + 1}`]);
});
