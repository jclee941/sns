import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FollowerSnapshot } from "../../../src/engagement/follower-snapshot";
import { createFollowerSnapshotFile } from "../../../src/engagement/follower-snapshot";
import { readReciprocityReport, summarizeReciprocity } from "../../../src/reporting/reciprocity-report";
import { createTempDir, removeTempDir } from "../shared/temp-dir";

const ACCOUNT_ID = "7001";
const OWNER_USER = "eunji.owner";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const kst = (day: string, clock: string) => Date.parse(`${day}T${clock}:00+09:00`);

let root = "";
beforeEach(async () => { root = await createTempDir("reciprocity-report-"); });
afterEach(async () => { await removeTempDir(root); });

test("conversation timing covers newly confirmed unique replies only and keeps daily keywords separate from exchange openings", () => {
  const now = kst("2026-12-17", "13:00"), window = { now, baselineAt: null, capturedAt: null };
  const reply = (id: string, minutes: number, text: string, incomingText: string) => ({
    targetUsername: "actor", status: "succeeded", attemptedAt: now - 1000, completedAt: now, incomingText,
    proof: { parentId: "111", replyId: id, commenter: "actor", parentPermalink: "https://www.threads.com/@owner/post/Root",
      replyPermalink: `https://www.threads.com/@actor/post/R${id}`, repliedAt: now - minutes * 60_000, observedAt: now - 2000 },
    comment: { status: "done", text, permalink: `https://www.threads.com/@owner/post/A${id}` },
  });
  const a = reply("123", 5, "맛있는 거 먹자", "오늘 점심은 떡볶이야"), b = reply("124", 65, "반하리 고마워", "반하리!");
  const historical = reply("125", 10, "좋아", "산책하자");
  const acknowledgements = [a, a, b, { ...historical, comment: { ...historical.comment, status: "already" } },
    { ...historical, status: "uncertain" }, { ...historical, completedAt: now + HOUR }, { status: "succeeded", completedAt: now }];
  const report = summarizeReciprocity({ entries: [], acknowledgements }, undefined, window);
  expect(report?.conversation).toEqual({ measured: 2, medianMinutes: 35, overHour: 1, dailyTopics: 1, exchangeOpenings: 1 });
  expect(report?.lines.join("\n")).toContain("댓글 작성부터 답글 확인까지 중앙값 35분 · 1시간 초과 1건");
  expect(summarizeReciprocity({ entries: [] }, undefined, window)?.conversation).toBeUndefined();
});

test("summarizeReciprocity separates discovery, reengage, inbound, replies, likes, followReturns, and unfollows across interval and 7d", () => {
  const baselineAt = kst("2026-12-14", "18:37");
  const capturedAt = kst("2026-12-15", "18:37");
  const now = kst("2026-12-15", "18:40");
  const journal = {
    version: 1,
    accountId: ACCOUNT_ID,
    updatedAt: now,
    entries: [
      // Before 7d window, establishes prior confirmed engagement for legacy reengage detection.
      { source: "discovery", targetUsername: "legacy_friend", targetWebId: "100", postId: "1", attemptedAt: capturedAt - 8 * DAY, completedAt: capturedAt - 8 * DAY, status: "succeeded", actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } },
      // Inside 7d but outside 24h interval (3d ago): enters 7d + mature cohort.
      { source: "discovery", targetUsername: "cohort_a", targetWebId: "101", postId: "2", attemptedAt: capturedAt - 3 * DAY, completedAt: capturedAt - 3 * DAY, status: "succeeded", reengage: false, actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } },
      // Inside 24h interval (not mature for follow-back cohort).
      { source: "discovery", targetUsername: "new_today", targetWebId: "102", postId: "3", attemptedAt: baselineAt + HOUR, completedAt: baselineAt + HOUR, status: "succeeded", reengage: false, actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "already" } },
      // Reengage detected via explicit flag.
      { source: "discovery", targetUsername: "re_flag", targetWebId: "103", postId: "4", attemptedAt: baselineAt + 2 * HOUR, completedAt: baselineAt + 2 * HOUR, status: "succeeded", reengage: true, actions: { follow: "already", like: "done", repost: "done" } },
      // Reengage detected via prior confirmed engagement without explicit flag.
      { source: "discovery", targetUsername: "legacy_friend", postId: "5", attemptedAt: baselineAt + 3 * HOUR, completedAt: baselineAt + 3 * HOUR, status: "succeeded", actions: { follow: "already", like: "done", repost: "done" }, comment: { status: "done" } },
      // Inbound reciprocity bundle.
      { source: "inbound", targetUsername: "fan_1", targetWebId: "104", postId: "6", attemptedAt: baselineAt + 4 * HOUR, completedAt: baselineAt + 4 * HOUR, status: "succeeded", actions: { follow: "done", like: "done", repost: "done" }, comment: { status: "done" } },
      // Rejected discovery attempt must not count.
      { source: "discovery", targetUsername: "failed_user", targetWebId: "105", postId: "7", attemptedAt: baselineAt + 5 * HOUR, completedAt: baselineAt + 5 * HOUR, status: "rejected", actions: { follow: "pending", like: "pending", repost: "pending" } },
    ],
    acknowledgements: [
      { attemptedAt: capturedAt - 2 * DAY, completedAt: capturedAt - 2 * DAY, status: "succeeded", comment: { status: "done" } },
      { attemptedAt: baselineAt + HOUR, completedAt: baselineAt + HOUR, status: "succeeded", comment: { status: "done" } },
      { attemptedAt: baselineAt + 2 * HOUR, status: "intent", comment: { status: "done" } },
    ],
    commentLikes: [
      { attemptedAt: capturedAt - 4 * DAY, completedAt: capturedAt - 4 * DAY, status: "succeeded" },
      { attemptedAt: baselineAt + HOUR, completedAt: baselineAt + HOUR, status: "succeeded" },
      { attemptedAt: baselineAt + 2 * HOUR, completedAt: baselineAt + 2 * HOUR, status: "rejected" },
    ],
    followReturns: [
      { attemptedAt: capturedAt - 2 * DAY, completedAt: capturedAt - 2 * DAY, status: "succeeded" },
      { attemptedAt: baselineAt + HOUR, completedAt: baselineAt + HOUR, status: "succeeded" },
    ],
    unfollows: [
      { origin: "non-returner", attemptedAt: baselineAt + HOUR, completedAt: baselineAt + HOUR, status: "succeeded" },
      { origin: "back-delete", attemptedAt: baselineAt + 2 * HOUR, completedAt: baselineAt + 2 * HOUR, status: "succeeded" },
      { origin: "non-returner", attemptedAt: capturedAt - 3 * DAY, completedAt: capturedAt - 3 * DAY, status: "succeeded" },
    ],
  };

  const snapshot: FollowerSnapshot = {
    ownerId: ACCOUNT_ID,
    ownerUsername: OWNER_USER,
    observedAt: now - HOUR,
    members: [
      { id: "101", firstSeen: capturedAt - 2 * DAY, lastSeen: now - HOUR },
    ],
  };

  const report = summarizeReciprocity(journal, snapshot, { now, capturedAt, baselineAt });
  expect(report).not.toBeNull();
  expect(report!.windowLabel).toBe("12/14 18:37~12/15 18:37");
  expect(report!.window).toEqual({
    discoveryNew: 1,
    discoveryReengage: 2,
    discoveryComments: 2,
    inboundBundles: 1,
    replies: 2,
    commentLikes: 1,
    followReturns: 1,
    unfollowsNonReturner: 1,
    unfollowsBackDelete: 1,
  });
  expect(report!.last7Days).toEqual({
    discoveryNew: 2,
    discoveryReengage: 2,
    discoveryComments: 3,
    inboundBundles: 1,
    replies: 3,
    commentLikes: 2,
    followReturns: 2,
    unfollowsNonReturner: 2,
    unfollowsBackDelete: 1,
  });
  expect(report!.followBack).toEqual({
    totalTargets: 1,
    observableTargets: 1,
    activeFollowers: 1,
    everFollowers: 1,
    activeRate: 100,
    everRate: 100,
    snapshotObservedAt: now - HOUR,
  });
  expect(report!.lines).toEqual([
    "스하리 · 반하리 성과 (12/14 18:37~12/15 18:37)",
    "스하리: 신규 1 · 또하리 2 (댓글 2)",
    "반하리: 답글 2 · 댓글 좋아요 1 · 맞팔 1 · 보답 묶음 1",
    "언팔 정리: 2건 (미맞팔 1 · 뒷삭 1)",
    "최근 7일 스하리·반하리: 스하리 2 · 또하리 2 · 반하리 답글 3 · 댓글 좋아요 2 · 맞팔 2 · 보답 1 · 언팔 3",
    "신규 스하리 맞팔(1~7일 전): 1/1명 유지 (100.0%, 스냅샷 기준)",
  ]);
});

test("summarizeReciprocity falls back to 최근 24시간 without baseline and resolves actorIdentities + disappeared followers", () => {
  const now = kst("2026-12-15", "20:00");
  const journal = {
    actorIdentities: [{ username: "alice", webId: "201", observedAt: now - 5 * DAY, postId: "1", attemptedAt: now - 5 * DAY, kind: "bundle" }],
    entries: [
      { source: "discovery", targetUsername: "alice", postId: "10", attemptedAt: now - 3 * DAY, completedAt: now - 3 * DAY, status: "succeeded", reengage: false },
      // Duplicate target within the cohort deduplicates to 1 observable target.
      { source: "discovery", targetUsername: "alice", targetWebId: "201", postId: "11", attemptedAt: now - 2 * DAY, completedAt: now - 2 * DAY, status: "succeeded", reengage: false },
      // Second mature target who followed then unfollowed (disappearedAt set).
      { source: "discovery", targetUsername: "bob", targetWebId: "202", postId: "12", attemptedAt: now - 4 * DAY, completedAt: now - 4 * DAY, status: "succeeded", reengage: false },
      // Too fresh (<24h) and too old (>7d) excluded from 1~7d cohort.
      { source: "discovery", targetUsername: "fresh", targetWebId: "203", postId: "13", attemptedAt: now - 3 * HOUR, completedAt: now - 3 * HOUR, status: "succeeded", reengage: false },
      { source: "discovery", targetUsername: "ancient", targetWebId: "204", postId: "14", attemptedAt: now - 8 * DAY, completedAt: now - 8 * DAY, status: "succeeded", reengage: false },
    ],
  };
  const snapshot: FollowerSnapshot = {
    ownerId: ACCOUNT_ID,
    ownerUsername: OWNER_USER,
    observedAt: now - 2 * DAY,
    members: [
      { id: "201", firstSeen: now - 3 * DAY, lastSeen: now - 2 * DAY },
      { id: "202", firstSeen: now - 4 * DAY, lastSeen: now - 3 * DAY, disappearedAt: now - 2 * DAY },
    ],
  };

  const report = summarizeReciprocity(journal, snapshot, { now, capturedAt: null, baselineAt: null });
  expect(report).not.toBeNull();
  expect(report!.windowLabel).toBe("최근 24시간");
  expect(report!.window.discoveryNew).toBe(1);
  expect(report!.followBack).toEqual({
    totalTargets: 2,
    observableTargets: 2,
    activeFollowers: 1,
    everFollowers: 2,
    activeRate: 50,
    everRate: 100,
    snapshotObservedAt: now - 2 * DAY,
  });
  expect(report!.lines.at(-1)).toBe("신규 스하리 맞팔(1~7일 전): 1/2명 유지 (50.0% · 누적 100.0%, 스냅샷 12-13 기준)");
  expect(summarizeReciprocity(null, snapshot, { now, capturedAt: null, baselineAt: null })).toBeNull();
  expect(summarizeReciprocity({}, snapshot, { now, capturedAt: null, baselineAt: null })).toBeNull();
});

test("readReciprocityReport leaves follow-back unavailable instead of 0% when snapshot is missing, corrupt, or future-dated", async () => {
  const now = kst("2026-12-15", "18:40");
  const journal = {
    entries: [
      { source: "discovery", targetUsername: "mature", targetWebId: "301", postId: "21", attemptedAt: now - 2 * DAY, completedAt: now - 2 * DAY, status: "succeeded", reengage: false },
    ],
  };
  const account = { persona: "eunji" as const, accountId: ACCOUNT_ID, username: OWNER_USER, dataDir: root };

  // 1. Missing snapshot file.
  const missing = await readReciprocityReport(account, journal, { now, capturedAt: now, baselineAt: now - DAY, clockSkewMs: 300_000 });
  expect(missing?.followBack).toMatchObject({ totalTargets: 1, observableTargets: 1, activeFollowers: null, activeRate: null });
  expect(missing?.lines.at(-1)).toBe("신규 스하리 맞팔(1~7일 전): 확인 불가 (팔로워 스냅샷 없음)");

  // 2. Corrupt snapshot file.
  const snapPath = join(root, `reciprocity-${ACCOUNT_ID}-follower-snapshot.json`);
  await writeFile(snapPath, "{broken");
  const corrupt = await readReciprocityReport(account, journal, { now, capturedAt: now, baselineAt: now - DAY, clockSkewMs: 300_000 });
  expect(corrupt?.followBack.activeRate).toBeNull();
  expect(corrupt?.lines.at(-1)).toBe("신규 스하리 맞팔(1~7일 전): 확인 불가 (팔로워 스냅샷 없음)");

  // 3. Future-dated snapshot beyond clock skew.
  await writeFile(snapPath, JSON.stringify({
    version: 1,
    accountId: ACCOUNT_ID,
    snapshot: {
      ownerId: ACCOUNT_ID,
      ownerUsername: OWNER_USER,
      observedAt: now + 300_001,
      members: [{ id: "301", firstSeen: now - DAY, lastSeen: now + 300_001 }],
    },
  }));
  const future = await readReciprocityReport(account, journal, { now, capturedAt: now, baselineAt: now - DAY, clockSkewMs: 300_000 });
  expect(future?.followBack.activeFollowers).toBeNull();
  expect(future?.lines.at(-1)).toBe("신규 스하리 맞팔(1~7일 전): 확인 불가 (팔로워 스냅샷 없음)");
});
