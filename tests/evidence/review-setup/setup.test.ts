import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readEnv } from "../../../src/config/env";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { runReviewSetup } from "../../../src/review/review-setup-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTempDir(root); });
const token = "123456:abcdefghijklmnopqrstuvwxyz123456";
async function fixture(overrides: Record<string, string> = {}, botUsername = "records_bot") {
  const root = await createTempDir("review-setup-");
  roots.push(root);
  const envPath = join(root, "runtime.env"), botPath = join(root, "source.env"), dataDir = join(root, "data");
  const runtime = { SNS_PERSONA: "eunji", SNS_ACCOUNT_NAMESPACE: "app", THREADS_USER_ID: "123",
    THREADS_USERNAME: "demo_acct", SNS_BROWSER_ACCOUNT_ID: "456", SNS_THREADS_TRANSPORT: "web-api",
    SNS_REVIEW_OWNER_ID: "789", SNS_REVIEW_CHAT_ID: "-1234", SNS_REVIEW_THREAD_ID: "2",
    SNS_OPERATION_MODE: "review", SNS_EUNJI_AUTO_POSTS_ENABLED: "false", CLIPROXY_API_KEY: "model-secret",
    SNS_LLM_MODEL: "writer", SNS_POST_LLM_MODEL: "post-writer", SNS_WRITES_PAUSED_REASON: "provider-hold", THREADS_ACCESS_TOKEN: "threads-secret",
    THREADS_APP_SECRET: "app-secret", SNS_WEB_SESSION_PATH: "private-session", ...overrides };
  const text = (value: Record<string, string>) => Object.entries(value).map(([k, v]) => `${k}=${v}\n`).join("");
  const runtimeText = text(runtime), botText = text({ SNS_TELEGRAM_BOT_TOKEN: token, SNS_TELEGRAM_BOT_USERNAME: botUsername });
  await writeFile(envPath, runtimeText);
  await writeFile(botPath, botText);
  const calls: string[] = [];
  const ports = { environment: readEnv, botPath, processEnv: { SNS_ENV_PATH: envPath, SNS_DATA_DIR: dataDir },
    paths: { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji, envPath, dataDir } },
    transport: { timeoutMs: 1000, fetch: async (url: string) => {
      const method = url.slice(url.lastIndexOf("/") + 1);
      calls.push(method);
      const result = method === "getMe" ? { is_bot: true, username: "records_bot" } :
        { id: -1234, type: "supergroup", is_forum: true };
      return Response.json({ ok: true, result });
    } } };
  return { root, envPath, botPath, runtimeText, botText, ports, calls };
}

test("plan verifies the source bot without creating output", async () => {
  const f = await fixture();
  const result = await runReviewSetup(["plan"], f.ports);
  expect(result.code).toBe(0);
  expect(result.value.status).toBe("planned");
  expect(f.calls).toEqual(["getMe", "getChat"]);
  expect(await Bun.file(join(f.root, "review-telegram.env")).exists()).toBe(false);
  expect(await Bun.file(join(f.root, "review-posts.enabled")).exists()).toBe(false);
});

test("configuration isolates credentials and preserves authoritative inputs and cursor", async () => {
  const f = await fixture();
  const cursor = join(f.root, "review-buttons", "cursor.json");
  await mkdir(join(f.root, "review-buttons"));
  await writeFile(cursor, "cursor-bytes");
  const result = await runReviewSetup(["configure"], f.ports);
  expect(result.code).toBe(0);
  const generation = await readEnv(join(f.root, "review-generation", "runtime.env"));
  const buttons = await readEnv(join(f.root, "review-buttons", "runtime.env"));
  const bot = await readEnv(join(f.root, "review-telegram.env"));
  expect(generation["CLIPROXY_API_KEY"]).toBe("model-secret");
  expect(generation["SNS_LLM_MODEL"]).toBe("writer");
  expect(generation["SNS_POST_LLM_MODEL"]).toBe("post-writer");
  expect(buttons["CLIPROXY_API_KEY"]).toBeUndefined();
  expect(buttons["SNS_POST_LLM_MODEL"]).toBeUndefined();
  for (const view of [generation, buttons]) {
    expect(view["THREADS_ACCESS_TOKEN"]).toBeUndefined();
    expect(view["THREADS_APP_SECRET"]).toBeUndefined();
    expect(view["SNS_WEB_SESSION_PATH"]).toBeUndefined();
    expect(view["SNS_WRITES_PAUSED_REASON"]).toBe("provider-hold");
  }
  expect(bot).toEqual({ SNS_TELEGRAM_BOT_TOKEN: token, SNS_TELEGRAM_BOT_USERNAME: "records_bot",
    SNS_REVIEW_CHAT_ID: "-1234", SNS_REVIEW_THREAD_ID: "2", SNS_REVIEW_BOT_DEDICATED: "true" });
  for (const path of ["review-generation/runtime.env", "review-buttons/runtime.env", "review-telegram.env"]) {
    expect((await stat(join(f.root, path))).mode & 0o777).toBe(0o600);
  }
  for (const path of ["review-generation", "review-buttons"]) expect((await stat(join(f.root, path))).mode & 0o777).toBe(0o700);
  expect(await readFile(f.envPath, "utf8")).toBe(f.runtimeText);
  expect(await readFile(f.botPath, "utf8")).toBe(f.botText);
  expect(await readFile(cursor, "utf8")).toBe("cursor-bytes");
  expect(await Bun.file(join(f.root, "review-posts.enabled")).exists()).toBe(false);
});

test("enable marker appears only after all configuration writes succeed", async () => {
  const f = await fixture();
  await mkdir(join(f.root, "review-telegram.env"));
  expect((await runReviewSetup(["configure", "--enable"], f.ports)).code).toBe(1);
  expect(await Bun.file(join(f.root, "review-posts.enabled")).exists()).toBe(false);
  await rm(join(f.root, "review-telegram.env"), { recursive: true });
  const result = await runReviewSetup(["configure", "--enable"], f.ports);
  expect(result.code).toBe(0);
  expect(result.value.enabled).toBe(true);
  expect(await Bun.file(join(f.root, "review-posts.enabled")).exists()).toBe(true);
});

test.each([false, true])("retains the records-bot cursor when a destination already exists: %s", async destinationExists => {
  const f = await fixture();
  const filename = "review-buttons-sns-records-offset.json";
  const source = join(f.root, filename), destination = join(f.root, "review-buttons", filename);
  const previous = '{"version":1,"offset":41}\n', current = '{"version":1,"offset":83}\n';
  await writeFile(source, previous);
  if (destinationExists) {
    await mkdir(join(f.root, "review-buttons"));
    await writeFile(destination, current);
  }
  const result = await runReviewSetup(["configure"], f.ports);
  expect(result.code).toBe(0);
  expect(await readFile(source, "utf8")).toBe(previous);
  expect(await readFile(destination, "utf8")).toBe(destinationExists ? current : previous);
});

test("invalid inputs cannot enable review", async () => {
  const invalid: readonly Record<string, string>[] = [
    { SNS_OPERATION_MODE: "legacy-public" }, { SNS_EUNJI_AUTO_POSTS_ENABLED: "true" },
    { CLIPROXY_API_KEY: "" }, { THREADS_USERNAME: "wrong" }, { SNS_THREADS_TRANSPORT: "browser" },
  ];
  for (const overrides of invalid) {
    const f = await fixture(overrides);
    expect((await runReviewSetup(["configure", "--enable"], f.ports)).code).toBe(1);
    expect(await Bun.file(join(f.root, "review-posts.enabled")).exists()).toBe(false);
  }
  const f = await fixture({}, "different_bot");
  expect((await runReviewSetup(["configure", "--enable"], f.ports)).code).toBe(1);
  expect((await runReviewSetup(["plan", "--enable"], f.ports)).code).toBe(1);
  expect(await Bun.file(join(f.root, "review-posts.enabled")).exists()).toBe(false);
});
