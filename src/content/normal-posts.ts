import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import { graphDispatchMatches, graphRefusalOf } from "../engagement/graph-photo";
import type { GraphDispatch } from "../engagement/graph-photo";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import type { PhotoDispatch } from "../engagement/photo-dispatch";
import { photoAssetMatches } from "../engagement/photo-asset";
import { absenceTransitionAllowed, ownerDeletedTransitionAllowed, ownerDeletedValid, publicationAbsenceValid, settledAbsent } from "./publication-absence";
import type { OwnerDeleted, PublicationAbsence } from "./publication-absence";
import { automaticDraft, AutonomousPhotoError } from "./autonomous-photo-state";
import type { AutoPhotoMetadata } from "./autonomous-photo-state";
import type { StoredPhotoProvenance } from "../integrations/image-gen";
import type { StoredCardImageProvenance } from "./card-news-image";
import { cardCandidateValid, type CardCandidate } from "./card-news-policy";
import { DEAL_THEME, dealCandidateValid, isTextDealCandidate, type DealCandidate } from "./deal-source";
import { TEXT_STORY_THEME } from "./story-policy";
import { WEBTOON_REDDIT_ID, WEBTOON_REDDIT_MAX_SOURCES, WEBTOON_THEME } from "./webtoon-policy";
import type { Receipt } from "../review/review-receipts";
import type { PersonaId } from "../config/personas";
import { ownerReviewValid, reviewTransitionAllowed } from "../review/review";
import type { OwnerReview } from "../review/review";
import { nativeScheduleAdvances, nativeScheduleValid } from "../review/native-schedule-state";
import type { NativeScheduleState } from "../review/native-schedule-state";
import { NORMAL_STYLE } from "./writer";
import { createDraftStorage, readStoredDrafts } from "./draft-storage";
import type { LegacyDraft, LegacyDraftReader, LegacyDraftStore } from "./draft-storage";
import { NormalPostError } from "./normal-post-error";
import { duplicatesPublishedText } from "./draft-text";
import { currentPhotoGeneration, provenanceValid } from "./photo-provenance";
export { readStoredDrafts } from "./draft-storage";
export type { LegacyDraft, LegacyDraftReader, LegacyDraftStore, StoredDraft } from "./draft-storage";
export { NormalPostError } from "./normal-post-error";
export { duplicatesKnownText, duplicatesPublishedText } from "./draft-text";
export { currentPhotoGeneration } from "./photo-provenance";

export type NormalKind = "normal" | "community";
export type NormalDraft = {
  readonly id: string;
  readonly createdAt: string;
  readonly kind: "normal";
  readonly persona?: PersonaId;
  readonly normalStyle?: string;
  readonly normalTheme?: string;
  readonly topic?: string;
  readonly cardCandidate?: CardCandidate;
  readonly dealCandidate?: DealCandidate;
  readonly topicTag?: string;
  readonly inviteScene?: string;
  readonly dailyLifeDetailId?: string;
  readonly imageProvenance?: StoredPhotoProvenance | StoredCardImageProvenance;
  readonly webtoonProvenance?: { readonly redditSourceIds: readonly string[] };
  readonly publishChannel?: string;
  readonly main: string;
  readonly reply: string;
  readonly links: readonly string[];
  readonly images: readonly string[];
  readonly ownerReview?: OwnerReview;
  readonly nativeSchedule?: NativeScheduleState;
  readonly autonomousPhoto?: AutoPhotoMetadata;
  readonly publicationAbsence?: PublicationAbsence;
  readonly ownerDeleted?: OwnerDeleted;
  readonly photoDispatch?: PhotoDispatch | { readonly postId: string; readonly permalink: string; readonly version?: never; readonly source?: never };
  readonly graphDispatch?: GraphDispatch;
  readonly photoReceipt?: Receipt["photo"];
  readonly ownerApprovalHash?: string;
  readonly status: "draft" | "partial" | "publishing" | "published" | "scheduling" | "scheduled";
  readonly mainId?: string;
  readonly mainPermalink?: string;
  readonly mainAttemptedAt?: string;
  readonly mainPublishedAt?: string;
  readonly replyId?: string;
  readonly publishedAt?: string;
};
export interface NormalSnapshot {
  readonly drafts: readonly NormalDraft[];
  readonly protectedMains: readonly string[];
}
export type NormalPlan =
  | { readonly status: "unresolved"; readonly draftId: string }
  | { readonly status: "planned"; readonly kind: NormalKind; readonly draft: NormalDraft | null };
const isGraphTextTheme = (value: Record<string, unknown>): boolean =>
  value.normalTheme === "daily-life" || value.normalTheme === TEXT_STORY_THEME ||
  value.normalTheme === DEAL_THEME && isTextDealCandidate(value.dealCandidate);
function basicNormalDraft(value: Record<string, unknown>): value is NormalDraft {
  return typeof value.id === "string" && /^[\w-]+$/.test(value.id) &&
    typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt)) &&
    value.kind === "normal" && (value.persona === undefined || value.persona === "eunji" || value.persona === "jieun") &&
    typeof value.main === "string" && typeof value.reply === "string" &&
    Array.isArray(value.links) && value.links.every(item => typeof item === "string") &&
    Array.isArray(value.images) && value.images.every(item => typeof item === "string") &&
    ["draft", "partial", "publishing", "published", "scheduling", "scheduled"].includes(String(value.status)) &&
    ["normalStyle", "normalTheme", "topic", "topicTag", "inviteScene", "publishChannel", "mainId", "mainPermalink", "mainAttemptedAt", "mainPublishedAt", "replyId", "publishedAt", "ownerApprovalHash"]
      .every(key => value[key] === undefined || typeof value[key] === "string") && ownerReviewValid(value) && nativeScheduleValid(value) &&
    (value.publicationAbsence === undefined || publicationAbsenceValid(value.publicationAbsence)) &&
    (value.ownerDeleted === undefined || value.normalTheme === DEAL_THEME && value.status === "published" && ownerDeletedValid(value.ownerDeleted)) &&
    (value.cardCandidate === undefined || value.normalTheme === "card-news") && cardCandidateValid(value.cardCandidate, value.createdAt) &&
    (value.dailyLifeDetailId === undefined || value.normalTheme === "daily-life" && typeof value.dailyLifeDetailId === "string" &&
      /^[a-z][a-z0-9-]{0,63}$/u.test(value.dailyLifeDetailId)) &&
    (value.webtoonProvenance === undefined || value.normalTheme === WEBTOON_THEME && object(value.webtoonProvenance) &&
      Object.keys(value.webtoonProvenance).length === 1 && Array.isArray(value.webtoonProvenance.redditSourceIds) &&
      value.webtoonProvenance.redditSourceIds.length <= WEBTOON_REDDIT_MAX_SOURCES &&
      new Set(value.webtoonProvenance.redditSourceIds).size === value.webtoonProvenance.redditSourceIds.length &&
      value.webtoonProvenance.redditSourceIds.every(id => typeof id === "string" && WEBTOON_REDDIT_ID.test(id))) &&
    (value.dealCandidate === undefined ? value.normalTheme !== DEAL_THEME :
      value.normalTheme === DEAL_THEME && dealCandidateValid(value.dealCandidate)) &&
    dispatchValid(value) && receiptValid(value.photoReceipt, isGraphTextTheme(value) &&
      value.publishChannel === "graph" && object(value.ownerReview) && value.ownerReview.media === null) &&
    provenanceValid(value.imageProvenance, typeof value.normalTheme === "string" ? value.normalTheme : undefined);
}
export function normalDraft(value: Record<string, unknown>): value is NormalDraft {
  if (!basicNormalDraft(value)) return false;
  try {
    const automatic = automaticDraft(value), dispatch = value.photoDispatch;
    return automatic === null || dispatch === undefined || dispatch.version === undefined ||
      photoDispatchMatches(dispatch, { imageSha256: automatic.autonomousPhoto.media.sha256,
        authorId: automatic.autonomousPhoto.account.browserUserId, attemptedAt: Date.parse(value.mainAttemptedAt ?? "") });
  }
  catch (error) { if (error instanceof AutonomousPhotoError) return false; throw error; }
}
function receiptValid(value: unknown, graphText: boolean): boolean {
  if (value === undefined) return true;
  if (!object(value) || typeof value.id !== "string" || typeof value.permalink !== "string" ||
    typeof value.takenAt !== "number" || !Number.isSafeInteger(value.takenAt)) return false;
  if (value.source === "threads-graph") return typeof value.username === "string" &&
    (graphText ? value.mediaType === "TEXT" : value.mediaType === "IMAGE" || value.mediaType === "CAROUSEL_ALBUM" && Number.isSafeInteger(value.imageCount) &&
      Number(value.imageCount) >= 3 && Number(value.imageCount) <= 7);
  const asset = value.assetVerification;
  return typeof value.authorId === "string" && typeof value.imageUrl === "string" &&
    (asset === undefined || object(asset) && typeof asset.imageSha256 === "string" && typeof asset.authorId === "string" &&
      typeof asset.attemptedAt === "number" && photoAssetMatches(asset, {
        imageSha256: asset.imageSha256, authorId: asset.authorId, attemptedAt: asset.attemptedAt,
      }) && asset.postId === value.id && asset.permalink === value.permalink && asset.authorId === value.authorId);
}
function dispatchValid(value: Record<string, unknown>): boolean {
  const photo = value.photoDispatch, graph = value.graphDispatch;
  if (photo !== undefined && (!object(photo) || (photo.version === undefined && photo.source === undefined
    ? typeof photo.postId !== "string" || typeof photo.permalink !== "string"
    : typeof photo.imageSha256 !== "string" || typeof photo.authorId !== "string" || !/^[1-9]\d{0,63}$/.test(photo.authorId) ||
      typeof photo.attemptedAt !== "number" || !Number.isSafeInteger(photo.attemptedAt) ||
      typeof value.mainAttemptedAt !== "string" || Date.parse(value.mainAttemptedAt) !== photo.attemptedAt ||
      !photoDispatchMatches(photo, { imageSha256: photo.imageSha256, authorId: photo.authorId, attemptedAt: photo.attemptedAt })))) return false;
  return graph === undefined || object(graph) && typeof graph.appUserId === "string" &&
    /^[1-9]\d{0,63}$/.test(graph.appUserId) && typeof graph.attemptedAt === "number" && Number.isSafeInteger(graph.attemptedAt) &&
    typeof value.mainAttemptedAt === "string" && Date.parse(value.mainAttemptedAt) === graph.attemptedAt &&
    (graph.imageSha256 === null ? isGraphTextTheme(value) && object(value.ownerReview) &&
      value.ownerReview.media === null && typeof graph.textContentHash === "string" &&
      graphDispatchMatches(graph, { imageSha256: null, textContentHash: graph.textContentHash,
        appUserId: graph.appUserId, attemptedAt: graph.attemptedAt })
      : typeof graph.imageSha256 === "string" &&
        graphDispatchMatches(graph, { imageSha256: graph.imageSha256, appUserId: graph.appUserId, attemptedAt: graph.attemptedAt,
          ...(Array.isArray(graph.imageSha256s) ? { imageSha256s: graph.imageSha256s } : {}) }));
}
function hasPublicationEvidence(draft: Readonly<Record<string, unknown>>): boolean {
  return draft.status !== "draft" || ["mainId", "mainPermalink", "mainAttemptedAt", "mainPublishedAt", "replyId", "publishedAt"]
    .some(key => draft[key] !== undefined);
}
export function normalKind(draft: Pick<NormalDraft, "normalTheme">): NormalKind {
  return draft.normalTheme === "reciprocity-invite" ? "community" : "normal";
}
/** Restart-safe cadence: two ordinary publications since the latest invitation. */
export function selectNormalKind(drafts: readonly NormalDraft[], persona: PersonaId): NormalKind {
  const history = drafts.filter(draft => draft.status === "published" && (draft.persona ?? "eunji") === persona)
    .toSorted((a, b) => (b.publishedAt ?? b.mainPublishedAt ?? b.createdAt).localeCompare(a.publishedAt ?? a.mainPublishedAt ?? a.createdAt) ||
      b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  let ordinary = 0;
  for (const draft of history) {
    if (normalKind(draft) === "community") break;
    if (++ordinary === 2) return "community";
  }
  return "normal";
}
export function planNormalPost(snapshot: NormalSnapshot, persona: PersonaId, kind = selectNormalKind(snapshot.drafts, persona)): NormalPlan {
  const { drafts, protectedMains } = snapshot;
  // Unmarked legacy ambiguity is quarantined, not adopted or resolved by this route. A Graph attempt refused before
  // `threads_publish` is a known no-effect outcome, not an unresolved one.
  const unresolved = drafts.find(draft => draft.status === "scheduling" || (draft.publishChannel === "browser" || draft.publishChannel === "web-api" ||
    draft.publishChannel === "graph" && graphRefusalOf(draft) === null) && draft.status !== "published" && hasPublicationEvidence(draft) &&
    !settledAbsent(draft));
  if (unresolved) return { status: "unresolved", draftId: unresolved.id };
  const draft = drafts.filter(candidate => (candidate.persona ?? "eunji") === persona && !hasPublicationEvidence(candidate) &&
    currentPhotoGeneration(candidate) &&
    candidate.ownerReview === undefined && candidate.normalStyle === NORMAL_STYLE && normalKind(candidate) === kind && candidate.main.trim() &&
    !duplicatesPublishedText(candidate.main, protectedMains) &&
    candidate.reply === "" && candidate.links.length === 0 && candidate.images.length === 0)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0] ?? null;
  return { status: "planned", kind, draft };
}

/** Shares the reciprocity account lock; a failed durable write retains it for inspection. */
export function createNormalPostStore(dataDir: string, accountId: string) {
  const storage = createDraftStorage(dataDir, accountId);
  return {
    lock: storage.lock, unlock: storage.unlock,
    async read(): Promise<NormalSnapshot> {
      let rows;
      try { rows = await readStoredDrafts(dataDir); }
      catch (error) { if (error instanceof SyntaxError) throw new NormalPostError("invalid_draft"); throw error; }
      const drafts: NormalDraft[] = [], protectedMains: string[] = [];
      for (const { filename, value } of rows) {
        if (!object(value)) throw new NormalPostError("invalid_draft");
        if (hasPublicationEvidence(value) && typeof value.main === "string") protectedMains.push(value.main);
        if (value.kind !== "normal") continue;
        if (!normalDraft(value) || filename !== `${value.id}.json`) throw new NormalPostError("invalid_draft");
        drafts.push(value);
      }
      return { drafts, protectedMains };
    },
    async save(draft: NormalDraft, previous?: NormalDraft): Promise<void> {
      await storage.save(draft, previous, () => validateNormalUpdate(draft, previous));
    },
  };
}
function validateNormalUpdate(draft: NormalDraft, previous?: NormalDraft): void {
  if (!normalDraft(draft) || (previous !== undefined && !currentPhotoGeneration(previous)
    ? !isDeepStrictEqual(previous.imageProvenance, draft.imageProvenance) : !currentPhotoGeneration(draft)) ||
    !reviewTransitionAllowed(previous, draft) || !absenceTransitionAllowed(previous, draft) ||
    !ownerDeletedTransitionAllowed(previous, draft) ||
    !nativeScheduleAdvances(previous, draft)) throw new NormalPostError("invalid_draft");
}
export function legacyDraft(value: Record<string, unknown>): value is LegacyDraft {
  if (["note", "productId"].some(key => value[key] !== undefined && typeof value[key] !== "string")) return false;
  if (value.kind === "normal") return normalDraft(value);
  return (value.kind === undefined || value.kind === "ad") && value.ownerReview === undefined &&
    typeof value.id === "string" && /^[\w-]+$/.test(value.id) &&
    typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt)) &&
    (value.persona === undefined || value.persona === "eunji" || value.persona === "jieun") &&
    typeof value.main === "string" && typeof value.reply === "string" &&
    Array.isArray(value.links) && value.links.every(item => typeof item === "string") &&
    Array.isArray(value.images) && value.images.every(item => typeof item === "string") &&
    ["draft", "partial", "publishing", "published"].includes(String(value.status)) &&
    ["topic", "topicTag", "note", "productId", "normalStyle", "normalTheme", "mainId", "mainPermalink",
      "mainAttemptedAt", "mainPublishedAt", "replyId", "publishedAt"]
      .every(key => value[key] === undefined || typeof value[key] === "string");
}
async function readLegacyDrafts(dataDir: string): Promise<LegacyDraft[]> {
  const drafts: LegacyDraft[] = [];
  for (const { filename, value } of await readStoredDrafts(dataDir)) {
    if (!object(value) || !legacyDraft(value) || filename !== `${value.id}.json`) throw new NormalPostError("invalid_draft");
    drafts.push(value);
  }
  return drafts;
}
export function createLegacyDraftStore(dataDir: string): LegacyDraftReader;
export function createLegacyDraftStore(dataDir: string, accountId: string): LegacyDraftStore;
export function createLegacyDraftStore(dataDir: string, accountId?: string): LegacyDraftReader | LegacyDraftStore {
  const read = () => readLegacyDrafts(dataDir);
  if (accountId === undefined) return { read };
  const storage = createDraftStorage(dataDir, accountId, "legacy-drafts");
  return {
    read, lock: storage.lock, unlock: storage.unlock,
    async save(draft: LegacyDraft, previous?: LegacyDraft): Promise<void> {
      await storage.save(draft, previous, () => {
        if (!legacyDraft(draft)) throw new NormalPostError("invalid_draft");
        if (draft.kind === "normal") {
          if (!normalDraft(draft) || previous !== undefined && !normalDraft(previous)) throw new NormalPostError("invalid_draft");
          validateNormalUpdate(draft, previous);
        } else if (previous?.kind === "normal") throw new NormalPostError("invalid_draft");
      });
    },
  };
}
