import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectEvents, type ReporterConfig } from "../../../src/reporting/activity-report";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

test("a private discovery request is reported as terminal requested without successful suffix effects", async () => {
  const root = await createTempDir("activity-requested-");
  try {
    const time = 1_793_100_000_000;
    const config: ReporterConfig = { version: 1, chatId: "-1001234567890",
      topics: { 스하리: 11, 반하리: 12, 게시기록: 13, 팔로우기록: 14, 좋아요기록: 15 },
      ledgerPath: join(root, "ledger.json"),
      accounts: [{ persona: "eunji", dataDir: root, namespace: "app", accountId: "7001" }] };
    await writeFile(join(root, "reciprocity-7001.json"), JSON.stringify({
      version: 1, accountId: "7001", updatedAt: time + 1000,
      entries: [{ source: "discovery", targetUsername: "private_actor", targetWebId: "20", postId: "5001",
        attemptedAt: time, completedAt: time + 1000, status: "requested",
        actions: { follow: "requested", like: "pending", repost: "pending" } }],
    }));
    const events = (await collectEvents(config)).events;
    expect(events).toHaveLength(2);
    const bundle = events.find(event => event.facts["kind"] === "bundle")!;
    const follow = events.find(event => event.facts["kind"] === "follow")!;
    expect(bundle.facts).toMatchObject({ state: "requested", follow: "requested", like: "pending", repost: "pending" });
    expect(follow.facts).toMatchObject({ state: "requested", bundle: "requested" });
    expect(bundle.key).toEndWith(":bundle:requested");
    expect(follow.key).toEndWith(":follow:requested");
    for (const event of events) {
      expect(event.text).toContain("요청");
      expect(event.text).not.toContain("미확정");
      expect(event.text).not.toContain("✅");
      expect(event.text).not.toContain("undefined");
    }
  } finally { await removeTempDir(root); }
});
