import { expect, onTestFinished, spyOn, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { account, connection, harness, media, now, user } from "./read-fixture";

const root = media("64", user(account.webId, account.username));
const permalink = `https://www.threads.com/@owner/post/${root.code}`;
const path = new URL(permalink).pathname;
const blocked = { status: "blocked", reason: "missing_data", detail: "native_read_reply_shape", nativeScope: "target" } as const;
const query = "BarcelonaPostPageDirectRepliesRefetchQuery";
const payload = (threads: unknown[]) => ({ data: { media: {
  id: root.id, text_post_app_info: { direct_replies: connection(threads) },
} } });
const child = () => {
  const post = media("987654321", user("876543210", "private_fixture_actor"), 1);
  post.caption = { text: "PRIVATE_FIXTURE_BODY_TOKEN_QUERY_AUTH" };
  return post;
};
type Case = {
  readonly label: string;
  readonly change: (post: ReturnType<typeof media>) => unknown;
  readonly predicate: string;
  readonly field: string;
  readonly category: string;
  readonly presence?: "absent";
  readonly unavailable?: true;
  readonly repost?: true;
};
const cases: readonly Case[] = [
  { label: "missing required quote key precedes unavailable and invalid boolean",
    change: p => { Reflect.deleteProperty(p.text_post_app_info.share_info, "quoted_post");
      Object.assign(p.text_post_app_info, { is_post_unavailable: true, can_reply: "PRIVATE_BAD_BOOL" }); return p; },
    predicate: "required_key", field: "share_info.quoted_post", category: "undefined", presence: "absent", unavailable: true },
  { label: "explicit unavailable", change: p => { Object.assign(p.text_post_app_info, { is_post_unavailable: true }); return p; },
    predicate: "unavailable", field: "text_post_app_info.is_post_unavailable", category: "boolean", unavailable: true },
  { label: "explicit repost precedes unavailable", change: p => {
    Object.assign(p.text_post_app_info.share_info, { reposted_post: { private: "PRIVATE_REPOST" } });
    Object.assign(p.text_post_app_info, { is_post_unavailable: true }); return p; },
    predicate: "repost", field: "share_info.reposted_post", category: "object", unavailable: true, repost: true },
  { label: "invalid boolean", change: p => { Object.assign(p.text_post_app_info, { can_reply: "PRIVATE_BAD_BOOL" }); return p; },
    predicate: "boolean", field: "text_post_app_info.can_reply", category: "string" },
  { label: "future time", change: p => { p.taken_at = now / 1000 + 1; return p; },
    predicate: "time", field: "taken_at", category: "number" },
  { label: "shortcode association", change: p => { p.pk = "765432109"; return p; },
    predicate: "shortcode", field: "code", category: "string" },
  { label: "invalid reply author", change: p => { p.text_post_app_info.reply_to_author = { username: "PRIVATE_USERNAME" }; return p; },
    predicate: "reply_author", field: "text_post_app_info.reply_to_author", category: "object" },
  { label: "invalid body", change: p => { Object.assign(p, { caption: { text: { private: "PRIVATE_BAD_BODY" } } }); return p; },
    predicate: "body", field: "caption", category: "object" },
  { label: "null body", change: p => { p.caption = null; return p; },
    predicate: "body", field: "caption", category: "null" },
  { label: "missing identifier", change: p => { Reflect.deleteProperty(p, "fbid"); return p; },
    predicate: "identifier", field: "fbid", category: "undefined", presence: "absent" },
  { label: "non-record row", change: () => ["PRIVATE_ROW"],
    predicate: "record", field: "node", category: "array" },
  { label: "invalid media", change: p => { p.media_type = 99; return p; },
    predicate: "media", field: "media_type", category: "number" },
  { label: "invalid depth", change: p => { p.text_post_app_info.reply_level = 0; return p; },
    predicate: "depth", field: "text_post_app_info.reply_level", category: "number" },
];

test.each(cases)("$label yields only the first finite predicate and preserves target failure", async c => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const valid = child(), bad = c.change(child());
  const h = harness({ scripts: [root], payloads: { [query]: [
    payload([{ posts: connection([valid]) }, { posts: connection([valid, bad, null]) }]),
  ] } });
  const reader = createNativeApiReader(h.context);
  expect(await reader.persona.authoredRepliesPage(permalink, null)).toEqual(blocked);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([{
    event: "native_read_reply_shape_diagnostic", predicate: c.predicate, field: c.field,
    presence: c.presence ?? "present", category: c.category, outer: 1, inner: 1,
    unavailable: c.unavailable ?? false, repost: c.repost ?? false, scope: "target",
  }]);
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE|private_fixture_actor|987654321|876543210|765432109|threads\.com/);
  expect(h.executions).toEqual([{ name: query, variables: {
    postID: root.pk, first: 4, after: null, filterType: null, sortOrder: "recent", nativeProvided: true,
  } }]);
  expect(h.navigations).toEqual([path, path]);
  expect(h.loaded).toEqual([]);
  expect(h.waits).toEqual([]);
  expect(h.context.uncertain.size).toBe(0);
  expect(await reader.port.identity()).toEqual({ status: "ok", value: "owner" });
  expect(h.navigations).toEqual([path, path, "/@owner"]);
});

test.each([
  { label: "absent", edge: {}, presence: "absent", category: "undefined" },
  { label: "present undefined", edge: { node: undefined }, presence: "present", category: "undefined" },
  { label: "present null", edge: { node: null }, presence: "present", category: "null" },
] as const)("$label node retains its actual provider field presence", async c => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const h = harness({ scripts: [root], payloads: { [query]: [
    payload([{ posts: { edges: [c.edge], page_info: connection([]).page_info } }]),
  ] } });

  expect(await createNativeApiReader(h.context).persona.authoredRepliesPage(permalink, null)).toEqual(blocked);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([{
    event: "native_read_reply_shape_diagnostic", predicate: "record", field: "node",
    presence: c.presence, category: c.category, outer: 0, inner: 0,
    unavailable: false, repost: false, scope: "target",
  }]);
});

test("large row ordinals saturate without exposing counts or overwriting the first failure", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const valid = child(), bad = child();
  Reflect.deleteProperty(bad, "fbid");
  const threads = Array.from({ length: 257 }, () => ({ posts: connection([valid]) }));
  threads.push({ posts: connection([...Array.from({ length: 257 }, () => valid), bad, null]) });
  const h = harness({ scripts: [root], payloads: { [query]: [payload(threads)] } });
  expect(await createNativeApiReader(h.context).persona.authoredRepliesPage(permalink, null)).toEqual(blocked);
  expect(log.mock.calls.map(call => JSON.parse(String(call[0])))).toEqual([{
    event: "native_read_reply_shape_diagnostic", predicate: "identifier", field: "fbid",
    presence: "absent", category: "undefined", outer: 255, inner: 255,
    unavailable: false, repost: false, scope: "target",
  }]);
});

test.each(["empty", "valid", "incomplete", "linkage", "rate_limit", "identity"] as const)(
  "%s retains its original success or stop without reply-shape metadata", async kind => {
    const log = spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const row = child();
    const body = kind === "rate_limit" ? { errors: [{ code: 429, retry_after: 7, message: "PRIVATE_ERROR" }] } :
      payload(kind === "empty" ? [] : [{ posts: connection(kind === "linkage" ? [] : [row], kind === "incomplete",
        kind === "incomplete" ? "PRIVATE_CURSOR" : null) }]);
    const h = harness({ scripts: [root], payloads: { [query]: [body] },
      ...(kind === "identity" ? { viewer: { id: "999", username: "owner" } } : {}) });
    const reader = createNativeApiReader(h.context);
    const result = await reader.persona.authoredRepliesPage(permalink, null);
    if (kind === "empty" || kind === "valid" || kind === "incomplete") {
      expect(result.status).toBe("ok");
      if (result.status !== "ok") throw new Error("expected parsed reply page");
      expect(result.value.rows).toEqual([]);
      expect(result.value.childrenComplete).toBe(kind !== "incomplete");
    } else {
      expect(result).toEqual(kind === "linkage"
        ? { status: "blocked", reason: "missing_data", detail: "native_read_reply_linkage", nativeScope: "target" }
        : kind === "identity" ? { status: "blocked", reason: "identity_mismatch", detail: "native_read_viewer", nativeScope: "instance" }
        : { status: "blocked", reason: "rate_limit", detail: "native_read_provider_wait", retryAt: now + 7000, nativeScope: "instance" });
      if (result.status !== "blocked") throw new Error("expected original blocked result");
      const { nativeScope, ...publicFailure } = result;
      const count = h.navigations.length;
      const next = await reader.port.identity();
      expect(next).toEqual(kind === "linkage" ? { status: "ok", value: "owner" } : publicFailure);
      expect(h.navigations).toHaveLength(count + (kind === "linkage" ? 1 : 0));
    }
    expect(log.mock.calls).toEqual(kind === "rate_limit" ? [[JSON.stringify({
      event: "native_read_provider_wait_diagnostic", mode: "replies", ownerPath: true, deadline: true })]] : []);
    expect(h.waits).toEqual(kind === "rate_limit" ? [now + 7000] : []);
    expect(h.executions.map(e => e.name)).toEqual(kind === "identity" ? [] : [query]);
    expect(h.context.uncertain.size).toBe(0);
  },
);
