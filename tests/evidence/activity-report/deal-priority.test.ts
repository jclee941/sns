import { expect, test } from "bun:test";
import { join } from "node:path";
import { linkFirstDealReply } from "../../../src/content/deal-card";
import { dealPriorityArm } from "../../../src/content/deal-priority";
import { readDealPriorityObservations, recordDealPriorityObservations } from "../../../src/growth/deal-priority-observations";
import type { GrowthSnapshot } from "../../../src/growth/growth";
import { createGrowthStore } from "../../../src/growth/growth-state";
import { readDealReport } from "../../../src/reporting/deal-report";
import { ACCOUNT, product, temporary } from "../deals/fixture";

const HOUR = 3_600_000;
const account = (dataDir: string) => ({ persona: "eunji" as const, accountId: ACCOUNT.id, username: ACCOUNT.username, dataDir });
async function fixture(dir: string, day: number, hour = 16, legacy = false) {
  const date = `2026-12-${day}`, id = String(day * 100 + hour);
  const publishedAt = Date.parse(`${date}T${hour}:02:00+09:00`), observedAt = new Date(publishedAt - HOUR / 2).toISOString();
  const permalink = `https://www.threads.com/@${ACCOUNT.username}/post/${id}`, contentHash = "a".repeat(64);
  const item = product(id, { name: "크리넥스 화장지 30롤", observedAt });
  const pinnedReply = linkFirstDealReply(item), url = item.affiliateUrl;
  const draftPath = join(dir, "drafts", id + ".json"), pinPath = join(dir, "deal-replies", id + ".json");
  const draft = { id, persona: "eunji", kind: "normal", normalTheme: "coupang-deal", status: "published", publishChannel: "graph",
    mainId: id, mainPermalink: permalink, ownerReview: { account: ACCOUNT, contentHash },
    photoReceipt: { source: "threads-graph", mediaType: "CAROUSEL_ALBUM", id, permalink, username: ACCOUNT.username, takenAt: publishedAt },
    graphDispatch: { mediaId: id, appUserId: ACCOUNT.id }, dealCandidate: { products: [item], batchId: `deal-${date}-2`, observedAt,
      ...legacy ? {} : { pinnedReply, requestId: `deal-auto-${date}-s2`, priorityArm: dealPriorityArm(publishedAt, 2) } } };
  const pin = { version: 1, draftId: id, accountId: ACCOUNT.id, parentId: id, contentHash, id: "9" + id,
    status: "published", text: legacy ? url : pinnedReply, observedAt: publishedAt + 1000,
    pin: { status: "pinned", observedAt: publishedAt + 2000 } };
  await Bun.write(draftPath, JSON.stringify(draft));
  await Bun.write(pinPath, JSON.stringify(pin));
  const capture = (age: number, views: number, clicks: number | null): GrowthSnapshot => {
    const capturedAt = publishedAt + age * HOUR;
    const metrics = { views, likes: 0, replies: 0, quotes: 0, reposts: 0 };
    return { version: 1, capturedAt, since: capturedAt - 168 * HOUR, accountId: ACCOUNT.id, username: ACCOUNT.username,
      followers: 1, account: metrics, hasMorePosts: false, linkClicks: clicks === null ? [] : [{ url, clicks }],
      posts: [{ ...metrics, id, text: "특가", publishedAt, permalink, audienceReplies: 0, kind: "normal", style: null, theme: "coupang-deal" }] };
  };
  return { pinPath, pin, draftPath, draft, url, capture };
}

test("the daily report pools the first complete 24–30h measurement, retaining explicit zero after the checkpoint rolls over", async () => {
  const dir = await temporary(), first = await fixture(dir, 17), second = await fixture(dir, 18), third = await fixture(dir, 19);
  for (const snapshot of [first.capture(23, 10, 50), first.capture(24, 95, null), first.capture(25, 100, 2),
    first.capture(26, 125, 5), second.capture(24, 300, 0), third.capture(27, 400, 2)])
    await recordDealPriorityObservations(snapshot, dir);
  const now = third.capture(28, 700, 5).capturedAt;
  expect(await readDealPriorityObservations(dir, ACCOUNT.id, now)).toMatchObject([
    { arm: "focus", views: 100, clicks: 2 }, { arm: "standard", views: 300, clicks: 0 }, { arm: "focus", views: 400, clicks: 2 }]);
  const before = (await readDealReport(account(dir), first.capture(25, 100, 2).capturedAt, null)).partners.join("\n");
  expect(before).toContain("기본 미수집 · 우선 1편 CTR 2.00%");
  const result = (await readDealReport(account(dir), now, null)).partners.join("\n");
  expect(result).toContain("기본 1편 CTR 0.00% (클릭 0 / 조회 300) · 우선 2편 CTR 0.80% (클릭 4 / 조회 500)");
  const ledger = await Bun.file(join(dir, `deal-priority-observations-${ACCOUNT.id}.json`)).text();
  expect(ledger).not.toContain("https://");
  // Report stays visible through Dec 26 (Dec 24 + 2 maturity days) and drops automatically on Dec 27.
  expect((await readDealReport(account(dir), Date.parse("2026-12-26T09:00:00+09:00"), null)).partners.join("\n")).toContain("16시 상품 선정 실험");
  expect((await readDealReport(account(dir), Date.parse("2026-12-27T09:00:00+09:00"), null)).partners.join("\n")).not.toContain("16시");
});

test("missing measurements, a different receipt, late publication, duplicate observations and reused URLs never become trial clicks", async () => {
  const dir = await temporary(), first = await fixture(dir, 17), late = await fixture(dir, 18, 17), sample = first.capture(26, 100, 5);
  for (const snapshot of [first.capture(23, 100, 2), first.capture(30, 100, 2), first.capture(25, 0, 2), first.capture(25, 100, null),
    late.capture(26, 200, 9), { ...sample, posts: [...sample.posts, ...sample.posts] }, { ...sample, since: sample.since - 1 },
    { ...sample, posts: [...sample.posts, { ...sample.posts[0]!, id: "99999", text: first.url }] }])
    await recordDealPriorityObservations(snapshot, dir);
  await Bun.write(first.pinPath, JSON.stringify({ ...first.pin, text: first.pin.text + " 변경" }));
  await recordDealPriorityObservations(sample, dir);
  await Bun.write(first.pinPath, JSON.stringify(first.pin));
  const read = () => readDealPriorityObservations(dir, ACCOUNT.id, sample.capturedAt + 48 * HOUR);
  expect(await read()).toEqual([]);
  await recordDealPriorityObservations(sample, dir);
  expect(await read()).toHaveLength(1);
  await Bun.write(first.pinPath, JSON.stringify({ ...first.pin, id: "12345678" }));
  expect(await read()).toEqual([]);
  await Bun.write(first.pinPath, JSON.stringify(first.pin));
  await Bun.write(first.draftPath, JSON.stringify({ ...first.draft, ownerDeleted: {} }));
  expect(await read()).toEqual([]);
  await Bun.write(first.draftPath, JSON.stringify(first.draft));
  await Bun.write(join(dir, "drafts", "reuse.json"), JSON.stringify({ status: "published", links: [first.url] }));
  expect(await read()).toEqual([]);
});

test("the rolling weekly total keeps legacy pins and identifies exactly the new format's contribution", async () => {
  const dir = await temporary(), a = (await fixture(dir, 13)).capture(50, 300, 3);
  const b = (await fixture(dir, 12, 16, true)).capture(74, 700, 1);
  const both = { ...a, posts: [...a.posts, ...b.posts], linkClicks: [...a.linkClicks!, ...b.linkClicks!] };
  await createGrowthStore(dir, ACCOUNT.id).record(both);
  const lines = (await readDealReport(account(dir), a.capturedAt, both)).partners.join("\n");
  expect(lines).toContain("특가 고정댓글 CTR 0.40% · 최근 7일 확인된 2편");
  expect(lines).toContain("그중 링크 두 번째 줄 1편 CTR 1.00% (클릭 3 / 조회 300)");
});
