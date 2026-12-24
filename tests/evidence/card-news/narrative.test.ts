import { expect, test } from "bun:test";
import { parseCardCopy, parseNewsCardCopy } from "../../../src/content/card-news";
import { COPY } from "./fixture";
import { NEWS_SELECTION, SIX_COPY, SIX_SELECTION, TREND } from "./trends-fixture";

test("five and six slides follow 기, background, turning point and conclusion", () => {
  const five = parseNewsCardCopy(JSON.stringify(NEWS_SELECTION), TREND);
  expect(five.slides.map(slide => slide.act)).toEqual(["기", "승", "승", "전", "결"]);
  expect(SIX_COPY.slides.map(slide => slide.act)).toEqual(["기", "승", "승", "전", "전", "결"]);
  const alternate = { ...NEWS_SELECTION, slides: NEWS_SELECTION.slides.map((slide, index) => ({ ...slide, act: index === 0 ? "승" : "전" })) };
  expect(parseNewsCardCopy(JSON.stringify(alternate), TREND).slides.map(slide => slide.act)).toEqual(["기", "승", "전", "전", "결"]);
  expect(five.slides.at(-1)!.cta!.endsWith("?")).toBe(true);
});
test.each([
  ["승", "승", "승", "전", "결"],
  ["기", "전", "승", "전", "결"],
  ["기", "승", "승", "승", "결"],
  ["기", "전", "전", "전", "결"],
  ["기", "승", "승", "전", "전"],
  ["기", "승", "", "전", "결"],
  ["기", "승승", "전", "", "결"],
  ["기승", "", "승", "전", "결"],
])("missing acts or another narrative order still yield a 기-승/전-결 carousel", (...acts) => {
  const value = { ...NEWS_SELECTION, hook: { ...NEWS_SELECTION.hook, act: acts[0] },
    slides: NEWS_SELECTION.slides.map((slide, index) => ({ ...slide, act: acts[index + 1] })),
    takeaway: { ...NEWS_SELECTION.takeaway, act: acts[4] } };
  const slides = parseNewsCardCopy(JSON.stringify(value), TREND).slides;
  expect([slides[0]!.act, slides.at(-1)!.act]).toEqual(["기", "결"]);
  expect(slides.slice(1, -1).every(slide => slide.act === "승" || slide.act === "전")).toBe(true);
});
test("an undeclared slide act follows the slide's position", () => {
  const value = { ...NEWS_SELECTION, slides: NEWS_SELECTION.slides.map(slide => ({ ...slide, act: "" })) };
  expect(parseNewsCardCopy(JSON.stringify(value), TREND).slides.map(slide => slide.act)).toEqual(["기", "승", "승", "전", "결"]);
});
test("too few body slides are rejected, extra ones are trimmed and a repeated closing slide is dropped", () => {
  expect(() => parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, slides: NEWS_SELECTION.slides.slice(0, 2) }), TREND))
    .toThrow("invalid_news_copy");
  const extra = parseNewsCardCopy(JSON.stringify({ ...SIX_SELECTION, slides: [...SIX_SELECTION.slides, SIX_SELECTION.slides[3]] }), TREND);
  expect(extra.slides.map(slide => slide.title)).toEqual(SIX_COPY.slides.map(slide => slide.title));
  const closing = { ...NEWS_SELECTION.slides[2]!, act: "결", title: "다시 마무리" };
  const repeated = parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, slides: [...NEWS_SELECTION.slides, closing] }), TREND);
  expect(repeated.slides.some(slide => slide.title === "다시 마무리")).toBe(false);
});
test("a turning point keeps its declared act when it mixes new and earlier evidence", () => {
  const mixed = { ...NEWS_SELECTION, slides: [...NEWS_SELECTION.slides.slice(0, 2),
    { ...NEWS_SELECTION.slides[2], factIds: ["f1", "f2"] }] };
  expect(parseNewsCardCopy(JSON.stringify(mixed), TREND).slides[3]!.act).toBe("전");
});
test("model-authored topic-specific closing questions remain polite questions", () => {
  for (const cta of ["어떤 상영작이 궁금하세요?", "특별 상영은 어떻게 보세요?", "새 상영작을 보고 싶으세요?"]) {
    const copy = parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, takeaway: { ...NEWS_SELECTION.takeaway, cta } }), TREND);
    expect(copy.slides.at(-1)!.cta!.endsWith("?")).toBe(true);
  }
});
test("explicit tips also declare acts and close with a question", () => {
  expect(parseCardCopy(JSON.stringify(COPY), []).slides.map(slide => slide.act)).toEqual(["기", "승", "승", "전", "결"]);
  expect(() => parseCardCopy(JSON.stringify({ ...COPY, slides: COPY.slides.map(slide => ({ ...slide, act: "승" })) }), []))
    .toThrow("invalid_narrative");
  expect(() => parseCardCopy(JSON.stringify({ ...COPY, slides: [...COPY.slides.slice(0, -1),
    { ...COPY.slides.at(-1), cta: "나중에 다시 봐" }] }), [])).toThrow("invalid_takeaway");
});
