import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import type { BrowserLoginResult } from "../../../src/engagement/browser-login";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import type { NativeApiOptions } from "../../../src/engagement/native-api-types";
import { createReciprocityStore, evaluateFollowReturn } from "../../../src/engagement/reciprocity-journal";
import { account, connection, harness, now } from "./read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const owner = "demo_acct";
const env = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
  SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true",
  SNS_OPERATION_MODE: "review", SNS_EUNJI_AUTO_LOGIN_ENABLED: "true", SNS_EUNJI_LOGIN_INPUT_REVISION: "1" };

async function fixture(extra: Readonly<Record<string, string>> = {}, login: BrowserLoginResult = { status: "ready" }) {
  const dataDir = await createTempDir("native-login-");
  onTestFinished(() => removeTempDir(dataDir));
  const output: unknown[] = [], calls: string[] = [], logins: Record<string, unknown>[] = [];
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  const h = harness({ viewer: { id: "100", username: owner }, payloads: {
    BarcelonaFriendshipsFollowersTabQuery: [{ data: { user: { id: "100", followers: connection([]) } } }],
    BarcelonaActivityFeedV2ListPaginationQuery: [{ data: { notifications: connection([]) } }],
    BarcelonaSearchResultsQuery: [{ data: { searchResults: connection([]) } }, { data: { searchResults: connection([]) } }],
  } });
  const forbidden = async (): Promise<never> => { calls.push("secondary"); throw new TypeError("secondary transport"); };
  const envPath = join(dataDir, "runtime.env");
  const ports = {
    environment: async () => ({ ...env, ...extra }), dataDir, envPath, now: () => now,
    browser: forbidden, webApi: forbidden, officialHttp: () => { throw new TypeError("official transport"); },
    login: (async (options: Record<string, unknown>) => { calls.push("login"); logins.push(options); return login; }) as never,
    nativeApi: async (options: NativeApiOptions) => {
      calls.push("native");
      const context = { ...h.context, account: { ...account, username: owner } };
      const reader = createNativeApiReader(context);
      return { ...reader.port, ...reader.persona, ...createNativeApiEffects(context, reader), close: async () => { calls.push("closed"); } };
    },
    writeReply: async () => ({ source: "model" as const, text: "thanks" }),
  };
  return { ports, calls, output, logins, envPath, dataDir };
}

const modes = ["--all-interactions", "--invitation-first", "--followers-only", "--incoming-comments-only"];

test.each(modes)("ready login with %s runs before native creation using the native connection", async mode => {
  const f = await fixture();
  await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports);
  expect(f.calls.slice(0, 2)).toEqual(["login", "native"]);
  expect(f.calls.filter(call => call === "login")).toHaveLength(1);
  expect(f.calls).not.toContain("secondary");
  expect(f.logins).toMatchObject([{ execute: true, dataDir: f.dataDir, cdpUrl: "http://127.0.0.1:9222",
    loaderPath: "/opt/sns-browser/scripts/omowright.mjs",
    config: { accountId: "7001", username: owner, webId: "100", revision: 1, envPath: f.envPath } }]);
});

const unready: readonly BrowserLoginResult[] = [
  { status: "needs_input", reason: "challenge" }, { status: "uncertain" }, { status: "rejected" },
  { status: "identity_mismatch" }, { status: "login_required" }, { status: "unavailable", reason: "browser" },
];
test.each(modes.flatMap(mode => unready.map(result => [mode, result] as const)))(
  "%s returns the login result %j without native creation or social intent", async (mode, result) => {
    const f = await fixture({}, result);
    expect(await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports)).toBe(1);
    expect(f.calls).toEqual(["login"]);
    expect(f.output).toMatchObject([result]);
  });

test.each(modes)("%s without opt-in, with false opt-in, or with ambient tightening never logs in", async mode => {
  for (const extra of [{ SNS_EUNJI_AUTO_LOGIN_ENABLED: "" }, { SNS_EUNJI_AUTO_LOGIN_ENABLED: "false" }]) {
    const f = await fixture(extra);
    await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports);
    expect(f.calls).not.toContain("login");
    expect(f.calls[0]).toBe("native");
  }
  const previous = process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"];
  process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] = "false";
  onTestFinished(() => { if (previous === undefined) delete process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"]; else process.env["SNS_EUNJI_AUTO_LOGIN_ENABLED"] = previous; });
  const f = await fixture();
  await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports);
  expect(f.calls).not.toContain("login");
});

test.each(modes)("%s dry run never logs in", async mode => {
  const f = await fixture();
  await runReciprocityCli(["run", "--native-api", mode], f.ports);
  expect(f.calls).not.toContain("login");
});

test("status never logs in or connects", async () => {
  const f = await fixture();
  expect(await runReciprocityCli(["status"], f.ports)).toBe(0);
  expect(f.calls).toEqual([]);
});

test.each(modes)("%s preserves an open intent without login while independently checking eligible work", async mode => {
  const f = await fixture(), store = createReciprocityStore(f.dataDir, "7001");
  expect(await store.lock()).toBe(true);
  try {
    const plan = evaluateFollowReturn(await store.read(), {
      accountId: "7001", targetId: "200", targetUsername: "actor", followedBy: true,
      observedAt: now - 20, now: now - 10,
    });
    if (plan.status !== "planned") throw new Error("expected follow reservation");
    await store.save(plan.journal);
  } finally { await store.unlock(); }
  const path = join(f.dataDir, "reciprocity-7001.json"), before = await readFile(path, "utf8");
  expect(await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports)).toBe(0);
  expect(f.output).toMatchObject([mode === "--followers-only"
    ? { status: "no_action", pending: [{ targetId: "200", status: "intent" }] }
    : { status: "deferred", reason: "target_pending" }]);
  expect(f.calls).toEqual(["native", "closed"]);
  expect(f.calls).not.toContain("login");
  expect(await readFile(path, "utf8")).toBe(before);
});

const gates: readonly Readonly<Record<string, string>>[] = [
  { SNS_WRITES_PAUSED: "true" },
  { SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" },
  { SNS_REACTOR_RETURNS_ENABLED: "false", SNS_INVITATION_FIRST_ENABLED: "false" },
];
test.each(modes.flatMap(mode => gates.map(gate => [mode, gate] as const)))(
  "%s stops before login at explicit gate %j", async (mode, gate) => {
    const f = await fixture(gate);
    await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports);
    expect(f.calls).toEqual([]);
  });

test.each(["--all-interactions", "--invitation-first", "--followers-only"])(
  "%s under a web hold waits before login or native", async mode => {
    const f = await fixture({ SNS_WEB_RETRY_AT: String(now + 60_000) });
    expect(await runReciprocityCli(["run", "--native-api", mode, "--execute"], f.ports)).toBe(0);
    expect(f.calls).toEqual([]);
    expect(f.output).toMatchObject([{ status: "wait", reason: "cooldown" }]);
  });

test("incoming comments under a web hold skip web login and leave Graph work to the incoming runner", async () => {
  const f = await fixture({ SNS_WEB_RETRY_AT: String(now + 60_000), THREADS_ACCESS_TOKEN: "fixture-token" });
  await runReciprocityCli(["run", "--native-api", "--incoming-comments-only", "--execute"], f.ports);
  expect(f.calls).not.toContain("login");
});
