import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrowserGrowthStateError, createBrowserGrowthStore } from "../../../src/growth/browser-growth-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const ID = "70007", T0 = Date.parse("2026-11-19T10:00:00.000Z");
const OLD = { accountId: ID, username: "old_demo_acct" }, CONFIGURED = { accountId: ID, username: "demo_acct" };
let dir: string;
beforeEach(async () => { dir = await createTempDir("browser-growth-"); });
afterEach(async () => { await removeTempDir(dir); });
const reading = (account: typeof OLD, followers: number) => ({ source: "browser-ui", ...account, status: "available", followers, capturedAt: T0 });

test("a state stored under another username is kept aside and never merged into the configured account", async () => {
  const old = createBrowserGrowthStore(dir, OLD);
  await old.lock(); await old.record(reading(OLD, 7)); await old.unlock();
  const stored = await readFile(join(dir, `browser-growth-${ID}.json`), "utf8");

  const store = createBrowserGrowthStore(dir, CONFIGURED);
  expect((await store.read()).current).toBeNull(); // no failing-forever account_mismatch
  expect(await store.lock()).toBe(true);
  const state = await store.record(reading(CONFIGURED, 12));
  await store.unlock();
  expect(state.username).toBe("demo_acct");
  expect(state.baseline?.followers).toBe(12);
  expect(await readFile(join(dir, `browser-growth-${ID}.json.username-old_demo_acct`), "utf8")).toBe(stored);
});

test("a different account id is still refused", async () => {
  const other = createBrowserGrowthStore(dir, { accountId: "80008", username: "demo_acct" });
  await other.lock(); await other.record(reading({ accountId: "80008", username: "demo_acct" }, 3)); await other.unlock();
  await writeFile(join(dir, `browser-growth-${ID}.json`), await readFile(join(dir, "browser-growth-80008.json"), "utf8"));
  await expect(createBrowserGrowthStore(dir, CONFIGURED).read()).rejects.toBeInstanceOf(BrowserGrowthStateError);
  expect((await readdir(dir)).filter(name => name.includes(".username-"))).toEqual([]);
});

test("typed collector errors round-trip without replacing the last good count", async () => {
  const store = createBrowserGrowthStore(dir, CONFIGURED);
  await store.lock();
  await store.record(reading(CONFIGURED, 12));
  for (const [index, reason] of (["navigation_error", "inspection_error", "browser_error"] as const).entries()) {
    const current = { status: "unavailable" as const, reason, capturedAt: T0 + index + 1 };
    await store.record({ source: "browser-ui", ...CONFIGURED, ...current });
    const state = await store.read();
    expect(state.current).toEqual(current);
    expect(state.latest?.followers).toBe(12);
  }
  await store.unlock();
});
