import { expect, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { account, connection, harness, media, now, user } from "./read-fixture";

test("a field error on usable own-post data leaves the context unavailable without stopping the run; provider stops still stop", async () => {
  // 2026-11-21 live shape: three errors at own posts' text_post_app_info.reshare_count, data present, not a provider stop.
  const own = media("64", user(account.webId, account.username));
  const count = (index: number, name = "like_count") => ({ path: ["mediaData", "edges", index, "node", "thread_items", 0, "post", "text_post_app_info", name],
    message: "Resolver failed", severity: "ERROR", extensions: { field: name } });
  const page = (errors: unknown[]) => ({ data: { xdt_text_app_user: { id: account.webId },
    mediaData: connection([{ thread_items: [{ post: own }] }]) }, errors });
  const field = harness({ scripts: [user(account.webId, account.username)], payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [page([count(0), count(1), count(2)])] } });
  const reader = createNativeApiReader(field.context);
  expect(await reader.port.recentOwnPosts()).toMatchObject({ status: "blocked", reason: "missing_data", detail: "native_read_recent_own_field" });
  expect(await reader.port.identity()).toEqual({ status: "ok", value: account.username });
  // The share counter itself is read by nothing, so errors only there are dropped and the posts are used as read.
  const share = harness({ scripts: [user(account.webId, account.username)], payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [page([count(0, "reshare_count"), count(1, "reshare_count"), count(2, "reshare_count")])] } });
  expect(await createNativeApiReader(share.context).port.recentOwnPosts())
    .toMatchObject({ status: "ok", value: { posts: [{ id: own.fbid }] } });
  const restricted = harness({ scripts: [user(account.webId, account.username)], payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [page([{ ...count(0, "reshare_count"), message: "Please wait a few minutes" }])] } });
  const stopped = createNativeApiReader(restricted.context);
  expect(await stopped.port.recentOwnPosts()).toMatchObject({ status: "blocked", reason: "browser_error", detail: "native_read_provider_rejected" });
  expect(await stopped.port.identity()).toMatchObject({ status: "blocked", detail: "native_read_provider_rejected" });
});

test("native own live timeline includes manual originals, excludes foreign identities and refreshes each run", async () => {
  const manual = media("64", user(account.webId, account.username)), foreign = media("65", user());
  manual.caption = { text: "어제 서울숲 산책" };
  const edited = structuredClone(manual); edited.caption = { text: "어제 부산 산책" };
  const response = (post: typeof manual) => ({ data: { xdt_text_app_user: { id: account.webId },
    mediaData: connection([{ thread_items: [{ post }, { post: foreign }] }], true, "actual-more") } });
  const h = harness({ scripts: [user(account.webId, account.username)], payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [response(manual), response(edited)],
  } });
  const reader = createNativeApiReader(h.context);
  expect(await reader.port.recentOwnPosts()).toMatchObject({ status: "ok", value: {
    owner: account.username, source: "threads-native-api", observedAt: now,
    posts: [{ id: manual.fbid, text: "어제 서울숲 산책", publishedAt: manual.taken_at * 1000 }],
  } });
  expect(await reader.port.recentOwnPosts()).toMatchObject({ status: "ok", value: { posts: [{ text: "어제 부산 산책" }] } });
  expect(h.executions).toHaveLength(2);
  expect(h.executions.every(value => value.variables.after === null)).toBe(true);
});

test.each(["identity", "wait", "missing"] as const)("native owner timeline %s remains unavailable without fabricated history", async kind => {
  const h = harness({ scripts: [user(account.webId, account.username)],
    ...(kind === "identity" ? { viewer: { id: "999", username: account.username } } : { payloads: {
      BarcelonaProfileThreadsTabDirectQuery: [kind === "wait" ? { errors: [{ code: 429 }] } : { data: {} }],
    } }) });
  const result = await createNativeApiReader(h.context).port.recentOwnPosts();
  expect(result.status).toBe("blocked");
  if (kind === "identity") expect(h.executions).toEqual([]);
  if (kind === "wait") {
    expect(result).toMatchObject({ reason: "missing_data", detail: "native_read_posts_wait" });
    expect(h.waits).toEqual([]);
  }
});

test.each(["media", "non-media", "mixed", "auth", "restriction", "rate", "critical", "foreign", "no-data"] as const)(
  "own context accepts only plain media errors on an observed own row: %s", async kind => {
    const photo = { ...media("64", user(account.webId, account.username)), media_type: 8, carousel_media: null };
    const foreign = { ...photo, ...media("65", user()), media_type: 1 };
    const path = ["mediaData", "edges", 0, "node", "thread_items", kind === "foreign" ? 1 : 0, "post",
      kind === "non-media" ? "caption" : "carousel_media"];
    const error = { path, message: kind === "restriction" ? "Please wait a few minutes" : "Resolver failed",
      severity: kind === "critical" ? "CRITICAL" : "ERROR",
      ...(kind === "auth" || kind === "rate" ? { extensions: { code: kind === "auth" ? 190 : 429 } } : {}) };
    const h = harness({ scripts: [user(account.webId, account.username)], payloads: {
      BarcelonaProfileThreadsTabDirectQuery: [{
        data: kind === "no-data" ? null : { xdt_text_app_user: { id: account.webId },
          mediaData: connection([{ thread_items: [{ post: photo }, { post: foreign }] }]) },
        errors: kind === "mixed" ? [error, { ...error, path: ["mediaData", "page_info"] }] : [error],
      }],
    } });
    const lines: Record<string, unknown>[] = [], original = console.error;
    console.error = (line: unknown) => { lines.push(JSON.parse(String(line))); };
    let result;
    try { result = await createNativeApiReader(h.context).port.recentOwnPosts(); } finally { console.error = original; }
    // A field rejection names the schema fields of its path, never the post's values.
    if (kind === "non-media") expect(lines).toContainEqual(expect.objectContaining({ event: "native_read_partial_item_skipped",
      pathFields: ["mediaData", "edges", "node", "thread_items", "post", "caption"] }));
    expect(JSON.stringify(lines)).not.toContain("Resolver failed");
    if (kind === "media") expect(result).toMatchObject({ status: "ok", value: {
      posts: [{ id: photo.fbid, publishedAt: photo.taken_at * 1000 }],
    } });
    else expect(result).toMatchObject({ status: "blocked", ...(kind === "rate" ? { reason: "missing_data", detail: "native_read_posts_wait" } : {}) });
  });
