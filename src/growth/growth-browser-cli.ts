import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { resolveOmowrightLoader } from "../config/runtime-paths";
import { resolveBrowserAccount, PersonaConfigError } from "../config/personas";
import { verifyBrowserAccount, type ApiFailure, type BrowserIdentityFactory } from "../engagement/browser-api";
import { createBrowserGrowthCollector } from "../engagement/browser-growth";
import type { BrowserGrowthCollector, BrowserGrowthOptions, BrowserGrowthReading } from "../engagement/browser-growth";
import { BrowserGrowthStateError, createBrowserGrowthStore } from "./browser-growth-state";
import type { BrowserGrowthState } from "./browser-growth-state";

export interface BrowserGrowthPorts {
  readonly dataDir: string;
  readonly environment: typeof readEnv;
  readonly now: () => number;
  readonly collector: (options: BrowserGrowthOptions) => Promise<BrowserGrowthCollector>;
  readonly identity?: BrowserIdentityFactory;
}
export type BrowserGrowthRun = {
  readonly code: 0 | 1;
  readonly value:
    | { readonly status: "status" | "collected" | "unavailable"; readonly state: BrowserGrowthState }
    | { readonly status: "busy" }
    | ({ readonly accountNamespace: "browser"; readonly configuredAccountId: string } & (
      ApiFailure | { readonly status: "busy" | "paused" } | { readonly status: "wait"; readonly retryAt: number }))
    | { readonly status: "error"; readonly reason: string };
};
const defaults: BrowserGrowthPorts = {
  dataDir: process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR,
  environment: readEnv, now: Date.now, collector: createBrowserGrowthCollector,
};

export async function runBrowserGrowth(args: readonly string[], ports: BrowserGrowthPorts = defaults): Promise<BrowserGrowthRun> {
  try {
    const command = args[0] ?? "status";
    if (args.length > 1 || (command !== "status" && command !== "collect")) {
      return { code: 1, value: { status: "error", reason: "usage" } };
    }
    const env = await ports.environment(), account = resolveBrowserAccount(env), username = account.username;
    const measurement = { accountId: account.accountId, username,
      ...(account.accountNamespace === "browser" ? { accountNamespace: account.accountNamespace } : {}) };
    const store = createBrowserGrowthStore(ports.dataDir, measurement);
    if (command === "status") return { code: 0, value: { status: "status", state: await store.read() } };
    const connection = {
      cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
      loaderPath: resolveOmowrightLoader(),
    };
    switch (account.accountNamespace) {
      case "app": break;
      case "browser": {
        const context = { accountNamespace: account.accountNamespace, configuredAccountId: account.accountId };
        const retryAt = Number(env["SNS_ENGAGEMENT_RETRY_AT"] ?? "0"), hold = env["SNS_WRITES_PAUSED_REASON"];
        if (!Number.isSafeInteger(retryAt) || retryAt < 0) throw new PersonaConfigError("invalid_binding");
        if (env["SNS_WRITES_PAUSED"] === "true" || process.env["SNS_WRITES_PAUSED"] === "true" ||
          (hold && hold !== "meta_api_access_blocked_200")) return { code: 1, value: { ...context, status: "paused" } };
        if (retryAt > ports.now()) return { code: 1, value: { ...context, status: "wait", retryAt } };
        const identity = await verifyBrowserAccount(account, connection, ports.identity);
        switch (identity.status) {
          case "ok": break;
          case "auth_required": case "identity_mismatch": case "unavailable": case "provider_error": case "busy":
            return { code: 1, value: { ...context, ...identity } };
          default: { const impossible: never = identity; return impossible; }
        }
        break;
      }
      default: { const impossible: never = account; return impossible; }
    }
    if (!(await store.lock())) return { code: 1, value: { status: "busy" } };
    try {
      await store.read();
      let reading: BrowserGrowthReading;
      try {
        const collector = await ports.collector({
          ...connection,
          expectedUsername: username,
        });
        try { reading = await collector.collect(); } finally { await collector.close(); }
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        reading = { status: "unavailable", reason: "browser_error" };
      }
      const state = await store.record({ ...reading, source: "browser-ui", ...measurement, capturedAt: ports.now() });
      switch (reading.status) {
        case "available": return { code: 0, value: { status: "collected", state } };
        case "unavailable": return { code: 1, value: { status: "unavailable", state } };
        default: { const impossible: never = reading; return impossible; }
      }
    } finally { await store.unlock(); }
  } catch (error) {
    const reason = error instanceof BrowserGrowthStateError || error instanceof PersonaConfigError ? error.reason : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

export async function runBrowserGrowthCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const result = await runBrowserGrowth(args);
  console.log(JSON.stringify(result.value));
  return result.code;
}
if (import.meta.main) process.exitCode = await runBrowserGrowthCli();
