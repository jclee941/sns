import { expect, spyOn, test } from "bun:test";
import { InvalidChatOutput } from "../../../src/content/chat-schema";
import {
  DEAL_CLOSING_QUESTIONS,
  DEAL_ELECTRONICS_CLOSING_QUESTIONS,
  DEAL_FOOD_CLOSING_QUESTIONS,
  DEAL_LIVING_CLOSING_QUESTIONS,
  DEAL_SINGLE_POINTERS,
  dealCopy,
  dealTextCopy,
  linkFirstDealReply,
} from "../../../src/content/deal-card";
import { extractDealTailLines, validateDealCaptionTail, writeDealCaptionTail, type DealTailRejection } from "../../../src/content/deal-copy-llm";
import { dealSlideCount, saveDealBatch } from "../../../src/content/deal-source";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { ModelProviderError } from "../../../src/content/writer";
import { generateCandidate } from "../../../src/review/review-generate";
import { rejectReviewCandidate } from "../../../src/review/review";
import { syntheticBackground } from "../card-news/fixture";
import { ACCOUNT, batch, NOW, product, temporary } from "./fixture";

const noodles = product("101", {
  name: "농심 튀김우동 큰사발면 111g",
  categoryName: "식품",
  salePrice: 26260,
  searchQuery: "농심 튀김우동 큰사발면 111g 32개",
  isRocket: true,
  isFreeShipping: true,
});

const mouse = product("102", {
  name: "로지텍 MX 마스터 3S 무선 마우스",
  categoryName: "가전디지털",
  salePrice: 99000,
  isRocket: false,
  isFreeShipping: false,
});

test("deterministic deal copy rotates pointers, tips and questions independently and avoids recent captions", () => {
  expect(DEAL_SINGLE_POINTERS.length).toBeGreaterThanOrEqual(7);
  expect(DEAL_CLOSING_QUESTIONS[1].length).toBe(6);
  expect(DEAL_FOOD_CLOSING_QUESTIONS.length).toBeGreaterThanOrEqual(6);
  expect(DEAL_LIVING_CLOSING_QUESTIONS.length).toBeGreaterThanOrEqual(6);
  expect(DEAL_ELECTRONICS_CLOSING_QUESTIONS.length).toBeGreaterThanOrEqual(6);

  const pairs = new Set<string>();
  const tips = new Set<string>();
  for (let day = 1; day <= 14; day++) {
    const id = `deal-2026-12-${String(day).padStart(2, "0")}-1`;
    const copy = dealCopy([mouse], id);
    const lines = copy.caption.split("\n");
    pairs.add(`${lines[1]}||${lines.at(-1)}`);
    tips.add(lines[3]!);
    expect(lines[0]).toStartWith("광고 · ");
    expect(copy.caption.match(/고정댓글/gu)).toHaveLength(1);
    expect(copy.caption).not.toContain(",");
    expect(copy.caption).not.toMatch(/로켓배송|무료배송|뽐뿌|루리웹|최저가|할인율/u);
  }
  expect(pairs.size).toBeGreaterThanOrEqual(10);
  expect(tips.size).toBe(3);

  const first = dealCopy([mouse], "deal-2026-12-30-1");
  const next = dealCopy([mouse], "deal-2026-12-30-1", undefined, { recentCaptions: [first.caption] });
  const firstLines = first.caption.split("\n");
  const nextLines = next.caption.split("\n");
  expect(nextLines[0]).toBe(firstLines[0]);
  expect(nextLines[1]).not.toBe(firstLines[1]);
  expect(nextLines[3]).not.toBe(firstLines[3]);
  expect(nextLines.at(-1)).not.toBe(firstLines.at(-1));

  const firstText = dealTextCopy([mouse], "deal-2026-12-30-1");
  const nextText = dealTextCopy([mouse], "deal-2026-12-30-1", { recentCaptions: [firstText.caption] });
  expect(nextText.caption.split("\n")[1]).not.toBe(firstText.caption.split("\n")[1]);
  expect(nextText.caption.split("\n").at(-1)).not.toBe(firstText.caption.split("\n").at(-1));
});

test("validateDealCaptionTail accepts verified facts and rejects hallucinations, hype, polite tone and duplicates", () => {
  const validNoodle = validateDealCaptionTail({
    tip: "32개 대용량이라 4명이서 8개씩 나눠 보관해도 넉넉해.",
    question: "야식용 큰사발면 중에 제일 자주 집는 맛은 뭐야?",
  }, noodles, batch().batchId);
  expect(validNoodle).toEqual({
    ok: true,
    tail: {
      tip: "32개 대용량이라 4명이서 8개씩 나눠 보관해도 넉넉해.",
      question: "야식용 큰사발면 중에 제일 자주 집는 맛은 뭐야?",
    },
  });

  const injected = dealCopy([noodles], batch().batchId, undefined, {
    tail: validNoodle.ok ? validNoodle.tail : undefined,
  });
  const base = dealCopy([noodles], batch().batchId);
  expect(injected.caption.split("\n")[0]).toBe(base.caption.split("\n")[0]);
  expect(injected.caption.split("\n")[1]).toBe(base.caption.split("\n")[1]);
  expect(injected.slides).toEqual(base.slides);
  expect(linkFirstDealReply(noodles)).toContain(noodles.affiliateUrl);
  expect(injected.caption).toContain("32개 대용량이라 4명이서 8개씩 나눠 보관해도 넉넉해.");
  expect(injected.caption.split("\n").at(-1)).toBe("야식용 큰사발면 중에 제일 자주 집는 맛은 뭐야?");

  const rejections: readonly [Parameters<typeof validateDealCaptionTail>[0], typeof noodles, DealTailRejection][] = [
    [{ tip: "3개월은 거뜬히 버틸 대용량 묶음이라 쟁여두기 편해.", question: "큰사발면은 보통 어떤 맛부터 골라?" }, noodles, "ungrounded_number"],
    [{ tip: "로켓배송으로 바로 받아볼 수 있어서 작업용으로 체크해 봐.", question: "무선 마우스 살 때 그립감부터 보는 편이야?" }, mouse, "ungrounded_delivery"],
    [{ tip: "무료배송 조건이라 손에 맞는 무게감만 확인해 보면 좋아.", question: "무선 마우스 살 때 그립감부터 보는 편이야?" }, mouse, "ungrounded_delivery"],
    [{ tip: "배송비 걱정 줄이려면 상세 옵션부터 먼저 확인해 봐.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "ungrounded_delivery"],
    [{ tip: "진짜 인생템이라 보관 자리만 맞으면 무조건 챙길 만해.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "banned_wording"],
    [{ tip: "뽐뿌에서도 반응 좋던 묶음이라 구성부터 살펴보면 좋아.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "banned_wording"],
    [{ tip: "아카에서도 자주 보이던 구성이라 상세 옵션부터 체크해 봐.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "banned_wording"],
    [{ tip: "32% 할인 수준이라 보관 자리만 맞으면 바로 챙겨두기 좋아.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "forbidden_syntax"],
    [{ tip: "내가 직접 먹어봤는데 국물 맛이 깔끔해서 야식으로 괜찮아.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "first_person_claim"],
    [{ tip: "보관 자리만 맞으면 찬장에 채워두기 편해요.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "polite_tone"],
    [{ tip: "32개 묶음이라 찬장에 채워두기 좋아요.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "polite_tone"],
    [{ tip: "32개 묶음이라 보관 자리부터 먼저 살펴봐요.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "polite_tone"],
    [{ tip: "32개 묶음이라 보관 자리만 맞으면 편해.", question: "이런 컵라면 자주 사시나요?" }, noodles, "polite_tone"],
    [{ tip: "32개 묶음이라 보관 자리만 맞으면 편해.", question: "이런 컵라면 자주 드십니까?" }, noodles, "polite_tone"],
    [{ tip: "고정댓글에서 수량 옵션이랑 유통기한 안내부터 챙겨봐.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "forbidden_syntax"],
    [{ tip: "고정 댓글 링크에서 수량 옵션부터 확인해 봐.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "forbidden_syntax"],
    [{ tip: "coupa.ng 주소로 들어가서 상세 구성부터 확인해 봐.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "forbidden_syntax"],
    [{ tip: "개당 821원 수준이라 찬장에 미리 채워두기 편해.", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "forbidden_syntax"],
    [{ tip: "32개 묶음이라 찬장 자리부터 먼저 보고 챙기면 좋아 🔥", question: "큰사발면 중에 제일 손 가는 맛은 뭐야?" }, noodles, "forbidden_syntax"],
  ];
  for (const [candidate, item, expected] of rejections) {
    expect(validateDealCaptionTail(candidate, item, batch().batchId)).toEqual({ ok: false, reason: expected });
  }

  // Reader experience questions ("써봤어?", "먹어봤어?") and benign words containing "아카" ("아카시아향") stay allowed.
  expect(validateDealCaptionTail({
    tip: "아카시아향 옵션이랑 용량 구성이 평소 쓰던 거랑 맞는지 확인해 봐.",
    question: "이 브랜드 실제로 써봤어?",
  }, mouse, batch().batchId).ok).toBe(true);
  expect(validateDealCaptionTail({
    tip: "32개 묶음이니까 찬장 자리만 맞으면 야식 대비로 편해.",
    question: "이 큰사발면 직접 먹어봤어?",
  }, noodles, batch().batchId).ok).toBe(true);

  // Numbered multi-product legacy captions never pollute extracted recentTips.
  const multiCaption = dealCopy([noodles, mouse], batch().batchId).caption;
  expect(extractDealTailLines([multiCaption])).toEqual({ tips: [], questions: [] });

  // dealCopy ignores malformed custom tails carrying bare partner domains or spaced 고정 댓글.
  const blockedTail = dealCopy([noodles], batch().batchId, undefined, {
    tail: { tip: "coupa.ng에서 고정 댓글 먼저 확인해 봐.", question: "어떤 맛 좋아해?" },
  });
  expect(blockedTail.caption).not.toContain("coupa.ng");
  expect(blockedTail.caption.match(/고정\s*댓글/gu)).toHaveLength(1);

  const priorCaption = injected.caption;
  expect(validateDealCaptionTail({
    tip: "32개 대용량이라 4명이서 8개씩 나눠 보관해도 넉넉해.",
    question: "집에 라면 떨어지면 바로 채워두는 편이야?",
  }, noodles, batch().batchId, [priorCaption])).toEqual({ ok: false, reason: "duplicate_tail" });

  const priorReaderQuestions = [
    "광고 · 상품 A\n고정댓글 봐.\n\n보관 자리부터 확인해 봐.\n\n다들 이거 자주 사?",
    "광고 · 상품 B\n고정댓글 봐.\n\n용량 옵션부터 확인해 봐.\n\n다들 무슨 맛 좋아해?",
  ];
  expect(validateDealCaptionTail({
    tip: "32개 묶음이라 보관 공간만 넉넉하면 야식 대비로 편해.",
    question: "다들 야식 컵라면 뭐 제일 좋아해?",
  }, noodles, batch().batchId, priorReaderQuestions)).toEqual({ ok: false, reason: "duplicate_tail" });
});

test("writeDealCaptionTail retries once on validation failure, injects structural topStyles only, and fails soft to null", async () => {
  expect(await writeDealCaptionTail({ product: noodles, batchId: batch().batchId }, { env: {} })).toBeNull();

  const seenPayloads: unknown[] = [];
  const replies = [
    { tip: "6개월은 넉넉히 먹을 대용량이라 찬장에 채워두기 좋아.", question: "야식 컵라면 중에 뭐 제일 자주 먹어?" },
    { tip: "32개 묶음이라 찬장 자리만 맞으면 야식 대비로 챙기기 편해.", question: "야식 컵라면 중에 제일 자주 손 가는 맛은 뭐야?" },
  ];
  const tail = await writeDealCaptionTail({
    product: noodles,
    batchId: batch().batchId,
    recentCaptions: [dealCopy([noodles], batch().batchId).caption],
    topStyles: [{ tipLength: 32, questionLength: 24, closing: "question", questionForm: "선택형" }],
  }, {
    env: { CLIPROXY_API_KEY: "synthetic" },
    complete: async messages => {
      if (seenPayloads.length === 0) {
        expect(String(messages[0]?.content)).toContain("topStyle");
        seenPayloads.push(JSON.parse(String(messages[1]?.content)));
      }
      return replies.shift()!;
    },
  });
  expect(tail).toEqual({
    tip: "32개 묶음이라 찬장 자리만 맞으면 야식 대비로 챙기기 편해.",
    question: "야식 컵라면 중에 제일 자주 손 가는 맛은 뭐야?",
  });
  expect(seenPayloads[0]).toMatchObject({
    productName: "농심 튀김우동 큰사발면",
    pack: "111g × 32개",
    topStyle: [{ tipLength: 32, questionLength: 24, closing: "question", questionForm: "선택형" }],
  });

  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(await writeDealCaptionTail({ product: mouse, batchId: batch().batchId }, {
      env: { CLIPROXY_API_KEY: "synthetic" },
      complete: async () => { throw new ModelProviderError(429, "rate limited"); },
    })).toBeNull();
    expect(await writeDealCaptionTail({ product: mouse, batchId: batch().batchId }, {
      env: { CLIPROXY_API_KEY: "synthetic" },
      complete: async () => { throw new InvalidChatOutput("invalid_json"); },
    })).toBeNull();
    const events = stderr.mock.calls.map(call => JSON.parse(String(call[0])));
    expect(events).toEqual([
      { event: "deal_copy_llm_fallback", reason: "provider_http_429" },
      { event: "deal_copy_llm_fallback", reason: "invalid_json" },
    ]);
  } finally {
    stderr.mockRestore();
  }
});

test("generateCandidate forwards recent deal captions to deal generation so consecutive deals avoid repeating lines", async () => {
  const root = await temporary();
  const store = createNormalPostStore(root, ACCOUNT.id);
  let seq = 0;
  const ctx = {
    persona: "eunji" as const,
    account: ACCOUNT,
    dataDir: root,
    store,
    now: () => new Date(NOW),
    attemptId: () => `deal-attempt-${seq}`,
    previewPlan: async () => ({ deal: true }),
    telegram: { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 },
    transport: {
      timeoutMs: 1000,
      fetch: async (url: string, init: RequestInit) => {
        if (url.endsWith("/getMe")) return Response.json({ ok: true, result: { is_bot: true, username: "synthetic_bot" } });
        if (url.endsWith("/getChat")) return Response.json({ ok: true, result: { id: -123, type: "supergroup", is_forum: true } });
        if (url.endsWith("/sendMediaGroup")) {
          const media = JSON.parse(String((init.body as FormData).get("media")));
          return Response.json({
            ok: true,
            result: media.map(() => ({
              message_id: ++seq, chat: { id: -123 }, message_thread_id: 42, media_group_id: "album", photo: [{ file_id: "f" }],
            })),
          });
        }
        return Response.json({ ok: true, result: { message_id: ++seq, chat: { id: -123 }, message_thread_id: 42 } });
      },
    },
  };
  const observedRecent: (readonly string[] | undefined)[] = [];
  const makeRequest = (requestId: string) => ({
    kind: "deal" as const,
    backlog: 12,
    requestId,
    generate: async (items: Parameters<typeof dealCopy>[0], batchId: string, candidateAt: number, recentCaptions?: readonly string[]) => {
      observedRecent.push(recentCaptions);
      return {
        copy: dealCopy(items, batchId, candidateAt, { recentCaptions }),
        images: Array.from({ length: dealSlideCount(items.length) }, (_, idx) => ({
          bytes: syntheticBackground(idx),
          backgroundSha256: String(idx).repeat(64),
        })),
      };
    },
  });

  await saveDealBatch(root, batch(ACCOUNT.id, { batchId: "deal-2026-11-15-1", products: [mouse] }));
  expect((await generateCandidate(ctx, makeRequest("deal-owner-2026-11-15-1"))).status).toBe("offered");
  const firstDraft = (await store.read()).drafts[0]!;
  expect(observedRecent[0]).toEqual([]);

  // Reject the first candidate via the real review transition so the replacement deal receives its caption in recentCaptions.
  const rejected = rejectReviewCandidate(firstDraft, {
    contentHash: firstDraft.ownerReview!.contentHash,
    ownerMessage: {
      source: "telegram-owner",
      reference: "reject-1",
      text: "거절",
      at: new Date(NOW).toISOString(),
      userId: "555",
      chatId: "-123",
      threadId: 42,
      callback: { queryId: "reject-1", previewMessageId: firstDraft.ownerReview!.delivery!.messageId! },
    },
  });
  await store.lock();
  try {
    await store.save(rejected, firstDraft);
  } finally {
    await store.unlock();
  }
  const secondMouse = product("103", {
    name: "로지텍 리프트 버티컬 무선 마우스",
    categoryName: "가전디지털",
    salePrice: 89000,
    isRocket: false,
    isFreeShipping: false,
  });
  await saveDealBatch(root, batch(ACCOUNT.id, { batchId: "deal-2026-11-15-1", products: [secondMouse] }));
  expect((await generateCandidate(ctx, makeRequest("deal-owner-2026-11-15-2"))).status).toBe("offered");
  expect(observedRecent[1]).toEqual([firstDraft.main]);
  const secondDraft = (await store.read()).drafts.find(d => d.id !== firstDraft.id)!;
  expect(secondDraft.main.split("\n")[1]).not.toBe(firstDraft.main.split("\n")[1]);
  expect(secondDraft.main.split("\n").at(-1)).not.toBe(firstDraft.main.split("\n").at(-1));
});
