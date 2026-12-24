import { kstDay } from "../config/kst";
import { isRecord as object } from "../config/record";
import {
  automaticPublishWait, cardAutoPublishEnabled, cardGrantedRequest, cardOwnerRequest, cardPublishLimit,
  DAILY_LIFE_THEME, dailyAutoPublishEnabled, dailyLifePublicationEnabled, dailyLifeRequest, dailyLifeRequestId,
} from "../content/card-news-policy";
import {
  dealAutoPublishEnabled, dealCardSpacing, dealDealSpacing, dealImmediate, dealPostingWindow, dealSlotPublishWait,
} from "../content/deal-publication-policy";
import { dealCarriedOver, dealGrantedRequest } from "../content/deal-slot-policy";
import { DEAL_THEME, isTextDealCandidate } from "../content/deal-source";
import { postingWindow } from "../content/draft-admission";
import type { NormalDraft } from "../content/normal-posts";
import { storyGrant, storyRequest, storyRequestId, TEXT_STORY_THEME } from "../content/story-policy";
import { WEBTOON_PANEL_COUNT, WEBTOON_THEME, webtoonGrant, webtoonRequest, webtoonRequestId } from "../content/webtoon-policy";
import type { PreviewGrants } from "./card-auto-preview";
import type { TelegramKind } from "./telegram-format";

export type AutoContentTheme = "card-news" | typeof DEAL_THEME | typeof DAILY_LIFE_THEME | typeof WEBTOON_THEME | typeof TEXT_STORY_THEME;
export type AutoPublishGrant =
  | "SNS_CARD_AUTO_PUBLISH"
  | "SNS_DEAL_AUTO_PUBLISH"
  | "SNS_DAILY_AUTO_PUBLISH"
  | "SNS_WEBTOON_AUTO_PUBLISH"
  | "SNS_TEXT_STORY_AUTO_PUBLISH";

type Env = Readonly<Record<string, string>>;
type Ambient = Readonly<Record<string, string | undefined>>;

export interface AutoContentPolicy {
  readonly theme: AutoContentTheme;
  readonly grant: AutoPublishGrant;
  readonly previewKey: keyof PreviewGrants;
  readonly noticeKind: TelegramKind;
  /** True when the candidate carries no slide carousel (either single photo or text-only). */
  readonly noSlides: (draft: Readonly<Record<string, unknown>>) => boolean;
  /** True when `ownerReview.media` must be null (text-only Graph publication). */
  readonly requiresNullMedia: (draft: Readonly<Record<string, unknown>>) => boolean;
  /** Exact required slide count when fixed (e.g. webtoon 4-panel). */
  readonly exactSlideCount?: number;
  /** True when Graph text-only execution and reconciliation accept `media === null`. */
  readonly allowsGraphText: (draft: NormalDraft) => boolean;
  /** Extracts the request identity from an untrusted raw draft record. */
  readonly requestIdFromRecord: (draft: Readonly<Record<string, unknown>>) => string | undefined;
  /** Extracts the request identity from a typed draft. */
  readonly requestIdOf: (draft: NormalDraft) => string | undefined;
  /** Validates a persisted `autoPublish.requestId` at `autoPublish.at`. */
  readonly grantRequestValid: (requestId: string, at: number) => boolean;
  /** Validates whether a draft's request identity is eligible at `now`. */
  readonly eligibleRequest: (draft: NormalDraft, now: number) => boolean;
  /** Whether the runtime file + ambient settings grant automatic publication for this theme. */
  readonly autoEnabled: (env: Env, ambient: Ambient) => boolean;
  /** Whether the theme's feature toggle allows generation/publication at all. */
  readonly featureEnabled: (env: Env, ambient: Ambient) => boolean;
  /** True when an operator/owner request bypasses posting window and spacing waits. */
  readonly isOwnerImmediate: (draft: NormalDraft, env: Env, now: number) => boolean;
  /** True when the current instant is inside the theme's posting window. */
  readonly postingWindowOpen: (now: number) => boolean;
  /** Earliest automatic publish instant when waiting inside the posting window, else null. */
  readonly publishWait: (draft: NormalDraft, now: number) => number | null;
  /** Cross-theme or same-theme spacing wait deadline during automatic Graph execution. */
  readonly executeSpacing: (drafts: readonly NormalDraft[], draft: NormalDraft, now: number, env: Env, ownerImmediate: boolean) => number | null;
  /** Cross-theme or same-theme spacing check in the read-only automatic queue scan. */
  readonly queueSpacingOk: (drafts: readonly NormalDraft[], draft: NormalDraft, now: number, env: Env, ownerImmediate: boolean) => boolean;
  /** Daily publication cap passed into `dailyPostGate` for automatic queue scans. */
  readonly queueDailyLimit: (env: Env) => number;
  /** Admission rule shared by `plan`, `gate`, and `executeGraphAutomaticCard` (returns `wait` or `refused`, else `null`). */
  readonly admissionStop: (draft: NormalDraft, env: Env, ambient: Ambient, now: number, markerGrant?: AutoPublishGrant, markerRequestId?: string) =>
    | { readonly status: "refused"; readonly reason: "not_pending" }
    | { readonly status: "wait"; readonly retryAt: number }
    | null;
}

const REFUSE_NOT_PENDING = { status: "refused", reason: "not_pending" } as const;
const waitUntil = (retryAt: number | null) => retryAt === null ? null : ({ status: "wait", retryAt } as const);

export const CONTENT_POLICIES: Readonly<Record<AutoContentTheme, AutoContentPolicy>> = {
  "card-news": {
    theme: "card-news",
    grant: "SNS_CARD_AUTO_PUBLISH",
    previewKey: "card",
    noticeKind: "카드뉴스",
    noSlides: () => false,
    requiresNullMedia: () => false,
    allowsGraphText: () => false,
    requestIdFromRecord: draft => object(draft["cardCandidate"]) && typeof draft["cardCandidate"]["requestId"] === "string"
      ? draft["cardCandidate"]["requestId"] : undefined,
    requestIdOf: draft => draft.cardCandidate?.requestId,
    grantRequestValid: (requestId, at) => cardGrantedRequest(requestId, at),
    eligibleRequest: (draft, now) => cardGrantedRequest(draft.cardCandidate?.requestId, now),
    autoEnabled: (env, ambient) => cardAutoPublishEnabled(env, ambient),
    featureEnabled: env => env["SNS_CARD_NEWS_ENABLED"] === "true",
    isOwnerImmediate: (draft, _env, now) => cardOwnerRequest(draft.cardCandidate?.requestId, now),
    postingWindowOpen: now => postingWindow(now) !== null,
    publishWait: (_draft, now) => automaticPublishWait("card", now),
    executeSpacing: (drafts, draft, now, env) => dealCardSpacing(drafts, draft, now, env),
    queueSpacingOk: (drafts, draft, now, env) => dealCardSpacing(drafts, draft, now, env) === null,
    queueDailyLimit: env => cardPublishLimit(env),
    admissionStop: (draft, env, ambient, now) => {
      if (env["SNS_CARD_NEWS_ENABLED"] !== "true") return REFUSE_NOT_PENDING;
      if ("autoPublish" in draft && (!cardAutoPublishEnabled(env, ambient) ||
        !cardGrantedRequest(draft.cardCandidate?.requestId, now))) return REFUSE_NOT_PENDING;
      if (env["SNS_CARD_AUTO_PUBLISH"] === "true" && postingWindow(now) === null &&
        !cardOwnerRequest(draft.cardCandidate?.requestId, now))
        return { status: "wait", retryAt: Date.parse(`${kstDay(now)}T17:00:00+09:00`) };
      return null;
    },
  },
  [DEAL_THEME]: {
    theme: DEAL_THEME,
    grant: "SNS_DEAL_AUTO_PUBLISH",
    previewKey: "deal",
    noticeKind: "특가",
    noSlides: draft => isTextDealCandidate(draft["dealCandidate"]),
    requiresNullMedia: draft => isTextDealCandidate(draft["dealCandidate"]),
    allowsGraphText: draft => isTextDealCandidate(draft.dealCandidate),
    requestIdFromRecord: draft => object(draft["dealCandidate"]) && typeof draft["dealCandidate"]["requestId"] === "string"
      ? draft["dealCandidate"]["requestId"] : undefined,
    requestIdOf: draft => draft.dealCandidate?.requestId,
    grantRequestValid: (requestId, at) => dealGrantedRequest(requestId, at),
    eligibleRequest: (draft, now) => dealGrantedRequest(draft.dealCandidate?.requestId, now) && !dealCarriedOver(draft),
    autoEnabled: (env, ambient) => dealAutoPublishEnabled(env, ambient),
    featureEnabled: (env, ambient) => env["SNS_DEAL_ENABLED"] === "true" && ambient["SNS_DEAL_ENABLED"] !== "false",
    isOwnerImmediate: (draft, env, now) => dealImmediate(draft, env, now),
    postingWindowOpen: now => dealPostingWindow(now) !== null,
    publishWait: (draft, now) => dealSlotPublishWait(draft.dealCandidate?.requestId, now),
    executeSpacing: (drafts, draft, now, env, owner) => {
      if (owner) return null;
      const cross = dealCardSpacing(drafts, draft, now, env);
      if (cross !== null) return cross;
      return dealDealSpacing(drafts, draft, now, env);
    },
    queueSpacingOk: (drafts, draft, now, env, owner) =>
      owner || (dealCardSpacing(drafts, draft, now, env) === null && dealDealSpacing(drafts, draft, now, env) === null),
    queueDailyLimit: env => cardPublishLimit(env),
    admissionStop: (draft, env, ambient, now) => {
      if (env["SNS_DEAL_ENABLED"] !== "true" || ambient["SNS_DEAL_ENABLED"] === "false" || draft.dealCandidate === undefined ||
        "autoPublish" in draft && (!dealAutoPublishEnabled(env, ambient) ||
          !dealGrantedRequest(draft.dealCandidate.requestId, now))) return REFUSE_NOT_PENDING;
      if (dealImmediate(draft, env, now) && dealAutoPublishEnabled(env, ambient)) return null;
      // Owner, 2026-11-17: "승인하면 바로 게시하게해". A deal the owner approved by button publishes at once;
      // automatic deals wait for the 12:00-01:00 KST window and their slot hour (12/16/20 KST).
      if (!("autoPublish" in draft)) return null;
      if (dealPostingWindow(now) === null) return { status: "wait", retryAt: Date.parse(`${kstDay(now)}T12:00:00+09:00`) };
      return waitUntil(dealSlotPublishWait(draft.dealCandidate.requestId, now));
    },
  },
  [DAILY_LIFE_THEME]: {
    theme: DAILY_LIFE_THEME,
    grant: "SNS_DAILY_AUTO_PUBLISH",
    previewKey: "daily",
    noticeKind: "일상글",
    noSlides: () => true,
    requiresNullMedia: () => false,
    allowsGraphText: () => true,
    requestIdFromRecord: draft => typeof draft["createdAt"] === "string" ? dailyLifeRequestId(draft["createdAt"]) : undefined,
    requestIdOf: draft => dailyLifeRequestId(draft.createdAt),
    grantRequestValid: (requestId, at) => dailyLifeRequest(requestId, at),
    eligibleRequest: (draft, now) => dailyLifeRequest(dailyLifeRequestId(draft.createdAt), now),
    autoEnabled: (env, ambient) => dailyAutoPublishEnabled(env, ambient),
    featureEnabled: (env, ambient) => dailyLifePublicationEnabled(env, ambient),
    isOwnerImmediate: () => false,
    postingWindowOpen: now => postingWindow(now) !== null,
    publishWait: (_draft, now) => automaticPublishWait("daily", now),
    executeSpacing: (drafts, draft, now, env) => dealCardSpacing(drafts, draft, now, env),
    queueSpacingOk: () => true,
    queueDailyLimit: () => 1,
    admissionStop: (draft, env, ambient, now) => {
      if (!dailyLifePublicationEnabled(env, ambient) ||
        "autoPublish" in draft && (!dailyAutoPublishEnabled(env, ambient) ||
          !dailyLifeRequest(dailyLifeRequestId(draft.createdAt), now))) return REFUSE_NOT_PENDING;
      return postingWindow(now) === null ? { status: "wait", retryAt: Date.parse(`${kstDay(now)}T17:00:00+09:00`) } : null;
    },
  },
  [WEBTOON_THEME]: {
    theme: WEBTOON_THEME,
    grant: "SNS_WEBTOON_AUTO_PUBLISH",
    previewKey: "webtoon",
    noticeKind: "웹툰",
    noSlides: () => false,
    requiresNullMedia: () => false,
    exactSlideCount: WEBTOON_PANEL_COUNT,
    allowsGraphText: () => false,
    requestIdFromRecord: draft => typeof draft["createdAt"] === "string" && Number.isFinite(Date.parse(draft["createdAt"]))
      ? webtoonRequestId(Date.parse(draft["createdAt"])) : undefined,
    requestIdOf: draft => webtoonRequestId(Date.parse(draft.createdAt)),
    grantRequestValid: (requestId, at) => webtoonRequest(requestId, at) && automaticPublishWait("webtoon", at) === null,
    eligibleRequest: (draft, now) => draft.ownerReview?.slides?.length === WEBTOON_PANEL_COUNT &&
      webtoonRequest(webtoonRequestId(Date.parse(draft.createdAt)), now),
    autoEnabled: (env, ambient) => webtoonGrant("SNS_WEBTOON_AUTO_PUBLISH", env, ambient),
    featureEnabled: (env, ambient) => webtoonGrant("SNS_WEBTOON_AUTO_PUBLISH", env, ambient),
    isOwnerImmediate: () => false,
    postingWindowOpen: now => postingWindow(now) !== null,
    publishWait: (_draft, now) => automaticPublishWait("webtoon", now),
    executeSpacing: () => null,
    queueSpacingOk: () => true,
    queueDailyLimit: () => 1,
    admissionStop: (_draft, env, ambient, now, markerGrant, markerRequestId) => {
      if (!webtoonGrant("SNS_WEBTOON_AUTO_PUBLISH", env, ambient) || postingWindow(now) === null ||
        markerGrant !== undefined && (markerGrant !== "SNS_WEBTOON_AUTO_PUBLISH" || !webtoonRequest(markerRequestId, now)))
        return REFUSE_NOT_PENDING;
      return waitUntil(automaticPublishWait("webtoon", now));
    },
  },
  [TEXT_STORY_THEME]: {
    theme: TEXT_STORY_THEME,
    grant: "SNS_TEXT_STORY_AUTO_PUBLISH",
    previewKey: "story",
    noticeKind: "썰",
    noSlides: () => true,
    requiresNullMedia: () => true,
    allowsGraphText: () => true,
    requestIdFromRecord: draft => typeof draft["createdAt"] === "string" && Number.isFinite(Date.parse(draft["createdAt"]))
      ? storyRequestId(Date.parse(draft["createdAt"])) : undefined,
    requestIdOf: draft => storyRequestId(Date.parse(draft.createdAt)),
    grantRequestValid: (requestId, at) => storyRequest(requestId, at) && automaticPublishWait("story", at) === null,
    eligibleRequest: (draft, now) => draft.ownerReview?.media === null && draft.ownerReview?.slides === undefined &&
      storyRequest(storyRequestId(Date.parse(draft.createdAt)), now),
    autoEnabled: (env, ambient) => storyGrant("SNS_TEXT_STORY_AUTO_PUBLISH", env, ambient),
    featureEnabled: (env, ambient) => storyGrant("SNS_TEXT_STORY_AUTO_PUBLISH", env, ambient),
    isOwnerImmediate: () => false,
    postingWindowOpen: now => postingWindow(now) !== null,
    publishWait: (_draft, now) => automaticPublishWait("story", now),
    executeSpacing: () => null,
    queueSpacingOk: () => true,
    queueDailyLimit: () => 1,
    admissionStop: (_draft, env, ambient, now, markerGrant, markerRequestId) => {
      if (!storyGrant("SNS_TEXT_STORY_AUTO_PUBLISH", env, ambient) || postingWindow(now) === null ||
        markerGrant !== undefined && (markerGrant !== "SNS_TEXT_STORY_AUTO_PUBLISH" || !storyRequest(markerRequestId, now)))
        return REFUSE_NOT_PENDING;
      return waitUntil(automaticPublishWait("story", now));
    },
  },
};

const POLICY_BY_GRANT: Readonly<Record<AutoPublishGrant, AutoContentPolicy>> = {
  SNS_CARD_AUTO_PUBLISH: CONTENT_POLICIES["card-news"],
  SNS_DEAL_AUTO_PUBLISH: CONTENT_POLICIES[DEAL_THEME],
  SNS_DAILY_AUTO_PUBLISH: CONTENT_POLICIES[DAILY_LIFE_THEME],
  SNS_WEBTOON_AUTO_PUBLISH: CONTENT_POLICIES[WEBTOON_THEME],
  SNS_TEXT_STORY_AUTO_PUBLISH: CONTENT_POLICIES[TEXT_STORY_THEME],
};

export function contentPolicyForTheme(theme: unknown): AutoContentPolicy | undefined {
  return typeof theme === "string" && Object.hasOwn(CONTENT_POLICIES, theme)
    ? CONTENT_POLICIES[theme as AutoContentTheme] : undefined;
}

export function contentPolicyForGrant(grant: unknown): AutoContentPolicy | undefined {
  return typeof grant === "string" && Object.hasOwn(POLICY_BY_GRANT, grant)
    ? POLICY_BY_GRANT[grant as AutoPublishGrant] : undefined;
}
