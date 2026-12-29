import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { scopedReadFailure, type FollowerScan, type ThreadsBrowser } from "../../../src/engagement/browser";
import { MAX_FOLLOWER_PAGES } from "../../../src/engagement/browser-followers";
import { recordFollowerSnapshot, type FollowerSnapshot } from "../../../src/engagement/follower-snapshot";
import { backDeleteCandidates, BACK_DELETE_OBSERVATION_GAP } from "../../../src/engagement/back-delete";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import type { NativeApiOptions } from "../../../src/engagement/native-api-types";
import { processExitCode, runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore, evaluateFollowReturn, evaluateReciprocity, evaluateUnfollow,
  parseJournal } from "../../../src/engagement/reciprocity-journal";
import { lockAccountWithin, runStaleUnfollows } from "../../../src/engagement/unfollow";
import { runUnfollowPlanCli } from "../../../src/engagement/unfollow-cli";
import { FULL_FOLLOWER_SCAN_INTERVAL_MS, fullFollowerScanDue, MAX_UNFOLLOW_CHECKS_PER_RUN,
  MAX_UNFOLLOW_PROBE_MS, UNFOLLOW_EFFECT_MARGIN_MS, UNFOLLOW_LIMITS,
  UNFOLLOW_SETTLEMENT_MARGIN_MS } from "../../../src/engagement/unfollow-planning";
import { rememberUnfollowSkip } from "../../../src/engagement/unfollow-skips";
import type { RelationshipProof } from "../../../src/engagement/unfollow-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
import { account, connection, harness } from "../native-api/read-fixture";

const NOW = 1_795_900_000_000, DAY = 86_400_000, ACCOUNT = "7001", OWNER = "demo_acct";
let dir: string;
beforeEach(async () => { dir = await createTempDir("unfollow-hardening-"); });
afterEach(async () => { await removeTempDir(dir); });

const seedNonReturner = async (store: ReturnType<typeof createReciprocityStore>, count: number) => {
  await store.lock();
  try {
    for (let i = 0; i < count; i++) {
      const at = NOW - 10 * DAY + i * 1000;
      const plan = evaluateReciprocity(await store.read(), {
        accountId: ACCOUNT, source: "discovery", targetUsername: `actor${i}`, targetWebId: String(200 + i),
        postId: String(900 + i), now: at, cap: null,
      });
      if (plan.status !== "planned") throw new Error(plan.status);
      await store.save(plan.journal, { cap: null });
      await store.save({ ...plan.journal, updatedAt: at + 1, entries: plan.journal.entries.map(e => e.postId !== plan.entry.postId
        ? e : { ...e, status: "succeeded" as const, completedAt: at + 1, actions: { follow: "done" as const, like: "done" as const, repost: "done" as const } }) });
    }
  } finally { await store.unlock(); }
};

test("MAX_FOLLOWER_PAGES supports over 2000 followers and fullFollowerScanDue paces full scans cleanly", () => {
  expect(MAX_FOLLOWER_PAGES).toBeGreaterThanOrEqual(250);
  expect(UNFOLLOW_LIMITS.minimumSpacing).toBe(2_000);
  expect(UNFOLLOW_LIMITS.perRun).toBe(5);
  expect(UNFOLLOW_LIMITS.daily).toBe(200);
  expect(MAX_UNFOLLOW_CHECKS_PER_RUN).toBe(20);
  expect(FULL_FOLLOWER_SCAN_INTERVAL_MS).toBe(72 * 60_000);
  const snap = (observedAt: number): FollowerSnapshot => ({
    ownerId: "100", ownerUsername: OWNER, observedAt,
    members: [{ id: "200", firstSeen: observedAt, lastSeen: observedAt }],
  });
  expect(fullFollowerScanDue(undefined, NOW, 0)).toBe(true);
  expect(fullFollowerScanDue(snap(NOW - FULL_FOLLOWER_SCAN_INTERVAL_MS + 1), NOW, 0)).toBe(false);
  expect(fullFollowerScanDue(snap(NOW - FULL_FOLLOWER_SCAN_INTERVAL_MS), NOW, 0)).toBe(true);
  expect(fullFollowerScanDue(snap(NOW - 5 * 3_600_000), NOW, NOW + 60_000)).toBe(false);
  expect(fullFollowerScanDue(snap(NOW - 6 * 3_600_000), NOW, NOW + 60_000)).toBe(true);
});

test("fast 10-min follower ticks reuse a fresh snapshot up to perRun=5 and skip on holds or stale scans", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await seedNonReturner(store, 6);
  let clock = NOW;
  const observedAt = clock - 10 * 60_000;
  await store.lock();
  try {
    await store.followerSnapshot!.save({
      ownerId: "100", ownerUsername: OWNER, observedAt,
      members: [{ id: "999", firstSeen: observedAt, lastSeen: observedAt }],
    });
  } finally { await store.unlock(); }
  const maxPagesSeen: number[] = [];
  const probed: string[] = [];
  const unfollowed: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const cliPorts = (holdFollow: boolean) => ({
      environment: async () => ({
        SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_UNFOLLOW_ENABLED: "true",
        SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT, SNS_BROWSER_ACCOUNT_ID: "100",
        ...(holdFollow ? { SNS_FOLLOW_RETRY_AT: String(clock + 60_000) } : {}),
      }),
      dataDir: dir, now: () => clock, browser: async () => { throw new Error("unused"); },
      nativeApi: async () => ({
        close: async () => {},
        identity: async () => ({ status: "ok", value: OWNER }),
        followers: async (maxPages: number) => {
          maxPagesSeen.push(maxPages);
          return {
            status: "ok",
            value: {
              ownerId: "100", ownerUsername: OWNER, pages: maxPages, complete: false, malformed: 0,
              members: [{ id: "999", username: "keeper", relation: { followedBy: true, following: true, outgoingRequest: false } }],
            },
          };
        },
        planFollowBack: async () => ({ status: "ok", value: "already" }),
        followBack: async () => ({ status: "ok", value: "already" }),
        relationship: async (target: { readonly id: string; readonly username: string }) => {
          probed.push(target.id);
          return {
            status: "ok",
            value: {
              ownerId: "100", ownerUsername: OWNER, observedAt: clock,
              targetId: target.id, targetUsername: target.username,
              relation: { followedBy: false, following: true, outgoingRequest: false },
            },
          };
        },
        unfollow: async (target: { readonly id: string; readonly username: string }) => {
          clock += UNFOLLOW_LIMITS.minimumSpacing;
          unfollowed.push(target.id);
          return {
            status: "done",
            proof: {
              ownerId: "100", ownerUsername: OWNER, observedAt: clock,
              targetId: target.id, targetUsername: target.username,
              relation: { followedBy: false, following: false, outgoingRequest: false },
            },
          };
        },
      }) as never,
    });
    expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], cliPorts(false))).toBe(0);
    expect(maxPagesSeen).toEqual([3]);
    expect(unfollowed).toHaveLength(UNFOLLOW_LIMITS.perRun);
    const probesAfterFast = probed.length;

    clock += 10 * 60_000;
    expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], cliPorts(true))).toBe(0);
    expect(maxPagesSeen).toEqual([3, 3]);
    expect(unfollowed).toHaveLength(UNFOLLOW_LIMITS.perRun);
    expect(probed).toHaveLength(probesAfterFast);

    clock = observedAt + FULL_FOLLOWER_SCAN_INTERVAL_MS;
    expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], cliPorts(false))).toBe(0);
    expect(maxPagesSeen.at(-1)).toBe(MAX_FOLLOWER_PAGES);
    expect(unfollowed).toHaveLength(UNFOLLOW_LIMITS.perRun);
    expect(probed).toHaveLength(probesAfterFast);
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

test("CLI persists a complete follower snapshot even if unfollow hits a provider wait, and skips unnecessary full drain within spacing", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await seedNonReturner(store, 1);
  let clock = NOW;
  const maxPagesSeen: number[] = [];
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const h = harness({
      viewer: { id: "100", username: OWNER },
      payloads: { BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: "100", followers: connection([]) } } }] },
    });
    const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT, SNS_BROWSER_ACCOUNT_ID: "100",
      SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review", SNS_UNFOLLOW_ENABLED: "true" };
    const cliPorts = (holdFollow: boolean) => ({
      environment: async () => ({ ...env, ...(holdFollow ? { SNS_FOLLOW_RETRY_AT: String(clock + 60_000) } : {}) }),
      dataDir: dir, now: () => clock,
      browser: async () => { throw new Error("unused"); },
      nativeApi: async (_opts: NativeApiOptions) => {
        const reader = createNativeApiReader({ ...h.context, account: { ...account, username: OWNER } });
        return {
          ...reader.port, ...reader.persona, ...createNativeApiEffects({ ...h.context, account: { ...account, username: OWNER } }, reader),
          close: async () => {},
          followers: async (maxPages: number) => {
            maxPagesSeen.push(maxPages);
            return { status: "ok" as const, value: {
              ownerId: "100", ownerUsername: OWNER, pages: 1, complete: true, malformed: 0,
              members: [{ id: "800", username: "follower1", relation: { following: true, followedBy: true, outgoingRequest: false } }],
            } };
          },
        };
      },
    });
    // Run 1 with hold active: executes full scan and persists snapshot BEFORE runStaleUnfollows returns blocked (provider_wait).
    const code1 = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], cliPorts(true));
    expect(code1).toBe(1);
    expect(maxPagesSeen).toEqual([MAX_FOLLOWER_PAGES]);
    expect(await store.followerSnapshot!.read()).toMatchObject({ observedAt: NOW, members: [{ id: "800" }] });

    // Run 2 within minimumSpacing (no hold): uses bounded newest-page scan (3), not MAX_FOLLOWER_PAGES.
    clock += 60_000;
    await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], cliPorts(false));
    expect(maxPagesSeen.at(-1)).toBe(3);

    // Run 3 at FULL_FOLLOWER_SCAN_INTERVAL_MS while follow hold is still active (< 6h hold pacing): keeps bounded 3-page scan.
    clock += FULL_FOLLOWER_SCAN_INTERVAL_MS;
    const codeHeld = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], cliPorts(true));
    expect(codeHeld).toBe(1);
    expect(maxPagesSeen.at(-1)).toBe(3);

    // Run 4 once 6h hold refresh window has elapsed: runs full MAX_FOLLOWER_PAGES scan and updates snapshot before hold block.
    clock += 6 * 3_600_000;
    const codeRefresh = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], cliPorts(true));
    expect(codeRefresh).toBe(1);
    expect(maxPagesSeen.at(-1)).toBe(MAX_FOLLOWER_PAGES);
    expect(await store.followerSnapshot!.read()).toMatchObject({ observedAt: clock, members: [{ id: "800" }] });
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

test("MAX_UNFOLLOW_CHECKS_PER_RUN bounds probes per run while unfollowSkips avoids dead-head starvation across runs", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  const total = MAX_UNFOLLOW_CHECKS_PER_RUN + 5;
  await seedNonReturner(store, total);
  let clock = NOW;
  const probed: string[] = [];
  const browser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => {
      probed.push(target.id);
      const idNum = Number(target.id);
      // First MAX_UNFOLLOW_CHECKS_PER_RUN targets: mix of renamed, already followed_back, and no longer following.
      if (idNum < 200 + MAX_UNFOLLOW_CHECKS_PER_RUN) {
        if (idNum % 3 === 0) return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, observedAt: clock,
          targetId: target.id, targetUsername: `${target.username}_renamed`, relation: { following: true, followedBy: false, outgoingRequest: false } } };
        if (idNum % 3 === 1) return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, observedAt: clock,
          targetId: target.id, targetUsername: target.username, relation: { following: true, followedBy: true, outgoingRequest: false } } };
        return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, observedAt: clock,
          targetId: target.id, targetUsername: target.username, relation: { following: false, followedBy: false, outgoingRequest: false } } };
      }
      return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, observedAt: clock,
        targetId: target.id, targetUsername: target.username, relation: { following: true, followedBy: false, outgoingRequest: false } } };
    },
    unfollow: async target => ({
      status: "done",
      proof: { ownerId: "100", ownerUsername: OWNER, observedAt: clock, targetId: target.id, targetUsername: target.username,
        relation: { following: false, followedBy: false, outgoingRequest: false } },
    }),
  };
  const ports = { store, browser, now: () => clock, holdUntil: async () => 0 };
  const context = { persona: "eunji" as const, ownerId: "100", ownerUsername: OWNER };

  // Run 1 probes at most MAX_UNFOLLOW_CHECKS_PER_RUN dead-head candidates and stops safely.
  const first = await runStaleUnfollows(context, ports);
  expect(first).toMatchObject({ status: "no_action", attempted: 0, done: 0 });
  expect(probed).toHaveLength(MAX_UNFOLLOW_CHECKS_PER_RUN);

  // Run 2 skips the remembered dead-head candidates immediately and unfollows the first live candidate!
  probed.length = 0;
  clock += 60_000;
  const second = await runStaleUnfollows(context, ports);
  expect(second).toMatchObject({ status: "recorded", attempted: 1, done: 1 });
  expect(probed).toEqual([String(200 + MAX_UNFOLLOW_CHECKS_PER_RUN)]);
  expect(await Bun.file(join(dir, `reciprocity-${ACCOUNT}-unfollow-skips.json`)).exists()).toBe(true);

  // After 7-day TTL expires, previously skipped actors become eligible for fresh checks again.
  probed.length = 0;
  clock += 8 * DAY;
  await runStaleUnfollows(context, ports);
  expect(probed[0]).toBe("200");
});

const scan = (ids: string[], partial: Partial<FollowerScan> = {}): FollowerScan => ({
  ownerId: "100", ownerUsername: OWNER,
  members: ids.map(id => ({ id, username: `actor${id}`, relation: { following: true, followedBy: true, outgoingRequest: false } })),
  pages: 1, complete: true, malformed: 0, ...partial,
});

const seedFollowReturns = async (store: ReturnType<typeof createReciprocityStore>, ids: string[], at: number) => {
  await store.lock();
  try {
    let t = at;
    for (const targetId of ids) {
      const p = evaluateFollowReturn(await store.read(), {
        accountId: ACCOUNT, targetId, targetUsername: `actor${targetId}`, followedBy: true, observedAt: t, now: t,
      });
      if (p.status !== "planned") throw new Error(p.status);
      await store.save(p.journal);
      t++;
      await store.save({ ...p.journal, updatedAt: t, followReturns: p.journal.followReturns!.map(e =>
        e.targetId !== p.followReturn.targetId ? e : { ...e, status: "succeeded" as const, action: "done" as const, completedAt: t }) });
      t++;
    }
  } finally { await store.unlock(); }
};

test("snapshot-proven discovery mutual completes back-delete after 24h + 6h, rejects forged snapshot markers, and upgrades on positive re-read", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await seedNonReturner(store, 1);
  let clock = NOW, followedBy = false;
  await store.lock();
  const initial = recordFollowerSnapshot(undefined, scan(["200"]), { ownerId: "100", ownerUsername: OWNER, now: clock })!;
  await store.followerSnapshot!.save(initial);
  clock += 1000;
  const disappearedAt = clock;
  const gone = recordFollowerSnapshot(initial, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: clock })!;
  await store.followerSnapshot!.save(gone);
  await store.unlock();

  let reads = 0;
  const proof = (target: { id: string; username: string }, override?: Partial<RelationshipProof["relation"]>): RelationshipProof => ({
    ownerId: "100", ownerUsername: OWNER, targetId: target.id, targetUsername: target.username, observedAt: clock,
    relation: { following: true, followedBy, outgoingRequest: false, ...override },
  });
  const browser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => { reads++; return { status: "ok", value: proof(target) }; },
    unfollow: async target => ({ status: "done", proof: proof(target, { following: false, followedBy: false }) }),
  };
  const ctx = { persona: "eunji" as const, ownerId: "100", ownerUsername: OWNER };
  const ports = { store, browser, now: () => clock, holdUntil: async () => 0 };

  // First negative read at disappearance time.
  expect(await runStaleUnfollows(ctx, ports)).toMatchObject({ attempted: 0, done: 0 });
  expect(reads).toBe(1);

  // At +6h (before 24h disappearance grace), no extra probe is sent.
  clock += BACK_DELETE_OBSERVATION_GAP;
  expect(await runStaleUnfollows(ctx, ports)).toMatchObject({ attempted: 0, done: 0 });
  expect(reads).toBe(1);

  // At +24h, second negative read succeeds and persists snapshot provenance cleanly through parseJournal.
  clock = disappearedAt + DAY;
  expect(await runStaleUnfollows(ctx, ports)).toMatchObject({ attempted: 1, done: 1 });
  expect(reads).toBe(2);
  const raw = await readFile(join(dir, `reciprocity-${ACCOUNT}.json`), "utf8");
  const parsed = parseJournal(JSON.parse(raw), ACCOUNT);
  const receipt = parsed.unfollows?.[0]!;
  expect(receipt).toMatchObject({ origin: "back-delete", followSource: "bundle", followedBySource: "snapshot", status: "succeeded" });
  if (receipt.origin !== "back-delete" || receipt.followSource !== "bundle") throw new Error("unexpected receipt");

  // Reject forged followedBySource: "snapshot" on follow-return and when followedByAt >= disappearedAt.
  expect(() => parseJournal({ ...parsed, unfollows: [{
    ...receipt, followSource: "follow-return", originPostId: undefined,
  }] }, ACCOUNT)).toThrow();
  expect(() => parseJournal({ ...parsed, unfollows: [{
    ...receipt, followedByAt: receipt.disappearedAt,
  }] }, ACCOUNT)).toThrow();
  const baseJournal = { ...parsed, unfollows: undefined };
  expect(() => evaluateUnfollow(baseJournal, {
    accountId: ACCOUNT, targetId: receipt.targetId, targetUsername: receipt.targetUsername,
    origin: "back-delete", followSource: "bundle", originPostId: receipt.originPostId,
    originAttemptedAt: receipt.originAttemptedAt, followedAt: receipt.followedAt,
    followedBySource: "snapshot", followedByAt: receipt.disappearedAt, disappearedAt: receipt.disappearedAt,
    firstMissing: receipt.firstMissing, proof: receipt.proof, now: receipt.attemptedAt,
  })).toThrow();

  // Separate store: a positive re-observation resets the episode and upgrades provenance to journal-backed.
  const dir2 = await createTempDir("unfollow-upgrade-");
  try {
    const store2 = createReciprocityStore(dir2, ACCOUNT);
    await seedNonReturner(store2, 1);
    clock = NOW;
    followedBy = false;
    await store2.lock();
    const s1 = recordFollowerSnapshot(undefined, scan(["200"]), { ownerId: "100", ownerUsername: OWNER, now: clock })!;
    await store2.followerSnapshot!.save(s1);
    clock += 1000;
    const s2 = recordFollowerSnapshot(s1, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: clock })!;
    await store2.followerSnapshot!.save(s2);
    await store2.unlock();
    const ports2 = { ...ports, store: store2 };
    expect(await runStaleUnfollows(ctx, ports2)).toMatchObject({ attempted: 0 });
    clock += DAY;
    followedBy = true;
    expect(await runStaleUnfollows(ctx, ports2)).toMatchObject({ attempted: 0 });
    const upgraded = backDeleteCandidates(await store2.read(), { ...ctx, now: clock, holdUntil: 0, snapshot: s2 });
    expect(upgraded[0]).toMatchObject({ id: "200", followedByAt: clock });
    expect(upgraded[0]?.followedBySource).toBeUndefined();
    clock += 1000;
    followedBy = false;
    expect(await runStaleUnfollows(ctx, ports2)).toMatchObject({ attempted: 0 });
    clock += DAY;
    expect(await runStaleUnfollows(ctx, ports2)).toMatchObject({ attempted: 1, done: 1 });
    const doneReceipt = (await store2.read()).unfollows?.[0]!;
    expect(doneReceipt).toMatchObject({ origin: "back-delete", followSource: "bundle", status: "succeeded" });
    expect("followedBySource" in doneReceipt).toBe(false);
  } finally { await removeTempDir(dir2); }
});

test("hit-and-run reciprocal follow absent from complete snapshot anchors disappearance and resets on reappearance", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  const followedAt = NOW - 3 * DAY;
  await seedFollowReturns(store, ["300"], followedAt);
  const ctx = { persona: "eunji" as const, ownerId: "100", ownerUsername: OWNER };

  // Snapshot older than followedByAt does not trigger hit-and-run detection.
  const olderSnap = recordFollowerSnapshot(undefined, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: followedAt - 1000 })!;
  expect(backDeleteCandidates(await store.read(), { ...ctx, now: NOW, holdUntil: 0, snapshot: olderSnap })).toEqual([]);

  // Complete snapshot newer than followedByAt missing actor300 flags hit-and-run at snapshot.observedAt.
  let clock = NOW;
  await store.lock();
  let snap = recordFollowerSnapshot(undefined, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: clock })!;
  await store.followerSnapshot!.save(snap);
  await store.unlock();
  expect(backDeleteCandidates(await store.read(), { ...ctx, now: clock, holdUntil: 0, snapshot: snap })).toMatchObject([
    { id: "300", origin: "back-delete", followSource: "follow-return", disappearedAt: NOW },
  ]);

  const proof = (target: { id: string; username: string }, override?: Partial<RelationshipProof["relation"]>): RelationshipProof => ({
    ownerId: "100", ownerUsername: OWNER, targetId: target.id, targetUsername: target.username, observedAt: clock,
    relation: { following: true, followedBy: false, outgoingRequest: false, ...override },
  });
  const browser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => ({ status: "ok", value: proof(target) }),
    unfollow: async target => ({ status: "done", proof: proof(target, { following: false }) }),
  };
  const ports = { store, now: () => clock, holdUntil: async () => 0, browser };
  expect(await runStaleUnfollows(ctx, ports)).toMatchObject({ attempted: 0 });

  // A newer complete snapshot still missing actor300 keeps disappearedAt anchored to firstMissing (NOW).
  clock += 2 * 3_600_000;
  await store.lock();
  snap = recordFollowerSnapshot(snap, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: clock })!;
  await store.followerSnapshot!.save(snap);
  await store.unlock();
  expect(backDeleteCandidates(await store.read(), { ...ctx, now: clock, holdUntil: 0, snapshot: snap })).toMatchObject([
    { id: "300", disappearedAt: NOW },
  ]);

  // Reappearing in a newer complete snapshot resets hit-and-run candidacy cleanly.
  const reappeared = recordFollowerSnapshot(snap, scan(["300", "999"]), { ownerId: "100", ownerUsername: OWNER, now: clock + 1000 })!;
  expect(backDeleteCandidates(await store.read(), { ...ctx, now: clock + 1000, holdUntil: 0, snapshot: reappeared })).toEqual([]);

  // Without reappearance, completing 24h disappearance grace executes unfollow cleanly.
  clock = NOW + DAY;
  expect(await runStaleUnfollows(ctx, ports)).toMatchObject({ attempted: 1, done: 1 });
  expect((await store.read()).unfollows?.[0]).toMatchObject({
    origin: "back-delete", followSource: "follow-return", disappearedAt: NOW, firstMissing: { observedAt: NOW }, status: "succeeded",
  });
});

test("back-delete remembers unavailable and renamed skips without honoring old followed_back skips and honors MAX_UNFOLLOW_PROBE_MS", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await seedFollowReturns(store, ["300", "301", "302"], NOW - 10 * DAY);
  const ctx = { persona: "eunji" as const, ownerId: "100", ownerUsername: OWNER };
  await store.lock();
  const s1 = recordFollowerSnapshot(undefined, scan(["300", "301", "302"]), { ownerId: "100", ownerUsername: OWNER, now: NOW - DAY })!;
  await store.followerSnapshot!.save(s1);
  const s2 = recordFollowerSnapshot(s1, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: NOW })!;
  await store.followerSnapshot!.save(s2);
  // An older followed_back skip from non-returner days must not block back-delete verification.
  await store.unfollowSkips!.save(rememberUnfollowSkip([], "302", "followed_back", NOW));
  await store.unlock();

  let clock = NOW + DAY;
  const probed: string[] = [];
  const browser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => {
      probed.push(target.id);
      if (target.id === "300") return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable" }, "target");
      if (target.id === "301") return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, observedAt: clock,
        targetId: target.id, targetUsername: `${target.username}_renamed`, relation: { following: true, followedBy: false, outgoingRequest: false } } };
      return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, observedAt: clock,
        targetId: target.id, targetUsername: target.username, relation: { following: true, followedBy: false, outgoingRequest: false } } };
    },
    unfollow: async target => ({ status: "done", proof: { ownerId: "100", ownerUsername: OWNER, observedAt: clock,
      targetId: target.id, targetUsername: target.username, relation: { following: false, followedBy: false, outgoingRequest: false } } }),
  };
  const ports = { store, browser, now: () => clock, holdUntil: async () => 0 };

  // Run 1 probes 300 (unavailable), 301 (renamed), and 302 (firstMissing recorded despite old followed_back skip).
  expect(await runStaleUnfollows(ctx, ports)).toMatchObject({ attempted: 0, done: 0 });
  expect(probed).toEqual(["300", "301", "302"]);

  // Run 2 skips 300 and 301 immediately and unfollows 302 after 6h.
  probed.length = 0;
  clock += BACK_DELETE_OBSERVATION_GAP;
  expect(await runStaleUnfollows(ctx, ports)).toMatchObject({ attempted: 1, done: 1 });
  expect(probed).toEqual(["302"]);
  expect((await store.read()).unfollows?.[0]?.targetId).toBe("302");

  // MAX_UNFOLLOW_PROBE_MS stops slow probe loops before MAX_UNFOLLOW_CHECKS_PER_RUN.
  const dir2 = await createTempDir("unfollow-probe-budget-");
  try {
    const store2 = createReciprocityStore(dir2, ACCOUNT);
    const ids = Array.from({ length: 10 }, (_, i) => String(400 + i));
    await seedFollowReturns(store2, ids, NOW - 10 * DAY);
    await store2.lock();
    const b1 = recordFollowerSnapshot(undefined, scan(ids), { ownerId: "100", ownerUsername: OWNER, now: NOW - DAY })!;
    await store2.followerSnapshot!.save(b1);
    await store2.followerSnapshot!.save(recordFollowerSnapshot(b1, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: NOW })!);
    await store2.unlock();
    let t = NOW + DAY, slowProbes = 0;
    const stepMs = Math.ceil(MAX_UNFOLLOW_PROBE_MS / 3);
    const slowBrowser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
      relationship: async target => {
        slowProbes++;
        t += stepMs;
        return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, observedAt: t,
          targetId: target.id, targetUsername: target.username, relation: { following: true, followedBy: false, outgoingRequest: false } } };
      },
      unfollow: async () => ({ status: "uncertain" }),
    };
    await runStaleUnfollows(ctx, { store: store2, browser: slowBrowser, now: () => t, holdUntil: async () => 0 });
    expect(slowProbes).toBe(3);
    expect(slowProbes).toBeLessThan(MAX_UNFOLLOW_CHECKS_PER_RUN);
  } finally { await removeTempDir(dir2); }
});

test("unfollow plan CLI outputs accurate summary counts without modifying state files", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  // Seed 5 back-delete candidates: 300 (ready), 301 (waiting 6h gap), 302 (needs first check), 303 (profile_unavailable skip), 304 (followed_back skip + ready).
  await seedFollowReturns(store, ["300", "301", "302", "303", "304"], NOW - 10 * DAY);
  // Seed 2 non-returners: 200 (eligible at 4d) and 201 (too young at 2d, < 3d humanAge).
  await store.lock();
  for (const [id, at] of [["200", NOW - 4 * DAY], ["201", NOW - 2 * DAY]] as const) {
    const p = evaluateReciprocity(await store.read(), {
      accountId: ACCOUNT, source: "discovery", targetUsername: `actor${id}`, targetWebId: id, postId: `9${id}`, now: at, cap: null,
    });
    if (p.status !== "planned") throw new Error(p.status);
    await store.save(p.journal, { cap: null });
    await store.save({ ...p.journal, updatedAt: at + 1, entries: p.journal.entries.map(e => e.postId !== p.entry.postId
      ? e : { ...e, status: "succeeded" as const, completedAt: at + 1, actions: { follow: "done" as const, like: "done" as const, repost: "done" as const } }) });
  }
  const s1 = recordFollowerSnapshot(undefined, scan(["300", "301", "302", "303", "304"]), { ownerId: "100", ownerUsername: OWNER, now: NOW - 2 * DAY })!;
  await store.followerSnapshot!.save(s1);
  await store.followerSnapshot!.save(recordFollowerSnapshot(s1, scan(["999"]), { ownerId: "100", ownerUsername: OWNER, now: NOW - DAY })!);
  const proofAt = (id: string, observedAt: number): RelationshipProof => ({
    ownerId: "100", ownerUsername: OWNER, targetId: id, targetUsername: `actor${id}`, observedAt,
    relation: { following: true, followedBy: false, outgoingRequest: false },
  });
  for (const obs of [proofAt("300", NOW - DAY + 10), proofAt("304", NOW - DAY + 10), proofAt("301", NOW - 1000)]) {
    const j = await store.read();
    await store.save({ ...j, updatedAt: obs.observedAt, unfollowObservations: [...(j.unfollowObservations ?? []), obs] });
  }
  let skips = rememberUnfollowSkip([], "303", "profile_unavailable", NOW - 1000);
  skips = rememberUnfollowSkip(skips, "304", "followed_back", NOW - 1000);
  await store.unfollowSkips!.save(skips);
  await store.unlock();

  const journalBefore = await readFile(join(dir, `reciprocity-${ACCOUNT}.json`), "utf8");
  const snapBefore = await readFile(join(dir, `reciprocity-${ACCOUNT}-follower-snapshot.json`), "utf8");
  const skipsBefore = await readFile(join(dir, `reciprocity-${ACCOUNT}-unfollow-skips.json`), "utf8");
  const outputs: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(line => { outputs.push(JSON.parse(String(line))); });
  try {
    expect(await runUnfollowPlanCli(["plan"], {
      dataDir: dir, now: () => NOW, environment: async () => ({
        SNS_PERSONA: "eunji", THREADS_USER_ID: ACCOUNT, THREADS_USERNAME: OWNER, SNS_BROWSER_ACCOUNT_ID: "100",
      }),
    })).toBe(0);
  } finally { log.mockRestore(); }

  expect(outputs[0]).toMatchObject({
    status: "planned", reportOnly: true,
    summary: {
      backDelete: 5, backDeleteReady: 4, backDeleteNeedsFirstCheck: 2, backDeleteWaitingGap: 1,
      nonReturner: 2, nonReturnerReady: 1, skippedActive: 1,
    },
  });
  expect(await readFile(join(dir, `reciprocity-${ACCOUNT}.json`), "utf8")).toBe(journalBefore);
  expect(await readFile(join(dir, `reciprocity-${ACCOUNT}-follower-snapshot.json`), "utf8")).toBe(snapBefore);
  expect(await readFile(join(dir, `reciprocity-${ACCOUNT}-unfollow-skips.json`), "utf8")).toBe(skipsBefore);
});

test("runStaleUnfollows and CLI --followers-only honor SNS_FOLLOWERS_DEADLINE_AT without leaving stranded intents", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await seedNonReturner(store, 4);
  const ctx = { persona: "eunji" as const, ownerId: "100", ownerUsername: OWNER };

  // 1. Remaining budget < UNFOLLOW_SETTLEMENT_MARGIN_MS stops cleanly before probing any profile.
  let clock = NOW;
  const probed: string[] = [];
  const unfollowed: string[] = [];
  const browser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => {
      probed.push(target.id);
      clock += UNFOLLOW_SETTLEMENT_MARGIN_MS - UNFOLLOW_EFFECT_MARGIN_MS + 10_000;
      return {
        status: "ok",
        value: {
          ownerId: "100", ownerUsername: OWNER, observedAt: clock,
          targetId: target.id, targetUsername: target.username,
          relation: { following: true, followedBy: false, outgoingRequest: false },
        },
      };
    },
    unfollow: async target => {
      unfollowed.push(target.id);
      return {
        status: "done",
        proof: {
          ownerId: "100", ownerUsername: OWNER, observedAt: clock,
          targetId: target.id, targetUsername: target.username,
          relation: { following: false, followedBy: false, outgoingRequest: false },
        },
      };
    },
  };
  const tight = await runStaleUnfollows(ctx, {
    store, browser, now: () => clock, holdUntil: async () => 0,
    deadlineAt: clock + UNFOLLOW_SETTLEMENT_MARGIN_MS,
  });
  expect(tight).toMatchObject({ status: "no_action", attempted: 0, done: 0 });
  expect(probed).toEqual([]);
  expect(unfollowed).toEqual([]);

  // 2. When a slow probe consumes remaining time below UNFOLLOW_EFFECT_MARGIN_MS, no unfollow intent is reserved.
  const slowProbeDeadline = clock + UNFOLLOW_SETTLEMENT_MARGIN_MS + 1;
  const afterSlowProbe = await runStaleUnfollows(ctx, {
    store, browser, now: () => clock, holdUntil: async () => 0,
    deadlineAt: slowProbeDeadline,
  });
  expect(afterSlowProbe).toMatchObject({ status: "no_action", attempted: 0, done: 0 });
  expect(probed).toHaveLength(1);
  expect(unfollowed).toEqual([]);
  expect((await store.read()).unfollows ?? []).toEqual([]);

  // 3. CLI --followers-only with SNS_FOLLOWERS_DEADLINE_AT persists the full snapshot even when the scan leaves
  //    too little time for unfollow probes, and exits 0 without probing past the deadline.
  probed.length = 0;
  const prevDeadline = process.env["SNS_FOLLOWERS_DEADLINE_AT"];
  let cliClock = NOW + 1_000_000;
  process.env["SNS_FOLLOWERS_DEADLINE_AT"] = String(cliClock + 600_000);
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  try {
    const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
      environment: async () => ({
        SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_UNFOLLOW_ENABLED: "true",
        SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT, SNS_BROWSER_ACCOUNT_ID: "100",
      }),
      dataDir: dir, now: () => cliClock, browser: async () => { throw new Error("unused"); },
      nativeApi: async () => ({
        close: async () => {},
        identity: async () => ({ status: "ok", value: OWNER }),
        followers: async () => {
          // Simulate a 500s full scan leaving 100s (< UNFOLLOW_SETTLEMENT_MARGIN_MS = 120s) before deadline.
          cliClock += 500_000;
          return {
            status: "ok",
            value: {
              ownerId: "100", ownerUsername: OWNER, pages: 120, complete: true, malformed: 0,
              members: [{ id: "999", username: "keeper", relation: { followedBy: true, following: true, outgoingRequest: false } }],
            },
          };
        },
        planFollowBack: async () => ({ status: "ok", value: "already" }),
        followBack: async () => ({ status: "ok", value: "already" }),
        relationship: browser.relationship,
        unfollow: browser.unfollow,
      }) as never,
    });
    expect(code).toBe(0);
    expect(probed).toEqual([]);
    expect((await store.followerSnapshot!.read())?.observedAt).toBe(cliClock);
  } finally {
    if (prevDeadline === undefined) delete process.env["SNS_FOLLOWERS_DEADLINE_AT"];
    else process.env["SNS_FOLLOWERS_DEADLINE_AT"] = prevDeadline;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

test("bounded account-lock wait recovers from transient normal-drafts contention and classifies persistent busy as exit 75", async () => {
  // 1. Transient contention succeeds once released within waitMs and respects deadlineAt.
  let clock = NOW, attempts = 0;
  const acquired = await lockAccountWithin(
    { lock: async () => ++attempts >= 3 },
    { waitMs: 2_000, stepMs: 250, now: () => clock, sleep: async ms => { clock += ms; } },
  );
  expect(acquired).toBe(true);
  expect(attempts).toBe(3);
  expect(clock).toBe(NOW + 500);

  // Stops early without sleeping past the deadline margin.
  let tightAttempts = 0, tightClock = NOW;
  const tight = await lockAccountWithin(
    { lock: async () => { tightAttempts++; return false; } },
    {
      waitMs: 10_000, stepMs: 250, now: () => tightClock,
      deadlineAt: NOW + 30_300, marginMs: 30_000,
      sleep: async ms => { tightClock += ms; },
    },
  );
  expect(tight).toBe(false);
  expect(tightAttempts).toBe(3);
  expect(tightClock).toBe(NOW + 300);

  // 2. CLI --followers-only retries snapshot lock briefly, saves once unlocked, and reports journalBusy (exit 75) when persistently locked.
  const holder = createReciprocityStore(dir, ACCOUNT);
  expect(await holder.lock()).toBe(true);
  const logSpy = spyOn(console, "log").mockImplementation(() => {});
  const errSpy = spyOn(console, "error").mockImplementation(() => {});
  let cliClock = NOW + 2_000_000, sleeps = 0;
  try {
    const runWithSleep = (releaseAtSleep: number | null) => {
      sleeps = 0;
      const report: { status?: string; journalBusy?: boolean } = {};
      return runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
        environment: async () => ({
          SNS_OPERATION_MODE: "review", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_UNFOLLOW_ENABLED: "true",
          SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT, SNS_BROWSER_ACCOUNT_ID: "100",
        }),
        dataDir: dir, now: () => cliClock,
        sleep: async ms => {
          sleeps++;
          cliClock += ms;
          if (releaseAtSleep !== null && sleeps === releaseAtSleep) await holder.unlock();
        },
        browser: async () => { throw new Error("unused"); },
        nativeApi: async () => ({
          close: async () => {},
          identity: async () => ({ status: "ok", value: OWNER }),
          followers: async () => ({
            status: "ok",
            value: {
              ownerId: "100", ownerUsername: OWNER, pages: 1, complete: true, malformed: 0,
              members: [{ id: "999", username: "keeper", relation: { followedBy: true, following: true, outgoingRequest: false } }],
            },
          }),
          planFollowBack: async () => ({ status: "ok", value: "already" }),
          followBack: async () => ({ status: "ok", value: "already" }),
          relationship: async () => { throw new Error("no candidates"); },
          unfollow: async () => { throw new Error("no candidates"); },
        }) as never,
      }, report).then(code => ({ code, report, exit: processExitCode({ code, status: report.status, journalBusy: report.journalBusy }) }));
    };

    // Persistent contention maps unfollow_snapshot_busy -> journalBusy -> exit 75 (not run failure exit 1).
    const busy = await runWithSleep(null);
    expect(busy.code).toBe(1);
    expect(busy.report.journalBusy).toBe(true);
    expect(busy.exit).toBe(75);
    expect(sleeps).toBeGreaterThan(0);

    // Transient contention released during bounded wait saves snapshot and exits 0.
    const recovered = await runWithSleep(2);
    expect(recovered.code).toBe(0);
    expect(recovered.exit).toBe(0);
    expect((await holder.followerSnapshot!.read())?.observedAt).toBe(cliClock - 500);
  } finally {
    await holder.unlock().catch(() => {});
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});
