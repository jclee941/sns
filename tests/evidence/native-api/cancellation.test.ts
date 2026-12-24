import { expect, onTestFinished, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Page, Sdk } from "../../../src/engagement/browser";
import { createThreadsNativeApi, createThreadsNativeReadApi } from "../../../src/engagement/native-api";
import { runPersonaCollectCli } from "../../../src/engagement/persona-collect-cli";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { setRuntime } from "../shared/fixture-loader";
import { harness, requestRoutes, type NativeRoutingSdk } from "./read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

function nativeBoundary(completedRead = false) {
  const controller = new AbortController(), entered = Promise.withResolvers<void>();
  const evaluation = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const events: string[] = [];
  const h = harness({ viewer: { id: "100", username: "demo_acct" } });
  const forbidden = (): never => { throw new TypeError("Forbidden native capability"); };
  const page: Page = {
    goto: async url => { events.push("navigate"); await h.context.navigate(new URL(url).pathname); },
    evaluate: async (fn, arg) => {
      events.push("evaluate"); entered.resolve(); await evaluation.promise;
      return h.context.page.evaluate(fn, arg);
    },
    locator: forbidden, resolveSessionId: forbidden, cdp: { send: forbidden },
  };
  const sdk: Sdk & NativeRoutingSdk = {
    createRoutes: requestRoutes().createRoutes,
    connect: async () => ({ cdp: { close: async () => { events.push("connection"); } } }),
    createAgentTabs: () => ({
      create: async () => ({ targetId: "owned-only", page }),
      close: async target => {
        expect(target).toBe("owned-only");
        events.push("closing"); closing.resolve();
        if (completedRead) evaluation.resolve();
        else evaluation.reject(new TypeError("Evaluation interrupted by owned target closure"));
        await release.promise;
        events.push("closed");
      },
      dispose: async options => { expect(options).toEqual({ closeOwned: false }); events.push("dispose"); },
    }),
    createNetworkSnoop: forbidden,
  };
  setRuntime(sdk);
  onTestFinished(() => { release.resolve(); setRuntime(null); });
  return { controller, entered, closing, release, events, options: {
    expectedUsername: "demo_acct", expectedBrowserId: "100", cdpUrl: "http://127.0.0.1:9222",
    loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname, signal: controller.signal,
  } };
}

test.each([false, true])("native cancellation drains evaluation before close and prevents ready admission (read completes=%s)", async completed => {
  const f = nativeBoundary(completed), native = await createThreadsNativeApi(f.options);
  let operationDone = false, closeDone = false;
  const reading = native.identity().then(value => { operationDone = true; return value; });
  await f.entered.promise;
  f.controller.abort();
  await f.closing.promise;
  const closing = native.close().then(() => { closeDone = true; });
  const next = native.followBack({ id: "200", username: "actor" });
  await Promise.resolve();
  expect(operationDone).toBe(false);
  expect(closeDone).toBe(false);
  expect(f.events).toEqual(["navigate", "evaluate", "closing"]);
  f.release.resolve();
  expect(await reading).toMatchObject({ status: "blocked" });
  expect(await next).toMatchObject({ status: "blocked", reason: "closed" });
  await closing;
  expect(f.events).toEqual(["navigate", "evaluate", "closing", "closed", "dispose", "connection"]);
});

test("an already cancelled factory opens no target or connection", async () => {
  const controller = new AbortController(); controller.abort();
  await expect(createThreadsNativeReadApi({
    signal: controller.signal, expectedUsername: "owner", expectedBrowserId: "100",
    cdpUrl: "http://127.0.0.1:9222", loaderPath: "/never-load-a-provider.ts",
  })).rejects.toThrow();
});

test("the actual private collector forwards cancellation into its pending native reader and closes it", async () => {
  const f = nativeBoundary(), root = await createTempDir("native-collector-cancel-");
  onTestFinished(() => removeTempDir(root));
  const dataDir = join(root, "private"), stateDir = join(root, "state");
  await mkdir(dataDir, { mode: 0o700 }); await mkdir(stateDir, { mode: 0o700 });
  const envPath = join(stateDir, "runtime.env"), lockPath = join(stateDir, "publish.lock");
  await writeFile(envPath, "SNS_PERSONA=eunji\nSNS_ACCOUNT_NAMESPACE=app\nTHREADS_USER_ID=7001\n" +
    "THREADS_USERNAME=demo_acct\nSNS_BROWSER_ACCOUNT_ID=100\n", { mode: 0o600 });
  const row = { envPath, dataDir, lockPath, cdpUrl: REVIEW_RUNTIME_PATHS.eunji.cdpUrl, deployment: "fixture" };
  const uid = process.getuid?.(); if (uid === undefined) throw new TypeError("Linux UID required");
  const output: object[] = [];
  const collecting = runPersonaCollectCli(["collect", "--execute"], {
    processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir, SNS_CDP_URL: f.options.cdpUrl,
      SNS_OMOWRIGHT_LOADER: f.options.loaderPath },
    paths: { eunji: row, jieun: { ...row, envPath: join(stateDir, "jieun.env"), cdpUrl: REVIEW_RUNTIME_PATHS.jieun.cdpUrl } },
    authority: { directoryUid: uid, runtimeUid: uid }, excludedRoots: [process.cwd()], now: () => 1_800_000_000_000,
    output: value => output.push(value), signal: f.controller.signal, reader: createThreadsNativeReadApi,
    assertLease: async path => { expect(path).toBe(lockPath); },
  });
  await f.entered.promise;
  f.controller.abort();
  await f.closing.promise;
  f.release.resolve();
  expect(await collecting).toBe(0);
  expect(output).toContainEqual(expect.objectContaining({ status: "partial", pages: 0 }));
  expect(f.events).toEqual(["navigate", "evaluate", "closing", "closed", "dispose", "connection"]);
});
