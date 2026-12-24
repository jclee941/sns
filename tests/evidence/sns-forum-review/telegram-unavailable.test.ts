import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import type { ButtonCliPorts } from "../../../src/review/review-buttons-cli";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const T0 = Date.parse("2026-11-25T03:00:00Z");
const ACCOUNT = { id: "111", username: "demo_acct", browserUserId: "222" } as const;
const BOT = "SnsReviewFixtureBot", TOKEN = `1234567:${"t".repeat(32)}`, BODY = "PROVIDER_BODY_DO_NOT_EXPOSE";
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTempDir(root); });

type Reply = { readonly status: number; readonly body: unknown } | "drop";
async function world(replies: Readonly<Record<string, Reply>>) {
  const root = await createTempDir("sns-telegram-unavailable-");
  roots.push(root);
  const state = join(root, "state");
  await mkdir(state);
  const offsetPath = join(state, "review-buttons-offset.json");
  await writeFile(offsetPath, JSON.stringify({ version: 1, offset: 7002 }));
  const clock = { now: T0 };
  const calls: string[] = [];
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji,
    envPath: join(root, "runtime.env"), dataDir: root, cdpUrl: "http://fixture-browser:9223" } };
  const ports: ButtonCliPorts = {
    processEnv: { SNS_ENV_PATH: paths.eunji.envPath, SNS_DATA_DIR: root, SNS_CDP_URL: paths.eunji.cdpUrl }, paths,
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_REVIEW_OWNER_ID: "1001", SNS_REVIEW_CHAT_ID: "-1005555555", SNS_REVIEW_THREAD_ID: "5" }),
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: TOKEN, SNS_TELEGRAM_BOT_USERNAME: BOT,
      SNS_REVIEW_CHAT_ID: "-1005555555", SNS_REVIEW_THREAD_ID: "5", SNS_REVIEW_BOT_DEDICATED: "true" }),
    now: () => clock.now, offsetPath, stdin: async () => "",
    transport: { timeoutMs: 1000, fetch: async url => {
      const method = new URL(url).pathname.split("/").pop() ?? "";
      calls.push(method);
      const reply = replies[method];
      if (reply === "drop") throw new TypeError(`fetch failed for ${url}`);
      if (reply) return Response.json(reply.body, { status: reply.status });
      return Response.json({ ok: true, result: method === "getMe" ? { id: 9999, is_bot: true, username: BOT } : [] });
    } },
  };
  return { ports, calls, clock, offsetPath };
}
const limited = (seconds: number): Reply => ({ status: 429, body: { ok: false, description: BODY, parameters: { retry_after: seconds } } });
const exists = (path: string) => stat(path).then(() => true, () => false);

test("a getMe 429 records stage and retry time, and no run calls Telegram before it", async () => {
  const w = await world({ getMe: limited(30) });

  const first = await runReviewButtons(["poll"], w.ports);
  expect(first).toMatchObject({ code: 1, value: { status: "telegram_unavailable", stage: "getMe",
    cause: { class: "rate_limited", retryAt: T0 + 30_000 } } });
  expect(w.calls).toEqual(["getMe"]);

  w.clock.now = T0 + 29_000;
  expect(await runReviewButtons(["poll"], w.ports)).toEqual({ code: 75, value: { status: "telegram_wait", retryAt: T0 + 30_000 } });
  expect(w.calls).toEqual(["getMe"]);

  w.clock.now = T0 + 30_000;
  const fetchAfter = await runReviewButtons(["poll"], { ...w.ports, transport: { ...w.ports.transport, fetch: async url => {
    w.calls.push(new URL(url).pathname.split("/").pop() ?? "");
    return Response.json({ ok: true, result: new URL(url).pathname.endsWith("getMe") ? { id: 9999, is_bot: true, username: BOT } : [] });
  } } });
  expect(fetchAfter).toMatchObject({ code: 0, value: { status: "polled", offset: 7002 } });
  expect(w.calls).toEqual(["getMe", "getMe", "getUpdates"]);
});

test("a getMe 401 is recorded as unauthorized and sets no retry time", async () => {
  const w = await world({ getMe: { status: 401, body: { ok: false, description: BODY } } });

  const result = await runReviewButtons(["poll"], w.ports);

  expect(result).toMatchObject({ code: 1, value: { status: "telegram_unavailable", stage: "getMe", cause: { class: "unauthorized" } } });
  expect(await exists(w.offsetPath + ".retry")).toBe(false);
  w.clock.now = T0 + 1000;
  await runReviewButtons(["poll"], w.ports);
  expect(w.calls).toEqual(["getMe", "getMe"]);
});

test("a getUpdates 429 keeps the cursor, records its stage and holds the next run", async () => {
  const w = await world({ getUpdates: limited(120) });

  const result = await runReviewButtons(["poll"], w.ports);

  expect(result).toMatchObject({ code: 1, value: { status: "telegram_unavailable", stage: "getUpdates",
    cause: { class: "rate_limited", retryAt: T0 + 120_000 } } });
  expect(JSON.parse(await readFile(w.offsetPath, "utf8"))).toMatchObject({ version: 3, offset: 7002, botId: "9999" });
  w.clock.now = T0 + 119_000;
  expect((await runReviewButtons(["poll"], w.ports)).code).toBe(75);
  expect(w.calls).toEqual(["getMe", "getUpdates"]);
});

test("transport and server failures get their own classes and never leak the token, URL or body", async () => {
  const dropped = await world({ getMe: "drop" });
  const serverError = await world({ getMe: { status: 502, body: { ok: false, description: BODY } } });

  const a = await runReviewButtons(["poll"], dropped.ports);
  const b = await runReviewButtons(["poll"], serverError.ports);

  expect(a.value).toMatchObject({ stage: "getMe", cause: { class: "transport" } });
  expect(b.value).toMatchObject({ stage: "getMe", cause: { class: "server" } });
  for (const text of [JSON.stringify(a), JSON.stringify(b)]) {
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("api.telegram.org");
    expect(text).not.toContain(BODY);
  }
});
