import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { iso, world } from "../autonomous-photo/fixture";

const legacy = (at: number): NormalDraft => ({
  id: "legacy-quarantined", createdAt: iso(at), persona: "eunji", kind: "normal",
  main: "A protected historical body", reply: "", links: [], images: [], status: "publishing",
});

test("unmarked historical ambiguity stays quarantined while a different prepared photo can be planned", async () => {
  // Given: the existing unmarked legacy quarantine and unrelated genuine prepared content.
  const w = await world(), source = await w.source(), previous = legacy(w.clock.now - 86_400_000);
  await w.save(previous);
  const path = join(w.paths.dataDir, "drafts", `${previous.id}.json`), before = await readFile(path);
  // When: the new workflow plans without adopting historical ambiguity.
  const result = await w.run(["run"]);
  // Then: only the new content is eligible and the old bytes are preserved.
  expect(result.value).toEqual({ status: "planned", sourceId: source.id, draftId: null, generate: false });
  expect(await readFile(path)).toEqual(before);
  expect(w.events).toEqual([]);
});

test("a new autonomous publication never resets or reuses the quarantined legacy draft", async () => {
  // Given: the same historical quarantine next to a ready photo.
  const w = await world(), source = await w.source(), previous = legacy(w.clock.now - 86_400_000);
  await w.save(previous);
  const path = join(w.paths.dataDir, "drafts", `${previous.id}.json`), before = await readFile(path), sourceBefore = await w.sourceBytes(source);
  // When: one actual state-machine execution uses the narrow external photo port.
  const result = await w.run();
  // Then: a distinct automatic record succeeds without changing either source.
  expect(result.value.status).toBe("published");
  expect(w.events.filter(event => event === "submit")).toHaveLength(1);
  expect(await readFile(path)).toEqual(before);
  expect(await w.sourceBytes(source)).toBe(sourceBefore);
  expect((await w.automatic())[0]?.ownerReview).toBeUndefined();
});

test("a marked current browser intent still blocks the whole automatic account", async () => {
  // Given: a real current reservation, rather than an unmarked historical record.
  const w = await world(); await w.source();
  const current = { ...legacy(w.clock.now), publishChannel: "browser", mainAttemptedAt: iso(w.clock.now) };
  await w.save(current);
  const before = await w.store.read();
  // When: another automatic execution is requested.
  const result = await w.run();
  // Then: no effect or reset is allowed for current uncertain state.
  expect(result.value).toEqual({ status: "unresolved", draftId: current.id });
  expect(await w.store.read()).toEqual(before);
  expect(w.events).toEqual([]);
});

test.each(["staged_image", "browser_marker"] as const)("non-pristine automatic state %s is never treated as fresh content", async marker => {
  // Given: a real prepared automatic record followed by an incomplete durable marker.
  const w = await world(); await w.source();
  const prepared = await w.run(undefined, { ...w.ports, photo: async () => ({
    prepare: async () => { throw new TypeError("Fixture preparation stopped"); },
    submit: async () => { throw new TypeError("Preparation must stop before submit"); }, close: async () => {},
  }) });
  expect(prepared.value).toEqual({ status: "blocked", reason: "prepare_failed" });
  const [automatic] = await w.automatic();
  if (!automatic) throw new TypeError("Missing prepared fixture");
  const original = (await w.store.read()).drafts.find(draft => draft.id === automatic.id);
  if (!original) throw new TypeError("Missing raw fixture");
  await w.save(marker === "staged_image" ? { ...original, images: [automatic.autonomousPhoto.media.path] }
    : { ...original, publishChannel: "browser" }, original);
  const before = await w.store.read();
  w.events.length = 0;
  // When: a later ordinary automatic execution reads that marked state.
  const result = await w.run();
  // Then: the account stays unresolved before identity, generation or another draft.
  expect(result.value).toEqual({ status: "unresolved", draftId: automatic.id });
  expect(w.events).toEqual([]);
  expect(await w.store.read()).toEqual(before);
});
