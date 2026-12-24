import { createHash } from "node:crypto";
import { readEnv, upsertEnv } from "../config/env";
import { PERSONAS, PersonaConfigError } from "../config/personas";
import { acquireFileLock, findInheritedLockFd, validateLockFd } from "../config/file-lock";
import type { FileLock } from "../config/file-lock";
import { graphHoldUpdates, providerHolds } from "../config/provider-holds";
import { createReciprocityStore, hasReciprocityJournal, ReciprocityStateError } from "../engagement/reciprocity-journal";
import { assertNativeAvailable, assertNativeBinding, assertNativeLease, NativeHistoryError, nativeProviderHolds } from "../engagement/native-history";
import { REVIEW_RUNTIME_PATHS } from "../config/runtime-paths";
import { ApprovedPublishError, resolveReviewRuntime } from "../review/publish-runtime";
import type { PublishPorts, ResolvedRuntime } from "../review/publish-runtime";
import { createThreadsHttp, graphStop } from "./threads-http";
import type { ThreadsHttpResult } from "./threads-http";

export interface ThreadsAccountContext { readonly signal: AbortSignal; readonly deadlineAt: number }
export type ThreadsAccountFailure = {
  readonly status: "blocked";
  readonly reason: "busy" | "configuration" | "account_mismatch" | "paused" | "provider_wait" |
    "capability_unavailable" | "credential_expired" | "credential_changed" | "missing_data" |
    "invalid_response" | "network" | "timeout" | "cancelled" | "storage";
  readonly retryAt?: number;
  readonly httpStatus?: number;
  readonly apiCode?: number;
  readonly apiSubcode?: number;
};
export class ThreadsAccountError extends Error {
  constructor(readonly failure: ThreadsAccountFailure) { super(`Threads account blocked: ${failure.reason}`); }
}
export type ThreadsAccountPorts = Pick<PublishPorts, "environment" | "processEnv" | "paths" | "now" | "fetch"> & {
  /** Signal that aborts once the operation's remaining budget has elapsed; tests supply a controlled one. */
  readonly deadline?: (milliseconds: number) => AbortSignal;
};
export type ThreadsAccountReads = Pick<ReturnType<typeof createThreadsHttp>, "identity" | "permissions" | "ownPosts" | "post" | "replies">;
export interface ThreadsAccountOperation {
  readonly runtime: ResolvedRuntime;
  readonly revision: string;
  readonly http: ThreadsAccountReads;
  readonly check: () => Promise<void>;
  readonly result: <T>(result: ThreadsHttpResult<T>) => Promise<T>;
  /** Refresh owner only, after candidate identity/scopes proof; commit retains its exact atomic CAS. */
  readonly commitRefresh: (candidate: { readonly token: string; readonly expiresAt: string }, commit: () => Promise<void>) => Promise<void>;
}
export interface ThreadsAccountRuntime {
  readonly now: () => number;
  readonly withOperation: <T>(context: ThreadsAccountContext, work: (operation: ThreadsAccountOperation) => Promise<T>,
    intent?: "read" | "refresh") => Promise<T>;
  readonly close: () => Promise<void>;
}
const blocked = (reason: ThreadsAccountFailure["reason"], retryAt?: number): ThreadsAccountError =>
  new ThreadsAccountError({ status: "blocked", reason, ...(retryAt === undefined ? {} : { retryAt }) });
const revisionOf = (runtime: ResolvedRuntime): string => createHash("sha256").update(JSON.stringify([
  runtime.persona, runtime.paths, runtime.review, ...["THREADS_APP_ID", "THREADS_ACCESS_TOKEN", "THREADS_TOKEN_EXPIRES_AT",
    "THREADS_USER_ID", "THREADS_USERNAME", "SNS_BROWSER_ACCOUNT_ID", "SNS_ACCOUNT_NAMESPACE"].map(key => runtime.env[key]),
])).digest("hex");

/** Validate that a resolved runtime belongs to Eunji's distinct app-scoped Threads identity. */
export function assertEunjiGraphAccount(runtime: ResolvedRuntime): void {
  const { account } = runtime.review, env = runtime.env;
  if (runtime.persona !== "eunji" || account.namespace !== "app" || account.username !== PERSONAS.eunji.username ||
    env["THREADS_USER_ID"] !== account.id || !/^[1-9]\d{0,63}$/.test(env["THREADS_APP_ID"] ?? "") ||
    !account.browserUserId || account.browserUserId === account.id || env["THREADS_APP_ID"] === account.id ||
    env["THREADS_APP_ID"] === account.browserUserId) throw blocked("account_mismatch");
}

/** Trusted composition only: protocol arguments never provide these ports or select an account. */
export function createThreadsAccountRuntime(ports: ThreadsAccountPorts = {
  environment: readEnv, processEnv: process.env, paths: REVIEW_RUNTIME_PATHS, now: Date.now,
}): ThreadsAccountRuntime {
  let closed = false, unhealthy = false;
  let active: { readonly abort: AbortController; readonly done: Promise<void> } | null = null;
  const resolve = () => resolveReviewRuntime({ ...ports, publishTransport: "graph" });
  const withOperation: ThreadsAccountRuntime["withOperation"] = async (context, work, intent = "read") => {
    if (unhealthy) throw blocked("storage");
    if (closed) throw blocked("cancelled");
    if (active !== null) throw blocked("busy");
    const abort = new AbortController(), deadlineAt = Math.min(context.deadlineAt, ports.now() + (intent === "refresh" ? 60_000 : 20_000));
    if (!Number.isSafeInteger(deadlineAt)) throw blocked("configuration");
    const deadline = (ports.deadline ?? AbortSignal.timeout)(Math.max(0, deadlineAt - ports.now()));
    const signal = AbortSignal.any([context.signal, abort.signal, deadline]);
    let settled: () => void = () => undefined;
    const done = new Promise<void>(resolveDone => { settled = resolveDone; });
    active = { abort, done };
    let lease: FileLock | null = null, accountOwned = false, operationError: ThreadsAccountError | null = null;
    let store: ReturnType<typeof createReciprocityStore> | null = null;
    const checkSignal = () => {
      if (context.signal.aborted || abort.signal.aborted) throw blocked("cancelled");
      if (deadline.aborted || ports.now() >= deadlineAt) throw blocked("timeout");
    };
    try {
      checkSignal();
      const runtime = await resolve(), { account } = runtime.review, env = runtime.env;
      assertEunjiGraphAccount(runtime);
      const token = env["THREADS_ACCESS_TOKEN"];
      if (!token?.trim()) throw blocked("configuration");
      const revision = revisionOf(runtime);
      let expectedRevision = revision, promoted = false;
      const inheritedFd = await findInheritedLockFd(runtime.paths.lockPath);
      if (inheritedFd === null) {
        lease = await acquireFileLock(runtime.paths.lockPath, { wait: false, signal });
        if (lease === null) throw blocked("busy");
      }
      const leaseFd = inheritedFd ?? lease?.fd;
      if (leaseFd === undefined) throw blocked("storage");
      store = createReciprocityStore(runtime.paths.dataDir, account.id, { accountNamespace: "app" });
      accountOwned = await store.lock();
      if (!accountOwned) throw blocked("busy");
      const check = async (completion = false) => {
        if (unhealthy) throw blocked("storage");
        checkSignal();
        if (promoted && !completion) throw blocked("credential_changed");
        const current = await resolve();
        const sources = [current.env, ports.processEnv];
        if (sources.some(source => source["SNS_WRITES_PAUSED"] === "true" ||
          !!source["SNS_WRITES_PAUSED_REASON"] && (intent !== "read" ||
            source["SNS_WRITES_PAUSED_REASON"] !== "meta_api_access_blocked_200"))) throw blocked("paused");
        if (revisionOf(current) !== expectedRevision) throw blocked("credential_changed");
        const expiry = Date.parse(current.env["THREADS_TOKEN_EXPIRES_AT"] ?? "");
        if (!Number.isFinite(expiry)) throw blocked("configuration");
        if (expiry <= ports.now()) throw blocked("credential_expired");
        await validateLockFd(leaseFd, runtime.paths.lockPath, false);
        if (!await hasReciprocityJournal(runtime.paths.dataDir, account.id, { accountNamespace: "app" })) throw blocked("missing_data");
        if (store === null) throw blocked("storage");
        const journal = await store.read();
        assertNativeBinding(journal, { accountId: account.id, persona: runtime.persona,
          accountNamespace: "app", webId: account.browserUserId });
        if (journal.nativeExchange?.holds.restriction) throw blocked("paused");
        assertNativeAvailable(journal, ports.now(), "graph");
        await assertNativeLease(journal, runtime.paths.lockPath);
        const retryAt = Math.max(nativeProviderHolds(journal, providerHolds(current.env)).graph,
          providerHolds(ports.processEnv).graph, journal.updatedAt);
        if (retryAt > ports.now()) throw blocked("provider_wait", retryAt);
        checkSignal();
      };
      await check();
      const result = async <T>(response: ThreadsHttpResult<T>): Promise<T> => {
        if (operationError !== null) throw operationError;
        if (response.status === "ok") { checkSignal(); return response.value; }
        const stop = graphStop(response, ports.now());
        if (stop !== null) {
          try {
            await upsertEnv(current => stop.kind === "rate_limit" ? graphHoldUpdates(current, stop.retryAt) :
              current["SNS_WRITES_PAUSED_REASON"] && current["SNS_WRITES_PAUSED_REASON"] !== "meta_api_access_blocked_200" ? {} :
                { SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" }, runtime.paths.envPath);
          } catch (error) {
            unhealthy = true; operationError = blocked("storage");
            if (!(error instanceof Error)) throw error;
            throw operationError;
          }
        }
        checkSignal();
        if (stop?.kind === "rate_limit") throw blocked("provider_wait", stop.retryAt);
        if (stop?.kind === "restricted") throw blocked("paused");
        switch (response.status) {
          case "account_mismatch": case "missing_data": case "invalid_response": case "network": throw blocked(response.status);
          case "invalid_input": throw blocked("configuration");
          case "uncertain": throw blocked("invalid_response");
          case "api_error": throw new ThreadsAccountError({ status: "blocked", reason: "capability_unavailable",
            httpStatus: response.httpStatus, ...(response.apiCode === null ? {} : { apiCode: response.apiCode }),
            ...(response.apiSubcode === null ? {} : { apiSubcode: response.apiSubcode }) });
          default: { const impossible: never = response; throw impossible; }
        }
      };
      const client = createThreadsHttp({ token, expectedAppId: account.id, expectedUsername: account.username,
        timeoutMs: 5000, now: ports.now, fetch: async request => {
          try {
            await check();
            const url = new URL(request.url);
            if (request.method !== "GET" || url.origin !== "https://graph.threads.com" || url.hash || url.username || url.password ||
              !["/v1.0/me", "/v1.0/debug_token", `/v1.0/${account.id}/threads`].includes(url.pathname) &&
              !/^\/v1\.0\/\d{1,64}(\/replies)?$/.test(url.pathname)) throw blocked("configuration");
            const response = await (ports.fetch ?? fetch)(new Request(request, {
              signal: AbortSignal.any([request.signal, signal]), redirect: "error",
            }));
            if (response.redirected || response.status >= 300 && response.status < 400) {
              await response.body?.cancel(); throw blocked("invalid_response");
            }
            return response;
          } catch (error) {
            if (error instanceof ThreadsAccountError) operationError = error;
            throw error;
          }
        } });
      let identityVerified = false;
      let scopes: readonly string[] = [];
      const permitted = (replies = false) => {
        if (!identityVerified || !scopes.includes("threads_basic") || replies && !scopes.includes("threads_read_replies"))
          throw blocked("capability_unavailable");
      };
      const http: ThreadsAccountReads = {
        identity: async () => { const response = await client.identity(); await result(response); identityVerified = true; return response; },
        permissions: async () => {
          const response = await client.permissions(); scopes = await result(response);
          if (!scopes.includes("threads_basic")) throw blocked("capability_unavailable");
          return response;
        },
        ownPosts: async (...args) => { permitted(); const response = await client.ownPosts(...args); await result(response); return response; },
        post: async (...args) => { permitted(); const response = await client.post(...args); await result(response); return response; },
        replies: async (...args) => { permitted(true); const response = await client.replies(...args); await result(response); return response; },
      };
      const commitRefresh: ThreadsAccountOperation["commitRefresh"] = async (candidate, commit) => {
        if (intent !== "refresh" || promoted || !/^[\x21-\x7e]{1,8192}$/.test(candidate.token) ||
          !Number.isFinite(Date.parse(candidate.expiresAt)) || Date.parse(candidate.expiresAt) <= ports.now()) throw blocked("configuration");
        await check();
        const expected = revisionOf({ ...runtime, env: { ...env, THREADS_ACCESS_TOKEN: candidate.token,
          THREADS_TOKEN_EXPIRES_AT: candidate.expiresAt } });
        try { await commit(); }
        catch (error) {
          const actual = revisionOf(await resolve());
          if (actual !== expectedRevision && actual !== expected) throw blocked("credential_changed");
          if (actual === expected) { expectedRevision = expected; promoted = true; }
          throw error;
        }
        if (revisionOf(await resolve()) !== expected) throw blocked("credential_changed");
        expectedRevision = expected; promoted = true;
        await check(true);
      };
      const value = await work({ runtime, revision, http, check: () => check(), result, commitRefresh });
      if (operationError !== null) throw operationError;
      await check(true);
      return value;
    } catch (error) {
      if (error instanceof ThreadsAccountError) throw error;
      checkSignal();
      if (error instanceof ApprovedPublishError) throw blocked("configuration");
      if (error instanceof PersonaConfigError) throw blocked("account_mismatch");
      if (error instanceof NativeHistoryError) {
        if (error.reason === "native_history_binding") throw blocked("account_mismatch");
        if (error.reason === "native_history_hold") throw blocked("provider_wait", error.retryAt);
        // Missing lease proof or unsafe history is a hard stop, not an observed lock conflict.
        throw blocked("storage");
      }
      if (error instanceof ReciprocityStateError && error.reason === "account_mismatch") throw blocked("account_mismatch");
      if (!(error instanceof Error)) throw error;
      throw blocked("storage");
    } finally {
      try {
        try { if (accountOwned && !unhealthy && store !== null) await store.unlock(); }
        finally { await lease?.close(); }
      } catch (error) { if (!(error instanceof Error)) throw error; throw blocked("storage"); }
      finally { active = null; settled(); }
    }
  };
  return { now: ports.now, withOperation, close: async () => { closed = true; const current = active; current?.abort.abort(); await current?.done; } };
}
