// Owner 2026-11-21 ("게시10분전에", "만들어야됨"): every deal product's price is read again shortly before the post goes
// out, from Coupang itself (Goldbox, then its official Partners search; never a scraped page). A preliminary check admits preparation.
// A new per-container price check must pass immediately before sending. Owner 2026-12-10 ("로우차트는 빼버리고"): a confirmed different
// price, or a product Coupang's answers no longer list, blocks the draft for good and its batch offers the next product.
import { watch } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord as object } from "../config/record";
import type { CoupangPartnersApi, PartnersGoldboxProduct } from "../integrations/coupang-partners-api";
import { PartnersApiError } from "../integrations/coupang-partners-api";
import { cardPublicationDay } from "./card-news-policy";
import { dealCarriedOver, dealGrantedRequest, dealOwnerRequest, dealSlotCheckAt } from "./deal-slot-policy";
import { partnersSearchKeyword } from "./deal-partners";
import { FINAL_PRICE_TIMEOUT_MS, FINAL_PRICE_MAX_AGE_MS, signalFinalPrice } from "./deal-price-signal";
import { atomicDealJson, coupangIdentity, DEAL_THEME, DealError, matchesCoupangIdentity } from "./deal-source";
import type { CoupangIdentity, DealProduct } from "./deal-source";
import type { NormalDraft } from "./normal-posts";

/** A check older than this never authorizes dispatch. */
export const DEAL_COUPANG_CHECK_MAX_AGE_MS = 10 * 60_000;
/** The confirm job checks again once its last answer is this old, so a fresh one exists before the ten minutes lapse. */
export const DEAL_COUPANG_RECHECK_MS = 5 * 60_000;
const WAIT_MS = 2 * 60_000;

export interface DealCoupangCheck {
  readonly version: 1;
  readonly draftId: string;
  readonly contentHash: string;
  readonly at: string;
  readonly result: "passed" | "changed" | "unavailable";
  /** Present only on a new reading requested for one fully prepared Graph container. */
  readonly finalRequest?: string;
  readonly reasons: readonly string[];
  /** Which reading confirmed each product: `<productId>:coupang` (`<productId>:lowchart` on checks before 2026-12-10).
   *  Absent on older checks. */
  readonly sources?: readonly string[];
}
/** Terminal product reasons: Coupang states another price, or answered without listing the product at all. */
export const DEAL_COUPANG_TERMINAL_REASONS = ["price_mismatch", "not_listed"] as const;
export const dealCoupangTerminalReason = (reason: string): boolean =>
  DEAL_COUPANG_TERMINAL_REASONS.some(terminal => reason.endsWith(`:${terminal}`));
const checkDir = (dataDir: string): string => join(dataDir, "deal-coupang-checks");
const checkPath = (dataDir: string, draftId: string): string => join(checkDir(dataDir), `${draftId}.json`);

export async function readDealCoupangCheck(dataDir: string, draftId: string): Promise<DealCoupangCheck | null> {
  let text: string;
  try { text = await readFile(checkPath(dataDir, draftId), "utf8"); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new DealError("invalid_deal_coupang_check"); }
  if (!object(value) || value.version !== 1 || value.draftId !== draftId || typeof value.contentHash !== "string" ||
    typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at)) ||
    (value.result !== "passed" && value.result !== "changed" && value.result !== "unavailable") ||
    (value.finalRequest !== undefined && (typeof value.finalRequest !== "string" || !/^[a-f0-9]{32}$/u.test(value.finalRequest))) ||
    !Array.isArray(value.reasons) || !value.reasons.every(reason => typeof reason === "string") ||
    (value.sources !== undefined && (!Array.isArray(value.sources) || !value.sources.every(source => typeof source === "string"))))
    throw new DealError("invalid_deal_coupang_check");
  return value as unknown as DealCoupangCheck;
}
/** Drafts whose Coupang check confirmed a different price; the generation gate replaces them like a rejection. */
export async function dealCoupangChangedIds(dataDir: string): Promise<ReadonlySet<string>> {
  let names: string[];
  try { names = await readdir(checkDir(dataDir)); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Set(); throw error; }
  const changed = new Set<string>();
  for (const name of names.filter(name => name.endsWith(".json"))) {
    const check = await readDealCoupangCheck(dataDir, name.slice(0, -5));
    if (check?.result === "changed") changed.add(check.draftId);
  }
  return changed;
}

/** The collector's own query listed this exact option; the cleaned name is the second try (and the only one for older
 *  products and Goldbox rows, which spend no search at collection). */
export const dealConfirmQueries = (product: Pick<DealProduct, "name" | "searchQuery">): readonly string[] =>
  [...new Set([product.searchQuery, partnersSearchKeyword(product.name)]
    .filter((query): query is string => query !== undefined && query !== ""))];

/** One product. Coupang's search returns ten ranked rows and never a product by id (2026-11-22), and a different query
 *  ranks other rows (2026-12-10: "[로켓프레시] 하림 한입쏙 닭안심 블랙페퍼" missed the row its collection query listed), so
 *  the collection query is asked first. A different price is a change; answers that all miss the product mean Coupang no
 *  longer offers it as collected; a failed read (rate limit, spent budget, outage) waits. */
async function productVerdict(api: CoupangPartnersApi, product: DealProduct,
  goldboxForChannel?: (channelId?: string) => Promise<readonly PartnersGoldboxProduct[]>):
  Promise<{ readonly source: "coupang" } | { readonly reason: string }> {
  // The community-post tolerance is a discovery filter only. Even a one-won change invalidates a rendered price.
  const cited = coupangIdentity(product.productUrl);
  if (!cited || !product.itemId || cited.productId !== product.productId ||
    cited.itemId !== undefined && cited.itemId !== product.itemId) return { reason: "not_listed" };
  const option = { ...cited, itemId: product.itemId };
  const verdict = (rows: readonly (CoupangIdentity & { price: number })[]) => {
    const matches = rows.filter(row => matchesCoupangIdentity(option, row));
    if (!matches.length) return undefined;
    return matches.every(row => row.price === product.salePrice) ? { source: "coupang" as const } : { reason: "price_mismatch" };
  };
  let failure: string | undefined;
  if (product.source === "goldbox" && goldboxForChannel) {
    try {
      const result = verdict(await goldboxForChannel(product.channelId));
      if (result) return result;
    } catch (error) {
      if (!(error instanceof PartnersApiError)) throw error;
      failure = error.reason;
    }
  }
  for (const query of dealConfirmQueries(product)) {
    try {
      const result = verdict(await api.search(query, { fresh: true }));
      if (result) return result;
    } catch (error) {
      if (!(error instanceof PartnersApiError)) throw error;
      // Throttling and a spent budget answer every further query the same way.
      return { reason: error.reason };
    }
  }
  return { reason: failure ?? "not_listed" };
}

/** The confirm job's verdict for one draft, written outside the draft store; a changed verdict is terminal. */
export async function checkDealCoupangPrices(draft: NormalDraft, dataDir: string, api: CoupangPartnersApi,
  now: number, finalRequest?: string): Promise<DealCoupangCheck> {
  const candidate = draft.dealCandidate, contentHash = draft.ownerReview?.contentHash;
  if (draft.normalTheme !== DEAL_THEME || candidate === undefined || contentHash === undefined)
    throw new DealError("invalid_deal_candidate");
  const goldboxCache = new Map<string, Promise<readonly PartnersGoldboxProduct[]>>();
  const goldboxForChannel = api.goldbox
    ? (channelId?: string) => {
      const key = channelId ?? "";
      let pending = goldboxCache.get(key);
      if (pending === undefined) {
        pending = api.goldbox!(channelId, { fresh: true });
        goldboxCache.set(key, pending);
      }
      return pending;
    }
    : undefined;
  const reasons: string[] = [], sources: string[] = [];
  for (const product of candidate.products) {
    const verdict = await productVerdict(api, product, goldboxForChannel);
    if ("source" in verdict) sources.push(`${product.productId}:${verdict.source}`);
    else reasons.push(`${product.productId}:${verdict.reason}`);
  }
  const terminal = reasons.some(dealCoupangTerminalReason);
  const check: DealCoupangCheck = { version: 1, draftId: draft.id, contentHash, at: new Date(now).toISOString(),
    result: terminal ? "changed" : reasons.length > 0 ? "unavailable" : "passed", reasons, sources,
    ...(finalRequest === undefined ? {} : { finalRequest }) };
  await atomicDealJson(checkPath(dataDir, draft.id), check);
  return check;
}

/** Today's unpublished, unrejected deal drafts that may go out within ten minutes and have no recent answer. */
export async function dealDraftsToCheck(drafts: readonly NormalDraft[], dataDir: string, now: number,
  file: Readonly<Record<string, string | undefined>>): Promise<readonly NormalDraft[]> {
  const day = cardPublicationDay(now), due: NormalDraft[] = [];
  for (const draft of drafts) {
    const requestId = draft.dealCandidate?.requestId, review = draft.ownerReview;
    if (draft.normalTheme !== DEAL_THEME || (draft.persona ?? "eunji") !== "eunji" || draft.status !== "draft" ||
      draft.mainAttemptedAt !== undefined || review === undefined || review.rejection !== undefined || dealCarriedOver(draft)) continue;
    const approved = review.approval !== undefined && cardPublicationDay(Date.parse(draft.createdAt)) === day;
    if (!approved && !dealGrantedRequest(requestId, now)) continue;
    const immediate = approved || dealOwnerRequest(requestId, now) || file["SNS_DEAL_PUBLISH_NOW"] === day;
    if (!immediate && now < dealSlotCheckAt(requestId, day)) continue;
    const last = await readDealCoupangCheck(dataDir, draft.id);
    if (last !== null && last.contentHash === review.contentHash &&
      (last.result === "changed" || now - Date.parse(last.at) < DEAL_COUPANG_RECHECK_MS)) continue;
    due.push(draft);
  }
  return due;
}

export type DealCoupangGate =
  | { readonly status: "blocked"; readonly draftId: string; readonly reason: "deal_price_changed" }
  | { readonly status: "wait"; readonly retryAt: number };
/** Publisher side, read-only: null only for a passing check of these exact bytes at most ten minutes old. */
export async function dealCoupangGate(draft: NormalDraft, dataDir: string, now: number): Promise<DealCoupangGate | null> {
  const check = await readDealCoupangCheck(dataDir, draft.id);
  if (check !== null && check.contentHash === draft.ownerReview?.contentHash) {
    if (check.result === "changed") return { status: "blocked", draftId: draft.id, reason: "deal_price_changed" };
    const age = now - Date.parse(check.at);
    if (check.result === "passed" && age >= 0 && age <= DEAL_COUPANG_CHECK_MAX_AGE_MS) return null;
  }
  return { status: "wait", retryAt: now + WAIT_MS };
}

/** After Graph finishes preparing the post, only a new reading for this request can authorize the final send.
 * The shared publisher lock keeps this a single in-flight handoff. A lost event, timeout or malformed file stops it. */
export async function finalDealPriceDeadline(draft: NormalDraft, dataDir: string, now: () => number): Promise<number | "changed" | null> {
  if (!draft.graphDispatch?.containerId || !draft.ownerReview || !draft.dealCandidate) return null;
  const nonce = crypto.randomUUID().replaceAll("-", ""), requestedAt = now();
  const answer = Promise.withResolvers<number | "changed" | null>();
  const inspect = async () => {
    const check = await readDealCoupangCheck(dataDir, draft.id);
    if (!check || check.contentHash !== draft.ownerReview!.contentHash) {
      answer.resolve(null);
      return;
    }
    if (check.result === "changed") { answer.resolve("changed"); return; }
    if (check.finalRequest !== nonce) return;
    const at = Date.parse(check.at), observed = now(), products = draft.dealCandidate!.products;
    const valid = check.result === "passed" && check.reasons.length === 0 && at >= requestedAt && at <= observed &&
      observed - at <= FINAL_PRICE_MAX_AGE_MS && observed - requestedAt < FINAL_PRICE_TIMEOUT_MS &&
      check.sources?.length === products.length && products.every((p, i) => check.sources?.[i] === `${p.productId}:coupang`);
    answer.resolve(valid ? at + FINAL_PRICE_MAX_AGE_MS : null);
  };
  const timer = setTimeout(() => answer.resolve(null), FINAL_PRICE_TIMEOUT_MS);
  let listener: ReturnType<typeof watch> | undefined;
  try {
    listener = watch(checkDir(dataDir), (_event, name) => {
      if (name === draft.id + ".json") void inspect().catch(() => answer.resolve(null));
    });
    listener.on("error", () => answer.resolve(null));
    await signalFinalPrice(draft, dataDir, nonce, requestedAt);
    await inspect();
    return await answer.promise;
  } catch { return null; } // no-excuse-ok: catch (missing confirmation always refuses before the publish request)
  finally { clearTimeout(timer); listener?.close(); }
}
