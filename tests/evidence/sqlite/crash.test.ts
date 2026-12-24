import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createReciprocityStore, evaluateReciprocity } from "../../../src/engagement/reciprocity-journal";
import { createJournalFixture, driver } from "./process";

test.each(["before", "after"] as const)("killed writer %s intent commit is archived intact without manufacturing a public effect", async phase => {
  using f = createJournalFixture();
  await using d = driver("app", f.dataDir);
  expect(await d.next()).toEqual({ event: "account", held: true });
  if (phase === "after") { d.child.send("save"); expect(await d.next()).toEqual({ event: "saved" }); }
  d.child.kill("SIGKILL");
  expect(await d.child.exited).toBe(137);
  const fresh = createReciprocityStore(f.dataDir, "123", { now: () => 101 }), state = await fresh.read();
  const dir = join(f.dataDir, "reciprocity-123.json.lock"), original = lstatSync(dir), bytes = readFileSync(join(dir, "owner.json"));
  expect(original.isDirectory()).toBe(true);
  expect(await fresh.lock()).toBe(true);
  const recovered = join(f.dataDir, ".recovered-locks");
  const names = readdirSync(recovered);
  expect(names).toEqual([expect.stringMatching(/^101-.*-reciprocity-123\.json\.lock$/)]);
  expect(lstatSync(join(recovered, names[0]!)).ino).toBe(original.ino);
  expect(readFileSync(join(recovered, names[0]!, "owner.json"))).toEqual(bytes);
  expect(await fresh.read()).toEqual(state);
  await fresh.unlock();
  expect(state.updatedAt).toBe(phase === "after" ? 100 : 0);
  expect(state.entries).toEqual(phase === "after" ? [{
    source: "discovery", targetUsername: "driver_actor", postId: "999", attemptedAt: 100, status: "intent",
    actions: { follow: "pending", like: "pending", repost: "pending" }, reengage: false,
  }] : []);
  expect(evaluateReciprocity(state, { accountId: "123", source: "discovery", targetUsername: "driver_actor",
    postId: "999", now: 101, cap: null }).status).toBe(phase === "after" ? "unresolved" : "planned");
});

test("real SQLite write contention retains unhealthy ownership and old committed bytes", async () => {
  using f = createJournalFixture();
  const store = createReciprocityStore(f.dataDir, "123");
  expect(await store.lock()).toBe(true);
  const old = await store.read(), before = readFileSync(f.path);
  await using d = driver("sql", f.dataDir);
  expect(await d.next()).toEqual({ event: "sql_locked" });
  const error = await store.save({ ...old, updatedAt: 1 }).then(() => undefined, (failure: unknown) => failure);
  expect(error).toMatchObject({ reason: "io" });
  d.child.send("release");
  expect(await d.next()).toEqual({ event: "released" });
  expect(await d.child.exited).toBe(0);
  await expect(store.unlock()).rejects.toMatchObject({ reason: "io" });
  await expect(store.save(old)).rejects.toMatchObject({ reason: "io" });
  expect(await createReciprocityStore(f.dataDir, "123").lock()).toBe(false);
  expect(await store.read()).toEqual(old);
  expect(readFileSync(f.path)).toEqual(before);
});

test("real readonly SQLite connection cannot mutate selected journal or release its account ownership", async () => {
  using f = createJournalFixture();
  const store = createReciprocityStore(f.dataDir, "123");
  expect(await store.lock()).toBe(true);
  const before = await store.read();
  using db = new Database(f.path, { create: false, readonly: true, strict: true });
  expect(() => db.query("UPDATE journals SET raw_json=? WHERE namespace='app' AND account_id='123'")
    .run(new TextEncoder().encode("{}"))).toThrow("readonly");
  expect(await createReciprocityStore(f.dataDir, "123").lock()).toBe(false);
  expect(await store.read()).toEqual(before);
  await store.unlock();
});
