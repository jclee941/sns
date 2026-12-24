import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReciprocityStore, evaluateReciprocity, hasReciprocityJournal, parseJournal } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import type { NativeHistory } from "../../../src/engagement/native-history";
import { readCoreJournal, saveCoreJournal } from "../../../src/storage/core-storage";
import { bytes, createCoreFixture } from "./fixture";

function seed(dataDir: string, state: ReciprocityJournal) {
  saveCoreJournal(dataDir, { namespace: "app", accountId: "123", raw: bytes(JSON.stringify(state)) }, () => undefined);
}
const native = (): NativeHistory => ({ version: 1,
  binding: { accountId: "123", webId: "100", username: "fixture_owner", persona: "eunji", accountNamespace: "app" },
  initializedAt: 0, runs: [], events: [], claims: [], actions: [], replies: [], grants: [], relations: [], checkpoints: [],
  holds: { web: 0, graph: 0, restriction: null, epoch: 0 } });

test("selected journal presence distinguishes imported NULL and SQL saves leave historical JSON unchanged", async () => {
  using f = createCoreFixture();
  const archive = readFileSync(join(f.dataDir, "reciprocity-123.json"));
  const app = createReciprocityStore(f.dataDir, "123"), browser = createReciprocityStore(f.dataDir, "123", { accountNamespace: "browser" });
  expect(await hasReciprocityJournal(f.dataDir, "123")).toBe(true);
  expect(await hasReciprocityJournal(f.dataDir, "123", { accountNamespace: "browser" })).toBe(false);
  expect(await browser.read()).toEqual({ version: 1, accountId: "123", updatedAt: 0, entries: [] });
  expect(await browser.lock()).toBe(true);
  await browser.save({ version: 1, accountId: "123", updatedAt: 1, entries: [] });
  await browser.unlock();
  expect(await hasReciprocityJournal(f.dataDir, "123", { accountNamespace: "browser" })).toBe(true);
  expect(await app.read()).toEqual({ version: 1, accountId: "123", updatedAt: 0, entries: [] });
  expect(readFileSync(join(f.dataDir, "reciprocity-123.json"))).toEqual(archive);
  writeFileSync(join(f.dataDir, "reciprocity-123.json"), "archive corruption");
  expect((await app.read()).entries).toEqual([]);
});

test.each(["database", "row", "metadata"] as const)("selected SQLite missing %s never falls back to valid JSON", async missing => {
  using f = createCoreFixture();
  if (missing === "database") unlinkSync(f.path);
  else {
    using db = new Database(f.path, { create: false, readwrite: true });
    db.run(missing === "row" ? "DELETE FROM journals WHERE namespace='app'" : "UPDATE storage_meta SET manifest_sha256='bad'");
  }
  await expect(createReciprocityStore(f.dataDir, "123").read()).rejects.toMatchObject({ reason: "io" });
  await expect(hasReciprocityJournal(f.dataDir, "123")).rejects.toMatchObject({ reason: "io" });
});

test("maintenance authority refuses journal read presence and ownership", async () => {
  using f = createCoreFixture(false);
  const store = createReciprocityStore(f.dataDir, "123");
  await expect(store.read()).rejects.toMatchObject({ reason: "io" });
  await expect(hasReciprocityJournal(f.dataDir, "123")).rejects.toMatchObject({ reason: "io" });
  await expect(store.lock()).rejects.toMatchObject({ reason: "io" });
});

test("SQL saves validate current history atomically and validation errors keep ownership healthy", async () => {
  using f = createCoreFixture();
  const store = createReciprocityStore(f.dataDir, "123");
  expect(await store.lock()).toBe(true);
  const empty = await store.read(), plan = evaluateReciprocity(empty, {
    accountId: "123", source: "discovery", targetUsername: "fixture_actor", postId: "900", now: 10, cap: null,
  });
  if (plan.status !== "planned") throw new TypeError("reservation expected");
  await store.save(plan.journal, { cap: null });
  await expect(store.save({ ...empty, updatedAt: 11 })).rejects.toMatchObject({ reason: "history_conflict" });
  await expect(store.save({ ...plan.journal, updatedAt: 9 })).rejects.toMatchObject({ reason: "invalid_journal" });
  await store.save({ ...plan.journal, updatedAt: 11 }, { cap: null });
  await store.unlock();
  expect((await createReciprocityStore(f.dataDir, "123").read()).entries).toEqual([plan.entry]);
});

test("SQL insertions retain default cap three and explicit unlimited admission", async () => {
  using f = createCoreFixture();
  const store = createReciprocityStore(f.dataDir, "123");
  expect(await store.lock()).toBe(true);
  for (let index = 0; index < 4; index++) {
    const state = await store.read(), plan = evaluateReciprocity(state, {
      accountId: "123", source: "discovery", targetUsername: `actor_${index}`, postId: String(900 + index), now: 10 + index, cap: null,
    });
    if (plan.status !== "planned") throw new TypeError("reservation expected");
    if (index === 3) {
      expect(evaluateReciprocity(state, { accountId: "123", source: "discovery", targetUsername: "actor_3", postId: "903", now: 13 }).status).toBe("quota");
      await expect(store.save(plan.journal)).rejects.toMatchObject({ reason: "history_conflict" });
    }
    await store.save(plan.journal, { cap: null });
  }
  await store.unlock();
  expect((await store.read()).entries.map(row => row.postId)).toEqual(["900", "901", "902", "903"]);
});

test("SQL uncertain and terminal history cannot regress or lose optional absence", async () => {
  using f = createCoreFixture();
  const state: ReciprocityJournal = { version: 1, accountId: "123", updatedAt: 3, entries: [
    { source: "discovery", targetUsername: "unknown_actor", postId: "901", attemptedAt: 1, status: "uncertain",
      actions: { follow: "uncertain", like: "pending", repost: "pending" } },
    { source: "discovery", targetUsername: "terminal_actor", postId: "902", attemptedAt: 2, completedAt: 3, status: "rejected",
      actions: { follow: "pending", like: "pending", repost: "pending" } },
  ] };
  seed(f.dataDir, state);
  const store = createReciprocityStore(f.dataDir, "123");
  expect(await store.lock()).toBe(true);
  await expect(store.save({ ...state, updatedAt: 2 })).rejects.toMatchObject({ reason: "invalid_journal" });
  await expect(store.save({ ...state, updatedAt: 4, entries: state.entries.map(row => row.status === "uncertain" ?
    { ...row, status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } } : row) }))
    .rejects.toMatchObject({ reason: "history_conflict" });
  await expect(store.save({ ...state, updatedAt: 4, entries: state.entries.map(row => row.status === "rejected" ?
    { ...row, completedAt: 4 } : row) })).rejects.toMatchObject({ reason: "history_conflict" });
  await store.save({ ...state, updatedAt: 4 });
  await expect(store.save(state)).rejects.toMatchObject({ reason: "clock_rollback" });
  await store.unlock();
  expect(await store.read()).toEqual({ ...state, updatedAt: 4 });
});

test("selected SQL malformed and mismatched rows preserve existing domain errors", async () => {
  using f = createCoreFixture();
  for (const [raw, reason] of [
    ["{", "invalid_journal"], [JSON.stringify({ version: 1, accountId: "999", updatedAt: 0, entries: [] }), "account_mismatch"],
  ]) {
    saveCoreJournal(f.dataDir, { namespace: "app", accountId: "123", raw: bytes(raw) }, () => undefined);
    await expect(hasReciprocityJournal(f.dataDir, "123")).rejects.toMatchObject({ reason });
  }
});

test("SQL native history and optional absence remain immutable through unrelated reservation saves", async () => {
  using f = createCoreFixture();
  const state: ReciprocityJournal = { version: 1, accountId: "123", updatedAt: 0, entries: [], nativeExchange: native() };
  seed(f.dataDir, state);
  const store = createReciprocityStore(f.dataDir, "123");
  expect(await store.lock()).toBe(true);
  const plan = evaluateReciprocity(await store.read(), { accountId: "123", source: "discovery",
    targetUsername: "fixture_actor", postId: "900", now: 10, cap: null });
  if (plan.status !== "planned") throw new TypeError("reservation expected");
  await store.save(plan.journal, { cap: null });
  const { nativeExchange: _native, ...removed } = plan.journal;
  await expect(store.save(removed)).rejects.toMatchObject({ reason: "history_conflict" });
  await store.unlock();
  const saved = await store.read();
  expect(saved.nativeExchange).toEqual(state.nativeExchange);
  expect(Object.keys(saved).sort()).toEqual(["accountId", "entries", "nativeExchange", "updatedAt", "version"]);
});

test("active native claims refuse SQL ownership without retiring history", async () => {
  using f = createCoreFixture();
  const history: NativeHistory = { ...native(), runs: [{ id: "run:1", epoch: 0, startedAt: 0 }],
    events: [{ id: "event:1", kind: "follow", actor: "fixture_actor", actorId: "200", target: null, incoming: null, createdAt: 0, evidence: "fixture:canonical" }],
    claims: [{ id: "claim:1", runId: "run:1", ownerId: "worker:1", eventId: "event:1", slot: 0, status: "active", createdAt: 0, endedAt: null }] };
  seed(f.dataDir, { version: 1, accountId: "123", updatedAt: 0, entries: [], nativeExchange: history });
  const before = readCoreJournal(f.dataDir, { namespace: "app", accountId: "123" });
  expect(await createReciprocityStore(f.dataDir, "123").lock()).toBe(false);
  expect(readCoreJournal(f.dataDir, { namespace: "app", accountId: "123" })).toEqual(before);
});

test("pure journal parser remains usable by the real importer with exact account validation", () => {
  expect(parseJournal({ version: 1, accountId: "123", updatedAt: 0, entries: [] }, "123"))
    .toEqual({ version: 1, accountId: "123", updatedAt: 0, entries: [] });
  expect(() => parseJournal({ version: 1, accountId: "999", updatedAt: 0, entries: [] }, "123")).toThrow("account_mismatch");
});
