import { expect, onTestFinished, test } from "bun:test";
import { readFailureScope, type Page, type Sdk } from "../../../src/engagement/browser";
import { createThreadsNativeApi } from "../../../src/engagement/native-api";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { setRuntime } from "../shared/fixture-loader";
import { account, connection, harness, media, now, user, requestRoutes, type NativeRoutingSdk } from "./read-fixture";

type RawPost = ReturnType<typeof media>;
const input = { username: "actor", postId: "964" } as const;
const path = "/@actor/post/BA";
const feed = (rows: readonly RawPost[], more = false, after: string | null = null) => ({
  data: { xdt_text_app_user: { id: "200" }, mediaData: connection([
    { thread_items: rows.map(post => ({ post })) },
  ], more, after) },
});
function original() {
  const p = media();
  Reflect.deleteProperty(p.user, "friendship_status");
  p.caption = { text: "An ordinary afternoon with friends." };
  return p;
}
function setup(options: {
  readonly canonical?: readonly unknown[];
  readonly pages?: readonly unknown[];
  readonly profile?: unknown;
  readonly viewer?: { id: string; username: string };
} = {}) {
  const fresh = user();
  fresh.friendship_status.following = true;
  const h = harness({ viewer: options.viewer, byPath: {
    "/@actor": [user()], [path]: options.canonical ?? [original()],
  }, payloads: {
    BarcelonaProfileThreadsTabDirectQuery: options.pages ?? [feed([original()])],
    BarcelonaProfilePageDirectQuery: [options.profile ?? { data: { user: fresh } }],
  } });
  return { ...h, reader: createNativeApiReader(h.context) };
}
const exact = (h: ReturnType<typeof setup>, target = input) => {
  const read = h.reader.port.originalPost;
  if (read === undefined) throw new TypeError("Native exact-original capability unavailable");
  return read(target);
};

test("latest original cannot prove an older stored FBID or missing SSR following", async () => {
  const newer = media("65"); newer.taken_at += 10;
  Reflect.deleteProperty(newer.user, "friendship_status");
  const h = harness({ byPath: { "/@actor": [user()], "/@actor/post/BB": [newer] },
    payloads: { BarcelonaProfileThreadsTabDirectQuery: [feed([newer, original()])] } });

  const found = await createNativeApiReader(h.context).port.latestPost("actor");

  expect(found).toMatchObject({ status: "ok", value: { id: "965" } });
  if (found.status !== "ok") throw new TypeError("Latest fixture unavailable");
  expect(found.value.evidence?.following).toBeUndefined();
  expect(h.executions.map(e => e.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery"]);
});

test("exact stored FBID pages past newer originals then binds fresh canonical flags and author profile", async () => {
  const newer = media("65"); newer.taken_at += 10;
  const canonical = original(); canonical.has_liked = true;
  canonical.text_post_app_info.share_info.is_reposted_by_viewer = true;
  const h = setup({ canonical: [canonical], pages: [feed([newer], true, "older"), feed([original()], true, "unused")] });

  const found = await exact(h);

  expect(found).toMatchObject({ status: "ok", value: {
    id: "964", username: "actor", permalink: "https://www.threads.com/@actor/post/BA",
    text: "An ordinary afternoon with friends.", evidence: {
      following: true, liked: true, reposted: true, publishedAt: now - 100_000, mediaType: 19,
    },
  } });
  expect(h.navigations).toEqual(["/@actor", "/@actor", path, "/@actor"]);
  expect(h.executions.map(e => [e.name, e.variables.userID, e.variables.after])).toEqual([
    ["BarcelonaProfileThreadsTabDirectQuery", "200", null],
    ["BarcelonaProfileThreadsTabDirectQuery", "200", "older"],
    ["BarcelonaProfilePageDirectQuery", "200", undefined],
  ]);
  expect(h.counters.runs).toBe(1);
  expect(h.context.uncertain.size).toBe(0);
  expect(h.waits).toEqual([]);
});

test.each([
  ["negative", false, false], ["requested", false, true], ["following", true, false],
] as const)("fresh %s relation supplies only its observed following boolean", async (_label, following, outgoing_request) => {
  const author = user(); author.friendship_status = { followed_by: true, following, outgoing_request };
  const canonical = original();
  Reflect.set(canonical.user, "friendship_status", { followed_by: true, following: !following, outgoing_request: false });
  const h = setup({ canonical: [canonical], profile: { data: { user: author } } });

  expect(await exact(h)).toMatchObject({ status: "ok", value: { evidence: { following } } });
  expect(h.executions.map(e => e.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery", "BarcelonaProfilePageDirectQuery"]);
  expect(h.context.uncertain.size).toBe(0);
});

test.each(["missing", "partial", "nonboolean", "wrong-id", "wrong-name", "contradictory"] as const)(
  "%s fresh profile never invents following proof", async kind => {
    const author = user();
    switch (kind) {
      case "missing": Reflect.deleteProperty(author, "friendship_status"); break;
      case "partial": Reflect.deleteProperty(author.friendship_status, "outgoing_request"); break;
      case "nonboolean": Reflect.set(author.friendship_status, "following", "true"); break;
      case "wrong-id": author.pk = "201"; break;
      case "wrong-name": author.username = "other"; break;
      case "contradictory": author.friendship_status.following = true; author.friendship_status.outgoing_request = true; break;
      default: { const impossible: never = kind; throw new TypeError(`Unexpected profile case: ${impossible}`); }
    }
    const h = setup({ profile: { data: { user: author } } });

    expect(await exact(h)).toMatchObject({ status: "blocked", reason: "missing_data" });
    expect(h.navigations).toEqual(["/@actor", path, "/@actor"]);
    expect(h.context.uncertain.size).toBe(0);
  },
);

test.each(["fbid", "provider", "author", "time", "media", "carousel", "body", "quote", "reply", "conflict"] as const)(
  "%s canonical change cannot authorize exact recovery or reach profile", async kind => {
    const p = original();
    switch (kind) {
      case "fbid": p.fbid = "999"; break;
      case "provider": p.id = "different-provider"; break;
      case "author": p.user.pk = "201"; break;
      case "time": p.taken_at -= 1; break;
      case "media": p.media_type = 1; break;
      case "carousel": Reflect.set(p, "carousel_media", []); break;
      case "body": p.caption = { text: "Changed original" }; break;
      case "quote": p.text_post_app_info.share_info.quoted_post = {}; break;
      case "reply": p.text_post_app_info.is_reply = true; p.text_post_app_info.reply_level = 1;
        p.text_post_app_info.reply_to_author = { username: "owner" }; break;
      case "conflict": p.caption = { text: "Conflicting SSR" }; break;
      default: { const impossible: never = kind; throw new TypeError(`Unexpected canonical case: ${impossible}`); }
    }
    const h = setup({ canonical: kind === "conflict" ? [original(), p] : [p] });

    expect(await exact(h)).toMatchObject({ status: "blocked", reason: "missing_data" });
    expect(h.navigations).toEqual(["/@actor", path]);
    expect(h.executions.map(e => e.name)).toEqual(["BarcelonaProfileThreadsTabDirectQuery"]);
  },
);

test.each(["absent", "duplicate", "conflict", "reply", "quote", "foreign", "loop", "limit"] as const)(
  "%s bounded feed stays blocked without canonical or profile fallback", async kind => {
    const p = original();
    if (kind === "reply") { p.text_post_app_info.is_reply = true; p.text_post_app_info.reply_level = 1;
      p.text_post_app_info.reply_to_author = { username: "owner" }; }
    if (kind === "quote") p.text_post_app_info.share_info.quoted_post = {};
    if (kind === "foreign") p.user.username = "other";
    const changed = original(); changed.caption = { text: "Conflicting feed original" };
    const pages = kind === "conflict" ? [feed([p, changed])] :
      kind === "loop" ? [feed([], true, "same"), feed([], true, "same")] :
      kind === "limit" ? Array.from({ length: 6 }, (_, i) => feed(i === 5 ? [p] : [], true, `page${i}`)) :
      [feed(kind === "absent" ? [] : kind === "duplicate" ? [p, p] : [p])];
    const h = setup({ pages });

    expect(await exact(h)).toMatchObject({ status: "blocked", reason: "missing_data" });
    expect(h.navigations).toEqual(Array(kind === "loop" ? 2 : kind === "limit" ? 5 : 1).fill("/@actor"));
    expect(h.executions.every(e => e.name === "BarcelonaProfileThreadsTabDirectQuery")).toBe(true);
    expect(h.context.uncertain.size).toBe(0);
  },
);

test.each(["feed", "profile"] as const)("%s provider wait stops only the limited scope", async stage => {
  const wait = { errors: [{ code: 1675004, retry_after: 60 }] };
  const h = setup(stage === "feed" ? { pages: [wait] } : { profile: wait });

  const found = await exact(h);

  if (stage === "feed") {
    expect(found).toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_read_posts_wait" });
    expect(await h.reader.port.identity()).toMatchObject({ status: "ok" });
    expect(h.waits).toEqual([]);
    expect(h.navigations).toEqual(["/@actor", "/@owner"]);
    return;
  }
  expect(found).toMatchObject({ status: "blocked", reason: "rate_limit", retryAt: now + 60_000 });
  if (found.status !== "blocked") throw new TypeError("Provider wait not blocked");
  expect(await h.reader.port.identity()).toEqual(found);
  expect(h.waits).toEqual([now + 60_000]);
  expect(h.navigations).toEqual(["/@actor", path, "/@actor"]);
});

test.each([1, 2, 3])("fresh viewer mismatch at read %s stops the entire reader", async stopAt => {
  const viewer = { id: "100", username: "owner" }, h = setup({ viewer }), navigate = h.context.navigate;
  let count = 0;
  const reader = createNativeApiReader({ ...h.context, navigate: async next => {
    if (++count === stopAt) viewer.id = "999";
    await navigate(next);
  } });
  const read = reader.port.originalPost;
  if (read === undefined) throw new TypeError("Native exact-original capability unavailable");

  const found = await read(input);

  expect(found).toMatchObject({ status: "blocked", reason: "identity_mismatch" });
  if (found.status !== "blocked") throw new TypeError("Viewer mismatch not blocked");
  expect(await reader.port.identity()).toEqual(found);
  expect(h.navigations).toHaveLength(stopAt);
});

test.each([
  { username: "../actor", postId: "964" }, { username: "actor", postId: "0" },
  { username: "Actor", postId: "964" }, { username: "actor", postId: "64_200" },
])("invalid exact input %j stops before native reads", async target => {
  const h = setup(), read = h.reader.port.originalPost;
  if (read === undefined) throw new TypeError("Native exact-original capability unavailable");

  expect(await read(target)).toMatchObject({ status: "blocked", reason: "invalid_input" });
  expect(h.navigations).toEqual([]);
});

test.each(["64", "200", "965"])("numeric %s from another namespace never substitutes for journal FBID", async postId => {
  const h = setup(), read = h.reader.port.originalPost;
  if (read === undefined) throw new TypeError("Native exact-original capability unavailable");

  expect(await read({ username: "actor", postId })).toMatchObject({ status: "blocked", reason: "missing_data" });
  expect(h.navigations).toEqual(["/@actor"]);
});

test.each(["feed", "profile"] as const)("%s provider rejection defers only the target after one fresh identity read", async stage => {
  const rejected = { errors: [{ code: 1 }] };
  const h = setup(stage === "feed" ? { pages: [rejected] } : { profile: rejected });

  const found = await exact(h);

  expect(found).toMatchObject({ status: "blocked", reason: "browser_error" });
  if (found.status !== "blocked") throw new TypeError("Provider rejection not blocked");
  expect(readFailureScope(found)).toBe("target");
  expect(await h.reader.port.identity()).toMatchObject({ status: "ok" });
  expect(h.navigations).toEqual(stage === "feed" ? ["/@actor", "/@owner", "/@owner"] : ["/@actor", path, "/@actor", "/@owner", "/@owner"]);
  expect(h.waits).toEqual([]);
});

test("real native factory spreads exact capability and retains closed lifecycle gate", async () => {
  const h = setup(), forbidden = () => { throw new TypeError("Forbidden effect surface"); };
  const page: Page = { goto: async url => h.context.navigate(new URL(url).pathname),
    evaluate: h.context.page.evaluate, locator: forbidden, resolveSessionId: forbidden, cdp: { send: forbidden } };
  const sdk: Sdk & NativeRoutingSdk = { createRoutes: requestRoutes().createRoutes,
    connect: async () => ({ cdp: { close: async () => {} } }),
    createAgentTabs: () => ({ create: async () => ({ targetId: "owned", page }),
      close: async () => {}, dispose: async () => {} }), createNetworkSnoop: forbidden };
  setRuntime(sdk);
  onTestFinished(() => setRuntime(null));
  const api = await createThreadsNativeApi({ expectedUsername: account.username, expectedBrowserId: account.webId,
    cdpUrl: "http://fixture.invalid", loaderPath: new URL("../shared/fixture-loader.ts", import.meta.url).pathname,
    now: () => now });
  onTestFinished(() => api.close());
  if (api.originalPost === undefined) throw new TypeError("Native exact-original capability unavailable");

  expect(await api.originalPost(input)).toMatchObject({ status: "ok", value: { id: "964", evidence: { following: true } } });
  await api.close();
  expect(await api.originalPost(input)).toMatchObject({ status: "blocked", reason: "closed" });
  expect(h.context.uncertain.size).toBe(0);
});
