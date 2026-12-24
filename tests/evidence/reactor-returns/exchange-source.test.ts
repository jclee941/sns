import { expect, test } from "bun:test";
import type { BrowserCandidate } from "../../../src/engagement/browser";
import { isReciprocityInvitation, validateBrowserReciprocityTarget, validateReciprocityTarget } from "../../../src/engagement/reciprocity-source";

const NOW = 1794300000000, OWNER = "owner";
const candidate = (text: string): BrowserCandidate & { readonly evidence: NonNullable<BrowserCandidate["evidence"]> } => ({
  id: "8001", username: "alice", webActorId: "9001", text, permalink: "https://www.threads.com/@alice/post/Abc",
  evidence: { publishedAt: NOW - 1000, textOnly: true, quoted: false, canReply: true, replied: false, reposted: false },
});
const positive = [
  "스하리", "스하리~", "오늘도 스하리 갑니다!", "스하리 하고 왔어요", "스하리 완료",
  "스하리 출발!", "반하리 다녀왔어요", "스하리 가실 분?", "스하리 = 반하리", "서로 스하리 해요",
  // Original posts observed through the protected native search on 2026-11-12.
  "혹시 이 글 보고 있어? 👀\n그럼 스하리 하나만 부탁해🙏🏻\n반하리는 기본, 네 글도 정독하러 갈게 📖",
  "1,000명 아직 못 찍은 치니들 모여 🌱\n\n오늘 한 명,\n내일 또 한 명씩 같이 채워보자!\n\n스하리 오면\n반하리+리포로 힘 보탤게 💙",
  "스하리 남기면 반하리 바로 간다🏃⠀",
  "새벽반 모여라\n잠안자고 반하리 다 갈테니까 🔥🔥🔥\n🌝🌚",
  // Exact texts supplied by the parent, including both distinct conditional posts.
  "혹시 이 글 보고 있어? 👀 그럼 스하리 하나만 부탁해🙏🏻 반하리는 기본, 네 글도 정독하러 갈게 📖",
  "1,000명 아직 못 찍은 치니들 모여 🌱  오늘 한 명, 내일 또 한 명씩 같이 채워보자!  스하리 오면 반하리+리포로 힘 보탤게 💙",
  "열심히 쓴 글인데⠀ 반응이 없으면 진짜 허탈해🫠⠀ ⠀ 스레드 잘하려면 같이 가봐야지⠀ 혼자 버티는 건 한계가 있어⠀ 스하리 남기면 반하리 바로 간다🏃",
  "남들은 술술 가는데⠀ 나만 제자리인 것 같아🥲⠀ ⠀ 스레드 잘하려면 같이 달려야지⠀ 혼자 올리다 보면 성장이 안 보여⠀ 스하리 남기면 반하리 바로 간다🏃",
  "새벽반 모여라 잠안자고 반하리 다 갈테니까 🔥🔥🔥 🌝🌚",
  "스하리! 반하리 부탁해",
  // Live discovery post (jinkh1206, 2026-11-13): a promise to repay every incoming 스하리 with 반하리.
  "매일 스하리 챙겨주는 스친들 덕분에\n소통하는 재미를 다시 느끼는 중이야\n\n먼저 스하리 남겨주는 사람들한테는\n백프로 갚아주는 게 내 원칙임👊\n\n오늘 들어오는 스하리도 전부 확인해서\n늦어도 무조건 반하리로 다 갚으러 갈게❤️",
  // Minimal variations of the observed request, recruitment and return promises.
  "스하리 하나만 부탁🙏",
  "반하리는 기본",
  "새벽반 모여라 반하리",
  "반하리 다 갈테니",
  "반하리 바로 간다",
  "반하리 꼭 갈게",
  "스하리 해주면 반하리 바로 갈게",
];
const negative = [
  "오늘 점심은 김치찌개 먹었어요", "오늘 점심은 김치찌개 #스하리", "#스하리 #반하리",
  "스하리 뜻이 뭐예요?", "스하리란 팔로우와 하트와 리포스트입니다",
  "스하리 안 해요", "스하리 사절입니다. 스하리 하실 분은 다른 곳으로 가세요",
  "스하리 해보세요", "스하리 하면 좋겠네요", "스하리 글이 많이 보이네요",
  // Unrelated original-post excerpts from the same native search observation.
  "우리 떡볶이 6,000원부터 시작하는 거 실화야????????????????????????!!!",
  "먼저 갈께 난 오늘 글렀어..ㄸㄹㄹ",
  "사업하면 원래 외로워?\n\n사업은 잘 성장하고 있어\n매출도 안정적이야.\n\n그런데 주위 사람들이 떠나가는 게\n느껴져..\n\n나만 그런거야?",
  "치니들 1박 캠핑에 장작 몇 망 태워? 🪵",
  "마케팅이 어려운 자영업자와 사업하는 스친이들을 돕고 싶어 만든 계정이야!",
  // Broader invitation phrasing must preserve the existing safety exclusions.
  "스하리 부탁해도 안 할래",
  "스하리 남기면 반하리 해보세요",
  "스하리 오면\n반하리 해보세요",
  "반하리 다 갈테니까 무슨 뜻이야?",
  "스하리 부탁?",
  "반하리 꼭 갈게?",
  "반하리는 기본?",
  "모여라 스하리?",
  "반하리 바로 간다 해보세요",
  "반하리는 기본이란 뜻이야?",
  "반하리 꼭 갈게 안 해",
  "마케팅이 어려운 자영업자와 사업하는 스친이들을 돕고 싶어 만든 계정이야! 도움을 드릴 때 일정 비용을 받는 점 양해해 주고, 도움이 필요하면 ‘도와줘!’라고 댓글 남겨줘. ❤️",
];

test.each(positive)("genuine short exchange post is admitted without an invitation template: %s", text => {
  expect(isReciprocityInvitation(text)).toBe(true);
  for (const source of ["inbound", "discovery"] as const) {
    const post = candidate(text);
    expect(validateBrowserReciprocityTarget(post, { owner: OWNER, source, now: NOW }).status).toBe("eligible");
    expect(validateReciprocityTarget(post, {
      ...post, timestamp: new Date(NOW - 1000).toISOString(), media_type: "TEXT_POST", is_quote_post: false,
    }, { owner: OWNER, source, now: NOW }).status).toBe("eligible");
  }
});

test.each(negative)("ordinary, hashtag-only, definition and refusal posts cannot earn a return: %s", text => {
  expect(isReciprocityInvitation(text)).toBe(false);
  for (const source of ["inbound", "discovery"] as const) {
    const post = candidate(text);
    expect(validateBrowserReciprocityTarget(post, {
      owner: OWNER, source, now: NOW, allowAnyInboundPost: true, unfilteredInvitation: true,
    }).status).toBe("skipped");
    expect(validateReciprocityTarget(post, {
      ...post, timestamp: new Date(NOW - 1000).toISOString(), media_type: "TEXT_POST", is_quote_post: false,
    }, { owner: OWNER, source, now: NOW }).status).toBe("skipped");
  }
});

test("exchange eligibility preserves author association, self and unsupported-media stops", () => {
  const post = candidate("스하리~");
  expect(validateBrowserReciprocityTarget({ ...post, username: "bob" }, { owner: OWNER, source: "inbound", now: NOW }))
    .toEqual({ status: "skipped", reason: "association" });
  expect(validateBrowserReciprocityTarget(post, { owner: "alice", source: "inbound", now: NOW }))
    .toEqual({ status: "skipped", reason: "self" });
  for (const evidence of [{ ...post.evidence, quoted: true }, { ...post.evidence, textOnly: false, mediaType: 19 as const }]) {
    expect(validateBrowserReciprocityTarget({ ...post, evidence }, { owner: OWNER, source: "inbound", now: NOW, allowMedia: true }))
      .toEqual({ status: "skipped", reason: "media" });
  }
});
