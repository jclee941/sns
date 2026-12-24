import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEAL_THEME } from "../../../src/content/deal-source";
import { checkHealth, parseHealthConfig } from "../../../src/runtime/health";
import { automaticCardPreviewEnabled, writeAutomaticCardPreviewPolicy } from "../../../src/review/card-auto-preview";
import { renderHealthAlert } from "../../../src/runtime/health-alert";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// 2026-11-23 is a Monday and 2026-11-24 a Tuesday in KST.
const kst = (day: string, time: string) => Date.parse(`${day}T${time}:00+09:00`);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

const ACCOUNT = { id: "123", username: "eunji_account" } as never;

async function fixture(grants: readonly string[], withProjection = true) {
  const root = await createTempDir("sns-post-slots-"); roots.push(root);
  const dataDir = join(root, "data");
  await mkdir(join(dataDir, "drafts"), { recursive: true });
  if (withProjection) await writeAutomaticCardPreviewPolicy(dataDir, ACCOUNT, grants.includes("card"), grants.includes("deal"),
    false, grants.includes("webtoon"), grants.includes("story"));
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["review-buttons"], dataDir,
    accountId: "123", ledgerPath: join(root, "ledger.json") });
  const draft = (name: string, fields: Record<string, unknown>) =>
    writeFile(join(dataDir, "drafts", `${name}.json`), JSON.stringify({ id: name, persona: "eunji", ...fields }));
  const missed = async (at: number) => (await checkHealth(config, at)).findings.filter(finding => finding.kind === "post_slot_missed");
  const check = (at: number) => checkHealth(config, at);
  return { draft, missed, check, dataDir };
}

test("a card is missed from 21:30 KST on, never before, with one id for the whole day", async () => {
  const { missed } = await fixture(["card"]);
  expect(await missed(kst("2026-11-23", "21:29"))).toEqual([]);
  const expected = [expect.objectContaining({ id: "post-slot:card:2026-11-23", job: "card-news", result: "card", since: kst("2026-11-23", "21:30") })];
  expect(await missed(kst("2026-11-23", "21:30"))).toEqual(expected);
  expect(await missed(kst("2026-11-24", "00:30"))).toEqual([]);
  expect(await missed(kst("2026-11-23", "23:59"))).toEqual(expected);
});

test("a card published that KST day or rejected by the owner counts as handled; yesterday's publication does not", async () => {
  const at = kst("2026-11-23", "21:45");
  const published = await fixture(["card"]);
  await published.draft("old", { normalTheme: "card-news", status: "published", mainPublishedAt: "2026-11-22T10:00:00.000Z" });
  expect(await published.missed(at)).toHaveLength(1);
  await published.draft("today", { normalTheme: "card-news", status: "published", mainPublishedAt: "2026-11-23T09:05:00.000Z" });
  expect(await published.missed(at)).toEqual([]);

  const rejected = await fixture(["card"]);
  await rejected.draft("rej", { normalTheme: "card-news", status: "draft",
    ownerReview: { rejection: { contentHash: "x", ownerMessage: { at: "2026-11-23T08:00:00.000Z" } } } });
  expect(await rejected.missed(at)).toEqual([]);
});

test("only the matching theme and Eunji count; daily-life posts and other themes never cover a slot", async () => {
  const { draft, missed } = await fixture(["card"]);
  const done = { status: "published", mainPublishedAt: "2026-11-23T09:05:00.000Z" };
  await draft("daily", { normalTheme: "daily-life", ...done });
  await draft("deal", { normalTheme: "deal", ...done });
  await draft("jieun", { normalTheme: "card-news", persona: "jieun", ...done });
  expect(await missed(kst("2026-11-23", "22:00"))).toHaveLength(1);
});

test("nothing is expected without the grant or without a readable projection", async () => {
  const at = kst("2026-11-23", "23:00");
  expect(await (await fixture([])).missed(at)).toEqual([]);
  expect(await (await fixture(["card", "deal"], false)).missed(at)).toEqual([]);
});

test("a deal is missed from 22:00 KST", async () => {
  const { missed, draft } = await fixture(["deal"]);
  expect(await missed(kst("2026-11-23", "21:59"))).toEqual([]);
  expect(await missed(kst("2026-11-23", "22:00"))).toEqual([expect.objectContaining({ id: "post-slot:deal:2026-11-23", job: "deal-generate", result: "deal" })]);
  await draft("deal", { normalTheme: DEAL_THEME, status: "published", mainPublishedAt: "2026-11-23T12:30:00.000Z" });
  expect(await missed(kst("2026-11-23", "22:10"))).toEqual([]);
});

test("a webtoon is missed from 22:30 KST on Monday, Wednesday and Friday only", async () => {
  const { missed } = await fixture(["webtoon"]);
  expect(await missed(kst("2026-11-23", "22:29"))).toEqual([]);
  expect(await missed(kst("2026-11-23", "22:30"))).toEqual([expect.objectContaining({ id: "post-slot:webtoon:2026-11-23", job: "webtoon", result: "webtoon" })]);
  expect(await missed(kst("2026-11-24", "23:00"))).toEqual([]);
  expect(await missed(kst("2026-11-25", "22:30"))).toHaveLength(1);
});

test("the alert names the missed post in Korean", async () => {
  const { missed } = await fixture(["card"]);
  const at = kst("2026-11-23", "21:40");
  expect(renderHealthAlert(await missed(at), at)).toContain("오늘 카드뉴스가 21:30까지 게시되지 않았어요");
});

test("a missing or unreadable projection yields no post-slot finding and no evidence alarm", async () => {
  const at = kst("2026-11-23", "23:00");
  const none = await fixture(["card", "deal", "webtoon"], false);
  expect(await none.missed(at)).toEqual([]);
  const broken = await fixture(["card"]);
  await writeFile(join(broken.dataDir, "card-auto-preview-123.json"), "{not json");
  expect(await broken.missed(at)).toEqual([]);
  expect((await broken.check(at)).findings.filter(finding => finding.id.startsWith("evidence:post-slots"))).toEqual([]);
});

test("the preview projection carries the webtoon grant and old projections read as false", async () => {
  const root = await createTempDir("sns-preview-webtoon-"); roots.push(root);
  await writeAutomaticCardPreviewPolicy(root, ACCOUNT, true, false, false, true);
  expect(await automaticCardPreviewEnabled(root, ACCOUNT, "webtoon")).toBe(true);
  expect(await automaticCardPreviewEnabled(root, ACCOUNT, "deal")).toBe(false);
  await writeFile(join(root, "card-auto-preview-123.json"), JSON.stringify({ version: 1, account: ACCOUNT, enabled: true, dealsEnabled: false, dailyEnabled: false }));
  expect(await automaticCardPreviewEnabled(root, ACCOUNT, "webtoon")).toBe(false);
  expect(await automaticCardPreviewEnabled(root, ACCOUNT, "story")).toBe(false);
  await writeAutomaticCardPreviewPolicy(root, ACCOUNT, false, false, false, false, true);
  expect(await automaticCardPreviewEnabled(root, ACCOUNT, "story")).toBe(true);
});

test("a text story is missed from 23:00 KST daily and alerts in Korean unless published or rejected", async () => {
  const { missed, draft } = await fixture(["story"]);
  expect(await missed(kst("2026-11-24", "22:59"))).toEqual([]);
  const found = await missed(kst("2026-11-24", "23:00"));
  expect(found).toEqual([expect.objectContaining({ id: "post-slot:story:2026-11-24", job: "text-story", result: "story" })]);
  expect(renderHealthAlert(found, kst("2026-11-24", "23:05"))).toContain("오늘 썰 글이 23:00까지 게시되지 않았어요");
  await draft("story", { normalTheme: "text-story", status: "published", mainPublishedAt: "2026-11-24T13:10:00.000Z" });
  expect(await missed(kst("2026-11-24", "23:10"))).toEqual([]);
});
