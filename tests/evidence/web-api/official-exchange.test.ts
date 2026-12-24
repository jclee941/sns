import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ThreadsHttpResult, ThreadsPage, ThreadsPost } from "../../../src/integrations/threads-http";
import { ACTOR, media, NOW, OWNER, wireFixture } from "./fixture";

let fixture: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { fixture = await wireFixture(); });
afterEach(async () => { await fixture.dispose(); });

function replyPort(outcome: ThreadsHttpResult<{ readonly id: string }>, applies: boolean, wrongParent = false) {
  const calls: { readonly text: string; readonly replyTo: string }[] = [];
  return { calls, send: async (input: { readonly text: string; readonly replyTo: string }) => {
    calls.push(input);
    const parent = [...fixture.posts.values()].find(post => post.fbid === input.replyTo);
    if (!parent) return { status: "invalid_input" } as const;
    if (applies) {
      const child = media("1600", "991600", { id: OWNER.webId, username: OWNER.username }, parent.pk, input.text, 1);
      child.taken_at = NOW / 1000;
      child.text_post_app_info.reply_to_author = { username: parent.user.username };
      fixture.posts.set(child.pk, child);
      fixture.parents.set(child.pk, wrongParent ? fixture.own.pk : parent.pk);
      parent.text_post_app_info.has_viewer_replied = true;
    }
    return outcome;
  } };
}

function searchPost(own = false): ThreadsPost {
  const post = own ? fixture.own : fixture.original;
  return { id: post.fbid, username: post.user.username, text: post.caption.text,
    permalink: fixture.candidate(post).permalink, timestamp: new Date(post.taken_at * 1000).toISOString(),
    is_reply: false, is_quote_post: false };
}

test("a proactive official reply uses the observed Graph ID and requires a fresh canonical child", async () => {
  const port = replyPort({ status: "ok", value: { id: "991600" } }, true);
  const api = await fixture.open({ officialReply: port.send });
  try {
    expect(await api.reply(fixture.candidate(fixture.original), "스하리")).toEqual({
      status: "done", permalink: fixture.candidate(fixture.posts.get("1600") ?? fixture.own).permalink,
    });
  } finally { await api.close(); }
  expect(port.calls).toEqual([{ text: "스하리", replyTo: fixture.original.fbid }]);
  expect(fixture.effects).toEqual([]);
});

test("a definite official reply refusal falls back once only after fresh no-effect proof", async () => {
  const port = replyPort({ status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: null }, false);
  const api = await fixture.open({ officialReply: port.send });
  try { expect(await api.reply(fixture.candidate(fixture.original), "스하리")).toMatchObject({ status: "done" }); }
  finally { await api.close(); }
  expect(port.calls).toHaveLength(1);
  expect(fixture.effects).toEqual([{ kind: "reply", target: fixture.original.pk }]);
});

test.each([false, true])("an uncertain official reply is never resent through web: effect=%s", async applies => {
  const port = replyPort({ status: "uncertain", reason: "network" }, applies);
  const api = await fixture.open({ officialReply: port.send });
  try {
    const target = fixture.candidate(fixture.original);
    expect(await api.reply(target, "스하리")).toMatchObject({ status: applies ? "done" : "uncertain" });
    if (!applies) expect(await api.reply(target, "스하리")).toEqual({ status: "uncertain" });
  } finally { await api.close(); }
  expect(port.calls).toHaveLength(1);
  expect(fixture.effects).toEqual([]);
});

test.each([false, true])("an unverified or wrong-parent official reply remains uncertain: wrong parent=%s", async wrongParent => {
  const port = replyPort({ status: "ok", value: { id: "991600" } }, wrongParent, wrongParent);
  const api = await fixture.open({ officialReply: port.send });
  try { expect(await api.reply(fixture.candidate(fixture.original), "스하리")).toEqual({ status: "uncertain" }); }
  finally { await api.close(); }
  expect(fixture.effects).toEqual([]);
});

test("a changed parent after an official refusal never permits a second reply", async () => {
  const port = replyPort({ status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: null }, true);
  const api = await fixture.open({ officialReply: port.send });
  try { expect(await api.reply(fixture.candidate(fixture.original), "스하리")).toEqual({ status: "uncertain" }); }
  finally { await api.close(); }
  expect(port.calls).toHaveLength(1);
  expect(fixture.effects).toEqual([]);
});

test.each([
  { failure: { status: "api_error", httpStatus: 429, apiCode: 4, apiSubcode: null, retryAt: NOW + 120_000 },
    expected: { status: "blocked", reason: "rate_limit", retryAt: NOW + 120_000 } },
  { failure: { status: "api_error", httpStatus: 400, apiCode: 1, apiSubcode: 2207051 },
    expected: { status: "blocked", detail: "graph_account_restricted" } },
] as const)("official reply restrictions never fall through to a web write: %j", async ({ failure, expected }) => {
  const port = replyPort(failure, false);
  const api = await fixture.open({ officialReply: port.send });
  try { expect(await api.reply(fixture.candidate(fixture.original), "스하리")).toMatchObject(expected); }
  finally { await api.close(); }
  expect(fixture.effects).toEqual([]);
});

test("official public keyword results replace web search and are canonically rechecked", async () => {
  const api = await fixture.open({ officialSearch: async () => ({ status: "ok", value: { data: [searchPost()] } }) });
  try {
    expect(await api.discover("스하리", 10)).toEqual({ status: "ok", value: [fixture.candidate(fixture.original)] });
  } finally { await api.close(); }
  expect(fixture.requests.some(row => row.name === "BarcelonaSearchResultsRefetchableQuery")).toBe(false);
  expect(fixture.requests.some(row => row.name === "BarcelonaPostPageTargetQuery")).toBe(true);
  expect(fixture.effects).toEqual([]);
});

test("official discovery skips excluded candidates before canonical reads and keeps eligible order", async () => {
  const other = media("1010", "90010", { id: "20010", username: "other_actor" });
  fixture.posts.set(other.pk, other);
  const api = await fixture.open({ officialSearch: async () => ({ status: "ok", value: { data: [
    searchPost(), { ...searchPost(), id: other.fbid, username: other.user.username, permalink: fixture.candidate(other).permalink },
  ] } }) });
  try {
    expect(await api.discover("스하리", 10, candidate => candidate.id !== fixture.original.fbid))
      .toEqual({ status: "ok", value: [fixture.candidate(other)] });
    expect(fixture.requests.filter(row => row.name === "BarcelonaPostPageTargetQuery").map(row => row.variables.postID))
      .toEqual([other.pk]);
  } finally { await api.close(); }
});

test("official candidates all excluded do not fall back to web discovery", async () => {
  const api = await fixture.open({ officialSearch: async () => ({ status: "ok", value: { data: [searchPost()] } }) });
  try {
    expect(await api.discover("스하리", 10, () => false)).toEqual({ status: "ok", value: [] });
    expect(fixture.requests).toEqual([]);
  } finally { await api.close(); }
});

test.each(["empty", "own_only", "permission"] as const)(
  "unverified official discovery retains authenticated web discovery: %s", async result => {
    const found: ThreadsHttpResult<ThreadsPage> = result === "permission"
      ? { status: "api_error", httpStatus: 403, apiCode: 10, apiSubcode: null }
      : { status: "ok", value: { data: result === "own_only" ? [searchPost(true)] : [] } };
    const api = await fixture.open({ officialSearch: async () => found });
    try { expect(await api.discover("스하리", 10)).toEqual({ status: "ok", value: [fixture.candidate(fixture.original)] }); }
    finally { await api.close(); }
    expect(fixture.requests.some(row => row.name === "BarcelonaSearchResultsRefetchableQuery")).toBe(true);
    expect(fixture.effects).toEqual([]);
  });

test.each([
  { failure: { status: "api_error", httpStatus: 429, apiCode: 4, apiSubcode: null, retryAt: NOW + 90_000 },
    expected: { status: "blocked", reason: "rate_limit", retryAt: NOW + 90_000 } },
  { failure: { status: "api_error", httpStatus: 503, apiCode: 2, apiSubcode: null, retryAt: NOW + 90_000 },
    expected: { status: "blocked", reason: "rate_limit", retryAt: NOW + 90_000 } },
  { failure: { status: "account_mismatch" }, expected: { status: "blocked", reason: "identity_mismatch" } },
] as const)("official search holds and account mismatches do not become empty discovery: %j", async ({ failure, expected }) => {
  const api = await fixture.open({ officialSearch: async () => failure });
  try { expect(await api.discover("스하리", 10)).toMatchObject(expected); }
  finally { await api.close(); }
  expect(fixture.requests.some(row => row.name === "BarcelonaSearchResultsRefetchableQuery")).toBe(false);
  expect(fixture.effects).toEqual([]);
});

test("a changed canonical post rejects the official search association", async () => {
  const post = { ...searchPost(), id: "999999", username: ACTOR.username };
  const api = await fixture.open({ officialSearch: async () => ({ status: "ok", value: { data: [post] } }) });
  try {
    expect(await api.discover("스하리", 10)).toMatchObject({ status: "blocked", detail: "graph_search_original_changed" });
  } finally { await api.close(); }
  expect(fixture.effects).toEqual([]);
});
