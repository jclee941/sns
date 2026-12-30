import { expect, test } from "bun:test";
import { DEFAULT_PR_REVIEW_MODEL } from "../../../src/config/models";
import { buildDiff, llmApiKey, llmBaseUrl, readSseContent, reviewModel, userMessage } from "../../../scripts/ci/pr-review.mjs";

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

test("pr-review buildDiff and userMessage include full changed-files inventory including excluded lockfiles", () => {
  const gitCalls: string[][] = [];
  const fakeGit = (args: string[]) => {
    gitCalls.push(args);
    if (args.includes("--name-status")) {
      return "M\tcloudflare/bun.lock\nM\tcloudflare/package.json\nM\tsrc/runtime/scheduler.ts\n";
    }
    return "diff --git a/cloudflare/package.json b/cloudflare/package.json\n+  \"wrangler\": \"4.177.0\"\n";
  };
  const diff = buildDiff({ BASE_SHA: "aaa1111", HEAD_SHA: "bbb2222" }, fakeGit);
  expect(gitCalls[0]).toEqual(["diff", "--name-status", "aaa1111...bbb2222"]);
  expect(gitCalls[1]?.slice(0, 4)).toEqual(["diff", "--unified=3", "aaa1111...bbb2222", "--"]);
  expect(gitCalls[1]).toContain(":(exclude)*.lock");
  expect(diff.changedFiles).toContain("M\tcloudflare/bun.lock");

  const prompt = userMessage(diff, { PR_TITLE: "test pr", PR_BODY: "body" }, "agents-doc");
  const changedHeader = "--- CHANGED FILES (includes lockfiles/digests omitted from diff text) ---";
  const diffHeader = "--- DIFF (complete) ---";
  expect(prompt).toContain(changedHeader);
  expect(prompt).toContain("M\tcloudflare/bun.lock");
  expect(prompt.indexOf(changedHeader)).toBeLessThan(prompt.indexOf(diffHeader));

  // Oversize --name-status output is bounded cleanly.
  const huge = buildDiff({ BASE_SHA: "a", HEAD_SHA: "b" }, args =>
    args.includes("--name-status") ? "M\tfile.ts\n".repeat(4_000) : "diff",
  );
  expect(huge.changedFiles).toEndWith("\n... (truncated)");
});
