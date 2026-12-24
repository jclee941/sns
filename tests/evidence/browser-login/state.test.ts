import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loginAttemptStore } from "../../../src/engagement/browser-login-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

let dir: string;
const config = { accountId: "7001", webId: "9001", username: "old_owner", revision: 1, envPath: "/unused/runtime.env" };
beforeEach(async () => { dir = await createTempDir("login-state-"); });
afterEach(async () => { await removeTempDir(dir); });

test("renaming a handle preserves the consumed input revision until fresh identity confirmation", async () => {
  await loginAttemptStore(dir, config).reserve();
  const path = join(dir, "browser-login-7001.json"), before = await readFile(path, "utf8");
  const renamed = loginAttemptStore(dir, { ...config, username: "new_owner" });
  expect(await renamed.permitted()).toBe(false);
  expect(await readFile(path, "utf8")).toBe(before);
  await renamed.confirm();
  expect(await renamed.permitted()).toBe(true);
  expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ username: "new_owner", outcome: "verified", revision: 1 });
});

test("verified login recovery survives a rename without resetting the revision", async () => {
  const old = loginAttemptStore(dir, config);
  await old.reserve();
  await old.confirm();
  const renamed = loginAttemptStore(dir, { ...config, username: "new_owner" });
  expect(await renamed.permitted()).toBe(true);
  await renamed.reserve();
  expect(await renamed.permitted()).toBe(false);
  expect(await loginAttemptStore(dir, { ...config, username: "new_owner", revision: 2 }).permitted()).toBe(true);
});

test.each(["7002", "9002"])("a renamed handle cannot bridge a different account namespace %s", async id => {
  await loginAttemptStore(dir, config).reserve();
  const path = join(dir, "browser-login-7001.json");
  const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  value[id === "7002" ? "accountId" : "webId"] = id;
  await writeFile(path, JSON.stringify(value));
  await expect(loginAttemptStore(dir, { ...config, username: "new_owner" }).permitted()).rejects.toThrow();
});
