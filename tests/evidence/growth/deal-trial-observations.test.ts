import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readDealTrialObservations, recordDealTrialObservations } from "../../../src/growth/deal-trial-observations";
import { graphLinkClicks, type GrowthSnapshot } from "../../../src/growth/growth";
import { runGrowthCli } from "../../../src/growth/growth-cli";
import { createApi } from "../../../src/engagement/api";
import { DEAL_THEME } from "../../../src/content/deal-source";
import { legacyProduct, temporary } from "../deals/fixture";

const id = "1234", accountId = "5678", handle = "eunji";
const published = Date.parse("2026-12-02T11:00:00Z"), hour = 3_600_000;
const permalink = `https://www.threads.com/@${handle}/post/original`;
// Trial-era (2026-12) products carry their Lowchart saving; the hero is the larger saving.
const first = legacyProduct("111", { name: "생수, 3개" });
const hero = legacyProduct("112", { name: "세제, 2개", salePrice: 8000, discountRate: 60 });
const draft = { id: "deal-fixture", status: "published", normalTheme: DEAL_THEME, kind: "normal", persona: "eunji", publishChannel: "graph",
  mainId: id, mainPermalink: permalink, graphDispatch: { mediaId: id, appUserId: accountId },
  ownerReview: { contentHash: "a".repeat(64), account: { namespace: "app", id: accountId, username: handle } },
  photoReceipt: { id, username: handle, takenAt: published, permalink, source: "threads-graph", mediaType: "CAROUSEL_ALBUM" },
  dealCandidate: { headlineVariant: "B", products: [first, hero] } };

async function world() {
  const dir = await temporary();
  await mkdir(join(dir, "drafts"));
  const save = (file: string, obj: unknown) => writeFile(join(dir, "drafts", `${file}.json`), JSON.stringify(obj));
  await save("deal", draft);
  await mkdir(join(dir, "deal-replies"));
  await writeFile(join(dir, "deal-replies", draft.id + ".json"), JSON.stringify({ version: 1,
    draftId: draft.id, accountId, parentId: id, contentHash: draft.ownerReview.contentHash, id: "901", status: "published",
    text: "상품\n" + hero.affiliateUrl, observedAt: published + 1000, pin: { status: "pinned", observedAt: published + 2000 } }));
  const read = () => readDealTrialObservations(dir, accountId);
  return { dir, save, read };
}

function snap(hours: number, views: number): GrowthSnapshot {
  const metrics = { views, likes: 1, quotes: 0, reposts: 0, replies: 0 };
  const capturedAt = published + hour * hours;
  return { capturedAt, version: 1, since: capturedAt - 7 * 24 * hour, followers: 5, accountId, username: handle,
    account: metrics, hasMorePosts: false, linkClicks: [{ url: hero.affiliateUrl, clicks: 99 }],
    posts: [{ ...metrics, kind: "normal", id, publishedAt: published, permalink, theme: DEAL_THEME, text: "x",
      style: null, audienceReplies: 0 }] };
}

test("scheduled Graph window pairs hero clicks with same-age views, retaining zero across later unrelated observations", async () => {
  const w = await world(), calls: string[][] = [];
  const api = createApi({ token: "fixture", timeoutMs: 1000, now: () => published, fetch: async request => {
    const url = new URL(request.url);
    calls.push([request.method, url.pathname, url.searchParams.get("since") ?? "", url.searchParams.get("until") ?? ""]);
    return Response.json({ data: [{ name: "clicks", period: "day", link_total_values: [
      { link_url: first.affiliateUrl, value: 14 }, { link_url: hero.affiliateUrl, value: 0 }] }] });
  } });
  const record = (h: number, v: number) => recordDealTrialObservations(snap(h, v), w.dir,
    window => graphLinkClicks(api, accountId, window, "day"));
  await record(19, 5);
  await record(23, 40);
  await record(24, 48);
  await record(24, 100);
  await record(46, 90);
  await recordDealTrialObservations({ ...snap(210, 200), posts: [] }, w.dir, async () => []);
  expect(calls).toEqual([23, 24].map(h => ["GET", `/v1.0/${accountId}/threads_insights`,
    String(published / 1000), String((published + h * hour) / 1000)]));
  expect(await w.read()).toEqual([{ postId: id, publishedAt: published, permalink, variant: "B",
    url: hero.affiliateUrl, source: "graph", capturedAt: published + 24 * hour, views: 48, clicks: 0 }]);
});

test("missing exact rows stay unknown; a later complete but farther sample supplies both counts", async () => {
  const w = await world();
  await recordDealTrialObservations(snap(23, 11), w.dir, async () => [{ url: first.affiliateUrl, clicks: 99 }]);
  expect((await w.read())[0]).toMatchObject({ views: 11, clicks: null });
  await recordDealTrialObservations(snap(26, 14), w.dir, async () => [{ url: hero.affiliateUrl, clicks: 2 }]);
  expect((await w.read())[0]).toMatchObject({ capturedAt: published + 26 * hour, views: 14, clicks: 2 });
});

test("reused hero in historical secondary URLs invalidates saved clicks; deletion and cross-account receipts leave cohort", async () => {
  const w = await world();
  await recordDealTrialObservations(snap(24, 12), w.dir, async () => [{ url: hero.affiliateUrl, clicks: 2 }]);
  await w.save("legacy", { ...draft, mainId: "991", ownerDeleted: {}, dealCandidate: { products: [first, hero] } });
  expect((await w.read())[0]).toMatchObject({ views: 12, clicks: null, url: null });
  await w.save("deal", { ...draft, ownerDeleted: {} });
  expect(await w.read()).toEqual([]);
  await w.save("deal", { ...draft, graphDispatch: { mediaId: id, appUserId: "9999" } });
  expect(await w.read()).toEqual([]);
});

test("unobserved, skipped and mismatched Graph receipts never get 7-day clicks or fabricated 24h metrics", async () => {
  const w = await world();
  for (const variant of ["A_skipped", "B_skipped", "A"]) {
    await w.save("deal", { ...draft, dealCandidate: { ...draft.dealCandidate, headlineVariant: variant } });
    const snapshot = snap(24, 20);
    await recordDealTrialObservations({ ...snapshot, posts: snapshot.posts.map(p => ({ ...p, permalink: permalink + "other" })) },
      w.dir, async () => { throw new Error("Unexpected trial Graph request"); });
    expect((await w.read())[0]).toMatchObject({ variant, capturedAt: null, clicks: null, views: null });
  }
  await w.save("deal", { ...draft, dealCandidate: { products: [hero] } });
  expect(await w.read()).toEqual([]);
});

test("a reply reserved, bound to another post, or first observed after capture cannot attribute URL clicks", async () => {
  const w = await world(), replyPath = join(w.dir, "deal-replies", draft.id + ".json");
  const publishedReply = JSON.parse(await Bun.file(replyPath).text());
  for (const change of [{ status: "reserved" }, { parentId: "333" }, { text: hero.affiliateUrl + "other" },
    { accountId: "777" }, { observedAt: published + 25 * hour }, { pin: { status: "reserved" } },
    { pin: { status: "pinned", observedAt: published + 25 * hour } }]) {
    await writeFile(replyPath, JSON.stringify({ ...publishedReply, ...change }));
    await recordDealTrialObservations(snap(24, 50), w.dir, async () => { throw new Error("unconfirmed link queried"); });
    expect((await w.read())[0]?.clicks).toBeNull();
  }
  await writeFile(replyPath, JSON.stringify(publishedReply));
  await recordDealTrialObservations(snap(24, 50), w.dir, async () => [{ url: hero.affiliateUrl, clicks: 1 }]);
  expect((await w.read())[0]?.clicks).toBe(1);
});

test("growth-cli collect saves weekly metrics and an independent publication-to-capture trial sample", async () => {
  const w = await world(), priorDir = process.env.SNS_DATA_DIR, capturedAt = published + 24 * hour;
  const calls: string[] = [];
  const serve = async (input: RequestInfo | URL) => {
    if (!(input instanceof Request) || input.method !== "GET") throw new Error("Unexpected request");
    const url = new URL(input.url), metric = url.searchParams.get("metric");
    if (url.pathname.endsWith("/me")) return Response.json({ id: accountId, username: handle });
    if (url.pathname.endsWith("/threads")) return Response.json({ data: [{ id, text: "live", permalink,
      timestamp: new Date(published).toISOString(), media_type: "CAROUSEL_ALBUM" }] });
    if (metric === "clicks") {
      const since = url.searchParams.get("since") ?? "";
      calls.push(since);
      return Response.json({ data: [{ name: "clicks", period: "day", link_total_values: [
        { link_url: hero.affiliateUrl, value: since === String(published / 1000) ? 2 : 80 }] }] });
    }
    return Response.json({ data: metric?.split(",").map(name => ({ name, values: [{ value: 10 }], total_value: { value: 10 } })) });
  };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(serve, { preconnect: fetch.preconnect }));
  try {
    setSystemTime(capturedAt);
    process.env.SNS_DATA_DIR = w.dir;
    expect(await runGrowthCli(["collect"], { env: async () => ({ THREADS_USER_ID: accountId, THREADS_ACCESS_TOKEN: "fixture" }) })).toBe(0);
    expect(calls).toEqual([String((capturedAt - 7 * 24 * hour) / 1000), String(published / 1000)]);
    expect((await w.read())[0]).toMatchObject({ capturedAt, views: 10, clicks: 2 });
    const state = await Bun.file(join(w.dir, `growth-${accountId}.json`)).json();
    expect(state.latest.linkClicks[0].clicks).toBe(80);
  } finally {
    if (priorDir === undefined) delete process.env.SNS_DATA_DIR;
    else process.env.SNS_DATA_DIR = priorDir;
    setSystemTime();
    fetchMock.mockRestore();
  }
});

test("the account feed reveals a reused exact URL even when the other original has no local draft", async () => {
  const w = await world(), original = snap(24, 100);
  const other = { ...original.posts[0]!, id: "222", text: "다른 글 " + hero.affiliateUrl };
  await recordDealTrialObservations({ ...original, posts: [...original.posts, other] }, w.dir,
    async () => { throw new Error("shared URL queried"); });
  expect((await w.read())[0]).toMatchObject({ views: 100, clicks: null });
});
