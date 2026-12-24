import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { NOW, OWNER, wireFixture } from "../web-api/fixture";

const options = { owner: OWNER.username, limit: 5, execute: true };
const deadlineAt = NOW + 600_000, startBefore = NOW + 45_000;
/** The fixture's activity card for its incoming comment is stamped NOW - 1 s; the backlog age counts from that card. */
const commentAt = NOW - 1_000;
const saved = { requested: process.env.SNS_JOB_REQUESTED_AT, entered: process.env.SNS_PUBLISH_ENTERED_AT };
const restore = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
};
afterEach(() => {
  restore("SNS_JOB_REQUESTED_AT", saved.requested);
  restore("SNS_PUBLISH_ENTERED_AT", saved.entered);
});

test("a completed run reports aggregate stage timings on the injected clock", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  process.env.SNS_JOB_REQUESTED_AT = String(NOW - 20_000);
  process.env.SNS_PUBLISH_ENTERED_AT = String(NOW - 5_000);
  let at = NOW;
  try {
    const browser = { ...fixture.api,
      activityCards: async (limit: number) => { const read = await fixture.api.activityCards(limit); at += 1_000; return read; },
      incomingCommentState: async (...args: Parameters<NonNullable<typeof fixture.api.incomingCommentState>>) => {
        const read = await fixture.api.incomingCommentState!(...args); at += 2_000; return read;
      },
      replyToComment: async (...args: Parameters<typeof fixture.api.replyToComment>) => {
        const sent = await fixture.api.replyToComment(...args); at += 3_000; return sent;
      },
    };
    const result = await runIncomingComments(options, {
      browser, store, deadlineAt, startBefore, discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => at,
      writeReply: async () => { at += 7_000; return { source: "model", text: "함께 이야기 나누자" }; },
    });
    expect(result).toMatchObject({ code: 0, value: { liked: 1, replied: 1 } });
    expect(result.value).toMatchObject({
      timings: { queueWaitMs: 15_000, inventoryMs: 1_000, readMs: 2_000, generationMs: 7_000, generations: 1,
        generationFallbacks: 0, confirmMs: 3_000 },
      backlog: { seen: 1, answered: 1, deferredToNext: 0 },
    });
    expect(result.value).not.toHaveProperty("stopReason");
    expect(result.value).not.toHaveProperty("backlog.oldestUnansweredAgeMs");
  } finally { await fixture.dispose(); }
});

test("a run cut by the admission deadline reports the deferred count and the oldest unanswered age", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  delete process.env.SNS_JOB_REQUESTED_AT;
  delete process.env.SNS_PUBLISH_ENTERED_AT;
  let at = NOW;
  try {
    const browser = { ...fixture.api,
      activityCards: async (limit: number) => { const read = await fixture.api.activityCards(limit); at = startBefore; return read; },
    };
    const result = await runIncomingComments(options, {
      browser, store, deadlineAt, startBefore, discovery: createDiscoveryStore(fixture.dir, "70007"), now: () => at,
      writeReply: async () => { throw new Error("no generation after the admission cut-off"); },
    });
    expect(result).toMatchObject({ code: 0, value: { status: "no_action", stopReason: "deadline", liked: 0, replied: 0,
      timings: { inventoryMs: 45_000, readMs: 0, generationMs: 0, generations: 0, generationFallbacks: 0, confirmMs: 0 },
      backlog: { seen: 1, answered: 0, deferredToNext: 1, oldestUnansweredAgeMs: startBefore - commentAt } } });
    expect(result.value).not.toHaveProperty("timings.queueWaitMs");
    expect(fixture.effects).toEqual([]);
  } finally { await fixture.dispose(); }
});

test("backlog excludes already-completed proofs and ignores undated discovery rows when computing oldestUnansweredAgeMs", async () => {
  const fixture = await wireFixture(), store = createReciprocityStore(fixture.dir, "70007");
  const discovery = createDiscoveryStore(fixture.dir, "70007");
  const settledProof = {
    commenter: "done_user", parentId: "10001", parentPermalink: `https://www.threads.com/@${OWNER.username}/post/P1`,
    replyId: "20001", replyPermalink: "https://www.threads.com/@done_user/post/DONE1",
    repliedAt: NOW - 86_400_000, observedAt: NOW - 86_400_000,
  };
  await writeFile(join(fixture.dir, "reciprocity-70007.json"), JSON.stringify({
    version: 1, accountId: "70007", updatedAt: NOW - 10_000, entries: [],
    commentLikes: [{ proof: settledProof, attemptedAt: NOW - 20_000, status: "succeeded", completedAt: NOW - 19_000, result: "done" }],
    acknowledgements: [{ targetUsername: "done_user", proof: settledProof, incomingText: "반하리", attemptedAt: NOW - 18_000,
      status: "succeeded", completedAt: NOW - 17_000, comment: { status: "done", text: "고마워!", permalink: `https://www.threads.com/@${OWNER.username}/post/R1` } }],
  }));
  await discovery.save({
    version: 1, accountId: "70007", posts: null, roots: [], root: null,
    pending: [{ id: "30001", path: "/@fresh_disc/post/DISC1", commenter: "fresh_disc" }], deferred: [],
  });
  let at = NOW, storeReads = 0;
  const wrappedStore = { ...store, read: async () => { storeReads++; return store.read(); } };
  try {
    // Cut off right after activity discovery so both the dated activity card and the undated discovery row stay deferred.
    const browser = { ...fixture.api,
      activityCards: async (limit: number) => { const read = await fixture.api.activityCards(limit); at = startBefore; return read; },
    };
    const result = await runIncomingComments(options, {
      browser, store: wrappedStore, deadlineAt, startBefore, discovery, now: () => at,
      writeReply: async () => { throw new Error("no generation after deadline"); },
    });
    expect(result.value).toMatchObject({
      backlog: { seen: 2, answered: 0, deferredToNext: 2, oldestUnansweredAgeMs: startBefore - commentAt },
    });
    // With only an undated discovery row left past the deadline (plus the already-settled proof),
    // oldestUnansweredAgeMs is omitted instead of reporting now - 0 (~57 years).
    let at2 = NOW;
    const onlyDiscoveryCut = { ...fixture.api, activityCards: async () => { at2 = startBefore; return { status: "ok" as const, value: { items: [], cards: 0, ignored: [] } }; } };
    const undated = await runIncomingComments({ ...options, execute: false }, {
      browser: onlyDiscoveryCut, store: wrappedStore, deadlineAt, startBefore, discovery, now: () => at2,
      writeReply: async () => { throw new Error("no generation after deadline"); },
    });
    expect(undated.value).toMatchObject({ backlog: { seen: 1, answered: 0, deferredToNext: 1 } });
    expect(undated.value).not.toHaveProperty("backlog.oldestUnansweredAgeMs");
    // Visiting the open discovery row and walking past the already-settled proof never triggers an extra store.read() for done_user.
    storeReads = 0;
    const onlyDiscovery = { ...fixture.api, activityCards: async () => ({ status: "ok" as const, value: { items: [], cards: 0, ignored: [] } }) };
    const quiet = await runIncomingComments({ ...options, execute: false }, {
      browser: onlyDiscovery, store: wrappedStore, deadlineAt: NOW + 600_000, startBefore: NOW + 45_000, discovery, now: () => NOW,
      writeReply: async () => ({ source: "model", text: "안녕!" }),
    });
    expect(quiet.value).toMatchObject({ already: 1, backlog: { seen: 1, answered: 0, deferredToNext: 0 } });
    // Initial read + 1 read for the single open discovery row + final unresolvedRecords read; zero extra reads for done_user.
    expect(storeReads).toBe(3);
  } finally { await fixture.dispose(); }
});
