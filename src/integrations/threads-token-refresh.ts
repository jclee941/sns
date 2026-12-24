import { PersonaConfigError } from "../config/personas";
import { providerHolds } from "../config/provider-holds";
import { createReciprocityStore, hasReciprocityJournal, ReciprocityStateError } from "../engagement/reciprocity-journal";
import { assertNativeAvailable, assertNativeBinding, NativeHistoryError, nativeProviderHolds } from "../engagement/native-history";
import { REVIEW_RUNTIME_PATHS } from "../config/runtime-paths";
import { ApprovedPublishError, resolveReviewRuntime } from "../review/publish-runtime";
import { assertEunjiGraphAccount, createThreadsAccountRuntime, ThreadsAccountError } from "./threads-account-runtime";
import type { ThreadsAccountFailure, ThreadsAccountOperation, ThreadsAccountPorts } from "./threads-account-runtime";
import { BodySizeLimitError, readBoundedBytes } from "./http-utils";
import { createThreadsHttp } from "./threads-http";
import type { ThreadsHttpResult } from "./threads-http";
import { accountBinding, CANDIDATE, CANDIDATE_EXPIRY, credentialRevision, protectedCredentials,
  renewalEligibility, renewalPolicy, renewalState, renewalStore, TokenRefreshError } from "./threads-token-refresh-state";
import type { RenewalState } from "./threads-token-refresh-state";
import { isRecord as record } from "../config/record";

export type TokenRefreshResult =
  | { readonly status: "not_due" | "too_young" | "age_unknown" | "due" | "committed";
      readonly refreshed: boolean; readonly expiresAt: string; readonly verified: boolean; readonly at: number }
  | ThreadsAccountFailure
  | { readonly status: "blocked"; readonly reason: TokenRefreshError["reason"]; readonly phase?: RenewalState["phase"] };
export interface TokenRefreshOptions { readonly command: "status" | "run"; readonly force?: boolean; readonly signal?: AbortSignal }
const REFRESH_BUDGET_MS = 60_000;
const defaults = (): ThreadsAccountPorts => ({
  environment: protectedCredentials, processEnv: process.env, paths: REVIEW_RUNTIME_PATHS, now: Date.now,
});
const code = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;

/** One semantic mutation, including body consumption, with no retry or redirect. */
async function dispatch(request: Request, fetcher: (request: Request) => Promise<Response>) {
  const response = await fetcher(request);
  if (response.redirected || response.status >= 300 && response.status < 400) {
    await response.body?.cancel(); throw new TokenRefreshError("unknown", "prepared");
  }
  let raw: Uint8Array;
  try {
    raw = await readBoundedBytes(response, 65_536, {
      signal: request.signal,
      onAbort: () => new TokenRefreshError("unknown", "prepared"),
    });
  } catch (error) {
    if (error instanceof BodySizeLimitError) throw new TokenRefreshError("unknown", "prepared");
    throw error;
  }
  const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  return { response, body };
}

async function renew(operation: ThreadsAccountOperation, options: TokenRefreshOptions, ports: ThreadsAccountPorts,
  signal: AbortSignal): Promise<TokenRefreshResult> {
  const { runtime } = operation, env = await protectedCredentials(runtime.paths.envPath), now = ports.now;
  if (credentialRevision(env) !== credentialRevision(runtime.env)) throw new TokenRefreshError("credential_changed");
  const store = renewalStore(runtime, now);
  let state = renewalState(env);
  const eligible = renewalEligibility(env, now(), options.force);
  const outcome = (status: "not_due" | "too_young" | "age_unknown" | "committed", verified = false,
    expiresAt = env["THREADS_TOKEN_EXPIRES_AT"] ?? ""): TokenRefreshResult =>
    ({ status, refreshed: status === "committed", expiresAt, verified, at: now() });
  if (eligible === "not_due" || eligible === "too_young") return outcome(eligible);
  if (eligible === "age_unknown") {
    const observed: RenewalState = { version: 1, binding: accountBinding(env), revision: credentialRevision(env),
      observedAt: now(), phase: "observed" };
    await store.write(observed, { previous: state });
    return outcome("too_young");
  }
  if (state?.phase !== "received") {
    await operation.http.identity();
    await operation.http.permissions();
    await operation.check();
    const prepared: RenewalState = { version: 1, binding: accountBinding(env), revision: credentialRevision(env),
      observedAt: state?.observedAt ?? now(), phase: "prepared", attempt: crypto.randomUUID(), startedAt: now() };
    await store.write(prepared, { previous: state });
    state = prepared;
    const url = new URL("https://graph.threads.com/refresh_access_token");
    url.search = new URLSearchParams({ grant_type: "th_refresh_token", access_token: env["THREADS_ACCESS_TOKEN"] }).toString();
    let candidate: { readonly token: string; readonly expiresAt: string };
    try {
      await operation.check();
      const request = new Request(url, { method: "GET", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
      const { response, body } = await dispatch(request, ports.fetch ?? fetch);
      if (response.status >= 500 || response.status === 408 || record(body) && record(body.error) && body.error.is_transient === true)
        throw new TokenRefreshError("unknown", "prepared");
      if (!response.ok || record(body) && body.error !== undefined) {
        if (response.status < 400 || response.status >= 500 || !record(body) || !record(body.error) || !code(body.error.code))
          throw new TokenRefreshError("unknown", "prepared");
        const rejected: RenewalState = { ...prepared, phase: "rejected" };
        await store.write(rejected, { previous: prepared });
        const retry = Number(response.headers.get("retry-after"));
        await operation.result({ status: "api_error", httpStatus: response.status, apiCode: body.error.code,
          apiSubcode: code(body.error.error_subcode) ? body.error.error_subcode : null,
          ...(Number.isSafeInteger(retry) && retry > 0 ? { retryAt: now() + retry * 1000 } : {}) });
        throw new TokenRefreshError("rejected", "rejected");
      }
      if (!record(body) || typeof body.access_token !== "string" || !/^[\x21-\x7e]{1,8192}$/.test(body.access_token) ||
        typeof body.expires_in !== "number" || !Number.isSafeInteger(body.expires_in) || body.expires_in <= 0 ||
        body.expires_in > 366 * 86_400) throw new TokenRefreshError("unknown", "prepared");
      candidate = { token: body.access_token, expiresAt: new Date((prepared.startedAt ?? now()) + body.expires_in * 1000).toISOString() };
    } catch (error) {
      const durable = renewalState(await protectedCredentials(runtime.paths.envPath));
      if (durable?.phase === "prepared" && durable.attempt === prepared.attempt)
        await store.write({ ...prepared, phase: "unknown" }, { previous: prepared });
      if (error instanceof ThreadsAccountError || error instanceof TokenRefreshError && error.reason !== "unknown") throw error;
      throw new TokenRefreshError("unknown", "unknown");
    }
    const received: RenewalState = { ...prepared, phase: "received", receivedAt: now() };
    await store.write(received, { previous: prepared, candidate });
    state = received;
  }
  const current = await protectedCredentials(runtime.paths.envPath);
  const token = current[CANDIDATE], expiresAt = current[CANDIDATE_EXPIRY];
  if (!/^[\x21-\x7e]{1,8192}$/.test(token ?? "") || !expiresAt || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= now())
    throw new TokenRefreshError("invalid_response", "received");
  let validationError: ThreadsAccountError | TokenRefreshError | null = null;
  const client = createThreadsHttp({ token, expectedAppId: runtime.review.account.id,
    expectedUsername: runtime.review.account.username, timeoutMs: 5000, now, fetch: async request => {
      try {
        await operation.check();
        const url = new URL(request.url);
        if (request.method !== "GET" || url.origin !== "https://graph.threads.com" ||
          !["/v1.0/me", "/v1.0/debug_token"].includes(url.pathname)) throw new TokenRefreshError("configuration");
        const response = await (ports.fetch ?? fetch)(new Request(request, {
          redirect: "error", signal: AbortSignal.any([signal, request.signal]),
        }));
        if (response.redirected || response.status >= 300 && response.status < 400) {
          await response.body?.cancel(); throw new TokenRefreshError("invalid_response", "received");
        }
        return response;
      } catch (error) {
        if (error instanceof ThreadsAccountError || error instanceof TokenRefreshError) validationError = error;
        throw error;
      }
    } });
  const validated = async <T>(response: ThreadsHttpResult<T>): Promise<T> => {
    if (validationError !== null) throw validationError;
    return operation.result(response);
  };
  await validated(await client.identity());
  const scopes = await validated(await client.permissions());
  if (!scopes.includes("threads_basic")) throw new ThreadsAccountError({ status: "blocked", reason: "capability_unavailable" });
  await operation.check();
  const committed: RenewalState = { ...state, phase: "committed", committedAt: now(),
    promotedRevision: credentialRevision({ ...current, THREADS_ACCESS_TOKEN: token, THREADS_TOKEN_EXPIRES_AT: expiresAt }) };
  await operation.commitRefresh({ token, expiresAt }, () =>
    store.write(committed, { previous: state, candidate: { token, expiresAt }, promote: true }));
  return outcome("committed", true, expiresAt);
}

export async function runThreadsTokenRefresh(options: TokenRefreshOptions = { command: "run" },
  ports: ThreadsAccountPorts = defaults()): Promise<TokenRefreshResult> {
  try {
    if (options.command === "status") {
      const runtime = await resolveReviewRuntime({ ...ports, environment: protectedCredentials, publishTransport: "graph" });
      const env = runtime.env, account = runtime.review.account;
      assertEunjiGraphAccount(runtime);
      renewalPolicy(env, ports.now());
      renewalPolicy(Object.fromEntries(Object.entries(ports.processEnv).filter((row): row is [string, string] =>
        typeof row[1] === "string")), ports.now());
      if (!await hasReciprocityJournal(runtime.paths.dataDir, account.id, { accountNamespace: "app" }))
        throw new ThreadsAccountError({ status: "blocked", reason: "missing_data" });
      const journal = await createReciprocityStore(runtime.paths.dataDir, account.id, { accountNamespace: "app" }).read();
      assertNativeBinding(journal, { accountId: account.id, persona: runtime.persona,
        accountNamespace: "app", webId: account.browserUserId });
      if (journal.nativeExchange?.holds.restriction) throw new TokenRefreshError("paused");
      assertNativeAvailable(journal, ports.now(), "graph");
      if (nativeProviderHolds(journal, providerHolds(env)).graph > ports.now() || journal.updatedAt > ports.now())
        throw new TokenRefreshError("provider_wait");
      const status = renewalEligibility(env, ports.now(), options.force);
      return { status, refreshed: false, expiresAt: env["THREADS_TOKEN_EXPIRES_AT"] ?? "", verified: false, at: ports.now() };
    }
    const account = createThreadsAccountRuntime({ ...ports, environment: protectedCredentials });
    const signal = AbortSignal.any([options.signal ?? new AbortController().signal, AbortSignal.timeout(REFRESH_BUDGET_MS)]);
    try {
      return await account.withOperation({ signal, deadlineAt: ports.now() + REFRESH_BUDGET_MS }, async operation => {
        let result: TokenRefreshResult;
        try { result = await renew(operation, options, ports, signal); }
        catch (error) {
          if (!(error instanceof TokenRefreshError)) throw error;
          result = { status: "blocked", reason: error.reason,
            ...(error.phase === undefined ? {} : { phase: error.phase }) };
        }
        return result;
      }, "refresh");
    } finally { await account.close(); }
  } catch (error) {
    if (error instanceof ThreadsAccountError) return error.failure;
    if (error instanceof TokenRefreshError) return { status: "blocked", reason: error.reason,
      ...(error.phase === undefined ? {} : { phase: error.phase }) };
    if (error instanceof ApprovedPublishError) return { status: "blocked", reason: "configuration" };
    if (error instanceof PersonaConfigError || error instanceof ReciprocityStateError && error.reason === "account_mismatch")
      return { status: "blocked", reason: "account_mismatch" };
    if (error instanceof NativeHistoryError) return { status: "blocked", reason:
      error.reason === "native_history_binding" ? "account_mismatch" : error.reason === "native_history_hold" ? "provider_wait" : "storage" };
    return { status: "blocked", reason: "storage" };
  }
}

export function tokenRefreshExitCode(result: TokenRefreshResult): 0 | 1 | 75 {
  return result.status !== "blocked" ? 0 : result.reason === "busy" ? 75 : 1;
}

if (import.meta.main) {
  const [command, flag, ...extra] = process.argv.slice(2);
  if ((command !== "run" && command !== "status") || flag !== undefined && flag !== "--force" || extra.length > 0) {
    console.error(JSON.stringify({ status: "blocked", reason: "configuration" })); process.exitCode = 1;
  } else {
    const result = await runThreadsTokenRefresh({ command, force: flag === "--force" });
    console.log(JSON.stringify(result));
    process.exitCode = tokenRefreshExitCode(result);
  }
}
