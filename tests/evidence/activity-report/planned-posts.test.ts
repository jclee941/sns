import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { executeActivityReport, planActivityReport } from "../../../src/reporting/activity-report";
import type { ActivityReportPorts, ReporterConfig } from "../../../src/reporting/activity-report";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const CHAT = "-1001234567890", BOT = "report_bot", TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAA", ACCOUNT = "7001";
const THREADS = { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 } as const;
// 2026-11-23 is a Monday, 2026-11-24 a Tuesday (KST).
const at = (day: string, time: string): number => Date.parse(`${day}T${time}:00+09:00`);
let root: string, ids: number;
beforeEach(async () => { root = await createTempDir("activity-planned-"); ids = 0; });
afterEach(async () => { await removeTempDir(root); });

const config = (): ReporterConfig => ({ version: 1, chatId: CHAT, topics: THREADS, ledgerPath: join(root, "state", "ledger.json"),
  accounts: [{ persona: "eunji", dataDir: join(root, "data"), namespace: "app", accountId: ACCOUNT }] });
const grants = (over: Partial<Record<"enabled" | "dealsEnabled" | "dailyEnabled" | "webtoonEnabled" | "storyEnabled", boolean>> = {}) =>
  Bun.write(join(root, "data", `card-auto-preview-${ACCOUNT}.json`), JSON.stringify({ version: 1, account: { id: ACCOUNT },
    enabled: true, dealsEnabled: true, dailyEnabled: false, webtoonEnabled: true, storyEnabled: false, ...over }) + "\n");

function fakeTelegram() {
  const sends: Record<string, unknown>[] = [];
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = url.split("/").pop() ?? "", body: Record<string, unknown> = JSON.parse(String(init.body));
    if (method === "getMe") return json({ ok: true, result: { is_bot: true, username: BOT } });
    if (method === "getChat") return json({ ok: true, result: { id: Number(CHAT), type: "supergroup", is_forum: true } });
    sends.push(body);
    return json({ ok: true, result: { message_id: 100 + sends.length, chat: { id: Number(CHAT) }, message_thread_id: body["message_thread_id"] } });
  };
  return { sends, transport: { fetch, timeoutMs: 1000 } };
}
const run = (telegram: ReturnType<typeof fakeTelegram>, now: number) => {
  const ports: ActivityReportPorts = { now: () => now, batchId: () => `b${++ids}`, transport: telegram.transport,
    telegram: { token: TOKEN, expectedBotUsername: BOT } };
  return executeActivityReport(config(), ports);
};
const planned = async (now: number): Promise<string | null> => {
  const topic = (await planActivityReport(config(), { now: () => now })).topics.find(item => item.topic === "게시기록");
  return topic?.next?.text ?? null;
};

test("the plan is sent to 게시기록 once from 09:00 KST, never before, and not again after restarts", async () => {
  await grants();
  const telegram = fakeTelegram();
  await run(telegram, at("2026-11-24", "08:59"));
  expect(telegram.sends).toHaveLength(0);

  const sent = await run(telegram, at("2026-11-24", "09:00"));
  expect(sent.counts.sentThisRun).toBe(1);
  expect(telegram.sends).toHaveLength(1);
  expect(telegram.sends[0]).toMatchObject({ chat_id: Number(CHAT), message_thread_id: THREADS.게시기록 });
  const text = String(telegram.sends[0]?.["text"]);
  expect(text).toStartWith("[게시] 오늘 게시 예정 · 11/24 09:00");
  expect(text).toContain("카드뉴스 1개 · 특가 최대 3개");

  await run(telegram, at("2026-11-24", "09:02"));
  await run(telegram, at("2026-11-24", "23:30"));
  expect(telegram.sends).toHaveLength(1);

  await run(telegram, at("2026-11-25", "09:00"));
  expect(telegram.sends).toHaveLength(2);
});

test("Mon/Wed/Fri add the webtoon line; other days say there is none; lines follow the grants", async () => {
  await grants();
  const monday = await planned(at("2026-11-23", "10:00"));
  expect(monday).toContain("카드뉴스 1개 · 특가 최대 3개 · 웹툰 1개");
  expect(monday).toContain("• 카드뉴스: 18:00부터 게시 예정");
  expect(monday).toContain("• 특가: 12:00·16:00·20:00 게시 예정(조건 충족 시)");
  expect(monday).toContain("• 웹툰: 21:00부터 게시 예정");
  expect(monday).not.toContain("일상글");

  const tuesday = await planned(at("2026-11-24", "10:00"));
  expect(tuesday).toContain("카드뉴스 1개 · 특가 최대 3개");
  expect(tuesday).not.toContain("웹툰 1개");
  expect(tuesday).toContain("• 웹툰: 오늘은 없어요(월·수·금)");

  await grants({ enabled: false, webtoonEnabled: false, dailyEnabled: true, storyEnabled: true });
  const reduced = await planned(at("2026-11-23", "10:00"));
  expect(reduced).not.toContain("카드뉴스");
  expect(reduced).not.toContain("웹툰");
  expect(reduced).toContain("특가 최대 3개 · 썰 1개 · 일상글 1개");
  expect(reduced).toContain("• 썰: 22:00부터 게시 예정");
  expect(reduced).toContain("• 일상글: 22:00부터 게시 예정");
});

test("with every grant off or no projection there is no plan entry and no error", async () => {
  expect(await planned(at("2026-11-24", "10:00"))).toBeNull();
  await grants({ enabled: false, dealsEnabled: false, webtoonEnabled: false });
  expect(await planned(at("2026-11-24", "10:00"))).toBeNull();
  const telegram = fakeTelegram();
  expect((await run(telegram, at("2026-11-24", "10:00"))).status).toBe("executed");
  expect(telegram.sends).toHaveLength(0);
});
