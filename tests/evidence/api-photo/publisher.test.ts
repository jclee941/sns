import { afterEach, expect, test } from "bun:test";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createApiPhotoPublisher } from "../../../src/engagement/api-photo";
import { apiPhotoConfigure, readApiPhoto } from "../../../src/engagement/api-photo-upload";
import { CAPTION, IMAGE_URL, NOW, OWNER, PERMALINK, PNG, POST_ID, gate, hash, html, media, world } from "./fixture";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
async function fixture(bytes: Uint8Array = PNG) {
  const value = await world(bytes);
  cleanups.push(value.cleanup);
  return value;
}

test.each(["png", "jpeg"] as const)("uploads exact %s bytes once and returns only fresh canonical proof", async format => {
  const bytes = format === "png" ? PNG : await new Bun.Image(PNG).jpeg().bytes(), w = await fixture(bytes);
  Object.defineProperty(w.options, "cdpUrl", { get() { throw new Error("CDP must not be accessed"); } });
  const publisher = await createApiPhotoPublisher(w.options, w.settings);
  expect(w.wire.steps).toEqual([]);
  await publisher.prepare();
  expect(w.wire.steps).toEqual(["profile"]);
  const receipt = await publisher.submit(NOW);
  expect(receipt).toEqual({ id: POST_ID, permalink: PERMALINK, authorId: OWNER.webId, takenAt: NOW, imageUrl: IMAGE_URL });
  expect(w.wire.steps).toEqual(["profile", "profile", "upload", "configure", "profile", "canonical"]);
  expect(w.wire.uploads).toHaveLength(1);
  expect(w.wire.uploads[0]).toEqual(new Uint8Array(bytes));
  expect(await readFile(w.options.imagePath)).toEqual(Buffer.from(bytes));
  const upload = w.wire.requests.find(request => new URL(request.url).pathname.startsWith("/rupload_igphoto/"));
  expect(upload).toBeDefined();
  const uploadId = w.wire.uploadIds[0];
  expect(upload?.headers.get("Offset")).toBe("0");
  expect(upload?.headers.get("X-Entity-Name")).toBe(`fb_uploader_${uploadId}`);
  expect(upload?.headers.get("X-Entity-Length")).toBe(String(bytes.length));
  expect(upload?.headers.get("X-Entity-Type")).toBe(`image/${format}`);
  expect(upload?.headers.get("X-IG-App-ID")).toBe("238260118697367");
  expect(JSON.parse(upload?.headers.get("X-Instagram-Rupload-Params") ?? "null")).toEqual({
    is_sidecar: "0", is_threads: "1", media_type: 1, upload_id: uploadId, upload_media_height: 3, upload_media_width: 2,
  });
  expect(upload?.redirect).toBe("manual");
  const form = w.wire.forms[0];
  expect(form?.get("upload_id")).toBe(uploadId);
  expect(form?.get("caption")).toBe(CAPTION);
  expect(form?.has("image_url")).toBe(false);
  expect(form?.get("is_threads")).toBe("true");
  expect(form?.get("should_include_permalink")).toBe("true");
  expect(JSON.parse(form?.get("text_post_app_info") ?? "null")).toMatchObject({
    reply_control: 0, is_reply_approval_enabled: false, text_with_entities: { entities: [], text: CAPTION },
  });
  const configure = w.wire.requests.find(request => new URL(request.url).pathname.includes("configure_text_post_app_feed"));
  expect(form?.get("web_session_id") ?? null).toBe(configure?.headers.get("X-Web-Session-ID") ?? null);
  expect(form?.has("jazoest")).toBe(true);
  expect(w.wire.dispatches).toEqual([{
    version: 1, source: "configure-response", imageSha256: hash(bytes), postId: POST_ID,
    permalink: PERMALINK, authorId: OWNER.webId, attemptedAt: NOW,
  }]);
  await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
  await publisher.close();
  await publisher.close();
});

test("awaits durable dispatch before starting canonical readback", async () => {
  const w = await fixture(), dispatched = gate<void>(), release = gate<void>(), path = join(w.root, "dispatch.json");
  w.wire.afterDispatch = async dispatch => {
    await writeFile(path, JSON.stringify(dispatch), { mode: 0o600 });
    dispatched.resolve();
    await release.promise;
  };
  w.wire.intercept = async step => {
    if (step === "canonical") expect(JSON.parse(await readFile(path, "utf8")).postId).toBe(POST_ID);
    return undefined;
  };
  const publisher = await createApiPhotoPublisher(w.options, w.settings);
  await publisher.prepare();
  const result = publisher.submit(NOW);
  await dispatched.promise;
  expect(w.wire.steps.includes("canonical")).toBe(false);
  await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
  release.resolve();
  expect((await result)?.id).toBe(POST_ID);
  await publisher.close();
}, 5000);

test("dispatch persistence failure stays unresolved without a canonical read or retry", async () => {
  const w = await fixture();
  w.wire.afterDispatch = async () => { throw new Error("synthetic durable write failure"); };
  const publisher = await createApiPhotoPublisher(w.options, w.settings);
  await publisher.prepare();
  await expect(publisher.submit(NOW)).rejects.toThrow("synthetic durable write failure");
  expect(w.wire.steps.filter(step => step === "upload" || step === "configure")).toEqual(["upload", "configure"]);
  expect(w.wire.steps.includes("canonical")).toBe(false);
  await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
});

test.each(["upload", "configure"] as const)("an ambiguous %s is never sent again", async phase => {
  const w = await fixture();
  w.wire.intercept = async step => {
    if (step === phase) throw new Error("synthetic network loss after possible send");
    return undefined;
  };
  const publisher = await createApiPhotoPublisher(w.options, w.settings);
  await publisher.prepare();
  expect(await publisher.submit(NOW)).toBeNull();
  await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
  expect(w.wire.steps.filter(step => step === phase)).toHaveLength(1);
  expect(w.wire.dispatches).toEqual([]);
  expect(w.wire.steps.includes("canonical")).toBe(false);
  if (phase === "upload") expect(w.wire.steps.includes("configure")).toBe(false);
});

test.each(["wrong_id", "missing_id", "failed", "malformed", "redirect", "server"] as const)(
  "rejects %s upload acknowledgements without configuring", async kind => {
    const w = await fixture();
    w.wire.intercept = async step => {
      if (step !== "upload") return undefined;
      switch (kind) {
        case "wrong_id": return Response.json({ status: "ok", upload_id: "999" });
        case "missing_id": return Response.json({ status: "ok" });
        case "failed": return Response.json({ status: "fail", upload_id: w.wire.uploadIds[0] });
        case "malformed": return new Response("not-json");
        case "redirect": return new Response(null, { status: 302, headers: { Location: "https://invalid.example/upload" } });
        case "server": return Response.json({ status: "ok", upload_id: w.wire.uploadIds[0] }, { status: 503 });
      }
    };
    const publisher = await createApiPhotoPublisher(w.options, w.settings);
    await publisher.prepare();
    expect(await publisher.submit(NOW)).toBeNull();
    expect(w.wire.steps.filter(step => step === "upload")).toHaveLength(1);
    expect(w.wire.steps.includes("configure")).toBe(false);
    expect(w.wire.dispatches).toEqual([]);
    await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
  });

test.each(["fbid", "owner", "caption", "media_type", "malformed", "server"] as const)(
  "rejects invalid %s configure proof without dispatch or readback", async kind => {
    const w = await fixture(), post = media();
    w.wire.intercept = async step => {
      if (step !== "configure") return undefined;
      if (kind === "malformed") return new Response("not-json");
      if (kind === "server") return Response.json({ status: "ok", media: post }, { status: 503 });
      const changed = kind === "fbid" ? { ...post, fbid: "shortcode" } :
        kind === "owner" ? { ...post, user: { ...post.user, pk: "9" } } :
        kind === "caption" ? { ...post, caption: { text: "different" } } : { ...post, media_type: 8 };
      return Response.json({ status: "ok", media: changed });
    };
    const publisher = await createApiPhotoPublisher(w.options, w.settings);
    await publisher.prepare();
    expect(await publisher.submit(NOW)).toBeNull();
    expect(w.wire.dispatches).toEqual([]);
    expect(w.wire.steps.includes("canonical")).toBe(false);
    expect(w.wire.forms).toHaveLength(1);
    await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
  });

const invalidCanonical = {
  id: (post: ReturnType<typeof media>) => ({ ...post, fbid: "18000000000000002" }),
  owner: (post: ReturnType<typeof media>) => ({ ...post, user: { ...post.user, pk: "9" } }),
  username: (post: ReturnType<typeof media>) => ({ ...post, user: { ...post.user, username: "other" } }),
  caption: (post: ReturnType<typeof media>) => ({ ...post, caption: { text: "different" } }),
  permalink: (post: ReturnType<typeof media>) => ({ ...post, code: "Different" }),
  stale: (post: ReturnType<typeof media>) => ({ ...post, taken_at: NOW / 1000 - 2 }),
  future: (post: ReturnType<typeof media>) => ({ ...post, taken_at: NOW / 1000 + 2 }),
  video: (post: ReturnType<typeof media>) => ({ ...post, video_versions: [{ url: IMAGE_URL }] }),
  carousel: (post: ReturnType<typeof media>) => ({ ...post, carousel_media: [] }),
  reply: (post: ReturnType<typeof media>) => ({
    ...post, text_post_app_info: { ...post.text_post_app_info, is_reply: true },
  }),
  reply_author: (post: ReturnType<typeof media>) => ({
    ...post, text_post_app_info: { ...post.text_post_app_info, reply_to_author: { username: "parent" } },
  }),
  quote: (post: ReturnType<typeof media>) => ({
    ...post, text_post_app_info: { ...post.text_post_app_info,
      share_info: { ...post.text_post_app_info.share_info, quoted_post: { id: "3" } } },
  }),
  repost: (post: ReturnType<typeof media>) => ({
    ...post, text_post_app_info: { ...post.text_post_app_info,
      share_info: { ...post.text_post_app_info.share_info, reposted_post: { id: "3" } } },
  }),
  image: (post: ReturnType<typeof media>) => ({ ...post, image_versions2: { candidates: [] } }),
  image_http: (post: ReturnType<typeof media>) => ({
    ...post, image_versions2: { candidates: [{ url: "http://invalid.example/p.png", width: 2, height: 3 }] },
  }),
};
test.each(Object.keys(invalidCanonical) as (keyof typeof invalidCanonical)[])(
  "keeps genuine dispatch but rejects %s canonical readback", async kind => {
    const w = await fixture();
    w.wire.canonical = () => [invalidCanonical[kind](media())];
    const publisher = await createApiPhotoPublisher(w.options, w.settings);
    await publisher.prepare();
    expect(await publisher.submit(NOW)).toBeNull();
    expect(w.wire.dispatches).toHaveLength(1);
    expect(w.wire.steps.filter(step => step === "canonical")).toHaveLength(1);
    expect(w.wire.forms).toHaveLength(1);
  });

test("does not substitute the configure response when canonical data is absent or ambiguous", async () => {
  for (const posts of [[], [media(), { ...media(), caption: { text: "conflicting" } }]]) {
    const w = await fixture();
    w.wire.canonical = () => posts;
    const publisher = await createApiPhotoPublisher(w.options, w.settings);
    await publisher.prepare();
    expect(await publisher.submit(NOW)).toBeNull();
    expect(w.wire.dispatches).toHaveLength(1);
  }
});

test.each(["prepare", "submit", "canonical"] as const)("fresh %s owner mismatch blocks the effect or receipt", async phase => {
  const w = await fixture(), publisher = await createApiPhotoPublisher(w.options, w.settings);
  if (phase === "prepare") {
    w.wire.viewer = { ...OWNER, webId: "9" };
    await expect(publisher.prepare()).rejects.toMatchObject({ reason: "identity_unverified" });
  } else {
    await publisher.prepare();
    if (phase === "submit") w.wire.viewer = { ...OWNER, webId: "9" };
    else w.wire.intercept = async step => step === "canonical" ? new Response(html([media()], { ...OWNER, webId: "9" })) : undefined;
    expect(await publisher.submit(NOW)).toBeNull();
  }
  if (phase !== "canonical") expect(w.wire.uploads).toHaveLength(0);
  else expect(w.wire.dispatches).toHaveLength(1);
});

test("the fresh page viewer is the identity proof and the rate-limited GraphQL viewer query is never sent", async () => {
  const w = await fixture();
  // A disagreeing GraphQL viewer cannot matter because it is never requested; page mismatches are covered above.
  w.wire.intercept = async step => step === "viewer"
    ? Response.json({ data: { viewer: { user: { id: "9" } } } }) : undefined;
  const publisher = await createApiPhotoPublisher(w.options, w.settings);
  await publisher.prepare();
  expect(w.wire.steps).toEqual(["profile"]);
  expect(w.wire.uploads).toHaveLength(0);
});

test("changed staged bytes cannot be uploaded after preparation", async () => {
  const w = await fixture(), publisher = await createApiPhotoPublisher(w.options, w.settings);
  await publisher.prepare();
  await writeFile(w.options.imagePath, await new Bun.Image(PNG).jpeg().bytes());
  expect(await publisher.submit(NOW)).toBeNull();
  expect(w.wire.uploads).toHaveLength(0);
  await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
});

test.each(["truncated_png", "fake_framing", "corrupt_png", "png_suffix", "truncated_jpeg", "jpeg_suffix"] as const)(
  "rejects %s actual file bytes even with a matching SHA", async kind => {
    const jpeg = await new Bun.Image(PNG).jpeg().bytes();
    const corrupt = Buffer.from(PNG);
    corrupt[corrupt.length - 18] ^= 255;
    const bytes = kind === "truncated_png" ? PNG.subarray(0, PNG.length - 12) :
      kind === "fake_framing" ? Buffer.concat([PNG.subarray(0, 24), PNG.subarray(PNG.length - 12)]) :
      kind === "corrupt_png" ? corrupt : kind === "png_suffix" ? Buffer.concat([PNG, Buffer.from("suffix")]) :
      kind === "truncated_jpeg" ? jpeg.subarray(0, jpeg.length - 2) : Buffer.concat([jpeg, Buffer.from("suffix")]);
    const w = await fixture(bytes), publisher = await createApiPhotoPublisher(w.options, w.settings);
    expect(await readApiPhoto(w.options.imagePath, hash(bytes))).toBeNull();
    await expect(publisher.prepare()).rejects.toMatchObject({ reason: "media_unverified" });
    expect(w.wire.requests).toHaveLength(0);
  });

test("wrong source SHA, missing durable callback, or unsafe session refuses before any HTTP", async () => {
  const w = await fixture();
  await expect(createApiPhotoPublisher({ ...w.options, onDispatch: undefined }, w.settings))
    .rejects.toMatchObject({ reason: "invalid_options" });
  const publisher = await createApiPhotoPublisher({ ...w.options, imageSha256: "a".repeat(64) }, w.settings);
  await expect(publisher.prepare()).rejects.toMatchObject({ reason: "media_unverified" });
  await chmod(w.settings.sessionPath, 0o644);
  await expect(createApiPhotoPublisher(w.options, w.settings)).rejects.toMatchObject({ reason: "permissions" });
  expect(w.wire.requests).toHaveLength(0);
});

test("concurrent preparation and submission cannot duplicate any send", async () => {
  const w = await fixture(), entered = gate<void>(), release = gate<void>();
  w.wire.intercept = async step => {
    if (step === "profile" && w.wire.steps.length === 1) { entered.resolve(); await release.promise; }
    return undefined;
  };
  const publisher = await createApiPhotoPublisher(w.options, w.settings), preparing = publisher.prepare();
  await entered.promise;
  await expect(publisher.prepare()).rejects.toMatchObject({ reason: "publisher_used" });
  await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
  release.resolve();
  await preparing;
  const submitting = publisher.submit(NOW);
  await expect(publisher.submit(NOW)).rejects.toMatchObject({ reason: "publisher_used" });
  expect((await submitting)?.id).toBe(POST_ID);
  expect(w.wire.uploads).toHaveLength(1);
}, 5000);

test("close before prepare prevents reads and close after upload prevents configure", async () => {
  const before = await fixture(), closed = await createApiPhotoPublisher(before.options, before.settings);
  await closed.close();
  await expect(closed.prepare()).rejects.toMatchObject({ reason: "publisher_used" });
  expect(before.wire.requests).toHaveLength(0);
  const w = await fixture(), publisher = await createApiPhotoPublisher(w.options, w.settings);
  await publisher.prepare();
  w.wire.intercept = async step => { if (step === "upload") await publisher.close(); return undefined; };
  expect(await publisher.submit(NOW)).toBeNull();
  expect(w.wire.uploads).toHaveLength(1);
  expect(w.wire.forms).toHaveLength(0);
});

test("close during configure still persists genuine dispatch evidence", async () => {
  const w = await fixture(), publisher = await createApiPhotoPublisher(w.options, w.settings);
  await publisher.prepare();
  w.wire.intercept = async step => { if (step === "configure") await publisher.close(); return undefined; };
  expect(await publisher.submit(NOW)).toBeNull();
  expect(w.wire.dispatches).toHaveLength(1);
  expect(w.wire.steps.includes("canonical")).toBe(false);
  expect(w.wire.forms).toHaveLength(1);
});

test("configure serialization keeps caption exact and cannot contain a public image URL", () => {
  const form = apiPhotoConfigure(CAPTION, "1234");
  expect(form.caption).toBe(CAPTION);
  expect(form.upload_id).toBe("1234");
  expect(form.image_url).toBeUndefined();
  const info = JSON.parse(form.text_post_app_info ?? "");
  expect(info.text_with_entities).toEqual({ entities: [], text: CAPTION });
  expect(info.reply_id).toBeUndefined();
});
