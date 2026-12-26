import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { AUTOFIX_MODEL } from "../../../src/config/models";
import { propose, relatedTests, sourceContext } from "../../../src/runtime/error-issues-autofix-cli";
import { publicFinding } from "../../../src/runtime/error-issues";
import { expectStrictChat } from "../shared/chat-format";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => removeTempDir(p))); });
test("the streamed maintenance proposal requires strict JSON even across multiple deltas", async () => {
  const previous = process.env.CPA_API_KEY;
  process.env.CPA_API_KEY = "fixture";
  const stream = (...parts: string[]) => new Response(parts.map(content =>
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`).join("") + "data: [DONE]\n\n");
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
    const body: unknown = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ stream: true, model: AUTOFIX_MODEL });
    expectStrictChat(body, "error_issue_autofix", { diff: { maxLength: 125_000 } });
    return transport.mock.calls.length === 1 ? stream('{"di', 'ff":"NO_DIFF"}') : stream("NO_DIFF");
  }, { preconnect: () => undefined }));
  try {
    const finding = publicFinding({ kind: "stale_outcome", id: "fixture", detail: "comments: stale" });
    expect(await propose(finding, new Map(), 1)).toBe("NO_DIFF");
    await expect(propose(finding, new Map(), 1)).rejects.toMatchObject({ reason: "invalid_json" });
  } finally {
    transport.mockRestore();
    if (previous === undefined) delete process.env.CPA_API_KEY;
    else process.env.CPA_API_KEY = previous;
  }
});
test("autofix prefers LLM_* over CPA_* and strips trailing slashes from the base URL", async () => {
  const saved = {
    LLM_API_KEY: process.env.LLM_API_KEY,
    LLM_BASE_URL: process.env.LLM_BASE_URL,
    CPA_API_KEY: process.env.CPA_API_KEY,
    CPA_BASE_URL: process.env.CPA_BASE_URL,
  };
  const seen: { url: string; auth: string | null }[] = [];
  const transport = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (url: unknown, init?: RequestInit) => {
    seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
    return new Response('data: {"choices":[{"delta":{"content":"{\\"diff\\":\\"NO_DIFF\\"}"}}]}\n\ndata: [DONE]\n\n');
  }, { preconnect: () => undefined }));
  try {
    const finding = publicFinding({ kind: "stale_outcome", id: "fixture", detail: "comments: stale" });
    process.env.LLM_API_KEY = "llm-key";
    process.env.LLM_BASE_URL = "https://llm.invalid/v1///";
    process.env.CPA_API_KEY = "cpa-key";
    process.env.CPA_BASE_URL = "https://cpa.invalid/v1/";
    expect(await propose(finding, new Map(), 1)).toBe("NO_DIFF");

    delete process.env.LLM_API_KEY;
    delete process.env.LLM_BASE_URL;
    expect(await propose(finding, new Map(), 1)).toBe("NO_DIFF");
    expect(seen).toEqual([
      { url: "https://llm.invalid/v1/chat/completions", auth: "Bearer llm-key" },
      { url: "https://cpa.invalid/v1/chat/completions", auth: "Bearer cpa-key" },
    ]);
  } finally {
    transport.mockRestore();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
async function fixture() {
  const root = await createTempDir("sns-autofix-context-"); roots.push(root);
  const put = async (path: string, text: string) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  await put("src/runtime/health.ts", 'import { value } from "./helper";\nexport const health = value;');
  await put("src/runtime/helper.ts", "export const value = 1;");
  await put("src/runtime/job-outcomes.ts", "export {};");
  await put("src/runtime/scheduler.ts", "export {};");
  await put("src/runtime/publish-queue-cli.ts", 'throw new Error("queue wrapper must never execute");');
  await put("src/engagement/reciprocity-cli.ts", 'throw new Error("source must never execute");');
  await put("scripts/release/suites-excluded.txt", "./tests/evidence/excluded/old.test.ts\n./tests/evidence/browser/live.test.ts\n");
  return { root, put };
}
test("source context follows only static imports from the job table and never executes collected files", async () => {
  const { root, put } = await fixture();
  await put("private.env", "SECRET_VALUE");
  const files = await sourceContext(root, publicFinding({ kind: "stale_outcome", id: "private.env", detail: "comments: stale" }));
  expect(files.has("src/runtime/helper.ts")).toBe(true);
  expect(files.has("src/engagement/reciprocity-cli.ts")).toBe(true);
  expect(files.has("src/runtime/publish-queue-cli.ts")).toBe(true);
  expect([...files.values()].join("\n")).not.toContain("SECRET_VALUE");
});
test("related suites follow transitive imports, preserve baseline tests, and exclude browser and operational files", async () => {
  const { root, put } = await fixture();
  const related = 'import "../../../src/runtime/health";';
  await put("tests/evidence/related/indirect.test.ts", related);
  await put("tests/evidence/unrelated/other.test.ts", "export {};");
  await put("tests/evidence/health-watchdog/baseline.test.ts", "export {};");
  await put("tests/evidence/scheduler/baseline.test.ts", "export {};");
  await put("tests/evidence/browser/live.test.ts", related);
  await put("tests/evidence/excluded/old.test.ts", related);
  await put("tests/evidence/related/operate.ts", related);
  expect(await relatedTests(root, ["src/runtime/helper.ts"])).toEqual([
    "./tests/evidence/health-watchdog/baseline.test.ts", "./tests/evidence/related/indirect.test.ts", "./tests/evidence/scheduler/baseline.test.ts",
  ]);
});
