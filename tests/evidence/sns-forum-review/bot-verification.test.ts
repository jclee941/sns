import { expect, test } from "bun:test";
import { verifyReviewBot } from "../../../src/review/review-telegram-buttons";

test.each([false, true, undefined])("bot verification exposes getMe privacy capability %s without blocking buttons", async capability => {
  const result = await verifyReviewBot({ token: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ", expectedBotUsername: "review_bot",
    chatId: "-1001234567890", threadId: 57 }, {
    timeoutMs: 1000, fetch: async url => {
      expect(url.endsWith("/getMe")).toBe(true);
      return Response.json({ ok: true, result: { id: 123, is_bot: true, username: "review_bot",
        ...(capability === undefined ? {} : { can_read_all_group_messages: capability }) } });
    },
  });
  expect(result).toEqual({ kind: "done", bot: { id: "123", username: "review_bot" },
    can_read_all_group_messages: capability ?? null, warning: capability === false ? "privacy_mode_enabled" : null });
});
