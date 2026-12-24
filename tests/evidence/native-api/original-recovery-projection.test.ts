import { expect, onTestFinished, spyOn, test } from "bun:test";
import { readFailureScope, type BrowserBlocked, type Page, type Sdk } from "../../../src/engagement/browser";
import { createThreadsNativeApi } from "../../../src/engagement/native-api";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { setRuntime } from "../shared/fixture-loader";
import { account, connection, harness, media, now, user, requestRoutes, type NativeRoutingSdk } from "./read-fixture";

const input = { username: "actor", postId: "964" } as const;
const feed = (rows: readonly unknown[], more = false, after: string | null = null) => ({
  data: { xdt_text_app_user: { id: "200" },
    mediaData: connection(rows.map(post => ({ thread_items: [{ post }] })), more, after) },
});
function setup(pages: readonly unknown[], canonical = media(), profile: unknown = undefined) {
  const author = user(); author.friendship_status.following = true;
  const h = harness({ byPath: { "/@actor": [user()], "/@actor/post/BA": [canonical] },
    payloads: { BarcelonaProfileThreadsTabDirectQuery: pages,
      BarcelonaProfilePageDirectQuery: [profile ?? { data: { user: author } }] } });
  return { ...h, reader: createNativeApiReader(h.context) };
}
function exact(h: ReturnType<typeof setup>) {
  const read = h.reader.port.originalPost;
  if (read === undefined) throw new TypeError("Exact original capability unavailable");
  return read(input);
}
function capture() {
  const lines: unknown[][] = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => { lines.push(args); });
  onTestFinished(() => spy.mockRestore());
  return lines;
}

test.each(["before", "after", "separate", "foreign"] as const)(
  "exact original projects a distinct null-reply-author row %s", async position => {
    const target = media(), side = media("65", position === "foreign" ? user("300", "foreign") : user(), 1);
    side.text_post_app_info.reply_to_author = null;
    const rows = position === "before" ? [side, target] : [target, side];
    const page = position === "separate" ? feed(rows) : { data: {
      xdt_text_app_user: { id: "200" },
      mediaData: connection([{ thread_items: rows.map(post => ({ post })) }], true, "unused"),
    } };
    const h = setup([page]), lines = capture();

    expect(await exact(h)).toMatchObject({ status: "ok", value: { id: "964", evidence: { following: true } } });
    expect(lines).toEqual([]);
    expect(h.navigations).toEqual(["/@actor", "/@actor/post/BA", "/@actor"]);
    expect(h.context.uncertain.size).toBe(0);
  },
);

test.each(["caption", "has_liked", "taken_at", "media_type", "text_post_app_info"] as const)(
  "exact projection omits distinct side metadata %s only on the positive page", async key => {
    const side = media("65"); Reflect.deleteProperty(side, key);
    const h = setup([feed([media(), side])]);

    expect(await exact(h)).toMatchObject({ status: "ok", value: { id: "964" } });
  },
);

test.each(["fbid", "pk", "id", "code", "user", "author-id", "author-name", "wrong-code"] as const)(
  "exact projection blocks unknown or contradictory side identity %s", async key => {
    const side = media("65");
    if (key === "author-id") Reflect.deleteProperty(side.user, "pk");
    else if (key === "author-name") Reflect.deleteProperty(side.user, "username");
    else if (key === "wrong-code") side.code = "BA";
    else Reflect.deleteProperty(side, key);
    Reflect.deleteProperty(side, "has_liked");
    const h = setup([feed([media(), side])]);

    expect(await exact(h)).toMatchObject({ status: "blocked", detail: "native_read_feed_post" });
    expect(h.navigations).toEqual(["/@actor"]);
  },
);

for (const earlier of [false, true]) for (const malformed of [false, true]) {
  test.each(["media", "provider", "foreign-media", "author-id", "author-name", "duplicate"] as const)(
    `exact read blocks %s association earlier=${earlier} malformed=${malformed}`, async kind => {
      const target = media(), side = kind === "media" || kind === "foreign-media" ? media() : media("65");
      if (kind === "duplicate") { side.fbid = target.fbid; side.pk = target.pk; side.code = target.code; side.id = target.id; }
      if (kind === "media" || kind === "foreign-media") side.fbid = "965";
      if (kind === "foreign-media") { side.user = user("300", "foreign"); side.id = "64_300"; }
      if (kind === "provider") side.id = target.id;
      if (kind === "author-id") side.user.username = "foreign";
      if (kind === "author-name") side.user.pk = "300";
      if (malformed) Reflect.deleteProperty(side, "has_liked");
      const h = setup(earlier ? [feed(kind === "duplicate" ? [side, side] : [side], true, "older"), feed([target])] : [feed([target, side])]);

      expect(await exact(h)).toMatchObject({ status: "blocked", reason: "missing_data" });
      expect(h.navigations.every(path => path === "/@actor")).toBe(true);
      expect(h.context.uncertain.size).toBe(0);
    },
  );
}

test.each(["before-positive", "unscoped", "malformed-target", "conflicting-side"] as const)(
  "%s remains strict rather than omitting an uncertain row", async kind => {
    const target = media(), side = media("65", user(), 1);
    side.text_post_app_info.reply_to_author = null;
    if (kind === "malformed-target") Reflect.deleteProperty(target, "has_liked");
    const pages = kind === "before-positive" ? [feed([side], true, "older"), feed([target])] :
      [feed(kind === "conflicting-side" ? [target, side, { ...side, fbid: "966" }] : [target, side])];
    const h = setup(pages);

    const result = kind === "unscoped" ? await h.reader.port.latestPost("actor") : await exact(h);

    expect(result).toMatchObject({ status: "blocked", detail: "native_read_feed_post" });
    expect(h.navigations).toEqual(["/@actor"]);
  },
);

test.each(["positive-page", "earlier-page", "across-earlier-pages", "earlier-and-positive"] as const)(
  "identical positively distinct non-target repeats preserve exact proof on %s", async kind => {
    const target = media(), side = media("65"), repeated = structuredClone(side);
    const pages = kind === "positive-page" ? [feed([target, side, repeated])] :
      kind === "earlier-page" ? [feed([side, repeated], true, "older"), feed([target])] :
      kind === "across-earlier-pages" ? [feed([side], true, "one"), feed([repeated], true, "two"), feed([target])] :
      [feed([side], true, "older"), feed([target, repeated])];
    const h = setup(pages), lines = capture();

    expect(await exact(h)).toMatchObject({ status: "ok", value: { id: "964", evidence: { following: true } } });
    expect(lines).toEqual([]);
    expect(h.context.uncertain.size).toBe(0);
  },
);

for (const shape of ["valid", "missing-like", "null-reply-author"] as const) test.each(["post-namespace", "author-mapping"] as const)(
  `positive-page side preserves earlier %s conflicts with ${shape} metadata`, async kind => {
    const prior = media("65", user("300", "foreign"));
    const side = kind === "post-namespace" ? structuredClone(prior) : media("66", user("400", "foreign"));
    if (kind === "post-namespace") side.fbid = "966";
    switch (shape) {
      case "valid": break;
      case "missing-like": Reflect.deleteProperty(side, "has_liked"); break;
      case "null-reply-author":
        side.text_post_app_info.is_reply = true; side.text_post_app_info.reply_level = 1;
        side.text_post_app_info.reply_to_author = null; break;
      default: { const impossible: never = shape; throw new TypeError(`Unexpected metadata shape: ${impossible}`); }
    }
    const h = setup([feed([prior], true, "older"), feed([media(), side])]);

    expect(await exact(h)).toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_read_feed_post" });
    expect(h.navigations).toEqual(["/@actor", "/@actor"]);
    expect(h.context.uncertain.size).toBe(0);
  },
);

test("a fully parsed distinct foreign row on an earlier page does not prevent exact proof", async () => {
  const side = media("65", user("300", "foreign"));
  const h = setup([feed([side], true, "older"), feed([media()])]);

  expect(await exact(h)).toMatchObject({ status: "ok", value: { id: "964", evidence: { following: true } } });
  expect(h.navigations).toEqual(["/@actor", "/@actor", "/@actor/post/BA", "/@actor"]);
});

test("a profile feed without its owner field is associated by each row's author, and a foreign-only page is not empty", async () => {
  // 2026-11-27 live read: the profile feed returned only `mediaData` and `viewer`, so every profile read failed association.
  const bare = (rows: readonly unknown[]) => ({ data: { viewer: {},
    mediaData: connection(rows.map(post => ({ thread_items: [{ post }] }))) } });
  expect(await exact(setup([bare([media()])]))).toMatchObject({ status: "ok", value: { id: "964" } });
  const foreign = setup([bare([media("65", user("300", "foreign"))])]);
  expect(await foreign.reader.port.latestPost("actor")).toMatchObject({ status: "blocked", detail: "native_read_feed_association" });
});

test.each([
  ["feed", "feed_post"], ["feed", "feed_thread"], ["feed", "feed_association"],
  ["feed", "posts_pagination"], ["feed", "posts_incomplete"],
  ["selection", "original_unavailable"], ["canonical", "original_changed"],
  ["profile", "profile_association"], ["profile", "original_relation"],
] as const)("blocked original emits one bounded %s/%s diagnostic", async (stage, detail) => {
  const target = media(), changed = media(), author = user(), side = media("65");
  target.caption = { text: "BODY_SECRET_CANARY" }; changed.caption = target.caption;
  let pages: readonly unknown[] = [feed([target])], profile: unknown = { data: { user: author } };
  if (detail === "feed_post") { Reflect.deleteProperty(side, "fbid"); pages = [feed([target, side])]; }
  if (detail === "feed_thread") pages = [{ data: { xdt_text_app_user: { id: "200" }, mediaData: connection([{}]) } }];
  if (detail === "feed_association") pages = [{ data: { xdt_text_app_user: { id: "201" }, mediaData: connection([]) } }];
  if (detail === "posts_pagination") pages = [feed([], true, "one"), feed([], true, "two"), feed([], true, "one")];
  if (detail === "posts_incomplete") pages = Array.from({ length: 5 }, (_, i) => feed([], true, `cursor${i}`));
  if (detail === "original_unavailable") pages = [feed([])];
  if (detail === "original_changed") changed.caption = { text: "CHANGED_SECRET_CANARY" };
  if (detail === "profile_association") Reflect.deleteProperty(author.friendship_status, "followed_by");
  if (detail === "original_relation") { author.friendship_status.following = true; author.friendship_status.outgoing_request = true; }
  const h = setup(pages, changed, profile), lines = capture();

  const result = await exact(h);
  expect(result).toMatchObject({ status: "blocked", detail: `native_read_${detail}` });
  if (detail === "posts_incomplete") expect(readFailureScope(result)).toBe("target");
  if (detail === "posts_pagination") expect(readFailureScope(result)).toBeUndefined();
  expect(lines).toEqual([[JSON.stringify({ event: "native_original_read_blocked", stage,
    reason: "missing_data", detail: `native_read_${detail}` })]]);
});

for (const stage of ["feed", "profile"] as const) test.each([false, true])(
  `${stage} provider wait=%s emits only closed classification without provider message or deadline`, async wait => {
    const failure = { errors: [{ code: wait ? 1675004 : 1, retry_after: 60, message: "PROVIDER_SECRET_CANARY" }] };
    const h = setup(stage === "feed" ? [failure] : [feed([media()])], media(),
      stage === "profile" ? failure : undefined), lines = capture();

    const reason = !wait ? "browser_error" : stage === "feed" ? "missing_data" : "rate_limit";
    const detail = !wait ? "native_read_provider_rejected" : stage === "feed" ? "native_read_posts_wait" : "native_read_provider_wait";
    expect(await exact(h)).toMatchObject({ status: "blocked", reason, detail });
    expect(lines).toEqual([
      ...(wait ? [[JSON.stringify({ event: "native_read_provider_wait_diagnostic", mode: stage === "feed" ? "posts" : "profile",
        ownerPath: false, deadline: true })]] : [[JSON.stringify({ event: "native_read_provider_rejected_diagnostic", mode: stage === "feed" ? "posts" : "profile",
        scope: "target", category: "graphql_errors", code: 1, errors: 1, dataPresent: false })]]),
      [JSON.stringify({ event: "native_original_read_blocked", stage, reason, detail })]]);
  },
);

test.each(["native_api_closed", "native_api_non_error", "native_api_operation_failed", "SECRET_UNKNOWN_DETAIL"] as const)(
  "outer admission classifies %s without exporting the returned blocked object", async detail => {
    const h = setup([]), lines = capture();
    const blocked: BrowserBlocked = { status: "blocked", reason: "closed", detail, retryAt: now + 60_000 };
    const reader = createNativeApiReader({ ...h.context, run: async () => blocked });
    const read = reader.port.originalPost;
    if (read === undefined) throw new TypeError("Exact original capability unavailable");

    expect(await read(input)).toEqual(blocked);
    expect(lines).toEqual([[JSON.stringify({ event: "native_original_read_blocked", stage: "admission",
      reason: "closed", detail: detail === "SECRET_UNKNOWN_DETAIL" ? "unknown" : detail })]]);
  },
);

test("unknown reasons and invalid secret input never escape the diagnostic allowlists", async () => {
  const h = setup([]), lines = capture(), read = h.reader.port.originalPost;
  if (read === undefined) throw new TypeError("Exact original capability unavailable");
  expect(await read({ username: "SECRET_INVALID_INPUT", postId: "SECRET_POST_ID" })).toMatchObject({ status: "blocked" });
  expect(lines).toEqual([[JSON.stringify({ event: "native_original_read_blocked", stage: "input",
    reason: "invalid_input", detail: "native_read_original" })]]);
  const blocked: BrowserBlocked = { status: "blocked", reason: "closed", detail: "SECRET_DETAIL" };
  Reflect.set(blocked, "reason", "SECRET_REASON");
  const other = createNativeApiReader({ ...h.context, run: async () => blocked }).port.originalPost;
  if (other === undefined) throw new TypeError("Exact original capability unavailable");
  expect(await other(input)).toEqual(blocked);
  expect(lines[1]).toEqual([JSON.stringify({ event: "native_original_read_blocked", stage: "admission",
    reason: "unknown", detail: "unknown" })]);
});

test.each(["error", "non-error", "closed"] as const)(
  "real native outer run gate reports %s exactly once without exception content", async kind => {
    const h = setup([]), lines = capture();
    const forbidden = () => { throw new TypeError("Forbidden effect"); };
    const page: Page = { goto: async url => h.context.navigate(new URL(url).pathname),
      evaluate: async () => Promise.reject(kind === "error" ? new TypeError("EXCEPTION_SECRET_CANARY") : "THROWN_SECRET_CANARY"),
      locator: forbidden, resolveSessionId: forbidden, cdp: { send: forbidden } };
    const sdk: Sdk & NativeRoutingSdk = { createRoutes: requestRoutes().createRoutes,
      connect: async () => ({ cdp: { close: async () => {} } }),
      createAgentTabs: () => ({ create: async () => ({ targetId: "owned", page }),
        close: async () => {}, dispose: async () => {} }), createNetworkSnoop: forbidden };
    setRuntime(sdk); onTestFinished(() => setRuntime(null));
    const api = await createThreadsNativeApi({ expectedUsername: account.username, expectedBrowserId: account.webId,
      cdpUrl: "http://fixture.invalid", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
      now: () => now });
    onTestFinished(() => api.close());
    if (kind === "closed") await api.close();
    if (api.originalPost === undefined) throw new TypeError("Exact original capability unavailable");
    const detail = kind === "closed" ? "native_api_closed" : kind === "error" ? "native_api_operation_failed" : "native_api_non_error";

    expect(await api.originalPost(input)).toMatchObject({ status: "blocked", detail });
    const exception = lines.filter(line => String(line[0]).includes("native_operation_exception"));
    expect(lines.filter(line => !exception.includes(line))).toEqual([[JSON.stringify({ event: "native_original_read_blocked",
      stage: kind === "closed" ? "admission" : "feed", reason: kind === "closed" ? "closed" : "browser_error", detail })]]);
    // The run gate names only the exception kind and its first own source frame.
    expect(exception.map(line => JSON.parse(String(line[0])))).toEqual(kind === "closed" ? [] : [expect.objectContaining({
      event: "native_operation_exception", errorKind: kind === "error" ? "type_error" : "non_error" })]);
    expect(JSON.stringify(lines)).not.toContain("SECRET_CANARY");
  },
);
