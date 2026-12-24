import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectGrowth } from "../../../src/growth/growth";
import { adDrafts } from "../../../src/reporting/activity-report-events";
import type { EngagementFetch } from "../../../src/engagement/api";
import { activateCoreDatabase, prepareCoreDatabase, registerJsonAuthority, writeCoreAuthority } from "../../../src/storage/core-storage";
import type { CoreDraft, CoreManifest } from "../../../src/storage/core-storage";

const NOW = Date.parse("2026-11-09T12:00:00.000Z");
const iso = (offset: number) => new Date(NOW + offset).toISOString();
const records = [
  { id: "normal", createdAt: iso(-60_000), kind: "normal", normalStyle: "plain", normalTheme: "reciprocity-invite",
    main: "normal post", reply: "", links: [], images: [], status: "published", mainId: "101", replyId: "201" },
  { id: "explicit-ad", createdAt: iso(-50_000), kind: "ad", main: "explicit ad", reply: "", links: ["https://example.test/ad"],
    images: [], status: "published", mainId: "102" },
  { id: "default-kind", createdAt: iso(-40_000), main: "default kind ad", reply: "", links: ["https://example.test/default"],
    images: [], status: "published", mainId: "103" },
] as const;
const rawRows: readonly CoreDraft[] = records.map(record => ({
  filename: `${record.id}.json`, id: record.id, raw: new TextEncoder().encode(`${JSON.stringify(record, null, 2)}\n`),
}));
const hash = (raw: Uint8Array): string => new Bun.CryptoHasher("sha256").update(raw).digest("hex");

function projectionStore() {
  const dataDir = mkdtempSync(join(tmpdir(), "sns-projections-"));
  const drafts = join(dataDir, "drafts");
  mkdirSync(drafts, { mode: 0o700 });
  for (const row of rawRows) writeFileSync(join(drafts, row.filename), row.raw, { mode: 0o600 });
  registerJsonAuthority(dataDir);
  return {
    dataDir,
    activate() {
      const importId = crypto.randomUUID();
      const manifest: CoreManifest = {
        version: 1, journals: [],
        drafts: rawRows.map(row => ({ filename: row.filename, id: row.id, byteLength: row.raw.byteLength, sha256: hash(row.raw) })),
      };
      const manifestRaw = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
      const maintenance = { version: 1 as const, mode: "maintenance" as const, previous: "json" as const, importId };
      writeCoreAuthority(dataDir, maintenance, { version: 1, mode: "json" });
      const binding = prepareCoreDatabase(join(dataDir, ".storage", "core.sqlite"), {
        importId, manifestRaw, journals: [], drafts: rawRows,
      });
      activateCoreDatabase(dataDir, binding);
    },
    [Symbol.dispose]() { rmSync(dataDir, { recursive: true, force: true }); },
  };
}

const insights = () => ({ data: ["views", "likes", "replies", "reposts", "quotes"].map(name => ({
  name, values: [{ value: name === "replies" ? 2 : 3 }],
})) });
const fetchGrowth: EngagementFetch = async request => {
  const url = new URL(request.url);
  if (url.pathname.endsWith("/me")) return Response.json({ id: "7001", username: "fixture" });
  if (url.pathname.endsWith("/threads_insights") && url.searchParams.get("metric") === "followers_count") {
    return Response.json({ data: [{ name: "followers_count", total_value: { value: 10 } }] });
  }
  if (url.pathname.endsWith("/threads_insights")) {
    return Response.json({ data: ["views", "likes", "replies", "reposts", "quotes"].map(name => ({
      name, total_value: { value: 4 }, values: [{ value: 4 }],
    })) });
  }
  if (url.pathname.endsWith("/threads")) {
    return Response.json({ data: records.map(record => ({
      id: record.mainId, text: record.main, timestamp: iso(-30_000), permalink: `https://www.threads.com/@fixture/post/${record.id}`,
      media_type: "TEXT_POST", is_reply: false,
    })) });
  }
  if (url.pathname.endsWith("/insights")) return Response.json(insights());
  throw new Error(`Unexpected growth request: ${url.pathname}`);
};

async function growthProjection(dataDir: string) {
  const result = await collectGrowth({
    account: { id: "7001", token: "synthetic-test-token" }, dataDir, now: () => NOW, fetch: fetchGrowth,
  });
  if (result.status !== "collected") throw new Error(`Unexpected growth result: ${result.status}`);
  return result.snapshot.posts;
}

test("growth and ad projections match before and after SQLite activation and ignore historical JSON edits", async () => {
  using store = projectionStore();
  const beforeGrowth = await growthProjection(store.dataDir);
  const beforeAds = await adDrafts(store.dataDir);
  expect(beforeGrowth.map(post => [post.id, post.kind, post.style, post.theme, post.audienceReplies])).toEqual([
    ["101", "normal", "plain", "reciprocity-invite", 1],
    ["102", "ad", null, null, 2],
    ["103", "ad", null, null, 2],
  ]);
  expect(beforeAds.map(draft => [draft.id, draft.kind])).toEqual([["default-kind", "ad"], ["explicit-ad", "ad"]]);

  store.activate();
  expect(await growthProjection(store.dataDir)).toEqual(beforeGrowth);
  expect(await adDrafts(store.dataDir)).toEqual(beforeAds);

  for (const row of rawRows) writeFileSync(join(store.dataDir, "drafts", row.filename), '{"historical":"edited"}\n');
  writeFileSync(join(store.dataDir, "drafts/archive-only.json"), '{"id":"archive-only"}\n');
  expect(await growthProjection(store.dataDir)).toEqual(beforeGrowth);
  expect(await adDrafts(store.dataDir)).toEqual(beforeAds);
});
