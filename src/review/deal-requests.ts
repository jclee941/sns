import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import { atomicDealJson, dealAutomaticRequest, dealAutomaticSlot, DealError } from "../content/deal-source";
import { cardPublicationDay } from "../content/card-news-policy";
import { activeDealSlot, automaticDealWindow, dealGenerationGate, dealOwnerRequest, dealPriceChangedIds,
  freshSlotDealBatch, readReplacementDealBatch } from "../content/deal-publication-policy";
import { isReviewAccountBinding, sameReviewAccount, type ReviewRuntime } from "./review-types";
import { reviewRouteFor } from "./review-delivery";
import type { CardFailureDetail, ReviewStore, GenerateValue } from "./review-generate";
import { parseUpdate } from "./review-callback";
import { sendPrivateText } from "./review-telegram";
import { formatTelegram } from "./telegram-format";
import { causeKorean } from "../runtime/alert-korean";
import type { ReviewTargetConfig, ReviewTelegramConfig, ReviewTelegramTransport } from "./review-telegram";
import { isSlackConfig, postSlackEphemeral } from "./slack";
import type { ReviewSlackConfig } from "./slack";
import { lockWithin, SHORT_LOCK_WAIT } from "./card-news-requests";
import { validDealFailureDiagnostic, type DealFailureDiagnostic } from "./deal-failure";

interface DealRequest {
  readonly id: string;
  readonly at: string;
  readonly status: "pending" | "claimed" | "done" | "failed";
  readonly reason: string | null;
  readonly claimedAt?: string;
  readonly diagnostic?: DealFailureDiagnostic;
  /** Stage token and elapsed time of a `generation_failed` settlement, card-request shape; absent on older records. */
  readonly detail?: CardFailureDetail;
}
const STAGE_TOKEN = /^[a-z_]{1,64}$/u;
const stageDetail = (value: unknown): value is CardFailureDetail => object(value) &&
  Object.keys(value).every(key => key === "step" || key === "elapsedMs") &&
  typeof value.step === "string" && STAGE_TOKEN.test(value.step) &&
  (value.elapsedMs === undefined || typeof value.elapsedMs === "number" && Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0);
export function dealRequestInput(raw: unknown, botUsername?: string) {
  const parsed = parseUpdate(raw);
  if (!parsed || !object(raw) || !object(raw.message) || typeof raw.message.text !== "string") return null;
  const text = raw.message.text.trim(), [command, bot] = text.split("@");
  if (command !== "/deal" || text.split("@").length > 2 || bot !== undefined &&
    (botUsername === undefined || bot.toLowerCase() !== botUsername.replace(/^@/u, "").toLowerCase())) return null;
  const message = raw.message;
  if (!object(message.from) || !Number.isSafeInteger(message.from.id) || Number(message.from.id) <= 0 ||
    !object(message.chat) || !Number.isSafeInteger(message.chat.id)) return null;
  return { id: `deal-${parsed.updateId}`, requesterId: String(message.from.id), chatId: String(message.chat.id),
    threadId: typeof message.message_thread_id === "number" ? message.message_thread_id : null };
}
export const dealDailyEnabled = (file: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>): boolean =>
  file["SNS_DEAL_DAILY"] === "true" && (ambient["SNS_DEAL_DAILY"] === undefined || ambient["SNS_DEAL_DAILY"] === "true");
/** Legacy bindings include the observed handle; route, owners and numeric identity must still agree. */
function sameDealRequestBinding(stored: unknown, expected: string): boolean {
  if (stored === expected) return true;
  if (typeof stored !== "string") return false;
  try {
    const a: unknown = JSON.parse(stored), b: unknown = JSON.parse(expected);
    return Array.isArray(a) && Array.isArray(b) && a.length === 4 && b.length === 4 &&
      isReviewAccountBinding(a[0]) && isReviewAccountBinding(b[0]) &&
      sameReviewAccount(a[0], b[0]) && isDeepStrictEqual(a.slice(1), b.slice(1));
  } catch { return false; }
}
/** Same account store lock and topic binding as card requests, with an independent queue and daily admission. */
export function dealRequests(dataDir: string, runtime: ReviewRuntime) {
  const path = join(dataDir, `deal-requests-${runtime.account.id}.json`);
  const { namespace, id, browserUserId } = runtime.account;
  const resolved = reviewRouteFor(runtime, true);
  const binding = JSON.stringify([{ namespace, id, browserUserId }, resolved?.chatId ?? runtime.chatId, resolved?.threadId ?? null, runtime.ownerUserIds]);
  return {
    async read(): Promise<readonly DealRequest[]> {
      let value: unknown;
      try { value = JSON.parse(await readFile(path, "utf8")); }
      catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return []; throw error; }
      if (!object(value) || value.version !== 1 || !sameDealRequestBinding(value.binding, binding) || !Array.isArray(value.requests) ||
        value.requests.some(request => !object(request) || typeof request.id !== "string" ||
          typeof request.at !== "string" || !Number.isFinite(Date.parse(request.at)) ||
          !(/^deal-(?:\d+|owner-\d{4}-\d{2}-\d{2}-[1-5]|slack-[A-Za-z0-9._-]{4,64})$/u.test(request.id) ||
            dealAutomaticRequest(request.id, cardPublicationDay(Date.parse(request.at)))) ||
          request.claimedAt !== undefined && (typeof request.claimedAt !== "string" || !Number.isFinite(Date.parse(request.claimedAt))) ||
          request.id.startsWith("deal-owner-") &&
            !new RegExp(`^deal-owner-${cardPublicationDay(Date.parse(request.at))}-[1-5]$`).test(request.id) ||
          !["pending", "claimed", "done", "failed"].includes(String(request.status)) ||
          request.diagnostic !== undefined && (request.status !== "failed" || request.reason !== "deal_render_failed" ||
            !validDealFailureDiagnostic(request.diagnostic)) ||
          request.detail !== undefined && (request.status !== "failed" || !stageDetail(request.detail)) ||
          !(request.reason === null || typeof request.reason === "string")) ||
        new Set(value.requests.map(request => request.id)).size !== value.requests.length) throw new DealError("invalid_deal_requests");
      return value.requests as unknown as readonly DealRequest[];
    },
    save: (requests: readonly DealRequest[]) => atomicDealJson(path, { version: 1, binding, requests }),
  };
}
export type OwnerDealRequestValue =
  | { readonly status: "requested"; readonly requestId: string }
  | { readonly status: "refused"; readonly reason: "owner_requests_exhausted" | "deal_daily_generated" | "daily_cap_reached" }
  | { readonly status: "busy" };
/** Operator request shares the existing queue, account lock and single daily deal reservation. Like the Telegram request,
 *  a generated deal whose price check found a change stays replaceable (`priceChanged`, from `dealPriceChangedIds`). */
export async function requestOwnerDeal(queue: ReturnType<typeof dealRequests>, store: ReviewStore, now: number,
  sleep?: (milliseconds: number) => Promise<void>, priceChanged: ReadonlySet<string> = new Set()): Promise<OwnerDealRequestValue> {
  if (!(await lockWithin(store, sleep))) return { status: "busy" };
  try {
    const requests = await queue.read(), day = cardPublicationDay(now), history = await store.read();
    const reason = dealGenerationGate(history, now, requests, undefined, priceChanged);
    if (reason !== null) return { status: "refused", reason };
    const number = [1, 2, 3, 4, 5].find(n => !requests.some(request => request.id === `deal-owner-${day}-${n}`));
    if (number === undefined) return { status: "refused", reason: "owner_requests_exhausted" };
    const request: DealRequest = { id: `deal-owner-${day}-${number}`, at: new Date(now).toISOString(),
      status: "pending", reason: null };
    await queue.save([...requests, request]);
    return { status: "requested", requestId: request.id };
  } finally { await store.unlock(); }
}
const DEAL_REASONS: Readonly<Record<string, string>> = {
  deal_daily_generated: "오늘 특가 후보는 이미 만들었어요.", daily_cap_reached: "오늘 게시 한도에 도달했어요.",
  expired: "요청 후 30분이 지나 취소했어요.", claim_expired: "특가 생성 대기 시간이 만료됐어요.",
  deal_source_unconfigured: "특가 수집이 설정되지 않았어요.", deal_batch_stale: "최근 특가 수집 결과가 없어요.",
  deal_batch_consumed: "이 수집 결과로 이미 후보를 만들었어요.", not_enough_historical_low: "조건에 맞는 핫딜이 없어요.",
};
export function dealRequestNotice(id: string, at: number, reason: string | null): string {
  const summary = reason === null ? "특가 후보를 준비하고 있어요."
    : (Object.hasOwn(DEAL_REASONS, reason) ? DEAL_REASONS[reason] : causeKorean([reason])) ?? "특가 후보를 만들지 못했어요.";
  return formatTelegram({ kind: "특가", action: reason === null ? "요청을 받았어요" : "요청을 처리하지 못했어요",
    at, id, summary, status: reason === null ? "생성 대기" : "생성하지 못했어요.",
    ...(reason === "claim_expired" ? { next: "새 요청으로 다시 시도해요." }
      : reason === "expired" ? { next: "다시 요청해 주세요." } : {}) });
}
export async function acceptDealRequest(raw: unknown, options: { dataDir: string; runtime: ReviewRuntime; store: ReviewStore;
  telegram: ReviewTelegramConfig; transport: ReviewTelegramTransport; now: number; enabled: boolean }): Promise<boolean> {
  const input = dealRequestInput(raw, options.telegram.expectedBotUsername);
  if (!input) return false;
  const { runtime, now } = options;
  if (!options.enabled || !runtime.ownerUserIds.includes(input.requesterId) || runtime.cardThreadId === undefined ||
    input.chatId !== runtime.chatId || input.threadId !== runtime.cardThreadId) return true;
  const queue = dealRequests(options.dataDir, runtime), requests = await queue.read();
  if (requests.some(request => request.id === input.id)) return true;
  const reason = dealGenerationGate(await options.store.read(), now, requests, undefined,
    await dealPriceChangedIds(options.dataDir));
  await queue.save([...requests, { id: input.id, at: new Date(now).toISOString(),
    status: reason === null ? "pending" : "failed", reason }]);
  await sendPrivateText({ ...options.telegram, chatId: runtime.chatId, threadId: runtime.cardThreadId },
    { id: input.id, text: dealRequestNotice(input.id, now, reason) }, options.transport);
  return true;
}

const SLACK_DEAL_COMMANDS = ["/deal", "!deal", "특가", "특가 생성"];
export const isSlackDealText = (text: string): boolean => SLACK_DEAL_COMMANDS.includes(text.trim());
function dealTarget(target: ReviewTargetConfig, runtime: ReviewRuntime): ReviewTargetConfig {
  const resolved = reviewRouteFor(runtime, true);
  if (resolved === null) throw new DealError("invalid_deal_requests");
  if (isSlackConfig(target)) return { ...target, channelId: resolved.chatId, chatId: resolved.chatId, threadId: null };
  return { ...target, chatId: resolved.chatId, threadId: resolved.threadId ?? null };
}

export async function acceptSlackDealRequest(
  input: { readonly id: string; readonly requesterId: string; readonly channelId: string; readonly text?: string; readonly command?: boolean },
  options: { dataDir: string; runtime: ReviewRuntime; store: ReviewStore; slack: ReviewSlackConfig; transport: ReviewTelegramTransport; now: number; enabled: boolean },
): Promise<boolean> {
  if (input.command !== true && !SLACK_DEAL_COMMANDS.includes((input.text ?? "").trim())) return false;
  const { runtime, now } = options;
  const resolved = reviewRouteFor(runtime, true);
  if (!options.enabled || !runtime.ownerUserIds.includes(input.requesterId) || resolved === null ||
    input.channelId !== resolved.chatId) {
    if (input.command === true && resolved !== null && (input.channelId === resolved.chatId || input.channelId === runtime.chatId)) {
      await postSlackEphemeral({ ...options.slack, channelId: input.channelId, chatId: input.channelId, threadId: null },
        { userId: input.requesterId, text: options.enabled ? "설정된 소유자만 특가 채널에서 요청할 수 있어요." : "특가 기능이 비활성화되어 있어요." }, options.transport);
    }
    return true;
  }
  const queue = dealRequests(options.dataDir, runtime), requests = await queue.read();
  if (requests.some(request => request.id === input.id)) return true;
  const reason = dealGenerationGate(await options.store.read(), now, requests, undefined,
    await dealPriceChangedIds(options.dataDir));
  await queue.save([...requests, { id: input.id, at: new Date(now).toISOString(),
    status: reason === null ? "pending" : "failed", reason }]);
  const route = dealTarget(options.slack, runtime);
  await sendPrivateText(route, { id: input.id, text: dealRequestNotice(input.id, now, reason) }, options.transport);
  return true;
}
/** Automatic retries stay 30 minutes apart, except after a request whose draft a price check blocked (`replaced`): its
 *  replacement is queued as soon as the block is recorded. */
function nextAutomaticDeal(requests: readonly DealRequest[], now: number,
  replaced: ReadonlySet<string> = new Set()): string | undefined {
  const active = activeDealSlot(now);
  if (active === null) return undefined;
  const day = cardPublicationDay(now), prefix = `deal-auto-${day}-s${active.slot}`;
  const today = requests.filter(request =>
    dealAutomaticRequest(request.id, day) && dealAutomaticSlot(request.id) === active.slot);
  if (today.some(request => request.status === "pending" || request.status === "claimed" ||
    !replaced.has(request.id) && now - Date.parse(request.at) < 30 * 60_000)) return undefined;
  let id = prefix;
  for (let retry = 1; today.some(request => request.id === id); retry++) id = `${prefix}-r${retry}`;
  return id;
}
export async function processDealRequest(options: { dataDir: string; runtime: ReviewRuntime; store: ReviewStore;
  telegram: ReviewTargetConfig; transport: ReviewTelegramTransport; now: () => number; automaticDaily: boolean;
  sleep?: (milliseconds: number) => Promise<void>;
  generate: (requestId: string) => Promise<GenerateValue> }): Promise<GenerateValue> {
  const { store, runtime } = options;
  const route = dealTarget(options.telegram, runtime);
  const queue = dealRequests(options.dataDir, runtime);
  // Quiet card ticks never contend with engagement merely to find an empty deal queue.
  const before = await queue.read();
  // Any settled request may have been price-blocked; the exact set is read under the lock.
  const settled = new Set(before.filter(request => request.status === "done").map(request => request.id));
  if (!before.some(request => request.status === "claimed" ||
    request.status === "pending" && (!request.id.startsWith("deal-auto-") || options.automaticDaily)) &&
    (!options.automaticDaily || nextAutomaticDeal(before, options.now(), settled) === undefined ||
      !freshSlotDealBatch(await readReplacementDealBatch(options.dataDir, runtime.account.id), options.now())))
    return { status: "no_action", reason: "no_deal_request" };
  if (!(await lockWithin(store, options.sleep, SHORT_LOCK_WAIT))) return { status: "busy" };
  let selected: DealRequest | undefined;
  const notices: { id: string; text: string }[] = [];
  try {
    const previous = await queue.read();
    let requests = previous;
    const now = options.now(), day = cardPublicationDay(now);
    const history = await store.read(), priceChanged = await dealPriceChangedIds(options.dataDir);
    requests = requests.map(request => {
      if (request.status !== "claimed" || now - Date.parse(request.claimedAt ?? request.at) < 45 * 60_000 ||
        history.drafts.some(draft => draft.dealCandidate?.requestId === request.id)) return request;
      notices.push({ id: request.id, text: dealRequestNotice(request.id, now, "claim_expired") });
      return { ...request, status: "failed", reason: "claim_expired" };
    });
    // An owner claim can resume only under a new owner request identity. Telegram /deal remains approval-gated.
    const ownerExpired = requests.find(request => request.reason === "claim_expired" && dealOwnerRequest(request.id, now));
    if (ownerExpired && dealGenerationGate(history, now, requests, undefined, priceChanged) === null) {
      const number = [1, 2, 3, 4, 5].find(n => !requests.some(request => request.id === `deal-owner-${day}-${n}`));
      if (number !== undefined) requests = [...requests, { id: `deal-owner-${day}-${number}`,
        at: new Date(now).toISOString(), status: "pending", reason: null }];
    }
    const replaced = new Set(history.drafts.flatMap(draft => priceChanged.has(draft.id) &&
      draft.dealCandidate?.requestId !== undefined ? [draft.dealCandidate.requestId] : []));
    const nextAutoId = options.automaticDaily ? nextAutomaticDeal(requests, now, replaced) : undefined;
    // The day's deal comes only from a batch collected inside the active slot on the same KST day, never carried over past midnight.
    if (nextAutoId !== undefined && freshSlotDealBatch(await readReplacementDealBatch(options.dataDir, runtime.account.id), now,
      { drafts: history.drafts, priceChanged }) &&
      dealGenerationGate(history, now, requests, undefined, priceChanged, true) === null) {
      requests = [...requests, { id: nextAutoId, at: new Date(now).toISOString(), status: "pending", reason: null }];
    }
    if (requests.length !== previous.length || requests.some((request, index) => request !== previous[index]))
      await queue.save(requests);
    selected = requests.find(request => request.status === "pending" &&
      (!request.id.startsWith("deal-auto-") || options.automaticDaily));
    if (!selected) return { status: "no_action", reason: "no_deal_request" };
    const automatic = selected.id.startsWith("deal-auto-");
    const expired = now - Date.parse(selected.at) > 30 * 60_000 ||
      automatic && (!dealAutomaticRequest(selected.id, day) || !automaticDealWindow(now));
    const refusal = dealGenerationGate(history, now, requests, selected.id, priceChanged, automatic);
    await queue.save(requests.map(request => request.id === selected!.id
      ? { ...request, status: expired || refusal !== null ? "failed" : "claimed",
        reason: expired ? "expired" : refusal, ...(expired || refusal !== null ? {} : { claimedAt: new Date(now).toISOString() }) } : request));
    if (expired || refusal !== null) {
      notices.push({ id: selected.id, text: dealRequestNotice(selected.id, now, expired ? "expired" : refusal) });
      return { status: "no_action", reason: "no_deal_request" };
    }
  } finally {
    await store.unlock();
    for (const notice of notices) await sendPrivateText(route, notice, options.transport);
  }
  const startedAt = options.now();
  const result = await options.generate(selected.id);
  const detail = result.status === "generation_failed" && STAGE_TOKEN.test(result.stage)
    ? { step: result.stage, elapsedMs: Math.max(0, options.now() - startedAt) } : undefined;
  // A durable candidate, even with uncertain delivery, is never generated again.
  if (!(await lockWithin(store, options.sleep))) return result;
  try {
    const requests = await queue.read();
    const success = ["generated", "offered", "notification_uncertain"].includes(result.status) ||
      (await store.read()).drafts.some(draft => draft.dealCandidate?.requestId === selected.id);
    await queue.save(requests.map(request => request.id === selected!.id ? { ...request,
      status: result.status === "busy" ? "pending" : success ? "done" : "failed",
      reason: result.status === "generated" && result.notification.status === "refused" ? result.notification.reason
        : "reason" in result ? result.reason : null,
      ...(!success && result.status === "generation_failed" && result.stage === "deal" &&
        result.reason === "deal_render_failed" && validDealFailureDiagnostic(result.diagnostic)
        ? { diagnostic: result.diagnostic } : {}),
      ...(!success && detail !== undefined ? { detail } : {}) } : request));
  } finally { await store.unlock(); }
  if (!["generated", "offered", "notification_uncertain", "busy"].includes(result.status))
    await sendPrivateText(route,
      { id: selected.id, text: dealRequestNotice(selected.id, options.now(), "reason" in result ? result.reason : result.status) }, options.transport);
  return result;
}
