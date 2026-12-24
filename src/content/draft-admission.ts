import { KST_OFFSET_MS, kstDay } from "../config/kst";
import { DEAL_DAILY_CAP } from "./deal-source";
import type { NormalDraft, NormalSnapshot } from "./normal-posts";
import { ownerDeleted } from "./publication-absence";
import { TEXT_STORY_PUBLISH_HOUR, TEXT_STORY_THEME } from "./story-policy";
import { WEBTOON_PUBLISH_HOUR, WEBTOON_THEME } from "./webtoon-policy";

const HOUR = 3_600_000;

/** An invitation (theme reciprocity-invite) that carries one image under its own style, so text-only selection can never pick it. */
export const INVITE_THEME = "reciprocity-invite";
/** Draft marker of the one automatic daily-life photo post. */
export const DAILY_LIFE_THEME = "daily-life";
/** At most two invitation posts (text or photo) go live per posting window. */
export const WINDOW_CAP = 2;

/** Candidate and publication quotas both reset at KST calendar midnight. */
export const cardPublicationDay = (now: number): string => kstDay(now);

/** Owner 2026-11-19 ("게시시각: 18시 카드·20시 특가·22시 일상"): the KST hour of its own day from which an automatic card,
 * deal or daily-life post may go out. */
export const AUTO_PUBLISH_KST_HOUR = { card: 18, deal: 20, daily: 22, story: TEXT_STORY_PUBLISH_HOUR, webtoon: WEBTOON_PUBLISH_HOUR } as const;

/** The instant an automatic publication must wait for, or null once the current KST day's start hour has passed. */
export function automaticPublishWait(kind: keyof typeof AUTO_PUBLISH_KST_HOUR, now: number): number | null {
  const start = Date.parse(`${kstDay(now)}T${AUTO_PUBLISH_KST_HOUR[kind]}:00:00+09:00`);
  return now < start ? start : null;
}

type Window = { readonly start: number; readonly end: number };
/** Posting window 17:00-01:00 KST that contains the instant, or null outside it. */
export function postingWindow(at: number): Window | null {
  const kst = new Date(at + KST_OFFSET_MS), hour = kst.getUTCHours();
  if (hour >= 1 && hour < 17) return null;
  const midnight = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate());
  const start = (hour >= 17 ? midnight + 17 * HOUR : midnight - 7 * HOUR) - KST_OFFSET_MS;
  return { start, end: start + 8 * HOUR };
}

/** When each Eunji post went, or may have gone, live: its publication time, else the attempt time of an unresolved one. */
function eunjiPosts(snapshot: NormalSnapshot): readonly { readonly at: number; readonly invitation: boolean }[] {
  return snapshot.drafts.filter(draft => (draft.persona ?? "eunji") === "eunji" && draft.status !== "draft").flatMap(draft => {
    if (draft.nativeSchedule !== undefined) return [{ at: draft.nativeSchedule.publishAt, invitation: draft.normalTheme === INVITE_THEME }];
    const when = draft.status === "publishing" ? draft.mainAttemptedAt : draft.publishedAt ?? draft.mainPublishedAt ?? draft.mainAttemptedAt;
    const at = when === undefined ? Number.NaN : Date.parse(when);
    return Number.isFinite(at) ? [{ at, invitation: draft.normalTheme === INVITE_THEME }] : [];
  });
}

/** Existing originals keep their KST calendar-day cap; card-news alone has a separate bounded daily quota. */
export function dailyPostGate(snapshot: NormalSnapshot, now: number,
  card?: { readonly draft: NormalDraft; readonly candidates: number }): "daily_cap_reached" | null {
  if (card?.draft.normalTheme === "coupang-deal") {
    // Owner 2026-12-08: up to 3 deals per KST day. A deal the owner deleted from Threads, verified absent by Graph,
    // no longer holds a slot.
    return snapshot.drafts.filter(draft => draft.normalTheme === "coupang-deal" && (draft.persona ?? "eunji") === "eunji" && !ownerDeleted(draft) &&
      [draft.mainAttemptedAt, draft.publishedAt, draft.mainPublishedAt].some(at =>
        at !== undefined && Number.isFinite(Date.parse(at)) && kstDay(Date.parse(at)) === kstDay(now))).length >= DEAL_DAILY_CAP
      ? "daily_cap_reached" : null;
  }
  const theme = card?.draft.normalTheme;
  if (theme === DAILY_LIFE_THEME || theme === WEBTOON_THEME || theme === TEXT_STORY_THEME) {
    // Owner 2026-11-19 "각1회" & 2026-12-08 text-story: one automatic post per KST day in its own independent lane.
    return snapshot.drafts.some(draft => draft.normalTheme === theme && (draft.persona ?? "eunji") === "eunji" &&
      [draft.mainAttemptedAt, draft.publishedAt, draft.mainPublishedAt].some(at =>
        at !== undefined && Number.isFinite(Date.parse(at)) && kstDay(Date.parse(at)) === kstDay(now)))
      ? "daily_cap_reached" : null;
  }
  snapshot = { ...snapshot, drafts: snapshot.drafts.filter(draft => draft.normalTheme !== "coupang-deal" &&
    draft.normalTheme !== WEBTOON_THEME && draft.normalTheme !== TEXT_STORY_THEME) };
  if (card?.draft.normalTheme === "card-news") {
    const cards = snapshot.drafts.filter(draft => draft.normalTheme === "card-news" && (draft.persona ?? "eunji") === "eunji");
    const used = cards.filter(draft => [draft.mainAttemptedAt, draft.publishedAt, draft.mainPublishedAt]
      .some(at => at !== undefined && Number.isFinite(Date.parse(at)) && kstDay(Date.parse(at)) === kstDay(now))).length;
    const others = { ...snapshot, drafts: snapshot.drafts.filter(draft => draft.normalTheme !== "card-news") };
    return dailyPostGate(others, now) ?? (used >= card.candidates ? "daily_cap_reached" : null);
  }
  const day = Math.floor((now + KST_OFFSET_MS) / (24 * HOUR));
  const publishedOrOpen = eunjiPosts(snapshot).some(post => Math.floor((post.at + KST_OFFSET_MS) / (24 * HOUR)) === day);
  const attempted = snapshot.drafts.some(draft => {
    const at = Date.parse(draft.mainAttemptedAt ?? "");
    return (draft.persona ?? "eunji") === "eunji" && Number.isFinite(at) &&
      Math.floor((at + KST_OFFSET_MS) / (24 * HOUR)) === day;
  });
  return publishedOrOpen || attempted ? "daily_cap_reached" : null;
}

export type PostGate = "outside_window" | "spacing" | "window_cap_reached" | "daily_cap_reached";
/** A post made now: inside 17:00-01:00 KST, an hour after Eunji's last post, and for an invitation below the window's cap. */
export function postingGate(snapshot: NormalSnapshot, now: number, invitation: boolean): PostGate | null {
  const window = postingWindow(now);
  if (window === null) return "outside_window";
  const posts = eunjiPosts(snapshot);
  if (posts.some(post => Math.abs(now - post.at) < HOUR)) return "spacing";
  const invitations = posts.filter(post => post.invitation && post.at >= window.start && post.at < window.end).length;
  return invitation && invitations >= WINDOW_CAP ? "window_cap_reached" : null;
}
