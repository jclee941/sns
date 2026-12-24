import { afterEach, beforeEach, expect, test } from "bun:test";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { executeBrowserReciprocity, planBrowserReciprocity } from "../../../src/engagement/reciprocity-browser";
import type { BrowserReturnTarget } from "../../../src/engagement/reciprocity-browser";
import { ACTOR, media, NOW, OWNER, wireFixture } from "./fixture";

let fixture: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { fixture = await wireFixture(); });
afterEach(async () => { await fixture.dispose(); });

test("native post search uses declared client variables and canonical originals, not suggestions or list guesses", async () => {
  expect(await fixture.api.discover("fixture invitation", 10)).toEqual({
    status: "ok", value: [fixture.candidate(fixture.original)],
  });
  const request = fixture.requests.find(item => item.name === "BarcelonaSearchResultsRefetchableQuery");
  if (!request) throw new Error("search_wire_missing");
  expect(request.path).toBe("/api/graphql");
  expect(request.variables).toMatchObject({
    query: "fixture invitation", after: null, before: null, first: 10, recent: 0, search_surface: "default",
    __relay_internal__pv__BarcelonaOptionalCookiesEnabledrelayprovider: true,
  });
  expect(request.variables.serp_session_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(fixture.requests.some(item => item.name === "BarcelonaPostPageTargetQuery")).toBe(true);
  expect(fixture.effects).toEqual([]);
});

test("web discovery excludes prior candidates before target reads and still selects the next original", async () => {
  const other = media("1010", "90010", { id: "20010", username: "other_actor" });
  fixture.posts.set(other.pk, other);
  expect(await fixture.api.discover("fixture invitation", 10, candidate => candidate.id !== fixture.original.fbid))
    .toEqual({ status: "ok", value: [fixture.candidate(other)] });
  expect(fixture.requests.filter(row => row.name === "BarcelonaPostPageTargetQuery").map(row => row.variables.postID))
    .toEqual([other.pk]);
});

test("a proven empty search, a missing connection and an inconsistent canonical association are distinct", async () => {
  fixture.scenario.searchEmpty = true;
  expect(await fixture.api.discover("fixture invitation", 10)).toEqual({ status: "ok", value: [] });
  fixture.scenario.searchEmpty = false; fixture.scenario.searchMissing = true;
  expect(await fixture.api.discover("fixture invitation", 10)).toMatchObject({ status: "blocked", detail: "web_search_connection" });
  fixture.scenario.searchMissing = false; fixture.scenario.wrongTarget = true;
  expect(await fixture.api.discover("fixture invitation", 10)).toMatchObject({ status: "blocked", detail: "web_search_original_changed" });
  expect(fixture.effects).toEqual([]);
});

test("search pagination uses only the real returned cursor and preserves one fresh search-session ID", async () => {
  fixture.scenario.searchCycle = true;
  expect(await fixture.api.discover("fixture invitation", 50)).toMatchObject({ status: "blocked", detail: "web_search_pagination" });
  const reads = fixture.requests.filter(item => item.name === "BarcelonaSearchResultsRefetchableQuery");
  expect(reads.map(item => item.variables.after)).toEqual([null, "fixture_search_cursor"]);
  expect(reads.map(item => item.variables.serp_session_id)).toEqual([reads[0]?.variables.serp_session_id, reads[0]?.variables.serp_session_id]);
});

test("a bounded incomplete reply connection cannot prove a unique persisted child", async () => {
  const child = media("1500", "99200", { id: OWNER.webId, username: OWNER.username }, fixture.original.pk, "saved reply", 1);
  child.text_post_app_info.reply_to_author = { username: ACTOR.username };
  fixture.posts.set(child.pk, child); fixture.parents.set(child.pk, fixture.original.pk);
  fixture.scenario.repliesTruncated = true;
  expect(await fixture.api.persistedReply?.({ parentUsername: ACTOR.username, parentId: fixture.original.fbid,
    text: "saved reply", since: NOW - 20_000 })).toMatchObject({ status: "blocked", detail: "web_replies_incomplete" });
  expect(fixture.requests.filter(item => item.name === "BarcelonaPostPageDownwardQuery")).toHaveLength(20);
  expect(fixture.effects).toEqual([]);
});

test("repost requires the exact original response association and independent persisted state", async () => {
  const candidate = fixture.candidate(fixture.original);
  expect(await fixture.api.planRepost(candidate)).toEqual({ status: "ok", value: "ready" });
  expect(await fixture.api.repost(candidate)).toEqual({ status: "done" });
  expect(await fixture.api.repost(candidate)).toEqual({ status: "already" });
  expect(fixture.effects).toEqual([{ kind: "repost", target: fixture.original.pk }]);
  const request = fixture.requests.find(item => item.name === "useTHCreateRepostMutation");
  expect(request?.path).toBe("/api/graphql");
  expect(request?.variables).toEqual({ mediaID: fixture.original.pk, containerModule: null });
});

test("provider repost restrictions and sharing friction block the bundle before any effect", async () => {
  const store = createReciprocityStore(fixture.dir, "70007");
  const target: BrowserReturnTarget = { ...fixture.candidate(fixture.original), source: "inbound" };
  const ports = { store, browser: fixture.api, now: () => NOW };
  fixture.scenario.repostRestricted = true;
  expect(await planBrowserReciprocity(target, ports)).toMatchObject({
    status: "blocked", stage: "preflight", outcome: { detail: "web_repost_restricted" },
  });
  fixture.scenario.repostRestricted = false; fixture.scenario.repostFriction = true;
  expect(await fixture.api.repost(target)).toMatchObject({ status: "blocked", detail: "web_repost_sharing_friction" });
  expect((await store.read()).entries).toEqual([]);
  expect(fixture.effects).toEqual([]);
});

const ambiguousReposts: ("repostLost" | "repostWrongAck" | "readbackMismatch")[] = ["repostLost", "repostWrongAck", "readbackMismatch"];
test.each(ambiguousReposts)("repost %s never becomes rejected or replayed after possible dispatch", async scenario => {
  fixture.scenario[scenario] = true;
  const candidate = fixture.candidate(fixture.original);
  expect(await fixture.api.repost(candidate)).toEqual({ status: "uncertain" });
  fixture.scenario[scenario] = false;
  expect(await fixture.api.repost(candidate)).toEqual({ status: "uncertain" });
  expect(fixture.effects).toHaveLength(1);
});

test("the real controller journals each uncertain frontier before dispatch and records a complete comment-free bundle", async () => {
  const store = createReciprocityStore(fixture.dir, "70007");
  const target: BrowserReturnTarget = { ...fixture.candidate(fixture.original), source: "inbound" };
  const observations: unknown[] = [];
  fixture.beforeEffect(async () => {
    const entries = (await store.read()).entries;
    const entry = entries[entries.length - 1];
    observations.push({ postId: entry?.postId, status: entry?.status, actions: entry?.actions });
  });
  expect(await executeBrowserReciprocity(target, undefined, { store, browser: fixture.api, now: () => NOW }))
    .toMatchObject({ status: "recorded", entry: { status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } } });
  expect(fixture.effects).toEqual([
    { kind: "follow", target: ACTOR.id }, { kind: "like", target: fixture.original.pk }, { kind: "repost", target: fixture.original.pk },
  ]);
  expect(observations).toEqual([
    { postId: fixture.original.fbid, status: "uncertain", actions: { follow: "uncertain", like: "pending", repost: "pending" } },
    { postId: fixture.original.fbid, status: "uncertain", actions: { follow: "done", like: "uncertain", repost: "pending" } },
    { postId: fixture.original.fbid, status: "uncertain", actions: { follow: "done", like: "done", repost: "uncertain" } },
  ]);
  expect((await store.read()).entries[0]?.comment).toBeUndefined();
});
