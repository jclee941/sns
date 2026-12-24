import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CARD_COVER_HOOKS, cardCoverHook, generateCardNews } from "../../../src/content/card-news";
import { CARD_CANDIDATE_TICK_MS, cardCandidateValid, cardPublicationDay } from "../../../src/content/card-news-policy";
import { cardPerformance } from "../../../src/growth/card-performance";
import type { GrowthPost, GrowthSnapshot } from "../../../src/growth/growth";
import { BACKGROUND, cardClock, cpaImageResponse, syntheticBackground } from "./fixture";
import { ARTICLE_BODIES, ARTICLE_PORTS, CULTURE_ITEM, NEWS_NOW, NEWS_SELECTION, articleResponse, rss } from "./trends-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000, ID = "70007", directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await removeTempDir(dir); });

test("the cover hook defaults to a concrete story-specific question while keeping preset support for respectful stories", () => {
  expect(cardCoverHook("2026-11-12")).toBe("specific_question");
  const days = ["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"].map(cardCoverHook);
  expect(new Set(days)).toEqual(new Set(["specific_question"]));
  expect(CARD_COVER_HOOKS).toEqual(["specific_question", "preset_question"]);
  expect(cardCoverHook(cardPublicationDay(Date.parse("2026-11-12T23:30:00Z")))).toBe("specific_question");
});

async function generate(now: number, xml = CULTURE_ITEM) {
  const inputs: Record<string, unknown>[] = [];
  let images = 0;
  const card = await generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
    timing: cardClock(now), trends: { now: () => now, fetch: async () => new Response(rss(xml)) },
    articles: { fetch: async request => articleResponse(ARTICLE_BODIES[new URL(request.url).pathname as keyof typeof ARTICLE_BODIES]) },
    judgeBackground: async () => ({ relevant: true }),
    complete: async messages => {
      const input = JSON.parse(String(messages[1]!.content));
      inputs.push(input);
      return { ...structuredClone(NEWS_SELECTION), topic: input.topic };
    },
    photo: { apiKey: "fixture", now: () => new Date(now), readFile: async () => BACKGROUND, fetch: async () => cpaImageResponse(images++) },
    render: async copy => copy.slides.map((_, index) => syntheticBackground(index + 40)), report() {},
  });
  return { card, inputs };
}

test("a casual news card asks for and returns the cover hook of its KST publication day", async () => {
  for (const now of [NEWS_NOW, NEWS_NOW + DAY]) {
    const expected = cardCoverHook(cardPublicationDay(now));
    const { card, inputs } = await generate(now);
    expect(card.coverHook).toBe(expected);
    expect(inputs[0]!.coverQuestion).toBe(expected === "specific_question" ? "specific" : "preset");
  }
});

test("respectful stories always request a preset question", async () => {
  for (const now of [NEWS_NOW, NEWS_NOW + DAY]) {
    const inputs: Record<string, unknown>[] = [];
    await expect(generateCardNews({ apiKey: "fixture", fontPath: "/unused" }, [], {
      timing: cardClock(now), trends: { now: () => now, fetch: async () => new Response(rss(CULTURE_ITEM.replaceAll("가을극장", "화재 소식"))) },
      articles: ARTICLE_PORTS,
      complete: async messages => { inputs.push(JSON.parse(String(messages[1]!.content))); return { skip: "insufficient_facts" }; },
      photo: { apiKey: "fixture", now: () => new Date(now), fetch: async () => { throw new Error("no photo"); },
        readFile: async () => { throw new Error("no photo"); } },
      render: async () => { throw new Error("no render"); }, report() {},
    })).rejects.toMatchObject({ reason: "no_qualifying_topic" });
    expect(inputs.map(input => input.coverQuestion)).toEqual(["preset"]);
  }
});

const createdAt = new Date(NEWS_NOW).toISOString();
const candidate = (extra: Record<string, unknown>) => ({ day: cardPublicationDay(NEWS_NOW), number: 1, total: 1,
  tick: Math.floor(NEWS_NOW / CARD_CANDIDATE_TICK_MS), articles: [], category: "culture", hard: false, ...extra });

test("stored candidates with and without a cover hook both remain valid", () => {
  expect(cardCandidateValid(candidate({}), createdAt)).toBe(true);
  expect(cardCandidateValid(candidate({ coverHook: "preset_question" }), createdAt)).toBe(true);
});

test("card performance groups Graph counts by cover hook and leaves out cards without one", async () => {
  const dir = await createTempDir("card-cover-hook-");
  directories.push(dir);
  await mkdir(join(dir, "drafts"));
  const hooks = ["specific_question", "specific_question", "preset_question", undefined, "unknown_hook"] as const;
  const posts: GrowthPost[] = hooks.map((_, index) => ({
    id: `20${index}`, text: "카드 소식", permalink: `https://www.threads.com/@fixture/post/20${index}`, publishedAt: NEWS_NOW - 2 * DAY,
    kind: "normal", style: null, theme: "card-news", views: 100 * (index + 1), likes: index + 1, replies: 0,
    audienceReplies: index, reposts: 1, quotes: 0,
  }));
  for (const [index, post] of posts.entries()) await writeFile(join(dir, "drafts", `${post.id}.json`), JSON.stringify({
    id: post.id, kind: "normal", normalTheme: "card-news", mainId: post.id, mainPermalink: post.permalink, status: "published",
    createdAt, ownerReview: { account: { namespace: "app", id: ID, username: "fixture" } },
    cardCandidate: candidate(hooks[index] === undefined ? {} : { coverHook: hooks[index] }),
  }));
  const snapshot: GrowthSnapshot = { version: 1, accountId: ID, username: "fixture", capturedAt: NEWS_NOW, since: NEWS_NOW - 7 * DAY,
    followers: 1, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts, hasMorePosts: false };
  const result = await cardPerformance(snapshot, dir);
  expect(result.categories).toEqual([{ category: "culture", posts: 5, views: 1500, likes: 15, replies: 10, reposts: 5 }]);
  expect(result.coverHooks).toEqual([
    { coverHook: "preset_question", posts: 1, views: 300, likes: 3, replies: 2, reposts: 1 },
    { coverHook: "specific_question", posts: 2, views: 300, likes: 3, replies: 1, reposts: 2 },
  ]);
});
