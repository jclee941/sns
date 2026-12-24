import { isDeepStrictEqual } from "node:util";
import { cardCandidateExpired } from "../content/card-news-policy";
import { DEAL_THEME } from "../content/deal-source";
import { DAILY_LIFE_THEME } from "../content/draft-admission";
import type { NormalDraft } from "../content/normal-posts";
import { TEXT_STORY_THEME } from "../content/story-policy";
import { WEBTOON_THEME } from "../content/webtoon-policy";
import { isRecord as object } from "../config/record";
import {
  CONTENT_POLICIES, contentPolicyForGrant, contentPolicyForTheme,
  type AutoContentPolicy, type AutoPublishGrant,
} from "./content-policy";
import type { ReviewPublication, ReviewRuntime } from "./review-types";
import { sameReviewAccount } from "./review-types";
import { reviewRouteFor, sameRoute } from "./review-delivery";

/** A runtime grant, never a Telegram owner decision. The hash binds the approved preview content and account. */
export interface CardAutoPublish {
  readonly grant: AutoPublishGrant;
  readonly at: string;
  readonly contentHash: string;
  readonly requestId: string;
}
export type AutoCardDraft = NormalDraft & { readonly autoPublish: CardAutoPublish };
export type AutomaticCardPublication = Omit<ReviewPublication, "ownerMessage" | "approvalHash"> &
  { readonly autoPublish: CardAutoPublish };
export type GraphPublication = ReviewPublication | AutomaticCardPublication;

export function cardAutoPublishOf(draft: Readonly<Record<string, unknown>>): CardAutoPublish | undefined {
  const value = draft["autoPublish"];
  const policy = object(value) ? contentPolicyForGrant(value.grant) : undefined;
  if (!object(value) || policy === undefined || Object.keys(value).length !== 4 ||
    typeof value.at !== "string" || !Number.isFinite(Date.parse(value.at)) ||
    typeof value.contentHash !== "string" || !/^[0-9a-f]{64}$/.test(value.contentHash) ||
    typeof value.requestId !== "string" || !policy.grantRequestValid(value.requestId, Date.parse(value.at))) return undefined;
  return { grant: policy.grant, at: value.at, contentHash: value.contentHash, requestId: value.requestId };
}

/** Boundary validation also runs on store reads; an unknown or malformed marker never becomes a fresh candidate. */
export function cardAutoRecordValid(draft: Readonly<Record<string, unknown>>): boolean {
  if (draft["autoPublish"] === undefined) return true;
  const grant = cardAutoPublishOf(draft), review = draft["ownerReview"];
  const policy = grant === undefined ? undefined : contentPolicyForGrant(grant.grant);
  if (grant === undefined || policy === undefined || !object(review)) return false;
  const noSlides = policy.noSlides(draft);
  const requiresNullMedia = policy.requiresNullMedia(draft);
  const requestId = policy.requestIdFromRecord(draft);
  return draft["persona"] === "eunji" &&
    draft["normalTheme"] === policy.theme &&
    review["approval"] === undefined &&
    (policy.exactSlideCount === undefined || Array.isArray(review["slides"]) && review["slides"].length === policy.exactSlideCount) &&
    draft["ownerApprovalHash"] === undefined &&
    (!noSlides || review["slides"] === undefined &&
      (requiresNullMedia ? review["media"] === null : review["media"] === null || object(review["media"]))) &&
    review["contentHash"] === grant.contentHash && requestId === grant.requestId &&
    typeof draft["createdAt"] === "string" && Date.parse(grant.at) >= Date.parse(draft["createdAt"]) &&
    object(review["delivery"]) && review["delivery"]["state"] === "sent" &&
    Date.parse(grant.at) >= Date.parse(String(review["delivery"]["settledAt"])) &&
    (draft["status"] === "draft" || review["rejection"] === undefined && draft["publishChannel"] === "graph");
}

export function cardAutoTransitionAllowed(previous: NormalDraft | undefined, next: NormalDraft): boolean {
  const before = previous !== undefined && "autoPublish" in previous ? previous.autoPublish : undefined;
  const after = "autoPublish" in next ? next.autoPublish : undefined;
  if (before !== undefined) return isDeepStrictEqual(before, after);
  if (after === undefined) return true;
  return previous !== undefined && previous.status === "draft" && next.status === "draft" &&
    previous.ownerReview?.delivery?.state === "sent" && previous.ownerReview.approval === undefined &&
    previous.ownerReview.rejection === undefined && cardUnattempted(previous);
}

function cardUnattempted(draft: NormalDraft): boolean {
  return draft.status === "draft" && draft.publishChannel === undefined && draft.mainAttemptedAt === undefined &&
    draft.mainId === undefined && draft.mainPermalink === undefined && draft.mainPublishedAt === undefined &&
    draft.publishedAt === undefined && draft.ownerApprovalHash === undefined && draft.nativeSchedule === undefined &&
    draft.photoDispatch === undefined && draft.graphDispatch === undefined;
}

export function automaticThemeEligible(policy: AutoContentPolicy, draft: NormalDraft, runtime: ReviewRuntime, now: number): boolean {
  return draft.normalTheme === policy.theme && policy.eligibleRequest(draft, now) && automaticPreviewEligible(draft, runtime, now);
}
export const automaticCardEligible = (draft: NormalDraft, runtime: ReviewRuntime, now: number): boolean =>
  automaticThemeEligible(CONTENT_POLICIES["card-news"], draft, runtime, now);
export const automaticDealEligible = (draft: NormalDraft, runtime: ReviewRuntime, now: number): boolean =>
  automaticThemeEligible(CONTENT_POLICIES[DEAL_THEME], draft, runtime, now);
/** Only the current KST day's daily-life post, previewed in the card topic and still untouched. */
export const automaticDailyEligible = (draft: NormalDraft, runtime: ReviewRuntime, now: number): boolean =>
  automaticThemeEligible(CONTENT_POLICIES[DAILY_LIFE_THEME], draft, runtime, now);
export const automaticWebtoonEligible = (draft: NormalDraft, runtime: ReviewRuntime, now: number): boolean =>
  automaticThemeEligible(CONTENT_POLICIES[WEBTOON_THEME], draft, runtime, now);
export const automaticTextStoryEligible = (draft: NormalDraft, runtime: ReviewRuntime, now: number): boolean =>
  automaticThemeEligible(CONTENT_POLICIES[TEXT_STORY_THEME], draft, runtime, now);

function automaticPreviewEligible(draft: NormalDraft, runtime: ReviewRuntime, now: number): boolean {
  const review = draft.ownerReview, delivery = review?.delivery;
  const cardRoute = reviewRouteFor(runtime, true);
  const policy = contentPolicyForTheme(draft.normalTheme);
  if (policy === undefined) return false;
  const noSlides = policy.noSlides(draft as Readonly<Record<string, unknown>>);
  const requiresNullMedia = policy.requiresNullMedia(draft as Readonly<Record<string, unknown>>);
  return draft.persona === "eunji" && review !== undefined &&
    (noSlides ? review.slides === undefined && (!requiresNullMedia || review.media === null) : review.slides !== undefined) &&
    review.approval === undefined && review.rejection === undefined && delivery?.state === "sent" &&
    runtime.account.namespace === "app" && sameReviewAccount(review.account, runtime.account) &&
    cardRoute !== null && sameRoute(delivery, cardRoute) &&
    !cardCandidateExpired(draft, now) && cardUnattempted(draft);
}
