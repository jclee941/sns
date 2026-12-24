import { expect, spyOn, test } from "bun:test";
import { NANO_BANANA_IMAGE_MODEL } from "../../../src/config/models";
import { DEFAULT_LLM_BASE_URL } from "../../../src/config/served-models";
import { CARD_TOPICS, generateCardNews, parseCardCopy } from "../../../src/content/card-news";
import { complete, DEFAULT_CARD_LLM_MODEL, modelChain } from "../../../src/content/writer";
import { chatSchema, fields, string } from "../../../src/content/chat-schema";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, COPY, FONT, cpaImageResponse, cardClock } from "./fixture";
import { expectStrictChat } from "../shared/chat-format";

const TEST_SCHEMA = chatSchema("fixture", fields({ text: { ...string, description: "시험 응답" } }));

test("valid structured copy retains exact Korean text", () => {
  expect(parseCardCopy(JSON.stringify(COPY), [])).toEqual(COPY);
});
for (const [name, value] of Object.entries({
  markdown: `\`\`\`json\n${JSON.stringify(COPY)}\n\`\`\``,
  missing: JSON.stringify({ topic: COPY.topic, caption: COPY.caption }),
  additional: JSON.stringify({ ...COPY, extra: true }),
  tooFew: JSON.stringify({ ...COPY, slides: COPY.slides.slice(1) }),
  tooMany: JSON.stringify({ ...COPY, slides: [...COPY.slides, ...COPY.slides] }),
  wrongOrder: JSON.stringify({ ...COPY, slides: [...COPY.slides].reverse() }),
  title: JSON.stringify({ ...COPY, slides: [{ ...COPY.slides[0], title: "가".repeat(29) }, ...COPY.slides.slice(1)] }),
  body: JSON.stringify({ ...COPY, slides: [{ ...COPY.slides[0], body: "가".repeat(111) }, ...COPY.slides.slice(1)] }),
  emojiCaption: JSON.stringify({ ...COPY, caption: "🙂".repeat(126) }),
  claim: JSON.stringify({ ...COPY, caption: "연구에 따르면 정리 효과가 70%예요" }),
  topic: JSON.stringify({ ...COPY, topic: "invented" }),
})) test(`rejects ${name} without fallback copy`, () => {
  expect(() => parseCardCopy(value, [])).toThrow();
});
test("history excludes an already authored topic", () => {
  expect(() => parseCardCopy(JSON.stringify(COPY), [COPY.topic])).toThrow("invalid_copy");
});
test("Carbon is independent of existing post and reply models at the writer network boundary", async () => {
  let requested: unknown;
  await complete([{ role: "user", content: "fixture" }], { purpose: "card", schema: TEST_SCHEMA,
    environment: { CLIPROXY_API_KEY: "fixture", SNS_POST_LLM_MODEL: "post-model", SNS_LLM_MODEL: "reply-model" },
    fetch: Object.assign(async (_input: unknown, init?: RequestInit) => {
      requested = JSON.parse(String(init?.body));
      return Response.json({ choices: [{ message: { content: '{"text":"fixture"}' } }] });
    }, { preconnect: () => undefined }) });
  expect(requested).toMatchObject({ model: DEFAULT_CARD_LLM_MODEL });
  expectStrictChat(requested, "fixture");
});
test("bad model JSON stops before the CPA image boundary", async () => {
  let requests = 0;
  const models: string[] = [];
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: unknown, init?: RequestInit) => {
    if (String(input).endsWith("/models")) return new Response(null, { status: 404 });
    const body = JSON.parse(String(init?.body));
    models.push(body.model);
    expectStrictChat(body, "card_tips_copy");
    return Response.json({ choices: [{ message: { content: "invalid" } }] });
  }, { preconnect: () => undefined }));
  try {
  const failed = await generateCardNews({ apiKey: "fixture", fontPath: "/unused", mode: "tips" }, [], {
    timing: cardClock(),
    photo: { apiKey: "fixture", fetch: async () => { requests++; throw new Error("unexpected"); },
      now: () => new Date("2026-11-12T08:00:00Z"), readFile: async () => BACKGROUND },
    render: renderCards,
  }).then(() => null, error => error);
  expect(failed?.reason).toBe("invalid_json");
  expect(requests).toBe(0);
  // Each model that breaks the strict schema hands the copy to the next chain model (2026-11-27), once per model.
  expect(models).toEqual([...modelChain(DEFAULT_CARD_LLM_MODEL, {})]);
  } finally { transport.mockRestore(); }
});
test.each(["card", "post", undefined] as const)("copy deadline ownership preserves other writer timeouts: %s", async purpose => {
  const signal = new AbortController().signal, timeout = spyOn(AbortSignal, "timeout");
  let observed: AbortSignal | null | undefined;
  try {
    await complete([{ role: "user", content: "fixture" }], {
      purpose, signal, schema: TEST_SCHEMA, environment: { CLIPROXY_API_KEY: "fixture" },
      fetch: Object.assign(async (_input: unknown, init?: RequestInit) => {
        observed = init?.signal;
        return Response.json({ choices: [{ message: { content: '{"text":"fixture"}' } }] });
      }, { preconnect: () => undefined }),
    });
    if (purpose === "card") {
      expect(observed).toBe(signal);
      expect(timeout).not.toHaveBeenCalled();
    } else {
      expect(observed).not.toBe(signal);
      expect(timeout).toHaveBeenCalledWith(300_000);
    }
  } finally { timeout.mockRestore(); }
});
test("finite approved topic catalog stops on exhaustion rather than repeating", async () => {
  const failed = await generateCardNews({ apiKey: "fixture", fontPath: "/unused", mode: "tips" }, Object.keys(CARD_TOPICS))
    .then(() => null, error => error);
  expect(failed?.reason).toBe("topics_exhausted");
});
test("explicit tips mode generates a separate Nano Banana photo for every narrative slide", async () => {
  const calls: string[] = [];
  const card = await generateCardNews({ apiKey: "fixture", mode: "tips",
    fontPath: FONT }, [], {
    timing: cardClock(),
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date("2026-11-12T08:00:00Z"), readFile: async () => BACKGROUND,
      fetch: async (url, init) => {
        calls.push(url);
        expect(init.body).toContain("No text");
        return cpaImageResponse(calls.length - 1);
      } },
  });
  expect(calls).toHaveLength(5);
  expect(calls.every(url => url === `${new URL(DEFAULT_LLM_BASE_URL).origin}/v1beta/models/${NANO_BANANA_IMAGE_MODEL}:generateContent`)).toBe(true);
  expect(card.images).toHaveLength(5);
  expect(new Set(card.images.map(image => image.backgroundSha256)).size).toBe(5);
  expect(card.provenance).toMatchObject({ provider: "cpa", model: NANO_BANANA_IMAGE_MODEL, mode: "text", aspectRatio: "3:4", imageSize: "2K" });
}, 120_000);
