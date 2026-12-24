import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord as object } from "../config/record";
import { KST_OFFSET_MS } from "../config/kst";
import { cardPublicationDay, dailyRefillOpen } from "./card-news-policy";
import { DEAL_DAILY_CAP, DEAL_THEME, DealError, dealAutomaticRequest, dealAutomaticSlot,
  readDealBatch, selectDealProducts, type DealBatch } from "./deal-source";
import { DEAL_AUTO_SLOTS, dealCarriedOver, dealGrantedRequest, dealOwnerRequest, dealSlotCheckAt,
  dealSlotPublishHour, slotTime } from "./deal-slot-policy";
import type { NormalDraft, NormalSnapshot } from "./normal-posts";
import { dailyPostGate } from "./invitation-photo";
import { ownerDeleted } from "./publication-absence";
import { dealCoupangChangedIds, dealCoupangTerminalReason, readDealCoupangCheck } from "./deal-coupang-check";

export { DEAL_DAILY_CAP };
export { DEAL_AUTO_SLOTS, dealCarriedOver, dealGrantedRequest, dealOwnerRequest, dealSlotCheckAt, dealSlotPublishHour };

/** Only the credentialed publisher file grants automatic deals; ambient settings may tighten it. */
export const dealAutoPublishEnabled = (file: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>): boolean =>
  file["SNS_DEAL_AUTO_PUBLISH"] === "true" &&
  (ambient["SNS_DEAL_AUTO_PUBLISH"] === undefined || ambient["SNS_DEAL_AUTO_PUBLISH"] === "true");

export function activeDealSlot(now: number): (typeof DEAL_AUTO_SLOTS)[number] | null {
  if (!dailyRefillOpen(now)) return null;
  const day = cardPublicationDay(now);
  for (let i = DEAL_AUTO_SLOTS.length - 1; i >= 0; i--) {
    const entry = DEAL_AUTO_SLOTS[i]!;
    if (now >= slotTime(day, entry.collectHour)) return entry;
  }
  return null;
}

export const automaticDealWindow = (now: number): boolean => activeDealSlot(now) !== null;

/** Automatic deal posting window: 12:00 KST inclusive to 01:00 next day KST exclusive. */
export function dealPostingWindow(now: number): { readonly start: number; readonly end: number } | null {
  const kst = new Date(now + KST_OFFSET_MS), hour = kst.getUTCHours();
  if (hour >= 1 && hour < 12) return null;
  const midnight = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate());
  const start = (hour >= 12 ? midnight + 12 * 3_600_000 : midnight - 12 * 3_600_000) - KST_OFFSET_MS;
  return { start, end: start + 13 * 3_600_000 };
}

export function dealSlotPublishWait(requestId: string | undefined, now: number): number | null {
  const start = slotTime(cardPublicationDay(now), dealSlotPublishHour(requestId));
  return now < start ? start : null;
}

export interface DealBatchSelection {
  readonly drafts?: readonly NormalDraft[];
  readonly priceChanged?: ReadonlySet<string>;
  readonly maxPrice?: number;
  readonly minPrice?: number;
  readonly electronicsMaxPrice?: number;
}
export function selectableDealBatch(batch: DealBatch | null, now: number, options: DealBatchSelection = {}): boolean {
  if (batch?.status !== "available") return false;
  const posted = options.drafts === undefined ? [] : options.drafts.filter(draft =>
    !dealCarriedOver(draft) && (options.priceChanged === undefined || !options.priceChanged.has(draft.id)));
  try {
    selectDealProducts(batch.products, posted, now, undefined, options);
    return true;
  } catch (error) {
    if (error instanceof DealError && error.reason === "not_enough_historical_low") return false;
    throw error;
  }
}
export function freshSlotDealBatch(batch: DealBatch | null, now: number, options?: DealBatchSelection): boolean {
  const slot = activeDealSlot(now);
  if (slot === null || batch?.status !== "available") return false;
  const observed = Date.parse(batch.observedAt);
  return observed >= slotTime(cardPublicationDay(now), slot.collectHour) && observed <= now &&
    now - observed <= 6 * 3_600_000 && selectableDealBatch(batch, now, options);
}
export const freshEveningDealBatch = freshSlotDealBatch;
/** Owner 2026-11-20 ("오늘 묶음만 지금"): `SNS_DEAL_PUBLISH_NOW=<KST day>` in the credentialed runtime file lets that day's
 * automatic deal go out at once like an owner deal (no 20:00 start, no card spacing); grant, preview, rejection, daily cap
 * and no-replay are unchanged, and the value lapses with its day. */
export const dealImmediate = (draft: NormalDraft, file: Readonly<Record<string, string | undefined>>, now: number): boolean =>
  draft.normalTheme === DEAL_THEME && (dealOwnerRequest(draft.dealCandidate?.requestId, now) ||
    file["SNS_DEAL_PUBLISH_NOW"] === cardPublicationDay(now) &&
      dealAutomaticRequest(draft.dealCandidate?.requestId, cardPublicationDay(now)));

/** Until owner 2026-12-10 ("로우차트는 빼버리고") every product was judged again on Lowchart's live price just before
 * dispatch, one record per draft bound to its content hash. Nothing writes these records any more; a stored `changed`
 * verdict stays terminal, frees the day's generation like a rejection and still blocks its draft. */
interface DealPriceCheck {
  readonly version: 1;
  readonly draftId: string;
  readonly contentHash: string;
  readonly at: string;
  readonly result: "passed" | "changed" | "unavailable";
  readonly reasons: readonly string[];
}
const dealPriceCheckDir = (dataDir: string): string => join(dataDir, "deal-price-checks");
async function readDealPriceCheck(path: string): Promise<DealPriceCheck | null> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new DealError("invalid_deal_price_check"); }
  if (!object(value) || value.version !== 1 || typeof value.draftId !== "string" || typeof value.contentHash !== "string" ||
    typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at)) ||
    !["passed", "changed", "unavailable"].includes(String(value.result)) ||
    !Array.isArray(value.reasons) || !value.reasons.every(reason => typeof reason === "string"))
    throw new DealError("invalid_deal_price_check");
  return value as unknown as DealPriceCheck;
}
/** Drafts whose Coupang price check (or a stored Lowchart recheck) confirmed a change; read by the generation gate's callers. */
export async function dealPriceChangedIds(dataDir: string): Promise<ReadonlySet<string>> {
  const changed = new Set<string>(await dealCoupangChangedIds(dataDir));
  let names: string[];
  try { names = await readdir(dealPriceCheckDir(dataDir)); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return changed; throw error; }
  for (const name of names.filter(name => name.endsWith(".json"))) {
    const check = await readDealPriceCheck(join(dealPriceCheckDir(dataDir), name));
    if (check?.result === "changed") changed.add(check.draftId);
  }
  return changed;
}
/** 2026-11-26: a batch consumed by a draft whose price check then confirmed a change is offered again at once without the
 * changed products (Coupang `price_mismatch` or `not_listed`, every product of a stored Lowchart recheck), keeping its batch
 * id and observation time so the fresh-evening and six-hour rules still judge it. With none left it stays consumed for the
 * next collection. Generation consumes this narrowed batch, so a further change narrows it again. */
export async function readReplacementDealBatch(dataDir: string, accountId: string): Promise<DealBatch | null> {
  const batch = await readDealBatch(dataDir, accountId);
  if (batch?.status !== "consumed" || batch.draftId === undefined) return batch;
  const changed = new Set<string>();
  const coupang = await readDealCoupangCheck(dataDir, batch.draftId);
  if (coupang?.result === "changed")
    for (const reason of coupang.reasons) if (dealCoupangTerminalReason(reason)) changed.add(reason.split(":")[0]!);
  const lowchart = await readDealPriceCheck(join(dealPriceCheckDir(dataDir), `${batch.draftId}.json`));
  if (lowchart?.result === "changed") for (const reason of lowchart.reasons) changed.add(reason.split(":")[0]!);
  const products = batch.products.filter(product => !changed.has(product.productId));
  if (changed.size === 0 || products.length === 0) return batch;
  return { version: 1, accountId: batch.accountId, batchId: batch.batchId, observedAt: batch.observedAt,
    status: "available", products, ...(batch.priorityArm === undefined ? {} : { priorityArm: batch.priorityArm }) };
}
export type DealPriceRecheck = { readonly status: "blocked"; readonly draftId: string; readonly reason: "deal_price_changed" };
/** Publisher side, read-only: a draft whose stored Lowchart recheck confirmed a change never dispatches. */
export async function dealPriceCheckGate(draft: NormalDraft, dataDir: string): Promise<DealPriceRecheck | null> {
  const contentHash = draft.ownerReview?.contentHash;
  if (draft.normalTheme !== DEAL_THEME || draft.dealCandidate === undefined || contentHash === undefined)
    throw new DealError("invalid_deal_candidate");
  const previous = await readDealPriceCheck(join(dealPriceCheckDir(dataDir), `${draft.id}.json`));
  if (previous !== null && (previous.draftId !== draft.id || previous.contentHash !== contentHash))
    throw new DealError("invalid_deal_price_check");
  return previous?.result === "changed" ? { status: "blocked", draftId: draft.id, reason: "deal_price_changed" } : null;
}

/** Up to three published/attempted deals per KST day and one unattempted deal draft waiting at a time;
 * rejected, carried-over or price-changed drafts remain replaceable within their slot/day. Owner-deleted deals
 * verified absent by Graph release their slot. */
export function dealGenerationGate(snapshot: NormalSnapshot, now: number,
  requests: readonly { readonly id: string; readonly at: string; readonly status: string }[] = [],
  requestId?: string, priceChanged: ReadonlySet<string> = new Set(), automatic = false):
  "daily_cap_reached" | "deal_daily_generated" | null {
  const replaceable = (draft: NormalDraft) =>
    draft.ownerReview?.rejection !== undefined || dealCarriedOver(draft) || priceChanged.has(draft.id);
  const all = snapshot.drafts.filter(draft => draft.normalTheme === DEAL_THEME && (draft.persona ?? "eunji") === "eunji");
  const day = cardPublicationDay(now);
  const usedToday = all.filter(draft => !ownerDeleted(draft) &&
    [draft.mainAttemptedAt, draft.publishedAt, draft.mainPublishedAt].some(at =>
      at !== undefined && Number.isFinite(Date.parse(at)) && cardPublicationDay(Date.parse(at)) === day)).length;
  if (usedToday >= DEAL_DAILY_CAP) return "daily_cap_reached";
  if (all[0] !== undefined && dailyPostGate(snapshot, now, { draft: all[0], candidates: 1 }) !== null)
    return "daily_cap_reached";
  const deleted = all.filter(ownerDeleted), deals = all.filter(draft => !ownerDeleted(draft));
  const today = deals.filter(draft => cardPublicationDay(Date.parse(draft.createdAt)) === day);
  if (today.some(draft => draft.status === "draft" && !replaceable(draft))) return "deal_daily_generated";
  if (automatic) {
    const slot = dealAutomaticSlot(requestId) ?? activeDealSlot(now)?.slot ?? null;
    if (slot === null) return "deal_daily_generated";
    const slotDrafts = today.filter(draft => dealAutomaticSlot(draft.dealCandidate?.requestId) === slot);
    if (slotDrafts.some(draft => draft.ownerReview?.rejection !== undefined || !replaceable(draft)))
      return "deal_daily_generated";
    if (requests.some(request => request.id !== requestId && cardPublicationDay(Date.parse(request.at)) === day &&
      (request.status === "pending" || request.status === "claimed" ||
        request.status === "done" && dealAutomaticSlot(request.id) === slot &&
        !deals.some(draft => draft.dealCandidate?.requestId === request.id && replaceable(draft)) &&
        !deleted.some(draft => draft.dealCandidate?.requestId === request.id))))
      return "deal_daily_generated";
    return null;
  }
  if (today.length >= DEAL_DAILY_CAP * 3 ||
    requests.some(request => request.id !== requestId && cardPublicationDay(Date.parse(request.at)) === day &&
      (request.status === "pending" || request.status === "claimed" || request.status === "done" &&
        dealAutomaticSlot(request.id) === null &&
        !deals.some(draft => draft.dealCandidate?.requestId === request.id) &&
        !deleted.some(draft => draft.dealCandidate?.requestId === request.id))))
    return "deal_daily_generated";
  return null;
}

/** One hour between non-immediate automatic deal attempts/publications; immediate and owner-approved deals bypass it. */
export function dealDealSpacing(history: readonly NormalDraft[], draft: NormalDraft, now: number,
  file: Readonly<Record<string, string | undefined>> = {}): number | null {
  if (draft.normalTheme !== DEAL_THEME || (draft.persona ?? "eunji") !== "eunji") return null;
  if (draft.ownerReview?.approval !== undefined && !("autoPublish" in draft)) return null;
  if (dealImmediate(draft, file, now)) return null;
  let retryAt = now;
  for (const prior of history) {
    if (prior.id === draft.id || prior.normalTheme !== DEAL_THEME || (prior.persona ?? "eunji") !== "eunji" ||
      ownerDeleted(prior)) continue;
    for (const at of [prior.mainAttemptedAt, prior.publishedAt, prior.mainPublishedAt]) {
      if (at !== undefined && Number.isFinite(Date.parse(at))) retryAt = Math.max(retryAt, Date.parse(at) + 3_600_000);
    }
  }
  return retryAt > now ? retryAt : null;
}

/** Both directions, including exact approvals and unknown attempts. Quotas remain independent. */
export function dealCardSpacing(history: readonly NormalDraft[], draft: NormalDraft, now: number,
  file: Readonly<Record<string, string | undefined>> = {}): number | null {
  if ("autoPublish" in draft && dealImmediate(draft, file, now)) return null;
  const other = draft.normalTheme === DEAL_THEME ? "card-news" : draft.normalTheme === "card-news" ? DEAL_THEME : null;
  if (other === null) return null;
  let retryAt = now;
  for (const prior of history) {
    if (prior.id === draft.id || prior.normalTheme !== other || (prior.persona ?? "eunji") !== "eunji") continue;
    for (const at of [prior.mainAttemptedAt, prior.publishedAt, prior.mainPublishedAt]) {
      if (at !== undefined && Number.isFinite(Date.parse(at))) retryAt = Math.max(retryAt, Date.parse(at) + 3_600_000);
    }
  }
  return retryAt > now ? retryAt : null;
}
