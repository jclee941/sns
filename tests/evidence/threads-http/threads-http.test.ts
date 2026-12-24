import { describe, expect, test } from "bun:test";
import { createThreadsHttp } from "../../../src/integrations/threads-http";

const options = { token: "secret-token", expectedAppId: "123", expectedUsername: "Owner", now: () => 42 };
function wire(...responses: Response[]) {
  const requests: Request[] = [];
  const client = createThreadsHttp({ ...options, fetch: async request => {
    requests.push(request);
    const response = responses.shift();
    if (!response) throw new Error("unexpected request");
    return response;
  } });
  return { client, requests };
}
const json = (data: unknown, status = 200) => Response.json(data, { status });

describe("Threads HTTP wire contract", () => {
  test("permissions bind valid token data to the expected account without exposing provider bodies", async () => {
    const { client, requests } = wire(
      json({ data: { is_valid: true, user_id: "123", scopes: ["threads_basic", "threads_keyword_search"] } }),
      json({ data: { is_valid: true, user_id: "999", scopes: [] } }),
      json({ data: { is_valid: false, user_id: "123", scopes: [] } }),
      json({ data: { is_valid: true, user_id: "123", scopes: ["ok", 1] } }),
      json({ error: { code: 10, message: "secret-token" } }, 403),
    );
    expect(await client.permissions()).toEqual({ status: "ok", value: ["threads_basic", "threads_keyword_search"] });
    expect(await client.permissions()).toEqual({ status: "account_mismatch" });
    expect(await client.permissions()).toEqual({ status: "missing_data" });
    expect(await client.permissions()).toEqual({ status: "missing_data" });
    expect(await client.permissions()).toEqual({ status: "api_error", httpStatus: 403, apiCode: 10, apiSubcode: null });
    const url = new URL(requests[0]!.url);
    expect([url.pathname, url.searchParams.get("input_token"), requests[0]!.headers.get("authorization")])
      .toEqual(["/v1.0/debug_token", "secret-token", "Bearer secret-token"]);
  });
  test("keyword search requests recent unrestricted results and preserves cursor and quote metadata", async () => {
    const { client, requests } = wire(
      json({ data: [{ id: "1", is_quote_post: true }, { id: "2", is_quote_post: false }], paging: { cursors: { after: "next" } } }),
      json({ data: [{ id: "3", is_quote_post: "true" }] }),
      json({ error: { code: 10, message: "secret-token" } }, 403),
    );
    expect(await client.keywordSearch("hello", 25, "previous")).toEqual({
      status: "ok", value: { data: [{ id: "1", is_quote_post: true }, { id: "2", is_quote_post: false }], after: "next" },
    });
    expect(await client.keywordSearch("hello", 25)).toEqual({ status: "missing_data" });
    expect(await client.keywordSearch("hello", 25)).toEqual({ status: "api_error", httpStatus: 403, apiCode: 10, apiSubcode: null });
    const url = new URL(requests[0]!.url);
    expect([url.pathname, url.searchParams.get("q"), url.searchParams.get("search_type"), url.searchParams.get("search_mode"),
      url.searchParams.get("limit"), url.searchParams.get("after"), url.searchParams.has("media_type")])
      .toEqual(["/v1.0/keyword_search", "hello", "RECENT", "KEYWORD", "25", "previous", false]);
    expect(url.searchParams.get("fields")?.split(",")).toContain("is_quote_post");
  });
  test("keyword search rejects invalid input before sending a request", async () => {
    const { client, requests } = wire();
    for (const [query, limit, after] of [[" ", 10, undefined], ["a".repeat(201), 10, undefined],
      ["valid", 0, undefined], ["valid", 101, undefined], ["valid", 10, "bad cursor"]] as const) {
      expect(await client.keywordSearch(query, limit, after)).toEqual({ status: "invalid_input" });
    }
    expect(requests).toHaveLength(0);
  });
  test("identity binds both app-scoped user ID and username", async () => {
    const { client, requests } = wire(json({ id: "123", username: "owner" }), json({ id: "123", username: "other" }), json({ id: "999", username: "Owner" }));
    expect(await client.identity()).toEqual({ status: "ok", value: { id: "123", username: "owner" } });
    expect(await client.identity()).toEqual({ status: "account_mismatch" });
    expect(await client.identity()).toEqual({ status: "account_mismatch" });
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer secret-token");
    expect(requests[0]!.url).not.toContain("secret-token");
    expect(requests[0]!.redirect).toBe("error");
  });
  test("reads preserve exact reply metadata and do not invent it", async () => {
    const { client, requests } = wire(
      json({ id: "9", username: "a", text: "hi", permalink: "https://threads.com/x", timestamp: "today", media_type: "TEXT_POST", is_reply: true, replied_to: { id: "8" }, root_post: { id: "7" } }),
      json({ data: [{ id: "9" }], paging: { cursors: { after: "next" } } }),
      json({ data: [{ id: "10", replied_to: { id: "9" } }] }),
    );
    expect(await client.post("9")).toEqual({ status: "ok", value: { id: "9", username: "a", text: "hi", permalink: "https://threads.com/x", timestamp: "today", media_type: "TEXT_POST", is_reply: true, replied_to: { id: "8" }, root_post: { id: "7" } } });
    expect(await client.ownPosts(10)).toEqual({ status: "ok", value: { data: [{ id: "9" }], after: "next" } });
    expect(await client.replies("9", 5)).toEqual({ status: "ok", value: { data: [{ id: "10", replied_to: { id: "9" } }] } });
    expect(new URL(requests[1]!.url).pathname).toBe("/v1.0/123/threads");
    expect(new URL(requests[2]!.url).pathname).toBe("/v1.0/9/replies");
  });
  test("each write makes exactly one authenticated request and requires a real ID", async () => {
    const { client, requests } = wire(json({ id: "1" }), json({ id: "2" }), json({ id: "3" }), json({ id: "4" }), json({ success: true }));
    expect(await client.createText({ text: "reply", replyTo: "8" })).toEqual({ status: "ok", value: { id: "1" } });
    expect(await client.createImage({ text: "photo", imageUrl: "https://example.com/photo.jpg" })).toEqual({ status: "ok", value: { id: "2" } });
    expect(await client.publish("2")).toEqual({ status: "ok", value: { id: "3" } });
    expect(await client.repost("8")).toEqual({ status: "ok", value: { id: "4" } });
    expect(await client.repost("8")).toEqual({ status: "uncertain", reason: "invalid_response" });
    expect(requests.map(x => new URL(x.url).pathname)).toEqual(["/v1.0/123/threads", "/v1.0/123/threads", "/v1.0/123/threads_publish", "/v1.0/8/repost", "/v1.0/8/repost"]);
    expect(new URLSearchParams(await requests[0]!.text()).get("reply_to_id")).toBe("8");
    expect(new URLSearchParams(await requests[1]!.text()).get("image_url")).toBe("https://example.com/photo.jpg");
    expect(requests.every(x => x.method === "POST" && !x.url.includes("secret-token") && x.headers.get("authorization") === "Bearer secret-token")).toBe(true);
  });
  test.each(["", "a".repeat(51), " leading", "trailing ", "hot.deal", "hot&deal", "hot\u0000deal", "hot\u0085deal"])(
    "carousel refuses invalid topic tag %j without sending a request", async topicTag => {
      const { client, requests } = wire();
      expect(await client.createCarousel({ text: "caption", children: ["1", "2", "3"], topicTag }))
        .toEqual({ status: "invalid_input" });
      expect(requests).toHaveLength(0);
    });
  test("paged reads resume from the exact provider cursor and the conversation is read oldest first", async () => {
    const { client, requests } = wire(json({ data: [{ id: "11" }], paging: { cursors: { after: "c2" } } }),
      json({ data: [{ id: "12", replied_to: { id: "9" }, root_post: { id: "9" } }] }), json({ data: [] }));
    expect(await client.ownPosts(25, "c1")).toEqual({ status: "ok", value: { data: [{ id: "11" }], after: "c2" } });
    expect(await client.conversation("9", 50, "c2")).toEqual({ status: "ok", value: { data: [{ id: "12", replied_to: { id: "9" }, root_post: { id: "9" } }] } });
    expect(await client.replies("12", 100)).toEqual({ status: "ok", value: { data: [] } });
    expect(await client.conversation("9", 50, "bad cursor")).toEqual({ status: "invalid_input" });
    const [posts, conversation, replies] = requests.map(request => new URL(request.url));
    expect([posts?.pathname, posts?.searchParams.get("after")]).toEqual(["/v1.0/123/threads", "c1"]);
    expect([conversation?.pathname, conversation?.searchParams.get("after"), conversation?.searchParams.get("reverse")])
      .toEqual(["/v1.0/9/conversation", "c2", "false"]);
    expect(replies?.searchParams.has("after")).toBe(false);
    expect(requests).toHaveLength(3);
  });
  test("a text reply is one documented auto-published write and its ID is returned only as a claim", async () => {
    const { client, requests } = wire(json({ id: "77" }), json({ error: { code: 100 } }, 400));
    expect(await client.replyText({ text: "반하리", replyTo: "12" })).toEqual({ status: "ok", value: { id: "77" } });
    expect(await client.replyText({ text: "반하리", replyTo: "12" })).toEqual({ status: "api_error", httpStatus: 400, apiCode: 100, apiSubcode: null });
    expect(await client.replyText({ text: " ", replyTo: "12" })).toEqual({ status: "invalid_input" });
    const body = new URLSearchParams(await requests[0]!.text());
    expect(Object.fromEntries(body)).toEqual({ media_type: "TEXT", text: "반하리", reply_to_id: "12", auto_publish_text: "true" });
    expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([["POST", "/v1.0/123/threads"], ["POST", "/v1.0/123/threads"]]);
  });
  test("container status and verified owner follower total use official shapes", async () => {
    const { client, requests } = wire(json({ status: "PUBLISHED" }), json({ id: "123", username: "Owner" }), json({ data: [{ name: "followers_count", total_value: { value: 17 } }] }));
    expect(await client.container("2")).toEqual({ status: "ok", value: { status: "PUBLISHED" } });
    expect(await client.followers()).toEqual({ status: "ok", value: { source: "threads_graph_insights", observedAt: 42, account: { id: "123", username: "Owner" }, count: 17 } });
    expect(new URL(requests[2]!.url).pathname).toBe("/v1.0/123/threads_insights");
    expect(new URL(requests[2]!.url).searchParams.get("metric")).toBe("followers_count");
  });
  test("malformed, large, error and network responses remain sanitized and uncertain for writes", async () => {
    const { client, requests } = wire(new Response("bad"), json({ error: { code: 10, message: "secret-token", error_subcode: 123 } }, 403), new Response("x".repeat(1_048_577)), json({ id: "3" }, 503));
    expect(await client.createText({ text: "a" })).toEqual({ status: "uncertain", reason: "invalid_response" });
    const failure = await client.post("2");
    expect(failure).toEqual({ status: "api_error", httpStatus: 403, apiCode: 10, apiSubcode: 123 });
    expect(JSON.stringify(failure)).not.toContain("secret-token");
    expect(await client.post("2")).toEqual({ status: "invalid_response" });
    expect(await client.publish("3")).toEqual({ status: "uncertain", reason: "server" });
    expect(await client.publish("3")).toEqual({ status: "uncertain", reason: "network" });
    expect(requests).toHaveLength(5);
  });
  test("missing data and invalid inputs never become success", async () => {
    const { client, requests } = wire(json({ data: [{ id: "1", replied_to: {} }] }), json({ id: "123", username: "Owner" }), json({ data: [{ name: "followers_count" }] }));
    expect(await client.replies("2", 10)).toEqual({ status: "missing_data" });
    expect(await client.followers()).toEqual({ status: "missing_data" });
    expect(await client.publish("../escape")).toEqual({ status: "invalid_input" });
    expect(requests).toHaveLength(3);
  });
});
