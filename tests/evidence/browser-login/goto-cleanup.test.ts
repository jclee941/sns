import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { browserLoginConfig } from "../../../src/engagement/browser-login-config";
import { runBrowserLogin } from "../../../src/engagement/browser-login";
import type { LoginLocator, LoginPage, LoginSdk } from "../../../src/engagement/browser-login";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

const unusedLocator = (): LoginLocator => ({
  count: async () => 0,
  isVisible: async () => false,
  fill: async () => undefined,
  click: async () => undefined,
});

test("aborted cross-origin redirect uses waitUntil commit and unsubscribes its load listener cleanly", async () => {
  const dir = await createTempDir("browser-login-goto-cleanup-");
  roots.push(dir);
  const envPath = join(dir, "operational.env");
  await writeFile(envPath, "SNS_PERSONA=eunji\n", { mode: 0o600 });
  const config = browserLoginConfig({
    SNS_PERSONA: "eunji",
    THREADS_USERNAME: "demo_acct",
    THREADS_USER_ID: "7001",
    SNS_BROWSER_ACCOUNT_ID: "9001",
    SNS_EUNJI_LOGIN_INPUT_REVISION: "1",
  }, envPath);

  const waitUntils: string[] = [];
  const activeListeners = new Map<string, Set<(params: unknown, meta: { readonly sessionId?: string }) => void>>();
  let failedRequest = false;
  const page: LoginPage = {
    resolveSessionId: async () => "session-1",
    goto: async (_url, options) => {
      waitUntils.push(options.waitUntil);
      // Trigger the Fetch.requestPaused handler with a foreign origin, then reject like Page.navigate ERR_ABORTED.
      for (const listener of activeListeners.get("Fetch.requestPaused") ?? []) {
        listener({ requestId: "req-1", request: { url: "https://example.invalid/" } }, { sessionId: "session-1" });
      }
      throw new Error("net::ERR_ABORTED");
    },
    evaluate: async () => { throw new Error("should not evaluate after abort"); },
    getByRole: unusedLocator,
    locator: unusedLocator,
    cdp: {
      send: async method => {
        if (method === "Fetch.failRequest") failedRequest = true;
        return {};
      },
      on: (event, callback) => {
        const set = activeListeners.get(event) ?? new Set();
        set.add(callback);
        activeListeners.set(event, set);
        return () => { set.delete(callback); };
      },
    },
  };
  const sdk: LoginSdk = {
    connect: async () => ({ cdp: { close: async () => undefined } }),
    createAgentTabs: () => ({
      create: async () => ({ targetId: "tab-1", page }),
      close: async () => undefined,
      dispose: async () => undefined,
    }),
  };

  const result = await runBrowserLogin({ config, dataDir: dir, execute: true, cdpUrl: "http://127.0.0.1:9222", loaderPath: "unused" }, sdk);
  expect(result).toEqual({ status: "unexpected_redirect" });
  expect(failedRequest).toBe(true);
  expect(waitUntils).toEqual(["commit"]);
  expect(activeListeners.get("Page.loadEventFired")?.size ?? 0).toBe(0);
  expect(activeListeners.get("Fetch.requestPaused")?.size ?? 0).toBe(0);
});
