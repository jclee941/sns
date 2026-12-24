import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ThreadsHttpResult } from "../../../src/integrations/threads-http";
import { NOW, wireFixture } from "./fixture";

let fixture: Awaited<ReturnType<typeof wireFixture>>;
beforeEach(async () => { fixture = await wireFixture(); });
afterEach(async () => { await fixture.dispose(); });

function official(outcome: ThreadsHttpResult<{ readonly id: string }>, appliesEffect: boolean) {
  const calls: string[] = [];
  return { calls, repost: async (postId: string): Promise<ThreadsHttpResult<{ readonly id: string }>> => {
    calls.push(postId);
    const post = fixture.posts.get(fixture.original.pk);
    if (appliesEffect && post) post.text_post_app_info.share_info.is_reposted_by_viewer = true;
    return outcome;
  } };
}

test("an official repost is preferred and the same canonical read-back proves it without any web mutation", async () => {
  const port = official({ status: "ok", value: { id: "18000000000000001" } }, true);
  const api = await fixture.open({ officialRepost: port.repost });
  try {
    expect(await api.repost(fixture.candidate(fixture.original))).toEqual({ status: "done" });
  } finally { await api.close(); }
  expect(port.calls).toEqual([fixture.original.fbid]);
  expect(fixture.effects).toEqual([]);
  expect(fixture.requests.some(item => item.name === "useTHCreateRepostMutation")).toBe(false);
});

test("a definite official refusal that a fresh read shows had no effect falls back to the web mutation once", async () => {
  const port = official({ status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: null }, false);
  const api = await fixture.open({ officialRepost: port.repost });
  try {
    expect(await api.repost(fixture.candidate(fixture.original))).toEqual({ status: "done" });
  } finally { await api.close(); }
  expect(port.calls).toHaveLength(1);
  expect(fixture.effects).toEqual([{ kind: "repost", target: fixture.original.pk }]);
  expect(fixture.requests.filter(item => item.name === "useTHCreateRepostMutation")).toHaveLength(1);
});

test.each([
  ["HTTP 429", { status: "api_error", httpStatus: 429, apiCode: 4, apiSubcode: null, retryAt: NOW + 60_000 },
    { status: "blocked", reason: "rate_limit", detail: "graph_repost_rate_limit", retryAt: NOW + 60_000 }],
  ["rate code", { status: "api_error", httpStatus: 400, apiCode: 4, apiSubcode: null },
    { status: "blocked", reason: "rate_limit", detail: "graph_repost_rate_limit", retryAt: NOW }],
  ["Retry-After", { status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: null, retryAt: NOW + 90_000 },
    { status: "blocked", reason: "rate_limit", detail: "graph_repost_rate_limit", retryAt: NOW + 90_000 }],
  ["restriction", { status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: 2207051 },
    { status: "blocked", reason: "browser_error", detail: "graph_account_restricted" }],
  ["account mismatch", { status: "account_mismatch" },
    { status: "blocked", reason: "identity_mismatch", detail: "graph_repost_account" }],
] as const)("official %s stops without a web write", async (_name, outcome, expected) => {
  const port = official(outcome, false);
  const api = await fixture.open({ officialRepost: port.repost });
  try {
    expect(await api.repost(fixture.candidate(fixture.original))).toEqual(expected);
  } finally { await api.close(); }
  expect(port.calls).toEqual([fixture.original.fbid]);
  expect(fixture.effects).toEqual([]);
  expect(fixture.requests.filter(item => item.name === "useTHCreateRepostMutation")).toHaveLength(0);
  expect(fixture.original.text_post_app_info.share_info.is_reposted_by_viewer).toBe(false);
});

test.each([[false, "uncertain"], [true, "done"]] as const)(
  "an uncertain official outcome is settled only by the read-back and never sent again through the web (effect landed: %p)", async (applies, status) => {
  const port = official({ status: "uncertain", reason: "server" }, applies);
  const api = await fixture.open({ officialRepost: port.repost });
  try {
    const candidate = fixture.candidate(fixture.original);
    expect(await api.repost(candidate)).toEqual({ status });
    if (status === "uncertain") expect(await api.repost(candidate)).toEqual({ status: "uncertain" });
  } finally { await api.close(); }
  expect(port.calls).toHaveLength(1);
  expect(fixture.effects).toEqual([]);
  expect(fixture.requests.filter(item => item.name === "useTHCreateRepostMutation")).toHaveLength(0);
});
