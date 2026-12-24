import { readEnv } from "../config/env";
import { resolveOmowrightLoader } from "../config/runtime-paths";
import { assertPersonaAccount, getPersona, personaUsername, PersonaConfigError } from "../config/personas";
import { createThreadsBrowserApi } from "../engagement/browser-api";
import type { ApiFailure, ApiFollowers, ApiIdentity, BrowserApiOptions, ThreadsBrowserApi } from "../engagement/browser-api";

export interface BrowserApiPorts {
  readonly environment: typeof readEnv;
  readonly processEnvironment: Readonly<Record<string, string | undefined>>;
  readonly now: () => number;
  readonly reader: (options: BrowserApiOptions) => Promise<ThreadsBrowserApi>;
}
/** Hold metadata is reported, never cleared. The exact Graph API-access hold is metadata only for this read. */
export type BrowserApiHolds = { readonly apiAccess: boolean; readonly other: string | null; readonly retryAt: number };
type Context = {
  readonly command: "status" | "read";
  readonly source: "threads-web-graphql";
  readonly persona: string;
  readonly appThreadsUserId: string | null;
  readonly holds: BrowserApiHolds;
};
export type BrowserApiValue =
  | { readonly status: "error"; readonly reason: string }
  | (Context & (
    | { readonly status: "paused"; readonly reason: string }
    | { readonly status: "wait"; readonly retryAt: number }
    | { readonly status: "busy" }
    | ApiFailure
    | ({ readonly status: "ok" } & (ApiIdentity | ApiFollowers))));
export type BrowserApiRun = { readonly code: 0 | 1; readonly value: BrowserApiValue };
class BrowserApiConfigError extends Error {
  constructor(readonly reason: "invalid_retry") { super(`Browser API configuration failure: ${reason}`); }
}
const API_ACCESS_HOLD = "meta_api_access_blocked_200";
const defaults: BrowserApiPorts = { environment: readEnv, processEnvironment: process.env, now: Date.now, reader: createThreadsBrowserApi };

function holds(env: Readonly<Record<string, string>>, processEnv: BrowserApiPorts["processEnvironment"]): BrowserApiHolds {
  const retry = [env["SNS_ENGAGEMENT_RETRY_AT"] ?? "0", processEnv["SNS_ENGAGEMENT_RETRY_AT"] ?? "0"];
  if (retry.some(value => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new BrowserApiConfigError("invalid_retry");
  const reasons = [env["SNS_WRITES_PAUSED_REASON"], processEnv["SNS_WRITES_PAUSED_REASON"]].filter(value => value);
  const other = reasons.find(value => value !== API_ACCESS_HOLD);
  const paused = [env["SNS_WRITES_PAUSED"], processEnv["SNS_WRITES_PAUSED"]].includes("true");
  return { apiAccess: reasons.includes(API_ACCESS_HOLD), retryAt: Math.max(...retry.map(Number)),
    other: paused ? "SNS_WRITES_PAUSED" : other === undefined ? null : /^[a-z0-9_]{1,80}$/i.test(other) ? other : "unrecognized" };
}

/** Status and read are read-only; each opens one owned tab, performs one fresh check, and closes it. */
export async function runThreadsBrowserApi(args: readonly string[], ports: BrowserApiPorts = defaults): Promise<BrowserApiRun> {
  try {
    const command = args[0] ?? "status";
    if (args.length > 1 || (command !== "status" && command !== "read")) return { code: 1, value: { status: "error", reason: "usage" } };
    const env = await ports.environment(), persona = getPersona(env["SNS_PERSONA"]), username = personaUsername(persona.id, env);
    if (!username) throw new PersonaConfigError("unbound_account");
    if (!env["THREADS_USERNAME"]) throw new PersonaConfigError("invalid_binding");
    assertPersonaAccount(persona.id, env, env["THREADS_USERNAME"]);
    const browserId = env["SNS_BROWSER_ACCOUNT_ID"] || ports.processEnvironment["SNS_BROWSER_ACCOUNT_ID"] || null;
    if (browserId !== null && !/^[1-9]\d{0,63}$/.test(browserId)) throw new PersonaConfigError("invalid_binding");
    if (env["THREADS_USER_ID"] && !/^[1-9]\d{0,63}$/.test(env["THREADS_USER_ID"])) throw new PersonaConfigError("invalid_binding");
    const context = { command, source: "threads-web-graphql", persona: persona.id, appThreadsUserId: env["THREADS_USER_ID"] || null,
      holds: holds(env, ports.processEnvironment) } satisfies Context;
    if (context.holds.other) return { code: 1, value: { ...context, status: "paused", reason: context.holds.other } };
    if (context.holds.retryAt > ports.now()) return { code: 1, value: { ...context, status: "wait", retryAt: context.holds.retryAt } };
    let api: ThreadsBrowserApi | null = null;
    try {
      api = await ports.reader({
        cdpUrl: ports.processEnvironment["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
        loaderPath: resolveOmowrightLoader(ports.processEnvironment),
        expectedUsername: username, expectedBrowserId: browserId });
      const outcome = command === "status" ? await api.status() : await api.read();
      switch (outcome.status) {
        case "ok": return { code: 0, value: { ...context, status: "ok", ...outcome.value } };
        default: return { code: 1, value: { ...context, ...outcome } }; // busy or a typed, redacted failure
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { code: 1, value: { ...context, status: "unavailable", reason: "browser_error" } };
    } finally { await api?.close(); }
  } catch (error) {
    const reason = error instanceof PersonaConfigError || error instanceof BrowserApiConfigError ? error.reason : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

export async function runThreadsBrowserApiCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const result = await runThreadsBrowserApi(args);
  console.log(JSON.stringify(result.value));
  return result.code;
}
if (import.meta.main) process.exitCode = await runThreadsBrowserApiCli();
