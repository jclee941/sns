import { parseArgs } from "node:util";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { resolveOmowrightLoader } from "../config/runtime-paths";
import { resolveBrowserAccount } from "../config/personas";
import { loadThreadsSession } from "../integrations/threads-session";
import { createThreadsWebHttp } from "../integrations/threads-web-http";
import { webRateLimitWriter } from "./incoming-cli";
import { providerHolds } from "./provider-holds";
import { createReciprocityStore } from "./reciprocity-journal";
import { createWebApiReader } from "./web-api-read";
import { reconcileCommentLike } from "./comment-like-reconcile";
import { createThreadsNativeApi } from "./native-api";
import type { NativeApiOptions } from "./native-api-types";
import type { ReciprocityStore } from "./reciprocity-journal";
import type { WebAccount } from "../integrations/threads-session";

/** Lazily open the owned reader only after the reconciler holds the account lock and checks its clock. */
export async function reconcileNativeCommentLike(input: {
  readonly expect: string; readonly execute: boolean; readonly account: WebAccount;
}, ports: {
  readonly store: ReciprocityStore; readonly now: () => number;
  readonly nativeApi: typeof createThreadsNativeApi; readonly options: NativeApiOptions;
}): Promise<object> {
  let native: Awaited<ReturnType<typeof createThreadsNativeApi>> | undefined;
  try {
    return await reconcileCommentLike(input, { store: ports.store, now: ports.now, observe: async card => {
      native = await ports.nativeApi(ports.options);
      const identity = await native.identity();
      if (identity.status === "blocked") return identity;
      if (identity.value !== input.account.username)
        return { status: "blocked", reason: "identity_mismatch", detail: "comment_like_owner" };
      return native.observeCommentLike(card);
    } });
  } finally { await native?.close(); }
}

export async function runCommentLikeReconcileCli(args: readonly string[] = Bun.argv.slice(2),
  options: { readonly envPath?: string; readonly dataDir?: string; readonly now?: () => number;
    readonly nativeApi?: typeof createThreadsNativeApi } = {}): Promise<number> {
  try {
    const now = options.now ?? Date.now;
    const { values } = parseArgs({ args: [...args], options: {
      expect: { type: "string" }, execute: { type: "boolean", default: false },
      "native-api": { type: "boolean", default: false },
    } });
    if (!values.expect || !/^[1-9]\d{0,63}$/.test(values.expect)) throw new TypeError("invalid_expect");
    const env = await readEnv(options.envPath), binding = resolveBrowserAccount(env), webId = env["SNS_BROWSER_ACCOUNT_ID"];
    if (binding.persona !== "eunji" || !webId || !/^[1-9]\d{0,63}$/.test(webId)) throw new TypeError("invalid_account");
    if (values["native-api"] && (env["SNS_WRITES_PAUSED"] === "true" || process.env["SNS_WRITES_PAUSED"] === "true" ||
      env["SNS_WRITES_PAUSED_REASON"] && env["SNS_WRITES_PAUSED_REASON"] !== "meta_api_access_blocked_200")) {
      console.log(JSON.stringify({ status: "paused" })); return 0;
    }
    const retryAt = providerHolds(env).web;
    if (retryAt > now()) { console.log(JSON.stringify({ status: "wait", reason: "cooldown", retryAt })); return 0; }
    const account = { webId, username: binding.username };
    const store = createReciprocityStore(options.dataDir ?? process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, binding.accountId,
      { accountNamespace: binding.accountNamespace });
    if (values["native-api"]) {
      const result = await reconcileNativeCommentLike({ expect: values.expect, execute: values.execute, account }, {
        store, now, nativeApi: options.nativeApi ?? createThreadsNativeApi, options: {
          expectedUsername: account.username, expectedBrowserId: webId, dataDir: options.dataDir, now,
          cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
          loaderPath: resolveOmowrightLoader(),
          ...(values.execute ? { onRateLimit: webRateLimitWriter({ environment: readEnv, envPath: options.envPath }) } : {}),
        },
      });
      console.log(JSON.stringify(result));
      return "status" in result && result.status === "busy" ? 1 : 0;
    }
    const session = await loadThreadsSession(env["SNS_WEB_SESSION_PATH"] ?? "/state/web-session-eunji.json", account, now());
    const http = createThreadsWebHttp(session, { now,
      ...(values.execute ? { onRateLimit: webRateLimitWriter({ environment: readEnv, envPath: options.envPath }) } : {}) });
    const result = await reconcileCommentLike({ expect: values.expect, execute: values.execute, account }, {
      store,
      reader: createWebApiReader(http, account, now), now,
    });
    console.log(JSON.stringify(result));
    return result && "status" in result && result.status === "busy" ? 1 : 0;
  } catch (error) {
    console.log(JSON.stringify({ status: "error", reason: error instanceof Error ? error.name : "unknown" }));
    return 1;
  }
}
if (import.meta.main) process.exitCode = await runCommentLikeReconcileCli();
