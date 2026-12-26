import { expect, spyOn, test } from "bun:test";
import * as models from "../../../src/config/models";
import * as servedModelsModule from "../../../src/config/served-models";
import * as writer from "../../../src/content/writer";
import * as cardNews from "../../../src/content/card-news";
import * as reviewImage from "../../../src/review/review-image";
import * as cardImage from "../../../src/content/card-news-image";
import * as dailyLife from "../../../src/content/daily-life";
import * as webtoonImage from "../../../src/content/webtoon-image";
import { currentPhotoGeneration, normalDraft, type NormalDraft } from "../../../src/content/normal-posts";
import { createReviewCandidate } from "../../../src/review/review";
import { cardClock, COPY, cpaImageResponse, syntheticBackground } from "../card-news/fixture";
import { readRepoFile } from "../shared/source-scan";

// Append-only frozen historical/readable lists: append new IDs on bumps, never remove retired entries.
const FROZEN_READABLE_NANO_BANANA = ["gemini-nano-banana-2.1"] as const;
const FROZEN_READABLE_FLOW = ["flow-nano-banana-2", "flow-nano-banana-pro", "flow-nano-banana-3"] as const;
const MODEL_ID_TOKEN = /(?<![A-Za-z0-9_.-])(?:gemini|ais|gpt|flow|claude|grok|exaone|k-exaone|imagen|veo)[-_][a-z0-9*][A-Za-z0-9._:*-]*/gu;
const MODELS_LINE_HEADING = "- **Models (no flash, no Claude, no sol):**";
const MAX_ROOT_AGENTS_CHARS = 20_000;

function modelPolicyAllows(id: string): boolean {
  const lower = id.toLowerCase();
  if (lower.startsWith("claude")) return false;
  const tokens = lower.split(/[-_.:]/u);
  return !tokens.includes("flash") && !tokens.includes("sol");
}

function registryRoleExports(mod: Record<string, unknown>): [string, string | readonly string[]][] {
  return Object.entries(mod)
    .filter(([name]) => /_MODEL$|_MODEL_CHAIN$/u.test(name))
    .map(([name, value]) => [name, value as string | readonly string[]]);
}

function validateRegistryMembership(entries: readonly [string, string | readonly string[]][], allowed: ReadonlySet<string>): string[] {
  const invalid: string[] = [];
  for (const [name, value] of entries) {
    const items = Array.isArray(value) ? value : [value];
    if (items.length === 0) invalid.push(`${name}:empty`);
    for (const item of items) {
      if (typeof item !== "string" || !allowed.has(item)) invalid.push(`${name}:${String(item)}`);
    }
  }
  return invalid;
}

function parseAgentsModelsLine(line: string): {
  readonly pairs: Map<string, string | readonly string[]>;
  readonly strayTokens: string[];
} {
  const pairs = new Map<string, string | readonly string[]>();
  const allowedTokens = new Set<string>(["gpt-image-*"]);
  const pairRegex = /`([A-Z0-9_]+)`(?:\s*&\s*`[A-Z0-9_]+`)*\s*=\s*`[^`]+`(?:\s*->\s*`[^`]+`)*/gu;
  for (const match of line.matchAll(pairRegex)) {
    const segment = match[0];
    const eqIndex = segment.indexOf("=");
    const lhs = segment.slice(0, eqIndex);
    const rhs = segment.slice(eqIndex + 1);
    const names = [...lhs.matchAll(/`([A-Z0-9_]+)`/gu)].map(m => m[1]!);
    const values = [...rhs.matchAll(/`([^`]+)`/gu)].map(m => m[1]!);
    for (const v of values) allowedTokens.add(v);
    for (const name of names) {
      pairs.set(name, values.length > 1 || name.endsWith("_CHAIN") ? values : values[0]!);
    }
  }
  const strayTokens = (line.match(MODEL_ID_TOKEN) ?? []).filter(token => !allowedTokens.has(token));
  return { pairs, strayTokens };
}

test("I1: src/config/models.ts and src/config/served-models.ts are dependency-free", () => {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  expect(transpiler.scanImports(readRepoFile("src/config/models.ts"))).toEqual([]);
  expect(transpiler.scanImports(readRepoFile("src/config/served-models.ts"))).toEqual([]);
});

test("I2: every role export derives from MODEL_IDS and re-exports match", () => {
  const allowed = new Set<string>(Object.values(models.MODEL_IDS));
  const roleExports = registryRoleExports(models);
  expect(roleExports.length).toBeGreaterThanOrEqual(10);
  expect(validateRegistryMembership(roleExports, allowed)).toEqual([]);
  // Positive control: a constant outside MODEL_IDS must fail validation.
  expect(validateRegistryMembership([["BAD_MODEL", "gemini-0-unregistered"]], allowed)).toEqual(["BAD_MODEL:gemini-0-unregistered"]);

  // Canonical role-mapping pins (moved here from feature tests).
  expect(models.DEFAULT_COMMENT_MODEL).toBe(models.MODEL_IDS.hydrogen);
  expect(models.DEFAULT_POST_LLM_MODEL).toBe(models.MODEL_IDS.neon);
  expect(models.DEFAULT_CARD_LLM_MODEL).toBe(models.MODEL_IDS.neon);
  expect(models.DEFAULT_CARD_JUDGE_MODEL).toBe(models.MODEL_IDS.hydrogen);
  expect(models.CARD_VISION_FALLBACK_MODEL).toBe(models.MODEL_IDS.neon);
  expect(models.DEFAULT_MODEL_CHAIN).toEqual([models.MODEL_IDS.hydrogen, models.MODEL_IDS.aisHydrogen, models.MODEL_IDS.aisNeon]);
  expect(models.AUTOFIX_MODEL).toBe(models.MODEL_IDS.hydrogen);
  expect(models.DEFAULT_PR_REVIEW_MODEL).toBe(models.MODEL_IDS.hydrogen);
  expect(models.NANO_BANANA_IMAGE_MODEL).toBe(models.MODEL_IDS.nanoBanana);
  expect(models.FLOW_IMAGE_MODEL).toBe(models.MODEL_IDS.flow);

  // Re-export identity across consumers.
  expect(writer.DEFAULT_POST_LLM_MODEL).toBe(models.DEFAULT_POST_LLM_MODEL);
  expect(writer.DEFAULT_CARD_LLM_MODEL).toBe(models.DEFAULT_CARD_LLM_MODEL);
  expect(writer.DEFAULT_MODEL_CHAIN).toBe(models.DEFAULT_MODEL_CHAIN);
  expect(cardNews.DEFAULT_CARD_JUDGE_MODEL).toBe(models.DEFAULT_CARD_JUDGE_MODEL);
  expect(cardNews.CARD_VISION_FALLBACK_MODEL).toBe(models.CARD_VISION_FALLBACK_MODEL);
  expect(reviewImage.NANO_BANANA_IMAGE_MODEL).toBe(models.NANO_BANANA_IMAGE_MODEL);
  expect(cardImage.FLOW_CARD_IMAGE_MODEL).toBe(models.FLOW_IMAGE_MODEL);
  expect(cardImage.DEFAULT_CARD_IMAGE_MODEL).toBe(models.NANO_BANANA_IMAGE_MODEL);
  expect(dailyLife.DEFAULT_DAILY_IMAGE_MODEL).toBe(models.NANO_BANANA_IMAGE_MODEL);
  expect(webtoonImage.DEFAULT_WEBTOON_IMAGE_MODEL).toBe(models.NANO_BANANA_IMAGE_MODEL);
});

test("I3: no registry route id violates the no-flash, no-Claude, no-sol policy", () => {
  for (const id of Object.values(models.MODEL_IDS)) {
    expect(modelPolicyAllows(id), `disallowed id: ${id}`).toBe(true);
  }
  for (const [name, value] of registryRoleExports(models)) {
    for (const id of Array.isArray(value) ? value : [value]) {
      expect(modelPolicyAllows(id), `disallowed role ${name}: ${id}`).toBe(true);
    }
  }
  expect(modelPolicyAllows("gemini-3.6-flash")).toBe(false);
  expect(modelPolicyAllows("gpt-6.2-sol")).toBe(false);
  expect(modelPolicyAllows("claude-sonnet-5-5")).toBe(false);
});

test("I4 & I5: live image routes belong to append-only readable lists and GPT pattern keeps guards", () => {
  expect(models.READABLE_NANO_BANANA_IMAGE_MODELS).toContain(models.NANO_BANANA_IMAGE_MODEL);
  expect(models.READABLE_FLOW_IMAGE_MODELS).toContain(models.FLOW_IMAGE_MODEL);
  expect(models.READABLE_NANO_BANANA_IMAGE_MODELS).toEqual(FROZEN_READABLE_NANO_BANANA);
  expect(models.READABLE_FLOW_IMAGE_MODELS).toEqual(FROZEN_READABLE_FLOW);
  expect(models.GPT_IMAGE_MODEL_PATTERN.source).toBe("^gpt-image-[a-z0-9][a-z0-9.-]{0,95}$");
  expect(models.GPT_IMAGE_MODEL_PATTERN.flags).toBe("u");

  expect(cardImage.cardImageModelValid("gpt-image-2.5")).toBe(true);
  expect(cardImage.cardImageModelValid("gpt-image-2.5")).toBe(true); // no stateful `g` flag
  expect(cardImage.cardImageModelValid(["gpt-image-1"])).toBe(false);
  expect(cardImage.cardImageModelValid(123)).toBe(false);
  expect(cardImage.cardImageModelValid(null)).toBe(false);
  expect(cardImage.cardImageModelValid("gpt-image-2.5\n")).toBe(false);
  expect(cardImage.cardImageModelValid("")).toBe(false);
});

test("I6: stored drafts for every READABLE image id remain readable while currentPhotoGeneration tracks live routes", () => {
  const account = { namespace: "app" as const, id: "1111111111", username: "demo_acct", browserUserId: "2222222222" };
  const slideMedia = (index: number) => ({
    path: `/tmp/card-${index}.png`,
    sha256: `${index}`.repeat(64),
    mimeType: "image/png" as const,
    referenceSha256: ["b".repeat(64)],
  });
  const slides = [1, 2, 3, 4, 5].map(slideMedia);
  const createdAt = "2026-12-01T12:00:00Z";
  const makeCardDraft = (imageProvenance: NormalDraft["imageProvenance"]) => ({
    ...createReviewCandidate({
      persona: "eunji",
      main: "테스트 카드뉴스 본문",
      account,
      media: slides[0]!,
      slides,
      createdAt,
      publicMediaRoot: "/tmp/public-media",
      normalTheme: "card-news",
    }),
    topic: "desk-cables",
    imageProvenance,
  });

  for (const id of FROZEN_READABLE_NANO_BANANA) {
    const cardDraft = makeCardDraft({
      provider: "cpa", model: id, mode: "text", scene: "card-news:desk-cables",
      aspectRatio: "3:4", imageSize: "2K", generatedAt: createdAt,
    });
    expect(normalDraft(cardDraft)).toBe(true);
    expect(currentPhotoGeneration(cardDraft)).toBe(id === models.NANO_BANANA_IMAGE_MODEL);

    const dailyDraft = {
      ...createReviewCandidate({
        persona: "eunji", main: "오늘 책상 위 정리했어", account, media: slides[0]!,
        createdAt, publicMediaRoot: "/tmp/public-media", normalTheme: "daily-life",
      }),
      inviteScene: "work",
      imageProvenance: {
        provider: "cpa" as const, model: id, mode: "text" as const, scene: "daily-life:work",
        aspectRatio: "3:4" as const, imageSize: "2K" as const, generatedAt: createdAt,
      },
    };
    expect(normalDraft(dailyDraft)).toBe(true);
    expect(currentPhotoGeneration(dailyDraft)).toBe(id === models.NANO_BANANA_IMAGE_MODEL);
  }

  for (const id of FROZEN_READABLE_FLOW) {
    const draft = makeCardDraft({
      provider: "flow", model: id, mode: "text", scene: "card-news:desk-cables",
      aspectRatio: "3:4", imageSize: id === models.FLOW_IMAGE_MODEL ? "1K" : "2K", generatedAt: createdAt,
    });
    expect(normalDraft(draft)).toBe(true);
    expect(currentPhotoGeneration(draft)).toBe(id === models.FLOW_IMAGE_MODEL);
  }
  const legacySizeOnCurrentFlow = makeCardDraft({
    provider: "flow", model: models.FLOW_IMAGE_MODEL, mode: "text", scene: "card-news:desk-cables",
    aspectRatio: "3:4", imageSize: "2K", generatedAt: createdAt,
  });
  expect(normalDraft(legacySizeOnCurrentFlow)).toBe(true);
  expect(currentPhotoGeneration(legacySizeOnCurrentFlow)).toBe(false);
});

test("I7: root AGENTS.md Models line stays synced with registry exports and under pr-review char budget", () => {
  const agents = readRepoFile("AGENTS.md");
  expect(agents.length).toBeLessThanOrEqual(MAX_ROOT_AGENTS_CHARS);
  const matchingLines = agents.split("\n").filter(line => line.startsWith(MODELS_LINE_HEADING));
  expect(matchingLines).toHaveLength(1);
  const { pairs, strayTokens } = parseAgentsModelsLine(matchingLines[0]!);
  expect(strayTokens).toEqual([]);

  const roleExports = registryRoleExports(models);
  expect([...pairs.keys()].sort()).toEqual(roleExports.map(([name]) => name).sort());
  for (const [name, value] of roleExports) {
    expect(pairs.get(name)).toEqual(value);
  }

  // Positive control: stale or stray tokens are rejected by parser.
  const bad = parseAgentsModelsLine(`${MODELS_LINE_HEADING} \`DEFAULT_COMMENT_MODEL\` = \`gemini-hydrogen\`; retired \`flow-nano-banana-pro\``);
  expect(bad.pairs.get("DEFAULT_COMMENT_MODEL")).not.toBe(models.DEFAULT_COMMENT_MODEL);
  expect(bad.strayTokens).toEqual(["flow-nano-banana-pro"]);
});

test("provider-unavailable classification agrees across served-models, writer, and card-news (MC-09 / TD-02)", async () => {
  expect(servedModelsModule.MODEL_UNAVAILABLE_MESSAGE.flags).not.toContain("g");

  const statuses: (number | null)[] = [null, 200, 400, 401, 403, 404, 408, 425, 429, 499, 500, 503];
  const messages = ["", "bad request", "model_not_found", "unknown provider for model x", "UNKNOWN PROVIDER", "Model_Not_Found",
    "/chat/completions: Invalid model name passed in model=x", "INVALID MODEL NAME"];

  for (const status of statuses) {
    for (const message of messages) {
      const error = new Error(message);
      const expected400 = status === 400 && /unknown provider|model_not_found|invalid model name/iu.test(message);
      const expectedRoute = status !== null && ([408, 425, 429].includes(status) || status >= 500 || expected400);
      expect(servedModelsModule.modelUnavailable400(status, message)).toBe(expected400);
      expect(cardNews.modelUnavailable(status, error)).toBe(expected400);
      expect(cardNews.modelUnavailable(status, message)).toBe(false);
      expect(servedModelsModule.providerRouteUnavailable(status, message)).toBe(expectedRoute);
      expect(cardNews.transientChat("provider_http_error", status, error)).toBe(expectedRoute);
      if (status !== null) {
        expect(new writer.ModelProviderError(status, message).unavailable).toBe(expectedRoute);
      }
    }
  }

  // Vision steps (background_judge) must NOT switch to CARD_VISION_FALLBACK_MODEL on 408/425/503; they retry the configured route.
  for (const status of [408, 425, 503]) {
    const modelsSeen: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
      const model = JSON.parse(String(init?.body)).model as string;
      modelsSeen.push(model);
      if (model === "copy-fixture") return Response.json({ choices: [{ message: { content: JSON.stringify({ result: COPY }) } }] });
      const judgeCalls = modelsSeen.filter(m => m === "vision-fixture").length;
      if (judgeCalls === 1) return Response.json({ error: { message: "transient" } }, { status });
      return Response.json({ choices: [{ message: { content: JSON.stringify({ relevant: true, reason: "ok" }) } }] });
    }, { preconnect: () => undefined }));
    const logSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      let photos = 0;
      const card = await cardNews.generateCardNews(
        { apiKey: "fixture", mode: "tips", fontPath: "/unused", model: "copy-fixture", judgeModel: "vision-fixture" },
        [],
        {
          timing: cardClock(),
          backgroundProgress() {},
          backgroundError() {},
          render: async copy => copy.slides.map((_, index) => syntheticBackground(index + 20)),
          photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => Buffer.alloc(0), fetch: async () => cpaImageResponse(photos++) },
        },
      );
      expect(card.images).toHaveLength(COPY.slides.length);
      expect(modelsSeen.filter(m => m === models.CARD_VISION_FALLBACK_MODEL)).toEqual([]);
      expect(modelsSeen.filter(m => m === "vision-fixture")).toHaveLength(COPY.slides.length + 1);
    } finally {
      fetchSpy.mockRestore();
      logSpy.mockRestore();
    }
  }
});
