import { expect, test } from "bun:test";
import { modelTokenUsage } from "../../../src/content/model-usage";

test.each([
  { cached: 128, cache: "hit" },
  { cached: 0, cache: "no_hit" },
  { cached: undefined, cache: "unavailable" },
] as const)("classifies an explicitly returned cache count independently of other usage: $cache", ({ cached, cache }) => {
  const response = { usage: { prompt_tokens: 512, completion_tokens: 37, total_tokens: 549,
    prompt_tokens_details: { cached_tokens: cached } } };

  expect(modelTokenUsage(response)).toEqual({
    promptTokens: 512, completionTokens: 37, totalTokens: 549,
    cachedTokens: cached ?? null, cache,
  });
});

test.each([
  null,
  {},
  { usage: null },
  { usage: {} },
  { usage: { prompt_tokens_details: null } },
])("missing usage stays unavailable rather than becoming a measured zero", response => {
  expect(modelTokenUsage(response)).toEqual({
    promptTokens: null, completionTokens: null, totalTokens: null,
    cachedTokens: null, cache: "unavailable",
  });
});

test.each([-1, 1.5, "128", null, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
  "invalid cache or token counters are unavailable",
  value => {
    const response = { usage: { prompt_tokens: value, completion_tokens: value, total_tokens: value,
      prompt_tokens_details: { cached_tokens: value } } };

    expect(modelTokenUsage(response)).toEqual({
      promptTokens: null, completionTokens: null, totalTokens: null,
      cachedTokens: null, cache: "unavailable",
    });
  },
);

test("a real observed count-only envelope preserves totals without inventing cache accounting", () => {
  expect(modelTokenUsage({ usage: { prompt_tokens: 724, completion_tokens: 10, total_tokens: 734 },
    choices: [{ message: { content: "private output is not telemetry" } }] })).toEqual({
    promptTokens: 724, completionTokens: 10, totalTokens: 734,
    cachedTokens: null, cache: "unavailable",
  });
});
