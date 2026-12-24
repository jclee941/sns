import { expect, test } from "bun:test";
import { createNativeApiReader } from "../../../src/engagement/native-api-read";
import { hydratePostImages, validatePostImageContext } from "../../../src/content/post-images";
import { account, connection, harness, keyed, media, now, user } from "./read-fixture";

const pixels = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==", "base64");
const url = "https://scontent.cdninstagram.com/photo.jpg?fixture=signed";
const photo = (own = false) => ({ ...media("64", own ? user(account.webId, account.username) : user()),
  caption: null, media_type: 1, image_versions2: { candidates: [{ url, width: 1, height: 1 }] } });
const link = (p: { readonly user: { readonly username: string }; readonly code: string }) =>
  `https://www.threads.com/@${p.user.username}/post/${p.code}`;
const service = (bytes: Uint8Array = pixels, type = "image/png") => {
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  return { requests, fetch: async (input: string, init?: RequestInit) => {
    requests.push({ url: input, init });
    return new Response(new Uint8Array(bytes), { headers: { "content-type": type } });
  } };
};

test.each([true, false])("serialized canonical photo retains real pixels with exact author and viewer (own=%s)", async own => {
  const p = photo(own), s = service();
  const reader = createNativeApiReader(harness({ scripts: [p] }).context, s);
  const result = own ? await reader.persona.ownedPost(link(p)) : await reader.post(link(p));
  expect(result.status).toBe("ok");
  if (result.status !== "ok") return;
  const image = "candidate" in result.value ? result.value.candidate.imageContext : result.value.imageContext;
  expect(image).toMatchObject({ status: "ready", source: "threads-native-api",
    observerWebId: "100", observerUsername: "owner", authorWebId: own ? "100" : "200",
    authorUsername: own ? "owner" : "actor", permalink: link(p), observedAt: now });
  if (image?.status !== "ready") return;
  expect(image.images[0]?.dataUrl).toBe(`data:image/png;base64,${pixels.toString("base64")}`);
  expect(image.images[0]?.sha256).toBe(new Bun.CryptoHasher("sha256").update(pixels).digest("hex"));
  expect(s.requests).toHaveLength(1);
  expect(s.requests[0]?.init).toMatchObject({ credentials: "omit", redirect: "error", referrerPolicy: "no-referrer" });
  expect(new Headers(s.requests[0]?.init?.headers).get("authorization")).toBeNull();
  expect(new Headers(s.requests[0]?.init?.headers).get("cookie")).toBeNull();
  expect(JSON.stringify(result)).not.toContain("fixture=signed");
});

test("complete photo carousel is ordered; oversized and mixed carousels are explicitly unavailable", async () => {
  for (const count of [2, 5]) {
    const p = { ...photo(), media_type: 8, carousel_media: Array.from({ length: count }, (_, i) =>
      ({ media_type: 1, image_versions2: { candidates: [{ url: `${url}&slide=${i}`, width: 1, height: 1 }] } })) };
    const s = service(), result = await createNativeApiReader(harness({ scripts: [p] }).context, s).post(link(p));
    expect(result.status).toBe("ok");
    if (result.status !== "ok") continue;
    expect(result.value.candidate.imageContext?.status).toBe(count === 2 ? "ready" : "unavailable");
    expect(s.requests).toHaveLength(count === 2 ? 2 : 0);
  }
  const p = { ...photo(), media_type: 8, carousel_media: [
    { media_type: 1, image_versions2: photo().image_versions2 }, { media_type: 2 },
  ] }, s = service();
  const result = await createNativeApiReader(harness({ scripts: [p] }).context, s).post(link(p));
  expect(result.status === "ok" && result.value.candidate.imageContext?.status).toBe("unavailable");
  expect(s.requests).toHaveLength(0);
});

test("unsafe, missing, corrupt and oversized media never become absent or ready", async () => {
  for (const input of [
    { source: "http://127.0.0.1/private", bytes: pixels },
    { source: "https://example.com/private", bytes: pixels },
    { source: url, bytes: new Uint8Array([1, 2, 3]) },
    { source: url, bytes: new Uint8Array(4 * 1024 * 1024 + 1) },
  ]) {
    const p = { ...photo(), image_versions2: { candidates: [{ url: input.source, width: 1, height: 1 }] } };
    const s = service(input.bytes), result = await createNativeApiReader(harness({ scripts: [p] }).context, s).post(link(p));
    expect(result.status).toBe("ok");
    if (result.status === "ok") expect(result.value.candidate.imageContext?.status).toBe("unavailable");
    if (input.source !== url) expect(s.requests).toHaveLength(0);
  }
  const p = { ...photo(), image_versions2: null };
  const result = await createNativeApiReader(harness({ scripts: [p] }).context, service()).post(link(p));
  expect(result.status === "ok" && result.value.candidate.imageContext?.status).toBe("unavailable");
});

test("text-only canonical read has no image context and does no download", async () => {
  const p = media(), s = service();
  const result = await createNativeApiReader(harness({ scripts: [p] }).context, s).post(link(p));
  expect(result.status).toBe("ok");
  if (result.status === "ok") expect(result.value.candidate.imageContext).toBeUndefined();
  expect(s.requests).toHaveLength(0);
});

test("persona owner page canonically rereads image-only manual posts before returning pixels", async () => {
  const p = photo(true), s = service(), path = new URL(link(p)).pathname;
  const h = harness({ scripts: [user("100", "owner")], byPath: { [path]: [p] }, payloads: {
    BarcelonaProfileThreadsTabDirectQuery: [{ data: { xdt_text_app_user: { id: "100" },
      mediaData: connection([{ thread_items: [{ post: p }] }]) } }],
  } });
  const result = await createNativeApiReader(h.context, s).persona.ownerPostsPage(null);
  expect(result.status).toBe("ok");
  if (result.status === "ok") expect(result.value.rows[0]).toMatchObject({ text: "", imageContext: {
    status: "ready", permalink: link(p), authorWebId: "100", observerWebId: "100",
  } });
  expect(h.navigations).toEqual(["/@owner", path]);
  expect(s.requests).toHaveLength(1);
});

test("canonical incoming parent pixels survive the native incoming state port", async () => {
  const p = photo(true), child = media("65", user(), 1), s = service();
  const h = harness({ scripts: [p, child, keyed(child, [p], [p.pk])] });
  const reader = createNativeApiReader(h.context, s);
  const found = await reader.port.incomingCommentState({ commenter: "actor",
    replyPath: `/@actor/post/${child.code}`, cardAt: now - 1000 });
  expect(found.status).toBe("ok");
  if (found.status !== "ok") return;
  expect(found.value.comment).toMatchObject({ parentText: "", parentImageContext: {
    status: "ready", permalink: link(p), authorWebId: account.webId,
    images: [{ dataUrl: `data:image/png;base64,${pixels.toString("base64")}` }],
  } });
});

test("canonical host downloads only the selected post and rejects changed author bindings", async () => {
  const p = photo(), other = { ...photo(true), ...media("65", user("300", "unrelated")),
    media_type: 1, image_versions2: { candidates: [{ url: `${url}&unrelated=1`, width: 1, height: 1 }] } };
  const s = service(), result = await createNativeApiReader(harness({ scripts: [p, other] }).context, s).post(link(p));
  expect(s.requests.map(item => item.url)).toEqual([url]);
  expect(result.status).toBe("ok");
  if (result.status !== "ok" || !result.value.candidate.imageContext) return;
  const context = result.value.candidate.imageContext;
  for (const expected of [
    { permalink: link(p), authorUsername: "owner" },
    { permalink: link(p), authorUsername: "actor", authorWebId: "999" },
    { permalink: link(p), authorUsername: "actor", observerWebId: "999" },
    { permalink: link(p), authorUsername: "actor", observedAt: now + 1 },
    { permalink: link(p).replace("/BA", "/BB"), authorUsername: "actor" },
  ]) expect(await validatePostImageContext(context, expected)).toMatchObject({ status: "unavailable", reason: "binding_mismatch" });
});

test("redirects, corrupt checksums and excessive dimensions fail before a ready carrier", async () => {
  const p = photo(), base = { source: "threads-native-api" as const, observerWebId: "100", observerUsername: "owner",
    authorWebId: "200", authorUsername: "actor", permalink: link(p), observedAt: now };
  expect(await hydratePostImages(base, [url], { fetch: async () => new Response(null, {
    status: 302, headers: { location: "http://127.0.0.1/private" },
  }) })).toMatchObject({ status: "unavailable", reason: "download_failed" });
  const corrupt = Buffer.from(pixels); corrupt[45] = (corrupt[45] ?? 0) ^ 1;
  const huge = Buffer.from(pixels); huge.writeUInt32BE(100_000, 16);
  huge.writeUInt32BE(Bun.hash.crc32(huge.subarray(12, 29)), 29);
  for (const bytes of [corrupt, huge]) expect(await hydratePostImages(base, [url], service(bytes)))
    .toMatchObject({ status: "unavailable", reason: "invalid_image" });
  const valid = await hydratePostImages(base, [url], service());
  if (valid.status !== "ready") throw new Error("fixture_pixel_validation");
  expect(await validatePostImageContext({ ...valid, images: valid.images.map(image => ({ ...image, sha256: "0".repeat(64) })) },
    { permalink: link(p), authorUsername: "actor" })).toMatchObject({ status: "unavailable", reason: "invalid_image" });
});
