import { expect, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { cardCandidateValid, cardGrantedRequest, cardOwnerRequest, cardPublicationDay, cardTopicText,
  CARD_CANDIDATE_TICK_MS } from "../../../src/content/card-news-policy";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { approveReviewCandidate, beginReviewDelivery, createReviewCandidate, settleReviewDelivery } from "../../../src/review/review";
import { assetPath, offerCandidate, writePrivateAsset } from "../../../src/review/review-generate";
import { cardAutoPublishOf } from "../../../src/review/card-auto-policy";
import { automaticCardQueue } from "../../../src/review/card-auto-dispatch";
import { executeGraphAutomaticCard } from "../../../src/review/graph-publish";
import { executeApproved, resolveReviewRuntime } from "../../../src/review/review-publish";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData } from "../../../src/review/review-callback";
import { ACCOUNT, graphWorld, sha256 } from "../approved-graph/fixture";
import { carouselNetwork } from "./review-fixture";
import { COPY, syntheticBackground } from "./fixture";

const CREATED = Date.parse("2026-11-14T07:59:00+09:00"), EIGHT = Date.parse("2026-11-14T08:00:00+09:00");
const DAY = cardPublicationDay(EIGHT), OWNER_ID = `card-owner-${DAY}-1`, AUTO_ID = `card-auto-${DAY}-1`;
const IMAGES = Array.from({ length: 5 }, (_, index) => syntheticBackground(index));
const TELEGRAM = { SNS_TELEGRAM_BOT_TOKEN: "123456:abcdefghijklmnopqrstuvwxyz", SNS_TELEGRAM_BOT_USERNAME: "synthetic_bot" };

async function ownerWorld(options: { grant?: boolean; lost?: boolean } = {}) {
  const world = await graphWorld();
  world.clock.now = CREATED;
  await appendFile(world.envPath, "SNS_CARD_NEWS_ENABLED=true\nSNS_CARD_REVIEW_THREAD_ID=42\nSNS_REVIEW_THREAD_ID=5\n" +
    (options.grant === false ? "" : "SNS_CARD_AUTO_PUBLISH=true\n"));
  const slides: { path: string; sha256: string; mimeType: "image/png"; referenceSha256: string[] }[] = [];
  for (const bytes of IMAGES) {
    const hash = sha256(bytes), media = { path: assetPath(world.dataDir, hash, "image/png"), sha256: hash,
      mimeType: "image/png" as const, referenceSha256: [] };
    await writePrivateAsset(media, { bytes });
    slides.push(media);
  }
  async function candidate(requestId: string, main: string, preview = true, approved = false): Promise<NormalDraft> {
    const at = new Date(CREATED).toISOString();
    let draft: NormalDraft = { ...createReviewCandidate({ persona: "eunji", main, account: ACCOUNT, media: slides[0]!, slides,
      normalTheme: "card-news", createdAt: at, publicMediaRoot: join(world.dataDir, "media") }),
      cardCandidate: { day: cardPublicationDay(CREATED), number: 1, total: 5, tick: Math.floor(CREATED / CARD_CANDIDATE_TICK_MS),
        requestId, articles: [] } };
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
  const network = carouselNetwork(world, options.lost);
  const ports = { ...world.ports, publishTransport: "graph" as const, fetch: network.fetch };
  world.clock.now = EIGHT;
  return { ...world, slides, candidate, network, ports };
}
type World = Awaited<ReturnType<typeof ownerWorld>>;
const publishes = (world: World) => world.network.writes.filter(write => write.path.endsWith("/threads_publish"));
const seedPublished = async (world: World, at: string, id: string) => {
  const prior: NormalDraft = { id, createdAt: at, kind: "normal", persona: "eunji", normalTheme: "card-news", main: id,
    reply: "", links: [], images: [], status: "published", publishedAt: at, mainAttemptedAt: at };
  expect(await world.store.lock()).toBe(true);
  try { await world.store.save(prior); } finally { await world.store.unlock(); }
};

test("owner request ids belong to the current KST day only and share the grant parsers", () => {
  expect(cardOwnerRequest(OWNER_ID, EIGHT)).toBe(true);
  expect(cardOwnerRequest(`card-owner-${DAY}-5`, EIGHT)).toBe(true);
  expect(cardOwnerRequest(`card-owner-${DAY}-6`, EIGHT)).toBe(false);
  expect(cardOwnerRequest(`card-owner-2026-11-13-1`, EIGHT)).toBe(false);
  expect(cardOwnerRequest(AUTO_ID, EIGHT)).toBe(false);
  expect(cardGrantedRequest(AUTO_ID, EIGHT)).toBe(true);
  expect(cardGrantedRequest("card-123", EIGHT)).toBe(false);
  expect(cardCandidateValid({ day: DAY, number: 1, total: 5, tick: Math.floor(CREATED / CARD_CANDIDATE_TICK_MS),
    requestId: OWNER_ID, articles: [] }, new Date(CREATED).toISOString())).toBe(true);
  expect(cardTopicText("  ai안경 ")).toBe("ai안경");
  for (const bad of ["a", "x".repeat(41), "ai\n안경", "ai\u0000안경", " "]) expect(cardTopicText(bad)).toBeNull();
});
test("at 08:00 KST an owner card publishes under the grant while an automatic card still waits for the window", async () => {
  const world = await ownerWorld();
  const owner = await world.candidate(OWNER_ID, "ai안경 카드"), auto = await world.candidate(AUTO_ID, "automatic card");
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await automaticCardQueue(runtime, world.ports.processEnv, EIGHT)).toEqual([owner.id]);
  expect(await executeGraphAutomaticCard(auto.id, world.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(world.network.writes).toHaveLength(0);
  expect((await executeGraphAutomaticCard(owner.id, world.ports)).status).toBe("published");
  const saved = (await world.store.read()).drafts.find(draft => draft.id === owner.id)!;
  expect(cardAutoPublishOf(saved)).toEqual({ grant: "SNS_CARD_AUTO_PUBLISH", at: new Date(EIGHT).toISOString(),
    contentHash: owner.ownerReview!.contentHash, requestId: OWNER_ID });
  expect(saved.ownerReview!.approval).toBeUndefined();
  expect(saved.ownerApprovalHash).toBeUndefined();
  expect(publishes(world)).toHaveLength(1);
});
test("an owner card is refused without the grant, after a rejection, without a sent preview, for yesterday's id", async () => {
  const noGrant = await ownerWorld({ grant: false });
  const first = await noGrant.candidate(OWNER_ID, "no grant");
  expect(await executeGraphAutomaticCard(first.id, noGrant.ports)).toEqual({ status: "refused", reason: "not_pending" });
  expect(noGrant.network.writes).toHaveLength(0);

  const world = await ownerWorld();
  const rejected = await world.candidate(OWNER_ID, "rejected card");
  expect(await world.store.lock()).toBe(true);
  try {
    const runtime = await resolveReviewRuntime(world.ports);
    expect((await recordButtonDecision({ update_id: 123, callback_query: { id: "owner-reject", from: { id: 555 },
      data: callbackData("reject", rejected.id, rejected.ownerReview!.contentHash),
      message: { message_id: 99, chat: { id: -123 }, message_thread_id: 42 } } },
    { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now })).status).toBe("rejected");
  } finally { await world.store.unlock(); }
  expect((await executeGraphAutomaticCard(rejected.id, world.ports)).status).toBe("refused");
  const unsent = await world.candidate(`card-owner-${DAY}-2`, "unsent preview card", false);
  expect((await executeGraphAutomaticCard(unsent.id, world.ports)).status).toBe("refused");
  const stale = await world.candidate("card-owner-2026-11-13-1", "previous day card");
  expect((await executeGraphAutomaticCard(stale.id, world.ports)).status).toBe("refused");
  expect(world.network.writes).toHaveLength(0);
});
test("the shared one-publication-per-day cap still limits an owner card", async () => {
  const world = await ownerWorld();
  await seedPublished(world, "2026-11-14T07:00:00+09:00", "published-one");
  const owner = await world.candidate(OWNER_ID, "second card of the day");
  const runtime = await resolveReviewRuntime(world.ports);
  expect(await executeGraphAutomaticCard(owner.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(await automaticCardQueue(runtime, world.ports.processEnv, EIGHT)).toEqual([]);
  expect(world.network.writes).toHaveLength(0);
});
test("an owner card publishes before 18:00 and takes the day's only card slot from the automatic card", async () => {
  const world = await ownerWorld();
  await seedPublished(world, "2026-11-13T23:30:00+09:00", "published-yesterday");
  const owner = await world.candidate(OWNER_ID, "immediate owner card");
  expect((await executeGraphAutomaticCard(owner.id, world.ports)).status).toBe("published");
  const automatic = await world.candidate(`card-auto-${DAY}-1`, "automatic card after the owner card");
  world.clock.now = Date.parse("2026-11-14T18:00:00+09:00");
  expect(await executeGraphAutomaticCard(automatic.id, world.ports)).toEqual({ status: "no_action", reason: "daily_cap_reached" });
  expect(publishes(world)).toHaveLength(1);
});
test("an unresolved owner-card attempt is never submitted again", async () => {
  const world = await ownerWorld({ lost: true });
  const owner = await world.candidate(OWNER_ID, "lost response card");
  expect((await executeGraphAutomaticCard(owner.id, world.ports)).status).toBe("uncertain");
  expect(await executeGraphAutomaticCard(owner.id, world.ports)).toMatchObject({ status: "unresolved", draftId: owner.id });
  expect(publishes(world)).toHaveLength(1);
});
test("an owner-approved on-demand card still waits for the posting window under the grant", async () => {
  const world = await ownerWorld();
  const approved = await world.candidate("card-123", "approved on demand", true, true);
  const outcome = await executeApproved(approved.id, world.ports);
  expect(outcome.status).toBe("wait");
  expect(world.network.writes).toHaveLength(0);
});
test("the owner card preview says it publishes immediately and keeps only the reject button", async () => {
  const world = await ownerWorld(), sends: { method: string; body: RequestInit["body"] }[] = [];
  const owner = await world.candidate(OWNER_ID, "preview wording card", false);
  const result = await offerCandidate({ persona: "eunji", account: ACCOUNT, store: world.store, dataDir: world.dataDir,
    now: () => new Date(world.clock.now), attemptId: () => "owner-preview", previewPlan: async () => ({ card: true }),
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
    } } }, owner.id);
  expect(result.status).toBe("offered");
  const anchor = JSON.parse(String(sends[1]!.body));
  expect(anchor.text).toContain("바로 자동 게시");
  expect(anchor.text).not.toContain("17:00-01:00");
  expect(anchor.reply_markup.inline_keyboard[0]).toEqual([{ text: "거절",
    callback_data: callbackData("reject", owner.id, owner.ownerReview!.contentHash) }]);
});
