import { expect, test } from "bun:test";
import { createThreadsWebHttp } from "../../../src/integrations/threads-web-http";
import type { ThreadsSession } from "../../../src/integrations/threads-session";
import { WEB_OPERATIONS } from "../../../src/engagement/web-api-contracts";

const now = 1_793_548_800_000;
const session: ThreadsSession = { version: 1, account: { webId: "10001", username: "fixture_owner" },
  cookie: "sessionid=synthetic_session; ds_user_id=10001; csrftoken=old_fixture", capturedAt: now - 1000, expiresAt: now + 1000 };
const operation = { id: "12345", name: "FixtureQuery", path: "/api/graphql", mutation: false } as const;
const bootstrap = (viewer: string, randomize = false) => '<script type="application/json">' + JSON.stringify({ define: [
  ["BarcelonaSharedData", [], { viewer: { id: viewer, username: "fixture_owner" } }],
  ["CurrentUserInitialData", [], { USER_ID: "0", NON_FACEBOOK_USER_ID: "40001" }],
  ["RelayAPIConfigDefaults", [], { actorID: "90001" }],
  ["DTSGInitialData", [], { token: "fixture_token" }],
  ["LSD", [], { token: "fixture_lsd" }],
  ["InstagramSecurityConfig", [], { csrf_token: "fresh_header_fixture" }],
  ["SiteData", [], { comet_env: 29 }],
  ["SprinkleConfig", [], { param_name: "jazoest", version: 2, should_randomize: randomize }],
] }) + "</script>";

test.each([false, true])("HTTP query uses the source actor and CSRF policy without exposing bootstrap values: randomize=%s", async randomize => {
  const client = createThreadsWebHttp(session, { now: () => now, fetch: async request => {
    if (request.method === "GET") return new Response(bootstrap("10001", randomize), {
      headers: { "set-cookie": "csrftoken=fresh_cookie_fixture; Path=/; Secure" },
    });
    const body = new URLSearchParams(await request.text());
    if (request.headers.get("X-CSRFToken") !== "fresh_header_fixture" ||
      !request.headers.get("Cookie")?.includes("csrftoken=fresh_cookie_fixture") ||
      body.get("fb_dtsg") !== "fixture_token" || body.get("lsd") !== "fixture_lsd" ||
      body.get("__comet_req") !== "29" || body.get("doc_id") !== "12345" || body.get("av") !== "90001" ||
      body.get("jazoest") !== (randomize ? "" : "2") + [..."fixture_token"].reduce((sum, char) => sum + char.charCodeAt(0), 0)) {
      return Response.json({ error: 1357054 });
    }
    return Response.json({ data: { viewer: { id: "10001" } } });
  } });

  const result = await client.graphql(operation, {});

  expect(result).toEqual({ status: "ok", value: { viewer: { id: "10001" } } });
  expect(JSON.stringify(result)).not.toContain("fixture_token");
  expect(JSON.stringify(result)).not.toContain("synthetic_session");
});

test("a fresh mismatched viewer prevents any authenticated GraphQL request", async () => {
  let writes = 0;
  const client = createThreadsWebHttp(session, { now: () => now, fetch: async request => {
    if (request.method === "POST") { writes++; return Response.json({ data: {} }); }
    return new Response(bootstrap("10002"));
  } });

  const result = await client.graphql({ ...operation, mutation: true }, {});

  expect(result).toEqual({ status: "identity_mismatch" });
  expect(writes).toBe(0);
});

test("an ambiguous mutation is sent once and remains uncertain", async () => {
  let writes = 0;
  const client = createThreadsWebHttp(session, { now: () => now, fetch: async request => {
    if (request.method === "GET") return new Response(bootstrap("10001"));
    writes++;
    throw new TypeError("synthetic network interruption");
  } });

  const result = await client.graphql({ ...operation, mutation: true }, {});

  expect(result).toEqual({ status: "uncertain" });
  expect(writes).toBe(1);
});

test("current operations use the authenticated API entrypoint", () => {
  for (const current of Object.values(WEB_OPERATIONS)) expect(current.path).toBe("/api/graphql");
});

test.each([false, true])("a non-JSON redirect is classified before parsing and is never retried: mutation=%s", async mutation => {
  let posts = 0;
  const client = createThreadsWebHttp(session, { now: () => now, fetch: async request => {
    if (request.method === "GET") return new Response(bootstrap("10001"));
    posts++;
    expect(request.redirect).toBe("manual");
    return new Response("redirect", { status: 302, headers: { location: "https://www.threads.com/" } });
  } });
  expect(await client.graphql({ ...operation, mutation }, {})).toEqual(mutation
    ? { status: "uncertain" }
    : { status: "provider_error", httpStatus: 302, code: null });
  expect(posts).toBe(1);
});

test("a positive rate-limit response holds further requests until its deadline and refreshes identity afterward", async () => {
  let clock = now, posts = 0, reads = 0;
  const retained: number[] = [];
  const client = createThreadsWebHttp({ ...session, expiresAt: now + 7_200_000 }, {
    now: () => clock, onRateLimit: async retryAt => { retained.push(retryAt); },
    fetch: async request => {
      if (request.method === "GET") { reads++; return new Response(bootstrap("10001")); }
      posts++;
      return posts === 1
        ? Response.json({ errors: [{ code: 1675004, message: "private provider detail" }] }, {
          headers: { "retry-after": "120" },
        })
        : Response.json({ data: { viewer: { id: "10001" } } });
    },
  });
  const held = { status: "rate_limited", retryAt: now + 120_000 } as const;
  expect(await client.graphql(operation, {})).toEqual(held);
  expect(await client.read("/@fixture_owner")).toEqual(held);
  expect(await client.graphql({ ...operation, mutation: true }, {})).toEqual(held);
  expect(await client.rest("POST", "/api/v1/media/123/like/")).toEqual(held);
  expect({ reads, posts, retained }).toEqual({ reads: 1, posts: 1, retained: [held.retryAt] });
  clock = held.retryAt;
  expect(await client.graphql(operation, {})).toEqual({ status: "ok", value: { viewer: { id: "10001" } } });
  expect({ reads, posts }).toEqual({ reads: 2, posts: 2 });
});

test.each([
  { header: "120", delay: 120_000 },
  { header: "7200", delay: 7_200_000 },
  { header: new Date(now + 7_200_000).toUTCString(), delay: 7_200_000 },
  { header: "172800", delay: 172_800_000 },
  { header: "0", delay: 0 },
  { header: "-1", delay: 0 },
  { header: new Date(now - 60_000).toUTCString(), delay: 0 },
  { header: "invalid", delay: 0 },
  { header: "9007199254740991", delay: 0 },
  { header: null, delay: 0 },
])("an HTTP 429 honors only the provider's Retry-After without adding or truncating a wait: %j", async ({ header, delay }) => {
  const client = createThreadsWebHttp(session, { now: () => now, fetch: async () =>
    new Response("private refusal", { status: 429, headers: header === null ? {} : { "retry-after": header } }),
  });
  expect(await client.read("/@fixture_owner")).toEqual({ status: "rate_limited", retryAt: now + delay });
});

test.each([429, 1675004])("a rate limit without a deadline stops this client but permits the next run: %s", async code => {
  let reads = 0, posts = 0;
  const retained: number[] = [];
  const fetcher = async (request: Request): Promise<Response> => {
    if (request.method === "GET") { reads++; return new Response(bootstrap("10001")); }
    posts++;
    if (posts === 1) return code === 429
      ? new Response("private refusal", { status: 429 })
      : Response.json({ errors: [{ code }] });
    return Response.json({ data: { viewer: { id: "10001" } } });
  };
  const client = createThreadsWebHttp(session, { now: () => now, fetch: fetcher,
    onRateLimit: async retryAt => { retained.push(retryAt); } });
  const stopped = { status: "rate_limited", retryAt: now } as const;

  expect(await client.graphql(operation, {})).toEqual(stopped);
  expect(await client.read("/@fixture_owner")).toEqual(stopped);
  expect(await client.graphql({ ...operation, mutation: true }, {})).toEqual(stopped);
  expect(await client.rest("POST", "/api/v1/media/123/like/")).toEqual(stopped);
  expect(await client.uploadPhoto("123", new Uint8Array([1]), "image/png", { width: 1, height: 1 })).toEqual(stopped);
  expect({ reads, posts, retained }).toEqual({ reads: 1, posts: 1, retained: [now] });

  const next = createThreadsWebHttp(session, { now: () => now, fetch: fetcher });
  expect(await next.graphql(operation, {})).toEqual({ status: "ok", value: { viewer: { id: "10001" } } });
  expect({ reads, posts }).toEqual({ reads: 2, posts: 2 });
});

test("a server-error mutation remains uncertain even if its error object names a rate limit", async () => {
  const client = createThreadsWebHttp(session, { now: () => now, fetch: async request =>
    request.method === "GET" ? new Response(bootstrap("10001")) :
      Response.json({ errors: [{ code: 1675004 }] }, { status: 503 }),
  });
  expect(await client.graphql({ ...operation, mutation: true }, {})).toEqual({ status: "uncertain" });
});
