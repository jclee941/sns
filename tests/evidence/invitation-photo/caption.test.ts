import { expect, test } from "bun:test";
import { validCaption } from "../../../src/content/invitation-photo";

const EMPTY = { drafts: [], protectedMains: [] };

test("a new invitation includes the required return promise before persistence", () => {
  const written = validCaption({ main: "스하리 해주면 반하리 갈게", topicTag: "" }, EMPTY);
  expect(written.main).toBe("스하리 해주면 반하리 갈게\n늦어도 반하리는 꼭 갈게.");
});

test.each(["출근길에 치마만 찍어봤어 스하리 해주면 반하리 갈게", "오늘 사진 보고 스하리 해주면 반하리 갈게", "새로 산 옷 입고 스하리 반하리 할 사람"])(
  "a caption that talks about the attached photo or what it shows is refused: %s", main => {
  expect(() => validCaption({ main, topicTag: "" }, EMPTY)).toThrow();
});

test.each(["퇴근하고 스하리 할 사람 손", "반하리 갈 사람 손"])("a caption missing either 스하리 or 반하리 is refused: %s", main => {
  expect(() => validCaption({ main, topicTag: "" }, EMPTY)).toThrow();
});

test.each(["주말인데 스하리 해주면 반하리 갈게", "화요일 저녁 스하리 해주면 반하리 갈게", "불금이라 스하리 해주면 반하리 갈게"])(
  "a caption naming a weekday, the weekend or a holiday is refused: %s", main => {
  expect(() => validCaption({ main, topicTag: "" }, EMPTY)).toThrow();
});

test("a plain 스하리·반하리 post is accepted", () => {
  expect(validCaption({ main: "스하리 해주면 반하리 바로 갈게", topicTag: "" }, EMPTY)).toEqual({
    main: "스하리 해주면 반하리 바로 갈게\n늦어도 반하리는 꼭 갈게.", topicTag: "",
  });
});

test("the promise is present exactly once even if the generator already included it", () => {
  expect(validCaption({ main: "스하리 같이 해 반하리 갈게\n늦어도 반하리는 꼭 갈게.\n늦어도 반하리는 꼭 갈게.", topicTag: "" }, EMPTY).main)
    .toBe("스하리 같이 해 반하리 갈게\n늦어도 반하리는 꼭 갈게.");
});

test("the complete caption respects the provider character limit without truncating", () => {
  const promise = "늦어도 반하리는 꼭 갈게.";
  const base = "스하리 반하리 " + "가".repeat(500 - [...promise].length - 1 - [..."스하리 반하리 "].length);
  expect([...validCaption({ main: base, topicTag: "" }, EMPTY).main]).toHaveLength(500);
  expect(() => validCaption({ main: base + "가", topicTag: "" }, EMPTY)).toThrow();
});

test.each([{ emoji: "😀", bytes: 4 }, { emoji: "👩‍💻", bytes: 11 }])("the caption limit counts emoji UTF-8 bytes: $emoji", ({ emoji, bytes }) => {
  const prefix = "스하리 반하리 ", promise = "늦어도 반하리는 꼭 갈게.";
  const base = prefix + "가".repeat(500 - [...prefix].length - [...promise].length - 1 - bytes) + emoji;
  expect(validCaption({ main: base, topicTag: "" }, EMPTY).main).toBe(`${base}\n${promise}`);
  expect(() => validCaption({ main: `${base}가`, topicTag: "" }, EMPTY)).toThrow();
});

test("digit-grouping commas are joined cleanly instead of split with spaces", () => {
  expect(validCaption({ main: "스하리 1,000명 돌파, 반하리 갈게", topicTag: "" }, EMPTY)).toEqual({
    main: "스하리 1000명 돌파 반하리 갈게\n늦어도 반하리는 꼭 갈게.", topicTag: "",
  });
});

test.each([false, true])("protected text cannot be reused by adding the required promise: composed=%s", composedHistory => {
  const main = "스하리 같이 해 반하리 갈게";
  const composed = `${main}\n늦어도 반하리는 꼭 갈게.`;
  expect(() => validCaption({ main, topicTag: "" }, { drafts: [], protectedMains: [composedHistory ? composed : main] })).toThrow();
});
