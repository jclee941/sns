import { isRecord as object } from "../config/record";
import type { NormalDraft } from "./normal-posts";
import { classifyTrend, isTrendCategory, trendAccessibility, type TrendCategory } from "./card-news-trends";
import { PUBLIC_DATA_KINDS, type PublicDataKind } from "./card-news-public-data";
import { AUTO_PUBLISH_KST_HOUR, automaticPublishWait, cardPublicationDay, DAILY_LIFE_THEME } from "./draft-admission";
export { AUTO_PUBLISH_KST_HOUR, automaticPublishWait, cardPublicationDay, DAILY_LIFE_THEME } from "./draft-admission";

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const CARD_CANDIDATE_TICK_MS = 600_000;
export const CARD_PUBLIC_DATA_SCHEDULE = { 2: "subscription", 4: "benefit", 6: "trade" } as const;
export function cardPublicDataKind(day: string): PublicDataKind | undefined {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return weekday === 2 || weekday === 4 || weekday === 6 ? CARD_PUBLIC_DATA_SCHEDULE[weekday] : undefined;
}
export const isPublicDataKind = (value: unknown): value is PublicDataKind => PUBLIC_DATA_KINDS.some(kind => kind === value);
/** Only the generator runtime file grants scheduled data cards. */
export const cardPublicDataEnabled = (file: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>): boolean =>
  file["SNS_CARD_PUBLIC_DATA"] === "true" &&
  (ambient["SNS_CARD_PUBLIC_DATA"] === undefined || ambient["SNS_CARD_PUBLIC_DATA"] === "true");
/** The two cover questions the news prompt supports: the model's own concrete question or one code-owned hookQuestions entry. */
export const CARD_COVER_HOOKS = ["specific_question", "preset_question"] as const;
export type CardCoverHook = typeof CARD_COVER_HOOKS[number];
export const isCardCoverHook = (value: unknown): value is CardCoverHook => CARD_COVER_HOOKS.includes(value as CardCoverHook);
export interface CardCandidate {
  readonly day: string;
  readonly number: number;
  readonly total: number;
  readonly tick: number;
  /** Durable Telegram request association; operator-generated and historical candidates omit it. */
  readonly requestId?: string;
  /** KST generation-slot hour; absent on historical candidates. */
  readonly slot?: number;
  readonly category?: TrendCategory;
  readonly hard?: boolean;
  /** Which cover question the card used; absent on deal cards and on candidates stored before the cover experiment. */
  readonly coverHook?: CardCoverHook;
  readonly articles: readonly { readonly url: string; readonly title: string }[];
  readonly data?: { readonly kind: PublicDataKind; readonly key: string };
}
/** Only an absent setting gets the default; malformed values tighten admission. */
export const cardCandidateLimit = (value?: string): number =>
  value === undefined ? 5 : /^[1-5]$/.test(value) ? Number(value) : 1;
/** Include the scheduled 23:30 minute even if the process starts a few seconds into it. */
export const dailyRefillOpen = (now: number): boolean =>
  now < Date.parse(`${cardPublicationDay(now)}T23:31:00+09:00`);
/** The credentialed publisher's runtime grants automatic publication; ambient settings can only disable it. */
export const cardAutoPublishEnabled = (file: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>): boolean =>
  file["SNS_CARD_AUTO_PUBLISH"] === "true" &&
  (ambient["SNS_CARD_AUTO_PUBLISH"] === undefined || ambient["SNS_CARD_AUTO_PUBLISH"] === "true");
const CARD_AUTO_ID = /^card-auto-(\d{4}-\d{2}-\d{2})-[1-9]\d*$/u;
export const cardAutomaticRequest = (requestId: string | undefined, now: number): boolean =>
  requestId !== undefined && CARD_AUTO_ID.exec(requestId)?.[1] === cardPublicationDay(now);
/** Operator-requested topic card: `card-owner-<KST day>-1..5`. Same grant as an automatic card, minus window and spacing. */
export const cardOwnerRequest = (requestId: string | undefined, now: number): boolean =>
  requestId !== undefined && new RegExp(`^card-owner-${cardPublicationDay(now)}-[1-5]$`).test(requestId);
export const cardGrantedRequest = (requestId: string | undefined, now: number): boolean =>
  cardAutomaticRequest(requestId, now) || cardOwnerRequest(requestId, now);
/** A requested topic is trimmed, 2 to 40 characters and free of control or line-separator characters. */
export function cardTopicText(text: string): string | null {
  const topic = text.trim(), length = [...topic].length;
  return length >= 2 && length <= 40 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(topic) ? topic : null;
}
/** The automatic grant narrows both publication paths to one card per KST day (owner 2026-11-19, "하루 1회");
 * candidate generation remains independently bounded. */
export const cardPublishLimit = (file: Readonly<Record<string, string>>): number =>
  file["SNS_CARD_AUTO_PUBLISH"] === "true" ? 1 : cardCandidateLimit(file["SNS_CARD_NEWS_CANDIDATES"]);
/** An explicit pause also blocks existing approvals; absence preserves their separate authorization. */
export const dailyLifePublicationEnabled = (file: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>): boolean =>
  file["SNS_DAILY_LIFE"] !== "false" && ambient["SNS_DAILY_LIFE"] !== "false";
/** Only the credentialed publisher file grants automatic daily-life posts; ambient settings can only disable them. */
export const dailyAutoPublishEnabled = (file: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>): boolean =>
  dailyLifePublicationEnabled(file, ambient) && file["SNS_DAILY_AUTO_PUBLISH"] === "true" &&
  (ambient["SNS_DAILY_AUTO_PUBLISH"] === undefined || ambient["SNS_DAILY_AUTO_PUBLISH"] === "true");
/** A daily-life draft's request identity is its KST creation day; there is no owner variant. */
export const dailyLifeRequestId = (createdAt: string): string => `daily-auto-${cardPublicationDay(Date.parse(createdAt))}`;
export const dailyLifeRequest = (requestId: string | undefined, now: number): boolean =>
  requestId === `daily-auto-${cardPublicationDay(now)}`;
export const cardCandidateDay = (draft: Pick<NormalDraft, "createdAt" | "cardCandidate">): string =>
  cardPublicationDay(Date.parse(draft.createdAt));
const cardCandidateDeadline = (draft: Pick<NormalDraft, "createdAt" | "cardCandidate">): number =>
  Date.parse(cardCandidateDay(draft) + "T01:00:00+09:00") + DAY;
export const cardCandidateExpired = (draft: Pick<NormalDraft, "createdAt" | "cardCandidate">, now: number): boolean =>
  now >= cardCandidateDeadline(draft);

/** An explicit request can generate at any time; only the daily count admits it. */
export function cardGenerationGate(history: readonly NormalDraft[], now: number, limit: number):
  "card_daily_generated" | null {
  const cards = history.filter(draft => draft.normalTheme === "card-news" &&
    (draft.persona ?? "eunji") === "eunji" && cardCandidateDay(draft) === cardPublicationDay(now));
  return cards.length >= limit ? "card_daily_generated" : null;
}
/** Owner 2026-11-30 ("다른부분도 분석해줘 지속적유지가능하게 . 반복안되게"): five of six cards in a week were politics
 *  and one story returned after five days, so a topic or article stays used for a week instead of 48 hours. */
export const CARD_TOPIC_REUSE_MS = 7 * DAY;
export const CARD_PUBLIC_DATA_REUSE_MS = 56 * DAY;
/** As with news reuse, a generated card counts even when it was rejected, expired or never published. */
export function recentPublicDataUsed(history: readonly NormalDraft[], now: number): ReadonlySet<string> {
  const used = new Set<string>();
  for (const draft of history) {
    const candidate = draft.cardCandidate, at = Date.parse(draft.createdAt);
    if (draft.normalTheme !== "card-news" || (draft.persona ?? "eunji") !== "eunji" ||
      !candidate?.data || !(at >= now - CARD_PUBLIC_DATA_REUSE_MS && at <= now)) continue;
    used.add(candidate.data.key);
    for (const article of candidate.articles) used.add(article.url);
  }
  return used;
}
/** Status never makes a generated topic fresh again, including rejected/expired previews. Besides topics and articles
 *  the list carries today's categories (`day-category:`), a category published on consecutive calendar days or
 *  consecutive non-public-data news days—plus `politics` on the latest news day—(`recent-category:`, a preference
 *  like today's) and the closing questions of the three newest published cards (`recent-closing:`, prompt data so the
 *  next card asks differently). */
export function recentCardTopics(history: readonly NormalDraft[], now: number): readonly string[] {
  const recent = history.filter(draft => draft.normalTheme === "card-news" && (draft.persona ?? "eunji") === "eunji" &&
    Date.parse(draft.createdAt) >= now - CARD_TOPIC_REUSE_MS);
  const published = recent.filter(draft => draft.status === "published")
    .toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const categoryOf = (draft: NormalDraft): TrendCategory =>
    draft.cardCandidate?.category ?? classifyTrend({ title: [draft.topic ?? "", draft.main].join(" "), news: [] }).category;
  const before = (days: number) => published.filter(draft => cardCandidateDay(draft) === cardPublicationDay(now - days * DAY)).map(categoryOf);
  const yesterday = before(1), repeatedCalendar = before(2).filter(category => yesterday.includes(category));
  const today = cardPublicationDay(now);
  const priorNews = published.filter(draft => draft.cardCandidate?.data === undefined && cardCandidateDay(draft) < today);
  const newsDays = [...new Set(priorNews.map(cardCandidateDay))].sort();
  const catsOnNewsDay = (day: string | undefined) =>
    day === undefined ? [] : priorNews.filter(draft => cardCandidateDay(draft) === day).map(categoryOf);
  const latestNews = catsOnNewsDay(newsDays.at(-1));
  const prevNews = catsOnNewsDay(newsDays.at(-2));
  const repeatedNews = prevNews.filter(category => latestNews.includes(category));
  const repeated = [...new Set([
    ...repeatedCalendar,
    ...repeatedNews,
    ...(latestNews.includes("politics") ? ["politics" as const] : []),
  ])];
  return recent.flatMap(draft => [
      ...(draft.topic === undefined ? [] : [draft.topic]),
      ...(draft.cardCandidate?.articles ?? []).flatMap(article => [`article-url:${article.url}`, `article-title:${article.title}`]),
    ]).concat(recent.filter(draft => cardCandidateDay(draft) === cardPublicationDay(now)).flatMap(draft => {
      const title = [draft.topic ?? "", draft.main].join(" ");
      const category = draft.cardCandidate?.category ?? classifyTrend({ title, news: [] }).category;
      const hard = draft.cardCandidate?.hard ?? trendAccessibility({ category, title, facts: [] }).hard;
      return [`day-category:${category}`, ...(hard ? ["day-hard"] : [])];
    }), repeated.map(category => `recent-category:${category}`),
    published.slice(-3).flatMap(draft => {
      const closing = draft.main.trim().split(/\n+/u).at(-1) ?? "";
      return closing.endsWith("?") ? [`recent-closing:${closing}`] : [];
    }));
}
export function cardCandidateValid(value: unknown, createdAt: string): value is CardCandidate | undefined {
  if (value === undefined) return true; // Historical cards keep their original representation.
  return object(value) && (value.day === cardPublicationDay(Date.parse(createdAt)) ||
    value.slot === undefined && value.day === new Date(Date.parse(createdAt) + 8 * HOUR).toISOString().slice(0, 10)) &&
    (value.slot === undefined || typeof value.slot === "number" && Number.isInteger(value.slot) && value.slot >= 0 && value.slot <= 23) &&
    (value.requestId === undefined || typeof value.requestId === "string" &&
      (CARD_AUTO_ID.test(value.requestId) || /^card-(?:\d+|owner-\d{4}-\d{2}-\d{2}-[1-5])$/.test(value.requestId))) &&
    (value.category === undefined && value.hard === undefined || isTrendCategory(value.category) && typeof value.hard === "boolean") &&
    (value.coverHook === undefined || isCardCoverHook(value.coverHook)) &&
    (value.data === undefined || object(value.data) && Object.keys(value.data).length === 2 &&
      isPublicDataKind(value.data.kind) && typeof value.data.key === "string" && value.data.key.length <= 500 &&
      value.data.key.startsWith(`public-data:${value.data.kind}:`) && value.data.key.length > `public-data:${value.data.kind}:`.length &&
      !/[\p{Cc}\s]/u.test(value.data.key)) &&
    typeof value.total === "number" && Number.isInteger(value.total) && value.total >= 1 && value.total <= 5 &&
    typeof value.number === "number" && Number.isInteger(value.number) && value.number >= 1 && value.number <= value.total &&
    value.tick === Math.floor(Date.parse(createdAt) / CARD_CANDIDATE_TICK_MS) &&
    Array.isArray(value.articles) && value.articles.length <= 10 && value.articles.every(article => {
      if (!object(article) || typeof article.url !== "string" || article.url.length > 2048 ||
        typeof article.title !== "string" || article.title.length === 0 || article.title.length > 500) return false;
      try {
        const url = new URL(article.url);
        return (url.protocol === "https:" || url.protocol === "http:") && url.hostname !== "" && !url.username && !url.password;
      } catch { return false; }
    });
}
