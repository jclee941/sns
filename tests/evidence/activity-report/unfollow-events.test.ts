import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { collectEvents, executeActivityReport, routeOf } from "../../../src/reporting/activity-report";
import type { ActivityReportPorts, ReporterConfig, Topic } from "../../../src/reporting/activity-report";
import { createLedgerStore, emptyLedger } from "../../../src/reporting/activity-report-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const H = 3_600_000, DAY = 24 * H, NOW = 1_793_100_000_000, B = NOW - 4 * DAY;
const CHAT = "-1001234567890", BOT = "report_bot", TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const THREADS: Record<Topic, number> = { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 };
const OWNER = { ownerId: "100", ownerUsername: "demo_acct" }, E = "eunji:app:7001";
let root: string, ids: number;
beforeEach(async () => { root = await createTempDir("activity-unfollow-"); ids = 0; });
afterEach(async () => { await removeTempDir(root); });

const ledgerPath = () => join(root, "state", "ledger.json");
const config = (): ReporterConfig => ({ version: 1, chatId: CHAT, topics: THREADS, ledgerPath: ledgerPath(),
  accounts: [{ persona: "eunji", dataDir: root, namespace: "app", accountId: "7001", username: OWNER.ownerUsername }] });
function fakeTelegram() {
  const sends: Record<string, unknown>[] = [];
  let message = 100;
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = url.split("/").pop() ?? "", body: Record<string, unknown> = JSON.parse(String(init.body));
    if (method === "getMe") return json({ ok: true, result: { is_bot: true, username: BOT } });
    if (method === "getChat") return json({ ok: true, result: { id: Number(CHAT), type: "supergroup", is_forum: true } });
    sends.push(body);
    return json({ ok: true, result: { message_id: ++message, chat: { id: Number(CHAT) }, message_thread_id: body["message_thread_id"] } });
  };
  return { sends, transport: { fetch, timeoutMs: 1000 } };
}
const ports = (tg: ReturnType<typeof fakeTelegram>): ActivityReportPorts => ({ now: () => NOW, batchId: () => `b${++ids}`,
  transport: tg.transport, telegram: { token: TOKEN, expectedBotUsername: BOT } });
const relation = (targetId: string, targetUsername: string, observedAt: number, following: boolean, followedBy = false) =>
  ({ ...OWNER, targetId, targetUsername, observedAt, relation: { following, followedBy, outgoingRequest: false } });
const write = (body: Record<string, unknown>) =>
  Bun.write(join(root, "reciprocity-7001.json"), JSON.stringify({ version: 1, accountId: "7001", updatedAt: B + 3 * DAY, entries: [], ...body }));

/** A follow-back that disappeared from the snapshot and was confirmed missing twice, six hours apart, then removed. */
async function backDelete(status: "succeeded" | "uncertain"): Promise<void> {
  const first = relation("9101", "leaver", B + 2 * H, true), second = relation("9101", "leaver", B + 26 * H, true);
  const attemptedAt = second.observedAt + 1000;
  const settled = status === "succeeded"
    ? { completedAt: attemptedAt + 2000, confirmation: relation("9101", "leaver", attemptedAt + 1000, false) } : {};
  await write({
    followReturns: [{ source: "owner-followers", targetUsername: "leaver", targetId: "9101", followedBy: true, observedAt: B,
      attemptedAt: B + 1000, status: "succeeded", action: "done", completedAt: B + 2000 }],
    unfollowObservations: [first, second],
    unfollows: [{ action: "unfollow", targetId: "9101", targetUsername: "leaver", followSource: "follow-return", origin: "back-delete",
      originAttemptedAt: B + 1000, followedAt: B + 2000, followedByAt: B, disappearedAt: B + H, firstMissing: first,
      proof: second, attemptedAt, status, ...settled }],
  });
}
/** A discovery follow that never followed back, removed after the minimum age without readback. */
async function nonReturner(): Promise<void> {
  const attemptedAt = B + 2 * DAY;
  await write({
    entries: [{ source: "discovery", targetUsername: "ghost", targetWebId: "9201", postId: "5201", attemptedAt: B, status: "succeeded",
      completedAt: B + 1000, actions: { follow: "done", like: "done", repost: "done" } }],
    unfollows: [{ action: "unfollow", targetId: "9201", targetUsername: "ghost", originPostId: "5201", originAttemptedAt: B,
      followedAt: B + 1000, proof: relation("9201", "ghost", attemptedAt - 1000, true), attemptedAt, status: "uncertain" }],
  });
}
const followTopic = async () => (await collectEvents(config())).events.filter(event => event.topic === "팔로우기록");
const unfollowEvents = async () => (await followTopic()).filter(event => event.facts["kind"] === "unfollow");

test("a confirmed back-delete unfollow is one 팔로우기록 event labelled done", async () => {
  await backDelete("succeeded");
  const events = await unfollowEvents();
  expect(events).toHaveLength(1);
  const attemptedAt = B + 26 * H + 1000;
  expect(events[0]).toMatchObject({ key: `${E}:unfollow:9101:${attemptedAt}:succeeded`, topic: "팔로우기록", account: E, at: attemptedAt + 2000,
    facts: { kind: "unfollow", state: "succeeded", origin: "back-delete", target: "leaver", targetId: "9101", timeKind: "completed" } });
  expect(events[0]?.text.split("\n")[0]).toBe(`✅ <b>은지 언팔(뒷삭)</b> → <a href="https://www.threads.com/@leaver">@leaver</a>`);
});

test("uncertain unfollows are labelled unconfirmed with the attempt time and never shown as done", async () => {
  await backDelete("uncertain");
  const [back] = await unfollowEvents();
  expect(back?.facts).toMatchObject({ state: "uncertain", origin: "back-delete", timeKind: "attempted" });
  expect(back?.text).toStartWith("❓ 확인 안 됨 <b>은지 언팔(뒷삭)</b>");
  expect(back?.text).toContain("시도");
  expect(back?.text).not.toContain("✅");
  await nonReturner();
  const [stale] = await unfollowEvents();
  expect(stale?.key).toBe(`${E}:unfollow:9201:${B + 2 * DAY}:uncertain`);
  expect(stale?.facts).toMatchObject({ state: "uncertain", origin: "non-returner", target: "ghost" });
  expect(stale?.text).toStartWith("❓ 확인 안 됨 <b>은지 언팔(미맞팔)</b> → ");
});

test("a recorded unfollow after the ledger baseline is delivered once and stays covered on later runs", async () => {
  await backDelete("succeeded");
  const store = createLedgerStore(ledgerPath());
  expect(await store.lock()).toBe(true);
  await store.save(emptyLedger(routeOf(config()), B - 1));
  await store.unlock();
  const tg = fakeTelegram();
  const first = await executeActivityReport(config(), ports(tg));
  expect(first.status).toBe("executed");
  const key = (await unfollowEvents())[0]?.key;
  const follow = tg.sends.filter(body => body["message_thread_id"] === THREADS["팔로우기록"]);
  expect(follow).toHaveLength(1);
  expect(String(follow[0]?.["text"])).toContain("새 기록");
  expect(String(follow[0]?.["text"])).toContain("언팔(뒷삭)");
  const again = await executeActivityReport(config(), ports(tg));
  expect(again.topics.find(item => item.topic === "팔로우기록")).toMatchObject({ outcome: "idle", pending: 0 });
  expect(tg.sends.filter(body => body["message_thread_id"] === THREADS["팔로우기록"])).toHaveLength(1);
  const batches = (await createLedgerStore(ledgerPath()).read())?.batches.filter(batch => batch.topic === "팔로우기록") ?? [];
  expect(batches.flatMap(batch => batch.eventKeys).filter(item => item === key)).toHaveLength(1);
});

test("unfollows recorded before the ledger baseline drain as historical records", async () => {
  await nonReturner();
  const tg = fakeTelegram();
  const result = await executeActivityReport(config(), ports(tg));
  expect(result.topics.find(item => item.topic === "팔로우기록")).toMatchObject({ outcome: "sent", batch: { historical: true } });
  const follow = tg.sends.filter(body => body["message_thread_id"] === THREADS["팔로우기록"]);
  expect(follow).toHaveLength(1);
  expect(String(follow[0]?.["text"])).toContain("지난 기록");
  expect(String(follow[0]?.["text"])).toContain("언팔(미맞팔)");
});
