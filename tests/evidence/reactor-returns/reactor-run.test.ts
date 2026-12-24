import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ActivityScan, BrowserActionResult, BrowserCandidate, BrowserCommentResult, BrowserResult, CommenterEvidence, ReactionCard, ReactionEvidence, ReactionProof, ThreadsBrowser } from "../../../src/engagement/browser";
import { parseReactionProof, reactionCardKey, reactionProofKey, sameReaction } from "../../../src/engagement/browser-reactions";
import { createReciprocityStore, evaluateReciprocity } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import { runCommenterReturns, runInvitationFirst, runReactorReturns } from "../../../src/engagement/reciprocity-browser-run";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { validateBrowserReciprocityTarget, validateReactionProof } from "../../../src/engagement/reciprocity-source";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1793064000000, DAY = 86_400_000, ORIGIN = "https://www.threads.com";
const OWN = `/@${OWNER}/post/`;
const FORBIDDEN = ["discover", "inboundAuthors", "reply", "replyCards"];
let dir: string, calls: string[];

type Script = {
  readonly scan?: BrowserResult<ActivityScan>;
  readonly evidence?: (card: ReactionCard) => BrowserResult<ReactionEvidence>;
  readonly latest?: (user: string) => BrowserResult<BrowserCandidate>;
  readonly viewer?: string;
  readonly incomingBody?: string;
  readonly incomingLevel?: number | null;
  readonly response?: BrowserCommentResult;
  readonly actions?: Partial<Readonly<Record<"follow" | "like" | "repost", BrowserActionResult>>>;
};
const like = (actor: string, parent = "Own1", cardAt = NOW - 1000): ReactionCard => ({ kind: "like", actor, parentPath: `${OWN}${parent}`, cardAt, others: 0 });
const repost = (actor: string, parent = "Own1", cardAt = NOW - 1000): ReactionCard => ({ kind: "repost", actor, parentPath: `${OWN}${parent}`, cardAt, others: 0 });
const follow = (actor: string, cardAt = NOW - 1000): ReactionCard => ({ kind: "follow", actor, cardAt, others: 0 });
const reply = (actor: string, cardAt = NOW - 1000): ReactionCard => ({ kind: "reply", actor, replyPath: `/@${actor}/post/R${actor}`, cardAt });
const parentId = (path: string) => String(5000 + Number(/\d+$/.exec(path)?.[0] ?? 0));
function evidenceFor(card: ReactionCard): ReactionEvidence {
  switch (card.kind) {
    case "like": case "repost": return { source: "threads-activity-card", kind: card.kind, actor: card.actor, cardAt: card.cardAt,
      parentId: parentId(card.parentPath), parentPermalink: `${ORIGIN}${card.parentPath}` };
    case "follow": return { source: "threads-activity-card", kind: "follow", actor: card.actor, cardAt: card.cardAt, followedBy: true };
    case "reply": throw new TypeError("replies use the commenter proof");
    default: { const impossible: never = card; throw new TypeError(`Unexpected card: ${typeof impossible}`); }
  }
}
const rid = (name: string) => String(6000 + name.charCodeAt(0));
const WEB_IDS: Readonly<Record<string, string>> = {
  alice: "9101", bob2: "9102", carol: "9103", dina: "9104", fixture_actor_1: "9105",
};
const commenter = (name: string): CommenterEvidence => ({ commenter: name, parentId: "5001", parentPermalink: `${ORIGIN}${OWN}Own1`, replyId: rid(name),
  replyPermalink: `${ORIGIN}/@${name}/post/R${name}`, repliedAt: NOW - 600_000 });
const text = (name: string, id: string, evidence: Partial<NonNullable<BrowserCandidate["evidence"]>> = {}): BrowserCandidate => ({
  id, username: name, webActorId: WEB_IDS[name], text: "오늘도 스하리 같이 해요", permalink: `${ORIGIN}/@${name}/post/T${id}`,
  evidence: { publishedAt: NOW - 3_600_000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false, ...evidence } });
const scanOf = (items: readonly ReactionCard[]): BrowserResult<ActivityScan> => ({ status: "ok", value: { cards: items.length, items, ignored: [] } });
function fake(items: readonly ReactionCard[], script: Script = {}): ThreadsBrowser {
  const forbidden = (name: string) => async () => { calls.push(name); return { status: "blocked", reason: "browser_error", detail: name } as const; };
  const action = (name: "follow" | "like" | "repost") => async () => { calls.push(name); return script.actions?.[name] ?? { status: "done" } as const; };
  return {
    identity: async () => ({ status: "ok", value: script.viewer ?? OWNER }),
    discover: forbidden("discover"), inboundAuthors: forbidden("inboundAuthors"), reply: forbidden("reply"), replyCards: forbidden("replyCards"),
    activityCards: async () => script.scan ?? scanOf(items),
    reactionEvidence: async card => { calls.push(`evidence:${card.actor}:${card.kind}`); return script.evidence?.(card) ?? { status: "ok", value: evidenceFor(card) }; },
    commenterProof: async c => { calls.push(`proof:${c.commenter}`); return { status: "ok", value: commenter(c.commenter) }; },
    incomingComment: async c => {
      calls.push(`proof:${c.commenter}`);
      const proof = commenter(c.commenter);
      const evidence = new URL(proof.replyPermalink).pathname === c.replyPath ? proof :
        { ...proof, replyId: `${proof.replyId}99`, replyPermalink: `${ORIGIN}${c.replyPath}`, repliedAt: c.cardAt };
      return { status: "ok", value: { evidence, body: script.incomingBody ?? "고마워", parentText: "함께 책 이야기 나눠",
        ...(script.incomingLevel === null ? {} : { replyLevel: script.incomingLevel ?? 1 }) } };
    },
    replyToComment: async (comment, body) => {
      calls.push(`ack:${comment.evidence.commenter}:${comment.evidence.replyId}`);
      expect((await store().read()).acknowledgements?.at(-1)).toMatchObject({
        status: "intent", incomingText: comment.body, proof: { replyId: comment.evidence.replyId }, comment: { text: body, status: "pending" },
      });
      return script.response ?? { status: "done", permalink: `${ORIGIN}/@${OWNER}/post/Ack${comment.evidence.replyId}` };
    },
    likeComment: async comment => {
      calls.push(`commentLike:${comment.evidence.replyId}`);
      expect((await store().read()).commentLikes?.at(-1)).toMatchObject({ status: "intent",
        proof: { replyId: comment.evidence.replyId, replyPermalink: comment.evidence.replyPermalink } });
      return { status: "done" };
    },
    latestPost: async user => { calls.push(`latest:${user}`); return script.latest?.(user) ?? { status: "ok",
      value: text(user, user === uncertain.targetUsername ? uncertain.postId : String(7000 + user.charCodeAt(0))) }; },
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: action("follow"), like: action("like"), repost: action("repost"), close: async () => undefined,
  };
}
const store = () => createReciprocityStore(dir, ACCOUNT);
const ports = (browser: ThreadsBrowser, now = NOW) => ({ browser, store: store(), now: () => now,
  writeReply: async (_body: string, context: { readonly previousReplies?: readonly string[] }) => ({
    source: "model" as const, text: ["함께 읽으니 반가워", "자주 소식 전하자", "오늘도 편하게 들러"][context.previousReplies?.length ?? 0] ?? "새 이야기 나눠보자",
  }) });
const select = { owner: OWNER, limit: 5, execute: true };
const journalPath = () => join(dir, `reciprocity-${ACCOUNT}.json`);
const seed = (entries: readonly object[], updatedAt = NOW - 1000) =>
  writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt, entries }) + "\n");
async function journalFile(): Promise<{ entries: Record<string, unknown>[] }> {
  const value: { entries: Record<string, unknown>[] } = JSON.parse(await readFile(journalPath(), "utf8"));
  return value;
}
const effects = () => calls.filter(name => ["follow", "like", "repost"].includes(name));
const uncertain = { source: "inbound", targetUsername: "fixture_actor_1", postId: "18000000000000001", attemptedAt: NOW - 2000, status: "uncertain",
  actions: { follow: "already", like: "done", repost: "uncertain" } };
const legacy = { source: "inbound", targetUsername: "old", postId: "321", attemptedAt: NOW - 3 * DAY, status: "succeeded", completedAt: NOW - 3 * DAY + 5,
  actions: { follow: "done", like: "done", repost: "already" }, comment: { status: "done", text: "hi", permalink: `${ORIGIN}/@${OWNER}/post/C1` } };

beforeEach(async () => { dir = await createTempDir("reactor-run-"); calls = []; });
afterEach(async () => { await removeTempDir(dir); mock.restore(); });

test("every reactor earns one proof-bound bundle and only incoming replies get a separate nested response", async () => {
  const cards = [like("alice"), repost("bob2"), follow("carol"), reply("dina")];
  for (const [index, card] of cards.entries()) {
    calls = [];
    const run = await runReactorReturns(select, ports(fake([card], { incomingBody: "스하리 왔어" }), NOW + index * 3_600_000));
    expect(run.code).toBe(0);
    expect(run.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", targetUsername: card.actor, source: "inbound" } });
    expect(calls).toEqual([card.kind === "reply" ? `proof:${card.actor}` : `evidence:${card.actor}:${card.kind}`,
      `latest:${card.actor}`, "follow", "like", "repost", ...(card.kind === "reply" ? [`ack:${card.actor}:${rid(card.actor)}`] : [])]);
    expect(FORBIDDEN.filter(name => calls.includes(name))).toEqual([]);
  }
  const journal = await store().read();
  expect(journal.entries.map(entry => entry.status)).toEqual(Array(4).fill("succeeded"));
  expect(journal.entries.every(entry => entry.comment === undefined)).toBe(true);
  expect(journal.acknowledgements).toHaveLength(1);
  expect(journal.entries.map(entry => [entry.proof !== undefined, entry.reaction?.kind])).toEqual([[false, "like"], [false, "repost"], [false, "follow"], [true, undefined]]);
});
test("a stored reaction records the exact observed fields and time", async () => {
  await runReactorReturns(select, ports(fake([like("alice")])));
  expect((await journalFile()).entries[0]?.["reaction"]).toEqual({ source: "threads-activity-card", kind: "like", actor: "alice", cardAt: NOW - 1000,
    parentId: "5001", parentPermalink: `${ORIGIN}${OWN}Own1`, observedAt: NOW });
  await runReactorReturns(select, ports(fake([follow("bob2")]), NOW + 2 * DAY));
  expect((await journalFile()).entries[1]?.["reaction"]).toEqual({ source: "threads-activity-card", kind: "follow", actor: "bob2", cardAt: NOW - 1000,
    followedBy: true, observedAt: NOW + 2 * DAY });
});
test("ordinary inbound originals are rejected before plan, reservation or public mutation", async () => {
  const browser = fake([like("alice")], { latest: user => ({
    status: "ok", value: { ...text(user, "7991"), text: "평범한 오후의 짧은 글입니다 오늘도 화이팅" },
  }) });
  browser.plan = async () => { throw new Error("ordinary post must not reach preflight"); };
  const run = await runReactorReturns(select, ports(browser));
  expect(run.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "invitation" }] });
  expect(effects()).toEqual([]);
  expect((await store().read()).entries).toEqual([]);
});

test("rejecting an ordinary author post preserves the exact incoming participation reply", async () => {
  const run = await runReactorReturns(select, ports(fake([reply("alice")], {
    incomingBody: "스하리~", latest: user => ({
      status: "ok", value: { ...text(user, "7991"), text: "오늘 점심은 김치찌개 먹었어요" },
    }),
  })));
  expect(run.value).toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", comment: { text: "함께 읽으니 반가워" } } });
  expect(calls).toEqual(["proof:alice", "latest:alice", `ack:alice:${rid("alice")}`]);
  expect((await store().read()).entries).toEqual([]);
});
test("read-only planning reports the proof and per-type counts, and writes nothing", async () => {
  const run = await runReactorReturns({ ...select, execute: false }, ports(fake([like("alice"), repost("bob2"), follow("carol"), reply("dina")])));
  expect(run).toMatchObject({ code: 0, value: { status: "planned", limit: null, commentPlanned: false, candidate: { username: "alice" },
    reaction: { kind: "like", actor: "alice" }, collected: { reply: 1, like: 1, repost: 1, follow: 1, ignored: 0 } } });
  expect(effects()).toEqual([]);
  await expect(readFile(journalPath(), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});
test("a participation comment gets one exact nested acknowledgement after the confirmed bundle", async () => {
  const run = await runReactorReturns(select, ports(fake([reply("alice")], { incomingBody: "스하리 했어 반하리 부탁해" })));
  expect(run.value).toMatchObject({ status: "recorded", entry: { status: "succeeded" },
    response: { status: "reply_recorded", acknowledgement: { status: "succeeded", proof: { replyId: rid("alice") } } } });
  expect(calls).toEqual(["proof:alice", "latest:alice", "follow", "like", "repost", `ack:alice:${rid("alice")}`]);
  const saved = await store().read();
  expect(saved.entries).toHaveLength(1);
  expect(saved.acknowledgements).toHaveLength(1);
});
test.each([null, 2, 3, 7])("reactor returns at depth %s preserve the bundle and independent like without an acknowledgement", async incomingLevel => {
  const browser = fake([reply("alice")], { incomingBody: "스하리 했어 반하리 부탁해", incomingLevel });
  expect((await runReactorReturns(select, ports(browser))).value)
    .toMatchObject({ status: "recorded", entry: { status: "succeeded" }, response: { status: "reply_not_requested" } });
  const before = (await store().read()).entries;
  calls = [];
  expect((await runReactorReturns(select, ports(browser, NOW + 1))).value)
    .toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded" } });
  expect(calls).toEqual(["proof:alice", `commentLike:${rid("alice")}`]);
  expect((await store().read()).entries).toEqual(before);
  expect((await store().read()).acknowledgements).toBeUndefined();
});
test("an actor invitation does not turn an ordinary owned-post comment into a 반하리 request", async () => {
  const run = await runReactorReturns(select, ports(fake([reply("alice")], {
    incomingBody: "고마워", latest: user => ({ status: "ok", value: { ...text(user, "7991"), text: "스하리 = 반하리 할 사람?" } }),
  })));
  expect(run.value).toMatchObject({ status: "recorded", entry: { status: "succeeded" } });
  expect(calls.some(call => call.startsWith("ack:"))).toBe(false);
  expect((await store().read()).acknowledgements).toBeUndefined();
});
test("a previously returned person can get one requested acknowledgement without repeating any actions", async () => {
  await runReactorReturns(select, ports(fake([follow("alice")])));
  const before = (await store().read()).entries;
  calls = [];
  const answered = await runReactorReturns(select, ports(fake([reply("alice")], { incomingBody: "스하리~" }), NOW + 3_600_000));
  expect(answered.value).toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded" } });
  expect(calls).toEqual(["proof:alice", `ack:alice:${rid("alice")}`]);
  expect((await store().read()).entries).toEqual(before);
  calls = [];
  const again: ReactionCard = { kind: "reply", actor: "alice", replyPath: "/@alice/post/AnotherComment", cardAt: NOW + DAY - 1000 };
  expect((await runReactorReturns(select, ports(fake([again], { incomingBody: "스하리~" }), NOW + DAY))).value)
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", proof: { replyPermalink: `${ORIGIN}${again.replyPath}` } } });
  expect(effects()).toEqual([]);
  expect((await store().read()).entries).toEqual(before);
  expect((await store().read()).acknowledgements).toHaveLength(2);
});
test("an uncertain returned action sends no completion acknowledgement and no action is replayed", async () => {
  const run = await runReactorReturns(select, ports(fake([reply("alice")], {
    incomingBody: "스하리~", actions: { repost: { status: "uncertain" } },
  })));
  expect(run.value).toMatchObject({ status: "recorded", entry: { status: "uncertain" } });
  expect(calls.some(call => call.startsWith("ack:"))).toBe(false);
});
test("an engaged discovery actor is re-engaged on a new post only while still followed, once per 24 hours, without a follow", async () => {
  await runReactorReturns(select, ports(fake([follow("alice")])));
  const engagedPost = String(7000 + "a".charCodeAt(0));
  const invite = async (post: string, now: number, follow: "already" | "ready") => {
    calls = [];
    const browser = { ...fake([]), reply: async () => ({ status: "done" as const, permalink: `${ORIGIN}/@${OWNER}/post/ReplyAlice` }), plan: async () => ({ status: "ok" as const, value: { follow, like: "ready" as const } }),
      discover: async () => ({ status: "ok" as const, value: [{ ...text("alice", post), text: "스하리 = 반하리 할 사람?" }] }) };
    return runInvitationFirst({ owner: OWNER, persona: "eunji", queries: ["스하리"], limit: 5, execute: true },
      { ...ports(browser, now), writeComment: async () => "새 글도 반가워" });
  };
  // The same post is never engaged twice, and inside 24 hours the actor cools down.
  expect((await invite(engagedPost, NOW + 3 * DAY, "already")).value)
    .toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "duplicate" }] });
  expect((await invite("7999", NOW + DAY - 1000, "already")).value)
    .toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "author_cooldown" }] });
  expect(effects()).toEqual([]);
  // After 24 hours a follow no longer in effect blocks the re-engagement before any effect.
  expect((await invite("7999", NOW + DAY + 1000, "ready")).value)
    .toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "reengage_not_following" }] });
  expect(effects()).toEqual([]);
  // A still-followed actor's new post is engaged with like and repost only.
  expect((await invite("7999", NOW + DAY + 2000, "already")).value)
    .toMatchObject({ status: "recorded", entry: { postId: "7999", targetUsername: "alice", source: "discovery", status: "succeeded", actions: { follow: "already", like: "done", repost: "done" } } });
  expect(effects()).toEqual(["like", "repost"]);
  expect((await store().read()).entries).toHaveLength(2);
});
test.each([
  ["short", "ㅎ", NOW - 1000, "invitation"],
  ["linked", "내 글 https://example.com 함께 봐", NOW - 1000, "content"],
  ["older", "전에 작성했던 내 글이야", NOW - 30 * DAY, "age"],
] as const)("all-reactor returns reject a verified actor's unrelated %s original", async (_name, body, publishedAt, legacyReason) => {
  const candidate = { ...text("alice", "7991", { publishedAt }), text: body };
  const run = await runReactorReturns({ ...select, execute: false }, ports(fake([follow("alice")], {
    latest: () => ({ status: "ok", value: candidate }),
  })));
  expect(run.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice",
    reason: legacyReason === "age" ? "invitation" : legacyReason }] });
  expect(effects()).toEqual([]);
  expect(validateBrowserReciprocityTarget(candidate, { owner: OWNER, source: "inbound", now: NOW }))
    .toEqual({ status: "skipped", reason: legacyReason });
  expect(validateBrowserReciprocityTarget(candidate, {
    owner: OWNER, source: "discovery", now: NOW, allowAnyInboundPost: true,
  })).toEqual({ status: "skipped", reason: legacyReason });
});
test("all-reactor unrestricted content still refuses future post timestamps", async () => {
  const run = await runReactorReturns({ ...select, execute: false }, ports(fake([follow("alice")], {
    latest: () => ({ status: "ok", value: text("alice", "7991", { publishedAt: NOW + 1 }) }),
  })));
  expect(run.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "age" }] });
  expect(effects()).toEqual([]);
});
test("a handled event is removed before verification and cannot starve a new one", async () => {
  await runReactorReturns(select, ports(fake([like("alice")])));
  calls = [];
  const run = await runReactorReturns({ ...select, limit: 1 }, ports(fake([like("alice"), follow("bob2")]), NOW + 2 * DAY));
  expect(run.value).toMatchObject({ status: "recorded", entry: { targetUsername: "bob2" } });
  expect(calls).toEqual(["evidence:bob2:follow", "latest:bob2", "follow", "like", "repost"]);
});
test("a handled event alone is a duplicate without any page read", async () => {
  await runReactorReturns(select, ports(fake([like("alice")])));
  calls = [];
  const run = await runReactorReturns(select, ports(fake([like("alice"), like("alice")]), NOW + 2 * DAY));
  expect(run.value).toMatchObject({ status: "no_action", checkedPosts: 0, skipped: [{ username: "alice", reason: "duplicate_actor" }, { username: "alice", reason: "duplicate_actor" }] });
  expect(calls).toEqual([]);
});
test("an engaged actor stays skipped on another parent after the old cooldown", async () => {
  await runReactorReturns(select, ports(fake([like("alice")])));
  calls = [];
  const cooling = await runReactorReturns(select, ports(fake([like("alice", "Own2"), follow("bob2")]), NOW + 3_600_000));
  expect(cooling.value).toMatchObject({ status: "recorded", entry: { targetUsername: "bob2" } });
  expect(calls).not.toContain("evidence:alice:like");
  calls = [];
  const later = await runReactorReturns(select, ports(fake([like("alice", "Own2")], { latest: user => ({ status: "ok", value: text(user, "7999") }) }), NOW + 2 * DAY));
  expect(later.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "duplicate_actor" }] });
  expect(calls).toEqual([]);
});
test("a different reaction type by an engaged actor never repeats the person's bundle", async () => {
  await runReactorReturns(select, ports(fake([follow("alice")])));
  calls = [];
  const again = await runReactorReturns(select, ports(fake([follow("alice")]), NOW + 5 * DAY));
  expect(again.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "duplicate_actor" }] });
  const repostLater = await runReactorReturns(select, ports(fake([repost("alice")], { latest: user => ({ status: "ok", value: text(user, "7998") }) }), NOW + 5 * DAY));
  expect(repostLater.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "duplicate_actor" }] });
  expect(calls).toEqual([]);
});
test("many cards from an actor with no eligible post cost one read and leave budget for the next actor", async () => {
  const ghost = [like("ghost"), like("ghost", "Own2"), repost("ghost")];
  const run = await runReactorReturns({ ...select, limit: 2 }, ports(fake([...ghost, follow("zoe")], {
    latest: user => ({ status: "ok", value: user === "ghost" ? text(user, "7500", { textOnly: false }) : text(user, "7600") }) })));
  expect(run.value).toMatchObject({ status: "recorded", entry: { targetUsername: "zoe" } });
  expect(calls.filter(name => name === "latest:ghost")).toHaveLength(1);
  expect(calls.filter(name => name === "evidence:ghost:like" || name === "evidence:ghost:repost")).toHaveLength(1);
});
test("failed event proofs never spend the verification limit, and a rejected parent is read once", async () => {
  const bad = (card: ReactionCard): BrowserResult<ReactionEvidence> => card.kind === "like" && card.actor !== "zoe"
    ? { status: "blocked", reason: "missing_data", detail: "non_original_post", nativeScope: "target" } : { status: "ok", value: evidenceFor(card) };
  const run = await runReactorReturns({ ...select, limit: 1 }, ports(fake([like("ann", "Own7"), like("ben", "Own7"), like("cat", "Own8"), follow("zoe")], { evidence: bad })));
  expect(run.value).toMatchObject({ status: "recorded", entry: { targetUsername: "zoe" } });
  expect(calls.filter(name => name.startsWith("evidence:"))).toEqual(["evidence:ann:like", "evidence:cat:like", "evidence:zoe:follow"]);
});
test("a qualified event beyond many unproven ones is still reached within the same run", async () => {
  const cards = [...Array.from({ length: 30 }, (_, index) => like(`u${index}`, `Own${index + 10}`)), follow("zoe")];
  const run = await runReactorReturns({ ...select, limit: 1 }, ports(fake(cards, { evidence: card => card.kind === "follow"
    ? { status: "ok", value: evidenceFor(card) } : { status: "blocked", reason: "missing_data", detail: "non_original_post", nativeScope: "target" } })));
  expect(run.value).toMatchObject({ status: "recorded", entry: { targetUsername: "zoe" } });
  expect(calls.filter(name => name.startsWith("evidence:"))).toHaveLength(31);
});
test("stale and future cards are skipped before any page read", async () => {
  const run = await runReactorReturns(select, ports(fake([like("alice", "Own1", NOW - 8 * DAY), follow("bob2", NOW + 5000)])));
  expect(run.value).toMatchObject({ status: "no_action", checkedPosts: 0, skipped: [{ username: "alice", reason: "age" }, { username: "bob2", reason: "card_time" }] });
  expect(calls).toEqual([]);
});
test("forged or inconsistent evidence is refused before any browser action", async () => {
  const foreign = await runReactorReturns(select, ports(fake([like("alice")], { evidence: card => ({ status: "ok",
    value: { ...evidenceFor(card), parentPermalink: "https://www.threads.com/@zed/post/Z1" } }) })));
  expect(foreign.value).toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "association" }] });
  const selfActor = await runReactorReturns(select, ports(fake([like("alice")], { evidence: card => ({ status: "ok",
    value: { ...evidenceFor(card), actor: OWNER } }) })));
  expect(selfActor).toEqual({ code: 1, value: { status: "invalid_response" } });
  const timeTravel = await runReactorReturns(select, ports(fake([follow("alice")], { evidence: card => ({ status: "ok",
    value: { ...evidenceFor(card), cardAt: NOW + 5000 } }) })));
  expect(timeTravel).toEqual({ code: 1, value: { status: "invalid_response" } });
  const stale = await runReactorReturns(select, ports(fake([follow("alice")], { evidence: card => ({ status: "ok",
    value: { ...evidenceFor(card), cardAt: NOW - 8 * DAY } }) })));
  expect(stale.value).toMatchObject({ skipped: [{ username: "alice", reason: "age" }] });
  expect(effects()).toEqual([]);
});
test("unproven evidence from the browser skips the event without touching the actor", async () => {
  const run = await runReactorReturns(select, ports(fake([follow("alice"), like("bob2")], { evidence: card => card.kind === "follow"
    ? { status: "blocked", reason: "missing_data", detail: "not_a_follower", nativeScope: "target" } : { status: "ok", value: evidenceFor(card) } })));
  expect(run.value).toMatchObject({ status: "recorded", entry: { targetUsername: "bob2" } });
  expect(calls).not.toContain("latest:alice");
});
test("legacy unresolved target stays byte-equivalent while an independent bundle completes", async () => {
  await seed([uncertain]);
  const run = await runReactorReturns(select, ports(fake([like("alice")])));
  expect(run).toMatchObject({ code: 0, value: { status: "recorded", entry: { targetUsername: "alice", status: "succeeded" } } });
  expect(effects()).toEqual(["follow", "like", "repost"]);
  expect((await journalFile()).entries[0]).toEqual(uncertain);
});
test("version 1 entries without proofs remain valid and are never rewritten", async () => {
  await seed([legacy]);
  const run = await runReactorReturns(select, ports(fake([like("alice")])));
  expect(run.value).toMatchObject({ status: "recorded" });
  const { entries } = await journalFile();
  expect(entries[0]).toEqual(legacy);
  expect(entries[1]).toHaveProperty("reaction");
});
test("an event handled through the commenter proof is not returned again, and the commenter runner never reads reactions", async () => {
  await runCommenterReturns(select, ports(fake([])));
  const commenterBrowser = fake([]);
  const first = await runCommenterReturns(select, ports({ ...commenterBrowser, replyCards: async () => ({ status: "ok", value: [{ commenter: "dina", replyPath: "/@dina/post/Rdina", cardAt: NOW - 1000 }] }) }));
  expect(first.value).toMatchObject({ status: "recorded", entry: { proof: { commenter: "dina" } } });
  expect(calls.filter(name => name.startsWith("evidence:"))).toEqual([]);
  calls = [];
  const run = await runReactorReturns(select, ports(fake([reply("dina")], { incomingBody: "스하리 왔어" }), NOW + 2 * DAY));
  expect(run.value).toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", targetUsername: "dina" } });
  expect(calls).toEqual(["proof:dina", `ack:dina:${rid("dina")}`]);
  expect(effects()).toEqual([]);
});
test("this scoped mode accepts a known photo like the commenter mode and keeps unknown media skipped", async () => {
  const photo = (user: string) => ({ status: "ok", value: text(user, "7700", { textOnly: false, mediaType: 1 }) } as const);
  const unknown = (user: string) => ({ status: "ok", value: text(user, "7701", { textOnly: false }) } as const);
  expect(await runReactorReturns({ ...select, execute: false }, ports(fake([like("alice")], { latest: photo })))).toMatchObject({
    code: 0, value: { status: "planned", candidate: { id: "7700" } } });
  expect((await runReactorReturns({ ...select, execute: false }, ports(fake([like("alice")], { latest: unknown })))).value)
    .toMatchObject({ status: "no_action", skipped: [{ username: "alice", reason: "media" }] });
});
test("a blocked or empty activity read is reported, never treated as zero reactors", async () => {
  expect(await runReactorReturns(select, ports(fake([], { scan: { status: "blocked", reason: "identity_mismatch", detail: "someone_else" } }))))
    .toEqual({ code: 1, value: { status: "blocked", reason: "identity_mismatch", detail: "someone_else" } });
  expect(await runReactorReturns(select, ports(fake([], { scan: { status: "blocked", reason: "missing_data", detail: "activity_cards_unavailable" } }))))
    .toEqual({ code: 1, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [{ source: "reactors", detail: "activity_cards_unavailable" }] } });
});

// Journal and proof contracts.
const proofOf = (card: ReactionCard): ReactionProof => {
  const parsed = parseReactionProof({ ...evidenceFor(card), observedAt: NOW });
  if (!parsed) throw new TypeError("fixture proof must parse");
  return parsed;
};
test("reaction proofs parse strictly and key the same way as their cards", () => {
  const good = proofOf(like("alice"));
  expect(reactionProofKey(good)).toBe(reactionCardKey(like("alice")));
  expect(reactionProofKey(proofOf(follow("carol")))).toBe(reactionCardKey(follow("carol")));
  for (const broken of [{ ...good, extra: 1 }, { ...good, source: "graph" }, { ...good, actor: "Bad Name" }, { ...good, parentId: "0" },
    { ...good, cardAt: NOW + 1 }, { ...good, parentPermalink: "https://www.threads.com/@alice/post/X1" }, { ...proofOf(follow("carol")), followedBy: false },
    { ...proofOf(follow("carol")), parentId: "5001" }, { ...good, kind: "comment" }, null, [], "like"]) {
    expect(parseReactionProof(broken)).toBeNull();
  }
  expect(sameReaction(good, proofOf(like("alice", "Own1", NOW - 5)))).toBe(true);
  expect(sameReaction(good, proofOf(like("alice", "Own2")))).toBe(false);
  expect(sameReaction(good, proofOf(repost("alice")))).toBe(false);
  expect(sameReaction(proofOf(follow("carol")), proofOf(follow("carol", NOW - 9)))).toBe(true);
  expect(validateReactionProof(proofOf(like("alice")), { owner: OWNER, now: NOW })).toEqual({ status: "eligible" });
  expect(validateReactionProof(proofOf(follow(OWNER)), { owner: OWNER, now: NOW })).toEqual({ status: "invalid_response" });
});
test("journal parsing keeps proof and reaction exclusive, inbound-only, actor-bound and strictly shaped", async () => {
  const reaction = { ...proofOf(like("alice")) };
  const base = { source: "inbound", targetUsername: "alice", postId: "7097", attemptedAt: NOW - 500, status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } };
  await seed([{ ...base, reaction }], NOW);
  expect((await store().read()).entries[0]?.reaction).toEqual(reaction);
  for (const entry of [{ ...base, reaction, proof: { ...commenter("alice"), observedAt: NOW } }, { ...base, reaction: { ...reaction, extra: 1 } },
    { ...base, source: "discovery", reaction }, { ...base, reaction: { ...reaction, actor: "bob2" } }]) {
    await seed([entry], NOW);
    await expect(store().read()).rejects.toMatchObject({ reason: "invalid_journal" });
  }
});
test("a stored reaction cannot be altered or dropped, and a duplicate event cannot be reserved", async () => {
  await runReactorReturns(select, ports(fake([like("alice")])));
  const journal = await store().read(), [first] = journal.entries;
  if (!first?.reaction) throw new TypeError("seed run recorded no reaction");
  const writer = store();
  expect(await writer.lock()).toBe(true);
  try {
    const altered: ReciprocityJournal = { ...journal, entries: [{ ...first, reaction: { ...first.reaction, cardAt: first.reaction.cardAt - 1 } }] };
    await expect(writer.save(altered)).rejects.toMatchObject({ reason: "history_conflict" });
    const { reaction: _dropped, ...without } = first;
    await expect(writer.save({ ...journal, entries: [without] })).rejects.toMatchObject({ reason: "history_conflict" });
  } finally { await writer.unlock(); }
  const later = NOW + 2 * DAY;
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "alice", postId: "9999", now: later, cap: null,
    reaction: proofOf(like("alice")) }).status).toBe("duplicate");
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "alice", postId: "9999", now: later, cap: null,
    reaction: proofOf(like("alice", "Own2")) }).status).toBe("duplicate");
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "bob2", postId: "9999", now: later, cap: null,
    reaction: proofOf(like("bob2", "Own2")) }).status).toBe("planned");
  expect(() => evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "alice", postId: "9999", now: later, cap: null,
    reaction: proofOf(like("alice")), proof: { ...commenter("alice"), observedAt: NOW } })).toThrow();
  expect(() => evaluateReciprocity(journal, { accountId: ACCOUNT, source: "discovery", targetUsername: "alice", postId: "9999", now: later, cap: null,
    reaction: proofOf(like("alice")) })).toThrow();
});

// CLI policy: only the exact trusted runtime opt-in of THIS flag grants execution; ambient values can only tighten.
const base = { SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT };
const args = ["run", "--execute", "--browser-only", "--reactors-only", "--limit", "5"];
const saved = { ...process.env };
const GRANTS = ["SNS_REACTOR_RETURNS_ENABLED", "SNS_COMMENTER_RETURNS_ENABLED", "SNS_INVITATION_FIRST_ENABLED", "SNS_OPERATION_MODE", "SNS_WRITES_PAUSED"];
async function cli(argv: readonly string[], file: Record<string, string>, ambient: Record<string, string> = {}, browser?: ThreadsBrowser) {
  for (const key of GRANTS) delete process.env[key];
  Object.assign(process.env, ambient);
  const log = spyOn(console, "log").mockImplementation(() => undefined);
  let opened = 0;
  try {
    const code = await runReciprocityCli(argv, { environment: async () => ({ ...base, ...file }), dataDir: dir, now: () => NOW,
      browser: async () => { opened += 1; return browser ?? fake([like("alice")]); } });
    const out: unknown = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? "null"));
    return { code, opened, out };
  } finally { process.env = { ...saved }; }
}
const paused = { status: "paused", reason: "owner_review_required" };
test("review mode keeps the earliest owner gate without the exact runtime opt-in of this flag", async () => {
  for (const [file, ambient] of [[{}, {}], [{ SNS_REACTOR_RETURNS_ENABLED: "1" }, {}], [{}, { SNS_REACTOR_RETURNS_ENABLED: "true" }],
    [{ SNS_REACTOR_RETURNS_ENABLED: "true" }, { SNS_REACTOR_RETURNS_ENABLED: "false" }],
    [{ SNS_COMMENTER_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true" }, {}]] as const) {
    expect(await cli(args, file, ambient)).toEqual({ code: 0, opened: 0, out: paused });
  }
  expect(await cli(["run", "--execute", "--browser-only"], { SNS_REACTOR_RETURNS_ENABLED: "true" })).toEqual({ code: 0, opened: 0, out: paused });
  expect(await cli(["run", "--execute", "--browser-only", "--commenters-only"], { SNS_REACTOR_RETURNS_ENABLED: "true" })).toEqual({ code: 0, opened: 0, out: paused });
  expect(await cli(["run", "--execute", "--browser-only", "--invitation-first"], { SNS_REACTOR_RETURNS_ENABLED: "true" })).toEqual({ code: 0, opened: 0, out: paused });
});
test("the runtime opt-in executes only the reactors-only flag and records a reaction-bound bundle", async () => {
  const run = await cli(args, { SNS_REACTOR_RETURNS_ENABLED: "true", SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" });
  expect(run).toMatchObject({ code: 0, opened: 1, out: { status: "recorded", entry: { status: "succeeded", reaction: { kind: "like", actor: "alice" } } } });
  expect(calls).toEqual(["evidence:alice:like", "latest:alice", "follow", "like", "repost"]);
});
test("read-only planning needs no opt-in and performs no action", async () => {
  const run = await cli(["run", "--browser-only", "--reactors-only"], {});
  expect(run).toMatchObject({ code: 0, opened: 1, out: { status: "planned", limit: null, commentPlanned: false, reaction: { actor: "alice" } } });
  expect(calls).toEqual(["evidence:alice:like", "latest:alice"]);
});
test.each([
  [["run", "--execute", "--browser-only", "--reactors-only", "--query", "스하리"]], [["run", "--execute", "--reactors-only"]], [["status", "--reactors-only"]],
  [["run", "--execute", "--browser-only", "--reactors-only", "--commenters-only"]], [["run", "--execute", "--browser-only", "--reactors-only", "--invitation-first"]],
])("reactors-only is exclusive of discovery, the app transport, status and the other scoped modes: %j", async argv => {
  expect(await cli(argv, { SNS_REACTOR_RETURNS_ENABLED: "true" })).toEqual({ code: 1, opened: 0, out: { status: "error", reason: "reactors_only" } });
});
test("other provider holds, cooldowns and a wrong account still stop the bundle", async () => {
  const optIn = { SNS_REACTOR_RETURNS_ENABLED: "true" };
  expect(await cli(args, { ...optIn, SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_1" })).toEqual({ code: 0, opened: 0, out: { status: "paused" } });
  expect(await cli(args, { ...optIn, SNS_ENGAGEMENT_RETRY_AT: String(NOW + 1000) })).toEqual({ code: 0, opened: 0,
    out: { status: "wait", reason: "cooldown", retryAt: NOW + 1000 } });
  expect(await cli(args, optIn, {}, fake([like("alice")], { viewer: "someone_else" }))).toMatchObject({ code: 1, out: { status: "error", reason: "account_mismatch" } });
  expect(effects()).toEqual([]);
});
test("a scoped job progresses independently while preserving the unresolved target", async () => {
  await seed([uncertain]);
  expect(await cli(args, { SNS_REACTOR_RETURNS_ENABLED: "true" })).toMatchObject({ code: 0, opened: 1,
    out: { status: "recorded", entry: { targetUsername: "alice", status: "succeeded" } } });
  expect((await journalFile()).entries[0]).toEqual(uncertain);
});

test.each(["commenters", "reactors"] as const)("quarantine excludes an unconfirmed actor through %s without starving others", async route => {
  // Given: a no-confirmed-effect unknown bundle selected long after its original reservation.
  const isolated = { source: "inbound", targetUsername: "alice", postId: "9201", attemptedAt: NOW - 10 * DAY,
    status: "uncertain", actions: { follow: "pending", like: "uncertain", repost: "pending" } } as const;
  const quarantine = { accountId: ACCOUNT, postId: isolated.postId, targetUsername: "alice",
    attemptedAt: isolated.attemptedAt, recordedAt: NOW - 1000 };
  await writeFile(journalPath(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000,
    entries: [isolated], quarantines: [quarantine] }) + "\n");
  const browser: ThreadsBrowser = { ...fake([like("alice"), reply("alice"), follow("alice"), like("bob2")]),
    replyCards: async () => ({ status: "ok", value: [{ commenter: "alice", replyPath: "/@alice/post/Ralice", cardAt: NOW - 1000 }] }),
    followers: async () => ({ status: "ok", value: { ownerId: "8701", ownerUsername: OWNER, members: [{
      username: "alice", id: "8201", relation: { followedBy: true, following: false, outgoingRequest: false },
    }], pages: 1, complete: true, malformed: 0 } }),
    planFollowBack: async () => { calls.push("planFollowBack"); return { status: "ok", value: "ready" }; },
    followBack: async () => { calls.push("followBack"); return { status: "done" }; },
  };
  // When: the selected return surface encounters the isolated actor.
  const result = await (route === "commenters" ? runCommenterReturns : runReactorReturns)(select, ports(browser));
  // Then: none of that author's effects dispatch, and the unrelated actor still receives a bundle.
  expect(result.value).toMatchObject(route === "commenters" ? { status: "no_action" }
    : { status: "recorded", entry: { targetUsername: "bob2" } });
  expect(calls).toEqual(route === "commenters" ? ["proof:alice", "latest:alice"]
    : ["evidence:bob2:like", "latest:bob2", "follow", "like", "repost"]);
  expect((await store().read()).entries[0]).toEqual(isolated);
});
