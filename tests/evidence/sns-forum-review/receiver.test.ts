import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { object } from "../../../src/engagement/api";
import { beginReviewDelivery, createReviewCandidate, settleReviewDelivery, validateReviewAuthorization } from "../../../src/review/review";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import type { ButtonCliPorts } from "../../../src/review/review-buttons-cli";
import { callbackData } from "../../../src/review/review-callback";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import type { ReviewRuntime } from "../../../src/review/review-types";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-10-31T08:05:00Z");
const ACCOUNT = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
const RUNTIME: ReviewRuntime = { ownerUserIds: ["1001", "1002"], chatId: "-1005555555", threadId: 5, account: ACCOUNT };
const BOT = "SnsReviewFixtureBot", TOKEN = `1234567:${"t".repeat(32)}`;
const fingerprint = (account: object) => createHash("sha256").update(JSON.stringify({
  persona: "eunji", account, chatId: RUNTIME.chatId, threadId: RUNTIME.threadId,
})).digest("hex");
const BINDING_FINGERPRINT = fingerprint({ namespace: ACCOUNT.namespace, id: ACCOUNT.id, browserUserId: ACCOUNT.browserUserId });
const MIGRATED_OFFSET = { version: 3, offset: 7002, botId: "9999", bindingFingerprint: BINDING_FINGERPRINT } as const;
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTempDir(root); });

function press(draft: NormalDraft, options: {
  readonly from?: number; readonly chat?: number; readonly thread?: number; readonly preview?: number;
  readonly action?: "approve" | "reject"; readonly hash?: string; readonly updateId?: number; readonly queryId?: string;
} = {}) {
  const hash = options.hash ?? draft.ownerReview?.contentHash;
  if (!hash) throw new TypeError("Missing fixture hash");
  const data = callbackData(options.action ?? "approve", draft.id, hash);
  if (!data) throw new TypeError("Invalid fixture callback");
  return { update_id: options.updateId ?? 7001, callback_query: {
    id: options.queryId ?? "fixture-query-1", from: { id: options.from ?? 1001 },
    message: { message_id: options.preview ?? 31, message_thread_id: options.thread ?? 5,
      chat: { id: options.chat ?? Number(RUNTIME.chatId) } }, data,
  } };
}

async function world() {
  const root = await createTempDir("sns-forum-receiver-");
  roots.push(root);
  const store = createNormalPostStore(root, ACCOUNT.id);
  const candidate = createReviewCandidate({ persona: "eunji", main: "스하리 하고 자주 보자", account: ACCOUNT,
    media: { path: join(root, "private-photo.png"), sha256: "a".repeat(64), mimeType: "image/png", referenceSha256: ["b".repeat(64)] },
    createdAt: "2026-10-31T08:00:00Z", publicMediaRoot: join(root, "media"), normalTheme: "reciprocity-invite" });
  const sending = beginReviewDelivery(candidate, {
    attemptId: "fixture-sns-preview", chatId: RUNTIME.chatId, threadId: 5, at: "2026-10-31T08:01:00Z",
  });
  const sent = settleReviewDelivery(sending, { state: "sent", at: "2026-10-31T08:01:01Z", messageId: 31 });
  if (!await store.lock()) throw new TypeError("Unexpected fixture lock");
  try { await store.save(candidate); await store.save(sending, candidate); await store.save(sent, sending); } finally { await store.unlock(); }
  const state = join(root, "state");
  await mkdir(state);
  const oldOffset = join(state, "review-buttons-offset.json"), offsetPath = join(state, "review-buttons-sns-records-offset.json");
  await writeFile(oldOffset, JSON.stringify({ version: 1, offset: 999999 }));
  const incoming: ReturnType<typeof press>[] = [];
  const calls: { readonly method: string; readonly payload: Readonly<Record<string, unknown>> }[] = [];
  const file = { SNS_TELEGRAM_BOT_TOKEN: TOKEN, SNS_TELEGRAM_BOT_USERNAME: BOT, SNS_REVIEW_CHAT_ID: RUNTIME.chatId,
    SNS_REVIEW_THREAD_ID: "5", SNS_REVIEW_BOT_DEDICATED: "true" };
  const paths = { ...REVIEW_RUNTIME_PATHS, eunji: { ...REVIEW_RUNTIME_PATHS.eunji,
    envPath: join(root, "runtime.env"), dataDir: root, cdpUrl: "http://fixture-browser:9223" } };
  const ports: ButtonCliPorts = {
    processEnv: { SNS_ENV_PATH: paths.eunji.envPath, SNS_DATA_DIR: root, SNS_CDP_URL: paths.eunji.cdpUrl }, paths,
    environment: async () => ({ SNS_PERSONA: "eunji", THREADS_USERNAME: ACCOUNT.username, THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId, SNS_REVIEW_OWNER_ID: RUNTIME.ownerUserIds.join(", "),
      SNS_REVIEW_CHAT_ID: RUNTIME.chatId, SNS_REVIEW_THREAD_ID: "5" }),
    telegramEnvironment: async () => file, now: () => NOW, offsetPath, stdin: async () => "",
    transport: { timeoutMs: 1000, fetch: async (url, init) => {
      const method = new URL(url).pathname.split("/").pop();
      const payload: unknown = JSON.parse(typeof init.body === "string" ? init.body : "{}");
      if (!method || !object(payload)) throw new TypeError("Invalid fixture request");
      calls.push({ method, payload });
      const result = method === "getMe" ? { id: 9999, is_bot: true, username: BOT }
        : method === "getUpdates" ? incoming.filter(update => update.update_id >= Number(payload["offset"])) : true;
      return Response.json({ ok: true, result });
    } },
  };
  return { store, sent, incoming, calls, file, ports, oldOffset, offsetPath };
}

test("a real store records only the configured owner's exact SNS preview press and keeps the old cursor unchanged", async () => {
  // Given: an offered photo and an unrelated bridge cursor far ahead.
  const w = await world();
  await writeFile(w.offsetPath, JSON.stringify({ version: 1, offset: 7001 }));
  w.incoming.push(press(w.sent));
  // When: the actual dedicated receiver consumes the callback.
  const result = await runReviewButtons(["poll"], w.ports);
  // Then: exact approval, independent offset and durable feedback agree.
  expect(result).toMatchObject({ code: 0, value: { status: "polled", offset: 7002, decisions: [{ status: "approved", duplicate: false }] } });
  const stored = (await w.store.read()).drafts.find(draft => draft.id === w.sent.id);
  if (!stored) throw new TypeError("Missing stored fixture");
  expect(validateReviewAuthorization(stored, RUNTIME).status).toBe("approved");
  expect(stored.ownerReview?.approval?.selection.ownerMessage.callback).toEqual({ queryId: "fixture-query-1", previewMessageId: 31 });
  expect(JSON.parse(await readFile(w.oldOffset, "utf8"))).toEqual({ version: 1, offset: 999999 });
  expect(JSON.parse(await readFile(w.offsetPath, "utf8"))).toEqual(MIGRATED_OFFSET);
  expect(w.calls.map(call => call.method)).toEqual(["getMe", "getUpdates", "answerCallbackQuery"]);
  expect(w.calls.find(call => call.method === "getUpdates")?.payload["offset"]).toBe(7001);
});

test("a legacy cursor at 7002 upgrades exactly without resetting or replaying an older callback", async () => {
  const w = await world();
  await writeFile(w.offsetPath, JSON.stringify({ version: 1, offset: 7002 }));
  w.incoming.push(press(w.sent, { updateId: 7001 }));

  expect(await runReviewButtons(["poll"], w.ports)).toEqual({
    code: 0, value: { status: "polled", offset: 7002, decisions: [] },
  });
  expect(JSON.parse(await readFile(w.offsetPath, "utf8"))).toEqual(MIGRATED_OFFSET);
  expect(w.calls.map(call => call.method)).toEqual(["getMe", "getUpdates"]);
  expect(w.calls[1]?.payload["offset"]).toBe(7002);
  expect((await w.store.read()).drafts.find(draft => draft.id === w.sent.id)).toEqual(w.sent);
  expect(JSON.parse(await readFile(w.oldOffset, "utf8"))).toEqual({ version: 1, offset: 999999 });
});

// 2026-11-24/25 live: a dropped getMe connection failed this minute job about ten times a day.
test.each([1, 2])("%i dropped getMe connection(s): one is retried at once, two still stop the run", async drops => {
  const w = await world();
  await writeFile(w.offsetPath, JSON.stringify({ version: 1, offset: 7002 }));
  let left = drops;
  const base = w.ports.transport;
  const result = await runReviewButtons(["poll"], { ...w.ports, transport: { ...base, fetch: async (url, init) => {
    if (url.endsWith("/getMe") && left-- > 0) throw new TypeError("fetch failed");
    return base.fetch(url, init);
  } } });
  if (drops === 1) {
    expect(result).toEqual({ code: 0, value: { status: "polled", offset: 7002, decisions: [] } });
    expect(w.calls.map(call => call.method)).toEqual(["getMe", "getUpdates"]);
  } else {
    expect(result).toMatchObject({ code: 1, value: { status: "telegram_unavailable", failure: { kind: "uncertain", phase: "verify" } } });
    expect(w.calls).toEqual([]);
  }
});

test.each<{ name: string; environment: Record<string, string>; botId: number; reason: string }>([
  { name: "bot", environment: {}, botId: 9998, reason: "bot_mismatch" },
  { name: "app account", environment: { THREADS_USER_ID: "333" }, botId: 9999, reason: "account_mismatch" },
  { name: "browser account", environment: { SNS_BROWSER_ACCOUNT_ID: "333" }, botId: 9999, reason: "account_mismatch" },
  { name: "forum room", environment: { SNS_REVIEW_CHAT_ID: "-1006666666" }, botId: 9999, reason: "account_mismatch" },
  { name: "forum topic", environment: { SNS_REVIEW_THREAD_ID: "6" }, botId: 9999, reason: "account_mismatch" },
])("a changed v2 $name fails closed without rewriting its cursor or recording a callback", async change => {
  const w = await world(), original = JSON.stringify(MIGRATED_OFFSET) + "\n";
  await writeFile(w.offsetPath, original);
  w.incoming.push(press(w.sent, { updateId: 7002 }));
  const environment = { ...await w.ports.environment(w.ports.paths.eunji.envPath), ...change.environment };
  const transport = w.ports.transport;
  const ports: ButtonCliPorts = {
    ...w.ports, environment: async () => environment,
    telegramEnvironment: async () => ({ ...w.file,
      SNS_REVIEW_CHAT_ID: environment["SNS_REVIEW_CHAT_ID"] ?? w.file.SNS_REVIEW_CHAT_ID,
      SNS_REVIEW_THREAD_ID: environment["SNS_REVIEW_THREAD_ID"] ?? w.file.SNS_REVIEW_THREAD_ID,
    }),
    transport: { ...transport, fetch: async (url, init) => {
      const response = await transport.fetch(url, init);
      return url.endsWith("/getMe")
        ? Response.json({ ok: true, result: { id: change.botId, is_bot: true, username: BOT } }) : response;
    } },
  };

  expect(await runReviewButtons(["poll"], ports)).toEqual({
    code: 1, value: { status: "error", reason: change.reason },
  });
  expect(await readFile(w.offsetPath, "utf8")).toBe(original);
  expect(w.calls.map(call => call.method)).toEqual(["getMe"]);
  expect((await w.store.read()).drafts.find(draft => draft.id === w.sent.id)).toEqual(w.sent);
  expect(JSON.parse(await readFile(w.oldOffset, "utf8"))).toEqual({ version: 1, offset: 999999 });
});

test("a v2 cursor upgrades to the handle-free v3 binding only when its handle-bearing fingerprint matches", async () => {
  const w = await world();
  await writeFile(w.offsetPath, JSON.stringify({ version: 2, offset: 7002, botId: "9999", bindingFingerprint: fingerprint(ACCOUNT) }));
  expect((await runReviewButtons(["poll"], w.ports)).code).toBe(0);
  expect(JSON.parse(await readFile(w.offsetPath, "utf8"))).toEqual(MIGRATED_OFFSET);

  const renamed = JSON.stringify({ version: 2, offset: 7002, botId: "9999", bindingFingerprint: fingerprint({ ...ACCOUNT, username: "old_handle" }) });
  await writeFile(w.offsetPath, renamed);
  expect(await runReviewButtons(["poll"], w.ports)).toEqual({ code: 1, value: { status: "error", reason: "account_mismatch" } });
  expect(await readFile(w.offsetPath, "utf8")).toBe(renamed);
});

test("a press from the second listed owner is recorded, and only a runtime listing that owner accepts the approval", async () => {
  // Given: an offered photo and a press from the second configured owner.
  const w = await world();
  w.incoming.push(press(w.sent, { from: 1002 }));
  // When: the actual dedicated receiver consumes the callback.
  const result = await runReviewButtons(["poll"], w.ports);
  // Then: the approval is bound to that owner and stays valid only while that owner is listed.
  expect(result).toMatchObject({ code: 0, value: { status: "polled", decisions: [{ status: "approved", duplicate: false }] } });
  const stored = (await w.store.read()).drafts.find(draft => draft.id === w.sent.id);
  if (!stored) throw new TypeError("Missing stored fixture");
  expect(stored.ownerReview?.approval?.selection.ownerMessage.userId).toBe("1002");
  expect(validateReviewAuthorization(stored, RUNTIME).status).toBe("approved");
  expect(validateReviewAuthorization(stored, { ...RUNTIME, ownerUserIds: ["1001"] })).toMatchObject({ status: "refused", reason: "owner" });
});

test("a long-poll window answers a press that arrives mid-run in the same run, while Telegram still accepts the toast", async () => {
  // Given: no press at the start of a 50-second window, then a press during the second long poll.
  const w = await world();
  let clock = NOW, polls = 0;
  const waits: unknown[] = [], base = w.ports.transport.fetch;
  const fetch = async (url: string, init: RequestInit) => {
    if (url.endsWith("/getUpdates")) {
      const payload: unknown = JSON.parse(typeof init.body === "string" ? init.body : "{}");
      waits.push(object(payload) ? payload["timeout"] : null);
      if (++polls === 2) w.incoming.push(press(w.sent));
      clock += 20_000;
    }
    return base(url, init);
  };
  // When: one scheduled run long-polls through its window.
  const result = await runReviewButtons(["poll"], { ...w.ports, pollWindowMs: 50_000, now: () => clock, transport: { timeoutMs: 1000, fetch } });
  // Then: each request waits only the time left, and the press is recorded and answered within that run.
  expect(waits).toEqual([50, 30, 10]);
  expect(result).toMatchObject({ code: 0, value: { status: "polled", offset: 7002, decisions: [{ status: "approved", duplicate: false, answered: "done" }] } });
  expect(w.calls.filter(call => call.method === "answerCallbackQuery")).toHaveLength(1);
});

test.each([
  [{ from: 2002 }, "owner"], [{ chat: -1006666666 }, "chat"], [{ thread: 6 }, "topic"],
  [{ preview: 32 }, "preview_message"], [{ hash: "c".repeat(64) }, "content_changed"],
] as const)("a mismatched SNS press is refused without changing the draft: %j", async (over, reason) => {
  // Given: a press with one mismatched security binding.
  const w = await world();
  w.incoming.push(press(w.sent, over));
  // When: the real receiver processes its update.
  const result = await runReviewButtons(["poll"], w.ports);
  // Then: the candidate stays exactly as offered.
  expect(result).toMatchObject({ value: { decisions: [{ status: "refused", reason }] } });
  expect((await w.store.read()).drafts.find(draft => draft.id === w.sent.id)).toEqual(w.sent);
});

test("a shared bot cannot poll or consume any bot updates", async () => {
  // Given: the shared-bot gate before a real store is touched.
  const w = await world();
  const shared = { ...w.ports, telegramEnvironment: async () => ({ ...w.file, SNS_REVIEW_BOT_DEDICATED: "false" }) };
  // When: polling is requested without a dedicated bot.
  expect(await runReviewButtons(["poll"], shared)).toEqual({ code: 0, value: { status: "paused", reason: "review_bot_not_dedicated" } });
  // Then: Telegram was never contacted.
  expect(w.calls).toEqual([]);
});

test("a bot/runtime route mismatch never reaches Telegram", async () => {
  // Given: a dedicated bot whose topic differs from the trusted runtime.
  const w = await world();
  const mismatched = { ...w.ports, telegramEnvironment: async () => ({ ...w.file, SNS_REVIEW_THREAD_ID: "6" }) };
  // When: the receiver is asked to poll it.
  expect(await runReviewButtons(["poll"], mismatched)).toEqual({ code: 1, value: { status: "error", reason: "route_mismatch" } });
  // Then: no bot update was consumed.
  expect(w.calls).toEqual([]);
});
