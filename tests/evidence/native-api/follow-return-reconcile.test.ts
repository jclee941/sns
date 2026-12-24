import { expect, onTestFinished, spyOn, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateFollowReturn, evaluateReciprocity, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import { reconcileNativeFollowReturn } from "../../../src/engagement/follow-return-reconcile";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { readEnv } from "../../../src/config/env";
import type { createThreadsNativeApi } from "../../../src/engagement/native-api";
import type { BrowserCandidate, DiscoveryFilter } from "../../../src/engagement/browser";
import { FOLLOW_RECOVERY_BACKOFF, parseFollowRecovery } from "../../../src/engagement/follow-return-recovery-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const owner = "demo_acct", now = 1_800_000_000_000;
type Script = {
  identity?: () => Promise<unknown>; plan?: () => Promise<unknown>;
};
async function fixture(script: Script = {}, extra: Record<string, string> = {}) {
  const dir = await createTempDir("native-follow-return-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, "7001");
  expect(await store.lock()).toBe(true);
  try {
    const plan = evaluateFollowReturn(await store.read(), { accountId: "7001", targetUsername: "fixture_actor_9", targetId: "555",
      followedBy: true, observedAt: now - 20, now: now - 10 });
    if (plan.status !== "planned") throw new Error("seed");
    await store.save(plan.journal);
    await store.save({ ...plan.journal, followReturns: [{ ...plan.followReturn, status: "uncertain", action: "uncertain" }] });
  } finally { await store.unlock(); }
  const bytes = () => readFile(join(dir, "reciprocity-7001.json"), "utf8");
  const original = (await store.read()).followReturns![0]!;
  if (original.status !== "uncertain") throw new Error("seed");
  const calls: string[] = [];
  const forbidden = (name: string) => async () => { calls.push(`MUTATION:${name}`); throw new Error(name); };
  const nativeApi = (async () => {
    calls.push("open");
    return {
      identity: script.identity ?? (async () => { calls.push("identity"); return { status: "ok", value: owner }; }),
      planFollowBack: async (target: unknown) => {
        calls.push(`plan:${JSON.stringify(target)}`);
        return script.plan ? script.plan() : { status: "ok", value: "ready" };
      },
      followers: async () => ({ status: "ok", value: { ownerId: "100", ownerUsername: owner,
        members: [{ id: "555", username: "fixture_actor_9", relation: { followedBy: true, following: false, outgoingRequest: false } }],
        pages: 1, complete: true, malformed: 0 } }),
      followBack: forbidden("followBack"), follow: forbidden("follow"), like: forbidden("like"), reply: forbidden("reply"),
      repost: forbidden("repost"), likeComment: forbidden("likeComment"), replyToComment: forbidden("replyToComment"),
      close: async () => { calls.push("closed"); },
    };
  }) as unknown as typeof createThreadsNativeApi;
  const input = { expected: original, account: { webId: "100", username: owner } };
  const run = (clock = () => now, api = nativeApi) => reconcileNativeFollowReturn(input,
    { store, now: clock, nativeApi: api, options: {} as never });
  return { dir, store, bytes, original, calls, nativeApi, run, input };
}

const target = JSON.stringify({ id: "555", username: "fixture_actor_9" });

test("a follow attempt remains reconcilable after an independent bundle is appended", async () => {
  const f = await fixture({ plan: async () => ({ status: "ok", value: "already" }) });
  expect(await f.store.lock()).toBe(true);
  try {
    const plan = evaluateReciprocity(await f.store.read(), { accountId: "7001", source: "inbound",
      targetUsername: "independent", postId: "9002", now: now - 5, cap: null });
    if (plan.status !== "planned") throw new Error("independent reservation");
    await f.store.save(plan.journal, { cap: plan.limit });
  } finally { await f.store.unlock(); }
  const entries = (await f.store.read()).entries;
  expect(await f.run()).toMatchObject({ status: "recorded", followReturn: {
    targetId: "555", attemptedAt: f.original.attemptedAt, status: "succeeded", action: "already",
  } });
  expect((await f.store.read()).entries).toEqual(entries);
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

test.each(["already", "requested"] as const)("%s proves the outgoing follow and retains identity and attempt", async action => {
  const f = await fixture({ plan: async () => ({ status: "ok", value: action }) });
  expect(await f.run()).toEqual({ status: "recorded", followReturn: { ...f.original, status: "succeeded", action, completedAt: now } });
  expect((await f.store.read()).followReturns).toEqual([{ ...f.original, status: "succeeded", action, completedAt: now }]);
  expect(f.calls).toEqual(["open", "identity", `plan:${target}`, "closed"]);
  expect(await f.store.lock()).toBe(true);
});

test.each([
  ["blocked", { plan: async () => ({ status: "blocked", reason: "missing_data" }) },
    { status: "deferred", reason: "recovery_read_unavailable", retryAt: now + 30 * 60_000 }],
  ["identity blocked", { identity: async () => ({ status: "blocked", reason: "auth_required" }) }, { status: "blocked", reason: "auth_required" }],
  ["identity mismatch", { identity: async () => ({ status: "ok", value: "someone_else" }) },
    { status: "blocked", reason: "identity_mismatch", detail: "follow_return_owner" }],
] as const)("%s leaves bytes unresolved and closes the reader", async (_name, script, expected) => {
  const f = await fixture(script as Script), before = await f.bytes();
  expect(await f.run()).toEqual(_name === "blocked" ? { ...expected, followReturn: f.original } : expected);
  expect(await f.bytes()).toBe(before);
  expect(f.calls.at(-1)).toBe("closed");
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
  expect(await f.store.lock()).toBe(true);
});

test("an exact ready read retains reconcilable pending history while independent followers remain admissible", async () => {
  const script: Script = {}, f = await fixture(script), before = await f.bytes();
  const result = await f.run();
  expect(result).toEqual({ status: "deferred", reason: "target_pending", followReturn: f.original });
  const journal = await f.store.read();
  expect(JSON.stringify(journal.followReturns)).toBe(JSON.stringify([f.original]));
  expect(journal.followReturns![0]).toMatchObject({ status: "uncertain", action: "uncertain" });
  expect(journal.followQuarantines).toBeUndefined();
  expect(await f.bytes()).toBe(before);
  expect(f.calls).toEqual(["open", "identity", `plan:${target}`, "closed"]);
  expect(await f.store.lock()).toBe(true);
  await f.store.unlock();
  // The attempt remains pending: unrelated admission does not require a quarantine receipt.
  expect(unresolvedRecord(journal)).toEqual(f.original);
  const probe = (targetId: string, targetUsername: string) => evaluateFollowReturn(journal, { accountId: "7001",
    targetUsername, targetId, followedBy: true, observedAt: now, now: now + 1 });
  expect(probe("777", "someone_new").status).toBe("planned");
  expect(probe("555", "renamed_name").status).toBe("unresolved");
  expect(probe("888", "fixture_actor_9").status).toBe("unresolved");
  expect(await f.run(() => now + 5)).toEqual(result);
  expect(await f.bytes()).toBe(before);
  script.plan = async () => ({ status: "ok", value: "already" });
  expect(await f.run(() => now + 10)).toMatchObject({ status: "recorded",
    followReturn: { targetId: "555", attemptedAt: f.original.attemptedAt, status: "succeeded", action: "already" } });
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

test("a rolled-back clock after a ready read never writes a receipt", async () => {
  const f = await fixture(), before = await f.bytes();
  const ticks = [now, now - 1_000];
  expect(await f.run(() => ticks.shift() ?? now - 1_000)).toEqual({ status: "clock_rollback", retryAt: now - 10 });
  expect(await f.bytes()).toBe(before);
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

test("a recovery read exception defers the attempt, preserves bytes, closes the reader and releases the lock", async () => {
  const f = await fixture({ plan: async () => { throw new Error("boom"); } }), before = await f.bytes();
  expect(await f.run()).toEqual({ status: "deferred", reason: "recovery_read_unavailable",
    retryAt: now + 30 * 60_000, followReturn: f.original });
  expect(await f.bytes()).toBe(before);
  expect(f.calls.at(-1)).toBe("closed");
  expect(await f.store.lock()).toBe(true);
});

test("recovery deferral survives fresh stores, escalates at exact boundaries, and never changes uncertain history", async () => {
  const f = await fixture({ plan: async () => ({
    status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable", nativeScope: "instance",
  }) }), before = await f.bytes(), events: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation(line => events.push(JSON.parse(String(line))));
  onTestFinished(() => log.mockRestore());
  const run = (at: number) => reconcileNativeFollowReturn(f.input, {
    store: createReciprocityStore(f.dir, "7001"), now: () => at, nativeApi: f.nativeApi, options: {} as never,
  });
  let at = now;
  for (const [index, delay] of [...FOLLOW_RECOVERY_BACKOFF, FOLLOW_RECOVERY_BACKOFF[2]].entries()) {
    const retryAt = at + delay;
    expect(await run(at)).toEqual({ status: "deferred", reason: "recovery_read_unavailable", retryAt, followReturn: f.original });
    const calls = [...f.calls];
    expect(await run(retryAt - 1)).toEqual({ status: "deferred", reason: "recovery_backoff", retryAt, followReturn: f.original });
    expect(f.calls).toEqual(calls);
    expect(events).toHaveLength(index + 1);
    expect(await f.store.followReturnRecovery.read()).toEqual([{
      targetId: "555", attemptedAt: f.original.attemptedAt, failedAt: at, failures: Math.min(3, index + 1), retryAt,
    }]);
    expect(await f.bytes()).toBe(before);
    expect((await f.store.read()).followQuarantines).toBeUndefined();
    at = retryAt;
  }
  expect((await stat(join(f.dir, "reciprocity-7001-follow-recovery.json"))).mode & 0o777).toBe(0o600);
  expect(events).toMatchObject(Array.from({ length: 4 }, () => ({
    event: "follow_return_recovery_deferred", targetId: "555", reason: "missing_data",
  })));
});

test("fresh successful recovery after backoff clears only its deferral without replay", async () => {
  const script: Script = { plan: async () => ({ status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable" }) };
  const f = await fixture(script), before = await f.bytes(), due = now + FOLLOW_RECOVERY_BACKOFF[0];
  expect(await f.run()).toMatchObject({ status: "deferred", reason: "recovery_read_unavailable" });
  script.plan = async () => ({ status: "ok", value: "ready" });
  expect(await f.run(() => due)).toEqual({ status: "deferred", reason: "target_pending", followReturn: f.original });
  expect(await f.store.followReturnRecovery.read()).toEqual([]);
  expect(await f.bytes()).toBe(before);
  script.plan = async () => ({ status: "ok", value: "already" });
  expect(await f.run(() => due + 1)).toMatchObject({ status: "recorded",
    followReturn: { ...f.original, status: "succeeded", action: "already", completedAt: due + 1 } });
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

test("exhausted exact follow recovery isolates the attempt without unblocking its actor", async () => {
  const f = await fixture({ plan: async () => ({ status: "blocked", reason: "missing_data", nativeScope: "target" }) });
  const before = await f.bytes();
  let at = now;
  for (const delay of FOLLOW_RECOVERY_BACKOFF) {
    expect(await f.run(() => at)).toMatchObject({ status: "deferred", retryAt: at + delay });
    at += delay;
  }
  expect(await f.run(() => at)).toMatchObject({ status: "deferred", reason: "recovery_isolated" });
  expect(f.calls.filter(call => call === `plan:${target}`)).toHaveLength(4);
  f.calls.length = 0;
  expect(await f.run(() => at + 2 * FOLLOW_RECOVERY_BACKOFF[2])).toMatchObject({ status: "deferred", reason: "recovery_isolated" });
  expect(f.calls).toEqual([]);
  expect(await f.bytes()).toBe(before);
  const journal = await f.store.read();
  const probe = (targetId: string, targetUsername: string) => evaluateFollowReturn(journal, {
    accountId: "7001", targetId, targetUsername, followedBy: true, observedAt: at, now: at,
  });
  expect(probe("555", "renamed_target").status).toBe("unresolved");
  expect(probe("777", "independent").status).toBe("planned");
  expect(await createReciprocityStore(f.dir, "7002").recoverySkips.read()).toEqual([]);
});

test("clock rollback before the prior recovery failure neither opens the adapter nor changes its backoff", async () => {
  const f = await fixture({ plan: async () => ({
    status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable",
  }) }), before = await f.bytes();
  await f.run(() => now + 1000);
  const calls = [...f.calls], deferrals = await f.store.followReturnRecovery.read();
  expect(await f.run(() => now + 500)).toEqual({ status: "clock_rollback", retryAt: now + 1000 });
  expect(f.calls).toEqual(calls);
  expect(await f.store.followReturnRecovery.read()).toEqual(deferrals);
  expect(await f.bytes()).toBe(before);
});

test("cancellation during the profile read remains a stop rather than a target backoff", async () => {
  const controller = new AbortController();
  const f = await fixture({ plan: async () => {
    controller.abort();
    throw new Error("fixture_cancelled_read");
  } }), before = await f.bytes();
  await expect(reconcileNativeFollowReturn(f.input, { store: f.store, now: () => now,
    nativeApi: f.nativeApi, options: { signal: controller.signal } as Parameters<typeof f.nativeApi>[0] }))
    .rejects.toThrow("fixture_cancelled_read");
  expect(await f.store.followReturnRecovery.read()).toEqual([]);
  expect(await f.bytes()).toBe(before);
  expect(f.calls.at(-1)).toBe("closed");
  expect(await f.store.lock()).toBe(true);
});

test.each(["rate_limit", "identity_mismatch", "invalid_input", "closed"] as const)(
  "recovery %s remains a run-level stop without a target deferral", async reason => {
    const blocked = { status: "blocked", reason, detail: "fixture_provider_or_account_stop" };
    const f = await cliFixture({ plan: async () => blocked }), before = await f.bytes();
    expect(await runReciprocityCli(["run", "--native-api", "--incoming-comments-only", "--execute"], f.ports)).toBe(1);
    expect(f.output.at(-1)).toMatchObject({ ...blocked, reconciliations: [blocked] });
    expect(await f.store.followReturnRecovery.read()).toEqual([]);
    expect(await f.bytes()).toBe(before);
    expect(f.calls).toEqual(["open", "identity", `plan:${target}`, "closed"]);
  });

test("attempt-bound deferrals cannot suppress a different attempt or account", async () => {
  const f = await fixture(), otherAttempt = f.original.attemptedAt - 1;
  expect(await f.store.lock()).toBe(true);
  try { await f.store.followReturnRecovery.save([{
    targetId: "555", attemptedAt: otherAttempt, failedAt: now, failures: 1, retryAt: now + FOLLOW_RECOVERY_BACKOFF[0],
  }]); } finally { await f.store.unlock(); }
  expect(await f.run()).toEqual({ status: "deferred", reason: "target_pending", followReturn: f.original });
  expect(f.calls).toEqual(["open", "identity", `plan:${target}`, "closed"]);
  expect(await createReciprocityStore(f.dir, "7002").followReturnRecovery.read()).toEqual([]);
});

test("recovery sidecar validates exact deadlines and ignores corrupt or cross-account files", async () => {
  const f = await fixture(), path = join(f.dir, "reciprocity-7001-follow-recovery.json");
  const entry = { targetId: "555", attemptedAt: f.original.attemptedAt, failedAt: now,
    failures: 1, retryAt: now + FOLLOW_RECOVERY_BACKOFF[0] };
  const value = { version: 1, accountId: "7001", entries: [entry] };
  expect(parseFollowRecovery(value, "7001")).toEqual([entry]);
  for (const invalid of [{ ...value, accountId: "7002" }, { ...value, entries: [entry, entry] },
    { ...value, entries: [{ ...entry, retryAt: entry.retryAt + 1 }] },
    { ...value, entries: [{ ...entry, failures: 4 }] },
    { ...value, entries: [{ ...entry, failedAt: entry.attemptedAt - 1 }] }])
    expect(parseFollowRecovery(invalid, "7001")).toBeNull();
  for (const contents of ["{", JSON.stringify({ ...value, accountId: "7002" })]) {
    await writeFile(path, contents);
    expect(await f.store.followReturnRecovery.read()).toEqual([]);
  }
  await expect(f.store.followReturnRecovery.save([entry])).rejects.toThrow("lock_required");
});

test("a failed recovery-sidecar write retains the unhealthy account lock and unchanged follow history", async () => {
  const f = await fixture({ plan: async () => {
    // Introduce the failure after the initial sidecar read; the durable rename cannot replace this directory.
    await mkdir(join(f.dir, "reciprocity-7001-follow-recovery.json"));
    return { status: "blocked", reason: "missing_data", detail: "native_read_module_unavailable" };
  } }), before = await f.bytes();
  await expect(f.run()).rejects.toThrow();
  expect(await f.bytes()).toBe(before);
  expect(await createReciprocityStore(f.dir, "7001").lock()).toBe(false);
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

test("busy, mismatched record and clock rollback never open the native reader or write", async () => {
  const f = await fixture({ plan: async () => ({ status: "ok", value: "already" }) }), before = await f.bytes();
  const other = createReciprocityStore(f.dir, "7001");
  expect(await other.lock()).toBe(true);
  expect(await f.run()).toEqual({ status: "busy" });
  await other.unlock();
  const mismatch = await reconcileNativeFollowReturn({ ...f.input, expected: { ...f.original, targetId: "556" } },
    { store: f.store, now: () => now, nativeApi: f.nativeApi, options: {} as never });
  expect(mismatch).toEqual({ status: "not_found" });
  expect(await f.run(() => now - 1_000)).toEqual({ status: "clock_rollback", retryAt: now - 10 });
  expect(f.calls).toEqual([]);
  expect(await f.bytes()).toBe(before);
});

async function cliFixture(script: Script) {
  const f = await fixture(script);
  const output: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(text => output.push(JSON.parse(String(text))));
  onTestFinished(() => log.mockRestore());
  const envPath = join(f.dir, "runtime.env");
  const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
    SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review" };
  await Bun.write(envPath, Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n"));
  const forbidden = async (): Promise<never> => { throw new Error("secondary operation"); };
  const ports = { environment: async () => readEnv(envPath), dataDir: f.dir, envPath, now: () => now,
    browser: forbidden, webApi: forbidden, nativeApi: f.nativeApi, officialHttp: () => { throw new Error("Graph"); } };
  return { ...f, output, ports };
}

test.each(["shared", "follow-only"] as const)("native followers-only summarizes %s backoff and follows a fresh follower", async mode => {
  const f = await cliFixture({});
  const delay = { failedAt: now, failures: 1, retryAt: now + 30 * 60_000 };
  const backoff = { key: `follow:555:${f.original.attemptedAt}`, ...delay };
  const events: unknown[] = [];
  const err = spyOn(console, "error").mockImplementation(text => events.push(JSON.parse(String(text))));
  onTestFinished(() => err.mockRestore());
  expect(await f.store.lock()).toBe(true);
  try {
    if (mode === "shared") await f.store.recoverySkips.save([backoff]);
    else await f.store.followReturnRecovery.save([{ targetId: "555", attemptedAt: f.original.attemptedAt, ...delay }]);
  } finally { await f.store.unlock(); }
  const old = { id: "555", username: "renamed_target", relation: { followedBy: true, following: false, outgoingRequest: false } };
  const fresh = { ...old, id: "777", username: "independent" };
  const firstPage = [{ ...old, id: "666", username: "already_followed", relation: { ...old.relation, following: true } }];
  const nativeApi: typeof f.nativeApi = async (...args) => {
    const api = await f.nativeApi(...args);
    return { ...api,
      followers: async (limit, caughtUp) => {
        expect(limit).toBe(3);
        const continueScan = !caughtUp?.(firstPage);
        return { status: "ok", value: { ownerId: "100", ownerUsername: owner, malformed: 0,
          members: continueScan ? [...firstPage, old, fresh] : firstPage,
          pages: continueScan ? 2 : 1, complete: continueScan } };
      },
      followBack: async actor => { f.calls.push(`follow:${actor.id}`); return { status: "done" }; },
    };
  };
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], { ...f.ports, nativeApi })).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "follow_back_recorded", followReturn: { targetId: "777", status: "succeeded" },
    followers: { pages: 2, skipped: { already_following: 1, target_pending: 1 } }, pending: [f.original] });
  expect(f.calls).toEqual(["open", "identity", `plan:${JSON.stringify({ id: "777", username: "independent" })}`, "follow:777", "closed"]);
  expect((await f.store.read()).followReturns?.[0]).toEqual(f.original);
  expect(await f.store.recoverySkips.read()).toEqual(mode === "shared" ? [backoff] : []);
  expect(events.filter(event => event && typeof event === "object" && "event" in event && String(event.event).includes("recovery")))
    .toEqual([{ event: "recovery_backoff_summary", count: 1, retryAt: delay.retryAt }]);
});

test("native followers-only reports no action when only unrelated pending work remains", async () => {
  const f = await cliFixture({});
  const nativeApi: typeof f.nativeApi = async (...args) => {
    const api = await f.nativeApi(...args);
    return { ...api, followers: async () => ({ status: "ok", value: {
      ownerId: "100", ownerUsername: owner, malformed: 0, members: [], pages: 1, complete: true,
    } }) };
  };
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], { ...f.ports, nativeApi })).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "no_action", pending: [f.original] });
  expect(f.calls.some(call => call.startsWith("MUTATION"))).toBe(false);
});

async function invitationCliFixture() {
  const f = await cliFixture({ plan: async () => ({ status: "ok", value: "already" }) });
  const candidate: BrowserCandidate = { id: "9002", username: "independent", webActorId: "777", text: "스하리 같이 해요",
    permalink: "https://www.threads.com/@independent/post/Invitation",
    evidence: { publishedAt: now - 1_000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } };
  const alias: BrowserCandidate = { ...candidate, id: "9003", username: "renamed_target", webActorId: "555" };
  const nativeApi: NonNullable<typeof f.ports.nativeApi> = async (...args) => {
    const api = await f.nativeApi(...args);
    return {
      ...api,
      discover: async (_query: string, _limit: number, include?: DiscoveryFilter) => {
        f.calls.push("discover");
        return { status: "ok", value: [alias, candidate].filter(item => {
          const eligible = include?.(item) ?? true;
          if (item === alias && !eligible) f.calls.push("alias-excluded");
          return eligible;
        }) };
      },
      plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
      planRepost: async () => ({ status: "ok", value: "ready" }),
      recentOwnPosts: async () => ({ status: "ok", value: { status: "unavailable" } }),
      reply: async () => ({ status: "done", permalink: "https://www.threads.com/@demo_acct/post/Reply" }),
      follow: async () => ({ status: "done" }),
      like: async () => ({ status: "done" }),
      repost: async () => ({ status: "done" }),
    };
  };
  const ports = {
    ...f.ports,
    environment: async () => ({ ...await f.ports.environment(), SNS_INVITATION_FIRST_ENABLED: "true",
      SNS_EUNJI_AUTO_LOGIN_ENABLED: "true", SNS_EUNJI_LOGIN_INPUT_REVISION: "1" }),
    nativeApi,
    login: async () => { f.calls.push("login"); return { status: "ready" as const }; },
    writeComment: async () => "함께 이야기 나누자",
    personaContext: async () => undefined,
  };
  return { ...f, ports, alias, candidate };
}

test.each(["--all-interactions", "--followers-only", "--reactors-only"])(
  "native executing %s reconciles the uncertain follow once and ends", async mode => {
    const f = await cliFixture({ plan: async () => ({ status: "ok", value: "requested" }) });
    expect(await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports)).toBe(0);
    expect(f.output.at(-1)).toMatchObject({ status: "recorded", transport: "native-api" });
    expect(f.calls).toEqual(["open", "identity", `plan:${target}`, "closed"]);
    expect((await f.store.read()).followReturns![0]).toMatchObject({ status: "succeeded", action: "requested", completedAt: now });
  });

test("status is local; dry and successive executed runs defer the pending follower without quarantine or replay", async () => {
  const f = await cliFixture({}), before = await f.bytes();
  expect(await runReciprocityCli(["status", "--native-api"], f.ports)).toBe(0);
  expect(f.calls).toEqual([]);
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only"], f.ports)).toBe(0);
  expect(f.calls).toEqual(["open", "identity", "closed"]);
  expect(await f.bytes()).toBe(before);
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], f.ports)).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "deferred", reason: "target_pending", transport: "native-api" });
  const journal = await f.store.read();
  expect(JSON.stringify(journal.followReturns)).toBe(JSON.stringify([f.original]));
  expect(journal.followQuarantines).toBeUndefined();
  expect(await f.bytes()).toBe(before);
  // The negative live observation backs off only this exact follow, without changing the journal.
  const callCount = f.calls.length;
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], f.ports)).toBe(0);
  expect(f.calls.slice(callCount)).toEqual(["open", "identity", "closed"]);
  const [retry] = await f.store.recoverySkips.read();
  expect(retry).toMatchObject({ failures: 1, retryAt: now + FOLLOW_RECOVERY_BACKOFF[0] });
  if (retry?.retryAt == null) throw new Error("expected a scheduled retry");
  const due = retry.retryAt;
  expect(await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"],
    { ...f.ports, now: () => due })).toBe(0);
  expect(f.calls.slice(callCount + 3)).toEqual(["open", "identity", `plan:${target}`, "closed", "open", "identity", "closed"]);
  expect(await f.bytes()).toBe(before);
  expect((await f.store.read()).followQuarantines).toBeUndefined();
});

test("invitation-only selection reserves an independent target without settling an unrelated follow", async () => {
  const f = await invitationCliFixture();
  const original = f.original;
  expect(await runReciprocityCli(["run", "--native-api", "--invitation-first", "--execute"], f.ports)).toBe(0);
  expect(f.calls).toContain("discover");
  expect(f.calls).toContain("alias-excluded");
  expect(f.calls).not.toContain(`plan:${target}`);
  expect(f.calls).not.toContain("login");
  const journal = await f.store.read();
  expect(journal.followReturns).toEqual([original]);
  expect(journal.entries).toHaveLength(1);
  expect(journal.entries[0]).toMatchObject({ postId: f.candidate.id, targetUsername: f.candidate.username,
    status: "succeeded" });
  expect(journal.entries[0]?.order).toBeUndefined();
  expect(f.output.at(-1)).toMatchObject({ status: "recorded", entry: { postId: f.candidate.id } });
});
