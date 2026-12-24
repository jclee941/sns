import { expect, spyOn, test } from "bun:test";
import { photoFailureDisposition, renderSceneImage } from "../../../src/review/review-image";
import { cardBackgroundBudget, CARD_BACKGROUND_BUDGET_MS, generateCardNews } from "../../../src/content/card-news";
import type { CardBackgroundError } from "../../../src/content/card-news";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, COPY, FONT, cardClock, cpaImageResponse } from "./fixture";

const inline = { mimeType: "image/png", data: BACKGROUND.toString("base64") };
const imageBody = (data: unknown) => ({ candidates: [{ content: { parts: [{ inlineData: data }] } }] });
const cases: { name: string; status: number; body: unknown; reason: string; disposition: ReturnType<typeof photoFailureDisposition> }[] = [
  { name: "HTTP 400 invalid argument", status: 400, body: { error: { code: "INVALID_ARGUMENT" } }, reason: "provider_refused", disposition: "refusal" },
  { name: "HTTP 401", status: 401, body: {}, reason: "unauthorized", disposition: "refusal" },
  { name: "HTTP 403 overrides retry hint", status: 403, body: { error: { retryable: true } }, reason: "unauthorized", disposition: "refusal" },
  { name: "HTTP 404", status: 404, body: {}, reason: "http_error", disposition: "refusal" },
  ...[408, 409, 425].map(status => ({ name: `HTTP ${status}`, status, body: {}, reason: "http_error", disposition: "transient" as const })),
  { name: "HTTP 429", status: 429, body: {}, reason: "rate_limited", disposition: "rate_limited" },
  ...[500, 502, 503, 504].map(status => ({ name: `HTTP ${status}`, status, body: {}, reason: "provider_error", disposition: "transient" as const })),
  { name: "logical numeric quota", status: 200, body: { error: { code: 429 } }, reason: "rate_limited", disposition: "rate_limited" },
  { name: "logical string quota", status: 200, body: { error: { code: "429" } }, reason: "rate_limited", disposition: "rate_limited" },
  { name: "logical resource exhaustion", status: 200, body: { error: { status: "RESOURCE_EXHAUSTED" } }, reason: "rate_limited", disposition: "rate_limited" },
  { name: "resource status is not hidden by other fields", status: 200, body: { error: { code: 500, type: "generation_error",
    status: "RESOURCE_EXHAUSTED" } }, reason: "rate_limited", disposition: "rate_limited" },
  { name: "explicit quota status disambiguates a generic numeric client code", status: 200,
    body: { error: { code: 400, status: "RESOURCE_EXHAUSTED" } }, reason: "rate_limited", disposition: "rate_limited" },
  { name: "refusal status is not hidden by server fields", status: 200, body: { error: { code: 500, type: "server_error",
    status: "PERMISSION_DENIED" } }, reason: "provider_refused", disposition: "refusal" },
  { name: "unknown logical error", status: 200, body: { error: { message: "upstream returned an unexpected result" } }, reason: "provider_logical_error", disposition: "transient" },
  { name: "no image returned string", status: 200, body: { error: "No image returned" }, reason: "provider_logical_error", disposition: "transient" },
  { name: "HTTP 400 no image returned", status: 400, body: { error: { code: 400, message: "No image returned" } }, reason: "http_error", disposition: "transient" },
  { name: "retryable content filter", status: 400, body: { error: { type: "content_filter", retryable: true } }, reason: "http_error", disposition: "transient" },
  { name: "non-retryable content filter", status: 200, body: { error: { type: "content_filter", retryable: false } }, reason: "provider_refused", disposition: "refusal" },
  { name: "explicit content policy refusal", status: 200, body: { error: { code: "CONTENT_POLICY_VIOLATION" } }, reason: "provider_refused", disposition: "refusal" },
  { name: "prompt blocked", status: 200, body: { promptFeedback: { blockReason: "SAFETY" } }, reason: "provider_refused", disposition: "refusal" },
  { name: "output image filtered", status: 200, body: { candidates: [{ finishReason: "IMAGE_SAFETY", content: { parts: [] } }] }, reason: "no_image", disposition: "transient" },
  { name: "filtered inline image is not accepted", status: 200, body: { candidates: [{ finishReason: "CONTENT_FILTER",
    content: { parts: [{ inlineData: inline }] } }] }, reason: "no_image", disposition: "transient" },
  { name: "no candidates", status: 200, body: {}, reason: "no_image", disposition: "transient" },
  { name: "null payload", status: 200, body: null, reason: "invalid_response", disposition: "transient" },
  { name: "empty image", status: 200, body: imageBody({ ...inline, data: "" }), reason: "incomplete_image", disposition: "transient" },
  { name: "invalid base64", status: 200, body: imageBody({ ...inline, data: "!!!!" }), reason: "invalid_base64", disposition: "transient" },
  { name: "not an image", status: 200, body: imageBody({ ...inline, data: Buffer.from("not an image").toString("base64") }), reason: "not_an_image", disposition: "transient" },
  { name: "mime mismatch", status: 200, body: imageBody({ ...inline, mimeType: "image/jpeg" }), reason: "mime_mismatch", disposition: "transient" },
  { name: "unsupported image mime", status: 200, body: imageBody({ ...inline, mimeType: "image/webp" }), reason: "unsupported_mime", disposition: "transient" },
  { name: "incomplete PNG", status: 200, body: imageBody({ ...inline, data: BACKGROUND.subarray(0, 8).toString("base64") }), reason: "incomplete_image", disposition: "transient" },
  { name: "multiple images", status: 200, body: { candidates: [{ content: { parts: [{ inlineData: inline }, { inlineData: inline }] } }] }, reason: "multiple_images", disposition: "transient" },
  { name: "billing refusal overrides 429", status: 429, body: { error: { code: "INSUFFICIENT_QUOTA" } }, reason: "provider_refused", disposition: "refusal" },
  { name: "explicit false overrides 503", status: 503, body: { error: { retryable: false } }, reason: "provider_refused", disposition: "refusal" },
];
test.each(cases)("$name has an explicit provider classification", async ({ status, body, reason, disposition }) => {
  const result = await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
    apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND,
    fetch: async () => Response.json(body, { status }),
  });
  expect(result).toMatchObject({ status: "failed", reason, httpStatus: status });
  if (result.status !== "failed") throw new Error("expected failure");
  expect(photoFailureDisposition(result)).toBe(disposition);
});
test.each([new DOMException("deadline", "TimeoutError"), new Error("connection reset")])(
  "transport failures are transient and retain a bounded message", async error => {
    const result = await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
      apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND, fetch: async () => { throw error; },
    });
    if (result.status !== "failed") throw new Error("expected failure");
    expect(result.reason).toBe(error.name === "TimeoutError" ? "timeout" : "network_error");
    expect(photoFailureDisposition(result)).toBe("transient");
    expect(result.message!.length).toBeLessThanOrEqual(160);
  });
test("malformed JSON is transient while an unspecified prompt block does not reject a valid image", async () => {
  const service = { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND };
  const bad = await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
    ...service, fetch: async () => new Response("not-json"),
  });
  if (bad.status !== "failed") throw new Error("expected failure");
  expect(bad).toMatchObject({ reason: "invalid_response", httpStatus: 200 });
  expect(photoFailureDisposition(bad)).toBe("transient");
  expect((await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
    ...service, fetch: async () => Response.json({ ...imageBody(inline), promptFeedback: { blockReason: "BLOCK_REASON_UNSPECIFIED" } }),
  })).status).toBe("ok");
});

const config = { apiKey: "provider-private-key", mode: "tips" as const, fontPath: FONT };
test.each([1, 3])("%s consecutive transient failures recover on the same slide with fresh prompt seeds", async failures => {
  const timing = cardClock(), errors: CardBackgroundError[] = [], prompts: string[] = [];
  const corrupt = Buffer.from(BACKGROUND);
  corrupt.writeUInt32BE(0, 16); // Complete PNG framing, invalid image dimensions: exercises the pixel decoder.
  let photos = 0;
  const card = await generateCardNews(config, [], {
    timing, backgroundProgress() {}, backgroundError: event => errors.push(event),
    judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        prompts.push(init.body);
        if (prompts.length <= failures) {
          if (failures === 1) return Response.json({ error: { code: "UPSTREAM_EMPTY", type: "generation_error", message: "No image returned" } });
          if (prompts.length === 1) return Response.json({ error: { code: "INTERNAL", message: "provider busy" } }, { status: 503 });
          if (prompts.length === 2) throw new DOMException("provider timeout", "TimeoutError");
          return cpaImageResponse(0, corrupt);
        }
        return cpaImageResponse(photos++);
      } },
  });
  expect(card.images).toHaveLength(5);
  expect(prompts).toHaveLength(5 + failures);
  expect(errors.map(error => [error.index, error.attempt])).toEqual(Array.from({ length: failures }, (_, index) => [1, index + 1]));
  // Flow framing passes here; the pixel decoder in the shared quality check rejects it without an HTTP status.
  if (failures === 3) expect(errors[2]!.httpStatus).toBeNull();
  expect(new Set(prompts.slice(0, failures + 1)).size).toBe(failures + 1);
  for (const [index, prompt] of prompts.slice(0, failures + 1).entries()) {
    expect(prompt).toContain(`Fresh prompt variation seed: 1:${index}`);
    // Slide copy stays out of the image prompt so the model cannot paint the headline into the photo.
    expect(prompt).not.toContain(COPY.slides[0]!.subtitle!);
    expect(prompt).toContain("No people, faces or crowds");
  }
  expect(new Set(card.images.map(image => image.backgroundSha256)).size).toBe(5);
  expect(timing.waits.every(wait => wait === 15_000)).toBe(true);
}, 120_000);
test("a safety-system block regenerates the slide once with a calmer prompt instead of discarding the candidate", async () => {
  const prompts: string[] = [];
  let photos = 0;
  const card = await generateCardNews(config, [], {
    timing: cardClock(), backgroundProgress() {}, backgroundError() {}, judgeBackground: async () => ({ relevant: true }),
    complete: async () => COPY, render: renderCards,
    photo: { apiKey: config.apiKey, now: () => new Date(0), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        prompts.push(init.body);
        if (prompts.length === 1) return Response.json({ error: { code: "moderation_blocked", type: "image_generation_user_error",
          message: "Your request was rejected by the safety system." } }, { status: 400 });
        return cpaImageResponse(photos++);
      } },
  });
  expect(card.images).toHaveLength(5);
  expect(prompts).toHaveLength(6);
  expect(prompts[1]).toContain("image safety system refused the previous prompt");
});
test("a definitive refusal emits one finite informative stderr error and stops", async () => {
  const lines: string[] = [], logger = spyOn(console, "error").mockImplementation(value => { lines.push(String(value)); });
  let calls = 0;
  try {
    const outcome = await generateCardNews(config, [], {
      timing: cardClock(), backgroundProgress() {}, judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
      photo: { apiKey: config.apiKey, now: () => new Date(0), readFile: async () => BACKGROUND,
        fetch: async () => {
          calls++;
          return Response.json({ error: { code: "INVALID_ARGUMENT", type: "invalid_request_error",
            message: `${config.apiKey}\nhttps://user:secret@example.org/?token=abc token=xyz ${"bad argument ".repeat(50)}` } }, { status: 400 });
        } },
    }).then(() => null, error => error);
    expect(outcome?.reason).toBe("background_provider_refused");
    expect(calls).toBe(1);
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]!);
    expect(event).toMatchObject({ event: "card_background_error", index: 1, attempt: 1, httpStatus: 400,
      providerCode: "INVALID_ARGUMENT", providerType: "invalid_request_error" });
    expect(event.message.length).toBeLessThanOrEqual(160);
    expect(lines[0]).not.toMatch(/provider-private-key|user:secret|example.org|abc|xyz|\\n/);
  } finally { logger.mockRestore(); }
});
test("repeated transient failures exhaust a configured budget without a fallback carousel", async () => {
  const timing = cardClock(), started = timing.now(), errors: CardBackgroundError[] = [];
  let calls = 0;
  const outcome = await generateCardNews({ ...config, backgroundBudgetMs: 45_000 }, [], {
    timing, backgroundProgress() {}, backgroundError: event => errors.push(event), judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; return Response.json({ error: { message: "No image returned" } }); } },
  }).then(() => null, error => error);
  expect(outcome?.reason).toBe("background_budget_exhausted");
  expect(calls).toBe(3);
  expect(errors).toHaveLength(3);
  expect(timing.waits).toEqual([15_000, 15_000, 15_000]);
  expect(timing.now() - started).toBe(45_000);
});
test("the default budget is twenty-five minutes and explicit budgets remain bounded integers", () => {
  expect(CARD_BACKGROUND_BUDGET_MS).toBe(25 * 60_000);
  expect(cardBackgroundBudget(undefined)).toBe(CARD_BACKGROUND_BUDGET_MS);
  expect(cardBackgroundBudget("1800000")).toBe(1_800_000);
  expect(cardBackgroundBudget(45_000)).toBe(45_000);
  for (const value of ["", "no", "NaN", "-1", "1.5", 0, -1, Infinity, NaN, 2_147_483_648])
    expect(() => cardBackgroundBudget(value)).toThrow("invalid_background_budget");
});
