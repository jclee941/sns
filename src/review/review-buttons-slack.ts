import { isRecord as object } from "../config/record";
import { PersonaEvidenceError } from "../content/persona-evidence";
import type { JobOutcome } from "../runtime/job-outcomes";
import { acceptSlackCardRequest, cardRequests, ensureCardControl, isSlackCardText } from "./card-news-requests";
import { acceptSlackDealRequest, isSlackDealText } from "./deal-requests";
import { openPersonaInputStore, recordSlackPersonaInput, resolvePersonaInputAuthority } from "./persona-input";
import { storeOf } from "./publish-runtime";
import type { ResolvedRuntime } from "./publish-runtime";
import { buttonFeedback, recordNormalizedButtonDecision } from "./review-buttons";
import type { ButtonDecision } from "./review-buttons";
import {
  ButtonCliError, errorReasonOf, lockStore, unavailable,
  type ButtonCliPorts, type ButtonCliResult, type OutcomeRecorder, type Reported,
} from "./review-buttons-common";
import { CARD_REQUEST_DATA } from "./review-callback";
import { ReviewCliError, slackTargetConfig } from "./review-target-config";
import type { ReviewTelegramTransport } from "./review-telegram";
import { openSlackSocketUrl, postSlackEphemeral, updateSlackMessageStatus, verifySlackBot } from "./slack";
import type { ReviewSlackConfig } from "./slack";
import { createSlackDecisionInbox, slackInboxPath } from "./slack-decision-inbox";
import type { SlackInboxAppendInput, SlackInboxEntry } from "./slack-decision-inbox";
import { isSlackTs, type SlackBlock } from "./slack-format";
import { parseSlackButtonAction, parseSlackMessageEvent, parseSlackSlashCommand, runSlackSocketWatch } from "./slack-socket";

export async function notifySlack(
  decision: ButtonDecision,
  slack: ReviewSlackConfig | null,
  userId: string,
  originalText: string,
  originalBlocks: readonly SlackBlock[] | undefined,
  transport: ReviewTelegramTransport,
): Promise<Reported> {
  const feedback = buttonFeedback(decision);
  const answered = slack === null || feedback.queryId === null
    ? "skipped"
    : (await postSlackEphemeral(slack, { userId, text: feedback.toast }, transport)).kind;
  const marked = slack === null || feedback.mark === null || !isSlackTs(feedback.mark.messageId)
    ? "skipped"
    : (await updateSlackMessageStatus(slack, {
      ts: feedback.mark.messageId,
      text: originalText,
      label: decision.status === "rejected" ? "거절됨" : "승인됨 · 게시 대기",
      ...(originalBlocks === undefined ? {} : { blocks: originalBlocks }),
    }, transport)).kind;
  const summary = decision.status === "refused" ? { status: decision.status, reason: decision.reason }
    : { status: decision.status, candidateId: decision.candidateId, duplicate: decision.duplicate };
  return { ...summary, answered, marked };
}

export async function watchSlackButtons(
  ports: ButtonCliPorts,
  runtime: ResolvedRuntime,
  file: Readonly<Record<string, string>>,
  outcomes: OutcomeRecorder,
): Promise<ButtonCliResult> {
  const slack = slackTargetConfig(file);
  if (!slack.appToken) throw new ReviewCliError("slack_config");
  if (slack.channelId !== runtime.review.chatId) throw new ButtonCliError("route_mismatch");
  const bot = await verifySlackBot(slack, ports.transport);
  if (bot.kind !== "done") {
    const mismatch = bot.kind === "rejected" && bot.reason === "bot" ? "bot_mismatch" : null;
    const botReason = bot.kind === "wait" ? "rate_limited" : bot.reason;
    await outcomes.record("slack_unavailable", mismatch, 1, botReason);
    return { code: 1, value: await unavailable(ports, "getMe", bot) };
  }
  const cardSlack = runtime.persona === "eunji" && runtime.review.cardChatId !== undefined
    ? slackTargetConfig(file, runtime.review.cardChatId) : null;
  const cards = cardSlack !== null ? cardRequests(runtime.paths.dataDir, runtime.review) : null;
  const getStore = ports.store ?? storeOf;
  const inbox = createSlackDecisionInbox(slackInboxPath(ports.offsetPath));
  const controller = new AbortController();
  if (ports.abortSignal !== undefined) {
    if (ports.abortSignal.aborted) controller.abort();
    else ports.abortSignal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  const errorTokenOf = (error: unknown): string => {
    const reason = errorReasonOf(error);
    if (error instanceof Error) {
      return reason !== "operation_failed"
        ? reason
        : error.name.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 64) || "event_failed";
    }
    return "socket_error";
  };
  const notifyQueued = async (userId: string, chatId: string): Promise<void> => {
    if (!runtime.review.ownerUserIds.includes(userId)) return;
    const target = chatId === runtime.review.cardChatId && cardSlack !== null ? cardSlack
      : chatId === runtime.review.chatId ? slack : null;
    if (target === null) return;
    await postSlackEphemeral(target, { userId, text: "잠시 후 기록돼요" }, ports.transport);
  };
  const runPersonaInput = async (
    input: Parameters<typeof recordSlackPersonaInput>[0],
    now: number,
  ): Promise<Awaited<ReturnType<typeof recordSlackPersonaInput>> | "busy"> => {
    const authority = await resolvePersonaInputAuthority(ports);
    const pStore = await (ports.personaStore ?? openPersonaInputStore)(authority);
    try {
      return await recordSlackPersonaInput(input, { bot: bot.bot, runtime: runtime.review, authority, store: pStore, now });
    } catch (error) {
      if (error instanceof PersonaEvidenceError && error.reason === "busy") return "busy";
      throw error;
    }
  };
  const processInboxEntry = async (entry: SlackInboxEntry): Promise<"settled" | "busy"> => {
    const { payload } = entry;
    if (payload.kind === "interactive") {
      const { action } = payload;
      const store = getStore(runtime);
      if (action.press.data === CARD_REQUEST_DATA && cards !== null && cardSlack !== null) {
        if (!(await lockStore(store, ports))) return "busy";
        try {
          await acceptSlackCardRequest({ id: `card-slack-${action.eventId}`, source: "button", requesterId: action.press.fromId,
            channelId: action.press.chatId }, { queue: cards, store, runtime: runtime.review, slack: cardSlack,
            transport: ports.transport, now: entry.receivedAt, candidates: runtime.env["SNS_CARD_NEWS_CANDIDATES"] });
        } finally { await store.unlock(); }
        await inbox.settle(entry.eventId);
        return "settled";
      }
      if (!(await lockStore(store, ports))) return "busy";
      let decision: ButtonDecision;
      try {
        decision = await recordNormalizedButtonDecision(action.press, {
          persona: runtime.persona, runtime: runtime.review, store, now: () => entry.receivedAt,
        });
      } finally { await store.unlock(); }
      await inbox.settle(entry.eventId);
      const target = action.press.chatId === runtime.review.cardChatId && cardSlack !== null ? cardSlack : slack;
      await notifySlack(decision, target, action.press.fromId, action.originalText, action.originalBlocks, ports.transport);
      return "settled";
    }
    if (payload.kind === "message") {
      const { message: msg } = payload;
      let handled = false;
      if (cards !== null && cardSlack !== null && (isSlackDealText(msg.text) || isSlackCardText(msg.text))) {
        const store = getStore(runtime);
        if (!(await lockStore(store, ports))) return "busy";
        try {
          handled = await acceptSlackDealRequest({ id: `deal-slack-${msg.eventId}`, requesterId: msg.userId, channelId: msg.channelId, text: msg.text },
            { dataDir: runtime.paths.dataDir, store, runtime: runtime.review, slack: cardSlack, transport: ports.transport,
              now: entry.receivedAt, enabled: runtime.env["SNS_DEAL_ENABLED"] === "true" && ports.processEnv["SNS_DEAL_ENABLED"] !== "false" });
          if (!handled) {
            handled = await acceptSlackCardRequest({ id: `card-slack-${msg.eventId}`, source: "text", requesterId: msg.userId,
              channelId: msg.channelId, text: msg.text }, { queue: cards, store, runtime: runtime.review, slack: cardSlack,
              transport: ports.transport, now: entry.receivedAt, candidates: runtime.env["SNS_CARD_NEWS_CANDIDATES"] });
          }
        } finally { await store.unlock(); }
      }
      if (!handled && /^\/persona(?:\s|$)/.test(msg.text.trim())) {
        const recorded = await runPersonaInput({
          eventId: msg.eventId, userId: msg.userId, channelId: msg.channelId, ts: msg.ts, text: msg.text, eventTimeMs: msg.eventTimeMs,
        }, entry.receivedAt);
        if (recorded === "busy") return "busy";
        if (recorded.disposition === "accepted" || recorded.disposition === "control") {
          await postSlackEphemeral(slack, { userId: msg.userId, text: "페르소나 입력을 반영했어요." }, ports.transport);
        }
      }
      await inbox.settle(entry.eventId);
      return "settled";
    }
    const { command: cmd } = payload;
    if (cmd.command === "/card" && cards !== null && cardSlack !== null) {
      const store = getStore(runtime);
      if (!(await lockStore(store, ports))) return "busy";
      try {
        await acceptSlackCardRequest({ id: `card-slack-${cmd.triggerId}`, source: "text", command: true, requesterId: cmd.userId,
          channelId: cmd.channelId, text: cmd.command }, { queue: cards, store, runtime: runtime.review, slack: cardSlack,
          transport: ports.transport, now: entry.receivedAt, candidates: runtime.env["SNS_CARD_NEWS_CANDIDATES"] });
      } finally { await store.unlock(); }
      await inbox.settle(entry.eventId);
      return "settled";
    }
    if (cmd.command === "/deal" && cardSlack !== null) {
      const store = getStore(runtime);
      if (!(await lockStore(store, ports))) return "busy";
      try {
        await acceptSlackDealRequest({ id: `deal-slack-${cmd.triggerId}`, command: true, requesterId: cmd.userId, channelId: cmd.channelId, text: cmd.command },
          { dataDir: runtime.paths.dataDir, store, runtime: runtime.review, slack: cardSlack, transport: ports.transport,
            now: entry.receivedAt, enabled: runtime.env["SNS_DEAL_ENABLED"] === "true" && ports.processEnv["SNS_DEAL_ENABLED"] !== "false" });
      } finally { await store.unlock(); }
      await inbox.settle(entry.eventId);
      return "settled";
    }
    if (cmd.command === "/persona") {
      const recorded = await runPersonaInput({
        eventId: cmd.triggerId, userId: cmd.userId, channelId: cmd.channelId, ts: cmd.triggerId, text: cmd.text,
        eventTimeMs: entry.receivedAt, isSlashCommand: true,
      }, entry.receivedAt);
      if (recorded === "busy") return "busy";
      const text = recorded.disposition === "accepted" || recorded.disposition === "control"
        ? "페르소나 입력을 반영했어요." : "페르소나 입력을 처리하지 못했어요.";
      await postSlackEphemeral(slack, { userId: cmd.userId, text }, ports.transport);
      await inbox.settle(entry.eventId);
      return "settled";
    }
    await inbox.settle(entry.eventId);
    return "settled";
  };
  const drainInbox = async (queued?: { readonly userId: string; readonly chatId: string }): Promise<"ok" | "busy" | "terminal_failed"> => {
    let terminalFailed = false;
    for (const entry of await inbox.pending()) {
      try {
        if ((await processInboxEntry(entry)) === "busy") {
          if (queued !== undefined) await notifyQueued(queued.userId, queued.chatId);
          await outcomes.record("busy", null, 75, null);
          return "busy";
        }
      } catch (error) { // no-excuse-ok: catch (persisted in inbox and recorded as job outcome)
        const errToken = errorTokenOf(error);
        const recorded = await inbox.recordFailure(entry.eventId, errToken, ports.now());
        if (recorded.terminal) {
          terminalFailed = true;
          console.error(JSON.stringify({ event: "slack_inbox_poison_dropped", eventId: entry.eventId, attempts: recorded.attempts, error: errToken }));
          const reason = errorReasonOf(error);
          const mismatch: JobOutcome["reason"] = reason === "account_mismatch" || reason === "bot_mismatch" ? reason : null;
          outcomes.track(outcomes.record("slack_event_failed", mismatch, 1, errToken));
          continue;
        }
        if (queued !== undefined) await notifyQueued(queued.userId, queued.chatId);
        throw error;
      }
    }
    return terminalFailed ? "terminal_failed" : "ok";
  };
  const appendAndDrain = async (input: SlackInboxAppendInput, userId: string, chatId: string): Promise<void> => {
    const appended = await inbox.append(input);
    await drainInbox(appended.added ? { userId, chatId } : undefined);
  };
  const watchSocket = ports.socketWatch ?? runSlackSocketWatch;
  await watchSocket({
    openSocketUrl: () => openSlackSocketUrl(slack.appToken!, ports.transport),
    signal: controller.signal,
    now: ports.now,
    heartbeatIntervalMs: ports.heartbeatIntervalMs ?? 60_000,
    onConnected: async () => {
      if (cards !== null && cardSlack !== null && (await cards.read()).control === null) {
        const store = getStore(runtime);
        if (await lockStore(store, ports)) {
          try { await ensureCardControl(cards, cardSlack, runtime.review, ports.transport, ports.now()); }
          finally { await store.unlock(); }
        }
      }
      if ((await drainInbox()) === "ok") await outcomes.record("watched");
    },
    onHeartbeat: async () => {
      if ((await drainInbox()) === "ok") await outcomes.record("watched");
    },
    onError: error => {
      if (object(error) && typeof error["kind"] === "string") {
        const mismatch: JobOutcome["reason"] = error["kind"] === "rejected" && error["reason"] === "bot" ? "bot_mismatch" : null;
        const errToken = error["kind"] === "wait" ? "rate_limited"
          : typeof error["reason"] === "string" ? error["reason"] : "socket_error";
        console.error(JSON.stringify({ event: "slack_socket_error", reason: errToken }));
        outcomes.track(outcomes.record("slack_unavailable", mismatch, 1, errToken));
        return;
      }
      const reason = errorReasonOf(error);
      const mismatch: JobOutcome["reason"] = reason === "account_mismatch" || reason === "bot_mismatch" ? reason : null;
      const errToken = errorTokenOf(error);
      if (error instanceof Error) {
        console.error(JSON.stringify({ event: "slack_socket_error", name: error.name }));
      }
      outcomes.track(outcomes.record("slack_event_failed", mismatch, 1, errToken));
    },
    onEvent: async envelope => {
      if (envelope.type === "interactive") {
        const action = parseSlackButtonAction(envelope.payload);
        if (action === null) return;
        await appendAndDrain({
          eventId: `interactive:${action.eventId}`,
          receivedAt: ports.now(),
          payload: { kind: "interactive", action },
        }, action.press.fromId, action.press.chatId);
        return;
      }
      if (envelope.type === "events_api") {
        const msg = parseSlackMessageEvent(envelope.payload);
        if (msg === null) return;
        const isDealOrCard = cards !== null && cardSlack !== null && (isSlackDealText(msg.text) || isSlackCardText(msg.text));
        const isPersona = /^\/persona(?:\s|$)/.test(msg.text.trim());
        if (!isDealOrCard && !isPersona) return;
        await appendAndDrain({
          eventId: `message:${msg.eventId}`,
          receivedAt: ports.now(),
          payload: { kind: "message", message: msg },
        }, msg.userId, msg.channelId);
        return;
      }
      if (envelope.type === "slash_commands") {
        const cmd = parseSlackSlashCommand(envelope.payload);
        if (cmd === null) return;
        const actionable = (cmd.command === "/card" && cards !== null && cardSlack !== null) ||
          (cmd.command === "/deal" && cardSlack !== null) ||
          cmd.command === "/persona";
        if (!actionable) return;
        await appendAndDrain({
          eventId: `slash:${cmd.triggerId}`,
          receivedAt: ports.now(),
          payload: { kind: "slash", command: cmd },
        }, cmd.userId, cmd.channelId);
      }
    },
  });
  await outcomes.drain();
  return { code: 0, value: { status: "watched", provider: "slack" } };
}
