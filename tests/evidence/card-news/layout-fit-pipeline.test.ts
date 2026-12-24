import { expect, test } from "bun:test";
import { CARD_SHORTEN_ROUNDS, generateCardNews } from "../../../src/content/card-news";
import type { CardCopy, CardGenerationPorts } from "../../../src/content/card-news";
import type { CardLayoutOverflow } from "../../../src/content/card-news-render";
import type { Message } from "../../../src/content/writer";
import { BACKGROUND, COPY, FONT, cardClock, cpaImageResponse, syntheticBackground } from "./fixture";

const SANS = FONT;
const SHORT_BODY = "충전선 끝은 손이 닿기 쉬운 자리에 둬요.";
const SHORTENED: CardCopy = { ...COPY, slides: COPY.slides.map((slide, index) => index === 2 ? { ...slide, body: SHORT_BODY } : slide) };
const OVERFLOW: readonly CardLayoutOverflow[] = [{ index: 2, field: "body", measures: "[]" }];

function pipeline(replies: readonly CardCopy[], layoutResults: readonly (readonly CardLayoutOverflow[])[]) {
  const events: string[] = [], prompts: Message[][] = [];
  const ports: CardGenerationPorts = {
    timing: cardClock(), backgroundProgress() {}, judgeBackground: async () => ({ relevant: true }),
    complete: async messages => { prompts.push(messages); events.push("complete"); return replies[prompts.length - 1]; },
    layout: async copy => { events.push(`layout:${copy.slides[2]!.body}`); return layoutResults[events.filter(e => e.startsWith("layout")).length - 1]!; },
    render: async copy => { events.push("render"); return copy.slides.map((_, index) => syntheticBackground(index + 60)); },
    photo: { apiKey: "fixture", now: () => new Date("2026-11-14T08:00:00Z"), readFile: async () => BACKGROUND,
      fetch: async () => { events.push("photo"); return cpaImageResponse(events.filter(e => e === "photo").length - 1); } },
  };
  return { ports, events, prompts };
}

test("persistent measurement overflow stops after 200 cuts without spending photos", async () => {
  const still = { ...COPY, slides: COPY.slides.map((slide, index) => index === 2 ? { ...slide, body: "충전선 끝은 손이 닿기 쉬운 자리에 둬요. 바닥에서 찾지 않게요." } : slide) };
  const { ports, events, prompts } = pipeline([COPY, ...Array.from({ length: CARD_SHORTEN_ROUNDS }, () => still)],
    Array.from({ length: 1 + CARD_SHORTEN_ROUNDS + 200 }, () => OVERFLOW));
  const failed = await generateCardNews({ apiKey: "fixture", fontPath: SANS, mode: "tips" }, [], ports).then(() => null, error => error);
  expect(failed?.reason).toBe("card_layout_overflow");
  expect(events.filter(event => event === "photo" || event === "render")).toEqual([]);
  expect(events.slice(0, 4)).toEqual(["complete", `layout:${COPY.slides[2]!.body}`, "complete", `layout:${still.slides[2]!.body}`]);
  expect(prompts).toHaveLength(1 + CARD_SHORTEN_ROUNDS);
  expect(events.filter(event => event.startsWith("layout:"))).toHaveLength(1 + CARD_SHORTEN_ROUNDS + 200);
  const retry = prompts[1]!;
  expect(retry.at(-2)).toEqual({ role: "assistant", content: JSON.stringify({ result: COPY }) });
  expect(String(retry.at(-1)!.content)).toContain('["slides[2].body"]');
});

test("one grounded shortening of the overflowing field is re-validated and measured before photos are generated", async () => {
  const { ports, events } = pipeline([COPY, SHORTENED], [OVERFLOW, []]);
  const card = await generateCardNews({ apiKey: "fixture", fontPath: SANS, mode: "tips" }, [], ports);
  expect(card.copy.slides[2]!.body).toBe(SHORT_BODY);
  expect(card.copy.slides.filter((_, index) => index !== 2)).toEqual(COPY.slides.filter((_, index) => index !== 2));
  expect(events.slice(0, 4)).toEqual(["complete", `layout:${COPY.slides[2]!.body}`, "complete", `layout:${SHORT_BODY}`]);
  expect(events.filter(event => event === "photo")).toHaveLength(COPY.slides.length);
  expect(events.at(-1)).toBe("render");
});

test("a valid shortening reply can also change a field that already fit", async () => {
  const title = "다른 제목으로 바꿔요";
  const rewritten = { ...SHORTENED, slides: SHORTENED.slides.map((slide, index) => index === 1 ? { ...slide, title } : slide) };
  const { ports, events } = pipeline([COPY, rewritten], [OVERFLOW, []]);
  const card = await generateCardNews({ apiKey: "fixture", fontPath: SANS, mode: "tips" }, [], ports);
  expect(card.copy.slides[1]?.title).toBe(title);
  expect(card.copy.slides[2]?.body).toBe(SHORT_BODY);
  expect(events.at(-1)).toBe("render");
});

test("an invalid shortening reply is discarded before trimming the last valid copy", async () => {
  const invalid = { ...SHORTENED, slides: SHORTENED.slides.map((slide, index) => index === 2 ? { ...slide, highlight: "없는 구절" } : slide) };
  const { ports, events, prompts } = pipeline([COPY, invalid], [OVERFLOW, []]);
  const card = await generateCardNews({ apiKey: "fixture", fontPath: SANS, mode: "tips" }, [], ports);
  const trimmed = COPY.slides[2]?.body.split(" ").slice(0, -1).join(" ");
  expect(card.copy.slides[2]?.body).toBe(trimmed);
  expect(prompts).toHaveLength(2);
  expect(events.slice(0, 4)).toEqual(["complete", `layout:${COPY.slides[2]?.body}`, "complete", `layout:${trimmed}`]);
  expect(events.at(-1)).toBe("render");
});

test("an overflowing cover question line is the line that loses words, keeps its question mark and leaves the phrase line alone", async () => {
  const phrase = COPY.slides[0]!.title.split("\n")[0]!;
  const cover = (question: string) => `${phrase}\n${question}`;
  const long = { ...COPY, slides: COPY.slides.map((slide, index) => index === 0 ? { ...slide, title: cover("뭐 먼저 바꿀까?") } : slide) };
  const fitted = cover("뭐 먼저?");
  const { ports, events } = pipeline([long, ...Array.from({ length: CARD_SHORTEN_ROUNDS }, () => long)], []);
  const measured: (string | undefined)[] = [];
  const card = await generateCardNews({ apiKey: "fixture", fontPath: SANS, mode: "tips" }, [], {
    ...ports,
    layout: async copy => {
      const title = copy.slides[0]?.title;
      measured.push(title);
      return title === fitted ? [] : [{ index: 0, field: "title", measures: "fixture" }];
    },
  });
  // Before 2026-11-30 only the phrase line was trimmed, so this never fitted and ended at the 200-cut limit.
  expect(measured.slice(1 + CARD_SHORTEN_ROUNDS)).toEqual([fitted]);
  expect(card.copy.slides[0]?.title).toBe(fitted);
  expect(events.at(-1)).toBe("render");
});

test("after all shorten rounds, overflowing copy loses one trailing word per measurement without ellipsis", async () => {
  const fitted = "충전선 끝은 손이 닿기 쉬운 자리에";
  const oneWordOver = `${fitted} 가깝게`;
  const body = `${oneWordOver} 둬요.`;
  const still = { ...SHORTENED, slides: SHORTENED.slides.map((slide, index) => index === 2 ? { ...slide, body } : slide) };
  const { ports, events, prompts } = pipeline([COPY, ...Array.from({ length: CARD_SHORTEN_ROUNDS }, () => still)], []);
  const measured: (string | undefined)[] = [];
  const card = await generateCardNews({ apiKey: "fixture", fontPath: SANS, mode: "tips" }, [], {
    ...ports,
    layout: async copy => {
      const text = copy.slides[2]?.body;
      measured.push(text);
      return text === fitted ? [] : OVERFLOW;
    },
  });
  expect(prompts).toHaveLength(1 + CARD_SHORTEN_ROUNDS);
  expect(measured).toEqual([COPY.slides[2]?.body, ...Array.from({ length: CARD_SHORTEN_ROUNDS }, () => body), oneWordOver, fitted]);
  expect(card.copy.slides[2]?.body).toBe(fitted);
  expect(events.at(-1)).toBe("render");
});
