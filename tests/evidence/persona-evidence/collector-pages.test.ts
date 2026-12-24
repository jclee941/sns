import { expect, onTestFinished, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { createThreadsNativeReadApi } from "../../../src/engagement/native-api";
import type { Page, Sdk } from "../../../src/engagement/browser";
import { setRuntime } from "../shared/fixture-loader";
import { createTempDir, removeTempDir } from "../shared/temp-dir";
import { account, connection, harness, keyed, media, now, user, requestRoutes, type NativeRoutingSdk } from "../native-api/read-fixture";

const FEED = "BarcelonaProfileThreadsTabDirectQuery";
const owner = user("100", "owner");
const feed = (rows: unknown[], more = false, after: string | null = null, id = "100") => ({
  data: { xdt_text_app_user: { id }, mediaData: connection(rows.map(post => ({ thread_items: [{ post }] })), more, after) },
});
test("serialized owner page retains exact namespaces, real cursor, quote facts and one run gate", async () => {
  const original = media("64", owner), quote = media("65", owner), foreign = media("66");
  quote.text_post_app_info.share_info.quoted_post = { pk: "1" };
  const h = harness({ scripts: [owner], payloads: { [FEED]: [feed([original, quote, foreign], true, "opaque-after"), feed([])] } });
  const reader = createNativeApiReader(h.context).persona;
  expect(await reader.ownerPostsPage(null)).toMatchObject({ status: "ok", value: {
    ownerId: "100", ownerUsername: "owner", scope: "owner-profile:100", requestedAfter: null,
    nextAfter: "opaque-after", more: true, rows: [
      { providerId: "64_100", mediaId: "64", id: "964", code: "BA", authorId: "100", quoted: false },
      { quoted: true },
    ],
  } });
  expect(h.counters.runs).toBe(1);
  expect(h.executions[0]?.variables).toEqual({
    userID: "100", first: 12, after: null, allow_page_info_for_lox_user: false, nativeProvided: true,
  });
  expect(await reader.ownerPostsPage("opaque-after")).toMatchObject({ status: "ok", value: { more: false, nextAfter: null } });
  expect(h.executions[1]?.variables.after).toBe("opaque-after");
  expect(h.navigations).toEqual(["/@owner", "/@owner"]);
});

test("exact numeric viewer, profile and endpoint identity block mismatches without guessing app IDs", async () => {
  for (const h of [
    harness({ scripts: [owner], viewer: { id: "700", username: "owner" } }),
    harness({ scripts: [user("700", "owner")], payloads: { [FEED]: [feed([], false, null, "700")] } }),
    harness({ scripts: [owner], payloads: { [FEED]: [feed([], false, null, "700")] } }),
  ]) {
    const reader = createNativeApiReader(h.context).persona;
    expect(await reader.ownerPostsPage(null)).toMatchObject({ status: "blocked" });
  }
});

test("native missing date/text, malformed cursors and repost wrappers keep parser guarantees", async () => {
  for (const bad of [{ ...media("64", owner), taken_at: null }, { ...media("64", owner), caption: undefined }]) {
    const h = harness({ scripts: [owner], payloads: { [FEED]: [feed([bad])] } });
    expect(await createNativeApiReader(h.context).persona.ownerPostsPage(null)).toMatchObject({ status: "blocked" });
  }
  const repost = media("64", owner);
  Reflect.set(repost.text_post_app_info.share_info, "reposted_post", { pk: "12" });
  const h = harness({ scripts: [owner], payloads: { [FEED]: [feed([repost], true, "c1")] } });
  const reader = createNativeApiReader(h.context).persona;
  expect(await reader.ownerPostsPage("bad cursor")).toMatchObject({ status: "blocked", reason: "invalid_input" });
  expect(h.navigations).toEqual([]);
  expect(await reader.ownerPostsPage(null)).toMatchObject({ status: "ok", value: { rows: [], nextAfter: "c1" } });
});

test("known-root own reply projection keeps actual ancestry and exposes unsupported inner pages", async () => {
  const root = media(), child = media("65", owner, 1);
  child.text_post_app_info.reply_to_author = { username: "actor" };
  const rootLink = `https://www.threads.com/@actor/post/${root.code}`;
  const childLink = `https://www.threads.com/@owner/post/${child.code}`;
  const h = harness({ byPath: { [new URL(rootLink).pathname]: [root],
    [new URL(childLink).pathname]: [child, keyed(child, [root], [root.pk])] }, payloads: {
    BarcelonaPostPageDirectRepliesRefetchQuery: [{ data: { media: { id: root.id, pk: root.pk,
      text_post_app_info: { direct_replies: connection([{ posts: connection([child], true, "inner") }]) } } } }],
  } });
  expect(await createNativeApiReader(h.context).persona.authoredRepliesPage(rootLink, null)).toMatchObject({
    status: "ok", value: { scope: "known-root-direct:64", childrenComplete: false, more: false,
      rows: [{ id: child.fbid, authorId: "100", replyLevel: 1, parentPermalink: rootLink }] },
  });
  expect(h.counters.runs).toBe(1);
  expect(h.executions.every(execution => !execution.name.includes("Mutation"))).toBe(true);
});

test("read-only factory exposes no action ports, preserves waits, and closes only its owned page", async () => {
  const dataDir = await createTempDir("persona-posts-wait-");
  onTestFinished(() => removeTempDir(dataDir));
  const resources: string[] = [], waits: number[] = [];
  const h = harness({ scripts: [owner], payloads: { [FEED]: [{ errors: [{ code: 429, retry_after: 30 }] }] } });
  const forbidden = () => { throw new Error("social control must not exist"); };
  const page: Page = { goto: async url => h.context.navigate(new URL(url).pathname),
    evaluate: (fn, arg) => h.context.page.evaluate(fn, arg), locator: forbidden, resolveSessionId: forbidden, cdp: { send: forbidden } };
  const sdk: Sdk & NativeRoutingSdk = { createRoutes: requestRoutes().createRoutes,
    connect: async () => ({ cdp: { close: async () => { resources.push("connection"); } } }),
    createAgentTabs: () => ({ create: async () => ({ targetId: "owned", page }),
      close: async id => { resources.push(id); }, dispose: async value => {
        expect(value).toEqual({ closeOwned: false }); resources.push("dispose");
      } }), createNetworkSnoop: forbidden };
  setRuntime(sdk); onTestFinished(() => setRuntime(null));
  const reader = await createThreadsNativeReadApi({ expectedUsername: account.username, expectedBrowserId: account.webId,
    cdpUrl: "http://127.0.0.1:9222", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    dataDir, now: () => now, onRateLimit: async at => { waits.push(at); } });
  expect(Object.keys(reader).sort()).toEqual(["authoredRepliesPage", "close", "ownedPost", "ownerPostsPage"]);
  const deferred = { status: "blocked", reason: "missing_data", detail: "native_read_posts_wait", nativeScope: "target" } as const;
  expect(await reader.ownerPostsPage(null)).toEqual(deferred);
  expect(await reader.ownerPostsPage(null)).toEqual(deferred);
  expect(h.executions).toHaveLength(1);
  expect(waits).toEqual([]);
  await reader.close();
  expect(resources).toEqual(["owned", "dispose", "connection"]);
});
