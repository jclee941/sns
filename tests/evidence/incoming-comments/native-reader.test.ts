import { afterEach, expect, test } from "bun:test";
import { probeNativeIncoming } from "../../../src/engagement/browser-incoming-dom";
import { media, NOW, OWNER, ACTOR } from "../web-api/fixture";

const origin = "https://www.threads.com";
const own = () => media("1002", "90002", { id: OWNER.webId, username: OWNER.username });
const incoming = () => media("1003", "90003", ACTOR, "1002", "Hello", 1);
const path = (post: ReturnType<typeof media>) => `/@${post.user.username}/post/${post.code}`;
const connection = (nodes: readonly unknown[], more = false, after: string | null = null) =>
  ({ edges: nodes.map(node => ({ node })), page_info: { has_next_page: more, end_cursor: after } });
const saved = new Map(["window", "document", "location"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
afterEach(() => {
  for (const [key, value] of saved) {
    if (value) Object.defineProperty(globalThis, key, value);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function fixture(target = incoming(), parent = own(), options: {
  readonly viewer?: string; readonly payload?: unknown; readonly brokenIds?: boolean; readonly level?: number;
} = {}) {
  const args: unknown[] = [], loaded: string[] = [];
  let disposed = 0;
  const partial = { id: target.id, pk: target.pk, user: { pk: target.user.pk }, text_post_app_info: { is_reply: true,
    reply_level: options.level ?? target.text_post_app_info.reply_level,
    containing_thread: { posts: connection([parent]), post_ids: connection([{ pk: options.brokenIds ? "999" : parent.pk }]) } } };
  // Native target media omits reply_level. The independently keyed upward payload owns that field.
  const root = structuredClone(target);
  Reflect.deleteProperty(root.text_post_app_info, "reply_level");
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin, pathname: path(target) } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    querySelectorAll: () => [{ textContent: JSON.stringify([root, ...(target.text_post_app_info.is_reply ? [partial] : [])]) }],
  } });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { require: (module: string) => {
    loaded.push(module);
    if (module === "BarcelonaSharedData") return { viewer: { id: options.viewer ?? OWNER.webId, username: OWNER.username } };
    if (module === "RelayRuntime") return {
      getRequest: (q: unknown) => q, createOperationDescriptor: (...values: unknown[]) => { args.push(values[1]); return {}; },
    };
    if (module === "BarcelonaRelayEnvironment") return { execute: () => ({ subscribe: (observer: { next: (x: unknown) => void }) => {
      observer.next(options.payload);
      return { unsubscribe: () => { disposed++; } };
    } }) };
    if (module === "BarcelonaPostPageDirectRepliesRefetchQuery.graphql") return {
      params: { name: "BarcelonaPostPageDirectRepliesRefetchQuery", operationKind: "query" },
    };
    throw new Error("Forbidden module");
  } } });
  const probe = (mode: "post" | "replies" = "post", after: string | null = null) =>
    probeNativeIncoming({ owner: OWNER.username, browserId: OWNER.webId, path: path(target), mode, after, now: NOW });
  return { probe, args, loaded, disposed: () => disposed };
}

test("a webhook or saved child resolves its provider-linked parent without DOM order", async () => {
  const f = fixture(), read = await f.probe();
  expect(read).toMatchObject({ status: "ok", value: {
    post: { id: "90003", level: 1, replyable: true }, parent: { id: "90002", username: OWNER.username },
  } });
  expect(f.loaded).toEqual(["BarcelonaSharedData"]);
});

test("owner replies at nested levels remain valid parents", async () => {
  const parent = media("1010", "90010", { id: OWNER.webId, username: OWNER.username }, "1009", "Owner reply", 2);
  const child = media("1011", "90011", ACTOR, "1010", "Nested", 3);
  child.text_post_app_info.reply_to_author = { username: OWNER.username };
  const f = fixture(child, parent);
  expect(await f.probe()).toMatchObject({ status: "ok", value: { post: { level: 3 }, parent: { id: "90010", level: 2 } } });
});

test.each([{ brokenIds: true }, { level: 3 }])("ambiguous or unlinked ancestor facts never invent a parent: %j", async options => {
  expect(await fixture(incoming(), own(), options).probe()).toMatchObject({ status: "ok", value: { parent: null } });
});

test("numeric account mismatch stops before native Relay execution", async () => {
  const f = fixture(incoming(), own(), { viewer: "999" });
  expect(await f.probe("replies")).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  expect(f.args).toEqual([]);
});

test("native discovery selects provider level, includes private children, and retains nested branches and cursor", async () => {
  const root = own(), child = incoming(), nested = media("1004", "90004", { id: OWNER.webId, username: OWNER.username }, "1003", "Reply", 2);
  Reflect.set(child.text_post_app_info, "private_reply_partner", { username: OWNER.username });
  const payload = { data: { media: { id: root.id, text_post_app_info: {
    direct_replies: connection([{ posts: connection([nested, child]) }], true, "next-page"),
  } } } };
  const f = fixture(root, root, { payload });
  expect(await f.probe("replies")).toMatchObject({ status: "ok", value: { page: {
    rows: [{ id: child.fbid, path: path(child), commenter: ACTOR.username }],
    branches: [origin + path(child)], after: "next-page",
  } } });
  expect(f.args).toEqual([{ postID: root.pk, first: 20, after: null, filterType: "all", sortOrder: "recent" }]);
  expect(f.loaded.some(name => name.includes("TargetQuery"))).toBe(false);
  expect(f.disposed()).toBe(1);
});

test("a foreign reply traverses toward nested owner replies without treating foreign-root children as incoming", async () => {
  const root = incoming(), child = media("1004", "90004", { id: OWNER.webId, username: OWNER.username }, "1003", "Reply", 2);
  const payload = { data: { media: { id: root.id, text_post_app_info: {
    direct_replies: connection([{ posts: connection([child]) }]),
  } } } };
  expect(await fixture(root, own(), { payload }).probe("replies")).toMatchObject({
    status: "ok", value: { page: { rows: [], branches: [origin + path(child)], after: null } },
  });
});

test.each([
  { payload: { errors: [{ code: 1675004 }] }, reason: "rate_limit" },
  { payload: { data: { media: { id: "wrong" } } }, reason: "missing_data" },
  { payload: { data: { media: { id: own().id, text_post_app_info: {
    direct_replies: connection([], true, "repeat"),
  } } } }, reason: "missing_data" },
])("provider errors and repeated cursors cannot become empty discovery: $reason", async ({ payload, reason }) => {
  const f = fixture(own(), own(), { payload });
  expect(await f.probe("replies", "repeat")).toMatchObject({ status: "blocked", reason });
  expect(f.disposed()).toBe(1);
});

test.each([0, 23, 1800])("native provider wait uses only supplied Retry-After seconds: %s", async seconds => {
  const f = fixture(own(), own(), { payload: { errors: [{ code: 1675004,
    ...(seconds === 0 ? {} : { extensions: { retry_after: seconds } }) }] } });
  expect(await f.probe("replies")).toMatchObject({ status: "blocked", reason: "rate_limit", retryAt: NOW + seconds * 1000 });
});
