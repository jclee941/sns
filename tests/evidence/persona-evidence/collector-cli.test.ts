import { expect, onTestFinished, test } from "bun:test";
import { chmod, lstat, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertPersonaCollectionLease, resolvePersonaCollectionRuntime, runPersonaCollectCli,
  type PersonaCollectCliPorts } from "../../../src/engagement/persona-collect-cli";
import { openPersonaEvidenceStore, personaEvidencePrivateRootPath } from "../../../src/content/persona-evidence";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { NativePersonaPage } from "../../../src/engagement/native-api-types";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const now = 1_800_000_000_000;
const nativeCdpUrl = "http://127.0.0.1:9222";
async function setup(extra = "") {
  const root = await createTempDir("persona-collect-cli-");
  onTestFinished(() => removeTempDir(root));
  const dataDir = join(root, "private"), stateDir = join(root, "state");
  await mkdir(dataDir, { mode: 0o700 }); await mkdir(stateDir, { mode: 0o700 });
  const envPath = join(stateDir, "runtime.env"), lockPath = join(stateDir, "publish.lock");
  const text = `SNS_PERSONA=eunji\nSNS_ACCOUNT_NAMESPACE=app\nTHREADS_USER_ID=700\nTHREADS_USERNAME=demo_acct\nSNS_BROWSER_ACCOUNT_ID=100\n${extra}`;
  await writeFile(envPath, text, { mode: 0o600 });
  const row = { envPath, dataDir, lockPath, cdpUrl: REVIEW_RUNTIME_PATHS.eunji.cdpUrl, deployment: "fixture" };
  const output: object[] = [], calls: string[] = [];
  const page: NativePersonaPage = { source: "threads-native-api", ownerId: "100", ownerUsername: "demo_acct",
    observedAt: now, scope: "owner-profile:100", requestedAfter: null, nextAfter: null, more: false,
    childrenComplete: true, rows: [] };
  const ports: PersonaCollectCliPorts = {
    processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_CDP_URL: nativeCdpUrl },
    paths: { eunji: row, jieun: { ...row, envPath: join(stateDir, "jieun.env"), cdpUrl: REVIEW_RUNTIME_PATHS.jieun.cdpUrl } },
    authority: { directoryUid: process.getuid!(), runtimeUid: process.getuid!() },
    excludedRoots: [process.cwd()], now: () => now, output: value => { output.push(value); },
    assertLease: async path => { expect(path).toBe(lockPath); calls.push("lease"); },
    reader: async options => {
      calls.push("open");
      expect(options.expectedBrowserId).toBe("100");
      expect(options.expectedUsername).toBe("demo_acct");
      expect(options.cdpUrl).toBe(nativeCdpUrl);
      return { ownerPostsPage: async () => { calls.push("page"); return { status: "ok", value: page }; },
        authoredRepliesPage: async () => { throw new Error("unexpected root"); },
        ownedPost: async () => { throw new Error("unexpected receipt"); },
        close: async () => { calls.push("close"); } };
    },
  };
  return { root, envPath, dataDir, lockPath, text, ports, output, calls };
}

test("status, plan and collect without execute read metadata without constructing providers or creating directories", async () => {
  const h = await setup();
  for (const args of [["status"], ["plan"], ["collect"]]) expect(await runPersonaCollectCli(args, h.ports)).toBe(0);
  expect(h.calls).toEqual([]);
  expect(await readdir(h.dataDir)).toEqual([]);
  expect(await readFile(h.envPath, "utf8")).toBe(h.text);
  expect(h.output).toMatchObject([{ status: "status", revision: 0 }, { status: "planned" }, { status: "planned" }]);
});

test("only explicit execute opens a read-only adapter behind trusted binding and the inherited lease", async () => {
  const h = await setup();
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(0);
  expect(h.calls).toEqual(["lease", "open", "lease", "page", "close"]);
  expect(h.output).toMatchObject([{ status: "endpoint-exhausted", pages: 1 }]);
  expect(await Bun.file(join(h.dataDir, "reciprocity-700.json")).exists()).toBe(false);
  expect(await Bun.file(h.lockPath).exists()).toBe(false);
  expect(await readFile(h.envPath, "utf8")).toBe(h.text);
  const runtime = await resolvePersonaCollectionRuntime(h.ports);
  const store = await openPersonaEvidenceStore({ dataDir: personaEvidencePrivateRootPath(h.dataDir), trustedBinding: runtime.account,
    excludedRoots: h.ports.excludedRoots });
  expect((await store.read()).checkpoints).toMatchObject([{ source: "threads-native-api", status: "endpoint-exhausted" }]);
  expect(await runPersonaCollectCli(["status"], h.ports)).toBe(0);
  expect(h.output.at(-1)).toMatchObject({ status: "status", revision: 1, sources: 0,
    coverage: [{ source: "threads-native-api", status: "endpoint-exhausted", pages: 1 }] });
});

test("native host collection uses its declared route while retaining legacy review account paths", async () => {
  const h = await setup();
  expect(h.ports.paths.eunji.cdpUrl).toBe("http://sns-browser:9223");
  expect(h.ports.paths.eunji.cdpUrl).not.toBe(nativeCdpUrl);
  const runtime = await resolvePersonaCollectionRuntime(h.ports);
  expect(runtime.paths).toEqual({ ...h.ports.paths.eunji, cdpUrl: nativeCdpUrl });
  expect(runtime.account).toEqual({ persona: "eunji", accountNamespace: "app", accountId: "700",
    username: "demo_acct", browserAccountId: "100" });
  expect(h.ports.paths.eunji.cdpUrl).toBe("http://sns-browser:9223");
  expect(await runPersonaCollectCli(["collect", "--execute", "--max-pages", "1", "--max-ms", "1000"], h.ports)).toBe(0);
  expect(h.calls).toEqual(["lease", "open", "lease", "page", "close"]);
  const { SNS_CDP_URL: _cdp, ...processEnv } = h.ports.processEnv;
  expect((await resolvePersonaCollectionRuntime({ ...h.ports, processEnv })).paths.cdpUrl).toBe(nativeCdpUrl);
  const serviceCdpUrl = "http://sns-session-browser:9223";
  expect((await resolvePersonaCollectionRuntime({ ...h.ports,
    processEnv: { ...h.ports.processEnv, SNS_CDP_URL: serviceCdpUrl } })).paths.cdpUrl).toBe(serviceCdpUrl);
});

test("legacy, foreign and other-account routes cannot redirect native collection", async () => {
  const h = await setup();
  for (const SNS_CDP_URL of [REVIEW_RUNTIME_PATHS.eunji.cdpUrl, REVIEW_RUNTIME_PATHS.jieun.cdpUrl,
    "http://127.0.0.1:9223", "http://foreign-browser:9222", "http://localhost:9222",
    "http://127.0.0.1:9222/other", "http://user@127.0.0.1:9222"]) {
    expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports,
      processEnv: { ...h.ports.processEnv, SNS_CDP_URL } })).toBe(1);
    expect(h.output.at(-1)).toEqual({ status: "refused", reason: "binding" });
  }
  for (const override of [{ SNS_PERSONA: "jieun" }, { SNS_ACCOUNT_NAMESPACE: "browser" },
    { THREADS_USER_ID: "701" }, { THREADS_USERNAME: "other_owner" }, { SNS_BROWSER_ACCOUNT_ID: "101" },
    { SNS_ENV_PATH: h.ports.paths.jieun.envPath }, { SNS_DATA_DIR: join(h.dataDir, "jieun") }]) {
    expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports,
      processEnv: { ...h.ports.processEnv, ...override } })).toBe(1);
  }
  expect(h.calls).toEqual([]);
  expect(await readdir(h.dataDir)).toEqual([]);
});

test("matching Jieun authority remains disabled and cannot borrow Eunji's native host route", async () => {
  const h = await setup(), row = h.ports.paths.jieun;
  await writeFile(row.envPath, "SNS_PERSONA=jieun\nSNS_ACCOUNT_NAMESPACE=browser\nTHREADS_USERNAME=jieun_fixture\nSNS_JIEUN_THREADS_USERNAME=jieun_fixture\nSNS_BROWSER_ACCOUNT_ID=101\n", { mode: 0o600 });
  const processEnv = { SNS_ENV_PATH: row.envPath, SNS_DATA_DIR: row.dataDir, SNS_CDP_URL: row.cdpUrl };
  expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports, processEnv })).toBe(1);
  expect(h.output.at(-1)).toEqual({ status: "unavailable", reason: "persona_disabled" });
  expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports,
    processEnv: { ...processEnv, SNS_CDP_URL: nativeCdpUrl } })).toBe(1);
  expect(h.output.at(-1)).toEqual({ status: "refused", reason: "binding" });
  expect(h.calls).toEqual([]);
  expect(await readdir(h.dataDir)).toEqual([]);
});

test("shared 0777 data mount stays unchanged while explicit execution creates only a private canonical child", async () => {
  const h = await setup();
  await chmod(h.dataDir, 0o777);
  const before = await lstat(h.dataDir), authorityBefore = await lstat(join(h.root, "state"));
  for (const args of [["status"], ["plan"], ["collect"]]) expect(await runPersonaCollectCli(args, h.ports)).toBe(0);
  expect(await readdir(h.dataDir)).toEqual([]);
  expect(h.calls).toEqual([]);
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(0);
  expect(await readdir(h.dataDir)).toEqual(["persona-private"]);
  const after = await lstat(h.dataDir), authorityAfter = await lstat(join(h.root, "state"));
  expect([after.uid, after.gid, after.mode, after.ino]).toEqual([before.uid, before.gid, before.mode, before.ino]);
  expect([authorityAfter.uid, authorityAfter.gid, authorityAfter.mode, authorityAfter.ino])
    .toEqual([authorityBefore.uid, authorityBefore.gid, authorityBefore.mode, authorityBefore.ino]);
  const root = personaEvidencePrivateRootPath(h.dataDir);
  for (const directory of [root, join(root, "persona-evidence"), join(root, "persona-evidence", "eunji-app-700")]) {
    const info = await lstat(directory);
    expect(info.uid).toBe(process.getuid!());
    expect(info.mode & 0o777).toBe(0o700);
  }
  expect((await lstat(join(root, "persona-evidence", "eunji-app-700", "manifest.json"))).mode & 0o777).toBe(0o600);
  expect((await lstat(h.envPath)).mode & 0o777).toBe(0o600);
  expect(await runPersonaCollectCli(["status"], h.ports)).toBe(0);
  expect(h.output.at(-1)).toMatchObject({ status: "status", revision: 1 });
});

test("unsafe or symlinked private corpus children fail without tightening the existing mount", async () => {
  const h = await setup();
  await chmod(h.dataDir, 0o777);
  const root = personaEvidencePrivateRootPath(h.dataDir);
  await mkdir(root, { mode: 0o755 });
  expect(await runPersonaCollectCli(["status"], h.ports)).toBe(1);
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(1);
  expect(h.calls).toEqual(["lease"]);
  expect((await lstat(root)).mode & 0o777).toBe(0o755);
  await rm(root, { recursive: true });
  await symlink(join(h.root, "state"), root);
  expect(await runPersonaCollectCli(["plan"], h.ports)).toBe(1);
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(1);
  expect(h.calls).toEqual(["lease", "lease"]);
  expect((await lstat(root)).isSymbolicLink()).toBe(true);
  expect((await lstat(h.dataDir)).mode & 0o777).toBe(0o777);
});

test("shared data symlinks and writable private data files remain refused", async () => {
  const h = await setup(), linked = join(h.root, "linked-data");
  await symlink(h.dataDir, linked);
  const row = { ...h.ports.paths.eunji, dataDir: linked };
  expect(await runPersonaCollectCli(["status"], { ...h.ports, paths: { ...h.ports.paths, eunji: row },
    processEnv: { ...h.ports.processEnv, SNS_DATA_DIR: linked } })).toBe(1);
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(0);
  const path = join(personaEvidencePrivateRootPath(h.dataDir), "persona-evidence", "eunji-app-700", "manifest.json");
  const original = await readFile(path, "utf8");
  await chmod(path, 0o644);
  expect(await runPersonaCollectCli(["status"], h.ports)).toBe(1);
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(1);
  expect((await lstat(path)).mode & 0o777).toBe(0o644);
  expect(await readFile(path, "utf8")).toBe(original);
  expect(h.calls.filter(call => call === "page")).toHaveLength(1);
});

test("hold and already-cancelled execution stop before provider or archive construction", async () => {
  const h = await setup(`SNS_WEB_RETRY_AT=${now + 30_000}\n`);
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(0);
  expect(h.calls).toEqual(["lease"]);
  expect(h.output).toMatchObject([{ status: "unavailable", reason: "provider_wait", retryAt: now + 30_000 }]);
  expect(await readdir(h.dataDir)).toEqual([]);
  const controller = new AbortController(); controller.abort();
  expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports, signal: controller.signal })).toBe(0);
  expect(h.calls).toEqual(["lease"]);
});

test("unsafe authority files, ambient account overrides and a missing execution lease fail closed", async () => {
  const h = await setup();
  expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports,
    processEnv: { ...h.ports.processEnv, THREADS_USER_ID: "100" } })).toBe(1);
  expect(h.calls).toEqual([]);
  await chmod(h.envPath, 0o644);
  expect(await runPersonaCollectCli(["status"], h.ports)).toBe(1);
  await chmod(h.envPath, 0o600);
  expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports,
    assertLease: assertPersonaCollectionLease })).toBe(1);
  expect(h.calls).toEqual([]);
  expect(await readdir(h.dataDir)).toEqual([]);
});

test("authority owner is explicit trusted policy and ambient overrides cannot select a foreign owner", async () => {
  const h = await setup();
  const directoryUid = process.getuid!() + 1;
  const ports = { ...h.ports, authority: { ...h.ports.authority!, directoryUid },
    processEnv: { ...h.ports.processEnv, SNS_PERSONA_AUTHORITY_UID: String(process.getuid!()) } };
  expect(await runPersonaCollectCli(["status"], ports)).toBe(1);
  expect(h.output.at(-1)).toEqual({ status: "refused", reason: "unsafe_path" });
  expect(await runPersonaCollectCli(["collect", "--execute"], ports)).toBe(1);
  expect(await runPersonaCollectCli(["status"], { ...h.ports,
    authority: { ...h.ports.authority!, runtimeUid: directoryUid } })).toBe(1);
  expect(h.calls).toEqual([]);
  expect(await readdir(h.dataDir)).toEqual([]);
  expect(await runPersonaCollectCli(["status"], h.ports)).toBe(0);
});

test("writable, overbroad and symlinked runtime authority fail before provider or private child creation", async () => {
  const h = await setup(), state = join(h.root, "state");
  for (const mode of [0o777, 0o770, 0o755]) {
    await chmod(state, mode);
    expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(1);
  }
  await chmod(state, 0o700);
  const linked = join(h.root, "linked-state");
  await symlink(state, linked);
  const row = { ...h.ports.paths.eunji, envPath: join(linked, "runtime.env") };
  expect(await runPersonaCollectCli(["status"], { ...h.ports,
    paths: { ...h.ports.paths, eunji: row }, processEnv: { ...h.ports.processEnv, SNS_ENV_PATH: row.envPath } })).toBe(1);
  await rm(h.envPath);
  const actual = join(state, "protected.env");
  await writeFile(actual, h.text, { mode: 0o600 });
  await symlink(actual, h.envPath);
  expect(await runPersonaCollectCli(["collect", "--execute"], h.ports)).toBe(1);
  expect(h.calls).toEqual([]);
  expect(await readdir(h.dataDir)).toEqual([]);
  expect((await lstat(state)).mode & 0o777).toBe(0o700);
});

test("runtime allowlist excludes credentials and protected file contents never reach status", async () => {
  const h = await setup("THREADS_ACCESS_TOKEN=do-not-copy\nSNS_LLM_API_KEY=never-copy\n");
  const runtime = await resolvePersonaCollectionRuntime(h.ports);
  expect(runtime.env).not.toHaveProperty("THREADS_ACCESS_TOKEN");
  expect(runtime.env).not.toHaveProperty("SNS_LLM_API_KEY");
  await runPersonaCollectCli(["status"], h.ports);
  expect(JSON.stringify(h.output)).not.toContain("do-not-copy");
  expect(JSON.stringify(h.output)).not.toContain("never-copy");
});

test("provider wait extends the existing protected hold without clearing another provider deadline", async () => {
  const h = await setup(`SNS_GRAPH_RETRY_AT=${now + 60_000}\n`);
  const reader: PersonaCollectCliPorts["reader"] = async options => ({
    ownerPostsPage: async () => {
      await options.onRateLimit?.(now + 30_000);
      return { status: "blocked", reason: "rate_limit", detail: "fixture_wait", retryAt: now + 30_000 };
    },
    authoredRepliesPage: async () => { throw new Error("unexpected root"); },
    ownedPost: async () => { throw new Error("unexpected receipt"); },
    close: async () => { h.calls.push("close"); },
  });
  expect(await runPersonaCollectCli(["collect", "--execute"], { ...h.ports, reader })).toBe(0);
  const runtime = await resolvePersonaCollectionRuntime(h.ports);
  expect(runtime.env["SNS_WEB_RETRY_AT"]).toBe(String(now + 30_000));
  expect(runtime.env["SNS_ENGAGEMENT_RETRY_AT"]).toBe(String(now + 30_000));
  expect(runtime.env["SNS_GRAPH_RETRY_AT"]).toBe(String(now + 60_000));
  expect(h.output).toMatchObject([{ status: "unavailable", reason: "rate_limit" }]);
  expect(h.calls).toContain("close");
});

test("actual inherited exclusive publish flock proves its inode and rejects a different lock", async () => {
  const h = await setup();
  await writeFile(h.lockPath, "", { mode: 0o600 });
  await expect(assertPersonaCollectionLease(h.lockPath)).rejects.toThrow("lease");
  const modulePath = new URL("../../../src/engagement/persona-collect-cli.ts", import.meta.url).pathname;
  const script = `import { assertPersonaCollectionLease } from ${JSON.stringify(modulePath)};
await assertPersonaCollectionLease(${JSON.stringify(h.lockPath)});
console.log("verified-existing-exclusive-lease");`;
  const proc = Bun.spawn(["flock", "-n", h.lockPath, process.execPath, "-e", script], {
    env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  expect(stdout.trim()).toBe("verified-existing-exclusive-lease");
});
