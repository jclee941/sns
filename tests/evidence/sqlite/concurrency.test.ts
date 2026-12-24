import { expect, test } from "bun:test";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { createJournalFixture, driver } from "./process";

test.each(["app", "browser", "normal"] as const)("real %s owner excludes same-account app browser and normal consumers", async mode => {
  using f = createJournalFixture();
  await using d = driver(mode, f.dataDir);
  expect(await d.next()).toEqual({ event: "account", held: true });
  const app = createReciprocityStore(f.dataDir, "123"), browser = createReciprocityStore(f.dataDir, "123", { accountNamespace: "browser" });
  const normal = createNormalPostStore(f.dataDir, "123");
  expect([await app.lock(), await browser.lock(), await normal.lock()]).toEqual([false, false, false]);
  expect(lstatSync(join(f.dataDir, "reciprocity-123.json.lock")).mode & 0o777).toBe(0o700);
  d.child.send("release");
  expect(await d.next()).toEqual({ event: "released" });
  expect(await d.child.exited).toBe(0);
  expect(await app.lock()).toBe(true);
  await app.unlock();
});

test("independent accounts in one selected database retain independent directory ownership", async () => {
  using f = createJournalFixture();
  await using d = driver("app", f.dataDir);
  expect(await d.next()).toEqual({ event: "account", held: true });
  const other = createReciprocityStore(f.dataDir, "456");
  expect(await other.lock()).toBe(true);
  await other.save({ version: 1, accountId: "456", updatedAt: 1, entries: [] });
  await other.unlock();
  expect((await createReciprocityStore(f.dataDir, "123").read()).updatedAt).toBe(0);
  d.child.send("release");
  expect(await d.next()).toEqual({ event: "released" });
  expect(await d.child.exited).toBe(0);
});

test("IPC reader sees complete old and committed new journal rows while ownership remains held", async () => {
  using f = createJournalFixture();
  const archive = readFileSync(join(f.dataDir, "reciprocity-123.json"));
  await using d = driver("app", f.dataDir);
  expect(await d.next()).toEqual({ event: "account", held: true });
  const reader = createReciprocityStore(f.dataDir, "123");
  expect(await reader.read()).toEqual({ version: 1, accountId: "123", updatedAt: 0, entries: [] });
  d.child.send("save");
  expect(await d.next()).toEqual({ event: "saved" });
  expect(await reader.read()).toEqual({ version: 1, accountId: "123", updatedAt: 100, entries: [{
    source: "discovery", targetUsername: "driver_actor", postId: "999", attemptedAt: 100, status: "intent",
    actions: { follow: "pending", like: "pending", repost: "pending" }, reengage: false,
  }] });
  expect(await reader.lock()).toBe(false);
  expect(readFileSync(join(f.dataDir, "reciprocity-123.json"))).toEqual(archive);
  d.child.send("release");
  expect(await d.next()).toEqual({ event: "released" });
  expect(await d.child.exited).toBe(0);
});
