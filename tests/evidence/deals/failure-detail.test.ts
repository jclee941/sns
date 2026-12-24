import { expect, test } from "bun:test";
import { dealRequests, processDealRequest } from "../../../src/review/deal-requests";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import { ACCOUNT, NOW, temporary } from "./fixture";

const runtime = { account: ACCOUNT, ownerUserIds: ["555"], chatId: "-123", threadId: 5, cardThreadId: 42 };
const telegram = { token: "123456:abcdefghijklmnopqrstuvwxyz", expectedBotUsername: "synthetic_bot", chatId: "-123", threadId: 42 };
const transport = { timeoutMs: 1000, fetch: async () => Response.json({ ok: false }) };
const diagnostic = { name: "Error", message: "card_layout_overflow" };

test("a failed deal generation stores its stage and elapsed time beside the bounded diagnostic", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  await queue.save([{ id: "deal-1", at: new Date(NOW).toISOString(), status: "pending", reason: null }]);
  let clock = NOW;
  const result = await processDealRequest({ dataDir, store, runtime, telegram, transport, now: () => clock, automaticDaily: false,
    generate: async () => { clock += 4000; return { status: "generation_failed", kind: "photo", stage: "deal",
      reason: "deal_render_failed", diagnostic }; } });
  expect(result.status).toBe("generation_failed");
  expect(await queue.read()).toEqual([{ id: "deal-1", at: new Date(NOW).toISOString(), status: "failed", reason: "deal_render_failed",
    claimedAt: new Date(NOW).toISOString(), diagnostic, detail: { step: "deal", elapsedMs: 4000 } }]);
});

test("a successful generation stores no detail", async () => {
  const dataDir = await temporary(), store = createNormalPostStore(dataDir, ACCOUNT.id), queue = dealRequests(dataDir, runtime);
  await queue.save([{ id: "deal-1", at: new Date(NOW).toISOString(), status: "pending", reason: null }]);
  await processDealRequest({ dataDir, store, runtime, telegram, transport, now: () => NOW, automaticDaily: false,
    generate: async () => ({ status: "offered", candidateId: "fixture", contentHash: "fixture", messageId: 99, method: "sendMediaGroup" }) });
  const [request] = await queue.read();
  expect(request?.status).toBe("done");
  expect(request && "detail" in request).toBe(false);
});

test("request files written before the detail still parse; a detail that is not a stage token is refused", async () => {
  const dataDir = await temporary(), queue = dealRequests(dataDir, runtime), at = new Date(NOW).toISOString();
  const legacy = [{ id: "deal-1", at, status: "failed" as const, reason: "deal_render_failed" },
    { id: "deal-2", at, status: "failed" as const, reason: "deal_render_failed", diagnostic }];
  await queue.save(legacy);
  expect(await queue.read()).toEqual(legacy);
  for (const detail of [{ step: "https://example.invalid/x" }, { step: "deal", body: "response" }, { step: "deal", elapsedMs: -1 }]) {
    await queue.save([{ ...legacy[0]!, detail } as never]);
    await expect(queue.read()).rejects.toThrow();
  }
  await queue.save([{ id: "deal-3", at, status: "done", reason: null, detail: { step: "deal" } }]);
  await expect(queue.read()).rejects.toThrow();
});
