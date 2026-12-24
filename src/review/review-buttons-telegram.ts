import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { acquireFileLock } from "../config/file-lock";
import { isRecord as object } from "../config/record";
import { PersonaEvidenceError } from "../content/persona-evidence";
import { acceptCardRequest, cardRequests, ensureCardControl } from "./card-news-requests";
import { acceptDealRequest } from "./deal-requests";
import { openPersonaInputStore, personaInputHash, recordTelegramPersonaInput, resolvePersonaInputAuthority } from "./persona-input";
import type { VerifiedPersonaBot } from "./persona-input";
import { storeOf } from "./publish-runtime";
import type { ResolvedRuntime } from "./publish-runtime";
import { buttonFeedback, recordButtonDecision } from "./review-buttons";
import type { ButtonDecision } from "./review-buttons";
import {
  ButtonCliError, errorReasonOf, lockStore, retryPath, routeMatches, unavailable, waitAbortable,
  type ButtonCliPorts, type ButtonCliResult, type ButtonStop, type OutcomeRecorder, type Reported,
} from "./review-buttons-common";
import { parseUpdate } from "./review-callback";
import { dedicated, telegramConfig } from "./review-target-config";
import type { ReviewTelegramConfig, ReviewTelegramFailure, ReviewTelegramTransport } from "./review-telegram";
import { answerCallbackQuery, editMessageReplyMarkup, getUpdates, verifyReviewBot } from "./review-telegram-buttons";

const malformed: ReviewTelegramFailure = { kind: "uncertain", reason: "malformed_response", phase: "send" };
/** Telegram's long-poll wait per request; a run's window is split into waits no longer than this. */
const LONG_POLL_SECONDS = 50;

async function readRetryAt(path: string): Promise<number | null> {
  let text: string;
  try { text = await readFile(retryPath(path), "utf8"); } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { if (error instanceof SyntaxError) throw new ButtonCliError("invalid_offset"); throw error; }
  const retryAt = object(value) ? value["retryAt"] : undefined;
  if (typeof retryAt !== "number" || !Number.isSafeInteger(retryAt)) throw new ButtonCliError("invalid_offset");
  return retryAt;
}

type OffsetState = { version: 3; offset: number; botId: string; bindingFingerprint: string };
/** v3 binds the numeric account IDs, not the mutable handle, so a renamed account keeps its cursor; v2 also hashed the handle. */
const fingerprintOf = (runtime: ResolvedRuntime, account: object): string => personaInputHash(JSON.stringify({
  persona: runtime.persona, account, chatId: runtime.review.chatId, threadId: runtime.review.threadId ?? null }));

async function readOffset(path: string, bot: VerifiedPersonaBot, runtime: ResolvedRuntime): Promise<OffsetState> {
  const { namespace, id, browserUserId } = runtime.review.account;
  const bindingFingerprint = fingerprintOf(runtime, { namespace, id, browserUserId });
  let text: string;
  try { text = await readFile(path, "utf8"); } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { version: 3, offset: 0, botId: bot.id, bindingFingerprint };
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) { if (error instanceof SyntaxError) throw new ButtonCliError("invalid_offset"); throw error; }
  const version = object(value) ? value["version"] : undefined;
  const offset = object(value) && (version === 1 || version === 2 || version === 3) ? value["offset"] : undefined;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) throw new ButtonCliError("invalid_offset");
  if (object(value) && version !== 1) {
    if (value["botId"] !== bot.id) throw new ButtonCliError("bot_mismatch");
    const expected = version === 3 ? bindingFingerprint : fingerprintOf(runtime, runtime.review.account);
    if (value["bindingFingerprint"] !== expected) throw new ButtonCliError("account_mismatch");
  }
  return { version: 3, offset, botId: bot.id, bindingFingerprint };
}

/** Atomic, synced replacement so a crash leaves either the old or the new offset. */
async function writeOffset(path: string, state: OffsetState): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, JSON.stringify(state) + "\n", { sync: "file+dir" });
}

/** Toast and label only after the decision is durable; feedback failures are reported, never retried. */
export async function notifyTelegram(decision: ButtonDecision, telegram: ReviewTelegramConfig | null, transport: ReviewTelegramTransport): Promise<Reported> {
  const feedback = buttonFeedback(decision);
  const answered = telegram === null || feedback.queryId === null ? "skipped"
    : (await answerCallbackQuery(telegram, { queryId: feedback.queryId, text: feedback.toast }, transport)).kind;
  const marked = telegram === null || feedback.mark === null || typeof feedback.mark.messageId !== "number"
    ? "skipped"
    : (await editMessageReplyMarkup(telegram, { messageId: feedback.mark.messageId, markup: feedback.mark.markup }, transport)).kind;
  const summary = decision.status === "refused" ? { status: decision.status, reason: decision.reason }
    : { status: decision.status, candidateId: decision.candidateId, duplicate: decision.duplicate };
  return { ...summary, answered, marked };
}

/** Long-polls for the port's window (one immediate batch when it is zero) so a press is recorded and answered within seconds,
 * while Telegram still accepts the toast. The offset guard serializes the run; callbacks and persona inputs each take only
 * their own destination lock. A busy store or failed write leaves remaining updates unconfirmed for the next run. */
async function poll(ports: ButtonCliPorts, runtime: ResolvedRuntime, telegram: ReviewTelegramConfig): Promise<ButtonCliResult> {
  const retryAt = await readRetryAt(ports.offsetPath);
  if (retryAt !== null && ports.now() < retryAt) return { code: 75, value: { status: "telegram_wait", retryAt } };
  let bot = await verifyReviewBot(telegram, ports.transport);
  // getMe only reads: one immediate retry absorbs a dropped connection, which failed this minute job about ten times a
  // day (2026-11-24/25). A second failure still stops the run.
  if (bot.kind === "uncertain" && bot.reason === "transport") bot = await verifyReviewBot(telegram, ports.transport);
  if (bot.kind !== "done") return { code: 1, value: await unavailable(ports, "getMe", bot) };
  const state = await readOffset(ports.offsetPath, bot.bot, runtime);
  let offset = state.offset;
  // Upgrade the existing cursor in place; a different bot/account can never inherit it.
  await writeOffset(ports.offsetPath, state);
  const cards = runtime.persona === "eunji" && runtime.review.cardThreadId !== undefined
    ? cardRequests(runtime.paths.dataDir, runtime.review) : null;
  // The control message is sent once; only its absence needs the store lock (ensureCardControl re-reads under it).
  if (cards !== null && (await cards.read()).control === null) {
    const store = storeOf(runtime);
    if (!(await lockStore(store, ports))) return { code: 75, value: { status: "busy" } };
    try { await ensureCardControl(cards, telegram, runtime.review, ports.transport, ports.now()); }
    finally { await store.unlock(); }
  }
  const deadline = ports.now() + (ports.pollWindowMs ?? 0), reported: Reported[] = [];
  const inputs: { updateId: number; disposition: string; status: string; revision: number }[] = [];
  const stop = (stopped: ButtonStop): ButtonCliResult =>
    ({ code: stopped.status === "busy" && reported.length + inputs.length === 0 ? 75 : 1, value: reported.length + inputs.length === 0 ? stopped : { status: "polled", offset, decisions: reported, inputs, stopped } });
  do {
    const wait = Math.max(0, Math.min(LONG_POLL_SECONDS, Math.floor((deadline - ports.now()) / 1000)));
    const got = await getUpdates(telegram, offset, ports.transport, wait);
    if (got.kind !== "updates") return stop(await unavailable(ports, "getUpdates", got));
    const updates = got.updates.flatMap(raw => { const parsed = parseUpdate(raw); return parsed === null ? [] : [{ raw, updateId: parsed.updateId }]; })
      .toSorted((a, b) => a.updateId - b.updateId);
    if (updates.length !== got.updates.length || updates.some(update => update.updateId === Number.MAX_SAFE_INTEGER))
      return stop(await unavailable(ports, "getUpdates", malformed));
    const seen = new Map<number, string>();
    for (const update of updates) {
      const payload = personaInputHash(JSON.stringify(update.raw)), previous = seen.get(update.updateId);
      if (previous !== undefined && previous !== payload) throw new PersonaEvidenceError("conflict");
      seen.set(update.updateId, payload);
    }
    // Updates below the persisted offset were already recorded; they never reach the store again.
    if (!updates.some(update => update.updateId >= offset)) continue;
    const decisions: ButtonDecision[] = [];
    for (const { raw, updateId } of updates) {
      if (updateId < offset) continue;
      let cardHandled = false;
      if (cards !== null) {
        const store = storeOf(runtime);
        if (!(await lockStore(store, ports))) return stop({ status: "busy" });
        try {
          cardHandled = await acceptDealRequest(raw, { dataDir: runtime.paths.dataDir, store, runtime: runtime.review,
            telegram, transport: ports.transport, now: ports.now(), enabled: runtime.env["SNS_DEAL_ENABLED"] === "true" &&
              ports.processEnv["SNS_DEAL_ENABLED"] !== "false" });
          if (!cardHandled) cardHandled = await acceptCardRequest(raw, { queue: cards, store, runtime: runtime.review, telegram,
              transport: ports.transport, now: ports.now(), candidates: runtime.env["SNS_CARD_NEWS_CANDIDATES"] });
        } finally { await store.unlock(); }
      }
      if (cardHandled) {
        // The shared request journal owns this update before its cursor advances.
      } else if (object(raw) && raw["callback_query"] !== undefined) {
        const store = storeOf(runtime);
        if (!(await lockStore(store, ports))) return stop({ status: "busy" });
        try { decisions.push(await recordButtonDecision(raw, { persona: runtime.persona, runtime: runtime.review, store, now: ports.now })); }
        finally { await store.unlock(); }
      } else {
        const authority = await resolvePersonaInputAuthority(ports);
        const store = await (ports.personaStore ?? openPersonaInputStore)(authority);
        inputs.push(await recordTelegramPersonaInput(raw, { bot: bot.bot, runtime: runtime.review, authority, store, now: ports.now() }));
      }
      // Each destination is durable before the one poller's acknowledgement cursor moves.
      offset = updateId + 1;
      await writeOffset(ports.offsetPath, { ...state, offset });
    }
    for (const decision of decisions) reported.push(await notifyTelegram(decision, telegram, ports.transport));
  } while (deadline - ports.now() >= 1000);
  return { code: 0, value: { status: "polled", offset, decisions: reported, ...(inputs.length ? { inputs } : {}) } };
}

export async function guardedPoll(ports: ButtonCliPorts, runtime: ResolvedRuntime, telegram: ReviewTelegramConfig): Promise<ButtonCliResult> {
  await mkdir(dirname(ports.offsetPath), { recursive: true, mode: 0o700 });
  // A kernel flock dies with its holder, so a killed poller never leaves a stale lock. The name differs from the
  // legacy `.lock` mkdir directory, which older versions may have left behind and which is ignored here.
  const lock = await acquireFileLock(ports.offsetPath + ".flock", { wait: false });
  if (!lock) return { code: 75, value: { status: "busy" } };
  try { return await poll(ports, runtime, telegram); } finally { await lock.close(); }
}

export async function watchTelegramButtons(
  ports: ButtonCliPorts,
  runtime: ResolvedRuntime,
  file: Readonly<Record<string, string>>,
  outcomes: OutcomeRecorder,
): Promise<ButtonCliResult> {
  if (!dedicated(file, ports.processEnv)) {
    await outcomes.record("paused", null, 0, null);
    if (ports.abortSignal === undefined) return { code: 0, value: { status: "paused", reason: "review_bot_not_dedicated" } };
    while (!ports.abortSignal.aborted) {
      await waitAbortable(ports.heartbeatIntervalMs ?? 60_000, ports.abortSignal);
      if (!ports.abortSignal.aborted) await outcomes.record("paused", null, 0, null);
    }
    return { code: 0, value: { status: "paused", reason: "review_bot_not_dedicated" } };
  }
  const telegram = telegramConfig(file);
  if (!routeMatches(telegram, runtime)) throw new ButtonCliError("route_mismatch");
  while (!ports.abortSignal?.aborted) {
    let delay = 2_000;
    try {
      const result = await guardedPoll(ports, runtime, telegram);
      const val = result.value;
      const mismatch = val.status === "error" && (val.reason === "account_mismatch" || val.reason === "bot_mismatch") ? val.reason : null;
      const errToken = result.code === 1 ? ("reason" in val ? val.reason : val.status) : null;
      await outcomes.record(val.status, mismatch, result.code === 75 ? 75 : result.code === 0 ? 0 : 1, errToken);
      if (val.status === "telegram_wait") delay = Math.min(60_000, Math.max(1_000, val.retryAt - ports.now()));
    } catch (error) { // no-excuse-ok: catch
      const reason = errorReasonOf(error);
      const mismatch = reason === "account_mismatch" || reason === "bot_mismatch" ? reason : null;
      await outcomes.record("error", mismatch, 1, reason);
      delay = 5_000;
    }
    if (ports.abortSignal?.aborted) break;
    await waitAbortable(delay, ports.abortSignal);
  }
  return { code: 0, value: { status: "watched", provider: "telegram" } };
}
