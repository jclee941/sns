import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readFailureScope, type ThreadsBrowser } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
/** Navigation retries wait through the injected delay; these cases assert outcomes, not timing. */
const noDelay = async () => {};
import type { NativeApiContext, NativeApiReader } from "../../../src/engagement/native-api-types";
import { resumeCommentFirst } from "../../../src/engagement/reciprocity-browser";
import { runAllInteractions, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, INBOUND_RECOVERY_BACKOFF } from "../../../src/engagement/reciprocity-journal";
import { sanitizeDiagnostic } from "../../../src/runtime/job-outcomes";
import { account, connection, harness, media, now, user } from "./read-fixture";

const permalink = "https://www.threads.com/@owner/post/BB";
const path = new URL(permalink).pathname;
const input = { parentUsername: "actor", parentId: "964", text: "hello", since: now - 200_000, permalink };
const pending = { source: "discovery", targetUsername: "actor", targetWebId: "200", postId: "964",
  attemptedAt: now - 100_000, order: "comment-first", status: "uncertain",
  comment: { status: "done", text: "hello", permalink },
  // The like is the open frontier: a follow-frontier bundle is settled by a profile read instead of the receipt readback.
  actions: { follow: "done", like: "uncertain", repost: "pending" } } as const;

function reader(failedIdentity = false) {
  const h = harness({ redirects: { [path]: "/unavailable", ...(failedIdentity ? { "/@owner": "/challenge" } : {}) } });
  return { h, waits: [] as (number | undefined)[], reader: createNativeApiReader(h.context, undefined, noDelay) };
}
/** The first page read is a provider rejection carrying extra private fields; later reads answer as the own-identity read. */
function rejectedReader(identity: "ok" | "failed" | "rate_limit" | "rejected", first: unknown = rejectedFailure()) {
  const navigations: string[] = [], waits: (number | undefined)[] = [];
  let evaluations = 0;
  const later = identity === "ok" ? { status: "ok", value: { username: account.username } }
    : identity === "rate_limit" ? { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", retryAt: now + 60_000, scope: "instance" }
    : identity === "rejected" ? rejectedFailure()
    : { status: "blocked", reason: "missing_data", detail: "native_read_viewer_unavailable", scope: "instance" };
  const context = { account, now: () => now, uncertain: new Set<string>(),
    run: async <T>(work: () => Promise<T>) => work(),
    navigate: async (path: string) => { navigations.push(path); },
    onRateLimit: async (at: number | undefined) => { waits.push(at); },
    page: { evaluate: async () => ++evaluations === 1 ? first : later },
  } as unknown as NativeApiContext;
  return { h: { navigations }, waits, reader: createNativeApiReader(context, undefined, noDelay) };
}
const rejectedFailure = () => ({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected", scope: "instance",
  providerDiagnostic: { category: "graphql_errors", code: 1, errorSubcode: 2, status: 400, statusCode: 400, httpStatus: 400,
    message: "PRIVATE_TEXT https://private.invalid/x token=SECRET", url: "https://private.invalid/y", category2: "x" } });
function capture() {
  const lines: Record<string, unknown>[] = [];
  const spy = spyOn(console, "error").mockImplementation((value: unknown) => { lines.push(JSON.parse(String(value))); });
  onTestFinished(() => spy.mockRestore());
  return lines;
}
async function fixture(failedIdentity = false, f: { h: { navigations: string[] }; waits: (number | undefined)[]; reader: NativeApiReader } = reader(failedIdentity)) {
  const dir = await createTempDir("persisted-reply-navigation-");
  onTestFinished(() => removeTempDir(dir));
  const file = join(dir, "reciprocity-7001.json");
  await writeFile(file, JSON.stringify({ version: 1, accountId: "7001", updatedAt: now - 1, entries: [pending] }));
  const store = () => createReciprocityStore(dir, "7001");
  const calls: string[] = [];
  const forbidden = async (): Promise<never> => { throw new Error("unexpected effect"); };
  const browser: ThreadsBrowser = { ...f.reader.port, close: async () => {},
    plan: forbidden, planRepost: forbidden, follow: forbidden, like: forbidden, repost: forbidden, reply: forbidden,
    replyToComment: forbidden,
    planFollowBack: forbidden, followBack: forbidden,
    followers: async () => { calls.push("followers"); return { status: "ok", value: {
      ownerId: account.webId, ownerUsername: account.username, members: [], complete: true, pages: 1, malformed: 0 } }; },
    activityCards: async () => { calls.push("activity"); return { status: "ok", value: { cards: 0, items: [], ignored: [] } }; },
  };
  let clock = now;
  return { ...f, store, browser, calls, file, setClock: (at: number) => { clock = at; },
    ports: () => ({ browser, store: store(), owner: account.username, now: () => clock }) };
}

test("exact receipt navigation failure proves fresh identity and releases only its target stop", async () => {
  const lines = capture(), f = reader();
  const failure = await f.reader.port.persistedReply(input);
  expect(failure).toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_read_navigation" });
  if (failure.status !== "blocked") throw new Error("expected blocked receipt");
  expect(readFailureScope(failure)).toBe("target");
  expect(f.h.navigations).toEqual([path, path, "/@owner"]);
  expect(await f.reader.port.identity()).toEqual({ status: "ok", value: account.username });
  expect(lines).toEqual([{ event: "native_read_navigation_diagnostic", mode: "post", readKind: "owner_thread",
    stage: "readiness", expectedRoute: "post", observedRoute: "other", documentChanged: false,
    navigationRetried: true, freshIdentity: "ok" }]);
});

test("failed fresh identity preserves a global stop without further reads", async () => {
  const lines = capture(), f = reader(true);
  const failure = await f.reader.port.persistedReply(input);
  expect(failure.status).toBe("blocked");
  if (failure.status !== "blocked") throw new Error("expected blocked identity");
  expect(readFailureScope(failure)).toBe("instance");
  // The receipt navigation and the fresh own-identity navigation each retry once before failing.
  expect(f.h.navigations).toEqual([path, path, "/@owner", "/@owner"]);
  expect(await f.reader.port.identity()).toEqual(failure);
  expect(f.h.navigations).toEqual([path, path, "/@owner", "/@owner"]);
  expect(lines.filter(line => line.event === "native_read_navigation_diagnostic")).toEqual([
    { event: "native_read_navigation_diagnostic", mode: "identity", readKind: "own_identity",
      stage: "readiness", expectedRoute: "profile", observedRoute: "challenge", documentChanged: false,
      navigationRetried: true, freshIdentity: "not_attempted" },
    { event: "native_read_navigation_diagnostic", mode: "post", readKind: "owner_thread",
      stage: "readiness", expectedRoute: "post", observedRoute: "other", documentChanged: false,
      navigationRetried: true, freshIdentity: "navigation" },
  ]);
});

test.each([
  { reason: "rate_limit", detail: "native_read_provider_wait", retryAt: now + 60_000 },
  { reason: "identity_mismatch", detail: "native_read_viewer" },
  { reason: "missing_data", detail: "native_read_viewer_unavailable" },
] as const)("fresh identity $reason stays global and never releases the instance", async failure => {
  const navigations: string[] = [], waits: (number | undefined)[] = [];
  let evaluations = 0;
  const context = { account, now: () => now, uncertain: new Set<string>(),
    run: async <T>(work: () => Promise<T>) => work(),
    navigate: async (path: string) => { navigations.push(path); },
    onRateLimit: async (at: number | undefined) => { waits.push(at); },
    page: { evaluate: async () => ++evaluations <= 2
      ? { status: "blocked", reason: "missing_data", detail: "native_read_navigation", scope: "instance" }
      : { status: "blocked", ...failure, scope: "instance" } },
  } as unknown as NativeApiContext;
  const reader = createNativeApiReader(context, undefined, noDelay);
  const result = await reader.port.persistedReply(input);
  expect(result).toMatchObject({ status: "blocked", ...failure });
  if (result.status !== "blocked") throw new Error("expected global stop");
  expect(readFailureScope(result)).toBe("instance");
  expect(await reader.port.identity()).toEqual(result);
  // Only a missing viewer is a transient miss that re-navigates once before the stop latches.
  expect(navigations).toEqual(failure.detail === "native_read_viewer_unavailable" ? [path, path, "/@owner", "/@owner"] : [path, path, "/@owner"]);
  expect(waits).toEqual(failure.reason === "rate_limit" ? [failure.retryAt] : []);
});

test("failed identity stops the exchange run without a deferral or independent work", async () => {
  const f = await fixture(true), before = await readFile(f.file, "utf8");
  const result = await runAllInteractions({ owner: account.username, persona: "eunji", queries: [],
    limit: 10, execute: true, invitations: false }, f.ports());
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", stage: "preflight" } });
  expect(f.calls).toEqual([]);
  expect(await readFile(f.file, "utf8")).toBe(before);
});

test("healthy identity defers the receipt and permits independent exchange reads", async () => {
  const f = await fixture(), before = JSON.stringify((await f.store().read()).entries);
  const result = await runAllInteractions({ owner: account.username, persona: "eunji", queries: [],
    limit: 10, execute: true, invitations: false }, f.ports());
  expect(result.code).toBe(0);
  expect(f.calls).toContain("followers");
  expect(f.calls).toContain("activity");
  const state = await f.store().read();
  expect(JSON.stringify(state.entries)).toBe(before);
  expect(state.persistedReplyDeferrals).toEqual([{ postId: pending.postId, attemptedAt: pending.attemptedAt,
    targetUsername: pending.targetUsername, failedAt: now, failures: 1, retryAt: now + INBOUND_RECOVERY_BACKOFF[0] }]);
});

test.each([
  ["partial media", {}, "target"],
  ["nested item media", { path: ["media", "text_post_app_info", "direct_replies", "edges", 0, "node", "attachment"] }, "target"],
  ["rate limit", { extensions: { code: 1675004, retry_after: 45 } }, "instance"],
  ["HTTP 429", { extensions: { http_status: 429, retry_after: 45 } }, "instance"],
  ["auth code", { extensions: { code: 190 } }, "instance"],
  ["checkpoint", { message: "Checkpoint required" }, "instance"],
  ["mixed paths", { extraError: { path: ["viewer"], message: "Resolver failed" } }, "instance"],
  ["target media field without data", { noData: true }, "target"],
] as const)("engagement recovery scopes %s without replaying an uncertain comment", async (name, overrides, scope) => {
  for (const route of ["exchange", "invitations"] as const) {
    const lines = capture();
    const root = media(), rootPath = `/@actor/post/${root.code}`;
    const { noData, extraError, ...error } = overrides as { noData?: boolean; extraError?: object };
    const h = harness({ byPath: { "/@actor": [user()], [rootPath]: [root] }, payloads: {
      BarcelonaProfileThreadsTabDirectQuery: [{ data: {
        xdt_text_app_user: { id: root.user.pk }, mediaData: connection([{ thread_items: [{ post: root }] }]),
      } }],
      BarcelonaPostPageDirectRepliesRefetchQuery: [{
        data: noData ? null : { media: { id: root.id, text_post_app_info: { direct_replies: connection([]) } } },
        errors: [{ severity: "ERROR", path: ["media"], message: "Resolver failed for private text", ...error },
          ...(extraError ? [extraError] : [])],
      }],
    } });
    const f = await fixture(false, { h, waits: h.waits, reader: createNativeApiReader(h.context) });
    const { order: _order, ...entry } = pending;
    const before = JSON.stringify({ version: 1, accountId: "7001", updatedAt: now - 1, entries: [{
      ...entry, postId: root.fbid, comment: { status: "uncertain", text: "hello" },
      actions: { follow: "done", like: "done", repost: "done" },
    }] });
    await writeFile(f.file, before);
    const discovered: string[] = [], ports = f.ports();
    const options = { owner: account.username, persona: "eunji", queries: ["independent"], limit: 10,
      execute: true, invitations: true } as const;
    const run = route === "exchange" ? runAllInteractions : runInvitationFirst;
    const result = await run(options, { ...ports, browser: { ...ports.browser,
      discover: async query => { discovered.push(query); return { status: "ok", value: [] }; },
    } });
    expect(result.code).toBe(scope === "target" ? 0 : 1);
    if (noData) {
      const state = await f.store().read();
      expect(state.entries).toEqual(JSON.parse(before).entries);
      expect(state.persistedReplyDeferrals).toMatchObject([{ postId: root.fbid, failures: 1,
        retryAt: now + INBOUND_RECOVERY_BACKOFF[0] }]);
      expect(await run(options, { ...ports, browser: { ...ports.browser,
        discover: async () => ({ status: "ok", value: [] }) } })).toMatchObject({ code: 0 });
    } else if (name === "rate limit" || name === "HTTP 429") {
      // 2026-11-25 ("스킵하기해 저런건"): this run honours the wait, and the record backs off so later runs skip it.
      const state = await f.store().read();
      expect(state.entries).toEqual(JSON.parse(before).entries);
      expect(state.persistedReplyDeferrals).toMatchObject([{ postId: root.fbid, failures: 1,
        retryAt: now + INBOUND_RECOVERY_BACKOFF[0] }]);
    } else expect(await readFile(f.file, "utf8")).toBe(before);
    expect(h.executions.map(e => e.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery", "BarcelonaPostPageDirectRepliesRefetchQuery"]);
    if (noData) {
      expect(discovered).toEqual(["independent"]);
      expect(lines).toContainEqual(expect.objectContaining({ event: "native_read_provider_rejected_diagnostic",
        mode: "replies", scope: "target", stop: "field", pathHead: "media" }));
    } else if (scope === "target") {
      expect(discovered).toEqual(["independent"]);
      expect(lines).toContainEqual(expect.objectContaining({ event: "native_read_partial_item_skipped", mode: "replies",
        scope, category: "graphql_errors", errors: 1, dataPresent: true, severity: "error", pathHead: "media" }));
      expect(lines.map(sanitizeDiagnostic)).toContainEqual({ event: "native_read_partial_item_skipped", mode: "replies",
        scope, errors: 1, dataPresent: true, severity: "error", pathHead: "media" });
      expect(await f.reader.port.identity()).toMatchObject({ status: "ok" });
    } else {
      expect(discovered).toEqual([]);
      const rate = name === "rate limit" || name === "HTTP 429";
      const identity = await f.reader.port.identity();
      expect(identity).toMatchObject({ status: "blocked", reason: rate ? "rate_limit" : "browser_error" });
      if (identity.status === "blocked") expect(readFailureScope(identity)).toBe("instance");
      expect(h.waits).toEqual(rate ? [now + 45_000] : []);
    }
    expect(JSON.stringify(lines)).not.toContain("private text");
  }
});

test.each([
  ["feed field rejection", { path: ["mediaData", "page_info"] }, "target"],
  ["feed restriction", { path: ["mediaData", "page_info"], message: "Please wait a few minutes" }, "instance"],
  ["feed auth code", { path: ["mediaData"], extensions: { code: 190 } }, "instance"],
] as const)("exchange recovery scopes a %s on another user's feed without replaying an uncertain comment", async (_name, error, scope) => {
  const lines = capture();
  const root = media();
  const h = harness({ byPath: { "/@actor": [user()] }, payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [{ data: {
      xdt_text_app_user: { id: root.user.pk }, mediaData: connection([{ thread_items: [{ post: root }] }]),
    }, errors: [{ severity: "ERROR", message: "Resolver failed for private text", ...error }] }],
  } });
  const f = await fixture(false, { h, waits: h.waits, reader: createNativeApiReader(h.context) });
  const { order: _order, ...entry } = pending;
  const before = JSON.stringify({ version: 1, accountId: "7001", updatedAt: now - 1, entries: [{
    ...entry, postId: root.fbid, comment: { status: "uncertain", text: "hello" },
    actions: { follow: "done", like: "done", repost: "done" },
  }] });
  await writeFile(f.file, before);
  const discovered: string[] = [], ports = f.ports();
  const result = await runAllInteractions({ owner: account.username, persona: "eunji", queries: ["independent"], limit: 10,
    execute: true, invitations: true }, { ...ports, browser: { ...ports.browser,
    discover: async query => { discovered.push(query); return { status: "ok", value: [] }; },
  } });
  expect(result.code).toBe(scope === "target" ? 0 : 1);
  expect((await f.store().read()).entries).toEqual(JSON.parse(before).entries);
  expect(h.executions.map(e => e.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery"]);
  const stop = scope === "target" ? "field" : "provider";
  expect(lines).toContainEqual(expect.objectContaining({ event: "native_read_provider_rejected_diagnostic", mode: "posts", scope,
    category: "graphql_errors", errors: 1, dataPresent: true, severity: "error", pathHead: "mediaData", stop }));
  expect(lines.map(sanitizeDiagnostic)).toContainEqual({ event: "native_read_provider_rejected_diagnostic",
    category: "graphql_errors", ...(_name === "feed auth code" ? { code: 190 } : {}), errors: 1, dataPresent: true, severity: "error", stop });
  if (scope === "target") {
    expect(discovered).toEqual(["independent"]);
    expect(await f.reader.port.identity()).toMatchObject({ status: "ok" });
  } else {
    expect(discovered).toEqual([]);
    const identity = await f.reader.port.identity();
    expect(identity).toMatchObject({ status: "blocked", reason: "browser_error" });
    if (identity.status === "blocked") expect(readFailureScope(identity)).toBe("instance");
  }
  expect(JSON.stringify(lines)).not.toContain("private text");
});

test("receipt backoff persists across stores, expires exactly and caps at seven days without changing pending bytes", async () => {
  const f = await fixture(), before = JSON.stringify((await f.store().read()).entries);
  for (let attempt = 0; attempt < INBOUND_RECOVERY_BACKOFF.length + 2; attempt++) {
    expect(await resumeCommentFirst(f.ports())).toBeNull();
    const state = await f.store().read(), last = state.persistedReplyDeferrals!.at(-1)!;
    expect(state.persistedReplyDeferrals).toHaveLength(attempt + 1);
    expect(last.failures).toBe(Math.min(attempt + 1, INBOUND_RECOVERY_BACKOFF.length));
    expect(last.retryAt - last.failedAt).toBe(INBOUND_RECOVERY_BACKOFF[Math.min(attempt, INBOUND_RECOVERY_BACKOFF.length - 1)]!);
    expect(JSON.stringify(state.entries)).toBe(before);
    const reads = f.h.navigations.length, bytes = await readFile(f.file, "utf8");
    f.setClock(last.retryAt - 1);
    expect(await resumeCommentFirst(f.ports())).toBeNull();
    expect(f.h.navigations).toHaveLength(reads);
    expect(await readFile(f.file, "utf8")).toBe(bytes);
    f.setClock(last.retryAt);
  }
});

test("receipt deferral history cannot be removed or rewritten and durable write failures retain the lock", async () => {
  const f = await fixture();
  await resumeCommentFirst(f.ports());
  const store = f.store(), state = await store.read();
  expect(await store.lock()).toBe(true);
  try {
    await expect(store.save({ ...state, persistedReplyDeferrals: [] })).rejects.toThrow();
    await expect(store.save({ ...state, persistedReplyDeferrals: state.persistedReplyDeferrals!.map(row =>
      ({ ...row, failedAt: row.failedAt + 1, retryAt: row.retryAt + 1 })) })).rejects.toThrow();
  } finally { await store.unlock(); }
  f.setClock(state.persistedReplyDeferrals![0]!.retryAt);
  const before = await readFile(f.file, "utf8");
  await expect(resumeCommentFirst({ ...f.ports(), store: { ...store,
    save: async () => { throw new Error("durable write failed"); } } })).rejects.toThrow("durable write failed");
  expect(await f.store().lock()).toBe(false);
  expect(await readFile(f.file, "utf8")).toBe(before);
  await store.unlock();
});

test("a rejected exact receipt with a healthy fresh identity defers only the receipt and logs only numeric fields", async () => {
  const lines = capture(), f = rejectedReader("ok");
  const failure = await f.reader.port.persistedReply(input);
  expect(failure).toMatchObject({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" });
  if (failure.status !== "blocked") throw new Error("expected blocked receipt");
  expect(readFailureScope(failure)).toBe("target");
  expect(f.h.navigations).toEqual([path, "/@owner"]);
  expect(lines).toEqual([{ event: "native_read_provider_rejected_diagnostic", mode: "post", scope: "instance",
    category: "graphql_errors", code: 1, errorSubcode: 2, status: 400, statusCode: 400, httpStatus: 400 }]);
  expect(JSON.stringify(lines)).not.toMatch(/private|SECRET|https:|token/i);
});

test("a rejected receipt defers only that target in the exchange run and leaves the pending entry byte-unchanged", async () => {
  const f = await fixture(false, rejectedReader("ok")), before = JSON.stringify((await f.store().read()).entries);
  const result = await runAllInteractions({ owner: account.username, persona: "eunji", queries: [],
    limit: 10, execute: true, invitations: false }, f.ports());
  expect(result.code).toBe(0);
  expect(f.calls).toContain("followers");
  expect(f.calls).toContain("activity");
  const state = await f.store().read();
  expect(JSON.stringify(state.entries)).toBe(before);
  expect(state.persistedReplyDeferrals).toEqual([{ postId: pending.postId, attemptedAt: pending.attemptedAt,
    targetUsername: pending.targetUsername, failedAt: now, failures: 1, retryAt: now + INBOUND_RECOVERY_BACKOFF[0] }]);
  expect(state.inboundRecoveryDeferrals).toBeUndefined();
});

test.each(["failed", "rate_limit", "rejected"] as const)("a rejected receipt with %s fresh identity stays a global stop", async identity => {
  const f = await fixture(false, rejectedReader(identity)), before = await readFile(f.file, "utf8");
  const result = await runAllInteractions({ owner: account.username, persona: "eunji", queries: [],
    limit: 10, execute: true, invitations: false }, f.ports());
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", stage: "preflight" } });
  expect(f.calls).toEqual([]);
  expect(await readFile(f.file, "utf8")).toBe(before);
  expect(f.waits).toEqual(identity === "rate_limit" ? [now + 60_000] : []);
});

test("a receipt rate limit keeps the global provider wait with no identity read and no rejection diagnostic", async () => {
  const lines = capture(), retryAt = now + 90_000;
  const f = rejectedReader("ok", { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", retryAt, scope: "instance" });
  const failure = await f.reader.port.persistedReply(input);
  expect(failure).toMatchObject({ status: "blocked", reason: "rate_limit", retryAt });
  if (failure.status !== "blocked") throw new Error("expected provider wait");
  expect(readFailureScope(failure)).toBe("instance");
  expect(f.h.navigations).toEqual([path]);
  expect(f.waits).toEqual([retryAt]);
  expect(lines.map(line => line["event"])).toEqual(["native_read_provider_wait_diagnostic", "native_persisted_reply_blocked"]);
});

test("a rejected read of another user's profile defers only that target after one fresh identity read", async () => {
  const f = rejectedReader("ok"), failure = await f.reader.profile({ id: "200", username: "actor" });
  if (failure.status !== "blocked") throw new Error("expected blocked profile");
  expect(readFailureScope(failure)).toBe("target");
  expect(f.h.navigations).toEqual(["/@actor", "/@owner"]);
  expect(await f.reader.port.identity()).toEqual({ status: "ok", value: account.username });
});

test("a rejected own-profile read is owner-scoped and stays a global stop without an identity read", async () => {
  const f = rejectedReader("ok"), failure = await f.reader.port.recentOwnPosts();
  if (failure.status !== "blocked") throw new Error("expected blocked own posts");
  expect(readFailureScope(failure)).toBe("instance");
  expect(f.h.navigations).toEqual(["/@owner"]);
  expect(await f.reader.port.identity()).toEqual(failure);
  expect(f.h.navigations).toEqual(["/@owner"]);
});
