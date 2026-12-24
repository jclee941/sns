import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, IncomingComment, ThreadsBrowser } from "../../../src/engagement/browser";
import { confirmFinalComment } from "../../../src/engagement/comment-confirmation";
import { EXCHANGE, inExchange } from "../../../src/engagement/exchange-budget";
import { parseOwedSkips, readOwedSkipFile } from "../../../src/engagement/owed-skips";
import { executeBrowserReciprocity } from "../../../src/engagement/reciprocity-browser";
import { owedReturnCards, runAllInteractions, runOwedReturns } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore, INBOUND_RECOVERY_BACKOFF } from "../../../src/engagement/reciprocity-journal";
import { acknowledgeParticipation } from "../../../src/engagement/reciprocity-responses";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1_800_000_000_000;
const PLAIN = "퇴근하고 집에 와서 오늘 저녁 메뉴 고민하는 중";
const INVITE = "스하리 반하리 같이 소통해요";

async function setup() {
  const dir = await createTempDir("owed-skips-");
  onTestFinished(() => removeTempDir(dir));
  const store = createReciprocityStore(dir, ACCOUNT);
  const journalPath = join(dir, `reciprocity-${ACCOUNT}.json`);
  const calls: string[] = [];
  let clock = NOW;
  const post = (username: string, id: string, text: string, ageMs = 3_600_000): BrowserCandidate => ({
    id, username, webActorId: `9${id}`, text,
    permalink: `https://www.threads.com/@${username}/post/P${id}`,
    evidence: { publishedAt: clock - ageMs, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false },
  });
  const incomingOf = (commenter: string): IncomingComment => ({
    body: "스하리 왔어요!",
    parentText: "오늘 이야기",
    replyLevel: 1,
    evidence: {
      commenter, replyId: String(6100 + commenter.charCodeAt(0)),
      replyPermalink: `https://www.threads.com/@${commenter}/post/R${commenter}`,
      parentId: "7000", parentPermalink: `https://www.threads.com/@${OWNER}/post/Root`,
      repliedAt: clock - 1000,
    },
  });
  const latestMap = new Map<string, () => Promise<ReturnType<ThreadsBrowser["latestPost"]> extends Promise<infer R> ? R : never>>();
  const commentMap = new Map<string, () => Promise<ReturnType<ThreadsBrowser["incomingComment"]> extends Promise<infer R> ? R : never>>();
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    discover: async () => { calls.push("discover"); return { status: "ok", value: [] }; },
    activityCards: async () => { calls.push("activity"); return { status: "ok", value: { cards: 0, items: [], ignored: [] } }; },
    followers: async () => {
      calls.push("followers");
      return { status: "ok", value: { ownerId: "100", ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0 } };
    },
    inboundAuthors: async () => ({ status: "ok", value: [] }),
    replyCards: async () => ({ status: "ok", value: [] }),
    commenterProof: async () => ({ status: "blocked", reason: "missing_data", detail: "unused", nativeScope: "target" }),
    reactionEvidence: async () => ({ status: "blocked", reason: "missing_data", detail: "unused", nativeScope: "target" }),
    incomingComment: async card => {
      calls.push(`proof:${card.commenter}`);
      const custom = commentMap.get(card.commenter);
      if (custom) return custom();
      return { status: "ok", value: incomingOf(card.commenter) };
    },
    latestPost: async user => {
      calls.push(`latest:${user}`);
      const custom = latestMap.get(user);
      if (custom) return custom();
      return { status: "ok", value: post(user, "8100", INVITE) };
    },
    replyToComment: async () => ({ status: "done", permalink: `https://www.threads.com/@${OWNER}/post/Ack${clock}` }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    planFollowBack: async () => ({ status: "ok", value: "ready" }),
    follow: async () => { calls.push("follow"); return { status: "done" }; },
    like: async () => { calls.push("like"); return { status: "done" }; },
    repost: async () => { calls.push("repost"); return { status: "done" }; },
    reply: async () => ({ status: "done", permalink: `https://www.threads.com/@${OWNER}/post/Rep${clock}` }),
    followBack: async () => ({ status: "done" }),
    close: async () => undefined,
  };
  const seedOwed = async (...commenters: string[]) => {
    for (const commenter of commenters) {
      const inc = incomingOf(commenter);
      const res = await acknowledgeParticipation(inc, { owner: OWNER, execute: true }, {
        browser, store, now: () => clock, writeReply: async () => ({ text: `반가워 ${commenter} 자주 소통하자`, source: "model" as const }),
      });
      expect(res.status).toBe("reply_recorded");
      clock += 1000;
    }
    calls.length = 0;
  };
  return {
    dir, store, journalPath, browser, calls, post, latestMap, commentMap, seedOwed,
    now: () => clock, tick: (ms: number) => { clock += ms; },
  };
}

test("skipped owed actors cool down without erasing debt, stay fresh for dry-runs, and do not hide later debts", async () => {
  const f = await setup();
  await f.seedOwed("alice", "bob", "carol");
  f.latestMap.set("alice", async () => ({ status: "ok", value: f.post("alice", "8101", PLAIN, 8 * 86_400_000) }));
  f.latestMap.set("bob", async () => ({ status: "blocked", reason: "missing_data", detail: "latest_missing", nativeScope: "target" }));
  f.latestMap.set("carol", async () => ({ status: "ok", value: f.post("carol", "8103", PLAIN, 8 * 86_400_000) }));
  const journalBefore = await readFile(f.journalPath, "utf8");

  const first = await runOwedReturns({ owner: OWNER, limit: 2, execute: true }, { browser: f.browser, store: f.store, now: f.now });
  expect(first.value).toMatchObject({ status: "no_action", checkedPosts: 2,
    skipped: [{ username: "alice", reason: "invitation" }, { username: "bob", reason: "latest_missing" }] });
  expect(f.calls).toEqual(["proof:alice", "latest:alice", "proof:bob", "latest:bob"]);
  expect(await readFile(f.journalPath, "utf8")).toBe(journalBefore);
  expect(owedReturnCards(await f.store.read(), { owner: OWNER, now: f.now() }).map(c => c.commenter)).toEqual(["alice", "bob", "carol"]);

  f.calls.length = 0;
  f.tick(15 * 60_000);
  const dry = await runOwedReturns({ owner: OWNER, limit: 1, execute: false }, { browser: f.browser, store: f.store, now: f.now });
  expect(dry.value).toMatchObject({ status: "no_action", checkedPosts: 1 });
  expect(f.calls).toEqual(["proof:alice", "latest:alice"]);

  f.calls.length = 0;
  f.latestMap.set("carol", async () => ({ status: "ok", value: f.post("carol", "8103", INVITE) }));
  const second = await runOwedReturns({ owner: OWNER, limit: 1, execute: true }, { browser: f.browser, store: f.store, now: f.now });
  expect(second.value).toMatchObject({ status: "recorded", entry: { targetUsername: "carol", status: "succeeded" },
    skipped: [{ username: "alice", reason: "owed_skip_cooldown" }, { username: "bob", reason: "owed_skip_cooldown" }] });
  expect(f.calls).toEqual(["proof:carol", "latest:carol", "follow", "like", "repost"]);

  f.calls.length = 0;
  f.tick(2 * 3_600_000);
  f.latestMap.set("bob", async () => ({ status: "ok", value: f.post("bob", "8102", INVITE) }));
  const after2h = await runOwedReturns({ owner: OWNER, limit: 5, execute: true }, { browser: f.browser, store: f.store, now: f.now });
  expect(after2h.value).toMatchObject({ status: "recorded", entry: { targetUsername: "bob", status: "succeeded" },
    skipped: [{ username: "alice", reason: "owed_skip_cooldown" }] });
  expect(f.calls).toEqual(["proof:bob", "latest:bob", "follow", "like", "repost"]);

  f.calls.length = 0;
  f.tick(4 * 3_600_000);
  f.latestMap.set("alice", async () => ({ status: "ok", value: f.post("alice", "8101", INVITE) }));
  const after6h = await runOwedReturns({ owner: OWNER, limit: 5, execute: true }, { browser: f.browser, store: f.store, now: f.now });
  expect(after6h.value).toMatchObject({ status: "recorded", entry: { targetUsername: "alice", status: "succeeded" } });
  expect(f.calls).toEqual(["proof:alice", "latest:alice", "follow", "like", "repost"]);
});

test("pending owed actors skip before incomingComment and quiet scan cap lets rotation finish within exchange budget", async () => {
  const f = await setup();
  await f.seedOwed("alice", "bob", "carol");
  const journal = await f.store.read();
  await writeFile(f.journalPath, JSON.stringify({ ...journal, updatedAt: f.now(), entries: [
    { source: "discovery", targetUsername: "alice", targetWebId: "99901", postId: "9901", attemptedAt: f.now() - 5000, status: "uncertain",
      actions: { follow: "done", like: "uncertain", repost: "pending" } },
  ] }) + "\n");
  f.latestMap.set("bob", async () => {
    f.tick(50_000);
    return { status: "blocked", reason: "missing_data", detail: "latest_missing", nativeScope: "target" };
  });
  const result = await inExchange(f.now, f.now() + EXCHANGE.hold - EXCHANGE.release, () => runAllInteractions(
    { owner: OWNER, persona: "eunji", personaContext: async () => undefined, queries: ["스하리"], limit: 10, execute: true, invitations: true },
    { browser: f.browser, store: f.store, now: f.now },
  ));
  expect(result.code).toBe(0);
  expect(result.value.stopReason).toBeUndefined();
  expect(f.calls).not.toContain("proof:alice");
  expect(f.calls).toContain("proof:bob");
  expect(f.calls).not.toContain("proof:carol");
  expect(f.calls).toContain("followers");
  expect(f.calls).toContain("activity");
  expect(f.calls).toContain("discover");
});

test("parseOwedSkips rejects malformed or foreign caches and corrupt files degrade to empty reads", async () => {
  const dir = await createTempDir("owed-skips-parse-");
  onTestFinished(() => removeTempDir(dir));
  const path = join(dir, "owed-skips.json");
  expect(await readOwedSkipFile(path, ACCOUNT)).toEqual([]);
  await writeFile(path, "{not-json");
  expect(await readOwedSkipFile(path, ACCOUNT)).toEqual([]);
  expect(parseOwedSkips({ version: 1, accountId: "9999", entries: [] }, ACCOUNT)).toBeNull();
  expect(parseOwedSkips({ version: 1, accountId: ACCOUNT, entries: [{ replyPath: "bad", reason: "ineligible", skippedAt: NOW }] }, ACCOUNT)).toBeNull();
  expect(parseOwedSkips({ version: 1, accountId: ACCOUNT, entries: [
    { replyPath: "/@alice/post/R1", reason: "ineligible", skippedAt: NOW },
    { replyPath: "/@alice/post/R1", reason: "target_unavailable", skippedAt: NOW + 1 },
  ] }, ACCOUNT)).toBeNull();
});

test("confirmFinalComment backs off aged ambiguous/absent replies without altering uncertain entries", async () => {
  const dir = await createTempDir("comment-confirm-aged-");
  onTestFinished(() => removeTempDir(dir));
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const store = createReciprocityStore(dir, ACCOUNT);
  let clock = NOW - INBOUND_RECOVERY_BACKOFF[0];
  let reads = 0;
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    persistedReply: async () => {
      reads += 1;
      return { status: "blocked", reason: "missing_data", detail: "native_read_persisted_reply_ambiguous_or_absent", nativeScope: "target" };
    },
    discover: async () => ({ status: "ok", value: [] }),
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    followers: async () => ({ status: "ok", value: { ownerId: "100", ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0 } }),
    inboundAuthors: async () => ({ status: "ok", value: [] }),
    replyCards: async () => ({ status: "ok", value: [] }),
    commenterProof: async () => ({ status: "blocked", reason: "missing_data", detail: "unused", nativeScope: "target" }),
    reactionEvidence: async () => ({ status: "blocked", reason: "missing_data", detail: "unused", nativeScope: "target" }),
    incomingComment: async () => ({ status: "blocked", reason: "missing_data", detail: "unused", nativeScope: "target" }),
    replyToComment: async () => ({ status: "uncertain" }),
    latestPost: async () => ({ status: "blocked", reason: "missing_data", detail: "unused", nativeScope: "target" }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    planFollowBack: async () => ({ status: "ok", value: "ready" }),
    follow: async () => ({ status: "done" }),
    like: async () => ({ status: "already" }),
    repost: async () => ({ status: "done" }),
    reply: async () => ({ status: "uncertain" }),
    followBack: async () => ({ status: "done" }),
    close: async () => undefined,
  };
  await executeBrowserReciprocity({
    id: "8501", username: "target_user", webActorId: "9501", text: INVITE,
    permalink: "https://www.threads.com/@target_user/post/P8501", source: "discovery",
  }, "좋은 하루 보내", { owner: OWNER, store, now: () => clock, browser });
  const beforeEntries = JSON.stringify((await store.read()).entries);

  clock += 60_000;
  expect(await confirmFinalComment({ owner: OWNER, browser, store, now: () => clock })).toBeNull();
  expect(reads).toBe(1);
  expect((await store.read()).persistedReplyDeferrals).toBeUndefined();

  clock = NOW;
  expect(await confirmFinalComment({ owner: OWNER, browser, store, now: () => clock })).toBeNull();
  expect(reads).toBe(2);
  const after = await store.read();
  expect(JSON.stringify(after.entries)).toBe(beforeEntries);
  expect(after.persistedReplyDeferrals).toEqual([{
    postId: "8501", attemptedAt: NOW - INBOUND_RECOVERY_BACKOFF[0], targetUsername: "target_user",
    failedAt: NOW, failures: 1, retryAt: NOW + INBOUND_RECOVERY_BACKOFF[0],
  }]);

  clock = NOW + INBOUND_RECOVERY_BACKOFF[0] - 1;
  expect(await confirmFinalComment({ owner: OWNER, browser, store, now: () => clock })).toBeNull();
  expect(reads).toBe(2);
});
