import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import { atomicDealJson, DEAL_DISCLOSURE, DEAL_THEME, DealError, disclosureFirst, type DealCandidate, type DealProduct } from "../content/deal-source";
import { cleanDealName, dealDeliveryLabel, shortDealName } from "../content/deal-card";
import { dealDisplayOffer, dealUnitOffer } from "../content/deal-headline";
import type { NormalDraft } from "../content/normal-posts";
import type { createThreadsHttp } from "../integrations/threads-http";
import type { ThreadsHttpFailure } from "../integrations/threads-http";
import { cardAutoPublishOf, type CardAutoPublish } from "./card-auto-policy";
import { ownerReviewValid } from "./review";
import type { ReplyPin } from "../engagement/web-api-pin";
import { postReference } from "../engagement/web-api-contracts";
import { kstDayIndex } from "../config/kst";
import { storeOf, type ResolvedRuntime } from "./publish-runtime";

export type DealReplyOutcome = "published" | "uncertain" | "blocked";
/** Wording experiment (2026-11-29): the link-guidance line alternates by KST day so link clicks can be compared. */
const GUIDANCE = { a: "상품별 링크는 아래에 있어.", b: "아래 링크에서 바로 확인할 수 있어." } as const;
const SINGLE_GUIDANCE = { a: "바로 확인할 수 있는 링크야.", b: "아래 링크에서 지금 가격 확인해 봐." } as const;
export type DealReplyVariant = keyof typeof GUIDANCE;
export const dealReplyVariant = (ms: number): DealReplyVariant => kstDayIndex(ms) % 2 === 0 ? "a" : "b";
interface ReplyState {
  readonly version: 1;
  readonly draftId: string;
  readonly accountId: string;
  readonly contentHash: string;
  readonly approvalHash?: string;
  readonly autoPublish?: CardAutoPublish;
  readonly parentId: string;
  readonly text: string;
  readonly variant?: DealReplyVariant;
  readonly attemptedAt: number;
  readonly status: "reserved" | "published";
  readonly id?: string;
  readonly permalink?: string;
  readonly observedAt?: number;
  readonly pin?: {
    readonly status: "reserved" | "pinned" | "refused" | "unknown" | "deferred";
    readonly attemptedAt: number;
    readonly observedAt?: number;
    readonly reason?: string;
    readonly attempts?: number;
    readonly retryAt?: number;
    readonly lastCheckedAt?: number;
  };
}
export const dealReplyPath = (dataDir: string, id: string): string => join(dataDir, "deal-replies", `${id}.json`);

/** Independent of approval sidecars: only an already confirmed reply may enter settled pin recovery. */
export async function dealReplyPinQueue(runtime: ResolvedRuntime, now: number): Promise<readonly string[]> {
  if (runtime.persona !== "eunji") return [];
  const snapshot = await storeOf(runtime).read(), pending: string[] = [];
  const publishedAt = (draft: NormalDraft) => Date.parse(draft.mainPublishedAt ?? draft.publishedAt ?? "");
  for (const draft of snapshot.drafts.toSorted((a, b) => publishedAt(a) - publishedAt(b) || a.id.localeCompare(b.id))) {
    const at = publishedAt(draft);
    if (draft.persona !== "eunji" || draft.normalTheme !== "coupang-deal" || draft.status !== "published" ||
      !Number.isFinite(at) || at > now || now - at > 72 * 3_600_000) continue;
    let value: unknown;
    try { value = JSON.parse(await readFile(dealReplyPath(runtime.paths.dataDir, draft.id), "utf8")); }
    catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    // The existing reply recovery validates the full binding under the account lock before opening a pin client.
    if (object(value) && value["status"] === "published") {
      const pin = value["pin"];
      const exhausted = object(pin) && pinRetryExhausted({ attempts: Number(pin["attempts"]),
        reason: typeof pin["reason"] === "string" ? pin["reason"] : undefined });
      if (pin === undefined || object(pin) && (pin["status"] === "refused" && pin["reason"] === undefined ||
        pin["status"] === "deferred" && Number.isSafeInteger(pin["attempts"]) && Number(pin["attempts"]) >= 1 &&
        (!exhausted && Number.isSafeInteger(pin["retryAt"]) && Number(pin["retryAt"]) <= now ||
          exhausted && (pin["lastCheckedAt"] === undefined ||
            Number.isSafeInteger(pin["lastCheckedAt"]) && Number(pin["lastCheckedAt"]) <= now - 3_600_000))))
        pending.push(draft.id);
    }
    if (pending.length === 3) break;
  }
  return pending;
}

/** A Threads rate-limit wait (2026-11-25: a five-hour web identity wait) changed nothing, so it spends none of the five tries. */
const providerWait = (reason: string | undefined): boolean => reason === "rate_limited" || reason?.endsWith("_rate_limit") === true;
export const pinRetryExhausted = (pin: { readonly attempts?: number; readonly reason?: string }): boolean =>
  (pin.attempts ?? 0) >= 5 && !providerWait(pin.reason);
/** Older candidates keep the formatter they were offered with, including both historical wording experiments. */
function legacyDealReply(deal: DealCandidate, saved: Record<string, unknown> | undefined, now: () => number) {
  const compactText = [DEAL_DISCLOSURE, ...deal.products.map((product, index) =>
    `${index + 1}. ${product.name}\n${product.affiliateUrl}`)].join("\n");
  const savingBadge = (product: DealProduct): string => {
    const avg = product.priceHistory?.average;
    if (avg === undefined || avg <= product.salePrice) return "";
    const pct = Math.round((avg - product.salePrice) * 100 / avg);
    return pct > 0 ? ` (-${pct}%)` : "";
  };
  // Hold the link prompt constant while only the caption's first line is being tested.
  const variant: DealReplyVariant | undefined = saved === undefined ? (deal.headlineVariant ? "b" : dealReplyVariant(now()))
    : saved.variant === "a" || saved.variant === "b" ? saved.variant : undefined;
  const rows = deal.products.map(product => {
    const offer = dealUnitOffer(product);
    return { product, short: shortDealName(product), clean: cleanDealName(product),
      delivery: dealDeliveryLabel(product),
      verified: offer?.label, unitPrice: offer?.unitPrice, badge: savingBadge(product) };
  });
  const formatSingle = (name: "verified_clean" | "clean", showBadge: boolean, showUnit: boolean, showDelivery: boolean): string => {
    const row = rows[0]!;
    const label = name === "verified_clean" ? (row.verified ?? row.clean) : row.clean;
    const meta = [
      ...showUnit && row.unitPrice ? [row.unitPrice] : [],
      ...showDelivery && row.delivery ? [row.delivery] : [],
    ];
    return [
      DEAL_DISCLOSURE,
      "",
      ...variant === undefined ? [] : [SINGLE_GUIDANCE[variant], ""],
      `${label} · ${row.product.salePrice}원${meta.length > 0 ? ` (${meta.join(" · ")})` : ""}${showBadge ? row.badge : ""}`,
      row.product.affiliateUrl,
    ].join("\n");
  };
  const format = (name: "verified" | "verified_clean" | "clean" | "short", showBadge: boolean, showUnit: boolean): string =>
    [DEAL_DISCLOSURE, "", ...variant === undefined ? [] : [GUIDANCE[variant], ""],
      ...rows.flatMap((row, index) => [
        `${index + 1}. ${name === "verified_clean" ? (row.verified ?? row.clean) : name === "verified" ? (row.verified ?? row.short) : row[name]} · ${row.product.salePrice}원${showUnit && row.unitPrice ? ` (${row.unitPrice})` : ""}${showBadge ? row.badge : ""}`, row.product.affiliateUrl, "",
      ])].join("\n").trimEnd();
  // Keep the verified option before the optional savings badge when space is tight. Older receipts bind byte for byte.
  const multiFormats = [
    format("verified_clean", true, true), format("verified_clean", false, true),
    format("verified_clean", true, false), format("verified_clean", false, false),
    format("clean", true, true), format("clean", false, true),
    format("clean", true, false), format("clean", false, false),
    format("verified", true, false), format("verified", false, false),
    format("short", true, false), format("short", false, false),
  ];
  const formats = deal.headlineVariant !== undefined
    ? [format("verified", true, false), format("verified", false, false), format("short", true, false), format("short", false, false)]
    : rows.length === 1
      ? [
        formatSingle("verified_clean", true, true, true),
        formatSingle("verified_clean", false, true, true),
        formatSingle("verified_clean", true, true, false),
        formatSingle("verified_clean", false, true, false),
        formatSingle("clean", true, true, true),
        formatSingle("clean", false, true, true),
        formatSingle("clean", false, false, false),
        ...multiFormats,
      ]
      : multiFormats;
  const text = saved?.text === compactText ? compactText : formats.find(candidate => candidate === saved?.text)
    ?? formats.find(candidate => candidate.length <= 500);
  return { text, variant };
}

/** Resolve the exact carousel and validate any saved reply and pin before a reader or publisher uses them. */
async function readDealReply(draft: NormalDraft, dataDir: string, now: () => number) {
  const review = draft.ownerReview, deal = draft.dealCandidate, approval = review?.approval;
  const autoPublish = cardAutoPublishOf(draft);
  const authority = autoPublish?.grant === "SNS_DEAL_AUTO_PUBLISH" ? { autoPublish }
    : approval !== undefined && draft.ownerApprovalHash === approval.approvalHash ? { approvalHash: approval.approvalHash } : null;
  if (!ownerReviewValid(draft) || draft.normalTheme !== DEAL_THEME || !deal || !review || authority === null || draft.status !== "published" ||
    draft.publishChannel !== "graph" || draft.photoReceipt === undefined || !("source" in draft.photoReceipt) ||
    draft.photoReceipt.source !== "threads-graph" ||
    draft.photoReceipt.id !== draft.mainId || draft.graphDispatch?.mediaId !== draft.mainId || !draft.mainId) return null;
  const path = dealReplyPath(dataDir, draft.id);
  let saved: Record<string, unknown> | undefined;
  try {
    const record: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!object(record)) throw new DealError("invalid_deal_reply");
    saved = record;
  } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
  if (deal.pinnedReply !== undefined && saved?.variant !== undefined) throw new DealError("invalid_deal_reply");
  const { text, variant } = deal.pinnedReply !== undefined
    ? { text: deal.pinnedReply, variant: undefined } : legacyDealReply(deal, saved, now);
  if (text === undefined || text.length > 500 || !disclosureFirst(text)) return null;
  const binding = { version: 1 as const, draftId: draft.id, accountId: review.account.id,
    contentHash: review.contentHash, ...authority, parentId: draft.mainId, text, ...variant === undefined ? {} : { variant } };
  let previous: ReplyState | undefined;
  if (saved !== undefined) {
    const value = saved;
    if (Object.entries(binding).some(([key, expected]) => !isDeepStrictEqual(value[key], expected)) ||
      !Number.isSafeInteger(value.attemptedAt) || Number(value.attemptedAt) <= 0 ||
      !["reserved", "published"].includes(String(value.status)) ||
      value.id !== undefined && (typeof value.id !== "string" || !/^[1-9]\d{0,63}$/u.test(value.id)) ||
      value.status === "published" && (typeof value.id !== "string" || !/^[1-9]\d{0,63}$/u.test(value.id) ||
        typeof value.permalink !== "string" || !Number.isSafeInteger(value.observedAt) || Number(value.observedAt) < Number(value.attemptedAt)) ||
      value.pin !== undefined && (value.status !== "published" || !object(value.pin) ||
        !["reserved", "pinned", "refused", "unknown", "deferred"].includes(String(value.pin.status)) ||
        !Number.isSafeInteger(value.pin.attemptedAt) || Number(value.pin.attemptedAt) < Number(value.observedAt) ||
        value.pin.reason !== undefined && (typeof value.pin.reason !== "string" || !value.pin.reason.trim() || value.pin.reason.length > 256) ||
        value.pin.attempts !== undefined && (!Number.isSafeInteger(value.pin.attempts) ||
          Number(value.pin.attempts) < 1 || Number(value.pin.attempts) > 5) ||
        value.pin.status === "deferred" && (value.pin.reason === undefined || value.pin.attempts === undefined ||
          !Number.isSafeInteger(value.pin.retryAt) || Number(value.pin.retryAt) < Number(value.pin.attemptedAt) + 30 * 60_000) ||
        value.pin.observedAt !== undefined && (!Number.isSafeInteger(value.pin.observedAt) ||
          Number(value.pin.observedAt) < Number(value.pin.attemptedAt)) ||
        value.pin.lastCheckedAt !== undefined && (!Number.isSafeInteger(value.pin.lastCheckedAt) ||
          Number(value.pin.lastCheckedAt) < Number(value.pin.attemptedAt)) ||
        value.pin.status === "pinned" && value.pin.observedAt === undefined))
      throw new DealError("invalid_deal_reply");
    previous = value as unknown as ReplyState;
  }
  return { binding, previous, path, text, review };
}

/** The comment transport and Graph can use different numeric IDs for the same parent. Both return the canonical permalink. */
export async function incomingDealEvidence(drafts: readonly NormalDraft[], dataDir: string, parent: {
  readonly permalink: string; readonly accountId: string; readonly username: string; readonly now: () => number;
}) {
  const draft = drafts.find(item => item.normalTheme === DEAL_THEME && item.mainPermalink === parent.permalink &&
    item.photoReceipt !== undefined && "source" in item.photoReceipt && item.photoReceipt.source === "threads-graph" &&
    item.photoReceipt.permalink === parent.permalink && item.photoReceipt.username === parent.username &&
    item.persona === "eunji" && item.ownerReview?.account.namespace === "app" && item.ownerReview.account.id === parent.accountId &&
    item.ownerReview.account.username === parent.username);
  if (draft === undefined) return undefined;
  try {
    const receipt = await readDealReply(draft, dataDir, parent.now);
    if (!receipt || !draft.dealCandidate) return undefined;
    return { pinned: receipt.previous?.pin?.status === "pinned",
      postedOffers: draft.dealCandidate.products.map(product => {
        const offer = draft.dealCandidate?.pinnedReply === undefined ? dealUnitOffer(product) : dealDisplayOffer(product);
        const delivery = dealDeliveryLabel(product);
        const verifiedOption = product.optionName ?? offer?.label;
        return {
          name: product.name,
          ...(verifiedOption === undefined ? {} : { verifiedOption }),
          ...(delivery === undefined ? {} : { delivery }),
          ...(offer === undefined ? {} : { unitPrice: offer.unitPrice }),
          listedPriceWon: product.salePrice, observedAt: product.observedAt,
        };
      }),
      allTimeLow: draft.dealCandidate.products.every(product =>
        product.priceHistory !== undefined && product.salePrice <= product.priceHistory.lowest) };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof DealError)) throw error;
    return undefined;
  }
}

/** Caller holds the account store lock. Only a stored exact carousel receipt authorizes the one reply. */
export async function publishDealReply(draft: NormalDraft, dataDir: string,
  http: Pick<ReturnType<typeof createThreadsHttp>, "replyText" | "post">, now: () => number,
  onFailure?: (failure: ThreadsHttpFailure) => Promise<void>,
  openPin?: () => Promise<ReplyPin | null>): Promise<DealReplyOutcome> {
  const receipt = await readDealReply(draft, dataDir, now);
  if (!receipt) return "blocked";
  const { binding, previous, path, text, review } = receipt;
  async function pinPublished(state: ReplyState): Promise<DealReplyOutcome> {
    // Only positively unsent/no-effect attempts may retry. Uncertain saved intents remain readback-only.
    const saved = state.pin;
    const log = (pin: NonNullable<ReplyState["pin"]>, exhausted = false) => console.log(JSON.stringify({
      event: "deal_reply_pin_outcome", draftId: draft.id, pin: pin.status, reason: pin.reason ?? null,
      ...(exhausted ? { exhausted: true, attempts: pin.attempts } : {}),
    }));
    const exhausted = saved?.status === "deferred" && pinRetryExhausted(saved);
    if (openPin === undefined || saved?.status === "pinned" ||
      saved?.status === "refused" && saved.reason !== undefined ||
      saved?.status === "deferred" && (exhausted
        ? saved.lastCheckedAt !== undefined && now() - saved.lastCheckedAt < 3_600_000
        : saved.retryAt! > now())) return "published";
    try {
      if (exhausted) {
        state = { ...state, pin: { ...saved, lastCheckedAt: now() } };
        await atomicDealJson(path, state);
      }
      const pin = await openPin();
      // The web client addresses the reply by its media PK (encoded in the permalink), not the Graph reply id.
      const webId = state.permalink === undefined ? undefined : postReference(state.permalink)?.mediaId;
      if (pin === null || webId === undefined) {
        if (exhausted) log(state.pin!, true);
        return "published";
      }
      const pinned = await pin.pinnedToParent(webId);
      if (pinned === true) {
        const confirmed = { attemptedAt: saved?.attemptedAt ?? now(), status: "pinned" as const,
          observedAt: now(), reason: "readback_pinned" };
        await atomicDealJson(path, { ...state, pin: confirmed });
        log(confirmed);
        return "published";
      }
      if (exhausted) { log(state.pin!, true); return "published"; }
      if (saved?.status === "unknown" || saved?.status === "reserved") return "published";
      const attempts = saved?.status === "deferred" ? saved.attempts! + (providerWait(saved.reason) ? 0 : 1) : 1;
      const reserved: ReplyState = { ...state, pin: { attemptedAt: now(), status: "reserved", attempts } };
      await atomicDealJson(path, reserved);
      let outcome: NonNullable<ReplyState["pin"]> = { ...reserved.pin!, status: "unknown", reason: "pin_exception" };
      try {
        const result = await pin.pinReplyToParent(webId);
        if (result.status === "not_sent" || result.status === "no_effect") outcome = { ...reserved.pin!,
          status: "deferred", reason: result.reason, retryAt: Math.max(result.retryAt ?? 0, now() + 30 * 60_000) };
        else if (result.status === "known_refusal") outcome = { ...reserved.pin!, status: "refused", reason: result.reason };
        else outcome = { ...reserved.pin!, status: result.status === "known_success" ? "pinned" : "unknown",
          reason: result.status };
        if (outcome.status === "unknown" && await pin.pinnedToParent(webId) === true)
          outcome = { ...outcome, status: "pinned", reason: "readback_pinned" };
      } catch { /* The persisted reservation remains non-replayable even after an exception. */ }
      if (outcome.status === "pinned") outcome = { ...outcome, observedAt: now() };
      await atomicDealJson(path, { ...reserved, pin: outcome });
      log(outcome, outcome.status === "deferred" && pinRetryExhausted(outcome));
    } catch {
      if (exhausted) log(state.pin!, true);
      // Missing sessions, read failures and pin persistence never undo a published reply.
    }
    return "published";
  }
  if (previous?.status === "published") return pinPublished(previous);
  // Any saved attempt is terminal for writes, even if the process died before it could dispatch.
  if (previous?.id === undefined && previous !== undefined) return "uncertain";
  let state = previous;
  if (state === undefined) {
    state = { ...binding, attemptedAt: now(), status: "reserved" };
    await atomicDealJson(path, state);
    try {
      const result = await http.replyText({ text, replyTo: binding.parentId });
      if (result.status !== "ok") { await onFailure?.(result); return "uncertain"; }
      state = { ...state, id: result.value.id };
      await atomicDealJson(path, state);
    } catch { return "uncertain"; }
  }
  if (!state.id) return "uncertain";
  try {
    const observed = await http.post(state.id);
    if (observed.status !== "ok") { await onFailure?.(observed); return "uncertain"; }
    const post = observed.value, at = Date.parse(post.timestamp ?? "");
    if (post.id !== state.id || post.text !== text || post.username?.toLowerCase() !== review.account.username.toLowerCase() ||
      post.is_reply !== true || post.replied_to?.id !== binding.parentId || !post.permalink ||
      !Number.isFinite(at) || at < state.attemptedAt - 1000 || at > now() + 1000) return "uncertain";
    const url = new URL(post.permalink);
    if (url.protocol !== "https:" || !["www.threads.com", "www.threads.net"].includes(url.hostname) ||
      !url.pathname.startsWith(`/@${review.account.username}/post/`)) return "uncertain";
    const published: ReplyState = { ...state, status: "published", permalink: post.permalink, observedAt: now() };
    await atomicDealJson(path, published);
    return pinPublished(published);
  } catch { return "uncertain"; }
}
