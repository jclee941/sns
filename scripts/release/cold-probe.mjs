// Runs inside a freshly built worker image, without network, with the frozen release input mounted at /frozen.
// It proves the image carries exactly the release's source, the pinned Bun and the right role, then writes
// /tmp/cold-probe.json. Any difference throws.
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";

const input = JSON.parse(readFileSync("/frozen/release-input.json", "utf8"));
const hash = path => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
const digest = text => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const fail = reason => { throw new Error("COLD_CONTRACT_MISMATCH " + reason); };

const want = input.sourceManifest.map(row => row.path).sort();
if (want.some(path => path !== "package.json" && !path.startsWith("src/"))) fail("manifest_scope");
const got = (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: "/app", onlyFiles: true, dot: true }))).sort();
if (JSON.stringify(got) !== JSON.stringify(want)) fail("file_list");
const rows = input.sourceManifest.map(row => {
  const path = "/app/" + row.path;
  if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) fail("file_type");
  const sha256 = hash(path);
  if (sha256 !== row.sha256 || hash("/frozen/" + row.path) !== row.sha256) fail("file_bytes");
  return { path: row.path, sha256 };
});
if (digest(JSON.stringify(rows)) !== input.appTreeSha256) fail("tree");
if (hash("/usr/local/bin/bun") !== input.bun.sha256 || Bun.version !== input.bun.version ||
    typeof Bun.cron !== "function") fail("bun");
if (process.env.SNS_THREADS_TRANSPORT !== "web-api" || process.env.SNS_CDP_URL) fail("environment");

const role = process.env.VERIFY_ROLE;
const root = "/opt/sns-browser";
if (role === "api" || role === "render") {
  if (process.env.SNS_OMOWRIGHT_LOADER || existsSync(root)) fail(role + "_has_sdk");
} else if (role === "browser") {
  if (process.env.SNS_OMOWRIGHT_LOADER !== root + "/scripts/omowright.mjs") fail("loader_env");
  for (const row of input.sdkFiles) if (hash(root + "/" + row.path) !== row.sha256) fail("sdk_bytes");
  if (hash(root + "/sdk.sha256") !== hash("/frozen/docker/browser-worker-sdk.sha256") ||
      hash(root + "/scripts/omowright.mjs") !== hash("/frozen/docker/browser-worker-loader.mjs")) fail("sdk_lock");
  const actual = (await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: root, onlyFiles: true, dot: true }))).sort();
  const expected = [...input.sdkFiles.map(row => row.path), "sdk.sha256", "scripts/omowright.mjs"].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail("sdk_files");
} else fail("role");

const result = { status: "PASS", role, sourceFiles: rows.length, appTreeSha256: input.appTreeSha256,
  bunVersion: Bun.version, bunSha256: input.bun.sha256, cron: true, webApi: true, noDefaultCdp: true,
  sdkFiles: role === "browser" ? input.sdkFiles.length + 2 : 0 };
writeFileSync("/tmp/cold-probe.json", JSON.stringify(result) + "\n");
console.log(JSON.stringify(result));
