import { describe, expect, test } from "bun:test";
import {
  formatNoticeToSlackPayload,
  formatStructuredNoticeToSlack,
  isReviewMessageIdForChat,
  isSlackChannelId,
  isSlackTs,
  isSlackUserId,
  keyboardToSlackBlocks,
  mrkdwnSectionBlocks,
  plainToSlackMrkdwn,
  replaceStatusInBlocks,
  SLACK_APP_TOKEN,
  SLACK_BOT_TOKEN,
  statusBadgeMrkdwn,
  statusContextBlocks,
  telegramHtmlToSlackMrkdwn,
} from "../../../src/review/slack-format";
import {
  formatActivityDigestSlackPayload,
  formatKoreanCounts,
  formatPerformanceSlackPayload,
} from "../../../src/reporting/report-slack-blocks";

describe("slack-format validators", () => {
  test("validates bot tokens, app tokens, channels, users, timestamps, and provider message IDs", () => {
    expect(SLACK_BOT_TOKEN.test(["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuv"].join("-"))).toBe(true);
    expect(SLACK_BOT_TOKEN.test(["xapp", "1234567890", "1234567890", "abcdefghijklmnopqrstuv"].join("-"))).toBe(false);
    expect(SLACK_APP_TOKEN.test(["xapp", "1", "A0123456789", "1234567890123", "abcdef1234567890abcdef"].join("-"))).toBe(true);
    expect(SLACK_APP_TOKEN.test(["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuv"].join("-"))).toBe(false);

    expect(isSlackChannelId("C0123456789")).toBe(true);
    expect(isSlackChannelId("G0123456789")).toBe(true);
    expect(isSlackChannelId("D0123456789")).toBe(false);
    expect(isSlackChannelId("-1001234567890")).toBe(false);

    expect(isSlackUserId("U0123456789")).toBe(true);
    expect(isSlackUserId("W0123456789")).toBe(true);
    expect(isSlackUserId("1001")).toBe(false);

    expect(isSlackTs("1793100000.123456")).toBe(true);
    expect(isSlackTs("1793100000.12345")).toBe(false);
    expect(isSlackTs(12345)).toBe(false);

    expect(isReviewMessageIdForChat("C0123456789", "1793100000.123456")).toBe(true);
    expect(isReviewMessageIdForChat("C0123456789", 42)).toBe(false);
    expect(isReviewMessageIdForChat("-1001234567890", 42)).toBe(true);
    expect(isReviewMessageIdForChat("-1001234567890", "1793100000.123456")).toBe(false);
  });
});

describe("slack-format conversion and Block Kit", () => {
  test("escapes plain text without breaking entity safety", () => {
    expect(plainToSlackMrkdwn("A & B <tag> > done")).toBe("A &amp; B &lt;tag&gt; &gt; done");
  });

  test("converts Telegram HTML subsets into Slack mrkdwn links, formatting, and decoded entities", () => {
    const html = [
      `<b>은지</b> · <em>일상글</em>`,
      `<code>code-123</code> &quot;테스트&quot; &#39;ok&#39;`,
      `<a href="https://threads.com/@eunji/post/abc?x=1&amp;y=2|z"><b>원문 | 보기</b></a>`,
    ].join("\n");
    const mrkdwn = telegramHtmlToSlackMrkdwn(html);
    expect(mrkdwn).toBe([
      `*은지* · _일상글_`,
      "`code-123` \"테스트\" 'ok'",
      `<https://threads.com/@eunji/post/abc?x=1&amp;y=2%7Cz|원문 ｜ 보기>`,
    ].join("\n"));
  });

  test("chunks long text into multiple section blocks under Slack 3000-character limit", () => {
    const longParagraph = "가".repeat(3100);
    const secondParagraph = "나".repeat(2800);
    const blocks = mrkdwnSectionBlocks(`${secondParagraph}\n\n${longParagraph}`);
    expect(blocks.length).toBe(3);
    for (const block of blocks) {
      expect(block.type).toBe("section");
      if (block.type === "section" && block.text !== undefined) {
        expect([...block.text.text].length).toBeLessThanOrEqual(2900);
      }
    }
  });

  test("maps approve/reject keyboards and status labels to actions and context blocks", () => {
    const blocks = keyboardToSlackBlocks("미리보기 본문", {
      inline_keyboard: [
        [
          { text: "승인", callback_data: "a:id:hash" },
          { text: "거절", callback_data: "r:id:hash" },
        ],
        [{ text: "승인됨 · 게시 대기", callback_data: "s:id:hash" }],
      ],
    });
    expect(blocks[0]).toEqual({ type: "section", text: { type: "mrkdwn", text: "미리보기 본문" } });
    expect(blocks[1]).toEqual({
      type: "actions",
      elements: [
        {
          type: "button",
          text: { type: "plain_text", text: "승인", emoji: true },
          action_id: "a:id:hash",
          value: "a:id:hash",
          style: "primary",
        },
        {
          type: "button",
          text: { type: "plain_text", text: "거절", emoji: true },
          action_id: "r:id:hash",
          value: "r:id:hash",
          style: "danger",
        },
      ],
    });
    expect(blocks[2]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "승인됨 · 게시 대기" }],
    });

    const updated = statusContextBlocks(plainToSlackMrkdwn("원본 & 텍스트"), "거절됨");
    expect(updated).toEqual([
      { type: "section", text: { type: "mrkdwn", text: "원본 &amp; 텍스트" } },
      { type: "context", elements: [{ type: "mrkdwn", text: "거절됨" }] },
    ]);
  });

  test("formats structured notices into Block Kit header, divider, 2-column fields, clickable link, and context footer", () => {
    const notice = [
      "[점검] 작업을 확인해 주세요 · 12/06 18:10",
      "댓글 3번 연속 멈춤",
      "",
      "• 상태: 확인 필요",
      "• 다음: 운영 기록을 확인해 주세요.",
      "• 무엇이: 3번 연속 실패",
      "• 원인: 슬랙에 연결하지 못함",
      "• 링크: https://threads.com/@eunji/post/123",
      "• 번호: #deadbe",
    ].join("\n");
    const parsed = formatNoticeToSlackPayload({ text: notice, html: true });
    expect(parsed.fallbackText).toBe("🚨 [점검] 댓글 3번 연속 멈춤 · 확인 필요");
    expect(parsed.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "🚨 점검 필요", emoji: true },
    });
    expect(parsed.blocks[1]).toEqual({
      type: "section",
      text: { type: "mrkdwn", text: "*댓글 3번 연속 멈춤*" },
    });
    const fieldsBlock = parsed.blocks.find(b => b.type === "section" && b.fields !== undefined);
    expect(fieldsBlock?.type).toBe("section");
    if (fieldsBlock?.type === "section" && fieldsBlock.fields) {
      expect(fieldsBlock.fields[0]).toEqual({ type: "mrkdwn", text: "*상태*\n⚠️ *확인 필요*" });
      expect(fieldsBlock.fields.some(f => f.text.includes("<https://threads.com/@eunji/post/123|원문 바로가기>"))).toBe(true);
    }
    const nextIdx = parsed.blocks.findIndex(b => b.type === "context" && b.elements[0]?.text.startsWith("💡 "));
    expect(nextIdx).toBeGreaterThan(-1);
    const footer = parsed.blocks[parsed.blocks.length - 1];
    expect(footer).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "🕒 12/06 18:10  ·  #deadbe" }],
    });

    const cardWithBodyAndButtons = formatNoticeToSlackPayload({
      text: "[카드뉴스] 미리보기를 올렸어요 · 12/06 18:00\n\n카드뉴스 본문 내용\n\n• 상태: 승인 대기\n• 번호: #abc123",
      markup: {
        inline_keyboard: [[
          { text: "승인", callback_data: "a:id:hash" },
          { text: "거절", callback_data: "r:id:hash" },
        ]],
      },
    });
    expect(cardWithBodyAndButtons.blocks.some(b => b.type === "divider")).toBe(true);
    expect(cardWithBodyAndButtons.blocks.some(b => b.type === "actions")).toBe(true);

    expect(statusBadgeMrkdwn("게시됨")).toBe("✅ *게시됨*");
    expect(statusBadgeMrkdwn("정상 기록")).toBe("✅ *정상 기록*");
    expect(statusBadgeMrkdwn("승인됨 · 게시 대기")).toBe("✅ *승인됨 · 게시 대기*");
    expect(statusBadgeMrkdwn("미리보기")).toBe("👀 *미리보기*");
    expect(statusBadgeMrkdwn("거절됨")).toBe("⛔ *거절됨*");
    expect(statusBadgeMrkdwn("자동 회복 중")).toBe("⏳ *자동 회복 중*");
  });

  test("separates kind emoji from normal review previews and places action guidance above buttons", () => {
    const previewNotice = [
      "[카드뉴스] 게시 전에 확인해 주세요 · 12/06 18:49",
      "AI 안경 핵심 요약",
      "",
      "본문 요약입니다.",
      "",
      "• 상태: 미리보기",
      "• 다음: 승인 또는 거절 버튼을 눌러 주세요.",
      "• 계정: 은지",
      "• 번호: #fc3099",
    ].join("\n");
    const preview = formatNoticeToSlackPayload({
      text: previewNotice,
      markup: {
        inline_keyboard: [[
          { text: "승인", callback_data: "a:id:hash" },
          { text: "거절", callback_data: "r:id:hash" },
        ]],
      },
    });
    expect(preview.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "📰 카드뉴스 · 게시 전에 확인해 주세요", emoji: true },
    });
    expect(preview.fallbackText).toBe("📰 [카드뉴스] AI 안경 핵심 요약 · 미리보기");
    const fields = preview.blocks.find(b => b.type === "section" && b.fields !== undefined);
    expect(fields?.type === "section" && fields.fields?.[0]?.text).toBe("*상태*\n👀 *미리보기*");
    const guideIdx = preview.blocks.findIndex(b => b.type === "context" && b.elements[0]?.text === "💡 승인 또는 거절 버튼을 눌러 주세요.");
    const actionsIdx = preview.blocks.findIndex(b => b.type === "actions");
    const footerIdx = preview.blocks.length - 1;
    expect(guideIdx).toBeGreaterThan(-1);
    expect(guideIdx).toBeLessThan(actionsIdx);
    expect(actionsIdx).toBeLessThan(footerIdx);
    expect(preview.blocks[footerIdx]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "🕒 12/06 18:49  ·  #fc3099" }],
    });

    const controlNotice = [
      "[카드뉴스] 카드뉴스를 요청할 수 있어요 · 12/06 18:48",
      "",
      "• 다음: 아래 버튼을 누르거나 /card 또는 '생성'을 보내 주세요.",
      "• 번호: #0cf60b",
    ].join("\n");
    const control = formatNoticeToSlackPayload({
      text: controlNotice,
      markup: { inline_keyboard: [[{ text: "새 카드뉴스 만들기", callback_data: "card:create" }]] },
    });
    expect(control.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "📰 카드뉴스 요청", emoji: true },
    });
    expect(control.blocks.map(b => b.type)).toEqual(["header", "context", "actions", "context"]);
    expect(control.blocks[3]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "🕒 12/06 18:48" }],
    });
  });

  test("structures daily performance reports with KPI fields, thousand commas, trial splits, and no hash", () => {
    expect(formatKoreanCounts("팔로워 2802명 · 2026-12-06 · 채널 demo001 · 최근 7일 +1234 · 하루 평균 +1000")).toBe(
      "팔로워 2,802명 · 2026-12-06 · 채널 demo001 · 최근 7일 +1,234 · 하루 평균 +1,000",
    );
    const perfNotice = [
      "[성과] 하루 성과를 정리했어요 · 12/6 18:50",
      "팔로워 2802명 (전날 18:37 대비 +103, +3.8%)",
      "",
      "최근 7일 +1234 · 하루 평균 +176",
      "교류 (12/05 18:37~12/06 18:37) · 스하리 묶음 281 · 댓글 281 · 답글 87",
      "미해결 교류 최근 7일 1건 (누적 96건)",
      "측정: Graph 18:37 · 13분 전",
      "",
      "쿠팡 파트너스 어제(12-05): 클릭 미수집 · 주문 4건 · 취소 0건 · 수수료 719원",
      "최근 7일(11-29~12-05): 클릭 10 (5/7일) · 주문 4건 · 취소 1건 · 수수료 -1,066원 (6/7일)",
      "특가 채널 demo001 어제(12-05): 클릭 미수집 · 주문 4건 · 수수료 719원",
      "특가 채널 demo001 최근 7일(11-29~12-05): 클릭 7 (5/7일) · 주문 4건 · 수수료 719원 (6/7일)",
      "특가 링크 클릭(스레드 집계) 최근 7일: 12회",
      "특가 글 조회 12-04: 451회",
      "",
      "특가 첫 줄 실험 (12-01~12-04 KST 게시분 · 게시 후 24±3시간까지의 Graph 조회·링크별 클릭)",
      "A 기존형 · 측정 2/2건 · 단가 표기 제외 0건 · 대표 링크 클릭 4회 · 조회 856회 · 조회 1,000회당 클릭 4.7회",
      "B 단가형 · 측정 2/2건 · 단가 표기 제외 0건 · 대표 링크 클릭 0회 · 조회 556회 · 조회 1,000회당 클릭 0.0회",
      "문구의 우열은 보류해요.",
      "실험 기간 채널 demo001 합계 (12-01~12-04) · 주문 0건 (4/4일) · 수수료 0원 (4/4일)",
      "",
      "글 끝맺음 최근 7일: 질문 7/16건 (독자 호칭 1건)",
      "카드 분야 최근 7일: 정치 3/6건",
      "",
      "• 상태: 측정 완료",
      "• 보고일: 2026-12-06 (일)",
      "• 작업 상태: 정상",
      "• 번호: #df4fd9",
    ].join("\n");
    const perf = formatPerformanceSlackPayload(perfNotice);
    expect(perf.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "📊 일일 성과 리포트", emoji: true },
    });
    expect(perf.fallbackText).toBe("📊 [성과] 팔로워 2,802명 (전날 18:37 대비 +103, +3.8%) · 측정 완료");
    const topKpis = perf.blocks[1];
    expect(topKpis?.type).toBe("section");
    if (topKpis?.type === "section" && topKpis.fields) {
      expect(topKpis.fields.map(f => f.text)).toEqual([
        "*팔로워*\n*2,802명* (전날 18:37 대비 +103, +3.8%)",
        "*최근 7일*\n*+1,234* (일평균 +176)",
        "*교류 (12/05 18:37~12/06 18:37)*\n스하리 281 · 댓글 281 · 답글 87",
        "*어제 파트너스 (12-05)*\n클릭 미수집 · 주문 4건 · 취소 0건 · 수수료 719원",
      ]);
    }
    const sectionTexts = perf.blocks
      .filter((b): b is Extract<typeof b, { type: "section"; text: { type: "mrkdwn"; text: string } }> => b.type === "section" && b.text !== undefined)
      .map(b => b.text.text);
    expect(sectionTexts.some(t => t.includes("📈 *성장 · 측정 상세*") && t.includes("미해결 교류 최근 7일 1건"))).toBe(true);
    expect(sectionTexts.some(t => t.includes("🛒 *쿠팡 파트너스 · 특가*") && t.includes("demo001"))).toBe(true);
    expect(sectionTexts.some(t => t.includes("🧪 *특가 첫 줄 실험*") && t.includes("  └ 대표 링크 클릭 4회"))).toBe(true);
    expect(sectionTexts.some(t => t.includes("✍️ *콘텐츠 패턴 (최근 7일)*"))).toBe(true);
    expect(perf.blocks.some(b => b.type === "divider")).toBe(true);
    const footer = perf.blocks[perf.blocks.length - 1];
    expect(footer).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "🕒 12/6 18:50" }],
    });
  });

  test("structures upgraded performance reports with 6 KPI fields, reciprocity section, MTD Partners, and fallback unavailable handling", () => {
    const notice = [
      "[성과] 하루 성과를 정리했어요 · 12/15 18:40",
      "팔로워 3554명 (전날 18:37 대비 +69, +2.0%)",
      "",
      "최근 7일 +521 · 하루 평균 +74",
      "교류 (12/14 18:37~12/15 18:37) · 스하리 묶음 222 · 댓글 222 · 답글 147",
      "미해결 교류 최근 7일 12건 (누적 108건)",
      "측정: Graph 18:37 · 3분 전",
      "",
      "스하리 · 반하리 성과 (12/14 18:37~12/15 18:37)",
      "스하리: 신규 120 · 또하리 102 (댓글 222)",
      "반하리: 답글 147 · 댓글 좋아요 178 · 맞팔 6",
      "언팔 정리: 46건 (미맞팔 45 · 뒷삭 1)",
      "최근 7일 스하리·반하리: 스하리 893 · 또하리 726 · 반하리 답글 1,004 · 댓글 좋아요 1,183 · 맞팔 34 · 언팔 292",
      "신규 스하리 맞팔(1~7일 전): 512/773명 유지 (66.2% · 누적 68.2%, 스냅샷 기준)",
      "",
      "쿠팡 파트너스 어제(12-14): 클릭 1 · 주문 2건 · 취소 0건 · 수수료 1476원",
      "최근 7일(12-08~12-14): 클릭 8 (5/7일) · 주문 2건 · 취소 0건 · 수수료 1,476원 (5/7일)",
      "이번 달 누적(12-01~12-14): 클릭 15 (10/14일) · 주문 6건 (14/14일) · 취소 2건 (14/14일) · 수수료 290원 (10/14일)",
      "특가 채널 demo001 어제(12-14): 클릭 1 · 주문 2건 · 수수료 1,476원",
      "특가 채널 demo001 최근 7일(12-08~12-14): 클릭 6 (4/7일) · 주문 2건 · 수수료 1,476원 (4/7일)",
      "특가 채널 demo001 이번 달 누적(12-01~12-14): 클릭 12 (9/14일) · 주문 6건 (14/14일) · 수수료 2,075원 (9/14일)",
      "특가 글 최근 7일(14편): 조회 3,322회 (편당 평균 237회)",
      "특가 글 조회 12-14: 761회",
      "",
      "• 상태: 측정 완료",
      "• 보고일: 2026-12-15 (화)",
      "• 작업 상태: 정상",
      "• 번호: #1c08b8",
    ].join("\n");

    const parsed = formatPerformanceSlackPayload(notice);
    const kpiBlock = parsed.blocks[1];
    expect(kpiBlock?.type).toBe("section");
    if (kpiBlock?.type === "section" && kpiBlock.fields) {
      expect(kpiBlock.fields.map(f => f.text)).toEqual([
        "*팔로워*\n*3,554명* (전날 18:37 대비 +69, +2.0%)",
        "*최근 7일*\n*+521* (일평균 +74)",
        "*교류 (12/14 18:37~12/15 18:37)*\n스하리 222 · 댓글 222 · 답글 147",
        "*어제 파트너스 (12-14)*\n클릭 1 · 주문 2건 · 취소 0건 · 수수료 1,476원",
        "*신규 스하리 맞팔 (1~7일 전)*\n512/773명 유지 (66.2% · 누적 68.2%, 스냅샷 기준)",
        "*이번 달 파트너스 (12-01~12-14)*\n클릭 15 (10/14일) · 주문 6건 (14/14일) · 취소 2건 (14/14일) · 수수료 290원 (10/14일)",
      ]);
    }

    const sectionTexts = parsed.blocks
      .filter((b): b is Extract<typeof b, { type: "section"; text: { type: "mrkdwn"; text: string } }> => b.type === "section" && b.text !== undefined)
      .map(b => b.text.text);
    const reciprocitySection = sectionTexts.find(t => t.startsWith("🤝 *스하리 · 반하리 성과*"));
    expect(reciprocitySection).toBeDefined();
    expect(reciprocitySection).toContain("_12/14 18:37~12/15 18:37_");
    expect(reciprocitySection).toContain("• *스하리*: 신규 120 · 또하리 102 (댓글 222)");
    expect(reciprocitySection).toContain("• *반하리*: 답글 147 · 댓글 좋아요 178 · 맞팔 6");
    expect(reciprocitySection).toContain("• *언팔 정리*: 46건 (미맞팔 45 · 뒷삭 1)");
    expect(reciprocitySection).not.toContain("신규 스하리 맞팔");

    const partnersSection = sectionTexts.find(t => t.startsWith("🛒 *쿠팡 파트너스 · 특가*"));
    expect(partnersSection).toBeDefined();
    expect(partnersSection).toContain("• *특가 채널 demo001 이번 달 누적(12-01~12-14)*:");
    expect(partnersSection).toContain("• *특가 글 최근 7일(14편)*: 조회 3,322회 (편당 평균 237회)");
    expect(partnersSection).not.toContain("• *이번 달 누적(12-01~12-14)*:");

    const unavailableFollowBack = formatPerformanceSlackPayload(
      notice.replace(
        "신규 스하리 맞팔(1~7일 전): 512/773명 유지 (66.2% · 누적 68.2%, 스냅샷 기준)",
        "신규 스하리 맞팔(1~7일 전): 확인 불가 (팔로워 스냅샷 없음)",
      ),
    );
    const unavailableKpis = unavailableFollowBack.blocks[1];
    expect(unavailableKpis?.type === "section" && unavailableKpis.fields?.length).toBe(5);
    expect(unavailableFollowBack.blocks.some(b =>
      b.type === "section" && b.text?.text.includes("• *신규 스하리 맞팔(1~7일 전)*: 확인 불가 (팔로워 스냅샷 없음)"),
    )).toBe(true);
  });

  test("splits multi-topic activity digests into separate section blocks with topic emojis and updates status in place", () => {
    const digest = [
      "[교류] 활동 요약을 모았어요 · 12/06 19:00",
      "새 기록 · 스하리 1건 · 반하리 1건",
      "",
      "<b>스하리 (1건)</b>\n• @user_a · 댓글·좋아요 완료 18:55",
      "",
      "<b>반하리 (1건)</b>\n• @user_b · 답글 완료 18:58",
      "",
      "• 번호: #123456",
    ].join("\n");
    const parsed = formatActivityDigestSlackPayload(digest, true);
    expect(parsed.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "💬 교류 활동 요약", emoji: true },
    });
    const topicSections = parsed.blocks
      .filter((b): b is Extract<typeof b, { type: "section"; text: { type: "mrkdwn"; text: string } }> => b.type === "section" && b.text !== undefined)
      .map(b => b.text.text);
    expect(topicSections).toEqual([
      "*새 기록 · 스하리 1건 · 반하리 1건*",
      "💬 *스하리 (1건)*\n• @user_a · 댓글·좋아요 완료 18:55",
      "↩️ *반하리 (1건)*\n• @user_b · 답글 완료 18:58",
    ]);
    expect(parsed.blocks[parsed.blocks.length - 1]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "🕒 12/06 19:00" }],
    });

    const reviewPayload = formatNoticeToSlackPayload({
      text: "[카드뉴스] 게시 전에 확인해 주세요 · 12/06 18:49\n\n카드 본문\n\n• 상태: 미리보기\n• 계정: 은지\n• 번호: #abc123",
      markup: {
        inline_keyboard: [[
          { text: "승인", callback_data: "a:id:hash" },
          { text: "거절", callback_data: "r:id:hash" },
        ]],
      },
    });
    const updated = replaceStatusInBlocks(reviewPayload.blocks, "거절됨");
    expect(updated.some(b => b.type === "actions")).toBe(false);
    const updatedFields = updated.find(b => b.type === "section" && b.fields !== undefined);
    expect(updatedFields?.type === "section" && updatedFields.fields?.[0]).toEqual({
      type: "mrkdwn",
      text: "*상태*\n⛔ *거절됨*",
    });
    expect(updated.filter(b => b.type === "context" && b.elements[0]?.text.includes("거절됨")).length).toBe(0);
  });

  test("formats text-story (썰) notices into structured Block Kit with kind emoji and hash footer", () => {
    const storyNotice = [
      "[썰] 게시 전에 확인해 주세요 · 12/17 21:00",
      "중고 거래하러 갔는데 둘 다 판매자였던 날",
      "",
      "어제 당근 나갔다가 진짜 웃긴 일 있었어",
      "",
      "• 상태: 미리보기",
      "• 다음: 문제가 있으면 거절 버튼을 눌러 주세요.",
      "• 번호: #a1b2c3",
    ].join("\n");
    const parsed = formatNoticeToSlackPayload({
      text: storyNotice,
      markup: { inline_keyboard: [[{ text: "거절", callback_data: "r:id:hash" }]] },
    });
    expect(parsed.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "📖 썰 · 게시 전에 확인해 주세요", emoji: true },
    });
    expect(parsed.fallbackText).toBe("📖 [썰] 중고 거래하러 갔는데 둘 다 판매자였던 날 · 미리보기");
    const fields = parsed.blocks.find(b => b.type === "section" && b.fields !== undefined);
    expect(fields?.type === "section" && fields.fields?.[0]?.text).toBe("*상태*\n👀 *미리보기*");
    expect(parsed.blocks[parsed.blocks.length - 1]).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "🕒 12/17 21:00  ·  #a1b2c3" }],
    });

    const structured = formatStructuredNoticeToSlack({
      kind: "썰",
      action: "게시 전에 확인해 주세요",
      at: "2026-12-17T21:00:00+09:00",
      summary: "중고 거래하러 갔는데 둘 다 판매자였던 날",
      body: "어제 당근 나갔다가 진짜 웃긴 일 있었어",
      status: "미리보기",
      next: "문제가 있으면 거절 버튼을 눌러 주세요.",
      contentHash: "a1b2c30000000000000000000000000000000000000000000000000000000000",
    }, { inline_keyboard: [[{ text: "거절", callback_data: "r:id:hash" }]] });
    expect(structured).toEqual(parsed);
  });

  test("formats snapshot header and channel trend section in daily performance reports", () => {
    const snapshotNotice = [
      "[성과] 현재 시점 성과를 정리했어요 · 12/22 07:20",
      "팔로워 4039명 (전날 18:37 대비 +22, +0.5%)",
      "",
      "최근 7일 +532 · 하루 평균 +76",
      "교류 (12/21 18:37~12/22 06:37) · 스하리 묶음 100 · 댓글 100 · 답글 80",
      "미해결 교류 최근 7일 8건 (누적 114건)",
      "측정: Graph 06:37 · 43분 전",
      "",
      "계정 최근 7일: 조회 57,950회 · 좋아요 3,077 · 답글 3,270 · 리포스트 993 · 인용 1",
      "일별 팔로워 증감(최근 7일): 12-16 +88 · 12-17 +3 · 12-18 +98 · 12-19 +106 · 12-20 +94 · 12-21 +74 · 12-22 +22",
      "최근 7일 게시물 유형별 평균 조회: 썰 3편 377회(답글 83) · 카드뉴스 2편 240회(답글 12)",
      "",
      "• 상태: 측정 완료",
      "• 기준 시각: 2026-12-22 (화) 07:20 KST",
      "• 정규 보고: 매일 18:40 KST",
      "• 작업 상태: 정상",
      "• 번호: #abc123",
    ].join("\n");
    const parsed = formatPerformanceSlackPayload(snapshotNotice);
    expect(parsed.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "📊 일일 성과 스냅샷", emoji: true },
    });
    const sectionTexts = parsed.blocks
      .filter((b): b is Extract<typeof b, { type: "section"; text: { type: "mrkdwn"; text: string } }> => b.type === "section" && b.text !== undefined)
      .map(b => b.text.text);
    const trendSection = sectionTexts.find(t => t.startsWith("📌 *채널 추이 · 콘텐츠 성과*"));
    expect(trendSection).toBeDefined();
    expect(trendSection).toContain("• *계정 최근 7일*: 조회 57,950회 · 좋아요 3,077 · 답글 3,270 · 리포스트 993 · 인용 1");
    expect(trendSection).toContain("• *일별 팔로워 증감(최근 7일)*: 12-16 +88");
    expect(trendSection).toContain("• *최근 7일 게시물 유형별 평균 조회*: 썰 3편 377회(답글 83)");
    expect(parsed.blocks.length).toBeLessThanOrEqual(48);
  });
});
