import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as writer from "../../../src/content/writer";
import { writeIncomingReply } from "../../../src/content/incoming-reply";
import type { IncomingReplyContext } from "../../../src/content/incoming-reply";
import type { BrowserActionResult, BrowserCandidate, BrowserCommentResult, BrowserResult, FollowBackResult, FollowerMember, ReactionCard, ThreadsBrowser } from "../../../src/engagement/browser";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityActions, ReciprocityComment, ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { owedReturnCards, runAllInteractions, runBrowserReciprocity, runInvitationFirst, runOwedReturns } from "../../../src/engagement/reciprocity-browser-run";
import { EXCHANGE, inExchange, settlement } from "../../../src/engagement/exchange-budget";
import { acknowledgeParticipation, replyToIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { executeBrowserReciprocity } from "../../../src/engagement/reciprocity-browser";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1793064000000, MINUTE = 60_000, ORIGIN = "https://www.threads.com";
const INVITE = "오늘도 스하리 = 반하리 하실 분 모여요 환영합니다";
const PLAIN = "평범한 오후의 짧은 글입니다 오늘도 화이팅";
const GENERATED = "서로 이야기 나누자";
const originalWriteComment = writer.writeReciprocityComment;
let dir: string, calls: string[], clock: number;
let generatedComment: ReturnType<typeof spyOn<typeof writer, "writeReciprocityComment">>;
const writeReply = (body: string, context: IncomingReplyContext) => writeIncomingReply({
  ...context, body, persona: "eunji", personaContext: async () => undefined,
}, async () => ({ text: ["반가워 책 얘기 나눠", "오늘도 편하게 들러", "좋은 글 서로 읽자", "자주 소식 전하자"][context.previousReplies?.length ?? 0] ?? "함께 읽는 재미가 있지" }), async () => true);

type Script = {
  readonly cards?: readonly ReactionCard[];
  readonly found?: readonly BrowserCandidate[];
  readonly activityTakesMs?: number;
  readonly followerCapability?: boolean;
  readonly members?: readonly FollowerMember[];
  readonly identityOwner?: string;
  readonly incomingBody?: string;
  readonly incomingLevel?: number | null;
  readonly commentLike?: BrowserActionResult;
  readonly followBackResult?: FollowBackResult;
  readonly readBack?: BrowserResult<{ readonly permalink: string; readonly parent: BrowserCandidate }>;
  readonly actions?: Partial<Readonly<Record<"follow" | "like" | "repost", BrowserActionResult>>>;
  readonly reply?: BrowserCommentResult;
  /** The click dies mid-flight: the dispatch happened but its outcome never returns. */
  readonly crash?: "follow" | "like" | "repost" | "reply";
};
const like = (actor: string): ReactionCard => ({ kind: "like", actor, parentPath: `/@${OWNER}/post/Own1`, cardAt: NOW - 1000, others: 0 });
const post = (name: string, id: string, text: string): BrowserCandidate => ({
  id, username: name, webActorId: String(9000 + name.charCodeAt(0)), text, permalink: `${ORIGIN}/@${name}/post/T${id}`,
  evidence: { publishedAt: NOW - 3_600_000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } });
function fake(script: Script = {}): ThreadsBrowser {
  const forbidden = (name: string) => async () => { calls.push(name); return { status: "blocked", reason: "browser_error", detail: name } as const; };
  const act = (name: "follow" | "like" | "repost") => async (): Promise<BrowserActionResult> => {
    calls.push(name);
    if (script.crash === name) throw new Error("dispatch died");
    return script.actions?.[name] ?? { status: "done" };
  };
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: script.identityOwner ?? OWNER }),
    activityCards: async () => {
      calls.push("activity");
      clock += script.activityTakesMs ?? 0;
      const items = script.cards ?? [];
      return { status: "ok", value: { cards: items.length, items, ignored: [] } };
    },
    reactionEvidence: async card => {
      calls.push(`evidence:${card.actor}`);
      if (card.kind !== "like") throw new TypeError("fixture supports likes only");
      return { status: "ok", value: { source: "threads-activity-card", kind: "like", actor: card.actor, cardAt: card.cardAt,
        parentId: "5001", parentPermalink: `${ORIGIN}${card.parentPath}` } };
    },
    latestPost: async user => { calls.push(`latest:${user}`); return { status: "ok", value: post(user,
      user === "fixture_actor_1" ? "18000000000000001" : user === "bob" ? "8001" : String(7000 + user.charCodeAt(0)), INVITE) }; },
    discover: async query => { calls.push(`discover:${query}`); return { status: "ok", value: script.found ?? [] }; },
    reply: async candidate => {
      calls.push("reply");
      if (script.crash === "reply") throw new Error("dispatch died");
      return script.reply ?? { status: "done", permalink: `${ORIGIN}/@${OWNER}/post/C${candidate.id}` };
    },
    inboundAuthors: forbidden("inboundAuthors"), replyCards: forbidden("replyCards"), commenterProof: forbidden("commenterProof"),
    incomingComment: async card => {
      calls.push(`proof:${card.commenter}`);
      return { status: "ok", value: { body: script.incomingBody ?? "고마워", parentText: "책 이야기 나눠",
        ...(script.incomingLevel === null ? {} : { replyLevel: script.incomingLevel ?? 1 }), evidence: {
        commenter: card.commenter, parentId: "5001", parentPermalink: `${ORIGIN}/@${OWNER}/post/Own1`,
        replyId: String(6000 + card.commenter.charCodeAt(0)), replyPermalink: `${ORIGIN}${card.replyPath}`, repliedAt: NOW - 600_000 } } };
    },
    replyToComment: async incoming => { calls.push("ack"); return { status: "done", permalink: `${ORIGIN}/@${OWNER}/post/Ack${incoming.evidence.replyId}` }; },
    ...(script.commentLike === undefined ? {} : { likeComment: async incoming => {
      calls.push(`commentLike:${incoming.evidence.replyId}`);
      return script.commentLike!;
    } }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: act("follow"), like: act("like"), repost: act("repost"), close: async () => undefined,
    ...(script.readBack === undefined ? {} : { persistedReply: async () => { calls.push("readBack"); return script.readBack ?? { status: "blocked", reason: "missing_data", detail: "unset" }; } }),
  };
  if (script.followerCapability === false) return browser;
  return { ...browser,
    followers: async () => { calls.push("followers"); return { status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER, members: script.members ?? [],
      pages: 1, complete: true, malformed: 0 } }; },
    planFollowBack: async () => ({ status: "ok", value: "ready" }),
    followBack: async target => { calls.push(`followBack:${target.username}`); return script.followBackResult ?? { status: "done" }; } };
}
const store = () => createReciprocityStore(dir, ACCOUNT);
const journalPath = () => join(dir, `reciprocity-${ACCOUNT}.json`);
const effects = () => calls.filter(name => ["reply", "follow", "like", "repost"].includes(name));
const options = { owner: OWNER, persona: "eunji", personaContext: async () => undefined,
  queries: ["스하리"], limit: 10, execute: true, invitations: true } as const;
const run = (script: Script, overrides: Partial<Parameters<typeof runAllInteractions>[0]> = {}) =>
  runAllInteractions({ ...options, ...overrides }, { browser: fake(script), store: store(), now: () => clock,
    writeReply });

beforeEach(async () => {
  dir = await createTempDir("all-interactions-"); calls = []; clock = NOW;
  generatedComment = spyOn(writer, "writeReciprocityComment").mockImplementation(input =>
    originalWriteComment(input, async () => ({ text: GENERATED }), async () => true));
});
afterEach(async () => { generatedComment.mockRestore(); await removeTempDir(dir); });

test("legacy discovery reserves a contextual answer before a failed follow without a fixed fallback", async () => {
  const browser = fake({ found: [post("bob", "8002", INVITE)],
    actions: { follow: { status: "blocked", reason: "browser_error", detail: "follow" } } });
  browser.inboundAuthors = async () => ({ status: "ok", value: [] });
  const write = spyOn(writer, "writeReciprocityComment").mockImplementation(input =>
    originalWriteComment(input, async () => ({ text: "서로 책 이야기 나누자" }), async () => true));
  let result: Awaited<ReturnType<typeof runBrowserReciprocity>>;
  try {
    result = await runBrowserReciprocity({ ...options, persona: "eunji" }, { browser, store: store(), now: () => clock });
  } finally {
    write.mockRestore();
  }

  expect(result).toMatchObject({ code: 1, value: { status: "recorded", entry: {
    status: "rejected", comment: { status: "pending", text: "서로 책 이야기 나누자" },
    actions: { follow: "pending", like: "pending", repost: "pending" },
  } } });
  expect(effects()).toEqual(["follow"]);
});

test("ordinary incoming text cannot invent return debt when its generated reply resembles an acknowledgement", async () => {
  const browser = fake({ incomingBody: "커피 맛있었어?" });
  const incoming = await browser.incomingComment({ commenter: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 });
  if (incoming.status !== "ok") throw new TypeError("fixture incoming proof");
  const result = await replyToIncomingComment(incoming.value, "반하리", options, {
    reply: (comment, text) => browser.replyToComment(comment, text), store: store(), now: () => clock,
  });
  expect(result.status).toBe("reply_recorded");
  expect(owedReturnCards(await store().read(), { owner: OWNER, now: clock })).toEqual([]);
});

test.each(["duplicate", "model failure"] as const)("%s stops invitation generation before a new effect reservation", async scenario => {
  const attemptedAt = NOW - 2 * 86_400_000;
  const old = { source: "discovery", targetUsername: "oldactor", targetWebId: "9900", postId: "8100",
    attemptedAt, completedAt: attemptedAt, status: "succeeded", actions: { follow: "done", like: "done", repost: "done" },
    comment: { status: "done", text: "반하리", permalink: `${ORIGIN}/@${OWNER}/post/OldReply` } } as const;
  await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: attemptedAt, entries: [old] }) + "\n");
  const write = spyOn(writer, "writeReciprocityComment").mockImplementation(input => originalWriteComment(input, async () => {
    if (scenario === "model failure") throw new TypeError("fixture model unavailable");
    return { text: "반하리" };
  }, async () => true));
  try {
    const result = await runInvitationFirst({ ...options, persona: "eunji" }, {
      browser: fake({ found: [post("bob", "8001", INVITE)] }), store: store(), now: () => clock,
    });
    expect(result.value).toMatchObject({ status: "no_action", skipped: [{ username: "bob",
      reason: scenario === "duplicate" ? "duplicate_comment" : "generation_failed" }] });
    expect((await store().read()).entries).toEqual([old]);
    expect(effects()).toEqual([]);
  } finally { write.mockRestore(); }
});

test("invitation admission rechecks reply text when history changes during generation", async () => {
  const text = "커피는 연하게 마셔";
  const browser = fake({ found: [post("bob", "8001", INVITE)] });
  const ports = { browser, store: store(), now: () => clock, owner: OWNER };
  const result = await runInvitationFirst(options, { ...ports, writeComment: async input => {
    expect(input.previousComments).toEqual([]);
    expect(await executeBrowserReciprocity({ ...post("carol", "8002", INVITE), source: "discovery" },
      text, ports)).toMatchObject({ status: "recorded", entry: { status: "succeeded" } });
    return text + "!";
  } });
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", stage: "preflight",
    outcome: { reason: "invalid_input", detail: "duplicate_comment" } } });
  expect((await store().read()).entries).toMatchObject([{ postId: "8002", status: "succeeded" }]);
  expect((await store().read()).entries).toHaveLength(1);
  expect(effects()).toEqual(["follow", "like", "repost", "reply"]);
});

test.each([
  { name: "completed author", author: "alice", id: "8000", status: "succeeded", age: 1000, confirmed: true },
  { name: "completed post", author: "previous_name", id: "8001", status: "succeeded", age: 1000, confirmed: true },
  { name: "cooling author", author: "alice", id: "8000", status: "rejected", age: 1000, confirmed: false },
  { name: "recently confirmed author", author: "alice", id: "8000", status: "rejected", age: 86_400_000 - 1, confirmed: true },
] as const)("invitation discovery excludes a $name before canonical reads and selects the next author", async scenario => {
  const time = NOW - scenario.age;
  await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: time,
    entries: [{ source: "discovery", targetUsername: scenario.author, postId: scenario.id, attemptedAt: time, completedAt: time,
      status: scenario.status, actions: scenario.confirmed ? { follow: "done", like: "done", repost: "done" } :
        { follow: "pending", like: "pending", repost: "pending" } }] }) + "\n");
  const browser = fake();
  const candidates = [post("alice", "8001", INVITE), post("bob", "8002", INVITE)];
  browser.discover = async (_query, _limit, include) => {
    calls.push(...candidates.filter(candidate => include?.(candidate) !== false).map(candidate => `canonical:${candidate.username}`));
    return { status: "ok", value: candidates.filter(candidate => include?.(candidate) !== false) };
  };
  const result = await runInvitationFirst({ ...options, execute: false }, { browser, store: store(), now: () => clock });
  expect(result.value).toMatchObject({ status: "planned", candidate: { username: "bob" } });
  expect(calls).toEqual(["canonical:bob"]);
});

test.each(["ready", "already"] as const)("an old confirmed author's new post is re-engaged only while the live follow is %s", async follow => {
  const time = NOW - 2 * 86_400_000;
  await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: time,
    entries: [{ source: "discovery", targetUsername: "alice", postId: "8000", attemptedAt: time, completedAt: time,
      status: "rejected", actions: { follow: "done", like: "done", repost: "done" } }] }) + "\n");
  const browser = fake();
  browser.plan = async () => ({ status: "ok", value: { follow, like: "ready" } });
  const candidates = [post("alice", "8001", INVITE), post("bob", "8002", INVITE)];
  browser.discover = async (_query, _limit, include) => {
    calls.push(...candidates.filter(candidate => include?.(candidate) !== false).map(candidate => `canonical:${candidate.username}`));
    return { status: "ok", value: candidates.filter(candidate => include?.(candidate) !== false) };
  };
  const result = await runInvitationFirst({ ...options, execute: false }, { browser, store: store(), now: () => clock });
  expect(calls).toEqual(["canonical:alice", "canonical:bob"]);
  // A no-longer-followed actor is not re-followed through re-engagement; bob (needing a follow) is planned instead.
  expect(result.value).toMatchObject({ status: "planned", candidate: { username: follow === "already" ? "alice" : "bob" } });
});

test.each(["unresolved", "clock_rollback"] as const)("invitation discovery scopes the %s barrier correctly", async status => {
  const entries: readonly ReciprocityEntry[] = status === "unresolved" ? [{ source: "inbound", targetUsername: "alice", postId: "8001",
    attemptedAt: NOW - 2000, status: "uncertain", actions: { follow: "done", like: "uncertain", repost: "pending" } }] : [];
  await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT,
    updatedAt: status === "clock_rollback" ? NOW + 1000 : NOW - 1000, entries }) + "\n");
  const before = await readFile(journalPath(), "utf8");
  const browser = fake({ found: [post("bob", "8002", INVITE)] });
  browser.latestPost = async username => {
    expect(username).toBe("alice");
    return { status: "ok", value: post("alice", "8001", INVITE) };
  };
  const result = await runInvitationFirst(options, { browser,
    store: store(), now: () => clock });
  if (status === "clock_rollback") {
    expect(result.value).toMatchObject({ status });
    expect(calls).toEqual([]);
    expect(await readFile(journalPath(), "utf8")).toBe(before);
  } else {
    expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { targetUsername: "bob", status: "succeeded" } } });
    expect((await store().read()).entries[0]).toEqual(entries[0]);
    expect((await store().read()).entries).toHaveLength(2);
  }
});

test("invitation discovery returns the first provider rate limit without trying another query", async () => {
  const browser = fake();
  browser.discover = async query => { calls.push(query); return { status: "blocked", reason: "rate_limit",
    detail: "web_post_rate_limit", retryAt: NOW }; };
  const result = await runInvitationFirst({ ...options, queries: ["first", "second"] }, { browser, store: store(),
    now: () => clock });
  expect(result).toMatchObject({ code: 1, value: { status: "blocked", reason: "rate_limit", detail: "web_post_rate_limit" } });
  expect(calls).toEqual(["first"]);
});

test.each([
  { status: "blocked", reason: "identity_mismatch", detail: "native_identity" },
  { status: "blocked", reason: "rate_limit", detail: "native_provider", retryAt: NOW + 60_000 },
  { status: "blocked", reason: "browser_error", detail: "native_provider" },
  { status: "blocked", reason: "missing_data", detail: "native_instance" },
] as const)("invitation preflight $detail/$reason stops before reservation", async failure => {
  const browser = fake({ found: [post("alice", "8001", INVITE), post("bob", "8002", INVITE)] });
  const selected: string[] = [];
  browser.plan = async target => { selected.push(target.username); return failure; };
  const result = await runInvitationFirst(options, { browser, store: store(), now: () => clock });
  expect(result).toEqual({ code: 1, value: { status: "blocked", stage: "preflight", outcome: failure } });
  expect(selected).toEqual(["alice"]);
  expect((await store().read()).entries).toEqual([]);
  expect(effects()).toEqual([]);
});

test("continuous eligible followers and reactors do not starve discovery across fresh coordinators", async () => {
  const members = ["dana", "erin", "fiona", "grace"].map((username, index) => ({
    username, id: String(9001 + index), relation: { followedBy: true, following: false, outgoingRequest: false },
  }));
  const observed: string[] = [];
  const dispatches: string[][] = [];
  for (const actor of ["alice", "alice", "alice"]) {
    calls = [];
    const result = await run({ members, cards: [like(actor)], found: [post("carol", "8002", INVITE)] });
    if (result.value.status === "follow_back_recorded") observed.push(result.value.followReturn.source);
    else if (result.value.status === "recorded") observed.push(result.value.entry.source);
    else observed.push(result.value.status);
    dispatches.push(calls.filter(call => call.startsWith("followBack:") || ["reply", "follow", "like", "repost"].includes(call)));
    clock += 1;
  }
  expect(observed.slice(0, 3)).toEqual(["owner-followers", "inbound", "discovery"]);
  expect(dispatches.slice(0, 3)).toEqual([["followBack:dana"], ["follow", "like", "repost"], ["follow", "like", "repost", "reply"]]);
  expect((await store().read()).entries.map(entry => entry.source)).toEqual(["inbound", "discovery"]);
});

test("empty phases fall through in rotated order without losing a follower turn", async () => {
  const members = ["dana", "erin"].map((username, index) => ({
    username, id: String(9001 + index), relation: { followedBy: true, following: false, outgoingRequest: false },
  }));
  expect((await run({ members })).value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "dana" } });
  clock += 1; calls = [];
  expect((await run({ members })).value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "erin" } });
  expect(calls).toEqual(["activity", "discover:스하리", "followers", "followBack:erin"]);
});

test("equal terminal receipt times select a deterministic next phase across new store instances", async () => {
  const time = NOW - 1000;
  await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: time,
    entries: [{ source: "inbound", targetUsername: "oldactor", postId: "8100", attemptedAt: time, completedAt: time,
      status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } }],
    followReturns: [{ source: "owner-followers", targetUsername: "oldfollower", targetId: "9100", followedBy: true,
      observedAt: time, attemptedAt: time, completedAt: time, status: "succeeded", action: "done" }] }) + "\n");
  const members = [{ username: "dana", id: "9001", relation: { followedBy: true, following: false, outgoingRequest: false } }];
  const script = { members, cards: [like("alice")], found: [post("carol", "8002", INVITE)] };
  expect((await run(script)).value).toMatchObject({ status: "recorded", entry: { source: "discovery" } });
  expect(calls).toEqual(["discover:스하리", "follow", "like", "repost", "reply"]);
  clock += 1; calls = [];
  expect((await run(script)).value).toMatchObject({ status: "follow_back_recorded", followReturn: { targetUsername: "dana" } });
  expect(calls).toEqual(["followers", "followBack:dana"]);
  clock += 1; calls = [];
  expect((await run(script)).value).toMatchObject({ status: "recorded", entry: { source: "inbound", targetUsername: "alice" } });
  expect(calls).toEqual(["activity", "evidence:alice", "latest:alice", "follow", "like", "repost"]);
});

test("wrong identity and absent follower capability stop before any phase or effect", async () => {
  const wrong = await run({ identityOwner: "not_the_owner", cards: [like("alice")], found: [post("carol", "8002", INVITE)] });
  expect(wrong).toMatchObject({ code: 1, value: { status: "blocked", reason: "identity_mismatch" } });
  expect(calls).toEqual([]);
  const unsupported = await run({ followerCapability: false, cards: [like("alice")], found: [post("carol", "8002", INVITE)] });
  expect(unsupported).toMatchObject({ code: 1, value: { status: "no_action",
    unavailable: [{ source: "followers", detail: "follow_back_unsupported" }] } });
  expect(calls).toEqual([]);
});

test("a rejected follow-back reservation ends the turn without trying another person", async () => {
  const members = ["dana", "erin"].map((username, index) => ({
    username, id: String(9001 + index), relation: { followedBy: true, following: false, outgoingRequest: false },
  }));
  const result = await run({ members, followBackResult: { status: "blocked", reason: "missing_data", detail: "missing_control" },
    cards: [like("alice")], found: [post("carol", "8002", INVITE)] });
  expect(result).toMatchObject({ code: 1, value: { status: "follow_back_recorded", followReturn: { status: "rejected" } } });
  expect(calls).toEqual(["followers", "followBack:dana"]);
  expect((await store().read()).followReturns).toHaveLength(1);
});

test("a participation acknowledgement is reserved on a later turn, not after the return bundle", async () => {
  const card: ReactionCard = { kind: "reply", actor: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 };
  const script = { cards: [card], incomingBody: "스하리 = 반하리 하실 분 환영합니다" };
  expect((await run(script)).value).toMatchObject({ status: "recorded", entry: { source: "inbound", status: "succeeded" } });
  expect(calls).toEqual(["followers", "activity", "proof:alice", "latest:alice", "follow", "like", "repost"]);
  expect((await store().read()).acknowledgements).toBeUndefined();
  clock += 1; calls = [];
  expect((await run(script)).value).toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded" } });
  expect(calls).toEqual(["discover:스하리", "followers", "activity", "proof:alice", "ack"]);
  expect((await store().read()).acknowledgements).toHaveLength(1);
});
test.each([null, 2, 3, 7])("all interactions at depth %s retain the inbound return and independent like without an acknowledgement", async incomingLevel => {
  const card: ReactionCard = { kind: "reply", actor: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 };
  const script = { cards: [card], incomingBody: "스하리 = 반하리 하실 분 환영합니다", incomingLevel,
    commentLike: { status: "done" } as const };
  expect((await run(script)).value).toMatchObject({ status: "recorded", entry: { source: "inbound", status: "succeeded" } });
  const before = (await store().read()).entries;
  calls = []; clock++;
  expect((await run(script)).value).toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded" } });
  expect(calls).toContain("commentLike:6097");
  expect(calls).not.toContain("ack");
  expect(effects()).toEqual([]);
  expect((await store().read()).entries).toEqual(before);
  expect((await store().read()).acknowledgements).toBeUndefined();
});

test("a commenter already answered 반하리 is returned before follow-back and discovery, from a fresh read, and only once", async () => {
  // Given: alice's 스하리 comment was answered, and a follower and an invitation are waiting as well.
  const browser = fake({ incomingBody: "스하리~" });
  const incoming = await browser.incomingComment({ commenter: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 });
  if (incoming.status !== "ok") throw new Error("fixture proof");
  expect((await replyToIncomingComment(incoming.value, "반하리", options, {
    reply: (comment, text) => browser.replyToComment(comment, text), store: store(), now: () => clock,
  })).status).toBe("reply_recorded");
  expect((await store().read()).acknowledgements?.[0]?.comment.text).toBe("반하리");
  const script = { members: [{ username: "dana", id: "9001", relation: { followedBy: true, following: false, outgoingRequest: false } }],
    found: [post("inviter", "8101", INVITE)] };
  calls = []; clock++;
  // When: the exchange runs.
  const first = await run(script);
  // Then: the owed return is the one exchange, after re-reading the answered comment.
  expect(first.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", targetUsername: "alice",
    proof: { replyPermalink: `${ORIGIN}/@alice/post/Ralice` } } });
  expect(calls).toEqual(["proof:alice", "latest:alice", "follow", "like", "repost"]);
  // And: a returned commenter owes nothing, so the next run goes back to the rotation.
  calls = []; clock += MINUTE;
  await run(script);
  expect(calls).not.toContain("proof:alice");
  expect(calls.length).toBeGreaterThan(0);
});

test.each([
  { name: "captionless photo", text: "", photo: true, age: 3_600_000 },
  { name: "short ordinary post", text: "안녕", photo: false, age: 3_600_000 },
  { name: "older ordinary post", text: PLAIN, photo: false, age: 8 * 86_400_000 },
])("an owed return defers the verified author's unrelated $name without consuming its debt", async scenario => {
  const browser = fake({ incomingBody: "스하리~" });
  const incoming = await browser.incomingComment({ commenter: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 });
  if (incoming.status !== "ok") throw new Error("fixture proof");
  await acknowledgeParticipation(incoming.value, options, { browser, store: store(), now: () => clock, writeReply });
  const latest = post("alice", "8200", scenario.text);
  browser.latestPost = async () => ({ status: "ok", value: { ...latest, evidence: {
    publishedAt: NOW - scenario.age, textOnly: !scenario.photo, mediaType: scenario.photo ? 1 : 19,
    quoted: false, canReply: true, replied: false, reposted: false } } });

  const result = await runOwedReturns({ owner: OWNER, limit: 10, execute: true },
    { browser, store: store(), now: () => clock });

  expect(result.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "invitation" }] });
  expect(effects()).toEqual([]);
  expect((await store().read()).entries).toEqual([]);
  expect(owedReturnCards(await store().read(), { owner: OWNER, now: clock }).map(card => card.commenter)).toEqual(["alice"]);
});

test("owed returns exclude partially handled and quarantined discovery authors before reads", async () => {
  const browser = fake({ incomingBody: "스하리~" });
  for (const commenter of ["alice", "bob", "carol", "diana"]) {
    const incoming = await browser.incomingComment({ commenter, replyPath: `/@${commenter}/post/R${commenter}`, cardAt: NOW - 1000 });
    if (incoming.status !== "ok") throw new Error("fixture proof");
    expect((await acknowledgeParticipation(incoming.value, options, { browser, store: store(), now: () => clock, writeReply })).status)
      .toBe("reply_recorded");
    clock++;
  }
  const previous = await store().read(), attemptedAt = NOW - 2 * 86_400_000;
  await writeFile(journalPath(), JSON.stringify({ ...previous, updatedAt: clock, entries: [
    { source: "discovery", targetUsername: "alice", postId: "8101", attemptedAt, completedAt: attemptedAt,
      status: "rejected", actions: { follow: "done", like: "pending", repost: "pending" } },
    { source: "discovery", targetUsername: "diana", postId: "8103", attemptedAt, completedAt: attemptedAt,
      status: "rejected", actions: { follow: "pending", like: "pending", repost: "pending" } },
    { source: "discovery", targetUsername: "bob", postId: "8102", attemptedAt: clock,
      status: "uncertain", actions: { follow: "pending", like: "uncertain", repost: "pending" } },
  ] }) + "\n");
  expect(await cli(["quarantine", "--expect", "8102", "--execute"], {})).toMatchObject({ code: 0, out: { status: "quarantine_recorded" } });
  const before = await readFile(journalPath(), "utf8");
  expect(owedReturnCards(await store().read(), { owner: OWNER, now: clock }).map(card => card.commenter)).toEqual(["carol", "diana"]);
  calls = [];
  const result = await runOwedReturns({ owner: OWNER, limit: 10, execute: false },
    { browser, store: store(), now: () => clock });
  expect(result.value).toMatchObject({ status: "planned", candidate: { username: "carol" } });
  expect(calls).toEqual(["proof:carol", "latest:carol"]);
  expect(await readFile(journalPath(), "utf8")).toBe(before);
});

test("an owed return that records a bundle keeps the earlier owed skip causes", async () => {
  const browser = fake({ incomingBody: "스하리~" });
  for (const commenter of ["alice", "bob"]) {
    const incoming = await browser.incomingComment({ commenter, replyPath: `/@${commenter}/post/R${commenter}`, cardAt: NOW - 1000 });
    if (incoming.status !== "ok") throw new Error("fixture proof");
    await acknowledgeParticipation(incoming.value, options, { browser, store: store(), now: () => clock, writeReply });
    clock++;
  }
  const latest = browser.latestPost;
  browser.latestPost = async user => user === "alice" ? {
    status: "blocked", reason: "missing_data", detail: "latest_missing", nativeScope: "target",
  } : latest(user);
  const result = await runOwedReturns({ owner: OWNER, limit: 10, execute: true }, { browser, store: store(), now: () => clock });
  expect(result.value).toMatchObject({ status: "recorded", entry: { targetUsername: "bob" }, skipped: [{ username: "alice", reason: "latest_missing" }] });
});

test("each owed target must fit; a slow first skip leaves the next debt intact and starts no rotation", async () => {
  const browser = fake({ incomingBody: "스하리~" });
  for (const commenter of ["alice", "bob"]) {
    const incoming = await browser.incomingComment({ commenter, replyPath: `/@${commenter}/post/R${commenter}`, cardAt: NOW - 1000 });
    if (incoming.status !== "ok") throw new Error("fixture proof");
    await acknowledgeParticipation(incoming.value, options, { browser, store: store(), now: () => clock, writeReply });
    clock++;
  }
  const before = await readFile(journalPath(), "utf8");
  calls = [];
  browser.latestPost = async () => {
    clock += 20_000;
    return { status: "blocked", reason: "missing_data", detail: "missing", nativeScope: "target" };
  };
  const result = await inExchange(() => clock, clock + EXCHANGE.read + EXCHANGE.select + settlement(3) + 10_000,
    () => runAllInteractions({ ...options, invitations: true }, { browser, store: store(), now: () => clock }));
  expect(result.value).toMatchObject({ stopReason: "deadline" });
  expect(calls).toContain("proof:alice");
  expect(calls).not.toContain("proof:bob");
  expect(await readFile(journalPath(), "utf8")).toBe(before);
});

test.each(["comment", "latest"] as const)("an owed return's %s rate limit stops later actors and phases without changing debts", async stage => {
  const browser = fake({ incomingBody: "스하리~" });
  for (const commenter of ["alice", "bob"]) {
    const incoming = await browser.incomingComment({ commenter, replyPath: `/@${commenter}/post/R${commenter}`, cardAt: NOW - 1000 });
    if (incoming.status !== "ok") throw new Error("fixture proof");
    expect((await acknowledgeParticipation(incoming.value, options, { browser, store: store(), now: () => clock, writeReply })).status)
      .toBe("reply_recorded");
    clock++;
  }
  const before = await readFile(journalPath(), "utf8");
  const blocked = { status: "blocked", reason: "rate_limit", detail: "web_post_rate_limit", retryAt: clock } as const;
  if (stage === "comment") browser.incomingComment = async card => { calls.push(`proof:${card.commenter}`); return blocked; };
  else browser.latestPost = async username => { calls.push(`latest:${username}`); return blocked; };
  calls = [];
  const result = await runAllInteractions(options, { browser, store: store(), now: () => clock });
  expect(result).toEqual({ code: 1, value: blocked });
  expect(calls).toEqual(stage === "comment" ? ["proof:alice"] : ["proof:alice", "latest:alice"]);
  expect(await readFile(journalPath(), "utf8")).toBe(before);
});

test("a standalone reply receipt does not suppress author return or the exact incoming comment like", async () => {
  const card: ReactionCard = { kind: "reply", actor: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 };
  const script = { cards: [card], incomingBody: "스하리 = 반하리 하실 분 환영합니다", commentLike: { status: "done" } as const };
  const browser = fake(script);
  const incoming = await browser.incomingComment({ commenter: "alice", replyPath: card.replyPath, cardAt: card.cardAt });
  if (incoming.status !== "ok") throw new Error("fixture proof");
  expect((await acknowledgeParticipation(incoming.value, options, { browser, store: store(), now: () => clock, writeReply })).status).toBe("reply_recorded");
  const receipt = JSON.stringify((await store().read()).acknowledgements?.[0]);
  calls = []; clock++;
  expect((await run(script)).value).toMatchObject({ status: "recorded", entry: { status: "succeeded", targetUsername: "alice" } });
  expect(effects()).toEqual(["follow", "like", "repost"]);
  calls = []; clock++;
  expect((await run(script)).value).toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded", result: "done", proof: { replyId: "6097" } } });
  expect(calls.filter(call => call.startsWith("commentLike:"))).toEqual(["commentLike:6097"]);
  expect(JSON.stringify((await store().read()).acknowledgements?.[0])).toBe(receipt);
  calls = []; clock++;
  await run(script);
  expect(calls.filter(call => call === "ack" || call.startsWith("commentLike:"))).toEqual([]);
});

test.each([
  [{ status: "uncertain" } as const, "uncertain"],
  [{ status: "blocked", reason: "browser_error", detail: "denied" } as const, "rejected"],
])("comment-like %s is durable and never retried", async (commentLike, expected) => {
  const card: ReactionCard = { kind: "reply", actor: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 };
  const script = { cards: [card], incomingBody: "스하리 = 반하리 하실 분 환영합니다", commentLike };
  await run(script);
  clock++; await run(script);
  clock++; calls = [];
  expect((await run(script)).value).toMatchObject({ status: "comment_like_recorded", like: { status: expected } });
  expect(calls.filter(call => call.startsWith("commentLike:"))).toEqual(["commentLike:6097"]);
  clock++; calls = [];
  const next = await run(script);
  if (expected === "uncertain") expect(next.value).toMatchObject({ status: "deferred", reason: "target_pending" });
  expect(calls.filter(call => call.startsWith("commentLike:"))).toEqual([]);
  expect((await store().read()).commentLikes).toHaveLength(1);
});

test("missing comment-like port is explicitly unsupported and writes no like receipt", async () => {
  const card: ReactionCard = { kind: "reply", actor: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 };
  const script = { cards: [card], incomingBody: "스하리 = 반하리 하실 분 환영합니다" };
  await run(script);
  clock++; await run(script);
  clock++;
  expect(await run(script)).toMatchObject({ code: 1, value: { status: "comment_like_unsupported" } });
  expect((await store().read()).commentLikes).toBeUndefined();
});

test("a verified reactor is returned first and discovery never starts in the same run", async () => {
  const result = await run({ cards: [like("alice")], found: [post("bob", "8001", INVITE)] });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded", source: "inbound", targetUsername: "alice" } } });
  expect(calls).toEqual(["followers", "activity", "evidence:alice", "latest:alice", "follow", "like", "repost"]);
});
test("with nothing to return, one explicit invitation receives actions before its contextual response", async () => {
  const result = await run({ found: [post("bob", "8001", INVITE)] });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded", source: "discovery",
    targetUsername: "bob", comment: { status: "done", text: GENERATED }, actions: { follow: "done", like: "done", repost: "done" } } } });
  expect(calls).toEqual(["followers", "activity", "discover:스하리", "follow", "like", "repost", "reply"]);
  expect((await store().read()).entries[0]?.order).toBeUndefined();
});
test.each(["스하리~", "오늘도 스하리 갑니다!", "스하리 하고 왔어요"])("a genuine participation post gets one bundle without inviting anyone: %s", async text => {
  const result = await run({ found: [post("bob", "8001", text), post("carol", "8002", INVITE)] });
  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", source: "discovery",
    targetUsername: "bob", comment: { status: "done", text: GENERATED } } });
  expect(effects()).toEqual(["follow", "like", "repost", "reply"]);
  expect((await store().read()).entries).toHaveLength(1);
});
test("a genuine photo-bearing exchange remains eligible for discovery", async () => {
  const target = post("bob", "8001", "스하리~");
  const result = await run({ found: [{ ...target, evidence: { ...target.evidence!, textOnly: false, mediaType: 1 } }] });
  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", targetUsername: "bob",
    comment: { status: "done", text: GENERATED } } });
  expect(effects()).toEqual(["follow", "like", "repost", "reply"]);
});
test.each((["follow", "like", "repost"] as const).flatMap(action =>
  (["blocked", "uncertain"] as const).map(status => ({ action, status }))))(
  "$action $status prevents the proactive comment and any suffix", async ({ action, status }) => {
    const failure: BrowserActionResult = status === "blocked"
      ? { status, reason: "missing_data", detail: action === "follow" ? "follow_pending" : "unconfirmed" }
      : { status };
    const result = await run({ found: [post("bob", "8001", INVITE)], actions: { [action]: failure } });
    expect(result.code).toBe(1);
    expect(effects()).toEqual(["follow", "like", "repost"].slice(0, ["follow", "like", "repost"].indexOf(action) + 1));
    const entry = (await store().read()).entries[0];
    expect(entry).toMatchObject({ status: status === "blocked" ? "rejected" : "uncertain", comment: { status: "pending" } });
    expect(entry?.actions[action]).toBe(status === "blocked" ? "pending" : "uncertain");
  });
test("each proactive dispatch has its exact durable reservation and the reply sees three confirmations", async () => {
  const browser = fake({ found: [post("bob", "8001", INVITE)] });
  const observed: unknown[] = [];
  for (const action of ["follow", "like", "repost", "reply"] as const) {
    const original = browser[action];
    spyOn(browser, action).mockImplementation(async (candidate: BrowserCandidate, text?: string) => {
      const entry = (await store().read()).entries[0];
      observed.push({ action, actions: entry?.actions, comment: entry?.comment });
      if (action === "reply") expect(text).toBe(GENERATED);
      return original(candidate, text ?? "");
    });
  }
  await runInvitationFirst(options, { browser, store: store(), now: () => clock });
  const comment = { status: "pending", text: GENERATED };
  expect(observed).toEqual([
    { action: "follow", actions: { follow: "uncertain", like: "pending", repost: "pending" }, comment },
    { action: "like", actions: { follow: "done", like: "uncertain", repost: "pending" }, comment },
    { action: "repost", actions: { follow: "done", like: "done", repost: "uncertain" }, comment },
    { action: "reply", actions: { follow: "done", like: "done", repost: "done" }, comment },
  ]);
});
test.each([
  { status: "blocked", reason: "missing_data", detail: "reply_permission" },
  { status: "uncertain" },
  { status: "done", permalink: `${ORIGIN}/@someone_else/post/Foreign` },
] as const)("a $status comment outcome preserves three completed actions and never repeats the bundle", async reply => {
  const script = { found: [post("bob", "8001", INVITE)], reply };
  const result = await run(script);
  expect(result.code).toBe(1);
  const entry = (await store().read()).entries[0];
  expect(entry).toMatchObject({ status: reply.status === "blocked" ? "rejected" : "uncertain",
    actions: { follow: "done", like: "done", repost: "done" },
    comment: { status: reply.status === "blocked" ? "pending" : "uncertain" } });
  calls = []; clock++;
  await run(script);
  expect(effects()).toEqual([]);
  expect((await store().read()).entries).toEqual([entry]);
});
test("a comment dispatch crash keeps all three receipts and cannot replay through a fresh coordinator", async () => {
  const script = { found: [post("bob", "8001", INVITE)], crash: "reply" } as const;
  await expect(run(script)).rejects.toThrow("dispatch died");
  const before = await readFile(journalPath(), "utf8");
  expect((await store().read()).entries[0]).toMatchObject({ status: "uncertain",
    actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "pending" } });
  calls = []; clock++;
  await run(script);
  expect(effects()).toEqual([]);
  expect(await readFile(journalPath(), "utf8")).toBe(before);
});
test("already-confirmed action receipts gate one comment and a later run never repeats them", async () => {
  const script = { found: [post("bob", "8001", INVITE)], actions: {
    follow: { status: "already" }, like: { status: "already" }, repost: { status: "already" },
  } } as const;
  const result = await run(script);
  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded",
    actions: { follow: "already", like: "already", repost: "already" }, comment: { status: "done", text: GENERATED } } });
  expect(effects()).toEqual(["follow", "like", "repost", "reply"]);
  calls = []; clock++;
  await run(script);
  expect(effects()).toEqual([]);
  expect((await store().read()).entries).toHaveLength(1);
});
test("a validated photo invitation generates its contextual reply and dispatches after confirmed actions", async () => {
  const target = post("bob", "8001", "스하리~");
  if (target.webActorId === undefined || target.evidence === undefined) throw new TypeError("Expected bound fixture post");
  const pixels = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==", "base64");
  const imageContext = { status: "ready", source: "threads-native-api",
    observerWebId: "100", observerUsername: OWNER, authorWebId: target.webActorId, authorUsername: target.username,
    permalink: target.permalink, observedAt: NOW, images: [{
      dataUrl: `data:image/png;base64,${pixels.toString("base64")}`, mimeType: "image/png",
      sha256: new Bun.CryptoHasher("sha256").update(pixels).digest("hex"), width: 1, height: 1,
    }] } as const;
  const browser = fake({ found: [{ ...target, imageContext,
    evidence: { ...target.evidence, textOnly: false, mediaType: 1 } }] });
  const sent: string[] = [];
  browser.reply = async (_candidate, text) => {
    expect(effects()).toEqual(["follow", "like", "repost"]);
    sent.push(text);
    return { status: "done", permalink: `${ORIGIN}/@${OWNER}/post/PhotoReply` };
  };
  const write = spyOn(writer, "writeReciprocityComment").mockImplementation(input =>
    originalWriteComment(input, async messages => {
      const content = messages[1]?.content;
      if (!Array.isArray(content)) throw new TypeError("Expected bound image pixels");
      expect(content).toContainEqual({ type: "image_url", image_url: { url: imageContext.images[0].dataUrl } });
      return { text: "사진 보며 서로 이야기하자" };
    }, async () => true));
  let result: Awaited<ReturnType<typeof runInvitationFirst>>;
  try {
    result = await runInvitationFirst(options, { browser, store: store(), now: () => clock, observerWebId: "100" });
  } finally {
    write.mockRestore();
  }
  expect(sent).toEqual(["사진 보며 서로 이야기하자"]);
  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded",
    comment: { status: "done", text: "사진 보며 서로 이야기하자" }, actions: { follow: "done", like: "done", repost: "done" },
  } });
});
test("without the invitation opt-in the run only returns and reports the skipped phase", async () => {
  const result = await run({ found: [post("bob", "8001", INVITE)] }, { invitations: false });
  expect(result).toMatchObject({ code: 0, value: { status: "no_action", unavailable: [{ source: "invitation_first", detail: "not_enabled" }] } });
  expect(calls).toEqual(["followers", "activity"]);
});
test("a slow return phase defers discovery to a later run instead of starting it late", async () => {
  const late = await run({ activityTakesMs: 30 * MINUTE, found: [post("bob", "8001", INVITE)] });
  expect(late).toMatchObject({ code: 0, value: { status: "no_action", unavailable: [{ source: "invitation_first", detail: "time_budget" }] } });
  expect(effects()).toEqual([]);
  calls = []; clock = NOW;
  const prompt = await run({ activityTakesMs: MINUTE, found: [post("bob", "8001", INVITE)] });
  expect(prompt.value).toMatchObject({ status: "recorded", entry: { source: "discovery", targetUsername: "bob" } });
});
test("a quiet run reports each executed phase: followers, reactors and invitations", async () => {
  const result = await run({ followerCapability: true, found: [post("carol", "8002", PLAIN)] });
  expect(result).toMatchObject({ code: 0, value: { status: "no_action",
    followers: { members: 0, pages: 1, complete: true }, collected: { like: 0, reply: 0, repost: 0, follow: 0 },
    invitations: { checkedPosts: 1 }, skipped: [{ username: "carol", reason: "invitation" }], unavailable: [] } });
  expect(calls).toEqual(["followers", "activity", "discover:스하리"]);
});
test("an unresolved target remains unchanged while another reactor progresses", async () => {
  const uncertain: ReciprocityEntry = { source: "inbound", targetUsername: "fixture_actor_1", postId: "18000000000000001", attemptedAt: NOW - 2000, status: "uncertain",
    actions: { follow: "already", like: "done", repost: "uncertain" } };
  await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries: [uncertain] }) + "\n");
  const result = await run({ cards: [like("alice")], found: [post("bob", "8001", INVITE)] });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { targetUsername: "alice", status: "succeeded" } } });
  expect(effects()).toEqual(["follow", "like", "repost"]);
  expect(calls.some(name => name.startsWith("discover"))).toBe(false);
  expect((await store().read()).entries[0]).toEqual(uncertain);
});

const lostComment: Extract<ReciprocityEntry, { readonly status: "uncertain" }> = { source: "discovery", targetUsername: "bob", postId: "8001", attemptedAt: NOW - 60_000, comment: { status: "uncertain", text: "스하리~" },
  order: "comment-first", status: "uncertain", actions: { follow: "pending", like: "pending", repost: "pending" } };
const seed = (entries: readonly object[]) =>
  writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries }) + "\n");
const ownReply = `${ORIGIN}/@${OWNER}/post/Cbob`;
const readBack = { status: "ok", value: { permalink: ownReply, parent: post("bob", "8001", INVITE) } } as const;

const finalComment: Extract<ReciprocityEntry, { readonly status: "uncertain" }> = {
  source: "discovery", targetUsername: "bob", targetWebId: "9098", postId: "8001", attemptedAt: NOW - 60_000,
  status: "uncertain", comment: { status: "uncertain", text: "스하리~" }, actions: { follow: "done", like: "already", repost: "done" },
};
test.each(["invitations", "all-interactions"] as const)(
  "%s reconciles the newest action-complete confirmation before older absences", async route => {
    const newest = { ...finalComment, targetUsername: "carol", targetWebId: "9099", postId: "8002", attemptedAt: NOW - 50_000 };
    await seed([finalComment, newest]);
    const requested: string[] = [], forbidden = async (): Promise<never> => { throw new TypeError("Unexpected effect or writer"); };
    const browser: ThreadsBrowser = { ...fake(), follow: forbidden, like: forbidden, repost: forbidden, reply: forbidden,
      persistedReply: async input => {
        requested.push(input.parentId);
        return input.parentId === newest.postId ? { status: "ok", value: { permalink: ownReply, parent: post("carol", "8002", INVITE) } } :
          { status: "blocked", reason: "missing_data", detail: "absent", nativeScope: "target" };
      } };
    const ports = { browser, store: store(), now: () => clock };
    const result = route === "invitations" ? await runInvitationFirst(options, ports) : await runAllInteractions(options, ports);
    expect(result.value).toMatchObject({ status: "recorded", entry: { postId: newest.postId, status: "succeeded" } });
    expect(requested).toEqual([newest.postId]);
    expect((await store().read()).entries).toEqual([finalComment, { ...newest, status: "succeeded", completedAt: NOW,
      actions: { follow: "done", like: "already", repost: "done" }, comment: { status: "done", text: "스하리~", permalink: ownReply } }]);
  });

test("a pinned invitation never settles another post's uncertain final comment", async () => {
  await seed([finalComment]);
  const before = await readFile(journalPath(), "utf8");
  await runInvitationFirst({ ...options, queries: [], expect: "8002" }, { browser: fake({ readBack }), store: store(), now: () => clock });
  expect(await readFile(journalPath(), "utf8")).toBe(before);
  expect(calls).toEqual([]);
});

test.each(["invitations", "all-interactions"] as const)(
  "%s scans past an absent newest confirmation and settles the older exact attempt without replay", async route => {
    const newest: Extract<ReciprocityEntry, { readonly status: "uncertain" }> = {
      source: "discovery", targetUsername: "carol", postId: "8002", attemptedAt: NOW - 50_000, targetWebId: "9099",
      comment: { status: "uncertain", text: "private newest comment" }, status: "uncertain",
      actions: { follow: "done", like: "already", repost: "done" },
    };
    await seed([finalComment, newest]);
    const newestBytes = JSON.stringify(newest), requested: string[] = [];
    const forbidden = async (): Promise<never> => { throw new TypeError("Unexpected effect or writer"); };
    const safeDetail = "native_read_persisted_reply_ambiguous_or_absent";
    const detail = route === "invitations" ? safeDetail : "native_read_secret_cookie_private_target_body";
    const browser: ThreadsBrowser = { ...fake(), follow: forbidden, like: forbidden, repost: forbidden, reply: forbidden,
      persistedReply: async input => {
        requested.push(input.parentId);
        return input.parentId === newest.postId ? { status: "blocked", reason: "missing_data", detail, nativeScope: "target" } :
          { status: "ok", value: { permalink: ownReply, parent: post("bob", "8001", INVITE) } };
      } };
    const ports = { browser, store: store(), now: () => clock };
    const log = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const result = route === "invitations" ? await runInvitationFirst(options, ports) : await runAllInteractions(options, ports);
      expect(result.value).toMatchObject({ status: "recorded", entry: { postId: finalComment.postId, attemptedAt: finalComment.attemptedAt } });
      expect(requested).toEqual([newest.postId, finalComment.postId]);
      expect((await ports.store.read()).entries).toEqual([{ ...finalComment, status: "succeeded", completedAt: NOW,
        actions: { follow: "done", like: "already", repost: "done" }, comment: { status: "done", text: "스하리~", permalink: ownReply } }, newest]);
      expect(await readFile(journalPath(), "utf8")).toContain(newestBytes);
      const observations: readonly unknown[] = log.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(observations).toEqual([
        { event: "comment_confirmation_read", postId: newest.postId, attemptedAt: newest.attemptedAt,
          status: "blocked", scope: "target", reason: "missing_data", ...(route === "invitations" ? { detail: safeDetail } : {}) },
        { event: "comment_confirmation_read", postId: finalComment.postId, attemptedAt: finalComment.attemptedAt,
          status: "ok", scope: "target", reason: "canonical_receipt" },
      ]);
    } finally { log.mockRestore(); }
  });

test("a comment-first bundle whose lost comment receipt reads back resumes only its never-dispatched actions", async () => {
  await seed([lostComment]);
  const result = await run({ readBack, cards: [like("alice")], found: [post("carol", "8002", INVITE)] });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded", targetUsername: "bob", postId: "8001",
    attemptedAt: NOW - 60_000, comment: { status: "done", text: "스하리~", permalink: ownReply }, actions: { follow: "done", like: "done", repost: "done" } } } });
  expect(calls).toEqual(["readBack", "follow", "like", "repost"]);
  expect((await store().read()).entries).toHaveLength(1);
});
test("a target-scoped absent comment stays pending while another actor progresses", async () => {
  await seed([lostComment]);
  const result = await run({ readBack: { status: "blocked", reason: "missing_data", detail: "own_reply_absent", nativeScope: "target" }, cards: [like("alice")],
    found: [post("carol", "8002", INVITE)] });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { targetUsername: "alice", status: "succeeded" } } });
  expect(effects()).toEqual(["follow", "like", "repost"]);
  expect(calls.some(name => name.startsWith("discover"))).toBe(false);
  expect((await store().read()).entries[0]).toEqual(lostComment);
});
test("an uncertain action of an inbound bundle is never resumed from read-back evidence", async () => {
  await seed([{ source: "inbound", targetUsername: "fixture_actor_1", postId: "18000000000000001", attemptedAt: NOW - 2000, status: "uncertain",
    actions: { follow: "already", like: "done", repost: "uncertain" } }]);
  expect(await run({ readBack })).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending" } });
  expect(calls).not.toContain("readBack");
  expect(effects()).toEqual([]);
});
test("a resumed action that turns uncertain stops the bundle at that action", async () => {
  await seed([lostComment]);
  const result = await run({ readBack, actions: { like: { status: "uncertain" } } });
  expect(result).toMatchObject({ code: 1, value: { status: "recorded", entry: { status: "uncertain", comment: { status: "done", permalink: ownReply },
    actions: { follow: "done", like: "uncertain", repost: "pending" } } } });
  expect(calls).toEqual(["readBack", "follow", "like"]);
});


const doneComment = { status: "done", text: "스하리~", permalink: ownReply } as const;
const withActions = (actions: ReciprocityActions, comment: ReciprocityComment = doneComment): Extract<ReciprocityEntry, { readonly status: "uncertain" }> =>
  ({ ...lostComment, comment, actions });
const parentWith = (flags: { liked?: boolean; following?: boolean; reposted?: boolean }) => ({ status: "ok", value: { permalink: ownReply,
  parent: { ...post("bob", "8001", INVITE), evidence: { publishedAt: NOW - 3_600_000, textOnly: true, quoted: false, canReply: true,
    replied: false, reposted: false, ...flags } } } } as const);
const likeLost = withActions({ follow: "done", like: "uncertain", repost: "pending" });

test("an uncertain like that the parent shows liked becomes done without a click and the pending repost is dispatched once", async () => {
  await seed([likeLost]);
  const result = await run({ readBack: parentWith({ liked: true }), cards: [like("alice")], found: [post("carol", "8002", INVITE)] });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded", targetUsername: "bob", postId: "8001",
    attemptedAt: NOW - 60_000, comment: doneComment, actions: { follow: "done", like: "done", repost: "done" } } } });
  expect(calls).toEqual(["readBack", "repost"]);
  expect((await store().read()).entries).toHaveLength(1);
});
test("an absent uncertain like remains pending and its suffix never dispatches without positive proof", async () => {
  await seed([likeLost]);
  const result = await run({ readBack: parentWith({ liked: false }) });
  expect(result).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending" } });
  expect(effects()).toEqual([]);
  expect((await store().read()).entries[0]).toEqual(likeLost);
  calls = [];
  const later = await run({ found: [post("carol", "8002", PLAIN)] });
  expect(later.value).toMatchObject({ status: "deferred", reason: "target_pending" });
  expect(effects()).toEqual([]);
});
test("an old uncertain bundle on an ordinary post never dispatches a suffix after the exchange policy changes", async () => {
  await seed([likeLost]);
  const result = await run({ readBack: { status: "ok", value: { permalink: ownReply,
    parent: { ...post("bob", "8001", PLAIN), evidence: { ...post("bob", "8001", PLAIN).evidence!, liked: true } } } } });
  expect(result.value).toMatchObject({ status: "deferred", reason: "target_pending" });
  expect(effects()).toEqual([]);
  expect((await store().read()).entries).toEqual([likeLost]);
});
test("an uncertain follow that the profile shows followed becomes done and the pending like and repost run once", async () => {
  await seed([withActions({ follow: "uncertain", like: "pending", repost: "pending" })]);
  const result = await run({ readBack: parentWith({ following: true }) });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded",
    actions: { follow: "done", like: "done", repost: "done" } } } });
  expect(calls).toEqual(["readBack", "like", "repost"]);
});
test.each([
  ["the read-back fails", { status: "blocked", reason: "missing_data", detail: "own_reply_absent" } as const],
  ["the parent does not report the flag", parentWith({})],
  ["the stored receipt is a different reply", { status: "ok", value: { ...parentWith({ liked: true }).value, permalink: `${ORIGIN}/@${OWNER}/post/Cother` } } as const],
])("an uncertain action stays untouched and unresolved when %s", async (_name, readBack) => {
  await seed([likeLost]);
  const before = await readFile(journalPath(), "utf8");
  const result = await run({ readBack, found: [post("carol", "8002", INVITE)] });
  if (readBack.status === "blocked") {
    expect(result).toMatchObject({ code: 1, value: { status: "blocked", outcome: readBack } });
    expect(effects()).toEqual([]);
    expect(calls.some(name => name.startsWith("discover"))).toBe(false);
    expect(await readFile(journalPath(), "utf8")).toBe(before);
  } else {
    expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { targetUsername: "carol", status: "succeeded" } } });
    expect((await store().read()).entries[0]).toEqual(likeLost);
    expect(effects()).toEqual(["follow", "like", "repost", "reply"]);
  }
});
test("a comment and an action that are both open settle from evidence across consecutive runs", async () => {
  // The journal refuses an action state before the comment is confirmed, so the two never coexist in one record.
  await seed([withActions({ follow: "uncertain", like: "pending", repost: "pending" }, { status: "uncertain", text: "스하리~" })]);
  await expect(store().read()).rejects.toMatchObject({ reason: "invalid_journal" });
  await seed([lostComment]);
  const first = await run({ readBack: parentWith({ liked: true }), actions: { like: { status: "uncertain" } } });
  expect(first).toMatchObject({ code: 1, value: { status: "recorded", entry: { status: "uncertain", comment: doneComment,
    actions: { follow: "done", like: "uncertain", repost: "pending" } } } });
  calls = [];
  const second = await run({ readBack: parentWith({ liked: true }) });
  expect(second).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded",
    actions: { follow: "done", like: "done", repost: "done" } } } });
  expect(calls).toEqual(["readBack", "repost"]);
});
test("a click that dies mid-flight leaves its action uncertain, so the next run reads it back instead of clicking again", async () => {
  await seed([lostComment]);
  await expect(run({ readBack, crash: "like" })).rejects.toThrow("dispatch died");
  expect((await store().read()).entries[0]).toMatchObject({ status: "uncertain", comment: doneComment,
    actions: { follow: "done", like: "uncertain", repost: "pending" } });
  calls = [];
  const next = await run({ readBack: parentWith({ liked: true }) });
  expect(next).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded" } } });
  expect(calls).toEqual(["readBack", "repost"]);
});

const base = { SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT };
const args = ["run", "--execute", "--browser-only", "--all-interactions", "--limit", "10"];
const saved = { ...process.env };
const GRANTS = ["SNS_REACTOR_RETURNS_ENABLED", "SNS_COMMENTER_RETURNS_ENABLED", "SNS_INVITATION_FIRST_ENABLED", "SNS_OPERATION_MODE", "SNS_WRITES_PAUSED"];
async function cli(argv: readonly string[], file: Record<string, string>, script: Script = {}) {
  for (const key of GRANTS) delete process.env[key];
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  let opened = 0;
  try {
    const code = await runReciprocityCli(argv, { environment: async () => ({ ...base, ...file }), dataDir: dir, now: () => clock,
      browser: async () => { opened += 1; return fake(script); } });
    const out: unknown = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? "null"));
    return { code, opened, out };
  } finally { log.mockRestore(); process.env = { ...saved }; }
}
test("HTTP all-interactions never opens browser or login ports and retains the independent app journal", async () => {
  for (const key of GRANTS) delete process.env[key];
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  let opened = 0;
  try {
    const code = await runReciprocityCli(["run", "--execute", "--web-api", "--all-interactions", "--limit", "10"], {
      environment: async () => ({ ...base, SNS_BROWSER_ACCOUNT_ID: "9002", SNS_REACTOR_RETURNS_ENABLED: "true",
        SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" }),
      dataDir: dir, now: () => clock,
      get browser(): never { throw new Error("Browser transport must not be accessed"); },
      get login(): never { throw new Error("Browser login must not be accessed"); },
      get identity(): never { throw new Error("Browser identity must not be accessed"); },
      webApi: async options => {
        opened++;
        expect(options.account).toEqual({ webId: "9002", username: OWNER });
        return { ...fake(), followers: async () => ({ status: "ok", value: {
          ownerId: "9002", ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0,
        } }),
          incomingCommentState: async () => { throw new Error("Dedicated comment reads must not be accessed"); },
          incomingRepliesPage: async () => { throw new Error("Dedicated comment discovery must not be accessed"); },
        };
      },
    });
    const out: unknown = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? "null"));
    expect(code).toBe(0);
    expect(out).toMatchObject({ status: "no_action", transport: "web-api" });
    expect(opened).toBe(1);
    expect((await store().read()).accountId).toBe(ACCOUNT);
    expect((await store().read()).entries).toEqual([]);
  } finally { log.mockRestore(); process.env = { ...saved }; }
});
test("the scheduled flag needs the reactor opt-in and discovers only with the separate invitation opt-in", async () => {
  const invited = { found: [post("bob", "8001", INVITE)] };
  expect(await cli(args, { SNS_INVITATION_FIRST_ENABLED: "true" }, invited))
    .toEqual({ code: 0, opened: 0, out: { status: "paused", reason: "owner_review_required" } });
  expect(await cli(args, { SNS_REACTOR_RETURNS_ENABLED: "true" }, invited)).toMatchObject({ code: 0, opened: 1,
    out: { status: "no_action", unavailable: [{ source: "invitation_first", detail: "not_enabled" }] } });
  expect(calls).toEqual(["followers", "activity"]);
  calls = [];
  expect(await cli(args, { SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true",
    SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" }, invited)).toMatchObject({ code: 0, opened: 1,
    out: { status: "recorded", entry: { source: "discovery", targetUsername: "bob" } } });
  expect(effects()).toEqual(["follow", "like", "repost", "reply"]);
});
test("provider holds and cooldown stop the rotated schedule before opening a browser", async () => {
  await seed([{ source: "discovery", targetUsername: "oldactor", postId: "8100", attemptedAt: NOW - 2000, completedAt: NOW - 2000,
    status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } }]);
  const grants = { SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true" };
  expect(await cli(args, { ...grants, SNS_WRITES_PAUSED_REASON: "provider_restriction" }))
    .toEqual({ code: 0, opened: 0, out: { status: "paused" } });
  expect(await cli(args, { ...grants, SNS_ENGAGEMENT_RETRY_AT: String(NOW + 1000) }))
    .toEqual({ code: 0, opened: 0, out: { status: "wait", reason: "cooldown", retryAt: NOW + 1000 } });
  expect(calls).toEqual([]);
});
test("scheduled scopes defer another workflow's pending target and exact recovery remains available", async () => {
  const grants = { SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true" };
  await seed([lostComment]);
  expect(await cli(["run", "--execute", "--browser-only", "--reactors-only"], grants, { readBack }))
    .toMatchObject({ code: 0, opened: 1, out: { status: "deferred", reason: "target_pending" } });
  expect(calls).not.toContain("readBack");
  calls = [];
  expect(await cli(args, grants, { readBack })).toMatchObject({ code: 0, opened: 1,
    out: { status: "recorded", entry: { status: "succeeded", comment: { status: "done", permalink: ownReply } } } });
  calls = [];
  await seed([withActions({ follow: "uncertain", like: "pending", repost: "pending" })]);
  expect(await cli(args, grants, { readBack })).toMatchObject({ code: 0, opened: 1, out: { status: "deferred", reason: "target_pending" } });
  expect(effects()).toEqual([]);
  calls = [];
  expect(await cli(args, grants, { readBack: parentWith({ following: true }) })).toMatchObject({ code: 0, opened: 1,
    out: { status: "recorded", entry: { status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } } } });
  expect(calls).toEqual(["readBack", "like", "repost"]);
});
test("inbound and follow uncertainty require exact proof while independent phases remain available", async () => {
  const grants = { SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true" };
  const inbound = { source: "inbound", targetUsername: "fixture_actor_1", postId: "18000000000000001", attemptedAt: NOW - 2000, status: "uncertain",
    actions: { follow: "already", like: "done", repost: "uncertain" } };
  const followReturn = { source: "owner-followers", targetUsername: "dana", targetId: "9001", followedBy: true, observedAt: NOW - 3000,
    attemptedAt: NOW - 2000, status: "uncertain", action: "uncertain" };
  for (const journal of [{ entries: [inbound] }, { entries: [], followReturns: [followReturn] }]) {
    await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, ...journal }) + "\n");
    const before = await readFile(journalPath(), "utf8");
    const inboundSelected = journal.entries.length > 0;
    calls = [];
    expect(await cli(args, grants, { readBack: parentWith({ liked: true, following: true, reposted: true }) }))
      .toMatchObject({ code: 0, opened: 1, out: { status: "deferred", reason: "target_pending" } });
    expect(calls).toEqual(inboundSelected ? ["latest:fixture_actor_1", "followers", "activity", "discover:스하리", "discover:반하리"] :
      ["followers", "activity", "discover:스하리", "discover:반하리"]);
    expect(effects()).toEqual([]);
    if (inboundSelected) {
      expect(await store().read()).toEqual({ ...JSON.parse(before), updatedAt: NOW, actorIdentities: [{
        kind: "bundle", username: "fixture_actor_1", webId: "9102", postId: inbound.postId,
        attemptedAt: inbound.attemptedAt, observedAt: NOW,
      }] });
    } else expect(await readFile(journalPath(), "utf8")).toBe(before);
  }
});
test.each([
  [["run", "--execute", "--browser-only", "--all-interactions", "--reactors-only"]],
  [["run", "--execute", "--browser-only", "--all-interactions", "--invitation-first"]],
  [["run", "--execute", "--browser-only", "--all-interactions", "--followers-only"]],
  [["run", "--execute", "--browser-only", "--all-interactions", "--commenters-only"]],
  [["run", "--execute", "--browser-only", "--all-interactions", "--expect", "8001"]],
  [["run", "--execute", "--all-interactions"]], [["status", "--all-interactions"]],
])("all-interactions is a browser-only run that excludes the other scoped modes and operator pins: %j", async argv => {
  expect(await cli(argv, { SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true" }))
    .toEqual({ code: 1, opened: 0, out: { status: "error", reason: "all_interactions" } });
});

test("quarantine dry run and status preserve bytes without a write lock or browser", async () => {
  // Given: an unknown like and a lock already owned by another store.
  await seed([likeLost]);
  const before = await readFile(journalPath(), "utf8"), owner = store();
  expect(await owner.lock()).toBe(true);
  try {
    // When: the operator plans the exact selection and inspects status.
    const plan = await cli(["quarantine", "--expect", "8001"], {});
    const status = await cli(["status"], {});
    // Then: both are read-only, even while the existing account lock is held.
    expect(plan).toMatchObject({ code: 0, opened: 0, out: { status: "quarantine_planned",
      quarantine: { accountId: ACCOUNT, postId: "8001", attemptedAt: likeLost.attemptedAt }, entry: likeLost } });
    expect(status).toMatchObject({ code: 0, opened: 0, out: { status: "status", unresolved: likeLost } });
    expect(await readFile(journalPath(), "utf8")).toBe(before);
    expect(await cli(["quarantine", "--expect", "8001", "--execute"], {})).toMatchObject({ code: 1, opened: 0, out: { status: "busy" } });
  } finally { await owner.unlock(); }
  expect(calls).toEqual([]);
});

test("explicit locked quarantine is idempotent preserves old receipts and exposes the unknown outcome", async () => {
  // Given: the comment/follow receipts, unknown like and never-dispatched repost.
  await seed([likeLost]);
  const original = (await store().read()).entries;
  // When: the operator explicitly records that exact selection.
  const recorded = await cli(["quarantine", "--expect", "8001", "--execute"], {});
  // Then: only separate metadata is added, with no network/browser or effect dispatch.
  expect(recorded).toMatchObject({ code: 0, opened: 0, out: { status: "quarantine_recorded", entry: likeLost } });
  const journal = await store().read(), beforeRepeat = await readFile(journalPath(), "utf8");
  expect(journal.entries).toEqual(original);
  expect(journal.quarantines).toEqual([{ accountId: ACCOUNT, postId: "8001", targetUsername: "bob",
    attemptedAt: likeLost.attemptedAt, recordedAt: NOW }]);
  clock += 1000;
  expect(await cli(["quarantine", "--expect", "8001", "--execute"], {})).toMatchObject({ code: 0, opened: 0,
    out: { status: "quarantine_recorded", entry: likeLost } });
  expect(await readFile(journalPath(), "utf8")).toBe(beforeRepeat);
  expect(await cli(["status"], {})).toMatchObject({ code: 0, opened: 0, out: { status: "status", unresolved: null,
    completed: 0, quarantines: [{ postId: "8001", entry: { status: "uncertain", actions: { like: "uncertain", repost: "pending" } } }] } });
  expect(calls).toEqual([]);
});

test.each([
  [["quarantine"]], [["quarantine", "--execute"]], [["quarantine", "--expect", "9999", "--execute"]],
  [["quarantine", "--expect", "0"]], [["quarantine", "--expect", "8001", "--query", "ignored"]],
])("quarantine requires an existing exact supported target and refuses invalid selectors: %j", async argv => {
  // Given: a real unknown bundle.
  await seed([likeLost]);
  const before = await readFile(journalPath(), "utf8");
  // When: a missing, wrong or malformed selection is supplied.
  const result = await cli(argv, {});
  // Then: no mutation, lock leak, transport or public action.
  expect(result).toMatchObject({ code: 1, opened: 0, out: { status: "error" } });
  expect(await readFile(journalPath(), "utf8")).toBe(before);
  expect(calls).toEqual([]);
});

test("quarantine rejects Jieun without touching either account or opening a transport", async () => {
  // Given: a valid separate persona binding and Eunji's retained history.
  await seed([likeLost]);
  const before = await readFile(journalPath(), "utf8");
  // When: the other persona invokes the explicit control.
  const result = await cli(["quarantine", "--expect", "8001", "--execute"],
    { SNS_PERSONA: "jieun", THREADS_USERNAME: "separate_actor", SNS_JIEUN_THREADS_USERNAME: "separate_actor", THREADS_USER_ID: "7002" });
  // Then: the control rejects before any store creation, lock or transport.
  expect(result).toEqual({ code: 1, opened: 0, out: { status: "error", reason: "quarantine" } });
  expect(await readFile(journalPath(), "utf8")).toBe(before);
  expect(await Bun.file(join(dir, "reciprocity-7002.json")).exists()).toBe(false);
  expect(calls).toEqual([]);
});

test("a quarantined comment-first bundle is never recovered or replayed while an unrelated reactor proceeds", async () => {
  // Given: a quarantine recorded through the real CLI, not a fabricated success.
  await seed([likeLost]);
  const original = (await store().read()).entries[0];
  await cli(["quarantine", "--expect", "8001", "--execute"], {});
  calls = [];
  // When: both the isolated author and an unrelated actor appear.
  const result = await run({ readBack: parentWith({ liked: true }), cards: [like("bob"), like("alice")],
    found: [post("bob", "8001", INVITE)] });
  // Then: no read-back or pending repost replay; only the unrelated actor's bundle is dispatched.
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { targetUsername: "alice" } } });
  expect(calls).toEqual(["followers", "activity", "evidence:alice", "latest:alice", "follow", "like", "repost"]);
  expect((await store().read()).entries[0]).toEqual(original);
});

test.each(["intent", "succeeded", "rejected", "uncertain"] as const)("quarantine rejects a stale or unsupported %s target", async status => {
  // Given: the selected post has settled or has no genuinely unknown effect.
  await seed([{ source: "inbound", targetUsername: "bob", postId: "8001", attemptedAt: NOW - 1000, status,
    actions: status === "succeeded" ? { follow: "done", like: "done", repost: "done" }
      : { follow: "pending", like: "pending", repost: "pending" },
    ...(status === "succeeded" || status === "rejected" ? { completedAt: NOW - 1000 } : {}) }]);
  const before = await readFile(journalPath(), "utf8");
  // When: the operator tries to record that now-unsupported selection.
  const result = await cli(["quarantine", "--expect", "8001", "--execute"], {});
  // Then: the exact post alone cannot authorize a stale or unsupported record.
  expect(result).toEqual({ code: 1, opened: 0, out: { status: "error", reason: "quarantine_target" } });
  expect(await readFile(journalPath(), "utf8")).toBe(before);
  expect(calls).toEqual([]);
});
