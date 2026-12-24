import { afterEach, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { checkHealth, parseHealthConfig, REPEATED_FAILURE_THRESHOLD } from "../../../src/runtime/health";
import { runHealth } from "../../../src/runtime/health-cli";
import { saveJobOutcome } from "../../../src/runtime/job-outcomes";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

// 2026-11-25: the automatic deal failed to render at 19:12, 19:45 and 20:20 KST before a later retry published.
const kst = (time: string, day = "2026-11-25") => new Date(`${day}T${time}:00+09:00`).toISOString();
const now = Date.parse(kst("22:00"));
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => removeTempDir(root))); });

async function fixture() {
  const root = await createTempDir("sns-health-repeat-"); roots.push(root);
  const config = parseHealthConfig({ version: 1, outcomesDir: join(root, "outcomes"), jobs: ["review-buttons"],
    dataDir: join(root, "data"), accountId: "123", ledgerPath: join(root, "ledger.json") });
  await saveJobOutcome(config.outcomesDir, { job: "review-buttons", runId: "run", finishedAt: now, exitCode: 0, timedOut: false, error: null, reason: null });
  await mkdir(config.dataDir, { recursive: true });
  const deals = (requests: readonly Record<string, unknown>[]) => writeFile(join(config.dataDir, "deal-requests-123.json"),
    JSON.stringify({ version: 1, binding: JSON.stringify([{ id: "123", username: "eunji" }, "-100123456", 57, ["42"]]), requests }));
  const cards = (requests: readonly Record<string, unknown>[]) => writeFile(join(config.dataDir, "card-news-requests-123.json"),
    JSON.stringify({ version: 1, binding: JSON.stringify({ account: { id: "123" } }), control: null, requests }));
  const repeated = async () => (await checkHealth(config, now)).findings.filter(finding => finding.kind === "repeated_generation_failure");
  return { config, deals, cards, repeated };
}
const renderFailure = (id: string, at: string) => ({ id, at, status: "failed", reason: "deal_render_failed",
  diagnostic: { name: "Error", message: "card_layout_overflow" }, detail: { step: "deal", elapsedMs: 4000 } });

test("three identical deal render failures in one KST day raise one finding with a stable id", async () => {
  const { deals, repeated } = await fixture();
  expect(REPEATED_FAILURE_THRESHOLD).toBe(3);
  await deals([renderFailure("deal-auto-2026-11-25", kst("19:12")), renderFailure("deal-auto-2026-11-25-r1", kst("19:45")),
    renderFailure("deal-auto-2026-11-25-r2", kst("20:20"))]);
  const expected = [{ id: "repeat-failure:deal:2026-11-25:deal_render_failed/deal/card_layout_overflow", kind: "repeated_generation_failure" as const,
    detail: expect.any(String), job: "deal-generate", since: Date.parse(kst("19:12")), count: 3, result: "deal_render_failed/deal/card_layout_overflow" }];
  expect(await repeated()).toEqual(expected);
  expect(await repeated()).toEqual(expected);
});

test("one failure and a successful retry, gate refusals, mixed causes and yesterday's failures raise nothing", async () => {
  const { deals, repeated } = await fixture();
  await deals([renderFailure("deal-auto-2026-11-25", kst("19:12")), { id: "deal-auto-2026-11-25-r1", at: kst("19:45"), status: "done", reason: null }]);
  expect(await repeated()).toEqual([]);
  await deals(["deal-1", "deal-2", "deal-3"].map(id => ({ id, at: kst("19:00"), status: "failed", reason: "deal_daily_generated" })));
  expect(await repeated()).toEqual([]);
  await deals([renderFailure("deal-auto-2026-11-25", kst("19:12")), renderFailure("deal-auto-2026-11-25-r1", kst("19:45")),
    { ...renderFailure("deal-auto-2026-11-25-r2", kst("20:20")), diagnostic: { name: "Error", message: "card_sans_font_missing" } }]);
  expect(await repeated()).toEqual([]);
  await deals([1, 2, 3].map(n => renderFailure(`deal-auto-2026-11-24-r${n}`, kst("20:00", "2026-11-24"))));
  expect(await repeated()).toEqual([]);
});

test("deal requests written before the stored detail still count by their diagnostic", async () => {
  const { deals, repeated } = await fixture();
  await deals([1, 2, 3].map(n => { const { detail: _, ...legacy } = renderFailure(`deal-auto-2026-11-25-r${n}`, kst("20:00")); return legacy; }));
  expect(await repeated()).toEqual([expect.objectContaining({ result: "deal_render_failed/card_layout_overflow", count: 3 })]);
});

test("three card requests failing at the same step on one KST day raise the card finding", async () => {
  const { cards, repeated } = await fixture();
  const card = (n: number, status = "failed") => ({ id: `card-auto-2026-11-25-${n}`, requestedAt: kst(`1${n}:00`), source: "auto",
    requesterId: "auto", status, reason: status === "failed" ? "render_or_provider_failed" : null,
    ...(status === "failed" ? { detail: { step: "generate", elapsedMs: 1000 } } : {}) });
  await cards([card(1), card(2, "done")]);
  expect(await repeated()).toEqual([]);
  await cards([card(1), card(2), card(3)]);
  expect(await repeated()).toEqual([expect.objectContaining({ id: "repeat-failure:card:2026-11-25:render_or_provider_failed/generate",
    job: "card-news", count: 3 })]);
});

test.each([
  [{}, "unconfigured"],
  [{ SNS_ERROR_ISSUES_ENV_PATH: "/unused/issues.env" }, "disabled"],
  [{ SNS_ERROR_ISSUES_ENV_PATH: "/unused/issues.env", SNS_ERROR_ISSUES_ENABLED: "false" }, "disabled"],
] as const)("execute reports the issue-sync state as a result field %#", async (ambient, issues) => {
  const { config } = await fixture();
  const result = await runHealth(["execute", "--config", "/unused"], { ambient, now: () => now, readConfig: async () => config,
    readCredentials: async () => ({ SNS_ERROR_ISSUES_ENABLED: "false" }),
    transport: { timeoutMs: 1000, fetch: async () => { throw new Error("no network"); } },
    github: () => { throw new Error("no GitHub without the grant"); } });
  expect(result.value).toMatchObject({ status: "no_action", reason: "alert_topic_not_configured", issues });
});
