import { expect, test } from "bun:test";
import { JOBS } from "../../../src/runtime/scheduler";
import { runReview } from "../../../src/review/review-cli";
import { cardWorld } from "./review-fixture";
import { readEnv } from "../../../src/config/env";
import { CardNewsError } from "../../../src/content/card-news";

test("request scheduler polls every minute under the existing generation lock", () => {
  expect(JOBS["card-news"].schedule).toBe("* * * * *");
  expect(JOBS["card-news"].argv).toContain("/state/review-generation.lock");
  expect(JOBS["card-news"].argv.slice(-2)).toEqual(["src/review/review-cli.ts", "card-news-tick"]);
});
test("trusted opt-in is required and ambient enablement cannot grant it", async () => {
  const world = await cardWorld(false);
  const env = await readEnv(world.envPath);
  delete env.SNS_CARD_NEWS_ENABLED;
  let calls = 0;
  const result = await runReview(["generate", "--kind", "card-news"], {
    dataDir: world.dataDir, ambient: { SNS_CARD_NEWS_ENABLED: "true" }, environment: async () => env,
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
      SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "42" }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("disabled"); } },
    content: () => { throw new Error("ordinary generator forbidden"); },
    now: () => new Date(world.clock.now), attemptId: () => "disabled", card: async () => { calls++; throw new Error("disabled"); },
  });
  expect(result.value).toMatchObject({ status: "error", reason: "review_mode_required" });
  expect(calls).toBe(0);
});
test("scheduled generation forwards the configured background budget without changing its approval policy", async () => {
  const world = await cardWorld(false), env = await readEnv(world.envPath);
  env.CLIPROXY_API_KEY = "fixture";
  env.SNS_CARD_FONT_PATH = "/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf";
  env.SNS_CARD_SERIF_FONT_PATH = "/model/eunji-serif.ttf";
  env.SNS_CARD_IMAGE_MODEL = "gpt-image-2.5-flare";
  env.SNS_CARD_BACKGROUND_BUDGET_MS = "1800000";
  let seen: number | undefined;
  const result = await runReview(["generate", "--kind", "card-news"], {
    dataDir: world.dataDir, ambient: {}, environment: async () => env,
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
      SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5" }),
    transport: { timeoutMs: 1000, fetch: async url => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      throw new Error("must not send a preview");
    } },
    content: () => { throw new Error("must not generate ordinary posts"); },
    now: () => new Date(world.clock.now + 86_400_000), attemptId: () => "budget-fixture",
    card: async config => {
      seen = config.backgroundBudgetMs;
      expect(config.serifFontPath).toBe("/model/eunji-serif.ttf");
      expect(config.imageModel).toBe("gpt-image-2.5-flare");
      expect(config.accountHandle).toBe(world.draft.ownerReview!.account.username);
      throw new CardNewsError("no_qualifying_topic");
    },
  });
  expect(result.value).toEqual({ status: "no_action", reason: "no_qualifying_topic",
    detail: { step: "topic_selection", elapsedMs: 0 } });
  expect(seen).toBe(1_800_000);
});
