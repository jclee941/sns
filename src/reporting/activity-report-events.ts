// Read-only source events; legacy delivery keys stay stable while repeated attempts remain distinct.
import type { ThreadsNotice } from "../engagement/threads-notices";
import { confirmedEffect, type ReciprocityActionState, type ReciprocityJournal } from "../engagement/reciprocity-journal";
import type { PersonaId } from "../config/personas";
import type { ActivityEvent, ReporterAccount } from "./activity-report";
import { TOPICS } from "./activity-report-state";
import type { Topic } from "./activity-report-state";
import { readStoredDrafts } from "../content/normal-posts";
import { KST_OFFSET_MS, kstDay, kstStamp } from "../config/kst";
import { isRecord as record } from "../config/record";
import { publicationKind } from "../review/publication-notice";

export class ActivityReportError extends Error {
  constructor(readonly reason: "invalid_config" | "source_invalid" | "telegram_config" | "slack_config" | "busy", readonly detail?: string) {
    super(`Activity report failure: ${reason}`);
  }
}

const PERSONA_LABEL = { eunji: "은지", jieun: "지은" } as const satisfies Record<PersonaId, string>;
export const accountKey = (a: Pick<ReporterAccount, "persona" | "namespace" | "accountId">): string => `${a.persona}:${a.namespace}:${a.accountId}`;

/** Cards are Telegram HTML: every provider or user string passes through esc, and every link carries an escaped URL. */
const esc = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const link = (url: string, label: string): string => `<a href="${esc(url)}">${esc(label)}</a>`;
const kst = (ms: number): string => Number.isFinite(ms) ? kstStamp(ms) : "시각 미상";
/** The settled time when the effect finished, otherwise the attempt time marked as such. */
const when = (attemptedAt: number, completedAt?: number): string => `🕒 ${completedAt === undefined ? `${kst(attemptedAt)} 시도` : kst(completedAt)}`;
const ACTION = { done: "✅", already: "☑️ 이미", uncertain: "❓ 미확정", pending: "➖", requested: "📨 요청" } as const;
const BUNDLE = { intent: "⏳ 예약", uncertain: "❓ 미확정", succeeded: "✅", rejected: "⛔ 중단", requested: "📨 요청" } as const;
/** Only a fresh readback proves an unfollow; a reservation or unconfirmed dispatch is never shown as done. */
const UNFOLLOW = { intent: "⏳ 예약", uncertain: "❓ 확인 안 됨", succeeded: "✅", rejected: "⛔ 안 보냄" } as const;
const TRIGGER = { comment: "받은 댓글", "like-received": "받은 좋아요", "repost-received": "받은 리포스트", "follow-received": "받은 팔로우", none: "계기 미기록" } as const;
const clip = (text: string, size: number): string => { const chars = [...text.replace(/\s+/g, " ").trim()]; return chars.length > size ? `${chars.slice(0, size).join("")}…` : chars.join(""); };
const profile = (username: string): string => `https://www.threads.com/@${username}`;
const user = (username: string): string => link(profile(username), `@${username}`);

export function journalEvents(a: ReporterAccount, journal: ReciprocityJournal): ActivityEvent[] {
  const A = accountKey(a), who = PERSONA_LABEL[a.persona], out: ActivityEvent[] = [];
  const repetitions = new Map<string, number>();
  const attemptKey = (base: string, attemptedAt: number): string => {
    const occurrence = repetitions.get(base) ?? 0;
    repetitions.set(base, occurrence + 1);
    return occurrence === 0 ? base : `${base}:attempt:${occurrence}:${attemptedAt}`;
  };
  // 또하리: a discovery bundle for an actor already engaged by an earlier entry (re-engagement of a followed actor's new post).
  const engaged = new Set<string>();
  for (const e of journal.entries) {
    const topic: Topic = e.source === "discovery" ? "스하리" : "반하리";
    const reengaged = e.source === "discovery" && engaged.has(e.targetUsername), kind = reengaged ? "또하리" : topic;
    if (confirmedEffect(e)) engaged.add(e.targetUsername);
    const trigger = e.proof !== undefined ? "comment" : e.reaction !== undefined ? `${e.reaction.kind}-received` as const : "none";
    const comment = e.comment === undefined ? "" : ` · 댓글 ${ACTION[e.comment.status]}`;
    const commentPermalink = e.comment !== undefined && "permalink" in e.comment ? e.comment.permalink : undefined;
    const mine = commentPermalink !== undefined ? ` · ${link(commentPermalink, "내 댓글")}` : "";
    out.push({ key: `${A}:post:${e.postId}:bundle:${e.status}`, topic, account: A, at: e.completedAt ?? e.attemptedAt,
      facts: { kind: "bundle", state: e.status, source: e.source, target: e.targetUsername, postId: e.postId, trigger,
        follow: e.actions.follow, like: e.actions.like, repost: e.actions.repost, comment: e.comment?.status ?? "none",
        ...(reengaged ? { reengage: true } : {}) },
      ...(commentPermalink === undefined ? {} : { commentPermalink }),
      text: `${BUNDLE[e.status]} <b>${who} ${kind}</b> → ${user(e.targetUsername)}\n` +
        `팔로우 ${ACTION[e.actions.follow]} · 좋아요 ${ACTION[e.actions.like]} · 리포스트 ${ACTION[e.actions.repost]}${comment}\n` +
        `${TRIGGER[trigger]}${mine}\n${when(e.attemptedAt, e.completedAt)}` });
    for (const [action, actionTopic, label] of [["follow", "팔로우기록", "팔로우"], ["like", "좋아요기록", "좋아요"]] as const) {
      const state: ReciprocityActionState | "requested" = e.actions[action];
      if (state === "pending") continue;
      out.push({ key: `${A}:post:${e.postId}:${action}:${state}`, topic: actionTopic, account: A, at: e.attemptedAt,
        facts: { kind: action, state, source: e.source, target: e.targetUsername, postId: e.postId, bundle: e.status, timeKind: "attempted" },
        text: `${ACTION[state]} <b>${who} ${label}</b> → ${user(e.targetUsername)}\n${kind} 교류 ${BUNDLE[e.status]} · ${when(e.attemptedAt)}` });
    }
  }
  for (const r of journal.acknowledgements ?? []) {
    const own = "permalink" in r.comment ? ` · ${link(r.comment.permalink, "내 답글")}` : "";
    out.push({ key: attemptKey(`${A}:ack:${r.proof.replyId}:${r.status}`, r.attemptedAt), topic: "반하리", account: A, at: r.completedAt ?? r.attemptedAt,
      facts: { kind: "ack", state: r.status, target: r.targetUsername, replyId: r.proof.replyId, comment: r.comment.status },
      text: `${BUNDLE[r.status]} <b>${who} 답글</b> → ${link(r.proof.replyPermalink, `@${r.targetUsername} 댓글`)}\n` +
        `“${esc(clip(r.incomingText, 40))}” → “${esc(clip(r.comment.text, 30))}”${r.comment.status === "done" ? "" : ` ${ACTION[r.comment.status]}`}${own}\n` +
        `${when(r.attemptedAt, r.completedAt)}` });
  }
  for (const like of journal.commentLikes ?? []) {
    const state = like.status === "succeeded" ? like.result : like.status;
    const label = like.status === "succeeded" ? ACTION[like.result] : BUNDLE[like.status];
    const completedAt = "completedAt" in like ? like.completedAt : undefined;
    out.push({ key: attemptKey(`${A}:comment-like:${like.proof.replyId}:${state}`, like.attemptedAt), topic: "좋아요기록", account: A, at: completedAt ?? like.attemptedAt,
      facts: { kind: "comment-like", state, source: "incoming-comment", target: like.proof.commenter, replyId: like.proof.replyId,
        replyPermalink: like.proof.replyPermalink, timeKind: completedAt === undefined ? "attempted" : "completed" },
      text: `${label} <b>${who} 댓글 좋아요</b> → ${link(like.proof.replyPermalink, `@${like.proof.commenter} 댓글`)}\n${when(like.attemptedAt, completedAt)}` });
  }
  for (const f of journal.followReturns ?? []) {
    const state = f.status === "succeeded" ? f.action : f.status;
    const label = f.status === "succeeded" ? ACTION[f.action] : f.status === "rejected" ? "⛔ 안 보냄" : BUNDLE[f.status];
    out.push({ key: `${A}:followreturn:${f.targetId}:${f.attemptedAt}:${f.status}`, topic: "팔로우기록", account: A, at: f.completedAt ?? f.attemptedAt,
      facts: { kind: "follow-return", state, target: f.targetUsername, targetId: f.targetId, source: f.source, timeKind: f.completedAt === undefined ? "attempted" : "completed" },
      text: `${label} <b>${who} 맞팔</b> → ${user(f.targetUsername)}\n${when(f.attemptedAt, f.completedAt)}` });
  }
  for (const u of journal.unfollows ?? []) {
    const origin = u.origin === "back-delete" ? "back-delete" : "non-returner";
    out.push({ key: `${A}:unfollow:${u.targetId}:${u.attemptedAt}:${u.status}`, topic: "팔로우기록", account: A, at: u.completedAt ?? u.attemptedAt,
      facts: { kind: "unfollow", state: u.status, origin, target: u.targetUsername, targetId: u.targetId,
        timeKind: u.completedAt === undefined ? "attempted" : "completed" },
      text: `${UNFOLLOW[u.status]} <b>${who} 언팔(${origin === "back-delete" ? "뒷삭" : "미맞팔"})</b> → ${user(u.targetUsername)}\n${when(u.attemptedAt, u.completedAt)}` });
  }
  return out;
}

type DraftKind = "normal" | "community" | "ad";
export interface DraftView {
  readonly id: string; readonly kind: DraftKind; readonly persona?: string; readonly createdAt: string; readonly status: string;
  readonly main: string; readonly images: number; readonly mainId?: string; readonly mainPermalink?: string;
  readonly mainAttemptedAt?: string; readonly mainPublishedAt?: string; readonly publishedAt?: string;
  readonly nativeSchedule?: import("../review/native-schedule-state").NativeScheduleState;
  readonly normalTheme?: string | undefined;
}
const KIND_LABEL = { normal: "일상", community: "교류 초대", ad: "광고" } as const satisfies Record<DraftKind, string>;
const POST_LINK = /^https:\/\/www\.threads\.com\/@([a-z0-9._]{1,30})\/post\/[\w-]+$/;
const ms = (value: string | undefined): number => (value === undefined ? Number.NaN : Date.parse(value));

export function draftEvent(a: ReporterAccount, d: DraftView, notices: readonly ThreadsNotice[] = []): ActivityEvent | null {
  if (d.status === "draft") return null;
  const who = PERSONA_LABEL[a.persona], base = `${a.persona}:post:${d.id}`, published = ms(d.mainPublishedAt ?? d.publishedAt);
  const telegramKind = d.kind === "community" ? "교류" : d.kind === "ad" ? "특가" : publicationKind(d);
  if (d.nativeSchedule !== undefined) {
    const native = d.nativeSchedule, scheduled = d.status === "scheduled";
    const confirmed = notices.find(notice => notice.kind === "published" && notice.draftId === d.id);
    if (scheduled && confirmed?.kind === "published") {
      return { key: `${base}:published`, topic: "게시기록", account: accountKey(a), at: confirmed.publishedAt, telegramKind,
        facts: { kind: "post", draftKind: d.kind, draft: d.id, status: d.status, state: "published", source: "threads-native",
          publishAt: native.publishAt, providerDraftId: native.receipt?.draftId ?? null, postId: confirmed.mediaId, permalink: confirmed.permalink },
        text: `✅ <b>${who} ${KIND_LABEL[d.kind]} 게시</b> Threads 예약 공개 확인${d.images > 0 ? " 📷" : ""}\n` +
          `“${esc(clip(d.main, 60))}”\n${link(confirmed.permalink, "게시물 보기")} · 🕒 ${kst(confirmed.publishedAt)}` };
    }
    return { key: `${base}:${scheduled ? "scheduled" : "schedule_uncertain"}`, topic: "게시기록", account: accountKey(a),
      at: native.verifiedAt ?? native.attemptedAt, telegramKind,
      facts: { kind: "post", draftKind: d.kind, draft: d.id, status: d.status,
        state: scheduled ? "scheduled" : "schedule_uncertain", source: "threads-native",
        publishAt: native.publishAt, providerDraftId: native.receipt?.draftId ?? null, postId: null, permalink: null },
      text: `<b>${who} ${KIND_LABEL[d.kind]} ${scheduled ? "Threads 예약 등록" : "예약 결과 미확정"}</b>\n` +
        `공개 예정: ${kst(native.publishAt)} · 아직 공개 확인 전` };
  }
  const owner = d.mainPermalink === undefined ? undefined : POST_LINK.exec(d.mainPermalink)?.[1];
  const proven = d.mainId !== undefined && /^\d{1,64}$/.test(d.mainId) && owner !== undefined && Number.isFinite(published) &&
    (a.username === undefined || owner === a.username.toLowerCase());
  const attempted = ms(d.mainAttemptedAt), created = ms(d.createdAt);
  const common = { kind: "post", draftKind: d.kind, draft: d.id, status: d.status } as const;
  if (proven && (d.status === "published" || d.status === "partial")) {
    const state = d.status === "published" ? "published" : "partial";
    return { key: `${base}:published`, topic: "게시기록", account: accountKey(a), at: published, telegramKind,
      facts: { ...common, state, permalink: d.mainPermalink ?? null, postId: d.mainId ?? null },
      text: `${state === "published" ? "✅" : "⚠️"} <b>${who} ${KIND_LABEL[d.kind]} 게시</b>${state === "published" ? "" : " 본문만(답글 미완료)"}${d.images > 0 ? " 📷" : ""}\n` +
        `“${esc(clip(d.main, 60))}”\n${d.mainPermalink === undefined ? "" : `${link(d.mainPermalink, "게시물 보기")} · `}🕒 ${kst(published)}` };
  }
  const unconfirmed = d.status === "published";
  return { key: `${base}:${unconfirmed ? "unconfirmed" : "uncertain"}`, topic: "게시기록", account: accountKey(a), at: Number.isFinite(attempted) ? attempted : created,
    telegramKind, facts: { ...common, state: unconfirmed ? "unconfirmed" : "uncertain", permalink: null, postId: null },
    text: `⚠️ <b>${who} ${KIND_LABEL[d.kind]} 게시 ${unconfirmed ? "미확인" : "미확정"}</b>\n` +
      `${unconfirmed ? "게시됨으로 저장됐지만 공개 증거 없음" : "시도 결과 확인 못 함"}\n` +
      `🕒 ${Number.isFinite(attempted) ? `${kst(attempted)} 시도` : `${kst(created)} 작성`}` };
}
const PLAN_FROM_KST_HOUR = 9, WEBTOON_WEEKDAYS = [1, 3, 5];
/** One "today's planned posts" notice per account and KST day, from the first report run at or after 09:00 KST; the key is stable so the ledger sends it once. */
export function plannedPostsEvent(a: ReporterAccount,
  grants: Readonly<Record<"card" | "deal" | "daily" | "webtoon", boolean> & { readonly story?: boolean }>,
  now: number): ActivityEvent | null {
  const shifted = new Date(now + KST_OFFSET_MS), day = kstDay(now);
  if (shifted.getUTCHours() < PLAN_FROM_KST_HOUR) return null;
  const webtoonDay = WEBTOON_WEEKDAYS.includes(shifted.getUTCDay());
  const counts: string[] = [], details: [string, string][] = [];
  if (grants.card) { counts.push("카드뉴스 1개"); details.push(["카드뉴스", "18:00부터 게시 예정"]); }
  if (grants.deal) { counts.push("특가 최대 3개"); details.push(["특가", "12:00·16:00·20:00 게시 예정(조건 충족 시)"]); }
  if (grants.webtoon) {
    if (webtoonDay) { counts.push("웹툰 1개"); details.push(["웹툰", "21:00부터 게시 예정"]); }
    else details.push(["웹툰", "오늘은 없어요(월·수·금)"]);
  }
  if (grants.story) { counts.push("썰 1개"); details.push(["썰", "22:00부터 게시 예정"]); }
  if (grants.daily) { counts.push("일상글 1개"); details.push(["일상글", "22:00부터 게시 예정"]); }
  if (counts.length === 0) return null;
  return { key: `${a.persona}:schedule:${day}`, topic: "게시기록", account: accountKey(a), at: Date.parse(`${day}T0${PLAN_FROM_KST_HOUR}:00:00+09:00`),
    facts: { kind: "schedule", day, card: grants.card, deal: grants.deal, webtoon: grants.webtoon && webtoonDay,
      story: grants.story === true, daily: grants.daily },
    text: counts.join(" · "), telegramKind: "게시", notice: { action: "오늘 게시 예정", details } };
}
/** A deletion of the account's own media, confirmed by an official read after a signed notification. */
export function noticeEvents(a: ReporterAccount, notices: readonly ThreadsNotice[]): ActivityEvent[] {
  const who = PERSONA_LABEL[a.persona];
  return notices.flatMap(notice => notice.kind !== "deleted" ? [] : [{
    key: `${a.persona}:notice:${notice.mediaId}:deleted`, topic: "게시기록" as const, account: accountKey(a), at: notice.deletedAt,
    facts: { kind: "post_deleted", postId: notice.mediaId, draft: notice.draftId ?? null, state: "deleted", source: "threads-webhook" },
    text: `🗑️ <b>${who} 게시물 삭제 확인</b>\n🕒 ${kst(notice.deletedAt)}` }]);
}
const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

/** Ads are excluded from the normal store snapshot, so they are scanned read-only from the same drafts directory. */
export async function adDrafts(dataDir: string): Promise<DraftView[]> {
  const ads: DraftView[] = [];
  for (const { filename: name, value } of await readStoredDrafts(dataDir)) {
    if (!record(value)) throw new ActivityReportError("source_invalid", "draft_shape");
    if (value["kind"] === "normal") continue;
    const { id, createdAt, status, main } = value;
    if ((value["kind"] !== undefined && value["kind"] !== "ad") || typeof id !== "string" || !/^[\w-]+$/.test(id) || name !== `${id}.json` ||
      typeof createdAt !== "string" || typeof main !== "string" || !["draft", "partial", "publishing", "published"].includes(String(status))) {
      throw new ActivityReportError("source_invalid", "ad_shape");
    }
    ads.push({ id, kind: "ad", persona: text(value["persona"]), createdAt, status: String(status), main,
      images: Array.isArray(value["images"]) ? value["images"].length : 0, mainId: text(value["mainId"]), mainPermalink: text(value["mainPermalink"]),
      mainAttemptedAt: text(value["mainAttemptedAt"]), mainPublishedAt: text(value["mainPublishedAt"]), publishedAt: text(value["publishedAt"]) });
  }
  return ads;
}


export const groupByTopic = (events: readonly ActivityEvent[]): Record<Topic, ActivityEvent[]> =>
  Object.fromEntries(TOPICS.map(topic => [topic, events.filter(event => event.topic === topic)])) as Record<Topic, ActivityEvent[]>;
