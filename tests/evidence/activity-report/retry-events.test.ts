import { expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectEvents, executeActivityReport, planActivityReport, routeOf } from "../../../src/reporting/activity-report";
import type { ActivityReportPorts, ReporterConfig } from "../../../src/reporting/activity-report";
import { createLedgerStore, emptyLedger } from "../../../src/reporting/activity-report-state";
import type { LedgerBatch } from "../../../src/reporting/activity-report-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("a rejected comment-like retry gets a new notification without replaying its prior receipt", async () => {
  const root = await createTempDir("activity-retry-");
  try {
    const dataDir = join(root, "data");
    await mkdir(dataDir);
    const chatId = "-1001234567890", owner = "demo_acct", time = 1_793_100_000_000;
    const config: ReporterConfig = {
      version: 1, chatId,
      topics: { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 },
      ledgerPath: join(root, "state", "ledger.json"),
      accounts: [{ persona: "eunji", dataDir, namespace: "app", accountId: "7001", username: owner }],
    };
    const proof = {
      commenter: "bob", parentId: "4999", parentPermalink: `https://www.threads.com/@${owner}/post/Own1`,
      replyId: "6001", replyPermalink: "https://www.threads.com/@bob/post/Reply1",
      repliedAt: time, observedAt: time + 9000,
    };
    const first = { proof, attemptedAt: time + 10_000, status: "rejected", completedAt: time + 11_000 };
    const retry = { proof: { ...proof, observedAt: time + 19_000 }, attemptedAt: time + 20_000,
      status: "rejected", completedAt: time + 21_000 };
    const journalPath = join(dataDir, "reciprocity-7001.json");
    const snapshot = (commentLikes: readonly object[]) => JSON.stringify({
      version: 1, accountId: "7001", updatedAt: time + 30_000, entries: [], commentLikes,
    });
    let messageId = 100, batchId = 0;
    const ports: ActivityReportPorts = {
      now: () => time + 60_000, batchId: () => `retry-batch-${++batchId}`,
      telegram: { token: "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAA", expectedBotUsername: "report_bot" },
      transport: {
        timeoutMs: 1000,
        fetch: async (url, init) => {
          const body: Record<string, unknown> = JSON.parse(String(init.body));
          const method = url.slice(url.lastIndexOf("/") + 1);
          switch (method) {
            case "getMe": return Response.json({ ok: true, result: { is_bot: true, username: "report_bot" } });
            case "getChat": return Response.json({ ok: true, result: { id: Number(chatId), type: "supergroup", is_forum: true } });
            case "sendMessage": return Response.json({ ok: true, result: {
              message_id: ++messageId, chat: { id: Number(chatId) }, message_thread_id: body["message_thread_id"],
            } });
            default: throw new Error("Unexpected Telegram method");
          }
        },
      },
    };
    await writeFile(journalPath, snapshot([first]));
    expect((await executeActivityReport(config, ports)).counts.sentThisRun).toBe(1);
    const legacyKey = "eunji:app:7001:comment-like:6001:rejected";
    const prior = await createLedgerStore(config.ledgerPath).read();
    expect(prior?.batches[0]?.eventKeys).toEqual([legacyKey]);

    const source = snapshot([first, retry]);
    await writeFile(journalPath, source);
    const events = (await collectEvents(config)).events.filter(event => event.facts["kind"] === "comment-like");
    expect(events).toHaveLength(2);
    expect(events[0]?.key).toBe(legacyKey);
    expect(new Set(events.map(event => event.key)).size).toBe(2);
    expect(events.map(event => event.at)).toEqual([first.completedAt, retry.completedAt]);
    const planned = await planActivityReport(config, { now: ports.now });
    expect(planned.topics.find(topic => topic.topic === "좋아요기록")?.pending).toBe(1);

    expect((await executeActivityReport(config, ports)).counts.sentThisRun).toBe(1);
    const final = await createLedgerStore(config.ledgerPath).read();
    expect(final?.batches.map(batch => batch.eventKeys)).toEqual([[legacyKey], [events[1]?.key]]);
    expect((await planActivityReport(config, { now: ports.now })).counts.pending).toBe(0);
    expect(await readFile(journalPath, "utf8")).toBe(source);
  } finally {
    await removeTempDir(root);
  }
});

test.each(["sending", "uncertain"] as const)("an unconfirmed %s delivery stays covered without being counted as delivered", async state => {
  const root = await createTempDir("activity-unconfirmed-");
  try {
    const dataDir = join(root, "data"), time = 1_793_100_000_000;
    await mkdir(dataDir);
    const config: ReporterConfig = {
      version: 1, chatId: "-1001234567890",
      topics: { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 },
      ledgerPath: join(root, "state", "ledger.json"),
      accounts: [{ persona: "eunji", dataDir, namespace: "app", accountId: "7001" }],
    };
    await writeFile(join(dataDir, "reciprocity-7001.json"), JSON.stringify({
      version: 1, accountId: "7001", updatedAt: time + 30_000, entries: [],
      commentLikes: [{
        proof: { commenter: "bob", parentId: "4999", parentPermalink: "https://www.threads.com/@demo_acct/post/Own1",
          replyId: "6001", replyPermalink: "https://www.threads.com/@bob/post/Reply1", repliedAt: time, observedAt: time + 9000 },
        attemptedAt: time + 10_000, status: "succeeded", result: "done", completedAt: time + 11_000,
      }],
    }));
    const keys = (await collectEvents(config)).events.map(event => event.key);
    const base = { id: "reserved-batch", topic: "좋아요기록" as const, historical: true, eventKeys: keys, reservedAt: time + 40_000 };
    const batch: LedgerBatch = state === "sending" ? { ...base, state }
      : { ...base, state, settledAt: time + 41_000, failure: { phase: "send", kind: "uncertain", reason: "server" } };
    const store = createLedgerStore(config.ledgerPath);
    expect(await store.lock()).toBe(true);
    try { await store.save({ ...emptyLedger(routeOf(config), time + 40_000), updatedAt: time + 41_000, batches: [batch] }); }
    finally { await store.unlock(); }

    const result = await planActivityReport(config, { now: () => time + 60_000 });
    expect(result.counts).toMatchObject({ events: 1, delivered: 0, pending: 0 });
    expect((await store.read())?.batches).toEqual([batch]);
  } finally {
    await removeTempDir(root);
  }
});

test("reply retries retain both refused attempts without changing the original terminal delivery keys", async () => {
  const root = await createTempDir("activity-reply-retry-");
  try {
    const dataDir = join(root, "data"), time = 1_793_100_000_000;
    await mkdir(dataDir);
    const config: ReporterConfig = {
      version: 1, chatId: "-1001234567890",
      topics: { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 },
      ledgerPath: join(root, "state", "ledger.json"),
      accounts: [{ persona: "eunji", dataDir, namespace: "app", accountId: "7001" }],
    };
    const proof = { commenter: "bob", parentId: "4999", parentPermalink: "https://www.threads.com/@demo_acct/post/Own1",
      replyId: "6001", replyPermalink: "https://www.threads.com/@bob/post/Reply1", repliedAt: time, observedAt: time + 9000 };
    const refused = (attemptedAt: number) => ({
      targetUsername: "bob", proof: { ...proof, observedAt: attemptedAt - 1000 }, incomingText: "스하리",
      attemptedAt, completedAt: attemptedAt + 1000, status: "rejected", comment: { status: "pending", text: "반하리" },
    });
    const done = { targetUsername: "bob", proof: { ...proof, observedAt: time + 29_000 }, incomingText: "스하리",
      attemptedAt: time + 30_000, completedAt: time + 31_000, status: "succeeded",
      comment: { status: "done", text: "반하리", permalink: "https://www.threads.com/@demo_acct/post/OwnReply" } };
    await writeFile(join(dataDir, "reciprocity-7001.json"), JSON.stringify({
      version: 1, accountId: "7001", updatedAt: time + 40_000, entries: [],
      acknowledgements: [refused(time + 10_000), refused(time + 20_000), done],
    }));

    const events = (await collectEvents(config)).events.filter(event => event.facts["kind"] === "ack");
    expect(events).toHaveLength(3);
    expect(new Set(events.map(event => event.key)).size).toBe(3);
    expect(events[0]?.key).toBe("eunji:app:7001:ack:6001:rejected");
    expect(events[2]?.key).toBe("eunji:app:7001:ack:6001:succeeded");
    expect(events.map(event => event.at)).toEqual([time + 11_000, time + 21_000, time + 31_000]);
  } finally {
    await removeTempDir(root);
  }
});
