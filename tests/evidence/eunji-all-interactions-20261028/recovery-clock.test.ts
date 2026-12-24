import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate } from "../../../src/engagement/browser";
import type { NativeApiPort, NativePersonaReadPort } from "../../../src/engagement/native-api-types";
import { executeCommentFirstReciprocity, resumeCommentFirst } from "../../../src/engagement/reciprocity-browser";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1793064000000, ROLLBACK = 5000;
const REPLY = `https://www.threads.com/@${OWNER}/post/FixtureReply`;
const OPTIONS = { owner: OWNER, persona: "eunji", queries: ["fixture"], limit: 1, execute: true, invitations: true } as const;
const TARGET = { id: "8001", username: "fixture_author", text: "스하리 = 반하리 같이 해요",
  permalink: "https://www.threads.com/@fixture_author/post/Fixture1", source: "discovery" } as const;
type Moment = "before" | "readback" | "locked-read" | "receipt-save" | "reservation-save" | "confirmed-like" | "none";

async function fixture(moment: Moment) {
  const dir = await createTempDir("recovery-clock-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, ACCOUNT), path = join(dir, `reciprocity-${ACCOUNT}.json`), calls: string[] = [];
  let clock = NOW, reads = 0, saves = 0;
  const unexpected = async (): Promise<never> => { throw new TypeError("Unexpected provider capability"); };
  const unavailable = async () => ({ status: "blocked", reason: "missing_data", detail: "fixture_unavailable" } as const);
  const parent: BrowserCandidate = { ...TARGET, evidence: {
    publishedAt: NOW - 3_600_000, textOnly: true, quoted: false, canReply: true,
    replied: true, following: true, liked: false, reposted: false,
  } };
  const browser: NativeApiPort & NativePersonaReadPort = {
    accountQualityEvidence: unavailable, relationship: unavailable, unfollow: unavailable,
    identity: async () => ({ status: "ok", value: OWNER }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    reply: async () => ({ status: "done", permalink: REPLY }),
    follow: async () => ({ status: "uncertain" }),
    like: async () => {
      calls.push("like");
      if (moment === "confirmed-like") clock = NOW - ROLLBACK;
      return { status: "done" };
    },
    repost: async () => { calls.push("repost"); return { status: "done" }; },
    persistedReply: async () => {
      calls.push("readback");
      if (moment === "readback") clock = NOW - ROLLBACK;
      return { status: "ok", value: { permalink: REPLY, parent } };
    },
    discover: unexpected, latestPost: unexpected, inboundAuthors: unexpected, replyCards: unexpected,
    commenterProof: unexpected, incomingComment: unexpected, replyToComment: unexpected,
    activityCards: unexpected, reactionEvidence: unexpected, followers: unexpected, planFollowBack: unexpected,
    followBack: unexpected, likeComment: unexpected, observeCommentLike: unexpected,
    incomingCommentState: unexpected, incomingRepliesPage: unexpected,
    recentOwnPosts: unexpected, ownerPostsPage: unexpected, authoredRepliesPage: unexpected, ownedPost: unexpected,
    close: async () => undefined,
  };
  await executeCommentFirstReciprocity(TARGET, "fixture comment", { browser, store, owner: OWNER, now: () => clock });
  const before = await readFile(path, "utf8");
  if (moment === "before") clock = NOW - ROLLBACK;
  const ports = { browser, owner: OWNER, now: () => clock, store: { ...store,
    read: async () => {
      const journal = await store.read();
      if (++reads === 2 && moment === "locked-read") clock = NOW - ROLLBACK;
      return journal;
    },
    save: async (...args: Parameters<typeof store.save>) => {
      await store.save(...args);
      saves++;
      if ((saves === 1 && moment === "receipt-save") || (saves === 2 && moment === "reservation-save")) clock = NOW - ROLLBACK;
    },
  } };
  return { dir, store, path, ports, before, calls };
}

test.each(["recovery", "coordinator", "scheduled-cli"] as const)(
  "%s stops a clock rollback before recovery without changing journal bytes", async route => {
    // Given: a real comment-first reservation with a confirmed comment and an unknown follow.
    const f = await fixture("before");
    // When: the injected clock precedes the selected entry by five seconds.
    let value: unknown;
    switch (route) {
      case "recovery": value = await resumeCommentFirst(f.ports); break;
      case "coordinator": value = (await runAllInteractions(OPTIONS, f.ports)).value; break;
      case "scheduled-cli": {
        const log = spyOn(console, "log").mockImplementation(() => undefined);
        try {
          expect(await runReciprocityCli(["run", "--native-api", "--all-interactions", "--execute"], {
            dataDir: f.dir, now: f.ports.now,
            environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT,
              SNS_BROWSER_ACCOUNT_ID: "100", SNS_OPERATION_MODE: "review",
              SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true" }),
            nativeApi: async () => f.ports.browser,
            browser: async () => { throw new TypeError("Unexpected browser transport"); },
          })).toBe(0);
          value = JSON.parse(String(log.mock.calls.at(-1)?.[0] ?? "null"));
        } finally { log.mockRestore(); }
        break;
      }
      default: route satisfies never;
    }
    // Then: neither provider readback nor a pending effect is admitted and history is unchanged.
    expect(value).toMatchObject({ status: "clock_rollback", retryAt: NOW });
    expect(f.calls).toEqual([]);
    expect(await readFile(f.path, "utf8")).toBe(f.before);
  },
);

test.each(["readback", "locked-read", "receipt-save", "reservation-save"] as const)(
  "recovery stops rollback during %s before dispatching a pending action", async moment => {
    const f = await fixture(moment);
    const result = await resumeCommentFirst(f.ports);
    expect(result).toMatchObject({ status: "clock_rollback", retryAt: NOW });
    expect(f.calls).toEqual(["readback"]);
    const journal = await f.store.read();
    expect(journal.updatedAt).toBe(NOW);
    expect(journal.entries[0]).toMatchObject({ status: "uncertain", comment: { status: "done", permalink: REPLY },
      actions: { follow: moment === "readback" || moment === "locked-read" ? "uncertain" : "done", repost: "pending" } });
    if (moment === "readback" || moment === "locked-read") expect(await readFile(f.path, "utf8")).toBe(f.before);
  },
);

test("recovery preserves a confirmed effect after rollback and never dispatches the next pending action", async () => {
  const f = await fixture("confirmed-like");
  const result = await resumeCommentFirst(f.ports);
  expect(result).toMatchObject({ status: "clock_rollback", retryAt: NOW });
  expect(f.calls).toEqual(["readback", "like"]);
  const journal = await f.store.read();
  expect(journal.updatedAt).toBe(NOW);
  expect(journal.entries[0]).toMatchObject({ status: "uncertain", attemptedAt: NOW,
    comment: { status: "done", text: "fixture comment", permalink: REPLY },
    actions: { follow: "done", like: "done", repost: "pending" } });
});

test("recovery completes the same never-dispatched suffix when the clock stays at its durable timestamp", async () => {
  const f = await fixture("none");
  expect(await resumeCommentFirst(f.ports)).toMatchObject({ status: "recorded", entry: { status: "succeeded",
    actions: { follow: "done", like: "done", repost: "done" } } });
  expect(f.calls).toEqual(["readback", "like", "repost"]);
});
