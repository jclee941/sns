import { expect, test } from "bun:test";
import { join } from "node:path";
import { recordDealTrialObservations } from "../../../src/growth/deal-trial-observations";
import { createGrowthStore } from "../../../src/growth/growth-state";
import { readDealReport } from "../../../src/reporting/deal-report";
import { dealRevenuePath, DEAL_REVENUE_SOURCE } from "../../../src/growth/deal-revenue";
import { planPerformanceReport, type PerformanceConfig } from "../../../src/reporting/performance-report";
import type { DealHeadlineVariant } from "../../../src/content/deal-headline";
import { ACCOUNT, product, temporary } from "../deals/fixture";

const DAY = 86_400_000;
const evening = (day: number) => Date.parse(`2026-12-${String(day).padStart(2, "0")}T20:00:00+09:00`);
const config = (dir: string): PerformanceConfig => ({ version: 1, chatId: "-123", topicId: 42, ledgerPath: join(dir, "ledger.json"),
  account: { persona: "eunji", accountId: ACCOUNT.id, username: ACCOUNT.username, dataDir: dir } });

async function receipt(dir: string, day: number, variant: DealHeadlineVariant, views: number, clicks: number | null, slot = 0) {
  const id = String(100 + day + slot * 10), permalink = `https://www.threads.com/@${ACCOUNT.username}/post/${id}`, publishedAt = evening(day) + slot * 60_000;
  const contentHash = "a".repeat(64);
  const item = product(id, { optionName: "생수, 500ml, 6개" });
  await Bun.write(join(dir, "drafts", id + ".json"), JSON.stringify({
    id, persona: "eunji", kind: "normal", normalTheme: "coupang-deal", status: "published", publishChannel: "graph",
    mainId: id, mainPermalink: permalink, ownerReview: { account: ACCOUNT, contentHash },
    photoReceipt: { source: "threads-graph", mediaType: "CAROUSEL_ALBUM", id, permalink, username: ACCOUNT.username, takenAt: publishedAt },
    graphDispatch: { mediaId: id, appUserId: ACCOUNT.id }, dealCandidate: { products: [item], headlineVariant: variant },
  }));
  await Bun.write(join(dir, "deal-replies", id + ".json"), JSON.stringify({
    version: 1, draftId: id, accountId: ACCOUNT.id, parentId: id, contentHash, id: "9" + id,
    status: "published", text: item.affiliateUrl, observedAt: publishedAt + 1000, pin: { status: "pinned", observedAt: publishedAt + 2000 },
  }));
  const metrics = { views, likes: 0, replies: 0, quotes: 0, reposts: 0 };
  await recordDealTrialObservations({ version: 1, capturedAt: publishedAt + DAY, since: publishedAt - 6 * DAY,
    accountId: ACCOUNT.id, username: ACCOUNT.username, followers: 1, account: metrics, hasMorePosts: false,
    posts: [{ ...metrics, id, text: "특가", publishedAt, permalink, audienceReplies: 0, kind: "normal", style: null, theme: "coupang-deal" }],
  }, dir, async () => clicks === null ? [] : [{ clicks, url: item.affiliateUrl }]);
}

test("seven-day pin CTR pairs mature views with unique clicked or explicitly zero links at one checkpoint", async () => {
  const dir = await temporary(), now = evening(15);
  const posts = [9, 10, 11, 15].map(day => ({
    id: String(100 + day), permalink: `https://www.threads.com/@${ACCOUNT.username}/post/${100 + day}`,
    publishedAt: evening(day), kind: "normal" as const, theme: "coupang-deal", style: null, text: "특가",
    views: day === 9 ? 100 : 300, likes: 0, replies: 0, reposts: 0, quotes: 0, audienceReplies: 0,
  }));
  for (const day of [9, 10, 11, 15]) await receipt(dir, day, "A", 100, null);
  const linkClicks = [
    { url: product("109").affiliateUrl, clicks: 4 }, { url: product("110").affiliateUrl, clicks: 0 },
    { url: product("115").affiliateUrl, clicks: 5 }, { url: product("555").affiliateUrl, clicks: 20 },
  ];
  const latest = { capturedAt: now, linkClicks };
  await createGrowthStore(dir, ACCOUNT.id).record({ ...latest, version: 1, since: now - 7 * DAY, accountId: ACCOUNT.id,
    username: ACCOUNT.username, followers: 1, account: { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0 }, posts, hasMorePosts: false });
  const report = async (at = now) =>
    (await readDealReport(config(dir).account, now, { ...latest, capturedAt: at })).partners.join("\n");
  const first = await report();
  expect(first).toContain("특가 링크 클릭(스레드 집계) 최근 7일: 29회");
  expect(first).toContain("특가 고정댓글 CTR 1.00% · 최근 7일 확인된 2편 (클릭 4회 / 조회 400회)");
  expect(await report(now - 1)).not.toContain("CTR");
  // A reused URL invalidates the corresponding views as well as the clicks, even for a past post outside the window.
  await Bun.write(join(dir, "drafts", "reused.json"), JSON.stringify({ status: "published", links: [linkClicks[0]!.url] }));
  expect(await report()).toContain("특가 고정댓글 CTR 0.00% · 최근 7일 확인된 1편 (클릭 0회 / 조회 300회)");
  await Bun.write(join(dir, "deal-replies", "110.json"), JSON.stringify({ status: "reserved" }));
  expect(await report()).not.toContain("CTR");
});

test("the final private report pools only matched observations in each arm and separates daily channel orders and commission", async () => {
  const dir = await temporary(), now = evening(6);
  await receipt(dir, 1, "A", 100, 1);
  await receipt(dir, 2, "B", 500, 0);
  await receipt(dir, 3, "A", 900, 3);
  await receipt(dir, 4, "B_skipped", 900, 99);
  await receipt(dir, 5, "A_skipped", 900, 99);
  await receipt(dir, 4, "B", 3000, null, 1);
  await Bun.write(dealRevenuePath(dir, ACCOUNT.id), JSON.stringify({ version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT.id,
    channel: { id: "demo001", since: "2026-12-02" }, days: [
      { day: "2026-12-01", observedAt: now, deal: { orders: 99, commission: 9999 } },
      { day: "2026-12-02", observedAt: now, deal: { orders: 2, commission: 510 } },
      { day: "2026-12-03", observedAt: now, deal: { orders: 0 } },
      { day: "2026-12-04", observedAt: now, deal: { orders: 1 } },
      { day: "2026-12-05", observedAt: now, deal: { orders: 1, commission: 123 } },
    ] }));

  const result = await planPerformanceReport(config(dir), now);

  expect(result.status).toBe("due");
  expect(result.report?.text).toContain("A 기존형 · 측정 2/2건 · 단가 표기 제외 0건 · 대표 링크 클릭 4회 · 조회 1,000회 · 조회 1,000회당 클릭 4.0회");
  expect(result.report?.text).toContain("B 단가형 · 측정 1/2건 · 단가 표기 제외 1건 · 대표 링크 클릭 0회 · 조회 500회 · 조회 1,000회당 클릭 0.0회");
  expect(result.report?.text).toContain("특가 채널 demo001 어제(12-05): 클릭 미수집 · 주문 1건 · 수수료 123원");
  expect(result.report?.text).toContain("실험 기간 채널 demo001 합계 (12-01~12-04) · 주문 3건 (3/4일) · 수수료 510원 (1/4일)");
});

test("the running channel total counts complete KST days only and keeps reported zero separate from a missing metric", async () => {
  const dir = await temporary(), now = evening(4);
  await Bun.write(dealRevenuePath(dir, ACCOUNT.id), JSON.stringify({ version: 1, source: DEAL_REVENUE_SOURCE, accountId: ACCOUNT.id,
    channel: { id: "demo001", since: "2026-12-03" }, days: [
      { day: "2026-12-03", observedAt: now, deal: { orders: 0 } },
      { day: "2026-12-04", observedAt: now, deal: { orders: 3, commission: 790 } },
    ] }));

  const result = await planPerformanceReport(config(dir), now);

  expect(result.report?.text).toContain("실험 기간 채널 demo001 합계 (12-01~12-03) · 주문 0건 (1/3일) · 수수료 미수집 (0/3일)");
});

test("empty trial evidence has no computed rate and the daily report retires the trial after the final checkpoint", async () => {
  const dir = await temporary();
  const active = await planPerformanceReport(config(dir), evening(1));
  const after = await planPerformanceReport(config(dir), evening(7));

  expect(active.report?.text).toContain("측정 0/0건 · 단가 표기 제외 0건 · 대표 링크 클릭·조회 미수집 · 조회 1,000회당 클릭 산출 불가");
  expect(after.status).toBe("due");
  expect(after.report?.text).not.toContain("특가 첫 줄 실험");
});
