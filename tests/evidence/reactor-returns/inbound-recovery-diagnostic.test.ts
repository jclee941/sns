import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, BrowserResult, CommenterProof, ReactionProof, ThreadsBrowser } from "../../../src/engagement/browser";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry, ReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { resumeInbound } from "../../../src/engagement/inbound-recovery";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const OWNER = "owner_canary", ACTOR = "actor_canary", ACCOUNT = "12345678901234", NOW = 1794132000123;
const SECRET = "credential_session_provider_canary";
const original = {
  source: "inbound", targetUsername: ACTOR, postId: "98765432101234", attemptedAt: NOW - 60_000,
  status: "uncertain", actions: { follow: "already", like: "uncertain", repost: "pending" },
} as const;
const candidate = () => ({
  id: original.postId, username: ACTOR, text: `오늘도 스하리 같이 해요 ${SECRET}`,
  permalink: `https://www.threads.com/@${ACTOR}/post/UrlCanary`,
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true,
    replied: false, following: true, liked: true, reposted: true },
} satisfies BrowserCandidate);
const proof = (): CommenterProof => ({
  commenter: ACTOR, parentId: "555501", parentPermalink: `https://www.threads.com/@${OWNER}/post/ParentCanary`,
  replyId: "666601", replyPermalink: `https://www.threads.com/@${ACTOR}/post/ReplyCanary`,
  repliedAt: NOW - 100_000, observedAt: NOW - 70_000,
});
const reaction = (): ReactionProof => ({
  source: "threads-activity-card", kind: "like", actor: ACTOR, parentId: "555501",
  parentPermalink: `https://www.threads.com/@${OWNER}/post/ParentCanary`,
  cardAt: NOW - 100_000, observedAt: NOW - 70_000,
});
let dir: string, calls: string[];
let diagnostic: ReturnType<typeof spyOn<typeof console, "error">>;
const store = () => createReciprocityStore(dir, ACCOUNT);
const path = () => join(dir, `reciprocity-${ACCOUNT}.json`);
const bytes = () => readFile(path(), "utf8");
const seed = (entry: ReciprocityEntry = original) =>
  writeFile(path(), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1, entries: [entry] }) + "\n");
function browser(): ThreadsBrowser {
  const forbidden = async (): Promise<never> => { throw new Error("Unexpected unrelated operation"); };
  return {
    identity: async () => { calls.push("identity"); return { status: "ok", value: OWNER }; },
    latestPost: async () => { calls.push("latest"); return { status: "ok", value: candidate() }; },
    follow: forbidden, like: forbidden,
    repost: async () => {
      calls.push("repost");
      expect((await store().read()).entries.at(-1)?.actions.repost).toBe("uncertain");
      return { status: "done" };
    },
    discover: forbidden, inboundAuthors: forbidden, replyCards: forbidden, commenterProof: forbidden,
    incomingComment: forbidden, replyToComment: forbidden,
    activityCards: async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } }), reactionEvidence: forbidden,
    followers: async () => ({ status: "ok", value: { ownerId: ACCOUNT, ownerUsername: OWNER,
      members: [], pages: 1, complete: true, malformed: 0 } }),
    planFollowBack: forbidden, followBack: forbidden,
    plan: forbidden, planRepost: forbidden, reply: forbidden, close: async () => {},
  };
}
const ports = (state: ReciprocityStore = store()) => ({
  browser: browser(), store: state, owner: OWNER, now: () => NOW,
  originalPost: async (): Promise<BrowserResult<BrowserCandidate>> => {
    calls.push("original"); return { status: "ok", value: candidate() };
  },
});
function emitted(stage: string, reason: string) {
  expect(diagnostic.mock.calls).toEqual([[JSON.stringify({ event: "inbound_recovery_blocked", stage, reason })]]);
  const output = JSON.stringify(diagnostic.mock.calls);
  for (const secret of [OWNER, ACTOR, ACCOUNT, SECRET, original.postId, String(NOW), "UrlCanary", "ParentCanary", "ReplyCanary"]) {
    expect(output).not.toContain(secret);
  }
}
beforeEach(async () => {
  dir = await createTempDir("inbound-diagnostic-"); calls = [];
  diagnostic = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => { diagnostic.mockRestore(); await removeTempDir(dir); });

test.each(["missing_data", "browser_error", "closed", "invalid_input", "unknown"] as const)(
  "terminal original read %s emits only its safe gate and leaves bytes intact", async reason => {
    await seed();
    const before = await bytes(), p = ports();
    const blocked = { status: "blocked", reason: "missing_data", detail: SECRET, retryAt: NOW + 123456 } as const;
    Reflect.set(blocked, "reason", reason === "unknown" ? SECRET : reason);
    p.originalPost = async () => { calls.push("original"); return blocked; };
    expect(await resumeInbound(p)).toEqual({ status: "blocked", stage: "preflight", outcome: blocked });
    expect(await bytes()).toBe(before);
    expect(calls).toEqual(["identity", "original"]);
    emitted("original_read", reason === "unknown" ? "unknown" : reason);
  },
);

test.each([
  ["post", { id: "999999" }], ["author", { username: "different_canary" }],
  ["permalink", { permalink: "https://www.threads.com/@other_canary/post/SecretUrl" }],
  ["metadata", { evidence: undefined }],
  ["quote", { evidence: { ...candidate().evidence, quoted: true } }],
])("terminal target %s association emits no target values", async (_name, change) => {
  await seed();
  const before = await bytes(), p = ports();
  p.originalPost = async () => { calls.push("original"); return { status: "ok", value: { ...candidate(), ...change } }; };
  expect(await resumeInbound(p)).toEqual({ status: "unresolved", entry: original });
  expect(await bytes()).toBe(before);
  expect(calls).toEqual(["identity", "original"]);
  emitted("target_association", "association");
});

test.each(["commenter", "reaction"] as const)("terminal stored %s rejection has finite reason codes", async kind => {
  for (const reason of ["association", "age", "invalid_response"] as const) {
    const stale = NOW - 7 * 86_400_000 - 1;
    const entry: ReciprocityEntry = kind === "commenter" ? { ...original, proof: {
      ...proof(), ...(reason === "association" ? { parentPermalink: "https://www.threads.com/@other_canary/post/SecretUrl" } :
        reason === "age" ? { repliedAt: stale } : { observedAt: NOW + 1 }),
    } } : { ...original, reaction: {
      ...reaction(), ...(reason === "association" ? { parentPermalink: "https://www.threads.com/@other_canary/post/SecretUrl" } :
        reason === "age" ? { cardAt: stale } : { observedAt: NOW + 1 }),
    } };
    await seed(entry); calls = []; diagnostic.mockClear();
    const before = await bytes();
    expect(await resumeInbound(ports())).toEqual({ status: "unresolved", entry });
    expect(await bytes()).toBe(before);
    expect(calls).toEqual(["identity", "original"]);
    emitted(kind === "commenter" ? "commenter_proof" : "reaction_proof", reason);
  }
});

test.each([
  ["content", { text: `https://private.invalid/${SECRET}` }],
  ["age", { evidence: { ...candidate().evidence, publishedAt: NOW + 1 } }],
  ["media", { evidence: { ...candidate().evidence, textOnly: false } }],
])("terminal target policy %s preserves its safe rejection code", async (reason, change) => {
  await seed();
  const before = await bytes(), p = ports();
  p.originalPost = async () => { calls.push("original"); return { status: "ok", value: { ...candidate(), ...change } }; };
  expect(await resumeInbound(p)).toEqual({ status: "unresolved", entry: original });
  expect(await bytes()).toBe(before);
  expect(calls).toEqual(["identity", "original"]);
  emitted("target_policy", reason);
});

test.each(["follow", "like", "repost"] as const)("nonpositive uncertain %s emits no current flags", async step => {
  for (const flag of [false, undefined]) {
    const actions = step === "follow" ? { follow: "uncertain", like: "pending", repost: "pending" } as const :
      step === "like" ? original.actions : { follow: "done", like: "already", repost: "uncertain" } as const;
    const entry = { ...original, actions };
    await seed(entry); calls = []; diagnostic.mockClear();
    const before = await bytes(), p = ports(), value = candidate();
    if (value.evidence === undefined) throw new Error("Fixture evidence required");
    Reflect.set(value.evidence, step === "follow" ? "following" : step === "like" ? "liked" : "reposted", flag);
    p.originalPost = async () => { calls.push("original"); return { status: "ok", value }; };
    expect(await resumeInbound(p)).toEqual({ status: "unresolved", entry });
    expect(await bytes()).toBe(before);
    expect(calls).toEqual(["identity", "original"]);
    emitted("confirmation", "positive_confirmation_missing");
  }
});

test("snapshot changed under lock emits only a terminal snapshot classification", async () => {
  await seed();
  const state = store(), changed = { ...original, actions: { follow: "already", like: "already", repost: "uncertain" } } as const;
  let lockedBytes = "";
  const p = ports({ ...state, lock: async () => { await seed(changed); lockedBytes = await bytes(); return state.lock(); } });
  expect(await resumeInbound(p)).toEqual({ status: "unresolved", entry: changed });
  expect(await bytes()).toBe(lockedBytes);
  expect(calls).toEqual(["identity"]);
  emitted("snapshot", "snapshot_changed");
});

const run = (p = ports(), execute = true) => runAllInteractions({
  owner: OWNER, persona: "eunji", queries: [], limit: 1, execute, invitations: false,
}, p);

test("controller defers unsupported inbound frontier without relabeling or replaying it", async () => {
  const entry = { ...original, actions: { follow: "uncertain", like: "uncertain", repost: "pending" } } as const;
  await seed(entry);
  const before = await bytes();
  expect(await run()).toMatchObject({ code: 0, value: { status: "deferred", reason: "target_pending", pending: [entry] } });
  expect(await bytes()).toBe(before);
  expect(calls).toEqual(["identity"]);
  expect(diagnostic.mock.calls).toEqual([]);
});

test("supported comment-first resume stays silent and completes", async () => {
  const entry = { ...original, source: "discovery", order: "comment-first", comment: { status: "already", text: SECRET,
    permalink: `https://www.threads.com/@${OWNER}/post/OwnReplyCanary` } } as const;
  await seed(entry);
  const p = ports(), web: ThreadsBrowser = p.browser;
  web.persistedReply = async () => {
    calls.push("persisted");
    return { status: "ok", value: { permalink: entry.comment.permalink, parent: { ...candidate(), text: "스하리 = 반하리 같이 해요" } } };
  };
  expect(await run(p)).toMatchObject({ code: 0, value: { status: "recorded", entry: { status: "succeeded" } } });
  expect(calls).toEqual(["persisted", "repost"]);
  expect(diagnostic.mock.calls).toEqual([]);
});

test.each(["dry", "discovery", "success", "identity_mismatch", "rate_limit"] as const)(
  "%s produces no terminal unresolved diagnostic", async scenario => {
    const entry = scenario === "discovery" ? { ...original, source: "discovery" } as const : original;
    await seed(entry);
    const before = await bytes(), p = ports();
    if (scenario === "identity_mismatch" || scenario === "rate_limit") {
      p.originalPost = async () => ({ status: "blocked", reason: scenario, detail: SECRET, retryAt: NOW + 123456 });
    }
    const result = scenario === "identity_mismatch" || scenario === "rate_limit" ? await resumeInbound(p) :
      await run(p, scenario !== "dry");
    expect(result).toMatchObject(scenario === "success" ? { code: 0, value: { status: "recorded" } } :
      scenario === "identity_mismatch" || scenario === "rate_limit" ? { status: "blocked" } : { code: 0, value: { status: "deferred", reason: "target_pending" } });
    if (scenario !== "success") expect(await bytes()).toBe(before);
    expect(diagnostic.mock.calls).toEqual([]);
  },
);
