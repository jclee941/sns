import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createNormalPostStore } from "../../../src/content/normal-posts";
import type { NormalDraft } from "../../../src/content/normal-posts";
import { openPersonaInputStore, resolvePersonaInputAuthority } from "../../../src/review/persona-input";
import { runApprovedDispatch } from "../../../src/review/approved-dispatch-cli";
import { runAutomaticCardDispatch } from "../../../src/review/card-auto-dispatch";
import type { AutoCardDraft } from "../../../src/review/card-auto-policy";
import { cardRequests } from "../../../src/review/card-news-requests";
import { dealRequests } from "../../../src/review/deal-requests";
import { beginReviewDelivery, createReviewCandidate, settleReviewDelivery, validateReviewAuthorization } from "../../../src/review/review";
import { runReviewButtons } from "../../../src/review/review-buttons-cli";
import type { ButtonCliPorts } from "../../../src/review/review-buttons-cli";
import { callbackData, CARD_REQUEST_DATA } from "../../../src/review/review-callback";
import { REVIEW_RUNTIME_PATHS } from "../../../src/review/review-publish";
import { runReviewRouteMigrate } from "../../../src/review/review-route-migrate-cli";
import type { ReviewTelegramTransport } from "../../../src/review/review-telegram";
import type { ReviewRuntime } from "../../../src/review/review-types";
import { createSlackDecisionInbox, DEFAULT_INBOX_MAX_ATTEMPTS, slackInboxPath } from "../../../src/review/slack-decision-inbox";
import { parseSlackButtonAction, parseSlackEnvelope, parseSlackMessageEvent, parseSlackSlashCommand, runSlackSocketWatch } from "../../../src/review/slack-socket";
import type { SocketConnection } from "../../../src/review/slack-socket";
import { readJobOutcome } from "../../../src/runtime/job-outcomes";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const NOW = Date.parse("2026-11-25T10:00:00Z");
const ACCOUNT = { namespace: "app", id: "111", username: "demo_acct", browserUserId: "222" } as const;
const OWNER_ID = "U0100000001";
const BOT_USER = "U0999999999";
const REVIEW_CHANNEL = "C0100000001";
const CARD_CHANNEL = "C0100000002";
const BOT_TOKEN = ["xoxb", "1234567890", "1234567890", "abcdefghijklmnopqrstuv"].join("-");
const APP_TOKEN = ["xapp", "1", "A0123456789", "1234567890123", "abcdef1234567890abcdef"].join("-");
const TG_TOKEN = "1234567:tttttttttttttttttttttttttttttttt";
const TG_CHAT = "-1005555555";

let root = "";

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(async () => {
  root = await createTempDir("slack-review-socket-");
});

afterEach(async () => {
  await removeTempDir(root);
});

class FakeSocket implements SocketConnection {
  readonly sent: string[] = [];
  closed = false;
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

  addEventListener(type: "open" | "close" | "error" | "message", listener: (event: unknown) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", {});
  }
  emit(type: "open" | "close" | "error" | "message", event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  pushEnvelope(envelope: unknown): void {
    this.emit("message", { data: JSON.stringify(envelope) });
  }
}

function fakeSlackEnvTransport() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  let seq = 10;
  const transport: ReviewTelegramTransport = {
    timeoutMs: 1_000,
    fetch: async (url, init) => {
      const parsed = new URL(url);
      if (parsed.hostname === "files.slack.com") return new Response("OK", { status: 200 });
      const method = parsed.pathname.split("/").pop() ?? "";
      const body = typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) as Record<string, unknown> : {};
      calls.push({ method, body });
      if (method === "auth.test") return Response.json({ ok: true, user_id: BOT_USER, bot_id: "B1", user: "review_bot" });
      if (method === "conversations.info") {
        const channel = parsed.searchParams.get("channel") ?? REVIEW_CHANNEL;
        return Response.json({ ok: true, channel: { id: channel, is_im: false, is_mpim: false, is_archived: false, is_member: true } });
      }
      if (method === "files.getUploadURLExternal") {
        return Response.json({ ok: true, file_id: `F${++seq}`, upload_url: `https://files.slack.com/upload/v1/${seq}` });
      }
      if (method === "files.completeUploadExternal") {
        const reqFiles = Array.isArray(body["files"]) ? (body["files"] as { id: string }[]) : [{ id: `F${seq}` }];
        const channel = typeof body["channel_id"] === "string" ? body["channel_id"] : CARD_CHANNEL;
        return Response.json({
          ok: true,
          files: reqFiles.map((file, index) => ({
            id: file.id,
            ...(index === 0 ? { shares: { private: { [channel]: [{ ts: `${1793200000 + ++seq}.123456` }] } } } : {}),
          })),
        });
      }
      if (method === "apps.connections.open") return Response.json({ ok: true, url: "wss://wss.slack.com/link/?t=1" });
      if (method === "chat.postMessage" || method === "chat.postEphemeral" || method === "chat.update") {
        return Response.json({ ok: true, channel: body["channel"] ?? REVIEW_CHANNEL, ts: `${1793200000 + ++seq}.654321` });
      }
      return Response.json({ ok: false, error: "unexpected" }, { status: 400 });
    },
  };
  return { calls, transport };
}

async function setupSlackWorkspace() {
  const stateDir = join(root, "state");
  const dataDir = join(root, "data");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const envPath = join(stateDir, "runtime.env");
  await writeFile(envPath, "SNS_PERSONA=eunji\n", { mode: 0o600 });
  await chmod(envPath, 0o600);
  const outcomesDir = join(root, "outcomes");
  await mkdir(outcomesDir, { recursive: true });
  const offsetPath = join(stateDir, "offset.json");
  const envMap: Record<string, string> = {
    SNS_PERSONA: "eunji",
    SNS_DATA_DIR: dataDir,
    THREADS_USERNAME: ACCOUNT.username,
    THREADS_USER_ID: ACCOUNT.id,
    SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId,
    SNS_ACCOUNT_NAMESPACE: "app",
    SNS_THREADS_TRANSPORT: "web-api",
    SNS_OPERATION_MODE: "review",
    SNS_REVIEW_OWNER_ID: OWNER_ID,
    SNS_REVIEW_CHAT_ID: REVIEW_CHANNEL,
    SNS_CARD_REVIEW_CHANNEL_ID: CARD_CHANNEL,
    SNS_DEAL_ENABLED: "true",
    SNS_WEB_SESSION_PATH: join(stateDir, "web-session.json"),
  };
  const secretFile: Record<string, string> = {
    SNS_SLACK_BOT_TOKEN: BOT_TOKEN,
    SNS_SLACK_BOT_USER: BOT_USER,
    SNS_SLACK_APP_TOKEN: APP_TOKEN,
    SNS_REVIEW_CHAT_ID: REVIEW_CHANNEL,
    SNS_CARD_REVIEW_CHANNEL_ID: CARD_CHANNEL,
  };
  const paths = {
    ...REVIEW_RUNTIME_PATHS,
    eunji: { ...REVIEW_RUNTIME_PATHS.eunji, envPath, dataDir, lockPath: join(stateDir, "publish.lock"), cdpUrl: "http://browser:9223" },
  };
  return {
    stateDir,
    dataDir,
    envPath,
    outcomesDir,
    offsetPath,
    envMap,
    secretFile,
    paths,
    runtime: {
      account: ACCOUNT,
      ownerUserIds: [OWNER_ID],
      chatId: REVIEW_CHANNEL,
      cardChatId: CARD_CHANNEL,
    } satisfies ReviewRuntime,
  };
}

describe("Slack Socket Mode pure parsers and listener", () => {
  test("parses button actions, message events, slash commands, and ignores bot/thread replies", () => {
    expect(parseSlackEnvelope("not-json")).toBeNull();
    const env = parseSlackEnvelope(JSON.stringify({ envelope_id: "env-1", type: "interactive", payload: { ok: 1 }, accepts_response_payload: true }));
    expect(env?.envelopeId).toBe("env-1");
    expect(env?.acceptsResponsePayload).toBe(true);

    const btn = parseSlackButtonAction({
      type: "block_actions",
      user: { id: OWNER_ID },
      channel: { id: REVIEW_CHANNEL },
      message: { ts: "1793200001.123456", text: "미리보기", blocks: [] },
      actions: [{ action_id: "a:id:hash", value: "a:id:hash", action_ts: "1793200002.1" }],
    });
    expect(btn?.press).toEqual({
      queryId: "1793200002.1",
      fromId: OWNER_ID,
      chatId: REVIEW_CHANNEL,
      threadId: null,
      messageId: "1793200001.123456",
      data: "a:id:hash",
    });

    const msg = parseSlackMessageEvent({
      type: "event_callback",
      event_id: "Ev01",
      event: { type: "message", user: OWNER_ID, channel: CARD_CHANNEL, ts: "1793200005.123456", text: "생성" },
    });
    expect(msg?.text).toBe("생성");
    expect(msg?.eventTimeMs).toBe(1_793_200_005_123);

    expect(parseSlackMessageEvent({
      type: "event_callback",
      event: { type: "message", bot_id: "B1", user: OWNER_ID, channel: CARD_CHANNEL, ts: "1793200005.123456", text: "생성" },
    })).toBeNull();
    expect(parseSlackMessageEvent({
      type: "event_callback",
      event: { type: "message", user: OWNER_ID, channel: CARD_CHANNEL, ts: "1793200006.123456", thread_ts: "1793200005.123456", text: "thread" },
    })).toBeNull();

    const slash = parseSlackSlashCommand({
      command: " /card ",
      text: "뉴스",
      user_id: OWNER_ID,
      channel_id: CARD_CHANNEL,
      trigger_id: "123.456.abc",
    });
    expect(slash?.command).toBe("/card");
    expect(slash?.triggerId).toBe("123.456.abc");
  });

  test("acknowledges envelopes synchronously before slow async handlers, deduplicates retries, and reconnects on disconnect", async () => {
    const sockets: FakeSocket[] = [];
    const socketReady = [deferred<FakeSocket>(), deferred<FakeSocket>()];
    const handled: string[] = [];
    const slowHandled = deferred();
    const handlerGate = deferred();
    const controller = new AbortController();

    const watchPromise = runSlackSocketWatch({
      openSocketUrl: async () => ({ kind: "ok", url: "wss://fake.slack.com/socket" }),
      createWebSocket: () => {
        const ws = new FakeSocket();
        const index = sockets.push(ws) - 1;
        socketReady[index]?.resolve(ws);
        return ws;
      },
      sleep: async () => {},
      signal: controller.signal,
      heartbeatIntervalMs: 0,
      onEvent: async envelope => {
        if (envelope.envelopeId === "env-slow") await handlerGate.promise;
        handled.push(envelope.envelopeId ?? "");
        if (envelope.envelopeId === "env-slow") slowHandled.resolve();
      },
    });

    const firstSocket = await socketReady[0]!.promise;
    firstSocket.pushEnvelope({ type: "hello" });
    firstSocket.pushEnvelope({ envelope_id: "env-slow", type: "events_api", payload: {} });
    expect(firstSocket.sent).toEqual([JSON.stringify({ envelope_id: "env-slow" })]);
    expect(handled).toEqual([]);

    firstSocket.pushEnvelope({ envelope_id: "env-slow", type: "events_api", payload: {} });
    firstSocket.pushEnvelope({ type: "disconnect", payload: { reason: "refresh" } });
    expect(firstSocket.closed).toBe(true);

    handlerGate.resolve();
    await slowHandled.promise;
    await socketReady[1]!.promise;
    expect(sockets.length).toBeGreaterThanOrEqual(2);
    expect(handled).toEqual(["env-slow"]);

    controller.abort();
    await watchPromise;
  });
});

describe("Slack review watch workflow and end-to-end migration", () => {
  test("watch handles approve/reject buttons, card button, /card, /deal, /persona, non-owner denial, and writes heartbeats", async () => {
    const w = await setupSlackWorkspace();
    const store = createNormalPostStore(w.dataDir, ACCOUNT.id);
    const candidate = createReviewCandidate({
      persona: "eunji",
      main: "오늘 슬랙 승인 테스트 글",
      account: ACCOUNT,
      media: null,
      createdAt: "2026-11-25T09:50:00Z",
      publicMediaRoot: join(w.dataDir, "media"),
      normalTheme: "reciprocity-invite",
    });
    const sending = beginReviewDelivery(candidate, {
      attemptId: "slack-preview-1",
      chatId: REVIEW_CHANNEL,
      at: "2026-11-25T09:51:00Z",
    });
    const previewTs = "1793200001.123456";
    const sent = settleReviewDelivery(sending, { state: "sent", at: "2026-11-25T09:51:05Z", messageId: previewTs });
    const rejectCandidate = createReviewCandidate({
      persona: "eunji",
      main: "오늘 슬랙 거절 테스트 글",
      account: ACCOUNT,
      media: null,
      createdAt: "2026-11-25T09:50:30Z",
      publicMediaRoot: join(w.dataDir, "media"),
      normalTheme: "reciprocity-invite",
    });
    const rejectSending = beginReviewDelivery(rejectCandidate, {
      attemptId: "slack-preview-2",
      chatId: REVIEW_CHANNEL,
      at: "2026-11-25T09:51:10Z",
    });
    const rejectTs = "1793200002.123456";
    const rejectSent = settleReviewDelivery(rejectSending, { state: "sent", at: "2026-11-25T09:51:15Z", messageId: rejectTs });
    if (!(await store.lock())) throw new Error("lock_failed");
    try {
      await store.save(candidate);
      await store.save(sending, candidate);
      await store.save(sent, sending);
      await store.save(rejectCandidate);
      await store.save(rejectSending, rejectCandidate);
      await store.save(rejectSent, rejectSending);
    } finally {
      await store.unlock();
    }

    const { calls, transport } = fakeSlackEnvTransport();
    const sockets: FakeSocket[] = [];
    const socketReady = deferred<FakeSocket>();
    const connected = deferred();
    const handledEnvelopes = new Map<string, Deferred>();
    const envelopeDone = (envelopeId: string) => {
      const done = deferred();
      handledEnvelopes.set(envelopeId, done);
      return done.promise;
    };
    const controller = new AbortController();
    let tickNow = NOW;

    const ports: ButtonCliPorts = {
      publishTransport: "web-api",
      environment: async () => w.envMap,
      processEnv: {
        SNS_ENV_PATH: w.envPath,
        SNS_DATA_DIR: w.dataDir,
        SNS_JOB_OUTCOMES_DIR: w.outcomesDir,
      },
      paths: w.paths,
      telegramEnvironment: async () => w.secretFile,
      transport,
      now: () => ++tickNow,
      offsetPath: w.offsetPath,
      stdin: async () => "",
      outcomesDir: w.outcomesDir,
      abortSignal: controller.signal,
      heartbeatIntervalMs: 0,
      socketWatch: watchPorts => runSlackSocketWatch({
        ...watchPorts,
        createWebSocket: () => {
          const ws = new FakeSocket();
          sockets.push(ws);
          socketReady.resolve(ws);
          return ws;
        },
        onConnected: async () => {
          try { await watchPorts.onConnected?.(); }
          finally { connected.resolve(); }
        },
        onEvent: async envelope => {
          try { await watchPorts.onEvent(envelope); }
          finally {
            if (envelope.envelopeId !== null) handledEnvelopes.get(envelope.envelopeId)?.resolve();
          }
        },
        sleep: async () => {},
      }),
    };

    const runPromise = runReviewButtons(["watch"], ports);
    const ws = await socketReady.promise;
    ws.pushEnvelope({ type: "hello" });
    await connected.promise;

    const allDone = Promise.all([
      "env-approve",
      "env-reject",
      "env-card-btn",
      "env-card-slash",
      "env-card-nonowner-in-review",
      "env-deal-slash",
      "env-persona",
      "env-persona-slash",
    ].map(envelopeDone));

    const approveData = callbackData("approve", candidate.id, candidate.ownerReview!.contentHash)!;
    ws.pushEnvelope({
      envelope_id: "env-approve",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: OWNER_ID },
        channel: { id: REVIEW_CHANNEL },
        message: { ts: previewTs, text: "오늘 슬랙 승인 테스트 글", blocks: [] },
        actions: [{ action_id: approveData, value: approveData, action_ts: "1793200010.1" }],
      },
    });
    const rejectData = callbackData("reject", rejectCandidate.id, rejectCandidate.ownerReview!.contentHash)!;
    ws.pushEnvelope({
      envelope_id: "env-reject",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: OWNER_ID },
        channel: { id: REVIEW_CHANNEL },
        message: { ts: rejectTs, text: "오늘 슬랙 거절 테스트 글", blocks: [] },
        actions: [{ action_id: rejectData, value: rejectData, action_ts: "1793200010.2" }],
      },
    });
    ws.pushEnvelope({
      envelope_id: "env-card-btn",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: OWNER_ID },
        channel: { id: CARD_CHANNEL },
        message: { ts: "1793200011.123456", text: "카드뉴스 제어", blocks: [] },
        actions: [{ action_id: CARD_REQUEST_DATA, value: CARD_REQUEST_DATA, action_ts: "1793200011.2" }],
      },
    });
    ws.pushEnvelope({
      envelope_id: "env-card-slash",
      type: "slash_commands",
      payload: { command: "/card", text: "", user_id: OWNER_ID, channel_id: CARD_CHANNEL, trigger_id: "tr_card_1" },
    });
    ws.pushEnvelope({
      envelope_id: "env-card-nonowner-in-review",
      type: "slash_commands",
      payload: { command: "/card", text: "", user_id: "U0888888888", channel_id: REVIEW_CHANNEL, trigger_id: "tr_card_bad" },
    });
    ws.pushEnvelope({
      envelope_id: "env-deal-slash",
      type: "slash_commands",
      payload: { command: "/deal", text: "", user_id: OWNER_ID, channel_id: CARD_CHANNEL, trigger_id: "tr_deal_1" },
    });
    ws.pushEnvelope({
      envelope_id: "env-persona",
      type: "events_api",
      payload: {
        type: "event_callback",
        event_id: "EvPersona1",
        event: { type: "message", user: OWNER_ID, channel: REVIEW_CHANNEL, ts: "1793200020.123456", text: "/persona 오늘 카페 갔다" },
      },
    });
    ws.pushEnvelope({
      envelope_id: "env-persona-slash",
      type: "slash_commands",
      payload: { command: "/persona", text: "커피를 좋아한다", user_id: OWNER_ID, channel_id: REVIEW_CHANNEL, trigger_id: "tr_persona_1" },
    });

    await allDone;
    controller.abort();
    const res = await runPromise;
    expect(res).toEqual({ code: 0, value: { status: "watched", provider: "slack" } });

    const savedDrafts = (await store.read()).drafts;
    const saved = savedDrafts.find(d => d.id === candidate.id)!;
    const rejectedSaved = savedDrafts.find(d => d.id === rejectCandidate.id)!;
    expect(saved.ownerReview?.approval?.selection.ownerMessage.source).toBe("slack-owner");
    expect(saved.ownerReview?.approval?.selection.ownerMessage.callback?.previewMessageId).toBe(previewTs);
    expect(rejectedSaved.ownerReview?.rejection?.ownerMessage.source).toBe("slack-owner");
    expect(calls.some(c => c.method === "chat.update" && c.body["ts"] === previewTs)).toBe(false);
    expect(calls.some(c => c.method === "chat.update" && c.body["ts"] === rejectTs)).toBe(true);

    const cardState = await cardRequests(w.dataDir, w.runtime).read();
    expect(cardState.control?.state).toBe("sent");
    expect(typeof cardState.control?.messageId).toBe("string");
    expect(cardState.requests.map(r => r.id)).toEqual(["card-slack-1793200011.2", "card-slack-tr_card_1"]);

    const dealState = await dealRequests(w.dataDir, w.runtime).read();
    expect(dealState.map(r => r.id)).toEqual(["deal-slack-tr_deal_1"]);

    const authority = await resolvePersonaInputAuthority(ports);
    const evidence = await (await openPersonaInputStore(authority)).read();
    const slackInputs = evidence.sources.filter(s => s.source === "slack-owner-persona" && s.classification === "declaration");
    expect(slackInputs.some(s => s.declaration?.value.includes("오늘 카페 갔다"))).toBe(true);
    expect(slackInputs.some(s => s.declaration?.value.includes("커피를 좋아한다"))).toBe(true);

    const outcome = await readJobOutcome(w.outcomesDir, "review-buttons");
    expect(outcome?.status).toBe("watched");
    expect(outcome?.consecutiveFailures).toBe(0);

    expect(calls.some(c => c.method === "chat.postEphemeral" && c.body["channel"] === REVIEW_CHANNEL && c.body["user"] === OWNER_ID)).toBe(true);
    expect(calls.some(c => c.method === "chat.postEphemeral" && c.body["channel"] === REVIEW_CHANNEL && c.body["user"] === "U0888888888")).toBe(true);
  });

  test("a reject pressed while the account lock is held is kept and recorded once the lock frees", async () => {
    const w = await setupSlackWorkspace();
    const store = createNormalPostStore(w.dataDir, ACCOUNT.id);
    const candidate = createReviewCandidate({
      persona: "eunji",
      main: "잠금 경합 거절 테스트",
      account: ACCOUNT,
      media: null,
      createdAt: "2026-11-25T09:50:00Z",
      publicMediaRoot: join(w.dataDir, "media"),
      normalTheme: "reciprocity-invite",
    });
    const sending = beginReviewDelivery(candidate, {
      attemptId: "slack-preview-busy",
      chatId: REVIEW_CHANNEL,
      at: "2026-11-25T09:51:00Z",
    });
    const previewTs = "1793200010.123456";
    const sent = settleReviewDelivery(sending, { state: "sent", at: "2026-11-25T09:51:05Z", messageId: previewTs });
    if (!(await store.lock())) throw new Error("lock_failed");
    try {
      await store.save(candidate);
      await store.save(sending, candidate);
      await store.save(sent, sending);
    } finally {
      await store.unlock();
    }

    const { calls, transport } = fakeSlackEnvTransport();
    const socketReady = deferred<FakeSocket>();
    const connected = deferred();
    const handledEnvelopes = new Map<string, Deferred>();
    const envelopeDone = (envelopeId: string) => {
      const done = deferred();
      handledEnvelopes.set(envelopeId, done);
      return done.promise;
    };
    let capturedOnHeartbeat: (() => Promise<void> | void) | undefined;
    const controller = new AbortController();
    let clockNow = NOW;

    const runPromise = runReviewButtons(["watch"], {
      publishTransport: "web-api",
      environment: async () => w.envMap,
      processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir, SNS_JOB_OUTCOMES_DIR: w.outcomesDir },
      paths: w.paths,
      telegramEnvironment: async () => w.secretFile,
      transport,
      now: () => clockNow,
      sleep: async () => {},
      offsetPath: w.offsetPath,
      stdin: async () => "",
      outcomesDir: w.outcomesDir,
      abortSignal: controller.signal,
      heartbeatIntervalMs: 0,
      socketWatch: watchPorts => {
        capturedOnHeartbeat = watchPorts.onHeartbeat;
        return runSlackSocketWatch({
          ...watchPorts,
          createWebSocket: () => {
            const ws = new FakeSocket();
            socketReady.resolve(ws);
            return ws;
          },
          onConnected: async () => {
            try { await watchPorts.onConnected?.(); }
            finally { connected.resolve(); }
          },
          onEvent: async envelope => {
            try { await watchPorts.onEvent(envelope); }
            finally {
              if (envelope.envelopeId !== null) handledEnvelopes.get(envelope.envelopeId)?.resolve();
            }
          },
          sleep: async () => {},
        });
      },
    });

    const ws = await socketReady.promise;
    ws.pushEnvelope({ type: "hello" });
    await connected.promise;

    if (!(await store.lock())) throw new Error("test_lock_failed");
    const inbox = createSlackDecisionInbox(slackInboxPath(w.offsetPath));
    const rejectData = callbackData("reject", candidate.id, candidate.ownerReview!.contentHash)!;
    const payload = {
      type: "block_actions",
      user: { id: OWNER_ID },
      channel: { id: REVIEW_CHANNEL },
      message: { ts: previewTs, text: candidate.main, blocks: [] },
      actions: [{ action_id: rejectData, value: rejectData, action_ts: "1793200015.1" }],
    };

    const receivedAt = NOW + 5_000;
    clockNow = receivedAt;
    const firstDone = envelopeDone("env-busy-1");
    ws.pushEnvelope({ envelope_id: "env-busy-1", type: "interactive", payload });
    await firstDone;

    expect((await lstat(inbox.path)).mode & 0o777).toBe(0o600);
    expect(await inbox.pending()).toHaveLength(1);
    expect((await inbox.pending())[0]?.receivedAt).toBe(receivedAt);
    expect((await store.read()).drafts.find(d => d.id === candidate.id)?.ownerReview?.rejection).toBeUndefined();
    expect(calls.some(c => c.method === "chat.postEphemeral" && c.body["text"] === "잠시 후 기록돼요")).toBe(true);

    await store.unlock();
    clockNow = NOW + 120_000;
    await capturedOnHeartbeat?.();

    const afterDrain = (await store.read()).drafts.find(d => d.id === candidate.id)!;
    expect(afterDrain.ownerReview?.rejection).toBeDefined();
    expect(afterDrain.ownerReview?.rejection?.ownerMessage.at).toBe(new Date(receivedAt).toISOString());
    expect(await inbox.pending()).toEqual([]);
    expect((await inbox.read()).entries).toEqual([]);

    // Duplicate check MUST push a NEW envelope_id with the same payload (slack-socket drops repeated envelope_id).
    const dupDone = envelopeDone("env-busy-dup-2");
    ws.pushEnvelope({ envelope_id: "env-busy-dup-2", type: "interactive", payload });
    await dupDone;

    const afterDup = (await store.read()).drafts.find(d => d.id === candidate.id)!;
    expect(afterDup.ownerReview?.rejection).toEqual(afterDrain.ownerReview?.rejection);
    expect(calls.some(c => c.method === "chat.postEphemeral" && c.body["text"] === "이미 거절된 글이에요.")).toBe(true);
    expect(await inbox.pending()).toEqual([]);

    controller.abort();
    const res = await runPromise;
    expect(res).toEqual({ code: 0, value: { status: "watched", provider: "slack" } });
  });

  test("a Slack press that throws on store.read is kept in the inbox, records slack_event_failed, and is recorded on next drain", async () => {
    const w = await setupSlackWorkspace();
    const realStore = createNormalPostStore(w.dataDir, ACCOUNT.id);
    const candidate = createReviewCandidate({
      persona: "eunji",
      main: "일시적 읽기 오류 복구 테스트",
      account: ACCOUNT,
      media: null,
      createdAt: "2026-11-25T09:50:00Z",
      publicMediaRoot: join(w.dataDir, "media"),
      normalTheme: "reciprocity-invite",
    });
    const sending = beginReviewDelivery(candidate, {
      attemptId: "slack-preview-err",
      chatId: REVIEW_CHANNEL,
      at: "2026-11-25T09:51:00Z",
    });
    const previewTs = "1793200020.123456";
    const sent = settleReviewDelivery(sending, { state: "sent", at: "2026-11-25T09:51:05Z", messageId: previewTs });
    if (!(await realStore.lock())) throw new Error("lock_failed");
    try {
      await realStore.save(candidate);
      await realStore.save(sending, candidate);
      await realStore.save(sent, sending);
    } finally {
      await realStore.unlock();
    }

    let failReads = 1;
    const { calls, transport } = fakeSlackEnvTransport();
    const socketReady = deferred<FakeSocket>();
    const connected = deferred();
    const errorSeen = deferred();
    let capturedOnHeartbeat: (() => Promise<void> | void) | undefined;
    const controller = new AbortController();
    let clockNow = NOW;

    const runPromise = runReviewButtons(["watch"], {
      publishTransport: "web-api",
      environment: async () => w.envMap,
      processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir, SNS_JOB_OUTCOMES_DIR: w.outcomesDir },
      paths: w.paths,
      telegramEnvironment: async () => w.secretFile,
      transport,
      now: () => clockNow,
      offsetPath: w.offsetPath,
      stdin: async () => "",
      outcomesDir: w.outcomesDir,
      abortSignal: controller.signal,
      heartbeatIntervalMs: 0,
      store: () => ({
        ...realStore,
        read: async () => {
          if (failReads > 0) {
            failReads--;
            throw new Error("transient_read_io");
          }
          return realStore.read();
        },
      }),
      socketWatch: watchPorts => {
        capturedOnHeartbeat = watchPorts.onHeartbeat;
        return runSlackSocketWatch({
          ...watchPorts,
          createWebSocket: () => {
            const ws = new FakeSocket();
            socketReady.resolve(ws);
            return ws;
          },
          onConnected: async () => {
            try { await watchPorts.onConnected?.(); }
            finally { connected.resolve(); }
          },
          onError: error => {
            watchPorts.onError?.(error);
            errorSeen.resolve();
          },
          sleep: async () => {},
        });
      },
    });

    const ws = await socketReady.promise;
    ws.pushEnvelope({ type: "hello" });
    await connected.promise;

    const receivedAt = NOW + 2_000;
    clockNow = receivedAt;
    const rejectData = callbackData("reject", candidate.id, candidate.ownerReview!.contentHash)!;
    ws.pushEnvelope({
      envelope_id: "env-read-err-1",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: OWNER_ID },
        channel: { id: REVIEW_CHANNEL },
        message: { ts: previewTs, text: candidate.main, blocks: [] },
        actions: [{ action_id: rejectData, value: rejectData, action_ts: "1793200025.1" }],
      },
    });
    await errorSeen.promise;

    const inbox = createSlackDecisionInbox(slackInboxPath(w.offsetPath));
    const pending = await inbox.pending();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.attempts).toBe(1);
    expect(calls.some(c => c.method === "chat.postEphemeral" && c.body["text"] === "잠시 후 기록돼요")).toBe(true);
    expect((await realStore.read()).drafts.find(d => d.id === candidate.id)?.ownerReview?.rejection).toBeUndefined();

    clockNow = NOW + 60_000;
    await capturedOnHeartbeat?.();

    const saved = (await realStore.read()).drafts.find(d => d.id === candidate.id)!;
    expect(saved.ownerReview?.rejection?.ownerMessage.at).toBe(new Date(receivedAt).toISOString());
    expect(await inbox.pending()).toEqual([]);

    controller.abort();
    await runPromise;

    const outcome = await readJobOutcome(w.outcomesDir, "review-buttons");
    expect(outcome?.status).toBe("watched");
    expect(outcome?.history?.some(run => run.status === "slack_event_failed" && run.exitCode === 1)).toBe(true);
  });

  test("a poison inbox entry stops retrying after bounded attempts and records terminal failure without blocking entries behind it", async () => {
    const w = await setupSlackWorkspace();
    const store = createNormalPostStore(w.dataDir, ACCOUNT.id);
    const candidate = createReviewCandidate({
      persona: "eunji",
      main: "독성 항목 뒤 정상 거절 처리 테스트",
      account: ACCOUNT,
      media: null,
      createdAt: "2026-11-25T09:50:00Z",
      publicMediaRoot: join(w.dataDir, "media"),
      normalTheme: "reciprocity-invite",
    });
    const sending = beginReviewDelivery(candidate, {
      attemptId: "slack-preview-poison",
      chatId: REVIEW_CHANNEL,
      at: "2026-11-25T09:51:00Z",
    });
    const previewTs = "1793200030.123456";
    const sent = settleReviewDelivery(sending, { state: "sent", at: "2026-11-25T09:51:05Z", messageId: previewTs });
    if (!(await store.lock())) throw new Error("lock_failed");
    try {
      await store.save(candidate);
      await store.save(sending, candidate);
      await store.save(sent, sending);
    } finally {
      await store.unlock();
    }

    const { transport } = fakeSlackEnvTransport();
    const socketReady = deferred<FakeSocket>();
    const connected = deferred();
    const errorWaiters: Deferred[] = [];
    const nextError = () => {
      const d = deferred();
      errorWaiters.push(d);
      return d.promise;
    };
    let capturedOnHeartbeat: (() => Promise<void> | void) | undefined;
    const controller = new AbortController();

    const runPromise = runReviewButtons(["watch"], {
      publishTransport: "web-api",
      environment: async () => w.envMap,
      processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir, SNS_JOB_OUTCOMES_DIR: w.outcomesDir },
      paths: w.paths,
      telegramEnvironment: async () => w.secretFile,
      transport,
      now: () => NOW,
      offsetPath: w.offsetPath,
      stdin: async () => "",
      outcomesDir: w.outcomesDir,
      abortSignal: controller.signal,
      heartbeatIntervalMs: 0,
      personaStore: async () => { throw new Error("poison_persona_store"); },
      socketWatch: watchPorts => {
        capturedOnHeartbeat = watchPorts.onHeartbeat;
        return runSlackSocketWatch({
          ...watchPorts,
          createWebSocket: () => {
            const ws = new FakeSocket();
            socketReady.resolve(ws);
            return ws;
          },
          onConnected: async () => {
            try { await watchPorts.onConnected?.(); }
            finally { connected.resolve(); }
          },
          onError: error => {
            watchPorts.onError?.(error);
            errorWaiters.shift()?.resolve();
          },
          sleep: async () => {},
        });
      },
    });

    const ws = await socketReady.promise;
    ws.pushEnvelope({ type: "hello" });
    await connected.promise;

    const err1 = nextError();
    ws.pushEnvelope({
      envelope_id: "env-poison-1",
      type: "slash_commands",
      payload: { command: "/persona", text: "반복 오류", user_id: OWNER_ID, channel_id: REVIEW_CHANNEL, trigger_id: "tr_poison_1" },
    });
    await err1;

    const err2 = nextError();
    const rejectData = callbackData("reject", candidate.id, candidate.ownerReview!.contentHash)!;
    ws.pushEnvelope({
      envelope_id: "env-behind-1",
      type: "interactive",
      payload: {
        type: "block_actions",
        user: { id: OWNER_ID },
        channel: { id: REVIEW_CHANNEL },
        message: { ts: previewTs, text: candidate.main, blocks: [] },
        actions: [{ action_id: rejectData, value: rejectData, action_ts: "1793200035.1" }],
      },
    });
    await err2;

    const inbox = createSlackDecisionInbox(slackInboxPath(w.offsetPath));
    expect((await inbox.pending()).map(e => [e.eventId, e.attempts])).toEqual([
      ["slash:tr_poison_1", 2],
      ["interactive:1793200035.1", 0],
    ]);
    // While the poison entry still has attempts left, the entry behind it waits in arrival order.
    expect((await store.read()).drafts.find(d => d.id === candidate.id)?.ownerReview?.rejection).toBeUndefined();

    for (let attempt = 3; attempt < DEFAULT_INBOX_MAX_ATTEMPTS; attempt++) {
      await Promise.resolve(capturedOnHeartbeat?.()).catch(() => {});
    }
    expect((await store.read()).drafts.find(d => d.id === candidate.id)?.ownerReview?.rejection).toBeUndefined();

    // Final attempt transitions poison entry to terminal "failed" and immediately drains the valid reject behind it.
    await capturedOnHeartbeat?.();

    expect(await inbox.pending()).toEqual([]);
    expect((await inbox.read()).entries).toMatchObject([{
      eventId: "slash:tr_poison_1",
      status: "failed",
      attempts: DEFAULT_INBOX_MAX_ATTEMPTS,
    }]);
    expect((await store.read()).drafts.find(d => d.id === candidate.id)?.ownerReview?.rejection).toBeDefined();

    controller.abort();
    await runPromise;

    const outcome = await readJobOutcome(w.outcomesDir, "review-buttons");
    expect(outcome?.status).toBe("slack_event_failed");
    expect(outcome?.exitCode).toBe(1);
  });

  test("records slack_unavailable outcome when openSocketUrl fails or returns error", async () => {
    const w = await setupSlackWorkspace();
    const transport: ReviewTelegramTransport = {
      timeoutMs: 1_000,
      fetch: async url => {
        const method = new URL(url).pathname.split("/").pop();
        if (method === "auth.test") return Response.json({ ok: true, user_id: BOT_USER, bot_id: "B1", user: "review_bot" });
        return new Response(JSON.stringify({ ok: false, error: "invalid_auth" }), { status: 401 });
      },
    };
    const controller = new AbortController();
    const res = await runReviewButtons(["watch"], {
      publishTransport: "web-api",
      environment: async () => w.envMap,
      processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir, SNS_JOB_OUTCOMES_DIR: w.outcomesDir },
      paths: w.paths,
      telegramEnvironment: async () => w.secretFile,
      transport,
      now: () => NOW,
      offsetPath: w.offsetPath,
      stdin: async () => "",
      outcomesDir: w.outcomesDir,
      abortSignal: controller.signal,
      socketWatch: async watchPorts => {
        const opened = await watchPorts.openSocketUrl();
        if (opened.kind !== "ok") watchPorts.onError?.(opened);
      },
    });
    expect(res).toEqual({ code: 0, value: { status: "watched", provider: "slack" } });
    const outcome = await readJobOutcome(w.outcomesDir, "review-buttons");
    expect(outcome?.status).toBe("slack_unavailable");
    expect(outcome?.consecutiveFailures).toBe(1);
    expect(outcome?.error).toBe("auth");
  });

  test("Telegram watch fallback records paused without dedicated flag and preserves existing Telegram drafts", async () => {
    const w = await setupSlackWorkspace();
    const tgEnv = {
      SNS_PERSONA: "eunji",
      SNS_DATA_DIR: w.dataDir,
      THREADS_USERNAME: ACCOUNT.username,
      THREADS_USER_ID: ACCOUNT.id,
      SNS_BROWSER_ACCOUNT_ID: ACCOUNT.browserUserId,
      SNS_ACCOUNT_NAMESPACE: "app",
      SNS_THREADS_TRANSPORT: "web-api",
      SNS_OPERATION_MODE: "review",
      SNS_REVIEW_OWNER_ID: "1001",
      SNS_REVIEW_CHAT_ID: TG_CHAT,
      SNS_REVIEW_THREAD_ID: "5",
    };
    const tgSecret = {
      SNS_TELEGRAM_BOT_TOKEN: TG_TOKEN,
      SNS_TELEGRAM_BOT_USERNAME: "SnsReviewBot",
      SNS_REVIEW_CHAT_ID: TG_CHAT,
      SNS_REVIEW_THREAD_ID: "5",
    };
    const res = await runReviewButtons(["watch"], {
      publishTransport: "web-api",
      environment: async () => tgEnv,
      processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir, SNS_JOB_OUTCOMES_DIR: w.outcomesDir },
      paths: w.paths,
      telegramEnvironment: async () => tgSecret,
      transport: { timeoutMs: 1_000, fetch: async () => Response.json({ ok: true }) },
      now: () => NOW,
      offsetPath: w.offsetPath,
      stdin: async () => "",
      outcomesDir: w.outcomesDir,
    });
    expect(res).toEqual({ code: 0, value: { status: "paused", reason: "review_bot_not_dedicated" } });
    const outcome = await readJobOutcome(w.outcomesDir, "review-buttons");
    expect(outcome?.status).toBe("paused");
    expect(outcome?.consecutiveFailures).toBe(0);

    const legacy = createReviewCandidate({
      persona: "eunji",
      main: "레거시 텔레그램 승인 검증",
      account: ACCOUNT,
      media: null,
      createdAt: "2026-10-31T08:00:00Z",
      publicMediaRoot: join(w.dataDir, "media"),
    });
    const sent = settleReviewDelivery(
      beginReviewDelivery(legacy, { attemptId: "tg-1", chatId: TG_CHAT, threadId: 5, at: "2026-10-31T08:01:00Z" }),
      { state: "sent", at: "2026-10-31T08:01:02Z", messageId: 42 },
    );
    const tgAuth = validateReviewAuthorization(
      {
        ...sent,
        ownerReview: {
          ...sent.ownerReview!,
          approval: {
            version: 1,
            approvalHash: "0".repeat(64),
            selection: {
              candidateId: sent.id,
              persona: "eunji",
              kind: "text",
              main: sent.main,
              contentHash: sent.ownerReview!.contentHash,
              mediaSha256: null,
              account: ACCOUNT,
              ownerMessage: {
                source: "telegram-owner",
                reference: "callback-now-q1",
                text: "approve",
                at: "2026-10-31T08:02:00Z",
                userId: "1001",
                chatId: TG_CHAT,
                threadId: 5,
                callback: { queryId: "q1", previewMessageId: 42 },
              },
            },
          },
        },
      } as NormalDraft,
      { account: ACCOUNT, ownerUserIds: ["1001"], chatId: TG_CHAT, threadId: 5 },
    );
    expect(tgAuth.status).toBe("refused");
  });

  test("approved-dispatch-cli, card-auto-dispatch, and review-route-migrate-cli operate end-to-end with Slack", async () => {
    const w = await setupSlackWorkspace();
    const store = createNormalPostStore(w.dataDir, ACCOUNT.id);
    const candidate = createReviewCandidate({
      persona: "eunji",
      main: "슬랙 게시 결과 테스트",
      account: ACCOUNT,
      media: null,
      createdAt: "2026-11-25T09:50:00Z",
      publicMediaRoot: join(w.dataDir, "media"),
      normalTheme: "reciprocity-invite",
    });
    const sending = beginReviewDelivery(candidate, { attemptId: "slack-p1", chatId: REVIEW_CHANNEL, at: "2026-11-25T09:51:00Z" });
    const sent = settleReviewDelivery(sending, { state: "sent", at: "2026-11-25T09:51:01Z", messageId: "1793200001.123456" });
    if (!(await store.lock())) throw new Error("lock_failed");
    try {
      await store.save(candidate);
      await store.save(sending, candidate);
      await store.save(sent, sending);
    } finally {
      await store.unlock();
    }

    const { calls, transport } = fakeSlackEnvTransport();
    const approveData = callbackData("approve", candidate.id, candidate.ownerReview!.contentHash)!;
    const applied = await runReviewButtons(["apply"], {
      publishTransport: "web-api",
      environment: async () => w.envMap,
      processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir },
      paths: w.paths,
      telegramEnvironment: async () => w.secretFile,
      transport,
      now: () => NOW,
      offsetPath: w.offsetPath,
      stdin: async () => JSON.stringify({
        type: "block_actions",
        user: { id: OWNER_ID },
        channel: { id: REVIEW_CHANNEL },
        message: { ts: "1793200001.123456", text: candidate.main, blocks: [] },
        actions: [{ action_id: approveData, value: approveData, action_ts: "1793200002.1" }],
      }),
    });
    expect(applied.code).toBe(0);

    const dispatched = await runApprovedDispatch(candidate.id, {
      telegramEnvironment: async () => w.secretFile,
      transport,
      publish: {
        publishTransport: "browser",
        environment: async () => w.envMap,
        processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir, SNS_CDP_URL: w.paths.eunji.cdpUrl },
        paths: w.paths,
        stageRoot: join(w.stateDir, "stage"),
        now: () => NOW + 1_000,
        identity: async () => ({
          status: async () => ({ status: "ok", value: { source: "threads-web-graphql", capturedAt: NOW, browserUserId: ACCOUNT.browserUserId, username: ACCOUNT.username } }),
          close: async () => {},
        }),
        text: async () => ({
          publish: async () => ({ status: "published", id: "18000000000000001", permalink: "https://www.threads.com/@demo_acct/post/C1234567890" }),
          close: async () => {},
        }),
        photo: async () => { throw new Error("unused"); },
        reader: async () => ({ read: async () => null, close: async () => {} }),
      },
    });
    expect(dispatched.status).toBe("published");
    expect((dispatched as { receipt?: string; marked?: string }).receipt).toBe("sent");
    expect((dispatched as { receipt?: string; marked?: string }).marked).toBe("done");
    expect(calls.some(c => c.method === "chat.postMessage" && c.body["channel"] === REVIEW_CHANNEL)).toBe(true);

    await mkdir(join(w.dataDir, "review-assets"), { recursive: true, mode: 0o700 });
    const slides = await Promise.all([1, 2, 3, 4, 5].map(async i => {
      const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, i, 0xff, 0xd9]);
      const path = join(w.dataDir, "review-assets", `card-${i}.jpg`);
      await writeFile(path, bytes);
      return {
        path,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mimeType: "image/jpeg" as const,
        referenceSha256: ["b".repeat(64)],
      };
    }));
    const cardDraft = {
      ...createReviewCandidate({
        persona: "eunji",
        main: "자동 카드 영수증 테스트",
        account: ACCOUNT,
        media: slides[0]!,
        slides,
        createdAt: "2026-11-25T09:50:00Z",
        publicMediaRoot: join(w.dataDir, "media"),
        normalTheme: "card-news",
      }),
      cardCandidate: {
        day: "2026-11-25",
        number: 1,
        total: 1,
        tick: Math.floor(Date.parse("2026-11-25T09:50:00Z") / 600_000),
        requestId: "card-auto-2026-11-25-1",
        articles: [{ url: "https://example.com/1", title: "테스트 기사" }],
      },
    };
    const cardSending = beginReviewDelivery(cardDraft, {
      attemptId: "auto-p1",
      chatId: CARD_CHANNEL,
      at: new Date(NOW).toISOString(),
    });
    const cardSent = settleReviewDelivery(cardSending, {
      state: "sent",
      at: new Date(NOW + 100).toISOString(),
      messageId: "1793200003.123456",
    });
    const autoDraft: AutoCardDraft = {
      ...cardSent,
      autoPublish: {
        grant: "SNS_CARD_AUTO_PUBLISH",
        at: new Date(NOW + 200).toISOString(),
        contentHash: cardDraft.ownerReview!.contentHash,
        requestId: "card-auto-2026-11-25-1",
      },
    };
    const autoPublishing: AutoCardDraft = {
      ...autoDraft,
      status: "publishing",
      publishChannel: "graph",
      mainAttemptedAt: new Date(NOW + 300).toISOString(),
      images: slides.map(s => s.path),
    };
    if (!(await store.lock())) throw new Error("lock_failed");
    try {
      await store.save(cardDraft);
      await store.save(cardSending, cardDraft);
      await store.save(cardSent, cardSending);
      await store.save(autoDraft, cardSent);
      await store.save(autoPublishing, autoDraft);
    } finally {
      await store.unlock();
    }
    const autoRes = await runAutomaticCardDispatch(cardDraft.id, {
      telegramEnvironment: async () => w.secretFile,
      transport,
      publish: {
        publishTransport: "graph",
        environment: async () => ({ ...w.envMap, SNS_CARD_AUTO_PUBLISH: "true" }),
        processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir, SNS_CDP_URL: w.paths.eunji.cdpUrl },
        paths: w.paths,
        stageRoot: join(w.stateDir, "stage"),
        now: () => NOW + 2_000,
        identity: async () => { throw new Error("unused"); },
        text: async () => { throw new Error("unused"); },
        photo: async () => { throw new Error("unused"); },
        reader: async () => { throw new Error("unused"); },
      },
    });
    expect(autoRes.status).toBe("unresolved");
    if ("receipt" in autoRes) expect(autoRes.receipt).toBe("sent");

    const cardPath = join(w.dataDir, `card-news-requests-${ACCOUNT.id}.json`);
    const dealPath = join(w.dataDir, `deal-requests-${ACCOUNT.id}.json`);
    await writeFile(cardPath, JSON.stringify({
      version: 1,
      binding: JSON.stringify({ account: { namespace: "app", id: ACCOUNT.id, browserUserId: ACCOUNT.browserUserId }, chatId: TG_CHAT, threadId: 55, owners: ["1001"] }),
      requests: [{ id: "card-1", requestedAt: "2026-11-25T09:00:00.000Z", source: "button", requesterId: "1001", status: "done", reason: null }],
      control: { state: "sent", messageId: 99 },
    }));
    await writeFile(dealPath, JSON.stringify({
      version: 1,
      binding: JSON.stringify([ACCOUNT, TG_CHAT, 55, ["1001"]]),
      requests: [{ id: "deal-1", at: "2026-11-25T09:00:00.000Z", status: "done", reason: null }],
    }));

    const migratePorts = {
      publishTransport: "web-api" as const,
      environment: async () => w.envMap,
      processEnv: { SNS_ENV_PATH: w.envPath, SNS_DATA_DIR: w.dataDir },
      paths: w.paths,
    };
    const plan = await runReviewRouteMigrate(["plan"], migratePorts);
    expect(plan.code).toBe(0);
    expect(plan.value.status).toBe("planned");

    const migrated = await runReviewRouteMigrate(["execute"], migratePorts);
    expect(migrated.code).toBe(0);
    expect(migrated.value.status).toBe("migrated");
    expect((await lstat(`${cardPath.slice(0, -5)}.pre-slack.bak.json`)).mode & 0o777).toBe(0o600);

    const cardMigrated = JSON.parse(await readFile(cardPath, "utf8")) as { control: unknown; requests: unknown[] };
    expect(cardMigrated.control).toBeNull();
    expect(cardMigrated.requests.length).toBe(1);

    const unchanged = await runReviewRouteMigrate(["execute"], migratePorts);
    expect(unchanged.code).toBe(0);
    if (unchanged.value.status === "migrated") {
      expect(unchanged.value.files.every(f => f.action === "unchanged")).toBe(true);
    }

    await writeFile(cardPath, "{corrupt json");
    const badJson = await runReviewRouteMigrate(["plan"], migratePorts);
    expect(badJson).toEqual({ code: 1, value: { status: "error", reason: "invalid_card_requests" } });
  });
});
