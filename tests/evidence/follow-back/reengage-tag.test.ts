import { afterEach, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, DAY_MS, evaluateReciprocity, reengageCounts } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry, ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const ACCOUNT = "7001", T0 = 1793773800000;
const directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await removeTempDir(dir); });

const legacy: ReciprocityEntry = { source: "discovery", targetUsername: "alice", postId: "9001", attemptedAt: T0,
  targetWebId: "501", status: "succeeded", completedAt: T0 + 1000, actions: { follow: "done", like: "done", repost: "done" } };
const raw = JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: T0 + 1000, entries: [legacy] }) + "\n";

async function legacyStore() {
  const dir = await createTempDir("reengage-tag-");
  directories.push(dir);
  const path = join(dir, `reciprocity-${ACCOUNT}.json`);
  await writeFile(path, raw, { mode: 0o600 });
  return { path, store: createReciprocityStore(dir, ACCOUNT) };
}

async function confirm(store: ReturnType<typeof createReciprocityStore>, journal: ReciprocityJournal,
  input: { targetUsername: string; targetWebId: string; postId: string; now: number; reengage?: true }): Promise<ReciprocityJournal> {
  const plan = evaluateReciprocity(journal, { accountId: ACCOUNT, source: "discovery", cap: null, ...input });
  if (plan.status !== "planned") throw new Error(plan.status);
  await store.save(plan.journal, { cap: null });
  const done = { ...plan.entry, status: "succeeded" as const, completedAt: input.now + 500,
    actions: { follow: "already" as const, like: "done" as const, repost: "done" as const } };
  const next = { ...plan.journal, updatedAt: input.now + 500, entries: [...plan.journal.entries.slice(0, -1), done] };
  await store.save(next);
  return next;
}

test("a stored journal without reengage reads back byte-identically and keeps legacy entries untagged", async () => {
  const { path, store } = await legacyStore();
  const read = await store.read();
  expect(JSON.stringify(read) + "\n").toBe(raw);
  expect("reengage" in read.entries[0]!).toBe(false);
  expect(await readFile(path, "utf8")).toBe(raw);
});

test("new confirmed bundles carry the computed reengage value and counts keep untagged entries apart", async () => {
  const { path, store } = await legacyStore();
  expect(await store.lock()).toBe(true);
  try {
    let journal = await store.read();
    journal = await confirm(store, journal, { targetUsername: "alice", targetWebId: "501", postId: "9002", now: T0 + DAY_MS + 5000, reengage: true });
    journal = await confirm(store, journal, { targetUsername: "bob", targetWebId: "502", postId: "9003", now: T0 + DAY_MS + 10_000 });
  } finally { await store.unlock(); }
  const stored = JSON.parse(await readFile(path, "utf8")) as ReciprocityJournal;
  expect(JSON.stringify(stored.entries[0])).toBe(JSON.stringify(legacy));
  expect(stored.entries.map(entry => [entry.postId, entry.status, entry.reengage])).toEqual(
    [["9001", "succeeded", undefined], ["9002", "succeeded", true], ["9003", "succeeded", false]]);
  expect(reengageCounts(await store.read())).toEqual({ reengage: 1, notReengage: 1, untagged: 1 });
});

test("a legacy untagged discovery intent completes through uncertain to succeeded without gaining a reengage key", async () => {
  const { path, store } = await legacyStore();
  const intent: Extract<ReciprocityEntry, { status: "intent" }> = { source: "discovery", targetUsername: "carol", postId: "9010", attemptedAt: T0 + 2000,
    targetWebId: "503", status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } };
  await writeFile(path, JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: T0 + 2000, entries: [legacy, intent] }) + "\n");
  expect(await store.lock()).toBe(true);
  try {
    const journal = await store.read();
    expect(journal.entries[1]).toEqual(intent);
    const uncertain = { ...intent, status: "uncertain" as const, actions: { follow: "done" as const, like: "uncertain" as const, repost: "pending" as const } };
    await store.save({ ...journal, updatedAt: T0 + 3000, entries: [journal.entries[0]!, uncertain] });
    const done = { ...uncertain, status: "succeeded" as const, completedAt: T0 + 4000,
      actions: { follow: "done" as const, like: "done" as const, repost: "done" as const } };
    await store.save({ ...journal, updatedAt: T0 + 4000, entries: [journal.entries[0]!, done] });
  } finally { await store.unlock(); }
  const stored = JSON.parse(await readFile(path, "utf8")) as ReciprocityJournal;
  expect(stored.entries.map(entry => [entry.postId, entry.status, "reengage" in entry])).toEqual(
    [["9001", "succeeded", false], ["9010", "succeeded", false]]);
  expect(reengageCounts(stored)).toEqual({ reengage: 0, notReengage: 0, untagged: 2 });
});

test("an update may not change or drop the stored reengage value", async () => {
  const { store } = await legacyStore();
  expect(await store.lock()).toBe(true);
  try {
    const journal = await store.read();
    const plan = evaluateReciprocity(journal, { accountId: ACCOUNT, source: "discovery", cap: null,
      targetUsername: "alice", targetWebId: "501", postId: "9002", now: T0 + DAY_MS + 5000, reengage: true });
    if (plan.status !== "planned") throw new Error(plan.status);
    await store.save(plan.journal, { cap: null });
    const { reengage: _dropped, ...untagged } = plan.entry;
    const rewritten = { ...plan.journal, updatedAt: T0 + DAY_MS + 6000, entries: [...plan.journal.entries.slice(0, -1), untagged] };
    await expect(store.save(rewritten)).rejects.toMatchObject({ reason: "history_conflict" });
    expect((await store.read()).entries.at(-1)?.reengage).toBe(true);
  } finally { await store.unlock(); }
});
