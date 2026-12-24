import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostname } from "node:os";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createJournalFixture, driver } from "./process";

test("live owner wins regardless of apparent age; competing successors archive exactly one inode", async () => {
  using f = createJournalFixture();
  await using old = driver("normal", f.dataDir);
  expect(await old.next()).toEqual({ event: "account", held: true });
  const path = join(f.dataDir, "reciprocity-123.json.lock"), record = join(path, "owner.json");
  const original = readFileSync(record, "utf8");
  expect(JSON.parse(original)).toMatchObject({ version: 1, hostname: hostname(), pid: old.child.pid,
    startedAt: expect.any(Number), purpose: "normal-drafts", accountId: "123" });
  expect(lstatSync(record).mode & 0o777).toBe(0o600);
  // Simulate a reused local PID / foreign pod name. Neither is a liveness oracle.
  const owner = { ...JSON.parse(original), hostname: "foreign-pod", pid: process.pid, acquiredAt: 0 };
  writeFileSync(record, JSON.stringify(owner));
  expect(await createReciprocityStore(f.dataDir, "123", { now: () => 9e12 }).lock()).toBe(false);
  old.child.kill("SIGKILL"); expect(await old.child.exited).toBe(137);
  await using a = driver("app", f.dataDir);
  await using b = driver("browser", f.dataDir);
  const results = await Promise.all([a.next(), b.next()]);
  expect(results).toContainEqual({ event: "account", held: true });
  expect(results).toContainEqual({ event: "account", held: false });
  const archive = join(f.dataDir, ".recovered-locks"), names = readdirSync(archive);
  expect(names).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(archive, names[0]!, "owner.json"), "utf8"))).toEqual(owner);
  expect(await createReciprocityStore(f.dataDir, "123").lock()).toBe(false);
});

test("replaced lock path is neither removed by its old holder nor recovered from copied metadata", async () => {
  using f = createJournalFixture();
  const holder = createReciprocityStore(f.dataDir, "123");
  expect(await holder.lock()).toBe(true);
  const path = join(f.dataDir, "reciprocity-123.json.lock"), original = readFileSync(join(path, "owner.json"));
  renameSync(path, path + ".moved");
  mkdirSync(path, { mode: 0o700 }); writeFileSync(join(path, "owner.json"), original, { mode: 0o600 });
  await expect(holder.unlock()).rejects.toThrow("io");
  expect(await createReciprocityStore(f.dataDir, "123").lock()).toBe(false);
  expect(readFileSync(join(path, "owner.json"))).toEqual(original);
  expect(readdirSync(f.dataDir)).not.toContain(".recovered-locks");
});
