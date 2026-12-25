import { expect, test } from "bun:test";
import { join } from "node:path";
import { linkFirstDealReply } from "../../../src/content/deal-card";
import { dealFormatArm } from "../../../src/content/deal-format-trial";
import { readDealFormatObservations, recordDealFormatObservations } from "../../../src/growth/deal-format-observations";
import type { GrowthSnapshot } from "../../../src/growth/growth";
import { readDealReport } from "../../../src/reporting/deal-report";
import { ACCOUNT, product, temporary } from "../deals/fixture";

const HOUR = 3_600_000;
const account = (dataDir: string) => ({ persona: "eunji" as const, accountId: ACCOUNT.id, username: ACCOUNT.username, dataDir });

async function formatFixture(dir: string, day: number, slot: 1 | 2 | 3, options: { hour?: number; wrongMediaType?: boolean } = {}) {
  const hour = options.hour ?? (slot === 1 ? 12 : slot === 2 ? 16 : 20);
  const date = `2026-12-${String(day).padStart(2, "0")}`, id = String(day * 100 + hour);
  const publishedAt = Date.parse(`${date}T${String(hour).padStart(2, "0")}:02:00+09:00`);
  const observedAt = new Date(publishedAt - HOUR / 2).toISOString();
  const permalink = `https://www.threads.com/@${ACCOUNT.username}/post/${id}`, contentHash = "b".repeat(64);
  const item = product(id, { name: "크리넥스 화장지 30롤", observedAt });
  const pinnedReply = linkFirstDealReply(item), url = item.affiliateUrl;
  const arm = dealFormatArm(publishedAt, slot);
  const expectedMedia = arm === "text" ? "TEXT" : "CAROUSEL_ALBUM";
  const mediaType = options.wrongMediaType ? (expectedMedia === "TEXT" ? "CAROUSEL_ALBUM" : "TEXT") : expectedMedia;
  const draftPath = join(dir, "drafts", id + ".json"), pinPath = join(dir, "deal-replies", id + ".json");
  const draft = {
    id, persona: "eunji", kind: "normal", normalTheme: "coupang-deal", status: "published", publishChannel: "graph",
    mainId: id, mainPermalink: permalink, ownerReview: { account: ACCOUNT, contentHash },
    photoReceipt: { source: "threads-graph", mediaType, id, permalink, username: ACCOUNT.username, takenAt: publishedAt },
    graphDispatch: { mediaId: id, appUserId: ACCOUNT.id },
    dealCandidate: {
      products: [item], batchId: `deal-${date}-${slot}`, observedAt, pinnedReply,
      requestId: `deal-auto-${date}-s${slot}`, ...(arm === undefined ? {} : { formatArm: arm }),
    },
  };
  const pin = {
    version: 1, draftId: id, accountId: ACCOUNT.id, parentId: id, contentHash, id: "9" + id,
    status: "published", text: pinnedReply, observedAt: publishedAt + 1000,
    pin: { status: "pinned", observedAt: publishedAt + 2000 },
  };
  await Bun.write(draftPath, JSON.stringify(draft));
  await Bun.write(pinPath, JSON.stringify(pin));
  const capture = (age: number, views: number, clicks: number | null, audienceReplies = 5): GrowthSnapshot => {
    const capturedAt = publishedAt + age * HOUR;
    const metrics = { views, likes: 0, replies: audienceReplies, quotes: 0, reposts: 0 };
    return {
      version: 1, capturedAt, since: capturedAt - 168 * HOUR, accountId: ACCOUNT.id, username: ACCOUNT.username,
      followers: 1, account: metrics, hasMorePosts: false, linkClicks: clicks === null ? [] : [{ url, clicks }],
      posts: [{ ...metrics, id, text: "광고 · 특가", publishedAt, permalink, audienceReplies, kind: "normal", style: null, theme: "coupang-deal" }],
    };
  };
  return { pinPath, pin, draftPath, draft, url, arm, capture };
}

test("format trial records both slot 1 and slot 3 on the same KST day at 24-30h and reports card vs text CTR and median views", async () => {
  const dir = await temporary();
  // Dec 17: S1 = card, S3 = text. Dec 18: S1 = text, S3 = card.
  const d17s1 = await formatFixture(dir, 17, 1);
  const d17s3 = await formatFixture(dir, 17, 3);
  const d18s1 = await formatFixture(dir, 18, 1);
  const d18s3 = await formatFixture(dir, 18, 3);

  for (const snapshot of [
    d17s1.capture(23, 50, 9),       // too early
    d17s1.capture(24, 200, null),   // missing click count
    d17s1.capture(25, 200, 1, 10),  // first valid S1 card
    d17s1.capture(26, 260, 4, 14),  // duplicate same post ignored
    d17s3.capture(25, 600, 3, 40),  // first valid S3 text on same KST day!
    d18s1.capture(24, 800, 0, 50),  // explicit zero click kept
    d18s3.capture(27, 300, 2, 12),  // second card
  ]) await recordDealFormatObservations(snapshot, dir);

  const now = d18s3.capture(28, 350, 2).capturedAt;
  expect(await readDealFormatObservations(dir, ACCOUNT.id, now)).toMatchObject([
    { slot: 1, arm: "card", views: 200, clicks: 1, audienceReplies: 10 },
    { slot: 3, arm: "text", views: 600, clicks: 3, audienceReplies: 40 },
    { slot: 1, arm: "text", views: 800, clicks: 0, audienceReplies: 50 },
    { slot: 3, arm: "card", views: 300, clicks: 2, audienceReplies: 12 },
  ]);

  const report = (await readDealReport(account(dir), now, null)).partners.join("\n");
  expect(report).toContain("12/20시 형식 실험 누적 (게시 후 24~30시간)");
  expect(report).toContain("카드 2편 CTR 0.60% (클릭 3 / 조회 500) · 중앙조회 250");
  expect(report).toContain("텍스트 2편 CTR 0.21% (클릭 3 / 조회 1,400) · 중앙조회 700");

  // Ledger never stores raw affiliate URLs.
  const ledger = await Bun.file(join(dir, `deal-format-observations-${ACCOUNT.id}.json`)).text();
  expect(ledger).not.toContain("https://");

  // Report stays visible through Dec 26 (8-day trial ending Dec 24 + 2 maturity days) and drops automatically on Dec 27.
  expect((await readDealReport(account(dir), Date.parse("2026-12-26T09:00:00+09:00"), null)).partners.join("\n"))
    .toContain("12/20시 형식 실험");
  expect((await readDealReport(account(dir), Date.parse("2026-12-27T09:00:00+09:00"), null)).partners.join("\n"))
    .not.toContain("12/20시 형식 실험");
});

test("format trial excludes slot 2, late posts, wrong receipt mediaType, deleted posts, mutated pins and reused URLs", async () => {
  const dir = await temporary();
  const s2 = await formatFixture(dir, 17, 2);
  const late = await formatFixture(dir, 17, 3, { hour: 21 });
  const wrongReceipt = await formatFixture(dir, 18, 1, { wrongMediaType: true });
  const validPost = await formatFixture(dir, 19, 3);
  const sample = validPost.capture(25, 500, 2, 30);

  for (const snapshot of [
    s2.capture(25, 300, 2),
    late.capture(25, 300, 2),
    wrongReceipt.capture(25, 300, 2),
    validPost.capture(23, 500, 2),
    validPost.capture(30, 500, 2),
    validPost.capture(25, 0, 2),
    validPost.capture(25, 500, null),
  ]) await recordDealFormatObservations(snapshot, dir);

  const read = () => readDealFormatObservations(dir, ACCOUNT.id, sample.capturedAt + 48 * HOUR);
  expect(await read()).toEqual([]);

  await recordDealFormatObservations(sample, dir);
  expect(await read()).toHaveLength(1);

  // Altered pin drops row on read.
  await Bun.write(validPost.pinPath, JSON.stringify({ ...validPost.pin, id: "12345678" }));
  expect(await read()).toEqual([]);
  await Bun.write(validPost.pinPath, JSON.stringify(validPost.pin));

  // Owner-deleted post drops row on read.
  await Bun.write(validPost.draftPath, JSON.stringify({ ...validPost.draft, ownerDeleted: {} }));
  expect(await read()).toEqual([]);
  await Bun.write(validPost.draftPath, JSON.stringify(validPost.draft));

  // Reused URL in another published post drops row on read.
  await Bun.write(join(dir, "drafts", "reuse.json"), JSON.stringify({ status: "published", links: [validPost.url] }));
  expect(await read()).toEqual([]);
});
