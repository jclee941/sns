import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import type { IncomingCommentPorts } from "../../../src/engagement/incoming-comments";
import type { IncomingComment } from "../../../src/engagement/browser";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { acknowledgeParticipation, likeIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { writeIncomingReply } from "../../../src/content/incoming-reply";
import type { IncomingReplyContext } from "../../../src/content/incoming-reply";
import { ACTOR, NOW, OWNER, media, wireFixture } from "../web-api/fixture";
import { owedReturnCards } from "../../../src/engagement/reciprocity-browser-run";

let fixture: Awaited<ReturnType<typeof wireFixture>>, generated: string[];
beforeEach(async () => { fixture = await wireFixture(); generated = []; });
afterEach(async () => { await fixture.dispose(); });
const options = { owner: OWNER.username, limit: 1, execute: true };
const store = () => createReciprocityStore(fixture.dir, "70007");
/** Fixed external output; request grounding is exercised separately by context-request.test.ts. */
const writeReply = (body: string, context: IncomingReplyContext) => writeIncomingReply({ body, ...context, persona: "eunji" }, async () => {
  generated.push(body);
  return { text: "반가워 또 얘기하자" };
}, async () => true);
const run = (journal = store(), extra: Partial<IncomingCommentPorts> = {}, at = NOW) => runIncomingComments(options, {
  browser: fixture.api, store: journal, discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => at, writeReply, ...extra,
});
const noActivity = () => ({ ...fixture.api, activityCards: async () => ({ status: "ok" as const, value: { cards: 0, ignored: [], items: [] } }) });
const unknown = { source: "inbound", targetUsername: ACTOR.username, postId: "123", attemptedAt: NOW - 2000,
  status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } };
async function seed(quarantined: boolean) {
  await writeFile(join(fixture.dir, "reciprocity-70007.json"), JSON.stringify({
    version: 1, accountId: "70007", updatedAt: NOW - 1000, entries: [unknown],
    ...(quarantined ? { quarantines: [{ accountId: "70007", postId: unknown.postId, targetUsername: ACTOR.username,
      attemptedAt: unknown.attemptedAt, recordedAt: NOW - 1000 }] } : {}),
  }));
}
/** A legacy journal: a successful exact-comment like with its real canonical nonparticipation observation. */
async function legacyObservation(journal: ReturnType<typeof store>) {
  fixture.incoming.caption.text = "Nice outfit";
  await likeIncomingComment(fixture.comment(), options, { browser: fixture.api, store: journal, now: () => NOW });
  const state = await journal.read(), like = state.commentLikes?.[0];
  if (like === undefined) throw new TypeError("Missing fixture like");
  expect(await journal.lock()).toBe(true);
  try { await journal.save({ ...state, commentObservations: [{ proof: like.proof, body: "Nice outfit", cardAt: NOW - 1000 }] }); }
  finally { await journal.unlock(); }
  return journal.read();
}

test("incomplete native reply inventory cools down the exact reply without suppressing an independent like", async () => {
  const journal = store(), reason = "native_read_reply_inventory_incomplete";
  let attempts = 0;
  const browser = { ...fixture.api, replyToComment: async () => {
    attempts++;
    return { status: "blocked", reason: "missing_data", detail: reason } as const;
  } };
  const runAt = (at: number) => run(journal, { browser, replyTransport: "web" }, at);
  expect(await runAt(NOW)).toMatchObject({ code: 0, value: { liked: 1, replied: 0, deferred: 1 } });
  expect(await journal.discoverySkips?.read()).toEqual([{ postId: fixture.incoming.fbid, reason, skippedAt: NOW }]);
  const reads = fixture.requests.filter(item => item.name === "BarcelonaPostPageTargetQuery").length;
  expect(await runAt(NOW + 7_200_000 - 1)).toMatchObject({ code: 0, value: { checked: 0, deferred: 1 } });
  expect(attempts).toBe(1);
  expect(fixture.requests.filter(item => item.name === "BarcelonaPostPageTargetQuery")).toHaveLength(reads);
  expect(await runAt(NOW + 7_200_000)).toMatchObject({ code: 0, value: { checked: 1, deferred: 1 } });
  expect(attempts).toBe(2);
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }]);
});

test.each(["스하리 왔어", "스하리요", "스하리요!", "스하리 💛", "스하리 🥰", "스하리 같이해요", "스하리3종 완료", "스하릿!", "스하링~", "스하리♡  친구하자", "스하리 친구하자"])(
  "a positive comment %s gets a contextual response and one owed return without repeating", async body => {
  fixture.posts.delete(fixture.original.pk);
  fixture.incoming.caption.text = body;
  const journal = store();
  expect(await run(journal)).toMatchObject({ code: 0, value: { status: "recorded", checked: 1, liked: 1, replied: 1, failed: 0 } });
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk }]);
  expect(generated).toEqual([body]);
  const state = await journal.read();
  expect(state.entries).toEqual([]);
  expect(state.commentLikes).toMatchObject([{ status: "succeeded", proof: { replyId: fixture.incoming.fbid } }]);
  expect(state.acknowledgements).toMatchObject([{ status: "succeeded", proof: { replyId: fixture.incoming.fbid },
    incomingText: body, comment: { text: "반가워 또 얘기하자" } }]);
  expect(owedReturnCards(state, { owner: OWNER.username, now: NOW }).map(card => card.commenter)).toEqual([ACTOR.username]);
  const reads = fixture.requests.filter(item => item.name === "BarcelonaPostPageTargetQuery").length;
  expect(await run(journal)).toMatchObject({ code: 0, value: { status: "no_action", checked: 0, already: 1 } });
  expect(fixture.requests.filter(item => item.name === "BarcelonaPostPageTargetQuery")).toHaveLength(reads);
  expect(fixture.effects).toHaveLength(2);
});

test.each([
  { label: "ordinary", body: "Nice outfit", text: "반가워 또 얘기하자" },
  { label: "emoji", body: "❤️", text: "반가워 또 얘기하자" },
  { label: "negated 스하리", body: "스하리 안 할게", text: "반가워 또 얘기하자" },
  { label: "long", body: "x".repeat(501), text: "반가워 또 얘기하자" },
])("a readable incoming comment gets a like and a validated short reply: $label", async ({ body, text }) => {
  fixture.incoming.caption.text = body;
  const journal = store();
  const result = await run(journal);
  const replied = (await journal.read()).acknowledgements;
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", liked: 1, replied: 1, failed: 0 } });
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk }]);
  expect(replied).toMatchObject([{ status: "succeeded", incomingText: body, comment: { text } }]);
  expect(generated).toEqual([body]);
  expect(await run(journal)).toMatchObject({ code: 0, value: { status: "no_action", checked: 0, already: 1 } });
  expect(fixture.effects).toHaveLength(2);
});

test.each([{ body: "", photo: false }, { body: "   ", photo: false }, { body: "", photo: true }])(
  "an unreadable comment keeps its like without reserving a reply: %j", async ({ body, photo }) => {
    fixture.incoming.caption.text = body;
    if (photo) {
      fixture.incoming.media_type = 1;
      Reflect.set(fixture.incoming, "caption", null);
      Reflect.set(fixture.incoming.text_post_app_info, "text_fragments", { fragments: [] });
    }
    const journal = store();
    expect(await run(journal)).toMatchObject({ code: 0, value: { liked: 1, replied: 0, failed: 0 } });
    expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }]);
    expect((await journal.read()).acknowledgements ?? []).toHaveLength(0);
    expect((await createDiscoveryStore(fixture.dir, "70007").read()).deferred).toEqual([
      { path: new URL(fixture.candidate(fixture.incoming).permalink).pathname, until: NOW + 86_400_000 },
    ]);
    expect(generated).toEqual([]);
  },
);

test("comments older than seven days still receive both a like and a reply", async () => {
  fixture.own.taken_at -= 8 * 86_400;
  fixture.incoming.taken_at -= 8 * 86_400;
  const journal = store();
  expect(await run(journal)).toMatchObject({ code: 0, value: { status: "recorded", liked: 1, replied: 1, failed: 0 } });
  expect((await journal.read()).acknowledgements).toMatchObject([{ status: "succeeded", comment: { text: "반가워 또 얘기하자" } }]);
});

test("a repeated generated response to another positive comment keeps its like without reserving another reply", async () => {
  fixture.incoming.caption.text = "스하리 왔어";
  const journal = store();
  await run(journal);
  const before = await journal.read();
  const next = media("1011", "90011", ACTOR, fixture.own.pk, "스하리 친구하자", 1);
  fixture.posts.set(next.pk, next); fixture.parents.set(next.pk, fixture.own.pk);
  const result = await run(journal, { notifications: [{ id: next.fbid,
    path: new URL(fixture.candidate(next).permalink).pathname, commenter: ACTOR.username }] });
  expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 0,
    receipts: expect.arrayContaining([expect.objectContaining({ effect: "reply",
      result: { status: "no_reply", reason: "duplicate_reply" } })]) } });
  expect((await journal.read()).acknowledgements).toEqual(before.acknowledgements);
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk },
    { kind: "like", target: next.pk }]);
});
test.each(["스하리 했어 반하리 부탁해", "Nice outfit"])("level 2 body %s under the owner's own comment gets its like and one generated answer", async body => {
  const parent = media("1010", "90010", { id: OWNER.webId, username: OWNER.username }, fixture.own.pk, "Owner reply", 1);
  fixture.posts.set(parent.pk, parent);
  fixture.parents.set(parent.pk, fixture.own.pk);
  fixture.parents.set(fixture.incoming.pk, parent.pk);
  fixture.incoming.text_post_app_info.reply_level = 2;
  fixture.incoming.caption.text = body;
  let writerCalls = 0;
  const result = await run(store(), { writeReply: async () => {
    writerCalls++; return { text: "고마워요", source: "model" };
  } });
  expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
  expect(writerCalls).toBe(1);
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk }]);
  expect((await store().read()).acknowledgements).toMatchObject([{ status: "succeeded" }]);
  const found = await fixture.api.incomingComment({ commenter: ACTOR.username,
    replyPath: new URL(fixture.candidate(fixture.incoming).permalink).pathname, cardAt: NOW });
  expect(found).toMatchObject({ status: "ok", value: { replyLevel: 2, evidence: { parentId: parent.fbid } } });
});

test("unknown depth reaches neither writer nor reply dispatch", async () => {
  let writerCalls = 0;
  const browser = { ...fixture.api, incomingCommentState: async (card: Parameters<typeof fixture.api.incomingCommentState>[0]) => {
    const found = await fixture.api.incomingCommentState(card);
    return found.status === "ok" ? { status: "ok" as const, value: { comment: found.value.comment, replyable: true } } : found;
  } };
  expect(await run(store(), { browser, writeReply: async () => {
    writerCalls++; return { text: "고마워요", source: "model" };
  } })).toMatchObject({ code: 0, value: { replied: 0, skipped: 1, skipReasons: { reply_level_unproven: 1 },
    receipts: expect.arrayContaining([{ path: new URL(fixture.candidate(fixture.incoming).permalink).pathname,
      result: { status: "reply_level_unproven" } }]) } });
  expect(writerCalls).toBe(0);
  expect(fixture.effects).toEqual([]);
});

test.each([4, 8])("a saved level %i proof cannot consume the read limit on every poll", async level => {
  const journal = store();
  const firstPath = new URL(fixture.candidate(fixture.incoming).permalink).pathname;
  await likeIncomingComment(fixture.comment(), options, { browser: fixture.api, store: journal, now: () => NOW });
  const direct = media("1011", "90011", ACTOR, fixture.own.pk, "Nice outfit", 1);
  fixture.posts.set(direct.pk, direct); fixture.parents.set(direct.pk, fixture.own.pk);
  const directPath = new URL(fixture.candidate(direct).permalink).pathname;
  const directRead = await fixture.api.incomingComment({ commenter: ACTOR.username, replyPath: directPath, cardAt: NOW });
  if (directRead.status !== "ok") throw new Error("Missing direct fixture comment");
  await likeIncomingComment(directRead.value, options, { browser: fixture.api, store: journal, now: () => NOW + 1 });
  const before = await journal.read();
  let firstReads = 0;
  const browser = { ...noActivity(), incomingCommentState: async (card: Parameters<typeof fixture.api.incomingCommentState>[0]) => {
    const found = await fixture.api.incomingCommentState(card);
    if (card.replyPath !== firstPath || found.status !== "ok") return found;
    firstReads++;
    return { status: "ok" as const, value: { ...found.value, replyLevel: level } };
  } };
  const reason = level === 4 ? "nested_reply" : "reply_chain_limit";
  expect(await run(journal, { browser }, NOW + 2)).toMatchObject({ code: 0,
    value: { checked: 1, replied: 0, skipped: 1, deferred: 1, skipReasons: { [reason]: 1 } } });
  const checkpoint = await createDiscoveryStore(fixture.dir, "70007").read();
  expect(checkpoint.deferred).toEqual([{ path: firstPath, until: NOW + 2 + 86_400_000 }]);
  expect(await run(journal, { browser }, NOW + 3)).toMatchObject({ code: 0,
    value: { checked: 1, replied: 1, skipped: 1, skipReasons: { deferred_path: 1 },
      receipts: expect.arrayContaining([{ path: firstPath,
        result: { status: "skipped", reason: "deferred_path", retryAt: NOW + 2 + 86_400_000 } }]) } });
  expect(firstReads).toBe(1);
  expect((await journal.read()).commentLikes).toEqual(before.commentLikes);
  expect((await journal.read()).acknowledgements).toMatchObject([{ proof: { replyId: direct.fbid }, status: "succeeded" }]);
  expect((await createDiscoveryStore(fixture.dir, "70007").read()).deferred).toEqual(checkpoint.deferred);
});

test("71 remembered paths require no canonical reads and the due path becomes eligible at its deadline", async () => {
  const journal = store(), discovery = createDiscoveryStore(fixture.dir, "70007");
  const path = new URL(fixture.candidate(fixture.incoming).permalink).pathname;
  const paths = [path, ...Array.from({ length: 70 }, (_, i) => `/@${ACTOR.username}/post/deferred${i}`)];
  await discovery.save({ ...await discovery.read(), deferred: paths.map((path, i) => ({ path, until: NOW + (i === 0 ? 1 : 1000) })) });
  const reads: string[] = [];
  const browser = { ...fixture.api,
    activityCards: async () => ({ status: "ok" as const, value: { cards: paths.length, ignored: [],
      items: paths.map(replyPath => ({ kind: "reply" as const, replyPath, actor: ACTOR.username, cardAt: NOW })) } }),
    incomingCommentState: async (card: Parameters<typeof fixture.api.incomingCommentState>[0]) => {
      reads.push(card.replyPath);
      return fixture.api.incomingCommentState(card);
    },
  };
  expect(await run(journal, { browser }, NOW)).toMatchObject({ code: 0, value: { checked: 0, skipReasons: { deferred_path: 71 } } });
  expect(reads).toEqual([]);
  expect(await run(journal, { browser }, NOW + 1)).toMatchObject({ code: 0, value: { checked: 1, skipReasons: { deferred_path: 70 } } });
  expect(reads).toEqual([path]);
});

test.each([2, 3])("a liked level %i reply under the owner's own comment or reply gets one more answer", async level => {
  const journal = store();
  const path = new URL(fixture.candidate(fixture.incoming).permalink).pathname;
  await likeIncomingComment(fixture.comment(), options, { browser: fixture.api, store: journal, now: () => NOW });
  let writes = 0;
  const browser = { ...noActivity(), incomingCommentState: async (card: Parameters<typeof fixture.api.incomingCommentState>[0]) => {
    const found = await fixture.api.incomingCommentState(card);
    return card.replyPath === path && found.status === "ok" ? { status: "ok" as const, value: { ...found.value, replyLevel: level } } : found;
  } };
  expect(await run(journal, { browser, writeReply: async () => { writes++; return { text: "또 와줘서 고마워", source: "model" }; } }))
    .toMatchObject({ code: 0, value: { replied: 1 } });
  expect(writes).toBe(1);
  expect((await journal.read()).acknowledgements).toMatchObject([{ status: "succeeded" }]);
});

test("an already-liked comment without a reply is answered without repeating the like or changing its receipt", async () => {
  fixture.incoming.caption.text = "Nice outfit";
  const journal = store();
  await likeIncomingComment(fixture.comment(), options, { browser: fixture.api, store: journal, now: () => NOW });
  const likes = (await journal.read()).commentLikes;
  expect(await run(journal, { browser: noActivity() })).toMatchObject({ code: 0, value: { checked: 1, liked: 0, replied: 1 } });
  expect((await journal.read()).commentLikes).toEqual(likes);
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk }]);
});

test("a legacy nonparticipation observation no longer suppresses the reply and stays byte-identical", async () => {
  const journal = store(), before = await legacyObservation(journal);
  expect(await run(journal, { browser: noActivity() })).toMatchObject({ code: 0, value: { replied: 1 } });
  const after = await journal.read();
  expect(after.commentObservations).toEqual(before.commentObservations);
  expect(after.acknowledgements).toMatchObject([{ status: "succeeded", incomingText: "Nice outfit" }]);
});

test("dry planning writes no journal, discovery checkpoint or effect", async () => {
  fixture.incoming.caption.text = "Nice outfit";
  const journal = store(), before = await journal.read();
  expect(await runIncomingComments({ ...options, execute: false }, { browser: fixture.api, store: journal,
    discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => NOW, writeReply,
  })).toMatchObject({ code: 0, value: { status: "planned", planned: 2, liked: 0, replied: 0 } });
  expect(await journal.read()).toEqual(before);
  expect(await Bun.file(join(fixture.dir, "incoming-discovery-70007.json")).exists()).toBe(false);
  expect(fixture.effects).toEqual([]);
});

test("a nonparticipation observation cannot be rewritten or discarded", async () => {
  const journal = store(), state = await legacyObservation(journal), first = state.commentObservations?.[0];
  if (!first) throw new Error("Missing real observation");
  expect(await journal.lock()).toBe(true);
  try {
    await expect(journal.save({ ...state, commentObservations: [{ ...first, body: "Changed text" }] }))
      .rejects.toMatchObject({ reason: "history_conflict" });
    await expect(journal.save({ ...state, commentObservations: [] })).rejects.toMatchObject({ reason: "history_conflict" });
  } finally { await journal.unlock(); }
  expect(await journal.read()).toEqual(state);
});

test("nonparticipation cannot be claimed without its associated successful exact-comment like", async () => {
  const journal = store(), state = await legacyObservation(journal), first = state.commentObservations?.[0];
  if (!first) throw new Error("Missing real observation");
  await writeFile(join(fixture.dir, "reciprocity-70007.json"), JSON.stringify({ ...state,
    commentObservations: [{ ...first, proof: { ...first.proof, replyId: "555" } }] }));
  await expect(journal.read()).rejects.toMatchObject({ reason: "invalid_journal" });
  expect(fixture.effects).toHaveLength(1);
});

test("an unresolved bundle preserves its history while the actor's independent comment receives its own effects", async () => {
  await seed(false);
  const journal = store(), before = await journal.read();
  expect(await run(journal)).toMatchObject({ code: 0, value: { status: "recorded", liked: 1, replied: 1, pending: [unknown] } });
  expect((await journal.read()).entries).toEqual(before.entries);
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk }]);
  await run(journal);
  expect(fixture.effects).toHaveLength(2);
  expect((await journal.read()).entries).toEqual(before.entries);
});

test("an explicitly quarantined actor is skipped without altering the unknown entry", async () => {
  await seed(true);
  const journal = store(), before = await journal.read();
  expect(await run(journal)).toMatchObject({ code: 0, value: { status: "no_action", checked: 0, skipped: 1,
    skipReasons: { quarantined: 1 }, receipts: [{ path: new URL(fixture.candidate(fixture.incoming).permalink).pathname,
      result: { status: "skipped", reason: "quarantined" } }] } });
  expect(await journal.read()).toEqual(before);
  expect(fixture.effects).toEqual([]);
});

test("an uncertain like never retries while the same comment's independent reply may complete", async () => {
  fixture.scenario.likeLost = true;
  const journal = store();
  expect(await run(journal)).toMatchObject({ code: 1, value: { failed: 1, liked: 0, replied: 1,
    status: "partial", pending: [{ status: "uncertain" }] } });
  expect(await run(journal)).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending" } });
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk }]);
  expect((await journal.read()).commentLikes).toMatchObject([{ status: "uncertain" }]);
});

test("a missing canonical comment is skipped without dispatch and rechecked only after its deferral", async () => {
  const missing = async () => ({ status: "blocked" as const, reason: "missing_data" as const, detail: "missing_comment" });
  const browser = { ...fixture.api, incomingComment: missing, incomingCommentState: missing };
  expect(await run(store(), { browser })).toMatchObject({ code: 0, value: { status: "no_action", skipped: 1, deferred: 1, failed: 0,
    skipReasons: { canonical_unavailable: 1 }, receipts: [{ path: new URL(fixture.candidate(fixture.incoming).permalink).pathname,
      result: { status: "canonical_unavailable", reason: "missing_comment" } }] } });
  expect(await run(store())).toMatchObject({ code: 0, value: { status: "no_action", checked: 0, skipped: 1,
    skipReasons: { deferred_path: 1 } } });
  expect(await run(store(), {}, NOW + 86_400_001)).toMatchObject({ code: 0, value: { status: "recorded", liked: 1, replied: 1 } });
  expect(fixture.effects).toHaveLength(2);
});

test("a comment the owner already answered is never answered again and costs no reservation", async () => {
  fixture.incoming.text_post_app_info.has_viewer_replied = true;
  const journal = store();
  expect(await run(journal)).toMatchObject({ code: 0, value: { liked: 1, replied: 0, deferred: 1 } });
  expect((await journal.read()).acknowledgements).toBeUndefined();
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }]);
});

test("known no-effect like and reply refusals get fresh attempts while both refused records stay immutable", async () => {
  const journal = store(), incoming = { ...fixture.comment(), replyLevel: 1 };
  const rejected = { status: "blocked", reason: "browser_error", detail: "fixture_rejected" } as const;
  await likeIncomingComment(incoming, options, { browser: { likeComment: async () => rejected }, store: journal, now: () => NOW });
  await acknowledgeParticipation({ ...incoming, parentText: fixture.own.caption.text }, options, {
    browser: { replyToComment: async () => rejected }, store: journal, now: () => NOW,
    writeReply: async () => ({ text: "이야기 나누니 반가워", source: "model" }),
  });
  const before = await journal.read();
  expect(await run(journal, {}, NOW + 3_600_001)).toMatchObject({ code: 0, value: { status: "recorded", liked: 1, replied: 1, failed: 0 } });
  const after = await journal.read();
  expect(after.commentLikes?.[0]).toEqual(before.commentLikes?.[0]);
  expect(after.acknowledgements?.[0]).toEqual(before.acknowledgements?.[0]);
  expect(after.commentLikes).toMatchObject([{ status: "rejected" }, { status: "succeeded" }]);
  expect(after.acknowledgements).toMatchObject([{ status: "rejected" }, { status: "succeeded", comment: { text: "반가워 또 얘기하자" } }]);
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }, { kind: "reply", target: fixture.incoming.pk }]);
  expect(await run(journal, {}, NOW + 3_600_001)).toMatchObject({ code: 0, value: { liked: 0, replied: 0, already: 1 } });
  expect(fixture.effects).toHaveLength(2);
});

test("a model outage counts as failed with a receipt and dispatches nothing", async () => {
  const journal = store();
  const result = await run(journal, { writeReply: async () => ({ source: "no_reply", reason: "model_unavailable" }) });
  expect(result).toMatchObject({ code: 1, value: { replied: 0, failed: 1, skipped: 0,
    receipts: expect.arrayContaining([expect.objectContaining({ effect: "reply", result: { status: "no_reply", reason: "model_unavailable" } })]) } });
  expect(fixture.effects.some(effect => effect.kind === "reply")).toBe(false);
  expect((await journal.read()).acknowledgements).toBeUndefined();
});

test("a reply cut off by the run deadline is not a failure and is generated again by the next run", async () => {
  const journal = store();
  let calls = 0;
  const writeReply = async () => calls++ === 0
    ? { source: "no_reply" as const, reason: "deadline" as const } : { source: "model" as const, text: "반가워 또 얘기하자" };
  expect(await run(journal, { writeReply })).toMatchObject({ code: 0, value: { replied: 0, failed: 0 } });
  expect(fixture.effects.some(effect => effect.kind === "reply")).toBe(false);
  expect(await run(journal, { writeReply })).toMatchObject({ code: 0, value: { replied: 1, failed: 0 } });
  expect(calls).toBe(2);
});

test("a comment the model declines is not generated again on the next poll", async () => {
  const journal = store();
  let calls = 0;
  const writeReply = async () => { calls++; return { source: "no_reply" as const, reason: "unsupported_reply" as const }; };
  expect(await run(journal, { writeReply })).toMatchObject({ code: 0, value: { replied: 0, failed: 0 } });
  await run(journal, { writeReply }, NOW + 600_000);
  expect(calls).toBe(1);
});

test("a refused like waits before retrying without delaying its independent reply", async () => {
  const journal = store();
  const originalLike = fixture.api.likeComment;
  if (originalLike === undefined) throw new TypeError("Missing fixture comment like");
  let attempts = 0, refuse = true;
  const browser = { ...fixture.api, likeComment: async (comment: IncomingComment) => {
    attempts++;
    return refuse ? { status: "blocked" as const, reason: "browser_error" as const, detail: "fixture_refusal" }
      : originalLike(comment);
  } };
  expect(await run(journal, { browser })).toMatchObject({ value: { failed: 1, replied: 0 } });
  const rejected = (await journal.read()).commentLikes?.[0];
  expect(await run(journal, { browser }, NOW + 60_000)).toMatchObject({ value: { liked: 0, replied: 1 } });
  expect(attempts).toBe(1);
  refuse = false;
  expect(await run(journal, { browser }, NOW + 3_600_001)).toMatchObject({ value: { liked: 1, replied: 0 } });
  expect(attempts).toBe(2);
  expect((await journal.read()).commentLikes?.[0]).toEqual(rejected);
});

test("a recorded no-effect like rejection is revisited even after its notification leaves the activity window", async () => {
  const journal = store();
  await likeIncomingComment(fixture.comment(), options, { browser: { likeComment: async () => ({
    status: "blocked", reason: "browser_error", detail: "fixture_preflight_rejection",
  }) }, store: journal, now: () => NOW });
  const before = await journal.read();
  expect(await run(journal, { browser: noActivity() }, NOW + 3_600_001)).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
  expect((await journal.read()).commentLikes?.[0]).toEqual(before.commentLikes?.[0]);
  expect(fixture.effects.filter(item => item.kind === "like")).toEqual([{ kind: "like", target: fixture.incoming.pk }]);
});

test.each(["bundle", "acknowledgement"] as const)(
  "a saved incoming-comment proof is handled outside the activity window without changing its %s history", async source => {
  const journal = store();
  if (source === "bundle") {
    fixture.incoming.caption.text = "Nice outfit";
    await writeFile(join(fixture.dir, "reciprocity-70007.json"), JSON.stringify({
      version: 1, accountId: "70007", updatedAt: NOW, entries: [{
        source: "inbound", targetUsername: ACTOR.username, postId: fixture.original.fbid,
        attemptedAt: NOW - 500, completedAt: NOW, status: "succeeded",
        actions: { follow: "done", like: "done", repost: "done" },
        proof: { ...fixture.comment().evidence, observedAt: NOW - 1000 },
      }],
    }));
  } else {
    await acknowledgeParticipation({ ...fixture.comment(), parentText: fixture.own.caption.text, replyLevel: 1 }, options, {
      browser: fixture.api, store: journal, now: () => NOW, writeReply,
    });
  }
  const before = await journal.read(), effectsBefore = fixture.effects.length;
  expect(await run(journal, { browser: noActivity() })).toMatchObject({ code: 0, value: { liked: 1, replied: source === "bundle" ? 1 : 0 } });
  const after = await journal.read();
  expect(after.entries).toEqual(before.entries);
  expect(after.acknowledgements?.slice(0, before.acknowledgements?.length ?? 0)).toEqual([...(before.acknowledgements ?? [])]);
  expect(fixture.effects.slice(effectsBefore)).toEqual([{ kind: "like", target: fixture.incoming.pk },
    ...(source === "bundle" ? [{ kind: "reply", target: fixture.incoming.pk }] : [])]);
});
