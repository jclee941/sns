import { expect, spyOn, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runReview } from "../../../src/review/review-cli";
import { NANO_BANANA_IMAGE_MODEL } from "../../../src/config/models";
import { CARD_BACKGROUND_BUDGET_MS, CardNewsError, generateCardNews } from "../../../src/content/card-news";
import { DEFAULT_CARD_SERIF_FONT, renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, COPY, cpaImageResponse, cardClock } from "./fixture";
import type { ReviewCliPorts } from "../../../src/review/review-cli";
import { ARTICLE_PORTS, NEWS_COPY, NEWS_NOW, NEWS_SELECTION, CULTURE_ITEM, rss } from "./trends-fixture";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("quality sample uses model and image ports and writes only PNGs and caption into out", async () => {
  const root = await createTempDir("card-sample-"), out = join(root, "sample");
  const calls: string[] = [];
  const forbidden = async (): Promise<never> => { throw new Error("sample touched an account or delivery port"); };
  const ports: ReviewCliPorts = {
    dataDir: join(root, "must-not-exist"), ambient: { SNS_CARD_LLM_MODEL: "carbon-fixture" },
    environment: async () => ({ CLIPROXY_API_KEY: "fixture", SNS_LLM_BASE_URL: "https://model.invalid/v1" }),
    telegramEnvironment: forbidden, transport: { fetch: forbidden, timeoutMs: 1000 },
    content: () => { throw new Error("ordinary writer"); }, now: () => new Date("2026-11-12T08:00:00Z"), attemptId: () => "unused",
    card: (config, history) => {
      expect(config.model).toBe("carbon-fixture");
      expect(config.llmBaseUrl).toBe("https://model.invalid/v1");
      expect(config.mode).toBe("hot");
      expect(config.serifFontPath).toBe(DEFAULT_CARD_SERIF_FONT);
      return generateCardNews(config, history, {
        timing: cardClock(),
        judgeBackground: async () => ({ relevant: true }), complete: async () => { calls.push("carbon"); return NEWS_SELECTION; }, render: renderCards,
        trends: { now: () => NEWS_NOW, fetch: async () => { calls.push("rss"); return new Response(rss(CULTURE_ITEM)); } },
        articles: ARTICLE_PORTS,
        photo: { apiKey: "fixture", now: () => new Date("2026-11-12T08:00:00Z"), readFile: async () => BACKGROUND,
          fetch: async () => { calls.push("cpa"); return cpaImageResponse(calls.filter(call => call === "cpa").length - 1); } },
      });
    },
  };
  try {
    const result = await runReview(["card-news-sample", "--out", out], ports);
    expect(result.code).toBe(0);
    expect(result.value.status).toBe("sampled");
    if (result.value.status !== "sampled") throw new Error("expected sample");
    expect(result.value.imageProvenance).toMatchObject({ provider: "cpa", model: NANO_BANANA_IMAGE_MODEL, imageSize: "2K" });
    expect(calls).toEqual(["rss", "carbon", ...Array(5).fill("cpa")]);
    expect((await readdir(root)).sort()).toEqual(["sample"]);
    expect((await readdir(out)).sort()).toEqual(["01.png", "02.png", "03.png", "04.png", "05.png", "caption.txt"]);
    expect(await Bun.file(join(out, "caption.txt")).text()).toBe(NEWS_COPY.caption + "\n");
    const meta = await Bun.file(join(out, "01.png")).image().metadata();
    expect([meta.width, meta.height]).toEqual([1080, 1350]);
    // Existing samples cannot be silently overwritten or regenerated.
    expect((await runReview(["card-news-sample", "--out", out], ports)).code).toBe(1);
    expect(calls).toEqual(["rss", "carbon", ...Array(5).fill("cpa")]);
  } finally { await removeTempDir(root); }
}, 120_000);

test("no qualifying RSS item makes no local sample and never falls back to tips", async () => {
  const root = await createTempDir("card-empty-"), out = join(root, "sample");
  let model = 0, images = 0, rssCalls = 0;
  const ports: ReviewCliPorts = {
    dataDir: undefined, ambient: {}, environment: async () => ({ CLIPROXY_API_KEY: "fixture" }),
    telegramEnvironment: async () => { throw new Error("no telegram"); },
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("no telegram"); } },
    content: () => { throw new Error("no ordinary content"); }, now: () => new Date(NEWS_NOW), attemptId: () => "unused",
    card: (config, history) => generateCardNews(config, history, {
      timing: cardClock(),
      judgeBackground: async () => ({ relevant: true }), complete: async () => { model++; return COPY; }, render: renderCards,
      trends: { now: () => NEWS_NOW, fetch: async () => { rssCalls++; return new Response(rss()); } },
      photo: { apiKey: "fixture", now: () => new Date(NEWS_NOW), readFile: async () => BACKGROUND,
        fetch: async () => { images++; return new Response(null, { status: 403 }); } },
    }),
  };
  try {
    expect((await runReview(["card-news-sample", "--out", out], ports)).value)
      .toEqual({ status: "no_action", reason: "no_qualifying_topic" });
    expect([model, images]).toEqual([0, 0]);
    expect(await readdir(root)).toEqual([]);
    // The alternate mode must be an explicit owner choice and must not read RSS.
    expect((await runReview(["card-news-sample", "--mode", "tips", "--out", out], ports)).value)
      .toEqual({ status: "error", reason: "background_unauthorized" });
    expect([model, images, rssCalls]).toEqual([1, 1, 1]);
    expect(await readdir(root)).toEqual([]);
  } finally { await removeTempDir(root); }
});

const failingSample = (error: unknown): ReviewCliPorts => ({
  dataDir: undefined, ambient: {}, environment: async () => ({ CLIPROXY_API_KEY: "fixture" }),
  telegramEnvironment: async () => { throw new Error("must not reach Telegram config"); },
  transport: { timeoutMs: 1000, fetch: async () => { throw new Error("must not reach Telegram"); } },
  content: () => { throw new Error("must not reach ordinary content"); },
  now: () => new Date(NEWS_NOW), attemptId: () => "unused", card: async () => { throw error; },
});
test.each([false, true])("sample forwards separate model-file or ambient serif/sans paths: override=%s", async override => {
  const root = await createTempDir("card-font-config-");
  let calls = 0;
  try {
    const result = await runReview(["card-news-sample", "--out", join(root, "out")], {
      ...failingSample(null),
      environment: async () => ({ CLIPROXY_API_KEY: "fixture", SNS_CARD_FONT_PATH: "/model/sans.ttf",
        SNS_CARD_SERIF_FONT_PATH: "/model/serif.ttf", SNS_CARD_IMAGE_MODEL: "gpt-image-2.5-flare", SNS_CARD_JUDGE_MODEL: "file-vision" }),
      ambient: override ? { SNS_CARD_FONT_PATH: "/process/sans.ttf", SNS_CARD_SERIF_FONT_PATH: "/process/serif.ttf",
        SNS_CARD_IMAGE_MODEL: "gpt-image-2.5-sunburst", SNS_CARD_JUDGE_MODEL: "process-vision" } : {},
      card: async config => {
        calls++;
        expect(config.fontPath).toBe(override ? "/process/sans.ttf" : "/model/sans.ttf");
        expect(config.serifFontPath).toBe(override ? "/process/serif.ttf" : "/model/serif.ttf");
        expect(config.imageModel).toBe(override ? "gpt-image-2.5-sunburst" : "gpt-image-2.5-flare");
        expect(config.judgeModel).toBe(override ? "process-vision" : "file-vision");
        throw new CardNewsError("no_qualifying_topic");
      },
    });
    expect(result.value.status).toBe("no_action");
    expect(calls).toBe(1);
    expect(await readdir(root)).toEqual([]);
  } finally { await removeTempDir(root); }
});
test("a relative serif path refuses before sample generation", async () => {
  const root = await createTempDir("card-font-relative-");
  let calls = 0;
  try {
    const result = await runReview(["card-news-sample", "--out", join(root, "out")], {
      ...failingSample(null), ambient: { SNS_CARD_SERIF_FONT_PATH: "relative.ttf" },
      card: async () => { calls++; throw new Error("must not generate"); },
    });
    expect(result.value).toEqual({ status: "error", reason: "model_config" });
    expect(calls).toBe(0);
  } finally { await removeTempDir(root); }
});
test.each([
  { file: undefined, ambient: undefined, expected: CARD_BACKGROUND_BUDGET_MS },
  { file: "1800000", ambient: undefined, expected: 1_800_000 },
  { file: "1800000", ambient: "2400000", expected: 2_400_000 },
])("sample forwards its validated model-file or ambient background budget", async ({ file, ambient, expected }) => {
  const root = await createTempDir("card-budget-");
  const environment: Record<string, string> = { CLIPROXY_API_KEY: "fixture" };
  if (file !== undefined) environment.SNS_CARD_BACKGROUND_BUDGET_MS = file;
  let seen: number | undefined;
  try {
    const result = await runReview(["card-news-sample", "--out", join(root, "out")], {
      ...failingSample(null), ambient: { SNS_CARD_BACKGROUND_BUDGET_MS: ambient }, environment: async () => environment,
      card: async config => { seen = config.backgroundBudgetMs; throw new CardNewsError("no_qualifying_topic"); },
    });
    expect(result.value.status).toBe("no_action");
    expect(seen).toBe(expected);
    expect(await readdir(root)).toEqual([]);
  } finally { await removeTempDir(root); }
});
test.each(["", "-1", "NaN", "1.5", "2147483648"])("invalid sample background budget refuses before generation: %s", async budget => {
  const root = await createTempDir("card-budget-invalid-");
  let calls = 0;
  try {
    const result = await runReview(["card-news-sample", "--out", join(root, "out")], {
      ...failingSample(null), ambient: { SNS_CARD_BACKGROUND_BUDGET_MS: budget },
      card: async () => { calls++; throw new Error("must not generate"); },
    });
    expect(result.value).toEqual({ status: "error", reason: "invalid_background_budget" });
    expect(calls).toBe(0);
    expect(await readdir(root)).toEqual([]);
  } finally { await removeTempDir(root); }
});
test.each([
  new CardNewsError("no_qualifying_topic"),
  { name: "CardNewsError", reason: "no_qualifying_topic", message: "", stack: "" },
  { name: "Error", reason: "no_qualifying_topic", message: "Card news: no_qualifying_topic" },
])("sample maps typed or reconstructed no-qualifying errors to no_action", async error => {
  const root = await createTempDir("card-no-action-");
  const diagnostics: string[] = [], logger = spyOn(console, "error").mockImplementation(value => { diagnostics.push(String(value)); });
  try {
    expect(await runReview(["card-news-sample", "--out", join(root, "out")], failingSample(error)))
      .toEqual({ code: 0, value: { status: "no_action", reason: "no_qualifying_topic" } });
    expect(await readdir(root)).toEqual([]);
    expect(diagnostics).toEqual([]);
  } finally { logger.mockRestore(); await removeTempDir(root); }
});
test.each([
  Object.assign(new Error("renderer crashed after selection"), { stack: "" }),
  new Error(""),
  "string failure",
  { name: "CustomError".repeat(20), message: "bounded diagnostic ".repeat(100), stack: "" },
  null,
  { get name(): never { throw new Error("getter failure"); } },
  new Error("no_qualifying_topic"),
])("unexpected sample errors produce finite bounded stderr diagnostics without a stack", async error => {
  const root = await createTempDir("card-error-");
  const diagnostics: string[] = [], logger = spyOn(console, "error").mockImplementation(value => { diagnostics.push(String(value)); });
  try {
    expect(await runReview(["card-news-sample", "--out", join(root, "out")], failingSample(error)))
      .toEqual({ code: 1, value: { status: "error", reason: "operation_failed" } });
    expect(diagnostics).toHaveLength(1);
    const diagnostic = JSON.parse(diagnostics[0]!);
    expect(Object.keys(diagnostic).sort()).toEqual(["event", "message", "name"]);
    expect(diagnostic.event).toBe("card_sample_error");
    expect(diagnostic.name.length).toBeGreaterThan(0);
    expect(diagnostic.name.length).toBeLessThanOrEqual(60);
    expect(diagnostic.message.length).toBeGreaterThan(0);
    expect(diagnostic.message.length).toBeLessThanOrEqual(200);
    expect(diagnostic.message).not.toMatch(/[\u0000-\u001f\u007f]/u);
    expect(await readdir(root)).toEqual([]);
  } finally { logger.mockRestore(); await removeTempDir(root); }
});
test("sample diagnostics omit URL credentials and credential assignments", async () => {
  const root = await createTempDir("card-redacted-error-");
  const diagnostics: string[] = [], logger = spyOn(console, "error").mockImplementation(value => { diagnostics.push(String(value)); });
  try {
    await runReview(["card-news-sample", "--out", join(root, "out")],
      failingSample(new Error("failed https://user:secret@example.org/a?token=secret\nBearer abc token=xyz")));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).not.toMatch(/secret|example.org|abc|xyz|\\n/);
    expect(JSON.parse(diagnostics[0]!).message).toContain("[redacted]");
  } finally { logger.mockRestore(); await removeTempDir(root); }
});
