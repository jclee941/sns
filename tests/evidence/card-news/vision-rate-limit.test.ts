import { expect, spyOn, test } from "bun:test";
import { CARD_VISION_FALLBACK_MODEL, CARD_VISION_RATE_LIMIT_WAIT_MS, CardNewsError, generateCardNews } from "../../../src/content/card-news";
import type { CardGenerationPorts, CardNews } from "../../../src/content/card-news";
import { CARD_VISION_DEFER_MS, cardRequests, processCardRequest } from "../../../src/review/card-news-requests";
import type { GenerateValue } from "../../../src/review/review-generate";
import { graphWorld } from "../approved-graph/fixture";
import { BACKGROUND, COPY, cardClock, cpaImageResponse, syntheticBackground } from "./fixture";

// 2026-11-27..29: every judge and lead-scene request of the 11:00 and 15:00 slots got HTTP 429 from the vision route twice,
// 15 s apart, and the slot failed as background_judge_failed. The route now waits the provider's Retry-After inside the slot
// or defers the same request past it. Since 2026-11-30 the first 429 moves the generation to the fallback vision model;
// the wait and the deferral remain for a fallback that is limited too.
const VISION = "vision-fixture", FALLBACK = CARD_VISION_FALLBACK_MODEL;
const config = { apiKey: "fixture", mode: "tips" as const, fontPath: "/unused", model: "copy-fixture", judgeModel: VISION };
const chat = (content: unknown) => Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
type Clock = ReturnType<typeof cardClock>;
function ports(timing: Clock): CardGenerationPorts {
  let photos = 0;
  return {
    timing, backgroundProgress() {}, backgroundError() {},
    render: async copy => copy.slides.map((_, index) => syntheticBackground(index + 20)),
    photo: { apiKey: "fixture", now: () => new Date(0), readFile: async () => BACKGROUND, fetch: async () => cpaImageResponse(photos++) },
  };
}
/** The vision route answers its first request with 429 and this Retry-After (null: no header) and stays limited until it passes.
 *  The fallback vision model shares that limit unless `fallbackLimited` is false. */
function limitedProvider(clock: Clock, retryAfterSeconds: number | null, fallbackLimited = true, limitMs = (retryAfterSeconds ?? 0) * 1000 ||
  CARD_VISION_RATE_LIMIT_WAIT_MS) {
  const calls: { model: string; at: number }[] = [];
  let limitedUntil: number | null = null;
  const fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string, at = clock.now();
    calls.push({ model, at });
    if (model !== VISION && model !== FALLBACK) return chat({ result: COPY });
    if (model === FALLBACK && !fallbackLimited) return chat({ relevant: true, reason: "ok" });
    limitedUntil ??= at + limitMs;
    if (at < limitedUntil) return Response.json({ error: { message: "rate limited" } },
      { status: 429, headers: retryAfterSeconds === null ? {} : { "retry-after": String(retryAfterSeconds) } });
    return chat({ relevant: true, reason: "ok" });
  }, { preconnect: () => undefined }));
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  return {
    calls,
    vision: () => calls.filter(call => call.model === VISION),
    fallback: () => calls.filter(call => call.model === FALLBACK),
    /** Vision requests sent while the provider's limit was still in force, the first (which set it) excluded. */
    early: () => calls.filter(call => call.model === VISION && limitedUntil !== null && call.at < limitedUntil).length - 1,
    restore() { fetch.mockRestore(); log.mockRestore(); },
  };
}

test("a limited vision route moves the whole generation to the fallback vision model without waiting", async () => {
  const clock = cardClock(), provider = limitedProvider(clock, 120, false);
  try {
    const card = await generateCardNews({ ...config }, [], ports(clock));
    expect(card.images).toHaveLength(COPY.slides.length);
    expect(clock.waits).not.toContain(120_000);
    // The limited route is asked once; every later judgment of this generation goes straight to the fallback.
    expect(provider.vision()).toHaveLength(1);
    expect(provider.fallback()).toHaveLength(COPY.slides.length);
  } finally { provider.restore(); }
});

test("when the fallback is limited too a Retry-After that fits the slot is waited out and the card completes", async () => {
  const clock = cardClock(), provider = limitedProvider(clock, 120);
  try {
    const card = await generateCardNews({ ...config }, [], ports(clock));
    expect(card.images).toHaveLength(COPY.slides.length);
    expect(provider.early()).toBe(0);
    expect(clock.waits).toContain(120_000);
    expect(provider.vision()).toHaveLength(1);
    // One refused request before the wait, then one judgment per slide.
    expect(provider.fallback()).toHaveLength(COPY.slides.length + 1);
  } finally { provider.restore(); }
});

test("without a Retry-After the bounded default wait applies", async () => {
  const clock = cardClock(), provider = limitedProvider(clock, null);
  try {
    expect((await generateCardNews({ ...config }, [], ports(clock))).images).toHaveLength(COPY.slides.length);
    expect(provider.early()).toBe(0);
    expect(clock.waits).toContain(CARD_VISION_RATE_LIMIT_WAIT_MS);
  } finally { provider.restore(); }
});

test("a wait beyond the slot defers the same request: persisted, no provider call before its time, then a validated card", async () => {
  const w = await graphWorld(), clock = cardClock(w.clock.now);
  // 20 minutes: more than this 10-minute generation budget, inside the queue's deferral.
  const provider = limitedProvider(clock, 20 * 60);
  const runtime = { account: { namespace: "browser" as const, id: "1", browserUserId: "2", username: "fixture" }, ownerUserIds: ["1001"],
    chatId: "-123", threadId: 5, cardThreadId: 42 };
  const queue = cardRequests(w.dataDir, runtime);
  let notices = 0, generations = 0, card: CardNews | undefined;
  await queue.save({ ...await queue.read(), requests: [{ id: "card-1", requestedAt: new Date(clock.now()).toISOString(),
    source: "text", requesterId: "1001", status: "pending", reason: null }] });
  const tick = () => processCardRequest({ queue, store: w.store, runtime, now: clock.now, sleep: async () => undefined,
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (): Promise<Response> => { notices++; throw new Error("a deferral sends no notice"); } },
    generate: async (): Promise<GenerateValue> => {
      generations++;
      try { card = await generateCardNews({ ...config, backgroundBudgetMs: 10 * 60_000 }, [], ports(clock)); }
      catch (error) {
        if (!(error instanceof CardNewsError)) throw error;
        return { status: "generation_failed", kind: "photo", stage: "card-news", reason: error.reason, detail: { step: "generate" } };
      }
      return { status: "offered", candidateId: "card-candidate", contentHash: "fixture", messageId: 1, method: "fixture" };
    } });
  try {
    expect(await tick()).toMatchObject({ status: "generation_failed", reason: "vision_rate_limited" });
    const retryAt = clock.now() + CARD_VISION_DEFER_MS;
    expect((await cardRequests(w.dataDir, runtime).read()).requests).toEqual([expect.objectContaining({
      id: "card-1", status: "pending", reason: "vision_rate_limited", retryAt: new Date(retryAt).toISOString() })]);
    expect(provider.vision()).toHaveLength(1);
    const sent = provider.calls.length;

    clock.advance(retryAt - 1 - clock.now());
    expect(await tick()).toEqual({ status: "no_action", reason: "no_card_request" });
    expect(provider.calls).toHaveLength(sent);
    expect(generations).toBe(1);

    clock.advance(1);
    expect(await tick()).toMatchObject({ status: "offered" });
    expect(generations).toBe(2);
    expect(card?.images).toHaveLength(COPY.slides.length);
    expect(provider.early()).toBe(0);
    // The deferred request starts over on the configured route once its limit has passed.
    expect(provider.calls.slice(sent).filter(call => call.model !== "copy-fixture").every(call => call.model === VISION)).toBe(true);
    expect((await queue.read()).requests).toEqual([expect.objectContaining({ id: "card-1", status: "done", reason: null })]);
    expect(notices).toBe(0);
  } finally { provider.restore(); }
});

test("reusing the exact same CardConfig object across runs does not leak vision fallback state", async () => {
  const clock = cardClock();
  const sharedConfig = { ...config };
  const firstProvider = limitedProvider(clock, 120, false);
  try {
    await generateCardNews(sharedConfig, [], ports(clock));
    expect(firstProvider.vision()).toHaveLength(1);
    expect(firstProvider.fallback()).toHaveLength(COPY.slides.length);
  } finally { firstProvider.restore(); }

  const calls: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (_url: unknown, init?: RequestInit) => {
    const model = JSON.parse(String(init?.body)).model as string;
    calls.push(model);
    return model === "copy-fixture" ? chat({ result: COPY }) : chat({ relevant: true, reason: "ok" });
  }, { preconnect: () => undefined }));
  const logSpy = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await generateCardNews(sharedConfig, [], ports(cardClock()));
    expect(calls.filter(m => m !== "copy-fixture")).toEqual(Array(COPY.slides.length).fill(VISION));
  } finally { fetchSpy.mockRestore(); logSpy.mockRestore(); }
});
