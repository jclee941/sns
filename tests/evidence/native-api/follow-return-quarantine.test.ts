import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createReciprocityStore, DAY_MS, evaluateAcknowledgement, evaluateCommentLike, evaluateFollowReturn,
  evaluateFollowReturnQuarantine, evaluateReciprocity, handledActors, ReciprocityStateError, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityJournal, ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { followQuarantineReceipt } from "../../../src/engagement/reciprocity-quarantine";
import { runFollowReturnQuarantineCli } from "../../../src/engagement/follow-return-quarantine-cli";
import { executeFollowReturn, planBrowserReciprocity } from "../../../src/engagement/reciprocity-browser";
import type { ThreadsBrowser } from "../../../src/engagement/browser";
import { runFollowerOnly } from "../../../src/engagement/reciprocity-browser-run";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const accountId = "7001", targetId = "10000000091", attemptedAt = 1793840638042, now = attemptedAt + 1000;
const original = { source: "owner-followers", targetUsername: "fixture_actor_9", targetId, followedBy: true,
  observedAt: attemptedAt - 10, attemptedAt, status: "uncertain", action: "uncertain" } as const;
const receipt = { accountId, targetId, targetUsername: original.targetUsername, attemptedAt, recordedAt: now };
const seed: ReciprocityJournal = { version: 1, accountId, updatedAt: attemptedAt, entries: [], followReturns: [original] };
const selection = ["--expect", targetId, "--attempted-at", String(attemptedAt)];
const input = (name = "other", id = "9001", at = now) =>
  ({ accountId, targetUsername: name, targetId: id, followedBy: true as const, observedAt: at, now: at });
const bundle = (name = "other", at = now) =>
  ({ accountId, source: "inbound" as const, targetUsername: name, postId: "8001", now: at, cap: null });
const proof = (name = "other", at = now) => ({ commenter: name, parentId: "501", parentPermalink: "https://www.threads.com/@demo_acct/post/Own",
  replyId: "601", replyPermalink: `https://www.threads.com/@${name}/post/Reply`, repliedAt: at - 1, observedAt: at });

async function fixture(state: object = seed, env: object = {}) {
  const dir = await createTempDir("follow-quarantine-");
  onTestFinished(() => removeTempDir(dir));
  const file = join(dir, `reciprocity-${accountId}.json`), envPath = join(dir, "runtime.env");
  const put = (value: object) => Bun.write(file, JSON.stringify(value) + "\n");
  await put(state);
  await Bun.write(envPath, Object.entries({ SNS_PERSONA: "eunji", THREADS_USERNAME: "demo_acct", THREADS_USER_ID: accountId,
    SNS_OPERATION_MODE: "review", SNS_WRITES_PAUSED: "true", SNS_WRITES_PAUSED_REASON: "provider_hold",
    SNS_WEB_RETRY_AT: String(now + DAY_MS), SNS_BROWSER_ACCOUNT_ID: "100", ...env }).map(([k, v]) => `${k}=${v}`).join("\n"));
  const output: unknown[] = [], log = spyOn(console, "log").mockImplementation(text => output.push(JSON.parse(String(text))));
  onTestFinished(() => log.mockRestore());
  const store = createReciprocityStore(dir, accountId);
  const bytes = () => readFile(file, "utf8");
  const cli = (args = selection, clock = () => now) => runFollowReturnQuarantineCli(args, { envPath, dataDir: dir, now: clock });
  return { dir, file, envPath, put, output, store, bytes, cli };
}
async function locked(store: ReciprocityStore, run: () => Promise<void>) {
  expect(await store.lock()).toBe(true);
  try { await run(); } finally { await store.unlock(); }
}
async function reason(run: Promise<unknown>) {
  return run.then(() => "no_error", error => error instanceof ReciprocityStateError ? error.reason : String(error));
}
async function quarantine(f: Awaited<ReturnType<typeof fixture>>) {
  expect(await f.cli([...selection, "--execute"])).toBe(0);
  return f.store.read();
}

test("pure helper plans only the exact receipt without mutation or writes, then returns the existing receipt", async () => {
  const f = await fixture(), journal = await f.store.read(), before = await f.bytes(), snapshot = JSON.stringify(journal);
  const plan = evaluateFollowReturnQuarantine(journal, { accountId, expected: original, now });
  expect(plan.status).toBe("planned");
  if (plan.status !== "planned") throw new Error("plan");
  expect(plan.quarantine).toEqual(receipt);
  expect(plan.entry).toEqual(original);
  expect(plan.journal).toEqual({ ...journal, updatedAt: now, followQuarantines: [receipt] });
  expect(JSON.stringify(journal)).toBe(snapshot);
  expect(await f.bytes()).toBe(before);
  expect(evaluateFollowReturnQuarantine(plan.journal, { accountId, expected: original, now: now + 1 }))
    .toEqual({ status: "recorded", quarantine: receipt, entry: original });
  await locked(f.store, () => f.store.save(plan.journal));
  expect(await f.store.read()).toEqual(plan.journal);
});

test("pure helper rejects stale exact records, foreign accounts and malformed journal receipts", () => {
  for (const expected of [{ ...original, targetId: "9000" }, { ...original, targetUsername: "renamed" },
    { ...original, attemptedAt: attemptedAt + 1 }, { ...original, observedAt: attemptedAt - 1 }]) {
    expect(() => evaluateFollowReturnQuarantine(seed, { accountId, expected, now })).toThrow("history_conflict");
  }
  expect(() => evaluateFollowReturnQuarantine(seed, { accountId: "7002", expected: original, now })).toThrow("account_mismatch");
  expect(() => evaluateFollowReturnQuarantine({ ...seed, updatedAt: now, followQuarantines: [{ ...receipt, accountId: "7002" }] },
    { accountId, expected: original, now })).toThrow("invalid_journal");
  expect(() => evaluateFollowReturnQuarantine(seed, { accountId, expected: { ...original, status: "intent", action: "pending" }, now }))
    .toThrow("invalid_input");
  expect(() => evaluateFollowReturnQuarantine({ ...seed,
    followReturns: [{ ...original, status: "succeeded", action: "already", completedAt: attemptedAt }] },
    { accountId, expected: original, now })).toThrow("history_conflict");
});

test("pure helper honors the clock even for an already recorded selection", () => {
  expect(evaluateFollowReturnQuarantine(seed, { accountId, expected: original, now: attemptedAt - 1 }))
    .toEqual({ status: "clock_rollback", retryAt: attemptedAt });
  expect(evaluateFollowReturnQuarantine({ ...seed, updatedAt: now, followQuarantines: [receipt] },
    { accountId, expected: original, now: now - 1 })).toEqual({ status: "clock_rollback", retryAt: now });
  for (const clock of [NaN, Infinity, -1, now + 0.5, Number.MAX_SAFE_INTEGER]) {
    expect(() => evaluateFollowReturnQuarantine(seed, { accountId, expected: original, now: clock })).toThrow("invalid_input");
  }
});

test("dry-run and exact idempotent execution preserve unknown bytes, holds and unrelated files without network", async () => {
  const f = await fixture(), before = await f.bytes(), runtime = await readFile(f.envPath, "utf8");
  const network = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network"));
  onTestFinished(() => network.mockRestore());
  await Bun.write(join(f.dir, "unrelated.json"), '{"keep":true}\n');
  expect(await f.cli()).toBe(0);
  expect(f.output.at(-1)).toEqual({ status: "quarantine_planned", accountNamespace: "app", quarantine: receipt, entry: original });
  expect(await f.bytes()).toBe(before);
  expect(await readdir(f.dir)).not.toContain(`reciprocity-${accountId}.json.lock`);
  const journal = await quarantine(f);
  expect(journal.followReturns).toEqual([original]);
  expect(journal.followQuarantines).toEqual([receipt]);
  expect(journal.followReturns?.[0]?.status).toBe("uncertain");
  expect(unresolvedRecord(journal)).toBeUndefined();
  const recorded = await f.bytes();
  expect(await f.cli([...selection, "--execute"], () => now + 10)).toBe(0);
  expect(await f.cli(selection, () => now + 10)).toBe(0);
  expect(f.output.at(-1)).toMatchObject({ status: "quarantine_recorded", quarantine: receipt, entry: original });
  expect(await f.bytes()).toBe(recorded);
  expect(await readFile(f.envPath, "utf8")).toBe(runtime);
  expect(await readFile(join(f.dir, "unrelated.json"), "utf8")).toBe('{"keep":true}\n');
  expect(network).not.toHaveBeenCalled();
});

test("old journal absence and serialized field order survive read and save", async () => {
  const f = await fixture();
  const parsed = await f.store.read();
  expect("followQuarantines" in parsed).toBe(false);
  const before = await f.bytes();
  await locked(f.store, () => f.store.save(parsed));
  expect(await f.bytes()).toBe(before);
  const empty = { version: 1, accountId, updatedAt: 0, entries: [] } as const;
  await f.put(empty);
  await locked(f.store, async () => { await f.store.save(await f.store.read()); });
  expect(await f.bytes()).toBe(JSON.stringify(empty) + "\n");
});

test("same ID after rename and same handle with a new ID skip without any provider preflight or effect", async () => {
  const f = await fixture(), journal = await quarantine(f), before = await f.bytes();
  const calls: string[] = [];
  const forbidden = async () => { calls.push("effect"); throw new Error("unexpected provider call"); };
  const browser = { followers: forbidden, planFollowBack: forbidden, followBack: forbidden, plan: forbidden,
    planRepost: forbidden } as unknown as ThreadsBrowser;
  for (const target of [input(original.targetUsername, targetId), input("renamed", targetId),
    input(original.targetUsername.toUpperCase(), "9002")]) {
    expect(evaluateFollowReturn(journal, target)).toEqual({ status: "duplicate", reason: "follow_return", followReturn: original });
    expect(await executeFollowReturn({ id: target.targetId, username: target.targetUsername, observedAt: now },
      { browser, store: f.store, now: () => now })).toEqual({ status: "duplicate", reason: "follow_return", followReturn: original });
  }
  expect(evaluateReciprocity(journal, bundle(original.targetUsername))).toEqual({ status: "unresolved", entry: original });
  expect(await planBrowserReciprocity({ source: "inbound", username: original.targetUsername, id: "8001",
    text: "invitation", permalink: `https://www.threads.com/@${original.targetUsername}/post/Post` },
    { browser, store: f.store, now: () => now })).toEqual({ status: "unresolved", entry: original });
  expect(handledActors(journal).has(original.targetUsername)).toBe(true);
  expect(calls).toEqual([]);
  expect(await f.bytes()).toBe(before);
});

test("follower scanning skips a renamed quarantined ID and reaches unrelated unlimited work", async () => {
  const f = await fixture();
  await quarantine(f);
  const calls: string[] = [];
  const browser = {
    followers: async () => ({ status: "ok", value: { ownerUsername: "demo_acct", pages: 1, complete: true, malformed: 0,
      members: [{ id: targetId, username: "renamed" }, { id: "9001", username: "other" }].map(member =>
        ({ ...member, relation: { followedBy: true, following: false, outgoingRequest: false } })) } }),
    planFollowBack: async (target: { id: string }) => { calls.push(target.id); return { status: "ok", value: "ready" }; },
    followBack: async () => { throw new Error("dry run effect"); },
  } as unknown as ThreadsBrowser;
  const result = await runFollowerOnly({ owner: "demo_acct", limit: 5, execute: false },
    { browser, store: f.store, now: () => now });
  expect(result).toMatchObject({ code: 0, value: { status: "follow_back_planned", target: { id: "9001" }, limit: null } });
  expect(calls).toEqual(["9001"]);
});

test.each(["follow", "bundle", "acknowledgement", "like"] as const)(
  "unrelated %s reserves while same-target overlap stays blocked and a third actor remains admissible", async kind => {
    const f = await fixture(), journal = await quarantine(f);
    const plan = kind === "follow" ? evaluateFollowReturn(journal, input()) :
      kind === "bundle" ? evaluateReciprocity(journal, bundle()) :
      kind === "like" ? evaluateCommentLike(journal, { accountId, proof: proof(), now }) :
      evaluateAcknowledgement(journal, { accountId, proof: proof(), incomingText: "hello", text: "thanks", now });
    expect(plan.status).toBe("planned");
    if (plan.status !== "planned") throw new Error("admission");
    await locked(f.store, () => f.store.save(plan.journal, { cap: null }));
    const saved = await f.store.read();
    expect(saved.followQuarantines).toEqual([receipt]);
    expect(saved.followReturns?.[0]).toEqual(original);
    expect(unresolvedRecord(saved)?.attemptedAt).toBe(now);
    expect(evaluateFollowReturn(saved, input("other", "9002", now + 1)).status).toBe("unresolved");
    expect(evaluateReciprocity(saved, { ...bundle("other", now + 1), postId: "8003" }).status).toBe("unresolved");
    expect(evaluateFollowReturn(saved, input("third", "9003", now + 1)).status).toBe("planned");
    expect(evaluateReciprocity(saved, { ...bundle("third", now + 1), postId: "8003" }).status).toBe("planned");
  });

test("unlimited admission stays unlimited after quarantine across many unrelated followers", async () => {
  const f = await fixture();
  await quarantine(f);
  await locked(f.store, async () => {
    for (let index = 0; index < 8; index++) {
      const plan = evaluateFollowReturn(await f.store.read(), input(`other${index}`, String(9000 + index), now + index));
      if (plan.status !== "planned") throw new Error(plan.status);
      expect(plan.limit).toBeNull();
      await f.store.save(plan.journal);
      await f.store.save({ ...plan.journal, followReturns: [...plan.journal.followReturns!.slice(0, -1),
        { ...plan.followReturn, status: "succeeded", action: "requested", completedAt: now + index }] });
    }
  });
  expect((await f.store.read()).followReturns).toHaveLength(9);
});

test("strict parsing refuses malformed, foreign, duplicate and inexact receipts", async () => {
  const f = await fixture();
  const invalid = [null, {}, [], [null], [{}], [receipt, receipt], [{ ...receipt, extra: true }],
    [{ ...receipt, accountId: "7002" }], [{ ...receipt, targetId: "9000" }], [{ ...receipt, targetUsername: "renamed" }],
    [{ ...receipt, attemptedAt: attemptedAt + 1 }], [{ ...receipt, recordedAt: attemptedAt - 1 }],
    [{ ...receipt, recordedAt: now + 1 }], [{ ...receipt, attemptedAt: -1 }],
    [{ ...receipt, recordedAt: now - 0.5 }], [{ ...receipt, recordedAt: Number.MAX_SAFE_INTEGER }],
    [{ ...receipt, attemptedAt: String(attemptedAt) }]];
  for (const followQuarantines of invalid) {
    await f.put({ ...seed, updatedAt: now, followQuarantines });
    expect(await reason(f.store.read())).toBe("invalid_journal");
  }
  for (const follow of [
    { ...original, status: "intent", action: "pending" },
    { ...original, status: "rejected", action: "pending", completedAt: now },
    { ...original, status: "succeeded", action: "already", completedAt: now },
  ]) {
    await f.put({ ...seed, updatedAt: now, followReturns: [follow], followQuarantines: [receipt] });
    expect(await reason(f.store.read())).toBe("invalid_journal");
  }
  await f.put({ version: 1, accountId, updatedAt: now, entries: [], followQuarantines: [receipt] });
  expect(await reason(f.store.read())).toBe("invalid_journal");
});

test("reservation history cannot overlap the quarantined actor before release while independent intervals remain legal", async () => {
  const f = await fixture();
  for (const at of [attemptedAt, now - 1]) {
    const later = { ...original, targetId: "9001", observedAt: at, attemptedAt: at,
      status: "intent", action: "pending" } as const;
    await f.put({ ...seed, updatedAt: now, followReturns: [original, later], followQuarantines: [receipt] });
    expect(await reason(f.store.read())).toBe("invalid_journal");
    await f.put({ ...seed, updatedAt: now, entries: [{ source: "inbound", targetUsername: original.targetUsername, postId: "8001",
      attemptedAt: at, status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } }],
      followQuarantines: [receipt] });
    expect(await reason(f.store.read())).toBe("invalid_journal");
    await f.put({ ...seed, updatedAt: now, followReturns: [original, { ...later, targetUsername: "other" }], followQuarantines: [receipt] });
    expect((await f.store.read()).followReturns).toEqual([original, { ...later, targetUsername: "other" }]);
  }
});

test("the receipt and selected follow remain immutable, including positive reconciliation", async () => {
  const f = await fixture(), journal = await quarantine(f), before = await f.bytes();
  const { followQuarantines: _removed, ...without } = journal;
  await locked(f.store, async () => {
    for (const next of [without, { ...journal, followQuarantines: [{ ...receipt, recordedAt: now - 1 }] },
      { ...journal, followReturns: [{ ...original, observedAt: attemptedAt - 5 }] },
      { ...journal, followReturns: [] },
      { ...journal, followReturns: [{ ...original, status: "succeeded" as const, action: "already" as const, completedAt: now }] }]) {
      expect(await reason(f.store.save(next))).not.toBe("no_error");
    }
  });
  expect(await f.bytes()).toBe(before);
  expect(followQuarantineReceipt(journal, { ...original, attemptedAt: attemptedAt - 1 })).toBeUndefined();
  expect(unresolvedRecord({ ...journal, followReturns: [{ ...original, attemptedAt: attemptedAt + 1 }] }))
    .toMatchObject({ attemptedAt: attemptedAt + 1 });
});

test("quarantine append cannot add a reservation or change any other journal collection", async () => {
  const f = await fixture(), before = await f.bytes();
  await locked(f.store, async () => {
    const journal = await f.store.read(), next = { ...journal, updatedAt: now, followQuarantines: [receipt] };
    for (const change of [{ acknowledgements: [] }, { commentLikes: [] }, { commentObservations: [] },
      { entries: [{ source: "inbound" as const, targetUsername: "other", postId: "8001", attemptedAt: now,
        status: "intent" as const, actions: { follow: "pending" as const, like: "pending" as const, repost: "pending" as const } }] },
      { followReturns: [original, { ...original, targetId: "9001", targetUsername: "other", attemptedAt: now,
        status: "intent" as const, action: "pending" as const }] }]) {
      expect(await reason(f.store.save({ ...next, ...change }, { cap: null }))).toBe("history_conflict");
    }
    expect(await reason(f.store.save({ ...next, updatedAt: now + 1 }))).toBe("history_conflict");
  });
  expect(await f.bytes()).toBe(before);
});

test("prior bundle quarantines, replies, likes and observations survive the single follow receipt append", async () => {
  const oldBundle = { source: "inbound", targetUsername: "prior", postId: "8000", attemptedAt: attemptedAt - 100,
    status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } } as const;
  const oldReceipt = { accountId, postId: oldBundle.postId, targetUsername: oldBundle.targetUsername,
    attemptedAt: oldBundle.attemptedAt, recordedAt: attemptedAt - 90 };
  const oldProof = proof("prior", attemptedAt - 80);
  const state: ReciprocityJournal = { ...seed, entries: [oldBundle], quarantines: [oldReceipt],
    acknowledgements: [{ targetUsername: "prior", proof: oldProof, incomingText: "hello", attemptedAt: attemptedAt - 80,
      status: "rejected", completedAt: attemptedAt - 70, comment: { status: "pending", text: "thanks" } }],
    commentLikes: [{ proof: oldProof, attemptedAt: attemptedAt - 60, status: "succeeded", completedAt: attemptedAt - 50, result: "done" }],
    commentObservations: [{ proof: { ...oldProof, observedAt: attemptedAt - 40 }, body: "ordinary comment", cardAt: attemptedAt - 50 }] };
  const f = await fixture(state), before = await f.store.read(), after = await quarantine(f);
  expect(after).toEqual({ ...before, updatedAt: now, followQuarantines: [receipt] });
});

test("a second exact quarantine appends in order while all earlier receipts remain unchanged", async () => {
  const f = await fixture();
  await quarantine(f);
  const at = now + 1;
  await locked(f.store, async () => {
    const plan = evaluateFollowReturn(await f.store.read(), input("other", "9001", at));
    if (plan.status !== "planned") throw new Error("admission");
    await f.store.save(plan.journal);
    await f.store.save({ ...plan.journal, followReturns: [original, { ...plan.followReturn, status: "uncertain", action: "uncertain" }] });
  });
  expect(await f.cli(["--expect", "9001", "--attempted-at", String(at), "--execute"], () => at + 1)).toBe(0);
  const journal = await f.store.read();
  expect(journal.followQuarantines).toEqual([receipt, { accountId, targetId: "9001", targetUsername: "other",
    attemptedAt: at, recordedAt: at + 1 }]);
  expect(unresolvedRecord(journal)).toBeUndefined();
  await f.put({ ...journal, followQuarantines: [...journal.followQuarantines!].reverse() });
  expect(await reason(f.store.read())).toBe("invalid_journal");
});

test.each([
  [], ["--expect", targetId], ["--attempted-at", String(attemptedAt)],
  ["--expect", "0", "--attempted-at", String(attemptedAt)],
  ["--expect", "9000", "--attempted-at", String(attemptedAt)],
  ["--expect", targetId, "--attempted-at", String(attemptedAt + 1)],
  ["--expect", targetId, "--attempted-at", "-1"],
  ["--expect", targetId, "--attempted-at", "1.1"],
  ["--expect", targetId, "--attempted-at", "1e12"],
  ["--expect", targetId, "--attempted-at", "01793840638042"],
  [...selection, "--expect", targetId], [...selection, "--execute", "--execute"],
  [...selection, "--native-api"], [...selection, "quarantine"],
].map(args => [args]))("CLI rejects ambiguous or invalid selectors without writing: %j", async args => {
  const f = await fixture(), before = await f.bytes();
  expect(await f.cli(args)).toBe(1);
  expect(await f.bytes()).toBe(before);
});

test("clock rollback and invalid clock leave bytes unchanged and release only the owned lock", async () => {
  const f = await fixture(), before = await f.bytes();
  for (const time of [attemptedAt - 1, NaN, Infinity, now + 0.5]) {
    expect(await f.cli([...selection, "--execute"], () => time)).toBe(1);
    expect(await f.bytes()).toBe(before);
    expect(await f.store.lock()).toBe(true);
    await f.store.unlock();
  }
  await quarantine(f);
  const recorded = await f.bytes();
  expect(await f.cli([...selection, "--execute"], () => now - 1)).toBe(1);
  expect(await f.bytes()).toBe(recorded);
});

test("dry run needs no lock while execute respects an existing lock without reclaiming it", async () => {
  const f = await fixture(), before = await f.bytes();
  expect(await f.store.lock()).toBe(true);
  try {
    expect(await f.cli()).toBe(0);
    expect(await f.cli([...selection, "--execute"])).toBe(1);
    expect(f.output.at(-1)).toEqual({ status: "busy" });
    expect(await readdir(f.dir)).toContain(`reciprocity-${accountId}.json.lock`);
  } finally { await f.store.unlock(); }
  expect(await f.bytes()).toBe(before);
});

test.each([
  { SNS_PERSONA: "jieun", SNS_JIEUN_THREADS_USERNAME: "other", THREADS_USERNAME: "other" },
  { THREADS_USERNAME: "other" }, { THREADS_USER_ID: "7002" }, { SNS_ACCOUNT_NAMESPACE: "browser" },
])("CLI refuses foreign or invalid runtime binding: %j", async env => {
  const f = await fixture(seed, env), before = await f.bytes();
  expect(await f.cli([...selection, "--execute"])).toBe(1);
  expect(await f.bytes()).toBe(before);
  expect(await readdir(f.dir)).toEqual(expect.arrayContaining(["runtime.env", `reciprocity-${accountId}.json`]));
  expect((await readdir(f.dir)).some(name => name.endsWith(".lock"))).toBe(false);
});
