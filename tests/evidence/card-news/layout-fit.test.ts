import { expect, test } from "bun:test";
import type { CardCopy } from "../../../src/content/card-news";
import { MIN_CARD_FONT, cardContrast, cardHtml, cardPalette, measureCardLayout, renderCards, selectSlideVariant } from "../../../src/content/card-news-render";
import { FONT, syntheticBackground } from "./fixture";
import { NEWS_COPY } from "./trends-fixture";

const SANS = FONT;
const OPTIONS = {
  category: "entertainment" as const, editionDate: "2026.11.14", accountHandle: "demo_acct" };

// Shape of the failed 2026-11-14 hot sample: a figure-led slide (numeral hero) with a two-line H1 and a three-line body.
// At design size the copy section measured 535.7px and pushed the photo 7.6px into the footer clearance.
const FIGURE_COPY: CardCopy = { ...NEWS_COPY, slides: [NEWS_COPY.slides[0]!,
  { role: "tip", act: "승", title: "한국 배우 최초 아카데미 여우조연상 수상",
    body: "윤여정은 2021년 영화 미나리로 아카데미 여우조연상을 받으며 한국 배우 최초 수상 기록을 세웠어요.", highlight: "여우조연상" },
  ...NEWS_COPY.slides.slice(2)] };

test("a figure-led two-line headline that overflowed at design size now fits through the bounded type step", async () => {
  expect(selectSlideVariant(FIGURE_COPY, 1)).toBe("figure-led");
  expect(await measureCardLayout(FIGURE_COPY, SANS, OPTIONS)).toEqual([]);
  const images = await renderCards(FIGURE_COPY, FIGURE_COPY.slides.map((_, index) => syntheticBackground(index)), SANS, OPTIONS);
  expect(images).toHaveLength(FIGURE_COPY.slides.length);
  for (const bytes of images) {
    const metadata = await new Bun.Image(bytes).metadata();
    expect([metadata.width, metadata.height]).toEqual([1080, 1350]);
  }
}, 120_000);

test("every font size in the card stylesheet stays readable at Threads phone width and muted text has 7:1 contrast", () => {
  const palette = cardPalette("topic");
  expect(cardContrast(palette.muted, palette.paper)).toBeGreaterThanOrEqual(7);
  for (const scale of [1, 0.95, 0.9, 0.85]) for (const deal of [false, true]) {
    const html = cardHtml(deal ? { ...FIGURE_COPY, deal: true } as CardCopy : FIGURE_COPY, 1, null, "/sans.ttf", OPTIONS, scale as 1);
    const sizes = [...html.matchAll(/(?:font-size|--font-[a-z0-9-]+):\s*([\d.]+)px/gu)].map(match => Number(match[1]));
    expect(sizes.length).toBeGreaterThan(0);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(MIN_CARD_FONT);
  }
});

test("copy that overflows even at the smallest readable step is reported by field and still refused by the renderer", async () => {
  const copy: CardCopy = { ...NEWS_COPY, slides: [NEWS_COPY.slides[0]!,
    { ...NEWS_COPY.slides[1]!, body: "반복 ".repeat(80).trim(), highlight: "반복" }, ...NEWS_COPY.slides.slice(2)] };
  const overflow = await measureCardLayout(copy, SANS, OPTIONS);
  expect(overflow.map(({ index, field }) => ({ index, field }))).toEqual([{ index: 1, field: "body" }]);
  await expect(renderCards(copy, copy.slides.map((_, index) => syntheticBackground(index)), SANS, OPTIONS))
    .rejects.toThrow("card_layout_overflow");
}, 120_000);
