import { expect, test } from "bun:test";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { cardAutomaticRequest, cardAutoPublishEnabled, cardCandidateValid, cardPublicationDay,
  cardPublishLimit, CARD_CANDIDATE_TICK_MS } from "../../../src/content/card-news-policy";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, ownerReviewValid,
  reviewTransitionAllowed, settleReviewDelivery } from "../../../src/review/review";
import { assetPath, offerCandidate, writePrivateAsset } from "../../../src/review/review-generate";
import { cardAutoPublishOf, type AutoCardDraft } from "../../../src/review/card-auto-policy";
import { automaticCardQueue, automaticReconcileQueue, runAutomaticCardDispatch } from "../../../src/review/card-auto-dispatch";
import { automaticCardPreviewEnabled } from "../../../src/review/card-auto-preview";
import { executeGraphAutomaticCard, reconcileAutomaticCard } from "../../../src/review/graph-publish";
import { executeApproved, resolveReviewRuntime } from "../../../src/review/review-publish";
import { startApprovedDispatchWorker, type DispatchPorts } from "../../../src/review/approved-dispatch-cli";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData } from "../../../src/review/review-callback";
import { ACCOUNT, graphWorld, sha256 } from "../approved-graph/fixture";
import { carouselNetwork } from "./review-fixture";
import { COPY, syntheticBackground } from "./fixture";

const NOON = Date.parse("2026-11-14T12:00:00+09:00"), SLOT = Date.parse("2026-11-14T18:00:00+09:00");
const IMAGES = Array.from({ length: 5 }, (_, index) => syntheticBackground(index));
const TELEGRAM = { SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot",
  SNS_REVIEW_CHAT_ID: "-123", SNS_REVIEW_THREAD_ID: "5" };

async function autoWorld(options: { grant?: boolean; auto?: boolean; preview?: boolean; lost?: boolean } = {}) {
  const world = await graphWorld();
  world.clock.now = NOON;
  await appendFile(world.envPath, "SNS_CARD_NEWS_ENABLED=true\nSNS_CARD_REVIEW_THREAD_ID=42\nSNS_REVIEW_THREAD_ID=5\n" +
    (options.grant === false ? "" : "SNS_CARD_AUTO_PUBLISH=true\n"));
  const slides: { path: string; sha256: string; mimeType: "image/png"; referenceSha256: string[] }[] = [];
  for (const bytes of IMAGES) {
    const hash = sha256(bytes), media = { path: assetPath(world.dataDir, hash, "image/png"),
      sha256: hash, mimeType: "image/png" as const, referenceSha256: [] };
    await writePrivateAsset(media, { bytes });
    slides.push(media);
  }
  async function candidate(main = COPY.caption, automatic = true, preview = true, approved = false, requestNumber = 1): Promise<NormalDraft> {
    const at = new Date(NOON).toISOString();
    let draft: NormalDraft = { ...createReviewCandidate({ persona: "eunji", main, account: ACCOUNT,
      media: slides[0]!, slides, normalTheme: "card-news", createdAt: at, publicMediaRoot: join(world.dataDir, "media") }),
      cardCandidate: { day: cardPublicationDay(NOON), number: 1, total: 5, tick: Math.floor(NOON / CARD_CANDIDATE_TICK_MS),
        requestId: automatic ? `card-auto-${cardPublicationDay(NOON)}-${requestNumber}` : "card-123", articles: [] } };
    expect(await world.store.lock()).toBe(true);
    try {
      await world.store.save(draft);
      if (preview) {
        const sending = beginReviewDelivery(draft, { attemptId: `preview-${draft.id}`, chatId: "-123", threadId: 42, at });
        await world.store.save(sending, draft);
        const sent = settleReviewDelivery(sending, { state: "sent", messageId: 99, at });
        await world.store.save(sent, sending);
        draft = sent;
      }
      if (approved) {
        const selected = approveReviewCandidate(draft, { contentHash: draft.ownerReview!.contentHash,
          ownerMessage: { source: "telegram-owner", reference: "callback-now-selected", text: "approve", at,
            userId: "555", chatId: "-123", threadId: 42, callback: { queryId: "selected", previewMessageId: 99 } } });
        await world.store.save(selected, draft);
        draft = selected;
      }
    } finally { await world.store.unlock(); }
    return draft;
  }
  const draft = await candidate(COPY.caption, options.auto !== false, options.preview !== false);
  const network = carouselNetwork(world, options.lost);
  const ports = { ...world.ports, publishTransport: "graph" as const, fetch: network.fetch };
  const messages: { text: string; message_thread_id: number; chat_id: number }[] = [];
  const receipt = { lost: false };
  const dispatch: DispatchPorts = { publish: ports, telegramEnvironment: async () => TELEGRAM,
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      const method = url.split("/").at(-1);
      if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      if (method !== "sendMessage") throw new Error(`Unexpected Telegram method: ${method}`);
      const body = JSON.parse(String(init.body));
      expect(JSON.parse(await readFile(join(world.dataDir, "card-auto-receipts", `${draft.id}.json`), "utf8")))
        .toMatchObject({ draftId: draft.id, contentHash: draft.ownerReview!.contentHash });
      messages.push(body);
      if (receipt.lost) throw new Error("lost receipt response");
      return Response.json({ ok: true, result: { message_id: 101, chat: { id: -123 }, message_thread_id: 42 } });
    } } };
  world.clock.now = SLOT;
  return { ...world, draft, slides, candidate, network, ports, dispatch, messages, receipt };
}
const publishes = (world: Awaited<ReturnType<typeof autoWorld>>) =>
  world.network.writes.filter(write => write.path.endsWith("/threads_publish"));
async function reject(world: Awaited<ReturnType<typeof autoWorld>>) {
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await world.store.lock()).toBe(true);
  try {
    return await recordButtonDecision({ update_id: 123, callback_query: { id: "owner-reject", from: { id: 555 },
      data: callbackData("reject", world.draft.id, world.draft.ownerReview!.contentHash),
      message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
    { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now });
  } finally { await world.store.unlock(); }
}

test("the publisher file alone grants automatic cards and ambient values only disable", () => {
  expect(cardAutoPublishEnabled({}, { SNS_CARD_AUTO_PUBLISH: "true" })).toBe(false);
  expect(cardAutoPublishEnabled({ SNS_CARD_AUTO_PUBLISH: "true" }, {})).toBe(true);
  for (const value of ["false", "", "TRUE"])
    expect(cardAutoPublishEnabled({ SNS_CARD_AUTO_PUBLISH: "true" }, { SNS_CARD_AUTO_PUBLISH: value })).toBe(false);
});
test.each([false, true])("absent grant or ambient false prevents every publish: absent=%s", async absent => {
  const world = await autoWorld({ grant: !absent });
  const ports = absent ? world.ports : { ...world.ports, processEnv: { ...world.ports.processEnv, SNS_CARD_AUTO_PUBLISH: "false" } };
  expect(await executeGraphAutomaticCard(world.draft.id, ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.network.writes).toHaveLength(0);
  expect(cardAutoPublishOf((await world.store.read()).drafts[0]!)).toBeUndefined();
});
test("16:59 and 17:59 cannot publish; the first 18:00 tick publishes once with a distinct grant and topic receipt", async () => {
  const world = await autoWorld();
  world.clock.now = Date.parse("2026-11-14T16:59:00+09:00");
  expect((await runAutomaticCardDispatch(world.draft.id, world.dispatch)).status).toBe("refused");
  world.clock.now = SLOT - 60_000;
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, world.clock.now)).toEqual([]);
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "wait", retryAt: SLOT });
  expect(cardAutoPublishOf((await world.store.read()).drafts[0]!)).toBeUndefined();
  expect(world.network.writes).toHaveLength(0);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, SLOT)).toEqual([world.draft.id]);
  world.clock.now = SLOT;
  expect(await runAutomaticCardDispatch(world.draft.id, world.dispatch)).toMatchObject({ status: "published", receipt: "sent" });
  const saved = (await world.store.read()).drafts[0]!;
  expect(cardAutoPublishOf(saved)).toEqual({ grant: "SNS_CARD_AUTO_PUBLISH", at: new Date(SLOT).toISOString(),
    contentHash: world.draft.ownerReview!.contentHash, requestId: "card-auto-2026-11-14-1" });
  expect(saved.ownerReview).toEqual(world.draft.ownerReview);
  expect(saved.ownerReview!.approval).toBeUndefined();
  expect(saved.ownerApprovalHash).toBeUndefined();
  expect(saved.images).toEqual(world.slides.map(slide => slide.path));
  expect(world.messages).toHaveLength(1);
  expect(world.messages[0]).toMatchObject({ message_thread_id: 42, chat_id: -123 });
  expect(world.messages[0]!.text).toContain("https://www.threads.com/");
  expect(await runAutomaticCardDispatch(world.draft.id, world.dispatch)).toMatchObject({ status: "already_published", receipt: "skipped" });
  expect(publishes(world)).toHaveLength(1);
  expect(world.messages).toHaveLength(1);
});
test("an owner reject button before the slot wins without writing automatic authority", async () => {
  const world = await autoWorld();
  world.clock.now = SLOT - 60_000;
  expect((await reject(world)).status).toBe("rejected");
  world.clock.now = SLOT;
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  expect(publishes(world)).toHaveLength(0);
  expect(cardAutoPublishOf((await world.store.read()).drafts[0]!)).toBeUndefined();
});
test("owner rejection also wins after a safe pre-dispatch stop has recorded the grant", async () => {
  const world = await autoWorld();
  await appendFile(world.envPath, "SNS_WRITES_PAUSED_REASON=owner_pause\n");
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("paused");
  expect(cardAutoPublishOf((await world.store.read()).drafts[0]!)).toBeDefined();
  expect((await reject(world)).status).toBe("rejected");
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  expect(world.network.writes).toHaveLength(0);
});
test.each([false, true])("an owner-approved card takes the single daily card slot: uncertain=%s", async uncertain => {
  const world = await autoWorld();
  const selected = await world.candidate("An explicitly selected card", false, true, true);
  const approvedNetwork = carouselNetwork(world, uncertain);
  expect((await executeApproved(selected.id, { ...world.ports, fetch: approvedNetwork.fetch })).status)
    .toBe(uncertain ? "uncertain" : "published");
  const runtime = await resolveReviewRuntime(world.ports);
  for (const later of [0, 3 * 3_600_000]) {
    world.clock.now = SLOT + later;
    expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
    expect(await automaticCardQueue(runtime, world.ports.processEnv, world.clock.now)).toEqual([]);
  }
  const third = await world.candidate("Third card", false, true, true);
  expect((await executeApproved(third.id, world.ports)).status).not.toBe("published");
  expect(publishes(world)).toHaveLength(0);
  expect(approvedNetwork.writes.filter(write => write.path.endsWith("/threads_publish"))).toHaveLength(1);
});
for (const automatic of [false, true]) test(`one card per KST day: a second card is refused until tomorrow: automatic second=${automatic}`, async () => {
  const world = await autoWorld();
  expect(cardPublishLimit({ SNS_CARD_AUTO_PUBLISH: "true" })).toBe(1);
  expect(cardPublishLimit({})).toBe(5);
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("published");
  const second = await world.candidate("Second card", automatic, true, !automatic, 3);
  world.clock.now += 3 * 3_600_000;
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, world.clock.now)).not.toContain(second.id);
  expect(await (automatic ? executeGraphAutomaticCard(second.id, world.ports) : executeApproved(second.id, world.ports)))
    .toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(publishes(world)).toHaveLength(1);
});
// Owner 2026-11-24 "못 채우면 바로 다시 생성": evening refill requests continue the sequence past the six slot ids.
test("automatic candidate and grant parsers accept refill attempts past six but reject malformed numbers", async () => {
  const world = await autoWorld();
  for (const [suffix, valid] of [["3", true], ["6", true], ["7", true], ["18", true], ["0", false], ["07", false]] as const) {
    const requestId = `card-auto-${cardPublicationDay(NOON)}-${suffix}`;
    const candidate = { ...world.draft.cardCandidate!, requestId };
    expect(cardAutomaticRequest(requestId, NOON)).toBe(valid);
    expect(cardCandidateValid(candidate, world.draft.createdAt)).toBe(valid);
    expect(cardAutoPublishOf({ ...world.draft, cardCandidate: candidate,
      autoPublish: { grant: "SNS_CARD_AUTO_PUBLISH", at: new Date(SLOT).toISOString(),
        requestId, contentHash: world.draft.ownerReview!.contentHash } }) !== undefined).toBe(valid);
  }
});
test("an uncertain automatic attempt is never replayed, including read-only reconciliation", async () => {
  const world = await autoWorld({ lost: true });
  expect(await runAutomaticCardDispatch(world.draft.id, world.dispatch)).toMatchObject({ status: "uncertain", receipt: "sent" });
  expect(await runAutomaticCardDispatch(world.draft.id, world.dispatch)).toMatchObject({ status: "unresolved", receipt: "skipped" });
  const fetch = async (request: Request) => {
    expect(request.method).toBe("GET");
    return new URL(request.url).pathname.endsWith("/threads") ? Response.json({ data: [] }) : world.network.fetch(request);
  };
  expect((await reconcileAutomaticCard(world.draft.id, { ...world.ports, fetch })).status).toBe("unresolved");
  const second = await world.candidate("A later automatic card");
  expect((await executeGraphAutomaticCard(second.id, world.ports)).status).toBe("no_action");
  expect(publishes(world)).toHaveLength(1);
  expect(world.messages).toHaveLength(1);
  expect(world.messages[0]!.text).toContain("다시 게시하지 않아요");
});
test("a lost Telegram result is reserved before dispatch and never resent", async () => {
  const world = await autoWorld();
  world.receipt.lost = true;
  expect(await runAutomaticCardDispatch(world.draft.id, world.dispatch)).toMatchObject({ status: "published", receipt: "uncertain" });
  expect(await runAutomaticCardDispatch(world.draft.id, world.dispatch)).toMatchObject({ status: "already_published", receipt: "skipped" });
  expect(world.messages).toHaveLength(1);
  expect(publishes(world)).toHaveLength(1);
});
test.each([{ auto: false }, { preview: false }])("on-demand or unpreviewed cards never auto-publish: %j", async options => {
  const world = await autoWorld(options);
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  expect(world.network.writes).toHaveLength(0);
});
test("yesterday's automatic request and expired cards never become today's automatic selection", async () => {
  const world = await autoWorld();
  for (const at of ["2026-11-15T00:30:00+09:00", "2026-11-15T17:00:00+09:00"]) {
    world.clock.now = Date.parse(at);
    expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  }
  expect(world.network.writes).toHaveLength(0);
});
test("grant removal during carousel preparation stops before threads_publish", async () => {
  const world = await autoWorld();
  const fetch = async (request: Request) => {
    const result = await world.network.fetch(request);
    if (request.method === "GET" && new URL(request.url).pathname === "/v1.0/7000000006")
      await appendFile(world.envPath, "SNS_CARD_AUTO_PUBLISH=false\n");
    return result;
  };
  expect(await executeGraphAutomaticCard(world.draft.id, { ...world.ports, fetch }))
    .toMatchObject({ status: "refused", reason: "graph_admission_changed" });
  expect(publishes(world)).toHaveLength(0);
  expect((await world.store.read()).drafts[0]!.mainAttemptedAt).toBeDefined();
});
test("shared originals, changed media and wrong Telegram routes stop automatic dispatch", async () => {
  const world = await autoWorld();
  const wrongRoute = { ...world.dispatch, telegramEnvironment: async () => ({ ...TELEGRAM, SNS_REVIEW_CHAT_ID: "-456" }) };
  expect(await runAutomaticCardDispatch(world.draft.id, wrongRoute)).toMatchObject({ status: "error", reason: "invalid_route" });
  expect(world.network.writes).toHaveLength(0);
  await Bun.write(world.slides[4]!.path, "changed bytes");
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toMatchObject({ status: "blocked", reason: "media_unverified" });
  expect(world.network.writes).toHaveLength(0);
  const prior: NormalDraft = { id: "manual-original", createdAt: new Date(NOON).toISOString(), kind: "normal", persona: "eunji",
    main: "A manual original", reply: "", links: [], images: [], status: "published", publishedAt: new Date(SLOT).toISOString() };
  expect(await world.store.lock()).toBe(true);
  try { await world.store.save(prior); } finally { await world.store.unlock(); }
  expect(await executeGraphAutomaticCard(world.draft.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
});
test("automatic grant markers are immutable and do not authorize the exact-owner CLI", async () => {
  const world = await autoWorld();
  expect(await executeApproved(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "no_approval" });
  await appendFile(world.envPath, "SNS_WRITES_PAUSED_REASON=owner_pause\n");
  await executeGraphAutomaticCard(world.draft.id, world.ports);
  const granted = (await world.store.read()).drafts[0]! as AutoCardDraft;
  expect(ownerReviewValid(granted)).toBe(true);
  expect(reviewTransitionAllowed(world.draft, granted)).toBe(true);
  expect(reviewTransitionAllowed(granted, world.draft)).toBe(false);
  expect(ownerReviewValid({ ...granted, autoPublish: { ...granted.autoPublish, contentHash: "0".repeat(64) } })).toBe(false);
  expect(reviewTransitionAllowed(granted, { ...granted, autoPublish: { ...granted.autoPublish, at: new Date(SLOT + 1000).toISOString() } } as AutoCardDraft)).toBe(false);
  expect(await executeApproved(world.draft.id, world.ports)).toEqual({ status: "refused", reason: "no_approval" });
});
test("the existing worker ticks at the slot and uses its publish flock without exposing credentials", async () => {
  const world = await autoWorld();
  world.clock.now = SLOT - 60_000;
  const timer = { fire: () => {}, stopped: false }, commands: readonly string[][] = [];
  const worker = await startApprovedDispatchWorker({ publish: world.ports,
    spawn: argv => {
      (commands as string[][]).push([...argv]);
      expect(argv.slice(0, 4)).toEqual([process.execPath, "src/runtime/publish-queue-cli.ts", world.ports.paths.eunji.lockPath, "-"]);
      expect(argv.at(-2)).toBe("auto");
      return { exited: runAutomaticCardDispatch(argv.at(-1)!, world.dispatch).then(result => result.status === "error" ? 1 : 0) };
    }, log() {}, cardTick: fire => { timer.fire = fire; return () => { timer.stopped = true; }; } });
  try {
    await worker.idle();
    expect(commands).toHaveLength(0);
    expect(await automaticCardPreviewEnabled(world.dataDir, ACCOUNT)).toBe(true);
    const policy = await readFile(join(world.dataDir, `card-auto-preview-${ACCOUNT.id}.json`), "utf8");
    expect(policy).not.toContain("synthetic-graph-token");
    expect(await automaticCardPreviewEnabled(world.dataDir, { ...ACCOUNT, username: "another_account" })).toBe(false);
    world.clock.now = SLOT;
    timer.fire(); await worker.idle();
    expect(publishes(world)).toHaveLength(1);
    world.clock.now += 60_000;
    timer.fire(); await worker.idle();
    expect(commands).toHaveLength(1);
    expect(publishes(world)).toHaveLength(1);
    expect(await automaticCardQueue(await resolveReviewRuntime(world.ports), world.ports.processEnv, world.clock.now)).toEqual([]);
  } finally { await worker.stop(); }
  expect(timer.stopped).toBe(true);
});
test("automatic preview states the window and keeps rejection without an approval button", async () => {
  const world = await autoWorld({ preview: false }), sends: { method: string; body: RequestInit["body"] }[] = [];
  const result = await offerCandidate({ persona: "eunji", account: ACCOUNT, store: world.store, dataDir: world.dataDir,
    now: () => new Date(world.clock.now), attemptId: () => "auto-preview", previewPlan: async () => ({ card: true }),
    telegram: { token: TELEGRAM.SNS_TELEGRAM_BOT_TOKEN, expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      const method = url.split("/").at(-1)!;
      if (method === "getMe") return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (method === "getChat") return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      sends.push({ method, body: init.body });
      if (method === "sendMediaGroup") return Response.json({ ok: true, result: world.slides.map((_, index) => ({
        message_id: index + 1, chat: { id: -123 }, message_thread_id: 42, media_group_id: "album", photo: [{ file_id: String(index) }],
      })) });
      return Response.json({ ok: true, result: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } });
    } } }, world.draft.id);
  expect(result.status).toBe("offered");
  const anchor = JSON.parse(String(sends[1]!.body));
  expect(anchor.text).toContain("18:00 KST");
  expect(anchor.text).toContain("거절하지 않으면");
  expect(anchor.text).toContain("하루 최대 1건");
  expect(anchor.reply_markup.inline_keyboard[0]).toEqual([{ text: "거절",
    callback_data: callbackData("reject", world.draft.id, world.draft.ownerReview!.contentHash) }]);
  expect((await world.store.read()).drafts[0]!.main).toBe(COPY.caption);
  expect((await world.store.read()).drafts[0]!.ownerReview!.slides).toEqual(world.slides);
});
test("automaticReconcileQueue skips carousels without a recorded mediaId and queues carousels whose mediaId failed initial readback", async () => {
  const lost = await autoWorld({ lost: true });
  expect(await runAutomaticCardDispatch(lost.draft.id, lost.dispatch)).toMatchObject({ status: "uncertain", receipt: "sent" });
  expect(await automaticReconcileQueue(await resolveReviewRuntime(lost.ports), lost.ports.processEnv, lost.clock.now)).toEqual([]);

  const recorded = await autoWorld();
  let failReadback = true;
  const fetch: typeof recorded.ports.fetch = async request => {
    if (request.method === "GET" && new URL(request.url).pathname === "/v1.0/8000000001" && failReadback)
      return new Response(JSON.stringify({ error: { message: "transient" } }), { status: 500 });
    return recorded.network.fetch(request);
  };
  const ports = { ...recorded.ports, fetch };
  expect(await executeGraphAutomaticCard(recorded.draft.id, ports)).toEqual({ status: "uncertain", draftId: recorded.draft.id });
  const runtime = await resolveReviewRuntime(ports);
  expect(await automaticReconcileQueue(runtime, ports.processEnv, recorded.clock.now)).toEqual([recorded.draft.id]);
  failReadback = false;
  expect(await reconcileAutomaticCard(recorded.draft.id, ports)).toMatchObject({ status: "published", id: "8000000001" });
  expect(await automaticReconcileQueue(runtime, ports.processEnv, recorded.clock.now)).toEqual([]);
  expect(publishes(recorded)).toHaveLength(1);
});
