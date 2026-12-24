import { expect, test } from "bun:test";
import { candidates, createCandidateIndex, needs, savedCandidatePaths, tracked } from "../../../src/engagement/incoming-candidates";
import type { ReciprocityJournal } from "../../../src/engagement/reciprocity-journal";
import type { NativeHistory } from "../../../src/engagement/native-history";

const NOW = Date.parse("2026-12-07T00:00:00.000Z");
const proof = (id: string, user: string, code: string, repliedAt = NOW - 60_000) => ({
  commenter: user,
  parentId: "100",
  parentPermalink: "https://www.threads.com/@demo_acct/post/ROOT1",
  replyId: id,
  replyPermalink: `https://www.threads.com/@${user}/post/${code}`,
  repliedAt,
  observedAt: repliedAt + 1_000,
});

function baseNative(overrides: Partial<NativeHistory> = {}): NativeHistory {
  return {
    version: 1,
    binding: { accountId: "123", webId: "456", username: "demo_acct", persona: "eunji", accountNamespace: "app" },
    initializedAt: NOW - 10_000,
    runs: [],
    events: [],
    claims: [],
    actions: [],
    replies: [],
    grants: [],
    relations: [],
    holds: { web: 0, graph: 0, restriction: null, epoch: 1 },
    checkpoints: [],
    ...overrides,
  };
}

test("candidate index matches exact ID/path union, refusal retry windows, native conflicts and tracked semantics", () => {
  const renamedLikeProof = proof("501", "old_handle", "C501", NOW - 300_000);
  const rejectedProof = proof("502", "retry_user", "C502", NOW - 200_000);
  const settledProof = proof("503", "done_user", "C503", NOW - 150_000);
  const obsProof = proof("504", "obs_user", "C504", NOW - 120_000);
  const nativeReplyIncoming = {
    key: "https://www.threads.com/@nat_rep/post/NR1",
    author: "nat_rep",
    parentKey: "https://www.threads.com/@demo_acct/post/ROOT1",
    resourceId: "601",
  };
  const nativeUnknownIncoming = {
    key: "https://www.threads.com/@nat_unk/post/NU1",
    author: "nat_unk",
    parentKey: "https://www.threads.com/@demo_acct/post/ROOT1",
    resourceId: "602",
  };
  const nativeRejectedIncoming = {
    key: "https://www.threads.com/@nat_rej/post/NJ1",
    author: "nat_rej",
    parentKey: "https://www.threads.com/@demo_acct/post/ROOT1",
    resourceId: "603",
  };

  const journal: ReciprocityJournal = {
    version: 1,
    accountId: "123",
    updatedAt: NOW,
    entries: [],
    commentLikes: [
      { proof: renamedLikeProof, attemptedAt: NOW - 90_000, status: "succeeded", completedAt: NOW - 89_000, result: "done" },
      { proof: rejectedProof, attemptedAt: NOW - 50_000, status: "rejected", completedAt: NOW - 49_000 },
      { proof: settledProof, attemptedAt: NOW - 40_000, status: "succeeded", completedAt: NOW - 39_000, result: "done" },
    ],
    acknowledgements: [
      { targetUsername: "retry_user", proof: rejectedProof, incomingText: "반하리", attemptedAt: NOW - 30_000,
        status: "rejected", completedAt: NOW - 29_000, comment: { status: "pending", text: "안녕!" } },
      { targetUsername: "done_user", proof: settledProof, incomingText: "반하리", attemptedAt: NOW - 35_000,
        status: "succeeded", completedAt: NOW - 34_000,
        comment: { status: "done", text: "고마워!", permalink: "https://www.threads.com/@demo_acct/post/R503" } },
    ],
    commentObservations: [{ proof: obsProof, body: "그냥 구경", cardAt: NOW - 120_000 }],
    nativeExchange: baseNative({
      events: [
        { id: "ev-1", kind: "reply", actor: "nat_rep", actorId: "701", target: null, incoming: nativeReplyIncoming, createdAt: NOW - 9_000, evidence: "e" },
        { id: "ev-2", kind: "comment_like", actor: "nat_unk", actorId: "702", target: null, incoming: nativeUnknownIncoming, createdAt: NOW - 8_000, evidence: "e" },
        { id: "ev-3", kind: "reply", actor: "nat_rej", actorId: "703", target: null, incoming: nativeRejectedIncoming, createdAt: NOW - 7_000, evidence: "e" },
      ],
      replies: [{ incoming: nativeReplyIncoming, children: ["https://www.threads.com/@demo_acct/post/NR1_R"], observedAt: NOW - 5_000, complete: true, owner: "demo_acct" }],
      actions: [
        { id: "act-1", eventId: "ev-2", claimId: "c1", step: "comment_like", effectKey: `comment_like:${nativeUnknownIncoming.key}`, status: "unknown",
          createdAt: NOW - 8_000, armedAt: NOW - 7_900, proof: null, childKey: null, textHash: null, grantId: null, episode: null },
        { id: "act-2", eventId: "ev-3", claimId: "c2", step: "reply", effectKey: `reply:${nativeRejectedIncoming.key}`, status: "rejected",
          createdAt: NOW - 7_000, armedAt: NOW - 6_900, proof: { kind: "rejection", ref: "r", observedAt: NOW - 6_800 }, childKey: null, textHash: null, grantId: null, episode: null },
      ],
    }),
  };

  const index = createCandidateIndex(journal);
  // Renamed handle shares numeric replyId 501 with old_handle: like stays closed, reply stays open.
  expect(index.needs({ id: "501", path: "/@new_handle/post/C501" })).toEqual({
    like: false, reply: true, likeRetryAt: 0, replyRetryAt: 0, lastAttempt: NOW - 90_000,
  });
  // Rejected like & reply remain open with their 1-hour retry deadlines and latest attempt timestamp.
  expect(index.needs({ id: "502", path: "/@retry_user/post/C502" })).toEqual({
    like: true, reply: true, likeRetryAt: NOW - 49_000 + 3_600_000, replyRetryAt: NOW - 29_000 + 3_600_000, lastAttempt: NOW - 30_000,
  });
  // Native reply children block reply only; native unknown action blocks both like and reply; native rejected action blocks neither.
  expect(index.needs({ id: "601", path: "/@nat_rep/post/NR1" })).toMatchObject({ like: true, reply: false });
  expect(index.needs({ id: "602", path: "/@nat_unk/post/NU1" })).toMatchObject({ like: false, reply: false });
  expect(index.needs({ id: "603", path: "/@nat_rej/post/NJ1" })).toMatchObject({ like: true, reply: true });
  // Parity with standalone needs() and tracked().
  for (const target of [
    { id: "501", path: "/@new_handle/post/C501" },
    { id: "502", path: "/@retry_user/post/C502" },
    { id: "503", path: "/@done_user/post/C503" },
    { id: "504", path: "/@obs_user/post/C504" },
    { id: "601", path: "/@nat_rep/post/NR1" },
    { id: "602", path: "/@nat_unk/post/NU1" },
    { id: "603", path: "/@nat_rej/post/NJ1" },
  ]) {
    expect(index.needs(target)).toEqual(needs(journal, target));
    expect(index.tracked(target)).toBe(tracked(journal, target));
  }
  // Observations are excluded from tracked() but included in savedCandidatePaths().
  expect(index.tracked({ id: "504", path: "/@obs_user/post/C504" })).toBe(false);
  expect(index.tracked({ id: "601", path: "/@nat_rep/post/NR1" })).toBe(true);
  expect(new Set(savedCandidatePaths(journal))).toEqual(new Set([
    "/@old_handle/post/C501", "/@retry_user/post/C502", "/@done_user/post/C503", "/@obs_user/post/C504",
  ]));
});

test("candidates merges discovery rows with saved proof timestamps and preserves open-before-settled ordering", () => {
  const savedOpen = proof("801", "open_u", "O1", NOW - 500_000);
  const savedDone = proof("802", "done_u", "D1", NOW - 400_000);
  const journal: ReciprocityJournal = {
    version: 1, accountId: "123", updatedAt: NOW, entries: [],
    commentLikes: [
      { proof: savedDone, attemptedAt: NOW - 300_000, status: "succeeded", completedAt: NOW - 299_000, result: "done" },
    ],
    acknowledgements: [
      { targetUsername: "done_u", proof: savedDone, incomingText: "반하리", attemptedAt: NOW - 290_000,
        status: "succeeded", completedAt: NOW - 289_000,
        comment: { status: "done", text: "고마워!", permalink: "https://www.threads.com/@demo_acct/post/RD1" } },
    ],
    commentObservations: [{ proof: savedOpen, body: "오", cardAt: NOW - 500_000 }],
  };
  const ranked = candidates(journal, {
    activity: [{ commenter: "act_u", replyPath: "/@act_u/post/A1", cardAt: NOW - 10_000 }],
    pending: [{ id: "801", path: "/@open_u/post/O1", commenter: "open_u" }],
    discovered: [{ id: "803", path: "/@disc_u/post/N1", commenter: "disc_u" }],
  });
  expect(ranked.map(item => item.path)).toEqual([
    "/@act_u/post/A1",
    "/@open_u/post/O1",
    "/@disc_u/post/N1",
    "/@done_u/post/D1",
  ]);
  // Merged pending row inherits the saved proof's repliedAt timestamp instead of keeping 0.
  expect(ranked[1]!.cardAt).toBe(NOW - 500_000);
  // Pure discovery row with no saved proof keeps cardAt 0.
  expect(ranked[2]!.cardAt).toBe(0);
});
