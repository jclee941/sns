import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord as object, threadsId } from "../config/record";
import { DEAL_THEME } from "../content/deal-source";
import { readStoredDrafts, type StoredDraft } from "../content/draft-storage";
import { ownerDeleted } from "../content/publication-absence";
import { TEXT_STORY_THEME } from "../content/story-policy";
import {
  extractCardCaptionStyle,
  extractDealCaptionStyle,
  extractStoryStyle,
  isEligibleStoryStyleSource,
  styleSignature,
  type CardCaptionStyle,
  type DealCaptionStyle,
  type StoryStyle,
} from "../content/style-profile";
import { matchedDealRows } from "./deal-performance";
import { GrowthDataError, type GrowthMetrics, type GrowthPost, type GrowthSnapshot } from "./growth";

const DAY = 86_400_000;
const MIN_MATURE_AGE_MS = DAY;
const MIN_VIEWS = 50;
const MAX_SNAPSHOT_AGE_MS = 14 * DAY;
const TOP_LIMIT = 3;

export interface StyleFeedback {
  readonly storyStyles: readonly StoryStyle[];
  readonly cardCaptionStyles: readonly CardCaptionStyle[];
  readonly dealCaptionStyles: readonly DealCaptionStyle[];
}

export const EMPTY_STYLE_FEEDBACK: StyleFeedback = {
  storyStyles: [],
  cardCaptionStyles: [],
  dealCaptionStyles: [],
};

const nonNegInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function matureMetrics(post: GrowthPost, capturedAt: number): (GrowthMetrics & { readonly audienceReplies: number }) | null {
  const aged = object(post.aged) && object(post.aged.at24h) ? post.aged.at24h : undefined;
  const candidate = aged !== undefined ? aged : capturedAt - post.publishedAt >= MIN_MATURE_AGE_MS ? post : null;
  if (candidate === null) return null;
  if (!nonNegInt(candidate.views) || !nonNegInt(candidate.likes) || !nonNegInt(candidate.audienceReplies) ||
    !nonNegInt(candidate.reposts) || candidate.views < MIN_VIEWS) return null;
  return candidate;
}

function engagementScore(metrics: GrowthMetrics & { readonly audienceReplies: number }): number {
  const rate = (metrics.likes + 3 * metrics.audienceReplies + 2 * metrics.reposts) / metrics.views;
  return rate * Math.log10(metrics.views);
}

interface RankedStyle<T> {
  readonly id: string;
  readonly score: number;
  readonly views: number;
  readonly style: T;
}

function topUniqueStyles<T extends StoryStyle | CardCaptionStyle | DealCaptionStyle>(
  items: readonly RankedStyle<T>[],
  limit = TOP_LIMIT,
): readonly T[] {
  const sorted = [...items].sort((a, b) => b.score - a.score || b.views - a.views || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of sorted) {
    const key = styleSignature(item.style);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item.style);
    if (out.length >= limit) break;
  }
  return out;
}

function isOwnedPublishedDraft(draft: Record<string, unknown>, accountId: string): boolean {
  return draft.kind === "normal" && draft.status === "published" && !ownerDeleted(draft) &&
    object(draft.ownerReview) && object(draft.ownerReview.account) &&
    draft.ownerReview.account.namespace === "app" && draft.ownerReview.account.id === accountId;
}

/** Rank mature high-performing own posts and return only structural style metadata (zero raw text, URLs or IDs). */
export function styleFeedbackFromSnapshot(
  snapshot: GrowthSnapshot,
  drafts: readonly StoredDraft[],
  options: { readonly dealClicksByPostId?: ReadonlyMap<string, { readonly views: number; readonly clicks: number }> } = {},
): StyleFeedback {
  const draftsByPost = new Map<string, Record<string, unknown>>();
  const draftsById = new Map<string, Record<string, unknown>>();
  for (const { value } of drafts) {
    if (!object(value) || typeof value.mainId !== "string" || typeof value.mainPermalink !== "string") continue;
    const key = `${value.mainId}\0${value.mainPermalink}`;
    if (!draftsByPost.has(key)) draftsByPost.set(key, value);
    if (!draftsById.has(value.mainId)) draftsById.set(value.mainId, value);
  }
  const stories: RankedStyle<StoryStyle>[] = [];
  const cards: RankedStyle<CardCaptionStyle>[] = [];
  const deals: RankedStyle<DealCaptionStyle>[] = [];
  const seen = new Set<string>();

  for (const post of snapshot.posts) {
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    const metrics = matureMetrics(post, snapshot.capturedAt);
    if (metrics === null) continue;
    const draft = draftsByPost.get(`${post.id}\0${post.permalink}`);
    const draftById = draft ?? draftsById.get(post.id);
    if (draftById !== undefined && !isOwnedPublishedDraft(draftById, snapshot.accountId)) continue;
    const baseScore = engagementScore(metrics);

    if (post.theme === "card-news") {
      if (draft === undefined || draft.normalTheme !== "card-news") continue;
      const style = extractCardCaptionStyle(post.text);
      if (style !== null) cards.push({ id: post.id, score: baseScore, views: metrics.views, style });
      continue;
    }

    if (post.theme === DEAL_THEME) {
      if (draft === undefined || draft.normalTheme !== DEAL_THEME) continue;
      const style = extractDealCaptionStyle(post.text);
      if (style === null) continue;
      const matched = options.dealClicksByPostId?.get(post.id);
      const score = matched !== undefined && matched.views >= MIN_VIEWS
        ? ((matched.clicks / matched.views) * 10 + (metrics.likes + 3 * metrics.audienceReplies + 2 * metrics.reposts) / metrics.views) * Math.log10(matched.views)
        : baseScore;
      deals.push({ id: post.id, score, views: matched?.views ?? metrics.views, style });
      continue;
    }

    if (post.theme === TEXT_STORY_THEME) {
      if (draftById === undefined || draftById.normalTheme !== TEXT_STORY_THEME) continue;
      if (isEligibleStoryStyleSource(post.text)) {
        stories.push({ id: post.id, score: baseScore, views: metrics.views, style: extractStoryStyle(post.text) });
      }
      continue;
    }

    if (post.theme === null && post.kind === "normal" &&
      (draftById === undefined || draftById.normalTheme === undefined) &&
      isEligibleStoryStyleSource(post.text)) {
      stories.push({ id: post.id, score: baseScore, views: metrics.views, style: extractStoryStyle(post.text) });
    }
  }

  return {
    storyStyles: topUniqueStyles(stories),
    cardCaptionStyles: topUniqueStyles(cards),
    dealCaptionStyles: topUniqueStyles(deals),
  };
}

function parseSnapshot(value: unknown, accountId: string, now: number): GrowthSnapshot | null {
  if (!object(value) || value.version !== 1 || value.accountId !== accountId ||
    typeof value.username !== "string" || !nonNegInt(value.capturedAt) || !nonNegInt(value.since) ||
    !Array.isArray(value.posts)) {
    throw new GrowthDataError("invalid_state");
  }
  if (value.capturedAt > now) throw new GrowthDataError("invalid_state");
  if (now - value.capturedAt > MAX_SNAPSHOT_AGE_MS) return null;
  const posts: GrowthPost[] = [], seen = new Set<string>();
  for (const row of value.posts as readonly unknown[]) {
    if (!object(row) || typeof row.id !== "string" || typeof row.permalink !== "string" ||
      typeof row.text !== "string" || !nonNegInt(row.publishedAt) || seen.has(row.id)) {
      throw new GrowthDataError("invalid_state");
    }
    seen.add(row.id);
    posts.push(row as unknown as GrowthPost);
  }
  return { ...(value as unknown as GrowthSnapshot), posts };
}

/** Read-only performance style feedback from the existing Graph checkpoint. Absent or stale files return empty hints. */
export async function readStyleFeedback(dataDir: string, accountId: string, now: number): Promise<StyleFeedback> {
  if (!threadsId(accountId)) throw new GrowthDataError("invalid_state");
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(dataDir, `growth-posts-${accountId}.json`), "utf8"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return EMPTY_STYLE_FEEDBACK;
    throw new GrowthDataError("invalid_state");
  }
  const snapshot = parseSnapshot(raw, accountId, now);
  if (snapshot === null) return EMPTY_STYLE_FEEDBACK;
  let drafts: readonly StoredDraft[];
  let matched: Awaited<ReturnType<typeof matchedDealRows>>;
  try {
    drafts = await readStoredDrafts(dataDir);
    matched = await matchedDealRows(snapshot, dataDir, drafts);
  } catch (error) {
    if (error instanceof GrowthDataError) throw error;
    throw new GrowthDataError("invalid_state");
  }
  const dealClicksByPostId = new Map(matched.map(row => [row.deal.postId, { views: row.views, clicks: row.clicks }] as const));
  return styleFeedbackFromSnapshot(snapshot, drafts, { dealClicksByPostId });
}
