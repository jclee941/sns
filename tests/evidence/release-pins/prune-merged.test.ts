import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

test("a checked-out squash-merged branch is left alone while dirty, then main is fast-forwarded and the branch deleted", async () => {
  const root = await createTempDir("sns-prune-current-");
  roots.push(root);
  const origin = join(root, "origin.git"), work = join(root, "work"), bin = join(root, "bin");
  await mkdir(bin);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", PATH: `${bin}:${process.env.PATH}` };
  const run = async (cwd: string, argv: string[]) => {
    const child = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
  const git = async (cwd: string, ...args: string[]) => {
    const result = await run(cwd, ["git", ...args]);
    if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(root, "clone", "--quiet", origin, work);
  await git(work, "config", "user.name", "Test User");
  await git(work, "config", "user.email", "test@example.invalid");
  await writeFile(join(work, "base.txt"), "base\n");
  await git(work, "add", "base.txt");
  await git(work, "commit", "--quiet", "-m", "base");
  await git(work, "push", "--quiet", "origin", "HEAD:main");
  await git(work, "branch", "--set-upstream-to=origin/main", "main");
  await git(work, "switch", "-c", "feature");
  await writeFile(join(work, "feature.txt"), "feature\n");
  await git(work, "add", "feature.txt");
  await git(work, "commit", "--quiet", "-m", "feature");
  await git(work, "push", "--quiet", "-u", "origin", "feature");
  // GitHub's squash merge: main gains the same content as another commit, the head branch is deleted, local main stays behind.
  await git(work, "switch", "main");
  await git(work, "merge", "--quiet", "--squash", "feature");
  await git(work, "commit", "--quiet", "-m", "feature (#1)");
  await git(work, "push", "--quiet", "origin", "main");
  await git(work, "push", "--quiet", "origin", "--delete", "feature");
  await git(work, "reset", "--quiet", "--hard", "HEAD~1");
  await git(work, "switch", "feature");

  const script = join(root, "prune-merged.sh");
  await writeFile(script, await readFile(new URL("../../../scripts/release/prune-merged.sh", import.meta.url)));
  await writeFile(join(bin, "gh"), "#!/bin/sh\n");
  await chmod(join(bin, "gh"), 0o700);

  await writeFile(join(work, "unsaved.txt"), "work in progress\n");
  expect(await run(work, ["sh", script])).toEqual({ code: 0, stdout: "",
    stderr: "kept local feature: checked out with uncommitted changes\n" });
  expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feature");

  await rm(join(work, "unsaved.txt"));
  expect(await run(work, ["sh", script])).toEqual({ code: 0, stdout: "deleted local feature\n", stderr: "" });
  expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
  expect(await git(work, "rev-parse", "main")).toBe(await git(work, "rev-parse", "origin/main"));
  expect(await git(work, "show-ref", "--verify", "refs/heads/feature").then(() => true, () => false)).toBe(false);
});

test("prune-merged keeps unsafe unmerged paths and deletes a merged branch", async () => {
  const root = await createTempDir("sns-prune-merged-");
  roots.push(root);
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const bin = join(root, "bin");
  await mkdir(bin);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", PATH: `${bin}:${process.env.PATH}` };
  const git = async (cwd: string, ...args: string[]) => {
    const child = Bun.spawn(["git", ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
    return stdout.trim();
  };

  await git(root, "init", "--bare", "--initial-branch=main", origin);
  await git(root, "clone", "--quiet", origin, work);
  await git(work, "config", "user.name", "Test User");
  await git(work, "config", "user.email", "test@example.invalid");
  await writeFile(join(work, "base.txt"), "base\n");
  await git(work, "add", "base.txt");
  await git(work, "commit", "--quiet", "-m", "base");
  await git(work, "push", "--quiet", "origin", "HEAD:main");
  await git(work, "branch", "--set-upstream-to=origin/main", "main");

  await git(work, "switch", "-c", "unmerged");
  await writeFile(join(work, "path with spaces.txt"), "unmerged\n");
  await writeFile(join(work, "wild*card.txt"), "unmerged\n");
  await writeFile(join(work, "사진 목록.txt"), "unmerged\n");
  await git(work, "add", "--all");
  await git(work, "commit", "--quiet", "-m", "unmerged paths");
  await git(work, "push", "--quiet", "-u", "origin", "unmerged");
  await git(work, "push", "--quiet", "origin", "--delete", "unmerged");

  await git(work, "switch", "main");
  await git(work, "switch", "-c", "renamed");
  await git(work, "mv", "base.txt", "moved.txt");
  await git(work, "commit", "--quiet", "-m", "rename base.txt");
  await git(work, "push", "--quiet", "-u", "origin", "renamed");
  await git(work, "push", "--quiet", "origin", "--delete", "renamed");

  await git(work, "switch", "main");
  await writeFile(join(work, "moved.txt"), "base\n");
  await git(work, "add", "moved.txt");
  await git(work, "commit", "--quiet", "-m", "add moved.txt alongside base.txt");
  await git(work, "switch", "-c", "merged");
  await writeFile(join(work, "merged.txt"), "merged\n");
  await git(work, "add", "merged.txt");
  await git(work, "commit", "--quiet", "-m", "merged change");
  await git(work, "push", "--quiet", "-u", "origin", "merged");
  await git(work, "switch", "main");
  await git(work, "merge", "--quiet", "--no-ff", "merged");
  await git(work, "push", "--quiet", "origin", "main");

  const script = join(root, "prune-merged.sh");
  await writeFile(script, await readFile(new URL("../../../scripts/release/prune-merged.sh", import.meta.url)));
  const gh = join(bin, "gh");
  await writeFile(gh, `#!/bin/sh
printf '%s\\n' 'merged ${await git(work, "rev-parse", "merged")} '
`);
  await chmod(gh, 0o700);

  const child = Bun.spawn(["sh", script], { cwd: work, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect({ code, stdout, stderr }).toEqual({
    code: 0,
    stdout: "deleted local merged\ndeleted origin/merged\n",
    stderr: "kept local renamed: upstream gone but changes are not all in origin/main\nkept local unmerged: upstream gone but changes are not all in origin/main\n",
  });
  expect(await git(work, "show-ref", "--verify", "refs/heads/renamed").then(() => true, () => false)).toBe(true);
  expect(await git(work, "show-ref", "--verify", "refs/heads/unmerged").then(() => true, () => false)).toBe(true);
  expect(await git(work, "show-ref", "--verify", "refs/heads/merged").then(() => true, () => false)).toBe(false);
});
