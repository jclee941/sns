import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { PERSONAS } from "../../../src/config/personas";
import { runReview, type ReviewCliPorts } from "../../../src/review/review-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const env = {
  SNS_OPERATION_MODE: "review", SNS_PERSONA: "eunji", THREADS_USERNAME: PERSONAS.eunji.username,
  THREADS_USER_ID: "7234", SNS_BROWSER_ACCOUNT_ID: "8291", SNS_CARD_NEWS_ENABLED: "true",
  SNS_DAILY_LIFE: "false", SNS_DAILY_AUTO_PUBLISH: "false",
};
const unexpected = (): never => { throw new Error("unexpected side effect"); };
function ports(dataDir: string, overrides: Record<string, string> = {}): ReviewCliPorts {
  return {
    dataDir, ambient: {}, environment: async () => ({ ...env, ...overrides }), telegramEnvironment: unexpected,
    transport: { timeoutMs: 1, fetch: unexpected }, content: unexpected, now: unexpected, attemptId: unexpected,
    story: async ({ topic }) => ({ main: topic ?? "자유 주제", inspiration: "persona" }),
  };
}

test("story-preview returns a private fiction sample on a paused card-only worker without creating drafts or contacting Telegram", async () => {
  const dir = await createTempDir("sns-story-preview-");
  try {
    for (const [args, expected] of [[[], "자유 주제"], [["--topic", "  점심 내기  "], "점심 내기"]] as const) {
      expect(await runReview(["story-preview", ...args], ports(dir))).toEqual({
        code: 0, value: { status: "previewed", kind: "fiction", main: expected, inspiration: "persona" },
      });
    }
    expect(await readdir(dir)).toEqual([]);
  } finally { await removeTempDir(dir); }
});

test("story-preview requires Eunji's bound review account and only accepts an optional topic", async () => {
  const refusals = [
    { args: [], config: { SNS_OPERATION_MODE: "legacy-public" }, reason: "review_mode_required" },
    { args: [], config: { SNS_PERSONA: "jieun", THREADS_USERNAME: "other", SNS_JIEUN_THREADS_USERNAME: "other" }, reason: "review_mode_required" },
    { args: [], config: { THREADS_USERNAME: "other" }, reason: "account_mismatch" },
    { args: ["--topic", "  "], config: {}, reason: "invalid_arguments" },
    { args: ["--topic", "야근\n회의"], config: {}, reason: "invalid_arguments" },
    { args: ["--topic", "가".repeat(161)], config: {}, reason: "invalid_arguments" },
    { args: ["--kind", "daily-life"], config: {}, reason: "invalid_arguments" },
  ] as const;
  for (const { args, config, reason } of refusals) {
    expect(await runReview(["story-preview", ...args], { ...ports("/unused", config), story: unexpected }))
      .toEqual({ code: 1, value: { status: "error", reason } });
  }
});
