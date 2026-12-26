import { expect, spyOn, test } from "bun:test";
import { MODEL_IDS } from "../../../src/config/models";
import { CARD_CHAT_RETRY_MS, CARD_VISION_FALLBACK_MODEL, DEFAULT_CARD_JUDGE_MODEL, generateCardNews } from "../../../src/content/card-news";
import type { CardGenerationPorts } from "../../../src/content/card-news";
import { DEFAULT_MODEL_CHAIN } from "../../../src/content/writer";
import { BACKGROUND, COPY, cardClock, cpaImageResponse, syntheticBackground } from "./fixture";

// B8 (2026-11-17..19): automatic cards failed on single copy or judge chat failures with no retry. One retry inside the
// generation deadline now clears a transient gap; refusals still fail at once with a typed reason.
const config = { apiKey: "fixture", mode: "tips" as const, fontPath: "/unused", model: "copy-fixture", judgeModel: "vision-fixture" };
const chat = (content: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
function ports(timing = cardClock()): CardGenerationPorts & { timing: ReturnType<typeof cardClock> } {
  let photos = 0;
  return {
    timing, backgroundProgress() {}, backgroundError() {},
    render: async copy => copy.slides.map((_, index) => syntheticBackground(index + 20)),
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND, fetch: async () => cpaImageResponse(photos++) },
  };
}
async function withChat(respond: (model: string, call: number) => Response | Promise<Response>,
  run: (models: string[], lines: string[]) => Promise<void>): Promise<void> {
  const models: string[] = [], lines: string[] = [];
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string;
    models.push(model);
    return respond(model, models.filter(seen => seen === model).length);
  }, { preconnect: () => undefined }));
  const log = spyOn(console, "error").mockImplementation(value => { lines.push(String(value)); });
  try { await run(models, lines); } finally { fetch.mockRestore(); log.mockRestore(); }
}
const stepErrors = (lines: string[]) => lines.map(line => JSON.parse(line)).filter(event => event.event === "card_step_error");

test("a copy routing gap moves to the next chain model, a judge 5xx recovers on its one retry, and the card completes", async () => {
  const run = ports();
  await withChat((model, call) => {
    if (model === "copy-fixture") return Response.json({ error: { message: "unknown provider for model copy-fixture" } }, { status: 400 });
    if (model === "vision-fixture") return call === 1 ? Response.json({ error: { message: "busy" } }, { status: 503 }) : chat({ relevant: true, reason: "ok" });
    return chat({ result: COPY });
  }, async (models, lines) => {
    const card = await generateCardNews(config, [], run);
    expect(card.images).toHaveLength(COPY.slides.length);
    // 2026-11-26 chain: the copy request moves on to the writer's next model inside the same call.
    expect(models.filter(model => model !== "vision-fixture")).toEqual(["copy-fixture", DEFAULT_MODEL_CHAIN[0]]);
    // The vision judge never leaves its configured route.
    expect(models.filter(model => model === "vision-fixture")).toHaveLength(COPY.slides.length + 1);
    expect(stepErrors(lines)).toEqual([
      { event: "card_step_error", step: "background_judge", failure: "provider_http_error", httpStatus: 503, statusClass: "5xx", attempt: 1 },
    ]);
    expect(run.timing.waits.filter(wait => wait === CARD_CHAT_RETRY_MS).length).toBeGreaterThanOrEqual(1);
  });
});

test("a dropped connection is retried once and then fails with the typed reason and failure class", async () => {
  await withChat(() => { throw new TypeError("connection reset"); }, async (models, lines) => {
    await expect(generateCardNews(config, [], ports())).rejects.toMatchObject({ reason: "card_copy_provider_failed", term: "network_error" });
    expect(models).toHaveLength(2);
    expect(stepErrors(lines).map(event => [event.failure, event.attempt])).toEqual([["network_error", 1], ["network_error", 2]]);
  });
});

test.each([401, 403, 404])("HTTP %s is a refusal: no retry, no pause", async status => {
  const run = ports();
  await withChat(() => Response.json({ error: { message: "refused" } }, { status }), async models => {
    await expect(generateCardNews(config, [], run)).rejects.toMatchObject({ reason: "card_copy_provider_failed" });
    expect(models).toHaveLength(1);
    expect(run.timing.waits).toEqual([]);
  });
});

test("an ordinary HTTP 400 is not mistaken for a routing gap", async () => {
  await withChat(() => Response.json({ error: { message: "invalid request" } }, { status: 400 }), async models => {
    await expect(generateCardNews(config, [], ports())).rejects.toMatchObject({ reason: "card_copy_provider_failed" });
    expect(models).toHaveLength(1);
  });
});

test("the retry pause never outlives the generation budget", async () => {
  const run = ports();
  await withChat(() => Response.json({ error: { message: "busy" } }, { status: 503 }), async models => {
    await expect(generateCardNews({ ...config, backgroundBudgetMs: 10_000 }, [], run))
      .rejects.toMatchObject({ reason: "background_budget_exhausted" });
    // One pass along the copy model chain, then the pause meets the budget and nothing is sent again.
    expect(models).toEqual(["copy-fixture", ...DEFAULT_MODEL_CHAIN]);
    expect(run.timing.waits).toEqual([10_000]);
  });
});

test("card judge defaults and vision fallback use active registry role models", () => {
  expect(DEFAULT_CARD_JUDGE_MODEL).toBe(MODEL_IDS.hydrogen);
  expect(CARD_VISION_FALLBACK_MODEL).toBe(MODEL_IDS.neon);
});

test("a vision model_not_found 400 moves the generation immediately to CARD_VISION_FALLBACK_MODEL without waiting", async () => {
  const run = ports();
  await withChat(model => {
    if (model === "copy-fixture") return chat({ result: COPY });
    if (model === "vision-fixture") {
      return Response.json({ error: { message: "unknown provider for model vision-fixture", code: "model_not_found" } }, { status: 400 });
    }
    if (model === CARD_VISION_FALLBACK_MODEL) return chat({ relevant: true, reason: "ok" });
    throw new Error(`unexpected model: ${model}`);
  }, async (models, lines) => {
    const card = await generateCardNews({ ...config }, [], run);
    expect(card.images).toHaveLength(COPY.slides.length);
    expect(models.filter(model => model === "vision-fixture")).toHaveLength(1);
    expect(models.filter(model => model === CARD_VISION_FALLBACK_MODEL)).toHaveLength(COPY.slides.length);
    // Only inter-slide pacing delays occur (COPY.slides.length - 1); no CARD_CHAT_RETRY_MS retry pause.
    expect(run.timing.waits).toHaveLength(COPY.slides.length - 1);
    expect(lines.map(line => JSON.parse(line))).toContainEqual({
      event: "model_fallback", purpose: "card", from: "vision-fixture", to: CARD_VISION_FALLBACK_MODEL,
      reason: "provider_unavailable", status: 400,
    });
  });
});

test("a vision LiteLLM Invalid model name 400 moves immediately to CARD_VISION_FALLBACK_MODEL without waiting", async () => {
  const run = ports();
  await withChat(model => {
    if (model === "copy-fixture") return chat({ result: COPY });
    if (model === "vision-fixture") {
      return Response.json({
        error: { message: "/chat/completions: Invalid model name passed in model=vision-fixture.", code: "400" },
      }, { status: 400 });
    }
    if (model === CARD_VISION_FALLBACK_MODEL) return chat({ relevant: true, reason: "ok" });
    throw new Error(`unexpected model: ${model}`);
  }, async (models, lines) => {
    const card = await generateCardNews({ ...config }, [], run);
    expect(card.images).toHaveLength(COPY.slides.length);
    expect(models.filter(model => model === "vision-fixture")).toHaveLength(1);
    expect(models.filter(model => model === CARD_VISION_FALLBACK_MODEL)).toHaveLength(COPY.slides.length);
    expect(run.timing.waits).toHaveLength(COPY.slides.length - 1);
    expect(lines.map(line => JSON.parse(line))).toContainEqual({
      event: "model_fallback", purpose: "card", from: "vision-fixture", to: CARD_VISION_FALLBACK_MODEL,
      reason: "provider_unavailable", status: 400,
    });
  });
});

test("if both primary and fallback vision models return 400 unknown provider, background_judge fails after 2 calls without waiting", async () => {
  const run = ports();
  await withChat(model => {
    if (model === "copy-fixture") return chat({ result: COPY });
    return Response.json({ error: { message: `unknown provider for model ${model}`, code: "model_not_found" } }, { status: 400 });
  }, async (models, lines) => {
    await expect(generateCardNews({ ...config }, [], run))
      .rejects.toMatchObject({ reason: "background_judge_failed", term: "provider_http_error" });
    const visionModels = models.filter(model => model !== "copy-fixture");
    expect(visionModels).toEqual(["vision-fixture", CARD_VISION_FALLBACK_MODEL]);
    expect(run.timing.waits).toEqual([]);
    expect(stepErrors(lines)).toEqual([
      { event: "card_step_error", step: "background_judge", failure: "provider_http_error", httpStatus: 400, statusClass: "4xx", attempt: 1 },
      { event: "card_step_error", step: "background_judge", failure: "provider_http_error", httpStatus: 400, statusClass: "4xx", attempt: 2 },
    ]);
  });
});
