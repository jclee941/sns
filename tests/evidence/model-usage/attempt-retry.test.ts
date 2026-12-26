import { expect, test } from "bun:test";
import { DEFAULT_COMMENT_MODEL } from "../../../src/config/models";
import { complete, DEFAULT_MODEL_CHAIN } from "../../../src/content/writer";
import { chatSchema, fields, string } from "../../../src/content/chat-schema";

const schema = chatSchema("fixture_text", fields({ text: string }));
const PRIMARY_MODEL = "configured-post-model";
const CARD_MODEL = "configured-card-model";
const environment = { SNS_LLM_BASE_URL: "http://llm.invalid/v1", CLIPROXY_API_KEY: "fixture", SNS_POST_LLM_MODEL: PRIMARY_MODEL };
const stalled = () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
const answer = () => Promise.resolve(Response.json({ choices: [{ message: { content: JSON.stringify({ text: "됐다" }) } }] }));
const unknown = () => Promise.resolve(Response.json({ error: { message: `unknown provider for model ${PRIMARY_MODEL}`,
  code: "model_not_found" } }, { status: 400 }));

function recording(replies: (() => Promise<Response>)[], served?: readonly string[]) {
  const models: unknown[] = [];
  const fetch = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/models")) {
      return served === undefined ? new Response(null, { status: 404 }) : Response.json({ data: served.map(id => ({ id })) });
    }
    models.push(JSON.parse(String(init?.body)).model);
    return replies.shift()!();
  }) as unknown as typeof globalThis.fetch;
  return { models, fetch };
}

test.each([
  { input: "text", content: [{ type: "text", text: "원글에 image_url이라는 단어가 있어" }] as const },
  { input: "photo", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] as const },
])("$input interaction requests stop on a provider refusal despite a configured Neon fallback", async ({ content }) => {
  const { models, fetch } = recording([unknown, answer]);
  await expect(complete([{ role: "user", content }], {
    schema, environment: { ...environment, SNS_LLM_FALLBACK_MODELS: "configured-fallback-model" }, fetch,
  })).rejects.toMatchObject({ status: 400 });
  expect(models).toEqual([DEFAULT_COMMENT_MODEL]);
});

test("a configured post request that stalls past its own limit is sent once to the chain head", async () => {
  const { models, fetch } = recording([stalled, answer]);
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment, fetch })).toEqual({ text: "됐다" });
  expect(models).toEqual([PRIMARY_MODEL, DEFAULT_MODEL_CHAIN[0]]);
});

test("posts and cards fall back to the chain head when their primary becomes unavailable", async () => {
  const plain = recording([unknown, answer]);
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment, fetch: plain.fetch })).toEqual({ text: "됐다" });
  expect(plain.models).toEqual([PRIMARY_MODEL, DEFAULT_MODEL_CHAIN[0]]);
  const card = recording([unknown, answer]);
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "card", signal: new AbortController().signal,
    environment: { ...environment, SNS_CARD_LLM_MODEL: CARD_MODEL }, fetch: card.fetch })).toEqual({ text: "됐다" });
  expect(card.models).toEqual([CARD_MODEL, DEFAULT_MODEL_CHAIN[0]]);
  const invalidName = () => Promise.resolve(Response.json({
    error: { message: `/chat/completions: Invalid model name passed in model=${PRIMARY_MODEL}. Call \`/v1/models\` to view available models for your key.`, code: "400" },
  }, { status: 400 }));
  const litellm = recording([invalidName, answer]);
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment, fetch: litellm.fetch })).toEqual({ text: "됐다" });
  expect(litellm.models).toEqual([PRIMARY_MODEL, DEFAULT_MODEL_CHAIN[0]]);
});

test("every model moves along the chain instead of retrying itself, past a cooled-down hydrogen", async () => {
  const cooldown = () => Promise.resolve(Response.json({ error: { message: "model_cooldown" } }, { status: 429 }));
  const { models, fetch } = recording([stalled, cooldown, answer]);
  const other = { ...environment, SNS_POST_LLM_MODEL: "gemini-app-4-carbon" };
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment: other, fetch })).toEqual({ text: "됐다" });
  // 2026-11-26 probe: neon timed out and hydrogen answered 429 model_cooldown while the next models answered.
  expect(models).toEqual(["gemini-app-4-carbon", ...DEFAULT_MODEL_CHAIN.slice(0, 2)]);
});

test("a model that ignores the strict schema hands the request to the next model", async () => {
  const bare = () => Promise.resolve(Response.json({ choices: [{ message: { content: "엄마 김밥 먹고 힘내자" } }] }));
  const { models, fetch } = recording([unknown, bare, answer]);
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment, fetch })).toEqual({ text: "됐다" });
  // 2026-11-27: chain[0] answered bare text behind a 429; the next model returned the strict object.
  expect(models).toEqual([PRIMARY_MODEL, ...DEFAULT_MODEL_CHAIN.slice(0, 2)]);
});

test("SNS_LLM_FALLBACK_MODELS replaces the chain behind the configured model", async () => {
  const { models, fetch } = recording([unknown, unknown, answer]);
  const custom = { ...environment, SNS_LLM_FALLBACK_MODELS: ` fallback-a , ${PRIMARY_MODEL},fallback-b` };
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment: custom, fetch })).toEqual({ text: "됐다" });
  expect(models).toEqual([PRIMARY_MODEL, "fallback-a", "fallback-b"]);
});

test("the chain skips models CPA does not list, and an empty match keeps the whole chain", async () => {
  const listed = recording([unknown, answer], [PRIMARY_MODEL, DEFAULT_MODEL_CHAIN[1], "fallback-b"]);
  const cpa = { ...environment, SNS_LLM_BASE_URL: "http://served.invalid/v1" };
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment: cpa, fetch: listed.fetch })).toEqual({ text: "됐다" });
  expect(listed.models).toEqual([PRIMARY_MODEL, DEFAULT_MODEL_CHAIN[1]]);
  const none = recording([unknown, answer], ["some-image-model"]);
  const other = { ...environment, SNS_LLM_BASE_URL: "http://unlisted.invalid/v1" };
  expect(await complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment: other, fetch: none.fetch })).toEqual({ text: "됐다" });
  expect(none.models).toEqual([PRIMARY_MODEL, DEFAULT_MODEL_CHAIN[0]]);
});

test("an exhausted chain, the caller's cancelled deadline and other refusals are not retried", async () => {
  let calls = 0;
  const always = (async (url: unknown) => {
    if (String(url).endsWith("/models")) return new Response(null, { status: 404 });
    calls++; return stalled();
  }) as unknown as typeof globalThis.fetch;
  await expect(complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment, fetch: always })).rejects.toMatchObject({ name: "TimeoutError" });
  expect(calls).toBe(1 + DEFAULT_MODEL_CHAIN.length);
  calls = 0;
  const cancelled = AbortSignal.abort(new DOMException("deadline", "TimeoutError"));
  await expect(complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment, fetch: always, signal: cancelled }))
    .rejects.toMatchObject({ name: "TimeoutError" });
  expect(calls).toBe(1);
  calls = 0;
  const refused = (async (url: unknown) => {
    if (String(url).endsWith("/models")) return new Response(null, { status: 404 });
    calls++; return Response.json({ error: { message: "bad" } }, { status: 400 });
  }) as unknown as typeof globalThis.fetch;
  await expect(complete([{ role: "user", content: "x" }], { schema, purpose: "post", environment, fetch: refused })).rejects.toThrow("400");
  expect(calls).toBe(1);
});
