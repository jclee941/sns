import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createGrowthStore } from "../../../src/growth/growth-state";
import {
  createCoupangPartnersApi, partnersReportPath, PartnersApiError, PARTNERS_API_ORIGIN, PARTNERS_REPORT_BACKOFF_MS,
} from "../../../src/integrations/coupang-partners-api";
import { collectDealRevenue, DEAL_REVENUE_SOURCE, dealRevenueCoverage, dealRevenuePath, PARTNERS_REPORT_STATE_FILE, readDealRevenue, runDealRevenueCli } from "../../../src/growth/deal-revenue";
import { planPerformanceReport } from "../../../src/reporting/performance-report";
import { NOW, temporary } from "./fixture";

// Synthetic keys only; real keys live in the k3s Secret and never in tests.
const credentials = { accessKey: "FAKE_ACCESS_KEY_FOR_TESTS", secretKey: "FAKE_SECRET_KEY_FOR_TESTS" };
const ACCOUNT_ID = "1234567890";
const ok = (data: unknown) => Response.json({ rCode: "0", rMessage: "", data });
const reports = (statePath: string, fetch: (request: Request) => Promise<Response>, now = () => NOW) =>
  createCoupangPartnersApi({ credentials, fetch, now, statePath });
function gateway(answers: Partial<Record<string, () => Response>>) {
  const sent: Request[] = [];
  return { sent, fetch: async (request: Request) => {
    sent.push(request);
    const kind = new URL(request.url).pathname.split("/").at(-1)!;
    return answers[kind]?.() ?? ok([]);
  } };
}

test("a report GET signs signed-date + method + path + exact query with the shared CEA header", async () => {
  const dir = await temporary(), world = gateway({ clicks: () => ok([{ date: "20261114", trackingCode: "AF1", subId: "", click: 12 }]) });
  const days = await reports(join(dir, "state.json"), world.fetch).report("clicks", "20261108", "20261114");
  expect(days).toEqual([{ date: "20261114", value: 12 }]);
  const path = partnersReportPath("clicks"), query = "startDate=20261108&endDate=20261114";
  expect(world.sent[0]!.method).toBe("GET");
  expect(world.sent[0]!.url).toBe(`${PARTNERS_API_ORIGIN}${path}?${query}`);
  const signature = createHmac("sha256", credentials.secretKey).update(`261115T090000ZGET${path}${query}`).digest("hex");
  expect(world.sent[0]!.headers.get("authorization")).toBe(
    `CEA algorithm=HmacSHA256, access-key=${credentials.accessKey}, signed-date=261115T090000Z, signature=${signature}`);
});

test("ranges over 30 days, reversed or not calendar dates are refused before any request", async () => {
  const dir = await temporary(), world = gateway({}), api = reports(join(dir, "state.json"), world.fetch);
  await api.report("orders", "20261101", "20261130");
  for (const [start, end] of [["20261101", "20261201"], ["20261114", "20261108"], ["20261131", "20261201"], ["2026-11-01", "20261102"]])
    await expect(api.report("orders", start!, end!)).rejects.toEqual(new PartnersApiError("partners_range_invalid"));
  expect(world.sent).toHaveLength(1);
});

test("an unknown response shape is partners_response_invalid and stores nothing", async () => {
  for (const answer of [ok({ rows: [] }), ok([{ date: "20261114" }]), ok([{ date: "20261201", click: 1 }]),
    ok([{ date: "20261114", click: "12" }]), Response.json({ code: "ok", data: [] })]) {
    const dir = await temporary(), world = gateway({ clicks: () => answer });
    const result = await collectDealRevenue({ api: reports(join(dir, PARTNERS_REPORT_STATE_FILE), world.fetch), dataDir: dir, accountId: ACCOUNT_ID, now: NOW });
    expect(result).toEqual({ status: "error", reason: "partners_response_invalid", metrics: [] });
    expect(world.sent).toHaveLength(1);
    expect(Bun.file(dealRevenuePath(dir, ACCOUNT_ID)).size).toBe(0);
  }
});

test("a 429 pauses reports for at least an hour across processes, keeping metrics already answered", async () => {
  const dir = await temporary(), statePath = join(dir, PARTNERS_REPORT_STATE_FILE);
  let now = NOW;
  const world = gateway({ clicks: () => ok([{ date: "20261114", click: 3 }]),
    orders: () => new Response(null, { status: 429, headers: { "retry-after": "120" } }) });
  const run = () => collectDealRevenue({ api: reports(statePath, world.fetch, () => now), dataDir: dir, accountId: ACCOUNT_ID, now });
  expect(await run()).toEqual({ status: "wait", reason: "partners_rate_limited", metrics: ["clicks"] });
  expect(JSON.parse(await readFile(statePath, "utf8")).reportBackoffUntil).toBe(NOW + PARTNERS_REPORT_BACKOFF_MS);
  const sent = world.sent.length;
  await expect(reports(statePath, world.fetch, () => now).report("orders", "20261114", "20261114"))
    .rejects.toEqual(new PartnersApiError("partners_rate_limited"));
  expect(world.sent).toHaveLength(sent);
  now += PARTNERS_REPORT_BACKOFF_MS;
  await expect(reports(statePath, world.fetch, () => now).report("orders", "20261114", "20261114")).rejects.toBeInstanceOf(PartnersApiError);
  expect(world.sent).toHaveLength(sent + 1);
  const stored = await readDealRevenue(dir, ACCOUNT_ID);
  expect(stored.days).toEqual(WEEK.map(day => ({ day, observedAt: NOW, rows: { clicks: day === "2026-11-14" }, ...(day === "2026-11-14" ? { clicks: 3 } : {}) })));
});

const WEEK = ["2026-11-08", "2026-11-09", "2026-11-10", "2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"];
const ALL_METRICS = ["clicks", "orders", "cancels", "commission"] as const;
/** An answered day without provider rows: order-line metrics are stored as 0, every report flagged as having no row unless `present` says otherwise. */
const noOrders = (day: string, present: Partial<Record<typeof ALL_METRICS[number], boolean>> = {}) => ({ day, observedAt: NOW, orders: 0, cancels: 0,
  rows: { clicks: false, orders: false, cancels: false, commission: false, ...present } });
const storedBeforeRowTracking = (day: string) => { const { rows: _rows, ...legacy } = noOrders(day); return legacy; };

test("four account-wide reports keep missing clicks and commission absent and record 0 for empty order-line days", async () => {
  const dir = await temporary(), world = gateway({
    clicks: () => ok([{ date: "20261114", click: 10 }, { date: "20261114", click: 2 }]),
    commission: () => ok([{ date: "20261114", commission: 1234 }]) });
  const result = await collectDealRevenue({ api: reports(join(dir, PARTNERS_REPORT_STATE_FILE), world.fetch), dataDir: dir, accountId: ACCOUNT_ID, now: NOW });
  expect(result).toEqual({ status: "collected", days: 7, metrics: ALL_METRICS });
  expect(world.sent.map(request => new URL(request.url).searchParams.toString()))
    .toEqual(Array(4).fill("startDate=20261108&endDate=20261114"));
  const saved = JSON.parse(await readFile(dealRevenuePath(dir, ACCOUNT_ID), "utf8"));
  expect(saved).toEqual({ version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT_ID,
    days: [...WEEK.slice(0, 6).map(day => noOrders(day)), { ...noOrders("2026-11-14", { clicks: true, commission: true }), clicks: 12, commission: 1234 }] });
  expect(JSON.stringify(saved)).not.toContain(credentials.secretKey);
});

test("orders and cancels count distinct order ids from the live order-line rows, cancels at reports/cancels", async () => {
  const line = (date: string, orderId: number, productId: number) => ({ date, trackingCode: "AF1", subId: "", subParam: "",
    addtag: "460", ctag: "1", orderId, productId, productName: "p", quantity: 1, gmv: 9900, commissionRate: 3,
    commissionRateType: "A", commission: 297, categoryName: "c" });
  const dir = await temporary(), world = gateway({
    orders: () => ok([line("20261113", 11, 1), line("20261113", 11, 2), line("20261113", 12, 1), line("20261114", 13, 3)]),
    cancels: () => ok([{ orderDate: "20261113", ...line("20261114", 12, 1) }]) });
  const result = await collectDealRevenue({ api: reports(join(dir, PARTNERS_REPORT_STATE_FILE), world.fetch), dataDir: dir, accountId: ACCOUNT_ID, now: NOW });
  expect(result).toEqual({ status: "collected", days: 7, metrics: ALL_METRICS });
  expect(world.sent.map(request => new URL(request.url).pathname.split("/").at(-1)))
    .toEqual(["clicks", "orders", "cancels", "commission"]);
  expect((await readDealRevenue(dir, ACCOUNT_ID)).days).toEqual([...WEEK.slice(0, 5).map(day => noOrders(day)),
    { ...noOrders("2026-11-13", { orders: true }), orders: 2 }, { ...noOrders("2026-11-14", { orders: true, cancels: true }), orders: 1, cancels: 1 }]);
  const broken = gateway({ orders: () => ok([{ date: "20261114", quantity: 1 }]) });
  const failed = await collectDealRevenue({ api: reports(join(dir, PARTNERS_REPORT_STATE_FILE), broken.fetch), dataDir: dir, accountId: ACCOUNT_ID, now: NOW });
  expect(failed).toEqual({ status: "error", reason: "partners_response_invalid", metrics: ["clicks"] });
});

test("the CLI refuses without Secret keys and never prints them", async () => {
  const dir = await temporary();
  expect(await runDealRevenueCli(["collect"], { processEnv: {}, dataDir: dir })).toEqual({ code: 1, value: { status: "blocked", reason: "partners_credentials_missing" } });
  const world = gateway({});
  const ran = await runDealRevenueCli(["collect"], { dataDir: dir, now: () => NOW, fetch: world.fetch,
    processEnv: { COUPANG_PARTNERS_ACCESS_KEY: credentials.accessKey, COUPANG_PARTNERS_SECRET_KEY: credentials.secretKey, SNS_DEAL_CHANNEL_ID: "" },
    env: async () => ({ THREADS_USER_ID: ACCOUNT_ID, SNS_DEAL_CHANNEL_ID: "runtime-only" }) });
  const none = { expected: 7, withRow: 0, withoutRow: 7, unknown: 0 };
  expect(ran).toEqual({ code: 0, value: { status: "collected", days: 7, metrics: ALL_METRICS, source: DEAL_REVENUE_SOURCE,
    coverage: { clicks: none, orders: none, cancels: none, commission: none } } });
  expect(JSON.stringify(ran)).not.toContain(credentials.accessKey);
  expect(world.sent.map(request => new URL(request.url).search)).toEqual(Array(4).fill("?startDate=20261108&endDate=20261114"));
});

test("the CLI signs three scoped requests after four account reports and stores a separate channel range", async () => {
  const dir = await temporary(), sent: Request[] = [], channelId = "registered_A-1", path = dealRevenuePath(dir, ACCOUNT_ID);
  const historical = { clicks: 50, orders: 3, commission: 1000 };
  await Bun.write(path, JSON.stringify({ version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT_ID,
    days: [{ day: "2026-11-13", observedAt: NOW, deal: historical }] }));
  const run = (id: string, now: number) => runDealRevenueCli(["collect"], { dataDir: dir, now: () => now,
    processEnv: { COUPANG_PARTNERS_ACCESS_KEY: credentials.accessKey, COUPANG_PARTNERS_SECRET_KEY: credentials.secretKey, SNS_DEAL_CHANNEL_ID: id },
    env: async () => ({ THREADS_USER_ID: ACCOUNT_ID, SNS_DEAL_CHANNEL_ID: "runtime-only" }),
    fetch: async request => {
      sent.push(request);
      const url = new URL(request.url);
      return ok(url.pathname.endsWith("/clicks") && id === channelId
        ? [{ date: "20261114", click: url.searchParams.has("subId") ? 2 : 9 }] : []);
    } });
  expect(await run(channelId, NOW)).toMatchObject({ code: 0, value: { status: "collected", days: 7,
    metrics: [...ALL_METRICS, "deal.clicks", "deal.orders", "deal.commission"] } });
  const accountQuery = "startDate=20261108&endDate=20261114", channelQuery = `startDate=20261114&endDate=20261114&subId=${channelId}`;
  const paths = [...ALL_METRICS, "clicks", "orders", "commission"] as const;
  expect(sent.map(request => request.url)).toEqual(paths.map((kind, index) =>
    `${PARTNERS_API_ORIGIN}${partnersReportPath(kind)}?${index < 4 ? accountQuery : channelQuery}`));
  const signature = createHmac("sha256", credentials.secretKey).update(`261115T090000ZGET${partnersReportPath("clicks")}${channelQuery}`).digest("hex");
  expect(sent[4]?.headers.get("authorization")).toEndWith(`signature=${signature}`);
  const saved = await readDealRevenue(dir, ACCOUNT_ID);
  expect(saved.channel).toEqual({ id: channelId, since: "2026-11-14" });
  expect(saved.days.find(day => day.day === "2026-11-13")?.deal).toEqual(historical);
  expect(saved.days.at(-1)).toMatchObject({ day: "2026-11-14", clicks: 9 });
  expect(saved.days.at(-1)?.deal).toEqual({ clicks: 2, orders: 0 });
  expect(await run(channelId, NOW + 86_400_000)).toMatchObject({ code: 0 });
  expect((await readDealRevenue(dir, ACCOUNT_ID)).channel).toEqual(saved.channel);
  expect(await run("registered_B", NOW + 86_400_000)).toMatchObject({ code: 0 });
  const rotated = await readDealRevenue(dir, ACCOUNT_ID);
  expect(rotated.channel).toEqual({ id: "registered_B", since: "2026-11-15" });
  expect(rotated.days.at(-1)?.deal).toEqual({ orders: 0 });
  expect(rotated.days.find(day => day.day === "2026-11-14")?.deal).toEqual({ clicks: 2, orders: 0 });
});

test("the report CLI rejects a malformed process channel without sending any report", async () => {
  const dir = await temporary(), world = gateway({});
  expect(await runDealRevenueCli(["collect"], { dataDir: dir, now: () => NOW, fetch: world.fetch,
    processEnv: { COUPANG_PARTNERS_ACCESS_KEY: credentials.accessKey, COUPANG_PARTNERS_SECRET_KEY: credentials.secretKey, SNS_DEAL_CHANNEL_ID: "bad&value" },
    env: async () => ({ THREADS_USER_ID: ACCOUNT_ID }) }))
    .toEqual({ code: 1, value: { status: "error", reason: "partners_sub_id_invalid" } });
  expect(world.sent).toEqual([]);
});

test("stored channel metadata requires a nonempty valid ID, a calendar date and no extra fields", async () => {
  const dir = await temporary(), path = dealRevenuePath(dir, ACCOUNT_ID);
  for (const channel of [null, { id: "" }, { id: "", since: "2026-11-14" }, { id: "invalid id", since: "2026-11-14" },
    { id: "valid", since: "2026-02-30" }, { id: "valid", since: "20261114" }, { id: "valid", since: "2026-11-14", extra: true }]) {
    await Bun.write(path, JSON.stringify({ version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT_ID, days: [], channel }));
    await expect(readDealRevenue(dir, ACCOUNT_ID)).rejects.toMatchObject({ reason: "invalid_state" });
  }
});

test("the daily performance message groups Partners figures: yesterday, the trailing week and missing values as 미수집", async () => {
  const dir = await temporary(), at = Date.parse("2026-11-15T20:10:00+09:00");
  const config = { version: 1, chatId: "-1001234", topicId: 7, ledgerPath: join(dir, "ledger.json"),
    account: { persona: "eunji", accountId: ACCOUNT_ID, username: "demo_acct", dataDir: dir } } as const;
  const block = async () => (await planPerformanceReport(config, at)).report!.text.split("\n\n").at(-2)!.split("\n");
  expect(await block()).toEqual(["쿠팡 파트너스 어제(11-14): 미수집"]);
  const world = gateway({ clicks: () => ok([{ date: "20261113", click: 0 }, { date: "20261114", click: 12 }]), commission: () => ok([{ date: "20261114", commission: 1234 }]) });
  await collectDealRevenue({ api: reports(join(dir, PARTNERS_REPORT_STATE_FILE), world.fetch), dataDir: dir, accountId: ACCOUNT_ID, now: NOW });
  expect(await block()).toEqual([
    "쿠팡 파트너스 어제(11-14): 클릭 12 · 주문 0건 · 취소 0건 · 수수료 1,234원",
    "최근 7일(11-08~11-14): 클릭 12 (2/7일) · 주문 0건 · 취소 0건 · 수수료 1,234원 (1/7일)",
    "이번 달 누적(11-01~11-14): 클릭 12 (2/14일) · 주문 0건 (7/14일) · 취소 0건 (7/14일) · 수수료 1,234원 (1/14일)",
  ]);
  expect((await planPerformanceReport(config, at)).report!.revenue)
    .toEqual({ ...noOrders("2026-11-14", { clicks: true, commission: true }), clicks: 12, commission: 1234 });
});

test("month-start rollovers, channel since boundaries, and 7d deal view averages render accurately", async () => {
  const dir = await temporary();
  const config = { version: 1, chatId: "-1001234", topicId: 7, ledgerPath: join(dir, "ledger.json"),
    account: { persona: "eunji", accountId: ACCOUNT_ID, username: "demo_acct", dataDir: dir } } as const;
  await writeFile(dealRevenuePath(dir, ACCOUNT_ID), JSON.stringify({
    version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT_ID,
    channel: { id: "demo001", since: "2026-12-01" },
    days: [
      { day: "2026-11-10", observedAt: NOW, clicks: 10, orders: 2, cancels: 0, commission: 1500, deal: { clicks: 9, orders: 2, commission: 1500 } },
      { day: "2026-11-30", observedAt: NOW, clicks: 4, orders: 1, cancels: 0, commission: 700, deal: { clicks: 4, orders: 1, commission: 700 } },
      { day: "2026-12-01", observedAt: NOW, clicks: 3, orders: 1, cancels: 0, commission: 900, deal: { clicks: 3, orders: 1, commission: 900 } },
      { day: "2026-12-02", observedAt: NOW, clicks: 2, orders: 0, cancels: 0, commission: 0, deal: { clicks: 2, orders: 0, commission: 0 } },
    ],
  }));

  // Dec 1 evening (after 20:00 missing-measurement cutoff): yesterday is Nov 30, so MTD shows complete November while channel since Dec 1 awaits data.
  const dec1 = Date.parse("2026-12-01T20:10:00+09:00");
  const dec1Block = (await planPerformanceReport(config, dec1)).report!.text
    .split("\n\n").find(section => section.startsWith("쿠팡 파트너스 어제"))!.split("\n");
  expect(dec1Block).toEqual([
    "쿠팡 파트너스 어제(11-30): 클릭 4 · 주문 1건 · 취소 0건 · 수수료 700원",
    "최근 7일(11-24~11-30): 클릭 4 (1/7일) · 주문 1건 (1/7일) · 취소 0건 (1/7일) · 수수료 700원 (1/7일)",
    "이번 달 누적(11-01~11-30): 클릭 14 (2/30일) · 주문 3건 (2/30일) · 취소 0건 (2/30일) · 수수료 2,200원 (2/30일)",
    "특가 채널 demo001 어제(11-30): 미수집",
    "특가 채널 demo001 최근 7일: 집계 시작 전",
    "특가 채널 demo001 이번 달 누적: 집계 시작 전",
  ]);

  // Dec 3 evening: 7-day spans Nov 26..Dec 2 whereas MTD spans only Dec 1..Dec 2; plus mature 7d deal views.
  const dec3 = Date.parse("2026-12-03T18:40:00+09:00");
  await mkdir(join(dir, "drafts"), { recursive: true });
  const posts = [
    { id: "1001", day: "2026-11-27", views: 400 },
    { id: "1002", day: "2026-12-01", views: 700 },
  ].map(({ id, day, views }) => ({
    id, text: "특가", permalink: `https://www.threads.com/@demo_acct/post/${id}`,
    publishedAt: Date.parse(`${day}T12:00:00+09:00`), kind: "normal" as const, style: null, theme: "coupang-deal",
    views, likes: 10, replies: 2, audienceReplies: 1, reposts: 1, quotes: 0,
  }));
  for (const p of posts) {
    await writeFile(join(dir, "drafts", `${p.id}.json`), JSON.stringify({
      id: p.id, kind: "normal", normalTheme: "coupang-deal", status: "published", mainId: p.id, mainPermalink: p.permalink,
      ownerReview: { account: { namespace: "app", id: ACCOUNT_ID, username: "demo_acct" } },
    }));
  }
  await createGrowthStore(dir, ACCOUNT_ID).record({
    version: 1, accountId: ACCOUNT_ID, username: "demo_acct", capturedAt: dec3 - 180_000, since: dec3 - 7 * 86_400_000,
    followers: 100, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts, hasMorePosts: false,
  });

  const dec3Block = (await planPerformanceReport(config, dec3)).report!.text
    .split("\n\n").find(section => section.startsWith("쿠팡 파트너스 어제"))!.split("\n");
  expect(dec3Block).toEqual([
    "쿠팡 파트너스 어제(12-02): 클릭 2 · 주문 0건 · 취소 0건 · 수수료 0원",
    "최근 7일(11-26~12-02): 클릭 9 (3/7일) · 주문 2건 (3/7일) · 취소 0건 (3/7일) · 수수료 1,600원 (3/7일)",
    "이번 달 누적(12-01~12-02): 클릭 5 · 주문 1건 · 취소 0건 · 수수료 900원",
    "특가 채널 demo001 어제(12-02): 클릭 2 · 주문 0건 · 수수료 0원",
    "특가 채널 demo001 최근 7일(12-01~12-02): 클릭 5 · 주문 1건 · 수수료 900원",
    "특가 채널 demo001 이번 달 누적(12-01~12-02): 클릭 5 · 주문 1건 · 수수료 900원",
    "특가 글 최근 7일(2편): 조회 1,100회 (편당 평균 550회)",
    "특가 글 조회 12-01: 700회",
  ]);

  // Account clicks alone cannot be divided by unrelated mature deal views.
  await createGrowthStore(dir, ACCOUNT_ID).record({
    version: 1, accountId: ACCOUNT_ID, username: "demo_acct", capturedAt: dec3 - 60_000, since: dec3 - 7 * 86_400_000,
    followers: 100, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts, hasMorePosts: false,
    linkClicks: [{ url: "https://link.coupang.com/a/abc123", clicks: 11 }],
  });
  await writeFile(join(dir, `deal-collection-${ACCOUNT_ID}.json`), JSON.stringify({
    accountId: ACCOUNT_ID, day: "2026-12-03", number: 2, attemptedAt: dec3 - 10_000,
    history: [
      { at: dec3 - 3_600_000, status: "collected", sourceCounts: {}, dropReasons: {},
        sourceSummary: {
          algumon: { discovered: 0, selected: 0, dropReasons: { algumon_challenge_blocked: 1 }, selectedAge: {}, goneAge: {} },
          arca: { discovered: 0, dropReasons: { arca_unavailable: 1 } },
          quasarzone: { discovered: 0, dropReasons: { quasarzone_layout_changed: 1 } },
        } },
      { at: dec3 - 60_000, status: "collected", sourceCounts: {}, dropReasons: {},
        sourceSummary: {
          algumon: { discovered: 0, selected: 0, dropReasons: { source_backoff: 1 }, selectedAge: {}, goneAge: {} },
          arca: { discovered: 0, dropReasons: { source_backoff: 1 } },
          quasarzone: { discovered: 0, dropReasons: { quasarzone_layout_changed: 1 } },
        } },
    ],
  }));
  const dec3WithHealth = (await planPerformanceReport(config, dec3)).report!.text
    .split("\n\n").find(section => section.startsWith("쿠팡 파트너스 어제"))!.split("\n");
  expect(dec3WithHealth).toContain("특가 링크 클릭(스레드 집계) 최근 7일: 11회");
  expect(dec3WithHealth.join("\n")).not.toContain("CTR");
  expect(dec3WithHealth).toContain("특가 수집 소스 주의: algumon 연속 실패(source_backoff), arca 연속 실패(source_backoff), quasarzone 연속 실패(quasarzone_layout_changed)");
});

test("coverage tells a provider row from an answered range without one and from days stored before row tracking", async () => {
  const dir = await temporary();
  await Bun.write(dealRevenuePath(dir, ACCOUNT_ID), JSON.stringify({ version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT_ID,
    days: [storedBeforeRowTracking("2026-11-12")] }));
  expect(dealRevenueCoverage(await readDealRevenue(dir, ACCOUNT_ID), NOW).clicks).toEqual({ expected: 7, withRow: 0, withoutRow: 0, unknown: 7 });
  const world = gateway({ clicks: () => ok([{ date: "20261113", click: 0 }]),
    commission: () => new Response(null, { status: 429 }) });
  await collectDealRevenue({ api: reports(join(dir, PARTNERS_REPORT_STATE_FILE), world.fetch), dataDir: dir, accountId: ACCOUNT_ID, now: NOW });
  const stored = await readDealRevenue(dir, ACCOUNT_ID);
  expect(stored.days.find(day => day.day === "2026-11-13")).toEqual({ ...noOrders("2026-11-13", { clicks: true }), clicks: 0, rows: expect.anything() });
  expect(stored.days.find(day => day.day === "2026-11-14")?.clicks).toBeUndefined();
  const coverage = dealRevenueCoverage(stored, NOW);
  expect(coverage.clicks).toEqual({ expected: 7, withRow: 1, withoutRow: 6, unknown: 0 });
  expect(coverage.orders).toEqual({ expected: 7, withRow: 0, withoutRow: 7, unknown: 0 });
  expect(coverage.commission).toEqual({ expected: 7, withRow: 0, withoutRow: 0, unknown: 7 });
});

test("stored revenue days with and without historical deal figures parse and survive an account-wide refresh", async () => {
  const dir = await temporary();
  const legacyDeal = { clicks: 5, orders: 2, commission: 1000 };
  const untouched = { day: "2026-11-07", observedAt: NOW - 8 * 86_400_000, deal: {} };
  const old = { version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT_ID, days: [
    untouched, { ...storedBeforeRowTracking("2026-11-13"), clicks: 1 },
    { ...storedBeforeRowTracking("2026-11-14"), clicks: 12, commission: 1234, deal: legacyDeal },
  ] } as const;
  await Bun.write(dealRevenuePath(dir, ACCOUNT_ID), JSON.stringify(old));
  expect(await readDealRevenue(dir, ACCOUNT_ID)).toEqual(old);
  const world = gateway({ clicks: () => ok([{ date: "20261114", click: 15 }]) });
  await collectDealRevenue({ api: reports(join(dir, PARTNERS_REPORT_STATE_FILE), world.fetch), dataDir: dir, accountId: ACCOUNT_ID, now: NOW });
  expect((await readDealRevenue(dir, ACCOUNT_ID)).days).toEqual([
    untouched, ...WEEK.slice(0, 5).map(day => noOrders(day)), { ...noOrders("2026-11-13"), clicks: 1 },
    { ...noOrders("2026-11-14", { clicks: true }), clicks: 15, commission: 1234, deal: legacyDeal },
  ]);
});

