import { describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ReciprocityCliPorts } from "../../../src/engagement/reciprocity-cli";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import type { BrowserBlocked, BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { createReciprocityStore, type ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { effectFixture } from "./mutation-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const owner = "demo_acct", NOW = 1_800_000_000_000;
const baseEnv = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: "7001",
  SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true",
  SNS_OPERATION_MODE: "review", SNS_EUNJI_AUTO_LOGIN_ENABLED: "true", SNS_EUNJI_LOGIN_INPUT_REVISION: "1" };
const target: BrowserCandidate = { id: "8001", username: "fixture_target", webActorId: "200", text: "스하리 = 반하리 같이 해요",
  permalink: "https://www.threads.com/@fixture_target/post/Fixture1" };
const replyLink = `https://www.threads.com/@${owner}/post/FixtureReply`;
type Live = { following?: boolean; liked?: boolean; reposted?: boolean };
type Setup = {
  readonly live?: Live; readonly read?: "blocked" | "foreign"; readonly identity?: "blocked" | "other";
  readonly extraEnv?: Readonly<Record<string, string>>; readonly seedAt?: number;
  readonly seeds?: readonly BrowserCandidate[];
};

/** Load historical comment-first bytes without applying today's new-comment admission policy. */
async function fixture(setup: Setup = {}) {
  const dataDir = await createTempDir("invitation-recovery-");
  onTestFinished(() => removeTempDir(dataDir));
  const calls: string[] = [], output: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  const path = join(dataDir, "reciprocity-7001.json");
  const attemptedAt = setup.seedAt ?? NOW - 1000;
  const entries: readonly ReciprocityEntry[] = (setup.seeds ?? [target]).map(candidate => ({
    source: "discovery", targetUsername: candidate.username, postId: candidate.id, attemptedAt,
    ...(candidate.webActorId === undefined ? {} : { targetWebId: candidate.webActorId }),
    order: "comment-first", status: "uncertain",
    comment: { status: "done", text: "fixture comment", permalink: replyLink },
    actions: { follow: "uncertain", like: "pending", repost: "pending" },
  }));
  await writeFile(path, JSON.stringify({ version: 1, accountId: "7001", updatedAt: attemptedAt, entries }) + "\n",
    { mode: 0o600 });
  const store = createReciprocityStore(dataDir, "7001");
  const never = (name: string) => async (): Promise<never> => { calls.push(name); throw new Error(`forbidden ${name}`); };
  const done = (name: string) => async () => { calls.push(name); return { status: "done" as const }; };
  const browser = {
    identity: async () => { calls.push("identity");
      return setup.identity === "blocked" ? { status: "blocked", reason: "missing_data", detail: "unreadable" }
        : { status: "ok", value: setup.identity === "other" ? "someone_else" : owner }; },
    persistedReply: async () => { calls.push("persistedReply");
      if (setup.read === "blocked") return { status: "blocked", reason: "missing_data", detail: "read_failed" };
      return { status: "ok", value: { permalink: setup.read === "foreign" ? `${replyLink}X` : replyLink,
        parent: { ...target, evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false,
          canReply: true, replied: true, reposted: false, ...(setup.live ?? { following: true, liked: false, reposted: false }) } } } }; },
    like: done("like"), repost: done("repost"),
    follow: never("follow"), reply: never("reply"),
    discover: async () => { calls.push("discover"); return { status: "ok", value: [] }; },
    plan: never("plan"), planRepost: never("planRepost"), latestPost: never("latestPost"),
    inboundAuthors: never("inboundAuthors"), replyCards: never("replyCards"),
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    followers: async () => ({ status: "ok", value: { ownerId: "100", ownerUsername: owner,
      members: [], pages: 1, complete: true, malformed: 0 } }),
    planFollowBack: never("planFollowBack"), followBack: never("followBack"),
    close: async () => { calls.push("closed"); },
  } as unknown as ThreadsBrowser;
  const logins: unknown[] = [];
  const ports = {
    environment: async () => ({ ...baseEnv, ...setup.extraEnv }), dataDir, envPath: join(dataDir, "runtime.env"), now: () => NOW,
    browser: never("secondary"), webApi: never("secondary"), officialHttp: () => { throw new TypeError("official transport"); },
    login: (async (options: unknown) => { calls.push("login"); logins.push(options); return { status: "ready" }; }) as never,
    nativeApi: async () => { calls.push("native"); return browser as unknown as Awaited<ReturnType<NonNullable<ReciprocityCliPorts["nativeApi"]>>>; },
    writeReply: async () => ({ source: "model" as const, text: "thanks" }),
    writeComment: async () => "같이 이야기 나누자",
    personaContext: async () => undefined,
  };
  const run = (...args: string[]) => runReciprocityCli(["run", "--native-api", ...args], ports);
  return { run, ports, browser, calls, output, store, path, bytes: () => readFile(path, "utf8") };
}
const effects = (calls: readonly string[]) => calls.filter(call => ["follow", "reply", "login", "secondary"].includes(call));

test.each([
  { frontier: "requested-only follow", requested: true, canReply: true, replied: false, reason: "native_follow_pending" },
  { frontier: "changed reply permission", requested: false, canReply: false, replied: false, reason: "native_reply_permission" },
  { frontier: "previously posted reply", requested: false, canReply: true, replied: true, reason: "native_reply_permission" },
] as const)("native $frontier blocks a new invitation before reservation or dispatch", async scenario => {
  const f = effectFixture(), root = f.page.root;
  const candidate = { ...root.candidate, text: "스하리~" };
  f.post({ ...root, candidate: { ...candidate, evidence: { ...candidate.evidence,
    canReply: scenario.canReply, replied: scenario.replied } } });
  f.profile({ ...root.user, relation: { followedBy: true, following: false, outgoingRequest: scenario.requested } });
  const dataDir = await createTempDir("invitation-requested-");
  onTestFinished(() => removeTempDir(dataDir));
  const store = createReciprocityStore(dataDir, "7001");
  const result = await runInvitationFirst({ owner: "owner", persona: "eunji", queries: ["스하리"],
    limit: 1, execute: true }, {
    browser: { ...f.reader.port, ...createNativeApiEffects(f.context, f.reader),
      discover: async () => ({ status: "ok", value: [candidate] }), close: async () => undefined },
    store, now: f.context.now,
  });
  expect(result.value).toMatchObject({ status: "no_action", skipped: [{ reason: scenario.reason }] });
  expect((await store.read()).entries).toEqual([]);
  expect(f.page.counts).toEqual({ executeCount: 0, subscribeCount: 0, unsubscribeCount: 0, postCount: 0 });
});

test("native invitation-first settles its uncertain follow from live state and clicks only never-dispatched actions", async () => {
  const f = await fixture();
  expect(await f.run("--invitation-first", "--execute")).toBe(0);
  expect(f.calls).toEqual(["native", "identity", "identity", "persistedReply", "like", "repost", "closed"]);
  expect(effects(f.calls)).toEqual([]);
  const journal = await f.store.read();
  expect(journal.entries).toHaveLength(1);
  expect(journal.entries[0]).toMatchObject({ status: "succeeded", comment: { status: "done", text: "fixture comment", permalink: replyLink },
    actions: { follow: "done", like: "done", repost: "done" } });
  expect(f.output).toMatchObject([{ status: "recorded" }]);
});

test("a live-absent follow stays pending and unclicked without quarantining or dispatching its suffix", async () => {
  const f = await fixture({ live: { following: false, liked: false, reposted: false } });
  const before = await f.bytes();
  expect(await f.run("--invitation-first", "--execute")).toBe(0);
  expect(effects(f.calls)).toEqual([]);
  expect((await f.store.read()).entries[0]).toMatchObject({ status: "uncertain",
    actions: { follow: "uncertain", like: "pending", repost: "pending" } });
  expect(await f.bytes()).toBe(before);
  expect(f.output).toMatchObject([{ status: "deferred", reason: "target_pending" }]);
});

test("a missing live flag keeps the record unknown and unresolved with no effect", async () => {
  const f = await fixture({ live: { liked: false, reposted: false } });
  const before = await f.bytes();
  expect(await f.run("--invitation-first", "--execute")).toBe(0);
  expect(f.output).toMatchObject([{ status: "deferred", reason: "target_pending" }]);
  expect(f.calls).not.toContain("like");
  expect(effects(f.calls)).toEqual([]);
  expect(await f.bytes()).toBe(before);
});

test.each([
  ["failed read", { read: "blocked" as const }, ["--invitation-first", "--execute"]],
  ["foreign reply", { read: "foreign" as const }, ["--invitation-first", "--execute"]],
  ["wrong pinned post", {}, ["--invitation-first", "--execute", "--expect", "9999"]],
  ["unreadable owner", { identity: "blocked" as const }, ["--invitation-first", "--execute"]],
  ["wrong owner", { identity: "other" as const }, ["--invitation-first", "--execute"]],
  ["dry run", {}, ["--invitation-first"]],
  ["clock rollback", { seedAt: NOW + 5000 }, ["--invitation-first", "--execute"]],
  ["discovery clock rollback", { seedAt: NOW + 5000 }, ["--invitation-first", "--discovery-only", "--execute"]],
  ["discovery unreadable owner", { identity: "blocked" as const }, ["--invitation-first", "--discovery-only", "--execute"]],
  ["discovery wrong owner", { identity: "other" as const }, ["--invitation-first", "--discovery-only", "--execute"]],
])("%s retains the journal bytes with no provider effect", async (_name, setup: Setup, args) => {
  const f = await fixture(setup);
  const before = await f.bytes();
  await f.run(...args);
  expect(await f.bytes()).toBe(before);
  expect(f.calls).not.toContain("like");
  expect(f.calls).not.toContain("repost");
  expect(effects(f.calls)).toEqual([]);
});

test("the pinned post that matches the open bundle may resume it; a malformed pin fails before connecting", async () => {
  const ok = await fixture();
  await ok.run("--invitation-first", "--execute", "--expect", "8001");
  expect((await ok.store.read()).entries[0]).toMatchObject({ status: "succeeded" });
  const bad = await fixture(), before = await bad.bytes();
  expect(await bad.run("--invitation-first", "--execute", "--expect", "abc")).toBe(1);
  expect(bad.calls).toEqual([]);
  expect(await bad.bytes()).toBe(before);
});

test.each(["--followers-only", "--incoming-comments-only"])("%s never performs invitation recovery", async mode => {
  const f = await fixture(), before = await f.bytes();
  expect(await f.run(mode, "--execute")).toBe(0);
  expect(f.output).toMatchObject([mode === "--followers-only"
    ? { status: "no_action", pending: [{ postId: "8001", status: "uncertain" }] }
    : { status: "deferred", reason: "target_pending" }]);
  expect(f.calls).toEqual(["native", "identity", "closed"]);
  expect(await f.bytes()).toBe(before);
});

test("explicit web invitation recovery uses exact same-provider proof without selecting another transport", async () => {
  const f = await fixture();
  expect(await runReciprocityCli(["run", "--web-api", "--invitation-first", "--execute"], {
    ...f.ports, webApi: async () => { f.calls.push("web"); return f.browser as never; },
  })).toBe(0);
  expect(f.output).toMatchObject([{ status: "recorded", entry: { status: "succeeded" } }]);
  expect(f.calls).toEqual(["web", "identity", "identity", "persistedReply", "like", "repost", "closed"]);
  expect(f.calls).not.toContain("follow");
});

describe.each([false, true])("invitation gates (discovery-only=%s)", discoveryOnly => {
test.each([
  ["grant", { SNS_INVITATION_FIRST_ENABLED: "false" }],
  ["pause", { SNS_WRITES_PAUSED: "true" }],
  ["restriction hold", { SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" }],
  ["web provider hold", { SNS_WEB_RETRY_AT: String(NOW + 60_000) }],
  ["account retry", { SNS_ENGAGEMENT_RETRY_AT: String(NOW + 60_000) }],
])("%s stops before login, connection or recovery", async (_name, extraEnv) => {
  const f = await fixture({ extraEnv }), before = await f.bytes();
  await f.run("--invitation-first", "--execute", ...(discoveryOnly ? ["--discovery-only"] : []));
  expect(f.calls).toEqual([]);
  expect(await f.bytes()).toBe(before);
});
});

test("allowed recovery never logs in even with trusted auto-login on", async () => {
  const f = await fixture();
  await f.run("--invitation-first", "--execute");
  expect(f.calls).not.toContain("login");
  expect(f.calls.indexOf("identity")).toBeLessThan(f.calls.indexOf("like"));
});

const second: BrowserCandidate = { ...target, id: "8002", username: "pending_other", webActorId: "201",
  permalink: "https://www.threads.com/@pending_other/post/Fixture2" };
test("discovery-only leaves multiple old bundles byte-identical without recovery reads or effects", async () => {
  const f = await fixture({ seeds: [target, second] }), before = await f.bytes();
  expect(await f.run("--invitation-first", "--discovery-only", "--execute")).toBe(0);
  expect(f.calls).toEqual(["native", "identity", "discover", "discover", "closed"]);
  expect(await f.bytes()).toBe(before);
  expect(f.output).toMatchObject([{ status: "deferred", reason: "target_pending" }]);
});

test.each([false, true])("discovery-only excludes pending actors and aliases before independent admission (execute=%s)", async execute => {
  const f = await fixture({ seeds: [target, second] }), before = (await f.store.read()).entries;
  const fresh: BrowserCandidate = { ...target, id: "8003", username: "independent", webActorId: "202",
    permalink: "https://www.threads.com/@independent/post/Fixture3",
    evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } };
  const candidates = [target, second, { ...fresh, username: "renamed", webActorId: "200" },
    { ...fresh, username: "other_alias", webActorId: "201" }, fresh];
  spyOn(f.browser, "discover").mockImplementation(async (_query, _limit, include) => {
    f.calls.push("discover");
    return { status: "ok", value: candidates.filter(candidate => include?.(candidate) ?? true) };
  });
  spyOn(f.browser, "plan").mockResolvedValue({ status: "ok", value: { follow: "ready", like: "ready" } });
  spyOn(f.browser, "planRepost").mockResolvedValue({ status: "ok", value: "ready" });
  spyOn(f.browser, "follow").mockImplementation(async candidate => {
    expect(candidate.id).toBe("8003");
    f.calls.push("follow");
    return { status: "done" };
  });
  spyOn(f.browser, "reply").mockImplementation(async candidate => {
    f.calls.push(`reply:${candidate.id}`);
    expect((await f.store.read()).entries.at(-1)).toMatchObject({ postId: "8003", status: "uncertain",
      comment: { status: "pending" }, actions: { follow: "done", like: "done", repost: "done" } });
    return { status: "uncertain" };
  });
  expect(await runReciprocityCli(["run", "--native-api", "--invitation-first", "--discovery-only",
    ...(execute ? ["--execute"] : [])], { ...f.ports, personaContext: async () => undefined })).toBe(execute ? 1 : 0);
  expect(f.output).toMatchObject([execute ? { status: "recorded", entry: { postId: "8003", status: "uncertain" } } :
    { status: "planned", candidate: { id: "8003" }, limit: null }]);
  expect((await f.store.read()).entries.slice(0, 2)).toEqual([...before]);
  expect(f.calls).toEqual(["native", "identity", "discover",
    ...(execute ? ["follow", "like", "repost", "reply:8003"] : []), "closed"]);
});

const discoveryFailures: readonly BrowserBlocked[] = [
  { status: "blocked", reason: "missing_data", detail: "query_timeout" },
  { status: "blocked", reason: "missing_data", detail: "provider_rejected", nativeScope: "instance" },
  { status: "blocked", reason: "identity_mismatch", detail: "account_changed", nativeScope: "target" },
  { status: "blocked", reason: "rate_limit", detail: "provider_wait", retryAt: NOW + 60_000, nativeScope: "target" },
];
test.each(discoveryFailures.flatMap(failure => (["discover", "latestPost"] as const).map(method => ({ failure, method }))))(
  "discovery-only stops on required $method failure $failure.detail without changing old attempts", async ({ failure, method }) => {
    const { webActorId: _webActorId, ...unknownActor } = target;
    const f = await fixture({ seeds: method === "latestPost" ? [unknownActor] : [target] }), before = await f.bytes();
    spyOn(f.browser, method).mockImplementation(async () => { f.calls.push(method); return failure; });
    expect(await f.run("--invitation-first", "--discovery-only", "--execute")).toBe(1);
    expect(f.output).toMatchObject([method === "discover" ? failure : { status: "blocked", outcome: failure }]);
    expect(f.calls).toEqual(["native", "identity", method, "closed"]);
    expect(await f.bytes()).toBe(before);
  },
);
