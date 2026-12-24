import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EnvStateError, readEnv, replaceEnvFile, upsertEnv } from "../../../src/config/env";
import { graphRateLimitWriter, webRateLimitWriter } from "../../../src/engagement/incoming-cli";
import { graphHoldUpdates, providerHolds, webHoldUpdates } from "../../../src/engagement/provider-holds";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

let root: string, path: string;
const baseline = "# fixture runtime\nTHREADS_ACCESS_TOKEN=fixture-old\nUNRELATED=keep$&\n";
beforeEach(async () => {
  root = await createTempDir("provider-hold-write-");
  path = join(root, "runtime.env");
  await writeFile(path, baseline, { mode: 0o600 });
});
afterEach(async () => { await removeTempDir(root); });

const cases: readonly {
  readonly label: string;
  readonly provider: "web" | "graph";
  readonly stale: Record<string, string>;
  readonly newer: Record<string, string>;
  readonly retryAt: number;
  readonly expected: { readonly web: number; readonly graph: number };
}[] = [
  { label: "stale web 5000 cannot shorten fresh web/shared 9000", provider: "web", stale: {},
    newer: { SNS_ENGAGEMENT_RETRY_AT: "9000", SNS_WEB_RETRY_AT: "9000" }, retryAt: 5000,
    expected: { web: 9000, graph: 0 } },
  { label: "stale Graph 5000 cannot shorten fresh Graph 9000", provider: "graph", stale: {},
    newer: { SNS_GRAPH_RETRY_AT: "9000" }, retryAt: 5000, expected: { web: 0, graph: 9000 } },
  { label: "a web extension must carry the fresh unknown shared hold into Graph", provider: "web",
    stale: { SNS_ENGAGEMENT_RETRY_AT: "4000", SNS_WEB_RETRY_AT: "4000" },
    newer: { SNS_ENGAGEMENT_RETRY_AT: "9000", SNS_WEB_RETRY_AT: "4000" }, retryAt: 12000,
    expected: { web: 12000, graph: 9000 } },
  { label: "stale unknown provenance must not turn a now-explained web hold into Graph", provider: "web",
    stale: { SNS_ENGAGEMENT_RETRY_AT: "9000" },
    newer: { SNS_ENGAGEMENT_RETRY_AT: "9000", SNS_WEB_RETRY_AT: "9000" }, retryAt: 12000,
    expected: { web: 12000, graph: 0 } },
  { label: "carrying an old unknown hold cannot shorten a fresh Graph hold", provider: "web",
    stale: { SNS_ENGAGEMENT_RETRY_AT: "5000" },
    newer: { SNS_ENGAGEMENT_RETRY_AT: "5000", SNS_GRAPH_RETRY_AT: "15000" }, retryAt: 9000,
    expected: { web: 9000, graph: 15000 } },
  { label: "a stale web no-op must still extend the fresh file", provider: "web",
    stale: { SNS_ENGAGEMENT_RETRY_AT: "9000", SNS_WEB_RETRY_AT: "9000" },
    newer: { SNS_ENGAGEMENT_RETRY_AT: "4000", SNS_WEB_RETRY_AT: "4000" }, retryAt: 5000,
    expected: { web: 5000, graph: 0 } },
  { label: "a Graph extension cannot change the fresh web-only provenance", provider: "graph", stale: {},
    newer: { SNS_ENGAGEMENT_RETRY_AT: "9000", SNS_WEB_RETRY_AT: "9000" }, retryAt: 12000,
    expected: { web: 9000, graph: 12000 } },
];

test.each(cases)("$label", async ({ label, provider, stale, newer, retryAt, expected }) => {
  await upsertEnv(stale, path);
  const snapshot = await readEnv(path);
  // Inject the older reader snapshot, then commit the competing writer before retaining this wait.
  const ports = { envPath: path, environment: async () => snapshot };
  const writer = provider === "web" ? webRateLimitWriter(ports) : graphRateLimitWriter(ports);
  await replaceEnvFile(path, baseline.replace("fixture-old", "fixture-new") +
    Object.entries(newer).map(([key, value]) => `${key}=${value}\n`).join(""));
  const before = await readEnv(path);
  await writer(retryAt);
  const after = await readEnv(path);
  console.log(JSON.stringify({ case: label, before, after, holds: providerHolds(after) }));
  expect(providerHolds(after)).toEqual(expected);
  expect(after.THREADS_ACCESS_TOKEN).toBe("fixture-new");
  expect(after.UNRELATED).toBe("keep$&");
  expect(await readFile(path, "utf8")).toContain("# fixture runtime\n");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.flock"]);
});

test.each(["graph", "shared"] as const)("a stale static %s writer cannot shorten the fresh deadline", async provider => {
  const stale = provider === "graph" ? graphHoldUpdates({}, 5000) : { SNS_ENGAGEMENT_RETRY_AT: "5000" };
  const newer: Record<string, string> = provider === "graph" ? { SNS_GRAPH_RETRY_AT: "9000" } : { SNS_ENGAGEMENT_RETRY_AT: "9000" };
  await upsertEnv(newer, path);
  await upsertEnv(stale, path);
  const after = await readEnv(path);
  console.log(JSON.stringify({ case: `static-${provider}`, after, holds: providerHolds(after) }));
  expect(providerHolds(after)).toEqual(provider === "graph" ? { web: 0, graph: 9000 } : { web: 9000, graph: 9000 });
});

test.each(["web", "graph"] as const)("sequential %s-first waits retain both providers and refreshed credentials", async first => {
  const ports = { envPath: path, environment: readEnv };
  const web = webRateLimitWriter(ports), graph = graphRateLimitWriter(ports);
  if (first === "web") { await web(9000); await graph(12000); }
  else { await graph(12000); await web(9000); }
  const before = (await stat(path)).ino;
  await upsertEnv({ THREADS_ACCESS_TOKEN: "fixture-refreshed", THREADS_TOKEN_EXPIRES_AT: "13000" }, path);
  const after = await readEnv(path);
  expect(providerHolds(after)).toEqual({ web: 9000, graph: 12000 });
  expect(after.THREADS_ACCESS_TOKEN).toBe("fixture-refreshed");
  expect(after.THREADS_TOKEN_EXPIRES_AT).toBe("13000");
  expect(after.UNRELATED).toBe("keep$&");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect((await stat(path)).ino).not.toBe(before);
});

test("a busy environment lock rejects a provider writer without replacing the file", async () => {
  await mkdir(path + ".lock", { mode: 0o700 });
  const error = await webRateLimitWriter({ envPath: path, environment: readEnv })(9000).catch(error => error);
  expect(error).toBeInstanceOf(EnvStateError);
  expect(error.reason).toBe("busy");
  expect(await readFile(path, "utf8")).toBe(baseline);
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.lock"]);
});

test("credential compare-and-replace refuses a snapshot superseded by a hold", async () => {
  await webRateLimitWriter({ envPath: path, environment: readEnv })(9000);
  const before = await readFile(path, "utf8");
  const error = await replaceEnvFile(path, baseline.replace("fixture-old", "fixture-refreshed"), { expectedText: baseline })
    .catch(error => error);
  expect(error).toBeInstanceOf(EnvStateError);
  expect(error.reason).toBe("changed");
  expect(await readFile(path, "utf8")).toBe(before);
});

test.each(["web", "shared"] as const)("an unknown shared wait survives %s-first ordering under a longer web wait", async first => {
  const web = webRateLimitWriter({ envPath: path, environment: readEnv });
  if (first === "web") { await web(9000); await upsertEnv({ SNS_ENGAGEMENT_RETRY_AT: "5000" }, path); }
  else { await upsertEnv({ SNS_ENGAGEMENT_RETRY_AT: "5000" }, path); await web(9000); }
  await web(12000);
  const after = await readEnv(path);
  console.log(JSON.stringify({ case: `unknown-shared-${first}-first`, after, holds: providerHolds(after) }));
  expect(providerHolds(after)).toEqual({ web: 12000, graph: 5000 });
});

test.each(["web", "graph"] as const)("the locked %s updater rejects a competing writer until the injected release", async first => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const ports = { envPath: path, environment: readEnv };
  const other = first === "web" ? graphRateLimitWriter(ports) : webRateLimitWriter(ports);
  const pending = upsertEnv(async env => {
    entered.resolve();
    await release.promise;
    expect((await stat(path + ".flock")).mode & 0o777).toBe(0o600);
    expect(env).toEqual({ THREADS_ACCESS_TOKEN: "fixture-old", UNRELATED: "keep$&" });
    return first === "web" ? webHoldUpdates(env, 9000) : graphHoldUpdates(env, 12000);
  }, path);
  await entered.promise;
  try {
    const error = await other(first === "web" ? 12000 : 9000).catch(error => error);
    expect(error).toBeInstanceOf(EnvStateError);
    expect(error.reason).toBe("busy");
    expect(await readFile(path, "utf8")).toBe(baseline);
  } finally { release.resolve(); await pending; }
  await other(first === "web" ? 12000 : 9000);
  expect(providerHolds(await readEnv(path))).toEqual({ web: 9000, graph: 12000 });
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.flock"]);
});

test("an empty functional update keeps the file inode and releases its lock", async () => {
  const before = (await stat(path)).ino;
  let called = false;
  await upsertEnv(async env => {
    called = true;
    expect((await stat(path + ".flock")).isFile()).toBe(true);
    expect(env).toEqual({ THREADS_ACCESS_TOKEN: "fixture-old", UNRELATED: "keep$&" });
    return {};
  }, path);
  expect(called).toBe(true);
  expect((await stat(path)).ino).toBe(before);
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.flock"]);
});

test("an invalid fresh hold fails before replacement and releases the lock", async () => {
  const before = baseline + "SNS_GRAPH_RETRY_AT=invalid\n";
  await writeFile(path, before);
  const error = await webRateLimitWriter({ envPath: path, environment: async () => ({}) })(9000).catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(await readFile(path, "utf8")).toBe(before);
  expect((await readdir(root)).sort()).toEqual(["runtime.env", "runtime.env.flock"]);
});
