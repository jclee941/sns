import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, evaluateAcknowledgement, evaluateFollowReturn, evaluateReciprocity, handledActors,
  ReciprocityStateError, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import type { FollowReturnEntry, FollowReturnInput, FollowReturnOutcome, FollowReturnPlan, ReciprocityAcknowledgement,
  ReciprocityEntry, ReciprocityJournal, ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACCOUNT = "7001", NOW = 1793090000000, ORIGIN = "https://www.threads.com";
const EMPTY: ReciprocityJournal = { version: 1, accountId: ACCOUNT, updatedAt: 0, entries: [] };
let dir: string;
beforeEach(async () => { dir = await createTempDir("sns-follow-state-"); });
afterEach(async () => { await chmod(dir, 0o700); await removeTempDir(dir); });

const file = () => join(dir, `reciprocity-${ACCOUNT}.json`);
const store = () => createReciprocityStore(dir, ACCOUNT);
const put = (journal: object) => Bun.write(file(), JSON.stringify(journal) + "\n");
const bytes = () => readFile(file(), "utf8");
async function locked<T>(run: (s: ReciprocityStore) => Promise<T>): Promise<T> {
  const s = store();
  expect(await s.lock()).toBe(true);
  try { return await run(s); } finally { await s.unlock(); }
}
async function failure(run: Promise<unknown>): Promise<string> {
  try { await run; } catch (error) { return error instanceof ReciprocityStateError ? error.reason : String(error); }
  return "no error";
}
const target = (name: string, id: string, now: number, observedAt = now - 1000): FollowReturnInput =>
  ({ accountId: ACCOUNT, targetUsername: name, targetId: id, followedBy: true, observedAt, now });
function planned(plan: FollowReturnPlan) {
  if (plan.status !== "planned") throw new Error(`expected planned, got ${plan.status}`);
  return plan;
}
/** The real lock/read/plan/save sequence a runner performs before any dispatch. */
const reserve = (input: FollowReturnInput) => locked(async s => {
  const plan = evaluateFollowReturn(await s.read(), input);
  if (plan.status === "planned") await s.save(plan.journal, { cap: plan.limit });
  return plan;
});
const base = (f: FollowReturnEntry) => ({ source: f.source, targetUsername: f.targetUsername, targetId: f.targetId,
  followedBy: f.followedBy, observedAt: f.observedAt, attemptedAt: f.attemptedAt });
const succeed = (f: FollowReturnEntry, action: FollowReturnOutcome, at: number): FollowReturnEntry =>
  ({ ...base(f), status: "succeeded", action, completedAt: at });
const reject = (f: FollowReturnEntry, at: number): FollowReturnEntry => ({ ...base(f), status: "rejected", action: "pending", completedAt: at });
const unknown = (f: FollowReturnEntry): FollowReturnEntry => ({ ...base(f), status: "uncertain", action: "uncertain" });
/** Replace the last follow-return and move the journal clock to `at`. */
const settle = (next: FollowReturnEntry, at: number) => locked(async s => {
  const journal = await s.read();
  await s.save({ ...journal, updatedAt: at, followReturns: [...(journal.followReturns ?? []).slice(0, -1), next] });
});
const latest = async () => (await store().read()).followReturns?.at(-1);
function bundleIntent(name: string, postId: string, now: number): Extract<ReciprocityEntry, { readonly status: "intent" }> {
  const plan = evaluateReciprocity(EMPTY, { accountId: ACCOUNT, source: "inbound", targetUsername: name, postId, now, cap: null });
  if (plan.status !== "planned") throw new Error(`expected planned bundle, got ${plan.status}`);
  return plan.entry;
}
/** Keys follow the journal parser's order so raw files equal what the store writes. */
function confirmed(name: string, postId: string, at: number, follow: "done" | "already" | "pending", completedAt = at): ReciprocityEntry {
  const { source, targetUsername, attemptedAt } = bundleIntent(name, postId, at);
  return follow === "pending"
    ? { source, targetUsername, postId, attemptedAt, status: "rejected", completedAt, actions: { follow, like: "pending", repost: "pending" } }
    : { source, targetUsername, postId, attemptedAt, status: "succeeded", completedAt, actions: { follow, like: "done", repost: "done" } };
}
const proof = (commenter: string, replyId: string, at: number) => ({ commenter, parentId: "5001", parentPermalink: `${ORIGIN}/@${OWNER}/post/Own1`,
  replyId, replyPermalink: `${ORIGIN}/@${commenter}/post/R${replyId}`, repliedAt: at - 500, observedAt: at });
const acknowledged = (commenter: string, replyId: string, at: number, completedAt = at + 10): ReciprocityAcknowledgement => ({ targetUsername: commenter,
  proof: proof(commenter, replyId, at), incomingText: "스하리 했어요", attemptedAt: at, status: "succeeded", completedAt,
  comment: { status: "done", text: "고마워요", permalink: `${ORIGIN}/@${OWNER}/post/Resp${replyId}` } });
const rawIntent = { source: "owner-followers", targetUsername: "bob", targetId: "8001", followedBy: true,
  observedAt: NOW - 2000, attemptedAt: NOW - 1000, status: "intent", action: "pending" } as const;

test("explicit exact-target quarantine permits an unrelated actor without settling the unknown effect", async () => {
  // Given: an explicitly selected unknown bundle, with no confirmed effect.
  const entry = { ...bundleIntent("alice", "9101", NOW - 1000), status: "uncertain" as const,
    actions: { follow: "pending" as const, like: "uncertain" as const, repost: "pending" as const } };
  const quarantine = { accountId: ACCOUNT, postId: entry.postId, targetUsername: entry.targetUsername,
    attemptedAt: entry.attemptedAt, recordedAt: NOW };
  await put({ ...EMPTY, updatedAt: NOW, entries: [entry], quarantines: [quarantine] });
  // When: the real store and admission seam see an unrelated actor.
  const journal = await store().read();
  const plan = evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "bob",
    postId: "9102", now: NOW, cap: null });
  // Then: only the account barrier is lifted; uncertainty and pending repost survive.
  expect(plan.status).toBe("planned");
  expect(journal.entries).toEqual([entry]);
});

test("old journals parse and re-save byte-for-byte and never gain a followReturns key", async () => {
  const old = { version: 1, accountId: ACCOUNT, updatedAt: NOW + 20, entries: [confirmed("alice", "9001", NOW, "done")] };
  const answered = { ...old, acknowledgements: [acknowledged("carol", "6001", NOW + 5)] };
  for (const journal of [old, answered]) {
    await put(journal);
    const before = await bytes();
    const read = await store().read();
    expect("followReturns" in read).toBe(false);
    expect(JSON.stringify(read) + "\n").toBe(before);
    await locked(s => s.save(read));
    expect(await bytes()).toBe(before);
  }
  const bundle = evaluateReciprocity(await store().read(), { accountId: ACCOUNT, source: "inbound", targetUsername: "dave", postId: "9002", now: NOW + 20, cap: null });
  expect(bundle.status).toBe("planned");
  if (bundle.status === "planned") expect("followReturns" in bundle.journal).toBe(false);
  expect(await bytes()).toBe(JSON.stringify(answered) + "\n");
});

const isolatedBundle = { source: "discovery", targetUsername: "isolated", postId: "9201", attemptedAt: NOW - 1000,
  status: "uncertain", actions: { follow: "pending", like: "uncertain", repost: "pending" } } as const;
const isolatedReceipt = { accountId: ACCOUNT, postId: isolatedBundle.postId, targetUsername: isolatedBundle.targetUsername,
  attemptedAt: isolatedBundle.attemptedAt, recordedAt: NOW };
const isolatedState = { ...EMPTY, updatedAt: NOW, entries: [isolatedBundle], quarantines: [isolatedReceipt] };

test("quarantine permanently excludes the post and author from every admission path after cooldown", async () => {
  // Given: an exact selection without a confirmed action.
  await put(isolatedState);
  const journal = await store().read(), later = NOW + 10 * 86_400_000;
  // When: every admission surface is asked to reuse the post or the author.
  const bundles = [["isolated", "9202"], ["other", "9201"]].map(([name = "", postId = ""]) =>
    evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: name, postId, now: later, cap: null }));
  const acknowledgements = [proof("isolated", "6201", later), { ...proof("other", "6202", later), parentId: "9201" }].map(item =>
    evaluateAcknowledgement(journal, { accountId: ACCOUNT, proof: item, incomingText: "스하리", text: "반하리~", now: later }));
  const follow = evaluateFollowReturn(journal, target("isolated", "8201", later));
  // Then: nothing can be reserved, while a different actor can use all three paths.
  expect(bundles.map(plan => plan.status)).toEqual(["duplicate", "duplicate"]);
  expect(acknowledgements.map(plan => plan.status)).toEqual(["unresolved", "unresolved"]);
  expect(follow.status).toBe("unresolved");
  expect(handledActors(journal).has("isolated")).toBe(true);
  expect(evaluateAcknowledgement(journal, { accountId: ACCOUNT, proof: proof("other", "6203", later),
    incomingText: "스하리", text: "반하리~", now: later }).status).toBe("planned");
  expect(evaluateFollowReturn(journal, target("other", "8202", later)).status).toBe("planned");
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "other",
    postId: "9203", now: later, cap: 0 }).status).toBe("quota");
  expect(await store().read()).toEqual(journal);
});

test("a later unquarantined uncertainty blocks its actor while unrelated admission remains available", async () => {
  // Given: each kind of open reservation after the explicitly isolated bundle.
  const openBundle = { ...isolatedBundle, targetUsername: "second", postId: "9202", attemptedAt: NOW + 1 };
  const openReply = { ...acknowledged("second", "6202", NOW + 1), status: "uncertain", completedAt: undefined,
    comment: { status: "uncertain", text: "반하리~" } };
  const openFollow = { ...rawIntent, attemptedAt: NOW + 1, status: "uncertain", action: "uncertain" };
  for (const extra of [{ entries: [isolatedBundle, openBundle] }, { acknowledgements: [openReply] }, { followReturns: [openFollow] }]) {
    await put({ ...isolatedState, ...extra, updatedAt: NOW + 1 });
    // When: a different actor requests an unlimited bundle.
    const journal = await store().read();
    const plan = evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "third",
      postId: "9203", now: NOW + 2, cap: null });
    expect(plan.status).toBe("planned");
    const pending = unresolvedRecord(journal);
    if (!pending || !("targetUsername" in pending)) throw new Error("expected pending actor");
    expect(pending.targetUsername).not.toBe("isolated");
    expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: pending.targetUsername,
      postId: "9204", now: NOW + 2, cap: null })).toEqual({ status: "unresolved", entry: pending });
  }
});

test("quarantine receipts reject malformed or mismatched data and cannot be rewritten removed or settle history", async () => {
  // Given: invalid receipt shapes or unsupported bundles at the file boundary.
  for (const receipt of [null, {}, { ...isolatedReceipt, extra: true }, { ...isolatedReceipt, accountId: "7002" },
    { ...isolatedReceipt, attemptedAt: NOW - 2 }, { ...isolatedReceipt, targetUsername: "other" },
    { ...isolatedReceipt, postId: "9202" }, { ...isolatedReceipt, recordedAt: NOW + 1 }]) {
    await put({ ...isolatedState, quarantines: [receipt] });
    // When/Then: reading refuses to authorize any work.
    expect(await failure(store().read())).toBe("invalid_journal");
  }
  await put({ ...isolatedState, entries: [{ ...isolatedBundle, status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } }] });
  expect(await failure(store().read())).toBe("invalid_journal");
  await put(isolatedState);
  const before = await bytes();
  await locked(async s => {
    const journal = await s.read();
    const { quarantines: _removed, ...without } = journal;
    for (const next of [without, { ...journal, quarantines: [{ ...isolatedReceipt, recordedAt: NOW - 1 }] },
      { ...journal, entries: [{ ...isolatedBundle, actions: { ...isolatedBundle.actions, follow: "done" as const } }] }]) {
      expect(await failure(s.save(next))).toBe("history_conflict");
    }
  });
  expect(await bytes()).toBe(before);
});

test("recording quarantine alone preserves every prior bundle acknowledgement and follow receipt", async () => {
  // Given: real persisted terminal receipts followed by the unknown bundle.
  const history = { ...EMPTY, updatedAt: NOW - 1000, entries: [isolatedBundle],
    acknowledgements: [acknowledged("prior", "6101", NOW - 4000)],
    followReturns: [succeed({ ...rawIntent, attemptedAt: NOW - 3000, observedAt: NOW - 4000 }, "requested", NOW - 2000)] };
  await put(history);
  // When: the locked store appends only an exact quarantine receipt.
  await locked(async s => { const journal = await s.read(); await s.save({ ...journal, updatedAt: NOW, quarantines: [isolatedReceipt] }); });
  // Then: every prior effect receipt survives without relabeling.
  const saved = await store().read();
  expect(saved.entries).toEqual(history.entries);
  expect(saved.acknowledgements).toEqual(history.acknowledgements);
  expect(saved.followReturns).toEqual(history.followReturns);
  expect(saved.quarantines).toEqual([isolatedReceipt]);
});

test("strict parsing rejects unknown keys, bad identity/time fields and status/action mismatches", async () => {
  const journal = (entry: object) => ({ version: 1, accountId: ACCOUNT, updatedAt: NOW, entries: [], followReturns: [entry] });
  const succeeded = { ...rawIntent, status: "succeeded", action: "done", completedAt: NOW };
  await put(journal(rawIntent));
  expect((await store().read()).followReturns).toEqual([rawIntent]);
  await put({ ...journal(rawIntent), followReturns: [] });
  expect((await store().read()).followReturns).toEqual([]);
  const bad: Record<string, object> = {
    caption: { ...rawIntent, caption: "hi" }, permalink: { ...rawIntent, permalink: `${ORIGIN}/@bob/post/X` }, postId: { ...rawIntent, postId: "1" },
    approval: { ...rawIntent, approval: "owner" }, token: { ...rawIntent, token: "secret" },
    source: { ...rawIntent, source: "discovery" }, followedBy: { ...rawIntent, followedBy: false },
    missingFollowedBy: Object.fromEntries(Object.entries(rawIntent).filter(([key]) => key !== "followedBy")),
    idText: { ...rawIntent, targetId: "abc" }, idZero: { ...rawIntent, targetId: "0123" }, idNumber: { ...rawIntent, targetId: 8001 },
    upper: { ...rawIntent, targetUsername: "Bob" }, longName: { ...rawIntent, targetUsername: "b".repeat(31) },
    fraction: { ...rawIntent, attemptedAt: NOW - 0.5 }, observedLate: { ...rawIntent, observedAt: NOW },
    future: { ...rawIntent, attemptedAt: NOW + 1, observedAt: NOW }, intentDone: { ...rawIntent, action: "done" },
    intentCompleted: { ...rawIntent, completedAt: NOW }, uncertainPending: { ...rawIntent, status: "uncertain" },
    uncertainCompleted: { ...rawIntent, status: "uncertain", action: "uncertain", completedAt: NOW },
    rejectedDone: { ...succeeded, status: "rejected" }, rejectedNoTime: { ...rawIntent, status: "rejected" },
    succeededPending: { ...succeeded, action: "pending" }, succeededOther: { ...succeeded, action: "sent" },
    succeededNoTime: { ...rawIntent, status: "succeeded", action: "done" }, completedEarly: { ...succeeded, completedAt: NOW - 1001 },
    completedLate: { ...succeeded, completedAt: NOW + 1 }, status: { ...rawIntent, status: "approved" },
  };
  for (const [name, entry] of Object.entries(bad)) expect([name, await failure((async () => { await put(journal(entry)); await store().read(); })())]).toEqual([name, "invalid_journal"]);
  await put({ ...journal(rawIntent), extra: [] });
  expect(await failure(store().read())).toBe("invalid_journal");
  await put({ ...journal(rawIntent), followReturns: {} });
  expect(await failure(store().read())).toBe("invalid_journal");
  for (const action of ["done", "already", "requested"] as const) {
    await put(journal({ ...succeeded, action }));
    expect((await store().read()).followReturns?.[0]?.action).toBe(action);
  }
  await put(journal({ ...rawIntent, status: "rejected", completedAt: NOW }));
  expect((await store().read()).followReturns?.[0]?.status).toBe("rejected");
});

test("a follower with no posts reserves, survives a re-read and completes in the real store without bundle state", async () => {
  const plan = planned(await reserve(target("bob", "8001", NOW)));
  expect(plan.limit).toBeNull();
  expect(plan.followReturn).toEqual({ ...rawIntent, attemptedAt: NOW, observedAt: NOW - 1000 });
  const reserved = await store().read();
  expect(reserved.followReturns).toEqual([plan.followReturn]);
  expect(reserved.entries).toEqual([]);
  expect("acknowledgements" in reserved).toBe(false);
  expect(unresolvedRecord(reserved)).toEqual(plan.followReturn);
  await settle(succeed(plan.followReturn, "done", NOW + 10), NOW + 10);
  const saved = await store().read();
  expect(saved.followReturns).toEqual([{ ...plan.followReturn, status: "succeeded", action: "done", completedAt: NOW + 10 }]);
  expect(saved.entries).toEqual([]);
  expect(unresolvedRecord(saved)).toBeUndefined();
  // Someone followed back may still receive a first like/repost: the follow-only record is not a handled actor.
  expect(handledActors(saved).size).toBe(0);
  expect(evaluateReciprocity(saved, { accountId: ACCOUNT, source: "inbound", targetUsername: "bob", postId: "9100", now: NOW + 20, cap: null }).status).toBe("planned");
});

test("no second follow after done, already or requested for the same ID or username", async () => {
  for (const [index, outcome] of (["done", "already", "requested"] as const).entries()) {
    const name = `user${index}`, id = String(8100 + index);
    const first = planned(await reserve(target(name, id, NOW + index * 100)));
    await settle(succeed(first.followReturn, outcome, NOW + index * 100 + 10), NOW + index * 100 + 10);
    const before = await bytes();
    const again = NOW + 1000 + index * 100;
    for (const input of [target(name, id, again), target(name.toUpperCase(), id, again), target(name, "9999", again), target("other", id, again)]) {
      const plan = evaluateFollowReturn(await store().read(), input);
      expect(plan).toMatchObject({ status: "duplicate", reason: "follow_return", followReturn: { targetId: id, action: outcome, status: "succeeded" } });
      expect(await reserve(input)).toMatchObject({ status: "duplicate" });
    }
    expect(await bytes()).toBe(before);
  }
});

test("admission is unlimited: many followers on one day are all reserved and none is capped", async () => {
  for (let index = 0; index < 8; index++) {
    const at = NOW + index * 10;
    const plan = planned(await reserve(target(`fan${index}`, String(8200 + index), at)));
    expect(plan.limit).toBeNull();
    await settle(succeed(plan.followReturn, index % 2 === 0 ? "done" : "requested", at + 5), at + 5);
  }
  const saved = await store().read();
  expect(saved.followReturns).toHaveLength(8);
  expect(saved.followReturns?.every(follow => follow.status === "succeeded")).toBe(true);
  expect(planned(evaluateFollowReturn(saved, target("fan8", "8208", NOW + 500))).limit).toBeNull();
});

test("an old bundle follow does not block a follow-back; only the follow-return record does, once it succeeded", async () => {
  for (const follow of ["done", "already", "pending"] as const) {
    const entries = [confirmed("alice", "9001", NOW, follow)];
    await put({ version: 1, accountId: ACCOUNT, updatedAt: NOW, entries });
    const plan = planned(await reserve(target("Alice", "8301", NOW + 10)));
    expect(plan.followReturn).toMatchObject({ targetUsername: "alice", targetId: "8301", status: "intent" });
    await settle(succeed(plan.followReturn, "done", NOW + 20), NOW + 20);
    const saved = await store().read();
    expect(saved.entries).toEqual(entries);
    expect(evaluateFollowReturn(saved, target("alice", "8301", NOW + 30))).toMatchObject({ status: "duplicate", reason: "follow_return" });
    expect(await reserve(target("alice", "8301", NOW + 30))).toMatchObject({ status: "duplicate", reason: "follow_return" });
  }
});

test("an unresolved bundle blocks its actor while a different person may receive a follow-back", async () => {
  const pending = bundleIntent("dave", "9002", NOW + 5);
  await put({ version: 1, accountId: ACCOUNT, updatedAt: NOW + 5, entries: [confirmed("alice", "9001", NOW, "done"), pending] });
  expect(await reserve(target("dave", "8302", NOW + 10))).toEqual({ status: "unresolved", entry: pending });
  expect(await reserve(target("alice", "8301", NOW + 10))).toMatchObject({ status: "planned" });
  expect((await store().read()).entries[1]).toEqual(pending);
});

test("bundle and acknowledgement histories stay byte-equivalent across follow reservations", async () => {
  const journal = { version: 1, accountId: ACCOUNT, updatedAt: NOW + 20, entries: [confirmed("alice", "9001", NOW, "done"), confirmed("dave", "9002", NOW + 5, "pending")],
    acknowledgements: [acknowledged("carol", "6001", NOW + 10)] };
  await put(journal);
  const plan = planned(await reserve(target("bob", "8001", NOW + 100)));
  await settle(succeed(plan.followReturn, "requested", NOW + 110), NOW + 110);
  const later = planned(await reserve(target("erin", "8002", NOW + 200)));
  await settle(reject(later.followReturn, NOW + 210), NOW + 210);
  const raw: unknown = JSON.parse(await bytes());
  expect(raw).toMatchObject({ entries: journal.entries, acknowledgements: journal.acknowledgements });
  const saved = await store().read();
  expect(JSON.stringify(saved.entries)).toBe(JSON.stringify(journal.entries));
  expect(JSON.stringify(saved.acknowledgements)).toBe(JSON.stringify(journal.acknowledgements));
  expect(saved.followReturns).toHaveLength(2);
});

test("open reservations block actor exchange while fresh per-comment replies remain independent", async () => {
  // Open follow-return.
  const open = planned(await reserve(target("bob", "8001", NOW))).followReturn;
  let journal = await store().read();
  expect(evaluateFollowReturn(journal, target("bob", "8001", NOW + 10))).toEqual({ status: "unresolved", entry: open });
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "bob", postId: "9002", now: NOW + 10, cap: null })).toEqual({ status: "unresolved", entry: open });
  expect(evaluateAcknowledgement(journal, { accountId: ACCOUNT, proof: proof("bob", "6001", NOW + 10), incomingText: "스하리", text: "고마워요", now: NOW + 10 }))
    .toMatchObject({ status: "planned", acknowledgement: { targetUsername: "bob", proof: { replyId: "6001" } } });
  // An unknown dispatch result is just as blocking, and is not a safe rejection.
  await settle(unknown(open), NOW + 5);
  journal = await store().read();
  const uncertain = journal.followReturns?.[0];
  expect(uncertain?.status).toBe("uncertain");
  expect(evaluateFollowReturn(journal, target("bob", "8001", NOW + 10)).status).toBe("unresolved");
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "bob", postId: "9002", now: NOW + 10, cap: null }).status).toBe("unresolved");
  expect(evaluateAcknowledgement(journal, { accountId: ACCOUNT, proof: proof("bob", "6001", NOW + 10), incomingText: "스하리", text: "고마워요", now: NOW + 10 }).status).toBe("planned");
  expect(evaluateFollowReturn(journal, target("fan", "8002", NOW + 10)).status).toBe("planned");
  expect(evaluateReciprocity(journal, { accountId: ACCOUNT, source: "inbound", targetUsername: "dave", postId: "9002", now: NOW + 10, cap: null }).status).toBe("planned");
  expect(evaluateAcknowledgement(journal, { accountId: ACCOUNT, proof: proof("carol", "6001", NOW + 10), incomingText: "스하리", text: "고마워요", now: NOW + 10 }).status).toBe("planned");
  const before = await bytes();
  // Uncertain never returns to intent, pending or a rejection; only observed success completes it.
  const reverted: FollowReturnEntry[] = [{ ...base(open), status: "intent", action: "pending" }, reject(open, NOW + 8)];
  for (const next of reverted) expect(await failure(settle(next, NOW + 9))).toBe("history_conflict");
  expect(await bytes()).toBe(before);
  await settle(succeed(open, "done", NOW + 20), NOW + 20);
  expect((await latest())?.status).toBe("succeeded");

  // Open bundle and open acknowledgement block the follow path.
  for (const reservation of ["bundle", "acknowledgement"] as const) {
    await rm(file(), { force: true });
    const at = NOW + 1000;
    if (reservation === "bundle") {
      const bundle = evaluateReciprocity(EMPTY, { accountId: ACCOUNT, source: "inbound", targetUsername: "dave", postId: "9002", now: at, cap: null });
      if (bundle.status !== "planned") throw new Error(bundle.status);
      await locked(s => s.save(bundle.journal, { cap: bundle.limit }));
    } else {
      const reply = evaluateAcknowledgement(EMPTY, { accountId: ACCOUNT, proof: proof("carol", "6001", at), incomingText: "스하리", text: "고마워요", now: at });
      if (reply.status !== "planned") throw new Error(reply.status);
      await locked(s => s.save(reply.journal));
    }
    const current = await store().read();
    const holder = unresolvedRecord(current);
    if (holder === undefined) throw new Error("expected an open reservation");
    const actor = reservation === "bundle" ? "dave" : "carol";
    expect(evaluateFollowReturn(current, target(actor, "8001", at + 10))).toEqual({ status: "unresolved", entry: holder });
    expect(await reserve(target(actor, "8001", at + 10))).toMatchObject({ status: "unresolved" });
    expect(evaluateFollowReturn(current, target("bob", "8001", at + 10)).status).toBe("planned");
    expect((await store().read()).followReturns).toBeUndefined();
  }
});

test("one save inserts at most one reservation across entries, acknowledgements and followReturns", async () => {
  const at = NOW + 100;
  const follow = planned(evaluateFollowReturn(EMPTY, target("bob", "8001", at))).followReturn;
  const bundle = bundleIntent("dave", "9002", at);
  const reply = evaluateAcknowledgement(EMPTY, { accountId: ACCOUNT, proof: proof("carol", "6001", at), incomingText: "스하리", text: "고마워요", now: at });
  if (reply.status !== "planned") throw new Error(reply.status);
  const answered = acknowledged("carol", "6001", at - 50);
  // Independent intervals are legal, but two insertions in one save still violate ownership.
  expect(await failure(locked(s => s.save({ ...EMPTY, updatedAt: at, entries: [bundle], followReturns: [follow] })))).toBe("history_conflict");
  expect(await failure(locked(s => s.save({ ...EMPTY, updatedAt: at, acknowledgements: [reply.acknowledgement], followReturns: [follow] })))).toBe("history_conflict");
  // Two individually valid insertions (one terminal) are refused as a pair.
  expect(await failure(locked(s => s.save({ ...EMPTY, updatedAt: at, entries: [confirmed("dave", "9002", at - 10, "done", at - 5)], followReturns: [follow] })))).toBe("history_conflict");
  expect(await failure(locked(s => s.save({ ...EMPTY, updatedAt: at, acknowledgements: [answered], followReturns: [follow] })))).toBe("history_conflict");
  expect(await failure(locked(s => s.save({ ...EMPTY, updatedAt: at, entries: [confirmed("dave", "9002", at - 20, "done", at - 15)], acknowledgements: [answered] })))).toBe("history_conflict");
  expect(await Bun.file(file()).exists()).toBe(false);
  // Broad bundles/follows cannot overlap this actor; fabricated terminal replies still fail intent admission.
  await locked(s => s.save({ ...EMPTY, updatedAt: at, followReturns: [follow] }));
  const before = await bytes();
  const open = await store().read();
  expect(await failure(locked(s => s.save({ ...open, updatedAt: at + 10, entries: [{ ...bundle, targetUsername: "bob", attemptedAt: at + 10 }] })))).toBe("invalid_journal");
  expect(await failure(locked(s => s.save({ ...open, updatedAt: at + 10, entries: [confirmed("bob", "9002", at + 10, "done")] })))).toBe("invalid_journal");
  expect(await failure(locked(s => s.save({ ...open, updatedAt: at + 10, acknowledgements: [acknowledged("bob", "6001", at + 10, at + 10)] })))).toBe("history_conflict");
  expect(await failure(locked(s => s.save({ ...open, updatedAt: at + 10, followReturns: [...(open.followReturns ?? []), { ...follow, targetId: "8002", attemptedAt: at + 10 }] })))).toBe("invalid_journal");
  expect(await bytes()).toBe(before);
  expect(await reserve(target("fan", "8002", at + 10))).toMatchObject({ status: "planned" });
  expect((await store().read()).followReturns?.[0]).toEqual(follow);
});

test("a no-effect rejection may be retried by appending; rows are never reset and only one success is allowed", async () => {
  const first = planned(await reserve(target("bob", "8001", NOW))).followReturn;
  await settle(reject(first, NOW + 10), NOW + 10);
  const second = planned(await reserve(target("bob", "8001", NOW + 20))).followReturn;
  const rejectedRow = JSON.stringify((await store().read()).followReturns?.[0]);
  expect(await failure(locked(async s => {
    const journal = await s.read();
    await s.save({ ...journal, followReturns: [succeed(first, "done", NOW + 10), second] });
  }))).toBe("history_conflict");
  await settle(reject(second, NOW + 30), NOW + 30);
  const third = planned(await reserve(target("bob", "8001", NOW + 40))).followReturn;
  await settle(succeed(third, "requested", NOW + 50), NOW + 50);
  const saved = await store().read();
  expect(saved.followReturns?.map(follow => follow.status)).toEqual(["rejected", "rejected", "succeeded"]);
  expect(JSON.stringify(saved.followReturns?.[0])).toBe(rejectedRow);
  expect(evaluateFollowReturn(saved, target("bob", "8001", NOW + 60)).status).toBe("duplicate");
  // History cannot be reset, shortened, rewritten or given a second confirmed success.
  const rows = saved.followReturns ?? [];
  const attempts: readonly (readonly FollowReturnEntry[])[] = [
    rows.slice(1), [{ ...base(first), status: "intent", action: "pending" }, ...rows.slice(1)], [succeed(first, "done", NOW + 10), ...rows.slice(1)],
  ];
  const before = await bytes();
  for (const followReturns of attempts) expect(["history_conflict", "invalid_journal"]).toContain(await failure(locked(s => s.save({ ...saved, updatedAt: NOW + 80, followReturns }))));
  expect(await bytes()).toBe(before);
  await put({ ...saved, updatedAt: NOW + 80, followReturns: [...rows, { ...succeed(third, "done", NOW + 70), targetUsername: "bobby", attemptedAt: NOW + 60 }] });
  expect(await failure(store().read())).toBe("invalid_journal");
  await put({ ...saved, updatedAt: NOW + 80, followReturns: [...rows, { ...succeed(third, "done", NOW + 70), targetId: "8009", attemptedAt: NOW + 60 }] });
  expect(await failure(store().read())).toBe("invalid_journal");
});

test("terminal records, identity and timing drift fail; clock rollback fails closed", async () => {
  const intent = planned(await reserve(target("bob", "8001", NOW))).followReturn;
  const drift: readonly FollowReturnEntry[] = [
    { ...succeed(intent, "done", NOW + 10), targetId: "8002" }, { ...succeed(intent, "done", NOW + 10), targetUsername: "robert" },
    { ...succeed(intent, "done", NOW + 10), observedAt: intent.observedAt - 1 }, { ...succeed(intent, "done", NOW + 10), attemptedAt: NOW + 1 },
  ];
  const reserved = await bytes();
  for (const next of drift) expect(await failure(settle(next, NOW + 10))).toBe("history_conflict");
  expect(await bytes()).toBe(reserved);
  await settle(succeed(intent, "done", NOW + 10), NOW + 10);
  const terminal = await bytes();
  for (const next of [succeed(intent, "already", NOW + 10), succeed(intent, "requested", NOW + 10), succeed(intent, "done", NOW + 11), reject(intent, NOW + 10), unknown(intent)]) {
    expect(await failure(settle(next, NOW + 20))).toBe("history_conflict");
  }
  expect(await bytes()).toBe(terminal);
  await rm(file());
  // Rollback: the planner and the store both refuse a clock behind the journal.
  const open = planned(await reserve(target("bob", "8001", NOW + 100))).followReturn;
  expect(evaluateFollowReturn(await store().read(), target("fan", "8002", NOW + 99, NOW + 50))).toEqual({ status: "clock_rollback", retryAt: NOW + 100 });
  await settle(unknown(open), NOW + 200);
  expect(await failure(settle(succeed(open, "done", NOW + 150), NOW + 200))).toBe("clock_rollback");
  const journal = await store().read();
  expect(await failure(locked(s => s.save({ ...journal, updatedAt: NOW + 150 })))).toBe("clock_rollback");
  expect(evaluateFollowReturn(journal, target("fan", "8002", NOW + 199, NOW + 50))).toEqual({ status: "clock_rollback", retryAt: NOW + 200 });
  await settle(succeed(open, "already", NOW + 250), NOW + 250);
  expect((await latest())?.action).toBe("already");
});

test("planner input is validated before any state is read", () => {
  const good = target("bob", "8001", NOW);
  const rejected: readonly FollowReturnInput[] = [
    { ...good, accountId: "abc" }, { ...good, targetId: "08001" }, { ...good, targetId: "" }, { ...good, targetUsername: "bad name" },
    { ...good, targetUsername: "" }, { ...good, observedAt: NOW + 1 }, { ...good, observedAt: -1 }, { ...good, now: 1.5, observedAt: 1 },
  ];
  for (const input of rejected) expect(() => evaluateFollowReturn(EMPTY, input)).toThrow(ReciprocityStateError);
  expect(() => evaluateFollowReturn({ ...EMPTY, accountId: "7002" }, good)).toThrow(ReciprocityStateError);
});

// The write failure is injected by removing directory write permission, which root bypasses (the release runner is root);
// the journal offers no other fault seam, so this one case runs only as an unprivileged user.
test.skipIf(process.getuid?.() === 0)("a failed durable write keeps the unhealthy lock and leaves no new state", async () => {
  const s = store();
  expect(await s.lock()).toBe(true);
  const plan = planned(evaluateFollowReturn(await s.read(), target("bob", "8001", NOW)));
  await chmod(dir, 0o500);
  try {
    expect(await failure(s.save(plan.journal, { cap: plan.limit }))).toBe("io");
    expect(await failure(s.save(plan.journal, { cap: plan.limit }))).toBe("io");
    expect(await failure(s.unlock())).toBe("io");
  } finally { await chmod(dir, 0o700); }
  expect(await store().lock()).toBe(false);
  expect(await Bun.file(file()).exists()).toBe(false);
});
