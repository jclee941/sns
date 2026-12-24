import { afterEach, expect, test } from "bun:test";
import { constants } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { distributeShards, resolveTargets } from "../../../scripts/release/run-suites.mjs";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const SCRIPT = new URL("../../../scripts/release/run-suites.mjs", import.meta.url).pathname;
const roots: string[] = [];

afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

test("distributeShards balances files round-robin and clamps empty shards", () => {
  expect(distributeShards(["a", "b", "c", "d", "e"], 2)).toEqual([["a", "c", "e"], ["b", "d"]]);
  expect(distributeShards(["a", "b"], 5)).toEqual([["a"], ["b"]]);
  expect(distributeShards([], 4)).toEqual([]);
  expect(() => distributeShards(["a"], 0)).toThrow("shardCount");
});

test("run-suites executes shards in parallel, writes log and propagates failures", async () => {
  const root = await createTempDir("sns-run-suites-");
  roots.push(root);
  const passA = join(root, "a.test.ts");
  const passB = join(root, "b.test.ts");
  const failC = join(root, "c.test.ts");
  const logOk = join(root, "logs/ok.log");
  const logFail = join(root, "logs/fail.log");

  await writeFile(passA, 'import { expect, test } from "bun:test";\ntest("ok a", () => { expect(1).toBe(1); });\n');
  await writeFile(passB, 'import { expect, test } from "bun:test";\ntest("ok b", () => { expect(2).toBe(2); });\n');
  await writeFile(failC, 'import { expect, test } from "bun:test";\ntest("bad c", () => { expect(1).toBe(2); });\n');

  const okChild = Bun.spawn([process.execPath, SCRIPT, "--shards", "2", "--log", logOk, passA, passB], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [okCode, okOut, okErr] = await Promise.all([
    okChild.exited, new Response(okChild.stdout).text(), new Response(okChild.stderr).text(),
  ]);
  expect(okCode).toBe(0);
  expect(okErr).toBe("");
  expect(okOut).toContain("=== SHARD 1/2");
  expect(okOut).toContain("=== SHARD 2/2");
  expect(okOut).toContain("SUITES_SUMMARY shards=2 files=2");
  expect(okOut).toContain("status=PASS");
  expect(await readFile(logOk, "utf8")).toBe(okOut);

  const failChild = Bun.spawn([process.execPath, SCRIPT, "--shards", "2", "--log", logFail, passA, failC], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [failCode, failOut] = await Promise.all([failChild.exited, new Response(failChild.stdout).text()]);
  expect(failCode).toBe(1);
  expect(failOut).toContain("SUITES_SUMMARY shards=2 files=2");
  expect(failOut).toContain("status=FAIL");
  expect(await readFile(logFail, "utf8")).toMatch(/^\(fail\)/m);
});

test("output larger than a pipe arrives whole and the calling shell can still write to that pipe", async () => {
  const root = await createTempDir("sns-run-suites-");
  roots.push(root);
  const noisy = join(root, "noisy.test.ts"), log = join(root, "suites.log"), pipeInfo = join(root, "pipe-fdinfo.txt");
  await writeFile(noisy, 'import { test } from "bun:test";\ntest("noisy", () => { console.log("x".repeat(300_000)); });\n');
  // The verify action runs the script from a shell that writes to the same pipe afterwards; fd 3 shares that pipe.
  const child = Bun.spawn(["bash", "-c", 'exec 3>&1; "$0" "$1" --shards 1 --log "$2" "$3"; code=$?; cat /proc/self/fdinfo/3 > "$4"; exit "$code"',
    process.execPath, SCRIPT, log, noisy, pipeInfo], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(err).toBe("");
  expect(code).toBe(0);
  expect(out.length).toBeGreaterThan(300_000);
  expect(out).toBe(await readFile(log, "utf8"));
  const statusFlags = Number.parseInt(/^flags:\s+(\d+)$/m.exec(await readFile(pipeInfo, "utf8"))?.[1] ?? "", 8);
  expect(constants.O_NONBLOCK).toBeGreaterThan(0);
  expect(statusFlags & constants.O_NONBLOCK).toBe(0);
});

test("release browser suites cover every host-excluded test except opt-in MCP packaging and clear worker env defaults", async () => {
  const root = new URL("../../..", import.meta.url).pathname;
  const lines = (raw: string) => raw.split("\n").map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  const excluded = lines(await readFile(join(root, "scripts/release/suites-excluded.txt"), "utf8"));
  const browserTargets = lines(await readFile(join(root, "scripts/release/suites-browser.txt"), "utf8"));
  const covered = new Set(resolveTargets(browserTargets, root));
  const uncovered = excluded.filter(path => path !== "./tests/evidence/threads-mcp/packaging.test.ts" && !covered.has(path));
  expect(uncovered).toEqual([]);
  const dockerfile = await readFile(join(root, "scripts/release/browser-suites.Dockerfile"), "utf8");
  expect(dockerfile).toContain("env -u SNS_ENV_PATH -u SNS_DATA_DIR");
});
