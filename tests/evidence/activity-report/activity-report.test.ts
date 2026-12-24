import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { runActivityReport } from "../../../src/reporting/activity-report-cli";
import type { ActivityReportCliPorts } from "../../../src/reporting/activity-report-cli";
import { collectEvents, executeActivityReport, parseReporterConfig, planActivityReport, routeOf, TOPICS } from "../../../src/reporting/activity-report";
import type { ActivityReportPorts, ReportResult, ReporterConfig, TelegramReporterConfig, Topic } from "../../../src/reporting/activity-report";
import { ActivityLedgerError, createLedgerStore, emptyLedger, parseLedger } from "../../../src/reporting/activity-report-state";
import type { Ledger, LedgerBatch } from "../../../src/reporting/activity-report-state";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = 1_793_100_000_000, T = NOW - 10_000_000, CHAT = "-1001234567890", BOT = "report_bot", TOKEN = "123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const THREADS: Record<Topic, number> = { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 };
const OWNER = "demo_acct", OWN = (code: string) => `https://www.threads.com/@${OWNER}/post/${code}`;
let root: string, clock: number, ids: number;
beforeEach(async () => { root = await createTempDir("activity-report-"); clock = NOW; ids = 0; await mkdir(join(root, "data", "jieun"), { recursive: true }); });
afterEach(async () => { await removeTempDir(root); });

const eunjiDir = () => join(root, "data"), jieunDir = () => join(root, "data", "jieun"), ledgerPath = () => join(root, "state", "ledger.json");
const config = (over: Partial<TelegramReporterConfig> = {}): ReporterConfig => ({ version: 1, chatId: CHAT, topics: THREADS, ledgerPath: ledgerPath(),
  accounts: [{ persona: "eunji", dataDir: eunjiDir(), namespace: "app", accountId: "7001", username: OWNER },
    { persona: "jieun", dataDir: jieunDir(), namespace: "browser", accountId: "8001" }], ...over });

type Call = { readonly method: string; readonly body: Record<string, unknown> };
function fakeTelegram(options: { readonly me?: string; readonly send?: (body: Record<string, unknown>) => Response | null } = {}) {
  const calls: Call[] = [];
  let message = 100;
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const method = url.split("/").pop() ?? "", body: Record<string, unknown> = JSON.parse(String(init.body));
    calls.push({ method, body });
    if (method === "getMe") return json({ ok: true, result: { is_bot: true, username: options.me ?? BOT } });
    if (method === "getChat") return json({ ok: true, result: { id: Number(CHAT), type: "supergroup", is_forum: true } });
    return options.send?.(body) ?? json({ ok: true, result: { message_id: ++message, chat: { id: Number(CHAT) }, message_thread_id: body["message_thread_id"] } });
  };
  return { calls, sends: () => calls.filter(call => call.method === "sendMessage"), transport: { fetch, timeoutMs: 1000 } };
}
type Telegram = ReturnType<typeof fakeTelegram>;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const ports = (telegram: Telegram): ActivityReportPorts => ({ now: () => clock, batchId: () => `b${++ids}`, transport: telegram.transport,
  telegram: { token: TOKEN, expectedBotUsername: BOT } });
const execute = (telegram: Telegram, over: Partial<TelegramReporterConfig> = {}) => executeActivityReport(config(over), ports(telegram));
const topicOf = (result: ReportResult, topic: Topic) => result.topics.find(item => item.topic === topic);
const ledger = async (): Promise<Ledger> => { const value = await createLedgerStore(ledgerPath()).read(); if (value === null) throw new Error("no ledger"); return value; };
const batchesOf = async (topic: Topic): Promise<readonly LedgerBatch[]> => (await ledger()).batches.filter(batch => batch.topic === topic);

async function journal(dir: string, namespace: "app" | "browser", id: string,
  body: { entries?: object[]; acknowledgements?: object[]; followReturns?: object[]; commentLikes?: object[] }, updatedAt = T + 500_000): Promise<void> {
  const value = { version: 1, accountId: id, updatedAt, entries: body.entries ?? [],
    ...(body.acknowledgements === undefined ? {} : { acknowledgements: body.acknowledgements }),
    ...(body.followReturns === undefined ? {} : { followReturns: body.followReturns }),
    ...(body.commentLikes === undefined ? {} : { commentLikes: body.commentLikes }) };
  await Bun.write(join(dir, `reciprocity-${namespace === "browser" ? "browser-" : ""}${id}.json`), JSON.stringify(value));
}
const bundle = (postId: string, at: number, over: Record<string, unknown> = {}) => ({ source: "discovery", targetUsername: `user${postId}`, postId,
  attemptedAt: at, status: "succeeded", completedAt: at + 1000, actions: { follow: "done", like: "done", repost: "done" }, ...over });
const iso = (offset: number) => new Date(T + offset).toISOString();
async function draft(dir: string, id: string, over: Record<string, unknown> = {}): Promise<void> {
  const n = Number(id.replace(/\D/g, "") || 1);
  await Bun.write(join(dir, "drafts", `${id}.json`), JSON.stringify({ id, createdAt: iso(n), kind: "normal", persona: "eunji", normalStyle: "x", main: `오늘 글 ${id} ${"가".repeat(50)}`,
    reply: "", links: [], images: [], status: "published", mainId: `${1000 + n}`, mainPermalink: OWN(`P${id}`), mainAttemptedAt: iso(n), mainPublishedAt: iso(n + 1),
    publishedAt: iso(n + 1), publishChannel: "browser", ...over }));
}
async function seedBasic(): Promise<void> {
  const reaction = { source: "threads-activity-card", kind: "like", actor: "carol", cardAt: T + 9000, observedAt: T + 9500, parentId: "4999", parentPermalink: OWN("Own1") };
  const proof = { commenter: "bob", parentId: "4999", parentPermalink: OWN("Own1"), replyId: "6001", replyPermalink: "https://www.threads.com/@bob/post/R1", repliedAt: T + 35_000, observedAt: T + 36_000 };
  await journal(eunjiDir(), "app", "7001", {
    entries: [bundle("5001", T), bundle("5002", T + 10_000, { source: "inbound", targetUsername: "carol", reaction }),
      bundle("5003", T + 20_000, { source: "inbound", targetUsername: "frank", actions: { follow: "already", like: "already", repost: "already" } })],
    acknowledgements: [{ targetUsername: "bob", proof, incomingText: "반하리~", attemptedAt: T + 40_000, status: "succeeded", completedAt: T + 41_000,
      comment: { status: "done", text: "반하리~", permalink: OWN("Resp1") } }],
    followReturns: [{ source: "owner-followers", targetUsername: "dave", targetId: "9001", followedBy: true, observedAt: T + 49_000, attemptedAt: T + 50_000,
      status: "succeeded", action: "requested", completedAt: T + 51_000 }],
  });
  await journal(jieunDir(), "browser", "8001", { entries: [bundle("5101", T, { status: "rejected", actions: { follow: "done", like: "pending", repost: "pending" } })] });
}
const keysByTopic = (events: Awaited<ReturnType<typeof collectEvents>>["events"]) =>
  Object.fromEntries(TOPICS.map(topic => [topic, events.filter(event => event.topic === topic).map(event => event.key).sort()]));

test("topic cards go out as Telegram HTML with untrusted comment text escaped and the comment linked", async () => {
  // Given: a received comment whose text contains HTML-significant characters, answered once.
  const proof = { commenter: "bob", parentId: "4999", parentPermalink: OWN("Own1"), replyId: "6101", replyPermalink: "https://www.threads.com/@bob/post/R9",
    repliedAt: T + 35_000, observedAt: T + 36_000 };
  await journal(eunjiDir(), "app", "7001", { acknowledgements: [{ targetUsername: "bob", proof, incomingText: "<b>스하리</b> & \"hi\"",
    attemptedAt: T + 40_000, status: "succeeded", completedAt: T + 41_000, comment: { status: "done", text: "반하리", permalink: OWN("Resp9") } }] });
  // When: the report delivers its batches.
  const tg = fakeTelegram();
  await execute(tg);
  // Then: the 반하리 card is parsed as HTML, the comment text is escaped and the comment itself is the link.
  const card = tg.sends().find(call => call.body["message_thread_id"] === THREADS["반하리"]);
  expect(card?.body["parse_mode"]).toBe("HTML");
  expect(String(card?.body["text"])).toContain("&lt;b&gt;스하리&lt;/b&gt; &amp; &quot;hi&quot;");
  expect(String(card?.body["text"])).toContain(`<a href="https://www.threads.com/@bob/post/R9">@bob 댓글</a>`);
});

test("comment-like receipts retain exact proof, state and delivery identity without inventing legacy records", async () => {
  await journal(eunjiDir(), "app", "7001", {});
  const legacy = await collectEvents(config());
  expect(legacy.events).toEqual([]);
  expect(legacy.sources[0]).toEqual({ account: "eunji:app:7001", entries: 0, acknowledgements: 0, followReturns: 0,
    drafts: 0, ads: 0, otherPersonaDrafts: 0 });
  const proof = (id: string, at: number) => ({ commenter: `user${id}`, parentId: "4999", parentPermalink: OWN("Own1"),
    replyId: id, replyPermalink: `https://www.threads.com/@user${id}/post/R${id}`, repliedAt: at - 2000, observedAt: at - 1000 });
  const terminal = [
    { proof: proof("6001", T + 10_000), attemptedAt: T + 10_000, status: "succeeded", result: "done", completedAt: T + 11_000 },
    { proof: proof("6002", T + 20_000), attemptedAt: T + 20_000, status: "succeeded", result: "already", completedAt: T + 21_000 },
    { proof: proof("6003", T + 30_000), attemptedAt: T + 30_000, status: "rejected", completedAt: T + 31_000 },
  ];
  const current = { proof: proof("6004", T + 40_000), attemptedAt: T + 40_000 };
  const save = (status: string, extra: object = {}) => journal(eunjiDir(), "app", "7001",
    { commentLikes: [...terminal, { ...current, status, ...extra }] });
  await save("intent");
  const collected = await collectEvents(config());
  const likes = collected.events.filter(event => event.topic === "좋아요기록");
  const A = "eunji:app:7001";
  expect(likes.map(event => [event.key, event.at, event.facts])).toEqual([
    [`${A}:comment-like:6001:done`, T + 11_000, { kind: "comment-like", state: "done", source: "incoming-comment", target: "user6001", replyId: "6001", replyPermalink: proof("6001", T + 10_000).replyPermalink, timeKind: "completed" }],
    [`${A}:comment-like:6002:already`, T + 21_000, { kind: "comment-like", state: "already", source: "incoming-comment", target: "user6002", replyId: "6002", replyPermalink: proof("6002", T + 20_000).replyPermalink, timeKind: "completed" }],
    [`${A}:comment-like:6003:rejected`, T + 31_000, { kind: "comment-like", state: "rejected", source: "incoming-comment", target: "user6003", replyId: "6003", replyPermalink: proof("6003", T + 30_000).replyPermalink, timeKind: "completed" }],
    [`${A}:comment-like:6004:intent`, T + 40_000, { kind: "comment-like", state: "intent", source: "incoming-comment", target: "user6004", replyId: "6004", replyPermalink: current.proof.replyPermalink, timeKind: "attempted" }],
  ]);
  const plan = await planActivityReport(config(), { now: () => clock });
  expect(topicOf(plan, "좋아요기록")?.next?.keys).toEqual(likes.map(event => event.key));
  const tg = fakeTelegram();
  await execute(tg);
  expect((await batchesOf("좋아요기록"))[0]?.eventKeys).toEqual(likes.map(event => event.key));
  await save("uncertain");
  const uncertain = (await collectEvents(config())).events.find(event => event.key === `${A}:comment-like:6004:uncertain`);
  expect(uncertain).toMatchObject({ at: T + 40_000, facts: { state: "uncertain", timeKind: "attempted" } });
  await execute(tg);
  await save("succeeded", { result: "done", completedAt: T + 41_000 });
  await execute(tg);
  expect((await batchesOf("좋아요기록")).map(batch => batch.eventKeys)).toEqual([
    likes.map(event => event.key), [`${A}:comment-like:6004:uncertain`], [`${A}:comment-like:6004:done`],
  ]);
  expect(topicOf(await planActivityReport(config(), { now: () => clock }), "좋아요기록")?.pending).toBe(0);
});

test("every category routes by source, for both account namespaces; reposts and received reactions are not separate actions", async () => {
  await seedBasic();
  const { events, sources } = await collectEvents(config());
  const E = "eunji:app:7001", J = "jieun:browser:8001", fr = `${E}:followreturn:9001:${T + 50_000}:succeeded`;
  expect(keysByTopic(events)).toEqual({
    스하리: [`${E}:post:5001:bundle:succeeded`, `${J}:post:5101:bundle:rejected`].sort(),
    반하리: [`${E}:ack:6001:succeeded`, `${E}:post:5002:bundle:succeeded`, `${E}:post:5003:bundle:succeeded`].sort(),
    게시기록: [],
    팔로우기록: [fr, `${E}:post:5001:follow:done`, `${E}:post:5002:follow:done`, `${E}:post:5003:follow:already`, `${J}:post:5101:follow:done`].sort(),
    좋아요기록: [`${E}:post:5001:like:done`, `${E}:post:5002:like:done`, `${E}:post:5003:like:already`].sort(),
  });
  const fact = (key: string) => events.find(event => event.key === key)?.facts;
  expect(fact(fr)).toMatchObject({ kind: "follow-return", state: "requested" });
  expect(fact(`${E}:post:5003:follow:already`)).toMatchObject({ state: "already" });
  expect(fact(`${E}:post:5002:bundle:succeeded`)).toMatchObject({ trigger: "like-received", source: "inbound" });
  expect(fact(`${J}:post:5101:follow:done`)).toMatchObject({ state: "done", bundle: "rejected" });
  expect(events.some(event => event.key.includes("repost"))).toBe(false);
  expect(sources.map(source => [source.account, source.entries])).toEqual([[E, 3], [J, 1]]);
});

test("a stored uncertain bundle becomes a distinct final event while the uncertain event is never resent", async () => {
  const uncertain = bundle("5001", T, { status: "uncertain", actions: { follow: "done", like: "uncertain", repost: "pending" } });
  delete (uncertain as Record<string, unknown>)["completedAt"];
  await journal(eunjiDir(), "app", "7001", { entries: [uncertain] }, T + 100_000);
  const tg = fakeTelegram(), E = "eunji:app:7001";
  const first = await execute(tg);
  expect(first.status).toBe("executed");
  expect((await batchesOf("스하리")).map(batch => [batch.state, batch.historical, batch.eventKeys])).toEqual([["sent", true, [`${E}:post:5001:bundle:uncertain`]]]);
  expect((await batchesOf("좋아요기록"))[0]?.eventKeys).toEqual([`${E}:post:5001:like:uncertain`]);
  clock = NOW + 60_000;
  await journal(eunjiDir(), "app", "7001", { entries: [bundle("5001", T, { completedAt: clock })] }, clock);
  const second = await execute(tg);
  expect(second.status).toBe("executed");
  expect((await batchesOf("스하리")).map(batch => [batch.historical, batch.eventKeys])).toEqual([[true, [`${E}:post:5001:bundle:uncertain`]], [false, [`${E}:post:5001:bundle:succeeded`]]]);
  expect((await batchesOf("좋아요기록")).map(batch => batch.eventKeys)).toEqual([[`${E}:post:5001:like:uncertain`], [`${E}:post:5001:like:done`]]);
  expect((await batchesOf("팔로우기록")).map(batch => batch.eventKeys)).toEqual([[`${E}:post:5001:follow:done`]]);
});

test("existing history drains oldest-first in bounded per-topic batches, labelled historical before new records, and then stays quiet", async () => {
  for (let i = 1; i <= 60; i++) await draft(eunjiDir(), `d${String(i).padStart(2, "0")}`);
  const tg = fakeTelegram();
  const first = await execute(tg);
  expect(tg.sends().length).toBe(1);
  expect(topicOf(first, "게시기록")).toMatchObject({ outcome: "sent", batch: { historical: true } });
  expect(topicOf(first, "게시기록")?.pending).toBeGreaterThan(0);
  clock = NOW + 1000;
  await draft(eunjiDir(), "d99", { mainPublishedAt: new Date(clock - 500).toISOString(), publishedAt: new Date(clock - 500).toISOString(), mainAttemptedAt: new Date(clock - 600).toISOString() });
  let runs = 1;
  while ((await execute(tg)).counts.pending > 0) { if (++runs > 20) throw new Error("not drained"); }
  expect(runs).toBeGreaterThan(2);
  for (const call of tg.sends()) expect(String(call.body["text"]).length).toBeLessThanOrEqual(4096);
  const posts = await batchesOf("게시기록");
  expect(posts.map(batch => batch.historical)).toEqual([...posts.map(() => true).slice(0, -1), false]);
  const keys = posts.flatMap(batch => batch.eventKeys);
  expect(new Set(keys).size).toBe(61);
  expect(posts.at(-1)?.eventKeys).toEqual(["eunji:post:d99:published"]);
  // unchanged source and ledger: a further pass performs no Telegram call and writes nothing
  const calls = tg.calls.length, before = await readFile(ledgerPath(), "utf8");
  const quiet = await execute(tg);
  expect(tg.calls.length).toBe(calls);
  expect(quiet.topics.every(topic => topic.outcome === "idle")).toBe(true);
  expect(await readFile(ledgerPath(), "utf8")).toBe(before);
});

test("stored drafts: proven posts, community, ads, unproven and ambiguous records are labelled by evidence; other personas stay out", async () => {
  await draft(eunjiDir(), "d01");
  await draft(eunjiDir(), "d02", { normalTheme: "reciprocity-invite" });
  await draft(eunjiDir(), "d03", { kind: "ad", normalStyle: undefined, topic: "t", topicTag: "", persona: undefined });
  await draft(eunjiDir(), "d04", { mainId: undefined, mainPermalink: undefined });
  await draft(eunjiDir(), "d05", { status: "publishing", mainId: undefined, mainPermalink: undefined, mainPublishedAt: undefined, publishedAt: undefined });
  await draft(eunjiDir(), "d06", { status: "draft", mainId: undefined, mainPermalink: undefined, mainAttemptedAt: undefined, mainPublishedAt: undefined, publishedAt: undefined });
  await draft(eunjiDir(), "d07", { mainPermalink: "https://www.threads.com/@someone_else/post/X" });
  await draft(eunjiDir(), "d08", { persona: "jieun" });
  await draft(eunjiDir(), "d09", { status: "partial", replyId: undefined });
  const { events, sources } = await collectEvents(config());
  const by = (id: string) => events.find(event => event.key.startsWith(`eunji:post:${id}:`));
  expect(by("d01")?.facts).toMatchObject({ draftKind: "normal", state: "published", permalink: OWN("Pd01") });
  expect(by("d02")?.facts).toMatchObject({ draftKind: "community", state: "published" });
  expect(by("d03")?.facts).toMatchObject({ draftKind: "ad", state: "published", permalink: OWN("Pd03") });
  expect(by("d04")?.facts).toMatchObject({ state: "unconfirmed", permalink: null });
  expect(by("d05")?.facts).toMatchObject({ state: "uncertain", permalink: null });
  expect(by("d06")).toBeUndefined();
  expect(by("d07")?.facts).toMatchObject({ state: "unconfirmed", permalink: null });
  expect(by("d08")).toBeUndefined();
  expect(by("d09")?.facts).toMatchObject({ state: "partial" });
  expect(events.every(event => event.topic === "게시기록")).toBe(true);
  expect(sources[0]).toMatchObject({ ads: 1, otherPersonaDrafts: 1 });
});

test("a different chat or topic is refused before any send and the old receipts are not reused", async () => {
  await seedBasic();
  const tg = fakeTelegram();
  await execute(tg);
  const calls = tg.calls.length, before = await readFile(ledgerPath(), "utf8");
  for (const over of [{ chatId: "-1009999999999" }, { topics: { ...THREADS, 좋아요기록: 99 } }]) {
    expect(await execute(tg, over)).toMatchObject({ status: "error", reason: "route_mismatch" });
    expect(await planActivityReport(config(over), { now: () => clock })).toMatchObject({ status: "error", reason: "route_mismatch" });
  }
  expect(tg.calls.length).toBe(calls);
  expect(await readFile(ledgerPath(), "utf8")).toBe(before);
  expect((await readdir(join(root, "state"))).includes("ledger.json.lock")).toBe(false);
});

test("target verification failure and Telegram refusals keep events pending, stay auditable and are retried only when safe", async () => {
  await seedBasic();
  const wrongBot = fakeTelegram({ me: "other_bot" });
  const rejected = await execute(wrongBot);
  expect(wrongBot.sends().length).toBe(0);
  expect(topicOf(rejected, "스하리")).toMatchObject({ outcome: "rejected", pending: 2, batch: { state: "rejected", failure: { phase: "verify", kind: "rejected", reason: "bot" } } });
  expect((await batchesOf("스하리")).map(batch => batch.state)).toEqual(["rejected"]);

  const limited = fakeTelegram({ send: () => json({ ok: false, parameters: { retry_after: 30 } }, 429) });
  clock = NOW + 1000;
  const waited = await execute(limited);
  expect(topicOf(waited, "스하리")).toMatchObject({ outcome: "wait", batch: { state: "waiting", retryAfter: clock + 30_000 } });
  expect(topicOf(waited, "반하리")?.outcome).toBe("held");
  expect(limited.sends().length).toBe(1);
  const afterWait = limited.calls.length;
  clock += 29_999;
  const held = await execute(limited);
  expect(held.topics.filter(topic => topic.pending > 0).every(topic => topic.outcome === "held")).toBe(true);
  expect(limited.calls.length).toBe(afterWait);

  clock += 1;
  const healthy = fakeTelegram();
  while ((await execute(healthy)).counts.pending > 0) { if (healthy.sends().length > 10) throw new Error("not drained"); }
  const sent = await batchesOf("스하리");
  expect(sent.map(batch => batch.state)).toEqual(["sent"]);
  expect(sent[0]?.supersededFailures).toBe(2);
  expect(sent[0]?.eventKeys.length).toBe(2);
});

test("a 429 without retry_after is a positive refusal, not a wait", async () => {
  await seedBasic();
  const tg = fakeTelegram({ send: () => json({ ok: false }, 429) });
  expect(topicOf(await execute(tg), "스하리")).toMatchObject({ outcome: "rejected", batch: { state: "rejected", failure: { phase: "send", reason: "provider" } } });
});

test("an uncertain send, a bad receipt and an interrupted reservation permanently exclude their batch from resend", async () => {
  await seedBasic();
  const server = fakeTelegram({ send: () => json({ ok: false }, 500) });
  const first = await execute(server);
  expect(topicOf(first, "스하리")).toMatchObject({ outcome: "uncertain", batch: { state: "uncertain", failure: { phase: "send", reason: "server" } } });
  expect(first.topics.filter(topic => topic.events > 0).every(topic => topic.outcome === "uncertain")).toBe(true);
  const healthy = fakeTelegram();
  const second = await execute(healthy);
  expect(healthy.sends().length).toBe(0);
  expect(second.counts.pending).toBe(0);
  expect(second.ledger.uncertainBatches).toBe(4);

  await rm(join(root, "state"), { recursive: true });
  const mismatch = fakeTelegram({ send: () => json({ ok: true, result: { message_id: 7, chat: { id: Number(CHAT) }, message_thread_id: 999 } }) });
  expect(topicOf(await execute(mismatch), "스하리")).toMatchObject({ outcome: "uncertain", batch: { failure: { reason: "receipt_mismatch" } } });
  expect(topicOf(await execute(healthy), "스하리")?.pending).toBe(0);

  await rm(join(root, "state"), { recursive: true });
  const [event] = (await collectEvents(config())).events;
  if (event === undefined) throw new Error("no event");
  const store = createLedgerStore(ledgerPath());
  expect(await store.lock()).toBe(true);
  await store.save({ ...emptyLedger(routeOf(config()), NOW - 1), batches: [{ id: "crash", topic: event.topic, historical: true, eventKeys: [event.key], state: "sending", reservedAt: NOW - 1 }] });
  await store.unlock();
  const replay = fakeTelegram();
  await execute(replay);
  const crashed = (await ledger()).batches.find(batch => batch.id === "crash");
  expect(crashed).toMatchObject({ state: "uncertain", failure: { phase: "ledger", kind: "interrupted" } });
  expect(replay.sends().length).toBeGreaterThan(0);
  expect((await batchesOf(event.topic)).flatMap(batch => batch.eventKeys).filter(key => key === event.key).length).toBe(1);
});

test("the ledger lock is exclusive and never reclaimed, and the ledger rejects replays and history rewrites", async () => {
  await seedBasic();
  await mkdir(`${ledgerPath()}.lock`, { recursive: true });
  const tg = fakeTelegram();
  expect(await execute(tg)).toMatchObject({ status: "error", reason: "busy" });
  expect(tg.calls.length).toBe(0);
  expect((await readdir(join(root, "state"))).includes("ledger.json.lock")).toBe(true);
  await rm(`${ledgerPath()}.lock`, { recursive: true });

  const a = createLedgerStore(ledgerPath()), b = createLedgerStore(ledgerPath());
  expect(await a.lock()).toBe(true);
  expect(await b.lock()).toBe(false);
  const sent: LedgerBatch = { id: "x", topic: "스하리", historical: false, eventKeys: ["k"], state: "sent", reservedAt: 1, settledAt: 2, messageId: 5 };
  const base = { ...emptyLedger(routeOf(config()), 1), batches: [sent] };
  await a.save(base);
  await expect(a.save({ ...base, batches: [{ ...sent, messageId: 6 }] })).rejects.toMatchObject({ reason: "history_conflict" });
  await expect(a.save({ ...base, batches: [] })).rejects.toMatchObject({ reason: "history_conflict" });
  await a.unlock();
  await expect(a.save(base)).rejects.toMatchObject({ reason: "lock_required" });
  expect(() => parseLedger({ ...base, batches: [sent, { ...sent, id: "y" }] })).toThrow(ActivityLedgerError);
  expect(() => parseLedger({ ...base, extra: true })).toThrow(ActivityLedgerError);
});

test("malformed or mismatched sources fail the whole pass closed before any lock, ledger or send", async () => {
  await seedBasic();
  const tg = fakeTelegram();
  const path = join(eunjiDir(), "reciprocity-7001.json"), good = await readFile(path, "utf8");
  for (const [bad, reason] of [[JSON.stringify({ ...JSON.parse(good), extra: 1 }), "source_invalid:invalid_journal"], ["{", "source_invalid:invalid_journal"],
    [JSON.stringify({ ...JSON.parse(good), accountId: "7002" }), "source_invalid:account_mismatch"]] as const) {
    await Bun.write(path, bad);
    expect(await execute(tg)).toMatchObject({ status: "error", reason });
    expect(await planActivityReport(config(), { now: () => clock })).toMatchObject({ status: "error", reason });
  }
  await Bun.write(path, good);
  await Bun.write(join(eunjiDir(), "drafts", "broken.json"), "{");
  expect(await execute(tg)).toMatchObject({ status: "error", reason: "source_invalid:invalid_draft" });
  expect(tg.calls.length).toBe(0);
  expect(await Bun.file(ledgerPath()).exists()).toBe(false);
  expect(await readdir(root)).not.toContain("state");
});

test("source journals and drafts are byte-identical after execution and each topic call carries its own chat and thread", async () => {
  await seedBasic();
  await draft(eunjiDir(), "d01");
  await draft(jieunDir(), "d02", { persona: "jieun", mainPermalink: "https://www.threads.com/@demo_acct_2/post/Pj" });
  const hashes = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const entry of await readdir(join(root, "data"), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      out[path] = new Bun.CryptoHasher("sha256").update(await readFile(path)).digest("hex");
    }
    return out;
  };
  const before = await hashes(), tg = fakeTelegram();
  const result = await execute(tg);
  expect(await hashes()).toEqual(before);
  expect(result.counts.pending).toBe(0);
  const threads = tg.sends().map(call => call.body["message_thread_id"]).sort();
  expect(threads).toEqual(Object.values(THREADS).sort());
  for (const call of tg.sends()) expect(call.body["chat_id"]).toBe(Number(CHAT));
  const stored = await ledger();
  for (const topic of TOPICS) {
    const batch = stored.batches.find(item => item.topic === topic);
    expect(batch?.messageId).toBeGreaterThan(100);
    expect(topicOf(result, topic)?.batch?.messageId).toBe(batch?.messageId);
  }
});

test("reporter config is strict and the CLI separates inspection from sending", async () => {
  const good = JSON.parse(JSON.stringify(config()));
  expect(parseReporterConfig(good).topics).toEqual(THREADS);
  const mutate = (change: (value: Record<string, any>) => void) => { const value = JSON.parse(JSON.stringify(good)); change(value); return value; };
  for (const bad of [mutate(value => { value.topics["좋아요기록"] = 0; }), mutate(value => { value.topics["좋아요기록"] = 11; }),
    mutate(value => { value.ledgerPath = "ledger.json"; }), mutate(value => { value.accounts[1] = value.accounts[0]; }), mutate(value => { value.extra = 1; }),
    mutate(value => { value.accounts[0].accountId = "abc"; }), mutate(value => { value.accounts[0].dataDir = "data"; })]) {
    expect(() => parseReporterConfig(bad)).toThrow();
  }
  await seedBasic();
  const tg = fakeTelegram();
  const cli = (creds: Record<string, string>): ActivityReportCliPorts => ({ ambient: { SNS_ACTIVITY_REPORT_CONFIG: "/cfg" }, readConfig: async () => good,
    telegramEnvironment: async () => creds, transport: tg.transport, now: () => clock, batchId: () => `b${++ids}` });
  const plan = await runActivityReport(["plan"], cli({}));
  expect(plan.code).toBe(0);
  expect(plan.value).toMatchObject({ status: "plan", counts: { events: 13, delivered: 0, pending: 13 } });
  const status = await runActivityReport(["status"], cli({}));
  expect((status.value as ReportResult).topics.every(topic => topic.next === null || topic.next.keys.length === 0)).toBe(true);
  expect(tg.calls.length).toBe(0);
  expect(await Bun.file(ledgerPath()).exists()).toBe(false);
  expect(await runActivityReport(["execute"], cli({}))).toMatchObject({ code: 1, value: { reason: "telegram_config" } });
  expect(await runActivityReport(["bogus"], cli({}))).toMatchObject({ code: 1, value: { reason: "invalid_arguments" } });
  const sent = await runActivityReport(["run"], cli({ SNS_TELEGRAM_BOT_TOKEN: TOKEN, SNS_TELEGRAM_BOT_USERNAME: BOT }));
  expect(sent).toMatchObject({ code: 0, value: { status: "executed", counts: { sentThisRun: 13, pending: 0 } } });
  expect(tg.sends().length).toBe(4);
});
