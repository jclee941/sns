import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { followRefusalCooldown } from "../../../src/engagement/follow-refusal-guard";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { runAllInteractions, runFollowerOnly, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { processExitCode } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { writeIncomingReply } from "../../../src/content/incoming-reply";
import type { IncomingReplyContext } from "../../../src/content/incoming-reply";
import { NOW as WEB_NOW, OWNER as WEB_OWNER, wireFixture } from "../web-api/fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "fixture_owner", START = 1793773800000, HOUR = 3_600_000;
const names = ["alice", "bob", "carol", "dana", "erin"];
const directories: string[] = [];
beforeEach(() => spyOn(console, "error").mockImplementation(() => undefined));
afterEach(async () => { for (const path of directories.splice(0)) await removeTempDir(path); });

const refused = (n: number, attemptedAt: number): ReciprocityEntry => ({ source: "discovery", targetUsername: `refused_${n}`,
  targetWebId: String(300 + n), postId: String(7000 + n), attemptedAt, status: "uncertain",
  actions: { follow: "uncertain", like: "pending", repost: "pending" } } as ReciprocityEntry);
const settled = (n: number, attemptedAt: number, follow: "done" | "already"): ReciprocityEntry => ({ source: "discovery",
  targetUsername: `settled_${n}`, targetWebId: String(400 + n), postId: String(7500 + n), attemptedAt, status: "succeeded",
  completedAt: attemptedAt + 1000, actions: { follow, like: "done", repost: "done" } } as ReciprocityEntry);
const candidates: readonly BrowserCandidate[] = names.map((username, index) => ({ id: String(8001 + index), username,
  webActorId: String(9001 + index), text: "스하리 같이 해요", permalink: `https://www.threads.com/@${username}/post/Target${index}`,
  evidence: { publishedAt: START - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } }));

async function setup(entries: readonly ReciprocityEntry[] = [], mode: { follow: "uncertain" | "done" } = { follow: "uncertain" }) {
  const dir = await createTempDir("follow-refusal-");
  directories.push(dir);
  await writeFile(join(dir, "reciprocity-7001.json"), JSON.stringify({ version: 1, accountId: "7001",
    updatedAt: START - 1, entries }), { mode: 0o600 });
  const store = createReciprocityStore(dir, "7001"), calls: string[] = [];
  let clock = START;
  const forbidden = async (): Promise<never> => { throw new Error("unrelated workflow"); };
  const browser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    discover: async () => { calls.push("discover"); return { status: "ok", value: candidates }; },
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: async () => { calls.push("follow"); return { status: mode.follow }; },
    like: async () => { calls.push("like"); return { status: "done" }; },
    repost: async () => { calls.push("repost"); return { status: "done" }; },
    reply: async (target: BrowserCandidate) => { calls.push("reply"); return { status: "done",
      permalink: `https://www.threads.com/@${OWNER}/post/Reply${target.id}` }; },
    inboundAuthors: forbidden, latestPost: forbidden, replyCards: forbidden, commenterProof: forbidden, activityCards: forbidden,
    reactionEvidence: forbidden, incomingComment: forbidden, replyToComment: forbidden, close: async () => undefined,
  } as unknown as ThreadsBrowser;
  const ports = { browser, store, owner: OWNER, now: () => clock, writeComment: async () => "책 속 문장이 오래 남겠네" };
  const options = { owner: OWNER, persona: "eunji" as const, personaContext: async () => undefined, queries: ["스하리"], limit: 10, execute: true };
  const run = () => runInvitationFirst(options, ports, false);
  const exchanges = async () => (await store.read()).entries.filter(entry => entry.source === "discovery" && entry.attemptedAt >= START);
  return { dir, store, calls, browser, ports, options, run, exchanges, at: (time: number) => { clock = time; } };
}
const threeRefused = (last = START - 1000) => [refused(1, last - 2000), refused(2, last - 1000), refused(3, last)];
const cooldown = { source: "discovery", detail: "follow_refusal_cooldown" };

test("two refused follows do not activate the guard; the third does", () => {
  expect(followRefusalCooldown([refused(1, START - 2000), refused(2, START - 1000)], START)).toBeNull();
  expect(followRefusalCooldown(threeRefused(), START)).toEqual({ retryAt: START - 1000 + HOUR, streak: 3, trigger: "streak" });
});

test("a re-engagement of an earlier engaged actor dispatches no follow and never dilutes the refusal measures", () => {
  const earlier = settled(1, START - 9000, "done");
  const again = { ...settled(1, START - 500, "already"), postId: "7600" } as ReciprocityEntry;
  expect(followRefusalCooldown([earlier, ...threeRefused(), again], START))
    .toEqual({ retryAt: START - 1000 + HOUR, streak: 3, trigger: "streak" });
  // A first engagement of that actor is a real settled follow and still lowers the streak.
  expect(followRefusalCooldown([...threeRefused(), again], START)).toBeNull();
});

test("two refusals leave discovery running; a real refused follow on top of them activates the guard", async () => {
  const f = await setup([refused(1, START - 2000), refused(2, START - 1000)]);
  await f.run();
  expect(f.calls).toContain("discover");
  expect(f.calls.filter(call => call === "follow")).toHaveLength(1);
  expect((await f.exchanges())[0]).toMatchObject({ status: "uncertain", actions: { follow: "uncertain" } });
  f.calls.length = 0;
  f.at(START + 1000);
  const guarded = await f.run();
  expect(guarded.value).toMatchObject({ unavailable: [cooldown] });
  expect(f.calls).toEqual([]);
});

test("three refusals: no search, no follow, cooldown reported, event printed, run is not a failure", async () => {
  const f = await setup(threeRefused());
  const before = await readFile(join(f.dir, "reciprocity-7001.json"), "utf8");
  const result = await f.run();
  expect(f.calls).toEqual([]);
  expect(result.value).toMatchObject({ unavailable: [cooldown], checkedPosts: 0 });
  expect(result.code).toBe(0);
  expect(processExitCode({ code: result.code, status: result.value.status })).toBe(0);
  expect(console.error).toHaveBeenCalledWith(JSON.stringify({ event: "discovery_follow_cooldown", retryAt: START - 1000 + HOUR, streak: 3, trigger: "streak" }));
  expect(await readFile(join(f.dir, "reciprocity-7001.json"), "utf8")).toBe(before);
});

test("during overlapping waits discovery can engage an already-followed actor but must not follow a ready actor", async () => {
  const f = await setup(threeRefused());
  const options = { ...f.options, followRetryAt: START + 1000 };
  // A ready relationship after the provider deadline has passed is still subject to the refusal guard.
  const plan = f.browser.plan;
  f.browser.plan = async target => {
    f.at(START + 1001);
    const current = await plan(target);
    return current.status === "ok" ? { ...current, value: { ...current.value, follow: "ready" } } : current;
  };
  const deferred = await runInvitationFirst(options, f.ports, false);
  expect(deferred.value).toMatchObject({ skipped: candidates.map(({ username }) =>
    ({ username, reason: "follow_refusal_cooldown" })), unavailable: [cooldown] });
  expect(f.calls).toContain("discover");
  expect(await f.exchanges()).toEqual([]);
  f.at(START);
  f.calls.length = 0;
  f.browser.plan = async target => {
    const current = await plan(target);
    return current.status === "ok" ? { ...current, value: { ...current.value, follow: "already" } } : current;
  };
  expect(await runInvitationFirst(options, f.ports, false)).toMatchObject({ code: 0, value: { status: "recorded",
    entry: { status: "succeeded", actions: { follow: "already", like: "done", repost: "done" } } } });
  expect(f.calls).not.toContain("follow");
});

test("exactly sixty minutes after the newest refusal the guard is off and one exchange proceeds; a fourth refusal re-arms it", async () => {
  const f = await setup(threeRefused());
  f.at(START - 1000 + HOUR - 1);
  await f.run();
  expect(f.calls).toEqual([]);
  f.at(START - 1000 + HOUR);
  await f.run();
  expect(f.calls.filter(call => call === "discover")).toHaveLength(1);
  expect(f.calls.filter(call => call === "follow")).toHaveLength(1);
  expect(await f.exchanges()).toHaveLength(1);
  f.calls.length = 0;
  f.at(START - 1000 + HOUR + 59 * 60_000);
  expect((await f.run()).value).toMatchObject({ unavailable: [cooldown] });
  expect(f.calls).toEqual([]);
  f.at(START - 1000 + 2 * HOUR);
  await f.run();
  expect(f.calls).toContain("discover");
});

test("a success ends the guard", async () => {
  const f = await setup(threeRefused(), { follow: "done" });
  f.at(START - 1000 + HOUR);
  await f.run();
  expect(await f.exchanges()).toMatchObject([{ status: "succeeded", actions: { follow: "done" } }]);
  f.calls.length = 0;
  f.at(START - 1000 + HOUR + 1000);
  await f.run();
  expect(f.calls).toContain("discover");
});

test.each(["done", "already"] as const)("an entry reconciled to follow %s breaks the streak", follow => {
  expect(followRefusalCooldown([refused(1, START - 3000), refused(2, START - 2000), settled(3, START - 1000, follow)], START)).toBeNull();
  expect(followRefusalCooldown([refused(1, START - 3000), settled(2, START - 2000, follow), refused(3, START - 1000), refused(4, START - 500)], START)).toBeNull();
  expect(followRefusalCooldown([refused(1, START - 3000), refused(2, START - 2000), refused(3, START - 1000), settled(4, START - 3500, follow)], START))
    .toMatchObject({ streak: 3 });
});

test("follow-backs and the other exchange phases keep running while the guard is active", async () => {
  const f = await setup(threeRefused());
  const calls = f.calls;
  const follower = { username: "fan", id: "5551", relation: { followedBy: true, following: false, outgoingRequest: false } };
  const browser = { ...f.browser,
    followers: async () => { calls.push("followers"); return { status: "ok", value: { ownerId: "1", ownerUsername: OWNER, members: [follower],
      pages: 1, complete: true, malformed: 0 } }; },
    planFollowBack: async () => ({ status: "ok", value: "ready" }),
    followBack: async () => { calls.push("followBack"); return { status: "done" }; },
  } as unknown as ThreadsBrowser;
  const ports = { ...f.ports, browser };
  const only = await runFollowerOnly({ owner: OWNER, limit: 5, execute: true }, ports);
  expect(only).toMatchObject({ code: 0, value: { status: "follow_back_recorded", followReturn: { status: "succeeded" } } });
  expect(calls).toEqual(["followers", "followBack"]);

  calls.length = 0;
  const empty = { ...browser, followers: async () => ({ status: "ok", value: { ownerId: "1", ownerUsername: OWNER, members: [],
    pages: 1, complete: true, malformed: 0 } }),
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    inboundAuthors: async () => ({ status: "ok", value: [] }) } as unknown as ThreadsBrowser;
  const all = await runAllInteractions({ owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 10, execute: true, invitations: true },
    { ...ports, browser: empty });
  expect(all.code).toBe(0);
  expect(all.value).toMatchObject({ unavailable: expect.arrayContaining([cooldown]) });
  expect(calls).not.toContain("discover");
  expect(calls).not.toContain("follow");
});

test("incoming-comment likes and replies run while the guard is active", async () => {
  const web = await wireFixture();
  try {
    const entries = [1, 2, 3].map(n => refused(n, WEB_NOW - 3000 + n));
    await writeFile(join(web.dir, "reciprocity-70007.json"), JSON.stringify({ version: 1, accountId: "70007", updatedAt: WEB_NOW - 1000, entries }));
    expect(followRefusalCooldown(entries, WEB_NOW)).not.toBeNull();
    web.incoming.caption.text = "Nice outfit";
    const result = await runIncomingComments({ owner: WEB_OWNER.username, limit: 1, execute: true }, {
      browser: web.api, store: createReciprocityStore(web.dir, "70007"), discovery: createDiscoveryStore(web.dir, "70007"),
      now: () => WEB_NOW, writeReply: (body: string, context: IncomingReplyContext) => writeIncomingReply({ body, ...context, persona: "eunji" },
        async () => ({ text: "반가워 또 얘기하자" }), async () => true) });
    expect(result).toMatchObject({ code: 0, value: { status: "recorded", liked: 1, replied: 1, failed: 0 } });
  } finally { await web.dispose(); }
});

// Oldest to newest; a = settled follow, X = refused follow, p = never dispatched.
const pattern = (marks: string, newest = START - 1000): ReciprocityEntry[] => [...marks].map((mark, index) => {
  const at = newest - (marks.length - 1 - index) * 1000;
  return mark === "X" ? refused(index, at) : mark === "p" ? { ...refused(index, at), actions: { follow: "pending", like: "pending", repost: "pending" } } as ReciprocityEntry
    : settled(index, at, "done");
});

test("four refused of the ten newest does not activate the rate rule", () => {
  expect(followRefusalCooldown(pattern("oXoXoXoooX".replaceAll("o", "a")), START)).toBeNull();
});

test("five refused of the ten newest with alternating order activates the rate rule from the newest refusal", () => {
  expect(followRefusalCooldown(pattern("XaXaXaXaXa"), START)).toEqual({ retryAt: START - 2000 + HOUR, streak: 0, trigger: "rate" });
  expect(followRefusalCooldown(pattern("aXaXaXaXaX"), START)).toEqual({ retryAt: START - 1000 + HOUR, streak: 1, trigger: "rate" });
});

test("the rate window expires sixty minutes after its newest refusal and fewer than ten entries never trigger it", () => {
  const entries = pattern("aXaXaXaXaX");
  expect(followRefusalCooldown(entries, START - 1000 + HOUR - 1)).toMatchObject({ trigger: "rate" });
  expect(followRefusalCooldown(entries, START - 1000 + HOUR)).toBeNull();
  expect(followRefusalCooldown(pattern("XaXaXaXaX"), START)).toBeNull();
});

test("a success lowers the rate and pending entries are not counted as attempts", () => {
  expect(followRefusalCooldown([...pattern("aXaXaXaXaX"), settled(98, START - 600, "done"), settled(99, START - 500, "done")], START)).toBeNull();
  expect(followRefusalCooldown(pattern("XaXaXaXaXapppp"), START)).toMatchObject({ trigger: "rate" });
  expect(followRefusalCooldown(pattern("XaXaXaXapppppp"), START)).toBeNull();
  expect(followRefusalCooldown(pattern("XaXaXaXaXaXpaXp"), START)).toMatchObject({ trigger: "rate" });
});

test("three in a row still report the streak trigger even inside a high-rate window", () => {
  expect(followRefusalCooldown(pattern("aXaXaXaXXX"), START)).toMatchObject({ streak: 3, trigger: "streak" });
  expect(followRefusalCooldown(pattern("XXX"), START)).toMatchObject({ streak: 3, trigger: "streak" });
});
