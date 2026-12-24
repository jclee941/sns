import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runActivityReport } from "../../../src/reporting/activity-report-cli";
import { collectEvents, executeActivityReport, parseReporterConfig, routeOf, TOPICS } from "../../../src/reporting/activity-report";
import type { ReporterConfig, Topic } from "../../../src/reporting/activity-report";
import { createLedgerStore } from "../../../src/reporting/activity-report-state";
import { runPerformanceReport } from "../../../src/reporting/performance-report-cli";
import { executePerformanceReport, parsePerformanceConfig } from "../../../src/reporting/performance-report";
import type { PerformanceConfig } from "../../../src/reporting/performance-report";
import { createFollowerSnapshotFile } from "../../../src/engagement/follower-snapshot";
import { DEAL_REVENUE_SOURCE, dealRevenuePath } from "../../../src/growth/deal-revenue";
import { createGrowthStore } from "../../../src/growth/growth-state";
import { causeKorean } from "../../../src/runtime/alert-korean";
import { runHealth } from "../../../src/runtime/health-cli";
import { executeHealth, parseHealthConfig } from "../../../src/runtime/health";
import type { HealthConfig } from "../../../src/runtime/health";
import { saveJobOutcome } from "../../../src/runtime/job-outcomes";
import type { ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-25T11:00:00Z");
const T = NOW - 3_600_000;
const BOT_TOKEN = ["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuv"].join("-");
const BOT_USER = "U0123456789";
const TG_TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const TG_CHAT = "-1001234567890";
const SLACK_TOPICS: Record<Topic, string> = {
  스하리: "C1000000001",
  반하리: "C1000000002",
  게시기록: "C1000000003",
  팔로우기록: "C1000000004",
  좋아요기록: "C1000000005",
};
const OPS_CHANNEL = "C2000000001";

let root = "";
let seq = 0;

beforeEach(async () => {
  root = await createTempDir("slack-reporting-");
  seq = 0;
  await mkdir(join(root, "data"), { recursive: true });
  await mkdir(join(root, "state"), { recursive: true });
  await mkdir(join(root, "outcomes"), { recursive: true });
});

afterEach(async () => {
  await removeTempDir(root);
});

function fakeSlackTransport() {
  const calls: { method: string; body: Record<string, unknown>; query: string }[] = [];
  let tsSeq = 100;
  const transport: ReviewTelegramTransport = {
    timeoutMs: 1_000,
    fetch: async (url, init) => {
      const parsed = new URL(url);
      const method = parsed.pathname.split("/").pop() ?? "";
      const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push({ method, body, query: parsed.searchParams.get("channel") ?? "" });
      if (method === "auth.test") {
        return Response.json({ ok: true, user_id: BOT_USER, bot_id: "B1", user: "ops_bot" });
      }
      if (method === "conversations.info") {
        const ch = parsed.searchParams.get("channel") ?? "";
        return Response.json({ ok: true, channel: { id: ch, is_im: false, is_mpim: false, is_archived: false, is_member: true } });
      }
      if (method === "chat.postMessage") {
        return Response.json({ ok: true, channel: body["channel"], ts: `1793100${++tsSeq}.123456` });
      }
      return Response.json({ ok: false, error: "unexpected_method" }, { status: 400 });
    },
  };
  return { calls, posts: () => calls.filter(c => c.method === "chat.postMessage"), transport };
}

function fakeTelegramTransport() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let msgId = 10;
  const transport: ReviewTelegramTransport = {
    timeoutMs: 1_000,
    fetch: async (url, init) => {
      const method = new URL(url).pathname.split("/").pop() ?? "";
      const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push({ method, body });
      if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "ops_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: Number(TG_CHAT), type: "supergroup", is_forum: true } });
      return Response.json({ ok: true, result: { message_id: ++msgId, chat: { id: Number(TG_CHAT) }, message_thread_id: body["message_thread_id"] } });
    },
  };
  return { calls, transport };
}

async function seedActivitySources() {
  const dataDir = join(root, "data");
  const own = (code: string) => `https://www.threads.com/@demo_acct/post/${code}`;
  const j = {
    version: 1,
    accountId: "7001",
    updatedAt: T + 10_000,
    entries: [
      { source: "discovery", targetUsername: "user_old", postId: "5002", attemptedAt: T - 500_000, status: "succeeded", completedAt: T - 400_000, actions: { follow: "done", like: "done", repost: "done" } },
      { source: "discovery", targetUsername: "user_a", postId: "5001", attemptedAt: T + 1_000, status: "succeeded", completedAt: T + 2_000, actions: { follow: "done", like: "done", repost: "done" } },
    ],
    acknowledgements: [{
      targetUsername: "bob",
      proof: { commenter: "bob", parentId: "4999", parentPermalink: own("Own1"), replyId: "6001", replyPermalink: "https://www.threads.com/@bob/post/R1", repliedAt: T + 1_500, observedAt: T + 2_000 },
      incomingText: "반하리~",
      attemptedAt: T + 3_000,
      status: "succeeded",
      completedAt: T + 4_000,
      comment: { status: "done", text: "반하리~", permalink: own("Resp1") },
    }],
    followReturns: [{
      source: "owner-followers",
      targetUsername: "dave",
      targetId: "9001",
      followedBy: true,
      observedAt: T + 4_500,
      attemptedAt: T + 5_000,
      status: "succeeded",
      action: "requested",
      completedAt: T + 6_000,
    }],
    commentLikes: [{
      proof: { commenter: "commenter1", parentId: "4999", parentPermalink: own("Own1"), replyId: "6002", replyPermalink: "https://www.threads.com/@commenter1/post/R2", repliedAt: T + 6_500, observedAt: T + 6_800 },
      attemptedAt: T + 7_000,
      status: "succeeded",
      result: "done",
      completedAt: T + 8_000,
    }],
  };
  await Bun.write(join(dataDir, "reciprocity-7001.json"), JSON.stringify(j));
  await mkdir(join(dataDir, "drafts"), { recursive: true });
  await Bun.write(join(dataDir, "drafts", "d1.json"), JSON.stringify({
    id: "d1",
    createdAt: new Date(T + 9_000).toISOString(),
    kind: "normal",
    persona: "eunji",
    normalStyle: "x",
    main: `오늘 일상 기록 ${"가".repeat(40)}`,
    reply: "",
    links: [],
    status: "published",
    mainId: "1001",
    mainAttemptedAt: new Date(T + 9_500).toISOString(),
    mainPublishedAt: new Date(T + 10_000).toISOString(),
    publishedAt: new Date(T + 10_000).toISOString(),
    publishChannel: "browser",
    mainPermalink: "https://www.threads.com/@demo_acct/post/D1",
    images: [],
  }));
}

describe("Slack activity-report", () => {
  test("validates Slack config, filters pre-cutover events with since, dispatches to 5 Slack channels, and preserves Telegram compat", async () => {
    await seedActivitySources();
    const ledgerPath = join(root, "state", "activity-slack.json");
    const cfgRaw = {
      provider: "slack",
      version: 1,
      topics: SLACK_TOPICS,
      ledgerPath,
      since: T,
      accounts: [{ persona: "eunji", dataDir: join(root, "data"), namespace: "app", accountId: "7001", username: "demo_acct" }],
    };
    const cfg = parseReporterConfig(cfgRaw);
    expect(cfg.provider).toBe("slack");

    expect(() => parseReporterConfig({ ...cfgRaw, topics: {} })).toThrow();
    expect(() => parseReporterConfig({ ...cfgRaw, chatId: "-100123" })).toThrow();
    expect(() => parseReporterConfig({ ...cfgRaw, batchWindowMinutes: -1 })).toThrow();
    expect(() => parseReporterConfig({
      version: 1,
      chatId: TG_CHAT,
      topics: { 스하리: 11, 반하리: 11, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 },
      ledgerPath,
      accounts: cfg.accounts,
    })).toThrow();

    const collected = await collectEvents(cfg, NOW);
    expect(collected.events.some(e => e.at < T)).toBe(false);
    expect(collected.events.length).toBeGreaterThanOrEqual(5);

    const slack = fakeSlackTransport();
    const res = await executeActivityReport(cfg, {
      now: () => NOW,
      batchId: () => `b${++seq}`,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(res.status).toBe("executed");
    expect(res.topics.map(t => t.topic)).toEqual([...TOPICS]);
    expect(res.topics.every(t => t.outcome === "sent")).toBe(true);
    expect(slack.posts().map(p => p.body["channel"])).toEqual(TOPICS.map(t => SLACK_TOPICS[t]));

    const ledger = await createLedgerStore(ledgerPath).read();
    expect(ledger?.route).toEqual(routeOf(cfg));
    expect(ledger?.batches.every(b => b.state === "sent" && typeof b.messageId === "string" && /^\d{10,16}\.\d{6}$/.test(b.messageId))).toBe(true);

    const cliSlack = fakeSlackTransport();
    const cli = await runActivityReport(["execute", "--config", "/tmp/unused.json"], {
      ambient: { SNS_ACTIVITY_SLACK_PATH: "/run/secrets/activity-slack" },
      readConfig: async () => ({ ...cfgRaw, ledgerPath: join(root, "state", "activity-slack-2.json") }),
      telegramEnvironment: async path => {
        expect(path).toBe("/run/secrets/activity-slack");
        return { SNS_SLACK_BOT_TOKEN: BOT_TOKEN, SNS_SLACK_BOT_USER: BOT_USER };
      },
      transport: cliSlack.transport,
      now: () => NOW,
      batchId: () => `c${++seq}`,
    });
    expect(cli.code).toBe(0);

    const tgLedgerPath = join(root, "state", "activity-tg.json");
    const tgCfg = parseReporterConfig({
      version: 1,
      chatId: TG_CHAT,
      topics: { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 },
      ledgerPath: tgLedgerPath,
      accounts: cfg.accounts,
    }) as ReporterConfig;
    const tg = fakeTelegramTransport();
    const tgRes = await executeActivityReport(tgCfg, {
      now: () => NOW,
      batchId: () => `tg${++seq}`,
      transport: tg.transport,
      telegram: { token: TG_TOKEN, expectedBotUsername: "ops_bot" },
    });
    expect(tgRes.status).toBe("executed");
    const tgLedger = await createLedgerStore(tgLedgerPath).read();
    expect(tgLedger?.batches.every(b => typeof b.messageId === "number")).toBe(true);
  });

  test("consolidates multiple topics into one Slack digest, collapses bundle sub-events, and defers engagement within batchWindowMinutes", async () => {
    await seedActivitySources();
    const sharedChannel = "C3000000001";
    const mergedLedger = join(root, "state", "activity-merged.json");
    const mergedCfg = parseReporterConfig({
      provider: "slack",
      version: 1,
      topics: {
        스하리: sharedChannel,
        반하리: sharedChannel,
        팔로우기록: sharedChannel,
        좋아요기록: sharedChannel,
      },
      ledgerPath: mergedLedger,
      since: T,
      collapseBundleSubEvents: true,
      accounts: [{ persona: "eunji", dataDir: join(root, "data"), namespace: "app", accountId: "7001", username: "demo_acct" }],
    });

    const collected = await collectEvents(mergedCfg, NOW);
    expect(collected.events.some(e => e.topic === "게시기록")).toBe(false);
    expect(collected.events.some(e => e.facts["kind"] === "follow" || e.facts["kind"] === "like")).toBe(false);
    expect(collected.events.some(e => e.facts["kind"] === "follow-return")).toBe(true);
    expect(collected.events.some(e => e.facts["kind"] === "comment-like")).toBe(true);

    const slack = fakeSlackTransport();
    const mergedRes = await executeActivityReport(mergedCfg, {
      now: () => NOW,
      batchId: () => `m${++seq}`,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(mergedRes.status).toBe("executed");
    expect(slack.posts().length).toBe(1);
    const blocks = slack.posts()[0]?.body["blocks"] as { type: string; text?: { text: string } }[];
    expect(blocks[0]?.type).toBe("header");
    expect(blocks[blocks.length - 1]?.type).toBe("context");
    const bodyText = blocks.filter(b => b.type === "section").map(b => b.text?.text ?? "").join("\n");
    expect(bodyText).toContain("*스하리 (1건)*");
    expect(bodyText).toContain("*반하리 (1건)*");
    expect(bodyText).toContain("*팔로우기록 (1건)*");
    expect(bodyText).toContain("*좋아요기록 (1건)*");
    expect(bodyText).toContain("`19:00`");
    expect(bodyText).not.toContain("🕒 ");
    expect(mergedRes.topics.find(t => t.topic === "게시기록")?.outcome).toBe("idle");

    const replay = await executeActivityReport(mergedCfg, {
      now: () => NOW + 1_000,
      batchId: () => `m${++seq}`,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(replay.counts.sentThisRun).toBe(0);
    expect(slack.posts().length).toBe(1);

    const batchedChannel = "C3000000002";
    const batchLedger = join(root, "state", "activity-batched.json");
    const batchCfg = parseReporterConfig({
      provider: "slack",
      version: 1,
      topics: {
        스하리: batchedChannel,
        반하리: batchedChannel,
        게시기록: batchedChannel,
      },
      ledgerPath: batchLedger,
      since: T,
      batchWindowMinutes: 30,
      batchMaxEvents: 5,
      collapseBundleSubEvents: true,
      accounts: mergedCfg.accounts,
    });

    const batchSlack = fakeSlackTransport();
    const earlyAt = T + 60_000;
    const early = await runActivityReport(["execute", "--config", "/tmp/unused.json"], {
      ambient: { SNS_ACTIVITY_SLACK_PATH: "/run/secrets/activity-slack" },
      readConfig: async () => batchCfg,
      telegramEnvironment: async () => ({ SNS_SLACK_BOT_TOKEN: BOT_TOKEN, SNS_SLACK_BOT_USER: BOT_USER }),
      transport: batchSlack.transport,
      now: () => earlyAt,
      batchId: () => `bw${++seq}`,
    });
    expect(early.code).toBe(0);
    if (early.value.status === "executed") {
      expect(early.value.topics.find(t => t.topic === "게시기록")?.outcome).toBe("sent");
      expect(early.value.topics.find(t => t.topic === "스하리")?.outcome).toBe("deferred");
      expect(early.value.topics.find(t => t.topic === "반하리")?.outcome).toBe("deferred");
    }
    expect(batchSlack.posts().length).toBe(1);

    const later = await executeActivityReport(batchCfg, {
      now: () => T + 35 * 60_000,
      batchId: () => `bw${++seq}`,
      transport: batchSlack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(later.topics.find(t => t.topic === "스하리")?.outcome).toBe("sent");
    expect(later.topics.find(t => t.topic === "반하리")?.outcome).toBe("sent");
    expect(batchSlack.posts().length).toBe(2);
  });
});

describe("Slack performance-report and health", () => {
  test("performance-report sends to Slack channel, enforces route_mismatch against Telegram ledger, and preserves Telegram compat", async () => {
    const ledgerPath = join(root, "state", "perf-slack.json");
    const cfg = parsePerformanceConfig({
      provider: "slack",
      version: 1,
      channelId: OPS_CHANNEL,
      ledgerPath,
      account: { persona: "eunji", accountId: "7001", username: "demo_acct", dataDir: join(root, "data") },
    });
    expect(cfg.provider).toBe("slack");

    const slack = fakeSlackTransport();
    const result = await executePerformanceReport(cfg, {
      now: () => NOW,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(result.status).toBe("sent");
    expect(result.ledger?.state).toBe("sent");
    expect(typeof result.ledger?.messageId).toBe("string");
    expect(slack.posts()[0]?.body["channel"]).toBe(OPS_CHANNEL);

    const cliSlack = fakeSlackTransport();
    const cliRes = await runPerformanceReport(["execute", "--config", "/tmp/perf.json"], {
      ambient: { SNS_ACTIVITY_TELEGRAM_PATH: "/run/secrets/activity-telegram/config" },
      readConfig: async () => ({
        provider: "slack",
        version: 1,
        channelId: OPS_CHANNEL,
        ledgerPath: join(root, "state", "perf-cli.json"),
        account: { persona: "eunji", accountId: "7001", username: "demo_acct", dataDir: join(root, "data") },
      }),
      telegramEnvironment: async path => {
        expect(path).toBe("/run/secrets/activity-telegram/config");
        return { SNS_SLACK_BOT_TOKEN: BOT_TOKEN, SNS_SLACK_BOT_USER: BOT_USER };
      },
      transport: cliSlack.transport,
      now: () => NOW,
    });
    expect(cliRes.code).toBe(0);

    const tgCfg: PerformanceConfig = parsePerformanceConfig({
      version: 1,
      chatId: TG_CHAT,
      topicId: 57,
      ledgerPath: join(root, "state", "perf-tg.json"),
      account: { persona: "eunji", accountId: "7001", username: "demo_acct", dataDir: join(root, "data") },
    });
    const tg = fakeTelegramTransport();
    const tgRes = await executePerformanceReport(tgCfg, {
      now: () => NOW,
      transport: tg.transport,
      telegram: { token: TG_TOKEN, expectedBotUsername: "ops_bot" },
    });
    expect(tgRes.status).toBe("sent");
    expect(typeof tgRes.ledger?.messageId).toBe("number");

    const mixedCfg = parsePerformanceConfig({
      provider: "slack",
      version: 1,
      channelId: OPS_CHANNEL,
      ledgerPath: join(root, "state", "perf-tg.json"),
      account: { persona: "eunji", accountId: "7001", username: "demo_acct", dataDir: join(root, "data") },
    });
    const mismatch = await executePerformanceReport(mixedCfg, {
      now: () => NOW,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(mismatch.status).toBe("error");
    expect(mismatch.reason).toBe("route_mismatch");
  });

  test("performance-report sends upgraded Coupang revenue (MTD/views) and reciprocity Block Kit payload once per day", async () => {
    const dataDir = join(root, "data");
    const accountId = "7001";
    const dayMs = 86_400_000;
    const sample1 = Date.parse("2026-11-24T18:37:00+09:00");
    const sample2 = Date.parse("2026-11-25T18:37:00+09:00");
    const reportAt = Date.parse("2026-11-25T18:40:00+09:00");
    const dealPublishedAt = Date.parse("2026-11-24T12:00:00+09:00");

    await mkdir(join(dataDir, "drafts"), { recursive: true });
    await Bun.write(join(dataDir, "drafts", "deal-1.json"), JSON.stringify({
      id: "deal-1",
      kind: "normal",
      normalTheme: "coupang-deal",
      status: "published",
      mainId: "8801",
      mainPermalink: "https://www.threads.com/@demo_acct/post/8801",
      ownerReview: { account: { namespace: "app", id: accountId, username: "demo_acct" } },
    }));
    const store = createGrowthStore(dataDir, accountId);
    const counts = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };
    await store.record({
      version: 1, accountId, username: "demo_acct", capturedAt: sample1, since: sample1 - 7 * dayMs,
      followers: 2400, account: counts, posts: [], hasMorePosts: false,
    });
    await store.record({
      version: 1, accountId, username: "demo_acct", capturedAt: sample2, since: sample2 - 7 * dayMs,
      followers: 2450, account: counts, hasMorePosts: false,
      posts: [{
        ...counts, replies: 4, id: "8801", text: "특가", permalink: "https://www.threads.com/@demo_acct/post/8801",
        publishedAt: dealPublishedAt, kind: "normal", style: null, theme: "coupang-deal", views: 620, audienceReplies: 4,
      }],
    });

    await Bun.write(join(dataDir, `reciprocity-${accountId}.json`), JSON.stringify({
      version: 1,
      accountId,
      updatedAt: reportAt,
      entries: [
        { source: "discovery", targetUsername: "cohort_1", targetWebId: "9001", postId: "1", attemptedAt: sample2 - 2 * dayMs, completedAt: sample2 - 2 * dayMs, status: "succeeded", reengage: false, actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } },
        { source: "discovery", targetUsername: "new_1", targetWebId: "9002", postId: "2", attemptedAt: sample1 + 3_600_000, completedAt: sample1 + 3_600_000, status: "succeeded", reengage: false, actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } },
        { source: "discovery", targetUsername: "cohort_1", targetWebId: "9001", postId: "3", attemptedAt: sample1 + 7_200_000, completedAt: sample1 + 7_200_000, status: "succeeded", reengage: true, actions: { follow: "already", like: "done", repost: "done" }, comment: { status: "already" } },
      ],
      acknowledgements: [{ attemptedAt: sample1 + 3_600_000, completedAt: sample1 + 3_600_000, status: "succeeded" }],
      commentLikes: [{ attemptedAt: sample1 + 3_600_000, completedAt: sample1 + 3_600_000, status: "succeeded" }],
      followReturns: [{ attemptedAt: sample1 + 3_600_000, completedAt: sample1 + 3_600_000, status: "succeeded" }],
      unfollows: [{ origin: "back-delete", attemptedAt: sample1 + 3_600_000, completedAt: sample1 + 3_600_000, status: "succeeded" }],
    }));
    await createFollowerSnapshotFile(join(dataDir, `reciprocity-${accountId}-follower-snapshot.json`), accountId).save({
      ownerId: accountId,
      ownerUsername: "demo_acct",
      observedAt: sample2,
      members: [{ id: "9001", firstSeen: sample2, lastSeen: sample2 }],
    });
    await Bun.write(dealRevenuePath(dataDir, accountId), JSON.stringify({
      version: 1,
      source: DEAL_REVENUE_SOURCE,
      accountId,
      channel: { id: "demo001", since: "2026-11-20" },
      days: [
        { day: "2026-11-10", observedAt: reportAt, clicks: 4, orders: 1, cancels: 0, commission: 500 },
        { day: "2026-11-24", observedAt: reportAt, clicks: 3, orders: 2, cancels: 0, commission: 1400, deal: { clicks: 3, orders: 2, commission: 1400 } },
      ],
    }));

    const cfg = parsePerformanceConfig({
      provider: "slack",
      version: 1,
      channelId: OPS_CHANNEL,
      ledgerPath: join(root, "state", "perf-upgraded.json"),
      account: { persona: "eunji", accountId, username: "demo_acct", dataDir },
    });
    const slack = fakeSlackTransport();
    const first = await executePerformanceReport(cfg, {
      now: () => reportAt,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(first.status).toBe("sent");
    expect(slack.posts()).toHaveLength(1);
    const blocks = slack.posts()[0]?.body["blocks"] as { type: string; fields?: { text: string }[]; text?: { text: string } }[];
    const kpiBlock = blocks.find(b => b.type === "section" && b.fields !== undefined);
    expect(kpiBlock?.fields?.map(f => f.text)).toEqual([
      "*팔로워*\n*2,450명* (전날 18:37 대비 +50, +2.1%)",
      "*교류 (11/24 18:37~11/25 18:37)*\n스하리 2 · 댓글 2 · 답글 1",
      "*어제 파트너스 (11-24)*\n클릭 3 · 주문 2건 · 취소 0건 · 수수료 1,400원",
      "*신규 스하리 맞팔 (1~7일 전)*\n1/1명 유지 (100.0%, 스냅샷 기준)",
      "*이번 달 파트너스 (11-01~11-24)*\n클릭 7 (2/24일) · 주문 3건 (2/24일) · 취소 0건 (2/24일) · 수수료 1,900원 (2/24일)",
    ]);
    const sectionTexts = blocks.filter(b => b.type === "section" && b.text !== undefined).map(b => b.text!.text);
    expect(sectionTexts.some(t => t.includes("🤝 *스하리 · 반하리 성과*") && t.includes("• *스하리*: 신규 1 · 또하리 1 (댓글 2)"))).toBe(true);
    expect(sectionTexts.some(t => t.includes("🛒 *쿠팡 파트너스 · 특가*") && t.includes("특가 글 최근 7일(1편)"))).toBe(true);

    const second = await executePerformanceReport(cfg, {
      now: () => reportAt + 600_000,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(second).toMatchObject({ status: "no_action", reason: "already_sent" });
    expect(slack.posts()).toHaveLength(1);
  });

  test("health sends failure and recovery alerts to Slack and supports alert-korean Slack codes", async () => {
    expect(causeKorean(["slack_config"])).toBe("슬랙 설정이 올바르지 않음");
    expect(causeKorean(["slack_unavailable"])).toBe("슬랙에 연결하지 못함");
    expect(causeKorean(["slack_wait"])).toBe("슬랙 요청 한도로 대기 중");

    const outcomesDir = join(root, "outcomes");
    const ledgerPath = join(root, "state", "health-slack.json");
    for (let i = 1; i <= 2; i++) {
      await saveJobOutcome(outcomesDir, {
        job: "comments",
        runId: `fail-${i}`,
        finishedAt: NOW - 10_000 + i * 1_000,
        exitCode: 1,
        timedOut: false,
        error: "slack_unavailable",
        reason: null,
      });
    }
    const cfg: HealthConfig = parseHealthConfig({
      provider: "slack",
      version: 1,
      channelId: OPS_CHANNEL,
      outcomesDir,
      jobs: ["comments"],
      dataDir: join(root, "data"),
      accountId: "7001",
      ledgerPath,
      consecutiveFailures: 2,
      deferredRuns: 3,
    });
    const slack = fakeSlackTransport();
    const alertRes = await executeHealth(cfg, {
      now: () => NOW,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(alertRes.status).toBe("sent");
    expect(alertRes.findings.some(f => f.kind === "job_failure" && f.job === "comments")).toBe(true);
    expect(slack.posts().length).toBe(1);
    expect(slack.posts()[0]?.body["channel"]).toBe(OPS_CHANNEL);

    const ledgerRaw = JSON.parse(await readFile(ledgerPath, "utf8")) as { batches: { messageId?: unknown }[] };
    expect(typeof ledgerRaw.batches[0]?.messageId).toBe("string");

    await saveJobOutcome(outcomesDir, {
      job: "comments",
      runId: "ok-1",
      finishedAt: NOW + 5_000,
      exitCode: 0,
      timedOut: false,
      error: null,
      reason: null,
    });
    const recovery = await runHealth(["execute", "--config", "/tmp/health.json"], {
      ambient: { SNS_HEALTH_SLACK_PATH: "/run/secrets/health-slack" },
      readConfig: async () => cfg,
      readCredentials: async path => {
        expect(path).toBe("/run/secrets/health-slack");
        return { SNS_SLACK_BOT_TOKEN: BOT_TOKEN, SNS_SLACK_BOT_USER: BOT_USER };
      },
      transport: slack.transport,
      now: () => NOW + 10_000,
    });
    expect(recovery.code).toBe(0);
    expect(recovery.value.status).toBe("sent");
    expect(slack.posts().length).toBe(2);
  });

  test("delivers performance report containing channel trend section within 48 Block Kit blocks", async () => {
    const dataDir = join(root, "data");
    const accountId = "7001";
    const dayMs = 86_400_000;
    const reportAt = Date.parse("2026-11-25T18:40:00+09:00");
    const store = createGrowthStore(dataDir, accountId);
    for (let i = 7; i >= 0; i--) {
      const capturedAt = Date.parse("2026-11-25T18:37:00+09:00") - i * dayMs;
      await store.record({
        version: 1,
        accountId,
        username: "demo_acct",
        capturedAt,
        since: capturedAt - 7 * dayMs,
        followers: 2400 + (7 - i) * 50,
        account: i === 0 ? { views: 20000, likes: 500, replies: 600, reposts: 200, quotes: 0 } : { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 },
        hasMorePosts: false,
        posts: i === 0 ? [{
          id: "9901",
          text: "재밌는 썰 하나 풀어볼까?",
          permalink: "https://www.threads.com/@demo_acct/post/9901",
          publishedAt: capturedAt - dayMs,
          kind: "normal",
          style: null,
          theme: "text-story",
          views: 420,
          likes: 3,
          replies: 40,
          reposts: 5,
          quotes: 0,
          audienceReplies: 40,
        }] : [],
      });
    }
    const cfg = parsePerformanceConfig({
      provider: "slack",
      version: 1,
      channelId: OPS_CHANNEL,
      ledgerPath: join(root, "state", "perf-trend.json"),
      account: { persona: "eunji", accountId, username: "demo_acct", dataDir },
    });
    const slack = fakeSlackTransport();
    const res = await executePerformanceReport(cfg, {
      now: () => reportAt,
      transport: slack.transport,
      slack: { token: BOT_TOKEN, expectedBotUser: BOT_USER },
    });
    expect(res.status).toBe("sent");
    const blocks = slack.posts()[0]?.body["blocks"] as { type: string; text?: { text: string } }[];
    expect(blocks.length).toBeLessThanOrEqual(48);
    expect(blocks.some(b => b.type === "section" && b.text?.text.includes("📌 *채널 추이 · 콘텐츠 성과*"))).toBe(true);
  });
});
