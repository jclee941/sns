import { expect, onTestFinished, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserCandidate, ThreadsBrowser } from "../../../src/engagement/browser";
import { scopedReadFailure } from "../../../src/engagement/browser";
import { runAllInteractions, runInvitationFirst } from "../../../src/engagement/reciprocity-browser-run";
import { inExchange } from "../../../src/engagement/exchange-budget";
import { createReciprocityStore, unresolvedRecords } from "../../../src/engagement/reciprocity-journal";
import type { ReciprocityEntry } from "../../../src/engagement/reciprocity-journal";
import { createNativeApiReadFeeds } from "../../../src/engagement/native-api-read-feeds";
import type { NativeApiPost } from "../../../src/engagement/native-api-types";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_800_000_000_000, ACCOUNT = "7001", OWNER = "owner", HOUR = 3_600_000;
const candidate = (id: string, text = "스하리 같이 해요"): BrowserCandidate => ({
  id, username: `author${id}`, webActorId: `${id}1`, text,
  permalink: `https://www.threads.com/@author${id}/post/P${id}`,
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false },
});
function native(value: BrowserCandidate): NativeApiPost {
  return { candidate: { ...value, evidence: { ...value.evidence!, liked: false, mediaType: 19 } },
    mediaId: value.id, providerId: `${value.id}_${value.webActorId}`, code: `P${value.id}`,
    user: { id: value.webActorId!, username: value.username,
      relation: { followedBy: false, following: false, outgoingRequest: false } },
    isReply: false, replyToUsername: null, replyLevel: 0 };
}
async function fixture(rows: readonly BrowserCandidate[], limit = rows.length, listCaptions = false) {
  const dir = await createTempDir("discovery-skip-memory-");
  onTestFinished(() => removeTempDir(dir));
  const path = join(dir, `reciprocity-${ACCOUNT}.json`), skipPath = join(dir, `reciprocity-${ACCOUNT}-discovery-skips.json`), calls: string[] = [];
  let clock = NOW;
  const forbidden = async (): Promise<never> => { throw new Error("No effect or unrelated read is allowed"); };
  const feeds = createNativeApiReadFeeds({ username: OWNER, webId: "10" }, async (_path, _mode, extra) => {
    calls.push(`search:${extra.after ?? "first"}`);
    const start = extra.after === "next" ? limit : 0, selected = rows.slice(start, start + limit);
    return { status: "ok", value: { username: OWNER, post: null, parent: null, person: null,
      rows: selected.map(native), ownReplies: [], members: [], malformed: 0, more: start + limit < rows.length,
      after: start + limit < rows.length ? "next" : null, repost: null, notifications: null, childrenComplete: true } };
  }, async permalink => {
    const found = rows.find(row => row.permalink === permalink)!;
    calls.push(`canonical:${found.id}`);
    return { status: "ok", value: native(found) };
  });
  const browser: ThreadsBrowser = {
    identity: async () => ({ status: "ok", value: OWNER }),
    discover: (query, limit, include) => feeds.discover(query, limit, listCaptions || !include ? include :
      ({ id, username, webActorId }) => include({ id, username, webActorId })),
    plan: async () => ({ status: "ok", value: { follow: "ready", like: "ready" } }),
    planRepost: async () => ({ status: "ok", value: "ready" }),
    follow: forbidden, like: forbidden, repost: forbidden, reply: forbidden,
    inboundAuthors: forbidden, latestPost: forbidden, replyCards: forbidden, commenterProof: forbidden,
    activityCards: forbidden, reactionEvidence: forbidden, incomingComment: forbidden, replyToComment: forbidden,
    close: async () => undefined,
  };
  const options = { owner: OWNER, persona: "eunji" as const, personaContext: async () => undefined,
    queries: ["스하리"], limit, execute: true };
  const store = () => createReciprocityStore(dir, ACCOUNT);
  const enableLazy = (forbidEager = true) => {
    if (forbidEager) browser.discover = forbidden;
    browser.discoverHints = async (query, limit, include, recent, canProbe) => {
      const found = await feeds.search(query, limit, include, recent, canProbe);
      return found.status === "blocked" ? found : { status: "ok", value: found.value
        .map(p => ({ id: p.candidate.id, username: p.user.username, webActorId: p.user.id, verify: () => feeds.verify(p) }))
        .sort((a, b) => Number(recent(a.id)) - Number(recent(b.id))) };
    };
  };
  const run = (execute = true, scheduled = false, overrides: { readonly queries?: readonly string[]; readonly expect?: string;
    readonly reconcile?: boolean } = {}) => runInvitationFirst({ ...options, execute,
    ...(scheduled ? { deadlineAt: NOW + 600_000, queries: ["스하리", "반하리"] } : {}),
    ...(overrides.queries === undefined ? {} : { queries: overrides.queries }),
    ...(overrides.expect === undefined ? {} : { expect: overrides.expect }) },
    { browser, store: store(), now: () => clock, writeComment: async () => { throw new Error("generation fixture"); } },
    overrides.reconcile ?? false);
  return { dir, path, skipPath, calls, browser, store, run, enableLazy, now: () => clock, tick: (ms: number) => { clock += ms; } };
}

test("only scheduled discovery consumes the persisted first-query turn, with corrupt state starting over", async () => {
  const f = await fixture([], 2), queries = ["스하리", "반하리", "또하리"];
  f.browser.discover = async (query) => { f.calls.push(query); return { status: "ok", value: [] }; };
  // Each run creates a new store over the same directory, as a restarted worker does.
  await f.run(true, true, { queries });
  await f.run(true, false, { queries });
  await f.run(true, true, { queries, expect: "8001" });
  await f.run(true, true, { queries, reconcile: true });
  await f.run(true, true, { queries });
  await f.run(true, true, { queries });
  await writeFile(join(f.dir, `reciprocity-${ACCOUNT}-discovery-order.json`), "corrupt\n");
  await f.run(true, true, { queries });
  expect(f.calls).toEqual([
    ...queries, ...queries, ...queries, ...queries, "반하리", "스하리", "또하리", ...queries, ...queries,
  ]);
});

test("exchange reaches an eligible re-engagement behind repeated posts from an actor deferred for follow wait", async () => {
  const first = candidate("8001"), other = candidate("8003");
  const repeat = { ...first, id: "8002", permalink: "https://www.threads.com/@author8001/post/P8002" };
  const f = await fixture([first, repeat, other], 2, true);
  const completedAt = NOW - 24 * HOUR;
  await writeFile(f.path, JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: completedAt, entries: [{
    source: "discovery", targetUsername: other.username, targetWebId: other.webActorId, postId: "7999",
    status: "succeeded", attemptedAt: completedAt, completedAt, actions: { follow: "done", like: "done", repost: "done" },
  }] }));
  f.enableLazy(false);
  f.browser.followers = async () => ({ status: "ok", value: {
    ownerId: "10", ownerUsername: OWNER, members: [], pages: 1, complete: true, malformed: 0,
  } });
  f.browser.planFollowBack = async () => ({ status: "ok", value: "ready" });
  f.browser.followBack = async () => { throw new Error("no follower selected"); };
  f.browser.activityCards = async () => ({ status: "ok", value: { cards: 0, items: [], ignored: [] } });
  f.browser.plan = async target => {
    if (target.webActorId !== first.webActorId) return { status: "ok", value: { follow: "already", like: "ready" } };
    f.tick(24_000);
    return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "follow_provider_wait" }, "target");
  };
  f.browser.like = f.browser.repost = async () => ({ status: "done" });
  f.browser.reply = async () => ({ status: "done", permalink: `https://www.threads.com/@${OWNER}/post/Reply8003` });
  const store = f.store(), now = f.now;
  const result = await inExchange(now, NOW + 570_000, () => runAllInteractions({
    owner: OWNER, persona: "eunji", personaContext: async () => undefined, execute: true, invitations: true,
    queries: ["스하리", "반하리"], limit: 2,
  }, { browser: f.browser, store, now, writeComment: async () => "책 속 문장이 오래 남겠네" }));
  expect(result).toMatchObject({ code: 0, value: { status: "recorded", entry: {
    postId: other.id, status: "succeeded", actions: { follow: "already", like: "done", repost: "done" },
    comment: { status: "done", text: "책 속 문장이 오래 남겠네" },
  } } });
  expect(f.calls).toEqual(["search:first", "search:next", "canonical:8001", "canonical:8003"]);
  expect((await store.read()).entries.map(entry => entry.postId)).toEqual(["7999", other.id]);
});

test("the native hint path skips remembered posts and plans a fresh target before hydrating recent ones", async () => {
  const f = await fixture(["8001", "8002", "8003"].map(id => candidate(id)), 2);
  f.enableLazy();
  await writeFile(f.skipPath, JSON.stringify({ version: 1, accountId: ACCOUNT, entries: [
    { postId: "8001", reason: "native_read_reply_inventory_incomplete", skippedAt: NOW },
    { postId: "8002", reason: "recently_checked", skippedAt: NOW },
  ] }));
  f.browser.plan = async target => {
    f.calls.push(`plan:${target.id}`);
    f.tick(60_000);
    return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "follow_pending" }, "target");
  };
  expect(await f.run(true, true)).toMatchObject({ value: { status: "no_action", checkedPosts: 1, stopReason: "quiet_scan_budget" } });
  expect(f.calls).toEqual(["search:first", "search:next", "canonical:8003", "plan:8003"]);
  expect((await f.store().discoverySkips?.read())?.at(-1)).toMatchObject({ postId: "8003", reason: "recently_checked" });
});

test("scheduled discovery skips a pending actor alias before canonical reads and still attempts independent targets", async () => {
  const f = await fixture([{ ...candidate("8002"), webActorId: "80011" }, candidate("8003")]);
  f.enableLazy();
  const open: ReciprocityEntry = { source: "discovery", targetUsername: "author8001", targetWebId: "80011",
    postId: "8001", attemptedAt: NOW - 1000, status: "uncertain",
    actions: { follow: "uncertain", like: "pending", repost: "pending" } };
  const before = JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries: [open] });
  await writeFile(f.path, before);
  f.browser.plan = async target => {
    f.calls.push(`plan:${target.id}`);
    return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_reply_shape" }, "target");
  };
  expect(await f.run(true, true)).toMatchObject({ code: 0, value: { status: "no_action", checkedPosts: 1, pending: [open] } });
  expect(f.calls).toEqual(["search:first", "canonical:8003", "plan:8003", "search:first"]);
  expect(await readFile(f.path, "utf8")).toBe(before);
});

test("a quiet scheduled turn stops after the current candidate instead of planning more candidates or queries", async () => {
  const f = await fixture([candidate("8001"), candidate("8002")]);
  f.browser.plan = async target => {
    f.calls.push(`plan:${target.id}`);
    f.tick(60_000);
    return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_reply_inventory_incomplete" }, "target");
  };
  expect(await f.run(true, true)).toMatchObject({ code: 0, value: { status: "no_action", checkedPosts: 1, stopReason: "quiet_scan_budget" } });
  expect(f.calls).toEqual(["search:first", "canonical:8001", "canonical:8002", "plan:8001"]);
});

test("a discovery-only turn keeps scanning past the old 45 seconds and stops at the 60 second budget", async () => {
  const f = await fixture([candidate("8001"), candidate("8002")]);
  f.browser.plan = async target => {
    f.calls.push(`plan:${target.id}`);
    f.tick(50_000);
    return scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_reply_inventory_incomplete" }, "target");
  };
  expect(await f.run(true, true)).toMatchObject({ code: 0, value: { status: "no_action", checkedPosts: 2, stopReason: "quiet_scan_budget" } });
  expect(f.calls).toEqual(["search:first", "canonical:8001", "canonical:8002", "plan:8001", "plan:8002"]);
});

test("incomplete inventory for an eligible re-engagement is remembered before its next canonical read", async () => {
  const f = await fixture([{ ...candidate("8002"), username: "author8001", webActorId: "80011",
    permalink: "https://www.threads.com/@author8001/post/P8002" }]);
  const completedAt = NOW - 24 * HOUR - 1000;
  await writeFile(f.path, JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: completedAt, entries: [{
    source: "discovery", targetUsername: "author8001", targetWebId: "80011", postId: "8001",
    status: "succeeded", attemptedAt: completedAt, completedAt, actions: { follow: "done", like: "done", repost: "done" },
  }] }));
  f.browser.plan = async () =>
    scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "native_read_reply_inventory_incomplete" }, "target");
  expect(await f.run()).toMatchObject({ value: { skipped: [{ reason: "native_read_reply_inventory_incomplete" }] } });
  f.calls.length = 0;
  expect(await f.run()).toMatchObject({ value: { checkedPosts: 0 } });
  expect(f.calls).toEqual(["search:first"]);
  expect(JSON.parse(await readFile(f.skipPath, "utf8")).entries).toEqual([
    { postId: "8002", reason: "native_read_reply_inventory_incomplete", skippedAt: NOW },
  ]);
});

test("keyword-only hits do not consume the native discovery limit before genuine participation", async () => {
  const f = await fixture([
    candidate("8001", "오늘 생각 #스하리"),
    candidate("8002", "스하리 뜻이 뭐야?"),
    candidate("8003", "오늘도 스하리 완료"),
  ], 2, true);
  expect(await f.run(false)).toMatchObject({ code: 0, value: { status: "planned", candidate: { id: "8003" } } });
  expect(f.calls).toEqual(["search:first", "search:next", "canonical:8003"]);
});

test("remembered skips do not consume the next run's real native discovery limit", async () => {
  const later = { ...candidate("8003"), username: "author8001", webActorId: "80011",
    permalink: "https://www.threads.com/@author8001/post/P8003" };
  const f = await fixture([candidate("8001", "평범한 오늘"), candidate("8002", "조용한 오후"), later], 2);
  expect(await f.run()).toMatchObject({ code: 0, value: { status: "no_action", checkedPosts: 2 } });
  expect(f.calls).toEqual(["search:first", "canonical:8001", "canonical:8002"]);
  f.calls.length = 0;
  expect(await f.run(false)).toMatchObject({ code: 0, value: { status: "planned", candidate: { id: "8003" } } });
  expect(f.calls).toEqual(["search:first", "search:next", "canonical:8003"]);
  expect(JSON.parse(await readFile(f.skipPath, "utf8")).entries).toEqual([
    { postId: "8001", reason: "invitation", skippedAt: NOW },
    { postId: "8002", reason: "invitation", skippedAt: NOW },
  ]);
});

test.each([
  ["content", 24 * HOUR], ["age", 24 * HOUR], ["invitation", 24 * HOUR], ["media", 24 * HOUR],
  ["native_read_reply_inventory_incomplete", 2 * HOUR], ["generation_failed", HOUR / 2],
] as const)("%s skip expires exactly after %i ms without refreshing itself", async (reason, ttl) => {
  const original = candidate("8001");
  const value = reason === "invitation" ? { ...original, text: "평범한 오후" } :
    reason === "content" ? { ...original, evidence: { ...original.evidence!, canReply: false } } :
    reason === "age" ? { ...original, evidence: { ...original.evidence!, publishedAt: NOW - 8 * 24 * HOUR } } :
    reason === "media" ? { ...original, evidence: { ...original.evidence!, textOnly: false } } : original;
  const f = await fixture([value]);
  if (reason === "native_read_reply_inventory_incomplete") f.browser.plan = async () =>
    scopedReadFailure({ status: "blocked", reason: "missing_data", detail: reason }, "target");
  expect(await f.run()).toMatchObject({ value: { skipped: [{ reason }] } });
  f.calls.length = 0;
  f.tick(ttl - 1);
  expect(await f.run()).toMatchObject({ value: { status: "no_action", checkedPosts: 0 } });
  expect(f.calls).toEqual(["search:first"]);
  expect(JSON.parse(await readFile(f.skipPath, "utf8")).entries[0].skippedAt).toBe(NOW);
  f.calls.length = 0;
  f.tick(1);
  expect(await f.run()).toMatchObject({ value: { checkedPosts: 1, skipped: [{ reason }] } });
  expect(f.calls).toEqual(["search:first", "canonical:8001"]);
});

test("skip insertion and expiry leave uncertain and pending records unchanged", async () => {
  const f = await fixture([candidate("8003", "평범한 오후")]);
  const entries: readonly ReciprocityEntry[] = [
    { source: "discovery", targetUsername: "author8001", targetWebId: "80011", postId: "8001", attemptedAt: NOW - 2000,
      status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } },
    { source: "discovery", targetUsername: "author8002", targetWebId: "80021", postId: "8002", attemptedAt: NOW - 1000,
      status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } },
  ];
  await writeFile(f.path, JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries }));
  const before = await readFile(f.path, "utf8");
  await f.run();
  expect(JSON.parse(await readFile(f.skipPath, "utf8")).entries).toHaveLength(1);
  expect((await f.store().read()).entries).toEqual(entries);
  expect(unresolvedRecords(await f.store().read())).toEqual(entries);
  f.tick(24 * HOUR);
  await f.run();
  expect((await f.store().read()).entries).toEqual(entries);
  expect(unresolvedRecords(await f.store().read())).toEqual(entries);
  expect(await readFile(f.path, "utf8")).toBe(before);
});

test("the strict sidecar round-trips while skip writes leave journal bytes unchanged", async () => {
  const f = await fixture([candidate("8001", "평범한 오후")]);
  const before = JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries: [],
    followReturns: [], acknowledgements: [], commentLikes: [], commentObservations: [], actorIdentities: [] }, null, 2) + "\n";
  await writeFile(f.path, before);
  await f.run();
  expect(JSON.parse(await readFile(f.skipPath, "utf8"))).toEqual({ version: 1, accountId: ACCOUNT,
    entries: [{ postId: "8001", reason: "invitation", skippedAt: NOW }] });
  f.calls.length = 0;
  await f.run();
  expect(f.calls).toEqual(["search:first"]);
  expect(await readFile(f.path, "utf8")).toBe(before);
  expect(await f.store().read()).toEqual(JSON.parse(before));
});

test.each(["{broken", JSON.stringify({ version: 1, accountId: ACCOUNT, entries: [], extra: [] }),
  JSON.stringify({ version: 1, accountId: "9999", entries: [] }),
  JSON.stringify({ version: 1, accountId: ACCOUNT, entries: [{ postId: "8001", reason: "unknown", skippedAt: NOW }] }),
] as const)("a corrupt sidecar is empty memory and leaves journal bytes unchanged: %s", async corrupt => {
  const f = await fixture([candidate("8001")]);
  const before = JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries: [] }) + "\n";
  await writeFile(f.path, before);
  await writeFile(f.skipPath, corrupt);
  expect(await f.run(false)).toMatchObject({ value: { status: "planned", candidate: { id: "8001" } } });
  expect(f.calls).toEqual(["search:first", "canonical:8001"]);
  expect(await readFile(f.path, "utf8")).toBe(before);
  expect(await readFile(f.skipPath, "utf8")).toBe(corrupt);
});

test("skip memory is bounded at 2000 entries and evicts the oldest exact post", async () => {
  const f = await fixture([candidate("9999", "평범한 오후")]);
  const discoverySkips = Array.from({ length: 2000 }, (_, index) =>
    ({ postId: String(10000 + index), reason: "invitation", skippedAt: NOW - 2000 + index }));
  await writeFile(f.skipPath, JSON.stringify({ version: 1, accountId: ACCOUNT, entries: discoverySkips }));
  await f.run();
  const after = JSON.parse(await readFile(f.skipPath, "utf8")).entries;
  expect(after).toHaveLength(2000);
  expect(after[0].postId).toBe("10001");
  expect(after.at(-1)).toEqual({ postId: "9999", reason: "invitation", skippedAt: NOW });
});

test("expired memory cannot re-admit handled, quarantined, pending or uncertain posts", async () => {
  const f = await fixture(["8001", "8002", "8003", "8004"].map(id => candidate(id)));
  const entries: readonly ReciprocityEntry[] = [
    { source: "discovery", targetUsername: "author8001", targetWebId: "80011", postId: "8001", attemptedAt: NOW - 5000,
      completedAt: NOW - 5000, status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } },
    { source: "discovery", targetUsername: "author8002", targetWebId: "80021", postId: "8002", attemptedAt: NOW - 4000,
      status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } },
    { source: "discovery", targetUsername: "author8003", targetWebId: "80031", postId: "8003", attemptedAt: NOW - 3000,
      status: "intent", actions: { follow: "pending", like: "pending", repost: "pending" } },
    { source: "discovery", targetUsername: "author8004", targetWebId: "80041", postId: "8004", attemptedAt: NOW - 2000,
      status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } },
  ];
  const before = JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: NOW - 1000, entries,
    quarantines: [{ accountId: ACCOUNT, postId: "8002", targetUsername: "author8002",
      attemptedAt: NOW - 4000, recordedAt: NOW - 1000 }] });
  await writeFile(f.path, before);
  await writeFile(f.skipPath, JSON.stringify({ version: 1, accountId: ACCOUNT,
    entries: entries.map(entry => ({ postId: entry.postId, reason: "invitation", skippedAt: NOW - 24 * HOUR })) }));
  expect(await f.run()).toMatchObject({ value: { status: "deferred", reason: "target_pending", checkedPosts: 0 } });
  expect(f.calls).toEqual(["search:first"]);
  expect(await readFile(f.path, "utf8")).toBe(before);
  expect((await f.store().read()).entries).toEqual(entries);
  expect(unresolvedRecords(await f.store().read())).toEqual(entries.slice(2));
});
