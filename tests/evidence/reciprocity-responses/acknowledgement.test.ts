import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { IncomingComment, ThreadsBrowser } from "../../../src/engagement/browser";
import { createReciprocityStore, evaluateReciprocity } from "../../../src/engagement/reciprocity-journal";
import { acknowledgeParticipation, likeIncomingComment, replyToIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { isPositiveParticipation, validateBrowserReciprocityTarget } from "../../../src/engagement/reciprocity-source";
import { writeIncomingReply } from "../../../src/content/incoming-reply";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1793090000000, ORIGIN = "https://www.threads.com";
let dir: string, sent: number;
beforeEach(async () => { dir = await createTempDir("sns-acknowledgement-"); sent = 0; });
afterEach(async () => { await removeTempDir(dir); });
const store = () => createReciprocityStore(dir, ACCOUNT);
const incoming = (body = "스하리 하고 갈게 반하리 부탁해"): IncomingComment => ({
  evidence: { commenter: "alice", parentId: "5001", parentPermalink: `${ORIGIN}/@${OWNER}/post/Own1`,
    replyId: "6001", replyPermalink: `${ORIGIN}/@alice/post/Incoming1`, repliedAt: NOW - 1000 },
  body, parentText: "책 이야기 같이 나누자", replyLevel: 1,
});
const options = { owner: OWNER, execute: true };
const writeReply = (body: string, context: Parameters<typeof writeIncomingReply>[0]) => writeIncomingReply({
  ...context, body, persona: "eunji", personaContext: async () => undefined,
}, async () => ({ text: ["책 이야기 반가워", "함께 읽고 싶어", "편하게 들러줘"][context.previousReplies?.length ?? 0] ?? "자주 소식 전하자" }), async () => true);
const ports = (replyToComment: ThreadsBrowser["replyToComment"]) => ({ store: store(), now: () => NOW, browser: { replyToComment },
  writeReply: (body: string, context: import("../../../src/content/incoming-reply").IncomingReplyContext) =>
    writeReply(body, { ...context, body, persona: "eunji" }) });
const ownReceipt: ThreadsBrowser["replyToComment"] = async () => {
  sent++;
  return { status: "done", permalink: `${ORIGIN}/@${OWNER}/post/Response1` };
};

test("only actual positive participation earns a return after a contextual response", () => {
  expect(isPositiveParticipation("고마워")).toBe(false);
  expect(isPositiveParticipation("스하리 무슨 뜻이야?")).toBe(false);
  expect(isPositiveParticipation("스하리 안 할게")).toBe(false);
  for (const body of ["스하리~", "스하리 왔어", "스하리 하고 갈게 " + "같이 잘 지내자 ".repeat(8)]) {
    expect(isPositiveParticipation(body)).toBe(true);
  }
});
test("positive 스하리 is classified from the incoming body independently from output wording", () => {
  for (const body of ["스하리~", "스하리 하고 갈게", "스하리 = 반하리 하실 분 환영합니다"]) expect(isPositiveParticipation(body)).toBe(true);
  for (const body of ["반하리 했어", "또하리 왔어요", "스하리 무슨 뜻이야?", "스하리 안 할게"]) expect(isPositiveParticipation(body)).toBe(false);
});
test("a known no-effect reply refusal permits a fresh attempt that leaves the refused record byte-identical", async () => {
  const s = store();
  expect(await replyToIncomingComment(incoming(), "반하리", options, { store: s, now: () => NOW,
    reply: async () => ({ status: "blocked", reason: "browser_error", detail: "fixture_refusal" }) }))
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "rejected" } });
  const refused = (await s.read()).acknowledgements?.[0];
  expect(await replyToIncomingComment(incoming(), "반하리", options, { store: s, now: () => NOW + 1, reply: ownReceipt }))
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded" } });
  const replies = (await s.read()).acknowledgements;
  expect(replies?.[0]).toEqual(refused);
  expect(replies?.map(reply => reply.status)).toEqual(["rejected", "succeeded"]);
  expect((await replyToIncomingComment(incoming(), "반하리", options, { store: s, now: () => NOW + 2, reply: ownReceipt })).status)
    .toBe("reply_duplicate");
  expect(sent).toBe(1);
});
test("the scheduled participation path keeps a known refusal terminal", async () => {
  await acknowledgeParticipation(incoming(), options, ports(async () => ({ status: "blocked", reason: "browser_error", detail: "refused" })));
  expect((await acknowledgeParticipation(incoming(), options, ports(ownReceipt))).status).toBe("reply_already_handled");
  expect(sent).toBe(0);
});
test("one exact comment cannot hold two open replies under different transport IDs", async () => {
  await acknowledgeParticipation(incoming(), options, ports(ownReceipt));
  const original = incoming(), renamed = { ...original, evidence: { ...original.evidence, replyId: "6999" } };
  expect((await replyToIncomingComment(renamed, "반하리", options, { store: store(), now: () => NOW, reply: ownReceipt })).status)
    .toBe("reply_duplicate");
  const journal = await store().read(), first = journal.acknowledgements?.[0];
  if (first === undefined) throw new Error("missing receipt");
  await Bun.write(join(dir, `reciprocity-${ACCOUNT}.json`), JSON.stringify({ ...journal,
    acknowledgements: [first, { ...first, proof: { ...first.proof, replyId: "6999" } }] }));
  await expect(store().read()).rejects.toMatchObject({ reason: "invalid_journal" });
  expect(sent).toBe(1);
});
test("a stale generated duplicate cannot reserve the same short response on another incoming resource", async () => {
  const state = store(), first = incoming();
  await replyToIncomingComment(first, "좋아", options, { store: state, now: () => NOW, reply: ownReceipt });
  const before = await state.read();
  const second = { ...incoming("스하리 친구하자"), evidence: { ...first.evidence,
    replyId: "6002", replyPermalink: `${ORIGIN}/@alice/post/Incoming2` } };
  expect(await replyToIncomingComment(second, "좋아!", options, {
    store: state, now: () => NOW + 1, reply: ownReceipt,
  })).toEqual({ status: "reply_duplicate_text" });
  expect(await state.read()).toEqual(before);
  expect(sent).toBe(1);
});
test("a captionless comment can be answered and its empty canonical body is recorded as is", async () => {
  expect(await replyToIncomingComment(incoming(""), "댓글 고마워요", options, { store: store(), now: () => NOW, reply: ownReceipt }))
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", incomingText: "" } });
  expect((await store().read()).acknowledgements).toHaveLength(1);
});
test.each(["고마워", "반하리~", "또하리 왔어", "스하리 무슨 뜻이야?", "스하리 안 할게"])(
  "only an explicit 스하리 participation comment requests a nested reply: %s", async body => {
  const result = await acknowledgeParticipation(incoming(body), options, ports(ownReceipt));
  expect(result.status).toBe("reply_not_requested");
  expect(sent).toBe(0);
  expect((await store().read()).acknowledgements).toBeUndefined();
});
test("an empty nontext comment does not fabricate reply text or reserve a reply", async () => {
  const result = await acknowledgeParticipation(incoming(""), options, ports(ownReceipt));
  expect(result.status).toBe("reply_not_requested");
  expect(sent).toBe(0);
  expect((await store().read()).acknowledgements).toBeUndefined();
});
test("a comment like is reserved before dispatch and its terminal receipt cannot be rewritten", async () => {
  const s = store();
  const browser = { likeComment: async (comment: IncomingComment) => {
    expect(comment.evidence.replyId).toBe("6001");
    expect((await s.read()).commentLikes).toMatchObject([{ status: "intent", proof: { replyId: "6001" } }]);
    return { status: "done" as const };
  } };
  expect(await likeIncomingComment(incoming(), options, { store: s, browser, now: () => NOW }))
    .toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded", result: "done" } });
  expect(await s.lock()).toBe(true);
  const state = await s.read();
  const receipt = state.commentLikes?.[0];
  if (!receipt || receipt.status !== "succeeded") throw new Error("missing receipt");
  await expect(s.save({ ...state, commentLikes: [{ ...receipt, result: "already" }] }))
    .rejects.toMatchObject({ reason: "history_conflict" });
  await s.unlock();
});
test("a comment like rejects foreign-parent proof before dispatch", async () => {
  let calls = 0;
  const comment = incoming();
  const foreign = { ...comment, evidence: { ...comment.evidence, parentPermalink: `${ORIGIN}/@someone_else/post/Own1` } };
  await expect(likeIncomingComment(foreign, options, { store: store(), now: () => NOW,
    browser: { likeComment: async () => { calls++; return { status: "done" }; } } }))
    .rejects.toMatchObject({ reason: "invalid_input" });
  expect(calls).toBe(0);
  expect((await store().read()).commentLikes).toBeUndefined();
});
test("dry planning writes nothing and sends nothing", async () => {
  const result = await acknowledgeParticipation(incoming(), { ...options, execute: false }, ports(ownReceipt));
  expect(result.status).toBe("reply_planned");
  expect(sent).toBe(0);
  expect((await store().read()).acknowledgements).toBeUndefined();
});
test.each([undefined, 0, 2, 3, 7, 8])("participation at depth %s never reserves or dispatches a reply but remains independently likeable", async replyLevel => {
  const comment = { ...incoming(), replyLevel };
  const before = await store().read();
  expect(await acknowledgeParticipation(comment, options, ports(ownReceipt))).toEqual({ status: "reply_not_requested" });
  expect(sent).toBe(0);
  expect(await store().read()).toEqual(before);
  let liked = 0;
  expect(await likeIncomingComment(comment, options, { store: store(), now: () => NOW,
    browser: { likeComment: async () => { liked++; return { status: "done" }; } } }))
    .toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded" } });
  expect(liked).toBe(1);
  expect((await store().read()).acknowledgements).toBeUndefined();
});
test("intent is durable before reply and an exact receipt completes only the acknowledgement", async () => {
  const result = await acknowledgeParticipation(incoming(), options, ports(async (comment, text) => {
    const during = await store().read(), reserved = during.acknowledgements?.[0];
    expect(reserved).toMatchObject({ status: "intent", targetUsername: "alice", incomingText: comment.body,
      proof: { replyId: "6001" }, comment: { status: "pending", text } });
    expect(during.entries).toEqual([]);
    return ownReceipt(comment, text);
  }));
  expect(result).toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", comment: { status: "done" } } });
  const saved = await store().read();
  expect(saved.entries).toEqual([]);
  expect(saved.acknowledgements).toHaveLength(1);
  expect(sent).toBe(1);
});
test("only the same incoming comment is deduplicated, including on the same parent", async () => {
  await acknowledgeParticipation(incoming(), options, ports(ownReceipt));
  expect((await acknowledgeParticipation(incoming(), options, ports(ownReceipt))).status).toBe("reply_duplicate");
  const other = incoming("스하리~");
  const later = { ...other, evidence: { ...other.evidence, replyId: "6002", replyPermalink: `${ORIGIN}/@alice/post/Incoming2` } };
  expect((await acknowledgeParticipation(later, options, ports(ownReceipt))).status).toBe("reply_recorded");
  expect(sent).toBe(2);
  expect((await store().read()).acknowledgements?.map(reply => reply.proof.replyId)).toEqual(["6001", "6002"]);
});
test("unknown reply never replays or permits same-actor bundles while independent admission continues", async () => {
  const p = ports(async () => { sent++; return { status: "uncertain" }; });
  await acknowledgeParticipation(incoming(), options, p);
  expect((await acknowledgeParticipation(incoming(), options, p)).status).toBe("unresolved");
  const journal = await store().read();
  expect(journal.acknowledgements?.[0]?.status).toBe("uncertain");
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "alice", postId: "9001", now: NOW, cap: null }).status)
    .toBe("unresolved");
  const plan = evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "bob",
    postId: "9002", now: NOW, cap: null });
  expect(plan.status).toBe("planned");
  if (plan.status !== "planned") throw new Error("independent reservation");
  const state = store();
  expect(await state.lock()).toBe(true);
  try { await state.save(plan.journal, { cap: plan.limit }); } finally { await state.unlock(); }
  expect((await state.read()).acknowledgements).toEqual(journal.acknowledgements);
  expect(sent).toBe(1);
});
test("an unknown reply preserves its attempt while a fresh comment by the same actor receives its own like and reply", async () => {
  const original = incoming();
  await acknowledgeParticipation(original, options, ports(async () => { sent++; return { status: "uncertain" }; }));
  const pending = (await store().read()).acknowledgements?.[0];
  expect(pending).toMatchObject({ status: "uncertain", proof: { replyId: "6001" } });
  const fresh = { ...incoming("스하리~"), evidence: { ...original.evidence,
    replyId: "6002", replyPermalink: `${ORIGIN}/@alice/post/Incoming2` } };
  let likes = 0;
  const likePorts = { store: store(), now: () => NOW + 1,
    browser: { likeComment: async () => { likes++; return { status: "done" as const }; } } };
  expect(await likeIncomingComment(fresh, options, likePorts))
    .toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded", proof: { replyId: "6002" } } });
  const replyPorts = { ...ports(ownReceipt), store: store(), now: () => NOW + 2 };
  expect(await acknowledgeParticipation(fresh, options, replyPorts))
    .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded", proof: { replyId: "6002" } } });
  expect(await likeIncomingComment(fresh, options, { ...likePorts, now: () => NOW + 3 }))
    .toMatchObject({ status: "comment_like_duplicate" });
  expect(await acknowledgeParticipation(fresh, options, { ...replyPorts, now: () => NOW + 3 }))
    .toMatchObject({ status: "reply_duplicate" });
  expect(await acknowledgeParticipation(original, options, { ...replyPorts, now: () => NOW + 3 }))
    .toMatchObject({ status: "unresolved", entry: pending });
  const saved = await store().read();
  expect(saved.acknowledgements?.[0]).toEqual(pending);
  expect(saved.acknowledgements).toHaveLength(2);
  expect(saved.commentLikes).toHaveLength(1);
  expect({ likes, sent }).toEqual({ likes: 1, sent: 2 });
  expect(saved.quarantines).toBeUndefined();
  expect(saved.followQuarantines).toBeUndefined();
});
test("a foreign child receipt stays unknown rather than fabricating successful delivery", async () => {
  const result = await acknowledgeParticipation(incoming(), options, ports(async () => ({ status: "done", permalink: `${ORIGIN}/@other/post/Wrong1` })));
  expect(result).toMatchObject({ status: "reply_recorded", acknowledgement: { status: "uncertain" } });
});
test("the owner parent must match the configured account before any reservation", async () => {
  const original = incoming(), foreign = { ...original, evidence: { ...original.evidence, parentPermalink: `${ORIGIN}/@other/post/Own1` } };
  await expect(acknowledgeParticipation(foreign, options, ports(ownReceipt))).rejects.toMatchObject({ reason: "invalid_input" });
  expect(sent).toBe(0);
});
test("permanent person history covers new posts and routes without changing the old terminal receipt", async () => {
  const s = store();
  expect(await s.lock()).toBe(true);
  const p = evaluateReciprocity(await s.read(), { accountId: ACCOUNT, source: "discovery", targetUsername: "alice", postId: "8001", now: NOW - 1000, cap: null });
  if (p.status !== "planned") throw new Error("Fixture reservation refused");
  await s.save(p.journal, { cap: null });
  const done = { ...p.entry, status: "succeeded" as const, completedAt: NOW - 500,
    actions: { follow: "done" as const, like: "done" as const, repost: "done" as const } };
  await s.save({ ...p.journal, updatedAt: NOW - 500, entries: [done] });
  await s.unlock();
  expect(evaluateReciprocity(await s.read(), { accountId: ACCOUNT, source: "inbound", targetUsername: "alice", postId: "8002", now: NOW + 10 * 86400000, cap: null }).status)
    .toBe("duplicate");
  await acknowledgeParticipation(incoming(), options, ports(ownReceipt));
  expect((await s.read()).entries).toEqual([done]);
  expect(sent).toBe(1);
});
test("a discovery comment does not answer an unrelated incoming comment", async () => {
  const s = store();
  expect(await s.lock()).toBe(true);
  const plan = evaluateReciprocity(await s.read(), { accountId: ACCOUNT, source: "discovery", targetUsername: "alice",
    postId: "8001", commentText: "스하리~", now: NOW - 1000, cap: null });
  if (plan.status !== "planned") throw new Error("Fixture reservation refused");
  await s.save(plan.journal, { cap: null });
  const done = { ...plan.entry, status: "succeeded" as const, completedAt: NOW - 500,
    actions: { follow: "done" as const, like: "done" as const, repost: "done" as const },
    comment: { status: "done" as const, text: "스하리~", permalink: `${ORIGIN}/@${OWNER}/post/Discovery1` } };
  await s.save({ ...plan.journal, updatedAt: NOW - 500, entries: [done] });
  await s.unlock();
  const before = await s.read();
  expect((await acknowledgeParticipation(incoming(), options, ports(ownReceipt))).status).toBe("reply_recorded");
  expect(sent).toBe(1);
  expect((await s.read()).entries).toEqual(before.entries);
});
test("short genuine invitations no longer require a scoped minimum-caption exception", () => {
  const candidate = { id: "8001", username: "alice", text: "스하리 할사람?", permalink: `${ORIGIN}/@alice/post/P1`,
    evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } };
  expect(validateBrowserReciprocityTarget(candidate, { owner: OWNER, source: "discovery", now: NOW }).status).toBe("eligible");
  expect(validateBrowserReciprocityTarget(candidate, { owner: OWNER, source: "discovery", now: NOW, unfilteredInvitation: true }).status).toBe("eligible");
  expect(validateBrowserReciprocityTarget({ ...candidate, text: "스하리 뜻 뭐야?" }, { owner: OWNER, source: "discovery", now: NOW, unfilteredInvitation: true }).status)
    .toBe("skipped");
});

test.each(["author", "parent", "unrelated"] as const)("quarantined acknowledgement admission for %s", async selection => {
  // Given: no confirmed effects, just an explicitly isolated unknown like.
  const entry = { source: "inbound", targetUsername: "alice", postId: "8001", attemptedAt: NOW - 1000,
    status: "uncertain", actions: { follow: "pending", like: "uncertain", repost: "pending" } } as const;
  const quarantine = { accountId: ACCOUNT, postId: entry.postId, targetUsername: "alice", attemptedAt: entry.attemptedAt, recordedAt: NOW };
  await Bun.write(join(dir, `reciprocity-${ACCOUNT}.json`), JSON.stringify({
    version: 1, accountId: ACCOUNT, updatedAt: NOW, entries: [entry], quarantines: [quarantine],
  }) + "\n");
  const other = { ...incoming(), evidence: { ...incoming().evidence, commenter: "bob",
    replyPermalink: `${ORIGIN}/@bob/post/Other1` } };
  const selected = selection === "author" ? incoming() : selection === "parent"
    ? { ...other, evidence: { ...other.evidence, parentId: "8001" } } : other;
  // When: this comment requests a return acknowledgement.
  const result = await acknowledgeParticipation(selected, options, ports(ownReceipt));
  // Then: only an unrelated person's different parent may be dispatched.
  expect(result.status).toBe(selection === "unrelated" ? "reply_recorded" : "unresolved");
  expect(sent).toBe(selection === "unrelated" ? 1 : 0);
  expect((await store().read()).entries).toEqual([entry]);
  expect((await store().read()).quarantines).toEqual([quarantine]);
});
