import { expect, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { callbackData } from "../../../src/review/review-callback";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { approvalQueue, dispatchApproved } from "../../../src/review/approved-dispatch";
import { runApprovedNext } from "../../../src/review/approved-next-cli";
import { automaticCardQueue } from "../../../src/review/card-auto-dispatch";
import { executeGraphApproved, executeGraphAutomaticCard } from "../../../src/review/graph-publish";
import { executeApproved, planApproved, resolveReviewRuntime } from "../../../src/review/review-publish";
import { assetPath, writePrivateAsset } from "../../../src/review/review-generate";
import { ACCOUNT, CONTAINER_ID, exists, fakeGraph, graphWorld, sha256 } from "../approved-graph/fixture";
import { syntheticBackground } from "../card-news/fixture";

async function world(approved = false, grant = true, photo = false) {
  const fixture = await graphWorld();
  await appendFile(fixture.envPath, "SNS_CARD_REVIEW_THREAD_ID=42\n" + (grant ? "SNS_DAILY_AUTO_PUBLISH=true\n" : ""));
  fixture.clock.now = Date.parse("2026-11-19T22:05:00+09:00");
  const at = new Date(fixture.clock.now - 60_000).toISOString();
  const bytes = syntheticBackground(0), hash = sha256(bytes);
  const media = photo ? { path: assetPath(fixture.dataDir, hash, "image/png"), sha256: hash,
    mimeType: "image/png" as const, referenceSha256: [] } : null;
  if (media !== null) await writePrivateAsset(media, { bytes });
  const draft = { ...createReviewCandidate({ persona: "eunji", main: "퇴근하고 밀린 빨래부터 돌렸어", account: ACCOUNT,
    media, normalTheme: "daily-life", createdAt: at, publicMediaRoot: join(fixture.dataDir, "media") }),
    ...(photo ? { imageProvenance: { provider: "cpa" as const, model: "gpt-image-2.6-sunburst", mode: "text" as const,
      scene: "daily-life:after-work", aspectRatio: "4:5" as const, imageSize: "1024x1280" as const, quality: "high" as const,
      generatedAt: at } } : {}) };
  const sending = beginReviewDelivery(draft, { attemptId: "pause-preview", chatId: "-123", threadId: 42, at });
  const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at });
  const graph = fakeGraph(fixture);
  const ports = { ...fixture.ports, publishTransport: "graph" as const, fetch: graph.fetch };
  const runtime = await resolveReviewRuntime(ports);
  expect(await fixture.store.lock()).toBe(true);
  try {
    await fixture.store.save(draft);
    await fixture.store.save(sending, draft);
    await fixture.store.save(sent, sending);
    if (approved) {
      expect(sent.ownerReview).toBeDefined();
      if (sent.ownerReview === undefined) throw new TypeError("Missing fixture review");
      expect(await recordButtonDecision({ update_id: 8, callback_query: { id: "pause-owner", from: { id: 555 },
        data: callbackData("approve", draft.id, sent.ownerReview.contentHash),
        message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
      { persona: "eunji", runtime: runtime.review, store: fixture.store, now: () => fixture.clock.now }))
        .toMatchObject({ status: "approved" });
    }
  } finally { await fixture.store.unlock(); }
  return { ...fixture, graph, ports, draft };
}

test.each(["file", "ambient"])("%s daily-life pause blocks automatic queue and dispatch before grant reservation", async source => {
  const fixture = await world();
  if (source === "file") await appendFile(fixture.envPath, "SNS_DAILY_LIFE=false\n");
  const ports = { ...fixture.ports, processEnv: { ...fixture.ports.processEnv, SNS_DAILY_LIFE: source === "file" ? "true" : "false" } };
  const before = await fixture.store.read();
  expect(await automaticCardQueue(await resolveReviewRuntime(ports), ports.processEnv, fixture.clock.now)).toEqual([]);
  expect(await executeGraphAutomaticCard(fixture.draft.id, ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(await fixture.store.read()).toEqual(before);
  expect(fixture.graph.calls).toEqual([]);
  expect(await exists(fixture.stageDir)).toBe(false);
});

test.each([planApproved, executeApproved, executeGraphApproved])("%p refuses old exact-approved daily-life after trusted pause", async execute => {
  const fixture = await world(true);
  const before = await fixture.store.read();
  await appendFile(fixture.envPath, "SNS_DAILY_LIFE=false\n");
  expect(await execute(fixture.draft.id, fixture.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(await fixture.store.read()).toEqual(before);
  expect(fixture.graph.calls).toEqual([]);
  expect(await exists(fixture.stageDir)).toBe(false);
});

test("paused callbacks stay pending without a handled sidecar and resume only under their existing exact approval", async () => {
  const fixture = await world(true, false);
  const before = await fixture.store.read();
  await appendFile(fixture.envPath, "SNS_DAILY_LIFE=false\n");
  expect(await approvalQueue(await resolveReviewRuntime(fixture.ports), fixture.clock.now)).toEqual({ pending: [], wait: null });
  expect(await dispatchApproved(fixture.draft.id, fixture.ports)).toEqual({ outcome: { status: "refused", reason: "not_pending" }, fresh: false });
  expect(await fixture.store.read()).toEqual(before);
  expect(await exists(join(fixture.dataDir, "approved-dispatch", `${fixture.draft.id}.json`))).toBe(false);
  expect(fixture.graph.calls).toEqual([]);
  await appendFile(fixture.envPath, "SNS_DAILY_LIFE=true\n");
  expect(await dispatchApproved(fixture.draft.id, fixture.ports)).toMatchObject({ outcome: { status: "published" } });
  expect(fixture.graph.writes().filter(call => call.path.endsWith("/threads_publish"))).toHaveLength(1);
});

test.each(["plan", "execute"])("approved-next %s skips a paused daily-life without touching notification transport", async command => {
  const fixture = await world(true);
  await appendFile(fixture.envPath, "SNS_DAILY_LIFE=false\n");
  const unavailable = async (): Promise<never> => { throw new TypeError("Notification must not run"); };
  expect(await runApprovedNext([command], { publish: fixture.ports, telegramEnvironment: unavailable,
    transport: { timeoutMs: 1000, fetch: unavailable } })).toEqual({ code: 0, value: { status: "no_action", reason: "no_approved_candidate" } });
  expect(fixture.graph.calls).toEqual([]);
});

test("SNS_DAILY_LIFE=true never grants automatic publication on its own", async () => {
  const fixture = await world(false, false);
  await appendFile(fixture.envPath, "SNS_DAILY_LIFE=true\n");
  expect(await executeGraphAutomaticCard(fixture.draft.id, fixture.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(fixture.graph.calls).toEqual([]);
});

test("an ambient pause tightens manual planning, callback queue and dispatch even when the file says true", async () => {
  const fixture = await world(true, false);
  await appendFile(fixture.envPath, "SNS_DAILY_LIFE=true\n");
  const ports = { ...fixture.ports, processEnv: { ...fixture.ports.processEnv, SNS_DAILY_LIFE: "false" } };
  expect(await planApproved(fixture.draft.id, ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(await approvalQueue(await resolveReviewRuntime(ports), fixture.clock.now, ports.processEnv)).toEqual({ pending: [], wait: null });
  expect(await dispatchApproved(fixture.draft.id, ports)).toEqual({ outcome: { status: "refused", reason: "not_pending" }, fresh: false });
  expect(fixture.graph.calls).toEqual([]);
});

test("a missing daily-life setting preserves exact-approved manual publication without an auto grant", async () => {
  const fixture = await world(true, false);
  expect(await executeApproved(fixture.draft.id, fixture.ports)).toMatchObject({ status: "published" });
  expect(fixture.graph.writes().filter(call => call.path.endsWith("/threads_publish"))).toHaveLength(1);
});

test("a daily photo paused after its container is prepared cannot publish or replay its reserved attempt", async () => {
  const fixture = await world(true, false, true);
  const ports = { ...fixture.ports, fetch: async (request: Request) => {
    const response = await fixture.graph.fetch(request);
    if (new URL(request.url).pathname === `/v1.0/${CONTAINER_ID}`)
      await appendFile(fixture.envPath, "SNS_DAILY_LIFE=false\n");
    return response;
  } };
  expect(await executeApproved(fixture.draft.id, ports)).toEqual({ status: "refused", draftId: fixture.draft.id, reason: "graph_admission_changed" });
  const reserved = (await fixture.store.read()).drafts.find(draft => draft.id === fixture.draft.id);
  expect(reserved).toMatchObject({ status: "publishing", publishChannel: "graph", graphDispatch: { refusal: "graph_admission_changed" } });
  expect(reserved?.mainAttemptedAt).toBeDefined();
  expect(fixture.graph.writes().filter(call => call.path.endsWith("/threads_publish"))).toEqual([]);
  await appendFile(fixture.envPath, "SNS_DAILY_LIFE=true\n");
  expect(await executeApproved(fixture.draft.id, fixture.ports)).toEqual({ status: "refused", draftId: fixture.draft.id, reason: "graph_admission_changed" });
  expect(fixture.graph.writes().filter(call => call.path.endsWith("/threads"))).toHaveLength(1);
});
