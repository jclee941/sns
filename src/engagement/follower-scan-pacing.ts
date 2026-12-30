import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord as object } from "../config/record";

/** Progressive cooldown (30m -> 60m -> 120m) after an incomplete full follower scan so 15m fast ticks keep flowing. */
export const FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS = [30 * 60_000, 60 * 60_000, 120 * 60_000] as const;

export const FOLLOWER_SCAN_PACING_REASONS = ["deadline", "incomplete", "malformed", "blocked"] as const;
export type FollowerScanPacingReason = typeof FOLLOWER_SCAN_PACING_REASONS[number];

export type FollowerScanPacing = {
  readonly attemptedAt: number;
  readonly consecutiveIncomplete: number;
  readonly retryAt: number;
  readonly reason: FollowerScanPacingReason;
};

export type FollowerScanPacingStore = {
  read(): Promise<FollowerScanPacing | undefined>;
  save(pacing: FollowerScanPacing | null): Promise<void>;
};

const MAX_BACKOFF_MS = FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS[FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS.length - 1]!;
const validTime = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) &&
  v >= 0 && v <= Number.MAX_SAFE_INTEGER - MAX_BACKOFF_MS;
const validReason = (v: unknown): v is FollowerScanPacingReason =>
  typeof v === "string" && (FOLLOWER_SCAN_PACING_REASONS as readonly string[]).includes(v);

/** Strict, account-bound pacing memory beside the follower snapshot; never authorizes or skips effects. */
export function parseFollowerScanPacing(value: unknown, accountId: string): FollowerScanPacing | null | undefined {
  if (!object(value) || Object.keys(value).length !== 3 || value.version !== 1 || value.accountId !== accountId)
    return undefined;
  if (value.pacing === null) return null;
  const p = value.pacing;
  if (!object(p) || Object.keys(p).length !== 4 || !validTime(p.attemptedAt) || !validTime(p.retryAt) ||
    p.retryAt < p.attemptedAt || typeof p.consecutiveIncomplete !== "number" ||
    !Number.isSafeInteger(p.consecutiveIncomplete) || p.consecutiveIncomplete < 1 ||
    !validReason(p.reason)) return undefined;
  return { attemptedAt: p.attemptedAt, consecutiveIncomplete: p.consecutiveIncomplete, retryAt: p.retryAt, reason: p.reason };
}

export function followerScanPacingActive(pacing: FollowerScanPacing | undefined, now: number): boolean {
  return pacing !== undefined && now >= pacing.attemptedAt && now < pacing.retryAt;
}

export function nextFollowerScanPacing(
  prior: FollowerScanPacing | undefined,
  now: number,
  reason: FollowerScanPacingReason,
): FollowerScanPacing {
  const streak = prior !== undefined && now >= prior.attemptedAt ? prior.consecutiveIncomplete + 1 : 1;
  const backoff = FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS[Math.min(streak - 1, FULL_FOLLOWER_SCAN_RETRY_BACKOFF_MS.length - 1)]!;
  return { attemptedAt: now, consecutiveIncomplete: streak, retryAt: now + backoff, reason };
}

/** Classifies whether an attempted full follower scan failed/truncated and should be paced.
 * Inspects the scan summary first so a completed scan is never paced when a subsequent follow-back hits deadline. */
export function classifyFollowerScanPacing(input: {
  readonly code: number;
  readonly value: {
    readonly status?: string;
    readonly stopReason?: string;
    readonly reason?: string;
    readonly detail?: string;
    readonly followers?: { readonly complete: boolean; readonly malformed: number };
  };
}): FollowerScanPacingReason | undefined {
  const summary = input.value.followers;
  if (summary !== undefined) {
    if (summary.malformed > 0) return "malformed";
    if (!summary.complete) return input.value.stopReason === "deadline" ? "deadline" : "incomplete";
    return undefined;
  }
  if (input.value.stopReason === "deadline") return "deadline";
  if (input.code !== 0 && input.value.status === "blocked" &&
    input.value.reason !== "identity_mismatch" && input.value.reason !== "rate_limit" &&
    !(typeof input.value.detail === "string" && input.value.detail.startsWith("unfollow_"))) {
    return "blocked";
  }
  return undefined;
}

/** Missing or corrupt optional pacing memory only permits a fresh full scan; journal and snapshot history stay untouched. */
export function createFollowerScanPacingFile(path: string, accountId: string): FollowerScanPacingStore {
  return {
    async read(): Promise<FollowerScanPacing | undefined> {
      try {
        const parsed = parseFollowerScanPacing(JSON.parse(await readFile(path, "utf8")), accountId);
        return parsed === null || parsed === undefined ? undefined : parsed;
      } catch (error) {
        if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT"))
          return undefined;
        throw error;
      }
    },
    async save(pacing: FollowerScanPacing | null): Promise<void> {
      await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, pacing }) + "\n", { sync: "file+dir" });
    },
  };
}
