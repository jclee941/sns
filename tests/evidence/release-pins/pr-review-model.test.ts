import { expect, test } from "bun:test";
import { DEFAULT_PR_REVIEW_MODEL } from "../../../src/config/models";
import { llmApiKey, llmBaseUrl, readSseContent, reviewModel } from "../../../scripts/ci/pr-review.mjs";

test("pr-review resolves DEFAULT_PR_REVIEW_MODEL from the registry and honors REVIEW_MODEL override", async () => {
  expect(await reviewModel({})).toBe(DEFAULT_PR_REVIEW_MODEL);
  expect(await reviewModel({ REVIEW_MODEL: "" })).toBe(DEFAULT_PR_REVIEW_MODEL);
  expect(await reviewModel({ REVIEW_MODEL: "custom-review-model" })).toBe("custom-review-model");
});

test("pr-review prefers LLM_* credentials, falls back to CPA_*, and strips trailing slashes", () => {
  expect(llmApiKey({ LLM_API_KEY: "llm-key", CPA_API_KEY: "cpa-key" })).toBe("llm-key");
  expect(llmApiKey({ LLM_API_KEY: "", CPA_API_KEY: "cpa-key" })).toBe("cpa-key");
  expect(llmApiKey({})).toBe("");
  expect(llmBaseUrl({ LLM_BASE_URL: "https://llm.invalid/v1///", CPA_BASE_URL: "https://cpa.invalid/v1/" })).toBe("https://llm.invalid/v1");
  expect(llmBaseUrl({ LLM_BASE_URL: "", CPA_BASE_URL: "https://cpa.invalid/v1/" })).toBe("https://cpa.invalid/v1");
  expect(llmBaseUrl({})).toBe("");
});

test("pr-review SSE decoder trims CRLF [DONE] sentinel and joins chunked deltas", async () => {
  const payload = [
    'data: {"choices":[{"delta":{"content":"문제 "}}]}\r\n\r\n',
    'data: {"choices":[{"delta":{"content":"없음"}}]}\r\n\r\n',
    "data: [DONE]\r\n\r\n",
  ].join("");
  const stream = new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode(payload);
      controller.enqueue(bytes.subarray(0, 20));
      controller.enqueue(bytes.subarray(20));
      controller.close();
    },
  });
  expect(await readSseContent(stream)).toBe("문제 없음");
});
