import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });
async function fixture() {
  const root = await createTempDir("sns-release-pins-"); roots.push(root);
  for (const directory of ["deploy/k3s", "scripts/release", "bin"]) await mkdir(join(root, directory), { recursive: true });
  for (const file of ["deploy/k3s/kustomization.yaml", "deploy/k3s/check-pins.sh", "scripts/release/pin.sh"])
    await writeFile(join(root, file), await readFile(new URL(`../../../${file}`, import.meta.url)));
  // Exercise the non-commit branch without using the checkout's Git index or network.
  await writeFile(join(root, "bin/git"), '#!/bin/sh\n[ "$1" = diff ] || exit 99\nexit 1\n');
  await chmod(join(root, "bin/git"), 0o700);
  const manifest = join(root, "deploy/k3s/kustomization.yaml");
  async function run(script: string, args: readonly string[] = []) {
    const child = Bun.spawn(["sh", join(root, script), ...args], { env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
      stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  }
  return { root, manifest, run };
}

test("release pins update only the K3s worker entries and preserve the session browser digest", async () => {
  const f = await fixture(), before = await readFile(f.manifest, "utf8");
  const worker = `ghcr.io/jclee941/sns/worker@sha256:${"a".repeat(64)}`;
  const browser = `ghcr.io/jclee941/sns/browser-worker@sha256:${"b".repeat(64)}`;
  const render = `ghcr.io/jclee941/sns/render-worker@sha256:${"c".repeat(64)}`;
  expect(await f.run("scripts/release/pin.sh", [worker, browser, render])).toEqual({
    code: 0, stdout: "K3S_PINS_VALID\nK3S_PINS_VALID\nRELEASE_PINS_WRITTEN\n", stderr: "",
  });
  const after = await readFile(f.manifest, "utf8");
  expect(after).toContain(`digest: ${worker.split("@")[1]}`);
  expect(after).toContain(`digest: ${browser.split("@")[1]}`);
  expect(after).toContain(`digest: ${render.split("@")[1]}`);
  expect(after.split("  - name: ghcr.io/jclee941/sns/session-browser")[1])
    .toBe(before.split("  - name: ghcr.io/jclee941/sns/session-browser")[1]);
});

test.each(["missing", "malformed", "duplicate"] as const)("deployment pin gate refuses %s digests", async mode => {
  const f = await fixture(), before = await readFile(f.manifest, "utf8");
  const marker = /  - name: ghcr\.io\/jclee941\/sns\/worker\n    digest: sha256:[a-f0-9]{64}\n/;
  const row = before.match(marker)?.[0];
  if (!row) throw new Error("Missing worker fixture");
  await writeFile(f.manifest, mode === "missing" ? before.replace(marker, "") :
    mode === "malformed" ? before.replace(row, row.replace("sha256:", "tag:")) : before.replace(row, row + row));
  const result = await f.run("deploy/k3s/check-pins.sh");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("K3S_PIN_INVALID worker");
});

test("deployment pin gate refuses missing render-worker digest", async () => {
  const f = await fixture(), before = await readFile(f.manifest, "utf8");
  const marker = /  - name: ghcr\.io\/jclee941\/sns\/render-worker\n    digest: sha256:[a-f0-9]{64}\n/;
  await writeFile(f.manifest, before.replace(marker, ""));
  const result = await f.run("deploy/k3s/check-pins.sh");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("K3S_PIN_INVALID render-worker");
});

test("invalid release input leaves the manifest untouched", async () => {
  const f = await fixture(), before = await readFile(f.manifest);
  expect((await f.run("scripts/release/pin.sh", ["worker:latest", "browser:latest", "render:latest"])).code).toBe(64);
  expect(await readFile(f.manifest)).toEqual(before);
});

// Real Git against a local bare origin: main moves after the images were built, unless no path is given.
// `rebuilt` releases the digests the manifest already pins (a source change that built identical images).
async function movedHead(movedPath?: string, rebuilt = false) {
  const base = await createTempDir("sns-release-moved-"); roots.push(base);
  const git = async (cwd: string, ...args: string[]) => {
    const child = Bun.spawn(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    if (code !== 0) throw new Error(`git ${args.join(" ")} failed`);
    return out.trim();
  };
  const origin = join(base, "origin.git"), work = join(base, "work"), other = join(base, "other");
  await git(base, "init", "--bare", "--initial-branch=main", origin);
  await git(base, "clone", "--quiet", origin, work);
  for (const directory of ["deploy/k3s", "scripts/release"]) await mkdir(join(work, directory), { recursive: true });
  for (const file of ["deploy/k3s/kustomization.yaml", "deploy/k3s/check-pins.sh", "scripts/release/pin.sh"])
    await writeFile(join(work, file), await readFile(new URL(`../../../${file}`, import.meta.url)));
  await git(work, "add", "-A"); await git(work, "commit", "--quiet", "-m", "base"); await git(work, "push", "--quiet", "origin", "HEAD:main");
  const built = await git(work, "rev-parse", "HEAD");
  if (movedPath !== undefined) {
    await git(base, "clone", "--quiet", origin, other);
    await mkdir(join(other, movedPath, ".."), { recursive: true });
    await writeFile(join(other, movedPath), "moved\n");
    await git(other, "add", "-A"); await git(other, "commit", "--quiet", "-m", "moved"); await git(other, "push", "--quiet", "origin", "HEAD:main");
  }
  const manifest = await readFile(join(work, "deploy/k3s/kustomization.yaml"), "utf8");
  const pinned = (name: string) => {
    const digest = manifest.match(new RegExp(`- name: ghcr\\.io/jclee941/sns/${name}\\n\\s+digest: (sha256:[a-f0-9]{64})`))?.[1];
    if (!digest) throw new Error(`Missing ${name} fixture`);
    return digest;
  };
  const worker = `ghcr.io/jclee941/sns/worker@${rebuilt ? pinned("worker") : `sha256:${"a".repeat(64)}`}`;
  const browser = `ghcr.io/jclee941/sns/browser-worker@${rebuilt ? pinned("browser-worker") : `sha256:${"b".repeat(64)}`}`;
  const render = `ghcr.io/jclee941/sns/render-worker@${rebuilt ? pinned("render-worker") : `sha256:${"c".repeat(64)}`}`;
  const pin = async () => {
    const child = Bun.spawn(["sh", join(work, "scripts/release/pin.sh"), "--commit", worker, browser, render],
      { env: { ...process.env, GITHUB_SHA: built }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
  };
  return { ...await pin(), pin, built, origin, git, base };
}

test("a release that built identical images still records itself with an empty release commit, once", async () => {
  const r = await movedHead(undefined, true);
  const main = (...args: string[]) => r.git(r.base, "--git-dir", r.origin, ...args);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("RELEASE_PINS_UNCHANGED");
  expect(r.stdout).not.toContain("RELEASE_PINNED");
  expect(await main("log", "--format=%s", "main")).toBe(`Release ${r.built.slice(0, 12)}: pin worker images [skip ci]\nbase`);
  expect(await main("rev-parse", "main^{tree}")).toBe(await main("rev-parse", `${r.built}^{tree}`));
  expect((await r.pin()).code).toBe(0);
  expect(await main("rev-list", "--count", "main")).toBe("2");
});

test("an identical-image release superseded inside the release paths leaves the record to the newer release", async () => {
  const r = await movedHead("src/x.ts", true);
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("RELEASE_PINS_UNCHANGED");
  expect(await r.git(r.base, "--git-dir", r.origin, "log", "--format=%s", "main")).toBe("moved\nbase");
});

test("a release superseded by a commit outside the release paths pins onto the new head", async () => {
  const r = await movedHead("README.md");
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("RELEASE_PINNED");
  const pinned = await r.git(r.base, "--git-dir", r.origin, "show", "main:deploy/k3s/kustomization.yaml");
  expect(pinned).toContain(`digest: sha256:${"a".repeat(64)}`);
  expect(pinned).toContain(`digest: sha256:${"c".repeat(64)}`);
  expect(await r.git(r.base, "--git-dir", r.origin, "show", "main:README.md")).toBe("moved");
});

test("a release superseded by a commit inside the release paths fails instead of finishing green", async () => {
  const r = await movedHead("tests/evidence/x.test.ts");
  expect(r.code).toBe(3);
  expect(r.stderr).toContain("RELEASE_SUPERSEDED_UNPINNED tests/evidence/x.test.ts");
  expect(await r.git(r.base, "--git-dir", r.origin, "show", "main:deploy/k3s/kustomization.yaml")).not.toContain("a".repeat(64));
});

test("a release superseded by a markdown-only commit inside src/ still pins onto the new head", async () => {
  const r = await movedHead("src/AGENTS.md");
  expect(r.code).toBe(0);
  expect(r.stdout).toContain("RELEASE_PINNED");
  const pinned = await r.git(r.base, "--git-dir", r.origin, "show", "main:deploy/k3s/kustomization.yaml");
  expect(pinned).toContain(`digest: sha256:${"a".repeat(64)}`);
  expect(await r.git(r.base, "--git-dir", r.origin, "show", "main:src/AGENTS.md")).toBe("moved");
});
