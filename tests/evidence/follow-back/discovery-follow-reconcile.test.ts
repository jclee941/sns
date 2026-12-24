import { afterEach, beforeEach, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scopedReadFailure, type BrowserCandidate, type ThreadsBrowser } from "../../../src/engagement/browser";
import { resetDiscoveryFollowReconciliations, resumableCommentFirst, resumeCommentFirst } from "../../../src/engagement/reciprocity-browser";
import { reconcileNativeFollowReturn } from "../../../src/engagement/follow-return-reconcile";
import { createReciprocityStore, unresolvedRecords } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "fixture_owner", NOW = 1793773800000;
const directories: string[] = [];
beforeEach(() => resetDiscoveryFollowReconciliations());
afterEach(async () => { for (const path of directories.splice(0)) await removeTempDir(path); });

const entry = (n: number, extra: Partial<ReciprocityEntry> = {}): ReciprocityEntry => ({ source: "discovery",
  targetUsername: `target_${n}`, targetWebId: String(200 + n), postId: String(8000 + n), attemptedAt: NOW - 10_000 + n, status: "uncertain",
  actions: { follow: "uncertain", like: "pending", repost: "pending" }, ...extra } as ReciprocityEntry);
const candidate = (e: ReciprocityEntry) => ({ id: e.postId, username: e.targetUsername, text: "fixture", webActorId: e.targetWebId,
  permalink: `https://www.threads.com/@${e.targetUsername}/post/Fix${e.postId}`, evidence: { quoted: false } }) as unknown as BrowserCandidate;

async function setup(entries: readonly ReciprocityEntry[], relation: unknown) {
  const dir = await createTempDir("discovery-reconcile-");
  directories.push(dir);
  const store = createReciprocityStore(dir, "7001");
  // Historical uncertain records predate today's admission rules, so the fixture writes the journal file itself.
  await writeFile(join(dir, "reciprocity-7001.json"), JSON.stringify({ version: 1, accountId: "7001", updatedAt: NOW - 5_000, entries }), { mode: 0o600 });
  const calls: string[] = [];
  const browser = {
    relationship: async (target: { id: string; username: string }) => {
      calls.push(`relationship:${target.username}`);
      return relation === "blocked" ? { status: "blocked", reason: "missing_data", detail: "fixture_unavailable" } :
        { status: "ok", value: { ownerId: "10", ownerUsername: OWNER, observedAt: NOW, targetId: target.id, targetUsername: target.username,
          relation: relation } };
    },
    like: async () => { calls.push("like"); return { status: "done" }; },
    repost: async () => { calls.push("repost"); return { status: "done" }; },
    follow: async () => { throw new Error("follow must never be sent again"); },
  } as unknown as ThreadsBrowser;
  const originalPost = async ({ username, postId }: { username: string; postId: string }) => ({ status: "ok" as const,
    value: candidate(entries.find(e => e.targetUsername === username && e.postId === postId)!) });
  const ports = { browser, store, owner: OWNER, now: () => NOW, originalPost };
  const raw = async () => (await Promise.all((await readdir(dir)).filter(f => f.endsWith(".json")).sort()
    .map(f => readFile(join(dir, f), "utf8")))).join("\n");
  return { ports, store, calls, raw };
}
const entriesOf = async (f: { store: { read: () => Promise<{ entries: readonly unknown[] }> } }) => JSON.stringify((await f.store.read()).entries);
const following = { followedBy: false, following: true, outgoingRequest: false };

test("a positive profile read resolves the uncertain follow and resumes like and repost without a second follow", async () => {
  const f = await setup([entry(1)], following);
  expect(resumableCommentFirst(unresolvedRecords(await f.store.read())[0])).toBe(true);
  const result = await resumeCommentFirst(f.ports);
  expect(result).toMatchObject({ status: "recorded", entry: { status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } } });
  expect(f.calls).toEqual(["relationship:target_1", "like", "repost"]);
  expect(unresolvedRecords(await f.store.read())).toEqual([]);
});

test("a never-dispatched comment stays as stored and the bundle ends without it", async () => {
  const f = await setup([entry(1, { comment: { status: "pending", text: "stored text" } })], following);
  expect(await resumeCommentFirst(f.ports)).toMatchObject({ status: "recorded", entry: { status: "rejected",
    comment: { status: "pending", text: "stored text" }, actions: { follow: "done", like: "done", repost: "done" } } });
});

test("the exact followed profile settles the outgoing effect even when the old post is outside the read window", async () => {
  const original = entry(1, { comment: { status: "pending", text: "stored text" } });
  const f = await setup([original], following);
  const result = await resumeCommentFirst({ ...f.ports, observerWebId: "10", originalPost: async () =>
    scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_posts_incomplete" }, "target") });
  expect(result).toMatchObject({ status: "recorded", entry: { status: "rejected", comment: original.comment,
    actions: { follow: "done", like: "pending", repost: "pending" } } });
  expect(unresolvedRecords(await f.store.read())).toEqual([]);
  expect(f.calls).toEqual(["relationship:target_1"]);
});

test("a proven private request settles without any post read or further effect", async () => {
  const f = await setup([entry(1)], { followedBy: false, following: false, outgoingRequest: true });
  expect(await resumeCommentFirst({ ...f.ports, observerWebId: "10", originalPost: async () => {
    throw new Error("requested does not require a post");
  } })).toMatchObject({ status: "recorded", entry: { status: "requested",
    actions: { follow: "requested", like: "pending", repost: "pending" } } });
  expect(f.calls).toEqual(["relationship:target_1"]);
});

test("follow-back recovery proves the outgoing relationship even after the other account stops following", async () => {
  const dir = await createTempDir("follow-return-proof-");
  directories.push(dir);
  const original = { source: "owner-followers", targetId: "201", targetUsername: "target_1",
    attemptedAt: NOW - 10, status: "uncertain", action: "uncertain", followedBy: true, observedAt: NOW - 20 } as const;
  await writeFile(join(dir, "reciprocity-7001.json"), JSON.stringify({
    version: 1, accountId: "7001", updatedAt: NOW - 5, entries: [], followReturns: [original],
  }), { mode: 0o600 });
  const store = createReciprocityStore(dir, "7001");
  const nativeApi = async () => ({
    identity: async () => ({ status: "ok" as const, value: OWNER }),
    relationship: async () => ({ status: "ok" as const, value: { ownerId: "10", ownerUsername: OWNER, observedAt: NOW,
      targetId: "201", targetUsername: "target_1", relation: following } }),
    planFollowBack: async () => { throw new Error("must not check incoming follower eligibility"); },
    close: async () => {},
  });
  const account = { webId: "10", username: OWNER };
  expect(await reconcileNativeFollowReturn({ expected: original, account }, {
    nativeApi, store, now: () => NOW,
    options: { expectedUsername: OWNER, expectedBrowserId: "10", cdpUrl: "", loaderPath: "" },
  })).toMatchObject({ status: "recorded", followReturn: { ...original, action: "already", status: "succeeded" } });
  expect(unresolvedRecords(await store.read())).toEqual([]);
});

test.each([
  ["not following", { followedBy: true, following: false, outgoingRequest: false }],
  ["blocked read", "blocked"],
] as const)("%s leaves the journal bytes unchanged", async (_name, relation) => {
  const f = await setup([entry(1)], relation), before = await entriesOf(f);
  expect(await resumeCommentFirst(f.ports)).toBeNull();
  expect(f.calls).toEqual(["relationship:target_1"]);
  // The entry itself never changes; a recheck deferral is the only addition.
  expect(await entriesOf(f)).toBe(before);
  // Only a negative read or a target-scoped failure schedules a recheck; this unscoped blocked read does not.
  expect((await f.store.read()).discoveryFollowDeferrals).toEqual(relation === "blocked" ? undefined : expect.arrayContaining([expect.anything()]));
});

test("at most six reconciliations are read per run, oldest first", async () => {
  const entries = [1, 2, 3, 4, 5, 6, 7, 8].map(n => entry(n));
  const f = await setup(entries, { followedBy: true, following: false, outgoingRequest: false });
  const before = await entriesOf(f);
  for (const record of unresolvedRecords(await f.store.read())) {
    if (resumableCommentFirst(record)) expect(await resumeCommentFirst(f.ports, record as never)).toBeNull();
  }
  expect(f.calls).toEqual(["relationship:target_1", "relationship:target_2", "relationship:target_3",
    "relationship:target_4", "relationship:target_5", "relationship:target_6"]);
  expect(await resumeCommentFirst(f.ports, unresolvedRecords(await f.store.read())[6] as never)).toBeNull();
  expect(f.calls).toHaveLength(6);
  expect(await entriesOf(f)).toBe(before);
  expect((await f.store.read()).discoveryFollowDeferrals).toHaveLength(6);
});
