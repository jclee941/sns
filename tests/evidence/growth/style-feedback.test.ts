import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateCardNews } from "../../../src/content/card-news";
import { newsCopyMessages, publicDataMessages } from "../../../src/content/card-news-prompts";
import { DEAL_THEME } from "../../../src/content/deal-source";
import { writeStory } from "../../../src/content/story";
import { TEXT_STORY_THEME } from "../../../src/content/story-policy";
import {
  classifyQuestionForm,
  extractCardCaptionStyle,
  extractDealCaptionStyle,
  extractStoryStyle,
} from "../../../src/content/style-profile";
import { generateTextStory } from "../../../src/content/text-story";
import { GrowthDataError, type GrowthPost, type GrowthSnapshot } from "../../../src/growth/growth";
import { EMPTY_STYLE_FEEDBACK, readStyleFeedback, styleFeedbackFromSnapshot } from "../../../src/growth/style-feedback";
import { BACKGROUND, cardClock, cpaImageResponse } from "../card-news/fixture";
import { ARTICLE_PORTS, NEWS_NOW, NEWS_SELECTION, RSS, TREND } from "../card-news/trends-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const DAY = 86_400_000;
const ID = "70007";
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

const post = (id: string, overrides: Partial<GrowthPost> = {}): GrowthPost => ({
  id,
  text: "버스에서 내릴 정거장 착각해서 두 정거장 먼저 내렸는데 알고 보니 종점이었어 ㅋㅋ",
  permalink: `https://www.threads.com/@fixture/post/${id}`,
  publishedAt: NEWS_NOW - 2 * DAY,
  kind: "normal",
  style: null,
  theme: TEXT_STORY_THEME,
  views: 400,
  likes: 20,
  replies: 10,
  audienceReplies: 8,
  reposts: 4,
  quotes: 0,
  ...overrides,
});

const snapshot = (posts: readonly GrowthPost[], overrides: Partial<GrowthSnapshot> = {}): GrowthSnapshot => ({
  version: 1,
  accountId: ID,
  username: "fixture",
  capturedAt: NEWS_NOW,
  since: NEWS_NOW - 7 * DAY,
  followers: 100,
  account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 },
  posts,
  hasMorePosts: false,
  ...overrides,
});

test("style extractors produce structural metadata only with zero raw text leakage", () => {
  const story = extractStoryStyle("지하철에서 이어폰 안 꽂고 노래 틀었거든.\n근데 옆 사람이 따라 부르더라 ㅋㅋ");
  expect(story).toEqual({
    beats: ["예상과 실제의 엇갈림"],
    dialogue: false,
    lines: 2,
    openingLength: 23,
    laughs: true,
    closing: "statement",
  });
  expect(JSON.stringify(story)).not.toMatch(/지하철|이어폰|노래/u);

  const card = extractCardCaptionStyle("새 노선이 다음 달부터 운행을 시작한대.\n출근길 배차 간격도 줄어든다더라.\n\n이 노선 타고 출근하는 사람 있어?");
  expect(card).toEqual({
    lines: 3,
    openingLength: 22,
    hasSecondFactLine: true,
    closing: "question",
    closingLength: 19,
    questionForm: "확인형",
  });
  expect(JSON.stringify(card)).not.toMatch(/노선|배차|출근길/u);

  const deal = extractDealCaptionStyle("광고 · 크리넥스 화장지 롤당 600원 · 30롤 총 18000원\n고정댓글 링크에서 확인해 봐.\n\n30롤 대용량이라 보관 자리만 맞으면 편해.\n\n생필품은 미리 쟁여두는 편이야 아니면 필요할 때 사?");
  expect(deal).toEqual({
    tipLength: 24,
    questionLength: 29,
    closing: "question",
    questionForm: "선택형",
  });
  expect(classifyQuestionForm("비슷한 거 써본 적 있어?")).toBe("경험형");
  expect(classifyQuestionForm("이 스펙이면 괜찮아 보여?")).toBe("의견형");
  expect(classifyQuestionForm("언제 끝나?")).toBe("확인형");
  expect(classifyQuestionForm("충분할까?")).toBe("확인형");
  expect(classifyQuestionForm("그냥 평서문이야.")).toBeNull();
  expect(extractCardCaptionStyle("첫 번째 사실 줄이야.\n\n두 번째 사실 줄이야.\n\n어떻게 생각해?")?.hasSecondFactLine).toBe(true);
  expect(extractDealCaptionStyle("광고 · 상품 A 외 1개 떴어.\n고정댓글 1번 링크 봐.\n\n1. 상품 A\n10000원 · 로켓배송\n\n2. 상품 B\n20000원\n\n둘 중에 뭐 고를래?")).toBeNull();
});

test("styleFeedbackFromSnapshot ranks mature high-engagement posts and excludes immature, low-view, deleted and foreign posts", async () => {
  const dir = await createTempDir("style-feedback-");
  dirs.push(dir);
  await mkdir(join(dir, "drafts"));

  const storyTop = post("101", {
    text: "카페에서 진동벨 잘못 들고 나갔는데 알고 보니 다른 손님 주문이었어 ㅋㅋ\n\n결국 둘이서 민망하게 웃었잖아",
    views: 800, likes: 45, replies: 22, audienceReplies: 20, reposts: 12,
  });
  const storyLow = post("102", {
    text: "오늘 편의점에 들렀다가 그냥 집에 왔어.",
    views: 500, likes: 2, replies: 0, audienceReplies: 0, reposts: 0,
  });
  const storyImmature = post("103", {
    publishedAt: NEWS_NOW - DAY + 1000,
    views: 5000, likes: 500, replies: 100, audienceReplies: 100, reposts: 50,
  });
  const storyLowViews = post("104", { views: 49, likes: 40, replies: 10, audienceReplies: 10 });
  const cardTop = post("201", {
    theme: "card-news",
    text: "새 교통카드 혜택이 다음 주부터 바뀐대.\n\n출퇴근길에 바로 갈아탈 만해 보여?",
    views: 1200, likes: 60, replies: 25, audienceReplies: 22, reposts: 10,
  });
  const cardDeleted = post("202", {
    theme: "card-news",
    text: "삭제된 카드뉴스 본문이야.\n\n이거 어떻게 봐?",
    views: 9999, likes: 999, replies: 200, audienceReplies: 200, reposts: 100,
  });
  const dealTop = post("301", {
    theme: DEAL_THEME,
    text: "광고 · 크리넥스 화장지 롤당 600원 · 30롤 총 18000원\n고정댓글 링크에서 바로 확인해 봐.\n\n30롤 묶음이라 자주 떨어지는 집이면 한 번에 채워두기 편해.\n\n생필품은 용량부터 봐 아니면 브랜드부터 봐?",
    views: 600, likes: 15, replies: 8, audienceReplies: 6, reposts: 2,
  });
  const dealForeign = post("302", {
    theme: DEAL_THEME,
    text: "광고 · 다른 계정 상품\n고정댓글 링크 봐.\n\n보관 자리부터 확인해 봐.\n\n이거 써본 적 있어?",
    views: 5000, likes: 300, replies: 100, audienceReplies: 100, reposts: 50,
  });

  const makeDraft = (p: GrowthPost, normalTheme: string, extra: Record<string, unknown> = {}) =>
    writeFile(join(dir, "drafts", `${p.id}.json`), JSON.stringify({
      id: p.id, kind: "normal", normalTheme, mainId: p.id, mainPermalink: p.permalink, status: "published",
      ownerReview: { account: { namespace: "app", id: ID, username: "fixture" } },
      ...extra,
    }));
  await makeDraft(storyTop, TEXT_STORY_THEME);
  await makeDraft(storyLow, TEXT_STORY_THEME);
  await makeDraft(cardTop, "card-news");
  await makeDraft(cardDeleted, "card-news", {
    ownerDeleted: {
      version: 1,
      at: new Date(NEWS_NOW).toISOString(),
      ownerUserId: "555",
      ownerText: "삭제",
      verifiedAt: new Date(NEWS_NOW).toISOString(),
      mediaId: "202",
    },
  });
  await makeDraft(dealTop, DEAL_THEME);
  await makeDraft(dealForeign, DEAL_THEME, {
    ownerReview: { account: { namespace: "app", id: "99999", username: "other" } },
  });

  const snap = snapshot([storyLow, storyTop, storyImmature, storyLowViews, cardDeleted, cardTop, dealForeign, dealTop]);
  await writeFile(join(dir, `growth-posts-${ID}.json`), JSON.stringify(snap));

  const feedback = await readStyleFeedback(dir, ID, NEWS_NOW);
  expect(feedback.storyStyles).toHaveLength(2);
  expect(feedback.storyStyles[0]).toMatchObject({ laughs: true, lines: 2 });
  expect(feedback.cardCaptionStyles).toEqual([{
    lines: 2, openingLength: 22, hasSecondFactLine: false, closing: "question", closingLength: 19, questionForm: "의견형",
  }]);
  expect(feedback.dealCaptionStyles).toEqual([{
    tipLength: 34, questionLength: 24, closing: "question", questionForm: "선택형",
  }]);
  expect(JSON.stringify(feedback)).not.toMatch(/진동벨|교통카드|크리넥스|삭제된/u);

  // Stale checkpoint (> 14d) returns empty hints; absent file returns empty hints; future timestamp fails closed.
  expect(await readStyleFeedback(dir, ID, NEWS_NOW + 14 * DAY + 1)).toEqual(EMPTY_STYLE_FEEDBACK);
  expect(await readStyleFeedback(dir, "88888", NEWS_NOW)).toEqual(EMPTY_STYLE_FEEDBACK);
  await expect(readStyleFeedback(dir, ID, NEWS_NOW - 1)).rejects.toThrow(GrowthDataError);

  // Deleted story draft with a renamed handle permalink stays excluded by mainId, and corrupt draft files normalize to GrowthDataError.
  const renamedDeleted = post("199", {
    permalink: "https://www.threads.com/@renamed_handle/post/199",
    views: 9000, likes: 900, replies: 100, audienceReplies: 100, reposts: 50,
  });
  const renamedFeedback = styleFeedbackFromSnapshot(snapshot([renamedDeleted, storyTop]), [
    { filename: "199.json", value: {
      id: "199", kind: "normal", normalTheme: TEXT_STORY_THEME, mainId: "199",
      mainPermalink: "https://www.threads.com/@old_handle/post/199", status: "published",
      ownerReview: { account: { namespace: "app", id: ID, username: "old_handle" } },
      ownerDeleted: { version: 1, at: new Date(NEWS_NOW).toISOString(), ownerUserId: "555", ownerText: "삭제", verifiedAt: new Date(NEWS_NOW).toISOString(), mediaId: "199" },
    } },
    { filename: "101.json", value: {
      id: "101", kind: "normal", normalTheme: TEXT_STORY_THEME, mainId: "101",
      mainPermalink: storyTop.permalink, status: "published",
      ownerReview: { account: { namespace: "app", id: ID, username: "fixture" } },
    } },
  ]);
  expect(renamedFeedback.storyStyles).toHaveLength(1);
  expect(renamedFeedback.storyStyles[0]).toMatchObject({ laughs: true, lines: 2 });

  const corruptDir = await createTempDir("style-feedback-corrupt-");
  dirs.push(corruptDir);
  await mkdir(join(corruptDir, "drafts"));
  await writeFile(join(corruptDir, `growth-posts-${ID}.json`), JSON.stringify(snap));
  await writeFile(join(corruptDir, "drafts", "broken.json"), "{not-json");
  await expect(readStyleFeedback(corruptDir, ID, NEWS_NOW)).rejects.toThrow(GrowthDataError);

  // Matched deal link clicks prioritize higher-CTR deal style over higher-view low-CTR deal style.
  const dealHighCtr = post("303", {
    theme: DEAL_THEME,
    text: "광고 · 다우니 세제\n고정댓글 링크 봐.\n\n1L 구성이라 비교해 보기 좋아.\n\n이 브랜드 써본 적 있어?",
    views: 300, likes: 3, replies: 1, audienceReplies: 1, reposts: 0,
  });
  const ranked = styleFeedbackFromSnapshot(
    snapshot([dealTop, dealHighCtr]),
    [
      { filename: "a.json", value: { id: "301", kind: "normal", normalTheme: DEAL_THEME, mainId: "301", mainPermalink: dealTop.permalink, status: "published", ownerReview: { account: { namespace: "app", id: ID, username: "fixture" } } } },
      { filename: "b.json", value: { id: "303", kind: "normal", normalTheme: DEAL_THEME, mainId: "303", mainPermalink: dealHighCtr.permalink, status: "published", ownerReview: { account: { namespace: "app", id: ID, username: "fixture" } } } },
    ],
    { dealClicksByPostId: new Map([["301", { views: 600, clicks: 1 }], ["303", { views: 300, clicks: 25 }]]) },
  );
  expect(ranked.dealCaptionStyles[0]?.questionForm).toBe("경험형");
});

test("story and card-news prompts prioritize structural topStyles only when provided without raw text leakage", async () => {
  const topStoryStyle = {
    beats: ["나중에 전제를 뒤집는 오해"],
    dialogue: true,
    lines: 2,
    openingLength: 24,
    laughs: true,
    closing: "statement" as const,
  };
  let capturedPayload: Record<string, unknown> | undefined;
  let capturedSystem = "";
  const validStory = "엘리베이터에서 층수 잘못 눌렀는데 알고 보니 내릴 층이 맞아서 혼자 민망하게 웃었잖아.";
  const storyResult = await writeStory({ topic: "엘리베이터", topStyles: [topStoryStyle] }, {
    personaContext: async () => undefined,
    complete: async messages => {
      capturedSystem = String(messages[0]?.content);
      capturedPayload = JSON.parse(String(messages[1]?.content));
      return { main: validStory };
    },
  });
  expect(storyResult.inspiration).toBe("archive");
  expect(capturedSystem).toContain("최근 반응이 좋았던 내 글에서");
  expect(capturedSystem).not.toContain("옛 원글에서");
  expect(capturedPayload?.archiveStyle).toEqual([topStoryStyle]);

  let textStoryPayload: Record<string, unknown> | undefined;
  await generateTextStory({ drafts: [], protectedMains: [] }, { env: { CLIPROXY_API_KEY: "synthetic" }, now: NEWS_NOW }, {
    personaContext: async () => undefined,
    topStyles: [topStoryStyle],
    complete: async messages => {
      textStoryPayload = JSON.parse(String(messages[1]?.content));
      return { main: validStory };
    },
  });
  expect(textStoryPayload?.archiveStyle).toEqual([topStoryStyle]);

  const cardStyle = {
    lines: 2, openingLength: 22, hasSecondFactLine: false, closing: "question" as const, closingLength: 18, questionForm: "선택형" as const,
  };
  const withoutStyle = newsCopyMessages(TREND, "specific_question", []);
  expect(JSON.parse(String(withoutStyle[1]?.content)).topCaptionStyles).toBeUndefined();
  const withStyle = newsCopyMessages(TREND, "specific_question", [], [cardStyle]);
  expect(String(withStyle[0]?.content)).toContain("topCaptionStyles");
  expect(JSON.parse(String(withStyle[1]?.content)).topCaptionStyles).toEqual([cardStyle]);

  const publicMsg = publicDataMessages(TREND, {
    kind: "benefit", key: "data:benefit:1", title: "생활 지원", facts: TREND.facts, news: TREND.news, attribution: "정부24",
  }, [], [cardStyle]);
  expect(JSON.parse(String(publicMsg[1]?.content)).topCaptionStyles).toEqual([cardStyle]);
});

test("generateCardNews passes topCaptionStyles from injected ports into the copy model", async () => {
  const cardStyle = {
    lines: 2, openingLength: 20, hasSecondFactLine: false, closing: "question" as const, closingLength: 16, questionForm: "의견형" as const,
  };
  let seenPayload: Record<string, unknown> | undefined;
  let imageIndex = 0;
  const card = await generateCardNews({ apiKey: "fixture", fontPath: "/unused", mode: "hot" }, [], {
    timing: cardClock(),
    trends: { fetch: async () => new Response(RSS), now: () => NEWS_NOW },
    articles: ARTICLE_PORTS,
    topCaptionStyles: [cardStyle],
    complete: async messages => {
      seenPayload = JSON.parse(String(messages[1]?.content));
      return NEWS_SELECTION;
    },
    judgeBackground: async () => ({ relevant: true, reason: "ok" }),
    photo: {
      apiKey: "fixture",
      fetch: async () => cpaImageResponse(imageIndex++),
      now: () => new Date(NEWS_NOW),
      readFile: async () => BACKGROUND,
    },
    render: async copy => copy.slides.map((_, idx) => new Uint8Array([idx + 1])),
  });
  expect(card.copy.topic).toBe("trend:가을극장");
  expect(seenPayload?.topCaptionStyles).toEqual([cardStyle]);
});
