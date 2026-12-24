import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkHealth, executeHealth, OUTCOME_CLOCK_SKEW_MS, parseHealthConfig } from "../../../src/runtime/health";
import { renderHealthAlert } from "../../../src/runtime/health-alert";
import { issueBody, parseIssueFinding, publicFinding } from "../../../src/runtime/error-issues";
import { saveJobOutcome } from "../../../src/runtime/job-outcomes";
import {
  PUBLISH_MEDIA_BLOCK_THRESHOLD,
  publishMediaHealthPath,
  readPublishMediaHealth,
  recordPublishMediaBlocked,
  recordPublishMediaHealthy,
} from "../../../src/review/publish-media-health";
import type { ReviewTelegramTransport } from "../../../src/review/review-telegram";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const ACCOUNT = "123";
const T0 = Date.parse("2026-12-06T09:00:00.000Z");
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

async function fixture(withOutcomes = true) {
  const root = await createTempDir("sns-publish-media-"); roots.push(root);
  const outcomesDir = join(root, "outcomes"), dataDir = join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const config = parseHealthConfig({
    version: 1,
    outcomesDir,
    jobs: ["card-news"],
    dataDir,
    accountId: ACCOUNT,
    ledgerPath: join(root, "alerts", "ledger.json"),
    chatId: "-100123456",
    topicId: 57,
  });
  if (withOutcomes) {
    await saveJobOutcome(outcomesDir, {
      job: "card-news",
      runId: "clean-1",
      finishedAt: T0,
      exitCode: 0,
      timedOut: false,
      error: null,
      reason: null,
    });
  }
  return { root, config, outcomesDir, dataDir };
}

function fakeTelegram(clock: { now: number }) {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const transport: ReviewTelegramTransport = {
    timeoutMs: 1000,
    fetch: async (url, init) => {
      const method = url.split("/").at(-1)!;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ method, body });
      if (method === "getMe") return Response.json({ ok: true, result: { id: 19, is_bot: true, username: "health_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -100123456, type: "supergroup", is_forum: true } });
      return Response.json({ ok: true, result: { message_id: calls.length, message_thread_id: 57, chat: { id: -100123456 } } });
    },
  };
  return {
    calls,
    sends: () => calls.filter(c => c.method === "sendMessage").map(c => String(c.body["text"])),
    ports: { now: () => clock.now, transport, telegram: { token: `123456:${"a".repeat(35)}`, expectedBotUsername: "health_bot" } },
  };
}

test("absent file produces no findings; blocks alert only at threshold and preserve incident start", async () => {
  const { config, dataDir } = await fixture();
  expect(await readPublishMediaHealth(dataDir, ACCOUNT)).toBeNull();
  expect((await checkHealth(config, T0)).status).toBe("healthy");

  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0);
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 60_000);
  expect((await checkHealth(config, T0 + 60_000)).findings).toEqual([]);

  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 120_000);
  const third = await checkHealth(config, T0 + 120_000);
  expect(third.findings).toEqual([expect.objectContaining({
    id: `publish-media:${ACCOUNT}:${T0}`,
    kind: "publish_media_unavailable",
    job: "approved-post",
    since: T0,
    count: PUBLISH_MEDIA_BLOCK_THRESHOLD,
    result: "media_unavailable",
  })]);

  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 180_000);
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 240_000);
  const fifth = await checkHealth(config, T0 + 240_000);
  expect(fifth.findings).toEqual([expect.objectContaining({
    id: `publish-media:${ACCOUNT}:${T0}`,
    kind: "publish_media_unavailable",
    since: T0,
    count: 5,
  })]);
});

test("corrupt, foreign-account or future publish-media health emits evidence_unavailable", async () => {
  const { config, dataDir } = await fixture();
  const path = publishMediaHealthPath(dataDir, ACCOUNT);

  await writeFile(path, "{bad json");
  expect((await checkHealth(config, T0)).findings.map(f => [f.id, f.kind])).toEqual([
    [`evidence:publish-media:${ACCOUNT}`, "evidence_unavailable"],
  ]);

  await writeFile(path, JSON.stringify({ version: 1, accountId: "456", status: "healthy", observedAt: T0 }));
  expect((await checkHealth(config, T0)).findings.map(f => f.kind)).toEqual(["evidence_unavailable"]);

  await writeFile(path, JSON.stringify({
    version: 1,
    accountId: ACCOUNT,
    status: "blocked",
    reason: "media_unavailable",
    since: T0,
    observedAt: T0 + OUTCOME_CLOCK_SKEW_MS + 1,
    count: 3,
  }));
  expect((await checkHealth(config, T0)).findings.map(f => f.kind)).toEqual(["evidence_unavailable"]);
});

test("alert renders plain Korean text and sends once until healthy recovery fires even when healthyJobs is empty", async () => {
  const { config, dataDir } = await fixture();
  const clock = { now: T0 + 120_000 };
  const tg = fakeTelegram(clock);
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0);
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 60_000);
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 120_000);

  const checked = await checkHealth(config, clock.now);
  const alertHtml = renderHealthAlert(checked.findings, clock.now);
  expect(alertHtml).toContain("승인 글 게시 게시 차단");
  expect(alertHtml).toContain("웹 서버·터널 상태 확인 필요");
  expect(alertHtml).not.toContain("media_unavailable");

  expect((await executeHealth(config, tg.ports)).status).toBe("sent");
  expect((await executeHealth(config, tg.ports)).reason).toBe("already_reserved");
  expect(tg.sends()).toHaveLength(1);

  clock.now = T0 + 300_000;
  await recordPublishMediaHealthy(dataDir, ACCOUNT, clock.now);
  // Even when a caller passes a snapshot with empty healthyJobs, executeHealth checks media recovery.
  const recovery = await executeHealth(config, tg.ports, { status: "healthy", at: clock.now, findings: [], healthyJobs: [] });
  expect(recovery.status).toBe("sent");
  expect(tg.sends()).toHaveLength(2);
  expect(tg.sends()[1]).toContain("승인 글 게시");
  expect(tg.sends()[1]).toContain("멈춤 후 회복");

  expect((await executeHealth(config, tg.ports, { status: "healthy", at: clock.now + 60_000, findings: [], healthyJobs: [] })).reason).toBe("healthy");
  expect(tg.sends()).toHaveLength(2);
});

test("GitHub error issue projection keeps stable fingerprint and avoids raw ASCII tokens", async () => {
  const { config, dataDir } = await fixture();
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0);
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 60_000);
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 120_000);
  const f3 = (await checkHealth(config, T0 + 120_000)).findings[0]!;
  await recordPublishMediaBlocked(dataDir, ACCOUNT, T0 + 180_000);
  const f4 = (await checkHealth(config, T0 + 180_000)).findings[0]!;

  const p3 = publicFinding(f3), p4 = publicFinding(f4);
  expect(p3).toEqual(p4);
  expect(p3.job).toBe("health");
  const body = issueBody(p3, T0 + 120_000, 1);
  expect(parseIssueFinding(body)).toEqual(p3);
  const visible = body.replace(/<!--[^\n]*-->\n/g, "");
  expect(visible).toContain("상태 점검 · 공개 이미지 경로 차단");
  expect(visible).not.toMatch(/[A-Za-z_]{4,}/);
});
