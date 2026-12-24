import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { inExchange } from "../../../src/engagement/exchange-budget";
import type { NativeHistory } from "../../../src/engagement/native-history";
import { executeBrowserReciprocity } from "../../../src/engagement/reciprocity-browser";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1794398400000, HOUR = 3_600_000;
const TEXT = "함께 소통해요";
const TARGET = { id: "8001", username: "fixture_actor_6", webActorId: "9001", text: "스하리 반하리 같이 해요",
  permalink: "https://www.threads.com/@fixture_actor_6/post/RealParent", source: "discovery" } as const;
const OPTIONS = { owner: OWNER, persona: "eunji", queries: ["independent"], limit: 1, execute: true, invitations: true } as const;
const DETAILS = ["native_read_persisted_parent", "native_read_profile_identity", "native_read_persisted_parent"] as const;

/** Three action-first discovery bundles whose final comment stayed uncertain, as in the 2026-11-27..29 exchange runs. */
async function fixture() {
  const dir = await createTempDir("comment-confirmation-backoff-");
  onTestFinished(() => removeTempDir(dir));
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const store = createReciprocityStore(dir, ACCOUNT), path = join(dir, `reciprocity-${ACCOUNT}.json`);
  let clock = NOW, sent = 0;
  const reads: string[] = [], discovered: string[] = [];
  const unexpected = async (): Promise<never> => { throw new TypeError("Unexpected mutation or generation"); };
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    persistedReply: async input => {
      reads.push(input.parentId);
      return { status: "blocked", reason: "missing_data", detail: DETAILS[Number(input.parentId) - 8001]!, nativeScope: "target" };
    },
    discover: async query => { discovered.push(query); return { status: "ok", value: [] }; },
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    followers: async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0 } }),
    inboundAuthors: unexpected, replyCards: unexpected, commenterProof: unexpected, incomingComment: unexpected,
    replyToComment: async () => { sent++; throw new TypeError("comment re-sent"); },
    reply: async () => { sent++; throw new TypeError("comment re-sent"); },
    latestPost: unexpected, reactionEvidence: unexpected, plan: unexpected, planRepost: unexpected, planFollowBack: unexpected,
    follow: unexpected, like: unexpected, repost: unexpected, followBack: unexpected,
    close: async () => undefined,
  };
  await executeBrowserReciprocity(TARGET, TEXT, { owner: OWNER, store, now: () => NOW - 600_000,
    browser: { ...browser, plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
      planRepost: async () => ({ status: "ok", value: "ready" }), follow: async () => ({ status: "done" }),
      like: async () => ({ status: "already" }), repost: async () => ({ status: "done" }), reply: async () => ({ status: "uncertain" }) } });
  const journal = await store.read(), [first] = journal.entries;
  if (first === undefined) throw new TypeError("Missing uncertain fixture entry");
  const entries = [2, 1].map(n => ({ ...first, postId: String(8001 + n), targetUsername: `target_${n}`,
    targetWebId: String(9001 + n), attemptedAt: NOW - 600_000 - n * 100_000 }));
  await writeFile(path, JSON.stringify({ ...journal, entries: [...entries, first] }) + "\n");
  const ports = { owner: OWNER, browser, store, now: () => clock };
  return { store, path, ports, entries: [...entries, first], reads, discovered, sent: () => sent,
    at: (time: number) => { clock = time; }, advance: (ms: number) => { clock += ms; } };
}

test("unreadable pending receipts back off, so the next run skips their reads and reaches discovery", async () => {
  const f = await fixture();
  const first = await runAllInteractions(OPTIONS, f.ports);
  expect(first.code).toBe(0);
  expect(f.reads.toSorted()).toEqual(["8001", "8002", "8003"]);
  expect(f.discovered).toEqual(["independent"]);
  let journal = await f.store.read();
  expect(journal.entries).toEqual(f.entries);
  expect(journal.persistedReplyDeferrals?.map(row => [row.postId, row.failures, row.retryAt - row.failedAt]).toSorted())
    .toEqual([["8001", 1, 6 * HOUR], ["8002", 1, 6 * HOUR], ["8003", 1, 6 * HOUR]]);

  // The next run, before the backoff is due, issues no receipt read and still reaches the independent stage.
  f.at(NOW + HOUR);
  expect((await runAllInteractions(OPTIONS, f.ports)).code).toBe(0);
  expect(f.reads).toHaveLength(3);
  expect(f.discovered).toEqual(["independent", "independent"]);

  // Once due, each target is read again once and its backoff grows.
  f.at(NOW + 7 * HOUR);
  await runAllInteractions(OPTIONS, f.ports);
  expect(f.reads).toHaveLength(6);
  journal = await f.store.read();
  expect(journal.entries).toEqual(f.entries);
  expect(journal.persistedReplyDeferrals?.slice(3).map(row => [row.failures, row.retryAt - row.failedAt]))
    .toEqual([[2, 12 * HOUR], [2, 12 * HOUR], [2, 12 * HOUR]]);
  expect(f.sent()).toBe(0);
});

test("the confirmation stage spends only its share of the run window before independent work runs", async () => {
  const f = await fixture();
  // Each receipt read costs 250 s of a 1200 s window; the confirmation share is a third of it.
  const slow = { ...f.ports, browser: { ...f.ports.browser, persistedReply: async (input: { readonly parentId: string }) => {
    const result = await f.ports.browser.persistedReply!(input as Parameters<NonNullable<ThreadsBrowser["persistedReply"]>>[0]);
    f.advance(250_000);
    return result;
  } } };
  const result = await inExchange(f.ports.now, NOW + 1_200_000, () => runAllInteractions(OPTIONS, slow));
  expect(result.code).toBe(0);
  expect(f.reads).toEqual(["8001", "8002"]);
  expect(f.discovered).toEqual(["independent"]);
  // The record that was not read keeps no backoff and is the only one read by the next run.
  expect((await f.store.read()).persistedReplyDeferrals?.map(row => row.postId).toSorted()).toEqual(["8001", "8002"]);
  f.advance(HOUR);
  await inExchange(f.ports.now, f.ports.now() + 1_200_000, () => runAllInteractions(OPTIONS, slow));
  expect(f.reads).toEqual(["8001", "8002", "8003"]);
  expect(f.sent()).toBe(0);
});

test("an active provider hold still stops the run before any receipt read or discovery", async () => {
  const f = await fixture(), at = NOW - 600_000;
  const nativeExchange: NativeHistory = { version: 1, binding: { accountId: ACCOUNT, webId: "100", username: OWNER,
    persona: "eunji", accountNamespace: "app" }, initializedAt: at, runs: [{ id: "run", epoch: 0, startedAt: at }],
    events: [], claims: [], actions: [], replies: [], grants: [], relations: [], checkpoints: [],
    holds: { web: NOW + HOUR, graph: 0, restriction: null, epoch: 0 } };
  const before = JSON.stringify({ ...JSON.parse(await readFile(f.path, "utf8")), nativeExchange }) + "\n";
  await writeFile(f.path, before);
  await expect(runAllInteractions(OPTIONS, f.ports)).rejects.toMatchObject({ reason: "native_history_hold" });
  expect(f.reads).toEqual([]);
  expect(f.discovered).toEqual([]);
  expect(await readFile(f.path, "utf8")).toBe(before);
  expect(f.sent()).toBe(0);
});

test("a rate-limited receipt read remains a full stop", async () => {
  const f = await fixture();
  const limited = { ...f.ports, browser: { ...f.ports.browser, persistedReply: async () =>
    ({ status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", nativeScope: "instance" } as const) } };
  const result = await runAllInteractions(OPTIONS, limited);
  expect(result.code).toBe(1);
  expect(result.value.status).toBe("blocked");
  expect(f.discovered).toEqual([]);
  const journal = await f.store.read();
  expect(journal.entries).toEqual(f.entries);
  expect(journal.persistedReplyDeferrals?.map(row => row.postId).toSorted()).toEqual(["8001", "8002", "8003"]);
  expect(f.sent()).toBe(0);
});
