import { expect, spyOn, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { inspect } from "../../../src/engagement/browser-dom";
import { runAllInteractions, runFollowerOnly, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { evaluateAcknowledgement, evaluateCommentLike, evaluateFollowReturn, evaluateReciprocity,
  observeActorIdentity } from "../../../src/engagement/reciprocity-journal";
import { resumeInbound } from "../../../src/engagement/inbound-recovery";
import { resumeCommentFirst } from "../../../src/engagement/reciprocity-browser";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { likeIncomingComment, replyToIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { ACCOUNT, fixture, NOW, options, OWNER, pending, post } from "./fixture";

test("real journal admits an independent bundle without changing its pending predecessor", async () => {
  const f = await fixture();
  try {
    const store = f.store();
    expect(await store.lock()).toBe(true);
    try {
      const plan = evaluateReciprocity(await store.read(), { accountId: ACCOUNT, source: "inbound",
        targetUsername: "bob", postId: "8002", now: NOW, cap: null });
      expect(plan.status).toBe("planned");
      if (plan.status !== "planned") throw new Error(`Expected planned, got ${plan.status}`);
      await store.save(plan.journal, { cap: plan.limit });
      expect((await f.store().read()).entries[0]).toEqual(pending);
      expect((await f.store().read()).entries).toHaveLength(2);
    } finally { await store.unlock(); }
  } finally { await f.close(); }
});

test("successive fresh coordinators append independent work and later resume the old suffix exactly once", async () => {
  const f = await fixture();
  try {
    for (const [name, id] of [["bob", "8002"], ["carol", "8003"]] as const) {
      f.browser.discover = async () => ({ status: "ok", value: [post("alice", "8004"), post(name, id)] });
      const result = await runInvitationFirst(options, f.ports());
      expect(result.code).toBe(0);
      expect((await f.store().read()).entries[0]).toEqual(pending);
      f.tick();
    }
    const before = await f.store().read(), later = before.entries.slice(1);
    f.browser.latestPost = async () => ({ status: "ok", value: {
      ...post("alice", "8001"), evidence: { ...post("alice", "8001").evidence!, following: true },
    } });
    const priorCalls = f.calls.length;
    expect(await resumeInbound(f.ports())).toMatchObject({ status: "recorded", entry: {
      postId: "8001", attemptedAt: pending.attemptedAt, status: "succeeded",
      actions: { follow: "already", like: "done", repost: "done" },
    } });
    expect(f.calls.slice(priorCalls)).toEqual(["like:alice", "repost:alice"]);
    expect((await f.store().read()).entries.slice(1)).toEqual(later);
    expect(await resumeInbound(f.ports())).toBeNull();
    expect(f.calls.slice(priorCalls)).toEqual(["like:alice", "repost:alice"]);
  } finally { await f.close(); }
});

test("an unresolved older frontier does not hide a later positively observed pending attempt", async () => {
  const next = { ...pending, targetUsername: "bob", postId: "8002", attemptedAt: NOW - 30_000 };
  const f = await fixture([pending, next]);
  try {
    const result = await runAllInteractions(options, { ...f.ports(), originalPost: async input => ({
      status: "ok", value: { ...post(input.username, input.postId),
        evidence: { ...post(input.username, input.postId).evidence!, following: input.username === "bob" } },
    }) });
    expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { postId: "8002", status: "succeeded" } } });
    expect(f.calls).toEqual(["like:bob", "repost:bob"]);
    expect((await f.store().read()).entries[0]).toEqual(pending);
    expect((await f.store().read()).entries[1]?.attemptedAt).toBe(next.attemptedAt);
  } finally { await f.close(); }
});

test("comment-first recovery updates its old slot and never replays the confirmed comment or unknown follow", async () => {
  const entry = { ...pending, source: "discovery", order: "comment-first",
    comment: { status: "done", text: "hello", permalink: `https://www.threads.com/@${OWNER}/post/OwnReply` } } as const;
  const later = { ...pending, targetUsername: "bob", postId: "8002", attemptedAt: NOW - 30_000 };
  const f = await fixture([entry, later]);
  try {
    f.browser.persistedReply = async () => ({ status: "ok", value: { permalink: entry.comment.permalink,
      parent: { ...post("alice", "8001"), evidence: { ...post("alice", "8001").evidence!, following: true } } } });
    expect(await resumeCommentFirst(f.ports())).toMatchObject({ status: "recorded",
      entry: { postId: "8001", attemptedAt: entry.attemptedAt, status: "succeeded" } });
    expect(f.calls).toEqual(["like:alice", "repost:alice"]);
    expect((await f.store().read()).entries[1]).toEqual(later);
    expect(await resumeCommentFirst(f.ports())).toBeNull();
    expect(f.calls).toEqual(["like:alice", "repost:alice"]);
  } finally { await f.close(); }
});

test("stable web identity excludes broad actor aliases while narrow comment effects remain independent", async () => {
  const f = await fixture([{ ...pending, targetWebId: "9001" }]);
  try {
    const journal = await f.store().read();
    const proof = { commenter: "renamed", commenterWebId: "9001", parentId: "6001",
      parentPermalink: `https://www.threads.com/@${OWNER}/post/Own`, replyId: "6002",
      replyPermalink: "https://www.threads.com/@renamed/post/Comment", repliedAt: NOW - 10, observedAt: NOW };
    expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "discovery", targetUsername: "renamed",
      targetWebId: "9001", postId: "9999", now: NOW, cap: null }).status).toBe("unresolved");
    expect(evaluateFollowReturn(journal, { accountId: ACCOUNT, targetUsername: "renamed", targetId: "9001",
      followedBy: true, observedAt: NOW, now: NOW }).status).toBe("unresolved");
    expect(evaluateCommentLike(journal, { accountId: ACCOUNT, proof, now: NOW }).status).toBe("planned");
    expect(evaluateAcknowledgement(journal, { accountId: ACCOUNT, proof, incomingText: "hello", text: "hello", now: NOW }).status).toBe("planned");
    expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "independent",
      targetWebId: "9002", postId: "9001", now: NOW, cap: null }).status).toBe("planned");
    f.browser.discover = async () => ({ status: "ok", value: [
      { ...post("renamed", "9999"), webActorId: "9001" }, { ...post("bob", "8002"), webActorId: "9002" },
    ] });
    expect((await runInvitationFirst(options, f.ports())).code).toBe(0);
    expect(f.calls.every(call => call.endsWith(":bob"))).toBe(true);
  } finally { await f.close(); }
});

test("old pending bytes survive append-only identity observation and unknown action never gains permission", async () => {
  const f = await fixture();
  try {
    f.browser.latestPost = async () => ({ status: "ok", value: { ...post("alice", "8001"), webActorId: "9001" } });
    expect(await resumeInbound(f.ports())).toMatchObject({ status: "unresolved" });
    const journal = await f.store().read();
    expect(JSON.stringify(journal.entries[0])).toBe(JSON.stringify(pending));
    expect(journal.actorIdentities).toEqual([{ username: "alice", webId: "9001", observedAt: NOW,
      postId: pending.postId, attemptedAt: pending.attemptedAt, kind: "bundle" }]);
    expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "renamed",
      targetWebId: "9001", postId: "9999", now: NOW, cap: null }).status).toBe("unresolved");
    expect(f.calls).toEqual([]);
  } finally { await f.close(); }
});

test("broad legacy selection without a proven candidate web ID cannot bypass alias uncertainty", async () => {
  const f = await fixture([{ ...pending, targetWebId: "9001" }]);
  try {
    const before = await f.bytes();
    f.browser.discover = async () => ({ status: "ok", value: [{ ...post("bob", "8002"), webActorId: undefined }] });
    expect(await runInvitationFirst(options, { browser: f.browser, store: f.store(), now: f.now }))
      .toMatchObject({ code: 0, value: { status: "deferred",
        skipped: [{ username: "bob", reason: "pending_actor_identity_unavailable" }] } });
    expect(f.calls).toEqual([]);
    expect(await f.bytes()).toBe(before);
  } finally { await f.close(); }
});

test("serialized DOM identity accepts one observed web PK and refuses conflicting PKs for the same original", () => {
  const original = { fbid: "8001", code: "Original", user: { username: "alice", pk: "9001" },
    caption: { text: "hello" }, taken_at: NOW / 1000 - 1, media_type: 19, carousel_media: null,
    text_post_app_info: { reply_to_author: null, can_reply: true, has_viewer_replied: false,
      share_info: { reposted_post: null, quoted_post: null, quoted_attachment_post: null, is_reposted_by_viewer: false } } };
  const read = (rows: readonly object[]) => runInNewContext(`(${inspect.toString()})`, {
    location: { pathname: "/@alice/post/Original" },
    document: { querySelectorAll(selector: string) {
      if (selector.includes('aria-label="Profile"')) return [{ getAttribute: () => "/@owner" }];
      if (selector === 'script[type="application/json"]') return [{ textContent: JSON.stringify(rows) }];
      return [];
    } },
  })({ owner: "owner", permalink: "https://www.threads.com/@alice/post/Original", candidateId: "8001",
    action: null, dispatch: false });
  expect(read([original]).candidate).toMatchObject({ id: "8001", username: "alice", webActorId: "9001" });
  expect(read([original, { ...original, user: { username: "alice", pk: "9002" } }]).candidate).toBeNull();
});

test("legacy canonical identity is saved under lock before a renamed follower is excluded and unrelated followers progress", async () => {
  const f = await fixture();
  try {
    let identityReads = 0;
    const ports = { ...f.ports(), originalPost: async (input: { username: string; postId: string }) => {
      expect(input).toEqual({ username: "alice", postId: "8001" });
      expect(await f.store().lock()).toBe(false);
      identityReads++;
      return { status: "ok" as const, value: post("alice", "8001") };
    } };
    f.browser.followers = async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER,
      pages: 1, complete: true, malformed: 0, members: [
        { username: "renamed", id: "9001", relation: { followedBy: true, following: false, outgoingRequest: false } },
        { username: "bob", id: "9002", relation: { followedBy: true, following: false, outgoingRequest: false } },
      ] } });
    f.browser.planFollowBack = async target => {
      expect(target.username).toBe("bob");
      expect((await f.store().read()).actorIdentities).toEqual([{ kind: "bundle", username: "alice", webId: "9001",
        postId: "8001", attemptedAt: pending.attemptedAt, observedAt: NOW }]);
      return { status: "ok", value: "ready" };
    };
    expect(await runFollowerOnly(options, ports)).toMatchObject({ code: 0,
      value: { status: "follow_back_recorded", followReturn: { targetUsername: "bob", status: "succeeded" } } });
    expect(f.calls).toEqual(["followBack:bob"]);
    expect(identityReads).toBe(1);
    const bound = (await f.store().read()).actorIdentities;
    expect((await f.store().read()).entries[0]).toEqual(pending);
    f.tick(); f.calls.length = 0;
    expect(await runFollowerOnly(options, { ...ports, store: f.store() })).toMatchObject({ code: 0,
      value: { status: "deferred", reason: "target_pending" } });
    expect(f.calls).toEqual([]);
    expect(identityReads).toBe(1);
    expect((await f.store().read()).actorIdentities).toEqual(bound);
    expect((await f.store().read()).entries[0]).toEqual(pending);
  } finally { await f.close(); }
});

test.each(["target absent", "web identity missing"] as const)(
  "legacy %s defers unsafe broad work while independent exact comment effects still progress", async scenario => {
    const f = await fixture();
    try {
      const ports = { ...f.ports(), originalPost: async () => scenario === "target absent"
        ? { status: "blocked" as const, reason: "missing_data" as const, detail: "legacy_target_absent", nativeScope: "target" as const }
        : { status: "ok" as const, value: { ...post("alice", "8001"), webActorId: undefined } } };
      expect(await runFollowerOnly(options, ports)).toMatchObject({ code: 0,
        value: { status: "deferred", reason: "target_pending", pending: [pending] } });
      expect(f.calls).toEqual([]);
      const comment = { body: "hello", replyLevel: 1, evidence: { commenter: "alice", commenterWebId: "9001",
        replyId: "6002", replyPermalink: "https://www.threads.com/@alice/post/Comment",
        parentId: "6001", parentPermalink: `https://www.threads.com/@${OWNER}/post/Own`, repliedAt: NOW - 10 } };
      expect(await likeIncomingComment(comment, options, { store: f.store(), now: f.now,
        browser: { likeComment: async () => { f.calls.push("commentLike:alice"); return { status: "done" }; } } }))
        .toMatchObject({ status: "comment_like_recorded", like: { status: "succeeded" } });
      expect(await replyToIncomingComment(comment, "hello", options, { store: f.store(), now: f.now,
        reply: async () => { f.calls.push("replyToComment:alice");
          return { status: "done", permalink: `https://www.threads.com/@${OWNER}/post/OwnReply` }; } }))
        .toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded" } });
      expect((await f.store().read()).entries[0]).toEqual(pending);
      expect((await f.store().read()).actorIdentities).toBeUndefined();
      f.tick();
      expect(await runFollowerOnly(options, { ...ports, store: f.store() })).toMatchObject({ code: 0,
        value: { status: "deferred", reason: "target_pending" } });
      expect(f.calls).toEqual(["commentLike:alice", "replyToComment:alice"]);
      expect((await f.store().read()).actorIdentities).toBeUndefined();
    } finally { await f.close(); }
  });

test.each(["identity_mismatch", "rate_limit", "browser_error"] as const)(
  "legacy identity lookup %s remains a shared stop before follower dispatch", async reason => {
    const f = await fixture();
    try {
      const before = await f.bytes();
      expect(await runFollowerOnly(options, { ...f.ports(), originalPost: async () => ({
        status: "blocked", reason, detail: "legacy_shared_failure", nativeScope: "instance",
      }) })).toMatchObject({ code: 1, value: { status: "blocked", outcome: { reason } } });
      expect(f.calls).toEqual([]);
      expect(await f.bytes()).toBe(before);
    } finally { await f.close(); }
  });

test("failed durable legacy identity observation retains the account lock and dispatches no follower", async () => {
  const f = await fixture(), state = f.store(), before = await f.bytes();
  const id = "00000000-0000-4000-8000-000000000002";
  await mkdir(`${f.path}.${id}.tmp`);
  const uuid = spyOn(crypto, "randomUUID").mockReturnValue(id);
  try {
    await expect(runFollowerOnly(options, { ...f.ports(), store: state })).rejects.toThrow();
    expect(f.calls).toEqual([]);
    expect(await f.store().lock()).toBe(false);
    await expect(state.unlock()).rejects.toThrow();
    expect(await f.bytes()).toBe(before);
  } finally { uuid.mockRestore(); await f.close(); }
});

test("store rejects an overlapping alias even when a caller bypasses the planner", async () => {
  const f = await fixture([{ ...pending, targetWebId: "9001" }]);
  try {
    const store = f.store(), before = await f.bytes();
    expect(await store.lock()).toBe(true);
    try {
      const current = await store.read();
      await expect(store.save({ ...current, updatedAt: NOW, entries: [...current.entries, {
        source: "inbound", targetUsername: "renamed", targetWebId: "9001", postId: "9999",
        attemptedAt: NOW, status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" },
      }] }, { cap: null })).rejects.toThrow();
      expect(await f.bytes()).toBe(before);
    } finally { await store.unlock(); }
  } finally { await f.close(); }
});

test.each(["identity_mismatch", "rate_limit", "browser_error"] as const)("reconciliation %s remains a shared stop", async reason => {
  const f = await fixture();
  try {
    const before = await f.bytes();
    const result = await runAllInteractions(options, { ...f.ports(), originalPost: async () => ({
      status: "blocked", reason, detail: "shared_failure", nativeScope: "instance",
    }) });
    expect(result.code).toBe(1);
    expect(f.calls).toEqual([]);
    expect(await f.bytes()).toBe(before);
  } finally { await f.close(); }
});

test("trusted target read failure defers only that attempt", async () => {
  const identified = { ...pending, targetWebId: "9001" };
  const f = await fixture([identified]);
  try {
    const result = await runAllInteractions(options, { ...f.ports(), originalPost: async () => ({
      status: "blocked", reason: "missing_data", detail: "exact_target_unavailable", nativeScope: "target",
    }) });
    expect(result.code).toBe(0);
    expect(f.calls).toEqual(["followBack:carol"]);
    expect((await f.store().read()).entries[0]).toEqual(identified);
  } finally { await f.close(); }
});

test("a held target produces a truthful deferred outcome instead of empty discovery", async () => {
  const f = await fixture();
  try {
    f.browser.discover = async () => ({ status: "ok", value: [post("alice", "8002")] });
    expect(await runInvitationFirst(options, f.ports())).toMatchObject({ code: 0,
      value: { status: "deferred", reason: "target_pending", pending: [pending],
        skipped: [{ username: "alice", reason: "target_pending" }] } });
    expect(f.calls).toEqual([]);
  } finally { await f.close(); }
});

test("comments worker serves fresh comments by both the pending actor and an independent actor", async () => {
  const f = await fixture();
  try {
    const comment = (name: string) => ({ body: "hello", parentText: "A quiet day", replyLevel: 1, evidence: {
      commenter: name, commenterWebId: name === "alice" ? "9001" : "9002", parentId: "6001",
      parentPermalink: `https://www.threads.com/@${OWNER}/post/Own`, replyId: name === "alice" ? "6002" : "6003",
      replyPermalink: `https://www.threads.com/@${name}/post/Comment`, repliedAt: NOW - 10,
    } });
    const browser = { ...f.browser, incomingCommentState: async (card: { commenter: string }) => ({
      status: "ok" as const, value: { comment: comment(card.commenter), replyable: true, replyLevel: 1 },
    }), likeComment: async (target: ReturnType<typeof comment>) => {
      f.calls.push(`commentLike:${target.evidence.commenter}`); return { status: "done" as const };
    }, replyToComment: async (target: ReturnType<typeof comment>) => {
      f.calls.push(`replyToComment:${target.evidence.commenter}`);
      return { status: "done" as const, permalink: `https://www.threads.com/@${OWNER}/post/OwnReply${target.evidence.replyId}` };
    } };
    const ports = { browser, store: f.store(), now: f.now, discovery: createDiscoveryStore(f.dir, ACCOUNT),
      notifications: ["alice", "bob"].map(commenter => ({ commenter, path: `/@${commenter}/post/Comment`,
        id: commenter === "alice" ? "6002" : "6003" })),
      writeReply: async (_body: string, context: { readonly previousReplies?: readonly string[] }) => ({
        text: context.previousReplies?.length ? "great to hear" : "hello", source: "model" as const,
      }) };
    expect(await runIncomingComments(options, ports)).toMatchObject({ code: 0, value: { liked: 2, replied: 2 } });
    expect(f.calls).toEqual(["commentLike:alice", "replyToComment:alice", "commentLike:bob", "replyToComment:bob"]);
    expect((await f.store().read()).entries[0]).toEqual(pending);
    f.tick();
    await runIncomingComments(options, { ...ports, store: f.store() });
    expect(f.calls).toEqual(["commentLike:alice", "replyToComment:alice", "commentLike:bob", "replyToComment:bob"]);
  } finally { await f.close(); }
});

test.each(["followers", "invitations", "all"] as const)("%s continues independently of an unknown inbound follow", async route => {
  const f = await fixture();
  try {
    const result = route === "followers" ? await runFollowerOnly(options, f.ports()) :
      route === "invitations" ? await runInvitationFirst(options, f.ports()) :
        await runAllInteractions(options, f.ports());
    expect(result.code).toBe(0);
    expect(f.calls.some(call => /:(bob|carol)$/.test(call))).toBe(true);
    expect(f.calls.some(call => call.endsWith(":alice"))).toBe(false);
    expect((await f.store().read()).entries[0]).toEqual(pending);
    expect((await f.store().read()).quarantines).toBeUndefined();
    expect((await f.store().read()).followQuarantines).toBeUndefined();
  } finally { await f.close(); }
});
