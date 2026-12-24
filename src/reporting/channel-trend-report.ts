// Read-only channel trend and content-type performance summary lines for the daily performance report.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, threadsId } from "../config/record";
import type { GrowthState } from "../growth/growth-state";
import type { TrendDay } from "../growth/growth-trend";

const DAY = 86_400_000;
const fmt = (n: number): string => n.toLocaleString("en-US");
const signed = (n: number): string => (n >= 0 ? `+${n}` : `${n}`);
const isNonNegSafeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function postTypeLabel(post: Record<string, unknown>): string {
  const theme = post["theme"];
  if (theme === "text-story") return "썰";
  if (theme === "card-news") return "카드뉴스";
  if (theme === "webtoon") return "웹툰";
  if (theme === "coupang-deal") return "특가";
  if (theme === "daily-life") return "일상글";
  if (post["kind"] === "ad") return "광고";
  return "일반";
}

async function readPostTypeLine(
  account: { readonly dataDir: string; readonly accountId: string },
  capturedAt: number,
): Promise<string | null> {
  if (!threadsId(account.accountId)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(account.dataDir, `growth-posts-${account.accountId}.json`), "utf8"));
  } catch { // no-excuse-ok: catch (missing or unreadable growth-posts checkpoint omits type breakdown)
    return null;
  }
  if (!isRecord(raw) || raw["version"] !== 1 || raw["accountId"] !== account.accountId || raw["capturedAt"] !== capturedAt || !Array.isArray(raw["posts"])) {
    return null;
  }
  const seen = new Set<string>();
  const groups = new Map<string, { count: number; views: number; replies: number }>();
  for (const post of raw["posts"] as readonly unknown[]) {
    if (!isRecord(post) || !threadsId(post["id"]) || seen.has(post["id"])) return null;
    seen.add(post["id"]);
    const publishedAt = post["publishedAt"];
    const views = post["views"];
    const audienceReplies = post["audienceReplies"];
    if (!isNonNegSafeInt(publishedAt) || !isNonNegSafeInt(views) || !isNonNegSafeInt(audienceReplies)) return null;
    if (publishedAt > capturedAt || capturedAt - publishedAt > 7 * DAY || views <= 0) continue;
    const label = postTypeLabel(post);
    const group = groups.get(label) ?? { count: 0, views: 0, replies: 0 };
    group.count++;
    group.views += views;
    group.replies += audienceReplies;
    groups.set(label, group);
  }
  if (groups.size === 0) return null;
  const ranked = [...groups.entries()]
    .map(([label, g]) => ({
      label,
      count: g.count,
      avgViews: Math.round(g.views / g.count),
      avgReplies: Math.round(g.replies / g.count),
    }))
    .sort((a, b) => b.avgViews - a.avgViews || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  return `최근 7일 게시물 유형별 평균 조회: ${ranked.map(g => `${g.label} ${g.count}편 ${fmt(g.avgViews)}회(답글 ${fmt(g.avgReplies)})`).join(" · ")}`;
}

export async function readChannelTrendLines(input: {
  readonly state: GrowthState;
  readonly daily: readonly TrendDay[];
  readonly account: { readonly dataDir: string; readonly accountId: string };
  readonly capturedAt: number;
  readonly selectedDay: string;
}): Promise<readonly string[]> {
  const lines: string[] = [];
  const accountMetrics = input.state.daily.find(d => d.day === input.selectedDay)?.account
    ?? (input.state.latest?.day === input.selectedDay ? input.state.latest.account : undefined);
  if (accountMetrics !== undefined) {
    const { views, likes, replies, reposts, quotes } = accountMetrics;
    if (views + likes + replies + reposts + quotes > 0) {
      lines.push(
        `계정 최근 7일: 조회 ${fmt(views)}회 · 좋아요 ${fmt(likes)} · 답글 ${fmt(replies)} · 리포스트 ${fmt(reposts)}${quotes > 0 ? ` · 인용 ${fmt(quotes)}` : ""}`,
      );
    }
  }
  const selectedDayMs = Date.parse(`${input.selectedDay}T00:00:00Z`);
  const deltas = input.daily
    .filter((d): d is TrendDay & { readonly net: number } => {
      if (d.net === null) return false;
      const dayMs = Date.parse(`${d.day}T00:00:00Z`);
      return Number.isFinite(selectedDayMs) && Number.isFinite(dayMs) && dayMs <= selectedDayMs && selectedDayMs - dayMs < 7 * DAY;
    })
    .slice(-7);
  if (deltas.length >= 2) {
    const hasGap = deltas.some(d => (d.gapDays ?? 0) > 0);
    const label = hasGap ? `팔로워 증감(최근 ${deltas.length}회 측정)` : `일별 팔로워 증감(최근 ${deltas.length}일)`;
    const formatted = deltas.map(d =>
      (d.gapDays ?? 0) > 0 ? `${d.day.slice(5)} ${signed(d.net)}(${d.gapDays! + 1}일)` : `${d.day.slice(5)} ${signed(d.net)}`,
    ).join(" · ");
    lines.push(`${label}: ${formatted}`);
  }
  const postTypeLine = await readPostTypeLine(input.account, input.capturedAt);
  if (postTypeLine !== null) lines.push(postTypeLine);
  return lines;
}
