import { expect, test } from "bun:test";
import { parseCardCopy, parseNewsCardCopy } from "../../../src/content/card-news";
import { cardAccent, cardContrast, cardHtml, cardPalette, CARD_PALETTES } from "../../../src/content/card-news-render";
import { EMOJI } from "../../../src/content/emoji";
import { COPY } from "./fixture";
import { NEWS_COPY, NEWS_SELECTION, TREND } from "./trends-fixture";

test("every model highlight is an exact phrase in the text actually rendered", () => {
  for (const copy of [parseCardCopy(JSON.stringify(COPY), []), parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND)]) {
    for (const [index, slide] of copy.slides.entries()) {
      expect((slide.role === "tip" ? slide.body : slide.title).includes(slide.highlight)).toBe(true);
      expect(cardHtml(copy, index, "/image.png", "/font.ttf")).toContain(`<mark>${slide.highlight}</mark>`);
    }
  }
});
test("a highlight outside its text is replaced by a word the slide actually renders", () => {
  const copy = parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION,
    slides: [{ ...NEWS_SELECTION.slides[0], highlight: "없는 핵심" }, ...NEWS_SELECTION.slides.slice(1)],
    hook: { ...NEWS_SELECTION.hook, highlight: "없는 말" }, takeaway: { ...NEWS_SELECTION.takeaway, highlight: "없는 요약" } }), TREND);
  for (const [index, slide] of copy.slides.entries()) {
    expect((slide.role === "tip" ? slide.body : slide.title).includes(slide.highlight)).toBe(true);
    expect(cardHtml(copy, index, "/image.png", "/font.ttf")).toContain(`<mark>${slide.highlight}</mark>`);
  }
});
test.each([
  { ...COPY, caption: "질문이 없는 한 줄" },
  { ...COPY, caption: "짧은 소개야.\n끝은 질문이 아니야." },
  { ...COPY, caption: "한 줄\n두 줄\n세 줄\n네 줄\n다섯 줄?" },
  { ...COPY, caption: "가".repeat(61) + "\n어떻게 생각해?" },
  { ...COPY, slides: [{ ...COPY.slides[0], title: "평범한 제목" }, ...COPY.slides.slice(1)] },
  { ...COPY, slides: [COPY.slides[0], { ...COPY.slides[1], body: "가".repeat(61) }, ...COPY.slides.slice(2)] },
  { ...COPY, slides: [COPY.slides[0], { ...COPY.slides[1], highlight: "없는 구절" }, ...COPY.slides.slice(2)] },
  { ...COPY, slides: [COPY.slides[0], { ...COPY.slides[1], body: "#정리 팁을 봐요" }, ...COPY.slides.slice(2)] },
])("tips copy enforces compact lines, exact emphasis and question captions", value => {
  expect(() => parseCardCopy(JSON.stringify(value), [])).toThrow();
});
test("tips captions are 2-4 short lines and end with an invitation to comment", () => {
  for (const copy of [parseCardCopy(JSON.stringify(COPY), [])]) {
    expect(copy.caption.split("\n").length).toBeGreaterThanOrEqual(2);
    expect(copy.caption.split("\n").length).toBeLessThanOrEqual(4);
    expect(copy.caption.split("\n").every(line => [...line].length <= 60)).toBe(true);
    expect(copy.caption.endsWith("?")).toBe(true);
  }
});
test("one calm palette is shared by every news card with computed AA text contrast", () => {
  const accent = cardAccent(NEWS_COPY.topic);
  for (let index = 0; index < NEWS_COPY.slides.length; index++) {
    expect(cardHtml(NEWS_COPY, index, "/image.png", "/font.ttf")).toContain(`--accent:${accent}`);
  }
  expect(cardAccent(NEWS_COPY.topic)).toBe(accent);
  const colors = new Set(Array.from({ length: 32 }, (_, index) => cardAccent(`topic-${index}`)));
  expect(colors.size).toBe(1);
  expect(cardPalette(NEWS_COPY.topic)).toEqual(cardPalette(NEWS_COPY.topic));
  for (const palette of CARD_PALETTES) {
    for (const text of [palette.ink, palette.muted, palette.accentInk])
      expect(cardContrast(text, palette.paper)).toBeGreaterThanOrEqual(4.5);
  }
});
test("WCAG contrast computation matches known sRGB reference ratios", () => {
  expect(cardContrast("#000000", "#ffffff")).toBe(21);
  expect(cardContrast("#777777", "#ffffff")).toBeCloseTo(4.478089, 5);
  expect(cardContrast("#ffffff", "#777777")).toBe(cardContrast("#777777", "#ffffff"));
  expect(cardContrast("#ffffff", "#ffffff")).toBe(1);
});
test("the tips parser and direct renderer reject slide emoji", () => {
  const tips = { ...COPY, slides: [COPY.slides[0], { ...COPY.slides[1]!, body: "🙂 " + COPY.slides[1]!.body }, ...COPY.slides.slice(2)] };
  expect(() => parseCardCopy(JSON.stringify(tips), [])).toThrow("slide_emoji");
  const direct = { ...NEWS_COPY, slides: [{ ...NEWS_COPY.slides[0]!, subtitle: "새 소식 🙂" }, ...NEWS_COPY.slides.slice(1)] };
  expect(() => cardHtml(direct, 0, "/image.png", "/sans.ttf")).toThrow("card_slide_emoji");
});
test("renderer rejects invented emphasis even when called outside the generation parser", () => {
  const copy = { ...NEWS_COPY, slides: [{ ...NEWS_COPY.slides[0]!, highlight: "invented" }, ...NEWS_COPY.slides.slice(1)] };
  expect(() => cardHtml(copy, 0, "/image.png", "/font.ttf")).toThrow("card_highlight_invalid");
});
test("news copy drops slide emoji the card cannot render and keeps the caption's", () => {
  const withEmoji = {
    ...NEWS_SELECTION,
    hook: { ...NEWS_SELECTION.hook, subtitle: `🎬 ${NEWS_SELECTION.hook.subtitle}` },
    slides: [
      { ...NEWS_SELECTION.slides[0]!, title: `${NEWS_SELECTION.slides[0]!.title} 🔥` },
      ...NEWS_SELECTION.slides.slice(1),
    ],
    takeaway: { ...NEWS_SELECTION.takeaway, cta: `${NEWS_SELECTION.takeaway.cta} 👀` },
    caption: { ...NEWS_SELECTION.caption, text: `🎬 ${NEWS_SELECTION.caption.text}` },
  };
  const copy = parseNewsCardCopy(JSON.stringify(withEmoji), TREND);
  for (const [index, slide] of copy.slides.entries()) {
    for (const field of [slide.title, slide.body, slide.subtitle ?? "", slide.cta ?? ""]) {
      expect(EMOJI.test(field)).toBe(false);
    }
    expect(() => cardHtml(copy, index, "/image.png", "/font.ttf")).not.toThrow();
  }
  expect(copy.caption).toContain("🎬");
});
