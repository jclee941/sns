import { mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import { cardAutomaticRequest, cardCandidateDay, cardCandidateLimit, cardGenerationGate, cardPublicationDay, cardPublicDataKind,
  cardTopicText, dailyRefillOpen, isPublicDataKind }
  from "../content/card-news-policy";
import type { PublicDataKind } from "../content/card-news-public-data";
import { isReviewAccountBinding, sameReviewAccount, type ReviewMessageId, type ReviewRuntime } from "./review-types";
import { reviewRouteFor } from "./review-delivery";
import type { CardFailureDetail, GenerateValue, ReviewStore } from "./review-generate";
import { CARD_REQUEST_DATA, cardRequestButton, parseUpdate } from "./review-callback";
import { answerCallbackQuery } from "./review-telegram-buttons";
import { sendPrivateText } from "./review-telegram";
import { formatTelegram } from "./telegram-format";
import type { ReviewTargetConfig, ReviewTelegramConfig, ReviewTelegramTransport } from "./review-telegram";
import { isSlackConfig, postSlackEphemeral } from "./slack";
import type { ReviewSlackConfig } from "./slack";
import { isSlackTs, isSlackUserId } from "./slack-format";

export class CardRequestError extends Error {
  readonly reason = "invalid_card_requests";
  constructor() { super("Invalid card request state"); }
}
export interface CardRequest {
  readonly id: string;
  readonly requestedAt: string;
  readonly claimedAt?: string;
  readonly source: "text" | "button" | "auto" | "owner";
  readonly requesterId: string;
  /** Only an operator-requested `card-owner-<day>-<n>` names its topic. */
  readonly topic?: string;
  readonly dataKind?: PublicDataKind;
  readonly status: "pending" | "claimed" | "done" | "failed";
  readonly reason: string | null;
  /** Why a failed request failed; absent on records written before it existed. */
  readonly detail?: CardFailureDetail;
  /** Set by a `vision_rate_limited` deferral: the request stays pending and no card request generates before this time. */
  readonly retryAt?: string;
}
interface Control { readonly state: "reserved" | "sent"; readonly messageId: ReviewMessageId | null }
export interface CardRequestState {
  readonly version: 1;
  readonly binding: string;
  readonly requests: readonly CardRequest[];
  readonly control: Control | null;
}
export const cardRequestPath = (dataDir: string, accountId: string): string =>
  join(dataDir, `card-news-requests-${accountId}.json`);
const keys = (value: Record<string, unknown>, expected: readonly string[]): boolean =>
  Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
const DETAIL_TOKEN = /^[a-z_]{1,64}$/;
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const failureDetail = (value: unknown): value is CardFailureDetail => object(value) &&
  Object.keys(value).every(key => key === "step" || key === "elapsedMs" || key === "exclusions") &&
  typeof value.step === "string" && DETAIL_TOKEN.test(value.step) &&
  (!Object.hasOwn(value, "elapsedMs") || count(value.elapsedMs)) &&
  (!Object.hasOwn(value, "exclusions") || object(value.exclusions) && Object.keys(value.exclusions).length <= 20 &&
    Object.entries(value.exclusions).every(([key, n]) => DETAIL_TOKEN.test(key) && count(n)));
/** Keeps only what a stored detail may carry: tokens and counts, at most 20 exclusion reasons. */
const boundedDetail = (detail: CardFailureDetail | undefined): CardFailureDetail | undefined => {
  if (detail === undefined || !DETAIL_TOKEN.test(detail.step)) return undefined;
  const exclusions = Object.fromEntries(Object.entries(detail.exclusions ?? {})
    .filter(([key, n]) => DETAIL_TOKEN.test(key) && count(n)).slice(0, 20));
  return { step: detail.step, ...(count(detail.elapsedMs) ? { elapsedMs: detail.elapsedMs } : {}),
    ...(Object.keys(exclusions).length === 0 ? {} : { exclusions }) };
};
const timestamp = (value: unknown): value is string => typeof value === "string" &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
/** Owner 2026-11-19: one automatic card per KST day, published from 18:00; every slot and its retry precede it.
 * Owner 2026-11-24 "1 카드 17시 예비 생성": 17:00 is a third backup slot (ids -5/-6) covered like 15:00. */
export const CARD_AUTO_SLOT_KST_HOURS = [11, 15, 17] as const;
export const CARD_AUTO_SLOT_KST_HOUR = CARD_AUTO_SLOT_KST_HOURS[0];
/** Owner 2026-11-23 "실패 시 빨리 재시도": a failed slot retries after 30 minutes (was 3 hours) so the card is ready before 18:00. */
export const CARD_AUTO_RETRY_DELAY_MS = 30 * 60_000;
export const CARD_AUTO_MAX_ATTEMPTS = 2;
export const CARD_CLAIM_EXPIRY_MS = 45 * 60_000;
/** A generation that ends `vision_rate_limited` (its provider wait did not fit the slot) holds the vision route this long.
 *  The generate result carries no provider wait, so this bounded default is the earliest retry time. */
export const CARD_VISION_DEFER_MS = 30 * 60_000;
/** The vision route is one provider limit: while any pending request carries a future retryAt, no request generates. */
const visionHeld = (requests: readonly CardRequest[], now: number): boolean =>
  requests.some(request => request.status === "pending" && request.retryAt !== undefined && Date.parse(request.retryAt) > now);
/** /state/review-generation/runtime.env must set SNS_CARD_AUTO_DAILY=true; ambient values can only disable it. */
export const cardAutoDailyEnabled = (file: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>): boolean =>
  file["SNS_CARD_AUTO_DAILY"] === "true" &&
  (ambient["SNS_CARD_AUTO_DAILY"] === undefined || ambient["SNS_CARD_AUTO_DAILY"] === "true");
/** Legacy bindings include the observed handle; route, owners and numeric identity must still agree. */
function sameRequestBinding(stored: unknown, expected: string): boolean {
  if (stored === expected) return true;
  if (typeof stored !== "string") return false;
  try {
    const a: unknown = JSON.parse(stored), b: unknown = JSON.parse(expected);
    return object(a) && object(b) && isReviewAccountBinding(a.account) && isReviewAccountBinding(b.account) &&
      sameReviewAccount(a.account, b.account) &&
      isDeepStrictEqual({ ...a, account: undefined }, { ...b, account: undefined });
  } catch { return false; }
}
export function parseCardRequests(text: string, binding: string): CardRequestState {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new CardRequestError(); }
  if (!object(value) || !keys(value, ["version", "binding", "requests", "control"]) || value.version !== 1 ||
    !sameRequestBinding(value.binding, binding) || !Array.isArray(value.requests) || !value.requests.every(request =>
      object(request) && keys(request, ["id", "requestedAt", "source", "requesterId", "status", "reason",
        ...(Object.hasOwn(request, "claimedAt") ? ["claimedAt"] : []), ...(Object.hasOwn(request, "topic") ? ["topic"] : []),
        ...(Object.hasOwn(request, "detail") ? ["detail"] : []), ...(Object.hasOwn(request, "retryAt") ? ["retryAt"] : []),
        ...(Object.hasOwn(request, "dataKind") ? ["dataKind"] : [])]) &&
      (!Object.hasOwn(request, "dataKind") || isPublicDataKind(request.dataKind) && !Object.hasOwn(request, "topic")) &&
      (!Object.hasOwn(request, "detail") || failureDetail(request.detail)) &&
      (!Object.hasOwn(request, "retryAt") || timestamp(request.retryAt)) &&
      typeof request.id === "string" && timestamp(request.requestedAt) &&
      (!Object.hasOwn(request, "claimedAt") || timestamp(request.claimedAt) && request.claimedAt >= request.requestedAt) &&
      (request.source === "auto"
        ? request.requesterId === "auto" && cardAutomaticRequest(request.id, Date.parse(request.requestedAt))
        : request.source === "owner"
          ? request.requesterId === "owner" &&
            (isPublicDataKind(request.dataKind) || typeof request.topic === "string" && cardTopicText(request.topic) === request.topic) &&
            new RegExp(`^card-owner-${cardPublicationDay(Date.parse(request.requestedAt))}-[1-5]$`).test(request.id)
        : !Object.hasOwn(request, "topic") && !Object.hasOwn(request, "dataKind") &&
          (request.source === "text" || request.source === "button") &&
          (/^card-\d+$/.test(request.id) || /^card-slack-[A-Za-z0-9._-]{4,64}$/.test(request.id)) &&
          typeof request.requesterId === "string" && (/^[1-9]\d*$/.test(request.requesterId) || isSlackUserId(request.requesterId))) &&
      ["pending", "claimed", "done", "failed"].includes(String(request.status)) &&
      (request.reason === null || typeof request.reason === "string" && /^[a-z_]{1,80}$/.test(request.reason))) ||
    new Set(value.requests.map(request => request.id)).size !== value.requests.length ||
    !(value.control === null || object(value.control) && keys(value.control, ["state", "messageId"]) &&
      (value.control.state === "reserved" && value.control.messageId === null ||
        value.control.state === "sent" && (typeof value.control.messageId === "number" &&
          Number.isSafeInteger(value.control.messageId) && value.control.messageId > 0 || isSlackTs(value.control.messageId))))) throw new CardRequestError();
  return value as unknown as CardRequestState;
}
/** Every caller mutates this file under the existing account store lock. Missing is empty; corrupt is a stop. */
export function cardRequests(dataDir: string, runtime: ReviewRuntime) {
  const path = cardRequestPath(dataDir, runtime.account.id);
  const { namespace, id, browserUserId } = runtime.account;
  const resolved = reviewRouteFor(runtime, true);
  const binding = JSON.stringify({ account: { namespace, id, browserUserId }, chatId: resolved?.chatId ?? runtime.chatId,
    threadId: resolved?.threadId, owners: runtime.ownerUserIds });
  return {
    path,
    async read(): Promise<CardRequestState> {
      let text: string;
      try { text = await readFile(path, "utf8"); } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
          return { version: 1, binding, requests: [], control: null };
        throw error;
      }
      return parseCardRequests(text, binding);
    },
    async save(state: CardRequestState): Promise<void> {
      parseCardRequests(JSON.stringify(state), binding);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFileAtomic(path, JSON.stringify(state) + "\n", { sync: "file+dir" });
    },
  };
}
export type CardRequests = ReturnType<typeof cardRequests>;
type CardHistory = Awaited<ReturnType<ReviewStore["read"]>>["drafts"];
function automaticCardCoverage(history: CardHistory, now: number): "card_daily_rejected" | "card_daily_covered" | null {
  const day = cardPublicationDay(now);
  const cards = history.filter(draft => draft.normalTheme === "card-news" && (draft.persona ?? "eunji") === "eunji");
  if (cards.some(draft => cardCandidateDay(draft) === day && draft.ownerReview?.rejection !== undefined))
    return "card_daily_rejected";
  return cards.some(draft =>
    cardCandidateDay(draft) === day && (draft.status !== "draft" || cardAutomaticRequest(draft.cardCandidate?.requestId, now)) ||
    [draft.mainAttemptedAt, draft.publishedAt, draft.mainPublishedAt].some(at =>
      at !== undefined && cardPublicationDay(Date.parse(at)) === day)) ? "card_daily_covered" : null;
}
const firstRefillAt = (day: string): number => Date.parse(`${day}T18:00:00+09:00`);
function cardRefillId(requests: readonly CardRequest[], now: number): string | undefined {
  const day = cardPublicationDay(now);
  if (now < firstRefillAt(day) || !dailyRefillOpen(now) ||
    requests.some(request => request.status === "pending" || request.status === "claimed")) return undefined;
  const today = requests.filter(request => request.source === "auto" && cardAutomaticRequest(request.id, now));
  // Any settled automatic request for today already reflects generated, covered or rejected daily state; no refill can enqueue.
  if (today.some(request => request.status === "done" ||
    now - Date.parse(request.requestedAt) < CARD_AUTO_RETRY_DELAY_MS)) return undefined;
  const first = CARD_AUTO_SLOT_KST_HOURS.length * CARD_AUTO_MAX_ATTEMPTS + 1;
  let number = first;
  while (today.some(request => request.id === `card-auto-${day}-${number}`)) number++;
  return `card-auto-${day}-${number}`;
}
/** Called under the account store lock. The request itself is the durable daily reservation across pods/restarts. */
async function enqueueAutomaticCard(queue: CardRequests, history: CardHistory, now: number, publicData: boolean): Promise<void> {
  const day = cardPublicationDay(now);
  const dataKind = publicData ? cardPublicDataKind(day) : undefined;
  const data = dataKind === undefined ? {} : { dataKind };
  const state = await queue.read();
  if (!dailyRefillOpen(now)) return;
  const coverage = automaticCardCoverage(history, now);
  if (now >= firstRefillAt(day)) {
    const id = cardRefillId(state.requests, now);
    if (id !== undefined) await queue.save({ ...state, requests: [...state.requests, { id,
      requestedAt: new Date(now).toISOString(), source: "auto", requesterId: "auto",
      status: coverage !== null ? "done" : "pending", reason: coverage, ...data }] });
    return;
  }
  for (const [slot, hour] of CARD_AUTO_SLOT_KST_HOURS.entries()) {
    if (now < Date.parse(`${day}T${hour}:00:00+09:00`)) continue;
    const firstId = `card-auto-${day}-${slot * CARD_AUTO_MAX_ATTEMPTS + 1}`;
    const retryId = `card-auto-${day}-${slot * CARD_AUTO_MAX_ATTEMPTS + 2}`;
    const first = state.requests.find(request => request.id === firstId);
    if (state.requests.some(request => request.id === retryId)) continue;
    if (first !== undefined &&
      (first.status !== "failed" || first.reason === "claim_expired" || now < Date.parse(first.requestedAt) + CARD_AUTO_RETRY_DELAY_MS ||
        history.some(draft => draft.cardCandidate?.requestId === first.id))) continue;
    // A later slot or retry is only a backup: once today's card is attempted, rejected, or an unrejected automatic candidate waits,
    // the slot is recorded as done without generating, so the one daily publication never gets a second preview or repeats lock checks.
    const request: CardRequest = { id: first === undefined ? firstId : retryId, requestedAt: new Date(now).toISOString(),
      source: "auto", requesterId: "auto", status: coverage !== null ? "done" : "pending", reason: coverage, ...data };
    await queue.save({ ...state, requests: [...state.requests, request] });
    return;
  }
}
type OwnerCardSelection = { readonly topic: string; readonly dataKind?: never } |
  { readonly dataKind: PublicDataKind; readonly topic?: never };
export type OwnerCardRequestValue =
  | ({ readonly status: "requested"; readonly requestId: string } & OwnerCardSelection)
  | { readonly status: "refused"; readonly reason: "owner_requests_exhausted" }
  | { readonly status: "busy" };
/** Operator verb: appends one `card-owner-<KST day>-<n>` request under the account lock and creates nothing else. */
export async function requestOwnerCard(queue: CardRequests, store: ReviewStore, input: string | OwnerCardSelection, now: number,
  sleep?: (milliseconds: number) => Promise<void>): Promise<OwnerCardRequestValue> {
  const selection: OwnerCardSelection = typeof input === "string" ? { topic: input } : input;
  // A human invokes this once, so a briefly held account lock (the minute tick) is waited out before reporting busy.
  if (!(await lockWithin(store, sleep))) return { status: "busy" };
  try {
    const state = await queue.read(), day = cardPublicationDay(now);
    const number = [1, 2, 3, 4, 5].find(n => !state.requests.some(request => request.id === `card-owner-${day}-${n}`));
    if (number === undefined) return { status: "refused", reason: "owner_requests_exhausted" };
    const request: CardRequest = { id: `card-owner-${day}-${number}`, requestedAt: new Date(now).toISOString(), source: "owner",
      requesterId: "owner", ...selection, status: "pending", reason: null };
    await queue.save({ ...state, requests: [...state.requests, request] });
    return { status: "requested", requestId: request.id, ...selection };
  } finally { await store.unlock(); }
}
const cardRoute = (target: ReviewTargetConfig, runtime: ReviewRuntime): ReviewTargetConfig => {
  const resolved = reviewRouteFor(runtime, true);
  if (resolved === null) throw new CardRequestError();
  if (isSlackConfig(target)) return { ...target, channelId: resolved.chatId, chatId: resolved.chatId, threadId: null };
  return { ...target, chatId: resolved.chatId, threadId: resolved.threadId ?? null };
};
/** Reservation persists before dispatch. An uncertain control is never resent. */
export async function ensureCardControl(queue: CardRequests, telegram: ReviewTargetConfig, runtime: ReviewRuntime,
  transport: ReviewTelegramTransport, now = Date.now()): Promise<void> {
  const state = await queue.read();
  if (state.control !== null) return;
  await queue.save({ ...state, control: { state: "reserved", messageId: null } });
  const target = cardRoute(telegram, runtime);
  const nextText = isSlackConfig(target) ? "아래 버튼을 누르거나 /card 또는 '생성'을 보내 주세요." : "아래 버튼을 누르거나 /card 를 보내 주세요.";
  const sent = await sendPrivateText(target, { id: "card-control",
    text: formatTelegram({ kind: "카드뉴스", action: "카드뉴스를 요청할 수 있어요", at: now, id: "card-control",
      next: nextText }),
    markup: { inline_keyboard: [[cardRequestButton]] } }, transport);
  if (sent.kind === "sent") await queue.save({ ...state, control: { state: "sent", messageId: sent.messageId } });
}
const CARD_COMMANDS = ["생성", "/card", "카드뉴스 생성"];
const SLACK_CARD_COMMANDS = [...CARD_COMMANDS, "!card"];
export const isSlackCardText = (text: string): boolean => SLACK_CARD_COMMANDS.includes(text.trim());
/** A privacy-mode group bot only receives commands addressed to it, so `/card@<this bot>` counts as `/card`. */
const isCardCommand = (text: string, botUsername: string | undefined): boolean => {
  const value = text.trim(), at = value.indexOf("@");
  if (at > 0 && value.startsWith("/") && botUsername !== undefined)
    return value.slice(at + 1).toLowerCase() === botUsername.replace(/^@/, "").toLowerCase() && CARD_COMMANDS.includes(value.slice(0, at));
  return CARD_COMMANDS.includes(value);
};
export function cardRequestInput(raw: unknown, botUsername?: string): {
  id: string; source: "text" | "button"; requesterId: string; chatId: string; threadId: number | null; queryId: string | null;
} | null {
  const update = parseUpdate(raw);
  if (update === null) return null;
  if (update.kind === "press" && update.press.data === CARD_REQUEST_DATA)
    return { id: `card-${update.updateId}`, source: "button", requesterId: update.press.fromId,
      chatId: update.press.chatId, threadId: update.press.threadId, queryId: update.press.queryId };
  if (!object(raw) || !object(raw.message) || typeof raw.message.text !== "string" ||
    !isCardCommand(raw.message.text, botUsername)) return null;
  const message = raw.message;
  if (!object(message.from) || !Number.isSafeInteger(message.from.id) || Number(message.from.id) <= 0 ||
    !object(message.chat) || !Number.isSafeInteger(message.chat.id)) return null;
  return { id: `card-${update.updateId}`, source: "text", requesterId: String(message.from.id), chatId: String(message.chat.id),
    threadId: typeof message.message_thread_id === "number" ? message.message_thread_id : null, queryId: null };
}
export const cardRequestReason = (reason: string): string => {
  switch (reason) {
    case "card_daily_generated": return "오늘 카드뉴스 후보 수를 모두 사용했어요.";
    case "expired": return "요청 후 30분이 지나 취소했어요. 다시 요청해 주세요.";
    case "no_qualifying_topic": return "조건에 맞는 새 주제를 찾지 못했어요.";
    case "background_budget_exhausted": return "이미지 생성 대기 시간이 초과됐어요.";
    case "invalid_card_requests": return "요청 기록에 오류가 있어 생성을 중단했어요.";
    default: return "제공자 거절 또는 생성 오류로 카드뉴스를 만들지 못했어요.";
  }
};
export function cardRequestNotice(id: string, at: number, reason: string | null, topic?: string): string {
  return formatTelegram({ kind: "카드뉴스", action: reason === null ? "요청을 받았어요" : "요청을 처리하지 못했어요",
    at, id, summary: topic ?? (reason === null ? "카드뉴스를 만들고 있어요." : cardRequestReason(reason)),
    status: reason === null ? "생성 대기" : "생성하지 못했어요.",
    ...(topic !== undefined && reason !== null ? { details: [["원인", cardRequestReason(reason)]] } : {}) });
}
/** Returns false for other update kinds. No model or Threads credentials are used here. */
export async function acceptCardRequest(raw: unknown, options: { queue: CardRequests; store: ReviewStore; runtime: ReviewRuntime;
  telegram: ReviewTelegramConfig; transport: ReviewTelegramTransport; now: number; candidates?: string }): Promise<boolean> {
  const input = cardRequestInput(raw, options.telegram.expectedBotUsername);
  if (input === null) return false;
  const { queue, store, runtime, telegram, transport, now } = options;
  const route = cardRoute(telegram, runtime) as ReviewTelegramConfig;
  const authorized = runtime.ownerUserIds.includes(input.requesterId) && input.chatId === runtime.chatId &&
    input.threadId === runtime.cardThreadId;
  if (!authorized) {
    if (input.queryId !== null) await answerCallbackQuery(telegram, { queryId: input.queryId,
      text: "설정된 소유자만 카드뉴스 토픽에서 요청할 수 있어요." }, transport);
    return true;
  }
  const state = await queue.read();
  if (state.requests.some(request => request.id === input.id)) return true;
  const limit = cardCandidateLimit(options.candidates), history = (await store.read()).drafts;
  const reserved = state.requests.filter(request => (request.status === "pending" && now - Date.parse(request.requestedAt) < 30 * 60_000 ||
    request.status === "claimed" && !history.some(draft => draft.cardCandidate?.requestId === request.id))).length;
  const reason = cardGenerationGate(history, now, limit - reserved);
  const request: CardRequest = { id: input.id, requestedAt: new Date(now).toISOString(), source: input.source,
    requesterId: input.requesterId, status: reason === null ? "pending" : "failed", reason };
  // Saving also reserves the one acknowledgement; update replay never repeats its delivery.
  await queue.save({ ...state, requests: [...state.requests, request] });
  const text = reason === null ? "요청 접수: 생성 중" : cardRequestReason(reason);
  if (input.queryId !== null) await answerCallbackQuery(telegram, { queryId: input.queryId, text }, transport);
  else await sendPrivateText(route, { id: input.id, text: cardRequestNotice(input.id, now, reason) }, transport);
  return true;
}

export async function acceptSlackCardRequest(
  input: { readonly id: string; readonly source: "text" | "button"; readonly requesterId: string; readonly channelId: string; readonly text?: string; readonly command?: boolean },
  options: { queue: CardRequests; store: ReviewStore; runtime: ReviewRuntime; slack: ReviewSlackConfig; transport: ReviewTelegramTransport; now: number; candidates?: string },
): Promise<boolean> {
  if (input.source === "text" && input.command !== true && !SLACK_CARD_COMMANDS.includes((input.text ?? "").trim())) return false;
  const { queue, store, runtime, slack, transport, now } = options;
  const resolved = reviewRouteFor(runtime, true);
  if (resolved === null) return false;
  const route = cardRoute(slack, runtime) as ReviewSlackConfig;
  const authorized = runtime.ownerUserIds.includes(input.requesterId) && input.channelId === resolved.chatId;
  if (!authorized) {
    if ((input.source === "button" && input.channelId === resolved.chatId) ||
      (input.command === true && (input.channelId === resolved.chatId || input.channelId === runtime.chatId))) {
      await postSlackEphemeral({ ...slack, channelId: input.channelId, chatId: input.channelId, threadId: null },
        { userId: input.requesterId, text: "설정된 소유자만 카드뉴스 채널에서 요청할 수 있어요." }, transport);
    }
    return true;
  }
  const state = await queue.read();
  if (state.requests.some(request => request.id === input.id)) return true;
  const limit = cardCandidateLimit(options.candidates), history = (await store.read()).drafts;
  const reserved = state.requests.filter(request => (request.status === "pending" && now - Date.parse(request.requestedAt) < 30 * 60_000 ||
    request.status === "claimed" && !history.some(draft => draft.cardCandidate?.requestId === request.id))).length;
  const reason = cardGenerationGate(history, now, limit - reserved);
  const request: CardRequest = { id: input.id, requestedAt: new Date(now).toISOString(), source: input.source,
    requesterId: input.requesterId, status: reason === null ? "pending" : "failed", reason };
  await queue.save({ ...state, requests: [...state.requests, request] });
  const text = reason === null ? "요청 접수: 생성 중" : cardRequestReason(reason);
  if (input.source === "button" || input.command === true) {
    await postSlackEphemeral(route, { userId: input.requesterId, text }, transport);
  } else {
    await sendPrivateText(route, { id: input.id, text: cardRequestNotice(input.id, now, reason) }, transport);
  }
  return true;
}
const RESULT_WAIT_MS = 60_000, LOCK_RETRY_MS = 500;
/** A held store lock is usually another job's short write: poll, tick and button runs wait this long before reporting busy. */
export const SHORT_LOCK_WAIT = { waitMs: 10_000, stepMs: 250 } as const;
/** Waits for the store lock in stepMs steps up to waitMs; true when it was taken. */
export async function lockWithin(store: { lock(): Promise<boolean> },
  sleep: (milliseconds: number) => Promise<void> = async milliseconds => { await Bun.sleep(milliseconds); },
  { waitMs, stepMs }: { readonly waitMs: number; readonly stepMs: number } = { waitMs: RESULT_WAIT_MS, stepMs: LOCK_RETRY_MS }): Promise<boolean> {
  for (let waited = 0; ; waited += stepMs) {
    if (await store.lock()) return true;
    if (waited >= waitMs) return false;
    await sleep(stepMs);
  }
}
/** Lock-free: true unless the queue certainly holds no claimed/eligible pending request and no automatic slot that could enqueue.
 * An unreadable or invalid queue also returns true so the locked path reports it. The queue file is replaced atomically. */
async function cardWorkPossible(queue: CardRequests, automaticDaily: boolean | undefined, now: number): Promise<boolean> {
  let state: CardRequestState;
  try { state = await queue.read(); } catch { return true; }
  if (visionHeld(state.requests, now)) return false;
  if (state.requests.some(request => request.status === "claimed" ||
    request.status === "pending" && (request.source !== "auto" || automaticDaily))) return true;
  if (!automaticDaily) return false;
  const day = cardPublicationDay(now);
  if (now >= firstRefillAt(day)) return cardRefillId(state.requests, now) !== undefined;
  return CARD_AUTO_SLOT_KST_HOURS.some((hour, slot) => {
    if (now < Date.parse(`${day}T${hour}:00:00+09:00`)) return false;
    const first = state.requests.find(request => request.id === `card-auto-${day}-${slot * CARD_AUTO_MAX_ATTEMPTS + 1}`);
    if (state.requests.some(request => request.id === `card-auto-${day}-${slot * CARD_AUTO_MAX_ATTEMPTS + 2}`)) return false;
    // A failed first attempt may retry; whether a draft exists needs the store, so decide under the lock.
    return first === undefined || first.status === "failed" && first.reason !== "claim_expired" &&
      now >= Date.parse(first.requestedAt) + CARD_AUTO_RETRY_DELAY_MS;
  });
}
/** Interrupted claims never replay. Only a proven pre-generation busy result returns to pending. */
export async function processCardRequest(options: { queue: CardRequests; store: ReviewStore; runtime: ReviewRuntime;
  telegram: ReviewTargetConfig; transport: ReviewTelegramTransport; now: () => number;
  automaticDaily?: boolean;
  publicData?: boolean;
  sleep?: (milliseconds: number) => Promise<void>;
  generate: (requestId: string, topic?: string, dataKind?: PublicDataKind) => Promise<GenerateValue> }): Promise<GenerateValue> {
  const { queue, store, runtime, telegram, transport } = options;
  if (!(await cardWorkPossible(queue, options.automaticDaily, options.now())))
    return { status: "no_action", reason: "no_card_request" };
  if (!(await lockWithin(store, options.sleep, SHORT_LOCK_WAIT))) return { status: "busy" };
  let request: CardRequest;
  let expired: boolean;
  try {
    const now = options.now(), history = (await store.read()).drafts;
    const previous = await queue.read();
    const requests = previous.requests.map(request => request.status === "claimed" &&
      now - Date.parse(request.claimedAt ?? request.requestedAt) >= CARD_CLAIM_EXPIRY_MS &&
      !history.some(draft => draft.cardCandidate?.requestId === request.id)
      ? { ...request, status: "failed" as const, reason: "claim_expired" } : request);
    if (requests.some((request, index) => request !== previous.requests[index])) await queue.save({ ...previous, requests });
    if (options.automaticDaily) await enqueueAutomaticCard(queue, history, now, options.publicData === true);
    const state = await queue.read();
    if (visionHeld(state.requests, now)) return { status: "no_action", reason: "no_card_request" };
    const pending = state.requests.filter(request => request.status === "pending" &&
      (request.source !== "auto" || options.automaticDaily))
      .toSorted((a, b) => a.requestedAt.localeCompare(b.requestedAt) || state.requests.indexOf(a) - state.requests.indexOf(b))[0];
    if (pending === undefined) return { status: "no_action", reason: "no_card_request" };
    expired = now - Date.parse(pending.retryAt ?? pending.requestedAt) >= 30 * 60_000 ||
      pending.source === "auto" && (!dailyRefillOpen(now) || !cardAutomaticRequest(pending.id, now));
    const coverage = !expired && pending.source === "auto" ? automaticCardCoverage(history, now) : null;
    if (coverage !== null) {
      await queue.save({ ...state, requests: state.requests.map(item => item.id === pending.id
        ? { ...item, status: "done", reason: coverage } : item) });
      return { status: "no_action", reason: "no_card_request" };
    }
    request = { ...pending, status: expired ? "failed" : "claimed", reason: expired ? "expired" : null,
      ...(expired ? {} : { claimedAt: new Date(options.now()).toISOString() }) };
    await queue.save({ ...state, requests: state.requests.map(item => item.id === request.id ? request : item) });
  } finally { await store.unlock(); }
  const route = cardRoute(telegram, runtime);
  if (expired) {
    await sendPrivateText(route, { id: request.id, text: cardRequestNotice(request.id, options.now(), "expired", request.topic) }, transport);
    return { status: "no_action", reason: "card_request_expired" };
  }
  let result: GenerateValue;
  const dataKind = request.source !== "auto" || options.publicData === true ? request.dataKind : undefined;
  try { result = dataKind === undefined ? await options.generate(request.id, request.topic) :
    await options.generate(request.id, request.topic, dataKind); }
  catch {
    result = { status: "generation_failed", kind: "photo", stage: "card-news", reason: "operation_failed" };
  }
  // A stored candidate (including an uncertain preview) is the only outcome; never send a second preview.
  const withdrawn = result.status === "generated" && result.notification.status === "refused" &&
    result.notification.reason === "scheduled_preview_disabled";
  const settled = result.status === "offered" || result.status === "notification_uncertain" || withdrawn;
  const reason = withdrawn ? "scheduled_preview_disabled" : settled ? null : "reason" in result ? result.reason : result.status;
  const detail = settled || result.status === "busy" ? undefined : boundedDetail("detail" in result ? result.detail : undefined);
  // A rate-limited vision route defers the same request: it returns to pending with its earliest retry time and sends no notice.
  const deferred = reason === "vision_rate_limited";
  // Every outcome waits for short account-lock holders before settling its durable claim.
  // Only a proven pre-generation busy result may return to pending.
  if (!(await lockWithin(store, options.sleep))) return { status: "busy" };
  try {
    const state = await queue.read();
    await queue.save({ ...state, requests: state.requests.map(item => item.id === request.id
      ? { ...item, status: result.status === "busy" || deferred ? "pending" : settled ? "done" : "failed",
        reason: result.status === "busy" ? null : reason, ...(detail === undefined ? {} : { detail }),
        ...(deferred ? { retryAt: new Date(options.now() + CARD_VISION_DEFER_MS).toISOString() } : {}) } : item) });
  } finally { await store.unlock(); }
  if (!settled && reason !== null && result.status !== "busy" && !deferred)
    await sendPrivateText(route, { id: request.id, text: cardRequestNotice(request.id, options.now(), reason, request.topic) }, transport);
  return result;
}
