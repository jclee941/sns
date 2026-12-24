import { expect, test } from "bun:test";
import { graphHoldUpdates, providerHolds, webHoldUpdates } from "../../../src/engagement/provider-holds";
import { holdOf } from "../../../src/review/review-publish";
import { createThreadsHttp } from "../../../src/integrations/threads-http";
import { createOfficialIncoming } from "../../../src/engagement/official-incoming";

const T = 1_793_548_800_000;

test.each([
  { label: "a shared deadline explained by a web wait holds only the web",
    env: { SNS_ENGAGEMENT_RETRY_AT: String(T), SNS_WEB_RETRY_AT: String(T) }, web: T, graph: 0 },
  { label: "an unexplained legacy deadline holds Graph too until it expires",
    env: { SNS_ENGAGEMENT_RETRY_AT: String(T) }, web: T, graph: T },
  { label: "a Graph wait never holds the web", env: { SNS_GRAPH_RETRY_AT: String(T) }, web: 0, graph: T },
])("$label", ({ env, web, graph }) => {
  expect(providerHolds(env)).toEqual({ web, graph });
});

test("a web extension cannot erase a concurrent unexplained deadline or shorten the deadline web consumers read", () => {
  // Given: an unexplained legacy deadline and a shorter recorded web wait.
  const env = { SNS_ENGAGEMENT_RETRY_AT: String(T + 5000), SNS_WEB_RETRY_AT: String(T) };
  // When: a later web wait is retained.
  const updates = webHoldUpdates(env, T + 9000);
  const after = { ...env, ...updates };
  // Then: every web consumer waits for the longest web deadline and Graph still waits for the unexplained one.
  expect(updates).toEqual({ SNS_ENGAGEMENT_RETRY_AT: String(T + 9000), SNS_WEB_RETRY_AT: String(T + 9000), SNS_GRAPH_RETRY_AT: String(T + 5000) });
  expect(providerHolds(after)).toEqual({ web: T + 9000, graph: T + 5000 });
  expect(webHoldUpdates(after, T + 1000)).toEqual({});
});

test("a recorded web wait above an operator-lowered shared deadline still reaches every web consumer", () => {
  expect(webHoldUpdates({ SNS_ENGAGEMENT_RETRY_AT: String(T), SNS_WEB_RETRY_AT: String(T + 7000) }, T + 1000))
    .toEqual({ SNS_ENGAGEMENT_RETRY_AT: String(T + 7000) });
});

test("Graph waits only move forward and an old permission note is not a provider deadline", () => {
  expect(graphHoldUpdates({ SNS_GRAPH_RETRY_AT: String(T) }, T - 1)).toEqual({});
  expect(graphHoldUpdates({ SNS_GRAPH_RETRY_AT: String(T) }, T + 1)).toEqual({ SNS_GRAPH_RETRY_AT: String(T + 1) });
  expect(providerHolds({ SNS_WRITES_PAUSED_REASON: "meta_api_access_blocked_200" })).toEqual({ web: 0, graph: 0 });
  expect(() => providerHolds({ SNS_WEB_RETRY_AT: "soon" })).toThrow();
});

test("web publishing honors its own deadline without inheriting a Graph-only wait", () => {
  expect(holdOf({ SNS_ENGAGEMENT_RETRY_AT: "0", SNS_WEB_RETRY_AT: String(T) }, {}, T - 1))
    .toEqual({ status: "wait", retryAt: T });
  expect(holdOf({ SNS_GRAPH_RETRY_AT: String(T) }, {}, T - 1)).toBeNull();
  expect(() => holdOf({ SNS_WEB_RETRY_AT: "later" }, {}, T - 1)).toThrow();
});

test.each([
  { header: "120", delay: 120_000 },
  { header: new Date(T + 75_000).toUTCString(), delay: 75_000 },
])("official API preserves the provider Retry-After deadline: $header", async ({ header, delay }) => {
  const http = createThreadsHttp({
    token: "fixture-token", expectedAppId: "70007", expectedUsername: "demo_acct", now: () => T,
    fetch: async () => Response.json({ error: { code: 4 } }, { status: 429, headers: { "retry-after": header } }),
  });
  const official = createOfficialIncoming(http, "demo_acct", () => T);
  expect(await official.identity()).toMatchObject({ status: "blocked", reason: "rate_limit", retryAt: T + delay });
});
