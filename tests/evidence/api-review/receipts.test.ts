import { afterEach, expect, test } from "bun:test";
import { createApiReceiptReader } from "../../../src/review/api-receipts";
import { parseReceipt } from "../../../src/review/review-receipts";
import { dispatch, FBID, HASH, IMAGE, invalidCanonical, media, NOW, PERMALINK, photo, readerOptions, world } from "./fixture";

const worlds: Awaited<ReturnType<typeof world>>[] = [];
afterEach(async () => {
  for (const value of worlds.splice(0)) {
    try {
      expect(value.wire.requests).toHaveLength(value.wire.steps.length);
      expect(value.wire.steps.includes("configure")).toBe(false);
      for (const request of value.wire.requests) {
        expect(new URL(request.url).origin).toBe("https://www.threads.com");
        if (request.method !== "GET") {
          expect(request.method).toBe("POST");
          expect(["/api/graphql", "/graphql/query"]).toContain(new URL(request.url).pathname);
          expect(["BarcelonaPostPageTargetQuery",
            "BarcelonaUserDialogByUsernameQuery", "BarcelonaProfileThreadsTabDirectQuery"])
            .toContain(request.headers.get("X-FB-Friendly-Name") ?? "");
        }
      }
    } finally { await value.cleanup(); }
  }
});
async function fixture() {
  const value = await world(); worlds.push(value); return value;
}

test("exact text reconciliation is canonical, read-only and does not inspect browser options", async () => {
  const w = await fixture(), options = { ...readerOptions(), permalink: PERMALINK };
  for (const key of ["cdpUrl", "loaderPath"]) {
    Object.defineProperty(options, key, { get() { throw new Error("Browser configuration must not be inspected"); } });
  }
  const reader = await createApiReceiptReader(options, w.settings);
  expect(w.wire.steps).toEqual([]);
  const result = await reader.read();
  expect(result).toEqual({ status: "published", id: FBID, permalink: PERMALINK });
  expect(parseReceipt(options.publication, result, NOW, NOW)?.id).toBe(FBID);
  expect(w.wire.steps).toEqual(["bootstrap", "target"]);
  expect(w.wire.forms).toEqual([]);
  await reader.close(); await reader.close();
  const count = w.wire.requests.length;
  expect(await reader.read()).toBeNull();
  expect(w.wire.requests).toHaveLength(count);
});

test("a unique recent own profile match is independently canonical-confirmed", async () => {
  const w = await fixture(), reader = await createApiReceiptReader(readerOptions(), w.settings);
  expect(await reader.read()).toEqual({ status: "published", id: FBID, permalink: PERMALINK });
  expect(w.wire.steps).toEqual(["bootstrap", "user", "posts", "target"]);
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test.each([0, 2])("%i matching profile originals remain unresolved without a canonical guess", async count => {
  const w = await fixture();
  w.wire.listed = () => count === 0 ? [] : [media(), media("20000001002", "90000009002")];
  const reader = await createApiReceiptReader(readerOptions(), w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.steps.includes("target")).toBe(false);
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test("profile candidates cannot substitute for canonical post identity", async () => {
  const w = await fixture(); w.wire.canonical = () => ({ ...media(), fbid: "90000009002" });
  const reader = await createApiReceiptReader(readerOptions(), w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.steps.filter(step => step === "target")).toHaveLength(1);
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test.each(Object.entries(invalidCanonical))("%s canonical text cannot reconcile publication", async (_name, change) => {
  const w = await fixture(); w.wire.canonical = () => change(media());
  const reader = await createApiReceiptReader({ ...readerOptions(), permalink: PERMALINK }, w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test.each(["unassociated", "truncated"])("an %s own profile feed cannot prove unique discovery", async kind => {
  const w = await fixture();
  w.wire.intercept = async step => step === "posts" ? Response.json({ data: {
    viewer: { user: { id: "10001" } }, xdt_text_app_user: { id: kind === "unassociated" ? "99999" : "10001" },
    mediaData: { edges: [{ node: { thread_items: [{ post: media() }] } }],
      page_info: { has_next_page: kind === "truncated", end_cursor: kind === "truncated" ? "more" : null } },
  } }) : undefined;
  const reader = await createApiReceiptReader(readerOptions(), w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.steps.includes("target")).toBe(false);
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test("missing fresh evidence preserves absence instead of returning an old receipt", async () => {
  const w = await fixture(), reader = await createApiReceiptReader({ ...readerOptions(), permalink: PERMALINK }, w.settings);
  expect(await reader.read()).toMatchObject({ status: "published", id: FBID });
  w.wire.canonical = () => null;
  expect(await reader.read()).toBeNull();
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test("bound photo dispatch reads the exact original without exposing or manufacturing asset evidence", async () => {
  const w = await fixture(); w.wire.canonical = photo;
  const bound = dispatch(), options = { ...readerOptions("photo"), photoDispatch: bound };
  const reader = await createApiReceiptReader(options, w.settings), result = await reader.read();
  expect(result).toEqual({ id: FBID, permalink: PERMALINK, authorId: "10001", takenAt: NOW, imageUrl: IMAGE });
  expect(parseReceipt(options.publication, result, NOW, NOW, bound)?.id).toBe(FBID);
  expect(parseReceipt(options.publication, result, NOW, NOW)).toBeNull();
  expect(w.wire.steps).toEqual(["bootstrap", "target"]);
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test("an unbound exact photo observation still needs the controller's independent selected-asset verifier", async () => {
  const w = await fixture(); w.wire.canonical = photo;
  const options = { ...readerOptions("photo"), permalink: PERMALINK }, reader = await createApiReceiptReader(options, w.settings);
  const result = await reader.read();
  expect(result).toEqual({ id: FBID, permalink: PERMALINK, authorId: "10001", takenAt: NOW, imageUrl: IMAGE });
  expect(parseReceipt(options.publication, result, NOW, NOW)).toBeNull();
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test.each(["asset", "author", "time", "id", "permalink"])("a photo's %s binding cannot drift", async field => {
  const w = await fixture(); w.wire.canonical = photo;
  const base = dispatch();
  const bound = field === "asset" ? { ...base, imageSha256: "b".repeat(64) } :
    field === "author" ? { ...base, authorId: "99999" } :
    field === "time" ? { ...base, attemptedAt: NOW - 1 } :
    field === "id" ? { ...base, postId: "90000009002" } :
    { ...base, permalink: PERMALINK.replace("review_fixture", "other") };
  const reader = await createApiReceiptReader({ ...readerOptions("photo"), photoDispatch: bound }, w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.forms).toEqual([]);
  await reader.close();
});

test("photo dispatch and explicit reconciliation permalink must agree", async () => {
  const w = await fixture(), reader = await createApiReceiptReader({
    ...readerOptions("photo"), photoDispatch: dispatch(), permalink: PERMALINK + "changed",
  }, w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.requests).toEqual([]);
  await reader.close();
});

test("a photo without dispatch or an exact permalink is not searched or guessed", async () => {
  const w = await fixture(), reader = await createApiReceiptReader(readerOptions("photo"), w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.requests).toEqual([]);
  await reader.close();
});

test("reader session identity is independently bound and malformed attempt times do not read", async () => {
  const w = await fixture(), options = readerOptions();
  await expect(createApiReceiptReader({ ...options, publication: {
    ...options.publication, account: { ...options.publication.account, browserUserId: "99999" },
  } }, w.settings)).rejects.toMatchObject({ reason: "account" });
  expect(options.publication.media).toBeNull();
  expect(dispatch().imageSha256).toBe(HASH);
  const reader = await createApiReceiptReader({ ...options, attemptedAt: Number.NaN }, w.settings);
  expect(await reader.read()).toBeNull();
  expect(w.wire.requests).toEqual([]);
  await reader.close();
});
