import { expect, onTestFinished, spyOn, test } from "bun:test";
import { join } from "node:path";
import type { BrowserBlocked, BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import type { BrowserReciprocityPorts } from "../../../src/engagement/reciprocity-browser";
import { runAllInteractions, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { processExitCode } from "../../../src/engagement/reciprocity-cli";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { journalEvents } from "../../../src/reporting/activity-report-events";
import { harness } from "../native-api/read-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_800_000_000_000, OWNER = "demo_acct";
const TEXTS = ["책 속 문장이 오래 남겠네", "따뜻한 커피 향 좋겠다", "산책길 바람 시원해 보여", "저녁 노을 색이 참 예쁘네"];
const candidates: readonly BrowserCandidate[] = ["alice", "bob", "carol", "dana"].map((username, index) => ({
  id: String(8001 + index), username, webActorId: String(9001 + index), text: "스하리 같이 해요",
  permalink: `https://www.threads.com/@${username}/post/Target${index}`,
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false },
}));

async function fixture() {
  const dir = await createTempDir("invitation-batch-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, "7001"), calls: string[] = [];
  let clock = NOW;
  const forbidden = async (): Promise<never> => { throw new Error("unrelated workflow"); };
  const action = (name: "follow" | "like" | "repost") => async (target: BrowserCandidate) => {
    calls.push(`${name}:${target.id}`);
    expect((await store.read()).entries.at(-1)).toMatchObject({
      postId: target.id, status: "uncertain", actions: { [name]: "uncertain" },
    });
    return { status: "done" as const };
  };
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    discover: async () => { calls.push("discover"); return { status: "ok", value: candidates }; },
    plan: async target => { calls.push(`plan:${target.id}`); return { status: "ok", value: { follow: "ready", like: "ready" } }; },
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: action("follow"), like: action("like"), repost: action("repost"),
    reply: async target => {
      calls.push(`reply:${target.id}`);
      expect((await store.read()).entries.at(-1)).toMatchObject({ postId: target.id, status: "uncertain",
        comment: { status: "pending" }, actions: { follow: "done", like: "done", repost: "done" } });
      return { status: "done", permalink: `https://www.threads.com/@${OWNER}/post/Reply${target.id}` };
    },
    inboundAuthors: forbidden, latestPost: forbidden, replyCards: forbidden, commenterProof: forbidden,
    activityCards: forbidden, reactionEvidence: forbidden, incomingComment: forbidden, replyToComment: forbidden,
    close: async () => undefined,
  };
  const options = { owner: OWNER, persona: "eunji" as const, personaContext: async () => undefined,
    queries: ["스하리"], limit: 10, execute: true, deadlineAt: NOW + 600_000 };
  const ports = { store, browser, owner: OWNER, now: () => clock,
    writeComment: async (input: Parameters<NonNullable<BrowserReciprocityPorts["writeComment"]>>[0]) => {
      const index = candidates.findIndex(candidate => candidate.permalink === input.postPermalink);
      return TEXTS[index]!;
    } };
  return { dir, store, browser, calls, options, ports, tick: (milliseconds: number) => { clock += milliseconds; } };
}

test("one deadline-bound invitation discovery run records beyond three bundles and reuses its scan", async () => {
  const f = await fixture();
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect((await f.store.read()).entries).toHaveLength(4);
  expect(result).toMatchObject({ code: 0, value: { status: "recorded",
    entry: { postId: "8004", status: "succeeded" },
    entries: ["8001", "8002", "8003", "8004"].map(postId => ({ postId, status: "succeeded" })) } });
  expect(f.calls.filter(call => call === "discover")).toHaveLength(1);
  expect(f.calls.filter(call => /^(follow|like|repost|reply):/.test(call))).toEqual(
    ["8001", "8002", "8003", "8004"].flatMap(id => ["follow", "like", "repost", "reply"].map(action => `${action}:${id}`)));
  const events = journalEvents({ persona: "eunji", dataDir: f.dir, namespace: "app", accountId: "7001" }, await f.store.read());
  expect(events.filter(event => event.facts.kind === "bundle")).toHaveLength(4);
  expect(events.filter(event => event.facts.kind === "follow")).toHaveLength(4);
  expect(new Set(events.map(event => event.key)).size).toBe(events.length);
});

test.each(["follow", "like", "repost", "reply"] as const)(
  "an uncertain %s in the second bundle stops before any third bundle", async effect => {
    const f = await fixture();
    if (effect === "reply") {
      const original = f.browser.reply;
      f.browser.reply = async (target, text) => {
        if (target.id !== "8002") return original(target, text);
        f.calls.push(`reply:${target.id}`);
        return { status: "uncertain" };
      };
    } else {
      const original = f.browser[effect];
      // follow, like and repost return different result unions; each override only returns the shared "uncertain".
      const effects = f.browser as unknown as Record<typeof effect, typeof original>;
      effects[effect] = async target => {
        if (target.id !== "8002") return original(target);
        f.calls.push(`${effect}:${target.id}`);
        return { status: "uncertain" };
      };
    }
    const result = await runInvitationFirst(f.options, f.ports, false);
    expect(result).toMatchObject({ code: 1, value: { status: "recorded",
      entry: { postId: "8002", status: "uncertain" },
      entries: [{ postId: "8001", status: "succeeded" }, { postId: "8002", status: "uncertain" }] } });
    expect((await f.store.read()).entries).toHaveLength(2);
    expect(f.calls.some(call => call.endsWith(":8003"))).toBe(false);
    const actions = ["follow", "like", "repost", "reply"];
    expect(f.calls.filter(call => /^(follow|like|repost|reply):8002$/.test(call)))
      .toEqual(actions.slice(0, actions.indexOf(effect) + 1).map(action => `${action}:8002`));
  },
);

test.each(["follow", "like", "repost", "reply"] as const)(
  "a positively failed %s stops the batch even when its failure is target-scoped", async effect => {
    const f = await fixture();
    f.browser[effect] = async target => {
      f.calls.push(`${effect}:${target.id}`);
      return { status: "blocked", reason: "missing_data", detail: "unsent_effect", nativeScope: "target" };
    };
    const result = await runInvitationFirst(f.options, f.ports, false);
    expect(result).toMatchObject({ code: 1, value: { status: "recorded", entry: { status: "rejected", postId: "8001" },
      entries: [{ status: "rejected", postId: "8001" }] } });
    expect(processExitCode({ code: result.code, status: result.value.status })).toBe(2);
    expect((await f.store.read()).entries).toHaveLength(1);
    expect(f.calls.some(call => call.endsWith(":8002"))).toBe(false);
  },
);

const followWait = { status: "blocked", reason: "missing_data", detail: "follow_provider_wait", retryAt: NOW + 1_800_000,
  nativeScope: "target" } as const;
const renewed: BrowserCandidate = { ...candidates[0]!, id: "8101", text: "오늘도 스하리 같이 해요",
  permalink: "https://www.threads.com/@alice/post/TargetNew" };

/** Alice's first bundle (post 8001, a real follow) through the single-selection path, then the clock moves on. */
async function engagedAlice(after: number) {
  const f = await fixture(), { deadlineAt: _deadlineAt, ...single } = f.options;
  f.browser.discover = async () => ({ status: "ok", value: [candidates[0]!] });
  expect(await runInvitationFirst(single, f.ports, false)).toMatchObject({ value: { entry: { postId: "8001", status: "succeeded" } } });
  f.tick(after);
  f.calls.length = 0;
  f.ports.writeComment = async input => input.postPermalink === renewed.permalink ? "새 글 분위기도 참 좋네" : TEXTS[1]!;
  f.browser.reply = async target => {
    f.calls.push(`reply:${target.id}`);
    return { status: "done", permalink: `https://www.threads.com/@${OWNER}/post/Reply${target.id}` };
  };
  // Discovery after the clock jump returns freshly published posts.
  const fresh = (candidate: BrowserCandidate): BrowserCandidate =>
    ({ ...candidate, evidence: { ...candidate.evidence!, publishedAt: f.ports.now() - 1000 } });
  return { ...f, fresh, options: { ...f.options, deadlineAt: f.ports.now() + 600_000 } };
}

test("a follow provider wait defers targets that need a follow and the batch continues", async () => {
  const f = await fixture();
  f.browser.plan = async target => { f.calls.push(`plan:${target.id}`); return followWait; };
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect(result).toMatchObject({ code: 0, value: { status: "no_action", checkedPosts: 4,
    unavailable: [{ source: "discovery", detail: "follow_provider_wait" }] } });
  expect(result.value).not.toHaveProperty("stopReason");
  expect(result.value.skipped).toEqual(["alice", "bob", "carol", "dana"].map(username => ({ username, reason: "follow_provider_wait" })));
  // Each target needs its own proof: a first-time exchange actor might already be followed.
  expect(f.calls).toEqual(["discover", "plan:8001", "plan:8002", "plan:8003", "plan:8004"]);
  expect((await f.store.read()).entries).toEqual([]);
});

test("during a follow wait, one deferred actor does not stop a re-engagement or a first exchange with an already-followed actor", async () => {
  const f = await engagedAlice(86_400_001);
  f.browser.discover = async () => { f.calls.push("discover"); return { status: "ok", value: [candidates[1]!, renewed, candidates[2]!].map(f.fresh) }; };
  f.browser.plan = async target => {
    f.calls.push(`plan:${target.id}`);
    return target.id === "8002" ? followWait : { status: "ok", value: { follow: "already", like: "ready" } };
  };
  let previous: readonly string[] = [];
  const write = f.ports.writeComment;
  f.ports.writeComment = async input => {
    if (input.postPermalink !== renewed.permalink) return TEXTS[2]!;
    previous = input.previousComments;
    return write(input);
  };
  // Like the native adapter, the follow port can return live proof without dispatching a mutation.
  f.browser.follow = async target => {
    expect(target.id).toBe("8003");
    return { status: "already" };
  };
  const result = await runInvitationFirst(f.options, f.ports, false);
  const actions = { follow: "already", like: "done", repost: "done" };
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entries: [
    { postId: "8101", targetUsername: "alice", status: "succeeded", actions, comment: { status: "done", text: "새 글 분위기도 참 좋네" } },
    { postId: "8003", targetUsername: "carol", status: "succeeded", actions, comment: { status: "done", text: TEXTS[2] } },
  ] } });
  expect(f.calls).toEqual(["discover", "plan:8002", "plan:8101", "plan:8101", "like:8101", "repost:8101", "reply:8101",
    "plan:8003", "plan:8003", "like:8003", "repost:8003", "reply:8003"]);
  expect(f.calls.some(call => call.startsWith("follow:"))).toBe(false);
  // Alice's earlier reply is in the writer's newest context window.
  expect(previous.at(-1)).toBe(TEXTS[0]);
  expect((await f.store.read()).entries.map(entry => entry.postId)).toEqual(["8001", "8101", "8003"]);
  const bundles = journalEvents({ persona: "eunji", dataDir: f.dir, namespace: "app", accountId: "7001" }, await f.store.read())
    .filter(event => event.facts.kind === "bundle");
  expect(bundles.map(event => [event.facts.postId, event.topic, event.facts.reengage === true])).toEqual(
    [["8001", "스하리", false], ["8101", "스하리", true], ["8003", "스하리", false]]);
  expect(bundles[1]!.text).toContain("은지 또하리");
  expect(bundles[0]!.text).not.toContain("또하리");
});

test("the same post is never re-engaged and a re-engaged actor waits 24 hours after the last bundle", async () => {
  const f = await engagedAlice(86_400_000 - 1_000);
  f.browser.discover = async () => { f.calls.push("discover"); return { status: "ok", value: [candidates[0]!, renewed].map(f.fresh) }; };
  f.browser.plan = async target => { f.calls.push(`plan:${target.id}`); return { status: "ok", value: { follow: "already", like: "ready" } }; };
  const early = await runInvitationFirst(f.options, f.ports, false);
  expect(early).toMatchObject({ code: 0, value: { status: "no_action",
    skipped: [{ username: "alice", reason: "duplicate" }, { username: "alice", reason: "author_cooldown" }] } });
  expect(f.calls).toEqual(["discover"]);
  f.tick(1_001);
  const due = await runInvitationFirst({ ...f.options, deadlineAt: f.ports.now() + 600_000 }, f.ports, false);
  expect(due).toMatchObject({ code: 0, value: { status: "recorded", entries: [{ postId: "8101", status: "succeeded" }] } });
  expect(f.calls.some(call => call.endsWith(":8001") || call.startsWith("follow:"))).toBe(false);
  // The new receipt restarts the actor cooldown, and post 8101 is now permanently handled too.
  f.tick(60_000);
  f.calls.length = 0;
  const again = await runInvitationFirst({ ...f.options, deadlineAt: f.ports.now() + 600_000 }, f.ports, false);
  expect(again.value).toMatchObject({ status: "no_action", skipped: [{ reason: "duplicate" }, { reason: "duplicate" }] });
  expect((await f.store.read()).entries).toHaveLength(2);
});

test("a re-engagement is skipped without a follow when the live read no longer shows the follow", async () => {
  const f = await engagedAlice(86_400_001);
  f.browser.discover = async () => ({ status: "ok", value: [f.fresh(renewed)] });
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect(result).toMatchObject({ code: 0, value: { status: "no_action",
    skipped: [{ username: "alice", reason: "reengage_not_following" }] } });
  expect(f.calls).toEqual(["plan:8101"]);
  expect((await f.store.read()).entries).toHaveLength(1);
});

test.each([
  { status: "blocked", reason: "rate_limit", detail: "provider_wait", retryAt: NOW + 60_000, nativeScope: "target" },
  { status: "blocked", reason: "identity_mismatch", detail: "account_changed", nativeScope: "target" },
  { status: "blocked", reason: "missing_data", detail: "instance_stopped", nativeScope: "instance" },
] satisfies readonly BrowserBlocked[])("preflight $detail stops before checking the next candidate", async failure => {
  const f = await fixture();
  f.browser.plan = async target => { f.calls.push(`plan:${target.id}`); return failure; };
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", outcome: failure } });
  expect(f.calls).toEqual(["discover", "plan:8001"]);
  expect((await f.store.read()).entries).toEqual([]);
});

test("a provider hold after one success retains its receipt and stops without further discovery", async () => {
  const f = await fixture(), original = f.browser.plan;
  f.browser.plan = async (target, context) => target.id === "8002"
    ? { status: "blocked", reason: "rate_limit", detail: "provider_wait", retryAt: NOW + 60_000 }
    : original(target, context);
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", outcome: { reason: "rate_limit" },
    entries: [{ postId: "8001", status: "succeeded" }] } });
  expect(processExitCode({ code: result.code, status: result.value.status })).toBe(1);
  expect((await f.store.read()).entries).toHaveLength(1);
  expect(f.calls.some(call => call.endsWith(":8003"))).toBe(false);
});

test("a busy account journal after one success stops the batch without reserving the second", async () => {
  const f = await fixture();
  let locks = 0;
  const result = await runInvitationFirst(f.options, { ...f.ports, store: { ...f.store,
    lock: async () => ++locks === 1 ? f.store.lock() : false,
  } }, false);
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", outcome: { status: "wait", reason: "journal_busy" },
    entries: [{ postId: "8001", status: "succeeded" }] } });
  expect(locks).toBe(2);
  expect((await f.store.read()).entries).toHaveLength(1);
  expect(f.calls.some(call => call.endsWith(":8003"))).toBe(false);
});

test("clock rollback after a success stops before reserving another bundle", async () => {
  const f = await fixture(), original = f.browser.reply;
  f.browser.reply = async (...args) => { const result = await original(...args); f.tick(-1); return result; };
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect(result).toMatchObject({ code: 0, value: { status: "clock_rollback",
    entries: [{ postId: "8001", status: "succeeded" }] } });
  expect((await f.store.read()).entries).toHaveLength(1);
  expect(f.calls.filter(call => call.startsWith("follow:"))).toEqual(["follow:8001"]);
});

test.each(["before discovery", "after discovery", "after generation", "after first bundle"] as const)(
  "the deadline stops admission %s and leaves the settlement margin", async phase => {
    const f = await fixture();
    if (phase === "before discovery") f.tick(480_000);
    if (phase === "after discovery") {
      const original = f.browser.discover;
      f.browser.discover = async (...args) => { f.tick(480_000); return original(...args); };
    }
    if (phase === "after generation") {
      const original = f.ports.writeComment;
      f.ports.writeComment = async input => { f.tick(480_000); return original(input); };
    }
    if (phase === "after first bundle") {
      const original = f.browser.reply;
      f.browser.reply = async (...args) => { const result = await original(...args); f.tick(480_000); return result; };
    }
    const result = await runInvitationFirst(f.options, f.ports, false);
    const expected = phase === "after first bundle" ? 1 : 0;
    expect(result).toMatchObject({ code: 0, value: { status: expected ? "recorded" : "no_action", stopReason: "deadline" } });
    expect((await f.store.read()).entries).toHaveLength(expected);
    if (expected) expect(result.value).toMatchObject({ entry: { postId: "8001" }, entries: [{ postId: "8001" }] });
    expect(f.calls.some(call => call.endsWith(":8002"))).toBe(false);
    if (phase === "before discovery") expect(f.calls).toEqual([]);
  },
);

test("duplicate posts, authors and renamed aliases do not repeat within a batch", async () => {
  const f = await fixture(), first = candidates[0]!;
  f.browser.discover = async () => ({ status: "ok", value: [
    first, first, { ...first, id: "8991" },
    { ...first, id: "8992", username: "renamed", permalink: "https://www.threads.com/@renamed/post/Alias" },
    candidates[1]!, candidates[2]!,
  ] });
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect(result.value).toMatchObject({ status: "recorded", entries: [
    { postId: "8001" }, { postId: "8002" }, { postId: "8003" },
  ] });
  expect(f.calls.filter(call => call.startsWith("follow:"))).toEqual(["follow:8001", "follow:8002", "follow:8003"]);
  expect((await f.store.read()).entries).toHaveLength(3);
});

test("the second reply is checked against the first receipt under the account lock", async () => {
  const f = await fixture();
  let locks = 0;
  const result = await runInvitationFirst(f.options, { ...f.ports,
    writeComment: async input => {
      if (locks === 1) expect(input.previousComments).toContain(TEXTS[0]);
      return TEXTS[0]!;
    },
    store: { ...f.store, lock: async () => { locks++; return f.store.lock(); } },
  }, false);
  expect(locks).toBe(2);
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", outcome: { detail: "duplicate_comment" },
    entries: [{ postId: "8001", status: "succeeded" }] } });
  expect((await f.store.read()).entries).toHaveLength(1);
  expect(f.calls.filter(call => call.startsWith("follow:"))).toEqual(["follow:8001"]);
});

test("exhausting eligible candidates returns the last recorded receipt", async () => {
  const f = await fixture();
  f.browser.discover = async () => ({ status: "ok", value: [candidates[0]!, candidates[0]!] });
  const result = await runInvitationFirst(f.options, f.ports, false);
  expect(result).toMatchObject({ code: 0, value: { status: "recorded",
    entry: { postId: "8001", status: "succeeded" }, entries: [{ postId: "8001", status: "succeeded" }] } });
  expect((await f.store.read()).entries).toHaveLength(1);
});

test.each(["no deadline", "pinned target", "dry run"] as const)("%s retains a single selection", async mode => {
  const f = await fixture(), { deadlineAt: _deadlineAt, ...legacy } = f.options;
  const options = mode === "no deadline" ? legacy : mode === "pinned target"
    ? { ...f.options, expect: "8001" } : { ...f.options, execute: false };
  const result = await runInvitationFirst(options, f.ports, false);
  expect((await f.store.read()).entries).toHaveLength(mode === "dry run" ? 0 : 1);
  expect(result.value.status).toBe(mode === "dry run" ? "planned" : "recorded");
  expect(f.calls.some(call => call.endsWith(":8002"))).toBe(false);
});

test("all-interactions keeps its single-bundle turn without inheriting the invitation job budget", async () => {
  const f = await fixture();
  f.browser.followers = async () => ({ status: "ok", value: {
    ownerId: "100", ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0,
  } });
  f.browser.planFollowBack = async () => ({ status: "ok", value: "ready" });
  f.browser.followBack = async () => { throw new Error("no follower selected"); };
  f.browser.activityCards = async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } });
  const { deadlineAt: _deadlineAt, ...options } = f.options;
  await runAllInteractions({ ...options, invitations: true }, f.ports);
  expect((await f.store.read()).entries).toHaveLength(1);
});

test.each([
  { value: undefined, count: 1 }, { value: "", count: 1 }, { value: "invalid", count: 1 },
  { value: "-1", count: 1 }, { value: "0", count: 1 }, { value: "1.5", count: 1 },
  { value: "9007199254740992", count: 1 }, { value: String(NOW + 600_000), count: 4 },
  { value: String(NOW + 120_000), count: 0 },
  // 300 s writer timeout + 120 s settlement: a deadline 420 s away leaves no room to start generation.
  { value: String(NOW + 420_000), count: 0 },
  { value: String(NOW + 600_000), count: 1, moduleFailure: "resource_timeout" as const },
  { value: String(NOW + 600_000), count: 1, moduleFailure: "missing_method" as const },
])("CLI inherited invitation deadline $value records $count bundles ($moduleFailure)", async ({ value, count, moduleFailure }) => {
  const f = await fixture(), key = "SNS_INVITATIONS_DEADLINE_AT", previous = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  onTestFinished(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  const output: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  const unrelated = async (): Promise<never> => { throw new Error("unrelated native capability"); };
  const unavailable = async () => ({ status: "blocked", reason: "missing_data", detail: "fixture_unavailable" } as const);
  const h = harness(moduleFailure === "missing_method" ? { missingExecutionMethod: "execute",
    readiness: { event: "timeline", scripts: [], steps: [{ at: 30_000, event: "checkpoint" }] } } : {
    missing: ["BarcelonaSearchResultsQuery"],
    nativeModules: { JSResourceForInteraction: () => ({ load: () => new Promise<never>(() => {}) }) },
    readiness: { event: "timeline", initialReadyState: "complete", scripts: [], steps: [{ at: 30_000, event: "checkpoint" }] },
  });
  const reader = createNativeApiReader(h.context);
  const searches: string[] = [];
  const code = await runReciprocityCli(["run", "--execute", "--native-api", "--invitation-first", "--discovery-only",
    ...(moduleFailure ? ["--query", "스하리", "--query", "반하리", "--query", "맞팔"] : [])], {
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: "7001",
      SNS_BROWSER_ACCOUNT_ID: "100", SNS_INVITATION_FIRST_ENABLED: "true", SNS_OPERATION_MODE: "review" }),
    dataDir: f.dir, envPath: join(f.dir, "runtime.env"), now: f.ports.now,
    browser: async () => { throw new Error("native only"); },
    nativeApi: async () => ({ ...f.browser, originalPost: unrelated,
      ...(moduleFailure ? { discover: async (query: string, limit: number) => {
        searches.push(query);
        return query === "스하리" ? { status: "ok" as const, value: candidates.slice(0, 1) } : reader.port.discover(query, limit);
      } } : {}),
      accountQualityEvidence: unavailable, relationship: unavailable, unfollow: unavailable,
      incomingCommentState: unrelated, incomingRepliesPage: unrelated, likeComment: unrelated, observeCommentLike: unrelated,
      recentOwnPosts: async () => ({ status: "ok", value: { status: "unavailable" } }),
      persistedReply: unrelated, followers: unrelated, planFollowBack: unrelated, followBack: unrelated,
      ownerPostsPage: unrelated, authoredRepliesPage: unrelated, ownedPost: unrelated }),
    personaContext: async () => undefined,
    collectPersona: async () => ({ status: "partial", reason: "budget", pages: 0, accepted: 0, revision: 0, gaps: [] }),
    writeComment: f.ports.writeComment,
  });
  const { entries } = await f.store.read();
  expect(entries).toHaveLength(count);
  if (moduleFailure) {
    expect(searches).toEqual(["스하리", "반하리"]);
    expect(h.navigations).toEqual(["/search"]);
    expect(entries).toMatchObject([{ postId: "8001", status: "succeeded",
      actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } }]);
    expect(code).toBe(moduleFailure === "resource_timeout" ? 0 : 1);
    expect(output).toMatchObject([{ status: moduleFailure === "resource_timeout" ? "deferred" : "blocked",
      detail: "native_read_module_unavailable", entries, transport: "native-api" }]);
    return;
  }
  expect(code).toBe(0);
  expect(output).toMatchObject([{ status: count === 0 ? "no_action" : "recorded", transport: "native-api" }]);
  if (count === 4) expect(output).toMatchObject([{ entry: { postId: "8004" },
    entries: [{ postId: "8001" }, { postId: "8002" }, { postId: "8003" }, { postId: "8004" }] }]);
});

// 2026-11-25 live: Threads rate-limited only the native own-profile feed for hours; every invitation run then ended at
// that optional reply input after its target reads had all succeeded. The official API now supplies it first.
test.each(["refreshed", "ok", "rate_limit"] as const)("a native run uses its refreshed page before Graph or native fallback (%s)", async graph => {
  const f = await fixture(), envPath = join(f.dir, "runtime.env");
  await Bun.write(envPath, "");
  const log = spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const unrelated = async (): Promise<never> => { throw new Error("unrelated native capability"); };
  const unavailable = async () => ({ status: "blocked", reason: "missing_data", detail: "fixture_unavailable" } as const);
  let nativeOwnFeed = 0;
  const contexts: unknown[] = [];
  const own = { id: "6001", username: OWNER, text: "오늘 퇴근길 노을", permalink: `https://www.threads.com/@${OWNER}/post/Own1`,
    timestamp: "2027-01-15T08:00:00+0000", is_reply: false, is_quote_post: false };
  const code = await runReciprocityCli(["run", "--execute", "--native-api", "--invitation-first", "--discovery-only"], {
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: "7001",
      THREADS_ACCESS_TOKEN: "SYNTHETIC_TOKEN_DO_NOT_EXPOSE",
      SNS_BROWSER_ACCOUNT_ID: "100", SNS_INVITATION_FIRST_ENABLED: "true", SNS_OPERATION_MODE: "review" }),
    dataDir: f.dir, envPath, now: f.ports.now,
    browser: async () => { throw new Error("native only"); },
    officialHttp: (() => ({ ownPosts: async () => graph === "ok" ? { status: "ok", value: { data: [own] } }
      : { status: "api_error", httpStatus: 429, apiCode: null, apiSubcode: null, retryAt: NOW + 600_000 } })) as never,
    nativeApi: async () => ({ ...f.browser, originalPost: unrelated,
      accountQualityEvidence: unavailable, relationship: unavailable, unfollow: unavailable,
      incomingCommentState: unrelated, incomingRepliesPage: unrelated, likeComment: unrelated, observeCommentLike: unrelated,
      recentOwnPosts: async () => { nativeOwnFeed++; return { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait" }; },
      persistedReply: unrelated, followers: unrelated, planFollowBack: unrelated, followBack: unrelated,
      ownerPostsPage: unrelated, authoredRepliesPage: unrelated, ownedPost: unrelated }),
    personaContext: async () => undefined,
    collectPersona: async onHead => {
      if (graph === "refreshed") {
        onHead({ status: "observed", owner: OWNER, source: "threads-native-api", observedAt: NOW,
          posts: [{ ...own, publishedAt: NOW - 1 }] });
        return { status: "endpoint-exhausted", pages: 1, accepted: 1, revision: 1, gaps: [] };
      }
      return { status: "partial", reason: "budget", pages: 0, accepted: 0, revision: 0, gaps: [] };
    },
    writeComment: async input => { contexts.push(input.recentOwnPosts); return f.ports.writeComment!(input); },
  });
  if (graph === "rate_limit") {
    // The Graph wait is recorded for later runs, and the native feed stays the fallback with its own provider stop.
    expect(await Bun.file(envPath).text()).toContain(`SNS_GRAPH_RETRY_AT=${NOW + 600_000}`);
    expect(nativeOwnFeed).toBe(1);
    expect(contexts).toEqual([]);
    return;
  }
  expect(code).toBe(0);
  expect(nativeOwnFeed).toBe(0);
  expect((await f.store.read()).entries).toMatchObject([{ postId: "8001", comment: { status: "done" } }]);
  expect(contexts).toMatchObject([{ status: "observed", source: graph === "refreshed" ? "threads-native-api" : "threads-graph",
    posts: [{ text: own.text }] }]);
});

test.each([{ elapsed: 179_999, bundles: 4 }, { elapsed: 180_000, bundles: 0 }])(
  "generation starts only while the writer timeout and settlement margin fit before the job deadline ($elapsed ms)",
  async ({ elapsed, bundles }) => {
    const f = await fixture(), original = f.browser.discover, written = f.ports.writeComment;
    let generations = 0;
    f.browser.discover = async (...args) => { f.tick(elapsed); return original(...args); };
    const result = await runInvitationFirst(f.options, { ...f.ports,
      writeComment: async input => { generations++; return written(input); } }, false);
    expect(generations).toBe(bundles);
    expect((await f.store.read()).entries).toHaveLength(bundles);
    if (bundles === 0) {
      expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline" } });
      expect(f.calls.some(call => /^(follow|like|repost|reply):/.test(call))).toBe(false);
    }
  },
);

test("a generation that ends inside the settlement margin starts no bundle", async () => {
  const f = await fixture(), written = f.ports.writeComment;
  // The writer took its whole budget and returned 119 s before the deadline.
  const result = await runInvitationFirst(f.options, { ...f.ports,
    writeComment: async input => { f.tick(481_000); return written(input); } }, false);
  expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline" } });
  expect((await f.store.read()).entries).toEqual([]);
  expect(f.calls.some(call => /^(follow|like|repost|reply):/.test(call))).toBe(false);
});

test.each([{ reserve: 420_000, bundles: 0 }, { reserve: 420_001, bundles: 1 }])(
  "all-interactions invitation phase honours the exchange job deadline $reserve ms away", async ({ reserve, bundles }) => {
    const f = await fixture();
    f.browser.followers = async () => ({ status: "ok", value: {
      ownerId: "100", ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0,
    } });
    f.browser.planFollowBack = async () => ({ status: "ok", value: "ready" });
    f.browser.followBack = async () => { throw new Error("no follower selected"); };
    f.browser.activityCards = async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } });
    const { deadlineAt: _deadlineAt, ...options } = f.options;
    let generations = 0;
    const result = await runAllInteractions({ ...options, invitations: true, jobDeadlineAt: NOW + reserve }, { ...f.ports,
      writeComment: async input => { generations++; return f.ports.writeComment(input); } });
    expect(generations).toBe(bundles);
    expect((await f.store.read()).entries).toHaveLength(bundles);
    if (bundles === 0) expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline" } });
  },
);
