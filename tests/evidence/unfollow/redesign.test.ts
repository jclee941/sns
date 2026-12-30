import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { performance } from "node:perf_hooks";
import { scopedReadFailure, type FollowerScan, type ThreadsBrowser } from "../../../src/engagement/browser";
import { MAX_FOLLOWER_PAGES } from "../../../src/engagement/browser-followers";
import { recordFollowerSnapshot, type FollowerSnapshot } from "../../../src/engagement/follower-snapshot";
import { classifyFollowerScanPacing, FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS, nextFollowerScanPacing, parseFollowerScanPacing } from "../../../src/engagement/follower-scan-pacing";
import { backDeleteCandidates, eligibleConfirmedFollows, reciprocalFollows } from "../../../src/engagement/back-delete";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore, evaluateReciprocity, type ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import { runStaleUnfollows } from "../../../src/engagement/unfollow";
import {
  FAST_TICK_UNFOLLOW_PROBE_MS,
  FOLLOWER_FOLLOW_BACK_MARGIN_MS,
  FOLLOWER_SCAN_DEADLINE_MARGIN_MS,
  FULL_FOLLOWER_SCAN_INTERVAL_MS,
  fullFollowerScanDue,
  MAX_UNFOLLOW_PROBE_MS,
  staleAutomationFollows,
} from "../../../src/engagement/unfollow-planning";
import { rankUnfollows } from "../../../src/engagement/unfollow-policy";
import { rememberUnfollowSkip } from "../../../src/engagement/unfollow-skips";
import type { RelationshipProof } from "../../../src/engagement/unfollow-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_795_900_000_000;
const DAY = 86_400_000;
const ACCOUNT = "7001";
const OWNER = "demo_acct";
let dir: string;

beforeEach(async () => { dir = await createTempDir("unfollow-redesign-"); });
afterEach(async () => { await removeTempDir(dir); });

const baseEnv = {
  SNS_OPERATION_MODE: "review",
  SNS_REACTOR_RETURNS_ENABLED: "true",
  SNS_UNFOLLOW_ENABLED: "true",
  SNS_PERSONA: "eunji",
  THREADS_USERNAME: OWNER,
  THREADS_USER_ID: ACCOUNT,
  SNS_BROWSER_ACCOUNT_ID: "100",
};

test("incomplete full scan on deadline exits 0, preserves prior snapshot, paces retries 30m->60m->120m, lets fast ticks run, and resets on recovery", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  let clock = NOW;
  const staleAt = clock - FULL_FOLLOWER_SCAN_INTERVAL_MS - 60_000;
  const priorSnap: FollowerSnapshot = {
    ownerId: "100", ownerUsername: OWNER, observedAt: staleAt,
    members: [{ id: "999", firstSeen: staleAt, lastSeen: staleAt }],
  };
  await store.lock();
  await store.followerSnapshot!.save(priorSnap);
  await store.unlock();

  const maxPagesSeen: number[] = [];
  const outputs: Record<string, unknown>[] = [];
  const diagnostics: Record<string, unknown>[] = [];
  const logSpy = spyOn(console, "log").mockImplementation(line => { outputs.push(JSON.parse(String(line))); });
  const errSpy = spyOn(console, "error").mockImplementation(line => { diagnostics.push(JSON.parse(String(line))); });
  const prevDeadline = process.env["SNS_FOLLOWERS_DEADLINE_AT"];

  let scanMode: "deadline" | "complete" = "deadline";
  const runTick = async (budgetMs = 600_000) => {
    process.env["SNS_FOLLOWERS_DEADLINE_AT"] = String(clock + budgetMs);
    const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
      environment: async () => baseEnv,
      dataDir: dir,
      now: () => clock,
      browser: async () => { throw new Error("unused"); },
      nativeApi: async opts => ({
        close: async () => {},
        identity: async () => ({ status: "ok", value: OWNER }),
        followers: async (maxPages: number, caughtUp?: (page: readonly { id: string; username: string; relation: { followedBy: boolean; following: boolean; outgoingRequest: boolean } | null }[]) => boolean) => {
          maxPagesSeen.push(maxPages);
          if (maxPages === MAX_FOLLOWER_PAGES && scanMode === "deadline") {
            expect(opts.followerScanBefore).toBe(clock + budgetMs - FOLLOWER_SCAN_DEADLINE_MARGIN_MS);
            const members: { id: string; username: string; relation: { followedBy: boolean; following: boolean; outgoingRequest: boolean } }[] = [];
            let pages = 0;
            while (pages < maxPages) {
              pages++;
              clock += 180_000;
              const page = [{ id: String(800 + pages), username: `m${pages}`, relation: { followedBy: true, following: true, outgoingRequest: false } }];
              members.push(...page);
              if (caughtUp?.(page)) break;
            }
            return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, members, pages, complete: false, malformed: 0 } };
          }
          return {
            status: "ok",
            value: {
              ownerId: "100", ownerUsername: OWNER, pages: maxPages === MAX_FOLLOWER_PAGES ? 2 : 1,
              complete: maxPages === MAX_FOLLOWER_PAGES, malformed: 0,
              members: [{ id: "999", username: "keeper", relation: { followedBy: true, following: true, outgoingRequest: false } }],
            },
          };
        },
        planFollowBack: async () => ({ status: "ok", value: "already" }),
        followBack: async () => ({ status: "ok", value: "already" }),
        relationship: async () => { throw new Error("no unfollow candidates"); },
        unfollow: async () => { throw new Error("no unfollow candidates"); },
      }) as never,
    });
    return code;
  };

  try {
    // 1. First full scan hits deadline after 3 pages (540s > 510s budget): exits 0, snapshot untouched, 30m backoff recorded.
    expect(await runTick()).toBe(0);
    expect(maxPagesSeen).toEqual([MAX_FOLLOWER_PAGES]);
    expect(outputs.at(-1)).toMatchObject({ status: "no_action", stopReason: "deadline", followers: { pages: 3, complete: false } });
    expect(await store.followerSnapshot!.read()).toEqual(priorSnap);
    const pacing1 = await store.followerScanPacing!.read();
    expect(pacing1).toEqual({
      attemptedAt: clock,
      consecutiveIncomplete: 1,
      retryAt: clock + FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS[0],
      reason: "deadline",
    });
    expect(diagnostics).toContainEqual({ event: "follower_full_scan_paced", retryAt: pacing1!.retryAt, consecutiveIncomplete: 1, reason: "deadline" });

    // 2. 15 minutes later (< 30m backoff): runs fast 3-page tick instead of death-spiraling into full scan.
    clock += 15 * 60_000;
    expect(await runTick()).toBe(0);
    expect(maxPagesSeen).toEqual([MAX_FOLLOWER_PAGES, 3]);
    expect(diagnostics).toContainEqual({ event: "follower_full_scan_deferred", retryAt: pacing1!.retryAt, consecutiveIncomplete: 1, reason: "deadline" });

    // 3. After 30m backoff elapses, second full scan hits deadline again -> escalates to 60m backoff.
    clock = pacing1!.retryAt;
    expect(await runTick()).toBe(0);
    expect(maxPagesSeen.at(-1)).toBe(MAX_FOLLOWER_PAGES);
    const pacing2 = await store.followerScanPacing!.read();
    expect(pacing2).toMatchObject({ consecutiveIncomplete: 2, retryAt: clock + FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS[1], reason: "deadline" });

    // 4. Third failure escalates to 120m ceiling.
    clock = pacing2!.retryAt;
    expect(await runTick()).toBe(0);
    const pacing3 = await store.followerScanPacing!.read();
    expect(pacing3).toMatchObject({ consecutiveIncomplete: 3, retryAt: clock + FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS[2], reason: "deadline" });

    // 5. After 120m backoff, full scan completes cleanly: snapshot updates and pacing resets to undefined.
    clock = pacing3!.retryAt;
    scanMode = "complete";
    expect(await runTick()).toBe(0);
    expect((await store.followerSnapshot!.read())?.observedAt).toBe(clock);
    expect(await store.followerScanPacing!.read()).toBeUndefined();
  } finally {
    if (prevDeadline === undefined) delete process.env["SNS_FOLLOWERS_DEADLINE_AT"];
    else process.env["SNS_FOLLOWERS_DEADLINE_AT"] = prevDeadline;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

test("follow-back drain loop stops before SNS_FOLLOWERS_DEADLINE_AT margin while still saving a complete scan snapshot", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  let clock = NOW;
  const followBacks: string[] = [];
  const outputs: Record<string, unknown>[] = [];
  const logSpy = spyOn(console, "log").mockImplementation(line => { outputs.push(JSON.parse(String(line))); });
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  const prevDeadline = process.env["SNS_FOLLOWERS_DEADLINE_AT"];
  process.env["SNS_FOLLOWERS_DEADLINE_AT"] = String(clock + 150_000);

  try {
    const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
      environment: async () => baseEnv,
      dataDir: dir,
      now: () => clock,
      browser: async () => { throw new Error("unused"); },
      nativeApi: async () => ({
        close: async () => {},
        identity: async () => ({ status: "ok", value: OWNER }),
        followers: async () => {
          // 10s scan -> 140s remaining (> 90s margin), 2 unfollowed followers found.
          clock += 10_000;
          return {
            status: "ok",
            value: {
              ownerId: "100", ownerUsername: OWNER, pages: 1, complete: true, malformed: 0,
              members: [
                { id: "201", username: "new1", relation: { followedBy: true, following: false, outgoingRequest: false } },
                { id: "202", username: "new2", relation: { followedBy: true, following: false, outgoingRequest: false } },
              ],
            },
          };
        },
        accountQualityEvidence: async () => ({ status: "ok", value: { bio: "hello", followers: 100, following: 100, posts: [] } }),
        planFollowBack: async () => ({ status: "ok", value: "ready" }),
        followBack: async (target: { readonly id: string }) => {
          followBacks.push(target.id);
          // First follow-back consumes 60s -> only 80s left (< FOLLOWER_FOLLOW_BACK_MARGIN_MS = 90s).
          clock += 60_000;
          return { status: "done" };
        },
        relationship: async () => { throw new Error("must not probe past unfollow margin"); },
        unfollow: async () => { throw new Error("must not unfollow past margin"); },
      }) as never,
    });
    expect(code).toBe(0);
    // Only the first follower was followed back; the second stopped cleanly at the deadline margin.
    expect(followBacks).toEqual(["201"]);
    expect(outputs.at(-1)).toMatchObject({ status: "follow_back_recorded", stopReason: "deadline" });
    // Because the scan itself was complete, the snapshot was still saved!
    expect((await store.followerSnapshot!.read())?.observedAt).toBe(NOW + 10_000);
    expect(await store.followerScanPacing!.read()).toBeUndefined();
  } finally {
    if (prevDeadline === undefined) delete process.env["SNS_FOLLOWERS_DEADLINE_AT"];
    else process.env["SNS_FOLLOWERS_DEADLINE_AT"] = prevDeadline;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

test("follower scan pacing never blocks on clock rollback and validates strict schema boundaries", () => {
  const p1 = nextFollowerScanPacing(undefined, NOW, "deadline");
  expect(fullFollowerScanDue(undefined, NOW + 1_000, 0, p1)).toBe(false);
  // Clock rollback before attemptedAt must not permanently suppress scans.
  expect(fullFollowerScanDue(undefined, NOW - 1, 0, p1)).toBe(true);
  expect(fullFollowerScanDue(undefined, p1.retryAt, 0, p1)).toBe(true);
  expect(parseFollowerScanPacing({ version: 1, accountId: ACCOUNT, pacing: p1 }, ACCOUNT)).toEqual(p1);
  expect(parseFollowerScanPacing({ version: 1, accountId: ACCOUNT, pacing: null }, ACCOUNT)).toBeNull();
  expect(parseFollowerScanPacing({ version: 1, accountId: "other", pacing: p1 }, ACCOUNT)).toBeUndefined();
  expect(parseFollowerScanPacing({ version: 1, accountId: ACCOUNT, pacing: { ...p1, reason: "bogus" } }, ACCOUNT)).toBeUndefined();
});

test("full-scan pacing records malformed/blocked scans but never paces identity_mismatch, rate_limit, or post-scan unfollow waits", async () => {
  const cases = [
    { label: "malformed", result: { status: "ok" as const, value: { ownerId: "100", ownerUsername: OWNER, pages: 1, complete: true, malformed: 2, members: [] } }, expectedReason: "malformed" },
    { label: "transient_blocked", result: { status: "blocked" as const, reason: "missing_data" as const, detail: "native_read_query_timeout" }, expectedReason: "blocked" },
    { label: "identity_mismatch", result: { status: "blocked" as const, reason: "identity_mismatch" as const, detail: "native_read_viewer" }, expectedReason: undefined },
    { label: "rate_limit", result: { status: "blocked" as const, reason: "rate_limit" as const, detail: "native_read_provider_wait", retryAt: NOW + 60_000 }, expectedReason: undefined },
  ] as const;

  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const c of cases) {
      const caseDir = await createTempDir(`unfollow-pacing-${c.label}-`);
      try {
        const store = createReciprocityStore(caseDir, ACCOUNT);
        await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
          environment: async () => baseEnv,
          dataDir: caseDir,
          now: () => NOW,
          browser: async () => { throw new Error("unused"); },
          nativeApi: async () => ({
            close: async () => {},
            identity: async () => ({ status: "ok", value: OWNER }),
            followers: async () => c.result,
            planFollowBack: async () => ({ status: "ok", value: "already" }),
            followBack: async () => ({ status: "ok", value: "already" }),
            relationship: async () => { throw new Error("unused"); },
            unfollow: async () => { throw new Error("unused"); },
          }) as never,
        });
        const pacing = await store.followerScanPacing!.read();
        if (c.expectedReason === undefined) expect(pacing).toBeUndefined();
        else expect(pacing).toMatchObject({ reason: c.expectedReason, consecutiveIncomplete: 1 });
      } finally { await removeTempDir(caseDir); }
    }
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

test("fast-tick unfollow probe budget caps slow unavailable profiles at FAST_TICK_UNFOLLOW_PROBE_MS (60s) and MAX_UNFOLLOW_PROBE_MS is 90s", async () => {
  expect(MAX_UNFOLLOW_PROBE_MS).toBe(90_000);
  expect(FAST_TICK_UNFOLLOW_PROBE_MS).toBe(60_000);
  expect(FOLLOWER_FOLLOW_BACK_MARGIN_MS).toBe(90_000);
  expect(FOLLOWER_SCAN_DEADLINE_MARGIN_MS).toBe(90_000);

  const store = createReciprocityStore(dir, ACCOUNT);
  await store.lock();
  for (let i = 0; i < 6; i++) {
    const at = NOW - 10 * DAY + i * 1_000;
    const plan = evaluateReciprocity(await store.read(), {
      accountId: ACCOUNT, source: "discovery", targetUsername: `slow${i}`, targetWebId: String(400 + i),
      postId: String(900 + i), now: at, cap: null,
    });
    if (plan.status !== "planned") throw new Error(plan.status);
    await store.save(plan.journal, { cap: null });
    await store.save({
      ...plan.journal, updatedAt: at + 1,
      entries: plan.journal.entries.map(e => e.postId !== plan.entry.postId ? e : {
        ...e, status: "succeeded" as const, completedAt: at + 1,
        actions: { follow: "done" as const, like: "done" as const, repost: "done" as const },
      }),
    });
  }
  await store.unlock();

  let clock = NOW;
  const probed: string[] = [];
  const slowBrowser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => {
      probed.push(target.id);
      clock += 35_000; // Matches real ~30-35s unavailable profile timeout.
      return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable" }, "target");
    },
    unfollow: async () => ({ status: "uncertain" }),
  };

  // Under FAST_TICK_UNFOLLOW_PROBE_MS (60s), stops after 2 slow probes (~70s) instead of burning 240s.
  const fastRun = await runStaleUnfollows(
    { persona: "eunji", ownerId: "100", ownerUsername: OWNER },
    { store, browser: slowBrowser, now: () => clock, holdUntil: async () => 0, probeBudgetMs: FAST_TICK_UNFOLLOW_PROBE_MS },
  );
  expect(fastRun).toMatchObject({ status: "no_action", attempted: 0, done: 0 });
  expect(probed).toHaveLength(2);
  expect(clock - NOW).toBe(70_000);
});

test("O(N) unfollow index preserves exact semantics and evaluates 10,000-entry journal + 5,000-member snapshot in milliseconds", async () => {
  // 1. Rich semantic equivalence check across all exclusion/grace/back-delete conditions.
  const baseAt = NOW - 10 * DAY;
  const obsProof = (id: string, username: string, observedAt: number, relation: RelationshipProof["relation"]): RelationshipProof => ({
    ownerId: "100", ownerUsername: OWNER, targetId: id, targetUsername: username, observedAt, relation,
  });
  const journal: ReciprocityJournal = {
    version: 1,
    accountId: ACCOUNT,
    updatedAt: NOW - 1_000,
    entries: [
      // Eligible non-returner (10d old discovery).
      {
        source: "discovery", targetUsername: "non_ret", targetWebId: "101", postId: "1001", attemptedAt: baseAt,
        status: "succeeded", completedAt: baseAt + 10, actions: { follow: "done", like: "done", repost: "done" },
      },
      // Excluded by inbound entry for same username.
      {
        source: "discovery", targetUsername: "inbound_excl", targetWebId: "102", postId: "1002", attemptedAt: baseAt,
        status: "succeeded", completedAt: baseAt + 10, actions: { follow: "done", like: "done", repost: "done" },
      },
      {
        source: "inbound", targetUsername: "inbound_excl", targetWebId: "102", postId: "1003", attemptedAt: baseAt + 100,
        status: "succeeded", completedAt: baseAt + 110, actions: { follow: "already", like: "done", repost: "done" },
      },
      // Excluded by recent incoming interaction grace (2d ago < 7d incomingGrace).
      {
        source: "discovery", targetUsername: "recent_in", targetWebId: "103", postId: "1004", attemptedAt: baseAt,
        status: "succeeded", completedAt: baseAt + 10, actions: { follow: "done", like: "done", repost: "done" },
      },
      // Disappeared snapshot-proven mutual bundle -> back-delete candidate.
      {
        source: "discovery", targetUsername: "snap_lost", targetWebId: "104", postId: "1005", attemptedAt: baseAt,
        status: "succeeded", completedAt: baseAt + 10, actions: { follow: "done", like: "done", repost: "done" },
      },
      // Excluded by unresolved entry.
      {
        source: "discovery", targetUsername: "pending_u", targetWebId: "105", postId: "1006", attemptedAt: baseAt,
        status: "succeeded", completedAt: baseAt + 10, actions: { follow: "done", like: "done", repost: "done" },
      },
      {
        source: "discovery", targetUsername: "pending_u", targetWebId: "105", postId: "1007", attemptedAt: baseAt + 50,
        status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" },
      },
    ],
    followReturns: [
      // Back-delete candidate from follow-return with resetting positive obs then fresh missing obs.
      {
        source: "owner-followers", followedBy: true,
        targetId: "106", targetUsername: "fr_lost", observedAt: baseAt, attemptedAt: baseAt,
        status: "succeeded", action: "done", completedAt: baseAt + 5,
      },
    ],
    unfollowObservations: [
      // Earlier missing obs reset by a later positive obs, followed by a newer missing obs.
      obsProof("106", "fr_lost", NOW - 3 * DAY, { following: true, followedBy: false, outgoingRequest: false }),
      obsProof("106", "fr_lost", NOW - 2 * DAY, { following: true, followedBy: true, outgoingRequest: false }),
      obsProof("106", "fr_lost", NOW - DAY, { following: true, followedBy: false, outgoingRequest: false }),
    ],
    commentObservations: [
      {
        proof: {
          commenter: "recent_in", commenterWebId: "103", parentId: "900", parentPermalink: `https://www.threads.com/@${OWNER}/post/A`,
          replyId: "901", replyPermalink: "https://www.threads.com/@recent_in/post/B", repliedAt: NOW - 2 * DAY, observedAt: NOW - 2 * DAY,
        },
        body: "nice", cardAt: NOW - 2 * DAY,
      },
    ],
  };
  const snapshot: FollowerSnapshot = {
    ownerId: "100", ownerUsername: OWNER, observedAt: NOW - 1_000,
    members: [
      { id: "999", firstSeen: baseAt, lastSeen: NOW - 1_000 },
      { id: "104", firstSeen: baseAt, lastSeen: NOW - 3 * DAY, disappearedAt: NOW - 2 * DAY },
      { id: "106", firstSeen: baseAt, lastSeen: NOW - 4 * DAY, disappearedAt: NOW - 3 * DAY },
    ],
  };
  const ctx = { persona: "eunji" as const, ownerId: "100", ownerUsername: OWNER, now: NOW, holdUntil: 0 };
  expect(staleAutomationFollows(journal, ctx).map(c => c.id)).toEqual(["101", "103", "104"]);
  expect(eligibleConfirmedFollows(journal, ctx).map(c => c.id)).toEqual(["106", "101", "102", "103", "104"]);
  expect(reciprocalFollows(journal, ctx).map(c => c.id)).toEqual(["106"]);
  const back = backDeleteCandidates(journal, { ...ctx, snapshot });
  expect(back).toMatchObject([
    { id: "106", origin: "back-delete", followedByAt: NOW - 2 * DAY, disappearedAt: NOW - DAY },
    { id: "104", origin: "back-delete", followedBySource: "snapshot", disappearedAt: NOW - 2 * DAY },
  ]);
  const ranked = rankUnfollows(journal, { ...ctx, snapshot });
  expect(ranked.map(r => [r.target.id, r.kind, r.ready])).toEqual([
    ["106", "back-delete", true],
    ["104", "back-delete", true],
    ["101", "non-returner", true],
    ["103", "non-returner", false],
  ]);
  expect(ranked[0]?.reasons).toContain("second_relationship_confirmation_required");
  expect(ranked[1]?.reasons).toContain("first_relationship_confirmation_required");
  expect(ranked[3]?.reasons).toContain("recent_incoming_interaction");

  // 2. Live-scale regression benchmark: 10,000 journal entries + 5,000 snapshot members + 250 skips.
  const entries: ReciprocityJournal["entries"][number][] = Array.from({ length: 10_000 }, (_, i) => ({
    source: i % 5 === 0 ? "inbound" as const : "discovery" as const,
    targetUsername: `user_${i}`,
    targetWebId: String(100_000 + i),
    postId: String(200_000 + i),
    attemptedAt: baseAt + i * 10,
    status: "succeeded" as const,
    completedAt: baseAt + i * 10 + 1,
    actions: { follow: "done" as const, like: "done" as const, repost: "done" as const },
  }));
  const largeJournal: ReciprocityJournal = { version: 1, accountId: ACCOUNT, updatedAt: NOW - 1_000, entries };
  const largeScan: FollowerScan = {
    ownerId: "100", ownerUsername: OWNER, pages: 250, complete: true, malformed: 0,
    members: Array.from({ length: 5_000 }, (_, i) => ({
      id: String(100_000 + i), username: `user_${i}`,
      relation: { followedBy: true, following: true, outgoingRequest: false },
    })),
  };
  const largeSnap = recordFollowerSnapshot(undefined, largeScan, { ownerId: "100", ownerUsername: OWNER, now: NOW - 5_000 })!;
  const store = createReciprocityStore(dir, ACCOUNT);
  await store.lock();
  await store.followerSnapshot!.save(largeSnap);
  const tSaveStart = performance.now();
  const nextSnap = recordFollowerSnapshot(largeSnap, largeScan, { ownerId: "100", ownerUsername: OWNER, now: NOW - 1_000 })!;
  await store.followerSnapshot!.save(nextSnap);
  const saveMs = performance.now() - tSaveStart;
  await store.unlock();

  let skips = rememberUnfollowSkip([], "105000", "profile_unavailable", NOW - 1_000);
  for (let i = 1; i < 250; i++) skips = rememberUnfollowSkip(skips, String(105_000 + i), "profile_unavailable", NOW - 1_000);

  const tRankStart = performance.now();
  const largeRanked = rankUnfollows(largeJournal, { ...ctx, snapshot: nextSnap });
  const rankMs = performance.now() - tRankStart;
  expect(largeRanked.length).toBe(4_000); // 80% discovery among indices 5000..9999 not in snapshot
  // Was ~30,000ms with O(N^2) loops; linear indexing completes well under 1s (typically <50ms).
  expect(rankMs).toBeLessThan(1_000);
  expect(saveMs).toBeLessThan(1_000);
});

test("completed full scan is not paced as deadline when follow-back loop stops on deadline after an uncertain follow-back", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  let clock = NOW;
  const outputs: Record<string, unknown>[] = [];
  const diagnostics: Record<string, unknown>[] = [];
  const logSpy = spyOn(console, "log").mockImplementation(line => { outputs.push(JSON.parse(String(line))); });
  const errSpy = spyOn(console, "error").mockImplementation(line => { diagnostics.push(JSON.parse(String(line))); });
  const prevDeadline = process.env["SNS_FOLLOWERS_DEADLINE_AT"];
  process.env["SNS_FOLLOWERS_DEADLINE_AT"] = String(clock + 600_000);
  let followCalls = 0;

  try {
    const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
      environment: async () => baseEnv,
      dataDir: dir,
      now: () => clock,
      browser: async () => { throw new Error("unused"); },
      nativeApi: async () => ({
        close: async () => {},
        identity: async () => ({ status: "ok", value: OWNER }),
        followers: async () => ({
          status: "ok",
          value: {
            ownerId: "100",
            ownerUsername: OWNER,
            pages: 1,
            complete: true,
            malformed: 0,
            members: [
              { id: "501", username: "new_f1", relation: { followedBy: true, following: false, outgoingRequest: false } },
              { id: "502", username: "new_f2", relation: { followedBy: true, following: false, outgoingRequest: false } },
            ],
          },
        }),
        planFollowBack: async () => ({ status: "ok", value: "ready" }),
        followBack: async () => {
          followCalls++;
          // First follow-back ends uncertain and pushes clock into the follow-back deadline margin before target 2.
          clock += 600_000 - FOLLOWER_FOLLOW_BACK_MARGIN_MS + 1_000;
          return { status: "uncertain" };
        },
        relationship: async () => { throw new Error("no unfollow pass"); },
        unfollow: async () => { throw new Error("no unfollow pass"); },
      }) as never,
    });
    expect(code).toBe(1);
    expect(followCalls).toBe(1);
    expect(outputs.at(-1)).toMatchObject({ status: "follow_back_recorded", stopReason: "deadline", followers: { complete: true, malformed: 0 } });
    // Because the full follower scan itself completed cleanly (complete: true, malformed: 0), it MUST NOT be paced as a scan deadline failure.
    expect(await store.followerScanPacing!.read()).toBeUndefined();
    expect(diagnostics.filter(d => d.event === "follower_full_scan_paced")).toEqual([]);
    // Malformed scans keep "malformed" classification even when stopReason is also "deadline".
    expect(classifyFollowerScanPacing({
      code: 0,
      value: { status: "no_action", stopReason: "deadline", followers: { complete: false, malformed: 2 } },
    })).toBe("malformed");
    expect(classifyFollowerScanPacing({
      code: 0,
      value: { status: "no_action", stopReason: "deadline", followers: { complete: false, malformed: 0 } },
    })).toBe("deadline");
    expect(classifyFollowerScanPacing({
      code: 1,
      value: { status: "follow_back_recorded", stopReason: "deadline", followers: { complete: true, malformed: 0 } },
    })).toBeUndefined();
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    if (prevDeadline === undefined) delete process.env["SNS_FOLLOWERS_DEADLINE_AT"];
    else process.env["SNS_FOLLOWERS_DEADLINE_AT"] = prevDeadline;
  }
});
