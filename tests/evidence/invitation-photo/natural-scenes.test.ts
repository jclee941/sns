import { expect, test } from "bun:test";
import { ACTIVE_INVITE_SCENES, pickScene } from "../../../src/content/invitation-photo";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { INVITE_PHOTO_STYLE, INVITE_THEME } from "../../../src/content/invitation-photo";

const scene = (id: string): string => {
  const found = ACTIVE_INVITE_SCENES.find(candidate => candidate.id === id);
  if (found === undefined) throw new Error(`Missing active scene: ${id}`);
  return found.prompt;
};

test.each(ACTIVE_INVITE_SCENES)("active $id scene excludes generated lettering and naturally hides distant signs", ({ prompt }) => {
  expect(prompt).toMatch(/no readable text[^.]*letters[^.]*numbers[^.]*labels[^.]*logos[^.]*watermarks/i);
  expect(prompt).toMatch(/printed surfaces and screens away|printed surfaces and screens turned away/i);
  expect(prompt).toMatch(/background signs[^.]*outside the frame[^.]*naturally indistinct/i);
  expect(prompt).toMatch(/no crisp invented lettering[^.]*extreme artificial bokeh[^.]*unnaturally blank/i);
});

test("the active book and desk crops hide printed pages, covers, spines and screens", () => {
  expect(scene("book")).toMatch(/closed paperback/i);
  expect(scene("book")).toMatch(/hides the cover and spine/i);
  expect(scene("book")).toMatch(/no open pages or exposed printed surfaces/i);
  expect(scene("desk")).toMatch(/closed notebook/i);
  expect(scene("desk")).toMatch(/cover and spine hidden/i);
  expect(scene("desk")).toMatch(/closed laptop/i);
  expect(scene("desk")).toMatch(/screen and lid markings out of view/i);
});

test("city scenes crop signs instead of requesting crisp fabricated lettering", () => {
  expect(scene("window")).toMatch(/street signs are cropped out/i);
  expect(scene("window")).toMatch(/distant lettering[^.]*motion-softened/i);
  expect(scene("sky")).toMatch(/building lettering and shop signs below the crop/i);
  expect(scene("walking-shoes")).toMatch(/without street signs or storefronts/i);
});

test("the hand scene uses an unbranded cup without text-bearing accessories", () => {
  expect(scene("hands")).toMatch(/unbranded cup without a printed sleeve, sticker or measurement marks/i);
  expect(scene("hands")).toMatch(/anatomically plausible fingers/i);
  expect(scene("hands")).not.toMatch(/no people/i);
});

test("generation rotation selects the active natural scenes", () => {
  const drafts: NormalDraft[] = [];
  for (const expected of ACTIVE_INVITE_SCENES) {
    expect(pickScene({ drafts, protectedMains: [] })).toEqual(expected);
    drafts.push({ id: `photo-${drafts.length}`, createdAt: "2026-11-06T00:00:00Z", kind: "normal", persona: "eunji",
      normalTheme: INVITE_THEME, normalStyle: INVITE_PHOTO_STYLE, main: "", reply: "", links: [], images: [], status: "draft" });
  }
  expect(pickScene({ drafts, protectedMains: [] })).toEqual(ACTIVE_INVITE_SCENES[0]);
});
