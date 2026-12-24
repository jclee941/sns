import { expect, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_MODEL_CHAIN, DEFAULT_POST_LLM_MODEL } from "../../../src/config/models";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { DAILY_LIFE_SCENES, dailyLifeGenerationGate, generateDailyLife, pickDailyLifeDetail, type DailyLifePost } from "../../../src/content/daily-life";
import { beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { assetPath, generateCandidate, writePrivateAsset } from "../../../src/review/review-generate";
import { automaticDailyEligible, cardAutoPublishOf } from "../../../src/review/card-auto-policy";
import { automaticCardQueue } from "../../../src/review/card-auto-dispatch";
import { executeGraphAutomaticCard, reconcileAutomaticCard } from "../../../src/review/graph-publish";
import { executeApproved, resolveReviewRuntime } from "../../../src/review/review-publish";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData, decisionKeyboard } from "../../../src/review/review-callback";
import { ACCOUNT, draftOf, exists, fakeGraph, graphWorld, MEDIA_ID, sha256, type GraphScript } from "../approved-graph/fixture";
import { syntheticBackground } from "../card-news/fixture";
import { expectStrictChat } from "../shared/chat-format";

const CREATED = Date.parse("2026-11-19T21:05:00+09:00"), SLOT = Date.parse("2026-11-19T22:00:00+09:00");
const SCENE = DAILY_LIFE_SCENES.find(scene => scene.id === "after-work")!;
const MAIN = "퇴근하고 집에 오자마자 소파에 앉았어\n저녁 되니까 오늘 하루가 좀 풀린다";
const provenance = (at: number) => ({ provider: "cpa" as const, model: "gpt-image-2.6-sunburst", mode: "text" as const,
  scene: `daily-life:${SCENE.id}`, aspectRatio: "4:5" as const, imageSize: "1024x1280" as const, quality: "high" as const,
  generatedAt: new Date(at).toISOString() });

async function dailyWorld(options: { grant?: boolean; publish?: GraphScript["publish"] } = {}) {
  const world = await graphWorld();
  await appendFile(world.envPath, "SNS_CARD_REVIEW_THREAD_ID=42\nSNS_REVIEW_THREAD_ID=5\n" +
    (options.grant === false ? "" : "SNS_DAILY_AUTO_PUBLISH=true\n"));
  async function candidate(main = MAIN, variant: number | null = 0, created = CREATED): Promise<NormalDraft> {
    const bytes = variant === null ? null : syntheticBackground(variant), at = new Date(created).toISOString();
    const hash = bytes === null ? null : sha256(bytes);
    const media = hash === null ? null : { path: assetPath(world.dataDir, hash, "image/png"), sha256: hash, mimeType: "image/png" as const, referenceSha256: [] };
    if (media !== null && bytes !== null) await writePrivateAsset(media, { bytes });
    const draft: NormalDraft = { ...createReviewCandidate({ persona: "eunji", main, account: ACCOUNT, media, normalTheme: "daily-life",
      createdAt: at, publicMediaRoot: join(world.dataDir, "media") }), inviteScene: SCENE.id,
      ...(media === null ? {} : { imageProvenance: provenance(CREATED) }) };
    const sending = beginReviewDelivery(draft, { attemptId: `preview-${draft.id}`, chatId: "-123", threadId: 42, at });
    const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at });
    expect(await world.store.lock()).toBe(true);
    try { await world.store.save(draft); await world.store.save(sending, draft); await world.store.save(sent, sending); }
    finally { await world.store.unlock(); }
    return sent;
  }
  const graph = fakeGraph(world, { statuses: ["FINISHED"], ...(options.publish === undefined ? {} : { publish: options.publish }) });
  const ports = { ...world.ports, publishTransport: "graph" as const, fetch: graph.fetch };
  return { ...world, candidate, graph, ports };
}
const publishes = (world: Awaited<ReturnType<typeof dailyWorld>>) =>
  world.graph.writes().filter(write => write.path.endsWith("/threads_publish"));

test("before 22:00 KST the daily-life photo waits; from 22:00 it publishes once as one Graph photo under its own grant", async () => {
  const world = await dailyWorld(), draft = await world.candidate();
  world.clock.now = SLOT - 60_000;
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, world.clock.now)).toEqual([]);
  expect(await executeGraphAutomaticCard(draft.id, world.ports)).toEqual({ status: "wait", retryAt: SLOT });
  expect(world.graph.writes()).toHaveLength(0);
  world.clock.now = SLOT;
  expect(await automaticCardQueue(runtime, world.ports.processEnv, SLOT)).toEqual([draft.id]);
  expect(await executeGraphAutomaticCard(draft.id, world.ports)).toMatchObject({ status: "published", draftId: draft.id });
  const saved = (await world.store.read()).drafts.find(item => item.id === draft.id)!;
  expect(cardAutoPublishOf(saved)).toEqual({ grant: "SNS_DAILY_AUTO_PUBLISH", at: new Date(SLOT).toISOString(),
    contentHash: draft.ownerReview!.contentHash, requestId: "daily-auto-2026-11-19" });
  expect(saved.ownerReview!.approval).toBeUndefined();
  expect(saved.ownerApprovalHash).toBeUndefined();
  const container = world.graph.writes().find(write => write.path === `/v1.0/${ACCOUNT.id}/threads`)!;
  expect(container.params.get("media_type")).toBe("IMAGE");
  expect(container.params.get("text")).toBe(MAIN);
  expect(await executeGraphAutomaticCard(draft.id, world.ports)).toMatchObject({ status: "already_published" });
  expect(publishes(world)).toHaveLength(1);
});

test.each([false, true])("an absent runtime grant or an ambient false never publishes: absent=%s", async absent => {
  const world = await dailyWorld({ grant: !absent }), draft = await world.candidate();
  world.clock.now = SLOT;
  const ports = absent ? world.ports : { ...world.ports, processEnv: { ...world.ports.processEnv, SNS_DAILY_AUTO_PUBLISH: "false" } };
  expect(await executeGraphAutomaticCard(draft.id, ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.graph.writes()).toHaveLength(0);
  expect(cardAutoPublishOf((await world.store.read()).drafts[0]!)).toBeUndefined();
});

test.each([0, null])("an owner rejection before 22:00 wins and no automatic authority is written (photo variant %s)", async variant => {
  const world = await dailyWorld(), draft = await world.candidate(MAIN, variant);
  world.clock.now = SLOT - 30 * 60_000;
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await world.store.lock()).toBe(true);
  try {
    await recordButtonDecision({ update_id: 7, callback_query: { id: "owner-reject", from: { id: 555 },
      data: callbackData("reject", draft.id, draft.ownerReview!.contentHash),
      message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
    { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now });
  } finally { await world.store.unlock(); }
  world.clock.now = SLOT;
  expect(await automaticCardQueue(runtime, world.ports.processEnv, SLOT)).toEqual([]);
  expect(await executeGraphAutomaticCard(draft.id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.graph.writes()).toHaveLength(0);
});

test.each(["legacy", "stored"])("a replacement avoids the rejected detail from a %s draft of the same KST day", async record => {
  const world = await dailyWorld();
  const draft = await world.candidate();
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await world.store.lock()).toBe(true);
  try {
    await recordButtonDecision({ update_id: 9, callback_query: { id: "reject-material", from: { id: 555 },
      data: callbackData("reject", draft.id, draft.ownerReview!.contentHash),
      message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
    { persona: "eunji", runtime: runtime.review, store: world.store, now: () => CREATED + 1_000 });
  } finally { await world.store.unlock(); }
  const rejected = draftOf(await world.store.read(), draft.id);
  // These two scenes share the full rest pool on the legacy and the new rotation.
  const at = Date.parse(rejected.createdAt);
  const scene = DAILY_LIFE_SCENES.find(s => s.id === "weekend-night")!;
  const original = pickDailyLifeDetail(SCENE, at)!;
  expect(pickDailyLifeDetail(scene, at)?.id).toBe(original.id);
  const row = record === "legacy" ? rejected : { ...rejected, dailyLifeDetailId: original.id, inviteScene: "morning" };
  const replacement = pickDailyLifeDetail(scene, at, [row]);
  expect(replacement).not.toBeNull();
  expect(replacement?.id).not.toBe(original.id);
  expect(pickDailyLifeDetail(scene, at + 86_400_000, [row])).toEqual(pickDailyLifeDetail(scene, at + 86_400_000));
});

test("a text-only publication uses the same KST cap and blocks a second draft even if it has a photo", async () => {
  const world = await dailyWorld(), first = await world.candidate(MAIN, null);
  world.clock.now = SLOT;
  expect(await executeGraphAutomaticCard(first.id, world.ports)).toMatchObject({ status: "published" });
  const second = await world.candidate("주말에 빨래 개다가 커피 한 잔 했어", 1);
  expect(await executeGraphAutomaticCard(second.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(dailyLifeGenerationGate(await world.store.read(), SLOT)).toBe("daily_cap_reached");
  expect(publishes(world)).toHaveLength(1);
});

test("a sent text-only daily preview becomes eligible and publishes only once as Graph TEXT from 22:00", async () => {
  const world = await dailyWorld(), draft = await world.candidate(MAIN, null);
  const ports = { ...world.ports, processEnv: { ...world.ports.processEnv, SNS_PUBLIC_MEDIA_BASE: "" } };
  const runtime = await resolveReviewRuntime(ports);
  world.clock.now = SLOT - 1;
  expect(await automaticCardQueue(runtime, ports.processEnv, world.clock.now)).toEqual([]);
  expect(await executeGraphAutomaticCard(draft.id, ports)).toEqual({ status: "wait", retryAt: SLOT });
  expect(world.graph.writes()).toHaveLength(0);
  world.clock.now = SLOT;
  expect(automaticDailyEligible(draft, runtime.review, SLOT)).toBe(true);
  expect(await automaticCardQueue(runtime, ports.processEnv, SLOT)).toEqual([draft.id]);
  expect(await executeGraphAutomaticCard(draft.id, ports)).toMatchObject({ status: "published", id: MEDIA_ID });
  const saved = draftOf(await world.store.read(), draft.id);
  expect(cardAutoPublishOf(saved)).toMatchObject({ requestId: "daily-auto-2026-11-19", contentHash: draft.ownerReview?.contentHash });
  expect(saved).toMatchObject({ images: [], ownerReview: { media: null }, photoReceipt: { mediaType: "TEXT", id: MEDIA_ID } });
  expect(saved.ownerApprovalHash).toBeUndefined();
  expect(await exists(world.stageDir)).toBe(false);
  expect(await executeGraphAutomaticCard(draft.id, ports)).toMatchObject({ status: "already_published", id: MEDIA_ID });
  expect(world.graph.writes().map(write => [write.path, write.params.get("media_type"), write.params.get("text"), write.params.get("image_url")]))
    .toEqual([[`/v1.0/${ACCOUNT.id}/threads`, "TEXT", MAIN, null], [`/v1.0/${ACCOUNT.id}/threads_publish`, null, null, null]]);
});

test("a lost Graph TEXT publish response is never replayed; exact read-only reconciliation can settle it", async () => {
  const world = await dailyWorld({ publish: "lost" }), draft = await world.candidate(MAIN, null);
  world.clock.now = SLOT;
  expect(await executeGraphAutomaticCard(draft.id, world.ports)).toEqual({ status: "uncertain", draftId: draft.id });
  expect(await executeGraphAutomaticCard(draft.id, world.ports)).toEqual({ status: "unresolved", draftId: draft.id });
  if (world.graph.state.created !== null) world.graph.state.ownPosts.push(world.graph.state.created);
  expect(await reconcileAutomaticCard(draft.id, world.ports)).toMatchObject({ status: "published", id: MEDIA_ID });
  expect(publishes(world)).toHaveLength(1);
});

async function generator(automaticDaily: boolean) {
  const world = await graphWorld();
  world.clock.now = CREATED;
  const sent: { method: string; body: FormData | Record<string, unknown> }[] = [];
  const transport = { timeoutMs: 1000, fetch: async (url: string, init: RequestInit) => {
    const method = url.split("/").at(-1)!;
    if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
    if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
    sent.push({ method, body: init.body instanceof FormData ? init.body : JSON.parse(String(init.body)) });
    return Response.json({ ok: true, result: { message_id: 321, chat: { id: -123 }, message_thread_id: 42 } });
  } };
  const bytes = syntheticBackground(3);
  const post: DailyLifePost = { scene: SCENE, detailId: "drama-doze", caption: { main: MAIN, topicTag: "", observation: { imageSha256: sha256(bytes), phrase: "소파" } },
    image: { bytes, mime: "image/png", outputSha256: sha256(bytes), provenance: provenance(CREATED) } };
  const ctx = { persona: "eunji" as const, account: ACCOUNT, store: world.store, dataDir: world.dataDir,
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport, now: () => new Date(world.clock.now), attemptId: () => "attempt-daily", ...(automaticDaily ? { previewPlan: async () => ({ daily: true }) } : {}) };
  return { world, sent, post, ctx };
}

test("the generator stores one first-person daily-life candidate and sends a reject-only 22:00 preview to the card topic", async () => {
  const { world, sent, post, ctx } = await generator(true);
  const refused = await generateCandidate(ctx, { kind: "daily-life", backlog: 12,
    generate: async () => ({ ...post, caption: { main: "오늘 하루 진짜 길었어요", topicTag: "" } }) });
  expect(refused).toMatchObject({ status: "generation_failed", stage: "daily-life", reason: "invalid_caption" });
  expect((await world.store.read()).drafts).toEqual([]);
  expect(await generateCandidate(ctx, { kind: "daily-life", backlog: 12, generate: async () => post }))
    .toMatchObject({ status: "offered", messageId: 321 });
  const [draft] = (await world.store.read()).drafts;
  expect(draft).toMatchObject({ normalTheme: "daily-life", main: MAIN, inviteScene: SCENE.id, dailyLifeDetailId: "drama-doze", persona: "eunji",
    imageProvenance: { provider: "cpa", model: "gpt-image-2.6-sunburst", scene: "daily-life:after-work" } });
  expect(sent).toHaveLength(1);
  const form = sent[0]!.body as FormData;
  expect(sent[0]!.method).toBe("sendPhoto");
  expect(form.get("message_thread_id")).toBe("42");
  expect(String(form.get("caption"))).toContain("22:00 KST");
  const keyboard = JSON.parse(String(form.get("reply_markup"))).inline_keyboard;
  expect(keyboard).toEqual([[{ text: "거절", callback_data: callbackData("reject", draft!.id, draft!.ownerReview!.contentHash) }]]);
  expect(await generateCandidate(ctx, { kind: "daily-life", backlog: 12, generate: async () => { throw new Error("must not run"); } }))
    .toEqual({ status: "no_action", reason: "daily_life_generated" });
});

test.each(["provider_failure", "unavailable", "success", "photo_mismatch"])("daily generation and preview follow the CPA photo outcome: %s", async outcome => {
  const { world, sent, ctx } = await generator(true);
  const hasPhoto = outcome === "success" || outcome === "photo_mismatch";
  const main = hasPhoto ? "담벼락에 비친 아침 햇빛 보고 잠이 깼어" : "아침에 알람 끄고 5분만 더 잔다는 게 제일 어렵다\n다들 한 번에 일어나?";
  const env = { CLIPROXY_API_KEY: "synthetic", SNS_LLM_BASE_URL: "https://cpa.example/v1",
    ...(outcome === "unavailable" ? { SNS_DAILY_IMAGE_MODEL: "unsupported-photo-model" } : {}) };
  const models: string[] = [];
  let imagesRequested = 0;
  const result = await generateCandidate(ctx, { kind: "daily-life", backlog: 12, generate: snapshot =>
    generateDailyLife(snapshot, CREATED, env, {
      weather: async () => Response.json({ daily: { time: ["2026-11-19"], weather_code: [0], temperature_2m_max: [12], temperature_2m_min: [5] } }),
      personaContext: async () => undefined,
      service: config => ({ ...config, now: ctx.now, readFile: async () => { throw new Error("no reference expected"); }, fetch: async () => {
        imagesRequested++;
        return hasPhoto ? Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: Buffer.from(syntheticBackground(3)).toString("base64") } }] } }] })
          : new Response("{}", { status: 503 });
      } }),
      fetchCaption: async (_, init) => {
        const body = JSON.parse(String(init?.body));
        const user = body.messages[1].content;
        if (hasPhoto) expect(user).toContainEqual({ type: "image_url", image_url: {
          url: `data:image/png;base64,${Buffer.from(syntheticBackground(3)).toString("base64")}` } });
        else expect(typeof user).toBe("string");
        if (body.response_format.json_schema.name === "daily_life_photo_check") {
          expect(hasPhoto).toBe(true);
          expect(JSON.parse(user[0].text)).toEqual({ caption: main });
          return Response.json({ choices: [{ message: { content: JSON.stringify({ matches: outcome !== "photo_mismatch", phrase: "담벼락" }) } }] });
        }
        expectStrictChat(body, "daily_life_caption", { topic_tag: { maxLength: 0 } });
        models.push(body.model);
        if (outcome === "success" && body.model === DEFAULT_POST_LLM_MODEL) return Response.json({ error: { message: "fixture unavailable" } }, { status: 503 });
        const system = body.messages[0].content;
        expect(system).toContain("커뮤니티 게시판");
        expect(system).toContain(hasPhoto ? "사진에 실제로 보이는 것" : "사진이나 첨부를 언급하지 말고");
        return Response.json({ choices: [{ message: { content: JSON.stringify({ main, topic_tag: "" }) } }] });
      },
    }) });
  if (outcome === "photo_mismatch") {
    expect(result).toMatchObject({ status: "generation_failed", stage: "daily-life" });
    expect((await world.store.read()).drafts).toHaveLength(0);
    expect(sent).toHaveLength(0);
    return;
  }
  expect(result).toMatchObject({ status: "offered", messageId: 321 });
  if (result.status !== "offered") throw new Error("missing preview");
  const draft = draftOf(await world.store.read(), result.candidateId);
  expect(draft.dailyLifeDetailId).toBeString();
  expect(imagesRequested).toBe(outcome === "unavailable" ? 0 : 1);
  expect(models).toEqual(outcome === "success" ? [DEFAULT_POST_LLM_MODEL, DEFAULT_MODEL_CHAIN[0]] : [DEFAULT_POST_LLM_MODEL]);
  if (outcome === "success") {
    expect(draft).toMatchObject({ main, ownerReview: { kind: "photo", media: { mimeType: "image/png" } }, imageProvenance: { provider: "cpa" } });
    expect(sent[0]?.method).toBe("sendPhoto");
  } else {
    expect(draft).toMatchObject({ main, ownerReview: { kind: "text", media: null, delivery: { state: "sent" } } });
    expect(draft.imageProvenance).toBeUndefined();
    expect(sent).toEqual([{ method: "sendMessage", body: expect.objectContaining({ message_thread_id: 42,
      text: expect.stringContaining("22:00 KST"), reply_markup: { inline_keyboard: [[{
        text: "거절", callback_data: callbackData("reject", draft.id, result.contentHash),
      }]] } }) }]);
  }
});

test("without the daily grant the card-topic preview carries the ordinary approve and reject buttons", async () => {
  const { world, sent, post, ctx } = await generator(false);
  expect(await generateCandidate(ctx, { kind: "daily-life", backlog: 12, generate: async () => post }))
    .toMatchObject({ status: "offered", messageId: 321 });
  const [draft] = (await world.store.read()).drafts;
  const form = sent[0]!.body as FormData;
  expect(sent[0]!.method).toBe("sendPhoto");
  expect(form.get("message_thread_id")).toBe("42");
  expect(String(form.get("caption"))).not.toContain("자동 게시");
  const keyboard = JSON.parse(String(form.get("reply_markup")));
  expect(keyboard).toEqual(decisionKeyboard(draft!.id, draft!.ownerReview!.contentHash));
  const data = keyboard.inline_keyboard.flat().map((button: { callback_data: string }) => button.callback_data);
  expect(data).toContain(callbackData("approve", draft!.id, draft!.ownerReview!.contentHash));
  expect(data).toContain(callbackData("reject", draft!.id, draft!.ownerReview!.contentHash));
});

async function press(world: Awaited<ReturnType<typeof dailyWorld>>, draft: NormalDraft, queryId: string) {
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await world.store.lock()).toBe(true);
  try {
    return await recordButtonDecision({ update_id: 8, callback_query: { id: queryId, from: { id: 555 },
      data: callbackData("approve", draft.id, draft.ownerReview!.contentHash),
      message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
    { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now });
  } finally { await world.store.unlock(); }
}

test("an owner-approved daily-life photo waits for 17:00 KST, then publishes once through Graph without an automatic marker", async () => {
  const world = await dailyWorld({ grant: false });
  const early = Date.parse("2026-11-19T15:00:00+09:00"), open = Date.parse("2026-11-19T17:00:00+09:00");
  const draft = await world.candidate(MAIN, 0, early);
  world.clock.now = early + 10 * 60_000;
  expect(await press(world, draft, "owner-approve")).toMatchObject({ status: "approved", duplicate: false });
  expect(await executeApproved(draft.id, world.ports)).toEqual({ status: "wait", retryAt: open });
  expect(world.graph.writes()).toHaveLength(0);
  world.clock.now = open;
  expect(await executeApproved(draft.id, world.ports)).toMatchObject({ status: "published", draftId: draft.id });
  const saved = (await world.store.read()).drafts.find(item => item.id === draft.id)!;
  expect(saved.publishChannel).toBe("graph");
  expect(saved.ownerReview!.approval).toBeDefined();
  expect(cardAutoPublishOf(saved)).toBeUndefined();
  const container = world.graph.writes().find(write => write.path === `/v1.0/${ACCOUNT.id}/threads`)!;
  expect(container.params.get("media_type")).toBe("IMAGE");
  expect(container.params.get("text")).toBe(MAIN);
  expect(await executeApproved(draft.id, world.ports)).toMatchObject({ status: "already_published" });
  expect(publishes(world)).toHaveLength(1);
});

test("a second owner-approved daily-life photo the same KST day is refused by the one-per-day cap", async () => {
  const world = await dailyWorld({ grant: false }), first = await world.candidate();
  world.clock.now = CREATED + 5 * 60_000;
  expect(await press(world, first, "owner-approve-1")).toMatchObject({ status: "approved" });
  expect(await executeApproved(first.id, world.ports)).toMatchObject({ status: "published" });
  const second = await world.candidate("주말에 빨래 개다가 커피 한 잔 했어", 1);
  expect(await press(world, second, "owner-approve-2")).toMatchObject({ status: "approved" });
  expect(await executeApproved(second.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(publishes(world)).toHaveLength(1);
});
