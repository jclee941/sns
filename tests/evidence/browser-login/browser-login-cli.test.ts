import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import type { ThreadsBrowser } from "../../../src/engagement/browser";
import { runBrowserLoginCli } from "../../../src/engagement/browser-login-cli";
import type { BrowserLoginOptions, BrowserLoginResult } from "../../../src/engagement/browser-login";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const directories: string[] = [];
const saved = { ...process.env };
beforeEach(() => {
  for (const key of ["SNS_EUNJI_AUTO_LOGIN_ENABLED", "SNS_OPERATION_MODE", "SNS_WRITES_PAUSED", "SNS_REACTOR_RETURNS_ENABLED"]) delete process.env[key];
});
afterEach(async () => {
  process.env = { ...saved };
  for (const dir of directories.splice(0)) await removeTempDir(dir);
});

test("an expired Eunji session resumes an unrelated permitted exchange when protected-file preflight is enabled", async () => {
  // Given: explicit file grants, a definite expired session, and an unrelated inbound actor.
  const dir = await createTempDir("login-cli-");
  directories.push(dir);
  const path = join(dir, "operational.env");
  await writeFile(path, [
    "SNS_PERSONA=eunji", "THREADS_USERNAME=demo_acct", "THREADS_USER_ID=7001",
    "SNS_BROWSER_ACCOUNT_ID=9001", "SNS_REACTOR_RETURNS_ENABLED=true",
    "SNS_EUNJI_AUTO_LOGIN_ENABLED=true", "SNS_EUNJI_LOGIN_INPUT_REVISION=1",
    "SNS_EUNJI_LOGIN_USERNAME=synthetic-user", "SNS_EUNJI_LOGIN_PASSWORD=synthetic-password",
  ].join("\n"), { mode: 0o600 });
  const calls: string[] = [];
  let authenticated = false;
  const candidate = { id: "8001", username: "alice", text: "오늘도 스하리 같이 해요", permalink: "https://www.threads.com/@alice/post/A1",
    evidence: { publishedAt: 1793060000000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } };
  const unsupported = async () => ({ status: "blocked", reason: "missing_data", detail: "unused" } as const);
  const browser: ThreadsBrowser = {
    identity: async () => authenticated ? { status: "ok", value: "demo_acct" } :
      { status: "blocked", reason: "identity_mismatch", detail: "login_needed" },
    activityCards: async () => ({ status: "ok", value: { cards: 1, ignored: [],
      items: [{ kind: "like", actor: "alice", parentPath: "/@demo_acct/post/O1", cardAt: 1793063999000, others: 0 }] } }),
    reactionEvidence: async () => ({ status: "ok", value: { source: "threads-activity-card", kind: "like", actor: "alice",
      cardAt: 1793063999000, parentId: "5001", parentPermalink: "https://www.threads.com/@demo_acct/post/O1" } }),
    latestPost: async () => ({ status: "ok", value: candidate }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: async () => { calls.push("follow"); return { status: "done" }; },
    like: async () => { calls.push("like"); return { status: "done" }; },
    repost: async () => { calls.push("repost"); return { status: "done" }; },
    discover: unsupported, inboundAuthors: unsupported, replyCards: unsupported, commenterProof: unsupported,
    incomingComment: unsupported, replyToComment: unsupported, reply: unsupported,
    close: async () => { calls.push("close"); },
  };
  const ports = {
    environment: () => readEnv(path), envPath: path, dataDir: dir, now: () => 1793064000000,
    login: async () => { calls.push("login"); authenticated = true; return { status: "ready" } as const; },
    browser: async (options: { readonly expectedBrowserId?: string }) => {
      expect(options.expectedBrowserId).toBe("9001"); calls.push("browser"); return browser;
    },
  };
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    // When: the existing permitted CLI executes its browser-only exchange.
    const code = await runReciprocityCli(["run", "--execute", "--browser-only", "--reactors-only"], ports);
    // Then: authentication precedes the unrelated exchange and permits only its normal effects.
    expect(code).toBe(0);
    expect(calls).toEqual(["login", "browser", "follow", "like", "repost", "close"]);
  } finally { log.mockRestore(); }
});

const ARGS = ["run", "--execute", "--browser-only", "--reactors-only"];
const BASE = { SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: "7001",
  SNS_BROWSER_ACCOUNT_ID: "9001", SNS_EUNJI_LOGIN_INPUT_REVISION: "1",
  SNS_EUNJI_AUTO_LOGIN_ENABLED: "true", SNS_REACTOR_RETURNS_ENABLED: "true" };
async function invoke(file: Readonly<Record<string, string>>, argv: readonly string[] = ARGS,
  auth: BrowserLoginResult = { status: "needs_input", reason: "credentials" }) {
  const dir = await createTempDir("login-gates-"); directories.push(dir);
  const path = join(dir, "operational.env"), calls: string[] = [];
  await writeFile(path, Object.entries(file).map(([key, value]) => `${key}=${value}`).join("\n"), { mode: 0o600 });
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  const ports = { dataDir: dir, envPath: path, environment: () => readEnv(path), now: () => 1000,
    login: async (_options: BrowserLoginOptions) => { calls.push("login"); return auth; },
    browser: async (): Promise<ThreadsBrowser> => { calls.push("browser"); throw new TypeError("fixture stops at handoff"); },
  };
  try {
    const code = await runReciprocityCli(argv, ports);
    const out: unknown = JSON.parse(String(log.mock.calls[log.mock.calls.length - 1]?.[0]));
    return { code, out, calls, dir, ports };
  } finally { log.mockRestore(); }
}
test.each([
  [{ SNS_REACTOR_RETURNS_ENABLED: "false" }, { status: "paused", reason: "owner_review_required" }],
  [{ SNS_WRITES_PAUSED_REASON: "provider_restriction" }, { status: "paused" }],
  [{ SNS_WRITES_PAUSED: "true" }, { status: "paused" }],
  [{ SNS_ENGAGEMENT_RETRY_AT: "2000" }, { status: "wait", reason: "cooldown", retryAt: 2000 }],
] as const)("existing gate %j precedes login and effect construction", async (override, expected) => {
  // Given: an enabled file and a stronger existing gate.
  // When: the real runner evaluates its workflow.
  const result = await invoke({ ...BASE, ...override });
  // Then: neither auth nor the effect browser is reached.
  expect(result.out).toEqual(expected); expect(result.calls).toEqual([]);
});
test("a known API-access hold is preserved and only ready authentication reaches browser construction", async () => {
  // Given: the existing narrow browser exception, not a cleared hold.
  const file = { ...BASE, SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" };
  // When: auth requires input.
  const result = await invoke(file);
  // Then: the effect browser is not constructed and the protected operational file retains its hold.
  expect(result.calls).toEqual(["login"]); expect(result.out).toEqual({ status: "needs_input", reason: "credentials" });
  expect(await readEnv(result.ports.envPath)).toMatchObject({ SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" });
});
test.each(["rejected", "unexpected_redirect", "uncertain", "identity_mismatch", "busy"] as const)(
  "non-ready %s prevents every effect-browser handoff", async status => {
    // Given: an allowed workflow but a non-ready auth result.
    // When: the runner invokes preflight.
    const result = await invoke(BASE, ARGS, { status });
    // Then: the outcome is passed through without constructing the effect adapter.
    expect(result.code).toBe(1); expect(result.calls).toEqual(["login"]); expect(result.out).toEqual({ status });
  });
test.each(["disabled", "ambient_only", "ambient_tighten", "dry_run"] as const)("the %s case never performs automatic login", async mode => {
  // Given: only an exact trusted-file grant may enable execution.
  const file = { ...BASE, SNS_EUNJI_AUTO_LOGIN_ENABLED: mode === "disabled" || mode === "ambient_only" ? "false" : "true" };
  if (mode === "ambient_only") process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] = "true";
  if (mode === "ambient_tighten") process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] = "false";
  // When: the runner is invoked.
  const result = await invoke(file, mode === "dry_run" ? ARGS.filter(arg => arg !== "--execute") : ARGS);
  // Then: no auth submission/controller call.
  expect(result.calls).toEqual(["browser"]);
});
test.each(["status", "quarantine"] as const)("%s stays auth-transport-free with auto-login enabled", async command => {
  // Given: enabled auth configuration.
  // When: the observation/local-policy surface is used.
  const result = await invoke(BASE, command === "status" ? ["status"] : ["quarantine", "--expect", "8001"]);
  // Then: it never invokes the auth or effect transport.
  expect(result.calls).toEqual([]);
});
test("unresolved history precedes preflight without changing its unknown effects", async () => {
  // Given: a real unknown inbound effect in the same durable store.
  const initial = await invoke(BASE, ["status"]), path = join(initial.dir, "reciprocity-7001.json");
  const history = { version: 1, accountId: "7001", updatedAt: 100, entries: [{ source: "inbound", postId: "8001",
    targetUsername: "alice", attemptedAt: 100, status: "uncertain", actions: { follow: "done", like: "uncertain", repost: "pending" } }] };
  await writeFile(path, JSON.stringify(history));
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    // When: the permitted worker runs.
    expect(await runReciprocityCli(ARGS, initial.ports)).toBe(1);
    // Then: no login is called and no journal bytes change.
    expect(initial.calls).toEqual([]); expect(await Bun.file(path).json()).toEqual(history);
    expect(JSON.parse(String(log.mock.calls[log.mock.calls.length - 1]?.[0]))).toMatchObject({ status: "unresolved" });
  } finally { log.mockRestore(); }
});
test("a missing web binding fails before auth or effect transport", async () => {
  // Given: enabled auth without the independent web ID.
  // When: the trusted web binding is missing.
  const result = await invoke({ ...BASE, SNS_BROWSER_ACCOUNT_ID: "" });
  // Then: the app ID is never substituted.
  expect(result.calls).toEqual([]); expect(result.out).toEqual({ status: "error", reason: "binding" });
});
test("only the existing all-interactions comment-first exception may reach auth with unresolved history", async () => {
  // Given: the exact supported never-dispatched bundle, not a broad unresolved-history exemption.
  const fixture = await invoke(BASE, ["status"]), path = join(fixture.dir, "reciprocity-7001.json");
  const history = { version: 1, accountId: "7001", updatedAt: 100, entries: [{ source: "discovery", postId: "8001",
    targetUsername: "alice", attemptedAt: 100, status: "uncertain", order: "comment-first", comment: { status: "uncertain", text: "스하리~" },
    actions: { follow: "pending", like: "pending", repost: "pending" } }] };
  await writeFile(path, JSON.stringify(history));
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    // When: the special workflow evaluates its existing exception.
    const code = await runReciprocityCli(["run", "--execute", "--browser-only", "--all-interactions"], fixture.ports);
    // Then: auth is reached but non-ready auth still stops before any readback/effect and preserves the unknown journal.
    expect(code).toBe(1); expect(fixture.calls).toEqual(["login"]); expect(await Bun.file(path).json()).toEqual(history);
  } finally { log.mockRestore(); }
});
test("Jieun skips auto-login and the explicit auth CLI rejects its separate namespace", async () => {
  // Given: a valid independent persona configuration with an irrelevant Eunji flag.
  const result = await invoke({ ...BASE, SNS_PERSONA: "jieun", THREADS_USERNAME: "separate_actor",
    SNS_JIEUN_THREADS_USERNAME: "separate_actor", THREADS_USER_ID: "7002" });
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  try {
    // When: both worker and explicit login entrypoint are considered.
    const code = await runBrowserLoginCli(["ensure", "--execute"], result.ports);
    // Then: the worker never uses Eunji auth, and the explicit CLI rejects before transport.
    expect(result.calls).toEqual(["browser"]); expect(code).toBe(1);
    expect(JSON.parse(String(log.mock.calls[log.mock.calls.length - 1]?.[0]))).toEqual({ status: "error", reason: "eunji_only" });
  } finally { log.mockRestore(); }
});
test.each([["status", false], ["ensure", false], ["ensure", true]] as const)(
  "explicit auth CLI %s execute=%s never invents execution intent", async (command, execute) => {
    // Given: a trusted file, real state paths and a recording auth port.
    const fixture = await invoke(BASE, ["status"]), seen: boolean[] = [];
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // When: the actual CLI entrypoint runs.
      const code = await runBrowserLoginCli([command, ...(execute ? ["--execute"] : [])], { ...fixture.ports,
        login: async options => { seen.push(options.execute); return { status: "ready" }; } });
      // Then: only an explicit ensure with execution may submit.
      expect(code).toBe(0); expect(seen).toEqual(command === "ensure" && !execute ? [] : [execute]);
    } finally { log.mockRestore(); }
  });
