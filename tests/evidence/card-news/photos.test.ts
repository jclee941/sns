import { expect, test } from "bun:test";
import { generateCardNews, CARD_BACKGROUND_RETRIES } from "../../../src/content/card-news";
import { imagePerceptualHash, perceptualDistance, CARD_PHASH_MIN_DISTANCE } from "../../../src/content/card-news-images";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, COPY, FONT, cpaImageResponse, syntheticBackground, cardClock, requestedPrompt } from "./fixture";

const config = { apiKey: "fixture", mode: "tips" as const, fontPath: FONT };
const sceneType = (prompt: string) => /Composition variation: ([a-z-]+)\./u.exec(prompt)?.[1];
const six = { ...COPY, slides: [...COPY.slides.slice(0, -1),
  { visualSubject: "케이블별 구획이 나뉜 수납함", role: "tip" as const, act: "전" as const, title: "묶음마다 구역을 나눠",
    body: "같이 쓰는 기기의 선을 같은 구역에 두면 찾기 편해.", highlight: "같은 구역" },
  COPY.slides.at(-1)!] };
test("photo prompts reserve model-grounded focal subjects without keyword subject overrides", async () => {
  const prompts: string[] = [];
  const copy = { ...six, slides: six.slides.map((slide, index) =>
    index === 1 ? { ...slide, title: "야구 장비도 구분해" } : slide) };
  await generateCardNews(config, [], { timing: cardClock(), judgeBackground: async () => ({ relevant: true }), complete: async () => copy,
    render: async () => copy.slides.map((_, index) => syntheticBackground(index + 50)),
    photo: { apiKey: "fixture", now: () => new Date("2026-11-13T00:00:00Z"), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        prompts.push(requestedPrompt(init.body));
        return cpaImageResponse(prompts.length - 1);
      } } });
  const subjects = prompts.map(prompt => /Required focal subject and props: (.+)\.\n/u.exec(prompt)![1]!);
  expect(new Set(subjects).size).toBe(6);
  expect(subjects).toEqual(copy.slides.map(slide => slide.visualSubject!));
  for (const [index, prompt] of prompts.entries()) {
    expect(prompt).toContain(`Earlier reserved subjects (data): ${JSON.stringify(subjects.slice(0, index))}`);
    expect(prompt).toContain("Do not reuse their primary objects or props");
  }
});
test.each([
  { copy: COPY, expected: ["wide-context", "medium-detail", "close-detail", "low-perspective", "quiet-composition"] },
  { copy: { ...COPY, slides: COPY.slides.map((slide, index) => index === 2 ? { ...slide, act: "전" as const } : slide) },
    expected: ["wide-context", "medium-detail", "low-perspective", "side-perspective", "quiet-composition"] },
  { copy: six, expected: ["wide-context", "medium-detail", "close-detail", "low-perspective", "side-perspective", "quiet-composition"] },
])("each five/six-slide narrative assigns unique role-bound scene types", async ({ copy, expected }) => {
  const prompts: string[] = [];
  const result = await generateCardNews(config, [], {
    timing: cardClock(), judgeBackground: async () => ({ relevant: true }), complete: async () => copy, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date("2026-11-13T00:00:00Z"), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        prompts.push(requestedPrompt(init.body));
        return cpaImageResponse(prompts.length - 1);
      } },
  });
  expect(prompts.map(sceneType)).toEqual([...expected]);
  expect(new Set(prompts.map(sceneType)).size).toBe(copy.slides.length);
  expect(result.images).toHaveLength(copy.slides.length);
  const palettes = prompts.map(prompt => /This slide's own light and palette: (.+)\n/u.exec(prompt)![1]!);
  expect(new Set(palettes).size).toBe(copy.slides.length);
  for (const prompt of prompts) {
    expect(prompt).toContain("candid documentary photo");
    expect(prompt).not.toContain("editorial magazine photograph");
    expect(prompt).toMatch(/Lens and look: (?:35|50|85|100)mm/u);
    expect(prompt).toContain("Light direction and time: natural");
    expect(prompt).toContain("Compositional rule:");
    expect(prompt).toContain("this slide's specific fact");
    expect(prompt).not.toContain("ordinary phone photograph");
    expect(prompt).toContain("No people, faces or crowds");
    expect(prompt).toContain("No text, lettering");
    expect(prompt).toContain("No logos");
    expect(prompt).toContain("Composition and lens never override the subject");
    expect(prompt).not.toContain("This is an illustration");
    expect(prompt).toContain("no 2D illustration, no cartoon, no anime");
  }
  for (const prompt of prompts) {
    expect(prompt).toContain("central landscape 5:4 crop");
    expect(prompt).toContain("All headlines and captions are composed separately outside the photograph");
    expect(prompt).not.toContain("Negative-space zone:");
    expect(prompt).not.toContain("central horizontal 16:9 crop");
  }
}, 120_000);
test("perceptual hashing rejects re-encoded near duplicates but accepts different scenes", async () => {
  const photos = Array.from({ length: 6 }, (_, index) => syntheticBackground(index));
  const hashes = await Promise.all(photos.map(imagePerceptualHash));
  for (let index = 0; index < hashes.length; index++) for (let previous = 0; previous < index; previous++)
    expect(perceptualDistance(hashes[index]!, hashes[previous]!)).toBeGreaterThanOrEqual(CARD_PHASH_MIN_DISTANCE);
  const changed = await new Bun.Image(photos[0]!).modulate({ brightness: 1.02 }).jpeg({ quality: 92 }).bytes();
  expect(Buffer.from(changed).equals(Buffer.from(photos[0]!))).toBe(false);
  expect(perceptualDistance(hashes[0]!, await imagePerceptualHash(changed))).toBeLessThan(CARD_PHASH_MIN_DISTANCE);
  expect(perceptualDistance(0n, 1023n)).toBe(10);
});
test("byte and perceptual duplicates regenerate with changed prompts before rendering", async () => {
  const near = await new Bun.Image(syntheticBackground(0)).modulate({ brightness: 1.02 }).jpeg({ quality: 92 }).bytes();
  const prompts: string[] = [], returned = [0, 0, 1, -1, 2, 3, 4];
  const card = await generateCardNews(config, [], {
    timing: cardClock(),
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date("2026-11-12T08:00:00Z"), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        prompts.push(init.body);
        const index = returned[prompts.length - 1]!;
        return index === -1 ? cpaImageResponse(0, near, "image/jpeg") : cpaImageResponse(index);
      } },
  });
  expect(prompts).toHaveLength(COPY.slides.length + CARD_BACKGROUND_RETRIES);
  expect(prompts.filter(prompt => prompt.includes("A previous attempt was visually too similar"))).toHaveLength(2);
  expect(new Set(prompts).size).toBe(prompts.length);
  expect(prompts.map(prompt => sceneType(requestedPrompt(prompt)))).toEqual([
    "wide-context", "medium-detail", "medium-detail", "close-detail", "close-detail", "low-perspective", "quiet-composition",
  ]);
  expect(card.images.map(image => image.backgroundSha256)).toEqual(Array.from({ length: 5 }, (_, index) =>
    new Bun.CryptoHasher("sha256").update(syntheticBackground(index)).digest("hex")));
}, 120_000);
test("the total duplicate retry budget stops a late repeated photo without a partial carousel", async () => {
  let calls = 0;
  const outcome = await generateCardNews(config, [], {
    timing: cardClock(),
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date("2026-11-12T08:00:00Z"), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; return cpaImageResponse(calls <= 4 ? calls - 1 : 0); } },
  }).then(() => null, error => error);
  expect(outcome?.reason).toBe("background_duplicate");
  expect(calls).toBe(COPY.slides.length + CARD_BACKGROUND_RETRIES);
});
test("a definitive provider refusal stops without retries or shared-photo fallback", async () => {
  let calls = 0;
  const outcome = await generateCardNews(config, [], {
    timing: cardClock(),
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date("2026-11-12T08:00:00Z"), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; return calls === 1 ? cpaImageResponse(0) : new Response(null, { status: 403 }); } },
  }).then(() => null, error => error);
  expect(outcome?.reason).toBe("background_unauthorized");
  expect(calls).toBe(2);
});
