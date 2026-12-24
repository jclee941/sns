import { afterEach, beforeEach, expect, test } from "bun:test";
import { createReciprocityStore } from "../../../src/engagement/reciprocity-journal";
import { runAllInteractions } from "../../../src/engagement/reciprocity-browser-run";
import { ACTOR, NOW, OWNER, wireFixture } from "./fixture";

let fixture: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { fixture = await wireFixture(); });
afterEach(async () => { await fixture.dispose(); });

/** Identity proofs are fresh reads of the owner's own page; the rate-limited GraphQL viewer query is never sent. */
const viewerCount = () => fixture.pages.filter(path => path === `/@${OWNER.username}`).length;
afterEach(() => { expect(fixture.requests.filter(request => request.name === "BarcelonaActivityFeedPageViewerQuery")).toHaveLength(0); });
const mutationCount = () => fixture.requests.filter(request =>
  request.name === "useTHLikeMutationLikeMutation" || request.name === "useTHFollowMutationFollowMutation" ||
  request.name === "useTHCreateRepostMutation" || request.path === "/api/v1/media/configure_text_only_post/").length;

test("a return bundle shares read proof and verifies before and after both effects", async () => {
  const person = fixture.people.get(ACTOR.id);
  if (!person) throw new Error("fixture_actor_missing");
  person.friendship_status.following = true;
  fixture.original.caption.text = "오늘도 스하리 같이 해요";
  fixture.incoming.caption.text = "스하리 왔어";
  const officialCalls: string[] = [];
  const api = await fixture.open({ officialRepost: async id => {
    officialCalls.push(id);
    fixture.original.text_post_app_info.share_info.is_reposted_by_viewer = true;
    return { status: "ok", value: { id: "18000000000000001" } };
  } });
  try {
    expect(await api.identity()).toEqual({ status: "ok", value: OWNER.username });
    const result = await runAllInteractions({ owner: OWNER.username, persona: "eunji", queries: ["fixture invitation"],
      limit: 10, execute: true, invitations: false }, {
      browser: api, store: createReciprocityStore(fixture.dir, "70007"), now: () => NOW,
      incomingCommentOwner: "dedicated",
    });
    expect(result.value).toMatchObject({ status: "recorded", entry: { status: "succeeded", targetUsername: ACTOR.username } });
    expect(fixture.effects).toEqual([{ kind: "like", target: fixture.original.pk }]);
    expect(officialCalls).toEqual([fixture.original.fbid]);
    expect(fixture.requests.filter(request => request.name === "useTHCreateRepostMutation")).toHaveLength(0);
    // One initial proof plus fresh checks before and after each of the two effects.
    expect(viewerCount()).toBe(5);
  } finally { await api.close(); }
});

test("comment validation and like reuse identity while rereading exact child and parent", async () => {
  const card = { commenter: ACTOR.username, replyPath: new URL(fixture.comment().evidence.replyPermalink).pathname, cardAt: NOW - 1000 };
  expect(await fixture.api.incomingCommentState(card)).toMatchObject({ status: "ok", value: { comment: fixture.comment() } });
  expect(await fixture.api.likeComment?.(fixture.comment())).toEqual({ status: "done" });
  expect(fixture.effects).toEqual([{ kind: "like", target: fixture.incoming.pk }]);
  expect(fixture.own.has_liked).toBe(false);
  expect(fixture.original.has_liked).toBe(false);
  expect(fixture.requests.filter(request => request.name === "BarcelonaPostPageUpwardQuery").length).toBeGreaterThanOrEqual(2);
  expect(fixture.requests.filter(request => request.name === "BarcelonaPostPageTargetQuery" &&
    request.variables.postID === fixture.incoming.pk).length).toBeGreaterThanOrEqual(3);
  expect(viewerCount()).toBe(3);
});

test.each(["like", "follow", "repost", "reply"] as const)(
  "cached identity cannot authorize a %s after backend viewer changes", async action => {
    expect(await fixture.api.identity()).toEqual({ status: "ok", value: OWNER.username });
    fixture.scenario.viewerMismatch = true;
    const target = fixture.candidate(fixture.original);
    const result = action === "like" ? await fixture.api.like(target) :
      action === "follow" ? await fixture.api.follow(target) :
      action === "repost" ? await fixture.api.repost(target) : await fixture.api.reply(target, "fixture reply");
    expect(result).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    expect(fixture.effects).toEqual([]);
    expect(mutationCount()).toBe(0);
  },
);

test.each(["sessionid", "ds_user_id"] as const)(
  "a rotated %s invalidates proof before the next read", async cookie => {
    expect(await fixture.api.identity()).toEqual({ status: "ok", value: OWNER.username });
    const underlying = globalThis.fetch;
    let rotated = false;
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      const response = await underlying(request);
      const name = request.headers.get("X-FB-Friendly-Name");
      if (!rotated && name === "BarcelonaPostPageTargetQuery") {
        rotated = true;
        fixture.scenario.viewerMismatch = true;
        const headers = new Headers(response.headers);
        headers.append("set-cookie", `${cookie}=rotated_synthetic; Path=/; Secure`);
        return new Response(response.body, { status: response.status, headers });
      }
      return response;
    }, { preconnect: underlying.preconnect });
    expect(await fixture.api.latestPost(ACTOR.username)).toMatchObject({ status: "ok" });
    expect(rotated).toBe(true);
    const before = viewerCount();
    expect(await fixture.api.latestPost(ACTOR.username)).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    expect(viewerCount()).toBeGreaterThan(before);
    expect(fixture.effects).toEqual([]);
  },
);

test("a separate client must establish its own backend viewer proof", async () => {
  expect(await fixture.api.identity()).toEqual({ status: "ok", value: OWNER.username });
  const before = viewerCount();
  fixture.scenario.viewerMismatch = true;
  const second = await fixture.open();
  try {
    expect(await second.identity()).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
    expect(viewerCount()).toBe(before + 1);
    expect(fixture.effects).toEqual([]);
  } finally { await second.close(); }
});

test("a rate-limited read invalidates ready proof and prevents later network writes", async () => {
  expect(await fixture.api.identity()).toEqual({ status: "ok", value: OWNER.username });
  const underlying = globalThis.fetch;
  let rateLimited = false;
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (!rateLimited && request.method === "POST") {
      rateLimited = true;
      return new Response("", { status: 429, headers: { "retry-after": "60" } });
    }
    return underlying(request);
  }, { preconnect: underlying.preconnect });
  expect(await fixture.api.latestPost(ACTOR.username)).toMatchObject({ status: "blocked", reason: "rate_limit" });
  expect(rateLimited).toBe(true);
  const count = fixture.requests.length;
  expect(await fixture.api.like(fixture.candidate(fixture.original))).toMatchObject({ status: "blocked", reason: "rate_limit" });
  expect(fixture.requests).toHaveLength(count);
  expect(mutationCount()).toBe(0);
  expect(fixture.effects).toEqual([]);
});

test("an official refusal cannot authorize a fallback write with a changed viewer", async () => {
  let calls = 0;
  const api = await fixture.open({ officialRepost: async () => {
    calls++;
    fixture.scenario.viewerMismatch = true;
    return { status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: null };
  } });
  try {
    expect(await api.identity()).toEqual({ status: "ok", value: OWNER.username });
    const result = await api.repost(fixture.candidate(fixture.original));
    expect(["blocked", "uncertain"]).toContain(result.status);
    expect(calls).toBe(1);
    expect(fixture.effects).toEqual([]);
    expect(mutationCount()).toBe(0);
  } finally { await api.close(); }
});

test("an official effect with changed readback identity remains uncertain and is never replayed", async () => {
  let calls = 0;
  const api = await fixture.open({ officialRepost: async () => {
    calls++;
    fixture.original.text_post_app_info.share_info.is_reposted_by_viewer = true;
    fixture.scenario.viewerMismatch = true;
    return { status: "ok", value: { id: "18000000000000001" } };
  } });
  try {
    const candidate = fixture.candidate(fixture.original);
    expect(await api.repost(candidate)).toEqual({ status: "uncertain" });
    fixture.scenario.viewerMismatch = false;
    expect(await api.repost(candidate)).toEqual({ status: "uncertain" });
    expect(calls).toBe(1);
    expect(fixture.effects).toEqual([]);
    expect(mutationCount()).toBe(0);
  } finally { await api.close(); }
});
