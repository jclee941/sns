import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { kstDayIndex } from "../config/kst";
import { isTrendCategory, type TrendCategory } from "../content/card-news-trends";
import type { StoredDraft } from "../content/draft-storage";
import { readStoredDrafts } from "../content/normal-posts";
import { postClosing } from "../content/post-closing";
import { isRecord as object, threadsId } from "../config/record";
import type { GrowthPost, GrowthSnapshot } from "./growth";

type RepetitionPost = Pick<GrowthPost, "id" | "text" | "theme" | "publishedAt" | "permalink">;
type RepetitionSnapshot = Pick<GrowthSnapshot, "accountId"> & { readonly posts: readonly RepetitionPost[] };
type CategoryCount = { readonly category: TrendCategory; readonly count: number };
export type PostRepetition = {
  readonly posts: number;
  readonly questions: number;
  readonly readerQuestions: number;
  readonly cards: number;
  readonly topCategory: CategoryCount | null;
};

/** The last seven completed KST days, regardless of a post's age at capture or its view count. */
export function postRepetition(snapshot: RepetitionSnapshot, drafts: readonly StoredDraft[], now: number): PostRepetition {
  const today = kstDayIndex(now), categories = new Map<TrendCategory, number>();
  let posts = 0, questions = 0, readerQuestions = 0, cards = 0;
  for (const post of snapshot.posts) {
    const day = kstDayIndex(post.publishedAt);
    if (day < today - 7 || day >= today || !post.text?.trim()) continue;
    posts++;
    const closing = postClosing(post.text);
    if (closing === "question" || closing === "reader_question") questions++;
    if (closing === "reader_question") readerQuestions++;

    if (post.theme !== "card-news") continue;
    cards++;
    const receipt = drafts.find(({ value }) => object(value) && value.normalTheme === "card-news" &&
      value.kind === "normal" && value.status === "published" && value.mainId === post.id && value.mainPermalink === post.permalink &&
      object(value.ownerReview) && object(value.ownerReview.account) &&
      value.ownerReview.account.namespace === "app" && value.ownerReview.account.id === snapshot.accountId)?.value;
    const category = object(receipt) && object(receipt.cardCandidate) ? receipt.cardCandidate.category : undefined;
    if (isTrendCategory(category)) categories.set(category, (categories.get(category) ?? 0) + 1);
  }
  let topCategory: CategoryCount | null = null;
  for (const [category, count] of categories) {
    if (!topCategory || count > topCategory.count || (count === topCategory.count && category < topCategory.category))
      topCategory = { category, count };
  }
  return { posts, questions, readerQuestions, cards, topCategory };
}

/** Reads only the Graph fields this metric needs. An unreadable checkpoint is not a sample of zero posts. */
export async function readPostRepetition(dataDir: string, accountId: string, now: number): Promise<PostRepetition | null> {
  if (!threadsId(accountId)) return null;
  let snapshot: unknown;
  try { snapshot = JSON.parse(await readFile(join(dataDir, `growth-posts-${accountId}.json`), "utf8")); }
  catch { return null; } // no-excuse-ok: catch (unavailable checkpoint evidence)
  if (!object(snapshot) || snapshot.version !== 1 || snapshot.accountId !== accountId ||
    !Number.isSafeInteger(snapshot.capturedAt) || !Array.isArray(snapshot.posts)) return null;

  const posts: RepetitionPost[] = [], seen = new Set<string>();
  for (const post of snapshot.posts as readonly unknown[]) {
    if (!object(post) || typeof post.id !== "string" || typeof post.permalink !== "string" ||
      typeof post.publishedAt !== "number" || !Number.isSafeInteger(post.publishedAt) || seen.has(post.id)) return null;
    seen.add(post.id);
    posts.push({ id: post.id, permalink: post.permalink, publishedAt: post.publishedAt,
      text: typeof post.text === "string" ? post.text : "", theme: typeof post.theme === "string" ? post.theme : null });
  }
  // Draft availability only affects categories; the Graph text still supports the ending counts.
  const drafts = posts.some(post => post.theme === "card-news") ? await readStoredDrafts(dataDir).catch(() => []) : [];
  return postRepetition({ accountId, posts }, drafts, now);
}
