import { expect, test } from "bun:test";
import { FLOW_IMAGE_MODEL, NANO_BANANA_IMAGE_MODEL, READABLE_FLOW_IMAGE_MODELS } from "../../../src/config/models";
import { renderCardImage, FLOW_CARD_IMAGE_MODEL, CARD_IMAGE_SIZE } from "../../../src/content/card-news-image";
import type { CardPhotoService } from "../../../src/content/card-news-image";
import { photoFailureDisposition } from "../../../src/review/review-image";
import { currentPhotoGeneration, normalDraft } from "../../../src/content/normal-posts";
import { BACKGROUND, cpaImageResponse, syntheticBackground } from "./fixture";
import { cardWorld } from "./review-fixture";

const GPT_MODEL = "gpt-image-2.5";
const input = { scene: "card-news:fixture:1", prompt: "A quiet editorial scene. No people or lettering.", model: GPT_MODEL };
const base = { apiKey: "cpa-fixture-secret", now: () => new Date("2026-11-13T00:00:00Z"), readFile: async () => BACKGROUND };
const service = (fetch: CardPhotoService["fetch"]): CardPhotoService => ({ ...base, fetch });

test.each([GPT_MODEL, "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-1.5"])(
  "CPA sends one OpenAI image request and records the selected GPT model: %s", async model => {
    let calls = 0;
    const result = await renderCardImage({ ...input, model }, {
      ...base, llmBaseUrl: "https://cpa.example/custom/v1/",
      fetch: async (url, init) => {
        calls++;
        expect(url).toBe("https://cpa.example/custom/v1/images/generations");
        expect(init.method).toBe("POST");
        expect(init.redirect).toBe("error");
        expect(init.headers.Authorization).toBe(`Bearer ${base.apiKey}`);
        expect(init.signal).toBeInstanceOf(AbortSignal);
        const body = JSON.parse(init.body);
        expect(body).toMatchObject({ model: model, n: 1, size: CARD_IMAGE_SIZE, quality: "high", output_format: "png" });
        expect(body.prompt).toContain(input.prompt);
        expect(body.contents).toBeUndefined();
        expect(body.response_format).toBeUndefined();
        return cpaImageResponse(0);
      },
    });
    expect(calls).toBe(1);
    if (result.status !== "ok") throw new Error(JSON.stringify(result));
    expect(result.value.provenance).toEqual({ provider: "cpa", model: model, mode: "text",
      scene: input.scene, aspectRatio: "4:5", imageSize: CARD_IMAGE_SIZE, quality: "high", generatedAt: base.now().toISOString() });
    expect(result.value.bytes).toEqual(syntheticBackground(0));
  });

test("base64 without MIME is decoded from its signature and validates dimensions", async () => {
  const bytes = await new Bun.Image(syntheticBackground()).jpeg().bytes();
  const result = await renderCardImage(input, service(async () => Response.json({
    data: [{ b64_json: Buffer.from(bytes).toString("base64") }],
  })));
  expect(result).toMatchObject({ status: "ok", value: { mime: "image/jpeg" } });
});
test("a returned public image URL is fetched without credentials then byte-validated", async () => {
  let downloads = 0;
  const result = await renderCardImage(input, {
    ...service(async () => Response.json({ data: [{ url: "https://images.example/result.png" }] })),
    download: async (request, options) => {
      downloads++;
      expect(request.method).toBe("GET");
      expect(request.redirect).toBe("error");
      expect(request.headers.has("authorization")).toBe(false);
      expect(request.headers.has("cookie")).toBe(false);
      expect(options.credentials).toBe("omit");
      expect(request.signal).toBeInstanceOf(AbortSignal);
      return new Response(new Uint8Array(syntheticBackground()), { headers: { "content-type": "image/png" } });
    },
  });
  expect(downloads).toBe(1);
  expect(result).toMatchObject({ status: "ok", value: { mime: "image/png" } });
});
test.each(["http://images.example/x", "https://127.0.0.1/x", "https://user:pass@images.example/x",
  "https://image.internal/x", "https://images.example:8443/x"])("unsafe result URL is never downloaded: %s", async url => {
  let downloads = 0;
  const result = await renderCardImage(input, {
    ...service(async () => Response.json({ data: [{ url }] })),
    download: async () => { downloads++; throw new Error("must not download"); },
  });
  expect(result).toMatchObject({ status: "failed", reason: "invalid_response" });
  expect(downloads).toBe(0);
});
test.each([
  { status: 429, body: {}, reason: "rate_limited", disposition: "rate_limited" },
  { status: 503, body: { error: { code: "INTERNAL", message: "provider busy" } }, reason: "provider_error", disposition: "transient" },
  { status: 200, body: { error: { code: "RESOURCE_EXHAUSTED" } }, reason: "rate_limited", disposition: "rate_limited" },
  { status: 400, body: { error: { code: "content_policy_violation", type: "invalid_request_error" } }, reason: "provider_refused", disposition: "refusal" },
  { status: 200, body: { refusal: "Policy refusal" }, reason: "provider_refused", disposition: "refusal" },
  { status: 200, body: { data: [{ refusal: "Policy refusal" }] }, reason: "provider_refused", disposition: "refusal" },
  { status: 401, body: {}, reason: "unauthorized", disposition: "refusal" },
  { status: 403, body: {}, reason: "unauthorized", disposition: "refusal" },
  { status: 429, body: { error: { code: "insufficient_quota" } }, reason: "provider_refused", disposition: "refusal" },
  { status: 500, body: { error: { retryable: false } }, reason: "provider_refused", disposition: "refusal" },
])("CPA classification shares existing policy for $reason ($status)", async ({ status, body, reason, disposition }) => {
  const result = await renderCardImage(input, service(async () => Response.json(body, { status, headers: { "retry-after": "45" } })));
  expect(result).toMatchObject({ status: "failed", reason, httpStatus: status, retryAfterMs: 45_000 });
  if (result.status !== "failed") throw new Error("expected failure");
  expect(photoFailureDisposition(result)).toBe(disposition);
});
test.each(["TimeoutError", "AbortError", "Error"])("CPA transport failure remains transient: %s", async name => {
  const result = await renderCardImage(input, service(async () => {
    const error = new Error(`${base.apiKey} upstream unavailable`); error.name = name; throw error;
  }));
  expect(result).toMatchObject({ status: "failed", reason: name === "Error" ? "network_error" : "timeout" });
  expect(JSON.stringify(result)).not.toContain(base.apiKey);
});
test.each([
  { data: [], reason: "no_image" },
  { data: [{ b64_json: "!!!!" }], reason: "invalid_base64" },
  { data: [{ b64_json: "" }], reason: "incomplete_image" },
  { data: [{ b64_json: BACKGROUND.toString("base64") }], reason: "not_an_image" },
  { data: [{ b64_json: BACKGROUND.subarray(0, 8).toString("base64") }], reason: "incomplete_image" },
  { data: [{ b64_json: Buffer.from("not image pixels").toString("base64") }], reason: "not_an_image" },
  { data: [{ b64_json: "aGVsbG8=", url: "https://images.example/x" }], reason: "multiple_images" },
  { data: [{ b64_json: "aGVsbG8=" }, { b64_json: "aGVsbG8=" }], reason: "multiple_images" },
])("CPA rejects malformed or ambiguous image output: $reason", async ({ data, reason }) => {
  expect(await renderCardImage(input, service(async () => Response.json({ data }))))
    .toMatchObject({ status: "failed", reason });
});
test.each(["image/gif", "image/webp", "image/jpeg"])("unexpected output MIME cannot disguise PNG pixels: %s", async mime => {
  const result = await renderCardImage(input, service(async () => cpaImageResponse(0, syntheticBackground(), mime)));
  expect(result).toMatchObject({ status: "failed", reason: mime === "image/jpeg" ? "mime_mismatch" : "unsupported_mime" });
});
test("malformed JSON and non-object responses fail closed", async () => {
  for (const body of ["{", "null", "[]"])
    expect(await renderCardImage(input, service(async () => new Response(body))))
      .toMatchObject({ status: "failed", reason: "invalid_response" });
});
test("download byte cap cancels an oversized stream before decoding", async () => {
  let cancelled = false;
  const result = await renderCardImage(input, {
    ...service(async () => Response.json({ data: [{ url: "https://images.example/x" }] })),
    download: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(25 * 1024 * 1024 + 1)); },
      cancel() { cancelled = true; },
    }), { headers: { "content-type": "image/png" } }),
  });
  expect(result).toMatchObject({ status: "failed", reason: "response_too_large" });
  expect(cancelled).toBe(true);
});
test.each(["flow-nano-banana-pro", "gemini-3.1-flash-image", "", "gpt-image-2.5\n"])(
  "invalid or non-GPT card models never fall back to Flow: %s", async model => {
    let calls = 0;
    expect(await renderCardImage({ ...input, model }, service(async () => { calls++; return cpaImageResponse(0); })))
      .toMatchObject({ status: "failed", stage: "config", reason: "invalid_model" });
    expect(calls).toBe(0);
  });

test.each(["cpa", "openai"] as const)("card provenance survives the real store and approval checks: %s", async provider => {
  const world = await cardWorld(false, provider), card = world.draft, provenance = card.imageProvenance;
  expect(normalDraft(card)).toBe(true);
  expect(currentPhotoGeneration(card)).toBe(true);
  expect((await world.store.read()).drafts.find(draft => draft.id === card.id)?.imageProvenance).toEqual(provenance);
  for (const normalTheme of ["normal", "invitation", undefined]) {
    expect(normalDraft({ ...card, normalTheme })).toBe(false);
    expect(currentPhotoGeneration({ ...card, normalTheme })).toBe(false);
  }
});
test("CPA provenance rejects malformed models, scene and dimensions while legacy Flow cards remain readable", async () => {
  const world = await cardWorld(false);
  for (const change of [{ model: FLOW_IMAGE_MODEL }, { mode: "references" }, { scene: "selfie" },
    { imageSize: "2K" }, { aspectRatio: "3:4" }, { generatedAt: "bad-date" }])
    expect(normalDraft({ ...world.draft, imageProvenance: { ...world.draft.imageProvenance, ...change } })).toBe(false);
  for (const model of READABLE_FLOW_IMAGE_MODELS) {
    const legacy = { ...world.draft, imageProvenance: { provider: "flow" as const, model, mode: "text" as const,
      scene: "historical-card", imageSize: (model === FLOW_IMAGE_MODEL ? "1K" : "2K") as "1K" | "2K", aspectRatio: "3:4" as const, generatedAt: base.now().toISOString() } };
    expect(normalDraft(legacy)).toBe(true);
    expect(currentPhotoGeneration(legacy)).toBe(model === FLOW_IMAGE_MODEL);
  }
});

test("explicit Flow keeps its request path and provenance", async () => {
  let calls = 0;
  const result = await renderCardImage({ scene: input.scene, prompt: input.prompt, model: FLOW_CARD_IMAGE_MODEL }, {
    ...base, llmBaseUrl: "https://cpa.example/custom/v1/",
    fetch: async (url, init) => {
      calls++;
      expect(url).toBe(`https://cpa.example/v1beta/models/${FLOW_IMAGE_MODEL}:generateContent`);
      const body = JSON.parse(init.body);
      expect(body.contents[0].parts).toHaveLength(1);
      expect(body.contents[0].parts[0].text).toStartWith(input.prompt);
      expect(body.contents[0].parts[0].text).not.toContain("phone photograph");
      expect(body.model).toBeUndefined();
      expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: "3:4", imageSize: "1K" });
      return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png",
        data: Buffer.from(syntheticBackground(0)).toString("base64") } }] }, flow: { mediaId: "media-1", projectId: "project-1" } }] });
    },
  });
  expect(calls).toBe(1);
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  expect(result.value.provenance).toEqual({ provider: "flow", model: FLOW_CARD_IMAGE_MODEL, mode: "text", scene: input.scene,
    aspectRatio: "3:4", imageSize: "1K", generatedAt: base.now().toISOString(), mediaId: "media-1", projectId: "project-1" });
  expect(result.value.bytes).toEqual(syntheticBackground(0));
});
test("a Flow failure is returned as is, never retried through GPT", async () => {
  let calls = 0;
  const result = await renderCardImage({ scene: input.scene, prompt: input.prompt, model: FLOW_CARD_IMAGE_MODEL }, service(async () => {
    calls++; return Response.json({ candidates: [{ finishReason: "IMAGE_SAFETY" }] });
  }));
  expect(result).toMatchObject({ status: "failed", stage: "provider", reason: "no_image" });
  expect(calls).toBe(1);
});


test("new card backgrounds default to native Nano Banana and their receipt validates only for the matching scene", async () => {
  const world = await cardWorld(false);
  const result = await renderCardImage({ scene: input.scene, prompt: input.prompt }, service(async (url, init) => {
    expect(new URL(url).pathname).toBe(`/v1beta/models/${NANO_BANANA_IMAGE_MODEL}:generateContent`);
    expect(JSON.parse(init.body).generationConfig.imageConfig).toEqual({ aspectRatio: "3:4", imageSize: "2K" });
    return cpaImageResponse(0);
  }));
  if (result.status !== "ok") throw new Error(JSON.stringify(result));
  const receipt = result.value.provenance;
  expect(receipt).toEqual({ provider: "cpa", model: NANO_BANANA_IMAGE_MODEL, mode: "text", scene: input.scene,
    aspectRatio: "3:4", imageSize: "2K", generatedAt: base.now().toISOString() });
  expect(normalDraft({ ...world.draft, imageProvenance: receipt })).toBe(true);
  for (const change of [{ provider: "openai" }, { model: "gpt-image-2.6" }, { imageSize: "1024x1536" }, { scene: "daily-life:cover" }])
    expect(normalDraft({ ...world.draft, imageProvenance: { ...receipt, ...change } })).toBe(false);
});
