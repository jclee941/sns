import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateReciprocity, type ReciprocityEntry, type ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import { planStaleUnfollows, staleAutomationFollows, UNFOLLOW_LIMITS } from "../../../src/engagement/unfollow-planning";
import type { ThreadsBrowser } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { harness, user, now as NOW } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000, ACCOUNT = "7001";
let dir: string;
beforeEach(async () => { dir = await createTempDir("unfollow-planning-"); });
afterEach(async () => { await removeTempDir(dir); });
const context = { persona: "eunji" as const, ownerId: "100", ownerUsername: "owner", now: NOW, holdUntil: 0 };
const entry = (extra: Partial<ReciprocityEntry> = {}): ReciprocityEntry => ({
  source: "discovery", targetUsername: "actor", targetWebId: "200", postId: "964", attemptedAt: NOW - DAY - 1000,
  followOrigin: { observedAt: NOW - DAY - 1000, followedBy: false, following: false, outgoingRequest: false },
  status: "succeeded", completedAt: NOW - DAY, actions: { follow: "done", like: "done", repost: "done" }, ...extra,
} as ReciprocityEntry);
const journal = (entries: readonly ReciprocityEntry[] = [entry()], extra: Partial<ReciprocityJournal> = {}): ReciprocityJournal =>
  ({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries, ...extra });
const relationship = (extra: Partial<{
  readonly ownerId: string; readonly ownerUsername: string; readonly targetId: string; readonly targetUsername: string;
  readonly observedAt: number;
}> = {}): NonNullable<ThreadsBrowser["relationship"]> => async target => ({
  status: "ok", value: { ownerId: "100", ownerUsername: "owner", targetId: target.id, targetUsername: target.username,
    observedAt: NOW, relation: { followedBy: false, following: true, outgoingRequest: false }, ...extra },
});

test("24 hour boundary is inclusive and uses completion as conservative dispatch upper bound", () => {
  expect(staleAutomationFollows(journal(), context)).toHaveLength(1);
  expect(staleAutomationFollows(journal([entry({ completedAt: NOW - DAY + 1 })]), context)).toEqual([]);
  expect(staleAutomationFollows(journal([entry({ completedAt: NOW - DAY - 1 })]), context)).toHaveLength(1);
});
test("manual, already, incoming returns and requested follows never qualify", () => {
  expect(staleAutomationFollows(journal([]), context)).toEqual([]);
  const origins = { observedAt: NOW - DAY - 1000, followedBy: false, following: false, outgoingRequest: false };
  for (const e of [
    entry({ actions: { follow: "already", like: "done", repost: "done" } }),
    entry({ source: "inbound" }), entry({ targetWebId: undefined }),
    entry({ followOrigin: { ...origins, followedBy: true } }),
    entry({ followOrigin: { ...origins, following: true } }),
    entry({ followOrigin: { ...origins, outgoingRequest: true } }),
    entry({ status: "uncertain", completedAt: undefined, actions: { follow: "done", like: "uncertain", repost: "pending" } }),
  ]) expect(staleAutomationFollows(journal([e]), context)).toEqual([]);
});
test("owner-authorized legacy discovery done proves our follow without fabricating origin", () => {
  const legacy = entry({ followOrigin: undefined });
  expect(staleAutomationFollows(journal([legacy]), context)).toHaveLength(1);
  expect(legacy.followOrigin).toBeUndefined();
});
test("pending effects, follow returns, quarantines, provider holds and Jieun are excluded", () => {
  const pending = entry({ postId: "965", status: "uncertain", completedAt: undefined,
    actions: { follow: "uncertain", like: "pending", repost: "pending" } });
  expect(staleAutomationFollows(journal([entry(), pending]), context)).toEqual([]);
  expect(staleAutomationFollows(journal(), { ...context, persona: "jieun" })).toEqual([]);
  expect(staleAutomationFollows(journal(), { ...context, holdUntil: NOW + 1 })).toEqual([]);
  expect(staleAutomationFollows(journal(), { ...context, holdUntil: Infinity })).toEqual([]);
  expect(staleAutomationFollows(journal(undefined, { updatedAt: NOW + 1 }), context)).toEqual([]);
  expect(staleAutomationFollows(journal(undefined, { followReturns: [{
    source: "owner-followers", targetUsername: "actor", targetId: "200", followedBy: true,
    observedAt: NOW - DAY, attemptedAt: NOW - DAY, status: "succeeded", action: "requested", completedAt: NOW - DAY,
  }] }), context)).toEqual([]);
  expect(staleAutomationFollows(journal(undefined, { quarantines: [{
    accountId: ACCOUNT, postId: "964", targetUsername: "actor", attemptedAt: NOW - DAY - 1000, recordedAt: NOW - 1000,
  }] }), context)).toEqual([]);
});
test("fresh exact account-bound relationship alone proves no follow-back; stale and foreign reads skip", async () => {
  expect((await planStaleUnfollows(journal(), context, { relationship: relationship() })).candidates).toHaveLength(1);
  for (const fields of [{ ownerId: "999" }, { ownerUsername: "other" }, { targetId: "999" },
    { targetUsername: "other" }, { observedAt: NOW - 1 }, { observedAt: NOW + 60_001 }]) {
    expect((await planStaleUnfollows(journal(), context, { relationship: relationship(fields) })).candidates).toEqual([]);
  }
  const followed: NonNullable<ThreadsBrowser["relationship"]> = async target => ({
    status: "ok", value: { ownerId: "100", ownerUsername: "owner", targetId: target.id,
      targetUsername: target.username, observedAt: NOW, relation: { followedBy: true, following: true, outgoingRequest: false } },
  });
  expect((await planStaleUnfollows(journal(), context, { relationship: followed })).skipped).toEqual({ followed_back: 1 });
});
test("ambiguous or unavailable relationship never creates an unfollow candidate", async () => {
  for (const relation of [undefined, async () => { throw new Error("read unavailable"); },
    async () => ({ status: "blocked" as const, reason: "rate_limit" as const, detail: "held" })]) {
    expect((await planStaleUnfollows(journal(), context, { relationship: relation })).candidates).toEqual([]);
  }
});
test("bounded dry-run has no mutation, reservation or replay and leaves the journal byte-identical", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  expect(await store.lock()).toBe(true);
  const planned = evaluateReciprocity(await store.read(), { accountId: ACCOUNT, targetUsername: "actor", targetWebId: "200",
    postId: "964", source: "discovery", now: NOW - DAY - 1000, cap: null,
    followOrigin: { followedBy: false, following: false, outgoingRequest: false, observedAt: NOW - DAY - 1000 } });
  if (planned.status !== "planned") throw new Error("expected reservation");
  await store.save(planned.journal, { cap: null });
  await store.save({ ...planned.journal, updatedAt: NOW - DAY, entries: [entry({ reengage: planned.entry.reengage })] });
  await store.unlock();
  const path = join(dir, `reciprocity-${ACCOUNT}.json`), before = await readFile(path, "utf8");
  for (let i = 0; i < 2; i++) {
    const run = await planStaleUnfollows(await store.read(), context, { relationship: relationship() });
    expect(run).toMatchObject({ status: "dry_run", reason: "execution_disabled",
      candidates: [{ username: "actor", id: "200" }] });
  }
  expect(await readFile(path, "utf8")).toBe(before);
  expect((await store.read()).entries[0]?.followOrigin).toEqual(entry().followOrigin);
});
test("future origins cannot be fabricated or backfilled into old journal attempts", async () => {
  const store = createReciprocityStore(dir, ACCOUNT);
  await store.lock();
  const plan = evaluateReciprocity(await store.read(), { accountId: ACCOUNT, targetUsername: "actor", targetWebId: "200",
    postId: "964", source: "discovery", now: NOW - DAY - 1000, cap: null });
  if (plan.status !== "planned") throw new Error("expected reservation");
  await store.save(plan.journal, { cap: null });
  await expect(store.save({ ...plan.journal, entries: [{ ...plan.entry, followOrigin: entry().followOrigin }] }))
    .rejects.toMatchObject({ reason: "history_conflict" });
  await store.unlock();
});
test("per-run read cap is five and repeated authors consume one slot", async () => {
  const entries = Array.from({ length: 12 }, (_, i) => entry({
    targetUsername: `actor${i}`, targetWebId: String(200 + i), postId: String(964 + i),
  }));
  let reads = 0;
  const read = relationship();
  const run = await planStaleUnfollows(journal(entries), context, {
    relationship: async target => { reads++; return read(target); },
  });
  expect(run.candidates).toHaveLength(UNFOLLOW_LIMITS.perRun);
  expect(reads).toBe(5);
  expect(UNFOLLOW_LIMITS.daily).toBe(200); // Dispatch is unavailable, so the actual daily mutation count is zero.
});
test("native relationship reader uses the same exact profile contract as follow confirmation", async () => {
  const actor = user(); actor.friendship_status = { followed_by: false, following: true, outgoing_request: false };
  const h = harness({ byPath: { "/@actor": [actor] }, payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: actor } }] } });
  const found = await createNativeApiReader(h.context).port.relationship!({ id: "200", username: "actor" });
  expect(found).toEqual({ status: "ok", value: { ownerId: "100", ownerUsername: "owner", targetId: "200",
    targetUsername: "actor", observedAt: NOW, relation: { followedBy: false, following: true, outgoingRequest: false } } });
  expect(h.executions.map(e => e.name)).toEqual(["BarcelonaProfilePageDirectQuery"]);
});
