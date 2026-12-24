// Read-only reciprocity breakdown (스하리 · 또하리 · 반하리 · 언팔) and mature discovery follow-back cohort metrics.
import { join } from "node:path";
import { kstDay, kstStamp } from "../config/kst";
import { isRecord as record } from "../config/record";
import { dailyConversationTopic } from "../content/conversation";
import { parseAcknowledgement } from "../engagement/reciprocity-comment";
import { createFollowerSnapshotFile, type FollowerSnapshot } from "../engagement/follower-snapshot";
import type { PerformanceConfig } from "./performance-report";

const DAY = 86_400_000;
const ACTIONS = ["follow", "like", "repost"] as const;
const numericId = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,63}$/u.test(value);
const stamp = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const fmt = (n: number): string => n.toLocaleString("ko-KR");

export interface ReciprocityWindowCounts {
  readonly discoveryNew: number;
  readonly discoveryReengage: number;
  readonly discoveryComments: number;
  readonly inboundBundles: number;
  readonly replies: number;
  readonly commentLikes: number;
  readonly followReturns: number;
  readonly unfollowsNonReturner: number;
  readonly unfollowsBackDelete: number;
}

export interface ReciprocityFollowBackCohort {
  readonly totalTargets: number;
  readonly observableTargets: number;
  readonly activeFollowers: number | null;
  readonly everFollowers: number | null;
  readonly activeRate: number | null;
  readonly everRate: number | null;
  readonly snapshotObservedAt: number | null;
}

export interface ReciprocityReport {
  readonly windowLabel: string;
  readonly window: ReciprocityWindowCounts;
  readonly last7Days: ReciprocityWindowCounts;
  readonly followBack: ReciprocityFollowBackCohort;
  readonly conversation?: { measured: number; medianMinutes: number; overHour: number; dailyTopics: number; exchangeOpenings: number };
  readonly lines: readonly string[];
}

type MutableCounts = { -readonly [K in keyof ReciprocityWindowCounts]: number };
const emptyCounts = (): MutableCounts => ({
  discoveryNew: 0,
  discoveryReengage: 0,
  discoveryComments: 0,
  inboundBundles: 0,
  replies: 0,
  commentLikes: 0,
  followReturns: 0,
  unfollowsNonReturner: 0,
  unfollowsBackDelete: 0,
});

function confirmedBundleEffect(entry: Record<string, unknown>): boolean {
  if (entry["status"] === "succeeded" || entry["status"] === "requested") return true;
  const actions = entry["actions"];
  if (record(actions) && ACTIONS.some(action => actions[action] === "done" || actions[action] === "already")) return true;
  const comment = entry["comment"];
  return record(comment) && (comment["status"] === "done" || comment["status"] === "already");
}

function buildUserToWebId(journal: Record<string, unknown>, entries: readonly unknown[]): Map<string, string> {
  const map = new Map<string, string>();
  const identities = journal["actorIdentities"];
  if (Array.isArray(identities)) {
    for (const item of identities) {
      if (!record(item) || typeof item["username"] !== "string" || !numericId(item["webId"])) continue;
      const uname = item["username"].trim().toLowerCase();
      if (uname !== "") map.set(uname, item["webId"]);
    }
  }
  for (const item of entries) {
    if (!record(item) || typeof item["targetUsername"] !== "string" || !numericId(item["targetWebId"])) continue;
    const uname = item["targetUsername"].trim().toLowerCase();
    if (uname !== "") map.set(uname, item["targetWebId"]);
  }
  return map;
}

function eventTimestamp(item: Record<string, unknown>): number | null {
  if (stamp(item["completedAt"])) return item["completedAt"];
  if (stamp(item["attemptedAt"])) return item["attemptedAt"];
  return null;
}

export function summarizeReciprocity(
  journal: unknown,
  snapshot: FollowerSnapshot | undefined,
  options: { readonly now: number; readonly capturedAt: number | null; readonly baselineAt: number | null },
): ReciprocityReport | null {
  if (!record(journal) || !Array.isArray(journal["entries"])) return null;
  const entries = journal["entries"];
  const userToWebId = buildUserToWebId(journal, entries);

  const hasInterval = options.baselineAt !== null && options.capturedAt !== null && options.capturedAt > options.baselineAt;
  const windowFrom = hasInterval ? options.baselineAt! : options.now - DAY;
  const windowTo = hasInterval ? options.capturedAt! : options.now;
  const windowLabel = hasInterval ? `${kstStamp(options.baselineAt!)}~${kstStamp(options.capturedAt!)}` : "최근 24시간";
  const anchor = hasInterval ? options.capturedAt! : options.now;
  const weekFrom = anchor - 7 * DAY;
  const weekTo = anchor;
  const cohortFrom = anchor - 7 * DAY;
  const cohortTo = anchor - DAY;

  const inWindow = (at: number): boolean => at > windowFrom && at <= windowTo;
  const inWeek = (at: number): boolean => at > weekFrom && at <= weekTo;
  const bump = (at: number, fn: (counts: MutableCounts) => void): void => {
    if (inWindow(at)) fn(win);
    if (inWeek(at)) fn(last7);
  };

  const win = emptyCounts();
  const last7 = emptyCounts();
  const engagedUsernames = new Set<string>();
  const engagedWebIds = new Set<string>();
  const cohortTargets = new Map<string, string | null>();

  for (let index = 0; index < entries.length; index++) {
    const raw = entries[index];
    if (!record(raw)) continue;
    const at = eventTimestamp(raw);
    if (at === null) continue;
    const source = raw["source"] === "inbound" ? "inbound" : "discovery";
    const rawUsername = typeof raw["targetUsername"] === "string" ? raw["targetUsername"].trim().toLowerCase() : "";
    const uname = rawUsername !== "" ? rawUsername : null;
    const webId = numericId(raw["targetWebId"]) ? raw["targetWebId"] : (uname !== null ? userToWebId.get(uname) : undefined);
    const isReengage = source === "discovery" && (
      raw["reengage"] === true ||
      (uname !== null && engagedUsernames.has(uname)) ||
      (webId !== undefined && engagedWebIds.has(webId))
    );

    if (raw["status"] === "succeeded") {
      const comment = raw["comment"];
      const hasComment = source === "discovery" && record(comment) && (comment["status"] === "done" || comment["status"] === "already");
      bump(at, counts => {
        if (source === "inbound") counts.inboundBundles++;
        else if (isReengage) counts.discoveryReengage++;
        else counts.discoveryNew++;
        if (hasComment) counts.discoveryComments++;
      });
      if (source === "discovery" && !isReengage && at > cohortFrom && at <= cohortTo) {
        const key = webId !== undefined ? `id:${webId}` : uname !== null ? `u:${uname}` : `row:${index}`;
        const existing = cohortTargets.get(key);
        if (existing === undefined || (existing === null && webId !== undefined)) {
          cohortTargets.set(key, webId ?? null);
        }
      }
    }

    if (confirmedBundleEffect(raw)) {
      if (uname !== null) engagedUsernames.add(uname);
      if (webId !== undefined) engagedWebIds.add(webId);
    }
  }

  // Only newly dispatched replies have an observed completion time attributable to this run.
  const latencies: number[] = [], measured = new Set<string>();
  let dailyTopics = 0, exchangeOpenings = 0;
  if (Array.isArray(journal["acknowledgements"])) {
    for (const ack of journal["acknowledgements"]) {
      if (!record(ack)) continue;
      const at = eventTimestamp(ack);
      if (at === null) continue;
      const comment = ack["comment"];
      const ok = ack["status"] === "succeeded" || (record(comment) && (comment["status"] === "done" || comment["status"] === "already"));
      if (ok) bump(at, counts => { counts.replies++; });
      if (!inWindow(at) || !stamp(ack.completedAt) || !stamp(ack.attemptedAt)) continue;
      const reply = parseAcknowledgement(ack);
      if (reply?.status !== "succeeded" || reply.comment.status !== "done" ||
        reply.proof.observedAt > reply.attemptedAt || reply.attemptedAt > reply.completedAt ||
        measured.has(reply.proof.replyId)) continue;
      measured.add(reply.proof.replyId);
      latencies.push(reply.completedAt - reply.proof.repliedAt);
      if (dailyConversationTopic(reply.incomingText)) dailyTopics++;
      if (/^(?:스하리|반하리|또하리)/u.test(reply.comment.text.normalize("NFKC").replace(/^[\s\p{P}\p{S}]+/u, ""))) exchangeOpenings++;
    }
  }

  if (Array.isArray(journal["commentLikes"])) {
    for (const like of journal["commentLikes"]) {
      if (!record(like) || like["status"] !== "succeeded") continue;
      const at = eventTimestamp(like);
      if (at !== null) bump(at, counts => { counts.commentLikes++; });
    }
  }

  if (Array.isArray(journal["followReturns"])) {
    for (const fr of journal["followReturns"]) {
      if (!record(fr) || fr["status"] !== "succeeded") continue;
      const at = eventTimestamp(fr);
      if (at !== null) bump(at, counts => { counts.followReturns++; });
    }
  }

  if (Array.isArray(journal["unfollows"])) {
    for (const uf of journal["unfollows"]) {
      if (!record(uf) || uf["status"] !== "succeeded") continue;
      const at = eventTimestamp(uf);
      if (at === null) continue;
      const backDelete = uf["origin"] === "back-delete";
      bump(at, counts => {
        if (backDelete) counts.unfollowsBackDelete++;
        else counts.unfollowsNonReturner++;
      });
    }
  }

  const observableIds = [...new Set([...cohortTargets.values()].filter((id): id is string => id !== null))];
  const totalTargets = cohortTargets.size;
  const observableTargets = observableIds.length;
  let followBack: ReciprocityFollowBackCohort;
  if (snapshot !== undefined && observableTargets > 0) {
    const activeIds = new Set<string>();
    const everIds = new Set<string>();
    for (const member of snapshot.members) {
      everIds.add(member.id);
      if (member.disappearedAt === undefined) activeIds.add(member.id);
    }
    const activeFollowers = observableIds.filter(id => activeIds.has(id)).length;
    const everFollowers = observableIds.filter(id => everIds.has(id)).length;
    followBack = {
      totalTargets,
      observableTargets,
      activeFollowers,
      everFollowers,
      activeRate: activeFollowers / observableTargets * 100,
      everRate: everFollowers / observableTargets * 100,
      snapshotObservedAt: snapshot.observedAt,
    };
  } else {
    followBack = {
      totalTargets,
      observableTargets,
      activeFollowers: null,
      everFollowers: null,
      activeRate: null,
      everRate: null,
      snapshotObservedAt: snapshot?.observedAt ?? null,
    };
  }

  const uTotal = win.unfollowsNonReturner + win.unfollowsBackDelete;
  const l7Unfollows = last7.unfollowsNonReturner + last7.unfollowsBackDelete;
  const lines: string[] = [
    `스하리 · 반하리 성과 (${windowLabel})`,
    `스하리: 신규 ${fmt(win.discoveryNew)} · 또하리 ${fmt(win.discoveryReengage)} (댓글 ${fmt(win.discoveryComments)})`,
    `반하리: 답글 ${fmt(win.replies)} · 댓글 좋아요 ${fmt(win.commentLikes)} · 맞팔 ${fmt(win.followReturns)}${win.inboundBundles > 0 ? ` · 보답 묶음 ${fmt(win.inboundBundles)}` : ""}`,
    uTotal === 0
      ? "언팔 정리: 0건"
      : `언팔 정리: ${fmt(uTotal)}건 (미맞팔 ${fmt(win.unfollowsNonReturner)} · 뒷삭 ${fmt(win.unfollowsBackDelete)})`,
    `최근 7일 스하리·반하리: 스하리 ${fmt(last7.discoveryNew)} · 또하리 ${fmt(last7.discoveryReengage)} · 반하리 답글 ${fmt(last7.replies)} · 댓글 좋아요 ${fmt(last7.commentLikes)} · 맞팔 ${fmt(last7.followReturns)}${last7.inboundBundles > 0 ? ` · 보답 ${fmt(last7.inboundBundles)}` : ""} · 언팔 ${fmt(l7Unfollows)}`,
  ];

  let conversation: ReciprocityReport["conversation"];
  if (latencies.length) {
    latencies.sort((a, b) => a - b);
    const middle = Math.floor(latencies.length / 2);
    const median = (latencies[middle]! + latencies[Math.floor((latencies.length - 1) / 2)]!) / 2;
    conversation = { measured: latencies.length, medianMinutes: Math.round(median / 60_000),
      overHour: latencies.filter(ms => ms > 3_600_000).length, dailyTopics, exchangeOpenings };
    lines.push(`신규 답글 ${fmt(conversation.measured)}건 · 일상 키워드 ${fmt(dailyTopics)}건 · 교류어로 시작 ${fmt(exchangeOpenings)}건`,
      `댓글 작성부터 답글 확인까지 중앙값 ${fmt(conversation.medianMinutes)}분 · 1시간 초과 ${fmt(conversation.overHour)}건`);
  }

  if (followBack.totalTargets > 0) {
    if (followBack.activeFollowers !== null && followBack.everFollowers !== null &&
      followBack.activeRate !== null && followBack.everRate !== null) {
      const snapTag = followBack.snapshotObservedAt !== null && options.now - followBack.snapshotObservedAt > DAY
        ? `스냅샷 ${kstDay(followBack.snapshotObservedAt).slice(5)} 기준`
        : "스냅샷 기준";
      const everPart = followBack.everFollowers > followBack.activeFollowers ? ` · 누적 ${followBack.everRate.toFixed(1)}%` : "";
      lines.push(
        `신규 스하리 맞팔(1~7일 전): ${fmt(followBack.activeFollowers)}/${fmt(followBack.observableTargets)}명 유지 (${followBack.activeRate.toFixed(1)}%${everPart}, ${snapTag})`,
      );
    } else if (followBack.observableTargets > 0) {
      lines.push("신규 스하리 맞팔(1~7일 전): 확인 불가 (팔로워 스냅샷 없음)");
    }
  }

  return { windowLabel, window: win, last7Days: last7, followBack, lines, ...(conversation ? { conversation } : {}) };
}

export async function readReciprocityReport(
  account: PerformanceConfig["account"],
  journal: unknown,
  options: { readonly now: number; readonly capturedAt: number | null; readonly baselineAt: number | null; readonly clockSkewMs?: number },
): Promise<ReciprocityReport | null> {
  const skew = options.clockSkewMs ?? 0;
  let snapshot: FollowerSnapshot | undefined;
  try {
    const loaded = await createFollowerSnapshotFile(
      join(account.dataDir, `reciprocity-${account.accountId}-follower-snapshot.json`),
      account.accountId,
    ).read();
    if (loaded !== undefined && loaded.observedAt <= options.now + skew) {
      snapshot = loaded;
    }
  } catch { // no-excuse-ok: catch (a missing, corrupt, or foreign follower snapshot leaves follow-back rate unavailable)
    snapshot = undefined;
  }
  return summarizeReciprocity(journal, snapshot, options);
}
