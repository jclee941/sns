import { ReviewError, sameReviewAccount } from "./review-types";
import type { ReviewRoute, ReviewAccount, ReviewMedia, OwnerCallback, OwnerMessage, ReviewDelivery, ReviewSelection, ReviewApproval, ReviewRejection, OwnerReview, ReviewRuntime, ApprovalRefusal, ApprovalCheck, ReviewCandidateInput, OwnerSelection, DeliveryAttempt, DeliverySettlement } from "./review-types";
export * from "./review-types";
export { reviewBacklog, offerableReviewCandidates } from "./review-backlog";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, normalize, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import type { NormalDraft } from "../content/normal-posts";
import { currentPhotoGeneration } from "../content/photo-provenance";
import { TEXT_STORY_THEME } from "../content/story-policy";
import { WEBTOON_PANEL_COUNT, WEBTOON_THEME } from "../content/webtoon-policy";
import { cardCandidateExpired, DAILY_LIFE_THEME } from "../content/card-news-policy";
import { DEAL_THEME, dealCandidateValid, dealSlideCount, dealSlideCountValid, isTextDealCandidate, type DealCandidate } from "../content/deal-source";
import type { BrowserAccountBinding, PersonaId } from "../config/personas";
import { NORMAL_STYLE } from "../content/writer";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import { graphDispatchAdvances, graphDispatchMatches } from "../engagement/graph-photo";
import { adoptedReview, deliveryAdvances, deliveryHistoryValid, isDelivery, isSentDelivery, reviewRouteFor, same, sameRoute, instant, thread } from "./review-delivery";
import { isSlackChannelId, isSlackTs } from "./slack-format";
import { cardAutoPublishOf, cardAutoRecordValid, cardAutoTransitionAllowed } from "./card-auto-policy";
import { kstDay } from "../config/kst";

const HEX = /^[0-9a-f]{64}$/, NUMERIC = /^[1-9]\d{0,63}$/;
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const hex = (value: unknown): value is string => typeof value === "string" && HEX.test(value);
const afterOffer = (message: OwnerMessage, delivery: ReviewDelivery): boolean =>
  Date.parse(message.at) + 1000 >= Date.parse(delivery.startedAt);
const accountKey = (a: ReviewAccount): readonly unknown[] => [a.namespace, a.id, a.username, a.browserUserId];
const mediaKey = (m: ReviewMedia): readonly unknown[] => [m.path, m.sha256, m.mimeType, m.referenceSha256];
const messageKey = (m: OwnerMessage): readonly unknown[] => [m.source, m.reference, m.text, m.at, m.userId, m.chatId, m.threadId ?? null,
  ...(m.callback === undefined ? [] : [[m.callback.queryId, m.callback.previewMessageId]])];
const isCallback = (v: unknown, slack: boolean): v is OwnerCallback => object(v) && typeof v.queryId === "string" &&
  (slack ? /^[\w.-]{1,128}$/.test(v.queryId) : /^[\w-]{1,128}$/.test(v.queryId)) &&
  (slack ? isSlackTs(v.previewMessageId) : typeof v.previewMessageId === "number" && Number.isSafeInteger(v.previewMessageId) && v.previewMessageId > 0);
/** A button decision belongs only to the exact preview message whose delivery was recorded as sent. */
const pressedOn = (m: OwnerMessage, d: ReviewDelivery | undefined): boolean =>
  m.callback === undefined || (d?.state === "sent" && d.messageId === m.callback.previewMessageId);
const rejectionKey = (r: ReviewRejection): readonly unknown[] => [r.contentHash, messageKey(r.ownerMessage)];
const selectionKey = (s: ReviewSelection): readonly unknown[] =>
  [s.candidateId, s.persona, s.kind, s.main, s.contentHash, s.mediaSha256, accountKey(s.account)];
const approvalHash = (s: ReviewSelection): string => sha256(JSON.stringify(["sns-review-approval-v1", selectionKey(s), messageKey(s.ownerMessage)]));
const withRoute = (route: ReviewRoute): ReviewRoute => route.threadId === undefined ? { chatId: route.chatId } : { chatId: route.chatId, threadId: route.threadId };
const cleanMessage = (m: OwnerMessage): OwnerMessage => ({ source: m.source, reference: m.reference, text: m.text, at: m.at, userId: m.userId,
  ...withRoute(m), ...(m.callback === undefined ? {} : { callback: { queryId: m.callback.queryId, previewMessageId: m.callback.previewMessageId } }) });

/** Immutable identity of what the owner sees: persona, exact text, account binding and image bytes. */
export function reviewContentHash(basis: {
  readonly persona: PersonaId; readonly main: string; readonly account: ReviewAccount; readonly imageSha256: string | null;
  readonly imageSha256s?: readonly string[];
  readonly dealCandidate?: DealCandidate;
}): string {
  return sha256(JSON.stringify(["sns-review-content-v1", basis.persona, basis.main, accountKey(basis.account), basis.imageSha256,
    ...(basis.imageSha256s === undefined ? [] : [["card-news-v1", ...basis.imageSha256s]]),
    ...(basis.dealCandidate === undefined ? [] : [["deal-v1", basis.dealCandidate]])]));
}
function reviewId(persona: PersonaId, createdAt: string, contentHash: string): string {
  const kst = kstDay(Date.parse(createdAt));
  return "review-" + persona + "-" + kst + "-" + contentHash.slice(0, 12);
}

function isAccount(v: unknown): v is ReviewAccount {
  return object(v) && (v.namespace === "app" || v.namespace === "browser") && typeof v.id === "string" && NUMERIC.test(v.id) &&
    typeof v.browserUserId === "string" && NUMERIC.test(v.browserUserId) &&
    (v.namespace !== "browser" || v.id === v.browserUserId) &&
    typeof v.username === "string" && /^[a-z0-9._]{1,30}$/.test(v.username);
}
function isMedia(v: unknown): v is ReviewMedia {
  return object(v) && typeof v.path === "string" && isAbsolute(v.path) && normalize(v.path) === v.path && hex(v.sha256) &&
    (v.mimeType === "image/png" || v.mimeType === "image/jpeg") &&
    Array.isArray(v.referenceSha256) && v.referenceSha256.every(hex);
}
function isMessage(v: unknown): v is OwnerMessage {
  if (!object(v) || !text(v.reference) || !text(v.text) || !instant(v.at) || !text(v.userId) || !text(v.chatId)) return false;
  const slack = isSlackChannelId(v.chatId);
  const sourceOk = slack ? v.source === "slack-owner" : v.source === "telegram-owner";
  const threadOk = slack ? v.threadId === undefined : thread(v.threadId);
  return sourceOk && threadOk && (v.callback === undefined || isCallback(v.callback, slack));
}
function isSelection(v: unknown): v is ReviewSelection {
  return object(v) && text(v.candidateId) && (v.persona === "eunji" || v.persona === "jieun") && (v.kind === "text" || v.kind === "photo") &&
    typeof v.main === "string" && hex(v.contentHash) && (v.mediaSha256 === null || hex(v.mediaSha256)) && isAccount(v.account) && isMessage(v.ownerMessage);
}
function isApproval(v: unknown): v is ReviewApproval {
  return object(v) && v.version === 1 && hex(v.approvalHash) && isSelection(v.selection) && approvalHash(v.selection) === v.approvalHash;
}
function isReview(v: unknown): v is OwnerReview {
  return object(v) && v.version === 1 && (v.kind === "text" || v.kind === "photo") && hex(v.contentHash) && isAccount(v.account) &&
    (v.media === null ? v.kind === "text" : v.kind === "photo" && isMedia(v.media)) &&
    (v.slides === undefined || Array.isArray(v.slides) && v.slides.length >= dealSlideCount(1) && v.slides.length <= 7 &&
      v.slides.every(isMedia) && same(v.media, v.slides[0]) && new Set(v.slides.map(slide => slide.sha256)).size === v.slides.length) &&
    (v.delivery === undefined || isDelivery(v.delivery)) &&
    (v.deliveryHistory === undefined || (Array.isArray(v.deliveryHistory) && v.deliveryHistory.length > 0 && v.deliveryHistory.every(isSentDelivery))) &&
    (v.approval === undefined || isApproval(v.approval)) &&
    (v.rejection === undefined || (object(v.rejection) && hex(v.rejection.contentHash) && isMessage(v.rejection.ownerMessage)));
}

/** Boundary check for a stored draft; drafts without ownerReview are untouched legacy records. */
export function ownerReviewValid(value: Readonly<Record<string, unknown>>): boolean {
  if (!cardAutoRecordValid(value)) return false;
  const review = value.ownerReview;
  if (review === undefined) return true;
  const { id, persona, main, createdAt, status, images } = value;
  if (!isReview(review) || typeof id !== "string" || typeof main !== "string" || !main.trim() || !instant(createdAt) ||
    value.kind !== "normal" || value.reply !== "" || !Array.isArray(value.links) || value.links.length !== 0 ||
    (persona !== "eunji" && persona !== "jieun") || !Array.isArray(images)) return false;
  const textDeal = value.normalTheme === DEAL_THEME && isTextDealCandidate(value.dealCandidate);
  if (!reviewSlideCountValid(value.normalTheme, review.slides?.length, value.dealCandidate) || review.slides !== undefined && persona !== "eunji" ||
    textDeal && (review.media !== null || persona !== "eunji")) return false;
  if ((value.normalTheme === WEBTOON_THEME || value.normalTheme === TEXT_STORY_THEME || textDeal) &&
    (review.approval !== undefined || value.ownerApprovalHash !== undefined)) return false;
  if (value.normalTheme === DEAL_THEME && !dealCandidateValid(value.dealCandidate)) return false;
  if ((review.slides !== undefined || textDeal) && (value.photoDispatch !== undefined || value.nativeSchedule !== undefined ||
    status !== "draft" && value.publishChannel !== "graph")) return false;
  const hash = reviewContentHash({ persona, main, account: review.account, imageSha256: review.media?.sha256 ?? null,
    ...(review.slides === undefined ? {} : { imageSha256s: review.slides.map(slide => slide.sha256) }),
    ...(value.normalTheme === DEAL_THEME && dealCandidateValid(value.dealCandidate) ? { dealCandidate: value.dealCandidate } : {}) });
  const approval = review.approval, delivery = review.delivery;
  if (review.slides !== undefined && approval !== undefined &&
    (approval.selection.ownerMessage.callback === undefined || delivery?.state !== "sent")) return false;
  if (!deliveryHistoryValid(review, hash)) return false;
  return review.contentHash === hash && id === reviewId(persona, createdAt, hash) &&
    (value.photoDispatch === undefined || (status !== "draft" && review.media !== null &&
      photoDispatchMatches(value.photoDispatch, { imageSha256: review.media.sha256,
        authorId: review.account.browserUserId, attemptedAt: Date.parse(String(value.mainAttemptedAt ?? "")) }))) &&
    (value.graphDispatch === undefined || (status !== "draft" && value.publishChannel === "graph" &&
      (review.media !== null || value.normalTheme === DAILY_LIFE_THEME || value.normalTheme === TEXT_STORY_THEME || textDeal) && graphDispatchMatches(value.graphDispatch, {
        ...(review.media === null ? { imageSha256: null, textContentHash: hash } : { imageSha256: review.media.sha256,
          ...(review.slides === undefined ? {} : { imageSha256s: review.slides.map(slide => slide.sha256) }) }),
        appUserId: review.account.id,
        attemptedAt: Date.parse(String(value.mainAttemptedAt ?? "")) }))) &&
    (delivery === undefined || delivery.contentHash === hash) &&
    (review.rejection === undefined || (review.rejection.contentHash === hash && approval === undefined && delivery !== undefined &&
      sameRoute(delivery, review.rejection.ownerMessage) && afterOffer(review.rejection.ownerMessage, delivery) &&
      pressedOn(review.rejection.ownerMessage, delivery))) &&
    (approval === undefined || (delivery !== undefined && afterOffer(approval.selection.ownerMessage, delivery) &&
      sameRoute(delivery, approval.selection.ownerMessage) && pressedOn(approval.selection.ownerMessage, delivery) &&
      same(selectionKey(approval.selection), [id, persona, review.kind, main, hash, review.media?.sha256 ?? null, accountKey(review.account)]))) &&
    (status === "draft" ? images.length === 0 : (approval !== undefined || cardAutoPublishOf(value) !== undefined) &&
      images.length === (review.slides?.length ?? (review.kind === "photo" ? 1 : 0)));
}

const authoredKey = (d: NormalDraft, r: OwnerReview): string => JSON.stringify([
  d.id, d.createdAt, d.persona, d.main, d.kind, d.normalStyle, d.normalTheme, r.version, r.kind, r.contentHash, accountKey(r.account),
  r.media === null ? null : mediaKey(r.media),
  ...(r.slides === undefined ? [] : [r.slides.map(mediaKey), d.topic]),
  ...(d.normalTheme === TEXT_STORY_THEME && d.topic !== undefined ? [d.topic] : []),
  ...(d.cardCandidate === undefined ? [] : [d.cardCandidate]),
  ...(d.dealCandidate === undefined ? [] : [d.dealCandidate]),
  ...(d.dailyLifeDetailId === undefined ? [] : [d.dailyLifeDetailId]),
  ...(d.webtoonProvenance === undefined ? [] : [d.webtoonProvenance]),
]);

/** Store-enforced monotonicity: authored data fixed, delivery/approval/rejection only advance, images stage once. */
export function reviewTransitionAllowed(previous: NormalDraft | undefined, next: NormalDraft): boolean {
  if (!cardAutoTransitionAllowed(previous, next)) return false;
  const after = next.ownerReview;
  if (previous === undefined) {
    return after === undefined || (next.status === "draft" && after.delivery === undefined && after.deliveryHistory === undefined &&
      after.approval === undefined && after.rejection === undefined);
  }
  const before = previous.ownerReview;
  if (before === undefined) return after === undefined;
  if (after === undefined || authoredKey(previous, before) !== authoredKey(next, after)) return false;
  if (!isDeepStrictEqual(before.deliveryHistory, after.deliveryHistory)) {
    const adopted = ownerReviewValid(previous) ? adoptedReview(previous, after.delivery) : null;
    return adopted !== null && isDeepStrictEqual(withReview(previous, adopted), next);
  }
  const evidence = (d: NormalDraft): readonly unknown[] => [d.publishChannel, d.mainAttemptedAt, d.ownerApprovalHash,
    d.mainId, d.mainPermalink, d.mainPublishedAt, d.publishedAt, d.photoReceipt, d.graphDispatch];
  if (previous.status === "published" && (next.status !== "published" || !same(evidence(previous), evidence(next)))) return false;
  if (previous.status !== "draft" && (next.publishChannel !== previous.publishChannel ||
    next.mainAttemptedAt !== previous.mainAttemptedAt || next.ownerApprovalHash !== previous.ownerApprovalHash)) return false;
  if (previous.photoDispatch !== undefined && !same(previous.photoDispatch, next.photoDispatch)) return false;
  if (!graphDispatchAdvances(previous, next)) return false;
  return deliveryAdvances(before.delivery, after.delivery) &&
    (before.approval === undefined
      ? after.approval === undefined || (before.delivery !== undefined && after.delivery?.state !== "rejected")
      : after.approval?.approvalHash === before.approval.approvalHash) &&
    (before.rejection === undefined || same(rejectionKey(before.rejection), after.rejection && rejectionKey(after.rejection))) &&
    (same(previous.images, next.images) || ((next.status === "publishing" || next.status === "scheduling") &&
      previous.images.length === 0 && next.images.length === (after.slides?.length ?? 1))) &&
    (previous.status === "draft" || next.status !== "draft");
}

function candidateOf(draft: NormalDraft): { readonly review: OwnerReview; readonly persona: PersonaId } | null {
  const review = draft.ownerReview, persona = draft.persona;
  return review !== undefined && persona !== undefined && ownerReviewValid(draft) ? { review, persona } : null;
}
const withReview = (draft: NormalDraft, ownerReview: OwnerReview): NormalDraft => ({ ...draft, ownerReview });
function insidePublicRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/** Builds a complete private candidate. Photos must already exist (hashed) outside the public media root. */
/** Carousels and daily-life posts are previewed, decided and reported in the card-news topic. */
export const cardTopicCandidate = (draft: Pick<NormalDraft, "normalTheme" | "ownerReview">): boolean =>
  draft.ownerReview?.slides !== undefined || draft.normalTheme === DAILY_LIFE_THEME ||
  draft.normalTheme === TEXT_STORY_THEME || draft.normalTheme === DEAL_THEME;
function reviewSlideCountValid(theme: unknown, count: number | undefined, dealCandidate?: unknown): boolean {
  switch (theme) {
    case WEBTOON_THEME: return count === WEBTOON_PANEL_COUNT;
    case "card-news": return count !== undefined && count >= 5 && count <= 7;
    case DEAL_THEME: return isTextDealCandidate(dealCandidate)
      ? count === undefined
      : count !== undefined && dealSlideCountValid(count);
    default: return count === undefined;
  }
}
export function createReviewCandidate(input: ReviewCandidateInput): NormalDraft {
  const { persona, main, account, media, slides, createdAt, publicMediaRoot, normalTheme, dealCandidate } = input;
  const textDeal = normalTheme === DEAL_THEME && isTextDealCandidate(dealCandidate);
  if (!isAccount(account) || !main.trim() || !instant(createdAt) || !isAbsolute(publicMediaRoot) ||
    (media !== null && (!isMedia(media) || insidePublicRoot(publicMediaRoot, media.path))) ||
    textDeal && (media !== null || persona !== "eunji")) throw new ReviewError("invalid_candidate");
  if (!reviewSlideCountValid(normalTheme, slides?.length, dealCandidate) || slides !== undefined && (persona !== "eunji" ||
    !same(media, slides[0]) || slides.some(slide => !isMedia(slide) || insidePublicRoot(publicMediaRoot, slide.path)) ||
    new Set(slides.map(slide => slide.sha256)).size !== slides.length) ||
    (normalTheme === DEAL_THEME ? !dealCandidateValid(dealCandidate) : dealCandidate !== undefined)) throw new ReviewError("invalid_candidate");
  const contentHash = reviewContentHash({ persona, main, account, imageSha256: media?.sha256 ?? null,
    ...(slides === undefined ? {} : { imageSha256s: slides.map(slide => slide.sha256) }),
    ...(dealCandidate === undefined ? {} : { dealCandidate }) });
  const review: OwnerReview = {
    version: 1, kind: media === null ? "text" : "photo", contentHash,
    account: { namespace: account.namespace, id: account.id, username: account.username, browserUserId: account.browserUserId },
    media: media === null ? null : { path: media.path, sha256: media.sha256, mimeType: media.mimeType, referenceSha256: [...media.referenceSha256] },
    ...(slides === undefined ? {} : { slides: slides.map(slide => ({ ...slide, referenceSha256: [...slide.referenceSha256] })) }),
  };
  return {
    id: reviewId(persona, createdAt, contentHash), createdAt, kind: "normal", persona, normalStyle: NORMAL_STYLE,
    ...(normalTheme === undefined ? {} : { normalTheme }), ...(dealCandidate === undefined ? {} : { dealCandidate }),
    main, reply: "", links: [], images: [], status: "draft", ownerReview: review,
  };
}
/** Runtime account binding as review account; an app account must name its browser user explicitly. */
export function reviewAccountFromBinding(binding: BrowserAccountBinding, browserUserId?: string): ReviewAccount {
  const browser = browserUserId ?? (binding.accountNamespace === "browser" ? binding.accountId : undefined);
  const account = { namespace: binding.accountNamespace, id: binding.accountId, username: binding.username, browserUserId: browser };
  if (!isAccount(account)) throw new ReviewError("invalid_candidate");
  return account;
}
/** Durable intent: save this record before the Telegram send, then settle it. Unknown outcomes are never resent. */
export function beginReviewDelivery(draft: NormalDraft, attempt: DeliveryAttempt): NormalDraft {
  const found = candidateOf(draft);
  if (found === null || draft.status !== "draft" || found.review.delivery !== undefined || found.review.approval !== undefined ||
    found.review.rejection !== undefined || !/^[\w-]+$/.test(attempt.attemptId) || !text(attempt.chatId) ||
    (isSlackChannelId(attempt.chatId) ? attempt.threadId !== undefined : !thread(attempt.threadId)) ||
    !instant(attempt.at)) throw new ReviewError("invalid_delivery");
  const delivery: ReviewDelivery = {
    attemptId: attempt.attemptId, contentHash: found.review.contentHash, ...withRoute(attempt), state: "sending", startedAt: attempt.at,
  };
  return withReview(draft, { ...found.review, delivery });
}
export function settleReviewDelivery(draft: NormalDraft, settlement: DeliverySettlement): NormalDraft {
  const found = candidateOf(draft), delivery = found?.review.delivery;
  if (found === null || delivery === undefined) throw new ReviewError("invalid_delivery");
  const next = {
    ...delivery, state: settlement.state, settledAt: settlement.at, ...(settlement.messageId === undefined ? {} : { messageId: settlement.messageId }),
  };
  if (delivery.state === next.state || !isDelivery(next) || !deliveryAdvances(delivery, next)) throw new ReviewError("invalid_delivery");
  return withReview(draft, { ...found.review, delivery: next });
}
/** Adopt an independently verified sent receipt; this records a route change, never an owner decision or a new send. */
export function adoptReviewDelivery(draft: NormalDraft, delivery: ReviewDelivery): NormalDraft {
  const review = ownerReviewValid(draft) ? adoptedReview(draft, delivery) : null;
  if (review === null) throw new ReviewError("invalid_delivery");
  return review === draft.ownerReview ? draft : withReview(draft, review);
}
function decide(draft: NormalDraft, selection: OwnerSelection) {
  const found = candidateOf(draft), delivery = found?.review.delivery;
  if (found === null || delivery === undefined || delivery.state === "rejected" || draft.status !== "draft" || !isMessage(selection.ownerMessage) ||
    selection.contentHash !== found.review.contentHash || !sameRoute(delivery, selection.ownerMessage) ||
    !afterOffer(selection.ownerMessage, delivery) || !pressedOn(selection.ownerMessage, delivery)) throw new ReviewError("invalid_selection");
  if (found.review.slides !== undefined && (delivery.state !== "sent" || selection.ownerMessage.callback === undefined))
    throw new ReviewError("invalid_selection");
  return { review: found.review, persona: found.persona, message: cleanMessage(selection.ownerMessage) };
}
/** Binds the one owner message to the exact candidate hash. Idempotent for the identical message; fails closed otherwise. */
export function approveReviewCandidate(draft: NormalDraft, selection: OwnerSelection): NormalDraft {
  if (draft.normalTheme === WEBTOON_THEME || draft.normalTheme === TEXT_STORY_THEME ||
    draft.normalTheme === DEAL_THEME && isTextDealCandidate(draft.dealCandidate)) throw new ReviewError("invalid_selection");
  const { review, persona, message } = decide(draft, selection);
  if (["card-news", DEAL_THEME].includes(draft.normalTheme ?? "") && cardCandidateExpired(draft, Date.parse(message.at)))
    throw new ReviewError("invalid_selection");
  const chosen: ReviewSelection = {
    candidateId: draft.id, persona, kind: review.kind, main: draft.main, contentHash: review.contentHash,
    mediaSha256: review.media?.sha256 ?? null, account: review.account, ownerMessage: message,
  };
  const approval: ReviewApproval = { version: 1, selection: chosen, approvalHash: approvalHash(chosen) };
  if (review.rejection !== undefined) throw new ReviewError("invalid_selection");
  if (review.approval !== undefined) {
    if (review.approval.approvalHash === approval.approvalHash) return draft;
    throw new ReviewError("invalid_selection");
  }
  return withReview(draft, { ...review, approval });
}
export function rejectReviewCandidate(draft: NormalDraft, selection: OwnerSelection): NormalDraft {
  const { review, message } = decide(draft, selection);
  const rejection: ReviewRejection = { contentHash: review.contentHash, ownerMessage: message };
  if (review.approval !== undefined) throw new ReviewError("invalid_selection");
  if (review.rejection !== undefined) {
    if (same(rejectionKey(review.rejection), rejectionKey(rejection))) return draft;
    throw new ReviewError("invalid_selection");
  }
  return withReview(draft, { ...review, rejection });
}

/** Publisher gate: fails closed, never throws, and yields the operational payload only for a fully bound approval. */
export function validateReviewAuthorization(draft: NormalDraft, runtime: ReviewRuntime): ApprovalCheck {
  const refuse = (reason: ApprovalRefusal): ApprovalCheck => ({ status: "refused", reason });
  if (draft.ownerReview === undefined) return refuse("not_review");
  const found = candidateOf(draft);
  if (found === null) return refuse("invalid_record");
  const { review, persona } = found, approval = review.approval, delivery = review.delivery;
  if (review.rejection !== undefined) return refuse("rejected");
  if (approval === undefined) return refuse("no_approval");
  if (delivery === undefined || delivery.state === "rejected") return refuse("no_offer");
  const message = approval.selection.ownerMessage;
  if (!runtime.ownerUserIds.includes(message.userId)) return refuse("owner");
  const card = cardTopicCandidate(draft);
  const route = reviewRouteFor(runtime, card);
  if (route === null || !sameRoute(message, route) || !sameRoute(delivery, route)) return refuse("route");
  if (!sameReviewAccount(review.account, runtime.account)) return refuse("account");
  return {
    status: "approved",
    publication: {
      draftId: draft.id, persona, kind: review.kind, main: draft.main, contentHash: review.contentHash,
      approvalHash: approval.approvalHash, account: review.account, media: review.media, ownerMessage: message,
      ...(review.slides === undefined ? {} : { slides: review.slides }),
    },
  };
}
/** A valid grant is not permission to repeat an existing publication attempt. */
export function validateApproval(draft: NormalDraft, runtime: ReviewRuntime): ApprovalCheck {
  const authority = validateReviewAuthorization(draft, runtime);
  if (authority.status === "approved" && !currentPhotoGeneration(draft)) return { status: "refused", reason: "invalid_record" };
  return authority.status === "approved" && draft.status !== "draft"
    ? { status: "refused", reason: "not_pending" } : authority;
}
/** True only when the private file still has the exact approved bytes; other read failures propagate. */
export async function verifyReviewMedia(media: ReviewMedia): Promise<boolean> {
  try { return sha256(await readFile(media.path)) === media.sha256; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
