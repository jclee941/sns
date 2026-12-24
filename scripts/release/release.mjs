// Builds the three worker images for the checked-out commit, runs the browser-driving suites inside the built
// render image, cold-verifies all images and, with --publish, pushes them.
// It is the hand-run release (freeze, build, cold verify, publish) as one script for the CI runner.
// It needs Docker, the pinned Bun (toolchain.sh) and SNS_BROWSER_SDK_ROOT (sdk.sh); registry authentication
// comes from the Docker configuration file.
// It never reads account state or runtime secrets, and it changes no deployment file: pin.sh does that.
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "../..");
const args = import.meta.main ? process.argv.slice(2) : [];
if (args.some(arg => arg !== "--publish")) throw new TypeError("usage: release.mjs [--publish]");
const publish = args.includes("--publish");
const out = resolve(process.env.SNS_RELEASE_OUT ?? join(repo, ".release"));
// A rehearsal may name a scratch registry. A real release always uses the default.
const registry = process.env.SNS_RELEASE_REGISTRY ?? "ghcr.io/jclee941";
const plainHttp = process.env.SNS_RELEASE_REGISTRY_PLAIN_HTTP === "1";
const BUN = { version: "1.4.2", sha256: "a83d263767d839e4d2649ca8e35d07159c7afc99afdc96d731ced29e056dda0c" };
// quay.io/skopeo/stable v1.24.1, copied by digest into ghcr.io/jclee941/mirror: quay.io rebuilds the tag in place
// and deletes superseded digests, so the release never pulls it there.
const SKOPEO_IMAGE = "ghcr.io/jclee941/mirror/skopeo@sha256:4b440098ada2bc2623308b0f60f5a5454084b98683e9e7dcecd77bba69797c56";
const SDK_PATHS = ["runtime/omowright/index.js", "runtime/omowright/manifest.json", "runtime/omowright/page-bundle.js",
  "scripts/browser-engine-guard.mjs"];
const BUILD_FILES = ["docker/build-api-worker.sh", "docker/build-render-worker.sh", "docker/browser-worker-build.sh",
  "docker/api-worker.Dockerfile", "docker/render-worker.Dockerfile", "docker/browser-worker.Dockerfile",
  "docker/browser-worker-loader.mjs", "docker/browser-worker-sdk.sha256"];
const ROLES = [
  { role: "api", repository: "sns/worker", script: "build-api-worker.sh", dockerfile: "docker/api-worker.Dockerfile" },
  { role: "render", repository: "sns/render-worker", script: "build-render-worker.sh", dockerfile: "docker/render-worker.Dockerfile" },
  { role: "browser", repository: "sns/browser-worker", script: "browser-worker-build.sh", dockerfile: "docker/browser-worker.Dockerfile" },
];

const fail = message => { throw new Error(message); };
const sha256 = data => createHash("sha256").update(data).digest("hex");
const fileSha256 = path => sha256(readFileSync(path));
const hashRows = rows => sha256(JSON.stringify(rows));
const sorted = rows => rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === "object"
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;

async function run(argv, { env = {}, capture = false, cwd = repo } = {}) {
  const child = Bun.spawn(argv, { cwd, env: { ...process.env, ...env }, stdin: "ignore",
    stdout: capture ? "pipe" : "inherit", stderr: "inherit" });
  const [text, exitCode] = await Promise.all([capture ? new Response(child.stdout).text() : "", child.exited]);
  if (exitCode !== 0) fail(`${argv[0]} ${argv[1] ?? ""} exited ${exitCode}`);
  return text;
}

/** Tags this run built. The Docker image store is shared, so the run removes only these. */
const ownImages = [];

function sessionBrowserBase(dockerfile) {
  return /^FROM (ghcr\.io\/jclee941\/sns\/session-browser@sha256:[0-9a-f]{64})$/m
    .exec(readFileSync(join(repo, dockerfile), "utf8"))?.[1] ?? null;
}

const auth = join(process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"), "config.json");
/** Uses the installed skopeo, or the pinned image. Bind mounts do not work through a node's Docker socket
 * (the path is the node's, not the runner's), so the authentication file is copied into the container. */
async function skopeo(argv, capture = false) {
  if (Bun.which("skopeo") && process.env.SNS_RELEASE_SKOPEO !== "container") return run(["skopeo", ...argv], { capture });
  const id = (await run(["docker", "create", ...(plainHttp ? ["--network", "host"] : []), SKOPEO_IMAGE,
    ...argv.map(value => value === auth ? "/auth.json" : value)], { capture: true })).trim();
  try {
    await run(["docker", "cp", auth, `${id}:/auth.json`]);
    return await run(["docker", "start", "--attach", id], { capture });
  } finally {
    await run(["docker", "rm", "--force", id], { capture: true });
  }
}

async function freeze() {
  if (fileSha256(process.execPath) !== BUN.sha256 || Bun.version !== BUN.version || typeof Bun.cron !== "function") {
    fail("Run this script with the pinned Bun (scripts/release/toolchain.sh)");
  }
  const dirty = (await run(["git", "status", "--porcelain", "--untracked-files=no", "--", "src", "package.json", "docker"],
    { capture: true })).trim();
  if (dirty !== "") {
    if (publish) fail("Tracked release inputs are modified; a release is built from committed bytes only");
    console.log("RELEASE_INPUT_DIRTY verification only");
  }
  const paths = (await run(["git", "ls-files", "-z", "--", "src", "package.json"], { capture: true }))
    .split("\0").filter(Boolean).sort();
  if (!paths.includes("package.json") || !paths.some(path => path.startsWith("src/"))) fail("Tracked source inventory is incomplete");
  const sourceManifest = sorted(paths.map(path => ({ path, sha256: fileSha256(join(repo, path)) })));
  const buildManifest = BUILD_FILES.map(path => ({ path, sha256: fileSha256(join(repo, path)) }));

  const lock = readFileSync(join(repo, "docker/browser-worker-sdk.sha256"), "utf8").trimEnd().split("\n").map(line => {
    const match = /^([0-9a-f]{64})  ([a-zA-Z0-9/._-]+)$/.exec(line);
    if (!match) fail("Malformed SDK lock entry");
    return { path: match[2], sha256: match[1] };
  });
  if (JSON.stringify(lock.map(row => row.path).sort()) !== JSON.stringify(SDK_PATHS)) fail("SDK lock must name exactly the four reviewed assets");

  // The SDK is not in Git: sdk.sh stages it from the pinned browser image (or name an installed copy).
  // Either way it is accepted only if every byte matches the reviewed lock.
  const sdkRoot = process.env.SNS_BROWSER_SDK_ROOT ?? fail("Set SNS_BROWSER_SDK_ROOT (scripts/release/sdk.sh)");
  for (const row of lock) {
    if (fileSha256(join(sdkRoot, row.path)) !== row.sha256) fail(`SDK bytes differ from the reviewed lock: ${row.path}`);
  }
  const sdkFiles = sorted(lock);

  const inputSha256 = hashRows(sorted([...sourceManifest, ...buildManifest,
    ...sdkFiles.map(row => ({ path: `sdk/${row.path}`, sha256: row.sha256 })),
    { path: "toolchain/bun", sha256: BUN.sha256 }]));
  const suffix = process.env.GITHUB_RUN_ID
    ? `r${process.env.GITHUB_RUN_ID}a${process.env.GITHUB_RUN_ATTEMPT ?? "1"}` : randomBytes(4).toString("hex");
  const version = `${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${inputSha256.slice(0, 12)}-${suffix}`;
  const tags = Object.fromEntries(ROLES.map(item => [item.role, `${registry}/${item.repository}:${version}`]));
  ownImages.push(...Object.values(tags));
  return { schemaVersion: 1, status: "PASS", appTreeSha256: hashRows(sourceManifest), inputSha256,
    bun: BUN, sdkRoot, sdkFiles, sourceManifest, tags };
}

async function build(input, item) {
  const tag = input.tags[item.role];
  console.log(`BUILD_STARTED ${item.role} ${tag}`);
  await run(["bash", join(repo, "docker", item.script), tag], { env: {
    // The build scripts stage whatever "bun" is first on PATH: make that the pinned binary.
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
    SNS_BROWSER_SDK_ROOT: input.sdkRoot,
    // One plain image manifest, no attestation index.
    BUILDX_NO_DEFAULT_ATTESTATIONS: "1",
  } });
  const local = JSON.parse(await run(["docker", "image", "inspect", "--format", "{{json .}}", tag], { capture: true }));
  if (!/^sha256:[0-9a-f]{64}$/.test(local.Id ?? "") || local.Os !== "linux" || local.Architecture !== "amd64") {
    fail("Unexpected built image identity");
  }
  console.log(`BUILD_RECEIPT_COMPLETE ${item.role} 0 ${local.Id}`);
  return local;
}

/** The suites that drive a real browser run where one ships: in the built render worker image, without network. */
async function browserSuites(input, work) {
  const suites = readFileSync(join(repo, "scripts/release/suites-browser.txt"), "utf8").split("\n").filter(Boolean);
  if (suites.some(suite => !/^\.\/tests\/evidence\/[a-z0-9-]+(?:\/[a-z0-9-]+\.test\.ts)?$/.test(suite))) fail("Unexpected browser suite path");
  const result = join(work, "browser-suites");
  await run(["docker", "build", "--no-cache", "--progress", "plain", "--file", join(repo, "scripts/release/browser-suites.Dockerfile"),
    "--build-context", `sdk=${input.sdkRoot}`, "--build-arg", `IMAGE=${input.tags.render}`, "--build-arg", `SUITES=${suites.join(" ")}`,
    "--output", `type=local,dest=${result}`, repo]);
  if (readFileSync(join(result, "browser-suites.result"), "utf8") !== "PASS\n") fail("Browser suite proof missing");
  console.log(`IMAGE_SUITES_PASS ${suites.join(" ")}`);
}

async function coldVerify(input, item, local, work) {
  const context = join(work, `frozen-${item.role}`);
  for (const path of [...input.sourceManifest.map(row => row.path), "docker/browser-worker-sdk.sha256",
    "docker/browser-worker-loader.mjs", "scripts/release/cold-probe.mjs"]) {
    mkdirSync(dirname(join(context, path)), { recursive: true });
    copyFileSync(join(repo, path), join(context, path));
  }
  const { sdkRoot: _sdkRoot, ...shipped } = input;
  writeFileSync(join(context, "release-input.json"), JSON.stringify(shipped));
  const result = join(work, `cold-${item.role}`);
  // Plain progress keeps the probe's own refusal reason in the log.
  await run(["docker", "build", "--no-cache", "--progress", "plain", "--file", join(repo, "scripts/release/cold-verify.Dockerfile"),
    "--build-arg", `IMAGE=${input.tags[item.role]}`, "--build-arg", `VERIFY_ROLE=${item.role}`,
    "--output", `type=local,dest=${result}`, context]);
  const probe = JSON.parse(readFileSync(join(result, "cold-probe.json"), "utf8"));
  if (probe.status !== "PASS" || probe.role !== item.role || probe.appTreeSha256 !== input.appTreeSha256 ||
      probe.sourceFiles !== input.sourceManifest.length) fail("Cold image proof missing");
  console.log(`FINAL_COLD_PASS ${item.role} ${local.Id}`);
  return probe;
}

async function publishImage(input, item, local) {
  const tag = input.tags[item.role], repository = `${registry}/${item.repository}`;
  if (!existsSync(auth)) fail("Registry authentication is unavailable");
  const dest = plainHttp ? ["--dest-tls-verify=false"] : [], src = plainHttp ? ["--src-tls-verify=false"] : [];
  const read = plainHttp ? ["--tls-verify=false"] : [];
  console.log(`REGISTRY_PUBLISH_STARTED ${item.role} ${tag}`);
  const seedBase = sessionBrowserBase(item.dockerfile);
  if (seedBase !== null) {
    // Seed the large Chromium base layers inside the registry so the upload carries only the small new layers.
    await skopeo(["copy", "--format", "v2s2", "--src-authfile", auth, "--dest-authfile", auth, ...dest,
      `docker://${seedBase}`, `docker://${tag}`]);
  }
  await run(["docker", "push", "--platform", "linux/amd64", tag]);
  // Normalize only the manifest; the registered layer blobs stay as they are.
  await skopeo(["copy", "--format", "v2s2", "--src-authfile", auth, "--dest-authfile", auth, ...src, ...dest,
    `docker://${tag}`, `docker://${tag}`]);
  const digest = (await skopeo(["inspect", "--authfile", auth, ...read, "--format", "{{.Digest}}", `docker://${tag}`], true)).trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) fail("Invalid registry digest");
  const reference = `${repository}@${digest}`;
  const immutable = (await skopeo(["inspect", "--authfile", auth, ...read, "--format", "{{.Digest}}", `docker://${reference}`], true)).trim();
  if (immutable !== digest) fail("Immutable registry binding mismatch");
  const raw = await skopeo(["inspect", "--authfile", auth, ...read, "--raw", `docker://${reference}`], true);
  const manifest = JSON.parse(raw);
  if (`sha256:${sha256(raw)}` !== digest || manifest.schemaVersion !== 2 ||
      manifest.mediaType !== "application/vnd.docker.distribution.manifest.v2+json" ||
      !/^sha256:[0-9a-f]{64}$/.test(manifest.config?.digest ?? "") || !Array.isArray(manifest.layers) ||
      manifest.layers.some(layer => layer.mediaType !== "application/vnd.docker.image.rootfs.diff.tar.gzip")) {
    fail("Registry manifest contract mismatch");
  }
  const configRaw = await skopeo(["inspect", "--authfile", auth, ...read, "--config", "--raw", `docker://${reference}`], true);
  const config = JSON.parse(configRaw);
  if (`sha256:${sha256(configRaw)}` !== manifest.config.digest || config.os !== local.Os ||
      config.architecture !== local.Architecture ||
      JSON.stringify(config.rootfs?.diff_ids) !== JSON.stringify(local.RootFS?.Layers) ||
      JSON.stringify(stable(config.config)) !== JSON.stringify(stable(local.Config))) {
    fail("Published image content or runtime configuration differs from the verified build");
  }
  console.log(`REGISTRY_PUBLISH_PASS ${item.role} ${reference}`);
  return reference;
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), "sns-release-"));
  let input;
  try {
    mkdirSync(out, { recursive: true });
    input = await freeze();
    console.log(`RELEASE_FREEZE_PASS ${input.inputSha256}`);
    const images = await Promise.all(ROLES.map(async item => ({ item, local: await build(input, item) })));
    const [, ...probes] = await Promise.all([
      browserSuites(input, work),
      ...images.map(image => coldVerify(input, image.item, image.local, work)),
    ]);
    images.forEach((image, index) => { image.probe = probes[index]; });
    console.log("FINAL_COLD_RELEASE_PASS");
    if (publish) {
      const references = await Promise.all(images.map(image => publishImage(input, image.item, image.local)));
      images.forEach((image, index) => { image.reference = references[index]; });
      const byRole = role => images.find(image => image.item.role === role)?.reference ?? fail(`Missing published ${role} reference`);
      await run([process.execPath, "test", "--isolate", "--timeout", "120000", "./tests/evidence/threads-mcp/packaging.test.ts"], {
        env: { SNS_MCP_API_IMAGE: byRole("api"), SNS_MCP_BROWSER_IMAGE: byRole("browser") },
      });
      console.log("MCP_PACKAGING_PASS");
    }
    const result = { schemaVersion: 1, status: "PASS", published: publish, inputSha256: input.inputSha256,
      appTreeSha256: input.appTreeSha256, bun: input.bun,
      images: images.map(image => ({ role: image.item.role, tag: input.tags[image.item.role], imageId: image.local.Id,
        probe: image.probe, ...(image.reference ? { reference: image.reference } : {}) })) };
    writeFileSync(join(out, "release-result.json"), JSON.stringify(result, null, 2) + "\n");
    if (publish && process.env.GITHUB_OUTPUT) {
      const refOf = role => result.images.find(image => image.role === role)?.reference ?? fail(`Missing ${role} output reference`);
      appendFileSync(process.env.GITHUB_OUTPUT,
        `worker=${refOf("api")}\nrender_worker=${refOf("render")}\nbrowser_worker=${refOf("browser")}\n`);
    }
    console.log(publish ? "RELEASE_IMAGES_PUBLISHED" : "RELEASE_IMAGES_VERIFIED");
  } catch (error) {
    console.error(`RELEASE_FAILED ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    for (const image of ownImages) {
      await Bun.spawn(["docker", "image", "rm", image], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
    }
    rmSync(work, { recursive: true, force: true });
  }
}
if (import.meta.main) await main();
