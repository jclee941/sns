import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActivityScan, BrowserCandidate, BrowserResult, FollowBackResult, FollowerMember, FollowerScan, ProfileFollowState,
  ReactionCard, ReactionEvidence, ThreadsBrowser } from "../../../src/engagement/browser";
import { createReciprocityStore, handledActors } from "../../../src/engagement/reciprocity-journal";
import { runAllInteractions, runFollowerOnly, runReactorReturns } from "../../../src/engagement/reciprocity-browser-run";
import { MAX_FOLLOWER_PAGES } from "../../../src/engagement/browser-followers";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// Real temporary stores and the real runner/executor/planner; only the browser port is scripted.
const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1793064000000, ORIGIN = "https://www.threads.com";
let dir: string, calls: string[];

type Script = {
  readonly members?: readonly FollowerMember[];
  readonly scan?: BrowserResult<FollowerScan>;
  readonly plan?: (name: string) => BrowserResult<ProfileFollowState>;
  readonly follow?: (name: string) => FollowBackResult | Promise<FollowBackResult>;
  readonly pages?: (limit: number) => void;
  readonly cards?: readonly ReactionCard[];
  /** Models an adapter that predates the follower capability. */
  readonly capable?: boolean;
};
const member = (username: string, id: string, relation: Partial<NonNullable<FollowerMember["relation"]>> | null = {}): FollowerMember =>
  ({ username, id, relation: relation === null ? null : { followedBy: true, following: false, outgoingRequest: false, ...relation } });
const scanOf = (members: readonly FollowerMember[], extra: Partial<FollowerScan> = {}): FollowerScan =>
  ({ ownerId: "10000000001", ownerUsername: OWNER, members, pages: 2, complete: true, malformed: 0, ...extra });
const like = (actor: string, cardAt = NOW - 1000): ReactionCard => ({ kind: "like", actor, parentPath: `/@${OWNER}/post/Own1`, cardAt, others: 0 });
const likeEvidence = (card: ReactionCard): ReactionEvidence => {
  if (card.kind !== "like") throw new TypeError("like only");
  return { source: "threads-activity-card", kind: "like", actor: card.actor, cardAt: card.cardAt, parentId: "5001", parentPermalink: `${ORIGIN}${card.parentPath}` };
};
const post = (name: string): BrowserCandidate => ({ id: String(7000 + name.charCodeAt(0)), username: name,
  webActorId: ({ alice: "8001", bob2: "8002", carol: "8003", dana: "8200" } as Record<string, string>)[name],
  text: "오늘도 스하리 같이 해요",
  permalink: `${ORIGIN}/@${name}/post/T${name}`, evidence: { publishedAt: NOW - 3_600_000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } });

function fake(script: Script = {}): ThreadsBrowser {
  const forbidden = (name: string) => async () => { calls.push(name); return { status: "blocked", reason: "browser_error", detail: name } as const; };
  const cards = script.cards ?? [];
  const activity: BrowserResult<ActivityScan> = { status: "ok", value: { cards: cards.length, items: cards, ignored: [] } };
  const core: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    discover: forbidden("discover"), inboundAuthors: forbidden("inboundAuthors"), reply: forbidden("reply"), replyCards: forbidden("replyCards"),
    commenterProof: forbidden("commenterProof"), incomingComment: forbidden("incomingComment"), replyToComment: forbidden("replyToComment"),
    activityCards: async () => { calls.push("activity"); return activity; },
    reactionEvidence: async card => { calls.push(`evidence:${card.actor}`); return { status: "ok", value: likeEvidence(card) }; },
    latestPost: async user => { calls.push(`latest:${user}`); return { status: "ok", value: post(user) }; },
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: async () => { calls.push("follow"); return { status: "done" }; },
    like: async () => { calls.push("like"); return { status: "done" }; },
    repost: async () => { calls.push("repost"); return { status: "done" }; },
    close: async () => undefined,
  };
  if (script.capable === false) return core;
  return { ...core,
    followers: async limit => { calls.push("followers"); script.pages?.(limit); return script.scan ?? { status: "ok", value: scanOf(script.members ?? []) }; },
    planFollowBack: async target => { calls.push(`plan:${target.username}`); return script.plan?.(target.username) ?? { status: "ok", value: "ready" }; },
    followBack: async target => { calls.push(`followBack:${target.username}:${target.id}`); return script.follow?.(target.username) ?? { status: "done" }; },
  };
}
const store = () => createReciprocityStore(dir, ACCOUNT);
const ports = (browser: ThreadsBrowser, now = NOW) => ({ browser, store: store(), now: () => now });
const select = { owner: OWNER, limit: 5, execute: true };
const journalPath = () => join(dir, `reciprocity-${ACCOUNT}.json`);
const press = () => calls.filter(name => name.startsWith("followBack:"));
const blockedMissing = (detail: string): FollowBackResult => ({ status: "blocked", reason: "missing_data", detail, nativeScope: "target" });
const alice = member("alice", "8001"), bob = member("bob2", "8002"), carol = member("carol", "8003");

beforeEach(async () => { dir = await createTempDir("follow-back-run-"); calls = []; });
afterEach(async () => { await removeTempDir(dir); mock.restore(); });

test("a follower with no public post is followed back with immutable identity and no post or reaction proof", async () => {
  const run = await runFollowerOnly(select, ports(fake({ members: [alice] })));
  expect(run).toMatchObject({ code: 0, value: { status: "follow_back_recorded", followReturn: { status: "succeeded", action: "done" } } });
  expect(calls).toEqual(["followers", "plan:alice", "followBack:alice:8001"]);
  const journal = await store().read();
  expect(journal.followReturns).toEqual([{ source: "owner-followers", targetUsername: "alice", targetId: "8001", followedBy: true,
    observedAt: NOW, attemptedAt: NOW, status: "succeeded", action: "done", completedAt: NOW }]);
  expect(journal.entries).toEqual([]);
  expect(handledActors(journal).size).toBe(0);
});
test("read-only planning reads the follower and its profile control but reserves and presses nothing", async () => {
  const run = await runFollowerOnly({ ...select, execute: false }, ports(fake({ members: [alice, bob, carol] })));
  expect(run).toMatchObject({ code: 0, value: { status: "follow_back_planned", limit: null, target: { id: "8001", username: "alice", observedAt: NOW } } });
  expect(calls).toEqual(["followers", "plan:alice"]);
  await expect(readFile(journalPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});
test("only a fresh unfollowed incoming follower is eligible; every other relation is counted and sent nowhere", async () => {
  const members = [member("notme", "8100", { followedBy: false }), member("already", "8101", { following: true }),
    member("asked", "8102", { outgoingRequest: true }), member("mystery", "8103", null), alice];
  expect((await runFollowerOnly(select, ports(fake({ members })))).value).toMatchObject({ status: "follow_back_recorded" });
  expect(press()).toEqual(["followBack:alice:8001"]);
  calls = [];
  const again = await runFollowerOnly(select, ports(fake({ members })));
  expect(again).toEqual({ code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [],
    followers: { members: 5, pages: 2, complete: true, malformed: 0, skipped: { not_a_follower: 1, already_following: 1, already_requested: 1,
      relationship_unknown: 1, duplicate_follow_return: 1 } } } });
  expect(press()).toEqual([]);
});
test("one run drains every verified follower regardless of limit and repeated runs press nobody twice", async () => {
  const members = [alice, bob, carol];
  const run = await runFollowerOnly({ ...select, limit: 1 }, ports(fake({ members })));
  expect(press()).toEqual(["followBack:alice:8001", "followBack:bob2:8002", "followBack:carol:8003"]);
  expect(run.value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "carol" },
    followReturns: [{ targetUsername: "alice" }, { targetUsername: "bob2" }, { targetUsername: "carol" }] });
  calls = [];
  expect((await runFollowerOnly(select, ports(fake({ members })))).value).toMatchObject({ status: "no_action", followers: { skipped: { duplicate_follow_return: 3 } } });
  expect(press()).toEqual([]);
  expect((await store().read()).followReturns).toHaveLength(3);
});
test("a profile that already shows Following or Requested is skipped unrecorded and the next person is followed", async () => {
  const plan = (name: string): BrowserResult<ProfileFollowState> => ({ status: "ok", value: name === "alice" ? "already" : name === "bob2" ? "requested" : "ready" });
  const run = await runFollowerOnly(select, ports(fake({ members: [alice, bob, carol], plan })));
  expect(run.value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "carol" } });
  expect(press()).toEqual(["followBack:carol:8003"]);
  expect((await store().read()).followReturns?.map(follow => follow.targetUsername)).toEqual(["carol"]);
});
test("a requested follow is terminal: it is recorded as requested, not mutual, and never sent again", async () => {
  const run = await runFollowerOnly(select, ports(fake({ members: [alice], follow: () => ({ status: "requested" }) })));
  expect(run.value).toMatchObject({ status: "follow_back_recorded", followReturn: { status: "succeeded", action: "requested" } });
  calls = [];
  expect((await runFollowerOnly(select, ports(fake({ members: [alice] })))).value).toMatchObject({ status: "no_action", followers: { skipped: { duplicate_follow_return: 1 } } });
  expect(press()).toEqual([]);
});
test("a known unsent failure is a rejected receipt that never hides later people and is retried last", async () => {
  const members = [alice, bob];
  const failing = { follow: (name: string): FollowBackResult => name === "alice" ? blockedMissing("profile_follow_control_missing") : { status: "done" } };
  const first = await runFollowerOnly(select, ports(fake({ members, ...failing })));
  expect(first.value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "bob2", status: "succeeded" } });
  expect((await store().read()).followReturns?.map(follow => [follow.targetUsername, follow.status, follow.action])).toEqual([
    ["alice", "rejected", "pending"], ["bob2", "succeeded", "done"]]);
  calls = [];
  const later = await runFollowerOnly(select, ports(fake({ members: [alice, carol], ...failing })));
  expect(later.value).toMatchObject({ followReturn: { targetUsername: "carol", status: "succeeded" },
    followReturns: [{ targetUsername: "carol", status: "succeeded" }, { targetUsername: "alice", status: "rejected" }] });
  expect(press()).toEqual(["followBack:carol:8003", "followBack:alice:8001"]);
});
test("an entirely rejected scan retains every no-effect receipt in its summary", async () => {
  const run = await runFollowerOnly(select, ports(fake({ members: [alice, bob],
    follow: () => blockedMissing("profile_follow_control_missing") })));
  expect(run).toMatchObject({ code: 0, value: { status: "no_action",
    followReturns: [{ targetUsername: "alice", status: "rejected" }, { targetUsername: "bob2", status: "rejected" }],
    followers: { skipped: { profile_follow_control_missing: 2 } } } });
  expect(press()).toEqual(["followBack:alice:8001", "followBack:bob2:8002"]);
});
test("each target has a durable intent before its press and earlier targets have already settled", async () => {
  const seen: string[] = [];
  await runFollowerOnly({ ...select, limit: 2 }, ports(fake({ members: [alice, bob, carol], follow: async name => {
    const records = (await store().read()).followReturns ?? [];
    expect(records.at(-1)).toMatchObject({ targetUsername: name, status: "intent", action: "pending" });
    expect(records.slice(0, -1).map(entry => entry.status)).toEqual(seen.map(() => "succeeded"));
    seen.push(name);
    return { status: "done" };
  } })));
  expect(seen).toEqual(["alice", "bob2", "carol"]);
  expect((await store().read()).followReturns?.map(entry => entry.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
});
test("mixed invalid, followed, requested and duplicate followers never hide fresh eligible people", async () => {
  await runFollowerOnly(select, ports(fake({ members: [alice] })));
  calls = [];
  const members = [alice, member("outside", "8100", { followedBy: false }), member("already", "8101", { following: true }),
    member("asked", "8102", { outgoingRequest: true }), member("unknown", "8103", null), member("bad", "invalid"), bob, carol];
  const run = await runFollowerOnly({ ...select, limit: 1 }, ports(fake({ members })));
  expect(run.value).toMatchObject({ status: "follow_back_recorded", followers: { members: 8, skipped: {
    duplicate_follow_return: 1, not_a_follower: 1, already_following: 1, already_requested: 1, relationship_unknown: 1, invalid_target: 1,
  } } });
  expect(press()).toEqual(["followBack:bob2:8002", "followBack:carol:8003"]);
});
test("uncertainty on the second follower remains visible while the third independently completes", async () => {
  const members = [alice, bob, carol];
  const first = await runFollowerOnly(select, ports(fake({ members,
    follow: name => name === "bob2" ? { status: "uncertain" } : { status: "done" } })));
  expect(first).toMatchObject({ code: 1, value: { status: "follow_back_recorded", followReturn: { targetUsername: "carol", status: "succeeded" },
    followReturns: [{ targetUsername: "alice", status: "succeeded" }, { targetUsername: "bob2", status: "uncertain" },
      { targetUsername: "carol", status: "succeeded" }], pending: [{ targetUsername: "bob2", status: "uncertain" }] } });
  expect(press()).toEqual(["followBack:alice:8001", "followBack:bob2:8002", "followBack:carol:8003"]);
  const before = await readFile(journalPath(), "utf8");
  calls = [];
  expect(await runFollowerOnly(select, ports(fake({ members })))).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending" } });
  expect(calls).toEqual(["followers"]);
  expect(await readFile(journalPath(), "utf8")).toBe(before);
});
test.each(["preflight", "dispatch"] as const)("a provider wait at %s stops after the earlier succeeded receipt", async stage => {
  const wait = { status: "blocked", reason: "rate_limit", detail: "provider_wait", retryAt: NOW + 60_000 } as const;
  const plan = (name: string): BrowserResult<ProfileFollowState> => stage === "preflight" && name === "bob2"
    ? wait : { status: "ok", value: "ready" };
  const follow = (name: string): FollowBackResult => stage === "dispatch" && name === "bob2" ? wait : { status: "done" };
  const run = await runFollowerOnly(select, ports(fake({ members: [alice, bob, carol], plan, follow })));
  expect(run).toMatchObject({ code: 1, value: { outcome: wait, followReturns: [{ targetUsername: "alice", status: "succeeded" },
    ...(stage === "dispatch" ? [{ targetUsername: "bob2", status: "rejected" }] : [])] } });
  expect(press()).toEqual(stage === "dispatch" ? ["followBack:alice:8001", "followBack:bob2:8002"] : ["followBack:alice:8001"]);
  expect(calls).not.toContain("plan:carol");
});
test("an identity failure on the second profile stops with the first receipt intact", async () => {
  const run = await runFollowerOnly(select, ports(fake({ members: [alice, bob, carol],
    plan: name => name === "bob2" ? { status: "blocked", reason: "identity_mismatch", detail: "profile_owner" }
      : { status: "ok", value: "ready" } })));
  expect(run).toMatchObject({ code: 1, value: { outcome: { reason: "identity_mismatch" },
    followReturns: [{ targetUsername: "alice", status: "succeeded" }] } });
  expect(press()).toEqual(["followBack:alice:8001"]);
  expect(calls).not.toContain("plan:carol");
});
test("a held journal lock stops the drain without reserving or pressing", async () => {
  const held = store();
  expect(await held.lock()).toBe(true);
  try {
    const run = await runFollowerOnly(select, ports(fake({ members: [alice, bob, carol] })));
    expect(run).toMatchObject({ code: 1, value: { status: "blocked", outcome: { status: "wait", reason: "journal_busy" }, followReturns: [] } });
    expect(press()).toEqual([]);
    await expect(readFile(journalPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await held.unlock(); }
});
test("clock rollback between followers stops before any later press and keeps settled evidence", async () => {
  let now = NOW;
  const browser = fake({ members: [alice, bob, carol], follow: () => { now = NOW - 1000; return { status: "done" }; } });
  const run = await runFollowerOnly(select, { browser, store: store(), now: () => now });
  expect(run).toMatchObject({ code: 0, value: { status: "clock_rollback",
    followReturns: [{ targetUsername: "alice", status: "succeeded" }] } });
  expect(press()).toEqual(["followBack:alice:8001"]);
});
test("the start budget releases the job lock with partial receipts and the next run drains the remainder", async () => {
  let now = NOW;
  const members = [alice, bob, carol];
  const browser = fake({ members, follow: () => { now += 4 * 60_000; return { status: "done" }; } });
  const first = await runFollowerOnly(select, { browser, store: store(), now: () => now });
  expect(first).toMatchObject({ code: 0, value: { status: "follow_back_recorded", stopReason: "follow_back_start_budget",
    followReturns: [{ targetUsername: "alice", status: "succeeded" }] } });
  expect(press()).toEqual(["followBack:alice:8001"]);
  calls = [];
  const next = await runFollowerOnly(select, ports(fake({ members }), now));
  expect(next.value).toMatchObject({ status: "follow_back_recorded", followReturns: [{ targetUsername: "bob2" }, { targetUsername: "carol" }] });
  expect(press()).toEqual(["followBack:bob2:8002", "followBack:carol:8003"]);
  expect((await store().read()).followReturns).toHaveLength(3);
});
test("independent follower scans read only the newest three pages unless unfollow needs the whole list", async () => {
  const newest: number[] = [];
  await runFollowerOnly(select, ports(fake({ scan: { status: "ok", value: scanOf([alice], { pages: 3, complete: false }) },
    pages: limit => newest.push(limit) })));
  expect(newest).toEqual([3]);
  calls = [];
});
test("an unfollow-enabled follower scan uses the bounded follower pages and reports incomplete discovery", async () => {
  const pages: number[] = [];
  const run = await runFollowerOnly(select, { ...ports(fake({ scan: { status: "ok", value: scanOf([alice, bob], { pages: MAX_FOLLOWER_PAGES, complete: false }) },
    pages: limit => pages.push(limit) })), followerDrain: true });
  expect(pages).toEqual([MAX_FOLLOWER_PAGES]);
  expect(run.value).toMatchObject({ status: "follow_back_recorded", followers: { pages: MAX_FOLLOWER_PAGES, complete: false } });
  expect(press()).toEqual(["followBack:alice:8001", "followBack:bob2:8002"]);
});
test("a fresh process reads durable follow receipts and never replays a drained scan", async () => {
  const members = [alice, bob, carol];
  await runFollowerOnly(select, ports(fake({ members })));
  const before = await readFile(journalPath(), "utf8");
  const child = Bun.spawn([process.execPath, "-e", `
    import { runFollowerOnly } from ${JSON.stringify(join(import.meta.dir, "../../../src/engagement/reciprocity-browser-run.ts"))};
    import { createReciprocityStore } from ${JSON.stringify(join(import.meta.dir, "../../../src/engagement/reciprocity-journal.ts"))};
    const pressed = [];
    const browser = {
      followers: async () => ({ status: "ok", value: ${JSON.stringify(scanOf(members))} }),
      planFollowBack: async () => ({ status: "ok", value: "ready" }),
      followBack: async target => { pressed.push(target); return { status: "done" }; },
    };
    const result = await runFollowerOnly(${JSON.stringify({ ...select, limit: 1 })},
      { browser, store: createReciprocityStore(${JSON.stringify(dir)}, ${JSON.stringify(ACCOUNT)}), now: () => ${NOW} });
    console.log(JSON.stringify({ result, pressed }));
  `], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(stderr).toBe("");
  expect(code).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({ pressed: [], result: { code: 0, value: { status: "no_action",
    followers: { skipped: { duplicate_follow_return: 3 } } } } });
  expect(await readFile(journalPath(), "utf8")).toBe(before);
});
test("uncertain presses remain pending across runs while an independent reactor progresses", async () => {
  const first = await runFollowerOnly(select, ports(fake({ members: [alice, bob], follow: () => ({ status: "uncertain" }) })));
  expect(first).toMatchObject({ code: 1, value: { status: "follow_back_recorded",
    followReturns: [{ targetUsername: "alice", status: "uncertain" }, { targetUsername: "bob2", status: "uncertain" }] } });
  const before = await readFile(journalPath(), "utf8");
  calls = [];
  const second = await runFollowerOnly(select, ports(fake({ members: [alice, bob] })));
  expect(second).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending" } });
  expect(await readFile(journalPath(), "utf8")).toBe(before);
  const reactors = await runReactorReturns(select, ports(fake({ members: [alice, bob], cards: [like("dana")] })));
  expect(reactors).toMatchObject({ code: 0, value: { status: "recorded", entry: { targetUsername: "dana", status: "succeeded" } } });
  expect(press()).toEqual([]);
  expect((await store().read()).followReturns).toEqual(JSON.parse(before).followReturns);
});
test("a renamed actor keeps its numeric identity and a reused handle never earns a second follow", async () => {
  await runFollowerOnly(select, ports(fake({ members: [alice] })));
  calls = [];
  const renamed = await runFollowerOnly(select, ports(fake({ members: [member("alice_new", "8001")] })));
  const reused = await runFollowerOnly(select, ports(fake({ members: [member("alice", "9999")] })));
  for (const run of [renamed, reused]) expect(run.value).toMatchObject({ status: "no_action", followers: { skipped: { duplicate_follow_return: 1 } } });
  expect(press()).toEqual([]);
  expect(await store().read()).toMatchObject({ followReturns: [{ targetUsername: "alice", targetId: "8001", status: "succeeded" }] });
});
async function oldBundleFollow() {
  await runReactorReturns(select, ports(fake({ capable: false, cards: [like("dana")] })));
  expect((await store().read()).entries[0]).toMatchObject({ targetUsername: "dana", status: "succeeded", actions: { follow: "done" } });
  calls = [];
}
test("a follower whose old bundle follow is no longer in place is followed back once, then never planned again", async () => {
  await oldBundleFollow();
  const before = (await store().read()).entries;
  const dana = member("dana", "8200");
  const run = await runFollowerOnly(select, ports(fake({ members: [dana] }), NOW + 1000));
  expect(run).toMatchObject({ code: 0, value: { status: "follow_back_recorded", followReturn: { targetUsername: "dana", targetId: "8200", status: "succeeded", action: "done" } } });
  expect(calls).toEqual(["followers", "plan:dana", "followBack:dana:8200"]);
  expect((await store().read()).entries).toEqual(before);
  calls = [];
  // The relation still shows not-following (e.g. the follow was removed again): the succeeded follow-return blocks any repeat.
  const again = await runFollowerOnly(select, ports(fake({ members: [dana] }), NOW + 2000));
  expect(again.value).toMatchObject({ status: "no_action", followers: { skipped: { duplicate_follow_return: 1 } } });
  expect(calls).toEqual(["followers"]);
  expect((await store().read()).followReturns).toHaveLength(1);
});
test("an old bundle follow never causes a click for a follower the live relation or profile shows as followed", async () => {
  await oldBundleFollow();
  const live = await runFollowerOnly(select, ports(fake({ members: [member("dana", "8200", { following: true })] }), NOW + 1000));
  expect(live.value).toMatchObject({ status: "no_action", followers: { skipped: { already_following: 1 } } });
  expect(calls).toEqual(["followers"]);
  calls = [];
  const stale = await runFollowerOnly(select, ports(fake({ members: [member("dana", "8200")], plan: () => ({ status: "ok", value: "already" }) }), NOW + 2000));
  expect(stale.value).toMatchObject({ status: "no_action" });
  expect(calls).toEqual(["followers", "plan:dana"]);
  expect(press()).toEqual([]);
  expect((await store().read()).followReturns ?? []).toEqual([]);
});
test("an unresolved actor does not block a different person's eligible follow-back", async () => {
  await oldBundleFollow();
  await runFollowerOnly(select, ports(fake({ members: [alice], follow: () => ({ status: "uncertain" }) }), NOW + 1000));
  calls = [];
  const blocked = await runFollowerOnly(select, ports(fake({ members: [member("dana", "8200")] }), NOW + 2000));
  expect(blocked).toMatchObject({ code: 0, value: { status: "follow_back_recorded", followReturn: { targetUsername: "dana", status: "succeeded" } } });
  expect(calls).toEqual(["followers", "plan:dana", "followBack:dana:8200"]);
  expect((await store().read()).followReturns?.[0]).toMatchObject({ targetUsername: "alice", status: "uncertain" });
});
test("a list bound to a different owner is a hard stop with nothing reserved", async () => {
  const wrong = await runFollowerOnly(select, ports(fake({ scan: { status: "ok", value: scanOf([alice], { ownerUsername: "someone_else" }) } })));
  expect(wrong).toMatchObject({ code: 1, value: { status: "blocked", reason: "identity_mismatch" } });
  const adapter = await runFollowerOnly(select, ports(fake({ scan: { status: "blocked", reason: "identity_mismatch", detail: "followers_owner_mismatch" } })));
  expect(adapter).toMatchObject({ code: 1, value: { status: "blocked", reason: "identity_mismatch" } });
  expect(press()).toEqual([]);
  await expect(readFile(journalPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});
test("an unscoped unreadable follower list stops reactors and is never reported as empty", async () => {
  const scan: BrowserResult<FollowerScan> = { status: "blocked", reason: "missing_data", detail: "followers_graphql_errors" };
  const run = await runReactorReturns(select, ports(fake({ scan, cards: [] })));
  expect(run).toMatchObject({ code: 1, value: { status: "blocked", reason: "missing_data", detail: "followers_graphql_errors" } });
  expect(calls).toEqual(["followers"]);
  const only = await runFollowerOnly(select, ports(fake({ scan })));
  expect(only).toMatchObject({ code: 1, value: { status: "blocked", reason: "missing_data", detail: "followers_graphql_errors" } });
});
test("follower-first scheduling follows once, then the reactor path still earns a complete reaction bundle", async () => {
  const run = await runReactorReturns(select, ports(fake({ members: [alice, bob, carol], cards: [like("dana")] })));
  expect(run.value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "alice" } });
  expect(calls).toEqual(["followers", "plan:alice", "followBack:alice:8001"]);
  calls = [];
  const next = await runReactorReturns(select, ports(fake({ members: [alice], cards: [like("dana")] }), NOW + 1000));
  expect(next.value).toMatchObject({ status: "recorded", entry: { targetUsername: "dana", status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } } });
  expect(calls).toEqual(["followers", "activity", "evidence:dana", "latest:dana", "follow", "like", "repost"]);
});
test("all-interactions preserves one follower reservation before rotating to reactor work", async () => {
  const browser = fake({ members: [alice, bob, carol], cards: [like("dana")] });
  const options = { ...select, persona: "eunji" as const, queries: ["스하리"], invitations: false };
  const first = await runAllInteractions(options, ports(browser));
  expect(first.value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "alice" } });
  expect(press()).toEqual(["followBack:alice:8001"]);
  expect((await store().read()).followReturns).toHaveLength(1);
  calls = [];
  const next = await runAllInteractions(options, ports(browser, NOW + 1000));
  expect(next.value).toMatchObject({ status: "recorded", entry: { targetUsername: "dana", status: "succeeded" } });
  expect(press()).toEqual([]);
});
test("a follow-only receipt never completes or suppresses a later like/repost bundle for the same person", async () => {
  await runFollowerOnly(select, ports(fake({ members: [member("dana", "8200")] })));
  const journal = await store().read();
  expect(journal.entries).toEqual([]);
  expect(handledActors(journal).has("dana")).toBe(false);
  calls = [];
  const later = await runReactorReturns(select, ports(fake({ members: [member("dana", "8200")], cards: [like("dana")] }), NOW + 1000));
  expect(later.value).toMatchObject({ status: "recorded", entry: { targetUsername: "dana", actions: { follow: "done", like: "done", repost: "done" } } });
  expect(calls.filter(name => ["like", "repost"].includes(name))).toEqual(["like", "repost"]);
  expect((await store().read()).followReturns).toHaveLength(1);
});
test("an operator-pinned post and an adapter without the capability keep the activity path unchanged", async () => {
  const pinned = await runReactorReturns({ ...select, expect: "7100" }, ports(fake({ members: [alice], cards: [] })));
  expect(pinned.value).toMatchObject({ status: "no_action" });
  expect(calls).toEqual(["activity"]);
  calls = [];
  const legacy = await runReactorReturns(select, ports(fake({ capable: false, cards: [] })));
  expect(legacy).toEqual({ code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [], collected: { reply: 0, like: 0, repost: 0, follow: 0, ignored: 0 } } });
  expect(calls).toEqual(["activity"]);
  expect(await runFollowerOnly(select, ports(fake({ capable: false })))).toMatchObject({ code: 1, value: { unavailable: [{ detail: "follow_back_unsupported" }] } });
});

// CLI: the trusted reactor grant, review mode, holds and the browser-only scope all precede any follower work.
const base = { SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT };
const args = ["run", "--execute", "--browser-only", "--followers-only"];
const saved = { ...process.env };
async function cli(argv: readonly string[], file: Record<string, string>, browser: ThreadsBrowser = fake({ members: [alice] })) {
  for (const key of ["SNS_REACTOR_RETURNS_ENABLED", "SNS_OPERATION_MODE", "SNS_WRITES_PAUSED"]) delete process.env[key];
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  let opened = 0;
  const options: unknown[] = [];
  try {
    const code = await runReciprocityCli(argv, { environment: async () => ({ ...base, ...file }), dataDir: dir, now: () => NOW,
      browser: async option => { opened += 1; options.push(option); return browser; } });
    return { code, opened, options, out: JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? "null")) as unknown };
  } finally { process.env = { ...saved }; }
}
test("the CLI follows back only under the trusted reactor grant and opens no browser in review mode without it", async () => {
  expect(await cli(args, {})).toMatchObject({ code: 0, opened: 0, out: { status: "paused", reason: "owner_review_required" } });
  const run = await cli(args, { SNS_REACTOR_RETURNS_ENABLED: "true", SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" });
  expect(run).toMatchObject({ code: 0, opened: 1, out: { status: "follow_back_recorded", followReturn: { targetUsername: "alice", action: "done" } } });
  expect(run.options[0]).not.toHaveProperty("expectedBrowserId");
  expect(press()).toEqual(["followBack:alice:8001"]);
});
test("the CLI followers-only path drains all verified followers even with --limit 1", async () => {
  const run = await cli([...args, "--limit", "1"], { SNS_REACTOR_RETURNS_ENABLED: "true" }, fake({ members: [alice, bob, carol] }));
  expect(run).toMatchObject({ code: 0, opened: 1, out: { status: "follow_back_recorded",
    followReturns: [{ targetUsername: "alice" }, { targetUsername: "bob2" }, { targetUsername: "carol" }] } });
  expect(press()).toEqual(["followBack:alice:8001", "followBack:bob2:8002", "followBack:carol:8003"]);
});
test("the CLI keeps global holds and exclusivity while pending targets remain local", async () => {
  const grant = { SNS_REACTOR_RETURNS_ENABLED: "true" };
  expect(await cli(args, { ...grant, SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_1" })).toMatchObject({ code: 0, opened: 0, out: { status: "paused" } });
  expect(await cli(["run", "--execute", "--browser-only", "--followers-only", "--reactors-only"], grant)).toMatchObject({ code: 1, opened: 0, out: { reason: "followers_only" } });
  expect(await cli(["run", "--execute", "--followers-only"], grant)).toMatchObject({ code: 1, opened: 0, out: { reason: "followers_only" } });
  expect(await cli(["status", "--followers-only"], grant)).toMatchObject({ code: 1, opened: 0, out: { reason: "followers_only" } });
  await runFollowerOnly(select, ports(fake({ members: [bob], follow: () => ({ status: "uncertain" }) })));
  calls = [];
  expect(await cli(args, grant)).toMatchObject({ code: 0, opened: 1, out: { status: "follow_back_recorded",
    followReturn: { targetUsername: "alice", status: "succeeded" } } });
  expect(press()).toEqual(["followBack:alice:8001"]);
  expect(await cli(["status"], grant)).toMatchObject({ code: 0, out: { status: "status", followedBack: 1,
    unresolved: { targetUsername: "bob2", status: "uncertain" } } });
});
test("a browser-namespace account binds the follower list to its configured web viewer", async () => {
  const jieun = { SNS_PERSONA: "jieun", THREADS_USERNAME: "demo_acct_2", SNS_JIEUN_THREADS_USERNAME: "demo_acct_2",
    SNS_ACCOUNT_NAMESPACE: "browser", SNS_BROWSER_ACCOUNT_ID: "20000000002", SNS_REACTOR_RETURNS_ENABLED: "true" };
  for (const key of ["SNS_REACTOR_RETURNS_ENABLED", "SNS_OPERATION_MODE", "SNS_WRITES_PAUSED"]) delete process.env[key];
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  const options: unknown[] = [];
  const browser: ThreadsBrowser = { ...fake({ members: [] }), identity: async () => ({ status: "ok", value: "demo_acct_2" }),
    followers: async () => ({ status: "ok", value: scanOf([], { ownerUsername: "demo_acct_2", ownerId: "20000000002" }) }) };
  try {
    const code = await runReciprocityCli(args, { environment: async () => jieun, dataDir: dir, now: () => NOW,
      identity: async () => ({ status: async () => ({ status: "ok", value: { source: "threads-web-graphql", browserUserId: "20000000002", username: "demo_acct_2", capturedAt: NOW } }),
        close: async () => undefined }),
      browser: async option => { options.push(option); return browser; } });
    expect(code).toBe(0);
    expect(options).toHaveLength(1);
    expect(options[0]).toMatchObject({ expectedUsername: "demo_acct_2", expectedBrowserId: "20000000002" });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: "no_action", accountNamespace: "browser", followers: { members: 0 } });
  } finally { process.env = { ...saved }; }
});
