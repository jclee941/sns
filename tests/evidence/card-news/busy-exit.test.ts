import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ACCOUNT, graphWorld, sha256 } from "../approved-graph/fixture";
import { beginReviewDelivery, createReviewCandidate, rejectReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { assetPath, writePrivateAsset } from "../../../src/review/review-generate";
import { syntheticBackground } from "./fixture";
import { readEnv } from "../../../src/config/env";
import { acquireFileLock } from "../../../src/config/file-lock";
import { runReview } from "../../../src/review/review-cli";
import type { ReviewCliPorts } from "../../../src/review/review-cli";
import { cardRequests, processCardRequest } from "../../../src/review/card-news-requests";
import type { GenerateValue } from "../../../src/review/review-generate";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import type { ButtonCliPorts } from "../../../src/review/review-buttons-cli";

// EX_TEMPFAIL: the scheduler's deferred code. Only a benign "busy" lock result maps to it.
const BUSY_EXIT = 75;
const bot = { SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
  SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5", SNS_REVIEW_BOT_DEDICATED: "true" };
const noNetwork = { timeoutMs: 1000, fetch: async (): Promise<Response> => { throw new Error("busy and refused runs never reach Telegram"); } };

async function world() {
  const base = await graphWorld();
  await writeFile(base.envPath, (await readFile(base.envPath, "utf8")) +
    "SNS_OPERATION_MODE=review\nSNS_REVIEW_THREAD_ID=5\nSNS_CARD_REVIEW_THREAD_ID=42\nSNS_CARD_NEWS_ENABLED=true\n");
  const generator: ReviewCliPorts = {
    dataDir: base.dataDir, ambient: {},
    environment: async () => ({ ...await readEnv(base.envPath), CLIPROXY_API_KEY: "fixture", SNS_CARD_FONT_PATH: "/unused/font.ttf" }),
    telegramEnvironment: async () => bot, transport: noNetwork,
    now: () => new Date(base.clock.now), attemptId: () => "busy-exit",
    content: () => { throw new Error("card generation must not use ordinary content"); },
    card: async () => { throw new Error("a busy tick must not generate"); },
  };
  const buttons: ButtonCliPorts = { ...base.ports, publishTransport: "web-api", telegramEnvironment: async () => bot,
    transport: noNetwork, now: () => base.clock.now, offsetPath: join(base.root, "buttons", "offset.json"), stdin: async () => "" };
  return { ...base, generator, buttons };
}

const account = { namespace: "browser" as const, id: "1", browserUserId: "2", username: "fixture" };
const cardRuntime = { account, ownerUserIds: ["1001"], chatId: "-123", threadId: 5, cardThreadId: 42 };
const telegramConfig = { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 };
const tickOptions = (w: Awaited<ReturnType<typeof world>>, sleep: (ms: number) => Promise<void>) => ({
  queue: cardRequests(w.dataDir, cardRuntime), store: w.store, runtime: cardRuntime, telegram: telegramConfig, transport: noNetwork,
  now: () => w.clock.now, sleep, generate: async (): Promise<GenerateValue> => { throw new Error("no request is pending"); } });

const pendingRequest = (w: Awaited<ReturnType<typeof world>>) => ({ id: "card-1", requestedAt: new Date(w.clock.now).toISOString(),
  source: "text" as const, requesterId: "1001", status: "pending" as const, reason: null });
async function enqueuePending(w: Awaited<ReturnType<typeof world>>): Promise<void> {
  const queue = cardRequests(w.dataDir, cardRuntime), state = await queue.read();
  await queue.save({ ...state, requests: [pendingRequest(w)] });
}

test("processCardRequest decides an empty queue without the store lock", async () => {
  const w = await world();
  expect(await w.store.lock()).toBe(true);
  try {
    const result = await processCardRequest(tickOptions(w, async () => { throw new Error("an empty queue never waits for the lock"); }));
    expect(result).toEqual({ status: "no_action", reason: "no_card_request" });
  } finally { await w.store.unlock(); }
});

test("processCardRequest skips the store lock during evening refill hours once today's automatic card is done", async () => {
  const w = await world();
  const queue = cardRequests(w.dataDir, cardRuntime);
  const doneAt = Date.parse("2026-11-13T11:00:00+09:00");
  await queue.save({ ...(await queue.read()), requests: [{
    id: "card-auto-2026-11-13-1", requestedAt: new Date(doneAt).toISOString(),
    source: "auto", requesterId: "auto", status: "done", reason: null,
  }] });
  w.clock.now = Date.parse("2026-11-13T21:14:00+09:00");
  expect(await w.store.lock()).toBe(true);
  try {
    const result = await processCardRequest({
      ...tickOptions(w, async () => { throw new Error("a covered evening tick must not wait for the lock"); }),
      automaticDaily: true,
    });
    expect(result).toEqual({ status: "no_action", reason: "no_card_request" });
  } finally { await w.store.unlock(); }
  expect((await queue.read()).requests.map(request => request.id)).toEqual(["card-auto-2026-11-13-1"]);

  // An explicit owner/text request still waits for the lock even when today's automatic card is done.
  await queue.save({ ...(await queue.read()), requests: [...(await queue.read()).requests, pendingRequest(w)] });
  expect(await w.store.lock()).toBe(true);
  let sleeps = 0;
  try {
    expect(await processCardRequest({
      ...tickOptions(w, async () => { sleeps++; }),
      automaticDaily: true,
    })).toEqual({ status: "busy" });
    expect(sleeps).toBe(40);
  } finally { await w.store.unlock(); }
});

test("processCardRequest still locks for evening refill when today only has failed auto slots or on the next KST day", async () => {
  const w = await world();
  const queue = cardRequests(w.dataDir, cardRuntime);
  const failedAt = Date.parse("2026-11-13T17:00:00+09:00");
  await queue.save({ ...(await queue.read()), requests: [{
    id: "card-auto-2026-11-13-5", requestedAt: new Date(failedAt).toISOString(),
    source: "auto", requesterId: "auto", status: "failed", reason: "no_qualifying_topic",
  }] });
  w.clock.now = Date.parse("2026-11-13T18:00:00+09:00");
  expect(await w.store.lock()).toBe(true);
  let sleeps = 0;
  try {
    expect(await processCardRequest({
      ...tickOptions(w, async () => { sleeps++; }),
      automaticDaily: true,
    })).toEqual({ status: "busy" });
    expect(sleeps).toBe(40);
  } finally { await w.store.unlock(); }

  // Once the previous day's auto request is done, the next KST day still needs the lock at 18:00 if uncovered.
  await queue.save({ ...(await queue.read()), requests: [{
    id: "card-auto-2026-11-13-1", requestedAt: new Date(Date.parse("2026-11-13T11:00:00+09:00")).toISOString(),
    source: "auto", requesterId: "auto", status: "done", reason: null,
  }] });
  w.clock.now = Date.parse("2026-11-14T18:00:00+09:00");
  expect(await w.store.lock()).toBe(true);
  sleeps = 0;
  try {
    expect(await processCardRequest({
      ...tickOptions(w, async () => { sleeps++; }),
      automaticDaily: true,
    })).toEqual({ status: "busy" });
    expect(sleeps).toBe(40);
  } finally { await w.store.unlock(); }
});

test("processCardRequest records owner-covered or rejected slots once so subsequent ticks stay lock-free", async () => {
  const w = await world();
  const queue = cardRequests(w.dataDir, cardRuntime);
  const createdAt = new Date(Date.parse("2026-11-13T12:00:00+09:00")).toISOString();
  expect(await w.store.lock()).toBe(true);
  try {
    await w.store.save({
      id: "review-eunji-2026-11-13-111111111111", kind: "normal", persona: "eunji",
      normalTheme: "card-news", main: "covered by owner card", reply: "", images: [], links: [],
      createdAt, status: "published", publishedAt: createdAt,
    });
  } finally { await w.store.unlock(); }

  w.clock.now = Date.parse("2026-11-13T18:00:00+09:00");
  expect(await processCardRequest({
    ...tickOptions(w, async () => { throw new Error("unlocked store needs no wait"); }),
    automaticDaily: true,
  })).toEqual({ status: "no_action", reason: "no_card_request" });
  expect((await queue.read()).requests).toMatchObject([
    { id: "card-auto-2026-11-13-7", status: "done", reason: "card_daily_covered" },
  ]);

  w.clock.now = Date.parse("2026-11-13T18:35:00+09:00");
  expect(await w.store.lock()).toBe(true);
  try {
    expect(await processCardRequest({
      ...tickOptions(w, async () => { throw new Error("settled evening coverage must not wait for the lock"); }),
      automaticDaily: true,
    })).toEqual({ status: "no_action", reason: "no_card_request" });
  } finally { await w.store.unlock(); }

  // A rejected daytime card settles backup slots once with card_daily_rejected so subsequent minutes stay lock-free.
  const rejectedWorld = await world();
  const rejectedQueue = cardRequests(rejectedWorld.dataDir, cardRuntime);
  const rejectedAt = new Date(Date.parse("2026-11-13T11:05:00+09:00")).toISOString();
  const slides = [];
  for (let i = 0; i < 5; i++) {
    const bytes = syntheticBackground(i), hash = sha256(bytes);
    const slide = { path: assetPath(rejectedWorld.dataDir, hash, "image/png"), sha256: hash, mimeType: "image/png" as const, referenceSha256: [] };
    await writePrivateAsset(slide, { bytes });
    slides.push(slide);
  }
  const candidate = createReviewCandidate({
    persona: "eunji", main: "rejected daily card", account: ACCOUNT, media: slides[0]!, slides, normalTheme: "card-news",
    createdAt: rejectedAt, publicMediaRoot: join(rejectedWorld.dataDir, "media"),
  });
  const sending = beginReviewDelivery(candidate, { attemptId: "reject-preview", chatId: "-123", threadId: 42, at: rejectedAt });
  const sent = settleReviewDelivery(sending, { state: "sent", messageId: 88, at: rejectedAt });
  const rejected = rejectReviewCandidate(sent, {
    contentHash: sent.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "reject-1", text: "거절", at: rejectedAt,
      userId: "1001", chatId: "-123", threadId: 42, callback: { queryId: "reject-1", previewMessageId: 88 } },
  });
  expect(await rejectedWorld.store.lock()).toBe(true);
  try {
    await rejectedWorld.store.save(candidate);
    await rejectedWorld.store.save(sending, candidate);
    await rejectedWorld.store.save(sent, sending);
    await rejectedWorld.store.save(rejected, sent);
  } finally { await rejectedWorld.store.unlock(); }
  await rejectedQueue.save({ ...(await rejectedQueue.read()), requests: [{
    id: "card-auto-2026-11-13-1", requestedAt: new Date(Date.parse("2026-11-13T11:00:00+09:00")).toISOString(),
    source: "auto", requesterId: "auto", status: "done", reason: null,
  }] });

  rejectedWorld.clock.now = Date.parse("2026-11-13T15:00:00+09:00");
  expect(await processCardRequest({
    ...tickOptions(rejectedWorld, async () => { throw new Error("unlocked store needs no wait"); }),
    automaticDaily: true,
  })).toEqual({ status: "no_action", reason: "no_card_request" });
  expect((await rejectedQueue.read()).requests).toMatchObject([
    { id: "card-auto-2026-11-13-1", status: "done", reason: null },
    { id: "card-auto-2026-11-13-3", status: "done", reason: "card_daily_rejected" },
  ]);

  rejectedWorld.clock.now = Date.parse("2026-11-13T15:01:00+09:00");
  expect(await rejectedWorld.store.lock()).toBe(true);
  try {
    expect(await processCardRequest({
      ...tickOptions(rejectedWorld, async () => { throw new Error("settled backup rejection must not wait for the lock"); }),
      automaticDaily: true,
    })).toEqual({ status: "no_action", reason: "no_card_request" });
  } finally { await rejectedWorld.store.unlock(); }
});

test("processCardRequest waits for a store lock that frees when a request is pending", async () => {
  const w = await world();
  await enqueuePending(w);
  expect(await w.store.lock()).toBe(true);
  let sleeps = 0;
  const generated: string[] = [];
  const result = await processCardRequest({ ...tickOptions(w, async () => { if (++sleeps === 3) await w.store.unlock(); }),
    generate: async (id): Promise<GenerateValue> => { generated.push(id); return { status: "busy" }; } });
  expect(result).toEqual({ status: "busy" });
  expect(sleeps).toBe(3);
  expect(generated).toEqual(["card-1"]);
  expect((await cardRequests(w.dataDir, cardRuntime).read()).requests[0]).toMatchObject({ id: "card-1", status: "pending", reason: null });
});

test("processCardRequest reports busy only after the wait limit", async () => {
  const w = await world();
  await enqueuePending(w);
  expect(await w.store.lock()).toBe(true);
  const sleeps: number[] = [];
  try {
    expect(await processCardRequest(tickOptions(w, async ms => { sleeps.push(ms); }))).toEqual({ status: "busy" });
    expect(sleeps).toHaveLength(40);
    expect(sleeps.every(ms => ms === 250)).toBe(true);
  } finally { await w.store.unlock(); }
});

function telegramFetch(sends: string[]) {
  return { timeoutMs: 1000, fetch: async (url: string): Promise<Response> => {
    const method = new URL(url).pathname.split("/").pop() ?? "";
    if (method === "sendMessage") sends.push(method);
    return Response.json({ ok: true, result: method === "getMe" ? { id: 9999, is_bot: true, username: "synthetic_bot" }
      : method === "getChat" ? { id: -123, type: "supergroup", is_forum: true }
      : method === "getUpdates" ? [] : { message_id: 77 } });
  } };
}

test("review-buttons poll skips the store lock once the card control is sent", async () => {
  const w = await world(), sends: string[] = [];
  const ports = { ...w.buttons, transport: telegramFetch(sends), sleep: async () => { throw new Error("a sent control needs no store lock"); } };
  expect((await runReviewButtons(["poll"], ports)).code).toBe(0);
  expect(sends).toHaveLength(1);
  expect(await w.store.lock()).toBe(true);
  try {
    const result = await runReviewButtons(["poll"], ports);
    expect(result).toMatchObject({ code: 0, value: { status: "polled" } });
    expect(sends).toHaveLength(1);
  } finally { await w.store.unlock(); }
});

test("review-buttons poll still waits for the store lock while the card control is unsent", async () => {
  const w = await world(), sends: string[] = [];
  expect(await w.store.lock()).toBe(true);
  let sleeps = 0;
  const held = await runReviewButtons(["poll"], { ...w.buttons, transport: telegramFetch(sends), sleep: async () => { sleeps++; } });
  expect(held).toEqual({ code: BUSY_EXIT, value: { status: "busy" } });
  expect(sleeps).toBe(40);
  sleeps = 0;
  const freed = await runReviewButtons(["poll"], { ...w.buttons, transport: telegramFetch(sends),
    sleep: async () => { if (++sleeps === 2) await w.store.unlock(); } });
  expect(freed.code).toBe(0);
  expect(sends).toHaveLength(1);
});

test("an existing card-news error status keeps exit 1", async () => {
  const w = await world();
  const result = await runReview(["card-news-tick", "unexpected"], w.generator);
  expect(result).toEqual({ code: 1, value: { status: "error", reason: "invalid_arguments" } });
});

test("review-buttons poll maps a held poll lock to deferred exit 75", async () => {
  const w = await world();
  await mkdir(dirname(w.buttons.offsetPath), { recursive: true });
  await using held = await acquireFileLock(w.buttons.offsetPath + ".flock", { wait: false });
  expect(held).not.toBeNull();
  const result = await runReviewButtons(["poll"], w.buttons);
  expect(result).toEqual({ code: BUSY_EXIT, value: { status: "busy" } });
});

test("review-buttons errors keep exit 1 and apply busy is unchanged", async () => {
  const w = await world();
  expect(await runReviewButtons(["bogus"], w.buttons)).toEqual({ code: 1, value: { status: "error", reason: "invalid_arguments" } });
  expect(await w.store.lock()).toBe(true);
  try {
    const result = await runReviewButtons(["apply"], { ...w.buttons, stdin: async () => "{}", sleep: async () => {} });
    expect(result).toEqual({ code: 1, value: { status: "busy" } });
  } finally { await w.store.unlock(); }
});
