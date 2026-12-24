import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLegacyDraftStore, createNormalPostStore, legacyDraft, readStoredDrafts } from "../../../src/content/normal-posts";
import type { LegacyDraft } from "../../../src/content/normal-posts";
import { createReviewCandidate } from "../../../src/review/review";
import { readCoreDrafts, registerJsonAuthority, saveCoreDraft } from "../../../src/storage/core-storage";
import { bytes, createCoreFixture } from "./fixture";

test("all shared reader views ignore stale JSON after activation and expose the sorted SQLite collection", async () => {
  using f = createCoreFixture();
  const expected = f.drafts.map(row => ({ filename: row.filename, value: JSON.parse(Buffer.from(row.raw).toString("utf8")) }));
  writeFileSync(join(f.dataDir, "drafts/draft-a.json"), '{"wrong":"historical JSON"}');
  writeFileSync(join(f.dataDir, "drafts/legacy-b.json"), '{"wrong":"historical ad JSON"}');
  writeFileSync(join(f.dataDir, "drafts/aaa-extra.json"), "{}");
  expect(await readStoredDrafts(f.dataDir)).toEqual(expected);
  expect((await createNormalPostStore(f.dataDir, "123").read()).drafts.map(draft => draft.id)).toEqual(["draft-a"]);
  expect((await createLegacyDraftStore(f.dataDir).read()).map(draft => draft.id)).toEqual(["draft-a", "legacy-b"]);
});

test("unregistered and registered JSON roots keep the same sorted filename view without account credentials", async () => {
  const root = mkdtempSync(join(tmpdir(), "sns-draft-reader-"));
  try {
    expect(await readStoredDrafts(root)).toEqual([]);
    expect(await createLegacyDraftStore(root).read()).toEqual([]);
    mkdirSync(join(root, "drafts"));
    writeFileSync(join(root, "drafts/z.json"), '{"id":"z","extra":{"raw":true}}');
    writeFileSync(join(root, "drafts/a.json"), '{"id":"a","extra":null}');
    writeFileSync(join(root, "drafts/ignored.tmp"), "not JSON");
    const expected = [
      { filename: "a.json", value: { id: "a", extra: null } }, { filename: "z.json", value: { id: "z", extra: { raw: true } } },
    ];
    expect(await readStoredDrafts(root)).toEqual(expected);
    registerJsonAuthority(root);
    expect(await readStoredDrafts(root)).toEqual(expected);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("legacy writes update the same collection under the normal account lock and preserve default-kind metadata", async () => {
  using f = createCoreFixture();
  const legacy = createLegacyDraftStore(f.dataDir, "123"), normal = createNormalPostStore(f.dataDir, "123");
  const before = (await legacy.read()).find(draft => draft.id === "legacy-b");
  if (!before) throw new TypeError("missing legacy fixture");
  const archive = readFileSync(join(f.dataDir, "drafts/legacy-b.json")), normalRaw = readCoreDrafts(f.dataDir)[0]?.raw;
  const next = { ...before, note: "retained legacy note", productId: "synthetic-product", privateMetadata: { operator: "synthetic" } };
  await expect(legacy.save(next, before)).rejects.toThrow("lock_required");
  expect(await legacy.lock()).toBe(true);
  expect(await normal.lock()).toBe(false);
  await legacy.save(next, before);
  await legacy.unlock();
  const reopened = (await createLegacyDraftStore(f.dataDir).read()).find(draft => draft.id === before.id);
  expect(reopened).toEqual(next);
  expect(Object.hasOwn(reopened ?? {}, "kind")).toBe(false);
  expect(readCoreDrafts(f.dataDir)[0]?.raw).toEqual(normalRaw);
  expect(readFileSync(join(f.dataDir, "drafts/legacy-b.json"))).toEqual(archive);
  expect((await normal.read()).protectedMains).toEqual(["ad or legacy"]);
});

test("a normal update invalidates a stale mutable legacy view before it can replace the same SQLite row", async () => {
  using f = createCoreFixture();
  const legacy = createLegacyDraftStore(f.dataDir, "123"), normal = createNormalPostStore(f.dataDir, "123");
  const previous = (await legacy.read())[0], original = (await normal.read()).drafts[0];
  if (!previous || !original) throw new TypeError("missing shared fixture");
  expect(await normal.lock()).toBe(true);
  const changed = { ...original, main: "normal writer won" };
  await normal.save(changed, original);
  await normal.unlock();
  expect(await legacy.lock()).toBe(true);
  await expect(legacy.save({ ...previous, main: "stale legacy overwrite" }, previous)).rejects.toThrow("history_conflict");
  expect((await normal.read()).drafts).toEqual([changed]);
  await expect(legacy.unlock()).rejects.toThrow("io");
});

test("a new legacy ad joins the sorted collection and protects its main alongside default-kind history", async () => {
  using f = createCoreFixture();
  const store = createLegacyDraftStore(f.dataDir, "123");
  const ad: LegacyDraft = { id: "a-ad", createdAt: "2026-11-01T00:00:00.000Z", kind: "ad", main: "explicit ad attempt",
    topic: "synthetic", topicTag: "synthetic", reply: "", links: ["https://example.test/partner"], images: [],
    status: "publishing", mainAttemptedAt: "2026-11-01T00:01:00.000Z" };
  expect(await store.lock()).toBe(true);
  await store.save(ad);
  await store.unlock();
  expect((await readStoredDrafts(f.dataDir)).map(row => row.filename)).toEqual(["a-ad.json", "draft-a.json", "legacy-b.json"]);
  expect((await createNormalPostStore(f.dataDir, "123").read()).protectedMains).toEqual([ad.main, "ad or legacy"]);
  expect((await store.read()).find(draft => draft.id === ad.id)).toEqual(ad);
  expect(readCoreDrafts(f.dataDir).filter(row => row.id !== ad.id)).toEqual([...f.drafts]);
});

test("legacy views retain optional absence and cannot remove review ownership or change a normal record into an ad", async () => {
  using f = createCoreFixture();
  const normal = createNormalPostStore(f.dataDir, "123"), legacy = createLegacyDraftStore(f.dataDir, "123");
  const candidate = createReviewCandidate({ persona: "eunji", main: "private reviewed body",
    account: { namespace: "app", id: "123", browserUserId: "456", username: "fixture" }, media: null,
    createdAt: "2026-11-01T00:00:00.000Z", publicMediaRoot: join(f.dataDir, "media") });
  expect(await normal.lock()).toBe(true);
  await normal.save(candidate);
  await normal.unlock();
  const previous = (await legacy.read()).find(draft => draft.id === candidate.id);
  if (!previous) throw new TypeError("missing reviewed legacy view");
  expect(Object.hasOwn(previous, "topic")).toBe(false);
  expect(Object.hasOwn(previous, "topicTag")).toBe(false);
  expect(await legacy.lock()).toBe(true);
  const { ownerReview: _review, ...erased } = previous;
  await expect(legacy.save(erased, previous)).rejects.toThrow("invalid_draft");
  await expect(legacy.save({ ...erased, kind: "ad" }, previous)).rejects.toThrow("invalid_draft");
  await legacy.unlock();
  expect((await normal.read()).drafts.find(draft => draft.id === candidate.id)).toEqual(candidate);
});

test.each(["maintenance", "missing-db", "invalid-authority"] as const)(
  "selected %s refuses raw, normal, and legacy reads without a historical JSON fallback", async mode => {
    using f = createCoreFixture(mode !== "maintenance");
    switch (mode) {
      case "maintenance": break;
      case "missing-db": unlinkSync(f.path); break;
      case "invalid-authority": writeFileSync(join(f.directory, "authority.json"), '{"version":1,"mode":"unknown"}'); break;
      default: mode satisfies never;
    }
    await expect(readStoredDrafts(f.dataDir)).rejects.toThrow("io");
    await expect(createNormalPostStore(f.dataDir, "123").read()).rejects.toThrow("io");
    await expect(createLegacyDraftStore(f.dataDir).read()).rejects.toThrow("io");
  });

test.each([
  { id: "different-id" }, { kind: "other" }, { main: 1 }, { links: ["valid", 1] }, { status: "scheduled" },
])("legacy domain reads reject malformed co-resident rows instead of inventing a typed view: %j", async patch => {
  using f = createCoreFixture();
  const previous = (await createLegacyDraftStore(f.dataDir).read())[1];
  if (!previous) throw new TypeError("missing ad fixture");
  const malformed = { ...previous, ...patch };
  saveCoreDraft(f.dataDir, { filename: "legacy-b.json", id: "legacy-b", raw: bytes(JSON.stringify(malformed)) }, () => undefined);
  await expect(createLegacyDraftStore(f.dataDir).read()).rejects.toThrow("invalid_draft");
});

test("non-object and malformed active JSON never produce an empty normal or legacy snapshot", async () => {
  using f = createCoreFixture();
  saveCoreDraft(f.dataDir, { filename: "draft-a.json", id: "draft-a", raw: bytes("[]") }, () => undefined);
  await expect(createNormalPostStore(f.dataDir, "123").read()).rejects.toThrow("invalid_draft");
  await expect(createLegacyDraftStore(f.dataDir).read()).rejects.toThrow("invalid_draft");
  saveCoreDraft(f.dataDir, { filename: "draft-a.json", id: "draft-a", raw: bytes("{") }, () => undefined);
  await expect(createNormalPostStore(f.dataDir, "123").read()).rejects.toThrow("invalid_draft");
  await expect(readStoredDrafts(f.dataDir)).rejects.toThrow(SyntaxError);
});

test("the legacy validator keeps existing normal validation rather than admitting incomplete review metadata", async () => {
  using f = createCoreFixture();
  const previous = (await createLegacyDraftStore(f.dataDir).read())[0];
  if (!previous) throw new TypeError("missing normal fixture");
  expect(legacyDraft({ ...previous, ownerReview: { version: 1 } })).toBe(false);
});
