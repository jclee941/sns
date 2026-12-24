import { expect, onTestFinished, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { clearStage, GRAPH_STAGE, MAX_TTL_MS, ONCE_ROUTE, serveOnce, stageOnce } from "../../../src/integrations/one-time-media";
import { sha256, T0 } from "./fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const BYTES = new TextEncoder().encode("approved-png-bytes"), SHA = sha256(BYTES);
const prefix = ONCE_ROUTE.replace(":name", "");

async function stage(now = T0) {
  const dir = await createTempDir("one-time-media-");
  onTestFinished(() => removeTempDir(dir));
  const staged = await stageOnce(dir, { bytes: BYTES, sha256: SHA, mimeType: "image/png" }, now);
  const name = staged.path.slice(prefix.length), token = name.slice(0, -".png".length);
  return { dir, staged, name, token };
}
async function served(response: Response) {
  return { status: response.status, type: response.headers.get("content-type"), cache: response.headers.get("cache-control"),
    sha256: sha256(new Uint8Array(await response.arrayBuffer())) };
}

test("a one-time name serves exactly the staged image, uncached, and nothing else is found", async () => {
  // Given: one staged approved PNG.
  const { dir, staged, name, token } = await stage();
  // When: the exact name and every near miss are requested.
  const exact = await served(await serveOnce(dir, name, T0 + 1000));
  const other = (await stage()).token;
  const misses = await Promise.all([`${other}.png`, `${token}.jpg`, `${token}.json`, token, `../${name}`, `${token}.PNG`, "",
    `${token.slice(1)}.png`].map(async candidate => (await served(await serveOnce(dir, candidate, T0 + 1000))).status));
  // Then: a 256-bit base64url capability under the route prefix, the exact bytes, and a no-store 404 for every miss.
  expect(staged.path).toMatch(/^\/media\/once\/[A-Za-z0-9_-]{43}\.png$/);
  expect(token).not.toBe(other);
  expect(exact).toEqual({ status: 200, type: "image/png", cache: "no-store", sha256: SHA });
  expect(misses).toEqual(Array.from({ length: 8 }, () => 404));
  expect((await serveOnce(dir, `${other}.png`, T0)).headers.get("cache-control")).toBe("no-store");
});

test.each([
  ["at its expiry", 404, async () => undefined, (expiresAt: number) => expiresAt],
  ["just before its expiry", 200, async () => undefined, (expiresAt: number) => expiresAt - 1],
  ["when its bytes no longer match the recorded hash", 404, async (dir: string, name: string) => {
    await writeFile(join(dir, name), new TextEncoder().encode("tampered"));
  }, () => T0 + 1000],
  ["when its manifest claims more than fifteen minutes", 404, async (dir: string, name: string) => {
    const manifest = join(dir, name.replace(".png", ".json")), value = JSON.parse(await readFile(manifest, "utf8"));
    await writeFile(manifest, JSON.stringify({ ...value, expiresAt: value.stagedAt + MAX_TTL_MS + 1 }));
  }, () => T0 + 1000],
  ["when its manifest names another image type", 404, async (dir: string, name: string) => {
    const manifest = join(dir, name.replace(".png", ".json")), value = JSON.parse(await readFile(manifest, "utf8"));
    await writeFile(manifest, JSON.stringify({ ...value, mimeType: "image/jpeg" }));
  }, () => T0 + 1000],
  ["after the stage is cleared", 404, async (dir: string) => { await clearStage(dir); }, () => T0 + 1000],
] as const)("a staged entry requested %s answers %d", async (_name, status, change, at) => {
  // Given: a staged entry changed as the row describes.
  const { dir, staged, name } = await stage();
  await change(dir, name);
  // When: the exact name is requested at the row's time.
  const response = await serveOnce(dir, name, at(staged.expiresAt));
  // Then: only an intact, unexpired entry is served.
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("the web server serves one-time URLs from the shared data stage beside the static media directory", async () => {
  // Given: the real auth server on loopback with a legacy public file and one staged approved image under SNS_DATA_DIR.
  const root = await createTempDir("one-time-route-");
  onTestFinished(() => removeTempDir(root));
  const dataDir = join(root, "data"), envPath = join(root, "runtime.env"), legacy = new TextEncoder().encode("legacy-public-image");
  await mkdir(join(dataDir, "media"), { recursive: true });
  await writeFile(join(dataDir, "media", "20261031-090000-abcd-1.jpg"), legacy);
  await writeFile(envPath, "");
  const staged = await stageOnce(join(dataDir, GRAPH_STAGE), { bytes: BYTES, sha256: SHA, mimeType: "image/png" }, Date.now()); // the spawned auth server judges TTL on the real clock
  const child = Bun.spawn([process.execPath, resolve(import.meta.dir, "../../../src/integrations/threads-auth.ts")], {
    env: { ...process.env, SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_AUTH_HOST: "127.0.0.1", SNS_AUTH_PORT: "0" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  onTestFinished(async () => { if (child.exitCode === null) child.kill("SIGKILL"); await child.exited; });
  const reader = child.stdout.getReader(), decoder = new TextDecoder();
  let output = "", address: string | undefined;
  while (address === undefined) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("Server exited before its listening address");
    output += decoder.decode(chunk.value, { stream: true });
    address = output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
  }
  reader.releaseLock();
  const get = async (path: string, method = "GET") => served(await fetch(new URL(path, address), { method }));
  // When: the one-time URL, the legacy static file, the bare prefix and a write are requested, then the stage is cleared.
  const once = await get(staged.path), old = await get("/media/20261031-090000-abcd-1.jpg");
  const listing = await get(prefix), post = await get(staged.path, "POST");
  await clearStage(join(dataDir, GRAPH_STAGE));
  const closed = await get(staged.path);
  // Then: the approved bytes are served uncached exactly while staged, and the static directory is unaffected.
  expect(once).toEqual({ status: 200, type: "image/png", cache: "no-store", sha256: SHA });
  expect([old.status, old.sha256]).toEqual([200, sha256(legacy)]);
  expect([listing.status, post.status, closed.status]).toEqual([404, 404, 404]);
});
