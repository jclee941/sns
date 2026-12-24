import { expect, onTestFinished, test } from "bun:test";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hasReciprocityJournal, ReciprocityStateError } from "../../../src/engagement/reciprocity-journal";
import { acquireFileLock, validateLockFd } from "../../../src/config/file-lock";
import { readEnv } from "../../../src/config/env";
import { createThreadsAccountRuntime } from "../../../src/integrations/threads-account-runtime";
import type { ThreadsAccountFailure } from "../../../src/integrations/threads-account-runtime";
import { ACCOUNT, SECRET, T0, accountWorld, childPublishLock, failure, identityAndPermissions, json, nativeHistory, prepareRefreshCandidate } from "./fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const accountId = "7001";
const emptyJournal = { version: 1, accountId, updatedAt: 0, entries: [] };

async function directory() {
  const path = await createTempDir("threads-mcp-admission-");
  onTestFinished(() => removeTempDir(path));
  return path;
}

test.each([
  { label: "missing", content: null, expected: false },
  { label: "persisted empty", content: JSON.stringify(emptyJournal), expected: true },
])("journal presence distinguishes $label state", async ({ content, expected }) => {
  const path = await directory();
  if (content !== null) await writeFile(join(path, `reciprocity-${accountId}.json`), content);

  expect(await hasReciprocityJournal(path, accountId)).toBe(expected);
});

test.each([
  { label: "malformed JSON", content: "{broken" },
  { label: "invalid journal", content: "{}" },
  { label: "foreign account", content: JSON.stringify({ ...emptyJournal, accountId: "7002" }) },
])("journal presence refuses $label instead of reporting absence", async ({ content }) => {
  const path = await directory();
  await writeFile(join(path, `reciprocity-${accountId}.json`), content);

  await expect(hasReciprocityJournal(path, accountId)).rejects.toBeInstanceOf(ReciprocityStateError);
});

test("browser journal cannot provide app-namespace readiness", async () => {
  const path = await directory();
  await writeFile(join(path, `reciprocity-browser-${accountId}.json`), JSON.stringify(emptyJournal));

  const actual = await Promise.all([
    hasReciprocityJournal(path, accountId),
    hasReciprocityJournal(path, accountId, { accountNamespace: "browser" }),
  ]);
  expect(actual).toEqual([false, true]);
});

test("real Graph reads require fresh identity and scopes and preserve the authoritative journal", async () => {
  const world = await accountWorld();
  const before = await world.snapshot();
  const result = await world.account.withOperation(world.context(), async operation => {
    const identity = await identityAndPermissions(operation);
    const posts = await operation.result(await operation.http.ownPosts(1));
    const post = await operation.result(await operation.http.post("101"));
    const replies = await operation.result(await operation.http.replies("101", 1));
    return { ...identity, posts, post, replies };
  });
  expect(result.identity).toEqual({ id: ACCOUNT.id, username: ACCOUNT.username });
  expect(result.posts.data.map(post => post.id)).toEqual(["101"]);
  expect(result.post.id).toBe("101");
  expect(result.replies).toEqual({ data: [] });
  expect(world.graph.calls.map(call => [call.method, call.path])).toEqual([
    ["GET", "/v1.0/me"], ["GET", "/v1.0/debug_token"], ["GET", "/v1.0/7001/threads"],
    ["GET", "/v1.0/101"], ["GET", "/v1.0/101/replies"],
  ]);
  expect(world.graph.calls.every(call => call.redirect === "error" && call.authorization === `Bearer ${SECRET}`)).toBe(true);
  expect(world.graph.effects()).toEqual([]);
  expect(await world.snapshot()).toBe(before);
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
});

test("missing authoritative journal refuses while a persisted empty journal admits", async () => {
  const world = await accountWorld({ journal: false });
  expect(await failure(world.account.withOperation(world.context(), identityAndPermissions))).toEqual({
    status: "blocked", reason: "missing_data",
  });
  expect(world.graph.calls).toEqual([]);
  expect(await world.store.lock()).toBe(true);
  try { await world.store.save(world.journal); } finally { await world.store.unlock(); }
  expect((await world.account.withOperation(world.context(), identityAndPermissions)).identity.id).toBe(ACCOUNT.id);
});

const bindingCases: readonly { readonly label: string; readonly update: Record<string, string>; readonly reason: ThreadsAccountFailure["reason"] }[] = [
  { label: "wrong configured account", update: { THREADS_USER_ID: "7002" }, reason: "missing_data" },
  { label: "foreign username", update: { THREADS_USERNAME: "someone_else" }, reason: "account_mismatch" },
  { label: "browser namespace", update: { SNS_ACCOUNT_NAMESPACE: "browser" }, reason: "account_mismatch" },
  { label: "missing web ID", update: { SNS_BROWSER_ACCOUNT_ID: "" }, reason: "configuration" },
  { label: "web and app user ID substitution", update: { SNS_BROWSER_ACCOUNT_ID: ACCOUNT.id }, reason: "account_mismatch" },
  { label: "missing application binding", update: { THREADS_APP_ID: "" }, reason: "account_mismatch" },
  { label: "missing token", update: { THREADS_ACCESS_TOKEN: "" }, reason: "configuration" },
  { label: "missing expiry", update: { THREADS_TOKEN_EXPIRES_AT: "" }, reason: "configuration" },
  { label: "expired token", update: { THREADS_TOKEN_EXPIRES_AT: new Date(T0).toISOString() }, reason: "credential_expired" },
];
test.each(bindingCases)("$label blocks before any provider request", async ({ update, reason }) => {
  const world = await accountWorld(), before = await world.snapshot();
  await world.update(update);
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe(reason);
  expect(world.graph.calls).toEqual([]);
  expect(await world.snapshot()).toBe(before);
});

test("Jieun remains off even when its trusted resolver topology is otherwise valid", async () => {
  const world = await accountWorld();
  await world.update({ SNS_PERSONA: "jieun", SNS_JIEUN_THREADS_USERNAME: "jieun_fixture", THREADS_USERNAME: "jieun_fixture" });
  const account = createThreadsAccountRuntime({ ...world.ports, paths: {
    eunji: { ...world.paths.eunji, envPath: join(world.root, "other-eunji.env") }, jieun: world.paths.eunji,
  } });
  expect((await failure(account.withOperation(world.context(), identityAndPermissions))).reason).toBe("account_mismatch");
  await account.close();
  expect(world.graph.calls).toEqual([]);
});

const policyCases: readonly { readonly label: string; readonly update: Record<string, string>; readonly reason: ThreadsAccountFailure["reason"] }[] = [
  { label: "explicit pause", update: { SNS_WRITES_PAUSED: "true" }, reason: "paused" },
  { label: "restriction", update: { SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" }, reason: "paused" },
  { label: "global unexplained hold", update: { SNS_ENGAGEMENT_RETRY_AT: String(T0 + 60000) }, reason: "provider_wait" },
  { label: "Graph hold", update: { SNS_GRAPH_RETRY_AT: String(T0 + 60000) }, reason: "provider_wait" },
];
test.each(policyCases)("$label stops reads and preserves journal state", async ({ update, reason }) => {
  const world = await accountWorld(), before = await world.snapshot();
  await world.update(update);
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe(reason);
  expect(world.graph.calls).toEqual([]);
  expect(await world.snapshot()).toBe(before);
});

test("documented web-only waits permit Graph reads while ambient process pause tightens admission", async () => {
  const world = await accountWorld();
  await world.update({ SNS_ENGAGEMENT_RETRY_AT: String(T0 + 60000), SNS_WEB_RETRY_AT: String(T0 + 60000) });
  expect((await world.account.withOperation(world.context(), identityAndPermissions)).identity.id).toBe(ACCOUNT.id);
  world.processEnv["SNS_WRITES_PAUSED"] = "true";
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe("paused");
  expect(world.graph.calls.length).toBe(2);
});

test("API-access exception admits official reads but cannot authorize refresh", async () => {
  const world = await accountWorld();
  await world.update({ SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" });
  expect((await world.account.withOperation(world.context(), identityAndPermissions)).identity.id).toBe(ACCOUNT.id);
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions, "refresh"))).reason).toBe("paused");
  expect(world.graph.calls.length).toBe(2);
});

test.each(["binding", "clock", "native hold", "claim", "stale account lock"] as const)(
  "%s cannot manufacture ownership or readiness", async label => {
    const world = await accountWorld();
    const native = nativeHistory();
    switch (label) {
      case "binding": await world.writeJournal({ ...world.journal, nativeExchange: nativeHistory({
        binding: { ...native.binding, webId: "8002" },
      }) }); break;
      case "clock": await world.writeJournal({ ...world.journal, updatedAt: T0 + 1 }); break;
      case "native hold": await world.writeJournal({ ...world.journal, nativeExchange: nativeHistory({
        holds: { web: 0, graph: T0 + 60000, restriction: null, epoch: 0 },
      }) }); break;
      case "claim": await world.writeJournal({ ...world.journal, nativeExchange: nativeHistory({
        runs: [{ id: "run", epoch: 0, startedAt: 0 }],
        events: [{ id: "event", kind: "follow", actor: "other", actorId: "777", target: null, incoming: null, createdAt: 0, evidence: "fixture" }],
        claims: [{ id: "claim", runId: "run", ownerId: "owner", eventId: "event", slot: 0, status: "active", createdAt: 0, endedAt: null }],
      }) }); break;
      case "stale account lock": await mkdir(join(world.dataDir, `reciprocity-${ACCOUNT.id}.json.lock`)); break;
    }
    const before = await world.snapshot();
    const expected = label === "binding" ? "account_mismatch" : label === "clock" || label === "native hold" ? "provider_wait" : "busy";
    expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe(expected);
    expect(world.graph.calls).toEqual([]);
    expect(await world.snapshot()).toBe(before);
    if (label === "stale account lock") expect((await stat(join(world.dataDir, `reciprocity-${ACCOUNT.id}.json.lock`))).isDirectory()).toBe(true);
  });

test("external publish ownership blocks before account acquisition and leaves no stolen locks", async () => {
  const world = await accountWorld(), child = await childPublishLock(world.paths.eunji.lockPath);
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe("busy");
  expect(world.graph.calls).toEqual([]);
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
  await child.release();
});

test("a valid inherited exclusive lease is reused and remains owned after cleanup", async () => {
  const world = await accountWorld();
  const lease = await acquireFileLock(world.paths.eunji.lockPath, { wait: false });
  if (lease === null) throw new Error("fixture exclusive lease unavailable");
  try {
    await world.writeJournal({ ...world.journal, nativeExchange: nativeHistory() });
    expect((await world.account.withOperation(world.context(), identityAndPermissions)).identity.id).toBe(ACCOUNT.id);
    await validateLockFd(lease.fd, lease.path, false);
  } finally { await lease.close(); }
});

test("inode replacement cannot use a native-history no-op as lease ownership", async () => {
  const world = await accountWorld();
  const lease = await acquireFileLock(world.paths.eunji.lockPath, { wait: false });
  if (lease === null) throw new Error("fixture exclusive lease unavailable");
  try {
    const result = await failure(world.account.withOperation(world.context(), async operation => {
      await rename(lease.path, lease.path + ".replaced");
      await writeFile(lease.path, "");
      await operation.check();
    }));
    expect(result.reason).toBe("storage");
    expect(world.graph.calls).toEqual([]);
  } finally { await lease.close(); }
});

test.each([
  { label: "basic scope omission", scopes: ["threads_read_replies"], operation: "posts" },
  { label: "reply scope omission", scopes: ["threads_basic"], operation: "replies" },
])("$label does not dispatch the resource read", async ({ scopes, operation }) => {
  const world = await accountWorld({ graph: { scopes } });
  const result = await failure(world.account.withOperation(world.context(), async account => {
    await identityAndPermissions(account);
    return operation === "replies" ? account.http.replies("101", 1) : account.http.ownPosts(1);
  }));
  expect(result.reason).toBe("capability_unavailable");
  expect(world.graph.calls.map(call => call.path)).toEqual(["/v1.0/me", "/v1.0/debug_token"]);
});

test.each(["token", "hold"] as const)("%s changes between requests stop the next dispatch", async changed => {
  const world = await accountWorld();
  const result = await failure(world.account.withOperation(world.context(), async operation => {
    await operation.result(await operation.http.identity());
    await world.update(changed === "token" ? { THREADS_ACCESS_TOKEN: "SYNTHETIC_REPLACEMENT" } : { SNS_GRAPH_RETRY_AT: String(T0 + 60000) });
    return operation.result(await operation.http.permissions());
  }));
  expect(result.reason).toBe(changed === "token" ? "credential_changed" : "provider_wait");
  expect(world.graph.calls.map(call => call.path)).toEqual(["/v1.0/me"]);
});

test("a new operation reads the replaced credential rather than caching the startup token", async () => {
  const world = await accountWorld();
  await world.account.withOperation(world.context(), identityAndPermissions);
  await world.update({ THREADS_ACCESS_TOKEN: "SYNTHETIC_REPLACEMENT" });
  await world.account.withOperation(world.context(), identityAndPermissions);
  expect(world.graph.calls.map(call => call.authorization)).toEqual([
    `Bearer ${SECRET}`, `Bearer ${SECRET}`, "Bearer SYNTHETIC_REPLACEMENT", "Bearer SYNTHETIC_REPLACEMENT",
  ]);
});

test.each([429, 400])("Graph failure %s extends holds or restrictions without leaking provider text", async status => {
  const world = await accountWorld({ graph: { respond: () => json({ error: {
    code: status === 429 ? 4 : 10, error_subcode: status === 429 ? 0 : 2207051, message: SECRET,
  } }, status, { "retry-after": "60" }) } });
  const before = await world.snapshot();
  const result = await failure(world.account.withOperation(world.context(), identityAndPermissions));
  expect(result.reason).toBe(status === 429 ? "provider_wait" : "paused");
  const env = await readEnv(world.envPath);
  expect(status === 429 ? env["SNS_GRAPH_RETRY_AT"] : env["SNS_WRITES_PAUSED_REASON"])
    .toBe(status === 429 ? String(T0 + 60000) : "meta_activity_restriction_2207051");
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(await world.snapshot()).toBe(before);
});

test("Graph hold persistence uses the fresh env lock and retains a longer concurrent deadline", async () => {
  const world = await accountWorld({ graph: { respond: async () => {
    await world.update({ SNS_GRAPH_RETRY_AT: String(T0 + 120000) });
    return json({ error: { code: 4, message: SECRET } }, 429, { "retry-after": "60" });
  } } });
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe("provider_wait");
  expect((await readEnv(world.envPath))["SNS_GRAPH_RETRY_AT"]).toBe(String(T0 + 120000));
});

test("an observed Graph hold is persisted even when cancellation arrives with the response", async () => {
  const controller = new AbortController();
  const world = await accountWorld({ graph: { respond: () => {
    controller.abort();
    return json({ error: { code: 4, message: SECRET } }, 429, { "retry-after": "60" });
  } } });
  expect((await failure(world.account.withOperation(world.context(controller.signal), identityAndPermissions))).reason).toBe("cancelled");
  expect((await readEnv(world.envPath))["SNS_GRAPH_RETRY_AT"]).toBe(String(T0 + 60000));
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
});

test.each([429, 400])("failed Graph policy persistence retains unhealthy ownership and blocks readmission (%s)", async status => {
  const world = await accountWorld({ graph: { respond: async () => {
    await mkdir(world.envPath + ".lock");
    return json({ error: { code: status === 429 ? 4 : 10,
      error_subcode: status === 429 ? 0 : 2207051, message: SECRET } }, status);
  } } });
  const before = await world.snapshot();
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe("storage");
  expect((await readEnv(world.envPath))["SNS_GRAPH_RETRY_AT"]).toBeUndefined();
  expect((await readEnv(world.envPath))["SNS_WRITES_PAUSED_REASON"]).toBeUndefined();
  await rm(world.envPath + ".lock", { recursive: true });
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe("storage");
  await world.account.close();
  const fresh = createThreadsAccountRuntime(world.ports);
  try { expect((await failure(fresh.withOperation(world.context(), identityAndPermissions))).reason).toBe("busy"); }
  finally { await fresh.close(); }
  expect(await world.store.lock()).toBe(false);
  expect((await stat(join(world.dataDir, `reciprocity-${ACCOUNT.id}.json.lock`))).isDirectory()).toBe(true);
  expect(world.graph.calls.length).toBe(1);
  expect(await world.snapshot()).toBe(before);
});

test("exact own refresh promotion completes under the same account ownership", async () => {
  const world = await accountWorld();
  const before = await world.snapshot(), candidate = { token: "VERIFIED_SYNTHETIC_CANDIDATE", expiresAt: new Date(T0 + 172800000).toISOString() };
  const result = await world.account.withOperation(world.context(), async operation => {
    await identityAndPermissions(operation);
    const promote = await prepareRefreshCandidate(world, operation, candidate);
    await operation.commitRefresh(candidate, async () => {
      expect(await world.store.lock()).toBe(false);
      await promote();
      expect(await world.store.lock()).toBe(false);
    });
    return { status: "committed", expiresAt: candidate.expiresAt };
  }, "refresh");
  expect(result).toEqual({ status: "committed", expiresAt: candidate.expiresAt });
  expect((await readEnv(world.envPath))["THREADS_ACCESS_TOKEN"]).toBe(candidate.token);
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
  expect(await world.snapshot()).toBe(before);
});

test.each(["before", "during", "after"] as const)("external OAuth rotation %s the refresh checkpoint refuses completion", async when => {
  const world = await accountWorld();
  const candidate = { token: "VERIFIED_SYNTHETIC_CANDIDATE", expiresAt: new Date(T0 + 172800000).toISOString() };
  const rotate = () => world.update({ THREADS_ACCESS_TOKEN: "EXTERNAL_OAUTH_REVISION" });
  let commits = 0;
  const result = await failure(world.account.withOperation(world.context(), async operation => {
    await identityAndPermissions(operation);
    const promote = await prepareRefreshCandidate(world, operation, candidate);
    if (when === "before") await rotate();
    await operation.commitRefresh(candidate, async () => {
      commits++;
      if (when === "during") await rotate();
      await promote();
    });
    if (when === "after") await rotate();
    return { status: "committed" };
  }, "refresh"));
  expect(result.reason).toBe("credential_changed");
  expect(commits).toBe(when === "before" ? 0 : 1);
  expect((await readEnv(world.envPath))["THREADS_ACCESS_TOKEN"]).toBe("EXTERNAL_OAUTH_REVISION");
  expect(world.graph.calls.length).toBe(4);
});

test.each(["request", "check", "second checkpoint"] as const)("a completed refresh checkpoint rejects a subsequent %s", async after => {
  const world = await accountWorld();
  const candidate = { token: "VERIFIED_SYNTHETIC_CANDIDATE", expiresAt: new Date(T0 + 172800000).toISOString() };
  const result = await failure(world.account.withOperation(world.context(), async operation => {
    await identityAndPermissions(operation);
    const commit = await prepareRefreshCandidate(world, operation, candidate);
    await operation.commitRefresh(candidate, commit);
    switch (after) {
      case "request": return operation.http.identity();
      case "check": return operation.check();
      case "second checkpoint": return operation.commitRefresh(candidate, commit);
    }
  }, "refresh"));
  expect(result.reason).toBe(after === "second checkpoint" ? "configuration" : "credential_changed");
  expect(world.graph.calls.length).toBe(4);
});

test("official read admission cannot invoke the private refresh checkpoint", async () => {
  const world = await accountWorld();
  let writes = 0;
  const result = await failure(world.account.withOperation(world.context(), operation => operation.commitRefresh({
    token: "SYNTHETIC_CANDIDATE", expiresAt: new Date(T0 + 172800000).toISOString(),
  }, async () => { writes++; })));
  expect(result.reason).toBe("configuration");
  expect(writes).toBe(0);
  expect(world.graph.calls).toEqual([]);
});

test("cancellation aborts actual in-flight HTTP and settles after account cleanup", async () => {
  const dispatched = Promise.withResolvers<void>(), aborted = Promise.withResolvers<void>();
  const controller = new AbortController();
  const world = await accountWorld({ graph: { respond: request => new Promise<Response>((_resolve, reject) => {
    request.signal.addEventListener("abort", () => { aborted.resolve(); reject(request.signal.reason); }, { once: true });
    dispatched.resolve();
  }) } });
  const before = await world.snapshot();
  const pending = world.account.withOperation(world.context(controller.signal), identityAndPermissions);
  await dispatched.promise;
  controller.abort();
  await aborted.promise;
  expect((await failure(pending)).reason).toBe("cancelled");
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
  expect(await world.snapshot()).toBe(before);
  expect(world.graph.calls.length).toBe(1);
});

test("cancelled, expired and closed operations dispatch nothing", async () => {
  const world = await accountWorld(), controller = new AbortController();
  controller.abort();
  expect((await failure(world.account.withOperation(world.context(controller.signal), identityAndPermissions))).reason).toBe("cancelled");
  expect((await failure(world.account.withOperation({ signal: new AbortController().signal, deadlineAt: T0 }, identityAndPermissions))).reason).toBe("timeout");
  await world.account.close();
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe("cancelled");
  expect(world.graph.calls).toEqual([]);
});

test("the deterministic overall deadline gates the next request and success", async () => {
  const world = await accountWorld();
  const result = await failure(world.account.withOperation(world.context(), async operation => {
    await operation.result(await operation.http.identity());
    world.clock.now += 20000;
    return operation.result(await operation.http.permissions());
  }));
  expect(result.reason).toBe("timeout");
  expect(world.graph.calls.map(call => call.path)).toEqual(["/v1.0/me"]);
});

test.each([
  { intent: "refresh", elapsed: 34500, callerBudget: 120000, expected: "ok" },
  { intent: "read", elapsed: 34500, callerBudget: 120000, expected: "timeout" },
  { intent: "read", elapsed: 20000, callerBudget: 120000, expected: "timeout" },
  { intent: "refresh", elapsed: 60000, callerBudget: 120000, expected: "timeout" },
  { intent: "refresh", elapsed: 20000, callerBudget: 20000, expected: "timeout" },
] as const)("purpose budget $intent at $elapsed ms respects caller $callerBudget ms", async ({ intent, elapsed, callerBudget, expected }) => {
  const world = await accountWorld(), before = await world.snapshot();
  const pending = world.account.withOperation({ signal: new AbortController().signal, deadlineAt: T0 + callerBudget }, async operation => {
    await identityAndPermissions(operation);
    world.clock.now += elapsed;
    return operation.result(await operation.http.post("101"));
  }, intent);
  if (expected === "ok") {
    expect((await pending).id).toBe("101");
    expect(world.graph.calls.map(call => call.path)).toEqual(["/v1.0/me", "/v1.0/debug_token", "/v1.0/101"]);
  } else {
    expect((await failure(pending)).reason).toBe("timeout");
    expect(world.graph.calls.map(call => call.path)).toEqual(["/v1.0/me", "/v1.0/debug_token"]);
  }
  expect(await world.snapshot()).toBe(before);
  expect(world.graph.effects()).toEqual([]);
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
});

test("read success preserves unresolved intent bytes without granting a replay", async () => {
  const world = await accountWorld();
  await world.writeJournal({ ...world.journal, updatedAt: T0, entries: [{
    source: "inbound", targetUsername: "other", postId: "701", attemptedAt: T0 - 1000, status: "uncertain",
    actions: { follow: "uncertain", like: "pending", repost: "pending" },
  }] });
  const before = await world.snapshot();
  await world.account.withOperation(world.context(), identityAndPermissions);
  expect(await world.snapshot()).toBe(before);
  expect(world.graph.effects()).toEqual([]);
});

test("close cancels active work, waits for cleanup and rejects concurrent work as busy", async () => {
  const dispatched = Promise.withResolvers<void>();
  const world = await accountWorld({ graph: { respond: request => new Promise<Response>((_resolve, reject) => {
    request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
    dispatched.resolve();
  }) } });
  const pending = world.account.withOperation(world.context(), identityAndPermissions);
  await dispatched.promise;
  expect((await failure(world.account.withOperation(world.context(), identityAndPermissions))).reason).toBe("busy");
  await world.account.close();
  expect((await failure(pending)).reason).toBe("cancelled");
  expect(await world.store.lock()).toBe(true);
  await world.store.unlock();
});

test.each(["redirect", "network", "wrong identity"] as const)("%s provider responses are bounded sanitized failures", async kind => {
  const world = await accountWorld({ graph: {
    respond: () => {
      if (kind === "redirect") return new Response(SECRET, { status: 302, headers: { location: "https://attacker.invalid/" } });
      if (kind === "network") throw new TypeError(SECRET);
      return json({ id: "7002", username: ACCOUNT.username });
    },
  } });
  const result = await failure(world.account.withOperation(world.context(), identityAndPermissions));
  expect(result.reason).toBe(kind === "redirect" ? "invalid_response" : kind === "network" ? "network" : "account_mismatch");
  expect(JSON.stringify(result)).not.toContain(SECRET);
  expect(world.graph.calls.length).toBe(1);
});
