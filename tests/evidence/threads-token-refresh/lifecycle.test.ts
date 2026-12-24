import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { acquireFileLock } from "../../../src/config/file-lock";
import * as accountRuntime from "../../../src/integrations/threads-account-runtime";
import type { ThreadsAccountRuntime } from "../../../src/integrations/threads-account-runtime";
import { runThreadsTokenRefresh, tokenRefreshExitCode } from "../../../src/integrations/threads-token-refresh";
import { CANDIDATE, CANDIDATE_EXPIRY, DAY, renewalState, STATE } from "../../../src/integrations/threads-token-refresh-state";
import { ACCOUNT, accountWorld, childPublishLock, failure, fakeGraph, json, SECRET, T0 } from "../threads-mcp/fixture";
import type { AccountWorld, GraphScript } from "../threads-mcp/fixture";

const NEXT = "SYNTHETIC_RENEWED_TOKEN_DO_NOT_EXPOSE";
const refreshCalls = (world: AccountWorld) => world.graph.calls.filter(call => call.path === "/refresh_access_token");
const run = (world: AccountWorld, force = false) => runThreadsTokenRefresh({ command: "run", force }, world.ports);
const status = (world: AccountWorld, force = false) => runThreadsTokenRefresh({ command: "status", force }, world.ports);
type RenewalScript = Omit<GraphScript, "respond"> & {
  readonly respond?: (request: Request, index: number) => Response | undefined | Promise<Response | undefined>;
};
async function dueWorld(script: RenewalScript = {}) {
  const fallback = fakeGraph({ scopes: script.scopes, identity: script.identity });
  const world = await accountWorld({ graph: { ...script, respond: async (request, index) => {
    const supplied = await script.respond?.(request, index);
    if (supplied !== undefined) return supplied;
    if (new URL(request.url).pathname === "/refresh_access_token") return json({ access_token: NEXT, expires_in: 60 * 86_400 });
    return fallback.fetch(request);
  } } });
  await world.update({ THREADS_TOKEN_EXPIRES_AT: new Date(T0 + 10 * DAY).toISOString(), UNRELATED: "retain" });
  expect(await run(world)).toMatchObject({ status: "too_young", refreshed: false });
  world.clock.now += DAY;
  return world;
}

/** Observe the real account boundary; all admission, completion and CAS work stays in production. */
function traceAccountCompletion(aroundCommit: (commit: () => Promise<void>) => Promise<void>,
  entered?: (deadlineAt: number) => void) {
  const original = accountRuntime.createThreadsAccountRuntime, facts = { entered: 0, completed: 0, checkpoints: 0 };
  const factory = spyOn(accountRuntime, "createThreadsAccountRuntime").mockImplementation(ports => {
    const actual = original(ports);
    const withOperation: ThreadsAccountRuntime["withOperation"] = async (context, work, intent) => {
      facts.entered++;
      entered?.(context.deadlineAt);
      const value = await actual.withOperation(context, operation => work({ ...operation,
        commitRefresh: (candidate, commit) => {
          facts.checkpoints++;
          return operation.commitRefresh(candidate, () => aroundCommit(commit));
        },
      }), intent);
      facts.completed++;
      return value;
    };
    return { ...actual, withOperation };
  });
  return { facts, restore: () => factory.mockRestore() };
}

test("successful runner promotion returns normally through the real withOperation checkpoint", async () => {
  const world = await dueWorld(), journal = await world.snapshot();
  const trace = traceAccountCompletion(async commit => {
    expect(await world.store.lock()).toBe(false);
    const competing = await acquireFileLock(world.paths.eunji.lockPath, { wait: false });
    await competing?.close();
    expect(competing).toBeNull();
    await commit();
    expect(await world.store.lock()).toBe(false);
  });
  let result;
  try { result = await run(world); }
  finally { trace.restore(); }
  expect(trace.facts).toEqual({ entered: 1, completed: 1, checkpoints: 1 });
  expect(result).toMatchObject({ status: "committed", refreshed: true, verified: true });
  expect(renewalState(await readEnv(world.envPath))?.phase).toBe("committed");
  expect(refreshCalls(world)).toHaveLength(1);
  expect(world.graph.calls.map(call => call.path)).toEqual([
    "/v1.0/me", "/v1.0/debug_token", "/refresh_access_token", "/v1.0/me", "/v1.0/debug_token",
  ]);
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
  expect(await world.snapshot()).toBe(journal);
});

test("external OAuth replacement after the promotion write cannot turn checkpoint refusal into success", async () => {
  const world = await dueWorld();
  const trace = traceAccountCompletion(async commit => {
    await commit();
    expect(renewalState(await readEnv(world.envPath))?.phase).toBe("committed");
    expect(await world.store.lock()).toBe(false);
    await world.update({ THREADS_ACCESS_TOKEN: "SYNTHETIC_EXTERNAL_OAUTH_AFTER_PROMOTION" });
  });
  let result;
  try { result = await run(world); }
  finally { trace.restore(); }
  expect(trace.facts).toEqual({ entered: 1, completed: 0, checkpoints: 1 });
  expect(result).toMatchObject({ status: "blocked", reason: "credential_changed" });
  expect((await readEnv(world.envPath)).THREADS_ACCESS_TOKEN).toBe("SYNTHETIC_EXTERNAL_OAUTH_AFTER_PROMOTION");
  expect(refreshCalls(world)).toHaveLength(1);
  expect(await run(world, true)).toMatchObject({ status: "blocked", reason: "credential_changed" });
  expect(refreshCalls(world)).toHaveLength(1);
});

test("all bounded refresh phases complete beyond twenty seconds under continuous ownership", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let world: AccountWorld | undefined;
  world = await dueWorld({ respond: async request => {
    if (world === undefined) throw new Error("fixture unavailable");
    const refreshing = new URL(request.url).pathname === "/refresh_access_token";
    world.clock.now += refreshing ? 14_900 : 4900;
    expect(request.signal.aborted).toBe(false);
    if (refreshing) { entered.resolve(); await release.promise; }
    return undefined;
  } });
  const started = world.clock.now, pending = run(world);
  await entered.promise;
  try {
    expect(world.clock.now - started).toBe(24_700);
    expect(renewalState(await readEnv(world.envPath))?.phase).toBe("prepared");
    expect(await world.store.lock()).toBe(false);
    const competing = await acquireFileLock(world.paths.eunji.lockPath, { wait: false });
    await competing?.close();
    expect(competing).toBeNull();
  } finally { release.resolve(); }
  const result = await pending;
  expect(result).toMatchObject({ status: "committed", refreshed: true, verified: true });
  expect(world.clock.now - started).toBe(34_500);
  expect(renewalState(await readEnv(world.envPath))?.phase).toBe("committed");
  expect(refreshCalls(world)).toHaveLength(1);
  expect(world.graph.calls.map(call => call.path)).toEqual([
    "/v1.0/me", "/v1.0/debug_token", "/refresh_access_token", "/v1.0/me", "/v1.0/debug_token",
  ]);
});

test("a generous caller deadline never expands the official read operation beyond twenty seconds", async () => {
  const world = await accountWorld();
  const result = await failure(world.account.withOperation({ ...world.context(), deadlineAt: world.clock.now + 120_000 },
    async operation => { world.clock.now += 20_000; await operation.check(); }));
  expect(result.reason).toBe("timeout");
  expect(world.graph.calls).toHaveLength(0);
});

test("the exact refresh deadline preserves received escrow and resumes only candidate reads", async () => {
  const world = await dueWorld(), originalOpen = fs.open;
  const received = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let deadlineAt = 0, advanced = false;
  const trace = traceAccountCompletion(commit => commit(), deadline => { deadlineAt = deadline; });
  const syscall = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
    const handle = await originalOpen(...args);
    if (String(args[0]) === world.root) {
      const sync = handle.sync.bind(handle);
      Object.defineProperty(handle, "sync", { value: async () => {
        await sync();
        if (!advanced && renewalState(await readEnv(world.envPath))?.phase === "received") {
          advanced = true; world.clock.now = deadlineAt; received.resolve(); await release.promise;
        }
      } });
    }
    return handle;
  });
  let result;
  const pending = run(world);
  try {
    await received.promise;
    expect(advanced).toBe(true);
    expect(world.clock.now).toBe(deadlineAt);
    expect(await world.store.lock()).toBe(false);
    const escrow = await readEnv(world.envPath);
    expect(escrow.THREADS_ACCESS_TOKEN).toBe(SECRET);
    expect(escrow[CANDIDATE]).toBe(NEXT);
    expect(renewalState(escrow)?.phase).toBe("received");
    release.resolve();
    result = await pending;
  } finally {
    release.resolve(); await pending; syscall.mockRestore(); trace.restore();
  }
  expect(result).toMatchObject({ status: "blocked", reason: "timeout" });
  expect(trace.facts).toEqual({ entered: 1, completed: 0, checkpoints: 0 });
  expect(refreshCalls(world)).toHaveLength(1);
  const previousCalls = world.graph.calls.length;
  expect(await run(world)).toMatchObject({ status: "committed" });
  expect(world.graph.calls.slice(previousCalls).map(call => call.path)).toEqual(["/v1.0/me", "/v1.0/debug_token"]);
  expect(refreshCalls(world)).toHaveLength(1);
});

test("owner cancellation after slow refresh receipt aborts candidate validation and preserves resumable escrow", async () => {
  const entered = Promise.withResolvers<AbortSignal>(), cancelled = Promise.withResolvers<void>();
  const controller = new AbortController();
  let world: AccountWorld | undefined, blockCandidate = true;
  world = await dueWorld({ respond: async request => {
    if (world === undefined) throw new Error("fixture unavailable");
    const refreshing = new URL(request.url).pathname === "/refresh_access_token";
    if (request.headers.get("authorization") === `Bearer ${NEXT}` && blockCandidate) {
      entered.resolve(request.signal);
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => { cancelled.resolve(); reject(new Error("fixture owner cancellation")); };
        if (request.signal.aborted) abort();
        else request.signal.addEventListener("abort", abort, { once: true });
      });
    }
    world.clock.now += refreshing ? 14_900 : 4900;
    return undefined;
  } });
  const started = world.clock.now;
  const pending = runThreadsTokenRefresh({ command: "run", signal: controller.signal }, world.ports);
  const requestSignal = await entered.promise;
  expect(world.clock.now - started).toBe(24_700);
  expect(renewalState(await readEnv(world.envPath))?.phase).toBe("received");
  controller.abort();
  await cancelled.promise;
  expect(requestSignal.aborted).toBe(true);
  expect(await pending).toMatchObject({ status: "blocked", reason: "cancelled" });
  const escrow = await readEnv(world.envPath);
  expect(escrow.THREADS_ACCESS_TOKEN).toBe(SECRET);
  expect(escrow[CANDIDATE]).toBe(NEXT);
  expect(renewalState(escrow)?.phase).toBe("received");
  blockCandidate = false;
  const previousCalls = world.graph.calls.length;
  expect(await run(world)).toMatchObject({ status: "committed" });
  expect(world.graph.calls.slice(previousCalls).map(call => call.path)).toEqual(["/v1.0/me", "/v1.0/debug_token"]);
  expect(refreshCalls(world)).toHaveLength(1);
});

test.each([
  { expiry: 60 * DAY, force: false, expected: "not_due" },
  { expiry: 60 * DAY, force: true, expected: "age_unknown" },
  { expiry: DAY, force: false, expected: "age_unknown" },
  { expiry: 0, force: true, expected: "credential_expired" },
] as const)("status is read only with expiry $expiry and force $force", async ({ expiry, force, expected }) => {
  const world = await accountWorld();
  await world.update({ THREADS_TOKEN_EXPIRES_AT: new Date(T0 + expiry).toISOString() });
  const before = await readFile(world.envPath, "utf8"), names = await readdir(world.root), journal = await world.snapshot();
  const result = await status(world, force);
  expect(result.status === "blocked" ? result.reason : result.status).toBe(expected);
  expect(await readFile(world.envPath, "utf8")).toBe(before);
  expect(await readdir(world.root)).toEqual(names);
  expect(await world.snapshot()).toBe(journal);
  expect(world.graph.calls).toHaveLength(0);
});

test("maintenance observes unknown age once and force cannot bypass the minimum day", async () => {
  const world = await accountWorld();
  await world.update({ THREADS_TOKEN_EXPIRES_AT: new Date(T0 + 60 * DAY).toISOString() });
  expect(await run(world)).toMatchObject({ status: "not_due" });
  expect(renewalState(await readEnv(world.envPath))).toBeNull();
  expect(await run(world, true)).toMatchObject({ status: "too_young" });
  const observed = await readFile(world.envPath, "utf8");
  world.clock.now += DAY - 1;
  expect(await run(world, true)).toMatchObject({ status: "too_young" });
  expect(await readFile(world.envPath, "utf8")).toBe(observed);
  expect(world.graph.calls).toHaveLength(0);
});

test("status reports an eligible observed revision as due without writing or contacting Graph", async () => {
  const world = await dueWorld(), before = await readFile(world.envPath, "utf8");
  expect(await status(world)).toMatchObject({ status: "due", refreshed: false, verified: false });
  expect(await readFile(world.envPath, "utf8")).toBe(before);
  expect(world.graph.calls).toHaveLength(0);
});

test.each(["expired", "pause", "graph_hold", "shared_hold", "scope", "identity"] as const)(
  "force preserves the %s admission boundary and never dispatches renewal",
  async mode => {
    const world = await dueWorld({ scopes: mode === "scope" ? [] : undefined,
      identity: mode === "identity" ? { id: "9999", username: ACCOUNT.username } : undefined });
    switch (mode) {
      case "expired": await world.update({ THREADS_TOKEN_EXPIRES_AT: new Date(world.clock.now).toISOString() }); break;
      case "pause": await world.update({ SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" }); break;
      case "graph_hold": await world.update({ SNS_GRAPH_RETRY_AT: String(world.clock.now + DAY) }); break;
      case "shared_hold": await world.update({ SNS_ENGAGEMENT_RETRY_AT: String(world.clock.now + DAY) }); break;
      case "scope": case "identity": break;
      default: { const impossible: never = mode; throw impossible; }
    }
    expect(await run(world, true)).toMatchObject({ status: "blocked", reason: mode === "expired" ? "credential_expired" :
      mode === "pause" ? "paused" : mode === "scope" ? "capability_unavailable" : mode === "identity" ? "account_mismatch" : "provider_wait" });
    expect(refreshCalls(world)).toHaveLength(0);
    expect((await readEnv(world.envPath)).THREADS_ACCESS_TOKEN).toBe(SECRET);
  },
);

test("renewal reserves, receives, verifies and promotes with holds and unrelated bytes intact", async () => {
  const phases: string[] = [];
  let world: AccountWorld | undefined;
  world = await dueWorld({ respond: async request => {
    if (world === undefined) throw new Error("fixture unavailable");
    const env = await readEnv(world.envPath), path = new URL(request.url).pathname;
    phases.push(renewalState(env)?.phase ?? "missing");
    if (path === "/refresh_access_token") {
      expect(env.THREADS_ACCESS_TOKEN).toBe(SECRET);
      expect(env[CANDIDATE]).toBeUndefined();
      await world.update({ SNS_WEB_RETRY_AT: String(T0 + 20 * DAY), SNS_ENGAGEMENT_RETRY_AT: String(T0 + 20 * DAY) });
    }
    if (request.headers.get("authorization") === `Bearer ${NEXT}`) {
      expect(env[CANDIDATE]).toBe(NEXT);
      expect(env.THREADS_ACCESS_TOKEN).toBe(SECRET);
    }
    return undefined;
  } });
  const journal = await world.snapshot(), result = await run(world);
  expect(result).toMatchObject({ status: "committed", refreshed: true, verified: true,
    expiresAt: new Date(T0 + 61 * DAY).toISOString() });
  expect(phases).toEqual(["observed", "observed", "prepared", "received", "received"]);
  const env = await readEnv(world.envPath);
  expect(env.THREADS_ACCESS_TOKEN).toBe(NEXT);
  expect(env[CANDIDATE]).toBe("");
  expect(env[CANDIDATE_EXPIRY]).toBe("");
  expect(env.UNRELATED).toBe("retain");
  expect(env.SNS_WEB_RETRY_AT).toBe(String(T0 + 20 * DAY));
  expect(env.SNS_ENGAGEMENT_RETRY_AT).toBe(String(T0 + 20 * DAY));
  expect(renewalState(env)?.phase).toBe("committed");
  expect(await world.snapshot()).toBe(journal);
  expect((await lstat(world.envPath)).mode & 0o777).toBe(0o600);
  expect(refreshCalls(world)).toHaveLength(1);
  expect(await run(world, true)).toMatchObject({ status: "too_young" });
  expect(refreshCalls(world)).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(JSON.stringify(result)).not.toContain(NEXT);
  expect(JSON.stringify(result)).not.toContain(renewalState(env)?.revision ?? "missing");
});

test("same token bytes can renew expiry and reset the verified minimum age", async () => {
  const world = await dueWorld({ respond: request => new URL(request.url).pathname === "/refresh_access_token"
    ? json({ access_token: SECRET, expires_in: 60 * 86_400 }) : undefined });
  expect(await run(world)).toMatchObject({ status: "committed", expiresAt: new Date(T0 + 61 * DAY).toISOString() });
  const env = await readEnv(world.envPath);
  expect(env.THREADS_ACCESS_TOKEN).toBe(SECRET);
  expect(renewalState(env)?.committedAt).toBe(T0 + DAY);
  expect(await run(world, true)).toMatchObject({ status: "too_young" });
  expect(refreshCalls(world)).toHaveLength(1);
});

test("two refreshers contend while the accepted request remains in flight", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const world = await dueWorld({ respond: async request => {
    if (new URL(request.url).pathname !== "/refresh_access_token") return undefined;
    entered.resolve(); await release.promise; return json({ access_token: NEXT, expires_in: 60 * 86_400 });
  } });
  const first = run(world);
  await entered.promise;
  expect(await run(world)).toMatchObject({ status: "blocked", reason: "busy" });
  release.resolve();
  expect(await first).toMatchObject({ status: "committed" });
  expect(refreshCalls(world)).toHaveLength(1);
});

test("another process's publish lock stops refresh before any read request", async () => {
  const world = await dueWorld(), lock = await childPublishLock(world.paths.eunji.lockPath);
  const result = await run(world);
  expect(result).toMatchObject({ status: "blocked", reason: "busy" });
  expect(tokenRefreshExitCode(result)).toBe(75);
  expect(tokenRefreshExitCode({ status: "blocked", reason: "storage" })).toBe(1);
  expect(tokenRefreshExitCode({ status: "blocked", reason: "provider_wait" })).toBe(1);
  expect(world.graph.calls).toHaveLength(0);
  await lock.release();
});

test("the scheduler flock descriptor is reused by a real child without reacquisition", async () => {
  const world = await dueWorld();
  const child = Bun.spawn(["/usr/bin/flock", "-w", "0", "-E", "75", world.paths.eunji.lockPath, process.execPath, "-e", `
    import { runThreadsTokenRefresh } from ${JSON.stringify(join(import.meta.dir, "../../../src/integrations/threads-token-refresh.ts"))};
    import { readEnv } from ${JSON.stringify(join(import.meta.dir, "../../../src/config/env.ts"))};
    import { fakeGraph, json } from ${JSON.stringify(join(import.meta.dir, "../threads-mcp/fixture.ts"))};
    const input = JSON.parse(process.argv[1]);
    const graph = fakeGraph({respond: request => new URL(request.url).pathname === "/refresh_access_token"
      ? json({access_token: "SYNTHETIC_CHILD_TOKEN", expires_in: 5184000}) : undefined});
    const result = await runThreadsTokenRefresh({command: "run"}, {environment: readEnv,
      processEnv: input.processEnv, paths: input.paths, now: () => input.now, fetch: graph.fetch});
    console.log(JSON.stringify({result, calls: graph.calls.map(call => [call.method, call.path])}));
  `, JSON.stringify({ paths: world.paths, processEnv: world.processEnv, now: world.clock.now })], {
    env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000,
  });
  const [exit, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ exit, errors }).toEqual({ exit: 0, errors: "" });
  const result: unknown = JSON.parse(output);
  expect(result).toMatchObject({ result: { status: "committed", refreshed: true },
    calls: [["GET", "/v1.0/me"], ["GET", "/v1.0/debug_token"], ["GET", "/refresh_access_token"],
      ["GET", "/v1.0/me"], ["GET", "/v1.0/debug_token"]] });
  expect(renewalState(await readEnv(world.envPath))?.phase).toBe("committed");
});

test("imports have no maintenance side effect and the legacy delegate refuses an untrusted topology", async () => {
  const world = await accountWorld(), before = await readFile(world.envPath, "utf8");
  const child = Bun.spawn([process.execPath, "-e", `
    await import(${JSON.stringify(join(import.meta.dir, "../../../src/integrations/threads-token-refresh.ts"))});
    const {refreshToken} = await import(${JSON.stringify(join(import.meta.dir, "../../../src/integrations/threads.ts"))});
    try { await refreshToken(true); process.exit(2); }
    catch(error) { console.log(error.message); }
  `], { env: { ...process.env, SNS_ENV_PATH: world.envPath, SNS_DATA_DIR: world.dataDir },
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  const [exit, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ exit, errors }).toEqual({ exit: 0, errors: "" });
  expect(output).toContain("Token refresh blocked: configuration");
  expect(output).not.toContain(SECRET);
  expect(await readFile(world.envPath, "utf8")).toBe(before);
});

test("reservation failure causes zero semantic dispatch and leaves the original credential", async () => {
  let world: AccountWorld | undefined;
  world = await dueWorld({ respond: async request => {
    if (new URL(request.url).pathname === "/v1.0/debug_token" && world !== undefined) await mkdir(world.envPath + ".lock");
    return undefined;
  } });
  expect(await run(world)).toMatchObject({ status: "blocked", reason: "storage" });
  expect(refreshCalls(world)).toHaveLength(0);
  expect(renewalState(await readEnv(world.envPath))?.phase).toBe("observed");
});

test.each(["lost", "server", "malformed", "oversize", "redirect", "transient", "abort"] as const)(
  "%s after reservation is unknown and never redispatches across a fresh runner",
  async mode => {
    const abort = new AbortController();
    const world = await dueWorld({ respond: request => {
      if (new URL(request.url).pathname !== "/refresh_access_token") return undefined;
      switch (mode) {
        case "lost": throw new Error(`accepted then lost ${SECRET}`);
        case "server": return json({ error: { code: 2, message: NEXT } }, 503);
        case "malformed": return json({ access_token: NEXT, expires_in: "bad" });
        case "oversize": return new Response("x".repeat(65_537));
        case "redirect": return new Response("", { status: 302, headers: { location: "https://other.invalid" } });
        case "transient": return json({ error: { code: 2, is_transient: true } }, 400);
        case "abort": abort.abort(); throw new Error(SECRET);
        default: { const impossible: never = mode; throw impossible; }
      }
    } });
    const result = await runThreadsTokenRefresh({ command: "run", signal: abort.signal }, world.ports);
    expect(result).toMatchObject({ status: "blocked" });
    expect(renewalState(await readEnv(world.envPath))?.phase).toBe("unknown");
    expect(await run(world, true)).toMatchObject({ status: "blocked", reason: "unknown" });
    expect(refreshCalls(world)).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(NEXT);
  },
);

test("response persistence failure keeps prepared and restart conservatively refuses a replay", async () => {
  let world: AccountWorld | undefined;
  world = await dueWorld({ respond: async request => {
    if (new URL(request.url).pathname === "/refresh_access_token" && world !== undefined) await mkdir(world.envPath + ".lock");
    return undefined;
  } });
  expect(await run(world)).toMatchObject({ status: "blocked", reason: "storage" });
  expect(renewalState(await readEnv(world.envPath))?.phase).toBe("prepared");
  await rm(world.envPath + ".lock", { recursive: true });
  expect(await run(world)).toMatchObject({ status: "blocked", reason: "unknown", phase: "prepared" });
  expect(refreshCalls(world)).toHaveLength(1);
});

test.each([
  { phase: "prepared", synced: true }, { phase: "received", synced: true }, { phase: "committed", synced: true },
  { phase: "prepared", synced: false }, { phase: "received", synced: false }, { phase: "committed", synced: false },
] as const)(
  "directory sync failure in $phase reports storage with prior sync=$synced and never replays renewal",
  async ({ phase, synced }) => {
    const world = await dueWorld(), originalOpen = fs.open;
    let faults = 0;
    const syscall = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      if (String(args[0]) === world.root) {
        const sync = handle.sync.bind(handle);
        Object.defineProperty(handle, "sync", { value: async () => {
          if (synced) await sync();
          if (faults === 0 && renewalState(await readEnv(world.envPath))?.phase === phase) {
            faults++; throw new Error("fixture directory sync acknowledgement lost");
          }
          if (!synced) await sync();
        } });
      }
      return handle;
    });
    let result;
    try { result = await run(world); }
    finally { syscall.mockRestore(); }
    expect(faults).toBe(1);
    expect(result).toMatchObject({ status: "blocked", reason: "storage", phase });
    expect(renewalState(await readEnv(world.envPath))?.phase).toBe(phase);
    expect(refreshCalls(world)).toHaveLength(phase === "prepared" ? 0 : 1);
    const resumed = phase === "prepared" ? { status: "blocked", reason: "unknown" } :
      phase === "received" ? { status: "committed", verified: true } : { status: "too_young" };
    expect(await run(world, true)).toMatchObject(resumed);
    expect(refreshCalls(world)).toHaveLength(phase === "prepared" ? 0 : 1);
  },
);

test.each(["identity", "scope", "commit", "hold"] as const)(
  "received candidate survives %s failure and resumes validation without refreshing",
  async mode => {
    let world: AccountWorld | undefined, fail = true;
    world = await dueWorld({ respond: async request => {
      if (request.headers.get("authorization") !== `Bearer ${NEXT}` || !fail || world === undefined) return undefined;
      const path = new URL(request.url).pathname;
      if (mode === "identity") return json({ error: { code: 2 } }, 503);
      if (path === "/v1.0/debug_token") {
        if (mode === "scope") return json({ data: { is_valid: true, user_id: ACCOUNT.id, scopes: [] } });
        if (mode === "commit") await mkdir(world.envPath + ".lock");
        if (mode === "hold") await world.update({ SNS_GRAPH_RETRY_AT: String(world.clock.now + 1000) });
      }
      return undefined;
    } });
    expect(await run(world)).toMatchObject({ status: "blocked" });
    const received = await readEnv(world.envPath);
    expect(renewalState(received)?.phase).toBe("received");
    expect(received.THREADS_ACCESS_TOKEN).toBe(SECRET);
    expect(received[CANDIDATE]).toBe(NEXT);
    fail = false;
    if (mode === "commit") await rm(world.envPath + ".lock", { recursive: true });
    if (mode === "hold") world.clock.now += 1001;
    const calls = world.graph.calls.length;
    expect(await run(world)).toMatchObject({ status: "committed" });
    expect(world.graph.calls.slice(calls).map(call => call.path)).toEqual(["/v1.0/me", "/v1.0/debug_token"]);
    expect(refreshCalls(world)).toHaveLength(1);
    if (mode === "hold") expect((await readEnv(world.envPath)).SNS_GRAPH_RETRY_AT).toBe(String(T0 + DAY + 1000));
  },
);

test("candidate account mismatch remains isolated across restarts", async () => {
  const world = await dueWorld({ respond: request => request.headers.get("authorization") === `Bearer ${NEXT}` &&
    new URL(request.url).pathname === "/v1.0/me" ? json({ id: "9999", username: ACCOUNT.username }) : undefined });
  expect(await run(world)).toMatchObject({ status: "blocked", reason: "account_mismatch" });
  expect(await run(world, true)).toMatchObject({ status: "blocked", reason: "account_mismatch" });
  const env = await readEnv(world.envPath);
  expect(env.THREADS_ACCESS_TOKEN).toBe(SECRET);
  expect(env[CANDIDATE]).toBe(NEXT);
  expect(renewalState(env)?.phase).toBe("received");
  expect(refreshCalls(world)).toHaveLength(1);
});

test.each(["after_dispatch", "during_validation", "before_commit"] as const)("OAuth replacement %s cannot be overwritten", async when => {
  let world: AccountWorld | undefined;
  world = await dueWorld({ respond: async request => {
    const path = new URL(request.url).pathname;
    if (world !== undefined && (when === "after_dispatch" && path === "/refresh_access_token" ||
      when === "during_validation" && request.headers.get("authorization") === `Bearer ${NEXT}` && path === "/v1.0/me" ||
      when === "before_commit" && request.headers.get("authorization") === `Bearer ${NEXT}` && path === "/v1.0/debug_token"))
      await world.update({ THREADS_ACCESS_TOKEN: "SYNTHETIC_OAUTH_REPLACEMENT", THREADS_TOKEN_EXPIRES_AT: new Date(T0 + 70 * DAY).toISOString() });
    return undefined;
  } });
  const result = await run(world);
  const env = await readEnv(world.envPath);
  expect(env.THREADS_ACCESS_TOKEN).toBe("SYNTHETIC_OAUTH_REPLACEMENT");
  expect(renewalState(env)?.phase).toBe(when === "after_dispatch" ? "prepared" : "received");
  if (when === "after_dispatch") expect(env[CANDIDATE]).toBeUndefined();
  else expect(env[CANDIDATE]).toBe(NEXT);
  expect(result).toMatchObject({ status: "blocked", reason: "credential_changed" });
  expect(await run(world, true)).toMatchObject({ status: "blocked" });
  expect(refreshCalls(world)).toHaveLength(1);
});

test("candidate payload changed after identity proof cannot be promoted", async () => {
  let world: AccountWorld | undefined;
  world = await dueWorld({ respond: async request => {
    if (world !== undefined && request.headers.get("authorization") === `Bearer ${NEXT}` &&
      new URL(request.url).pathname === "/v1.0/debug_token") await world.update({ [CANDIDATE]: "SYNTHETIC_DIFFERENT_CANDIDATE" });
    return undefined;
  } });
  expect(await run(world)).toMatchObject({ status: "blocked", reason: "credential_changed", phase: "received" });
  const env = await readEnv(world.envPath);
  expect(env.THREADS_ACCESS_TOKEN).toBe(SECRET);
  expect(renewalState(env)?.phase).toBe("received");
  expect(env[CANDIDATE]).toBe("SYNTHETIC_DIFFERENT_CANDIDATE");
  expect(refreshCalls(world)).toHaveLength(1);
});

test("conclusive rejection persists a rejection and observed Graph wait without promoting", async () => {
  const world = await dueWorld({ respond: request => new URL(request.url).pathname === "/refresh_access_token"
    ? json({ error: { code: 4, message: SECRET } }, 429, { "retry-after": "60" }) : undefined });
  expect(await run(world)).toMatchObject({ status: "blocked", reason: "provider_wait" });
  const env = await readEnv(world.envPath);
  expect(env.THREADS_ACCESS_TOKEN).toBe(SECRET);
  expect(renewalState(env)?.phase).toBe("rejected");
  expect(Number(env.SNS_GRAPH_RETRY_AT)).toBeGreaterThanOrEqual(T0 + DAY + 60_000);
  world.clock.now += DAY;
  expect(await run(world, true)).toMatchObject({ status: "blocked", reason: "rejected" });
  expect(refreshCalls(world)).toHaveLength(1);
});

test.each(["file", "directory", "symlink"] as const)("insecure %s credentials are refused without repair or network", async mode => {
  const world = await dueWorld();
  if (mode === "file") await chmod(world.envPath, 0o644);
  if (mode === "directory") await chmod(world.root, 0o755);
  if (mode === "symlink") { await rename(world.envPath, world.envPath + ".real"); await symlink(world.envPath + ".real", world.envPath); }
  expect(await status(world)).toMatchObject({ status: "blocked", reason: "insecure_credentials" });
  expect(await run(world)).toMatchObject({ status: "blocked" });
  expect(world.graph.calls).toHaveLength(0);
});
