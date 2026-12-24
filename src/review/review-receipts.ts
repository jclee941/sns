import { isRecord as object, threadsId } from "../config/record";
import type { PhotoReceipt } from "../engagement/photo-receipt";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import type { PhotoDispatch } from "../engagement/photo-dispatch";
import { photoAssetMatches } from "../engagement/photo-asset";
import type { PhotoAssetVerification } from "../engagement/photo-asset";
import { graphPublished } from "../engagement/graph-photo";
import type { GraphObservation } from "../engagement/graph-photo";
import type { NormalDraft } from "../content/normal-posts";
import type { ReviewPublication } from "./review";

/** Verified publication evidence; `photo` keeps the adapter's receipt as the legacy `photoReceipt` field. */
export interface Receipt {
  readonly id: string;
  readonly permalink: string;
  readonly publishedAt: string;
  readonly photo?: (PhotoReceipt & { readonly assetVerification?: PhotoAssetVerification }) | GraphObservation;
}
export interface PhotoPublisherOptions {
  readonly sessionPath?: string;
  readonly cdpUrl: string;
  readonly username: string;
  readonly browserUserId: string;
  readonly caption: string;
  readonly imagePath: string;
  readonly imageSha256: string;
  readonly onDispatch?: (dispatch: PhotoDispatch) => Promise<void>;
}
export interface PhotoPublisherPort {
  prepare(): Promise<unknown>;
  submit(attemptedAt: number): Promise<unknown>;
  close(): Promise<void>;
}
export interface PhotoCheck {
  readonly owner: string;
  readonly browserUserId: string;
  readonly text: string;
  readonly attemptedAt: number;
  readonly wait: true;
  readonly providerId?: string;
  readonly permalink?: string;
}
export interface PhotoAdapter {
  readonly createPhotoPublisher: (options: PhotoPublisherOptions) => Promise<PhotoPublisherPort>;
  readonly observePhotoReceipt: (input: PhotoCheck) => Promise<unknown>;
}
export interface ReaderOptions {
  readonly sessionPath?: string;
  readonly cdpUrl: string;
  readonly loaderPath: string;
  readonly publication: ReviewPublication;
  readonly attemptedAt: number;
  readonly permalink?: string;
  readonly photoDispatch?: PhotoDispatch;
}
/** Read-only observation of the account's own original post; `read` never dispatches anything. */
export interface ReceiptReader { read(): Promise<unknown>; close(): Promise<void> }
export type ReaderFactory = (options: ReaderOptions) => Promise<ReceiptReader>;

export const permalinkPattern = (username: string): RegExp =>
  new RegExp(`^https://www\\.threads\\.com/@${username.replaceAll(".", "\\.")}/post/[\\w-]+$`);
const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * Text results are `{status:"published",id,permalink}` (owner/text/time are proven in-page by the adapter).
 * Public photo observations or page-provided hashes alone cannot identify the approved asset.
 * Require a configure-response binding or a separately computed exact canonical-image byte comparison.
 */
export function parseReceipt(publication: Pick<ReviewPublication, "account" | "kind" | "media">, result: unknown, attemptedAt: number, now: number, dispatch?: unknown, asset?: unknown): Receipt | null {
  if (!object(result)) return null;
  const { id, permalink, status, authorId, takenAt, imageUrl } = result;
  if (!threadsId(id) || typeof permalink !== "string" || !permalinkPattern(publication.account.username).test(permalink)) return null;
  const base = { id, permalink, publishedAt: iso(Math.max(now, attemptedAt)) };
  if (publication.kind === "text") return status === "published" ? base : null;
  if (publication.media === null) return null;
  const expected = { imageSha256: publication.media.sha256, authorId: publication.account.browserUserId, attemptedAt };
  const dispatched = photoDispatchMatches(dispatch, expected) && id === dispatch.postId && permalink === dispatch.permalink;
  const verifiedAsset = photoAssetMatches(asset, expected) && asset.observedAt <= now && id === asset.postId && permalink === asset.permalink;
  const { assetVerification: _untrustedAsset, ...observation } = result;
  return (dispatched || verifiedAsset) &&
    authorId === publication.account.browserUserId &&
    typeof takenAt === "number" && Number.isSafeInteger(takenAt) && takenAt >= attemptedAt - 1000 && takenAt <= now + 1000 &&
    typeof imageUrl === "string" && /^https:\/\/[^/]+\//.test(imageUrl)
    ? { ...base, photo: { ...observation, id, permalink, authorId, takenAt, imageUrl,
      ...(verifiedAsset ? { assetVerification: asset } : {}) } } : null;
}

/** Legacy publication fields only; ownerReview and the approval hash stay exactly as reserved. */
export const publishedDraft = (intent: NormalDraft, receipt: Receipt): NormalDraft => ({
  ...intent, status: "published", mainId: receipt.id, mainPermalink: receipt.permalink,
  mainPublishedAt: receipt.publishedAt, publishedAt: receipt.publishedAt,
  ...(receipt.photo === undefined ? {} : { photoReceipt: receipt.photo }),
});

/** First published store state is authoritative; it must still be the exact approved, verified receipt. */
export function cachedReceipt(draft: NormalDraft, publication: import("./card-auto-policy").GraphPublication): Receipt | null {
  const { mainId, mainPermalink, publishedAt, mainAttemptedAt, mainPublishedAt, ownerApprovalHash, photoReceipt } = draft;
  const times = [mainAttemptedAt, mainPublishedAt, publishedAt].map(value => (value === undefined ? Number.NaN : Date.parse(value)));
  if (draft.status !== "published" || !["browser", "web-api", "graph"].includes(draft.publishChannel ?? "") || !threadsId(mainId) || mainPermalink === undefined ||
    !permalinkPattern(publication.account.username).test(mainPermalink) || publishedAt === undefined ||
    !times.every(time => Number.isFinite(time)) || (times[1] ?? 0) < (times[0] ?? 0) ||
    ("autoPublish" in publication ? ownerApprovalHash !== undefined ||
      !("autoPublish" in draft) || JSON.stringify(draft.autoPublish) !== JSON.stringify(publication.autoPublish)
      : ownerApprovalHash !== publication.approvalHash)) return null;
  // A Graph receipt is bound by its reserved container/media record instead of a configure response or asset check.
  const graph = draft.publishChannel === "graph";
  if (graph && !(draft.images.length === (publication.slides?.length ?? (publication.media === null ? 0 : 1)) &&
    graphPublished(draft, {
      ...(publication.media === null ? { imageSha256: null, textContentHash: publication.contentHash }
        : { imageSha256: publication.media.sha256,
          ...(publication.slides === undefined ? {} : { imageSha256s: publication.slides.map(slide => slide.sha256) }) }),
      appUserId: publication.account.id, attemptedAt: times[0] ?? Number.NaN,
      username: publication.account.username, publishedAt: times[2] ?? Number.NaN }))) return null;
  if (!graph && publication.kind === "photo" && !(object(photoReceipt) && photoReceipt["id"] === mainId &&
    photoReceipt["permalink"] === mainPermalink && draft.images.length === (publication.slides?.length ?? 1) &&
    parseReceipt(publication, photoReceipt, times[0] ?? Number.NaN, times[2] ?? Number.NaN, draft.photoDispatch,
      "assetVerification" in photoReceipt ? photoReceipt.assetVerification : undefined) !== null)) return null;
  return { id: mainId, permalink: mainPermalink, publishedAt };
}
