import { expect, test } from "bun:test";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { dealFormatArm, DEAL_FORMAT_TRIAL_DAYS, DEAL_FORMAT_TRIAL_HISTORICAL_DAYS, DEAL_FORMAT_TRIAL_START, historicalDealFormatArm } from "../../../src/content/deal-format-trial";
import { dealCopy, dealTextCopy, linkFirstDealReply } from "../../../src/content/deal-card";
import { DEAL_DISCLOSURE, DEAL_THEME, dealCandidateValid, dealSlideCount, readDealBatch, saveDealBatch } from "../../../src/content/deal-source";
import { kstDay } from "../../../src/config/kst";
import { generateCandidate } from "../../../src/review/review-generate";
import type { ReviewContext } from "../../../src/review/review-generate";
import { approveReviewCandidate, cardTopicCandidate, ownerReviewValid } from "../../../src/review/review";
import { automaticCardQueue, automaticReconcileQueue } from "../../../src/review/card-auto-dispatch";
import { automaticDealEligible, cardAutoPublishOf } from "../../../src/review/card-auto-policy";
import { executeGraphAutomaticCard, reconcileAutomaticCard } from "../../../src/review/graph-publish";
import { resolveReviewRuntime } from "../../../src/review/review-publish";
import { recordButtonDecision } from "../../../src/review/review-buttons";
import { callbackData } from "../../../src/review/review-callback";
import { dealDraftsToCheck } from "../../../src/content/deal-coupang-check";
import { dealReplyPath } from "../../../src/review/deal-reply";
import { sendSlackPreview } from "../../../src/review/slack";
import { ACCOUNT, graphTimestamp, graphWorld, MEDIA_ID } from "../approved-graph/fixture";
import { syntheticBackground } from "../card-news/fixture";
import { batch, priceWorker, product, temporary } from "./fixture";

const DAY_MS = 86_400_000;

test("dealFormatArm counterbalances slot 1 and slot 3 across 8 KST days (Dec 17-24), ends Dec 25+, and keeps historical records valid", () => {
  const start = Date.parse(`${DEAL_FORMAT_TRIAL_START}T12:00:00+09:00`);
  expect(DEAL_FORMAT_TRIAL_DAYS).toBe(8);
  expect(dealFormatArm(start - DAY_MS, 1)).toBeUndefined();
  expect(dealFormatArm(start - DAY_MS, 3)).toBeUndefined();
  expect(dealFormatArm(start + DEAL_FORMAT_TRIAL_DAYS * DAY_MS, 1)).toBeUndefined();
  expect(dealFormatArm(start + DEAL_FORMAT_TRIAL_DAYS * DAY_MS, 3)).toBeUndefined();
  expect(dealFormatArm(Date.parse("2026-12-25T12:00:00+09:00"), 1)).toBeUndefined();
  expect(dealFormatArm(Date.parse("2026-12-25T20:00:00+09:00"), 3)).toBeUndefined();
  // Historical validator still recognizes records already persisted on 2026-12-25 before rollout (original 14-day window).
  expect(DEAL_FORMAT_TRIAL_HISTORICAL_DAYS).toBe(14);
  expect(historicalDealFormatArm(Date.parse("2026-12-25T11:59:00+09:00"), 1)).toBe("card");
  expect(historicalDealFormatArm(Date.parse("2026-12-25T20:00:00+09:00"), 3)).toBe("text");
  expect(historicalDealFormatArm(start + DEAL_FORMAT_TRIAL_HISTORICAL_DAYS * DAY_MS, 1)).toBeUndefined();

  const counts = { s1Card: 0, s1Text: 0, s3Card: 0, s3Text: 0 };
  for (let day = 0; day < DEAL_FORMAT_TRIAL_DAYS; day++) {
    const at = start + day * DAY_MS;
    const s1 = dealFormatArm(at, 1), s2 = dealFormatArm(at, 2), s3 = dealFormatArm(at, 3);
    expect(s2).toBeUndefined();
    expect(dealFormatArm(at, undefined)).toBeUndefined();
    expect(s1).not.toBe(s3);
    if (day === 0) { expect(s1).toBe("card"); expect(s3).toBe("text"); }
    if (day === 1) { expect(s1).toBe("text"); expect(s3).toBe("card"); }
    if (day === 7) { expect(s1).toBe("text"); expect(s3).toBe("card"); }
    if (s1 === "card") counts.s1Card++; else if (s1 === "text") counts.s1Text++;
    if (s3 === "card") counts.s3Card++; else if (s3 === "text") counts.s3Text++;

    // Every historical Dec 17..24 saved candidate retains valid formatArm verification.
    const date = kstDay(at);
    const observedAt = new Date(at).toISOString();
    const item = product("123", { observedAt, name: "크리넥스 화장지, 30롤", salePrice: 20900 });
    for (const [slot, arm] of [[1, s1], [3, s3]] as const) {
      expect(dealCandidateValid({
        batchId: `deal-${date}-${slot}`, observedAt, products: [item],
        requestId: `deal-auto-${date}-s${slot}`, pinnedReply: linkFirstDealReply(item), formatArm: arm,
      })).toBe(true);
    }
  }
  expect(counts).toEqual({ s1Card: 4, s1Text: 4, s3Card: 4, s3Text: 4 });
});

test("after Dec 24 (2026-12-25+) slots 1 and 3 revert to card-only generation without formatArm", async () => {
  const dec25 = await trialGenerationWorld("2026-12-25T19:10:00+09:00");
  const obs25 = new Date("2026-12-25T19:07:00+09:00").toISOString();
  await saveDealBatch(dec25.root, batch(ACCOUNT.id, { batchId: "deal-2026-12-25-3", observedAt: obs25,
    products: [product("333", { observedAt: obs25, salePrice: 20900 })] }));
  expect((await generateCandidate(dec25.ctx, dec25.request("deal-auto-2026-12-25-s3"))).status).toBe("offered");
  expect(dec25.renders()).toBe(1);
  const draft = (await dec25.store.read()).drafts[0]!;
  expect(draft.dealCandidate?.formatArm).toBeUndefined();
  expect(draft.ownerReview?.slides).toHaveLength(3);
  expect(ownerReviewValid(draft)).toBe(true);
});

test("dealTextCopy builds a grounded disclosure-first text post without commas, affiliate URLs or community names", () => {
  const unitItem = product("123", {
    name: "크리넥스 화장지, 30롤",
    salePrice: 20900,
    productUrl: "https://www.coupang.com/vp/products/123?itemId=100",
    community: "뽐뿌",
    isRocket: true,
    isFreeShipping: true,
  });
  const unitCopy = dealTextCopy([unitItem], "deal-2026-12-17-3");
  const unitLines = unitCopy.caption.split("\n");
  expect(unitLines[0]).toStartWith("광고 · 크리넥스 화장지 롤당 약 697원 · 30롤 총 20900원");
  expect(unitCopy.caption).toContain("로켓배송 · 무료배송 기준이야.");
  expect(unitCopy.caption).toContain("고정댓글");
  expect(unitCopy.caption).not.toContain(",");
  expect(unitCopy.caption).not.toContain("link.coupang.com");
  expect(unitCopy.caption).not.toMatch(/뽐뿌|루리웹|커뮤니티|골드박스|평균|절약|최저/u);
  expect([...unitCopy.caption].length).toBeLessThanOrEqual(500);

  const plainItem = product("456", {
    name: "로지텍 무선 마우스",
    salePrice: 49000,
    productUrl: "https://www.coupang.com/vp/products/456?itemId=100",
    isRocket: true,
    isFreeShipping: false,
  });
  const plainCopy = dealTextCopy([plainItem], "deal-2026-12-17-3");
  expect(plainCopy.caption.split("\n")[0]).toBe("광고 · 로지텍 무선 마우스 49000원 (로켓배송) 떴어.");
  expect(plainCopy.caption).not.toContain("기준이야.");
  expect(plainCopy.caption).not.toContain(",");
  expect(plainCopy.caption).not.toContain("link.coupang.com");

  expect(() => dealTextCopy([unitItem, plainItem], "deal-2026-12-17-3")).toThrow();
  expect(() => dealTextCopy([product("789", { name: "최저가 상품" })], "deal-2026-12-17-3")).toThrow();
});

async function trialGenerationWorld(isoKst: string) {
  const root = await temporary(), store = createNormalPostStore(root, ACCOUNT.id);
  const now = Date.parse(isoKst);
  let sequence = 0, renders = 0;
  const sent: { method: string; body: string }[] = [];
  const ctx: ReviewContext = {
    persona: "eunji", account: ACCOUNT, dataDir: root, store,
    now: () => new Date(now), attemptId: () => "deal-format-attempt",
    previewPlan: async () => ({ deal: true }),
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      if (url.endsWith("/sendMediaGroup")) {
        const media = JSON.parse(String((init.body as FormData).get("media")));
        sent.push({ method: "sendMediaGroup", body: JSON.stringify(media) });
        return Response.json({ ok: true, result: media.map(() => ({ message_id: ++sequence, chat: { id: -123 },
          message_thread_id: 42, media_group_id: "deal-album", photo: [{ file_id: "fixture" }] })) });
      }
      if (url.endsWith("/sendMessage")) {
        sent.push({ method: "sendMessage", body: String(init.body) });
        return Response.json({ ok: true, result: { message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42 } });
      }
      throw new Error(`unexpected Telegram method: ${url}`);
    } },
  };
  const request = (requestId: string) => ({
    kind: "deal" as const, backlog: 12, requestId,
    generate: async (items: Parameters<typeof dealCopy>[0], batchId: string) => {
      renders++;
      return {
        copy: dealCopy(items, batchId),
        images: Array.from({ length: dealSlideCount(items.length) }, (_, index) =>
          ({ bytes: syntheticBackground(index), backgroundSha256: String(index).repeat(64) })),
      };
    },
  });
  return { root, store, ctx, request, sent, now, renders: () => renders };
}

test("slot-3 text arm skips card rendering, sends reject-only text preview, binds formatArm and rejects tampering", async () => {
  const world = await trialGenerationWorld("2026-12-17T19:10:00+09:00");
  const observedAt = new Date("2026-12-17T19:07:00+09:00").toISOString();
  const item = product("123", { observedAt, name: "크리넥스 화장지, 30롤", salePrice: 20900,
    productUrl: "https://www.coupang.com/vp/products/123?itemId=100" });
  await saveDealBatch(world.root, batch(ACCOUNT.id, { batchId: "deal-2026-12-17-3", observedAt, products: [item] }));

  const result = await generateCandidate(world.ctx, world.request("deal-auto-2026-12-17-s3"));
  expect(result.status).toBe("offered");
  expect(world.renders()).toBe(0);
  expect(world.sent.map(call => call.method)).toEqual(["sendMessage"]);

  const payload = JSON.parse(world.sent[0]!.body);
  expect(payload.text).toStartWith("[특가] 자동 게시를 기다려요");
  expect(payload.text).toContain("20:00 KST");
  expect(payload.text).toContain("하루 최대 3건");
  expect(payload.text).toContain(linkFirstDealReply(item));
  expect(payload.reply_markup.inline_keyboard).toHaveLength(1);
  expect(payload.reply_markup.inline_keyboard[0].map((b: { text: string }) => b.text)).toEqual(["거절"]);

  const draft = (await world.store.read()).drafts[0]!;
  expect(draft.ownerReview?.kind).toBe("text");
  expect(draft.ownerReview?.media).toBeNull();
  expect(draft.ownerReview?.slides).toBeUndefined();
  expect(draft.dealCandidate?.formatArm).toBe("text");
  expect(draft.dealCandidate?.priorityArm).toBeUndefined();
  expect(cardTopicCandidate(draft)).toBe(true);
  expect(ownerReviewValid(draft)).toBe(true);
  expect((await readDealBatch(world.root, ACCOUNT.id))?.status).toBe("consumed");

  // Tampering formatArm, dropping formatArm on a text deal, or approving a text deal fails closed.
  expect(ownerReviewValid({ ...draft, dealCandidate: { ...draft.dealCandidate, formatArm: "card" } })).toBe(false);
  expect(ownerReviewValid({ ...draft, dealCandidate: { ...draft.dealCandidate, formatArm: undefined } })).toBe(false);
  expect(dealCandidateValid({ ...draft.dealCandidate, formatArm: "card" })).toBe(false);
  expect(() => approveReviewCandidate(draft, {
    contentHash: draft.ownerReview!.contentHash,
    ownerMessage: { source: "telegram-owner", reference: "callback-now-1", text: "승인",
      at: new Date(world.now + 1000).toISOString(), userId: "555", chatId: "-123", threadId: 42,
      callback: { queryId: "q1", previewMessageId: 1 } },
  })).toThrow();

  // Slack preview for a text-only automatic deal also sends reject-only chat.postMessage with no file upload.
  const slackMethods: string[] = [];
  let postedBody: Record<string, unknown> | undefined;
  const slackResult = await sendSlackPreview(
    { provider: "slack", token: ["xoxb", "synthetic", "test", "token", "000001"].join("-"),
      expectedBotUser: "snsbot", channelId: "C0123456789", chatId: "C0123456789", threadId: null },
    { id: draft.id, persona: "eunji", main: draft.main, contentHash: draft.ownerReview!.contentHash,
      at: new Date(world.now).toISOString(), buttons: true, automatic: true, deal: true, dealPublishHour: 20 },
    { timeoutMs: 1000, fetch: async (url, init) => {
      const method = url.split("/api/")[1]!.split("?")[0]!;
      slackMethods.push(method);
      if (method === "auth.test") return Response.json({ ok: true, bot_id: "B1", user: "snsbot" });
      if (method === "conversations.info") return Response.json({ ok: true, channel: { id: "C0123456789", is_member: true } });
      if (method === "chat.postMessage") {
        postedBody = JSON.parse(String(init.body));
        return Response.json({ ok: true, channel: "C0123456789", ts: "1700000000.000100" });
      }
      throw new Error(`unexpected Slack method: ${method}`);
    } },
  );
  expect(slackResult).toMatchObject({ kind: "sent", method: "chat.postMessage" });
  expect(slackMethods).toEqual(["auth.test", "conversations.info", "chat.postMessage"]);
  expect(JSON.stringify(postedBody)).toContain("거절");
  expect(JSON.stringify(postedBody)).not.toContain("승인");
});

test("slot-1 card arm on Dec 17 renders carousel slides and binds formatArm=card while slot-1 on Dec 18 sends text", async () => {
  const dec17 = await trialGenerationWorld("2026-12-17T11:10:00+09:00");
  const obs17 = new Date("2026-12-17T11:07:00+09:00").toISOString();
  await saveDealBatch(dec17.root, batch(ACCOUNT.id, { batchId: "deal-2026-12-17-1", observedAt: obs17, products: [product("111", { observedAt: obs17, salePrice: 20000 })] }));
  expect((await generateCandidate(dec17.ctx, dec17.request("deal-auto-2026-12-17-s1"))).status).toBe("offered");
  expect(dec17.renders()).toBe(1);
  const cardDraft = (await dec17.store.read()).drafts[0]!;
  expect(cardDraft.dealCandidate?.formatArm).toBe("card");
  expect(cardDraft.ownerReview?.slides).toHaveLength(3);
  expect(ownerReviewValid(cardDraft)).toBe(true);

  const dec18 = await trialGenerationWorld("2026-12-18T11:10:00+09:00");
  const obs18 = new Date("2026-12-18T11:07:00+09:00").toISOString();
  await saveDealBatch(dec18.root, batch(ACCOUNT.id, { batchId: "deal-2026-12-18-1", observedAt: obs18, products: [product("222", { observedAt: obs18, salePrice: 20000 })] }));
  expect((await generateCandidate(dec18.ctx, dec18.request("deal-auto-2026-12-18-s1"))).status).toBe("offered");
  expect(dec18.renders()).toBe(0);
  const textDraft = (await dec18.store.read()).drafts[0]!;
  expect(textDraft.dealCandidate?.formatArm).toBe("text");
  expect(textDraft.ownerReview?.slides).toBeUndefined();
  expect(textDraft.ownerReview?.media).toBeNull();
  expect(ownerReviewValid(textDraft)).toBe(true);
});

async function textDealGraphWorld(options: { lostPublish?: boolean; coupangCheck?: "passed" | "changed" | "missing" } = {}) {
  const world = await graphWorld();
  world.clock.now = Date.parse("2026-12-17T20:02:00+09:00");
  // Deliberately omit SNS_PUBLIC_MEDIA_BASE to prove text deals never stage or serve public images.
  await writeFile(world.envPath, (await Bun.file(world.envPath).text()) +
    "SNS_DEAL_ENABLED=true\nSNS_DEAL_AUTO_PUBLISH=true\nSNS_REVIEW_THREAD_ID=5\nSNS_CARD_REVIEW_THREAD_ID=42\n");
  const observedAt = new Date("2026-12-17T19:07:00+09:00").toISOString();
  const item = product("123", { observedAt, name: "크리넥스 화장지, 30롤", salePrice: 20900,
    productUrl: "https://www.coupang.com/vp/products/123?itemId=100" });
  await saveDealBatch(world.dataDir, batch(ACCOUNT.id, { batchId: "deal-2026-12-17-3", observedAt, products: [item] }));
  let seq = 0;
  const ctx: ReviewContext = {
    persona: "eunji", account: ACCOUNT, dataDir: world.dataDir, store: world.store,
    now: () => new Date("2026-12-17T19:10:00+09:00"), attemptId: () => "text-deal-preview",
    previewPlan: async () => ({ deal: true }),
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async url => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      return Response.json({ ok: true, result: { message_id: ++seq, chat: { id: -123 }, message_thread_id: 42 } });
    } },
  };
  const offered = await generateCandidate(ctx, {
    kind: "deal", backlog: 12, requestId: "deal-auto-2026-12-17-s3",
    generate: async () => { throw new Error("must not render card"); },
  });
  expect(offered.status).toBe("offered");
  const draft = (await world.store.read()).drafts[0]!;
  if ((options.coupangCheck ?? "passed") !== "missing") {
    const checkPath = join(world.dataDir, "deal-coupang-checks", `${draft.id}.json`);
    await Bun.write(checkPath, JSON.stringify({
      version: 1, draftId: draft.id, contentHash: draft.ownerReview!.contentHash,
      at: new Date(world.clock.now - 60_000).toISOString(),
      result: options.coupangCheck ?? "passed",
      reasons: options.coupangCheck === "changed" ? ["123:price_mismatch"] : [],
    }));
  }

  const creates: URLSearchParams[] = [], replies: string[] = [];
  let published = false, replyText = "";
  const fetch = async (request: Request) => {
    const url = new URL(request.url);
    if (url.pathname === "/v1.0/me") return Response.json({ id: ACCOUNT.id, username: ACCOUNT.username });
    if (request.method === "POST" && url.pathname === `/v1.0/${ACCOUNT.id}/threads`) {
      const params = new URLSearchParams(await request.text());
      if (params.has("reply_to_id")) {
        replyText = params.get("text")!;
        replies.push(replyText);
        return Response.json({ id: "99999999" });
      }
      creates.push(params);
      return Response.json({ id: "77777777" });
    }
    if (url.pathname === "/v1.0/77777777") return Response.json({ status: "FINISHED" });
    if (request.method === "POST" && url.pathname === `/v1.0/${ACCOUNT.id}/threads_publish`) {
      published = true;
      if (options.lostPublish) throw new Error("synthetic publish timeout");
      return Response.json({ id: MEDIA_ID });
    }
    if (url.pathname === `/v1.0/${ACCOUNT.id}/threads` && request.method === "GET") {
      return Response.json({ data: published ? [{
        id: MEDIA_ID, username: ACCOUNT.username, text: draft.main, media_type: "TEXT_POST",
        timestamp: graphTimestamp(world.clock.now), permalink: `https://www.threads.com/@${ACCOUNT.username}/post/TEXTDEAL`,
      }] : [] });
    }
    if (url.pathname === `/v1.0/${MEDIA_ID}`) {
      return Response.json({
        id: MEDIA_ID, username: ACCOUNT.username, text: draft.main, media_type: "TEXT_POST",
        timestamp: graphTimestamp(world.clock.now), permalink: `https://www.threads.com/@${ACCOUNT.username}/post/TEXTDEAL`,
      });
    }
    if (url.pathname === "/v1.0/99999999") {
      return Response.json({
        id: "99999999", username: ACCOUNT.username, text: replyText, is_reply: true, replied_to: { id: MEDIA_ID },
        timestamp: graphTimestamp(world.clock.now), permalink: `https://www.threads.com/@${ACCOUNT.username}/post/DEALREPLY`,
      });
    }
    throw new Error(`unexpected Graph request: ${request.method} ${url.pathname}`);
  };
  return { ...world, draft, item, creates, replies, finalPrice: priceWorker(world, [item]), ports: { ...world.ports, fetch } };
}

test.each([["changed", "deal_price_changed"], ["stale", "deal_price_unverified"]] as const)(
  "a %s price after the text container is created blocks publication and the affiliate reply", async (failure, reason) => {
  const w = await textDealGraphWorld();
  if (failure === "changed") w.finalPrice.delta = -1;
  else w.finalPrice.elapsed = 30_001;
  expect(await executeGraphAutomaticCard(w.draft.id, w.ports)).toMatchObject({ status: "blocked", reason });
  expect(w.creates).toHaveLength(1);
  expect(w.finalPrice.calls).toBe(1);
  expect(w.replies).toHaveLength(0);
});

test("text deal enforces a new price check, publishes TEXT with topic_tag, posts exact pinnedReply and reconciles read-only", async () => {
  // Missing Coupang check -> deal-confirm selects the text deal at 19:50 KST and publisher waits until confirmed.
  const waiting = await textDealGraphWorld({ coupangCheck: "missing" });
  expect((await dealDraftsToCheck([waiting.draft], waiting.dataDir, Date.parse("2026-12-17T19:50:00+09:00"), {})).map(d => d.id))
    .toEqual([waiting.draft.id]);
  expect(await executeGraphAutomaticCard(waiting.draft.id, waiting.ports)).toMatchObject({ status: "wait" });
  expect(waiting.creates).toHaveLength(0);

  // Changed Coupang check -> blocked permanently as deal_price_changed.
  const changed = await textDealGraphWorld({ coupangCheck: "changed" });
  expect(await executeGraphAutomaticCard(changed.draft.id, changed.ports))
    .toEqual({ status: "blocked", draftId: changed.draft.id, reason: "deal_price_changed" });
  expect(changed.creates).toHaveLength(0);

  // Passing Coupang check -> publishes TEXT with topic_tag and exact pinnedReply.
  const live = await textDealGraphWorld({ coupangCheck: "passed" });
  const runtime = await resolveReviewRuntime({ ...live.ports, publishTransport: "graph" });
  expect(automaticDealEligible(live.draft, runtime.review, live.clock.now)).toBe(true);
  expect(await automaticCardQueue(runtime, live.ports.processEnv, live.clock.now)).toEqual([live.draft.id]);

  const outcome = await executeGraphAutomaticCard(live.draft.id, live.ports);
  expect(outcome).toMatchObject({ status: "published", id: MEDIA_ID, dealReply: "published" });
  expect(live.creates).toHaveLength(1);
  expect(live.creates[0]!.get("media_type")).toBe("TEXT");
  expect(live.creates[0]!.get("topic_tag")).toBe("자취템");
  expect(live.creates[0]!.get("text")).toBe(live.draft.main);
  expect(live.replies).toEqual([live.draft.dealCandidate!.pinnedReply!]);

  const saved = (await live.store.read()).drafts.find(d => d.id === live.draft.id)!;
  expect(saved.photoReceipt).toMatchObject({ source: "threads-graph", mediaType: "TEXT", id: MEDIA_ID });
  expect(saved.graphDispatch).toMatchObject({ imageSha256: null, textContentHash: live.draft.ownerReview!.contentHash, mediaId: MEDIA_ID });
  expect(cardAutoPublishOf(saved)).toMatchObject({ grant: "SNS_DEAL_AUTO_PUBLISH", requestId: "deal-auto-2026-12-17-s3" });
  expect(saved.ownerReview?.approval).toBeUndefined();
  expect(ownerReviewValid(saved)).toBe(true);
  expect(JSON.parse(await readFile(dealReplyPath(live.dataDir, live.draft.id), "utf8"))).toMatchObject({
    status: "published", parentId: MEDIA_ID, text: live.draft.dealCandidate!.pinnedReply!,
  });

  // Lost publish response -> unresolved, queued for read-only reconciliation, never resubmits, then settles + posts reply.
  const lost = await textDealGraphWorld({ lostPublish: true });
  expect(await executeGraphAutomaticCard(lost.draft.id, lost.ports)).toEqual({ status: "uncertain", draftId: lost.draft.id });
  expect(lost.creates).toHaveLength(1);
  expect(lost.replies).toHaveLength(0);
  const lostRuntime = await resolveReviewRuntime({ ...lost.ports, publishTransport: "graph" });
  expect(await automaticReconcileQueue(lostRuntime, lost.ports.processEnv, lost.clock.now)).toEqual([lost.draft.id]);
  expect(await reconcileAutomaticCard(lost.draft.id, lost.ports)).toMatchObject({ status: "published", id: MEDIA_ID });
  expect(lost.creates).toHaveLength(1);
  expect(await executeGraphAutomaticCard(lost.draft.id, lost.ports)).toMatchObject({ status: "already_published", dealReply: "published" });
  expect(lost.replies).toHaveLength(1);
});

test("owner rejection button on a text deal blocks automatic dispatch", async () => {
  const world = await textDealGraphWorld({ coupangCheck: "passed" });
  const runtime = await resolveReviewRuntime({ ...world.ports, publishTransport: "graph" });
  await world.store.lock();
  try {
    expect(await recordButtonDecision({
      update_id: 901,
      callback_query: {
        id: "reject-text-deal",
        from: { id: 555 },
        data: callbackData("reject", world.draft.id, world.draft.ownerReview!.contentHash),
        message: { message_id: 1, chat: { id: -123 }, message_thread_id: 42 },
      },
    }, { persona: "eunji", runtime: runtime.review, store: world.store, now: () => world.clock.now }))
      .toMatchObject({ status: "rejected", candidateId: world.draft.id });
  } finally { await world.store.unlock(); }
  expect(await automaticCardQueue(runtime, world.ports.processEnv, world.clock.now)).toEqual([]);
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  expect(world.creates).toHaveLength(0);
});

test("disabling SNS_DEAL_AUTO_PUBLISH blocks text deals and leaves slot-2 priorityArm isolated", async () => {
  const world = await textDealGraphWorld({ coupangCheck: "passed" });
  await appendFile(world.envPath, "SNS_DEAL_AUTO_PUBLISH=false\n");
  expect((await executeGraphAutomaticCard(world.draft.id, world.ports)).status).toBe("refused");
  expect(world.creates).toHaveLength(0);
  expect(kstDay(world.clock.now)).toBe("2026-12-17");
});
