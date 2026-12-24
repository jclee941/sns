import { expect, onTestFinished, spyOn, test } from "bun:test";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { confirmFinalComment } from "../../../src/engagement/comment-confirmation";
import { executeBrowserReciprocity } from "../../../src/engagement/reciprocity-browser";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityJournal, ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1794398400000;
const TEXT = "함께 소통해요";
const RECEIPT = `https://www.threads.com/@${OWNER}/post/RealChild`;
const TARGET = { id: "8001", username: "fixture_actor_6", webActorId: "9001", text: "스하리 반하리 같이 해요",
  permalink: "https://www.threads.com/@fixture_actor_6/post/RealParent", source: "discovery" } as const;
const UNPROVEN = { status: "blocked", reason: "missing_data", detail: "native_read_persisted_reply_ambiguous_or_absent", nativeScope: "target" } as const;
const UNREADABLE = { ...UNPROVEN, detail: "native_read_persisted_parent" } as const;

/** Three uncertain final comments (newest first: 8003, 8002, 8001) behind a store that counts how often each record is serialised. */
async function fixture(prove: (open: { readonly postId: string; readonly targetUsername: string; readonly targetWebId: string }) =>
  ReturnType<NonNullable<ThreadsBrowser["persistedReply"]>>) {
  const dir = await createTempDir("comment-confirmation-snapshot-");
  onTestFinished(() => removeTempDir(dir));
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const disk = createReciprocityStore(dir, ACCOUNT);
  const unexpected = async (): Promise<never> => { throw new TypeError("Unexpected mutation or generation"); };
  const reads: string[] = [];
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    persistedReply: async input => { reads.push(input.parentId); return prove({ postId: input.parentId,
      targetUsername: input.parentUsername, targetWebId: "" }); },
    discover: unexpected, activityCards: unexpected, followers: unexpected,
    inboundAuthors: unexpected, replyCards: unexpected, commenterProof: unexpected, incomingComment: unexpected,
    replyToComment: unexpected, latestPost: unexpected, reactionEvidence: unexpected,
    plan: unexpected, planRepost: unexpected, planFollowBack: unexpected,
    follow: unexpected, like: unexpected, repost: unexpected, reply: unexpected, followBack: unexpected,
    close: async () => undefined,
  };
  await executeBrowserReciprocity(TARGET, TEXT, { owner: OWNER, store: disk, now: () => NOW - 600_000,
    browser: { ...browser, plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
      planRepost: async () => ({ status: "ok", value: "ready" }), follow: async () => ({ status: "done" }),
      like: async () => ({ status: "already" }), repost: async () => ({ status: "done" }), reply: async () => ({ status: "uncertain" }) } });
  const [first] = (await disk.read()).entries;
  if (first === undefined) throw new TypeError("Missing uncertain fixture entry");
  const entries = [2, 1, 0].map(n => ({ ...first, postId: String(8001 + n), targetUsername: `target_${n}`,
    targetWebId: String(9001 + n), attemptedAt: NOW - 600_000 + n * 1000 }));
  let current: ReciprocityJournal = { ...(await disk.read()), entries: entries.toReversed() };
  const serialisations = new Map<string, number>();
  const counted = (journal: ReciprocityJournal): ReciprocityJournal => ({ ...journal, entries: journal.entries.map(entry => {
    const plain = { ...entry };
    return { ...plain, toJSON: () => { serialisations.set(entry.postId, (serialisations.get(entry.postId) ?? 0) + 1); return plain; } };
  }) });
  let afterSave: ((journal: ReciprocityJournal) => ReciprocityJournal) | undefined;
  const store: ReciprocityStore = { ...disk, read: async () => counted(current),
    save: async journal => { current = afterSave?.(journal) ?? journal; } };
  const ports = { owner: OWNER, browser, store, now: () => NOW };
  return { ports, reads, serialisations, current: () => current, onSave: (change: (journal: ReciprocityJournal) => ReciprocityJournal) => { afterSave = change; } };
}

test("an unchanged journal reads every candidate newest first and serialises each record only for the snapshot set and its own check", async () => {
  const f = await fixture(async () => UNPROVEN);
  expect(await confirmFinalComment(f.ports)).toBeNull();
  expect(f.reads).toEqual(["8003", "8002", "8001"]);
  expect([...f.serialisations.entries()].toSorted()).toEqual([["8001", 2], ["8002", 2], ["8003", 2]]);
  expect(f.current().entries.map(entry => entry.status)).toEqual(["uncertain", "uncertain", "uncertain"]);
});

test("a record changed by a concurrent writer after a backoff append is skipped against the fresh snapshot", async () => {
  const f = await fixture(async () => UNREADABLE);
  f.onSave(journal => ({ ...journal, entries: journal.entries.map(entry =>
    entry.postId === "8002" ? { ...entry, targetUsername: "renamed_by_writer" } : entry) }));
  expect(await confirmFinalComment(f.ports)).toBeNull();
  // 8003 backs off and changes the snapshot; 8002 was rewritten meanwhile so it is skipped; 8001 is still read and backs off.
  expect(f.reads).toEqual(["8003", "8001"]);
  expect(f.current().persistedReplyDeferrals?.map(row => row.postId)).toEqual(["8003", "8001"]);
});

test("the first provable candidate is recorded exactly as before for an unchanged journal", async () => {
  const f = await fixture(async open => {
    const parent: BrowserCandidate = { ...TARGET, id: open.postId, username: open.targetUsername, webActorId: `${9001 + Number(open.postId) - 8001}`,
      permalink: `https://www.threads.com/@${open.targetUsername}/post/Parent`, text: "ordinary post", evidence: {
        publishedAt: NOW - 90 * 86_400_000, textOnly: false, quoted: false, canReply: false, replied: true, reposted: true } };
    return { status: "ok", value: { permalink: RECEIPT, parent } };
  });
  const result = await confirmFinalComment(f.ports);
  expect(result?.status).toBe("recorded");
  expect(f.reads).toEqual(["8003"]);
  expect(f.current().entries.map(entry => [entry.postId, entry.status])).toEqual([["8001", "uncertain"], ["8002", "uncertain"], ["8003", "succeeded"]]);
});
