import { parseArgs } from "node:util";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { resolveOmowrightLoader } from "../config/runtime-paths";
import { browserLoginConfig, BrowserLoginConfigError } from "./browser-login-config";
import { runBrowserLogin } from "./browser-login";
import { createReciprocityStore, unresolvedRecord } from "./reciprocity-journal";

export type BrowserLoginCliPorts = {
  readonly environment: typeof readEnv;
  readonly envPath?: string;
  readonly dataDir: string;
  readonly now: () => number;
  readonly login: typeof runBrowserLogin;
};
const defaults: BrowserLoginCliPorts = {
  environment: readEnv, dataDir: process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, now: Date.now, login: runBrowserLogin,
};
/** Explicit auth control only; successful login never grants an SNS effect. */
export async function runBrowserLoginCli(args: readonly string[] = Bun.argv.slice(2), ports: BrowserLoginCliPorts = defaults): Promise<number> {
  const output = (value: object) => console.log(JSON.stringify(value));
  try {
    const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true,
      options: { execute: { type: "boolean", default: false } } });
    const command = positionals[0] ?? "status";
    if (positionals.length > 1 || (command !== "status" && command !== "ensure") || command === "status" && values.execute) {
      output({ status: "error", reason: "command" }); return 1;
    }
    const env = await ports.environment(), config = browserLoginConfig(env, ports.envPath);
    if (command === "ensure" && !values.execute) { output({ status: "planned", reason: "execute_required" }); return 0; }
    if (values.execute) {
      const hold = env["SNS_WRITES_PAUSED_REASON"];
      if (env["SNS_WRITES_PAUSED"] === "true" || process.env["SNS_WRITES_PAUSED"] === "true" ||
        (hold && hold !== "meta_api_access_blocked_200")) { output({ status: "paused" }); return 0; }
      const journal = await createReciprocityStore(ports.dataDir, config.accountId).read();
      if (unresolvedRecord(journal)) { output({ status: "unresolved" }); return 1; }
      const retryAt = Number(env["SNS_ENGAGEMENT_RETRY_AT"] ?? "0");
      if (!Number.isSafeInteger(retryAt) || retryAt < 0) { output({ status: "error", reason: "cooldown" }); return 1; }
      if (retryAt > ports.now()) { output({ status: "wait", reason: "cooldown", retryAt }); return 0; }
      if (process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] !== undefined && process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] !== "true") {
        output({ status: "paused" }); return 0;
      }
    }
    const result = await ports.login({ config, dataDir: ports.dataDir, execute: command === "ensure" && values.execute,
      cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
      loaderPath: resolveOmowrightLoader() });
    output(result);
    return result.status === "ready" || command === "status" && result.status === "login_required" ? 0 : 1;
  } catch (error) {
    output({ status: "error", reason: error instanceof BrowserLoginConfigError ? error.reason : "operation_failed" });
    return 1;
  }
}
if (import.meta.main) process.exitCode = await runBrowserLoginCli();
