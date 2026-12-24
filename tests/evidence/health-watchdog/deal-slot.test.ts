import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkHealth, executeHealth, parseHealthConfig } from "../../../src/runtime/health";
import { MAX_HISTORY, nextJobOutcome, parseJobOutcome, readJobOutcome, saveJobOutcome } from "../../../src/runtime/job-outcomes";
import type { ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const now = Date.parse("2026-11-25T14:00:00.000Z");
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

type Run = readonly [status: string, stopReason: string | null, exitCode?: number];
async function replay(runs: readonly Run[]) {
  const root = await createTempDir("sns-deal-slot-"); roots.push(root);
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["deal-collect"],
    dataDir: join(root, "data"), accountId: "123", ledgerPath: join(root, "alerts", "ledger.json"), chatId: "-100123456", topicId: 57 });
  for (const [index, [status, stopReason, exitCode = 0]] of runs.entries())
    await saveJobOutcome(config.outcomesDir, { job: "deal-collect", runId: `run-${index}`, startedAt: now - (runs.length - index) * 60_000,
      finishedAt: now, exitCode, timedOut: false, error: null, reason: null, status, ...(stopReason === null ? {} : { stopReason }) });
  return (await checkHealth(config, now)).findings;
}

test("a collected batch followed by refill and capped no-ops is not an empty slot", async () => {
  expect(await replay([
    ["collected", null],
    ...Array.from({ length: 6 }, (): Run => ["no_action", "deal_batch_available"]),
    ...Array.from({ length: 2 }, (): Run => ["no_action", "daily_cap_reached"]),
  ])).toEqual([]);
});

test("a closed refill window or a reached cap clears an earlier empty pair", async () => {
  const empty: Run = ["no_action", "not_enough_historical_low", 2];
  expect(await replay([empty, empty, ["no_action", "deal_refill_closed"]])).toEqual([]);
  expect(await replay([empty, empty, ["no_action", "daily_cap_reached"]])).toEqual([]);
});

test("two consecutive genuine empty collection attempts still alert under the first empty run id", async () => {
  const empty: Run = ["no_action", "not_enough_historical_low", 2];
  expect(await replay([["no_action", "deal_batch_available"], empty, ["busy", null, 75], empty])).toEqual([
    expect.objectContaining({ id: "deal-slot:run-1", kind: "deal_slot_empty", count: 2,
      detail: "deal-collect: two collection runs without a batch; last=no_action/not_enough_historical_low" })]);
});

test("an ongoing empty deal-collect streak keeps the first run id so executeHealth alerts once instead of spamming every refill", async () => {
  const root = await createTempDir("sns-deal-slot-dedup-"); roots.push(root);
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["deal-collect"],
    dataDir: join(root, "data"), accountId: "123", ledgerPath: join(root, "alerts", "ledger.json"),
    consecutiveFailures: 20, chatId: "-100123456", topicId: 57 });
  const sent: string[] = [];
  const transport: ReviewTelegramTransport = {
    timeoutMs: 1_000,
    fetch: async (url, init) => {
      const method = url.split("/").at(-1)!;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (method === "getMe") return Response.json({ ok: true, result: { id: 19, is_bot: true, username: "health_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -100123456, type: "supergroup", is_forum: true } });
      if (method === "sendMessage") {
        sent.push(String(body["text"]));
        return Response.json({ ok: true, result: { message_id: sent.length, message_thread_id: 57, chat: { id: -100123456 } } });
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
  const ports = { now: () => now, transport, telegram: { token: `123456:${"a".repeat(35)}`, expectedBotUsername: "health_bot" } };
  const record = (runId: string, startedAt: number, stopReason: string) =>
    saveJobOutcome(config.outcomesDir, { job: "deal-collect", runId, startedAt, finishedAt: startedAt + 5_000,
      exitCode: 2, timedOut: false, error: null, reason: null, status: "no_action", stopReason });

  await record("evening-1907", now - 90 * 60_000, "not_enough_historical_low");
  await record("evening-1937", now - 60 * 60_000, "collection_hourly_limit");
  expect((await executeHealth(config, ports)).status).toBe("sent");
  expect(sent).toHaveLength(1);

  await record("evening-2007", now - 30 * 60_000, "not_enough_historical_low");
  await record("evening-2037", now - 10_000, "collection_hourly_limit");
  const checked = await checkHealth(config, now);
  expect(checked.findings).toEqual([
    expect.objectContaining({ id: "deal-slot:evening-1907", kind: "deal_slot_empty",
      since: now - 90 * 60_000, count: 4, result: "no_action/collection_hourly_limit" }),
  ]);
  expect(await executeHealth(config, ports)).toMatchObject({ status: "no_action", reason: "already_reserved" });
  expect(sent).toHaveLength(1);
});

test("deal_slot_empty keeps its first run id across MAX_HISTORY rollover, suppresses legacy cutover duplicates, and recovers on collected", async () => {
  const root = await createTempDir("sns-deal-slot-rollover-"); roots.push(root);
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["deal-collect"],
    dataDir: join(root, "data"), accountId: "123", ledgerPath: join(root, "alerts", "ledger.json"),
    consecutiveFailures: 500, chatId: "-100123456", topicId: 57 });
  const sent: string[] = [];
  const transport: ReviewTelegramTransport = {
    timeoutMs: 1_000,
    fetch: async (url, init) => {
      const method = url.split("/").at(-1)!;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (method === "getMe") return Response.json({ ok: true, result: { id: 19, is_bot: true, username: "health_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -100123456, type: "supergroup", is_forum: true } });
      if (method === "sendMessage") {
        sent.push(String(body["text"]));
        return Response.json({ ok: true, result: { message_id: sent.length, message_thread_id: 57, chat: { id: -100123456 } } });
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
  // Build 205 consecutive empty runs (exceeding MAX_HISTORY = 200) using nextJobOutcome, including an exit-0 empty run.
  let state = null;
  const startAt = now - 210 * 60_000;
  for (let i = 0; i < MAX_HISTORY + 5; i++) {
    state = nextJobOutcome(state, {
      job: "deal-collect", runId: `empty-${i}`, startedAt: startAt + i * 60_000, finishedAt: startAt + i * 60_000 + 5_000,
      exitCode: i === 1 ? 0 : 2, timedOut: false, error: null, reason: null,
      status: "no_action", stopReason: i % 2 === 0 ? "not_enough_historical_low" : "collection_hourly_limit",
    });
  }
  await mkdir(config.outcomesDir, { recursive: true });
  await writeFile(join(config.outcomesDir, "deal-collect.json"), JSON.stringify(state) + "\n");
  expect((await checkHealth(config, now)).findings).toEqual([
    expect.objectContaining({ id: "deal-slot:empty-0", kind: "deal_slot_empty", since: startAt, count: MAX_HISTORY + 5 }),
  ]);

  // Seed a legacy ledger that already alerted on a later runId from the same streak: cutover must not re-alert.
  await mkdir(join(root, "alerts"), { recursive: true });
  const topicRoute = { chatId: "-100123456", topics: { 스하리: 57, 반하리: 57, 게시기록: 57, 팔로우기록: 57, 좋아요기록: 57 } };
  await writeFile(config.ledgerPath, JSON.stringify({
    version: 1, createdAt: now - 30 * 60_000, updatedAt: now - 30 * 60_000, route: topicRoute,
    batches: [{ id: "health-legacy", topic: "게시기록", historical: false,
      eventKeys: [`deal-slot:empty-${MAX_HISTORY + 4}`], state: "sent", reservedAt: now - 30 * 60_000, settledAt: now - 30 * 60_000, messageId: 1 }],
  }));
  const ports = { now: () => now, transport, telegram: { token: `123456:${"a".repeat(35)}`, expectedBotUsername: "health_bot" } };
  expect(await executeHealth(config, ports)).toMatchObject({ status: "no_action", reason: "already_reserved" });
  expect(sent).toHaveLength(0);

  // Recovery uses the real collected run, never an earlier exit-0 empty run.
  const recoveredAt = now + 60_000;
  await saveJobOutcome(config.outcomesDir, {
    job: "deal-collect", runId: "ok-1", startedAt: recoveredAt - 5_000, finishedAt: recoveredAt,
    exitCode: 0, timedOut: false, error: null, reason: null, status: "collected",
  });
  expect((await readJobOutcome(config.outcomesDir, "deal-collect"))?.dealEmptyStreak).toBeNull();
  expect(await executeHealth(config, { ...ports, now: () => recoveredAt + 1_000 })).toMatchObject({ status: "sent" });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("회복");
  // Legacy receipts without dealEmptyStreak still validate and upgrade smoothly.
  const { dealEmptyStreak: _dropped, ...legacy } = state!;
  expect(parseJobOutcome(legacy).dealEmptyStreak).toBeUndefined();
});
