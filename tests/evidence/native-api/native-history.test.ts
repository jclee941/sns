import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createReciprocityStore, evaluateAcknowledgement, evaluateCommentLike, evaluateFollowReturn, evaluateReciprocity, unresolvedRecord } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { likeIncomingComment, replyToIncomingComment } from "../../../src/engagement/reciprocity-responses";
import { runReciprocityCli } from "../../../src/engagement/reciprocity-cli";
import { needs } from "../../../src/engagement/incoming-candidates";
import { assertNativeBinding } from "../../../src/engagement/native-history";
import type { NativeHistory } from "../../../src/engagement/native-history";
import { runIncomingComments } from "../../../src/engagement/incoming-comments";
import { runIncomingCommentsCommand } from "../../../src/engagement/incoming-cli";
import { createDiscoveryStore } from "../../../src/engagement/incoming-discovery";
import type { OfficialIncoming } from "../../../src/engagement/official-incoming";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const accountId = "7001", owner = "demo_acct", now = 2_000;
const url = (actor: string, code: string) => `https://www.threads.com/@${actor}/post/${code}`;
const proof = { commenter: "prior_actor", parentId: "5001", parentPermalink: url(owner, "Parent"),
  replyId: "6001", replyPermalink: url("prior_actor", "Incoming"), repliedAt: 1_000, observedAt: now };
const history = (): NativeHistory => ({ version: 1, binding: { accountId, webId: "100", username: owner, persona: "eunji", accountNamespace: "app" },
  initializedAt: 1_000, runs: [], events: [], claims: [], actions: [], replies: [], grants: [], relations: [], checkpoints: [],
  holds: { web: 0, graph: 0, restriction: null, epoch: 0 } });
function actionHistory(step: "follow" | "repost" | "reply" | "comment_like", status: NativeHistory["actions"][number]["status"]): NativeHistory {
  const incoming = step === "reply" || step === "comment_like"
    ? { key: proof.replyPermalink, author: proof.commenter, parentKey: proof.parentPermalink, resourceId: proof.replyId } : null;
  const target = step === "repost" ? { actor: proof.commenter, actorId: "200", postId: "8000", permalink: url(proof.commenter, "Original") } : null;
  const effectKey = `${step}:${step === "follow" ? "200" : incoming?.key ?? target?.permalink}`;
  const active = status === "intent" || status === "armed";
  const receipt = status === "done" || status === "requested" ? { kind: "receipt" as const, ref: "receipt:fixture", observedAt: 1_300 } :
    status === "already" ? { kind: "live" as const, ref: effectKey, observedAt: 1_300 } :
    status === "no_dispatch" ? { kind: "unsent" as const, ref: "preinvoke:action:1", observedAt: 1_300 } :
    status === "rejected" ? { kind: "rejection" as const, ref: "refusal:fixture", observedAt: 1_300 } : null;
  return { ...history(), runs: [{ id: "run:1", epoch: 0, startedAt: 1_000 }],
    events: [{ id: "event:1", kind: step === "repost" ? "proactive" : step === "follow" ? "follow" : "reply",
      actor: proof.commenter, actorId: "200", target, incoming, createdAt: 1_020, evidence: "fixture:canonical" }],
    claims: [{ id: "claim:1", runId: "run:1", ownerId: "worker:1", eventId: "event:1", slot: 0,
      status: active ? "active" : "released", createdAt: 1_040, endedAt: active ? null : 1_400 }],
    actions: [{ id: "action:1", eventId: "event:1", claimId: "claim:1", step, effectKey, status,
      createdAt: 1_050, armedAt: status === "intent" || status === "already" ? null : 1_100, proof: receipt,
      childKey: step === "reply" && (status === "done" || status === "already") ? url(owner, "Child") : null,
      textHash: step === "reply" ? "a".repeat(64) : null, grantId: null, episode: step === "follow" ? "200:1000" : null }],
    relations: step === "follow" ? [{ actorId: "200", observedAt: 1_300, following: status === "done" || status === "already",
      requested: status === "requested", followedBy: true, episode: "200:1000" }] : [],
    checkpoints: [{ id: "observed:event:1", value: target === null ? "observed:fixture" : JSON.stringify({
      id: target.postId, username: target.actor, text: "fixture private body", permalink: target.permalink }), eventIds: ["event:1"], at: 1_400 }] };
}
async function fixture(nativeExchange = history(), entries: readonly ReciprocityEntry[] = []) {
  const dir = await createTempDir("native-history-");
  onTestFinished(() => removeTempDir(dir));
  const path = join(dir, `reciprocity-${accountId}.json`);
  await writeFile(path, JSON.stringify({ version: 1, accountId, updatedAt: 1_500, entries, nativeExchange }));
  return { dir, path, store: createReciprocityStore(dir, accountId), nativeExchange };
}

test("replacement store preserves native history while saving an unrelated reservation", async () => {
  const f = await fixture();
  const journal = await f.store.read();
  const plan = evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: "safe_actor", postId: "8001", now, cap: null });
  expect(plan.status).toBe("planned");
  if (plan.status !== "planned") throw new TypeError("reservation expected");
  expect(await f.store.lock()).toBe(true);
  try { await f.store.save(plan.journal, { cap: null }); } finally { await f.store.unlock(); }
  const saved = JSON.parse(await readFile(f.path, "utf8"));
  expect(saved.nativeExchange).toEqual(f.nativeExchange);
  expect(saved.entries).toEqual([plan.entry]);
});

test.each(["done", "already", "requested", "unknown"] as const)("native %s follow excludes its actor and permits unrelated admission", async status => {
  const f = await fixture(actionHistory("follow", status));
  const journal = await f.store.read(), later = now + 2 * 86_400_000;
  expect(() => evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: proof.commenter,
    postId: "8999", now: later, cap: null })).toThrow("native_history_target");
  expect(() => evaluateFollowReturn(journal, { accountId, targetUsername: "renamed_actor", targetId: "200",
    followedBy: true, observedAt: later, now: later })).toThrow("native_history_target");
  expect(evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: "safe_actor",
    postId: "8999", now, cap: null }).status).toBe("planned");
});

test.each(["done", "already", "unknown"] as const)("native %s original effect deduplicates actor and exact post across renamed authors", async status => {
  const f = await fixture(actionHistory("repost", status));
  const journal = await f.store.read();
  for (const target of [{ targetUsername: proof.commenter, postId: "8999" }, { targetUsername: "renamed_actor", postId: "8000" }])
    expect(() => evaluateReciprocity(journal, { ...target, accountId, source: "discovery", now: now + 2 * 86_400_000, cap: null })).toThrow("native_history_target");
});

test.each([
  { step: "reply", status: "done", like: true, reply: false },
  { step: "reply", status: "already", like: true, reply: false },
  { step: "reply", status: "unknown", like: false, reply: false },
  { step: "comment_like", status: "done", like: false, reply: true },
  { step: "comment_like", status: "unknown", like: false, reply: false },
  { step: "comment_like", status: "no_dispatch", like: true, reply: true },
] as const)("native $step $status keeps exact comment effects independent and non-replayable", async scenario => {
  const f = await fixture(actionHistory(scenario.step, scenario.status));
  const journal = await f.store.read();
  const sameId = needs(journal, { id: proof.replyId, path: "/@renamed_actor/post/Renamed" });
  expect({ like: sameId.like, reply: sameId.reply }).toEqual({ like: scenario.like, reply: scenario.reply });
  const other = needs(journal, { id: "6999", path: "/@prior_actor/post/Another" });
  expect({ like: other.like, reply: other.reply }).toEqual({ like: true, reply: true });
  expect(evaluateReciprocity(journal, { accountId, source: "inbound", targetUsername: proof.commenter,
    postId: "8999", now, cap: null }).status).toBe("planned");
});

test("direct incoming response boundaries skip unknown native history without manufacturing receipts", async () => {
  const f = await fixture(actionHistory("reply", "unknown")), before = await readFile(f.path, "utf8");
  let dispatches = 0;
  const incoming = { evidence: proof, body: "hello", replyLevel: 1 };
  const like = await likeIncomingComment(incoming, { owner, execute: true }, { store: f.store, now: () => now,
    browser: { likeComment: async () => { dispatches++; return { status: "done" }; } } });
  const reply = await replyToIncomingComment(incoming, "thanks", { owner, execute: true }, { store: f.store, now: () => now,
    reply: async () => { dispatches++; return { status: "done", permalink: url(owner, "Invented") }; } });
  expect({ like, reply, dispatches }).toEqual({ like: { status: "comment_like_duplicate", history: "native" },
    reply: { status: "reply_duplicate", history: "native" }, dispatches: 0 });
  expect(await readFile(f.path, "utf8")).toBe(before);
});

test.each(["web", "graph", "restriction"] as const)("native %s holds preserve provider-specific reservation admission", async hold => {
  const native = history();
  const f = await fixture({ ...native, holds: { ...native.holds,
    ...(hold === "restriction" ? { restriction: "human_checkpoint" } : { [hold]: now + 1_000 }) } });
  const journal = await f.store.read();
  for (const plan of [
    () => evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: "safe_actor", postId: "8999", now, cap: null }),
    () => evaluateCommentLike(journal, { accountId, proof, now }),
    () => evaluateFollowReturn(journal, { accountId, targetUsername: "safe_actor", targetId: "999", followedBy: true, observedAt: now, now }),
  ]) {
    if (hold === "graph") expect(plan().status).toBe("planned");
    else expect(plan).toThrow("native_history_hold");
  }
  const reply = () => evaluateAcknowledgement(journal, { accountId, proof, incomingText: "hello", text: "thanks", now });
  if (hold === "restriction") expect(reply).toThrow("native_history_hold");
  else expect(reply().status).toBe("planned");
});

test("expired native deadlines permit new work while their immutable hold history survives", async () => {
  const native = history(), f = await fixture({ ...native, holds: { ...native.holds, web: now, graph: now - 1, epoch: 2 } });
  const plan = evaluateReciprocity(await f.store.read(), { accountId, source: "discovery", targetUsername: "safe_actor", postId: "8999", now, cap: null });
  expect(plan.status).toBe("planned");
  expect(plan.status === "planned" && plan.journal.nativeExchange?.holds).toEqual(f.nativeExchange.holds);
});

test.each(["intent", "armed"] as const)("active legacy claim for an %s action refuses locks and admission", async status => {
  const f = await fixture(actionHistory("repost", status));
  const journal = await f.store.read(), before = await readFile(f.path, "utf8");
  expect(await f.store.lock()).toBe(false);
  expect(() => evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: "safe_actor", postId: "8999", now, cap: null }))
    .toThrow("native_history_active_claim");
  expect(await readFile(f.path, "utf8")).toBe(before);
});

test.each(["drop", "append", "hold", "grant", "relation", "checkpoint", "action"] as const)("saving cannot mutate immutable native fields via %s", async kind => {
  const f = await fixture(actionHistory("follow", "requested")), journal = await f.store.read();
  const native = journal.nativeExchange;
  if (native === undefined) throw new TypeError("native history expected");
  const changed = kind === "drop" ? undefined : kind === "append" ? { ...native, runs: [...native.runs, { id: "run:new", epoch: 0, startedAt: now }] } :
    kind === "hold" ? { ...native, holds: { ...native.holds, web: 1 } } :
    kind === "grant" ? { ...native, grants: [{ id: "grant:invented", kind: "follow_rearm" as const, legacyRef: "made-up",
      actor: "safe_actor", actorId: "999", postId: null, step: "follow" as const, createdAt: 1_000, expiresAt: 3_000,
      provenance: { source: "owner-session" as const, reference: "never granted" } }] } :
    kind === "relation" ? { ...native, relations: [] } :
    kind === "checkpoint" ? { ...native, checkpoints: [] } : { ...native, actions: [] };
  const before = await readFile(f.path, "utf8");
  const { nativeExchange: _history, ...withoutHistory } = journal;
  expect(await f.store.lock()).toBe(true);
  try { await expect(f.store.save(changed === undefined ? { ...withoutHistory, updatedAt: now } :
    { ...journal, updatedAt: now, nativeExchange: changed })).rejects.toMatchObject({ reason: "history_conflict" }); }
  finally { await f.store.unlock(); }
  expect(await readFile(f.path, "utf8")).toBe(before);
});

const isolatedEntry: ReciprocityEntry = { source: "discovery", targetUsername: "isolated_actor", postId: "8100", attemptedAt: 900,
  comment: { status: "uncertain", text: "hello" }, order: "comment-first", status: "uncertain",
  actions: { follow: "pending", like: "pending", repost: "pending" } };
function isolatedHistory(): NativeHistory {
  return { ...history(), legacyIsolations: [{ legacyRef: createHash("sha256").update(JSON.stringify(isolatedEntry)).digest("hex"),
    actor: isolatedEntry.targetUsername, postId: isolatedEntry.postId, attemptedAt: isolatedEntry.attemptedAt, step: "comment", status: "unknown" }] };
}
test("exact native legacy isolation permits unrelated saves and never erases another unresolved reservation", async () => {
  const f = await fixture(isolatedHistory(), [isolatedEntry]), journal = await f.store.read();
  expect(unresolvedRecord(journal)).toBeUndefined();
  expect(() => evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: "isolated_actor", postId: "8999", now, cap: null }))
    .toThrow("native_history_target");
  const plan = evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: "safe_actor", postId: "8999", now, cap: null });
  if (plan.status !== "planned") throw new TypeError("safe reservation expected");
  expect(await f.store.lock()).toBe(true);
  try { await f.store.save(plan.journal, { cap: null }); } finally { await f.store.unlock(); }
  const saved = await f.store.read();
  expect({ native: saved.nativeExchange, isolated: saved.entries[0] }).toEqual({ native: f.nativeExchange, isolated: isolatedEntry });
  expect(evaluateReciprocity(saved, { accountId, source: "discovery", targetUsername: "safe_actor", postId: "8998", now: now + 1, cap: null }))
    .toMatchObject({ status: "unresolved", entry: { targetUsername: "safe_actor" } });
  expect(evaluateReciprocity(saved, { accountId, source: "discovery", targetUsername: "another_actor", postId: "8998", now: now + 1, cap: null }))
    .toMatchObject({ status: "planned" });
  expect((await f.store.read()).entries[1]).toEqual(plan.entry);
});

test("legacy isolation cannot be extended to a different unresolved entry", async () => {
  const native = isolatedHistory(), row = native.legacyIsolations?.[0];
  if (row === undefined) throw new TypeError("isolation expected");
  const f = await fixture({ ...native, legacyIsolations: [{ ...row, postId: "8999" }] }, [isolatedEntry]);
  await expect(f.store.read()).rejects.toMatchObject({ reason: "native_history_invalid" });
});

const runtime = { SNS_PERSONA: "eunji", THREADS_USERNAME: owner, THREADS_USER_ID: accountId, SNS_BROWSER_ACCOUNT_ID: "100",
  SNS_REACTOR_RETURNS_ENABLED: "true", SNS_INVITATION_FIRST_ENABLED: "true", SNS_OPERATION_MODE: "review" };
test.each([
  { name: "web account", env: { SNS_BROWSER_ACCOUNT_ID: "999" }, expected: "native_history_binding" },
  { name: "active claim", native: actionHistory("repost", "armed"), expected: "native_history_active_claim" },
  { name: "native web hold", native: { ...history(), holds: { web: now + 1_000, graph: 0, restriction: null, epoch: 0 } }, expected: "native_history_hold" },
  { name: "native restriction", native: { ...history(), holds: { web: 0, graph: 0, restriction: "human_checkpoint", epoch: 0 } }, expected: "native_history_hold" },
] )("replacement CLI refuses $name before constructing any transport", async scenario => {
  const f = await fixture(scenario.native ?? history()), output: unknown[] = [];
  const before = await readFile(f.path, "utf8");
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  let constructions = 0;
  const forbidden = async (): Promise<never> => { constructions++; throw new TypeError("provider access forbidden"); };
  const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
    environment: async () => ({ ...runtime, ...scenario.env }), dataDir: f.dir, now: () => now, browser: forbidden, nativeApi: forbidden });
  expect(code).toBe(scenario.expected === "native_history_hold" ? 0 : 1);
  expect(output).toMatchObject([{ reason: scenario.expected, transport: "native-api" }]);
  expect(constructions).toBe(0);
  expect(await readFile(f.path, "utf8")).toBe(before);
});

test("history recorded under a renamed handle still binds by numeric IDs, and a different web ID still stops", async () => {
  const f = await fixture({ ...history(), binding: { ...history().binding, username: "old_demo_acct" } });
  const journal = await f.store.read(), runtime = { accountId, webId: "100", persona: "eunji", accountNamespace: "app" };
  expect(journal.nativeExchange?.binding.username).toBe("old_demo_acct");
  expect(() => assertNativeBinding(journal, runtime)).not.toThrow();
  expect(() => assertNativeBinding(journal, { ...runtime, webId: "999" })).toThrow(expect.objectContaining({ reason: "native_history_binding" }));
});

test("journal account mismatch and native account binding mismatch remain stops", async () => {
  const f = await fixture();
  const native = history();
  await writeFile(f.path, JSON.stringify({ version: 1, accountId, updatedAt: 1_500, entries: [],
    nativeExchange: { ...native, binding: { ...native.binding, accountId: "999" } } }));
  await expect(f.store.read()).rejects.toMatchObject({ reason: "native_history_binding" });
  await expect(createReciprocityStore(f.dir, accountId).read()).rejects.toMatchObject({ reason: "native_history_binding" });
  const journal = { version: 1 as const, accountId, updatedAt: 1_500, entries: [], nativeExchange: history() };
  expect(() => evaluateReciprocity(journal, { accountId: "999", source: "discovery", targetUsername: "safe_actor", postId: "8999", now, cap: null }))
    .toThrow("account_mismatch");
});

test("replacement invitation route skips native unknown actors and completes unrelated work without altering native fields", async () => {
  const f = await fixture(actionHistory("repost", "unknown")), dispatches: string[] = [];
  const candidate = (username: string, id: string): BrowserCandidate => ({ id, username,
    text: "\uc2a4\ud558\ub9ac \ubc18\ud558\ub9ac \ud568\uaed8\ud574\uc694", permalink: url(username, `Original${id}`),
    evidence: { publishedAt: 1_000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false } });
  const forbidden = async (): Promise<never> => { throw new TypeError("unrelated route used"); };
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: owner }),
    discover: async (_query, _limit, include) => ({ status: "ok",
      value: [candidate(proof.commenter, "8000"), candidate("safe_actor", "8999")].filter(post => include?.(post) !== false) }),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    reply: async post => { dispatches.push(`comment:${post.username}`); return { status: "done", permalink: url(owner, "SafeChild") }; },
    follow: async post => { dispatches.push(`follow:${post.username}`); return { status: "done" }; },
    like: async post => { dispatches.push(`like:${post.username}`); return { status: "done" }; },
    repost: async post => { dispatches.push(`repost:${post.username}`); return { status: "done" }; },
    inboundAuthors: forbidden, replyCards: forbidden, commenterProof: forbidden, incomingComment: forbidden, replyToComment: forbidden,
    activityCards: forbidden, reactionEvidence: forbidden, latestPost: forbidden, close: async () => undefined,
  };
  const result = await runInvitationFirst({ owner, persona: "eunji", personaContext: async () => undefined,
    queries: ["fixture"], limit: 5, execute: true }, {
    browser, store: f.store, now: () => now, writeComment: async () => "함께 이야기 나누자" });
  expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", targetUsername: "safe_actor" } });
  expect(dispatches).toEqual(["follow:safe_actor", "like:safe_actor", "repost:safe_actor", "comment:safe_actor"]);
  const saved = await f.store.read();
  expect(saved.nativeExchange).toEqual(f.nativeExchange);
  expect(saved.entries).toHaveLength(1);
});

test("all native collections including grants reply observations and action-prefix checkpoints survive replacement saves", async () => {
  const legacy: ReciprocityEntry = { source: "discovery", targetUsername: "repair_actor", postId: "8200", attemptedAt: 500,
    status: "rejected", completedAt: 600, actions: { follow: "done", like: "done", repost: "pending" } };
  const base = actionHistory("comment_like", "done"), event = base.events[0];
  if (event?.incoming === null || event?.incoming === undefined) throw new TypeError("incoming fixture expected");
  const native: NativeHistory = { ...base, events: [{ ...event, kind: "comment_like", evidence: `direct_parent:${event.incoming.parentKey}` }],
    replies: [{ incoming: event.incoming, children: [url(owner, "ManualChild")], observedAt: 1_300, complete: true, owner }],
    grants: [{ id: "repair:fixture", kind: "repair", legacyRef: createHash("sha256").update(JSON.stringify(legacy)).digest("hex"),
      actor: legacy.targetUsername, actorId: "300", postId: legacy.postId, step: "repost", createdAt: 1_000, expiresAt: 86_401_000,
      provenance: { source: "owner-session", reference: "synthetic owner authorization" } }],
    checkpoints: [{ id: "completed:event:1", value: "comment_like_only", eventIds: [event.id], at: 1_400, actionCount: 1 }] };
  const f = await fixture(native, [legacy]), journal = await f.store.read();
  const plan = evaluateReciprocity(journal, { accountId, source: "discovery", targetUsername: "safe_actor", postId: "8999", now, cap: null });
  if (plan.status !== "planned") throw new TypeError("safe reservation expected");
  expect(await f.store.lock()).toBe(true);
  try { await f.store.save(plan.journal, { cap: null }); } finally { await f.store.unlock(); }
  const saved = JSON.parse(await readFile(f.path, "utf8"));
  expect(saved.nativeExchange).toEqual(native);
  expect(saved.entries[0]).toEqual(legacy);
});

test.each(["shared", "exclusive", "unlocked", "wrong_inode"] as const)("replacement CLI verifies the actual inherited %s publish lease", async lease => {
  const f = await fixture(), lockPath = join(f.dir, "publish.lock");
  const code = `
    import { runReciprocityCli } from ${JSON.stringify(join(import.meta.dir, "../../../src/engagement/reciprocity-cli.ts"))};
    let constructions = 0;
    const forbidden = async () => { throw new TypeError("unexpected effect"); };
    const code = await runReciprocityCli(["run", "--native-api", "--followers-only", "--execute"], {
      environment: async () => (${JSON.stringify(runtime)}), dataDir: ${JSON.stringify(f.dir)},
      envPath: ${JSON.stringify(join(f.dir, "runtime.env"))}, now: () => ${now}, browser: forbidden,
      nativeApi: async () => { constructions++; return {
        identity: async () => ({ status: "ok", value: ${JSON.stringify(owner)} }),
        followers: async () => ({ status: "ok", value: { ownerId: "100", ownerUsername: ${JSON.stringify(owner)},
          members: [], pages: 1, complete: true, malformed: 0 } }),
        planFollowBack: forbidden, followBack: forbidden, close: async () => {}
      }; }
    });
    console.log(JSON.stringify({ code, constructions }));
  `;
  await writeFile(lockPath, "");
  const before = await readFile(f.path, "utf8");
  const command = lease === "unlocked" ? [process.execPath, "-e", code] :
    ["flock", "-n", lease === "shared" ? "-s" : "-x", lease === "wrong_inode" ? join(f.dir, "another.lock") : lockPath, process.execPath, "-e", code];
  const child = Bun.spawn(command, { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output = await new Response(child.stdout).text(), errors = await new Response(child.stderr).text();
  expect({ exit: await child.exited, errors }).toEqual({ exit: 0, errors: "" });
  const lines = output.trim().split("\n").map(line => JSON.parse(line));
  expect(lines).toMatchObject(lease === "exclusive" ? [{ status: "no_action" }, { code: 0, constructions: 1 }] :
    [{ status: "error", reason: "native_history_lease" }, { code: 1, constructions: 0 }]);
  expect(await readFile(f.path, "utf8")).toBe(before);
});

test("an existing legacy account directory lock is retained and stops the replacement store", async () => {
  const f = await fixture(), other = createReciprocityStore(f.dir, accountId);
  expect(await other.lock()).toBe(true);
  try { expect(await f.store.lock()).toBe(false); } finally { await other.unlock(); }
});

test("native app history cannot be read through a browser namespace store", async () => {
  const f = await fixture();
  await writeFile(join(f.dir, `reciprocity-browser-${accountId}.json`), await readFile(f.path, "utf8"));
  await expect(createReciprocityStore(f.dir, accountId, { accountNamespace: "browser" }).read())
    .rejects.toMatchObject({ reason: "native_history_binding" });
});

test.each([
  { held: "web", selected: "graph", permitted: true },
  { held: "graph", selected: "web", permitted: true },
  { held: "web", selected: "web", permitted: false },
  { held: "graph", selected: "graph", permitted: false },
] as const)("native $held wait constrains only selected $selected replies", async scenario => {
  const native = history(), f = await fixture({ ...native, holds: { ...native.holds, [scenario.held]: now + 1_000 } });
  let dispatches = 0;
  const result = replyToIncomingComment({ evidence: proof, body: "hello", replyLevel: 1 }, "thanks",
    { owner, execute: true, provider: scenario.selected }, { store: f.store, now: () => now, reply: async () => {
      dispatches++; return { status: "done", permalink: url(owner, "IndependentChild") };
    } });
  if (scenario.permitted) expect(await result).toMatchObject({ status: "reply_recorded", acknowledgement: { status: "succeeded" } });
  else await expect(result).rejects.toMatchObject({ reason: "native_history_hold", retryAt: now + 1_000 });
  const saved = await f.store.read();
  expect({ dispatches, native: saved.nativeExchange }).toEqual({ dispatches: scenario.permitted ? 1 : 0, native: f.nativeExchange });
});

test.each([{ flags: ["--native-api"] }, { flags: ["--web-api"] }, { flags: ["--browser-only"] }, { flags: [] }])
("native-shaped history requires the inherited lease for every executing transport $flags", async ({ flags }) => {
  const f = await fixture(), output: unknown[] = [];
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  const forbidden = async (): Promise<never> => { throw new TypeError("transport must remain untouched"); };
  expect(await runReciprocityCli(["run", "--execute", ...flags], { environment: async () => ({ ...runtime, SNS_OPERATION_MODE: "legacy-public" }),
    envPath: join(f.dir, "runtime.env"), dataDir: f.dir, now: () => now, browser: forbidden, nativeApi: forbidden, webApi: forbidden })).toBe(1);
  expect(output).toMatchObject([{ reason: "native_history_lease" }]);
});

test("read-only status remains available without a lease while native claims and restrictions stop execution", async () => {
  const native = actionHistory("repost", "armed"), f = await fixture({ ...native,
    holds: { web: now + 1_000, graph: now + 1_000, restriction: "human_checkpoint", epoch: 0 } }), output: unknown[] = [];
  const before = await readFile(f.path, "utf8");
  const log = spyOn(console, "log").mockImplementation(text => { output.push(JSON.parse(String(text))); });
  onTestFinished(() => log.mockRestore());
  const forbidden = async (): Promise<never> => { throw new TypeError("status cannot connect"); };
  expect(await runReciprocityCli(["status"], { environment: async () => runtime, dataDir: f.dir, now: () => now, browser: forbidden })).toBe(0);
  expect(output).toMatchObject([{ status: "status", browserIdentity: "unchecked" }]);
  expect(await readFile(f.path, "utf8")).toBe(before);
});

test("incoming controller carries its selected Graph channel through a native web wait", async () => {
  const native = history(), f = await fixture({ ...native, holds: { ...native.holds, web: now + 1_000 } });
  let replies = 0, graphContextReads = 0;
  const forbidden = async (): Promise<never> => { throw new TypeError("unselected transport or phase"); };
  const official: OfficialIncoming = {
    identity: async () => ({ status: "ok", value: owner }),
    comment: async () => ({ status: "ok", value: { rootId: proof.parentId,
      comment: { evidence: proof, body: "hello", parentText: "Owner original" } } }),
    replyLevel: async () => ({ status: "ok", value: 1 }), ownerReplied: async () => ({ status: "ok", value: false }),
    reply: async () => { replies++; return { status: "done", permalink: url(owner, "GraphChild") }; },
    ownPosts: async (_after: string | null) => { graphContextReads++; return { status: "ok", value: { rows: [], after: null } }; },
    conversation: forbidden, moderationReplies: forbidden, hideStatus: forbidden, hideReply: forbidden,
  };
  const result = await runIncomingComments({ owner, limit: 1, execute: true }, { browser: null, official, replyTransport: "graph",
    store: f.store, discovery: createDiscoveryStore(f.dir, accountId), now: () => now,
    notifications: [{ id: proof.replyId, path: new URL(proof.replyPermalink).pathname, commenter: proof.commenter }],
    writeReply: async () => ({ text: "thanks", source: "model" }) });
  expect({ code: result.code, value: result.value, replies, graphContextReads }).toMatchObject({
    code: 0, value: { replied: 1, liked: 0 }, replies: 1, graphContextReads: 1,
  });
  expect((await f.store.read()).nativeExchange).toEqual(f.nativeExchange);
});

test.each(["web", "graph"] as const)("incoming setup reads only the provider independent of native %s wait", async held => {
  const native = history(), f = await fixture({ ...native, holds: { ...native.holds, [held]: now + 1_000 } }), calls: string[] = [];
  const forbidden = async (): Promise<never> => { throw new TypeError("unexpected interaction"); };
  const browser: ThreadsBrowser = {
    identity: async () => { calls.push("web:identity"); return { status: "ok", value: owner }; },
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }),
    discover: forbidden, plan: forbidden, planRepost: forbidden, reply: forbidden, follow: forbidden, like: forbidden, repost: forbidden,
    inboundAuthors: forbidden, replyCards: forbidden, commenterProof: forbidden, incomingComment: forbidden, replyToComment: forbidden,
    reactionEvidence: forbidden, latestPost: forbidden, close: async () => undefined,
  };
  const result = await runIncomingCommentsCommand({ env: { ...runtime, THREADS_ACCESS_TOKEN: "fixture-token" },
    binding: { accountId, username: owner, persona: "eunji", accountNamespace: "app" }, store: f.store, limit: 1, execute: false }, {
    environment: async () => runtime, dataDir: f.dir, now: () => now,
    webApi: async () => {
      calls.push("web:construct"); if (held === "web") throw new TypeError("held web constructed");
      return { ...browser, incomingCommentState: forbidden,
        incomingRepliesPage: async () => ({ status: "ok", value: { rows: [], branches: [], after: null } }) };
    },
    officialHttp: options => {
      calls.push("graph:construct"); if (held === "graph") throw new TypeError("held Graph constructed");
      return createThreadsHttp({ ...options, fetch: async request => {
        const path = new URL(request.url).pathname.replace("/v1.0/", "");
        calls.push(`graph:${path}`);
        if (path === "me") return Response.json({ id: accountId, username: owner });
        if (path === `${accountId}/threads`) return Response.json({ data: [] });
        throw new TypeError("unexpected Graph request");
      } });
    },
    writeReply: async () => ({ text: "thanks", source: "model" }),
  });
  expect(result.code).toBe(0);
  expect(new Set(calls.map(call => call.split(":")[0]))).toEqual(new Set([held === "graph" ? "web" : "graph"]));
  expect((await f.store.read()).nativeExchange).toEqual(f.nativeExchange);
});

test("both native provider waits stop setup without changing native history or runtime deadlines", async () => {
  const native = history(), f = await fixture({ ...native, holds: { web: now + 1_000, graph: now + 4_000, restriction: null, epoch: 0 } });
  const env = { ...runtime, THREADS_ACCESS_TOKEN: "fixture-token",
    SNS_WEB_RETRY_AT: String(now + 2_000), SNS_GRAPH_RETRY_AT: String(now + 3_000) }, originalEnv = { ...env };
  const envPath = join(f.dir, "runtime.env"), envBytes = "SENTINEL=preserve\n";
  await writeFile(envPath, envBytes);
  let constructions = 0;
  const forbidden = (): never => { constructions++; throw new TypeError("both providers are held"); };
  const result = await runIncomingCommentsCommand({ env,
    binding: { accountId, username: owner, persona: "eunji", accountNamespace: "app" }, store: f.store, limit: 1, execute: true }, {
    environment: async () => env, envPath, dataDir: f.dir, now: () => now, webApi: forbidden, officialHttp: forbidden,
  });
  expect({ result, constructions }).toEqual({ result: { code: 0, value: { status: "wait", reason: "cooldown", retryAt: now + 2_000 } }, constructions: 0 });
  expect({ env, native: (await f.store.read()).nativeExchange, runtimeBytes: await readFile(envPath, "utf8") })
    .toEqual({ env: originalEnv, native: f.nativeExchange, runtimeBytes: envBytes });
});
