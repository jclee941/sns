import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateReciprocity, evaluateUnfollow, parseJournal, unresolvedTarget,
  type ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import type { RelationshipProof, UnfollowInput } from "../../../src/engagement/unfollow-state";
import { UNFOLLOW_LIMITS } from "../../../src/engagement/unfollow-planning";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_794_600_000_000, DAY = 86_400_000, ACCOUNT = "7001";
let dir: string;
beforeEach(async () => { dir = await createTempDir("unfollow-state-"); });
afterEach(async () => { await removeTempDir(dir); });
const proof = (i = 0, now = NOW): RelationshipProof => ({
  ownerId: "100", ownerUsername: "owner", targetId: String(200 + i), targetUsername: `actor${i}`, observedAt: now,
  relation: { following: true, followedBy: false, outgoingRequest: false },
});
async function seed(count = 1) {
  const store = createReciprocityStore(dir, ACCOUNT);
  expect(await store.lock()).toBe(true);
  for (let i = 0; i < count; i++) {
    const p = evaluateReciprocity(await store.read(), { accountId: ACCOUNT, source: "discovery",
      targetUsername: `actor${i}`, targetWebId: String(200 + i), postId: String(900 + i),
      now: NOW - 2 * DAY + i * 1000, cap: null });
    if (p.status !== "planned") throw new Error("seed reservation");
    await store.save(p.journal, { cap: null });
    await store.save({ ...p.journal, updatedAt: p.entry.attemptedAt + 1,
      entries: p.journal.entries.map(e => e.postId !== p.entry.postId ? e : {
        ...e, status: "succeeded", completedAt: e.attemptedAt + 1, actions: { follow: "done", like: "done", repost: "done" },
      }) });
  }
  return store;
}
function input(j: ReciprocityJournal, i = 0, now = NOW) {
  const e = j.entries[i]!;
  return { accountId: ACCOUNT, targetId: e.targetWebId!, targetUsername: e.targetUsername,
    originPostId: e.postId, originAttemptedAt: e.attemptedAt, followedAt: e.completedAt!,
    proof: proof(i, now), now } satisfies UnfollowInput;
}
test("legacy automation unfollow reserves and round-trips before an observed successful receipt", async () => {
  const store = await seed(), j = await store.read(), p = evaluateUnfollow(j, input(j));
  if (p.status !== "planned") throw new Error(p.status);
  expect(j.entries[0]!.followOrigin).toBeUndefined();
  await store.save(p.journal);
  expect((await store.read()).unfollows).toEqual([p.unfollow]);
  expect(evaluateUnfollow(await store.read(), input(j)).status).toBe("duplicate");
  const confirmation = { ...proof(), observedAt: NOW + 1, relation: { following: false, followedBy: false, outgoingRequest: false } };
  await store.save({ ...p.journal, updatedAt: NOW + 1, unfollows: [{
    ...p.unfollow, status: "succeeded", completedAt: NOW + 1, confirmation,
  }] });
  expect((await store.read()).unfollows?.[0]).toMatchObject({ status: "succeeded", confirmation });
  await store.unlock();
});
test("unknown unfollow is never replayed and blocks broad follows but not independent comments", async () => {
  const store = await seed(), j = await store.read(), p = evaluateUnfollow(j, input(j));
  if (p.status !== "planned") throw new Error(p.status);
  await store.save(p.journal);
  const uncertain = { ...p.journal, unfollows: [{ ...p.unfollow, status: "uncertain" as const }] };
  await store.save(uncertain);
  const current = await store.read();
  expect(evaluateUnfollow(current, input(j)).status).toBe("duplicate");
  expect(unresolvedTarget(current, { targetUsername: "actor0", targetWebId: "200" })).toMatchObject({ action: "unfollow" });
  expect(unresolvedTarget(current, { targetUsername: "actor0", targetWebId: "200", postId: "987", effect: "reply" })).toBeUndefined();
  await expect(store.save(p.journal)).rejects.toMatchObject({ reason: "history_conflict" });
  await store.unlock();
});
test("all reserved attempts consume the rolling daily cap including uncertain effects", async () => {
  let j: ReciprocityJournal = { version: 1, accountId: ACCOUNT, updatedAt: 0, entries: [] };
  for (let i = 0; i <= UNFOLLOW_LIMITS.daily; i++) {
    const p = evaluateReciprocity(j, {
      accountId: ACCOUNT, source: "discovery", targetUsername: `actor${i}`,
      targetWebId: String(200 + i), postId: String(900 + i), now: NOW - 2 * DAY + i * 1000, cap: null,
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
  for (let i = 0; i < UNFOLLOW_LIMITS.daily; i++) {
    const p = evaluateUnfollow(j, input(j, i, NOW + i * UNFOLLOW_LIMITS.minimumSpacing));
    if (p.status !== "planned") throw new Error(p.status);
    j = {
      ...p.journal,
      unfollows: p.journal.unfollows!.map(e =>
        e.targetId === p.unfollow.targetId ? { ...p.unfollow, status: "uncertain" as const } : e),
    };
  }
  await writeFile(join(dir, `reciprocity-${ACCOUNT}.json`), JSON.stringify(parseJournal(j, ACCOUNT)) + "\n");
  const store = createReciprocityStore(dir, ACCOUNT), loaded = await store.read();
  expect(evaluateUnfollow(loaded, input(loaded, UNFOLLOW_LIMITS.daily, NOW + (UNFOLLOW_LIMITS.daily - 1) * UNFOLLOW_LIMITS.minimumSpacing + 1)).status).toBe("quota");
  const afterDay = evaluateUnfollow(loaded, input(loaded, UNFOLLOW_LIMITS.daily, NOW + DAY + 30));
  expect(afterDay.status).toBe("planned");
  if (afterDay.status !== "planned") throw new Error(afterDay.status);
  expect(await store.lock()).toBe(true);
  await store.save(afterDay.journal);
  await store.unlock();
});
test("fresh exact non-mutual proof, original reservation and confirmed removal are mandatory", async () => {
  const store = await seed(), j = await store.read(), base = input(j);
  for (const modified of [
    { ...base, proof: { ...base.proof, observedAt: NOW - 60_001 } },
    { ...base, proof: { ...base.proof, observedAt: NOW + 1 } },
    { ...base, originPostId: "999" },
    { ...base, proof: { ...base.proof, relation: { ...base.proof.relation, followedBy: true } } },
  ]) expect(() => evaluateUnfollow(j, modified)).toThrow();
  const p = evaluateUnfollow(j, base);
  if (p.status !== "planned") throw new Error(p.status);
  await store.save(p.journal);
  await expect(store.save({ ...p.journal, unfollows: [{
    ...p.unfollow, status: "succeeded", completedAt: NOW, confirmation: proof(),
  }] })).rejects.toMatchObject({ reason: "invalid_journal" });
  await store.unlock();
});
test("intent identity and proof cannot change; terminal and rejected records cannot be recycled", async () => {
  const store = await seed(), j = await store.read(), p = evaluateUnfollow(j, input(j));
  if (p.status !== "planned") throw new Error(p.status);
  await store.save(p.journal);
  await expect(store.save({ ...p.journal, unfollows: [{
    ...p.unfollow, proof: { ...p.unfollow.proof, observedAt: NOW - 1 },
  }] })).rejects.toMatchObject({ reason: "history_conflict" });
  const rejected = { ...p.journal, unfollows: [{ ...p.unfollow, status: "rejected" as const, completedAt: NOW }] };
  await store.save(rejected);
  expect(evaluateUnfollow(await store.read(), input(j)).status).toBe("duplicate");
  await expect(store.save({ ...rejected, unfollows: [] })).rejects.toMatchObject({ reason: "history_conflict" });
  await store.unlock();
});
