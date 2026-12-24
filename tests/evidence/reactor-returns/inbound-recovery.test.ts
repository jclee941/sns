import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserActionResult, BrowserCandidate, BrowserResult, CommenterProof, OriginalPostReader, ReactionProof, ThreadsBrowser } from "../../../src/engagement/browser";
import { createReciprocityStore, INBOUND_RECOVERY_BACKOFF } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry, ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { resumableInbound, resumeInbound } from "../../../src/engagement/inbound-recovery";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "demo_acct", ACTOR = "fixture_actor_8", ACCOUNT = "7001", NOW = 1793774557653;
const original = {
  source: "inbound", targetUsername: ACTOR, postId: "18000000000000051", attemptedAt: NOW - 60_000,
  status: "uncertain", actions: { follow: "already", like: "uncertain", repost: "pending" },
} as const;
const candidate = (): BrowserCandidate => ({
  id: original.postId, username: ACTOR, text: "오늘도 스하리 같이 해요",
  permalink: `https://www.threads.com/@${ACTOR}/post/FixturePost10`,
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true,
    replied: false, following: true, liked: true, reposted: false },
});
let dir: string, calls: string[], clock: number;
const store = () => createReciprocityStore(dir, ACCOUNT);
const path = () => join(dir, `reciprocity-${ACCOUNT}.json`);
const bytes = () => readFile(path(), "utf8");
const seed = (entries: readonly ReciprocityEntry[] = [original], extra: object = {}) =>
  writeFile(path(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1, entries, ...extra }) + "\n");
function browser(): ThreadsBrowser {
  const forbidden = (name: string) => async (): Promise<never> => { calls.push(name); throw new Error(`Unexpected ${name}`); };
  const action = (name: "follow" | "like" | "repost") => async (target: BrowserCandidate): Promise<BrowserActionResult> => {
    calls.push(name);
    expect(target.id).toBe(original.postId);
    expect(target.username.toLowerCase()).toBe(ACTOR);
    expect((await store().read()).entries.at(-1)?.actions[name]).toBe("uncertain");
    return { status: "done" };
  };
  return {
    identity: async () => { calls.push("identity"); return { status: "ok", value: OWNER }; },
    latestPost: async actor => {
      calls.push("latest");
      expect(actor).toBe(ACTOR);
      const competing = store();
      expect(await competing.lock()).toBe(false);
      return { status: "ok", value: candidate() };
    },
    follow: action("follow"), like: action("like"), repost: action("repost"),
    discover: forbidden("discover"), inboundAuthors: forbidden("inbound"), replyCards: forbidden("replyCards"),
    commenterProof: forbidden("proof"), incomingComment: forbidden("incoming"), replyToComment: forbidden("replyToComment"),
    activityCards: forbidden("activity"), reactionEvidence: forbidden("reaction"), plan: forbidden("plan"),
    planRepost: forbidden("planRepost"), reply: forbidden("reply"), persistedReply: forbidden("persistedReply"),
    followers: forbidden("followers"), planFollowBack: forbidden("planFollowBack"), followBack: forbidden("followBack"),
    close: async () => {},
  };
}
beforeEach(async () => { dir = await createTempDir("inbound-recovery-"); calls = []; clock = NOW; });
afterEach(async () => { await removeTempDir(dir); });

test("all-interactions recovers exact inbound like as already and sends only its pending repost", async () => {
  await seed();
  const result = await runAllInteractions({
    owner: OWNER, persona: "eunji", queries: ["invitation"], limit: 10, execute: true, invitations: true,
  }, { browser: browser(), store: store(), now: () => clock });
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: {
    ...original, status: "succeeded", actions: { follow: "already", like: "already", repost: "done" }, completedAt: NOW,
  } } });
  expect(calls).toEqual(["identity", "latest", "repost"]);
  expect((await store().read()).entries).toHaveLength(1);
  expect((await store().read()).entries[0]).not.toHaveProperty("comment");
});

const recover = (web = browser(), state: ReciprocityStore = store(), owner: string | undefined = OWNER) =>
  resumeInbound({ browser: web, store: state, owner, now: () => clock });
const withCandidate = (value: BrowserCandidate): ThreadsBrowser => ({
  ...browser(), latestPost: async () => { calls.push("latest"); return { status: "ok", value }; },
});
const withEvidence = (evidence: Partial<NonNullable<BrowserCandidate["evidence"]>>): ThreadsBrowser =>
  withCandidate({ ...candidate(), evidence: { ...candidate().evidence!, ...evidence } });
const effects = () => calls.filter(call => ["follow", "like", "repost"].includes(call));
const proof = (repliedAt = NOW - 100_000): CommenterProof => ({
  commenter: ACTOR, parentId: "5001", parentPermalink: `https://www.threads.com/@${OWNER}/post/Own1`,
  replyId: "6001", replyPermalink: `https://www.threads.com/@${ACTOR}/post/Reply1`,
  repliedAt, observedAt: Math.max(repliedAt, NOW - 70_000),
});
const reaction = (cardAt = NOW - 100_000): ReactionProof => ({
  source: "threads-activity-card", kind: "like", actor: ACTOR, parentId: "5001",
  parentPermalink: `https://www.threads.com/@${OWNER}/post/Own1`,
  cardAt, observedAt: Math.max(cardAt, NOW - 70_000),
});

test("exact stored original recovers uncertain follow after a newer post and dispatches only reserved suffix", async () => {
  const historical = { ...original, postId: "8000", targetUsername: "historical",
    attemptedAt: NOW - 200_000, completedAt: NOW - 100_000, status: "rejected",
    actions: { follow: "done", like: "pending", repost: "pending" } } as const;
  const entry = { ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } } as const;
  await seed([historical, entry]);
  const state = store(), reservations: ReciprocityEntry["actions"][] = [];
  const recoveringStore: ReciprocityStore = { ...state, save: async (journal, policy) => {
    const last = journal.entries.at(-1);
    if (last !== undefined) reservations.push(last.actions);
    await state.save(journal, policy);
  } };
  const ports = {
    browser: withCandidate({ ...candidate(), id: "9999" }), now: () => clock,
    store: recoveringStore,
    originalPost: (async input => {
      calls.push("original");
      expect(input).toEqual({ username: ACTOR, postId: original.postId });
      expect(await store().lock()).toBe(false);
      return { status: "ok", value: candidate() };
    }) satisfies OriginalPostReader,
  };

  const result = await runAllInteractions({
    owner: OWNER, persona: "eunji", queries: ["invitation"], limit: 10, execute: true, invitations: true,
  }, ports);

  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { ...entry,
    status: "succeeded", completedAt: NOW, actions: { follow: "already", like: "done", repost: "done" } } } });
  expect(calls).toEqual(["identity", "original", "like", "repost"]);
  expect(reservations).toEqual([
    { follow: "already", like: "uncertain", repost: "pending" },
    { follow: "already", like: "done", repost: "uncertain" },
    { follow: "already", like: "done", repost: "done" },
  ]);
  expect((await state.read()).entries).toEqual([historical, {
    ...entry, status: "succeeded", completedAt: NOW, actions: { follow: "already", like: "done", repost: "done" },
  }]);
});

test.each([
  ["missing_data", "blocked"], ["browser_error", "blocked"], ["closed", "blocked"],
  ["invalid_input", "blocked"], ["identity_mismatch", "blocked"], ["rate_limit", "blocked"],
] as const)("exact %s stops without latest fallback or any journal/effect change", async (reason, status) => {
  await seed([{ ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } }]);
  const before = await bytes(), blocked = { status: "blocked", reason, detail: "unavailable", retryAt: NOW + 120_000 } as const;
  const ports = { browser: browser(), store: store(), owner: OWNER, now: () => clock,
    originalPost: async (): Promise<BrowserResult<BrowserCandidate>> => { calls.push("original"); return blocked; } };

  const result = await resumeInbound(ports);

  expect(result?.status).toBe(status);
  if (status === "blocked") expect(result).toMatchObject({ stage: "preflight", outcome: blocked });
  expect(await bytes()).toBe(before);
  expect(calls).toEqual(["identity", "original"]);
});

test.each([
  ["different post", { id: "9999" }],
  ["different author", { username: "other" }],
  ["foreign permalink author", { permalink: "https://www.threads.com/@other/post/FixturePost10" }],
  ["missing metadata", { evidence: undefined }],
] as const)("exact %s stays unresolved even when latest could positively settle", async (_name, change) => {
  await seed([{ ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } }]);
  const before = await bytes(), ports = { browser: browser(), store: store(), owner: OWNER, now: () => clock,
    originalPost: async (): Promise<BrowserResult<BrowserCandidate>> => {
      calls.push("original"); return { status: "ok", value: { ...candidate(), ...change } };
    } };

  expect(await resumeInbound(ports)).toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(calls).toEqual(["identity", "original"]);
});

test.each([false, undefined])("exact following %j cannot settle or replay an uncertain follow", async following => {
  await seed([{ ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } }]);
  const before = await bytes(), ports = { browser: browser(), store: store(), owner: OWNER, now: () => clock,
    originalPost: async (): Promise<BrowserResult<BrowserCandidate>> => {
      calls.push("original");
      return { status: "ok", value: { ...candidate(), evidence: {
        publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true,
        replied: false, following, liked: true, reposted: false,
      } } };
    } };

  expect(await resumeInbound(ports)).toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(calls).toEqual(["identity", "original"]);
});

test.each(["proof", "reaction"] as const)("recovery preserves original %s, attempt and prior confirmed values", async kind => {
  const entry: ReciprocityEntry = kind === "proof" ? { ...original, proof: proof() } : { ...original, reaction: reaction() };
  await seed([entry]);
  expect(await recover(withEvidence({ following: false }))).toMatchObject({
    status: "recorded", entry: { ...entry, status: "succeeded",
      actions: { follow: "already", like: "already", repost: "done" } },
  });
  expect(effects()).toEqual(["repost"]);
  expect((await store().read()).entries[0]?.[kind]).toEqual(entry[kind]);
});

test("positive uncertain follow reserves like and repost separately and keeps adapter result already", async () => {
  await seed([{ ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } }]);
  const web = browser(), saves: ReciprocityEntry[] = [], state = store();
  web.like = async () => {
    calls.push("like");
    expect((await store().read()).entries[0]?.actions).toEqual({ follow: "already", like: "uncertain", repost: "pending" });
    return { status: "already" };
  };
  expect(await recover(web, { ...state, save: async (journal, policy) => {
    saves.push(journal.entries.at(-1)!); await state.save(journal, policy);
  } })).toMatchObject({ status: "recorded", entry: { status: "succeeded",
    actions: { follow: "already", like: "already", repost: "done" } } });
  expect(effects()).toEqual(["like", "repost"]);
  expect(saves.map(entry => entry.actions)).toEqual([
    { follow: "already", like: "uncertain", repost: "pending" },
    { follow: "already", like: "already", repost: "uncertain" },
    { follow: "already", like: "already", repost: "done" },
  ]);
});

test("positive uncertain repost completes without any new effect", async () => {
  await seed([{ ...original, actions: { follow: "done", like: "already", repost: "uncertain" } }]);
  expect(await recover(withEvidence({ reposted: true }))).toMatchObject({ status: "recorded", entry: { status: "succeeded",
    actions: { follow: "done", like: "already", repost: "already" }, completedAt: NOW } });
  expect(effects()).toEqual([]);
});

test.each([false, undefined, null])("nonpositive old uncertain flag %j leaves bytes unchanged", async liked => {
  await seed();
  const before = await bytes(), value = candidate();
  // Provider omission/null is deliberately exercised outside the typed adapter promise.
  const web = withCandidate({ ...value, evidence: { ...value.evidence!, liked } } as unknown as BrowserCandidate);
  expect(await recover(web)).toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
});

test.each([
  ["newer original ID", { id: "9999" }],
  ["nonnumeric ID", { id: "not-numeric" }],
  ["different author", { username: "other" }],
  ["foreign permalink author", { permalink: "https://www.threads.com/@other/post/FixturePost10" }],
  ["noncanonical permalink", { permalink: `https://www.threads.com/@${ACTOR}/post/FixturePost10?x=1` }],
  ["missing metadata", { evidence: undefined }],
  ["quote", { evidence: { ...candidate().evidence!, quoted: true } }],
  ["unknown original metadata", { evidence: { ...candidate().evidence!, quoted: undefined } }],
  ["unknown media", { evidence: { ...candidate().evidence!, textOnly: false, mediaType: undefined } }],
  ["invalid timestamp", { evidence: { ...candidate().evidence!, publishedAt: NaN } }],
  ["unsafe content", { text: "https://example.com/advertisement" }],
] as const)("exact association rejects %s without journal changes", async (_name, change) => {
  await seed();
  const before = await bytes();
  expect(await recover(withCandidate({ ...candidate(), ...change } as BrowserCandidate))).toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
});

test("normalized author and known photo metadata remain eligible", async () => {
  await seed();
  const value = candidate();
  expect(await recover(withCandidate({ ...value, username: ACTOR.toUpperCase(),
    evidence: { ...value.evidence!, textOnly: false, mediaType: 1 } }))).toMatchObject({
    status: "recorded", entry: { status: "succeeded" },
  });
});

test.each(["target", "proof", "reaction"] as const)("seven-day boundary remains strict for %s", async kind => {
  for (const offset of [0, 1]) {
    const published = NOW - 7 * 86_400_000 - offset;
    const entry: ReciprocityEntry = kind === "proof" ? { ...original, proof: proof(published) } :
      kind === "reaction" ? { ...original, reaction: reaction(published) } : original;
    await seed([entry]); calls = [];
    const before = await bytes();
    const result = await recover(kind === "target" ? withEvidence({ publishedAt: published }) : browser());
    expect(result?.status).toBe(offset === 0 ? "recorded" : "unresolved");
    if (offset === 1) { expect(await bytes()).toBe(before); expect(effects()).toEqual([]); }
    if (kind === "proof") expect((await store().read()).entries[0]?.proof).toEqual(entry.proof);
    if (kind === "reaction") expect((await store().read()).entries[0]?.reaction).toEqual(entry.reaction);
  }
});

test.each(["target", "proof", "reaction"] as const)("future %s evidence cannot authorize recovery", async kind => {
  const entry = kind === "proof" ? { ...original, proof: proof(NOW + 1) } :
    kind === "reaction" ? { ...original, reaction: reaction(NOW + 1) } : original;
  await seed([entry]);
  const before = await bytes();
  expect(await recover(kind === "target" ? withEvidence({ publishedAt: NOW + 1 }) : browser())).toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
});

test.each(["proof actor", "proof owner", "reaction actor", "reaction owner"] as const)("%s mismatch preserves the reservation", async scenario => {
  const commenter = scenario === "proof actor" ? "other" : ACTOR;
  const entry = scenario.startsWith("proof") ? { ...original, proof: { ...proof(), commenter,
    replyPermalink: `https://www.threads.com/@${commenter}/post/Reply1`,
    parentPermalink: `https://www.threads.com/@${scenario === "proof owner" ? "otherowner" : OWNER}/post/Own1` } } :
    { ...original, reaction: { ...reaction(), actor: scenario === "reaction actor" ? "other" : ACTOR,
      parentPermalink: `https://www.threads.com/@${scenario === "reaction owner" ? "otherowner" : OWNER}/post/Own1` } };
  // A persisted reaction with a different actor is invalid at the store boundary itself.
  if (scenario === "reaction actor") {
    const state: ReciprocityStore = { ...store(), read: async () => ({
      version: 1, accountId: ACCOUNT, updatedAt: NOW - 1, entries: [entry],
    }) };
    await seed();
    const before = await bytes();
    expect(await recover(browser(), state)).toMatchObject({ status: "unresolved" });
    expect(await bytes()).toBe(before);
  } else {
    await seed([entry]);
    const before = await bytes();
    expect(await recover()).toMatchObject({ status: "unresolved" });
    expect(await bytes()).toBe(before);
  }
  expect(effects()).toEqual([]);
});

test.each(["identity", "latest"] as const)("provider wait during %s stays intact with no write or effect", async phase => {
  await seed();
  const before = await bytes(), web = browser();
  const blocked = { status: "blocked", reason: "rate_limit", detail: "provider_wait", retryAt: NOW + 120_000 } as const;
  web[phase === "identity" ? "identity" : "latestPost"] = async () => blocked;
  expect(await recover(web)).toMatchObject({ status: "blocked", stage: "preflight", outcome: blocked });
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
});

test.each(["wrong owner", "missing owner", "latest identity", "missing original"] as const)("%s cannot authorize any write", async reason => {
  await seed();
  const before = await bytes(), web = browser();
  if (reason === "wrong owner") web.identity = async () => ({ status: "ok", value: "other" });
  if (reason === "latest identity" || reason === "missing original") web.latestPost = async () => ({
    status: "blocked", reason: reason === "latest identity" ? "identity_mismatch" : "missing_data", detail: "unverified_original",
  });
  const result = reason === "missing owner" ? await resumeInbound({ browser: web, store: store(), now: () => clock }) : await recover(web);
  expect(result?.status).toBe("blocked");
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
});

test("shape predicate accepts only a single sequential uncertain frontier", () => {
  const states = ["pending", "done", "already", "uncertain"] as const;
  let accepted = 0;
  for (const follow of states) for (const like of states) for (const repost of states) {
    const values = [follow, like, repost], frontier = values.indexOf("uncertain");
    const expected = frontier >= 0 && values.every((value, i) =>
      i < frontier ? value === "done" || value === "already" : i === frontier ? value === "uncertain" : value === "pending");
    const result = resumableInbound({ ...original, actions: { follow, like, repost } });
    expect(result).toBe(expected);
    accepted += Number(result);
  }
  expect(accepted).toBe(7);
  expect(resumableInbound(undefined)).toBe(false);
  expect(resumableInbound({ ...original, source: "discovery" })).toBe(false);
  expect(resumableInbound({ ...original, comment: { status: "uncertain", text: "hello" } })).toBe(false);
  expect(resumableInbound({ ...original, order: "comment-first" })).toBe(false);
  expect(resumableInbound({ proof: proof(), attemptedAt: NOW - 1000, status: "uncertain" })).toBe(false);
});

test.each(["succeeded", "rejected", "intent", "quarantined"] as const)("%s entry is never reopened or rewritten", async status => {
  const actions = { follow: "already", like: "already", repost: "already" } as const;
  const entry: ReciprocityEntry = status === "quarantined" ? original : status === "intent" ?
    { ...original, status, actions: { follow: "pending", like: "pending", repost: "pending" } } :
    { ...original, status, actions, completedAt: NOW - 1 };
  await seed([entry], status === "quarantined" ? { quarantines: [{
    accountId: ACCOUNT, postId: original.postId, targetUsername: ACTOR, attemptedAt: original.attemptedAt, recordedAt: NOW - 1,
  }] } : {});
  const before = await bytes();
  expect(await recover()).toBeNull();
  expect(await bytes()).toBe(before);
  expect(calls).toEqual([]);
});

test("other unresolved records never enter inbound recovery", async () => {
  await seed([], { commentLikes: [{ proof: proof(), attemptedAt: NOW - 60_000, status: "uncertain" }] });
  const before = await bytes();
  expect(await recover()).toBeNull();
  expect(await bytes()).toBe(before);
  expect(calls).toEqual([]);
});

test("a stale snapshot is reread under the lock and cannot overwrite current state", async () => {
  await seed();
  const state = store();
  let currentBytes = "";
  const changed = { ...original, actions: { follow: "already", like: "already", repost: "uncertain" } } as const;
  expect(await recover(browser(), { ...state, lock: async () => {
    await seed([changed]); currentBytes = await bytes(); return state.lock();
  } })).toMatchObject({ status: "unresolved", entry: changed });
  expect(await bytes()).toBe(currentBytes);
  expect(calls).toEqual(["identity"]);
});

test("an older inbound attempt remains recoverable without overwriting a later independent bundle", async () => {
  const entry = { ...original, postId: "9000", targetUsername: "later", attemptedAt: NOW - 2,
    status: "rejected", completedAt: NOW - 1, actions: { follow: "pending", like: "pending", repost: "pending" } } as const;
  await seed([original, entry]);
  const web = browser();
  web.repost = async target => {
    calls.push("repost");
    expect(target.id).toBe(original.postId);
    expect((await store().read()).entries[0]?.actions.repost).toBe("uncertain");
    return { status: "done" };
  };
  expect(await recover(web)).toMatchObject({ status: "recorded", entry: { postId: original.postId, status: "succeeded" } });
  expect((await store().read()).entries[1]).toEqual(entry);
  expect(calls).toEqual(["identity", "latest", "repost"]);
});

test.each(["initial", "lock", "read", "saved"] as const)("clock rollback at %s stops before dispatch", async stage => {
  await seed();
  const before = await bytes(), web = browser(), state = store();
  if (stage === "initial") clock = NOW - 2;
  if (stage === "read") web.latestPost = async () => { clock = NOW - 2; return { status: "ok", value: candidate() }; };
  const wrapped: ReciprocityStore = { ...state,
    lock: async () => { if (stage === "lock") clock = NOW - 2; return state.lock(); },
    save: async (journal, policy) => { await state.save(journal, policy); if (stage === "saved") clock = NOW - 2; },
  };
  expect(await recover(web, wrapped)).toMatchObject({ status: "clock_rollback" });
  expect(effects()).toEqual([]);
  if (stage === "saved") expect((await store().read()).entries[0]?.actions).toEqual({
    follow: "already", like: "already", repost: "uncertain",
  });
  else expect(await bytes()).toBe(before);
});

test("clock rollback after like keeps its receipt and stops before reserved repost", async () => {
  await seed([{ ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } }]);
  const web = browser();
  web.like = async () => { calls.push("like"); clock = NOW - 2; return { status: "done" }; };
  expect(await recover(web)).toMatchObject({ status: "clock_rollback", retryAt: NOW });
  expect(effects()).toEqual(["like"]);
  expect((await store().read()).entries[0]).toMatchObject({ status: "uncertain",
    actions: { follow: "already", like: "done", repost: "uncertain" } });
});

test("an existing account lock produces journal-busy without reading the target", async () => {
  await seed();
  const held = store(), before = await bytes();
  expect(await held.lock()).toBe(true);
  try {
    expect(await recover()).toMatchObject({ status: "blocked", outcome: { status: "wait", reason: "journal_busy" } });
    expect(await bytes()).toBe(before);
    expect(calls).toEqual(["identity"]);
  } finally { await held.unlock(); }
});

test("failed durable save retains the real lock and never invokes an adapter", async () => {
  await seed();
  const state = store(), before = await bytes();
  const id = "00000000-0000-4000-8000-000000000001";
  await mkdir(`${path()}.${id}.tmp`);
  const uuid = spyOn(crypto, "randomUUID").mockReturnValue(id);
  try {
    // The real atomic writer fails opening its exclusive temporary file, after journal validation.
    await expect(recover(browser(), state)).rejects.toThrow();
    expect(effects()).toEqual([]);
    expect(await store().lock()).toBe(false);
    await expect(state.unlock()).rejects.toThrow();
    expect(await bytes()).toBe(before);
  } finally { uuid.mockRestore(); }
});

test.each(["uncertain", "throw"] as const)("newly dispatched %s result is never replayed on restart", async outcome => {
  await seed([{ ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } }]);
  const web = browser();
  web.like = async () => {
    calls.push("like");
    expect((await store().read()).entries[0]?.actions.like).toBe("uncertain");
    if (outcome === "throw") throw new Error("lost result");
    return { status: "uncertain" };
  };
  expect(await recover(web)).toMatchObject({ status: "recorded", entry: { status: "uncertain",
    actions: { follow: "already", like: "uncertain", repost: "pending" } } });
  expect(effects()).toEqual(["like"]);
  const before = await bytes(); calls = [];
  expect(await recover(withEvidence({ liked: false }))).toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
  expect(await recover()).toMatchObject({ status: "recorded", entry: { status: "succeeded",
    actions: { follow: "already", like: "already", repost: "done" } } });
  expect(effects()).toEqual(["repost"]);
});

test("crash after reservation before dispatch cannot replay an absent repost", async () => {
  await seed();
  const state = store();
  await expect(recover(browser(), { ...state, save: async (journal, policy) => {
    await state.save(journal, policy);
    throw new Error("process terminated after reservation");
  } })).rejects.toThrow("process terminated");
  expect(effects()).toEqual([]);
  const persisted = await store().read();
  expect(persisted.entries[0]?.actions).toEqual({ follow: "already", like: "already", repost: "uncertain" });
  // Release only this test's healthy store, modeling orderly process ownership handoff.
  // The production failed-save path deliberately did not delete the lock.
  await state.unlock();
  const before = await bytes();
  expect(await recover()).toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
  expect(await recover(withEvidence({ reposted: true }))).toMatchObject({ status: "recorded",
    entry: { status: "succeeded", actions: { repost: "already" } } });
  expect(effects()).toEqual([]);
});

test("definite refusal rejects only the newly reserved step and is thereafter immutable", async () => {
  await seed([{ ...original, actions: { follow: "uncertain", like: "pending", repost: "pending" } }]);
  const web = browser();
  web.like = async () => { calls.push("like"); return { status: "blocked", reason: "missing_data", detail: "not_allowed" }; };
  expect(await recover(web)).toMatchObject({ status: "recorded", entry: { status: "rejected",
    actions: { follow: "already", like: "pending", repost: "pending" } } });
  const before = await bytes(); calls = [];
  expect(await recover()).toBeNull();
  expect(await bytes()).toBe(before);
  expect(calls).toEqual([]);
});

test("terminal history remains byte-structurally unchanged while the last bundle completes", async () => {
  const historical = { ...original, postId: "8000", targetUsername: "historical",
    attemptedAt: NOW - 200_000, completedAt: NOW - 100_000, status: "rejected",
    actions: { follow: "done", like: "pending", repost: "pending" } } as const;
  await seed([historical, original]);
  const before = JSON.stringify((await store().read()).entries[0]);
  expect(await recover()).toMatchObject({ status: "recorded", entry: { status: "succeeded" } });
  expect(JSON.stringify((await store().read()).entries[0])).toBe(before);
  expect((await store().read()).entries).toHaveLength(2);
});

test.each(["uncertain reset", "confirmed change", "attempt change", "proof change", "duplicate insert", "terminal change"] as const)(
  "store independently rejects %s", async change => {
    const terminal = { ...original, status: "rejected", completedAt: NOW - 1,
      actions: { follow: "already", like: "pending", repost: "pending" } } as const;
    await seed([change === "terminal change" ? terminal : { ...original, proof: proof() }]);
    const before = await bytes(), state = store();
    expect(await state.lock()).toBe(true);
    try {
      const journal = await state.read(), entry = journal.entries[0]!;
      const edited = change === "uncertain reset" ? { ...entry, actions: { ...entry.actions, like: "pending" } } :
        change === "confirmed change" ? { ...entry, actions: { ...entry.actions, follow: "done" } } :
        change === "attempt change" ? { ...entry, attemptedAt: entry.attemptedAt + 1 } :
        change === "proof change" ? { ...entry, proof: { ...proof(), observedAt: NOW - 69_000 } } :
        change === "terminal change" ? { ...entry, actions: { ...entry.actions, repost: "done" } } : entry;
      const entries = change === "duplicate insert" ? [entry, { ...original, postId: "8000", attemptedAt: NOW,
        status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } }] : [edited];
      await expect(state.save({ ...journal, updatedAt: NOW, entries } as typeof journal)).rejects.toThrow();
      expect(await bytes()).toBe(before);
    } finally { await state.unlock(); }
  });

test.each([
  ["no trusted grant", {}, {}, ["run", "--execute", "--browser-only", "--all-interactions"], "paused"],
  ["ambient grant only", {}, { SNS_REACTOR_RETURNS_ENABLED: "true" }, ["run", "--execute", "--browser-only", "--all-interactions"], "paused"],
  ["pause", { SNS_WRITES_PAUSED: "true" }, {}, ["run", "--execute", "--browser-only", "--all-interactions"], "paused"],
  ["restriction", { SNS_WRITES_PAUSED_REASON: "provider_restriction" }, {}, ["run", "--execute", "--browser-only", "--all-interactions"], "paused"],
  ["retry", { SNS_ENGAGEMENT_RETRY_AT: String(NOW + 1000) }, {}, ["run", "--execute", "--browser-only", "--all-interactions"], "wait"],
  ["status", {}, {}, ["status"], "status"],
  ["scope conflict", {}, {}, ["run", "--execute", "--browser-only", "--all-interactions", "--reactors-only"], "error"],
  ["pinned target", {}, {}, ["run", "--execute", "--browser-only", "--all-interactions", "--expect", original.postId], "error"],
] as const)("CLI %s never opens recovery transport or changes bytes", async (name, file, ambient, args, status) => {
  await seed();
  const before = await bytes(), saved = { ...process.env }, log = spyOn(console, "log").mockImplementation(() => {});
  let opened = 0;
  try {
    for (const key of ["SNS_OPERATION_MODE", "SNS_REACTOR_RETURNS_ENABLED", "SNS_WRITES_PAUSED"]) delete process.env[key];
    Object.assign(process.env, ambient);
    await runReciprocityCli(args, {
      environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT,
        ...(name === "no trusted grant" || name === "ambient grant only" ? {} : { SNS_REACTOR_RETURNS_ENABLED: "true" }), ...file }),
      dataDir: dir, now: () => clock, browser: async () => { opened++; return browser(); },
    });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status });
    expect(opened).toBe(0);
    expect(await bytes()).toBe(before);
    expect(calls).toEqual([]);
  } finally { log.mockRestore(); process.env = saved; }
});

test.each(["absent", "provider error"] as const)("all-interactions scopes %s readback without replay", async kind => {
  await seed();
  const before = await bytes(), web = withEvidence({ liked: false });
  if (kind === "provider error") web.latestPost = async () => ({
    status: "blocked", reason: "browser_error", detail: "unavailable",
  });
  web.followers = async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER,
    members: [], pages: 1, complete: true, malformed: 0 } });
  web.activityCards = async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } });
  web.discover = async () => ({ status: "ok", value: [] });
  expect(await runAllInteractions({
    owner: OWNER, persona: "eunji", queries: ["invitation"], limit: 10, execute: true, invitations: true,
  }, { browser: web, store: store(), now: () => clock }))
    .toMatchObject(kind === "provider error" ? { code: 1, value: { status: "blocked" } } :
      { code: 0, value: { status: "deferred", reason: "target_pending" } });
  expect(calls.every(call => call === "identity" || call === "latest")).toBe(true);
  expect(await bytes()).toBe(before);
});

test.each(["dry run", "other scope"] as const)("CLI %s admits an independent reactor without replaying the pending actor", async mode => {
  await seed();
  const before = await bytes(), web = browser(), log = spyOn(console, "log").mockImplementation(() => {});
  const other = { ...candidate(), id: "9001", username: "independent", webActorId: "9002",
    permalink: "https://www.threads.com/@independent/post/Other" };
  web.followers = async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER,
    members: [], pages: 1, complete: true, malformed: 0 } });
  web.activityCards = async () => ({ status: "ok", value: { cards: 1, ignored: [], items: [{
    kind: "like", actor: "independent", parentPath: `/@${OWNER}/post/Own1`, cardAt: NOW - 1000, others: 0,
  }] } });
  web.reactionEvidence = async () => ({ status: "ok", value: { source: "threads-activity-card", kind: "like",
    actor: "independent", parentId: "5001", parentPermalink: `https://www.threads.com/@${OWNER}/post/Own1`, cardAt: NOW - 1000 } });
  web.latestPost = async actor => {
    if (actor === ACTOR) return { status: "ok", value: { ...candidate(), webActorId: "9001" } };
    expect(actor).toBe("independent"); return { status: "ok", value: other };
  };
  web.plan = async () => ({ status: "ok", value: { follow: "ready", like: "ready" } });
  web.planRepost = async () => ({ status: "ok", value: "ready" });
  for (const action of ["follow", "like", "repost"] as const) web[action] = async target => {
    expect(target.id).toBe("9001"); calls.push(action); return { status: "done" };
  };
  try {
    expect(await runReciprocityCli(mode === "dry run" ? ["run", "--browser-only", "--all-interactions"] :
      ["run", "--execute", "--browser-only", "--reactors-only"], {
      environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT,
        SNS_REACTOR_RETURNS_ENABLED: "true", SNS_OPERATION_MODE: "review" }),
      dataDir: dir, now: () => clock, browser: async () => web,
    })).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: mode === "dry run" ? "planned" : "recorded" });
    expect((await store().read()).entries[0]).toEqual(original);
    expect(effects()).toEqual(mode === "dry run" ? [] : ["follow", "like", "repost"]);
    if (mode === "dry run") expect(await bytes()).toBe(before);
  } finally { log.mockRestore(); }
});

test.each([new Error("unexpected read failure"), "unexpected read rejection"])("unexpected pre-dispatch rejection propagates unchanged: %j", async failure => {
  await seed();
  const before = await bytes(), web = browser();
  web.latestPost = async () => { calls.push("latest"); throw failure; };
  const caught = await runAllInteractions({
    owner: OWNER, persona: "eunji", queries: ["invitation"], limit: 10, execute: true, invitations: true,
  }, { browser: web, store: store(), now: () => clock })
    .then(() => undefined, error => error);
  expect(caught).toBe(failure);
  expect(calls).toEqual(["identity", "latest"]);
  expect(await bytes()).toBe(before);
  const state = store();
  expect(await state.lock()).toBe(true);
  await state.unlock();
});

test("non-Error dispatch rejection propagates with its durable reservation intact", async () => {
  await seed();
  const web = browser(), failure = "unexpected dispatch rejection";
  web.repost = async () => { calls.push("repost"); throw failure; };
  expect(await recover(web).then(() => undefined, error => error)).toBe(failure);
  expect(effects()).toEqual(["repost"]);
  expect((await store().read()).entries[0]).toMatchObject({ status: "uncertain",
    actions: { follow: "already", like: "already", repost: "uncertain" } });
  const before = await bytes(); calls = [];
  expect(await recover()).toMatchObject({ status: "unresolved" });
  expect(effects()).toEqual([]);
  expect(await bytes()).toBe(before);
});

test("trusted executed all-interactions permits recovery through the known API access hold only", async () => {
  await seed();
  const saved = { ...process.env }, log = spyOn(console, "log").mockImplementation(() => {});
  let opened = 0, closed = 0;
  try {
    for (const key of ["SNS_OPERATION_MODE", "SNS_REACTOR_RETURNS_ENABLED", "SNS_WRITES_PAUSED"]) delete process.env[key];
    const code = await runReciprocityCli(["run", "--execute", "--browser-only", "--all-interactions"], {
      environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: OWNER, THREADS_USER_ID: ACCOUNT,
        SNS_REACTOR_RETURNS_ENABLED: "true", SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" }),
      dataDir: dir, now: () => clock, browser: async () => {
        opened++;
        return { ...browser(), close: async () => { closed++; } };
      },
    });
    expect(code).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: "recorded", entry: { status: "succeeded" } });
    expect(opened).toBe(1);
    expect(closed).toBe(1);
    expect(effects()).toEqual(["repost"]);
  } finally { log.mockRestore(); process.env = saved; }
});

const adVideo = (): BrowserCandidate => ({ ...candidate(), text: "https://example.com/advertisement 광고 coupang link",
  evidence: { ...candidate().evidence!, textOnly: false, mediaType: 2 } });

test.each(["proof", "reaction"] as const)("verified %s cannot resume an unrelated ad/URL video original", async kind => {
  const entry: ReciprocityEntry = kind === "proof" ? { ...original, proof: proof() } : { ...original, reaction: reaction() };
  await seed([entry]);
  const result = await resumeInbound({ browser: withCandidate(adVideo()), store: store(), owner: OWNER, now: () => clock });
  expect(result).toEqual({ status: "unresolved", entry });
  expect((await store().read()).entries).toEqual([entry]);
  expect(effects()).toEqual([]);
});

test.each([
  ["expired proof", { ...original, proof: proof(NOW - 7 * 86_400_000 - 1) }],
  ["expired reaction", { ...original, reaction: reaction(NOW - 7 * 86_400_000 - 1) }],
  ["wrong proof commenter", { ...original, proof: { ...proof(), commenter: "other",
    replyPermalink: "https://www.threads.com/@other/post/Reply1" } }],
  ["no proof or reaction", original],
] as const)("%s keeps an ad/URL video original unresolved without writes or effects", async (_name, entry) => {
  await seed([entry as ReciprocityEntry]);
  const before = await bytes();
  expect(await resumeInbound({ browser: withCandidate(adVideo()), store: store(), owner: OWNER, now: () => clock }))
    .toMatchObject({ status: "unresolved" });
  expect(await bytes()).toBe(before);
  expect(effects()).toEqual([]);
});

test.each(["native_read_navigation", "native_read_post_association", "native_read_provider_rejected"])(
  "target-scoped %s defers only the pending actor and permits an independent return", async detail => {
    const pending = { ...original, targetWebId: "8001" };
    await seed([pending]);
    const web = browser(), other = { ...candidate(), id: "9001", username: "independent", webActorId: "9002",
      permalink: "https://www.threads.com/@independent/post/Other" };
    web.followers = async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER,
      members: [], pages: 1, complete: true, malformed: 0 } });
    web.activityCards = async () => ({ status: "ok", value: { cards: 1, ignored: [], items: [{
      kind: "like", actor: "independent", parentPath: `/@${OWNER}/post/Own1`, cardAt: NOW - 1000, others: 0,
    }] } });
    web.reactionEvidence = async () => ({ status: "ok", value: { source: "threads-activity-card", kind: "like",
      actor: "independent", parentId: "5001", parentPermalink: `https://www.threads.com/@${OWNER}/post/Own1`, cardAt: NOW - 1000 } });
    web.latestPost = async actor => {
      expect(actor).toBe("independent"); return { status: "ok", value: other };
    };
    web.plan = async () => ({ status: "ok", value: { follow: "ready", like: "ready" } });
    web.planRepost = async () => ({ status: "ok", value: "ready" });
    for (const action of ["follow", "like", "repost"] as const) web[action] = async target => {
      expect(target.id).toBe(other.id); calls.push(action); return { status: "done" };
    };
    const result = await runAllInteractions({
      owner: OWNER, persona: "eunji", queries: [], limit: 10, execute: true, invitations: false,
    }, { browser: web, store: store(), now: () => clock, originalPost: async input => {
      expect(input.postId).toBe(pending.postId);
      return { status: "blocked", reason: detail === "native_read_provider_rejected" ? "browser_error" : "missing_data", detail, nativeScope: "target" };
    } });
    expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: { postId: other.id, status: "succeeded" },
      pending: [pending] } });
    const persisted = await store().read();
    expect(persisted.entries[0]).toEqual(pending);
    expect(persisted.inboundRecoveryDeferrals).toEqual([{ postId: pending.postId, attemptedAt: pending.attemptedAt,
      targetUsername: ACTOR, failedAt: NOW, failures: 1, retryAt: NOW + INBOUND_RECOVERY_BACKOFF[0] }]);
    expect(effects()).toEqual(["follow", "like", "repost"]);
  },
);

test("inbound read backoff survives store recreation, doubles on expiry and caps at seven days", async () => {
  await seed();
  let reads = 0;
  const recoverMissing = () => resumeInbound({ browser: browser(), store: store(), owner: OWNER, now: () => clock,
    originalPost: async () => {
      reads++;
      return { status: "blocked", reason: "missing_data", detail: "native_read_navigation", nativeScope: "target" };
    } });
  for (let attempt = 0; attempt < INBOUND_RECOVERY_BACKOFF.length + 2; attempt++) {
    expect(await recoverMissing()).toMatchObject({ status: "unresolved", entry: original });
    const state = await store().read(), history = state.inboundRecoveryDeferrals!;
    const last = history.at(-1)!;
    expect(history).toHaveLength(attempt + 1);
    expect(last).toEqual({ postId: original.postId, attemptedAt: original.attemptedAt, targetUsername: ACTOR,
      failedAt: clock, failures: Math.min(attempt + 1, INBOUND_RECOVERY_BACKOFF.length),
      retryAt: clock + INBOUND_RECOVERY_BACKOFF[Math.min(attempt, INBOUND_RECOVERY_BACKOFF.length - 1)]! });
    expect(reads).toBe(attempt + 1);
    const before = await bytes();
    clock = last.retryAt - 1;
    expect(await recoverMissing()).toMatchObject({ status: "unresolved", entry: original });
    expect(reads).toBe(attempt + 1);
    expect(await bytes()).toBe(before);
    clock = last.retryAt;
  }
  expect((await store().read()).entries).toEqual([original]);
  expect(effects()).toEqual([]);
});

test.each([
  { reason: "missing_data", detail: "native_read_navigation", nativeScope: "instance" },
  { reason: "identity_mismatch", detail: "account_changed", nativeScope: "target" },
  { reason: "rate_limit", detail: "provider_wait", nativeScope: "target" },
  { reason: "closed", detail: "page_closed", nativeScope: "target" },
  { reason: "browser_error", detail: "session_failed", nativeScope: "instance" },
  { reason: "browser_error", detail: "native_read_provider_rejected", nativeScope: "instance" },
] as const)("global $reason/$nativeScope failure still stops before unrelated work", async failure => {
  await seed();
  const before = await bytes();
  expect(await runAllInteractions({
    owner: OWNER, persona: "eunji", queries: [], limit: 10, execute: true, invitations: false,
  }, { browser: browser(), store: store(), now: () => clock, originalPost: async () => ({ status: "blocked", ...failure }) }))
    .toMatchObject({ code: 1, value: { status: "blocked", outcome: failure } });
  expect(await bytes()).toBe(before);
  expect(calls).toEqual(["identity"]);
});

test("backoff write failure remains a global stop and retains account ownership", async () => {
  await seed();
  const before = await bytes(), state = store();
  await expect(resumeInbound({ browser: browser(), store: { ...state, save: async () => { throw new Error("durable write failed"); } },
    owner: OWNER, now: () => clock, originalPost: async () => ({
      status: "blocked", reason: "missing_data", detail: "native_read_navigation", nativeScope: "target",
    }) })).rejects.toThrow("durable write failed");
  expect(await bytes()).toBe(before);
  expect(await store().lock()).toBe(false);
  expect(effects()).toEqual([]);
  await state.unlock();
});

test("inbound backoff history cannot be removed, rewritten or used to reset an uncertain effect", async () => {
  await seed();
  await resumeInbound({ browser: browser(), store: store(), owner: OWNER, now: () => clock, originalPost: async () => ({
    status: "blocked", reason: "missing_data", detail: "native_read_navigation", nativeScope: "target",
  }) });
  const before = await bytes(), state = store(), journal = await state.read();
  expect(await state.lock()).toBe(true);
  try {
    await expect(state.save({ ...journal, inboundRecoveryDeferrals: [] })).rejects.toThrow();
    await expect(state.save({ ...journal, inboundRecoveryDeferrals: journal.inboundRecoveryDeferrals!.map(row =>
      ({ ...row, failedAt: row.failedAt + 1, retryAt: row.retryAt + 1 })) })).rejects.toThrow();
    await expect(state.save({ ...journal, entries: [{ ...original, actions: { ...original.actions, like: "pending" } }] }))
      .rejects.toThrow();
    expect(await bytes()).toBe(before);
  } finally { await state.unlock(); }
});
