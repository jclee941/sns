import { expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import { generateCardNews } from "../../../src/content/card-news";
import { CARD_IMAGE_SIZE, CARD_IMAGE_SIZES, renderCardImage } from "../../../src/content/card-news-image";
import { inspectCardImage, hasVisibleCardText } from "../../../src/content/card-news-images";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, COPY, FONT, cardClock, cpaImageResponse, syntheticBackground } from "./fixture";

const config = { apiKey: "fixture", mode: "tips" as const, imageModel: "gpt-image-2.5", fontPath: FONT };
function flatImage(gradient = false): Uint8Array {
  const width = 480, height = 640, stride = width * 3 + 1, raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
    for (let channel = 0; channel < 3; channel++) raw[y * stride + x * 3 + 1 + channel] = gradient ? 30 + Math.floor(x / 3) : 90;
  const chunk = (type: string, data: Uint8Array) => {
    const bytes = Buffer.concat([Buffer.from(type), data]), length = Buffer.alloc(4), crc = Buffer.alloc(4);
    length.writeUInt32BE(data.length); crc.writeUInt32BE(Bun.hash.crc32(bytes));
    return Buffer.concat([length, bytes, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())]);
}
test("the pixel gate rejects flat and low-detail gradients but retains detailed scenes", async () => {
  expect((await inspectCardImage(flatImage())).lowDetail).toBe(true);
  expect((await inspectCardImage(flatImage(true))).lowDetail).toBe(true);
  for (let index = 0; index < 6; index++) expect((await inspectCardImage(syntheticBackground(index))).lowDetail).toBe(false);
});
test.each([
  { text: "ACME", confidence: 95, expected: true },
  { text: "DOCUMENT", confidence: 82, expected: true },
  { text: "12345", confidence: 90, expected: true },
  { text: "paper", confidence: 30, expected: false },
  { text: "|", confidence: 99, expected: false },
  { text: "", confidence: -1, expected: false },
])("OCR rejects confident visible words/text logos without treating texture guesses as text", ({ text, confidence, expected }) => {
  expect(hasVisibleCardText(`level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n` +
    `5\t1\t1\t1\t1\t1\t10\t10\t100\t20\t${confidence}\t${text}\n`)).toBe(expected);
});
test.each(["flat", "text"] as const)("a %s quality rejection regenerates the same assigned scene within budget", async rejected => {
  const requests: { prompt: string }[] = [], errors: string[] = [];
  let photos = 0, ocrCalls = 0;
  const card = await generateCardNews(config, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError: event => errors.push(event.message),
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    detectText: async () => ++ocrCalls === 1 && rejected === "text" ? "text" : "clear",
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        if (requests.length === 1) return cpaImageResponse(0, rejected === "flat" ? flatImage() : syntheticBackground(9));
        return cpaImageResponse(photos++);
      } },
  });
  expect(card.images).toHaveLength(5);
  expect(requests).toHaveLength(6);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain(rejected === "flat" ? "low detail or flat image" : "visible text or a text-bearing logo");
  expect(requests[1]!.prompt).toContain("Previous quality rejection:");
  expect(requests[1]!.prompt).toContain("Fresh prompt variation seed: 1:1");
  expect(requests.slice(0, 2).every(request => request.prompt.includes("Composition variation: wide-context."))).toBe(true);
  expect(ocrCalls).toBe(rejected === "flat" ? 5 : 6);
}, 120_000);
test("persistent low-detail output exhausts the card budget without a partial carousel", async () => {
  let calls = 0;
  const result = await generateCardNews({ ...config, backgroundBudgetMs: 45_000 }, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {},
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; return cpaImageResponse(0, flatImage()); } },
  }).then(() => null, error => error);
  expect(result?.reason).toBe("background_budget_exhausted");
  expect(calls).toBe(3);
});
test.each(["quality", "size", "both"] as const)("only explicit %s parameter rejection changes image settings", async rejected => {
  const timing = cardClock(), requests: { prompt: string; size: string; quality?: string }[] = [];
  let photos = 0;
  const card = await generateCardNews(config, [], {
    timing, backgroundProgress() {}, backgroundError() {},
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        requests.push(JSON.parse(init.body));
        const param = requests.length === 1 ? rejected === "size" ? "size" : "quality" :
          rejected === "both" && requests.length === 2 ? "size" : null;
        if (param) return Response.json({ error: { code: "unsupported_value", type: "invalid_request_error",
          param, message: `${param} is not supported by this image route` } }, { status: 400 });
        return cpaImageResponse(photos++);
      } },
  });
  const retries = rejected === "both" ? 2 : 1, settings = requests[retries]!;
  expect(requests[0]).toMatchObject({ size: CARD_IMAGE_SIZE, quality: "high" });
  expect(settings.size).toBe(rejected === "quality" ? CARD_IMAGE_SIZE : CARD_IMAGE_SIZES[1]);
  expect(settings.quality).toBe(rejected === "size" ? "high" : undefined);
  expect(new Set(requests.slice(0, retries + 1).map(request => request.prompt)).size).toBe(1);
  expect(requests.slice(retries).every(request => request.size === settings.size && request.quality === settings.quality)).toBe(true);
  expect(timing.waits.every(wait => wait === 15_000)).toBe(true);
  expect(card.provenance).toMatchObject({ imageSize: settings.size, quality: settings.quality ?? "auto" });
}, 120_000);
test.each([
  { code: "content_policy_violation", param: "quality", message: "quality not supported due to policy" },
  { code: "invalid_request_error", param: "prompt", message: "invalid prompt" },
  { code: "invalid_request_error", param: "size", message: "size not supported", retryable: false },
])("policy and unrelated request errors never activate parameter fallback", async error => {
  const result = await renderCardImage({ scene: "card-news:fixture", prompt: "fixture" }, {
    apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
    fetch: async () => Response.json({ error }, { status: 400 }),
  });
  expect(result).toMatchObject({ status: "failed", reason: "provider_refused" });
  expect(result.status === "failed" ? result.unsupportedParameter : "unexpected").toBeUndefined();
});
test("Nano Banana stops on an unsupported canvas without resending the same request with GPT settings", async () => {
  let calls = 0;
  const result = await generateCardNews({ ...config, imageModel: undefined }, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {}, complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async () => {
        calls++;
        return Response.json({ error: { type: "invalid_request_error", param: "size", message: "size is not supported" } }, { status: 400 });
      } },
  }).then(() => null, error => error);
  expect(result?.reason).toBe("background_provider_refused");
  expect(calls).toBe(1);
});
test("size rejection falls back only through the bounded list, then stops", async () => {
  const sizes: string[] = [];
  const result = await generateCardNews(config, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {},
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        sizes.push(JSON.parse(init.body).size);
        return Response.json({ error: { type: "invalid_request_error", param: "size", message: "size is not supported" } }, { status: 400 });
      } },
  }).then(() => null, error => error);
  expect(sizes).toEqual([...CARD_IMAGE_SIZES]);
  expect(result?.reason).toBe("background_provider_refused");
});
test("parameter fallback cannot extend the card's original budget", async () => {
  let calls = 0;
  const result = await generateCardNews({ ...config, backgroundBudgetMs: 15_000 }, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {},
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async () => {
        calls++;
        return Response.json({ error: { type: "invalid_request_error", param: "size", message: "size is not supported" } }, { status: 400 });
      } },
  }).then(() => null, error => error);
  expect(calls).toBe(1);
  expect(result?.reason).toBe("background_budget_exhausted");
  for (const size of CARD_IMAGE_SIZES.slice(0, -1)) {
    const [width, height] = size.split("x").map(Number);
    expect(width! / height!).toBe(4 / 5);
  }
});
