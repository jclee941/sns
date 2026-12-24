import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { kstDay } from "../config/kst";
import { DEAL_THEME, affiliateUrlValid, dealAutomaticRequest, dealCandidateValid, dealProductValid, isTextDealCandidate, type DealProduct } from "../content/deal-source";
import type { DealPriorityArm } from "../content/deal-priority";
import type { DealFormatArm } from "../content/deal-format-trial";
import type { StoredDraft } from "../content/draft-storage";
import { dealReplyPath } from "../review/deal-reply";
import { officialPermalink } from "../engagement/official-incoming";
import { isRecord as object, threadsId } from "../config/record";

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

interface PublishedDeal {
  readonly postId: string;
  readonly permalink: string;
  readonly publishedAt: number;
  readonly variant: unknown;
  readonly products: readonly DealProduct[];
  readonly pinned: readonly string[];
  readonly linkFirst: boolean;
  readonly priorityArm?: DealPriorityArm;
  readonly formatArm?: DealFormatArm;
  readonly pinProof?: string;
}

async function pinnedUrls(path: string, binding: { draftId: string; accountId: string; parentId: string; contentHash: string },
  capturedAt: number, expectedText?: string) {
  let value: unknown;
  try { value = JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (!object(value) || value.version !== 1 || value.status !== "published" || !threadsId(value.id) ||
    !count(value.observedAt) || !object(value.pin) || value.pin.status !== "pinned" || !count(value.pin.observedAt) ||
    value.pin.observedAt < value.observedAt || value.pin.observedAt > capturedAt || typeof value.text !== "string" ||
    expectedText !== undefined && (value.text !== expectedText || value.variant !== undefined) ||
    !Object.entries(binding).every(([key, expected]) => value[key] === expected)) return;
  // Recheck the exact receipt when reading historical observations without storing the affiliate URL or reply.
  const proof = createHash("sha256").update(JSON.stringify([binding, value.id, value.text, value.observedAt, value.pin.observedAt])).digest("hex");
  return { urls: value.text.split("\n").filter(affiliateUrlValid), proof };
}

/** Match pins to exact Graph publication receipts. Count URL reuse across the full history, even outside the reporting window. */
export async function publishedDealLinks(drafts: readonly StoredDraft[], dataDir: string, accountId: string,
  capturedAt: number, include: (publishedAt: number, variant: unknown) => boolean): Promise<PublishedDeal[]> {
  const posts: PublishedDeal[] = [], urls = new Map<string, number>(), ids = new Map<string, number>();
  for (const { value } of drafts) {
    if (!object(value) || value.status !== "published") continue;
    const review = value.ownerReview, candidate = value.dealCandidate, receipt = value.photoReceipt;
    if (object(review) && object(review.account) && (review.account.namespace !== "app" || review.account.id !== accountId)) continue;
    // Any other published use, including a deleted or pre-trial post or a secondary product, makes URL attribution ambiguous.
    if (object(candidate) && Array.isArray(candidate.products)) {
      for (const product of candidate.products) if (object(product) && affiliateUrlValid(product.affiliateUrl))
        urls.set(product.affiliateUrl, (urls.get(product.affiliateUrl) ?? 0) + 1);
    }
    if (Array.isArray(value.links)) {
      for (const link of value.links) if (affiliateUrlValid(link)) urls.set(link, (urls.get(link) ?? 0) + 1);
    }
    if (!threadsId(value.mainId)) continue;
    ids.set(value.mainId, (ids.get(value.mainId) ?? 0) + 1);
    const textDeal = object(candidate) && isTextDealCandidate(candidate);
    if (value.kind !== "normal" || value.normalTheme !== DEAL_THEME || value.persona !== "eunji" ||
      value.ownerDeleted !== undefined || value.publishChannel !== "graph" ||
      !object(review) || !object(review.account) || review.account.id !== accountId || review.account.namespace !== "app" ||
      !object(receipt) || receipt.source !== "threads-graph" || receipt.mediaType !== (textDeal ? "TEXT" : "CAROUSEL_ALBUM") ||
      receipt.username !== review.account.username || receipt.id !== value.mainId || receipt.permalink !== value.mainPermalink ||
      !object(value.graphDispatch) || value.graphDispatch.mediaId !== value.mainId || value.graphDispatch.appUserId !== accountId ||
      typeof receipt.username !== "string" || typeof receipt.permalink !== "string" ||
      officialPermalink({ id: value.mainId, username: receipt.username, permalink: receipt.permalink }) !== receipt.permalink ||
      !count(receipt.takenAt) || receipt.takenAt > 8.64e15 - 86_400_000 ||
      !object(candidate) || !include(receipt.takenAt, candidate.headlineVariant)) continue;
    const linkFirst = candidate.pinnedReply !== undefined || candidate.priorityArm !== undefined || candidate.formatArm !== undefined;
    const bound = linkFirst && dealCandidateValid(candidate) ? candidate : undefined;
    if (linkFirst && !bound) continue;
    const products: readonly DealProduct[] = bound?.products ?? (Array.isArray(candidate.products) && candidate.products.every(dealProductValid)
      ? candidate.products : []);
    const pin = products.length > 0 && typeof value.id === "string" && /^[\w-]+$/u.test(value.id) &&
      typeof review.contentHash === "string" && /^[a-f0-9]{64}$/u.test(review.contentHash)
      ? await pinnedUrls(dealReplyPath(dataDir, value.id), { draftId: value.id, accountId,
        contentHash: review.contentHash, parentId: value.mainId }, capturedAt, bound?.pinnedReply) : undefined;
    const autoTrialPin = pin && dealAutomaticRequest(bound?.requestId, kstDay(receipt.takenAt));
    posts.push({ postId: value.mainId, permalink: receipt.permalink, publishedAt: receipt.takenAt,
      linkFirst,
      ...(autoTrialPin && bound?.priorityArm ? { priorityArm: bound.priorityArm, pinProof: pin.proof } : {}),
      ...(autoTrialPin && bound?.formatArm ? { formatArm: bound.formatArm, pinProof: pin.proof } : {}),
      variant: candidate.headlineVariant, products, pinned: pin?.urls ?? [] });
  }
  return posts.filter(post => ids.get(post.postId) === 1)
    .map(post => ({ ...post, pinned: post.pinned.filter(url => urls.get(url) === 1) }))
    .sort((a, b) => a.publishedAt - b.publishedAt);
}
