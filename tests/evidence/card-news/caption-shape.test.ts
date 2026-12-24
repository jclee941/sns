import { expect, test } from "bun:test";
import { normalizeNewsCaption, parseNewsCardCopy } from "../../../src/content/card-news";
import { NEWS_SELECTION, TREND } from "./trends-fixture";

const FACT = "특별 상영 프로그램도 같이 공개했어.";
const HOOK = "새 상영작 소식이 나왔어.";
const QUESTION = "어떤 상영작이 궁금해?";
const parse = (text: string) =>
  parseNewsCardCopy(JSON.stringify({ ...NEWS_SELECTION, caption: { ...NEWS_SELECTION.caption, text } }), TREND).caption;
const blocks = (caption: string) => caption.split("\n\n").map(block => block.split("\n"));

test("a one-line caption body is accepted", () => {
  expect(blocks(parse([HOOK, "", QUESTION].join("\n")))).toEqual([[HOOK], [QUESTION]]);
});
test("a flat 2-3 line caption is normalized into the blank-line layout", () => {
  for (const lines of [[HOOK], [HOOK, FACT]]) {
    const caption = parse([...lines, QUESTION].join("\r\n"));
    expect(blocks(caption).map(block => block.length)).toEqual([lines.length, 1]);
  }
  expect(normalizeNewsCaption(`  ${HOOK}  \n${FACT}\n \n\n${QUESTION}\n`)).toBe(`${HOOK}\n${FACT}\n\n${QUESTION}`);
});
test.each([
  ["a caption empty after normalization", " \n\t<># "],
  ["a caption over the Threads limit", "가".repeat(501)],
])("%s is rejected", (_label, text) => {
  expect(() => parse(text)).toThrow("invalid_caption");
});
test("a three-statement caption keeps all lines and its comma", () => {
  const text = ["새 상영작이 나왔고, 특별 상영도 열려.", FACT, "관객과 대화하는 시간도 있어.", "", QUESTION].join("\n");
  expect(parse(text)).toBe(text);
});
test("a single statement at the Threads limit is preserved", () => {
  const text = "가".repeat(500);
  expect(parse(text)).toBe(text);
});
