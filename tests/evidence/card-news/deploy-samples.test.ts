import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runReview, type ReviewCliPorts } from "../../../src/review/review-cli";
import { writeAutomaticCardPreviewPolicy } from "../../../src/review/card-auto-preview";
import { saveDealBatch } from "../../../src/content/deal-source";
import { ACCOUNT, batch, temporary } from "../deals/fixture";

// A stale hook or a copied operator command cannot read a draft, render content, or reach a notification provider.
test("retired release commands fail before accessing runtime configuration or any delivery port", async () => {
  const dataDir = await temporary();
  const previous = join(dataDir, "deploy-samples-123", "previous.json");
  const bytes = JSON.stringify({ version: 1, results: null });
  await Bun.write(previous, bytes, { createPath: true });
  const calls: string[] = [];
  const forbid = (name: string) => (): never => { calls.push(name); throw new Error(name); };
  const ports: ReviewCliPorts = {
    dataDir, ambient: {}, environment: forbid("runtime"), telegramEnvironment: forbid("notifications"),
    transport: { timeoutMs: 1000, fetch: forbid("send") }, now: forbid("time"), attemptId: forbid("attempt"),
    content: forbid("content"), card: forbid("card"), deal: forbid("deal"), daily: forbid("daily"),
  };
  const release = "ghcr.io/jclee941/sns/worker@sha256:" + "a".repeat(64);
  for (const args of [
    ["deploy-samples"], ["deploy-samples", "--release", release], ["deploy-samples", "--release=" + release],
    ["generate", "--kind", "deal", "--release", release], ["card-news-tick", "--release", release],
  ]) {
    expect(await runReview(args, ports)).toEqual({ code: 1, value: { status: "error", reason: "invalid_arguments" } });
  }
  expect(calls).toEqual([]);
  expect(await readdir(dataDir)).toEqual(["deploy-samples-123"]);
  expect(await readdir(join(dataDir, "deploy-samples-123"))).toEqual(["previous.json"]);
  expect(await Bun.file(previous).text()).toBe(bytes);
});

test("a batch or a generation flag alone cannot send unattended previews for any content kind", async () => {
  const dataDir = await temporary(), calls: string[] = [];
  const now = new Date("2026-11-23T21:15:00+09:00");
  const at = now.toISOString();
  const b = batch(ACCOUNT.id, { batchId: "deal-2026-11-23-1", observedAt: at });
  await saveDealBatch(dataDir, { ...b, products: b.products.map(p => ({ ...p, observedAt: at })) });
  await writeAutomaticCardPreviewPolicy(dataDir, ACCOUNT, false, false, false, false, false);
  const refuse = (key: string) => (): never => { calls.push(key); throw new Error(key); };
  const ports: ReviewCliPorts = {
    dataDir, now: () => now, attemptId: refuse("attempt"), ambient: {
      SNS_CARD_AUTO_PUBLISH: "true", SNS_DEAL_AUTO_PUBLISH: "true", SNS_DAILY_AUTO_PUBLISH: "true",
      SNS_WEBTOON_AUTO_PUBLISH: "true", SNS_TEXT_STORY_AUTO_PUBLISH: "true", SNS_DEAL_LANE_MARKER: join(dataDir, "lane"),
    },
    environment: async () => ({
      SNS_OPERATION_MODE: "review", SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_REVIEW_OWNER_ID: "555", SNS_REVIEW_CHAT_ID: "-123",
      SNS_CARD_REVIEW_THREAD_ID: "42", SNS_CARD_NEWS_ENABLED: "true", SNS_CARD_AUTO_DAILY: "true",
      SNS_DEAL_ENABLED: "true", SNS_DEAL_DAILY: "true", SNS_DAILY_LIFE: "true", SNS_WEBTOON: "true", SNS_TEXT_STORY: "true",
    }),
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz",
      SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot", SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5" }),
    transport: { timeoutMs: 1000, fetch: refuse("send") }, content: refuse("content"), card: refuse("card"),
    deal: refuse("deal"), daily: refuse("daily"), textStory: refuse("story"), webtoon: refuse("webtoon"),
  };
  for (const tick of ["daily-tick", "webtoon-tick", "story-tick", "deal-tick", "card-news-tick"]) {
    expect((await runReview([tick], ports)).value.status).toBe("no_action");
  }
  expect(calls).toEqual([]);
});
