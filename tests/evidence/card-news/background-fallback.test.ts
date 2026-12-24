import { expect, test } from "bun:test";
import { CARD_PHOTOLESS_LIMIT, generateCardNews, literalSubjectNoun } from "../../../src/content/card-news";
import type { CardGenerationPorts } from "../../../src/content/card-news";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, COPY, FONT, cardClock, cpaImageResponse, syntheticBackground, requestedPrompt } from "./fixture";

const config = { apiKey: "fixture", mode: "tips" as const, fontPath: FONT };
/** Slides whose judgments stay "no" (their titles are listed); every other photo is related. */
function run(unrelated: readonly number[], relevantAfter = Infinity) {
  const titles = new Set(unrelated.map(index => COPY.slides[index]!.title)), counts = new Map<string, number>();
  const prompts: string[] = [], rendered: (Uint8Array | null)[][] = [];
  const ports: CardGenerationPorts = {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {},
    complete: async () => COPY,
    judgeBackground: async messages => {
      const title = JSON.parse((messages[1]!.content as readonly { type: string; text: string }[])[0]!.text).slide.title as string;
      const seen = (counts.get(title) ?? 0) + 1;
      counts.set(title, seen);
      return { relevant: !titles.has(title) || seen > relevantAfter };
    },
    render: async (copy, backgrounds, fontPath, options) => {
      rendered.push([...backgrounds]);
      return renderCards(copy, backgrounds, fontPath, options);
    },
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => { prompts.push(requestedPrompt(init.body)); return cpaImageResponse(prompts.length - 1); } },
  };
  return { ports, prompts, rendered };
}
test("one unrelated slide gets a literal attempt, then the designed photo-less slide with recorded provenance", async () => {
  const { ports, prompts, rendered } = run([3]);
  const card = await generateCardNews(config, [], ports);
  expect(card.images).toHaveLength(5);
  expect(card.provenance.photolessSlides).toEqual([4]);
  const literal = prompts.filter(prompt => prompt.startsWith("Create a plain, literal photograph"));
  expect(literal).toHaveLength(1);
  expect(literal[0]).toContain(literalSubjectNoun(COPY.slides[3]!.visualSubject!));
  const backgrounds = rendered[0]!;
  expect(backgrounds[3]).toBeNull();
  const photos = backgrounds.filter((photo): photo is Uint8Array => photo !== null);
  expect(photos).toHaveLength(4);
  expect(new Set(photos.map(photo => Bun.hash(photo))).size).toBe(4);
  expect(new Set(card.images.map(image => image.backgroundSha256)).size).toBe(5);
  expect(card.images.every(image => image.bytes.length > 0)).toBe(true);
}, 120_000);
test("a related literal attempt keeps its photo and records no fallback", async () => {
  const { ports, rendered } = run([3], 3);
  const card = await generateCardNews(config, [], ports);
  expect(card.provenance.photolessSlides).toBeUndefined();
  expect(rendered[0]!.every(photo => photo !== null)).toBe(true);
}, 120_000);
test("two fallback slides are allowed, a third fails with unrelated_background", async () => {
  expect(CARD_PHOTOLESS_LIMIT).toBe(2);
  const two = await generateCardNews(config, [], run([1, 3]).ports);
  expect(two.provenance.photolessSlides).toEqual([2, 4]);
  const error = await generateCardNews(config, [], run([1, 2, 3]).ports).then(() => null, reason => reason);
  expect(error?.reason).toBe("unrelated_background");
}, 120_000);
test("an unrelated cover never takes the photo-less panel", async () => {
  const error = await generateCardNews(config, [], run([0]).ports).then(() => null, reason => reason);
  expect(error?.reason).toBe("unrelated_background");
}, 120_000);
test("the main noun is the head phrase of the first clause", () => {
  expect(literalSubjectNoun("비어 있는 병원 복도의 조명")).toBe("복도 조명");
  expect(literalSubjectNoun("시장 골목, 노점 진열대")).toBe("시장 골목");
});
