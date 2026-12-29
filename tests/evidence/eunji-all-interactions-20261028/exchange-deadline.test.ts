import { expect, onTestFinished, spyOn, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import type { BrowserReciprocityPorts } from "../../../src/engagement/reciprocity-browser";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { EXCHANGE_LOCK_ADMISSION_MS, runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { EXCHANGE, inExchange } from "../../../src/engagement/exchange-budget";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_800_000_000_000, OWNER = "demo_acct";
const candidate: BrowserCandidate = {
  id: "8001", username: "alice", webActorId: "9001", text: "스하리 같이 해요",
  permalink: "https://www.threads.com/@alice/post/Target0",
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false },
};

/** Empty follower and reactor phases, then one eligible invitation target. The clock moves only when a test says so. */
async function fixture() {
  const dir = await createTempDir("exchange-deadline-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, "7001"), calls: string[] = [];
  let clock = NOW;
  const forbidden = async (): Promise<never> => { throw new Error("unrelated workflow"); };
  const action = (name: "follow" | "like" | "repost") => async (target: BrowserCandidate) => {
    calls.push(`${name}:${target.id}`); return { status: "done" as const };
  };
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    discover: async () => { calls.push("discover"); return { status: "ok", value: [candidate] }; },
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: action("follow"), like: action("like"), repost: action("repost"),
    reply: async target => {
      calls.push(`reply:${target.id}`);
      return { status: "done", permalink: `https://www.threads.com/@${OWNER}/post/Reply${target.id}` };
    },
    followers: async () => {
      calls.push("followers");
      return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0 } };
    },
    planFollowBack: async () => ({ status: "ok", value: "ready" }),
    followBack: async () => { throw new Error("no follower selected"); },
    activityCards: async () => { calls.push("activityCards"); return { status: "ok", value: { cards: 0, items: [], ignored: [] } }; },
    inboundAuthors: forbidden, latestPost: forbidden, replyCards: forbidden, commenterProof: forbidden,
    reactionEvidence: forbidden, incomingComment: forbidden, replyToComment: forbidden,
    close: async () => undefined,
  };
  const options = { owner: OWNER, persona: "eunji" as const, personaContext: async () => undefined,
    queries: ["스하리"], limit: 10, execute: true, invitations: true };
  const ports = { store, browser, owner: OWNER, now: () => clock,
    writeComment: async (_input: Parameters<NonNullable<BrowserReciprocityPorts["writeComment"]>>[0]) => "책 속 문장이 오래 남겠네" };
  return { dir, store, browser, calls, options, ports, tick: (milliseconds: number) => { clock += milliseconds; } };
}

test("an expired admission deadline starts no owed return or rotation phase and exits normally", async () => {
  const f = await fixture();
  const result = await runAllInteractions({ ...f.options, admissionDeadlineAt: NOW }, f.ports);
  expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline" } });
  expect(f.calls).toEqual([]);
  expect((await f.store.read()).entries).toEqual([]);
});

test("a deadline crossed inside one phase lets it finish but starts no later phase", async () => {
  const f = await fixture(), original = f.browser.followers!;
  f.browser.followers = async (...args) => { const scan = await original(...args); f.tick(EXCHANGE_LOCK_ADMISSION_MS); return scan; };
  const result = await runAllInteractions({ ...f.options, admissionDeadlineAt: NOW + EXCHANGE_LOCK_ADMISSION_MS }, f.ports);
  expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline",
    followers: { members: 0, complete: true } } });
  expect(f.calls).toEqual(["followers"]);
  expect((await f.store.read()).entries).toEqual([]);
});

test("an admitted invitation bundle settles all its effects even after the deadline passes mid-bundle", async () => {
  const f = await fixture(), original = f.browser.discover;
  f.browser.discover = async (...args) => { f.tick(EXCHANGE_LOCK_ADMISSION_MS); return original(...args); };
  const result = await runAllInteractions({ ...f.options, admissionDeadlineAt: NOW + EXCHANGE_LOCK_ADMISSION_MS }, f.ports);
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { postId: "8001", status: "succeeded" } } });
  expect(f.calls.filter(call => call.endsWith(":8001"))).toEqual(["follow:8001", "like:8001", "repost:8001", "reply:8001"]);
});

test("a dry run ignores the admission deadline", async () => {
  const f = await fixture();
  const result = await runAllInteractions({ ...f.options, execute: false, admissionDeadlineAt: NOW }, f.ports);
  expect(result.value).not.toHaveProperty("stopReason");
  expect(f.calls).toContain("followers");
});

test("FIFO hold budget spent in discovery does not start target preflight or generation", async () => {
  const f = await fixture(), discover = f.browser.discover;
  f.browser.discover = async (...args) => { f.tick(210_000); return discover(...args); };
  f.browser.plan = async () => { throw new Error("late target preflight"); };
  const result = await inExchange(f.ports.now, NOW + EXCHANGE.hold - EXCHANGE.release,
    () => runAllInteractions(f.options, f.ports));
  expect(result).toMatchObject({ code: 0, value: { stopReason: "deadline" } });
  expect(f.calls).toEqual(["followers", "activityCards", "discover"]);
  expect((await f.store.read()).entries).toEqual([]);
});

test.each([false, true])("generation only reserves an invitation while its bundle fits (slow=%s)", async slow => {
  const f = await fixture(), writer = f.ports.writeComment;
  const result = await inExchange(f.ports.now, NOW + EXCHANGE.hold - EXCHANGE.release, () =>
    runAllInteractions(f.options, { ...f.ports, writeComment: async input => {
      // Allow for real monotonic time spent in durable fixture I/O before the model starts.
      f.tick(slow ? EXCHANGE.generation + 5_000 : 18_000);
      return writer(input);
    } }));
  expect(result.value).toMatchObject(slow ? { stopReason: "deadline" } : { status: "recorded", entry: { status: "succeeded" } });
  expect((await f.store.read()).entries).toHaveLength(slow ? 0 : 1);
});

test("the actual FIFO entry, not CLI startup or the 1200s watchdog, controls setup admission", async () => {
  const f = await fixture(), entered = NOW - 585_000;
  const previous = [process.env.SNS_PUBLISH_ENTERED_AT, process.env.SNS_EXCHANGE_DEADLINE_AT];
  process.env.SNS_PUBLISH_ENTERED_AT = String(entered);
  process.env.SNS_EXCHANGE_DEADLINE_AT = String(entered + 1_200_000);
  onTestFinished(() => {
    for (const [i, key] of ["SNS_PUBLISH_ENTERED_AT", "SNS_EXCHANGE_DEADLINE_AT"].entries()) {
      if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]!;
    }
  });
  const output: object[] = [];
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  expect(await runReciprocityCli(["run", "--execute", "--native-api", "--all-interactions"], {
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: "7001",
      SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review" }),
    dataDir: f.dir, envPath: join(f.dir, "runtime.env"), now: f.ports.now,
    browser: async () => { throw new Error("late browser"); }, nativeApi: async () => { throw new Error("late native"); },
  })).toBe(0);
  expect(output).toMatchObject([{ stopReason: "deadline", transport: "native-api" }]);
});

test.each([
  { label: "missing", value: undefined, advance: EXCHANGE_LOCK_ADMISSION_MS, stopped: false },
  { label: "invalid", value: "1.5", advance: EXCHANGE_LOCK_ADMISSION_MS, stopped: false },
  { label: "far job deadline, lock budget spent", value: String(NOW + 1_200_000), advance: EXCHANGE_LOCK_ADMISSION_MS, stopped: true },
  { label: "far job deadline, lock budget left", value: String(NOW + 1_200_000), advance: EXCHANGE_LOCK_ADMISSION_MS - 1, stopped: false },
  { label: "job deadline before lock budget", value: String(NOW + 60_000), advance: 60_000, stopped: true },
])("CLI inherited exchange deadline: $label", async ({ value, advance, stopped }) => {
  const f = await fixture(), key = "SNS_EXCHANGE_DEADLINE_AT", previous = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  onTestFinished(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  const output: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  // Lock entry, CLI setup and the first phase together consume `advance`.
  const original = f.browser.followers!;
  f.browser.followers = async (...args) => { const scan = await original(...args); f.tick(advance); return scan; };
  const unrelated = async (): Promise<never> => { throw new Error("unrelated native capability"); };
  expect(await runReciprocityCli(["run", "--execute", "--native-api", "--all-interactions", "--limit", "10"], {
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: "7001",
      SNS_BROWSER_ACCOUNT_ID: "100", SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true",
      SNS_OPERATION_MODE: "review" }),
    dataDir: f.dir, envPath: join(f.dir, "runtime.env"), now: f.ports.now,
    browser: async () => { throw new Error("native only"); },
    nativeApi: async () => ({ ...f.browser, originalPost: unrelated,
      incomingCommentState: unrelated, incomingRepliesPage: unrelated, likeComment: unrelated, observeCommentLike: unrelated,
      recentOwnPosts: async () => ({ status: "ok", value: { status: "unavailable" } }),
      persistedReply: unrelated, ownerPostsPage: unrelated, authoredRepliesPage: unrelated, ownedPost: unrelated,
      relationship: unrelated, unfollow: unrelated,
      followers: f.browser.followers!, planFollowBack: f.browser.planFollowBack!, followBack: f.browser.followBack!,
      // Empty profile evidence is assessed exactly like an absent optional profile port.
      accountQualityEvidence: async () => ({ status: "ok" as const, value: {} }) }),
    personaContext: async () => undefined,
    collectPersona: async () => ({ status: "partial", reason: "budget", pages: 0, accepted: 0, revision: 0, gaps: [] }),
    writeComment: f.ports.writeComment,
  })).toBe(0);
  expect((await f.store.read()).entries).toHaveLength(stopped ? 0 : 1);
  expect(output).toMatchObject([stopped
    ? { status: "no_action", stopReason: "deadline", transport: "native-api" }
    : { status: "recorded", transport: "native-api" }]);
  expect(f.calls.includes("activityCards")).toBe(!stopped);
});

test("inExchange skips invitations as time_budget when remaining window is below invitationScan without aborting later phases or prior quiet evidence", async () => {
  // 1. Order: followers -> reactors -> invitations. After followers+reactors spend 115s (455s left < 470s invitationScan),
  //    invitations is reported as time_budget while preserving prior quiet evidence instead of aborting as deadline/checked=0.
  const f1 = await fixture();
  const origFollowers1 = f1.browser.followers!;
  f1.browser.followers = async (...args) => { f1.tick(45_000); return origFollowers1(...args); };
  const origActivity1 = f1.browser.activityCards!;
  f1.browser.activityCards = async (...args) => { f1.tick(70_000); return origActivity1(...args); };
  const quiet = await inExchange(f1.ports.now, NOW + EXCHANGE.hold - EXCHANGE.release,
    () => runAllInteractions(f1.options, f1.ports));
  expect(quiet).toMatchObject({
    code: 0,
    value: {
      status: "no_action",
      followers: { members: 0, complete: true },
      unavailable: [{ source: "invitation_first", detail: "time_budget" }],
    },
  });
  expect(quiet.value).not.toHaveProperty("stopReason", "deadline");
  expect(f1.calls).toEqual(["followers", "activityCards"]);

  // 2. Order: invitations -> followers -> reactors (latest terminal receipt is reactors).
  //    When only 455s remain (< 470s invitationScan, >= 380s reactors), skipping invitations lets followers and reactors still run!
  const f2 = await fixture();
  await writeFile(join(f2.dir, "reciprocity-7001.json"), JSON.stringify({
    version: 1, accountId: "7001", updatedAt: NOW - 10_000,
    entries: [{
      source: "inbound", targetUsername: "prior_reactor", postId: "7777", attemptedAt: NOW - 20_000,
      status: "succeeded", completedAt: NOW - 10_000,
      actions: { follow: "done", like: "done", repost: "done" },
    }],
  }) + "\n");
  const afterSkip = await inExchange(f2.ports.now, NOW + 455_000,
    () => runAllInteractions(f2.options, f2.ports));
  expect(afterSkip).toMatchObject({
    code: 0,
    value: {
      status: "no_action",
      followers: { members: 0, complete: true },
      unavailable: [{ source: "invitation_first", detail: "time_budget" }],
    },
  });
  expect(f2.calls).toEqual(["followers", "activityCards"]);
});
