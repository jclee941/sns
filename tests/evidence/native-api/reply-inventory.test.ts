import { expect, test } from "bun:test";
import { readFailureScope } from "../../../src/engagement/browser";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createNativeApiEffects } from "../../../src/engagement/native-api-mutations";
import { readNativeApiPage } from "../../../src/engagement/native-api-read-page";
import { account, connection, harness, keyed, media, now, user } from "./read-fixture";
import capture from "./inner-replies-capture.json";

const link = (p: ReturnType<typeof media>) => `https://www.threads.com/@${p.user.username}/post/${p.code}`;
const incomplete = { status: "blocked", reason: "missing_data", detail: "native_read_reply_inventory_incomplete" } as const;
const replies = (p: ReturnType<typeof media>, rows: unknown[], more = false, after: string | null = null) =>
  ({ data: { media: { id: p.id, text_post_app_info: { direct_replies: connection(rows, more, after) } } } });
const expansionQuery = "BarcelonaPostPageThreadViewSectionInlineExpansionQuery";
const outerQuery = "BarcelonaPostPageDirectRepliesRefetchQuery";
const expansion = (anchor: ReturnType<typeof media>, rows: unknown[], more = false, outerMore = false,
  outerAfter: string | null = null) => {
  const captured = capture.response.data.media;
  return { data: { media: { ...captured, id: anchor.id, text_post_app_info: {
    ...captured.text_post_app_info, inline_expansion: {
      ...captured.text_post_app_info.inline_expansion,
      edges: [{ node: { posts: connection(rows, more, more ? "unused-inner-cursor" : null) } }],
      page_info: { has_next_page: outerMore, end_cursor: outerAfter },
    },
  } } } };
};
function nestedFixture() {
  const root = media(), child = media("65", user("300", "other"), 1);
  const nested = media("66", user("400", "nested"), 2), own = media("67", user(account.webId, account.username), 3);
  child.text_post_app_info.reply_to_author = { username: root.user.username };
  nested.text_post_app_info.reply_to_author = { username: child.user.username };
  own.text_post_app_info.reply_to_author = { username: root.user.username };
  const payload = replies(root, [{ posts: connection([child, nested], true, "initial-inner-cursor") }]);
  return { root, child, nested, own, payload };
}

test.each(["owner-reply", "empty", "cursor-loop", "identity-conflict"] as const)(
  "outer inventory follows a captured continuation and fails closed on %s", async variant => {
    const { root, child, own } = nestedFixture();
    own.text_post_app_info.reply_level = 1;
    if (variant === "identity-conflict") own.fbid = child.fbid;
    const h = harness({ scripts: [root], payloads: { [outerQuery]: [
      replies(root, [{ posts: connection([child]) }], true, "next"),
      replies(root, variant === "owner-reply" || variant === "identity-conflict" ? [{ posts: connection([own]) }] :
        variant === "cursor-loop" ? [{ posts: connection([child]) }] : [],
        variant === "cursor-loop", variant === "cursor-loop" ? "next" : null),
    ] } });
    const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
    if (target.status !== "ok") throw new Error("Missing canonical target");
    const result = await reader.ownRepliesTo(target.value);
    if (variant === "cursor-loop") expect(result).toEqual(incomplete);
    else if (variant === "identity-conflict") expect(result).toMatchObject({ status: "blocked", detail: "native_read_reply_shape" });
    else expect(result).toMatchObject({ status: "ok", value: variant === "empty" ? [] : [{ mediaId: own.pk }] });
    expect(h.executions.map(row => row.variables.after)).toEqual([null, "next"]);
  });

test.each(["media", "mixed", "auth"] as const)("only a target media-field rejection (%s) does not latch the reader", async kind => {
  const { root } = nestedFixture();
  const errors = [{ path: ["media", "text_post_app_info"], code: kind === "auth" ? 190 : 1 },
    ...(kind === "mixed" ? [{ path: ["viewer"], code: 1 }] : [])];
  const h = harness({ scripts: [root], payloads: { [outerQuery]: [{ errors }] } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  const result = await reader.ownRepliesTo(target.value);
  if (result.status !== "blocked") throw new Error("Expected provider rejection");
  expect(result.detail).toBe("native_read_provider_rejected");
  expect(readFailureScope(result)).toBe(kind === "media" ? "target" : "instance");
  expect(await reader.port.identity()).toEqual(kind === "media" ? { status: "ok", value: account.username } : result);
});

test.each(["empty", "owner-reply", "wrong-parent", "inner-more", "slow-prefix"] as const)(
  "a fourth outer page is read only cheaply and keeps exact proof (%s)", async kind => {
    const { root, child, own } = nestedFixture();
    own.text_post_app_info.reply_level = 1;
    const prefix = Array.from({ length: 3 }, (_, i) =>
      replies(root, [{ posts: connection([child]) }], true, `page-${i + 2}`));
    const terminal = kind === "wrong-parent" ? replies(media("77"), []) : replies(root, kind === "owner-reply"
      ? [{ posts: connection([own]) }]
      : kind === "inner-more" ? [{ posts: connection([child], true, "inner") }] : []);
    const h = harness({ scripts: [root], payloads: { [outerQuery]: [...prefix, terminal] } });
    const context = kind === "slow-prefix" ? { ...h.context, now: () => now + h.executions.length * 2000 } : h.context;
    const reader = createNativeApiReader(context), target = await reader.post(link(root));
    if (target.status !== "ok") throw new Error("Missing canonical target");
    const result = await reader.ownRepliesTo(target.value);
    if (kind === "wrong-parent") expect(result).toMatchObject({ status: "blocked", detail: "native_read_replies_parent" });
    else if (kind === "inner-more" || kind === "slow-prefix") expect(result).toEqual(incomplete);
    else expect(result).toMatchObject({ status: "ok", value: kind === "owner-reply" ? [{ mediaId: own.pk }] : [] });
    expect(h.executions.map(e => e.variables.after)).toEqual(
      kind === "slow-prefix" ? [null, "page-2", "page-3"] : [null, "page-2", "page-3", "page-4"]);
    expect(h.navigations).toHaveLength(4); // One canonical read and the original three outer-page navigations.
  });

test.each(["no-deadline", "time-left", "expired", "repeated-cursor", "inner-more"] as const)(
  "only complete cheap continuation pages can extend a discovery inventory (%s)", async kind => {
    const { root, child, own } = nestedFixture();
    own.text_post_app_info.reply_level = 1;
    const prefix = Array.from({ length: 5 }, (_, i) => replies(root, [{ posts: connection([child]) }], true, `page-${i + 2}`));
    const next = kind === "repeated-cursor" ? replies(root, [{ posts: connection([child]) }], true, "page-6")
      : replies(root, [{ posts: kind === "inner-more" ? connection([child], true, "inner") : connection([own]) }]);
    const h = harness({ scripts: [root], payloads: { [outerQuery]: [...prefix, next] } });
    const context = kind === "no-deadline" ? h.context : {
      ...h.context, now: () => now + h.executions.length * 2_000,
      replyContinuationBefore: now + (kind === "expired" ? 10_000 : 20_000),
    };
    const reader = createNativeApiReader(context), target = await reader.post(link(root));
    if (target.status !== "ok") throw new Error("Missing canonical target");
    expect(await reader.ownRepliesTo(target.value)).toMatchObject(
      kind === "time-left" ? { status: "ok", value: [{ mediaId: own.pk }] } : incomplete);
    const expected = [null, "page-2", "page-3", "page-4", "page-5"];
    if (kind !== "no-deadline" && kind !== "expired") expected.push("page-6");
    expect(h.executions.map(e => e.variables.after)).toEqual(expected);
    expect(h.navigations).toHaveLength(4);
  });

test("captured inline expansion completes inventory and finds an owner descendant without promoting it to a direct child", async () => {
  const f = nestedFixture();
  expect(capture.operation).toBe(expansionQuery);
  const h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [f.payload, f.payload],
    [expansionQuery]: [expansion(f.nested, [f.own]), expansion(f.nested, [f.own])],
  }, nativeModules: { [`${expansionQuery}.graphql`]: {
    kind: "Request", params: { name: capture.operation, id: capture.doc_id, operationKind: "query" },
    operation: { argumentDefinitions: Object.keys(capture.variables).map(name => ({ name })) },
  } } });
  await h.context.navigate(new URL(link(f.root)).pathname);
  const page = await h.context.page.evaluate(readNativeApiPage, {
    account, now, path: new URL(link(f.root)).pathname, mode: "replies", completeChildren: true,
  });
  expect(page).toMatchObject({ status: "ok", value: {
    childrenComplete: true, more: false,
    rows: [{ mediaId: f.child.pk }], ownReplies: [{ mediaId: f.own.pk }],
  } });
  if (page.status !== "ok") throw new Error("Missing complete expanded inventory");
  expect(page.value.rows).toHaveLength(1);
  expect(page.value.ownReplies).toHaveLength(1);
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await createNativeApiEffects(h.context, reader).reply(target.value.candidate, "another reply"))
    .toMatchObject({ status: "blocked", detail: "native_reply_already_sent" });
  expect(h.context.uncertain.size).toBe(0);
  expect(h.executions.filter(e => e.name === expansionQuery).map(e => e.variables)).toEqual([
    { after: null, permalinkPostID: f.root.pk, postID: f.nested.pk, nativeProvided: true },
    { after: null, permalinkPostID: f.root.pk, postID: f.nested.pk, nativeProvided: true },
  ]);
  expect(h.counters.unsubscribe).toBe(4);
});

test.each([false, true])("a second expansion uses the new last post and completes with outer-more=%s on the first expansion", async outerMore => {
  const f = nestedFixture(), last = media("68", user("500", "last"), 3);
  f.own.text_post_app_info.reply_level = 4;
  const h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [f.payload],
    [expansionQuery]: [expansion(f.nested, [last], true, outerMore), expansion(last, [f.own])],
  } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toMatchObject({ status: "ok", value: [{ mediaId: f.own.pk }] });
  expect(h.executions.filter(e => e.name === expansionQuery).map(e => e.variables)).toEqual([
    { after: null, permalinkPostID: f.root.pk, postID: f.nested.pk, nativeProvided: true },
    { after: null, permalinkPostID: f.root.pk, postID: last.pk, nativeProvided: true },
  ]);
});

test.each([false, true])("five expansions per thread are a hard cap; completion at the boundary=%s", async completes => {
  const f = nestedFixture(), pages = [];
  let anchor = f.nested;
  for (let i = 0; i < 6; i++) {
    const next = media(String(70 + i), user("500", "last"), 3 + i);
    pages.push(expansion(anchor, [next], !(completes && i === 4)));
    anchor = next;
  }
  const h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [f.payload], [expansionQuery]: pages,
  } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toEqual(completes ? { status: "ok", value: [] } : incomplete);
  expect(h.executions.filter(e => e.name === expansionQuery)).toHaveLength(5);
  expect(h.executions.every(e => e.variables.after === null)).toBe(true);
});

test.each([20, 21])("the whole read admits at most twenty expansions across %s threads", async count => {
  const f = nestedFixture(), threads = [], pages = [];
  for (let i = 0; i < count; i++) {
    const child = media(String(1000 + i), user("300", "other"), 1);
    child.text_post_app_info.reply_to_author = { username: f.root.user.username };
    threads.push({ posts: connection([child], true, `inner-${i}`) });
    pages.push(expansion(child, [media(String(2000 + i), user("400", "nested"), 2)]));
  }
  const h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [replies(f.root, threads)], [expansionQuery]: pages,
  } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toEqual(count === 20 ? { status: "ok", value: [] } : incomplete);
  expect(h.executions.filter(e => e.name === expansionQuery)).toHaveLength(20);
});

test.each([false, true])("a repeated expansion anchor remains incomplete even when the response claims terminal=%s", async terminal => {
  const f = nestedFixture(), h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [f.payload],
    [expansionQuery]: [expansion(f.nested, [f.nested], !terminal)],
  } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toEqual(incomplete);
  expect(h.executions.filter(e => e.name === expansionQuery)).toHaveLength(1);
});

test.each(["empty-response", "missing-connection", "missing-page-info", "wrong-media", "outer-cursor",
  "outer-more", "multiple-threads", "empty-posts", "malformed-post", "another-direct-child"] as const)(
  "unsupported expansion %s never proves reply absence", async kind => {
    const f = nestedFixture(), body = expansion(f.nested, [f.own]);
    const inline = body.data.media.text_post_app_info.inline_expansion;
    const posts = inline.edges[0]!.node.posts;
    switch (kind) {
      case "empty-response": break;
      case "missing-connection": Reflect.deleteProperty(body.data.media.text_post_app_info, "inline_expansion"); break;
      case "missing-page-info": Reflect.deleteProperty(posts, "page_info"); break;
      case "wrong-media": body.data.media.id = f.root.id; break;
      case "outer-cursor": inline.page_info.end_cursor = "unverified-continuation"; break;
      case "outer-more": inline.page_info.has_next_page = true; break;
      case "multiple-threads": inline.edges.push(inline.edges[0]!); break;
      case "empty-posts": posts.edges.length = 0; break;
      case "malformed-post": Reflect.deleteProperty(f.own, "fbid"); break;
      case "another-direct-child": f.own.text_post_app_info.reply_level = 1; break;
    }
    const h = harness({ scripts: [f.root], payloads: {
      BarcelonaPostPageDirectRepliesRefetchQuery: [f.payload], [expansionQuery]: kind === "empty-response" ? [] : [body],
    } });
    const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
    if (target.status !== "ok") throw new Error("Missing canonical target");
    expect(await reader.ownRepliesTo(target.value)).toEqual(incomplete);
    expect(await reader.port.identity()).toEqual({ status: "ok", value: account.username });
    expect(h.executions.filter(e => e.name === expansionQuery)).toHaveLength(1);
    expect(h.context.uncertain.size).toBe(0);
  },
);

test.each(["provider", "rate_limit"] as const)("expansion %s failures preserve the provider deadline; a rejection defers only its target", async kind => {
  const f = nestedFixture(), h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [f.payload],
    [expansionQuery]: [{ throw: { code: kind === "rate_limit" ? 429 : 1, retry_after: 7 } }],
  } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  const result = await reader.ownRepliesTo(target.value);
  if (result.status !== "blocked") throw new Error("Expected instance stop");
  expect(result).toMatchObject({ status: "blocked", reason: kind === "rate_limit" ? "rate_limit" : "browser_error" });
  const navigations = h.navigations.length;
  if (kind === "provider") {
    expect(readFailureScope(result)).toBe("target");
    expect(await reader.port.identity()).toMatchObject({ status: "ok" });
  } else {
    expect(await reader.port.identity()).toEqual(result);
    expect(h.navigations).toHaveLength(navigations);
  }
  expect(h.waits).toEqual(kind === "rate_limit" ? [now + 7000] : []);
  expect(h.context.uncertain.size).toBe(0);
});

test("an already complete thread never requests expansion and still scans its visible owner descendants", async () => {
  const f = nestedFixture(), h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [replies(f.root, [{ posts: connection([f.child, f.nested, f.own]) }])],
    [expansionQuery]: [],
  } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toMatchObject({ status: "ok", value: [{ mediaId: f.own.pk }] });
  expect(h.executions.map(e => e.name)).toEqual(["BarcelonaPostPageDirectRepliesRefetchQuery"]);
});

test("an owner descendant addressed to another author is not attributed to the target", async () => {
  const f = nestedFixture();
  f.own.text_post_app_info.reply_to_author = { username: f.nested.user.username };
  const h = harness({ scripts: [f.root], payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [f.payload], [expansionQuery]: [expansion(f.nested, [f.own])],
  } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(f.root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toEqual({ status: "ok", value: [] });
});

test.each([false, true])("a valid continued inner inventory with visible children=%s never proves absence or authorizes a write", async visible => {
  const root = media(), foreign = media("65", user("300", "other"), 1);
  foreign.text_post_app_info.reply_to_author = { username: "actor" };
  const payload = replies(root, [{ posts: connection(visible ? [foreign] : [], true, "actual-inner-cursor") }]);
  const h = harness({ scripts: [root], payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [payload, payload] } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toEqual(incomplete);
  expect(await createNativeApiEffects(h.context, reader).reply(target.value.candidate, "hello")).toEqual(incomplete);
  expect(h.context.uncertain.size).toBe(0);
  expect(h.executions).toHaveLength(2);
  expect(h.executions.every(value => value.name === "BarcelonaPostPageDirectRepliesRefetchQuery")).toBe(true);
  expect(h.executions[0]?.variables).toEqual({
    postID: root.pk, first: 4, after: null, filterType: null, sortOrder: "recent", nativeProvided: true,
  });
  // The target-level completeness refusal must not poison another canonical read.
  expect(await reader.port.identity()).toEqual({ status: "ok", value: "owner" });
});

test("only complete empty inventory proves no owner replies", async () => {
  const root = media(), h = harness({ scripts: [root],
    payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [replies(root, [])] } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toEqual({ status: "ok", value: [] });
});

test.each(["inner", "outer", "own reply"] as const)(
  "a successful comment-first preflight still rechecks fresh %s evidence immediately before dispatch", async kind => {
    const root = media(), own = media("65", user("100", "owner"), 1);
    const foreign = media("66", user("300", "other"), 1);
    foreign.text_post_app_info.reply_to_author = { username: "actor" };
    own.text_post_app_info.reply_to_author = { username: "actor" };
    const stale = replies(root, kind === "inner" ? [{ posts: connection([], true, "inner-next") }] :
      [{ posts: connection([kind === "own reply" ? own : foreign]) }], kind === "outer", kind === "outer" ? "outer-next" : null);
    const h = harness({ byPath: { [new URL(link(root)).pathname]: [root], "/@actor": [root.user] },
      payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: root.user } }],
        BarcelonaPostPageDirectRepliesRefetchQuery: [replies(root, []), stale, ...(kind === "outer" ? [stale] : [])] } });
    const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
    if (target.status !== "ok") throw new Error("Missing canonical target");
    const api = createNativeApiEffects(h.context, reader);
    expect(await api.plan(target.value.candidate, { reply: "comment-first" })).toMatchObject({ status: "ok" });
    expect(await api.reply(target.value.candidate, "hello")).toMatchObject({
      status: "blocked", detail: kind === "own reply" ? "native_reply_already_sent" : incomplete.detail,
    });
    expect(h.executions.filter(row => row.name !== "BarcelonaProfilePageDirectQuery").map(row => row.name)).toEqual([
      outerQuery, outerQuery, ...(kind === "outer" ? [outerQuery] : []),
    ]);
    expect(h.context.uncertain.size).toBe(0);
  });

test("comment-free admission needs no reply inventory or reply permission", async () => {
  const root = media();
  root.text_post_app_info.can_reply = false;
  const h = harness({ byPath: { [new URL(link(root)).pathname]: [root], "/@actor": [root.user] },
    payloads: { BarcelonaProfilePageDirectQuery: [{ data: { user: root.user } }] } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await createNativeApiEffects(h.context, reader).plan(target.value.candidate))
    .toEqual({ status: "ok", value: { follow: "ready", like: "ready",
      followOrigin: { followedBy: true, following: false, outgoingRequest: false, observedAt: now } } });
  expect(h.executions.map(row => row.name)).toEqual(["BarcelonaProfilePageDirectQuery"]);
  expect(h.context.uncertain.size).toBe(0);
});

test.each(["permission", "already replied"] as const)("comment-first admission refuses current %s before any inventory or effect", async kind => {
  const root = media();
  if (kind === "permission") root.text_post_app_info.can_reply = false;
  else root.text_post_app_info.has_viewer_replied = true;
  const h = harness({ byPath: { [new URL(link(root)).pathname]: [root], "/@actor": [root.user] } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await createNativeApiEffects(h.context, reader).plan(target.value.candidate, { reply: "comment-first" }))
    .toMatchObject({ status: "blocked", detail: "native_reply_permission" });
  expect(h.executions).toEqual([]);
  expect(h.context.uncertain.size).toBe(0);
});

test("an unfinished cheap outer inventory stops at five pages and cannot become empty success", async () => {
  const root = media(), foreign = media("65", user("300", "other"), 1);
  foreign.text_post_app_info.reply_to_author = { username: "actor" };
  const h = harness({ scripts: [root], payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [
    ...["cursor-1", "cursor-2", "cursor-3", "cursor-4", "cursor-5"].map(after => replies(root, [{ posts: connection([foreign]) }], true, after)),
    replies(root, []),
  ] } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await reader.ownRepliesTo(target.value)).toEqual(incomplete);
  expect(h.executions.map(value => value.variables.after)).toEqual([null, "cursor-1", "cursor-2", "cursor-3", "cursor-4"]);
});

test("an observed owner child prevents another reply despite a false viewer-replied flag", async () => {
  const root = media(), own = media("65", user("100", "owner"), 1);
  own.text_post_app_info.reply_to_author = { username: "actor" };
  const h = harness({ scripts: [root], payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [
    replies(root, [{ posts: connection([own]) }]),
  ] } });
  const reader = createNativeApiReader(h.context), target = await reader.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await createNativeApiEffects(h.context, reader).reply(target.value.candidate, "hello"))
    .toMatchObject({ status: "blocked", detail: "native_reply_already_sent" });
  expect(h.context.uncertain.size).toBe(0);
  expect(h.executions).toHaveLength(1);
});

test("a canonical incoming comment with an unfinished inner child inventory never dispatches a reply", async () => {
  const owner = media("64", user("100", "owner")), child = media("65", user(), 1);
  const foreign = media("66", user("300", "other"), 2);
  foreign.text_post_app_info.reply_to_author = { username: "actor" };
  const h = harness({ byPath: {
    [new URL(link(child)).pathname]: [child, keyed(child, [owner], [owner.pk])],
    [new URL(link(owner)).pathname]: [owner],
  }, payloads: { BarcelonaPostPageDirectRepliesRefetchQuery: [
    replies(child, [{ posts: connection([foreign], true, "inner-cursor") }]),
  ] } });
  const reader = createNativeApiReader(h.context);
  const found = await reader.port.incomingComment({ commenter: "actor", replyPath: new URL(link(child)).pathname, cardAt: now - 1000 });
  if (found.status !== "ok") throw new Error("Missing canonical incoming comment");
  expect(await createNativeApiEffects(h.context, reader).replyToComment(found.value, "고마워")).toEqual(incomplete);
  expect(h.context.uncertain.size).toBe(0);
  expect(h.executions.map(value => value.name)).toEqual(["BarcelonaPostPageDirectRepliesRefetchQuery"]);
});

test.each(["identity", "provider", "rate_limit"] as const)("%s failures stay stops (rejection: target-scoped) rather than incomplete target inventories", async kind => {
  const root = media(), h = harness({ byPath: { [new URL(link(root)).pathname]: [root], "/@actor": [root.user] },
    ...(kind === "identity" ? { viewer: { id: "999", username: "owner" } } : { payloads: {
      BarcelonaProfilePageDirectQuery: [{ data: { user: root.user } }],
      BarcelonaPostPageDirectRepliesRefetchQuery: [{ errors: [{ code: kind === "rate_limit" ? 429 : 1 }] }],
    } }) });
  const reader = createNativeApiReader(h.context);
  // A clean canonical read supplies only the expected target; the failing instance owns all inventory reads.
  const clean = createNativeApiReader(harness({ scripts: [root] }).context), target = await clean.post(link(root));
  if (target.status !== "ok") throw new Error("Missing canonical target");
  expect(await createNativeApiEffects(h.context, reader).plan(target.value.candidate, { reply: "comment-first" })).toMatchObject({
    status: "blocked", reason: kind === "identity" ? "identity_mismatch" : kind === "rate_limit" ? "rate_limit" : "browser_error",
  });
  const count = h.navigations.length;
  if (kind === "provider") expect((await reader.port.identity()).status).toBe("ok");
  else {
    expect((await reader.port.identity()).status).toBe("blocked");
    expect(h.navigations).toHaveLength(count);
  }
});

test("persisted-reply reconciliation cannot settle from an unfinished inner inventory", async () => {
  const root = media(), own = media("65", user("100", "owner"), 1);
  own.text_post_app_info.reply_to_author = { username: "actor" };
  const h = harness({ byPath: { "/@actor": [user()], [new URL(link(root)).pathname]: [root] }, payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [{ data: { xdt_text_app_user: { id: "200" },
      mediaData: connection([{ thread_items: [{ post: root }] }]) } }],
    BarcelonaPostPageDirectRepliesRefetchQuery: [replies(root, [{ posts: connection([own], true, "inner-next") }])],
  } });
  expect(await createNativeApiReader(h.context).port.persistedReply({
    parentId: root.fbid, parentUsername: "actor", text: "hello", since: now - 200_000,
  })).toEqual(incomplete);
  expect(h.executions.map(value => value.name))
    .toEqual(["BarcelonaProfileThreadsTabDirectQuery", "BarcelonaPostPageDirectRepliesRefetchQuery"]);
});
