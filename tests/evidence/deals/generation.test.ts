import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { generateCandidate } from "../../../src/review/review-generate";
import type { ReviewContext } from "../../../src/review/review-generate";
import { dealRequests, processDealRequest } from "../../../src/review/deal-requests";
import { ReviewError } from "../../../src/review/review-types";
import { DEAL_CLOSING_QUESTIONS, dealCopy, generateDealCard } from "../../../src/content/deal-card";
import { DEAL_DISCLOSURE, dealSlideCount, readDealBatch, saveDealBatch } from "../../../src/content/deal-source";
import { syntheticBackground } from "../card-news/fixture";
import { temporary, batch, ACCOUNT, NOW, legacyProduct, product } from "./fixture";
import { ownerReviewValid, rejectReviewCandidate } from "../../../src/review/review";

async function generationWorld() {
  const root = await temporary(), store = createNormalPostStore(root, ACCOUNT.id);
  let sequence = 0;
  const sent: string[] = [];
  const ctx: ReviewContext = { persona: "eunji", account: ACCOUNT, dataDir: root, store, now: () => new Date(NOW),
    attemptId: () => "deal-attempt", previewPlan: async () => ({ card: true }),
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
      if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
      if (url.endsWith("/sendMediaGroup")) {
        const media = JSON.parse(String((init.body as FormData).get("media")));
        return Response.json({ ok: true, result: media.map(() => ({ message_id: ++sequence, chat: { id: -123 },
          message_thread_id: 42, media_group_id: "deal-album", photo: [{ file_id: "fixture" }] })) });
      }
      if (url.endsWith("/sendMessage")) {
        sent.push(String(init.body));
        return Response.json({ ok: true, result: { message_id: ++sequence, chat: { id: -123 }, message_thread_id: 42 } });
      }
      throw new Error("unexpected Telegram method");
    } } };
  const request = { kind: "deal" as const, backlog: 12, requestId: "deal-123", generate: async (products: Parameters<typeof dealCopy>[0], batchId: string) =>
    ({ copy: dealCopy(products, batchId), images: Array.from({ length: dealSlideCount(products.length) }, (_, index) =>
      ({ bytes: syntheticBackground(index), backgroundSha256: String(index).repeat(64) })) }) };
  return { root, store, ctx, request, sent };
}
const qualifiedBatch = (extra: Parameters<typeof batch>[1] = {}) => {
  const base = batch(ACCOUNT.id, extra);
  return { ...base, products: base.products.map(item => item.salePrice >= 15000 ? item : { ...item, salePrice: 20000 }) };
};
test("generation consumes exactly one batch before draft save and offers approval buttons with the real affiliate links", async () => {
  const world = await generationWorld();
  const data = qualifiedBatch();
  await saveDealBatch(world.root, data);
  expect((await generateCandidate(world.ctx, world.request)).status).toBe("offered");
  const draft = (await world.store.read()).drafts[0]!;
  const copy = dealCopy(data.products.slice(0, 1), data.batchId);
  expect(draft.main.split("\n").find(line => line.trim() !== "")).toBe("광고 · 상품 123 20000원 (로켓배송 · 무료배송) 떴어.");
  expect(draft.main).not.toContain(DEAL_DISCLOSURE);
  expect(draft.main.length).toBeLessThanOrEqual(500);
  expect(copy.slides.at(-1)!.body).toBe(DEAL_DISCLOSURE);
  expect((await readDealBatch(world.root, ACCOUNT.id))).toMatchObject({ status: "consumed", draftId: draft.id });
  expect(draft.ownerReview?.approval).toBeUndefined();
  expect("autoPublish" in draft).toBe(false);
  expect(draft.dealCandidate?.requestId).toBe("deal-123");
  const pinned = draft.dealCandidate!.pinnedReply!;
  expect(pinned.split("\n")).toEqual([DEAL_DISCLOSURE, data.products[0]!.affiliateUrl, "상품 123 · 총 20000원 (로켓배송 · 무료배송)"]);
  expect(JSON.parse(world.sent[0]!).text).toContain(pinned);
  expect(draft.main).not.toContain("https://");
  expect(ownerReviewValid(draft)).toBe(true);
  expect(ownerReviewValid({ ...draft, dealCandidate: { ...draft.dealCandidate, pinnedReply: pinned.replace("상품", "제품") } })).toBe(false);
  expect(ownerReviewValid({ ...draft, dealCandidate: { ...draft.dealCandidate, pinnedReply: undefined } })).toBe(false);
  expect(world.sent.join("")).toContain("link.coupang.com");
  expect(world.sent.join("")).toContain('"text":"승인"');
  expect(world.sent.join("")).not.toContain("자동 게시");
  expect(await generateCandidate(world.ctx, world.request)).toEqual({ status: "no_action", reason: "deal_batch_consumed" });
});
test("any qualifying batch size becomes a bounded one-product reviewable candidate", async () => {
  for (const count of [1, 2, 3]) {
    const world = await generationWorld();
    await saveDealBatch(world.root, qualifiedBatch({ products: ["123", "456", "789"].slice(0, count).map(id => product(id, { salePrice: 20000 })) }));
    expect((await generateCandidate(world.ctx, world.request)).status).toBe("offered");
    const draft = (await world.store.read()).drafts[0]!;
    const expected = Math.min(count, 1);
    expect(draft.ownerReview?.slides).toHaveLength(dealSlideCount(expected));
    expect(draft.dealCandidate?.products).toHaveLength(expected);
  }
});
test("a rejected deal can be replaced the same day, up to nine drafts (3 slots x 3)", async () => {
  const world = await generationWorld();
  // Recently used products are excluded, so each replacement batch carries new product IDs.
  const fresh = (round: number) => qualifiedBatch({ products: [1, 2, 3].map(slot => product(String(round * 10 + slot), { salePrice: 20000 })) });
  for (let round = 1; round <= 9; round++) {
    await saveDealBatch(world.root, fresh(round));
    expect((await generateCandidate(world.ctx, world.request)).status).toBe("offered");
    const draft = (await world.store.read()).drafts.find(draft => draft.ownerReview?.rejection === undefined)!;
    const rejected = rejectReviewCandidate(draft, { contentHash: draft.ownerReview!.contentHash,
      ownerMessage: { source: "telegram-owner", reference: `reject-${round}`, text: "거절", at: new Date(NOW).toISOString(),
        userId: "555", chatId: "-123", threadId: 42,
        callback: { queryId: `reject-${round}`, previewMessageId: draft.ownerReview!.delivery!.messageId! } } });
    await world.store.lock();
    try { await world.store.save(rejected, draft); } finally { await world.store.unlock(); }
  }
  await saveDealBatch(world.root, fresh(10));
  expect(await generateCandidate(world.ctx, world.request)).toEqual({ status: "no_action", reason: "deal_daily_generated" });
});

test("finished deal generation waits up to one minute to save instead of discarding the render", async () => {
  const world = await generationWorld();
  await saveDealBatch(world.root, qualifiedBatch());
  let waiting = false, elapsed = 0, renders = 0;
  const store = { ...world.store, lock: async () => !waiting || elapsed >= 1500 ? world.store.lock() : false };
  const result = await generateCandidate({ ...world.ctx, store, sleep: async ms => { elapsed += ms; } },
    { ...world.request, generate: async (...args: Parameters<typeof world.request.generate>) => {
      renders++; const result = await world.request.generate(...args); waiting = true; return result;
    } });
  expect(result.status).toBe("offered");
  expect(renders).toBe(1);
  expect(elapsed).toBe(1500);
  expect((await world.store.read()).drafts).toHaveLength(1);
});

test("card-news generation logs bounded redacted diagnostics", async () => {
  const world = await generationWorld();
  await saveDealBatch(world.root, batch());
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    const error = new TypeError("https://private.invalid/token SECRET token=PRIVATE secret=SEALED cookie: CRUMB Bearer HIDDEN\n" + "x".repeat(400));
    const result = await generateCandidate(world.ctx, { kind: "card-news", backlog: 12, generate: async () => { throw error; } });
    expect(result.status).toBe("generation_failed");
    const logged = JSON.parse(String(stderr.mock.calls[0]![0]));
    expect(logged).toMatchObject({ event: "generation_error", stage: "card-news", name: "TypeError" });
    expect(logged.message.length).toBeLessThanOrEqual(200);
    for (const secret of ["private.invalid", "PRIVATE", "SEALED", "CRUMB", "HIDDEN", "\n"]) expect(logged.message).not.toContain(secret);
    expect(logged.message).toContain("[redacted]");
  } finally { stderr.mockRestore(); }
});
test.each([
  [new ReviewError("invalid_candidate"), { name: "ReviewError", message: "Private review failure: invalid_candidate" }],
  [new TypeError("SYNTHETIC_UNLABELED_SECRET " + "x".repeat(400)), { name: "TypeError", message: "Unrecognized error message omitted" }],
] as const)("unexpected deal failure survives request settlement with safe diagnostic %#", async (error, diagnostic) => {
  const { ctx, root, store, request, sent } = await generationWorld();
  const now = Date.parse("2026-11-15T19:12:00+09:00"), at = new Date(now).toISOString();
  await saveDealBatch(root, qualifiedBatch({ observedAt: at }));
  const runtime = { account: ACCOUNT, chatId: "-123", cardThreadId: 42, ownerUserIds: ["555"] };
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    const result = await processDealRequest({ dataDir: root, runtime, store, telegram: ctx.telegram, transport: ctx.transport,
      now: () => now, automaticDaily: true, generate: requestId =>
        generateCandidate({ ...ctx, now: () => new Date(now) }, { ...request, requestId, generate: async () => { throw error; } }) });
    expect(result).toEqual({ status: "generation_failed", kind: "photo", stage: "deal", reason: "deal_render_failed", diagnostic });
    expect(await dealRequests(root, runtime).read()).toEqual([{
      id: "deal-auto-2026-11-15-s3", at, claimedAt: at,
      status: "failed", reason: "deal_render_failed", diagnostic, detail: { step: "deal", elapsedMs: 0 },
    }]);
    expect(JSON.parse(String(stderr.mock.calls[0]![0]))).toEqual({ event: "generation_error", stage: "deal", ...diagnostic });
    expect(sent.join("")).not.toContain(diagnostic.message);
    expect((await readDealBatch(root, ACCOUNT.id))?.status).toBe("available");
  } finally { stderr.mockRestore(); }
});
test("missing, consumed and stale batches never render or publish", async () => {
  const world = await generationWorld();
  const request = { ...world.request, generate: async (): Promise<never> => { throw new Error("must not render"); } };
  expect(await generateCandidate(world.ctx, request)).toEqual({ status: "no_action", reason: "deal_source_unconfigured" });
  await saveDealBatch(world.root, batch(ACCOUNT.id, { observedAt: new Date(NOW - 6 * 3600000 - 1).toISOString() }));
  expect(await generateCandidate(world.ctx, request)).toEqual({ status: "no_action", reason: "deal_batch_stale" });
  await saveDealBatch(world.root, batch(ACCOUNT.id, { status: "consumed", draftId: "review-eunji-2026-11-15-abcdef123456" }));
  expect(await generateCandidate(world.ctx, request)).toEqual({ status: "no_action", reason: "deal_batch_consumed" });
});
test("a batch consumed before a failed draft save remains consumed and cannot replay", async () => {
  const world = await generationWorld();
  await saveDealBatch(world.root, qualifiedBatch());
  const request = { ...world.request, generate: async (...args: Parameters<typeof world.request.generate>) => {
    const rendered = await world.request.generate(...args);
    await writeFile(join(world.root, "review-assets"), "A real file blocks the required asset directory.");
    return rendered;
  } };
  expect((await generateCandidate(world.ctx, request)).status).toBe("generation_failed");
  expect((await readDealBatch(world.root, ACCOUNT.id))?.status).toBe("consumed");
  expect((await world.store.read()).drafts).toHaveLength(0);
  expect(await generateCandidate(world.ctx, world.request)).toEqual({ status: "no_action", reason: "deal_batch_consumed" });
});
test.each([false, true])("manual deals retain approval and planned deals offer rejection only: %s", async automaticDeals => {
  const world = await generationWorld();
  await saveDealBatch(world.root, qualifiedBatch());
  expect((await generateCandidate({ ...world.ctx, previewPlan: async () => ({ deal: automaticDeals }) },
    { ...world.request, requestId: automaticDeals ? "deal-auto-2026-11-15" : "deal-123" })).status).toBe("offered");
  const anchor = JSON.parse(world.sent[0]!);
  expect(anchor.reply_markup.inline_keyboard[0].map((button: { text: string }) => button.text))
    .toEqual(automaticDeals ? ["거절"] : ["승인", "거절"]);
  if (automaticDeals) {
    expect(anchor.text).toStartWith("[특가] 자동 게시를 기다려요");
    expect(anchor.text).toContain("하루 최대 3건");
    expect(anchor.text).toContain("20:00 KST");
  }
  expect(anchor.text).toContain("link.coupang.com");
  const draft = (await world.store.read()).drafts[0]!;
  expect(draft.ownerReview!.approval).toBeUndefined();
  expect("autoPublish" in draft).toBe(false);
});

test("slot-1 automatic deal preview shows 12:00 KST and 하루 최대 3건", async () => {
  const world = await generationWorld();
  await saveDealBatch(world.root, qualifiedBatch());
  expect((await generateCandidate({ ...world.ctx, previewPlan: async () => ({ deal: true }) },
    { ...world.request, requestId: "deal-auto-2026-11-15-s1" })).status).toBe("offered");
  const anchor = JSON.parse(world.sent[0]!);
  expect(anchor.text).toContain("12:00 KST");
  expect(anchor.text).toContain("하루 최대 3건");
});
test("owner deal previews say immediate publication and retain rejection and the Partners disclosure", async () => {
  const world = await generationWorld();
  await saveDealBatch(world.root, qualifiedBatch());
  expect((await generateCandidate({ ...world.ctx, previewPlan: async () => ({ deal: true }) },
    { ...world.request, requestId: "deal-owner-2026-11-15-1" })).status).toBe("offered");
  const anchor = JSON.parse(world.sent[0]!);
  expect(anchor.reply_markup.inline_keyboard[0].map((button: { text: string }) => button.text)).toEqual(["거절"]);
  expect(anchor.text).toContain("바로 자동 게시");
  expect(anchor.text).not.toContain("17:00-01:00");
  expect(anchor.text).toContain("광고 · 상품 123 20000원 (로켓배송 · 무료배송) 떴어.");
  const draft = (await world.store.read()).drafts[0]!;
  expect(draft.ownerReview!.approval).toBeUndefined();
  expect("autoPublish" in draft).toBe(false);
});

test("slot-2 automatic deal preview shows 16:00 KST and 하루 최대 3건", async () => {
  const world = await generationWorld();
  await saveDealBatch(world.root, qualifiedBatch());
  expect((await generateCandidate({ ...world.ctx, previewPlan: async () => ({ deal: true }) },
    { ...world.request, requestId: "deal-auto-2026-11-15-s2" })).status).toBe("offered");
  const anchor = JSON.parse(world.sent[0]!);
  expect(anchor.text).toContain("16:00 KST");
  expect(anchor.text).toContain("하루 최대 3건");
});

test.each([[17, "focus", "222"], [18, "standard", "111"]] as const)(
  "a verified slot-two batch keeps its arm through render, locked selection and preview on Dec %d", async (day, priorityArm, expected) => {
    const world = await generationWorld();
    const date = `2026-12-${day}`, observedAt = new Date(`${date}T15:07:00+09:00`).toISOString();
    const products = [
      product("111", { observedAt, name: "스텐 프라이팬", communityHot: true, salePrice: 23000 }),
      product("222", { observedAt, name: "크리넥스 화장지 30롤", salePrice: 21000 }),
    ];
    await saveDealBatch(world.root, batch(ACCOUNT.id, { batchId: `deal-${date}-3`, observedAt, priorityArm, products }));
    const ctx = { ...world.ctx, now: () => new Date(`${date}T15:10:00+09:00`), previewPlan: async () => ({ deal: true }) };
    expect((await generateCandidate(ctx, { ...world.request, requestId: `deal-auto-${date}-s2` })).status).toBe("offered");
    const draft = (await world.store.read()).drafts[0]!;
    expect(draft.dealCandidate).toMatchObject({ priorityArm, products: [{ productId: expected }] });
    expect((await readDealBatch(world.root, ACCOUNT.id))?.priorityArm).toBe(priorityArm);
    expect(ownerReviewValid(draft)).toBe(true);
    expect(ownerReviewValid({ ...draft, dealCandidate: { ...draft.dealCandidate, priorityArm: undefined } })).toBe(false);
    expect(JSON.parse(world.sent[0]!).text).toContain(draft.dealCandidate!.pinnedReply!);
  });

test("each caption product line states Coupang's price, delivery and the exact option's unit price, never the community", () => {
  const products = [
    product("123", { name: "유정임 나박김치, 1.5kg, 5개", productUrl: "https://www.coupang.com/vp/products/123?itemId=100" }),
    product("456", { name: "물티슈, 2개", source: "goldbox", community: undefined, isRocket: false, isFreeShipping: false }),
    // Collected before 2026-12-10: its Lowchart saving is not restated, and "6개, 1.2kg" names no single unit.
    legacyProduct("789", { name: "감귤, 6개", optionName: "감귤, 6개, 1.2kg", productUrl: "https://www.coupang.com/vp/products/789?itemId=100" }),
  ];
  const copy = dealCopy(products, "deal-2026-11-15-1");
  const lines = copy.caption.split("\n");
  // The short 광고 label opens the first line with the lead offer, unit price and bundle count; no community is named.
  expect(lines[0]).toBe("광고 · 유정임 나박김치 1.5kg × 5개 10000원 (1.5kg당 2000원) 외 2개 떴어.");
  // The link pointer sits on the second line, above Threads' fold, and no affiliate URL enters the main body.
  expect(lines[1]).toBe("고정댓글 1번 링크에서 지금 가격을 확인해 봐.");
  expect(lines[2]).toBe("");
  expect(copy.caption).not.toContain("link.coupang.com");
  expect(DEAL_CLOSING_QUESTIONS[3]).toContain(lines.at(-2)!);
  expect(lines.at(-1)).toBe("다른 상품 링크도 고정댓글에 같은 번호로 모아뒀어.");
  expect(lines.slice(3, 11)).toEqual([
    "1. 유정임 나박김치 1.5kg × 5개", "10000원 · 로켓배송 · 무료배송 · 1.5kg당 2000원", "",
    "2. 물티슈 2개", "10000원 · 개당 5000원", "",
    "3. 감귤", "10000원",
  ]);
  expect(copy.caption).not.toMatch(/평균|절약|최저|%|뽐뿌|커뮤니티|골드박스/u);
  // Without the disclosure sentence the caption carries no comma at all.
  expect(copy.caption).not.toContain(",");
  expect([...copy.caption].length).toBeLessThanOrEqual(500);
});

test("captions always keep the pinned-reply-only form even when affiliate links are long", () => {
  const long = "https://link.coupang.com/a/" + "a".repeat(300);
  const copy = dealCopy([product("123", { affiliateUrl: long }), product("456"), product("789")], "deal-2026-11-15-1");
  expect(copy.caption).not.toContain(long);
  expect(copy.caption.split("\n")[1]).toBe("고정댓글 1번 링크에서 지금 가격을 확인해 봐.");
  expect(copy.caption.length).toBeLessThanOrEqual(500);
});

test("the KST candidate day binds its headline, first product slide and first affiliate link to the same product", async () => {
  const world = await generationWorld();
  const at = new Date("2026-12-01T15:01:00Z");
  const observedAt = new Date(at.getTime() - 120_000).toISOString();
  // Coupang's row names the option; the bulk 12-piece pack ranks first.
  const hero = product("123", { observedAt, name: "크리넥스 키친타월 12p, 264g, 1개", salePrice: 24000,
    productUrl: "https://www.coupang.com/vp/products/123?itemId=100" });
  const regular = product("456", { observedAt, salePrice: 20000 });
  // An owner request can use a recent batch collected before KST midnight.
  await saveDealBatch(world.root, batch(ACCOUNT.id, { batchId: "deal-2026-12-01-1", products: [regular, hero],
    observedAt }));
  let firstProductSlide: string | undefined;
  const result = await generateCandidate({ ...world.ctx, now: () => at }, { ...world.request,
    generate: (products, batchId, candidateAt) => generateDealCard(products, batchId, candidateAt, "fixture-font",
      undefined, undefined, { photo: async () => syntheticBackground(0),
        render: async copy => {
          firstProductSlide = copy.slides[1]?.title;
          return copy.slides.map((_, i) => syntheticBackground(i));
        } }) });
  expect(result.status).toBe("offered");
  expect(firstProductSlide).toBe("크리넥스 키친타월 12개");
  const saved = (await world.store.read()).drafts[0]!;
  expect(saved.dealCandidate?.headlineVariant).toBe("B");
  const first = saved.main.split("\n")[0]!;
  expect(first).toBe("광고 · 크리넥스 키친타월 12개 24000원. 개당 2000원.");
  expect(saved.dealCandidate?.products.map(p => p.affiliateUrl)).toEqual([hero.affiliateUrl]);
  expect(JSON.parse(world.sent[0]!).text).toContain(first);
});
