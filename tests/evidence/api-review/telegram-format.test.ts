import { expect, test } from "bun:test";
import { formatTelegram } from "../../../src/review/telegram-format";

test("Telegram HTML has a KST header, escaped content, ordered details, and a short number", () => {
  const rendered = formatTelegram({
    kind: "카드뉴스", action: "게시를 기다려요", at: "2026-11-23T15:04:00Z",
    summary: "A < B\n& C", body: "첫 문단\n\n둘째 문단", status: "검수 중", next: "확인해 주세요.",
    details: [["계정", "은지"]], link: "https://example.test/?a=1&b=2",
    contentHash: "ab1234" + "c".repeat(58), html: true,
  });

  expect(rendered).toBe("[카드뉴스] 게시를 기다려요 · 11/24 00:04\nA &lt; B &amp; C\n\n첫 문단\n\n둘째 문단\n\n" +
    "• 상태: 검수 중\n• 다음: 확인해 주세요.\n• 계정: 은지\n• 링크: https://example.test/?a=1&amp;b=2\n• 번호: #ab1234");
});
