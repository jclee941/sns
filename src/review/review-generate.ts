import { chmod, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { duplicatesKnownText, NormalPostError } from "../content/normal-posts";
import type { createNormalPostStore, NormalDraft, NormalSnapshot } from "../content/normal-posts";
import type { PersonaId } from "../config/personas";
import { cardTopicCandidate, createReviewCandidate, beginReviewDelivery, reviewBacklog, settleReviewDelivery, verifyReviewMedia } from "./review";
import { contentPolicyForTheme } from "./content-policy";
import type { PreviewGrants } from "./card-auto-preview";
import type { DeliverySettlement, ReviewAccount, ReviewBacklog, ReviewKind, ReviewMedia, ReviewMessageId } from "./review";
import { sameReviewAccount } from "./review-types";
import { generatePrivateContent } from "./review-content";
import type { PrivateContentDeps, PrivateTextMode } from "./review-content";
import { REVIEW_PHOTO_SCENES, sha256Hex } from "../integrations/image-gen";
import type { ImageMime, PhotoReference, PhotoScene, PrivatePhoto } from "../integrations/image-gen";
import { hasCardDestination, sendReviewPreview, verifyPrivateReviewTarget } from "./review-telegram";
import type { ReviewPreview, ReviewSendResult, ReviewTargetConfig, ReviewTelegramFailure, ReviewTelegramTransport } from "./review-telegram";
import type { CardNews } from "../content/card-news";
import { CardNewsError } from "../content/card-news";
import { TrendsError } from "../content/card-news-trends";
import { CARD_CANDIDATE_TICK_MS, cardCandidateDay, cardCandidateExpired, cardCandidateLimit,
  cardGenerationGate, cardGrantedRequest, cardOwnerRequest, cardPublicationDay, DAILY_LIFE_THEME, dailyLifeRequest, dailyLifeRequestId,
  recentCardTopics, recentPublicDataUsed } from "../content/card-news-policy";
import type { PublicDataKind } from "../content/card-news-public-data";
import { dailyLifeGenerationGate, validDailyLifeCaption, type DailyLifePost } from "../content/daily-life";
import { WebtoonError, webtoonHistory, recentWebtoonTopics } from "../content/webtoon";
import type { WebtoonPost } from "../content/webtoon-generate";
import { WEBTOON_PANEL_COUNT, WEBTOON_THEME, isWebtoonDay, webtoonRequest, webtoonRequestId } from "../content/webtoon-policy";
import { TEXT_STORY_THEME, storyRequest, storyRequestId } from "../content/story-policy";
import { TextStoryError, textStoryHistory, validTextStory, type TextStoryPost } from "../content/text-story";
import { DEAL_CARD_PRODUCTS, DEAL_THEME, DealError, dealAutomaticRequest, dealAutomaticSlot, dealSlideCount, saveDealBatch, selectDealProducts }
  from "../content/deal-source";
import { dealFormatArm } from "../content/deal-format-trial";
import { dealCarriedOver, dealGenerationGate, dealGrantedRequest, dealOwnerRequest, dealPriceChangedIds, dealSlotPublishHour, readReplacementDealBatch }
  from "../content/deal-publication-policy";
import type { DealProduct } from "../content/deal-source";
import { dealTextCopy, linkFirstDealReply, type DealCard } from "../content/deal-card";
import { dealPreviewMain } from "./review-preview";
import { dealFailureDiagnostic, type DealFailureDiagnostic } from "./deal-failure";

export type ReviewStore = ReturnType<typeof createNormalPostStore>;
export const PUBLIC_MEDIA_ROOT = "/data/media";

/** Everything one review invocation owns; the store and Telegram route are fixed for the whole run. */
export interface ReviewContext {
  readonly persona: PersonaId;
  readonly account: ReviewAccount;
  readonly store: ReviewStore;
  readonly dataDir: string;
  readonly telegram: ReviewTargetConfig;
  readonly transport: ReviewTelegramTransport;
  readonly now: () => Date;
  readonly attemptId: () => string;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  /** Offer previews with approve/reject inline buttons bound to the candidate id and content hash. */
  readonly buttons?: boolean;
  /** Sanitized preview policy only; publication still requires the credentialed publisher's runtime grant. */
  readonly previewPlan?: () => Promise<Partial<PreviewGrants>>;
}
interface GenerateBase { readonly mode: PrivateTextMode; readonly backlog: number; readonly content: PrivateContentDeps }
export type GenerateRequest = (GenerateBase & ({ readonly kind: "text" } | { readonly kind: "photo"; readonly reference: PhotoReference; readonly scene?: PhotoScene }))
  | { readonly kind: "deal"; readonly backlog: number; readonly requestId?: string;
    readonly generate: (products: readonly DealProduct[], batchId: string, candidateAt: number,
      recentCaptions?: readonly string[]) => Promise<DealCard> }
  | { readonly kind: "card-news"; readonly backlog: number; readonly candidates?: string; readonly requestId?: string;
    /** The owner named the topic: a recently used one is allowed, every other admission rule still applies. */
    readonly ownerRequested?: boolean;
    readonly dataKind?: PublicDataKind;
    readonly generate: (previousTopics: readonly string[], used?: ReadonlySet<string>) => Promise<CardNews> }
  | { readonly kind: "daily-life"; readonly backlog: number; readonly generate: (snapshot: NormalSnapshot) => Promise<DailyLifePost> }
  | { readonly kind: "webtoon"; readonly backlog: number; readonly generate: (snapshot: NormalSnapshot) => Promise<WebtoonPost> }
  | { readonly kind: "text-story"; readonly backlog: number; readonly generate: (snapshot: NormalSnapshot) => Promise<TextStoryPost> };

export type RefusalReason = "not_found" | "persona_mismatch" | "account_mismatch" | "not_offerable" | "media_invalid" | "scheduled_preview_disabled";
export type OfferValue =
  | { readonly status: "offered"; readonly candidateId: string; readonly contentHash: string; readonly messageId: ReviewMessageId; readonly method: string;
      readonly candidate?: NormalDraft["cardCandidate"] }
  | { readonly status: "notification_rejected"; readonly candidateId: string; readonly failure: ReviewTelegramFailure }
  | { readonly status: "notification_uncertain"; readonly candidateId: string; readonly reason: string }
  | { readonly status: "telegram_unavailable"; readonly failure: ReviewTelegramFailure }
  | { readonly status: "refused"; readonly reason: RefusalReason }
  | { readonly status: "busy" };
/** Bounded machine detail for a failed card request: the failing step token, elapsed time and topic exclusions by reason token. */
export interface CardFailureDetail {
  readonly step: string;
  readonly elapsedMs?: number;
  readonly exclusions?: Readonly<Record<string, number>>;
}
export type GenerateValue =
  | OfferValue
  | { readonly status: "generated"; readonly candidateId: string; readonly kind: ReviewKind; readonly notification: OfferValue }
  | { readonly status: "no_action"; readonly reason: "backlog_full"; readonly backlog: ReviewBacklog }
  | { readonly status: "no_action"; readonly reason: "card_daily_generated" | "no_qualifying_topic" | "no_card_request" | "card_request_expired";
    readonly detail?: CardFailureDetail }
  | { readonly status: "no_action"; readonly reason: "deal_daily_generated" | "deal_source_unconfigured" | "deal_batch_stale" |
    "deal_batch_consumed" | "not_enough_historical_low" | "no_deal_request" | "daily_cap_reached" | "daily_life_generated" |
    "webtoon_generated" | "webtoon_off_day" | "text_story_generated" }
  | { readonly status: "generation_failed"; readonly kind: ReviewKind; readonly stage: string; readonly reason: string; readonly httpStatus?: number;
    readonly detail?: CardFailureDetail; readonly diagnostic?: DealFailureDiagnostic };

const BUSY = { status: "busy" } as const;

async function withLock<T>(store: ReviewStore, work: () => Promise<T>, waitMs = 0,
  sleep: (milliseconds: number) => Promise<void> = async milliseconds => { await Bun.sleep(milliseconds); }): Promise<T | typeof BUSY> {
  for (let waited = 0; !(await store.lock()); waited += 500) {
    if (waited >= waitMs) return BUSY;
    await sleep(500);
  }
  try { return await work(); } finally { await store.unlock(); }
}
const extension = (mime: ImageMime): string => mime === "image/png" ? "png" : "jpg";
/** Private asset location: keyed by image hash, never under the public media root. */
export const assetPath = (dataDir: string, sha256: string, mime: ImageMime): string =>
  join(dataDir, "review-assets", `${sha256}.${extension(mime)}`);

export async function writePrivateAsset(media: ReviewMedia, photo: Pick<PrivatePhoto, "bytes">): Promise<void> {
  if (sha256Hex(photo.bytes) !== media.sha256) throw new Error("asset hash mismatch");
  const parent = dirname(media.path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await chmod(parent, 0o700);
  try {
    const file = await open(media.path, "wx", 0o600);
    try { await file.writeFile(photo.bytes); await file.sync(); } finally { await file.close(); }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      await rm(media.path, { force: true });
      throw error;
    }
    if (sha256Hex(await Bun.file(media.path).bytes()) !== media.sha256) throw new Error("asset conflict");
  }
}

type Created = { readonly draft: NormalDraft } | { readonly stop: GenerateValue };
function generationError(stage: "deal" | "card-news" | "daily-life" | "webtoon" | "text-story", error: unknown): void {
  const bounded = (text: string, limit: number) => text.replace(/https?:\/\/\S+/giu, "[url]")
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|token|password|authorization|secret|cookie)\s*[:=]\s*)\S+/giu, "$1[redacted]")
    .replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, limit);
  console.error(JSON.stringify({ event: "generation_error", stage,
    name: bounded(error instanceof Error ? error.name : "NonError", 60),
    message: bounded(error instanceof Error ? error.message : typeof error === "string" ? error : "Non-Error value thrown", 200) }));
}
async function createDraft(ctx: ReviewContext, request: GenerateRequest): Promise<Created> {
  const snapshot = await withLock(ctx.store, () => ctx.store.read(), 60_000, ctx.sleep);
  if ("status" in snapshot) return { stop: snapshot };
  const backlog = reviewBacklog(snapshot, ctx.persona, request.backlog);
  if (request.kind === "webtoon") {
    if (ctx.persona !== "eunji" || !hasCardDestination(ctx.telegram) || ctx.account.namespace !== "app")
      return { stop: { status: "generation_failed", kind: "photo", stage: "config", reason: "persona_or_topic_mismatch" } };
    const startedAt = ctx.now().getTime();
    const day = webtoonRequestId(startedAt);
    const covered = (state: NormalSnapshot) => webtoonHistory(state).some(draft =>
      [draft.createdAt, draft.mainAttemptedAt, draft.publishedAt, draft.mainPublishedAt].some(at =>
        at !== undefined && webtoonRequestId(Date.parse(at)) === day));
    if (!isWebtoonDay(startedAt)) return { stop: { status: "no_action", reason: "webtoon_off_day" } };
    if (covered(snapshot)) return { stop: { status: "no_action", reason: "webtoon_generated" } };
    try {
      const post = await request.generate(snapshot);
      const result = await withLock<Created>(ctx.store, async () => {
        const current = await ctx.store.read();
        const now = ctx.now();
        if (webtoonRequestId(now.getTime()) !== day) return { stop: { status: "no_action", reason: "webtoon_off_day" } };
        if (covered(current)) return { stop: { status: "no_action", reason: "webtoon_generated" } };
        if (post.panels.length !== WEBTOON_PANEL_COUNT || duplicatesKnownText(current, post.caption) ||
          recentWebtoonTopics(webtoonHistory(current)).includes(post.topic)) throw new WebtoonError("invalid_carousel");
        const assets = post.panels.map(bytes => {
          const sha256 = sha256Hex(bytes);
          const media: ReviewMedia = { path: assetPath(ctx.dataDir, sha256, "image/png"), sha256,
            mimeType: "image/png", referenceSha256: [post.referenceSha256] };
          return { media, bytes };
        });
        const candidate = createReviewCandidate({ persona: ctx.persona, account: ctx.account, main: post.caption,
          media: assets[0]?.media ?? null, slides: assets.map(asset => asset.media), createdAt: now.toISOString(),
          publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: WEBTOON_THEME });
        for (const asset of assets) await writePrivateAsset(asset.media, asset);
        const draft: NormalDraft = { ...candidate, topic: post.topic, webtoonProvenance: { redditSourceIds: post.redditSourceIds } };
        await ctx.store.save(draft);
        return { draft };
      }, 60_000, ctx.sleep);
      return "status" in result ? { stop: result } : result;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      generationError("webtoon", error);
      return { stop: { status: "generation_failed", kind: "photo", stage: "webtoon",
        reason: error instanceof WebtoonError ? error.reason : "render_or_provider_failed" } };
    }
  }
  if (request.kind === "text-story") {
    if (ctx.persona !== "eunji" || !hasCardDestination(ctx.telegram) || ctx.account.namespace !== "app")
      return { stop: { status: "generation_failed", kind: "text", stage: "config", reason: "persona_or_topic_mismatch" } };
    const startedAt = ctx.now().getTime();
    const day = storyRequestId(startedAt);
    const covered = (state: NormalSnapshot) => textStoryHistory(state).some(draft =>
      [draft.createdAt, draft.mainAttemptedAt, draft.publishedAt, draft.mainPublishedAt].some(at =>
        at !== undefined && storyRequestId(Date.parse(at)) === day));
    if (covered(snapshot)) return { stop: { status: "no_action", reason: "text_story_generated" } };
    try {
      const post = await request.generate(snapshot);
      const result = await withLock<Created>(ctx.store, async () => {
        const current = await ctx.store.read();
        const now = ctx.now();
        if (storyRequestId(now.getTime()) !== day || covered(current))
          return { stop: { status: "no_action", reason: "text_story_generated" } };
        const main = validTextStory(post.main, current);
        const candidate = createReviewCandidate({ persona: ctx.persona, account: ctx.account, main,
          media: null, createdAt: now.toISOString(), publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: TEXT_STORY_THEME });
        const draft: NormalDraft = { ...candidate, topic: post.topic };
        await ctx.store.save(draft);
        return { draft };
      }, 60_000, ctx.sleep);
      return "status" in result ? { stop: result } : result;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      generationError("text-story", error);
      return { stop: { status: "generation_failed", kind: "text", stage: "text-story",
        reason: error instanceof TextStoryError ? error.reason : "render_or_provider_failed" } };
    }
  }
  if (request.kind === "deal") {
    if (ctx.persona !== "eunji" || !hasCardDestination(ctx.telegram))
      return { stop: { status: "generation_failed", kind: "photo", stage: "config", reason: "persona_or_topic_mismatch" } };
    const batch = await readReplacementDealBatch(ctx.dataDir, ctx.account.id);
    if (batch === null) return { stop: { status: "no_action", reason: "deal_source_unconfigured" } };
    if (batch.status !== "available") return { stop: { status: "no_action", reason: "deal_batch_consumed" } };
    const now = ctx.now().getTime();
    const automatic = dealAutomaticRequest(request.requestId, cardPublicationDay(now));
    const priceChanged = await dealPriceChangedIds(ctx.dataDir);
    const admission = dealGenerationGate(snapshot, now, [], undefined, priceChanged, automatic);
    if (admission !== null) return { stop: { status: "no_action", reason: admission } };
    // A price-blocked draft never posted, so its confirmed products are not `recently_used`.
    const posted = (drafts: readonly NormalDraft[]) => drafts.filter(draft => !priceChanged.has(draft.id) && !dealCarriedOver(draft));
    const observedAt = Date.parse(batch.observedAt);
    if (observedAt > now || now - observedAt > 6 * 3_600_000) return { stop: { status: "no_action", reason: "deal_batch_stale" } };
    const slot = dealAutomaticSlot(request.requestId);
    const sameDayBatch = cardPublicationDay(observedAt) === cardPublicationDay(now);
    const formatArm = automatic && slot !== null && sameDayBatch ? dealFormatArm(observedAt, slot) : undefined;
    const dealKind: ReviewKind = formatArm === "text" ? "text" : "photo";
    try {
      // Selection order is the display order: the card leads with the top-ranked product.
      const trial = automatic && slot === 2 && batch.priorityArm && sameDayBatch ? { priorityArm: batch.priorityArm } : {};
      const format = formatArm === undefined ? {} : { formatArm };
      const select = (drafts: readonly NormalDraft[], at: number) =>
        selectDealProducts(batch.products, posted(drafts), at, undefined, trial).slice(0, DEAL_CARD_PRODUCTS);
      const products = select(snapshot.drafts, now);
      const recentCaptions = snapshot.drafts
        .filter(draft => draft.normalTheme === DEAL_THEME && (draft.persona ?? "eunji") === "eunji" &&
          !priceChanged.has(draft.id) && !dealCarriedOver(draft) && draft.main.trim() !== "")
        .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
        .slice(-8)
        .map(draft => draft.main);
      const pinnedReply = linkFirstDealReply(products[0]!);
      const textPost = formatArm === "text" ? dealTextCopy(products, batch.batchId, { recentCaptions }) : undefined;
      const card = textPost === undefined ? await request.generate(products, batch.batchId, now, recentCaptions) : undefined;
      return await withLock<Created>(ctx.store, async () => {
        const history = await ctx.store.read(), at = ctx.now().getTime(), fresh = await readReplacementDealBatch(ctx.dataDir, ctx.account.id);
        const admission = dealGenerationGate(history, at, [], undefined, await dealPriceChangedIds(ctx.dataDir), automatic);
        if (automatic && !dealAutomaticRequest(request.requestId, cardPublicationDay(at)))
          return { stop: { status: "no_action", reason: "deal_batch_stale" } };
        if (admission !== null) return { stop: { status: "no_action", reason: admission } };
        if (fresh?.status !== "available" || JSON.stringify(fresh) !== JSON.stringify(batch))
          return { stop: { status: "no_action", reason: "deal_batch_consumed" } };
        if (at - observedAt > 6 * 3_600_000) return { stop: { status: "no_action", reason: "deal_batch_stale" } };
        if (JSON.stringify(select(history.drafts, at)) !== JSON.stringify(products))
          throw new DealError("invalid_deal_images");
        let draft: NormalDraft;
        let slides: ReviewMedia[] = [];
        if (textPost !== undefined) {
          draft = createReviewCandidate({ persona: ctx.persona, main: textPost.caption, account: ctx.account, media: null,
            createdAt: new Date(at).toISOString(), publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: DEAL_THEME,
            dealCandidate: { batchId: batch.batchId, observedAt: batch.observedAt, products, pinnedReply, ...format,
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }) } });
        } else {
          if (card === undefined || card.images.length !== dealSlideCount(products.length) || card.copy.slides.length !== card.images.length)
            throw new DealError("invalid_deal_images");
          slides = card.images.map(image => ({ path: assetPath(ctx.dataDir, sha256Hex(image.bytes), "image/png"),
            sha256: sha256Hex(image.bytes), mimeType: "image/png", referenceSha256: [image.backgroundSha256] }));
          draft = createReviewCandidate({ persona: ctx.persona, main: card.copy.caption, account: ctx.account, media: slides[0]!,
            slides, createdAt: new Date(at).toISOString(), publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: DEAL_THEME,
            dealCandidate: { batchId: batch.batchId, observedAt: batch.observedAt, products,
              ...(card.copy.headlineVariant === undefined ? { pinnedReply, ...trial, ...format } : { headlineVariant: card.copy.headlineVariant }),
              ...(request.requestId === undefined ? {} : { requestId: request.requestId }) } });
        }
        // Durable handoff precedes every draft save. Interrupted handoffs remain consumed, even without a draft file.
        await saveDealBatch(ctx.dataDir, { ...batch, status: "consumed", draftId: draft.id });
        if (card !== undefined) {
          for (const [index, media] of slides.entries()) await writePrivateAsset(media, { bytes: card.images[index]!.bytes });
        }
        await ctx.store.save(draft);
        return { draft };
      }, 60_000, ctx.sleep).then(result => "status" in result ? { stop: result } : result);
    } catch (error) {
      if (error instanceof DealError) {
        generationError("deal", error);
        return { stop: error.reason === "not_enough_historical_low"
          ? { status: "no_action", reason: error.reason }
          : { status: "generation_failed", kind: dealKind, stage: "deal", reason: error.reason } };
      }
      const diagnostic = dealFailureDiagnostic(error);
      console.error(JSON.stringify({ event: "generation_error", stage: "deal", ...diagnostic }));
      return { stop: { status: "generation_failed", kind: dealKind, stage: "deal", reason: "deal_render_failed", diagnostic } };
    }
  }
  if (request.kind === "daily-life") {
    if (ctx.persona !== "eunji" || !hasCardDestination(ctx.telegram))
      return { stop: { status: "generation_failed", kind: "photo", stage: "config", reason: "persona_or_topic_mismatch" } };
    const admission = dailyLifeGenerationGate(snapshot, ctx.now().getTime());
    if (admission !== null) return { stop: { status: "no_action", reason: admission } };
    let post: DailyLifePost;
    try { post = await request.generate(snapshot); }
    catch (error) {
      generationError("daily-life", error);
      return { stop: { status: "generation_failed", kind: "text", stage: "daily-life",
        reason: error instanceof NormalPostError ? error.reason : "render_or_provider_failed" } };
    }
    const image = post.image, kind = image === null ? "text" : "photo";
    const saved = await withLock<Created>(ctx.store, async () => {
      const snapshot = await ctx.store.read(), completedAt = ctx.now().getTime();
      const completedAdmission = dailyLifeGenerationGate(snapshot, completedAt);
      if (completedAdmission !== null) return { stop: { status: "no_action", reason: completedAdmission } };
      let caption;
      try { caption = validDailyLifeCaption(post.caption, image, snapshot); }
      catch (error) {
        if (!(error instanceof NormalPostError)) throw error;
        return { stop: { status: "generation_failed", kind, stage: "daily-life", reason: "invalid_caption" } };
      }
      const media: ReviewMedia | null = image === null ? null : { path: assetPath(ctx.dataDir, image.outputSha256, image.mime),
        sha256: image.outputSha256, mimeType: image.mime, referenceSha256: [] };
      const candidate = createReviewCandidate({ persona: ctx.persona, main: caption.main, account: ctx.account, media,
        createdAt: new Date(completedAt).toISOString(), publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: DAILY_LIFE_THEME });
      if (media !== null && image !== null) await writePrivateAsset(media, image);
      const draft: NormalDraft = { ...candidate, inviteScene: post.scene.id,
        ...(post.detailId === null ? {} : { dailyLifeDetailId: post.detailId }),
        ...(image === null ? {} : { imageProvenance: image.provenance }) };
      await ctx.store.save(draft);
      return { draft };
    }, 60_000, ctx.sleep);
    return "status" in saved
      ? { stop: { status: "generation_failed", kind, stage: "daily-life", reason: "account_lock_timeout" } } : saved;
  }
  if (request.kind !== "card-news" && backlog.full) return { stop: { status: "no_action", reason: "backlog_full", backlog } };
  if (request.kind === "card-news") {
    if (ctx.persona !== "eunji") return { stop: { status: "generation_failed", kind: "photo", stage: "config", reason: "persona_mismatch" } };
    if (!hasCardDestination(ctx.telegram)) return { stop: { status: "generation_failed", kind: "photo", stage: "config", reason: "review_topic_required" } };
    const startedAt = ctx.now().getTime(), limit = cardCandidateLimit(request.candidates);
    const history = snapshot.drafts.filter(draft => draft.persona === ctx.persona && draft.normalTheme === "card-news");
    const admission = cardGenerationGate(history, startedAt, limit);
    if (admission !== null) return { stop: { status: "no_action", reason: admission } };
    const previous = recentCardTopics(history, startedAt);
    let card: CardNews;
    try { card = request.dataKind === undefined ? await request.generate(previous) :
      await request.generate(previous, recentPublicDataUsed(history, startedAt)); }
    catch (error) {
      generationError("card-news", error);
      const elapsedMs = Math.max(0, ctx.now().getTime() - startedAt);
      if (error instanceof CardNewsError && error.reason === "no_qualifying_topic")
        return { stop: { status: "no_action", reason: "no_qualifying_topic", detail: { step: "topic_selection", elapsedMs } } };
      return { stop: { status: "generation_failed", kind: "photo", stage: "card-news",
        reason: error instanceof CardNewsError || error instanceof TrendsError ? error.reason : "render_or_provider_failed",
        detail: { step: "generate", elapsedMs } } };
    }
    const saved = await withLock<Created>(ctx.store, async () => {
      const snapshot = await ctx.store.read();
      const history = snapshot.drafts.filter(draft => draft.persona === ctx.persona && draft.normalTheme === "card-news");
      const completedAt = ctx.now().getTime();
      const completedAdmission = cardGenerationGate(history, completedAt, limit);
      if (completedAdmission !== null) return { stop: { status: "no_action", reason: completedAdmission } };
      if (request.ownerRequested !== true && recentCardTopics(history, completedAt).includes(card.copy.topic) ||
        duplicatesKnownText(snapshot, card.copy.caption) ||
        card.images.length !== card.copy.slides.length || card.images.length < 5 || card.images.length > 6 ||
        new Set(card.images.map(image => image.backgroundSha256)).size !== card.images.length)
        return { stop: { status: "generation_failed", kind: "photo", stage: "card-news", reason: "invalid_card" } };
      const slides: ReviewMedia[] = card.images.map(image => {
        const sha256 = sha256Hex(image.bytes);
        return { path: assetPath(ctx.dataDir, sha256, "image/png"), sha256, mimeType: "image/png",
          referenceSha256: [image.backgroundSha256] };
      });
      const candidate = createReviewCandidate({ persona: ctx.persona, main: card.copy.caption, account: ctx.account,
        media: slides[0] ?? null, slides, createdAt: new Date(completedAt).toISOString(), publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: "card-news" });
      for (const [index, slide] of slides.entries()) await writePrivateAsset(slide, { bytes: card.images[index]!.bytes });
      const draft: NormalDraft = { ...candidate, topic: card.copy.topic, imageProvenance: card.provenance,
        cardCandidate: { day: cardPublicationDay(completedAt),
          number: history.filter(draft => cardCandidateDay(draft) === cardPublicationDay(completedAt)).length + 1,
          total: limit, tick: Math.floor(completedAt / CARD_CANDIDATE_TICK_MS), articles: card.articles ?? [],
          ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
          ...(card.category === undefined || card.hard === undefined ? {} : { category: card.category, hard: card.hard }),
          ...(card.coverHook === undefined ? {} : { coverHook: card.coverHook }),
          ...(card.data === undefined ? {} : { data: card.data }) } };
      await ctx.store.save(draft);
      return { draft };
    }, 60_000, ctx.sleep);
    return "status" in saved
      ? { stop: { status: "generation_failed", kind: "photo", stage: "card-news", reason: "account_lock_timeout" } } : saved;
  }
  const base = { persona: ctx.persona, mode: request.mode, previousMains: [...snapshot.protectedMains, ...snapshot.drafts.map(draft => draft.main)] };
  const photos = snapshot.drafts.filter(draft => draft.persona === ctx.persona && draft.ownerReview?.kind === "photo").length;
  const content = await generatePrivateContent(
    request.kind === "photo"
      ? { ...base, kind: "photo", photo: { scene: request.scene ?? REVIEW_PHOTO_SCENES[photos % REVIEW_PHOTO_SCENES.length] ?? "selfie", reference: request.reference } }
      : { ...base, kind: "text" },
    request.content,
  );
  if (content.status === "failed") {
    const { kind, stage, reason, httpStatus } = content;
    return { stop: { status: "generation_failed", kind, stage, reason, ...(httpStatus === undefined ? {} : { httpStatus }) } };
  }
  const saved = await withLock<Created>(ctx.store, async () => {
    const snapshot = await ctx.store.read();
    const backlog = reviewBacklog(snapshot, ctx.persona, request.backlog);
    if (backlog.full) return { stop: { status: "no_action", reason: "backlog_full", backlog } };
    if (duplicatesKnownText(snapshot, content.main)) {
      return { stop: { status: "generation_failed", kind: content.kind, stage: "text", reason: "duplicate_caption" } };
    }
    const photo = content.kind === "photo" ? content.photo : null;
    const media: ReviewMedia | null = photo === null ? null : {
      path: assetPath(ctx.dataDir, photo.outputSha256, photo.mime), sha256: photo.outputSha256, mimeType: photo.mime,
      referenceSha256: [photo.referenceSha256],
    };
    const candidate = createReviewCandidate({
      persona: ctx.persona, main: content.main, account: ctx.account, media, createdAt: ctx.now().toISOString(),
      publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: content.theme,
    });
    if (photo !== null && media !== null) await writePrivateAsset(media, photo);
    const draft: NormalDraft = photo === null ? candidate : { ...candidate, imageProvenance: photo.provenance };
    await ctx.store.save(draft);
    return { draft };
  }, 60_000, ctx.sleep);
  return "status" in saved
    ? { stop: { status: "generation_failed", kind: request.kind, stage: "save", reason: "account_lock_timeout" } } : saved;
}

/** Generates one private candidate (never approves or publishes), then offers it to the configured room. */
export async function generateCandidate(ctx: ReviewContext, request: GenerateRequest): Promise<GenerateValue> {
  const target = await verifyPrivateReviewTarget(ctx.telegram, ctx.transport);
  if (target.kind !== "verified") return { status: "telegram_unavailable", failure: target };
  const created = await createDraft(ctx, request);
  if ("stop" in created) return created.stop;
  const { id } = created.draft;
  const notification = await offerCandidate(ctx, id);
  switch (notification.status) {
    case "offered": case "notification_rejected": case "notification_uncertain": return notification;
    case "telegram_unavailable": case "refused": case "busy":
      return { status: "generated", candidateId: id, kind: created.draft.ownerReview?.kind ?? (request.kind === "text" ? "text" : "photo"), notification };
    default: { const unexpected: never = notification; return unexpected; }
  }
}

type Begun = { readonly intent: NormalDraft; readonly preview: ReviewPreview } | { readonly stop: OfferValue };
/** Recheck unattended requests at delivery reservation. A render may outlast its plan or cross midnight. */
function previewRefusal(draft: NormalDraft, now: number, plan?: Partial<PreviewGrants>): RefusalReason | null {
  if (cardCandidateExpired(draft, now)) return "not_offerable";
  const policy = contentPolicyForTheme(draft.normalTheme);
  if (policy === undefined) return null;
  const enabled = (current: boolean): RefusalReason | null =>
    !current ? "not_offerable" : plan?.[policy.previewKey] ? null : "scheduled_preview_disabled";
  if (policy.theme === WEBTOON_THEME || policy.theme === TEXT_STORY_THEME) {
    return enabled(policy.eligibleRequest(draft, now));
  }
  if (policy.theme === DAILY_LIFE_THEME && plan) return enabled(policy.eligibleRequest(draft, now));
  const requestId = policy.requestIdOf(draft);
  if (policy.theme === "card-news" && requestId?.startsWith("card-auto-")) return enabled(policy.eligibleRequest(draft, now));
  if (policy.theme === DEAL_THEME && requestId?.startsWith("deal-auto-")) return enabled(policy.eligibleRequest(draft, now));
  return null;
}
async function beginOffer(ctx: ReviewContext, id: string): Promise<Begun> {
  const refuse = (reason: RefusalReason): Begun => ({ stop: { status: "refused", reason } });
  const draft = (await ctx.store.read()).drafts.find(item => item.id === id);
  const review = draft?.ownerReview;
  if (draft === undefined || review === undefined) return refuse("not_found");
  if (draft.persona !== ctx.persona) return refuse("persona_mismatch");
  if (!sameReviewAccount(review.account, ctx.account)) return refuse("account_mismatch");
  if (draft.status !== "draft" || review.delivery !== undefined || review.approval !== undefined || review.rejection !== undefined) {
    return refuse("not_offerable");
  }
  const { media, slides } = review;
  if ((slides !== undefined || draft.normalTheme === DEAL_THEME) && !hasCardDestination(ctx.telegram)) return refuse("not_offerable");
  for (const image of slides ?? (media === null ? [] : [media])) {
    if (image.path !== assetPath(ctx.dataDir, image.sha256, image.mimeType) || !(await verifyReviewMedia(image)))
      return refuse("media_invalid");
  }
  const plan = await ctx.previewPlan?.();
  const clock = ctx.now(), now = clock.getTime();
  const reason = cardTopicCandidate(draft) ? previewRefusal(draft, now, plan) : null;
  if (reason) return refuse(reason);
  const { chatId, threadId } = ctx.telegram;
  const attemptId = ctx.attemptId();
  const at = clock.toISOString();
  const intent = beginReviewDelivery(draft, { attemptId, chatId, ...(threadId === null ? {} : { threadId }), at });
  await ctx.store.save(intent, draft);
  const preview: ReviewPreview = {
    id: draft.id, persona: ctx.persona, at, main: dealPreviewMain(draft.main, draft.dealCandidate), contentHash: review.contentHash,
    ...(media === null ? {} : { media: { path: media.path, sha256: media.sha256, mime: media.mimeType } }),
    ...(slides === undefined ? {} : { slides: slides.map(slide => ({ path: slide.path, sha256: slide.sha256, mime: slide.mimeType })) }),
    ...(ctx.buttons === true || slides !== undefined || draft.normalTheme === DAILY_LIFE_THEME || draft.normalTheme === TEXT_STORY_THEME || draft.normalTheme === DEAL_THEME ? { buttons: true } : {}),
    ...(draft.cardCandidate === undefined ? {} : { candidate: draft.cardCandidate }),
    ...(plan?.card && cardGrantedRequest(draft.cardCandidate?.requestId, now)
      ? { automatic: true, ...(cardOwnerRequest(draft.cardCandidate?.requestId, now) ? { immediate: true } : {}) } : {}),
    ...(draft.normalTheme === DEAL_THEME ? { deal: true, dealPublishHour: dealSlotPublishHour(draft.dealCandidate?.requestId) } : {}),
    ...(plan?.deal && draft.normalTheme === DEAL_THEME &&
      dealGrantedRequest(draft.dealCandidate?.requestId, now) ? { automatic: true,
        ...(dealOwnerRequest(draft.dealCandidate?.requestId, now) ? { immediate: true } : {}) } : {}),
    ...(plan?.daily && draft.normalTheme === DAILY_LIFE_THEME ? { automatic: true, daily: true } : {}),
    ...(draft.normalTheme === WEBTOON_THEME ? { automatic: true, webtoon: true } : {}),
    ...(draft.normalTheme === TEXT_STORY_THEME ? { automatic: true, story: true } : {}),
  };
  return { intent, preview };
}
function settlementOf(result: ReviewSendResult | null, preview: ReviewPreview, ctx: ReviewContext): Pick<DeliverySettlement, "state" | "messageId"> {
  if (result === null) return { state: "uncertain" };
  switch (result.kind) {
    case "sent":
      return result.contentHash === preview.contentHash && result.previewId === preview.id && result.chatId === ctx.telegram.chatId &&
        result.threadId === ctx.telegram.threadId ? { state: "sent", messageId: result.messageId } : { state: "uncertain" };
    case "rejected": case "wait": return { state: "rejected" };
    case "uncertain": return { state: result.phase === "verify" ? "rejected" : "uncertain" };
    default: { const unexpected: never = result; return unexpected; }
  }
}
/** Reads the latest record under the lock so a concurrent owner decision is never overwritten.
 * The preview was already sent and is never resent, so a briefly held account lock is waited out. */
async function settle(ctx: ReviewContext, id: string, settlement: DeliverySettlement): Promise<boolean> {
  const unrecorded = (reason: string, error?: string): false => {
    console.error(JSON.stringify({ event: "review_settlement_unrecorded", candidateId: id, reason, ...(error === undefined ? {} : { error }) }));
    return false;
  };
  try {
    const done = await withLock(ctx.store, async () => {
      const latest = (await ctx.store.read()).drafts.find(item => item.id === id);
      if (latest === undefined) return false;
      await ctx.store.save(settleReviewDelivery(latest, settlement), latest);
      return true;
    }, 60_000, ctx.sleep);
    return done === true || unrecorded(done === false ? "draft_missing" : "lock_busy");
  } catch (error) {
    if (error instanceof Error) return unrecorded("store_error", error.name);
    throw error;
  }
}

/** Offers a never-offered candidate once: durable intent, one send, then a settled receipt. Unknown outcomes are never resent. */
export async function offerCandidate(ctx: ReviewContext, id: string): Promise<OfferValue> {
  const target = await verifyPrivateReviewTarget(ctx.telegram, ctx.transport);
  if (target.kind !== "verified") return { status: "telegram_unavailable", failure: target };
  const begun = await withLock(ctx.store, () => beginOffer(ctx, id), 60_000, ctx.sleep);
  if ("status" in begun) return begun;
  if ("stop" in begun) return begun.stop;
  let result: ReviewSendResult | null = null;
  try { result = await sendReviewPreview(ctx.telegram, begun.preview, ctx.transport); }
  catch (error) { if (!(error instanceof Error)) throw error; }
  const settlement = { ...settlementOf(result, begun.preview, ctx), at: ctx.now().toISOString() };
  const recorded = await settle(ctx, id, settlement);
  if (!recorded) return { status: "notification_uncertain", candidateId: id, reason: "settlement_unrecorded" };
  if (result?.kind === "sent" && settlement.state === "sent") {
    return { status: "offered", candidateId: id, contentHash: begun.preview.contentHash, messageId: result.messageId, method: result.method,
      ...(begun.preview.candidate === undefined ? {} : { candidate: begun.preview.candidate }) };
  }
  if (result !== null && result.kind !== "sent" && settlement.state === "rejected") {
    return { status: "notification_rejected", candidateId: id, failure: result };
  }
  return { status: "notification_uncertain", candidateId: id, reason: result?.kind === "uncertain" ? result.reason : result === null ? "internal" : "receipt_mismatch" };
}
