import { expect, spyOn, test } from "bun:test";
import { generateCardNews, CARD_BACKGROUND_BUDGET_MS, CARD_BACKGROUND_PACING_MS, CARD_BACKGROUND_WAIT_CAP_MS } from "../../../src/content/card-news";
import type { CardBackgroundProgress } from "../../../src/content/card-news";
import { renderSceneImage } from "../../../src/review/review-image";
import { renderCards } from "../../../src/content/card-news-render";
import { BACKGROUND, COPY, FONT, cardClock, cpaImageResponse } from "./fixture";

const config = { apiKey: "pacing-secret", mode: "tips" as const, fontPath: FONT };
const now = Date.parse("2026-11-12T08:00:00Z");
const retryCases: { headers: Record<string, string>; body: unknown; delay: number }[] = [
  { headers: { "retry-after": "30" }, body: {}, delay: 30_000 },
  { headers: { "retry-after": new Date(now + 90_000).toUTCString() }, body: {}, delay: 90_000 },
  { headers: { "retry-after-ms": "1250" }, body: {}, delay: 1250 },
  { headers: {}, body: { retry_after: 2.5 }, delay: 2500 },
  { headers: {}, body: { error: { retry_after_ms: 1500 } }, delay: 1500 },
  { headers: {}, body: { error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "45s" }] } }, delay: 45_000 },
  { headers: {}, body: { error: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo",
    retryDelay: { seconds: "2", nanos: 500_000_000 } }] } }, delay: 2500 },
  { headers: { "retry-after": "5" }, body: { error: { retryAfter: 10 } }, delay: 10_000 },
];
test.each(retryCases)("Flow preserves provider retry delays without performing a retry", async ({ headers, body, delay }) => {
  let calls = 0;
  const result = await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
    apiKey: "fixture", now: () => new Date(now), readFile: async () => BACKGROUND,
    fetch: async () => { calls++; return Response.json(body, { status: 429, headers }); },
  });
  expect(result).toMatchObject({ status: "failed", reason: "rate_limited", retryAfterMs: delay, httpStatus: 429 });
  expect(calls).toBe(1);
});
const invalidRetryCases: { headers: Record<string, string>; body: unknown }[] = [
  { headers: { "retry-after": "-1" }, body: { retry_after: -1 } },
  { headers: { "retry-after": "not-a-date" }, body: { retryAfterMs: "NaN" } },
  { headers: {}, body: { retryDelay: { seconds: "2", nanos: -1 } } },
];
test.each(invalidRetryCases)("invalid provider delays remain absent rather than becoming nonfinite waits", async ({ headers, body }) => {
  const result = await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
    apiKey: "fixture", now: () => new Date(now), readFile: async () => BACKGROUND,
    fetch: async () => Response.json(body, { status: 429, headers }),
  });
  expect(result).toEqual({ status: "failed", stage: "provider", reason: "rate_limited", httpStatus: 429 });
});
test.each(["not-json", "x".repeat(65_537)])("malformed or oversized rate-limit bodies cannot erase Retry-After", async body => {
  const result = await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
    apiKey: "fixture", now: () => new Date(now), readFile: async () => BACKGROUND,
    fetch: async () => new Response(body, { status: 429, headers: { "retry-after": "7" } }),
  });
  expect(result).toMatchObject({ reason: "rate_limited", retryAfterMs: 7000 });
});
test("logical quota responses retain structured delays without leaking credentials", async () => {
  const result = await renderSceneImage({ scene: "fixture", prompt: "fixture" }, {
    apiKey: "do-not-log-secret", now: () => new Date(now), readFile: async () => BACKGROUND,
    fetch: async () => Response.json({ error: { status: "RESOURCE_EXHAUSTED", message: "do-not-log-secret", retryDelay: "3s" } },
      { headers: { "retry-after": "5" } }),
  });
  expect(result).toMatchObject({ status: "failed", reason: "rate_limited", retryAfterMs: 5000 });
  expect(JSON.stringify(result)).not.toContain("do-not-log-secret");
});

test("sequential pacing honors 429 and provider delays while retrying exactly the same slide", async () => {
  const timing = cardClock(now), events: CardBackgroundProgress[] = [];
  const requests: { at: number; body: string }[] = [];
  let photos = 0, active = 0, maximumActive = 0;
  const card = await generateCardNews(config, [], {
    timing, backgroundProgress: event => events.push(event), judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
      fetch: async (_url, init) => {
        active++; maximumActive = Math.max(maximumActive, active);
        try {
          await Promise.resolve();
          requests.push({ at: timing.now(), body: init.body });
          expect(init.signal).toBeInstanceOf(AbortSignal);
          if (requests.length === 2) return Response.json({}, { status: 429, headers: { "retry-after": "90" } });
          if (requests.length === 4) return Response.json({ error: { code: 429, retryDelay: "45s" } });
          return cpaImageResponse(photos++);
        } finally { active--; }
      } },
  });
  expect(maximumActive).toBe(1);
  expect(requests.map(request => request.at - now)).toEqual([0, 15_000, 105_000, 120_000, 165_000, 180_000, 195_000]);
  expect(requests[1]!.body).toBe(requests[2]!.body);
  expect(requests[3]!.body).toBe(requests[4]!.body);
  expect(timing.waits).toEqual([15_000, 60_000, 30_000, 15_000, 45_000, 15_000, 15_000]);
  expect(timing.waits.every(wait => wait <= CARD_BACKGROUND_WAIT_CAP_MS)).toBe(true);
  expect(card.images).toHaveLength(5);
  expect(new Set(card.images.map(image => image.backgroundSha256)).size).toBe(5);
  expect(events).toContainEqual({ event: "card_background", index: 2, attempt: 2, waitedMs: 105_000 });
  expect(events.at(-1)).toEqual({ event: "card_background", index: 5, attempt: 1, waitedMs: 195_000 });
}, 120_000);
test("a provider wait beyond the card budget is chunked without an early retry", async () => {
  const timing = cardClock(now), events: CardBackgroundProgress[] = [];
  let calls = 0;
  const error = await generateCardNews(config, [], {
    timing, backgroundProgress: event => events.push(event), judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; return new Response(null, { status: 429,
        headers: { "retry-after": String(CARD_BACKGROUND_BUDGET_MS / 1000 + 300) } }); } },
  }).then(() => null, error => error);
  expect(error?.reason).toBe("background_budget_exhausted");
  expect(calls).toBe(1);
  expect(timing.now() - now).toBe(CARD_BACKGROUND_BUDGET_MS);
  expect(timing.waits).toEqual(Array(CARD_BACKGROUND_BUDGET_MS / CARD_BACKGROUND_WAIT_CAP_MS).fill(CARD_BACKGROUND_WAIT_CAP_MS));
  expect(events.at(-1)?.waitedMs).toBe(CARD_BACKGROUND_BUDGET_MS);
});
test("zero retry delays still obey pacing and emit a finite safe stderr stream", async () => {
  const timing = cardClock(now), lines: string[] = [];
  const logger = spyOn(console, "error").mockImplementation(value => { lines.push(String(value)); });
  let calls = 0;
  try {
    const error = await generateCardNews(config, [], {
      timing, judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
      photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
        fetch: async () => { calls++; return new Response(null, { status: 429, headers: { "retry-after": "0" } }); } },
    }).then(() => null, error => error);
    expect(error?.reason).toBe("background_budget_exhausted");
    expect(calls).toBe(CARD_BACKGROUND_BUDGET_MS / CARD_BACKGROUND_PACING_MS);
    const events = lines.map(line => JSON.parse(line));
    const progress = events.filter(event => event.event === "card_background");
    const errors = events.filter(event => event.event === "card_background_error");
    expect(progress).toHaveLength(calls + 1);
    expect(errors).toHaveLength(calls);
    for (const event of progress) {
      expect(Object.keys(event).sort()).toEqual(["attempt", "event", "index", "waitedMs"]);
      expect(event.event).toBe("card_background");
      expect([event.index, event.attempt, event.waitedMs].every(Number.isFinite)).toBe(true);
      expect(event.waitedMs).toBeLessThanOrEqual(CARD_BACKGROUND_BUDGET_MS);
    }
    for (const event of errors) {
      expect(Object.keys(event).sort()).toEqual(["attempt", "event", "httpStatus", "index", "message", "providerCode", "providerType", "reason", "statusClass"]);
      expect(event.httpStatus).toBe(429);
      expect(event.message.length).toBeLessThanOrEqual(160);
    }
    expect(lines.join("")).not.toMatch(/pacing-secret|https:|Authorization|prompt/);
  } finally { logger.mockRestore(); }
});
test("provider execution time consumes the same card budget as pacing", async () => {
  const timing = cardClock(now);
  let calls = 0;
  const error = await generateCardNews(config, [], {
    timing, backgroundProgress() {}, judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; timing.advance(CARD_BACKGROUND_BUDGET_MS - 10_000); return cpaImageResponse(0); } },
  }).then(() => null, error => error);
  expect(error?.reason).toBe("background_budget_exhausted");
  expect(calls).toBe(1);
  expect(timing.waits).toEqual([10_000]);
});
test("copy generation time does not reset the configured card deadline", async () => {
  const timing = cardClock(now);
  let calls = 0;
  const error = await generateCardNews(config, [], {
    timing, backgroundProgress() {}, render: renderCards,
    judgeBackground: async () => ({ relevant: true }), complete: async (_messages, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      timing.advance(CARD_BACKGROUND_BUDGET_MS - 10_000);
      return COPY;
    },
    photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; return new Response(null, { status: 429, headers: { "retry-after": "30" } }); } },
  }).then(() => null, error => error);
  expect(error?.reason).toBe("background_budget_exhausted");
  expect(calls).toBe(1);
  expect(timing.now() - now).toBe(CARD_BACKGROUND_BUDGET_MS);
  expect(timing.waits).toEqual([10_000]);
});
test("a missing retry hint waits thirty seconds rather than failing on the first 429", async () => {
  const timing = cardClock(now);
  let calls = 0;
  const error = await generateCardNews(config, [], {
    timing, backgroundProgress() {}, judgeBackground: async () => ({ relevant: true }), complete: async () => COPY, render: renderCards,
    photo: { apiKey: config.apiKey, now: () => new Date(timing.now()), readFile: async () => BACKGROUND,
      fetch: async () => { calls++; return new Response(null, { status: 429 }); } },
  }).then(() => null, error => error);
  expect(error?.reason).toBe("background_budget_exhausted");
  expect(calls).toBe(CARD_BACKGROUND_BUDGET_MS / 30_000);
  expect(timing.waits).toEqual(Array(CARD_BACKGROUND_BUDGET_MS / 30_000).fill(30_000));
});
