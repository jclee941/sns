import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// sdk.sh copies the browser SDK out of the pinned GHCR browser-worker image. Docker is a fake binary on PATH that
// records its argv; nothing here reaches a network.
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

const FAKE_DOCKER = `#!/bin/sh
echo "$*" >> "$FAKE_LOG"
case "$1" in
  image) case "$2" in
    inspect) case " $FAKE_PRESENT " in *" $3 "*) exit 0;; *) exit 1;; esac;;
  esac;;
  create) echo cid;;
  cp) src=\${2#*:}; dest=$3
    case $src in
      */omowright) mkdir -p "$dest"omowright; for f in index.js manifest.json page-bundle.js; do echo x > "$dest"omowright/$f; done;;
      *) echo x > "$dest"$(basename "$src");;
    esac;;
esac
exit 0
`;

async function sdk(present: string[] = []) {
  const root = await createTempDir("sns-release-sdk-"); roots.push(root);
  for (const directory of ["deploy/k3s", "scripts/release", "docker", "bin"]) await mkdir(join(root, directory), { recursive: true });
  for (const file of ["deploy/k3s/kustomization.yaml", "scripts/release/sdk.sh"])
    await writeFile(join(root, file), await readFile(new URL(`../../../${file}`, import.meta.url)));
  const hash = createHash("sha256").update("x\n").digest("hex");
  await writeFile(join(root, "docker/browser-worker-sdk.sha256"), ["runtime/omowright/index.js", "runtime/omowright/manifest.json",
    "runtime/omowright/page-bundle.js", "scripts/browser-engine-guard.mjs"].map(path => `${hash}  ${path}\n`).join(""));
  await writeFile(join(root, "docker/browser-worker-loader.mjs"), "loader\n");
  await writeFile(join(root, "bin/docker"), FAKE_DOCKER);
  await chmod(join(root, "bin/docker"), 0o700);
  const log = join(root, "docker.log");
  const env = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, FAKE_LOG: log, FAKE_PRESENT: present.join(" ") };
  const child = Bun.spawn(["sh", join(root, "scripts/release/sdk.sh"), join(root, "out")], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const code = await child.exited;
  const calls = (await readFile(log, "utf8").catch(() => "")).split("\n").filter(line => line !== "" && !line.startsWith("cp "));
  return { code, calls };
}

const digest = (await readFile(new URL("../../../deploy/k3s/kustomization.yaml", import.meta.url), "utf8"))
  .match(/ghcr\.io\/jclee941\/sns\/browser-worker\n\s+digest: (sha256:[0-9a-f]{64})/)?.[1];
const image = `ghcr.io/jclee941/sns/browser-worker@${digest}`;

test("sdk.sh pulls the pinned GHCR browser image, copies the SDK and removes the image it pulled", async () => {
  expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  const result = await sdk();
  expect(result.code).toBe(0);
  expect(result.calls).toEqual([`image inspect ${image}`, `pull --quiet ${image}`, `create ${image}`, "rm --force cid", `image rm ${image}`]);
});

test("sdk.sh keeps a browser image that was already present", async () => {
  const result = await sdk([image]);
  expect(result.code).toBe(0);
  expect(result.calls).toEqual([`image inspect ${image}`, `pull --quiet ${image}`, `create ${image}`, "rm --force cid"]);
});
