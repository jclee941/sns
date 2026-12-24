import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const SCRIPT = new URL("../../../scripts/release/release-lag.sh", import.meta.url).pathname;
const T0 = 1_795_000_000;
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

async function spawn(cmd: string[], cwd: string, env: Record<string, string | undefined>) {
  const child = Bun.spawn(cmd, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
}

/** The #256 shape: a released source commit, its pin commit, then an unreleased source commit at T0. */
async function repository() {
  const work = await createTempDir("sns-release-lag-");
  roots.push(work);
  const base = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = async (at: number, ...args: string[]) => {
    const date = `@${at} +0000`;
    const result = await spawn(["git", ...args], work, { ...base, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
    if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const commit = async (at: number, message: string, files: Record<string, string>) => {
    for (const [path, body] of Object.entries(files)) {
      await mkdir(dirname(join(work, path)), { recursive: true });
      await writeFile(join(work, path), body);
    }
    await git(at, "add", "--all");
    await git(at, "commit", "--quiet", "-m", message);
    return git(at, "rev-parse", "HEAD");
  };
  const release = (at: number, source: string) =>
    commit(at, `Release ${source.slice(0, 12)}: pin worker images [skip ci]`, { "deploy/k3s/kustomization.yaml": `digest: ${source}\n` });
  await git(T0, "init", "--quiet", "--initial-branch=main");
  await git(T0, "config", "user.name", "Test User");
  await git(T0, "config", "user.email", "test@example.invalid");
  const released = await commit(T0 - 7200, "fix(deals): released", { "src/writer.ts": "one\n" });
  await release(T0 - 7000, released);
  const unreleased = await commit(T0, "fix(writer): unreleased (#256)", { "src/writer.ts": "two\n" });
  const lag = (now: number) => spawn(["sh", SCRIPT, "--now", String(now)], work, base);
  return { released, unreleased, commit, release, lag };
}

test("source merged after the last release and older than the grace is a failing BEHIND", async () => {
  const repo = await repository();
  expect(await repo.lag(T0 + 44 * 3600)).toEqual({
    code: 1, stdout: `RELEASE_BEHIND ${repo.released} ${repo.unreleased} 1\n`, stderr: "",
  });
});

test("pin-only, docs, test and AGENTS commits after the release leave the source CURRENT", async () => {
  const repo = await repository();
  await repo.release(T0 + 600, repo.unreleased);
  await repo.commit(T0 + 700, "docs: notes", {
    "docs/release.md": "notes\n", "src/AGENTS.md": "guide\n", "tests/evidence/x.test.ts": "test\n", "tests/evidence/AGENTS.md": "guide\n",
  });
  expect(await repo.lag(T0 + 44 * 3600)).toEqual({ code: 0, stdout: "RELEASE_CURRENT\n", stderr: "" });
});

test("a fresh unreleased source commit inside the grace is reported BEHIND without failing", async () => {
  const repo = await repository();
  await repo.release(T0 + 600, repo.unreleased);
  const fresh = await repo.commit(T0 + 3600, "feat: fresh", { "package.json": "{}\n" });
  expect(await repo.lag(T0 + 3600 + 59 * 60)).toEqual({
    code: 0, stdout: `RELEASE_BEHIND ${repo.unreleased} ${fresh} 1\n`, stderr: "",
  });
  expect((await repo.lag(T0 + 3600 + 61 * 60)).code).toBe(1);
});
