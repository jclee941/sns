import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateReciprocity, evaluateUnfollow, parseJournal,
  type ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import { runStaleUnfollows } from "../../../src/engagement/unfollow";
import type { ThreadsBrowser, UnfollowResult } from "../../../src/engagement/browser";
import { scopedReadFailure } from "../../../src/engagement/browser";
import type { RelationshipProof } from "../../../src/engagement/unfollow-state";
import { UNFOLLOW_LIMITS } from "../../../src/engagement/unfollow-planning";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
const NOW = 1_794_600_000_000, DAY = 86_400_000, ACCOUNT = "7001";
let dir: string;
beforeEach(async () => { dir = await createTempDir("unfollow-run-"); });
afterEach(async () => { await removeTempDir(dir); });
const context = { persona: "eunji" as const, ownerId: "100", ownerUsername: "owner" };
async function setup(count = 1) {
  const store = createReciprocityStore(dir, ACCOUNT);
  await store.lock();
  for (let i = 0; i < count; i++) {
    const p = evaluateReciprocity(await store.read(), { accountId: ACCOUNT, source: "discovery",
      targetUsername: `actor${i}`, targetWebId: String(200 + i), postId: String(900 + i),
      now: NOW - 10 * DAY + i * 1000, cap: null });
    if (p.status !== "planned") throw new Error(p.status);
    await store.save(p.journal, { cap: null });
    await store.save({ ...p.journal, updatedAt: p.entry.attemptedAt + 1,
      entries: p.journal.entries.map(e => e.postId !== p.entry.postId ? e : {
        ...e, status: "succeeded", completedAt: e.attemptedAt + 1, actions: { follow: "done", like: "done", repost: "done" },
      }) });
  }
  await store.unlock();
  let reads = 0, writes = 0, hold = 0, clock = NOW;
  const proof = (target: { id: string; username: string }): RelationshipProof => ({
    ownerId: "100", ownerUsername: "owner", observedAt: clock, targetId: target.id, targetUsername: target.username,
    relation: { following: true, followedBy: false, outgoingRequest: false },
  });
  const browser: Pick<ThreadsBrowser, "relationship" | "unfollow"> = {
    relationship: async target => { reads++; return { status: "ok", value: proof(target) }; },
    unfollow: async target => {
      const j = await store.read();
      expect(j.unfollows?.find(e => e.targetId === target.id)?.status).toBe("intent");
      writes++;
      return { status: "done", proof: { ...proof(target), relation: { following: false, followedBy: false, outgoingRequest: false } } };
    },
  };
  return { store, browser, proof, counts: () => ({ reads, writes }), setHold: (value: number) => { hold = value; },
    advance: (ms: number) => { clock += ms; }, ports: { store, browser, now: () => clock, holdUntil: async () => hold } };
}
test("at most five reserved removals run and the next run never repeats them", async () => {
  const h = await setup(7);
  const dispatch = h.browser.unfollow!;
  h.browser.unfollow = async target => { const value = await dispatch(target); h.advance(UNFOLLOW_LIMITS.minimumSpacing); return value; };
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "recorded", attempted: 5, done: 5 });
  expect(h.counts()).toEqual({ reads: 5, writes: 5 });
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ attempted: 2, done: 2 });
  expect((await h.store.read()).unfollows).toHaveLength(7);
});
test("ambiguous dispatch is recorded once and never retried after restart", async () => {
  const h = await setup();
  let dispatches = 0;
  h.browser.unfollow = async () => { dispatches++; throw new Error("lost receipt"); };
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "uncertain", attempted: 1, done: 0 });
  const restart = createReciprocityStore(dir, ACCOUNT);
  expect(await runStaleUnfollows(context, { ...h.ports, store: restart })).toMatchObject({ attempted: 0, done: 0 });
  expect(dispatches).toBe(1);
  expect((await restart.read()).unfollows?.[0]?.status).toBe("uncertain");
});
test("runtime provider holds stop before reads and holds arising mid-run stop subsequent dispatch", async () => {
  const h = await setup(2);
  h.setHold(NOW + 1);
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "blocked", reason: "provider_wait" });
  expect(h.counts()).toEqual({ reads: 0, writes: 0 });
  h.setHold(0);
  const dispatch = h.browser.unfollow!;
  h.browser.unfollow = async target => { const receipt = await dispatch(target); h.setHold(Infinity); return receipt; };
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "blocked", attempted: 1, done: 1 });
  expect(h.counts().writes).toBe(1);
});
test("fresh account identity, age, confirmed following and no follow-back gate writes independently of quality", async () => {
  const h = await setup();
  for (const change of [
    { ownerId: "999" }, { ownerUsername: "other" }, { targetId: "999" }, { targetUsername: "other" },
    { observedAt: NOW - 1 }, { observedAt: NOW + 1 },
    { relation: { following: true, followedBy: true, outgoingRequest: false } },
    { relation: { following: false, followedBy: false, outgoingRequest: true } },
  ]) {
    h.browser.relationship = async target => ({ status: "ok", value: { ...h.proof(target), ...change } });
    expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ attempted: 0 });
  }
  expect(h.counts().writes).toBe(0);
  expect(await runStaleUnfollows({ ...context, persona: "jieun" }, h.ports)).toMatchObject({ status: "no_action" });
});
test("mutual older follows do not starve the next non-mutual target", async () => {
  const h = await setup(7);
  h.browser.relationship = async target => ({ status: "ok", value: { ...h.proof(target),
    relation: { following: true, followedBy: target.id !== "206", outgoingRequest: false } } });
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ attempted: 1, done: 1 });
  expect((await h.store.read()).unfollows?.[0]?.targetId).toBe("206");
});
test("read failures never authorize removal; account failures stop even after a target failure", async () => {
  const h = await setup(3);
  let reads = 0;
  h.browser.relationship = async () => {
    reads++;
    return reads === 1 ? scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "unavailable" }, "target") :
      { status: "blocked", reason: "rate_limit", detail: "held", retryAt: NOW + 1000 };
  };
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "blocked", attempted: 0, reason: "rate_limit" });
  expect(reads).toBe(2);
});
test.each(["identity_mismatch", "rate_limit", "missing_data"] as const)(
  "a run-level %s relationship failure still stops candidate processing", async reason => {
    const h = await setup(2);
    let reads = 0;
    h.browser.relationship = async () => {
      reads++;
      return scopedReadFailure({ status: "blocked", reason, detail: "instance_failure" }, "instance");
    };
    expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "blocked", reason, attempted: 0 });
    expect(reads).toBe(1);
    expect(h.counts().writes).toBe(0);
  });
test("a target scope cannot downgrade identity or provider failures into skipped data", async () => {
  const h = await setup(2);
  for (const reason of ["identity_mismatch", "rate_limit"] as const) {
    let reads = 0;
    h.browser.relationship = async () => {
      reads++;
      return scopedReadFailure({ status: "blocked", reason, detail: "target_failure" }, "target");
    };
    expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "blocked", reason, attempted: 0 });
    expect(reads).toBe(1);
  }
});
test("a provider refusal of one profile skips that target for a day instead of failing every run at the same head", async () => {
  const h = await setup(2);
  const rejected: string[] = [];
  h.browser.relationship = async target => {
    if (target.id !== "200") return { status: "ok", value: h.proof(target) };
    rejected.push(target.id);
    return scopedReadFailure({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" }, "target");
  };
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "recorded", attempted: 1, done: 1,
    skipped: [{ targetId: "200", reason: "browser_error", detail: "native_read_provider_rejected" }] });
  expect((await h.store.read()).unfollows?.map(e => e.targetId)).toEqual(["201"]);
  h.advance(UNFOLLOW_LIMITS.minimumSpacing);
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "no_action", attempted: 0 });
  expect(rejected).toEqual(["200"]);
});
test("an instance-scoped provider refusal still stops the run", async () => {
  const h = await setup(2);
  let reads = 0;
  h.browser.relationship = async () => {
    reads++;
    return scopedReadFailure({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" }, "instance");
  };
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "blocked", reason: "browser_error", attempted: 0 });
  expect(reads).toBe(1);
});
test("invalid readback stays uncertain", async () => {
  for (const outcome of [
    { status: "done", proof: { ownerId: "100", ownerUsername: "owner", targetId: "200", targetUsername: "actor0",
      observedAt: NOW, relation: { following: true, followedBy: false, outgoingRequest: false } } },
  ] satisfies UnfollowResult[]) {
    const h = await setup();
    h.browser.unfollow = async () => outcome;
    expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "uncertain", done: 0 });
    expect((await h.store.read()).unfollows?.[0]?.status).toBe("uncertain");
  }
});
test("positively unsent rejection is terminal and cannot reserve again", async () => {
  const h = await setup();
  h.browser.unfollow = async () => ({ status: "blocked", reason: "missing_data", detail: "contract_changed" });
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "blocked", attempted: 1, done: 0 });
  expect((await h.store.read()).unfollows?.[0]?.status).toBe("rejected");
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "no_action", attempted: 0 });
});
test("the daily cap blocks the removal after the daily limit without more live reads", async () => {
  const h = await setup(0);
  const total = UNFOLLOW_LIMITS.daily + 1;
  const prior = UNFOLLOW_LIMITS.daily - UNFOLLOW_LIMITS.perRun;
  let j: ReciprocityJournal = { version: 1, accountId: ACCOUNT, updatedAt: 0, entries: [] };
  for (let i = 0; i < total; i++) {
    const p = evaluateReciprocity(j, {
      accountId: ACCOUNT, source: "discovery", targetUsername: `actor${i}`, targetWebId: String(200 + i),
      postId: String(900 + i), now: NOW - 10 * DAY + i * 1000, cap: null,
    });
    if (p.status !== "planned") throw new Error(p.status);
    j = {
      ...p.journal, updatedAt: p.entry.attemptedAt + 1,
      entries: p.journal.entries.map(e => e.postId !== p.entry.postId ? e : {
        ...e, status: "succeeded" as const, completedAt: e.attemptedAt + 1,
        actions: { follow: "done" as const, like: "done" as const, repost: "done" as const },
      }),
    };
  }
  for (let i = 0; i < prior; i++) {
    const at = NOW + i * UNFOLLOW_LIMITS.minimumSpacing;
    const target = { id: String(200 + i), username: `actor${i}` };
    const e = j.entries[i]!;
    const p = evaluateUnfollow(j, {
      accountId: ACCOUNT, targetId: target.id, targetUsername: target.username,
      originPostId: e.postId, originAttemptedAt: e.attemptedAt, followedAt: e.completedAt!,
      proof: {
        ownerId: "100", ownerUsername: "owner", observedAt: at, targetId: target.id, targetUsername: target.username,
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
          ownerId: "100", ownerUsername: "owner", observedAt: at + 1, targetId: target.id, targetUsername: target.username,
          relation: { following: false, followedBy: false, outgoingRequest: false },
        },
      } : u),
    };
  }
  await writeFile(join(dir, `reciprocity-${ACCOUNT}.json`), JSON.stringify(parseJournal(j, ACCOUNT)) + "\n");
  h.advance(prior * UNFOLLOW_LIMITS.minimumSpacing);
  for (let i = 0; i < UNFOLLOW_LIMITS.perRun; i++) {
    if (i) h.advance(UNFOLLOW_LIMITS.minimumSpacing);
    expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ attempted: 1, done: 1 });
  }
  h.advance(UNFOLLOW_LIMITS.minimumSpacing);
  expect(await runStaleUnfollows(context, h.ports)).toMatchObject({ status: "no_action", attempted: 0, reason: "daily_cap" });
  expect(h.counts()).toEqual({ reads: UNFOLLOW_LIMITS.perRun, writes: UNFOLLOW_LIMITS.perRun });
  expect((await h.store.read()).unfollows).toHaveLength(UNFOLLOW_LIMITS.daily);
});
test("a failed durable reservation or existing account lock prevents dispatch", async () => {
  const h = await setup();
  expect(await h.store.lock()).toBe(true);
  const other = createReciprocityStore(dir, ACCOUNT);
  expect(await runStaleUnfollows(context, { ...h.ports, store: other }))
    .toMatchObject({ status: "blocked", reason: "account_busy", attempted: 0 });
  await h.store.unlock();
  const failed = { ...h.store, save: async () => { throw new Error("durable write failed"); } };
  await expect(runStaleUnfollows(context, { ...h.ports, store: failed })).rejects.toThrow("durable write failed");
  expect(h.counts().writes).toBe(0);
  expect((await h.store.read()).unfollows).toBeUndefined();
});
