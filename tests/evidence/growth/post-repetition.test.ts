import { expect, test } from "bun:test";
import { join } from "node:path";
import type { GrowthSnapshot } from "../../../src/growth/growth";
import { postRepetition, readPostRepetition } from "../../../src/growth/post-repetition";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-10T18:40:00+09:00"), ACCOUNT = "7001";

test("ending counts use text within the seven completed KST days", () => {
  const counts = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };
  const cases = [
    ["어떻게 만들까?", "2026-11-03T00:00:00+09:00"],
    ["다들 해 봤어?", "2026-11-09T23:59:59+09:00"],
    ["오늘은 여기까지.", "2026-11-08T22:00:00+09:00"],
    [" \n ", "2026-11-08T22:00:00+09:00"],
    ["다들 해 봤어?", "2026-11-02T23:59:59+09:00"],
    ["다들 해 봤어?", "2026-11-10T00:00:00+09:00"],
  ] as const;
  const snapshot: GrowthSnapshot = {
    version: 1, accountId: ACCOUNT, username: "eunji.owner", capturedAt: NOW, since: Date.parse(cases[4][1]),
    followers: 10, account: counts, hasMorePosts: false,
    posts: cases.map(([text, at], i) => ({ ...counts, id: String(901 + i), text, publishedAt: Date.parse(at),
      permalink: `https://www.threads.net/@eunji.owner/post/post-${i}`, audienceReplies: 0, kind: "normal", style: null, theme: "daily-life" })),
  };

  expect(postRepetition(snapshot, [], NOW)).toEqual({ posts: 3, questions: 2, readerQuestions: 1, cards: 0, topCategory: null });
});

test("an unreadable Graph checkpoint is unavailable rather than an empty sample", async () => {
  const dataDir = await createTempDir("post-repetition-");
  try {
    await Bun.write(join(dataDir, `growth-posts-${ACCOUNT}.json`), "{");

    expect(await readPostRepetition(dataDir, ACCOUNT, NOW)).toBeNull();
  } finally {
    await removeTempDir(dataDir);
  }
});
