// Run host or browser test suites across parallel isolated Bun test shards.
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { discoverHostSuites } from "./suites.mjs";

const parsePositiveInt = (raw, flag) => {
  if (!/^[1-9]\d*$/u.test(raw ?? "")) throw new TypeError(`${flag} must be a positive integer`);
  return Number(raw);
};

/** @param {readonly string[]} files @param {number} shardCount @returns {string[][]} */
export function distributeShards(files, shardCount) {
  if (!Number.isInteger(shardCount) || shardCount < 1) throw new TypeError("shardCount must be a positive integer");
  const count = Math.min(shardCount, files.length);
  if (count === 0) return [];
  /** @type {string[][]} */
  const shards = Array.from({ length: count }, () => []);
  for (let i = 0; i < files.length; i++) shards[i % count].push(files[i]);
  return shards;
}

export function resolveTargets(targets, root = resolve(import.meta.dir, "../..")) {
  if (!targets.length) return discoverHostSuites(root);
  const found = new Set();
  for (const raw of targets) {
    const full = resolve(root, raw);
    const st = statSync(full);
    if (st.isDirectory()) {
      for (const rel of new Bun.Glob("**/*.test.ts").scanSync({ cwd: full, onlyFiles: true })) {
        if (rel.split("/").includes("node_modules")) continue;
        const abs = resolve(full, rel);
        const fromRoot = relative(root, abs).replaceAll("\\", "/");
        found.add(!fromRoot.startsWith("..") && !isAbsolute(fromRoot) ? `./${fromRoot}` : abs);
      }
    } else if (st.isFile()) {
      const fromRoot = relative(root, full).replaceAll("\\", "/");
      found.add(!fromRoot.startsWith("..") && !isAbsolute(fromRoot) ? `./${fromRoot}` : full);
    } else {
      throw new Error(`Unsupported test target: ${raw}`);
    }
  }
  return [...found].sort();
}

async function runShard(shard, index, total, timeoutMs, cwd) {
  const startedAt = Date.now();
  const proc = Bun.spawn(
    [process.execPath, "test", "--isolate", "--timeout", String(timeoutMs), ...shard],
    { cwd, env: { ...process.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  const header = `=== SHARD ${index + 1}/${total} (${shard.length} files, ${elapsedSec}s, exit ${exitCode}) ===`;
  const body = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
  return { exitCode, block: body ? `${header}\n${body}` : header };
}

export async function runSuites(argv = Bun.argv.slice(2), cwd = process.cwd()) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      shards: { type: "string" },
      timeout: { type: "string", default: "120000" },
      log: { type: "string" },
    },
  });
  const defaultShards = process.env.SNS_TEST_SHARDS
    ? parsePositiveInt(process.env.SNS_TEST_SHARDS, "SNS_TEST_SHARDS")
    : Math.min(4, Math.max(1, Math.floor(availableParallelism() / 3)));
  const shardCount = values.shards !== undefined ? parsePositiveInt(values.shards, "--shards") : defaultShards;
  const timeoutMs = parsePositiveInt(values.timeout, "--timeout");
  const files = resolveTargets(positionals, cwd);
  const shards = distributeShards(files, shardCount);
  if (!shards.length) throw new Error("No test files resolved");

  const startedAt = Date.now();
  const results = await Promise.all(
    shards.map((shard, index) => runShard(shard, index, shards.length, timeoutMs, cwd)),
  );
  const failed = results.some(result => result.exitCode !== 0);
  const wallSec = ((Date.now() - startedAt) / 1000).toFixed(2);
  const summary = `SUITES_SUMMARY shards=${shards.length} files=${files.length} wall=${wallSec}s status=${failed ? "FAIL" : "PASS"}`;
  const combined = `${results.map(result => result.block).join("\n\n")}\n\n${summary}\n`;
  if (values.log) {
    const logPath = resolve(cwd, values.log);
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, combined);
  }
  // process.stdout.write to a pipe is asynchronous and leaves the pipe non-blocking: the exit that follows cut the
  // output at the pipe's 64 KiB, and the calling shell's next write to the still-full pipe failed (CI verify, PR #275).
  await Bun.write(Bun.stdout, combined);
  return failed ? 1 : 0;
}

if (import.meta.main) process.exit(await runSuites());
