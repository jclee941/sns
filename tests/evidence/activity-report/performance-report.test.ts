import { afterEach, beforeEach, expect, test } from "bun:test";
import { OUTCOME_CLOCK_SKEW_MS } from "../../../src/runtime/health";
import { createFollowerSnapshotFile } from "../../../src/engagement/follower-snapshot";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGrowthStore } from "../../../src/growth/growth-state";
import { DEAL_REVENUE_SOURCE, dealRevenuePath } from "../../../src/growth/deal-revenue";
import type { GrowthSnapshot } from "../../../src/growth/growth";
import { readChannelTrendLines } from "../../../src/reporting/channel-trend-report";
import { computeTrend } from "../../../src/growth/growth-trend";
import { executePerformanceReport, parsePerformanceConfig, planPerformanceReport, planPerformanceSnapshot } from "../../../src/reporting/performance-report";
import { publishMediaHealthPath, recordPublishMediaBlocked, recordPublishMediaHealthy } from "../../../src/review/publish-media-health";
import { saveJobOutcome } from "../../../src/runtime/job-outcomes";
import type { PerformanceConfig, PerformanceLedger } from "../../../src/reporting/performance-report";
import { runPerformanceReport } from "../../../src/reporting/performance-report-cli";
import type { PerformanceCliPorts } from "../../../src/reporting/performance-report-cli";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const CHAT = "-1001234567890", TOPIC = 77, BOT = "sns_activity_bot", TOKEN = "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ", ACCOUNT = "7001";
const DAY = 86_400_000;
const kst = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+09:00`);
let root = "";
beforeEach(async () => { root = await createTempDir("performance-report-"); });
afterEach(async () => { await removeTempDir(root); });

const dataDir = () => join(root, "data"), ledgerPath = () => join(root, "state", "performance-ledger.json");
const raw = () => ({ version: 1, chatId: CHAT, topicId: TOPIC, ledgerPath: ledgerPath(),
  account: { persona: "eunji", accountId: ACCOUNT, username: "eunji.owner", dataDir: dataDir() } });
const config = (): PerformanceConfig => parsePerformanceConfig(raw());

async function samples(list: readonly (readonly [number, number, GrowthSnapshot["linkClicks"]?])[]): Promise<void> {
  const store = createGrowthStore(dataDir(), ACCOUNT);
  for (const [capturedAt, followers, linkClicks] of list) await store.record({
    version: 1, accountId: ACCOUNT, username: "eunji.owner", capturedAt, since: capturedAt - 7 * DAY,
    followers, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts: [], hasMorePosts: false,
    ...(linkClicks === undefined ? {} : { linkClicks }),
  });
}
async function journal(body: { entries: object[]; acknowledgements?: object[] }): Promise<void> {
  await Bun.write(join(dataDir(), `reciprocity-${ACCOUNT}.json`), JSON.stringify({ version: 1, accountId: ACCOUNT, updatedAt: 0, ...body }));
}
/** Nov 3..10 evening samples (217 -> 591 -> 727), plus window engagement and two unresolved exchanges. */
async function seedWeek(): Promise<void> {
  const days = ["2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"];
  const followers = [217, 260, 300, 350, 420, 500, 591, 727];
  await samples(days.map((day, i) => [kst(day, "18:37"), followers[i] ?? 0] as const));
  const inWindow = kst("2026-11-10", "12:00"), before = kst("2026-11-09", "12:00");
  await journal({
    entries: [
      { attemptedAt: inWindow, status: "succeeded", comment: { status: "done" } },
      { attemptedAt: inWindow + 1, status: "succeeded", comment: { status: "already" } },
      { attemptedAt: inWindow + 2, status: "succeeded" },
      { attemptedAt: before, status: "succeeded", comment: { status: "done" } },
      { attemptedAt: inWindow + 3, status: "uncertain" },
      { attemptedAt: before + 1, status: "uncertain" },
      // Eight days old: still unresolved for good, but outside the recent count.
      { attemptedAt: before - 8 * 86_400_000, status: "uncertain" },
    ],
    acknowledgements: [{ completedAt: inWindow + 5, status: "succeeded" }],
  });
}

type Call = { readonly method: string; readonly body: Record<string, unknown> };
function fakeTelegram(send?: (body: Record<string, unknown>) => Response) {
  const calls: Call[] = [];
  let message = 500;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = url.split("/").pop() ?? "", body: Record<string, unknown> = JSON.parse(String(init.body));
    calls.push({ method, body });
    if (method === "getMe") return json({ ok: true, result: { is_bot: true, username: BOT } });
    if (method === "getChat") return json({ ok: true, result: { id: Number(CHAT), type: "supergroup", is_forum: true } });
    return send?.(body) ?? json({ ok: true, result: { message_id: ++message, chat: { id: Number(CHAT) }, message_thread_id: body["message_thread_id"] } });
  };
  return { calls, sends: () => calls.filter(call => call.method === "sendMessage"), transport: { fetch, timeoutMs: 1000 } };
}
type Telegram = ReturnType<typeof fakeTelegram>;
const execute = (telegram: Telegram, now: number) =>
  executePerformanceReport(config(), { now: () => now, transport: telegram.transport, telegram: { token: TOKEN, expectedBotUsername: BOT } });
const ledger = async (): Promise<PerformanceLedger> => JSON.parse(await readFile(ledgerPath(), "utf8"));
const exists = async (path: string) => stat(path).then(() => true, () => false);

test("before 18:30 KST nothing is due and nothing is sent or written", async () => {
  await seedWeek();
  const telegram = fakeTelegram();
  const result = await execute(telegram, kst("2026-11-10", "18:29"));
  expect(result).toMatchObject({ status: "no_action", day: "2026-11-10", reason: "before_window" });
  expect(telegram.calls).toHaveLength(0);
  expect(await exists(ledgerPath())).toBe(false);
});

test("the report sums exact Coupang-host links from the latest growth sample and omits historical channel figures", async () => {
  await samples([
    [kst("2026-11-09", "18:37"), 10, [{ url: "https://link.coupang.com/a/old", clicks: 99 }]],
    [kst("2026-11-10", "18:37"), 11, [
      { url: "https://link.coupang.com/a/first", clicks: 4 },
      { url: "https://link.coupang.com/a/second", clicks: 3 },
      { url: "https://link.coupang.com.example.test/a/other", clicks: 50 },
      { url: "https://example.test/a/other", clicks: 100 },
    ]],
  ]);
  await writeFile(dealRevenuePath(dataDir(), ACCOUNT), JSON.stringify({
    version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT,
    days: [{ day: "2026-11-09", observedAt: kst("2026-11-10", "15:41"), clicks: 12,
      deal: { clicks: 5, orders: 2, commission: 1000 } }],
  }));
  const plan = await planPerformanceReport(config(), kst("2026-11-10", "18:40"));
  expect(plan.status).toBe("due");
  expect(plan.report?.text).toContain("쿠팡 파트너스 어제(11-09): 클릭 12");
  expect(plan.report?.text).not.toContain("특가 채널");
  expect(plan.report?.text.split("\n").filter(line => line.startsWith("특가 링크 클릭"))).toEqual([
    "특가 링크 클릭(스레드 집계) 최근 7일: 7회",
  ]);
});

test("channel totals count known days per metric within the registered date range", async () => {
  const now = kst("2026-11-29", "18:40");
  await samples([[kst("2026-11-29", "18:37"), 10]]);
  await writeFile(dealRevenuePath(dataDir(), ACCOUNT), JSON.stringify({
    version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT,
    channel: { id: "registered_A-1", since: "2026-11-26" },
    days: [
      { day: "2026-11-25", observedAt: now, deal: { clicks: 99, orders: 99, commission: 9999 } },
      { day: "2026-11-27", observedAt: now, deal: { clicks: 5, orders: 0 } },
      { day: "2026-11-28", observedAt: now, deal: { orders: 0 } },
    ],
  }));
  const plan = await planPerformanceReport(config(), now);
  expect(plan.report?.text.split("\n").filter(line => line.startsWith("특가 채널"))).toEqual([
    "특가 채널 registered_A-1 어제(11-28): 클릭 미수집 · 주문 0건 · 수수료 미수집",
    "특가 채널 registered_A-1 최근 7일(11-26~11-28): 클릭 5 (1/3일) · 주문 0건 (2/3일) · 수수료 미수집 (0/3일)",
    "특가 채널 registered_A-1 이번 달 누적(11-26~11-28): 클릭 5 (1/3일) · 주문 0건 (2/3일) · 수수료 미수집 (0/3일)",
  ]);
});

test("the report omits link clicks when the latest sample has no observation", async () => {
  await samples([
    [kst("2026-11-09", "18:37"), 10, [{ url: "https://link.coupang.com/a/old", clicks: 4 }]],
    [kst("2026-11-10", "18:37"), 11],
  ]);
  const plan = await planPerformanceReport(config(), kst("2026-11-10", "18:40"));
  expect(plan.status).toBe("due");
  expect(plan.report?.text).not.toContain("특가 링크 클릭");
});

test("the report adds a separate repetition block after Partners using published card receipts", async () => {
  const capturedAt = kst("2026-11-10", "18:37"), publishedAt = kst("2026-11-09", "23:59");
  const counts = { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };
  const posts = ["이걸 어떻게 쓸까?", "다들 써 봤어?", "새 소식이야.", "다음 소식도 있어."].map((text, i) => ({
    ...counts, audienceReplies: 0, id: String(901 + i), permalink: `https://www.threads.net/@eunji.owner/post/card-${i}`,
    text, publishedAt, kind: "normal" as const, style: null, theme: "card-news",
  }));
  await createGrowthStore(dataDir(), ACCOUNT).record({
    version: 1, accountId: ACCOUNT, username: "eunji.owner", capturedAt, since: capturedAt - 7 * DAY,
    followers: 10, account: counts, posts, hasMorePosts: false,
  });
  for (const [i, post] of posts.entries()) {
    await Bun.write(join(dataDir(), "drafts", `card-${i}.json`), JSON.stringify({
      kind: "normal", normalTheme: "card-news", status: i === 3 ? "draft" : "published",
      mainId: post.id, mainPermalink: post.permalink, ownerReview: { account: { namespace: "app", id: ACCOUNT } },
      cardCandidate: { category: i === 2 ? "food" : "consumer-tech" },
    }));
  }

  const plan = await planPerformanceReport(config(), kst("2026-11-10", "18:40"));

  const sections = plan.report?.text.split("\n\n") ?? [];
  const partners = sections.findIndex(section => section.startsWith("쿠팡 파트너스 어제"));
  expect(partners).toBeGreaterThanOrEqual(0);
  expect(sections[partners + 1]?.split("\n")).toEqual([
    "글 끝맺음 최근 7일: 질문 2/4건 (독자 호칭 1건)",
    "카드 분야 최근 7일: 테크 2/4건",
  ]);
});

test.each([false, true])("the report omits repetition with no posts (checkpoint present: %s)", async present => {
  if (present) await samples([[kst("2026-11-10", "18:37"), 10]]);

  const plan = await planPerformanceReport(config(), kst("2026-11-10", "20:00"));

  expect(plan.status).toBe("due");
  expect(plan.report?.text).not.toMatch(/^(글 끝맺음|카드 분야) 최근 7일:/m);
});

test("an evening sample sends exactly one report with stored numbers, and a second run sends nothing", async () => {
  await seedWeek();
  const telegram = fakeTelegram(), now = kst("2026-11-10", "20:06");
  const result = await execute(telegram, now);
  expect(result.status).toBe("sent");
  expect(result.report?.facts).toMatchObject({ kind: "measured", followers: 727, net: 136, gapDays: 0, last7Net: 510,
    bundles: 3, comments: 2, replies: 1, unresolved: 3, unresolvedRecent: 2, staleMinutes: 89, baselineAt: kst("2026-11-09", "18:37") });
  expect(result.report?.facts.netPercent).toBeCloseTo(136 / 591 * 100, 6);
  expect(result.report?.text.split("\n\n").slice(0, 2).join("\n\n")).toBe([
    "[성과] 하루 성과를 정리했어요 · 11/10 20:06",
    "팔로워 727명 (전날 18:37 대비 +136, +23.0%)",
    "",
    "최근 7일 +510 · 하루 평균 +73",
    "교류 (11/09 18:37~11/10 18:37) · 스하리 묶음 3 · 댓글 2 · 답글 1",
    "미해결 교류 최근 7일 2건 (누적 3건)",
    "측정: Graph 18:37 · 89분 전",
  ].join("\n"));
  expect(telegram.sends()).toHaveLength(1);
  expect(telegram.sends()[0]?.body).toMatchObject({ chat_id: Number(CHAT), message_thread_id: TOPIC, text: result.report?.text });
  expect((await ledger()).days).toEqual([{ day: "2026-11-10", state: "sent", at: now, messageId: 501 }]);
  expect((await stat(ledgerPath())).mode & 0o777).toBe(0o600);

  const again = fakeTelegram(), second = await execute(again, now + 10 * 60_000);
  expect(second).toMatchObject({ status: "no_action", reason: "already_sent" });
  expect(again.calls).toHaveLength(0);
});

test("an uncertain send is recorded and never resent that day", async () => {
  await seedWeek();
  const telegram = fakeTelegram(() => { throw new TypeError("connection reset"); });
  const result = await execute(telegram, kst("2026-11-10", "18:40"));
  expect(result.status).toBe("uncertain");
  expect(telegram.sends()).toHaveLength(1);
  expect((await ledger()).days).toMatchObject([{ day: "2026-11-10", state: "uncertain" }]);
  const retry = fakeTelegram(), next = await execute(retry, kst("2026-11-10", "18:50"));
  expect(next).toMatchObject({ status: "no_action", reason: "already_uncertain" });
  expect(retry.calls).toHaveLength(0);
});

test("a definitive rejection is recorded and not retried automatically", async () => {
  await seedWeek();
  const telegram = fakeTelegram(() => new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: message thread not found" }), { status: 400 }));
  const result = await execute(telegram, kst("2026-11-10", "18:40"));
  expect(result.status).toBe("rejected");
  expect((await ledger()).days).toMatchObject([{ day: "2026-11-10", state: "rejected" }]);
  const retry = fakeTelegram();
  expect(await execute(retry, kst("2026-11-10", "19:00"))).toMatchObject({ status: "no_action", reason: "already_rejected" });
  expect(retry.calls).toHaveLength(0);
});

test("a connection failure before anything was sent is retried by the next run and the day keeps one entry", async () => {
  await seedWeek();
  const unreachable = { calls: [] as Call[], sends: () => [], transport: { timeoutMs: 1000,
    fetch: async (): Promise<Response> => { throw new TypeError("connection reset"); } } };
  expect(await execute(unreachable, kst("2026-11-10", "18:40"))).toMatchObject({ status: "rejected", reason: "transport" });
  const retry = fakeTelegram();
  expect(await execute(retry, kst("2026-11-10", "18:50"))).toMatchObject({ status: "sent" });
  expect(retry.sends()).toHaveLength(1);
  expect((await ledger()).days).toMatchObject([{ day: "2026-11-10", state: "sent" }]);
});

test("a Telegram 429 wait is retried only after its retry_after and the day keeps one entry", async () => {
  await seedWeek();
  const firstAt = kst("2026-11-10", "18:40");
  const rateLimited = fakeTelegram(() => new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 30 } }), { status: 429 }));
  expect(await execute(rateLimited, firstAt)).toMatchObject({ status: "rejected", reason: "retry_after_30" });
  const tooEarly = fakeTelegram();
  expect(await execute(tooEarly, firstAt + 29_999)).toMatchObject({ status: "no_action", reason: "already_rejected" });
  expect(tooEarly.calls).toHaveLength(0);
  const retry = fakeTelegram();
  expect(await execute(retry, firstAt + 30_000)).toMatchObject({ status: "sent" });
  expect(retry.sends()).toHaveLength(1);
  expect((await ledger()).days).toMatchObject([{ day: "2026-11-10", state: "sent" }]);
});

test("without the evening sample the report waits until 20:00, then says the measurement is missing", async () => {
  await samples([[kst("2026-11-10", "18:37"), 591], [kst("2026-11-11", "06:37"), 600], [kst("2026-11-11", "12:37"), 610]]);
  const waiting = fakeTelegram();
  expect(await execute(waiting, kst("2026-11-11", "19:59"))).toMatchObject({ status: "no_action", reason: "awaiting_measurement" });
  expect(waiting.calls).toHaveLength(0);
  const telegram = fakeTelegram(), result = await execute(telegram, kst("2026-11-11", "20:00"));
  expect(result.status).toBe("sent");
  expect(result.report?.facts).toMatchObject({ kind: "missing", followers: null, net: null, last7Net: null, bundles: null, unresolved: null,
    capturedAt: kst("2026-11-11", "12:37"), staleMinutes: 443 });
  expect(result.report?.text.split("\n\n").slice(0, 2).join("\n\n")).toBe(["[성과] 하루 성과를 정리했어요 · 11/11 20:00", "오늘 18:37 측정 없음 · 팔로워 수치 확인 불가", "", "미해결 교류 확인 불가",
    "마지막 측정: Graph 11-11 12:37 · 443분 전"].join("\n"));
  expect(result.report?.text).not.toMatch(/\b(?:610|600|591)명/);
  expect(telegram.sends()).toHaveLength(1);
});

test("job health is unavailable without configured evidence and reports stored failures read-only", async () => {
  await seedWeek();
  const now = kst("2026-11-10", "20:06"), outcomesDir = join(root, "outcomes");
  for (const configured of [config(), parsePerformanceConfig({ ...raw(), outcomesDir })]) {
    expect((await planPerformanceReport(configured, now)).report?.jobHealth).toEqual({ status: "unavailable", failures: [], unavailableJobs: [] });
  }
  const configured = parsePerformanceConfig({ ...raw(), outcomesDir });
  const outcome = (job: string, code: number, runId: string, reason: "account_mismatch" | null = null) =>
    saveJobOutcome(outcomesDir, { job, exitCode: code, runId, reason, error: null, timedOut: false, finishedAt: now - 1 });
  await outcome("card-news", 0, "healthy");
  expect((await planPerformanceReport(configured, now)).report?.jobHealth).toEqual({ status: "healthy", failures: [], unavailableJobs: [] });
  for (let i = 0; i < 12; i++) await outcome("review-buttons", 1, `failure-${i}`, "account_mismatch");
  await outcome("review-buttons", 75, "busy");
  const path = join(outcomesDir, "review-buttons.json"), before = await readFile(path, "utf8");
  const plan = await planPerformanceReport(configured, now);
  expect(plan.report?.jobHealth).toEqual({ status: "failing", failures: [{ job: "review-buttons", count: 12, reason: "account_mismatch" }], unavailableJobs: [] });
  expect(plan.report?.text).toContain("• 작업 상태: 검토 버튼 12회 연속 실패 (다른 계정에 연결됨)");
  expect(await readFile(path, "utf8")).toBe(before);
  expect(await exists(ledgerPath())).toBe(false);
  const telegram = fakeTelegram();
  expect((await executePerformanceReport(configured, { now: () => now, transport: telegram.transport,
    telegram: { token: TOKEN, expectedBotUsername: BOT } })).status).toBe("sent");
  expect((await executePerformanceReport(configured, { now: () => now, transport: telegram.transport,
    telegram: { token: TOKEN, expectedBotUsername: BOT } })).reason).toBe("already_sent");
  expect(telegram.sends()).toHaveLength(1);
});

test("malformed or future outcome evidence is unavailable and paths must be absolute", async () => {
  await seedWeek();
  const now = kst("2026-11-10", "20:06"), outcomesDir = join(root, "outcomes");
  const configured = parsePerformanceConfig({ ...raw(), outcomesDir });
  expect(() => parsePerformanceConfig({ ...raw(), outcomesDir: "relative" })).toThrow();
  await saveJobOutcome(outcomesDir, { job: "card-news", exitCode: 0, runId: "future", reason: null,
    error: null, timedOut: false, finishedAt: now + OUTCOME_CLOCK_SKEW_MS + 1 });
  expect((await planPerformanceReport(configured, now)).report?.jobHealth).toEqual({ status: "unavailable", failures: [], unavailableJobs: ["card-news"] });
  // A job finishing while the report scans is current evidence, not a missing receipt.
  await saveJobOutcome(outcomesDir, { job: "card-news", exitCode: 0, runId: "scan", reason: null,
    error: null, timedOut: false, finishedAt: now + 1 });
  expect((await planPerformanceReport(configured, now)).report?.jobHealth.status).toBe("healthy");
  await writeFile(join(outcomesDir, "card-news.json"), "{}");
  expect((await planPerformanceReport(configured, now)).report?.jobHealth.status).toBe("unavailable");
});

test("one malformed or future outcome marks only that job unavailable", async () => {
  await seedWeek();
  const now = kst("2026-11-10", "20:06"), outcomesDir = join(root, "outcomes");
  const configured = parsePerformanceConfig({ ...raw(), outcomesDir });
  const outcome = (job: string, code: number, finishedAt: number, runId: string) =>
    saveJobOutcome(outcomesDir, { job, exitCode: code, runId, reason: null, error: null, timedOut: false, finishedAt });
  await outcome("card-news", 0, now - 1, "ok");
  await outcome("deal-tick", 0, now + OUTCOME_CLOCK_SKEW_MS + 1, "future");
  await writeFile(join(outcomesDir, "review-buttons.json"), "{");
  let plan = await planPerformanceReport(configured, now);
  expect(plan.report?.jobHealth).toEqual({ status: "healthy", failures: [], unavailableJobs: ["deal-tick", "review-buttons"] });
  expect(plan.report?.text).toContain("• 작업 상태: 상태 정보 없음: 특가 생성, 검토 버튼");
  await outcome("card-news", 1, now - 1, "failed");
  plan = await planPerformanceReport(configured, now);
  expect(plan.report?.jobHealth.status).toBe("failing");
  expect(plan.report?.jobHealth.unavailableJobs).toEqual(["deal-tick", "review-buttons"]);
});

test("a measurement gap is noted and a zero baseline omits the percent", async () => {
  await samples([[kst("2026-11-07", "18:37"), 0], [kst("2026-11-10", "18:37"), 40]]);
  const telegram = fakeTelegram(), result = await execute(telegram, kst("2026-11-10", "19:00"));
  expect(result.report?.facts).toMatchObject({ net: 40, netPercent: null, gapDays: 2 });
  expect(result.report?.text.split("\n").slice(1, 4)).toEqual(["팔로워 40명 (11-07 18:37 대비 +40)", "", "측정 공백 2일 포함"]);
  expect(result.report?.text).toContain("교류 (11/07 18:37~11/10 18:37) · 확인 불가");
});

test("status and plan never send and never write the ledger; unknown config keys are refused", async () => {
  await seedWeek();
  const telegram = fakeTelegram();
  const ports = (config: unknown): PerformanceCliPorts => ({ ambient: { SNS_PERFORMANCE_REPORT_CONFIG: "/fixture/config.json" }, readConfig: async () => config,
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: TOKEN, SNS_TELEGRAM_BOT_USERNAME: BOT }), transport: telegram.transport,
    now: () => kst("2026-11-10", "20:06") });
  const plan = await runPerformanceReport(["plan"], ports(raw()));
  expect(plan.code).toBe(0);
  expect(plan.value).toMatchObject({ status: "due", report: { id: "performance-2026-11-10", facts: { followers: 727 } } });
  expect("report" in plan.value && plan.value.report?.text).toContain("팔로워 727명");
  const status = await runPerformanceReport(["status"], ports(raw()));
  expect(status.value).toMatchObject({ status: "due", report: { text: "" } });
  expect(telegram.calls).toHaveLength(0);
  expect(await exists(ledgerPath())).toBe(false);

  expect(await runPerformanceReport(["plan"], ports({ ...raw(), extra: true }))).toEqual({ code: 1, value: { status: "error", reason: "invalid_config" } });
  expect(() => parsePerformanceConfig({ ...raw(), account: { ...raw().account, namespace: "app" } })).toThrow("invalid_config");
  expect(() => parsePerformanceConfig({ ...raw(), topicId: 0 })).toThrow("invalid_config");
  expect(() => parsePerformanceConfig({ ...raw(), ledgerPath: "relative.json" })).toThrow("invalid_config");
});

test("the ledger keeps the newest 60 days and an interrupted reservation becomes uncertain without a send", async () => {
  await seedWeek();
  const days = Array.from({ length: 65 }, (_, i) => ({ day: new Date(Date.UTC(2026, 8, 1) + i * DAY).toISOString().slice(0, 10), state: "sent", at: i }));
  await Bun.write(ledgerPath(), JSON.stringify({ version: 1, chatId: CHAT, topicId: TOPIC, days: [...days, { day: "2026-11-10", state: "sending", at: 1 }] }));
  const telegram = fakeTelegram(), result = await execute(telegram, kst("2026-11-10", "20:00"));
  expect(result).toMatchObject({ status: "no_action", reason: "already_uncertain" });
  expect(telegram.calls).toHaveLength(0);
  const saved = await ledger();
  expect(saved.days).toHaveLength(60);
  expect(saved.days.at(-1)).toEqual({ day: "2026-11-10", state: "uncertain", at: 1, reason: "interrupted" });
});

test("repeated publish media_unavailable surfaces as failing approved-post health and clears upon recovery", async () => {
  await seedWeek();
  const now = kst("2026-11-10", "20:06"), outcomesDir = join(root, "outcomes");
  const configured = parsePerformanceConfig({ ...raw(), outcomesDir });
  await saveJobOutcome(outcomesDir, { job: "card-news", exitCode: 0, runId: "healthy", reason: null,
    error: null, timedOut: false, finishedAt: now - 1 });
  await recordPublishMediaBlocked(dataDir(), ACCOUNT, now - 120_000);
  await recordPublishMediaBlocked(dataDir(), ACCOUNT, now - 60_000);
  await recordPublishMediaBlocked(dataDir(), ACCOUNT, now - 10_000);
  let plan = await planPerformanceReport(configured, now);
  expect(plan.report?.jobHealth).toEqual({
    status: "failing",
    failures: [{ job: "approved-post", count: 3, reason: "media_unavailable" }],
    unavailableJobs: [],
  });
  expect(plan.report?.text).toContain("• 작업 상태: 승인 글 게시 3회 연속 실패 (공개 이미지 주소에 접근하지 못함)");

  await recordPublishMediaHealthy(dataDir(), ACCOUNT, now);
  plan = await planPerformanceReport(configured, now);
  expect(plan.report?.jobHealth).toEqual({ status: "healthy", failures: [], unavailableJobs: [] });

  await writeFile(publishMediaHealthPath(dataDir(), ACCOUNT), "{");
  plan = await planPerformanceReport(configured, now);
  expect(plan.report?.jobHealth).toEqual({ status: "healthy", failures: [], unavailableJobs: ["approved-post"] });

  await writeFile(publishMediaHealthPath(dataDir(), ACCOUNT), JSON.stringify({
    version: 1, accountId: ACCOUNT, status: "healthy", observedAt: now + OUTCOME_CLOCK_SKEW_MS + 1,
  }));
  plan = await planPerformanceReport(configured, now);
  expect(plan.report?.jobHealth).toEqual({ status: "healthy", failures: [], unavailableJobs: ["approved-post"] });
});

test("performance report includes reciprocity breakdown, follow-back cohort, MTD revenue, and 7d deal views read-only", async () => {
  await seedWeek();
  const now = kst("2026-11-10", "20:06");
  const jPath = join(dataDir(), `reciprocity-${ACCOUNT}.json`);
  await Bun.write(jPath, JSON.stringify({
    version: 1,
    accountId: ACCOUNT,
    updatedAt: now,
    entries: [
      { source: "discovery", targetUsername: "cohort_user", targetWebId: "501", postId: "1", attemptedAt: kst("2026-11-08", "12:00"), completedAt: kst("2026-11-08", "12:00"), status: "succeeded", reengage: false, actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } },
      { source: "discovery", targetUsername: "today_new", targetWebId: "502", postId: "2", attemptedAt: kst("2026-11-10", "12:00"), completedAt: kst("2026-11-10", "12:00"), status: "succeeded", reengage: false, actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } },
      { source: "discovery", targetUsername: "cohort_user", targetWebId: "501", postId: "3", attemptedAt: kst("2026-11-10", "13:00"), completedAt: kst("2026-11-10", "13:00"), status: "succeeded", reengage: true, actions: { follow: "already", like: "done", repost: "done" }, comment: { status: "already" } },
      { source: "inbound", targetUsername: "fan_user", targetWebId: "503", postId: "4", attemptedAt: kst("2026-11-10", "14:00"), completedAt: kst("2026-11-10", "14:00"), status: "succeeded", actions: { follow: "done", like: "done", repost: "done" } },
    ],
    acknowledgements: [{ attemptedAt: kst("2026-11-10", "15:00"), completedAt: kst("2026-11-10", "15:00"), status: "succeeded" }],
    commentLikes: [{ attemptedAt: kst("2026-11-10", "15:05"), completedAt: kst("2026-11-10", "15:05"), status: "succeeded" }],
    followReturns: [{ attemptedAt: kst("2026-11-10", "15:10"), completedAt: kst("2026-11-10", "15:10"), status: "succeeded" }],
    unfollows: [{ origin: "non-returner", attemptedAt: kst("2026-11-10", "15:20"), completedAt: kst("2026-11-10", "15:20"), status: "succeeded" }],
  }));
  await createFollowerSnapshotFile(join(dataDir(), `reciprocity-${ACCOUNT}-follower-snapshot.json`), ACCOUNT).save({
    ownerId: ACCOUNT,
    ownerUsername: "eunji.owner",
    observedAt: now - 60_000,
    members: [{ id: "501", firstSeen: now - 60_000, lastSeen: now - 60_000 }],
  });
  await writeFile(dealRevenuePath(dataDir(), ACCOUNT), JSON.stringify({
    version: 1,
    source: DEAL_REVENUE_SOURCE,
    accountId: ACCOUNT,
    channel: { id: "demo001", since: "2026-11-01" },
    days: [
      { day: "2026-11-02", observedAt: now, clicks: 3, orders: 1, cancels: 0, commission: 500, deal: { clicks: 2, orders: 1, commission: 500 } },
      { day: "2026-11-09", observedAt: now, clicks: 4, orders: 2, cancels: 0, commission: 1200, deal: { clicks: 4, orders: 2, commission: 1200 } },
    ],
  }));
  const beforeJournal = await readFile(jPath, "utf8");
  const telegram = fakeTelegram();
  const ports: PerformanceCliPorts = {
    ambient: { SNS_PERFORMANCE_REPORT_CONFIG: "/fixture/config.json" },
    readConfig: async () => raw(),
    telegramEnvironment: async () => ({ SNS_TELEGRAM_BOT_TOKEN: TOKEN, SNS_TELEGRAM_BOT_USERNAME: BOT }),
    transport: telegram.transport,
    now: () => now,
  };
  const planned = await runPerformanceReport(["plan"], ports);
  expect(planned.code).toBe(0);
  if (planned.value.status === "due" && planned.value.report) {
    const text = planned.value.report.text;
    expect(text).toContain("스하리 · 반하리 성과 (11/09 18:37~11/10 18:37)");
    expect(text).toContain("스하리: 신규 1 · 또하리 1 (댓글 2)");
    expect(text).toContain("반하리: 답글 1 · 댓글 좋아요 1 · 맞팔 1 · 보답 묶음 1");
    expect(text).toContain("언팔 정리: 1건 (미맞팔 1 · 뒷삭 0)");
    expect(text).toContain("신규 스하리 맞팔(1~7일 전): 1/1명 유지 (100.0%, 스냅샷 기준)");
    expect(text).toContain("이번 달 누적(11-01~11-09): 클릭 7 (2/9일) · 주문 3건 (2/9일) · 취소 0건 (2/9일) · 수수료 1,700원 (2/9일)");
    expect(text).toContain("특가 채널 demo001 이번 달 누적(11-01~11-09): 클릭 6 (2/9일) · 주문 3건 (2/9일) · 수수료 1,700원 (2/9일)");
  }
  const status = await runPerformanceReport(["status"], ports);
  expect(status.code).toBe(0);
  expect(telegram.calls).toHaveLength(0);
  expect(await exists(ledgerPath())).toBe(false);
  expect(await readFile(jPath, "utf8")).toBe(beforeJournal);
});

test("channel trend and post-type breakdown append after repetition and omit missing or zero data", async () => {
  const days = ["2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"];
  const followers = [217, 260, 300, 350, 420, 500, 591, 727];
  const store = createGrowthStore(dataDir(), ACCOUNT);
  const now = kst("2026-11-10", "18:40");
  for (const [i, day] of days.entries()) {
    const capturedAt = kst(day, "18:37");
    const isLast = i === days.length - 1;
    const counts = isLast ? { views: 12345, likes: 456, replies: 789, reposts: 120, quotes: 3 } : { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 };
    const posts = isLast ? [
      { id: "1", text: "재미있는 썰 하나?", permalink: "https://www.threads.com/@eunji.owner/post/1", publishedAt: capturedAt - 1 * DAY, kind: "normal" as const, style: null, theme: "text-story", views: 400, likes: 1, replies: 50, reposts: 1, quotes: 0, audienceReplies: 50 },
      { id: "2", text: "카드뉴스 본문.", permalink: "https://www.threads.com/@eunji.owner/post/2", publishedAt: capturedAt - 2 * DAY, kind: "normal" as const, style: null, theme: "card-news", views: 250, likes: 1, replies: 10, reposts: 1, quotes: 0, audienceReplies: 10 },
      { id: "3", text: "특가 본문.", permalink: "https://www.threads.com/@eunji.owner/post/3", publishedAt: capturedAt - 3 * DAY, kind: "normal" as const, style: null, theme: "coupang-deal", views: 200, likes: 1, replies: 5, reposts: 1, quotes: 0, audienceReplies: 5 },
      { id: "4", text: "웹툰 본문.", permalink: "https://www.threads.com/@eunji.owner/post/4", publishedAt: capturedAt - 4 * DAY, kind: "normal" as const, style: null, theme: "webtoon", views: 150, likes: 1, replies: 8, reposts: 1, quotes: 0, audienceReplies: 8 },
      // Excluded: older than 7 days or zero views.
      { id: "5", text: "오래된 글.", permalink: "https://www.threads.com/@eunji.owner/post/5", publishedAt: capturedAt - 8 * DAY, kind: "normal" as const, style: null, theme: "daily-life", views: 999, likes: 0, replies: 0, reposts: 0, quotes: 0, audienceReplies: 0 },
      { id: "6", text: "조회 0 글.", permalink: "https://www.threads.com/@eunji.owner/post/6", publishedAt: capturedAt - 1 * DAY, kind: "ad" as const, style: null, theme: null, views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0, audienceReplies: 0 },
    ] : [];
    await store.record({
      version: 1, accountId: ACCOUNT, username: "eunji.owner", capturedAt, since: capturedAt - 7 * DAY,
      followers: followers[i]!, account: counts, posts, hasMorePosts: false,
    });
  }

  const plan = await planPerformanceReport(config(), now);
  expect(plan.status).toBe("due");
  const sections = plan.report?.text.split("\n\n") ?? [];
  const partnersIdx = sections.findIndex(s => s.startsWith("쿠팡 파트너스 어제"));
  expect(sections[partnersIdx + 1]).toContain("글 끝맺음 최근 7일:");
  expect(sections[partnersIdx + 2]?.split("\n")).toEqual([
    "계정 최근 7일: 조회 12,345회 · 좋아요 456 · 답글 789 · 리포스트 120 · 인용 3",
    "일별 팔로워 증감(최근 7일): 11-04 +43 · 11-05 +40 · 11-06 +50 · 11-07 +70 · 11-08 +80 · 11-09 +91 · 11-10 +136",
    "최근 7일 게시물 유형별 평균 조회: 썰 1편 400회(답글 50) · 카드뉴스 1편 250회(답글 10) · 특가 1편 200회(답글 5) · 웹툰 1편 150회(답글 8)",
  ]);

  // Single sample with zero account metrics omits all three lines.
  const emptyRoot = await createTempDir("perf-empty-trend-");
  try {
    const emptyData = join(emptyRoot, "data");
    await createGrowthStore(emptyData, ACCOUNT).record({
      version: 1, accountId: ACCOUNT, username: "eunji.owner", capturedAt: kst("2026-11-10", "18:37"),
      since: kst("2026-11-03", "18:37"), followers: 100,
      account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts: [], hasMorePosts: false,
    });
    const emptyCfg = parsePerformanceConfig({ ...raw(), ledgerPath: join(emptyRoot, "ledger.json"), account: { ...raw().account, dataDir: emptyData } });
    const emptyPlan = await planPerformanceReport(emptyCfg, now);
    expect(emptyPlan.report?.text).not.toContain("계정 최근 7일:");
    expect(emptyPlan.report?.text).not.toContain("일별 팔로워 증감");
    expect(emptyPlan.report?.text).not.toContain("최근 7일 게시물 유형별 평균 조회:");
  } finally {
    await removeTempDir(emptyRoot);
  }

  // Gap days label cumulative change clearly and exclude samples older than 7 days from selectedDay;
  // mismatched capturedAt or malformed rows in growth-posts fail closed.
  const gapRoot = await createTempDir("perf-gap-trend-");
  try {
    const gapData = join(gapRoot, "data");
    const gapStore = createGrowthStore(gapData, ACCOUNT);
    for (const [day, followers] of [["2026-10-25", 100], ["2026-11-05", 200], ["2026-11-08", 230], ["2026-11-10", 260]] as const) {
      const at = kst(day, "18:37");
      await gapStore.record({
        version: 1, accountId: ACCOUNT, username: "eunji.owner", capturedAt: at, since: at - 7 * DAY,
        followers, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 },
        posts: day === "2026-11-10" ? [
          { id: "10", text: "정상 글", permalink: "https://www.threads.com/@eunji.owner/post/10", publishedAt: at - DAY, kind: "normal", style: null, theme: "text-story", views: 300, likes: 1, replies: 10, reposts: 0, quotes: 0, audienceReplies: 10 },
        ] : [],
        hasMorePosts: false,
      });
    }
    const gapCfg = parsePerformanceConfig({ ...raw(), ledgerPath: join(gapRoot, "ledger.json"), account: { ...raw().account, dataDir: gapData } });
    const gapPlan = await planPerformanceReport(gapCfg, now);
    expect(gapPlan.report?.text).toContain("팔로워 증감(최근 3회 측정): 11-05 +100(11일) · 11-08 +30(3일) · 11-10 +30(2일)");
    expect(gapPlan.report?.text).not.toContain("10-25");

    // Directly verify readChannelTrendLines fails closed on corrupt rows and mismatched capturedAt.
    const gapState = await gapStore.read();
    const gapTrend = computeTrend(gapState, now);
    const postsPath = join(gapData, `growth-posts-${ACCOUNT}.json`);
    const postsRaw = JSON.parse(await readFile(postsPath, "utf8")) as { capturedAt: number; posts: object[] };
    await writeFile(postsPath, JSON.stringify({ ...postsRaw, posts: [...postsRaw.posts, { id: "bad", publishedAt: "nope", views: 10, audienceReplies: 0 }] }));
    const corruptLines = await readChannelTrendLines({ state: gapState, daily: gapTrend.daily, account: { dataDir: gapData, accountId: ACCOUNT }, capturedAt: postsRaw.capturedAt, selectedDay: "2026-11-10" });
    expect(corruptLines.some(line => line.startsWith("최근 7일 게시물 유형별 평균 조회:"))).toBe(false);

    await writeFile(postsPath, JSON.stringify({ ...postsRaw, capturedAt: postsRaw.capturedAt - 1000 }));
    const staleLines = await readChannelTrendLines({ state: gapState, daily: gapTrend.daily, account: { dataDir: gapData, accountId: ACCOUNT }, capturedAt: postsRaw.capturedAt, selectedDay: "2026-11-10" });
    expect(staleLines.some(line => line.startsWith("최근 7일 게시물 유형별 평균 조회:"))).toBe(false);
  } finally {
    await removeTempDir(gapRoot);
  }
});

test("planPerformanceSnapshot and CLI snapshot run before 18:30 KST read-only without touching the ledger", async () => {
  await seedWeek();
  const morningNow = kst("2026-11-11", "07:20");
  const snap = await planPerformanceSnapshot(config(), morningNow);
  expect(snap.status).toBe("due");
  expect(snap.report?.id).toBe("performance-snapshot-2026-11-11");
  expect(snap.report?.facts).toMatchObject({ kind: "measured", followers: 727, net: 136 });
  expect(snap.report?.text).toContain("[성과] 현재 시점 성과를 정리했어요 · 11/11 07:20");
  expect(snap.report?.text).toContain("측정: Graph 11-10 18:37 · 763분 전");
  expect(snap.report?.text).toContain("• 기준 시각: 2026-11-11 (수) 07:20 KST");
  expect(snap.report?.text).toContain("• 정규 보고: 매일 18:40 KST");
  expect(snap.report?.text).toContain("일별 팔로워 증감(최근 7일):");
  expect(await exists(ledgerPath())).toBe(false);

  const telegram = fakeTelegram();
  let envRead = false;
  const ports: PerformanceCliPorts = {
    ambient: { SNS_PERFORMANCE_REPORT_CONFIG: "/fixture/config.json" },
    readConfig: async () => raw(),
    telegramEnvironment: async () => { envRead = true; throw new Error("should_not_read_credentials"); },
    transport: telegram.transport,
    now: () => morningNow,
  };
  const cli = await runPerformanceReport(["snapshot"], ports);
  expect(cli.code).toBe(0);
  expect(envRead).toBe(false);
  expect(cli.value).toMatchObject({ status: "due", report: { id: "performance-snapshot-2026-11-11" } });
  expect("report" in cli.value && cli.value.report?.text).toContain("팔로워 727명");
  expect(telegram.calls).toHaveLength(0);
  expect(await exists(ledgerPath())).toBe(false);

  // When no Graph sample exists, snapshot reports the honest snapshot missing headline without ledger writes.
  const emptyRoot = await createTempDir("perf-empty-snapshot-");
  try {
    const emptyCfg = parsePerformanceConfig({ ...raw(), ledgerPath: join(emptyRoot, "ledger.json"), account: { ...raw().account, dataDir: join(emptyRoot, "data") } });
    const missingSnap = await planPerformanceSnapshot(emptyCfg, morningNow);
    expect(missingSnap.status).toBe("due");
    expect(missingSnap.report?.facts.kind).toBe("missing");
    expect(missingSnap.report?.text).toContain("저장된 Graph 측정 없음 · 팔로워 수치 확인 불가");
    expect(missingSnap.report?.text).not.toContain("오늘 18:37 측정 없음");
    expect(await exists(join(emptyRoot, "ledger.json"))).toBe(false);
  } finally {
    await removeTempDir(emptyRoot);
  }
});
