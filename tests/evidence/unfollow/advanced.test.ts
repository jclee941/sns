import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateFollowReturn, evaluateReciprocity, evaluateUnfollow, parseJournal } from "../../../src/engagement/reciprocity-journal";
import { recordFollowerSnapshot } from "../../../src/engagement/follower-snapshot";
import { backDeleteCandidates, BACK_DELETE_OBSERVATION_GAP } from "../../../src/engagement/back-delete";
import { rankUnfollows, readUnfollowInbox, engagementTimes } from "../../../src/engagement/unfollow-policy";
import { runStaleUnfollows } from "../../../src/engagement/unfollow";
import { runUnfollowPlanCli } from "../../../src/engagement/unfollow-cli";
import { UNFOLLOW_LIMITS } from "../../../src/engagement/unfollow-planning";
import { createThreadsWebhookInbox } from "../../../src/integrations/threads-webhook-inbox";
import { scopedReadFailure, type FollowerScan, type ThreadsBrowser } from "../../../src/engagement/browser";
import { sameRelationship, type RelationshipProof } from "../../../src/engagement/unfollow-state";
import type { QualityCacheEntry } from "../../../src/engagement/account-quality";
import { WEB_REACTION_SOURCE } from "../../../src/engagement/browser-reactions";
import { runFollowerOnly } from "../../../src/engagement/reciprocity-browser-run";
import { fixture as followerFixture } from "../target-continuity/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_794_600_000_000, DAY = 86_400_000, ACCOUNT = "7001";
const context = { persona: "eunji" as const, ownerId: "100", ownerUsername: "demo_acct" };
let dir: string;
beforeEach(async () => { dir = await createTempDir("unfollow-advanced-"); });
afterEach(async () => { await removeTempDir(dir); });
const scan = (ids: string[], partial: Partial<FollowerScan> = {}): FollowerScan => ({
  ownerId: "100", ownerUsername: context.ownerUsername, members: ids.map(id => ({
    id, username: `actor${id}`, relation: { following: true, followedBy: true, outgoingRequest: false },
  })), pages: 1, complete: true, malformed: 0, ...partial,
});
async function fixture(options: { stale?: number; reciprocal?: number; at?: number; action?: "done" | "already" | "requested"; snapshot?: boolean } = {}) {
  const store = createReciprocityStore(dir, ACCOUNT);
  await store.lock();
  let t = options.at ?? NOW - 10 * DAY;
  for (let i = 0; i < (options.stale ?? 0); i++) {
    const p = evaluateReciprocity(await store.read(), { accountId: ACCOUNT, source: "discovery", targetWebId: String(200 + i),
      targetUsername: `actor${200 + i}`, postId: String(900 + i), now: t++, cap: null });
    if (p.status !== "planned") throw new Error(p.status);
    await store.save(p.journal, { cap: null });
    await store.save({ ...p.journal, updatedAt: t, entries: p.journal.entries.map(e => e.postId !== p.entry.postId ? e : {
      ...e, status: "succeeded", completedAt: t, actions: { follow: "done", like: "done", repost: "done" },
    }) });
    t++;
  }
  for (let i = 0; i < (options.reciprocal ?? 1); i++) {
    const p = evaluateFollowReturn(await store.read(), { accountId: ACCOUNT, targetId: String(300 + i),
      targetUsername: `actor${300 + i}`, followedBy: true, observedAt: t, now: t });
    if (p.status !== "planned") throw new Error(p.status);
    await store.save(p.journal);
    t++;
    await store.save({ ...p.journal, updatedAt: t, followReturns: p.journal.followReturns!.map(e => e.targetId !== p.followReturn.targetId ? e : {
      ...e, status: "succeeded", action: options.action ?? "done", completedAt: t,
    }) });
    t++;
  }
  const ids = Array.from({ length: options.reciprocal ?? 1 }, (_, i) => String(300 + i));
  if (options.snapshot !== false && ids.length > 0) {
    const present = recordFollowerSnapshot(undefined, scan(ids), { ...context, now: Math.max(t, NOW - DAY) })!;
    await store.followerSnapshot!.save(present);
    await store.followerSnapshot!.save(recordFollowerSnapshot(present, scan(["999"]), { ...context, now: NOW })!);
  }
  await store.unlock();
  let clock = NOW, reads = 0, writes = 0, fail = false, hold = 0;
  const relation = (target: { id: string; username: string }): RelationshipProof => ({
    ownerId: context.ownerId, ownerUsername: context.ownerUsername,
    targetId: target.id, targetUsername: target.username, observedAt: clock,
    relation: { followedBy: false, following: true, outgoingRequest: false },
  });
  const browser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => {
      reads++;
      return fail ? scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "fixture_unavailable" }, "target") :
        { status: "ok", value: relation(target) };
    },
    unfollow: async target => {
      writes++;
      expect((await store.read()).unfollows?.find(e => e.targetId === target.id)?.status).toBe("intent");
      return { status: "done", proof: { ...relation(target), relation: { following: false, followedBy: false, outgoingRequest: false } } };
    },
  };
  const ports = { store, browser, now: () => clock, holdUntil: async () => hold };
  return { store, browser, ports, relation, ids, now: () => clock, advance: (ms: number) => { clock += ms; },
    counts: () => ({ reads, writes }), fail: (value: boolean) => { fail = value; }, hold: (value: number) => { hold = value; },
    run: () => runStaleUnfollows(context, ports),
    snapshot: async (members: string[], partial: Partial<FollowerScan> = {}) => {
      await store.lock();
      try {
        const before = await store.followerSnapshot!.read();
        const next = recordFollowerSnapshot(before, scan(members, partial), { ...context, now: clock });
        if (next && next !== before) await store.followerSnapshot!.save(next);
      } finally { await store.unlock(); }
    } };
}
test("only complete snapshot differences create disappeared follower candidates", async () => {
  const h = await fixture({ snapshot: false });
  await h.snapshot(h.ids);
  const first = (await h.store.followerSnapshot!.read())!;
  h.advance(1);
  await h.snapshot([], { complete: false });
  await h.snapshot([], { malformed: 1 });
  await h.snapshot([]);
  expect(await h.store.followerSnapshot!.read()).toEqual(first);
  expect(backDeleteCandidates(await h.store.read(), { ...context, now: h.now(), holdUntil: 0, snapshot: first })).toEqual([]);
  await h.snapshot(["999"]);
  const next = (await h.store.followerSnapshot!.read())!;
  expect(next.members.find(e => e.id === "300")).toEqual({ id: "300", firstSeen: NOW, lastSeen: NOW, disappearedAt: NOW + 1 });
  expect(backDeleteCandidates(await h.store.read(), { ...context, now: h.now(), holdUntil: 0, snapshot: next })).toHaveLength(1);
});
test("a fresh owner rename preserves follower history through the locked snapshot store", async () => {
  const h = await fixture({ snapshot: false });
  const oldOwner = { ...context, ownerUsername: "old_owner" };
  const initial = recordFollowerSnapshot(undefined, scan(["300", "999"], { ownerUsername: oldOwner.ownerUsername }),
    { ...oldOwner, now: NOW - DAY })!;
  await h.store.lock();
  try { await h.store.followerSnapshot!.save(initial); } finally { await h.store.unlock(); }
  const next = recordFollowerSnapshot(initial, scan(["999"]), { ...context, now: NOW })!;
  await h.store.lock();
  try { await h.store.followerSnapshot!.save(next); } finally { await h.store.unlock(); }
  expect(await h.store.followerSnapshot!.read()).toEqual({
    ownerId: "100", ownerUsername: context.ownerUsername, observedAt: NOW,
    members: [
      { id: "999", firstSeen: NOW - DAY, lastSeen: NOW },
      { id: "300", firstSeen: NOW - DAY, lastSeen: NOW - DAY, disappearedAt: NOW },
    ],
  });
  expect(() => recordFollowerSnapshot(next, scan(["999"], { ownerUsername: "old_owner" }),
    { ...context, now: NOW + 1 })).toThrow();
  const other = recordFollowerSnapshot(undefined, scan(["999"], { ownerId: "101" }),
    { ...context, ownerId: "101", now: NOW + 1 })!;
  await h.store.lock();
  await expect(h.store.followerSnapshot!.save(other)).rejects.toThrow();
  await expect(h.store.unlock()).rejects.toThrow("io");
  expect(await h.store.followerSnapshot!.read()).toEqual(next);
});
test("back-delete snapshots and relationship proofs from an older owner handle still match by account ID", async () => {
  const h = await fixture({ snapshot: false });
  const oldOwner = { ...context, ownerUsername: "old_owner" };
  const present = recordFollowerSnapshot(undefined, scan(h.ids, { ownerUsername: oldOwner.ownerUsername }),
    { ...oldOwner, now: NOW - DAY })!;
  const gone = recordFollowerSnapshot(present, scan(["999"], { ownerUsername: oldOwner.ownerUsername }),
    { ...oldOwner, now: NOW })!;
  const journal = await h.store.read();
  const at = { ...context, now: NOW + 1, holdUntil: 0 };
  expect(backDeleteCandidates(journal, { ...at, snapshot: gone })).toHaveLength(1);
  expect(backDeleteCandidates(journal, { ...at, snapshot: { ...gone, ownerId: "101" } })).toEqual([]);
  const target = { id: "300", username: "actor300" };
  const proof = h.relation(target);
  expect(sameRelationship({ ...proof, ownerUsername: "old_owner" }, proof)).toBe(true);
  expect(sameRelationship({ ...proof, ownerId: "101" }, proof)).toBe(false);
});
test.each(["non-returner", "back-delete"] as const)(
  "a target-pending follower run still executes unrelated eligible %s without replaying the pending actor", async kind => {
  const h = await fixture(kind === "non-returner" ? { stale: 1, reciprocal: 0, snapshot: false } : {});
  if (kind === "back-delete") {
    await h.run();
    h.advance(DAY);
  }
  await h.store.lock();
  const pending = evaluateReciprocity(await h.store.read(), { accountId: ACCOUNT, source: "inbound",
    targetUsername: "pending_actor", targetWebId: "800", postId: "980", now: h.now() - 1, cap: null });
  if (pending.status !== "planned") throw new Error(pending.status);
  await h.store.save(pending.journal, { cap: null });
  await h.store.save({ ...pending.journal, entries: pending.journal.entries.map(e =>
    e === pending.entry ? { ...e, status: "uncertain" as const } : e) });
  await h.store.unlock();
  const before = (await h.store.read()).entries;
  const f = await followerFixture([]);
  let passes = 0;
  const unexpected = async (): Promise<never> => { throw new Error("pending actor must never be replayed"); };
  try {
    const result = await runFollowerOnly({ owner: context.ownerUsername, limit: 1, execute: true }, {
      store: h.store, now: h.now,
      browser: { ...f.browser, ...h.browser,
        followers: async () => ({ status: "ok", value: scan(["800"], {
          members: [{ id: "800", username: "pending_actor",
            relation: { following: false, followedBy: true, outgoingRequest: false } }],
        }) }),
        planFollowBack: unexpected, followBack: unexpected,
      },
      afterFollowerScan: async (scan, at) => {
        passes++;
        const snapshot = recordFollowerSnapshot(await h.store.followerSnapshot!.read(), scan, { ...context, now: at })!;
        expect(await runStaleUnfollows(context, { ...h.ports, snapshot })).toMatchObject({ done: 1 });
        await h.store.lock();
        try { await h.store.followerSnapshot!.save(snapshot); } finally { await h.store.unlock(); }
        return undefined;
      },
    });
    expect(result).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending",
      followers: { skipped: { target_pending: 1 } } } });
    expect(passes).toBe(1);
    expect(h.counts()).toEqual({ reads: kind === "non-returner" ? 1 : 2, writes: 1 });
    expect((await h.store.read()).entries).toEqual(before);
    expect((await h.store.read()).unfollows?.map(e => e.targetId)).toEqual([kind === "non-returner" ? "200" : "300"]);
    expect(await h.store.followerSnapshot!.read()).toMatchObject({ observedAt: h.now() });
  } finally { await f.close(); }
});
test("snapshots stay in their own sidecar and cannot change or enter the journal", async () => {
  const h = await fixture({ snapshot: false }), path = join(dir, `reciprocity-${ACCOUNT}.json`);
  const before = await readFile(path, "utf8");
  await h.snapshot([]);
  await h.snapshot(h.ids, { complete: false });
  await h.snapshot(h.ids, { malformed: 1 });
  expect(await h.store.followerSnapshot!.read()).toBeUndefined();
  expect(await Bun.file(join(dir, `reciprocity-${ACCOUNT}-follower-snapshot.json`)).exists()).toBe(false);
  await h.snapshot(h.ids);
  h.advance(1);
  await h.snapshot(["999"]);
  expect(await readFile(path, "utf8")).toBe(before);
  const snapshot = await h.store.followerSnapshot!.read();
  expect(snapshot?.members.find(e => e.id === "300")?.disappearedAt).toBe(NOW + 1);
  expect(() => parseJournal({ ...JSON.parse(before), followerSnapshot: snapshot }, ACCOUNT)).toThrow();
});
test("known snapshot followers use two-read back-delete rather than the one-read non-returner route", async () => {
  const h = await fixture({ stale: 1, reciprocal: 0, snapshot: false });
  await h.snapshot(["200"]);
  h.advance(1);
  await h.snapshot(["999"]);
  h.advance(DAY);
  expect(await h.run()).toMatchObject({ attempted: 0, done: 0 });
  expect(h.counts()).toEqual({ reads: 1, writes: 0 });
  expect((await h.store.read()).unfollowObservations).toHaveLength(1);
  h.advance(BACK_DELETE_OBSERVATION_GAP);
  expect(await h.run()).toMatchObject({ attempted: 1, done: 1 });
  expect(h.counts()).toEqual({ reads: 2, writes: 1 });
  expect((await h.store.read()).unfollows?.[0]).toMatchObject({
    origin: "back-delete", followSource: "bundle", followedBySource: "snapshot", status: "succeeded",
  });
});
test("one negative read never qualifies, even long after disappearance", async () => {
  const h = await fixture();
  h.advance(2 * DAY);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect(h.counts()).toEqual({ reads: 1, writes: 0 });
  expect((await h.store.read()).unfollowObservations).toHaveLength(1);
});
test("back-delete waits 24 hours after disappearance and retains both six-hour-separated proofs", async () => {
  const h = await fixture();
  expect(await h.run()).toMatchObject({ attempted: 0 });
  h.advance(BACK_DELETE_OBSERVATION_GAP);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect(h.counts().reads).toBe(1);
  h.advance(DAY - BACK_DELETE_OBSERVATION_GAP);
  expect(await h.run()).toMatchObject({ attempted: 1, done: 1 });
  const j = await h.store.read(), receipt = j.unfollows![0]!;
  expect(j.unfollowObservations).toHaveLength(2);
  expect(receipt).toMatchObject({ origin: "back-delete", followSource: "follow-return", status: "succeeded",
    disappearedAt: NOW, firstMissing: { observedAt: NOW }, proof: { observedAt: NOW + DAY } });
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect(h.counts().writes).toBe(1);
});
test("a late first observation still needs six hours even after the 24-hour grace expires", async () => {
  const h = await fixture();
  h.advance(DAY - 2 * 3_600_000);
  await h.run();
  h.advance(2 * 3_600_000);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  h.advance(4 * 3_600_000);
  expect(await h.run()).toMatchObject({ done: 1 });
});
test("a failed relationship read never supplies disappearance confirmation and backs off for 24 hours", async () => {
  const h = await fixture();
  await h.run();
  h.advance(DAY);
  h.fail(true);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect((await h.store.read()).unfollowObservations).toHaveLength(1);
  expect((await h.store.read()).unfollows).toBeUndefined();
  const readsAfterFailure = h.counts().reads;
  h.fail(false);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect(h.counts().reads).toBe(readsAfterFailure);
  h.advance(DAY);
  expect(await h.run()).toMatchObject({ done: 1 });
});
test("reappearance resets the disappearance episode without rewriting earlier observations", async () => {
  const h = await fixture();
  await h.run();
  h.advance(DAY);
  await h.snapshot(h.ids);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  h.advance(DAY);
  await h.snapshot(["999"]);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect((await h.store.read()).unfollowObservations).toHaveLength(2);
  h.advance(DAY);
  expect(await h.run()).toMatchObject({ done: 1 });
});
test.each(["already", "requested"] as const)("a %s follow-return does not prove our automation followed", async action => {
  const h = await fixture({ action });
  h.advance(4 * DAY);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect(h.counts()).toEqual({ reads: 0, writes: 0 });
});
test("provider holds and incomplete current scans stop back-delete before relationship reads", async () => {
  const h = await fixture();
  h.hold(Infinity);
  expect(await h.run()).toMatchObject({ status: "blocked", reason: "provider_wait" });
  h.hold(0);
  expect(await runStaleUnfollows(context, { ...h.ports, allowBackDelete: false })).toMatchObject({ attempted: 0 });
  expect(h.counts()).toEqual({ reads: 0, writes: 0 });
});
test("uncertain back-delete reservation survives restart and is never replayed", async () => {
  const h = await fixture();
  await h.run();
  h.advance(DAY);
  h.browser.unfollow = async () => ({ status: "uncertain" });
  expect(await h.run()).toMatchObject({ status: "uncertain", attempted: 1 });
  h.advance(DAY);
  expect(await runStaleUnfollows(context, { ...h.ports, store: createReciprocityStore(dir, ACCOUNT) })).toMatchObject({ attempted: 0 });
  expect((await h.store.read()).unfollows?.[0]).toMatchObject({ origin: "back-delete", status: "uncertain" });
});
test("back-delete has priority over older non-returners and shares minimum spacing", async () => {
  const h = await fixture({ stale: 1 });
  // The stale target is temporarily protected while the first disappearance proof is collected.
  await runStaleUnfollows(context, { ...h.ports, inbox: [{ username: "actor200", at: NOW }] });
  h.advance(DAY);
  const ranked = rankUnfollows(await h.store.read(), { ...context, now: h.now(), holdUntil: 0, snapshot: await h.store.followerSnapshot!.read() });
  expect(ranked.map(e => e.kind)).toEqual(["back-delete", "non-returner"]);
  expect(await h.run()).toMatchObject({ attempted: 1, done: 1, reason: "minimum_spacing" });
  expect((await h.store.read()).unfollows?.[0]?.targetId).toBe("300");
  expect(await h.run()).toMatchObject({ attempted: 0, reason: "minimum_spacing" });
  h.advance(UNFOLLOW_LIMITS.minimumSpacing);
  expect(await h.run()).toMatchObject({ attempted: 1, done: 1 });
  expect((await h.store.read()).unfollows?.map(e => e.targetId)).toEqual(["300", "200"]);
});
test("both kinds share the rolling daily cap", async () => {
  const h = await fixture({ stale: 2, reciprocal: 1 });
  await runStaleUnfollows(context, { ...h.ports, inbox: [{ username: "actor200", at: NOW }, { username: "actor201", at: NOW }] });
  let j = await h.store.read();
  const prior = UNFOLLOW_LIMITS.daily - 2;
  const priorEntries = Array.from({ length: prior }, (_, i) => {
    const attemptedAt = NOW - 9 * DAY + i * 1000;
    return {
      source: "discovery" as const, targetUsername: `prior${i}`, targetWebId: String(5000 + i),
      postId: String(9000 + i), attemptedAt, status: "succeeded" as const,
      actions: { follow: "done" as const, like: "done" as const, repost: "done" as const }, completedAt: attemptedAt + 1,
    };
  });
  j = { ...j, entries: [...j.entries, ...priorEntries] };
  for (let i = 0; i < prior; i++) {
    const at = NOW + DAY - UNFOLLOW_LIMITS.daily * UNFOLLOW_LIMITS.minimumSpacing - 10_000 + i * UNFOLLOW_LIMITS.minimumSpacing;
    const e = priorEntries[i]!;
    const p = evaluateUnfollow(j, {
      accountId: ACCOUNT, targetId: e.targetWebId, targetUsername: e.targetUsername,
      originPostId: e.postId, originAttemptedAt: e.attemptedAt, followedAt: e.completedAt,
      proof: {
        ownerId: context.ownerId, ownerUsername: context.ownerUsername, observedAt: at,
        targetId: e.targetWebId, targetUsername: e.targetUsername,
        relation: { following: true, followedBy: false, outgoingRequest: false },
      },
      now: at,
    });
    if (p.status !== "planned") throw new Error(p.status);
    j = {
      ...p.journal, updatedAt: at + 1,
      unfollows: p.journal.unfollows!.map(u => u === p.unfollow ? {
        ...u, status: "succeeded" as const, completedAt: at + 1,
        confirmation: {
          ownerId: context.ownerId, ownerUsername: context.ownerUsername, observedAt: at + 1,
          targetId: e.targetWebId, targetUsername: e.targetUsername,
          relation: { following: false, followedBy: false, outgoingRequest: false },
        },
      } : u),
    };
  }
  await writeFile(join(dir, `reciprocity-${ACCOUNT}.json`), JSON.stringify(parseJournal(j, ACCOUNT)) + "\n");
  h.advance(DAY);
  expect(await h.run()).toMatchObject({ done: 1 }); // back-delete is first.
  expect((await h.store.read()).unfollows?.at(-1)?.targetId).toBe("300");
  h.advance(UNFOLLOW_LIMITS.minimumSpacing);
  expect(await h.run()).toMatchObject({ done: 1 });
  h.advance(UNFOLLOW_LIMITS.minimumSpacing);
  expect(await h.run()).toMatchObject({ attempted: 0, reason: "daily_cap" });
  expect((await h.store.read()).unfollows).toHaveLength(UNFOLLOW_LIMITS.daily);
});
test("quality thresholds are 24 hours for automated accounts and 72 hours for human or unknown accounts", async () => {
  const h = await fixture({ stale: 1, reciprocal: 0, at: NOW - 60 * 3_600_000, snapshot: false });
  const j = await h.store.read(), target = { ...context, now: NOW, holdUntil: 0 };
  const quality = (verdict: QualityCacheEntry["verdict"]): QualityCacheEntry[] => [{
    authorId: "200", verdict, assessedAt: NOW, score: 50, reasons: ["insufficient_evidence"],
  }];
  expect(rankUnfollows(j, target, quality("likely_automated"))[0]?.ready).toBe(true);
  expect(rankUnfollows(j, target, quality("human"))[0]).toMatchObject({ ready: false, reasons: ["human_follow_age", "fresh_relationship_confirmation_required"] });
  expect(rankUnfollows(j, target, quality("unknown"))[0]?.ready).toBe(false);
  expect(rankUnfollows(j, target, [{ ...quality("likely_automated")[0]!, assessedAt: NOW - 4 * DAY }])[0]?.quality).toBe("unknown");
  expect(UNFOLLOW_LIMITS.automatedAge).toBe(DAY);
  expect(UNFOLLOW_LIMITS.humanAge).toBe(3 * DAY);
});
test("48-hour own-engagement grace overrides the shorter automated age threshold", async () => {
  const h = await fixture({ stale: 1, reciprocal: 0, at: NOW - 30 * 3_600_000, snapshot: false });
  const rows = rankUnfollows(await h.store.read(), { ...context, now: NOW, holdUntil: 0 }, [{
    authorId: "200", verdict: "likely_automated", assessedAt: NOW, score: 0, reasons: ["automation_declared"],
  }]);
  expect(rows[0]?.ready).toBe(false);
  expect(rows[0]?.reasons).toContain("recent_own_engagement");
});
test("recent signed inbox interactions protect both kinds even after inbox acknowledgement", async () => {
  const h = await fixture({ stale: 1 });
  const inbox = createThreadsWebhookInbox(dir);
  for (const [field, username] of [["replies", "actor200"], ["likes", "actor300"]]) {
    const receipt = await inbox.record(new TextEncoder().encode(JSON.stringify({
      app_id: "app", topic: "moderate", values: { field, value: { username, id: "9001" } },
    })), NOW - 1);
    await inbox.acknowledge(receipt.id, "queued", NOW);
  }
  const interactions = await readUnfollowInbox(dir, "app", context.ownerUsername, NOW);
  expect(interactions).toHaveLength(2);
  const rows = rankUnfollows(await h.store.read(), { ...context, now: NOW, holdUntil: 0, snapshot: await h.store.followerSnapshot!.read() }, [], interactions);
  expect(rows.every(e => e.reasons.includes("recent_incoming_interaction"))).toBe(true);
  expect(await runStaleUnfollows(context, { ...h.ports, inbox: interactions })).toMatchObject({ attempted: 0 });
  expect(h.counts().reads).toBe(0);
});
test("report-only CLI prints ranked reasons without changing journal bytes or acknowledging inbox", async () => {
  const h = await fixture({ stale: 1 }), outputs: unknown[] = [];
  const before = await readFile(join(dir, `reciprocity-${ACCOUNT}.json`), "utf8");
  const log = spyOn(console, "log").mockImplementation(line => { outputs.push(JSON.parse(String(line))); });
  try {
    const ports = { dataDir: dir, now: h.now, environment: async () => ({
      SNS_PERSONA: "eunji", THREADS_USER_ID: ACCOUNT, THREADS_USERNAME: context.ownerUsername, SNS_BROWSER_ACCOUNT_ID: "100",
    }) };
    expect(await runUnfollowPlanCli(["plan"], ports)).toBe(0);
    expect(await runUnfollowPlanCli(["plan", "--execute"], ports)).toBe(1);
  } finally { log.mockRestore(); }
  expect(outputs[0]).toMatchObject({ status: "planned", reportOnly: true, enabled: false,
    candidates: [{ kind: "back-delete", reasons: ["first_relationship_confirmation_required", "disappearance_grace"] },
      { kind: "non-returner", reasons: ["fresh_relationship_confirmation_required"] }] });
  expect(await readFile(join(dir, `reciprocity-${ACCOUNT}.json`), "utf8")).toBe(before);
  expect(h.counts()).toEqual({ reads: 0, writes: 0 });
});
test("snapshot and relationship evidence stay in the exact owner namespace", async () => {
  const h = await fixture(), j = await h.store.read();
  const snapshot = await h.store.followerSnapshot!.read();
  expect(() => recordFollowerSnapshot(snapshot, scan(["999"]), { ...context, ownerId: "999", now: NOW + 1 })).toThrow();
  expect(backDeleteCandidates(j, { ...context, ownerId: "999", now: NOW, holdUntil: 0, snapshot })).toEqual([]);
  h.browser.relationship = async target => ({ status: "ok", value: { ...h.relation(target), ownerId: "999" } });
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect((await h.store.read()).unfollowObservations).toBeUndefined();
});
test("unknown follow-return effects are never changed by snapshot collection or back-delete selection", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await store.lock();
  const p = evaluateFollowReturn(await store.read(), { accountId: ACCOUNT, targetId: "300", targetUsername: "actor300",
    followedBy: true, observedAt: NOW - 10 * DAY, now: NOW - 10 * DAY });
  if (p.status !== "planned") throw new Error(p.status);
  await store.save(p.journal);
  const uncertain = { ...p.followReturn, status: "uncertain" as const, action: "uncertain" as const };
  await store.save({ ...p.journal, followReturns: [uncertain] });
  const present = recordFollowerSnapshot(undefined, scan(["300"]), { ...context, now: NOW - DAY })!;
  await store.followerSnapshot!.save(present);
  const snapshot = recordFollowerSnapshot(present, scan(["999"]), { ...context, now: NOW })!;
  await store.followerSnapshot!.save(snapshot);
  await store.unlock();
  expect(backDeleteCandidates(await store.read(), { ...context, now: NOW, holdUntil: 0, snapshot })).toEqual([]);
  expect((await store.read()).followReturns).toEqual([uncertain]);
});
test("negative confirmation history is append-only and cannot be backdated or replaced", async () => {
  const h = await fixture();
  await h.run();
  await h.store.lock();
  const j = await h.store.read();
  await expect(h.store.save({ ...j, unfollowObservations: [] })).rejects.toMatchObject({ reason: "history_conflict" });
  await expect(h.store.save({ ...j, unfollowObservations: [{
    ...j.unfollowObservations![0]!, observedAt: NOW - 1,
  }] })).rejects.toMatchObject({ reason: "history_conflict" });
  await h.store.unlock();
});
test("confirmed reciprocal bundles also qualify after complete snapshot loss and two reads", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await store.lock();
  const p = evaluateReciprocity(await store.read(), { accountId: ACCOUNT, source: "discovery",
    targetUsername: "actor300", targetWebId: "300", postId: "903", now: NOW - 10 * DAY, cap: null,
    followOrigin: { observedAt: NOW - 10 * DAY, followedBy: true, following: false, outgoingRequest: false } });
  if (p.status !== "planned") throw new Error(p.status);
  await store.save(p.journal, { cap: null });
  let j = { ...p.journal, updatedAt: NOW - 10 * DAY + 1, entries: [{
    ...p.entry, status: "succeeded" as const, completedAt: NOW - 10 * DAY + 1,
    actions: { follow: "done" as const, like: "done" as const, repost: "done" as const },
  }] };
  await store.save(j);
  const present = recordFollowerSnapshot(undefined, scan(["300"]), { ...context, now: NOW - DAY })!;
  await store.followerSnapshot!.save(present);
  const missing = recordFollowerSnapshot(present, scan(["999"]), { ...context, now: NOW })!;
  await store.followerSnapshot!.save(missing);
  await store.unlock();
  let now = NOW, writes = 0;
  const relation = (): RelationshipProof => ({ ownerId: "100", ownerUsername: context.ownerUsername,
    targetId: "300", targetUsername: "actor300", observedAt: now,
    relation: { following: true, followedBy: false, outgoingRequest: false } });
  const ports = { store, now: () => now, holdUntil: async () => 0, browser: {
    relationship: async () => ({ status: "ok" as const, value: relation() }),
    unfollow: async () => { writes++; return { status: "done" as const, proof: { ...relation(),
      relation: { following: false, followedBy: false, outgoingRequest: false } } }; },
  } };
  await runStaleUnfollows(context, ports);
  now += DAY;
  expect(await runStaleUnfollows(context, ports)).toMatchObject({ done: 1 });
  expect(writes).toBe(1);
  expect((await store.read()).unfollows?.[0]).toMatchObject({ origin: "back-delete", followSource: "bundle", originPostId: "903" });
});
test.each(["comment", "reply", "like", "repost"] as const)("journal %s evidence applies the seven-day incoming grace", async kind => {
  const h = await fixture({ stale: 1, reciprocal: 0, snapshot: false }), j = await h.store.read(), first = j.entries[0]!;
  if (first.status === "requested") throw new Error("Fixture entry must not be a private follow request");
  const proof = { commenter: "actor200", commenterWebId: "200", parentId: "901", parentPermalink: "https://www.threads.com/@demo_acct/post/B",
    replyId: "902", replyPermalink: "https://www.threads.com/@actor200/post/C", repliedAt: NOW - 1000, observedAt: NOW };
  const observed = kind === "comment" ? { ...j, commentObservations: [{ proof, body: "hello", cardAt: NOW - 1000 }] } :
    kind === "reply" ? { ...j, acknowledgements: [{ targetUsername: "actor200", proof, incomingText: "hello", attemptedAt: NOW,
      status: "succeeded" as const, completedAt: NOW, comment: {
        status: "done" as const, text: "thanks", permalink: "https://www.threads.com/@demo_acct/post/D",
      } }] } : { ...j, entries: [...j.entries, {
        ...first, postId: "904", source: "inbound" as const, reaction: { source: WEB_REACTION_SOURCE,
          kind, actor: "actor200", cardAt: NOW - 1000, observedAt: NOW, parentId: "901",
          parentPermalink: "https://www.threads.com/@demo_acct/post/B" } as const,
      }] };
  expect(engagementTimes(observed, { id: "200", username: "actor200" }, []).incoming).toBe(NOW - 1000);
});
test("old incoming comments reread today do not reset the seven-day grace", async () => {
  const h = await fixture({ stale: 1, reciprocal: 0, snapshot: false }), j = await h.store.read();
  const proof = { commenter: "actor200", parentId: "901", parentPermalink: "https://www.threads.com/@demo_acct/post/B",
    replyId: "902", replyPermalink: "https://www.threads.com/@actor200/post/C", repliedAt: NOW - 8 * DAY, observedAt: NOW };
  const observed = { ...j, commentObservations: [{ proof, body: "old", cardAt: NOW - 8 * DAY }] };
  expect(rankUnfollows(observed, { ...context, now: NOW, holdUntil: 0 })[0]?.ready).toBe(true);
});
test("a fresh positive relationship resets both the negative proof and disappearance grace", async () => {
  const h = await fixture();
  await h.run();
  h.advance(DAY);
  const read = h.browser.relationship!;
  h.browser.relationship = async target => ({ status: "ok", value: { ...h.relation(target),
    relation: { following: true, followedBy: true, outgoingRequest: false } } });
  expect(await h.run()).toMatchObject({ attempted: 0 });
  h.advance(1);
  h.browser.relationship = read;
  expect(await h.run()).toMatchObject({ attempted: 0 });
  h.advance(BACK_DELETE_OBSERVATION_GAP);
  expect(await h.run()).toMatchObject({ attempted: 0 });
  h.advance(DAY - BACK_DELETE_OBSERVATION_GAP);
  expect(await h.run()).toMatchObject({ done: 1 });
});
test("observed loss of our own follow excludes a later unjournalled manual refollow", async () => {
  const h = await fixture(), read = h.browser.relationship!;
  h.browser.relationship = async target => ({ status: "ok", value: { ...h.relation(target),
    relation: { following: false, followedBy: false, outgoingRequest: false } } });
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect((await h.store.read()).unfollowObservations).toHaveLength(1);
  h.advance(3 * DAY);
  h.browser.relationship = read;
  expect(await h.run()).toMatchObject({ attempted: 0 });
  expect(h.counts().writes).toBe(0);
});
