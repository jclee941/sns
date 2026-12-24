import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { approveReviewCandidate, createReviewCandidate, rejectReviewCandidate } from "../../../src/review/review";
import { assetPath } from "../../../src/review/review-generate";
import { sourceAlreadyUsed, sha256 } from "../../../src/content/autonomous-photo-state";
import { NormalPostError } from "../../../src/content/normal-posts";
import { ACTIVE_INVITE_SCENES, INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";
import { ACCOUNT } from "./fixture";
import { world, PHOTO, iso } from "./fixture";

test("publishes a separate derivative while preserving source delivery and all private bytes without approval", async () => {
  // Given: the current rewritten photo is privately delivered as message 31, with no owner decision.
  const w = await world(), source = await w.source(), before = await w.sourceBytes(source);
  const media = source.ownerReview?.media;
  if (media === undefined || media === null) throw new Error("Fixture photo missing");
  // When
  const result = await w.run();
  // Then: only the derivative carries the attempt and receipt, not fabricated approval.
  expect(result.value.status).toBe("published");
  const [derived] = await w.automatic();
  if (derived === undefined) throw new Error("Derivative missing");
  expect(derived.ownerReview).toBeUndefined();
  expect(derived["ownerApprovalHash"]).toBeUndefined();
  expect((derived as Record<string, unknown>)["approvalHash"]).toBeUndefined();
  expect((derived as Record<string, unknown>)["ownerMessage"]).toBeUndefined();
  expect(derived.main).toBe(source.main);
  expect(derived.autonomousPhoto.source).toMatchObject({ kind: "private-review", reviewId: source.id });
  expect(await w.sourceBytes(source)).toBe(before);
  expect(await readFile(media.path)).toEqual(PHOTO);
  expect(sourceAlreadyUsed(await w.store.read(), source.id)).toBe(true);
  expect(w.events).not.toContain("render");
  expect(w.events).not.toContain("caption");
});

test("selects the newest unused pristine private photo first", async () => {
  // Given
  const w = await world(); await w.source("책상 위에서 스하리 할 사람", w.clock.now - 120000);
  const newest = await w.source("커피 옆에서 반하리 할 사람", w.clock.now - 60000);
  // When
  const result = await w.run(["run"]);
  // Then
  expect(result.value).toMatchObject({ sourceId: newest.id, generate: false });
  expect(w.events).toEqual([]);
});

test.each(["approved", "rejected"] as const)("does not repurpose an existing %s private decision", async decision => {
  // Given
  const w = await world(), source = await w.source(), review = source.ownerReview;
  if (review === undefined) throw new Error("Fixture review missing");
  const selection = { contentHash: review.contentHash, ownerMessage: { source: "telegram-owner" as const, reference: "fixture",
    userId: "555", chatId: "-123", text: decision, at: iso(w.clock.now) } };
  const next = decision === "approved" ? approveReviewCandidate(source, selection) : rejectReviewCandidate(source, selection);
  await w.save(next, source);
  // When
  const result = await w.run(["run"]);
  // Then
  expect(result.value).toMatchObject({ status: "planned", generate: true, sourceId: null });
  expect(await w.sourceBytes(next)).toBe(JSON.stringify(next, null, 2) + "\n");
});

test.each(["wrong_model", "wrong_hash", "wrong_account"] as const)("requires actual Flow Nano Banana2 bytes for %s", async failure => {
  // Given
  const w = await world(), source = await w.source(), media = source.ownerReview?.media;
  if (media === undefined || media === null) throw new Error("Fixture photo missing");
  switch (failure) {
    case "wrong_model": {
      const before = await w.sourceBytes(source), photoBefore = await readFile(media.path);
      const invalid = JSON.parse(JSON.stringify({ ...source, imageProvenance: { ...w.provenance(), model: "substitute" } }));
      const refusal = await w.save(invalid, source).then(() => undefined, error => error);
      expect(refusal).toBeInstanceOf(NormalPostError);
      expect(refusal).toMatchObject({ reason: "invalid_draft" });
      expect(await w.sourceBytes(source)).toBe(before);
      expect(await readFile(media.path)).toEqual(photoBefore);
      expect(w.events).toEqual([]);
      return;
    }
    case "wrong_hash": await writeFile(media.path, "changed bytes"); break;
    case "wrong_account": await w.configure({ THREADS_USER_ID: "9999999999" }); break;
    default: { const impossible: never = failure; return impossible; }
  }
  // When
  const result = await w.run(["run"]);
  // Then
  expect(result.value).toMatchObject({ generate: true, sourceId: null });
  expect(w.events).toEqual([]);
});

test("rejects a hash-matching private file that is not an actual photo", async () => {
  // Given: neither a valid content hash nor a PNG filename proves image bytes.
  const w = await world(), bytes = Buffer.from("not an image".repeat(8)), hash = sha256(bytes);
  const media = { path: assetPath(w.paths.dataDir, hash, "image/png"), sha256: hash, mimeType: "image/png" as const, referenceSha256: [] };
  await mkdir(join(w.paths.dataDir, "review-assets"), { recursive: true }); await writeFile(media.path, bytes);
  await w.save({ ...createReviewCandidate({ persona: "eunji", main: "같이 스하리 할 사람", account: ACCOUNT, media,
    createdAt: iso(w.clock.now), publicMediaRoot: join(w.paths.dataDir, "media"), normalTheme: INVITE_THEME }),
    normalStyle: INVITE_PHOTO_STYLE, imageProvenance: w.provenance() });
  // When
  const result = await w.run(["run"]);
  // Then
  expect(result.value).toMatchObject({ generate: true, sourceId: null });
  expect(w.events).toEqual([]);
});

test("rejects hash-matching non-photo bytes from the renderer before caption or publication", async () => {
  // Given
  const w = await world(), bytes = Buffer.from("not a photo".repeat(8));
  // When
  const result = await w.run(undefined, { ...w.ports, render: async scene => ({ status: "ok",
    value: { bytes, mime: "image/png", outputSha256: sha256(bytes), provenance: w.provenance(scene.id) } }) });
  // Then
  expect(result.value).toEqual({ status: "generation_failed", stage: "provider", reason: "invalid_flow_photo" });
  expect(w.events).toEqual(["identity"]);
});

test("never derives a second automatic candidate from an unchanged published source", async () => {
  // Given
  const w = await world(), source = await w.source();
  await w.run();
  w.clock.now += 86400000;
  // When
  const result = await w.run(["run"]);
  // Then
  expect(result.value).toMatchObject({ status: "planned", sourceId: null, generate: true });
  expect(sourceAlreadyUsed(await w.store.read(), source.id)).toBe(true);
  expect(await w.automatic()).toHaveLength(1);
});

test("generates one Flow scene photo and its caption when no unused private source is ready", async () => {
  // Given
  const w = await world();
  // When
  const result = await w.run();
  // Then
  expect(result.value.status).toBe("published");
  expect(w.events.filter(event => event === "render" || event === "caption" || event === "submit")).toEqual(["render", "caption", "submit"]);
  expect((await w.automatic())[0]?.autonomousPhoto.source).toEqual({ kind: "generated-flow", scene: ACTIVE_INVITE_SCENES[0].id });
});

test("does not replace a failed Flow render with text or another generator", async () => {
  // Given
  const w = await world();
  // When
  const result = await w.run(undefined, { ...w.ports, render: async () => ({ status: "failed", stage: "provider", reason: "rate_limited" }) });
  // Then
  expect(result.value).toEqual({ status: "generation_failed", stage: "provider", reason: "rate_limited" });
  expect(w.events).toEqual(["identity"]);
  expect(await w.automatic()).toEqual([]);
});

test("does not report a prepared derivative ready after its private photo changes", async () => {
  // Given: a safely aborted composer left a pristine derivative, then its source bytes changed.
  const w = await world(), source = await w.source();
  await w.run(undefined, { ...w.ports, photo: async () => { throw new Error("Fixture browser unavailable"); } });
  const path = source.ownerReview?.media?.path;
  if (path === undefined) throw new Error("Fixture photo missing");
  await writeFile(path, "corrupted");
  // When
  const result = await w.run(["run"]);
  // Then: read-only planning must not advertise unusable prepared content.
  expect(result.value).toEqual({ status: "blocked", reason: "media_unverified" });
});

test("refuses malformed automatic source metadata rather than treating it as fresh", async () => {
  // Given
  const w = await world(), source = await w.source(), sourceBefore = await w.sourceBytes(source);
  await w.run(undefined, { ...w.ports, photo: async () => { throw new Error("Fixture browser unavailable"); } });
  const [derived] = await w.automatic();
  if (derived === undefined) throw new Error("Fixture derivative missing");
  const path = join(w.paths.dataDir, "drafts", `${derived.id}.json`);
  const malformed = JSON.stringify({ ...derived, autonomousPhoto: { version: 1 } });
  await writeFile(path, malformed);
  const photoBefore = await readFile(derived.autonomousPhoto.media.path);
  w.events.length = 0;
  // When
  const refusal = await w.store.read().then(() => undefined, error => error);
  const result = await w.run();
  // Then: the strengthened store rejects this before source selection or any model/provider effect.
  expect(refusal).toBeInstanceOf(NormalPostError);
  expect(refusal).toMatchObject({ reason: "invalid_draft" });
  expect(result.value).toEqual({ status: "error", reason: "invalid_draft" });
  expect(await readFile(path, "utf8")).toBe(malformed);
  expect(await w.sourceBytes(source)).toBe(sourceBefore);
  expect(await readFile(derived.autonomousPhoto.media.path)).toEqual(photoBefore);
  expect(w.events).toEqual([]);
});
