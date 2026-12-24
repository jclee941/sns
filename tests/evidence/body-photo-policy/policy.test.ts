import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { ACTIVE_INVITE_SCENES, INVITE_SCENES, isActiveInviteScene, pickScene } from "../../../src/content/invitation-photo";
import { validFlow } from "../../../src/content/autonomous-photo-media";
import { sourceAlreadyUsed } from "../../../src/content/autonomous-photo-state";
import { world } from "../autonomous-photo/fixture";

test("rotation uses only active scenes and preserves historical Flow provenance", async () => {
  const w = await world(), snapshot = await w.store.read();
  const source = await w.source();
  const activeIds = ACTIVE_INVITE_SCENES.map(scene => scene.id);
  expect(activeIds).toEqual(expect.arrayContaining(["desk", "window", "meal", "book", "sky"]));
  expect(new Set(activeIds).size).toBe(activeIds.length);
  for (let count = 0; count < activeIds.length * 3; count++) {
    expect(pickScene({ ...snapshot, drafts: Array.from({ length: count }, () => source) }).id)
      .toBe(activeIds[count % activeIds.length]);
  }
  for (const scene of INVITE_SCENES) {
    expect(validFlow(w.provenance(scene.id))).toBe(true);
  }
  expect(isActiveInviteScene("pov-cafe-denim-skirt")).toBe(false);
  expect(validFlow(w.provenance("unknown-scene"))).toBe(false);
});

test.each(["meal", "desk", "window", "plant", "sky", "walking-shoes", "pov-cafe-denim-skirt"])(
  "known daily-life private source %s is eligible without changing its bytes", async scene => {
  const w = await world(), source = await w.source(undefined, undefined, scene);
  const before = await w.sourceBytes(source), media = source.ownerReview?.media;
  if (!media) throw new Error("Missing fixture media");
  const imageBefore = await readFile(media.path);
  expect((await w.run(["run"])).value).toMatchObject({ status: "planned", generate: false, sourceId: source.id });
  expect(await w.sourceBytes(source)).toBe(before);
  expect(await readFile(media.path)).toEqual(imageBefore);
});

test("an active private source stays consumed after publication", async () => {
  const w = await world(), original = await w.source();
  const active = { ...original, imageProvenance: w.provenance(ACTIVE_INVITE_SCENES[0].id), inviteScene: ACTIVE_INVITE_SCENES[0].id };
  await w.save(active, original);
  const before = await w.sourceBytes(active);
  expect((await w.run()).value.status).toBe("published");
  expect(sourceAlreadyUsed(await w.store.read(), active.id)).toBe(true);
  w.clock.now += 86_400_000;
  expect((await w.run(["run"])).value).toMatchObject({ status: "planned", generate: true, sourceId: null });
  expect(await w.sourceBytes(active)).toBe(before);
});

test("an unknown marked automatic intent blocks rather than being replaced", async () => {
  const w = await world();
  await w.run(undefined, { ...w.ports, photo: async () => { throw new Error("fixture unavailable"); } });
  const [draft] = await w.automatic();
  if (!draft) throw new Error("Missing fixture draft");
  const retired = { ...draft, imageProvenance: w.provenance("unknown-scene"),
    autonomousPhoto: { ...draft.autonomousPhoto, source: { kind: "generated-flow" as const, scene: "unknown-scene" } } };
  await w.save(retired, draft);
  const before = await w.store.read();
  expect((await w.run(["run"])).value).toEqual({ status: "blocked", reason: "content_changed" });
  expect(await w.store.read()).toEqual(before);
});
