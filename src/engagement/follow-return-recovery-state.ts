import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord as object } from "../config/record";

export const FOLLOW_RECOVERY_BACKOFF = [30 * 60_000, 2 * 3_600_000, 6 * 3_600_000] as const;
const LIMIT = 1000;
export type FollowRecoveryDeferral = {
  readonly targetId: string;
  readonly attemptedAt: number;
  readonly failedAt: number;
  readonly failures: number;
  readonly retryAt: number;
};

/** Account- and attempt-bound read scheduling only; no field proves or permits an outgoing follow. */
export function parseFollowRecovery(value: unknown, accountId: string): readonly FollowRecoveryDeferral[] | null {
  if (!object(value) || Object.keys(value).length !== 3 || value.version !== 1 || value.accountId !== accountId ||
    !Array.isArray(value.entries) || value.entries.length > LIMIT) return null;
  const entries: FollowRecoveryDeferral[] = [], seen = new Set<string>();
  for (const row of value.entries) {
    if (!object(row) || Object.keys(row).length !== 5 || typeof row.targetId !== "string" ||
      !/^[1-9]\d{0,63}$/.test(row.targetId) || typeof row.attemptedAt !== "number" ||
      !Number.isSafeInteger(row.attemptedAt) || row.attemptedAt <= 0 || typeof row.failedAt !== "number" ||
      !Number.isSafeInteger(row.failedAt) || row.failedAt < row.attemptedAt || typeof row.failures !== "number" ||
      !Number.isInteger(row.failures) || row.failures < 1 || row.failures > FOLLOW_RECOVERY_BACKOFF.length ||
      !Number.isSafeInteger(row.retryAt) ||
      row.retryAt !== row.failedAt + FOLLOW_RECOVERY_BACKOFF[row.failures - 1] ||
      seen.has(`${row.targetId}:${row.attemptedAt}`)) return null;
    seen.add(`${row.targetId}:${row.attemptedAt}`);
    entries.push({ targetId: row.targetId, attemptedAt: row.attemptedAt, failedAt: row.failedAt,
      failures: row.failures, retryAt: row.retryAt as number });
  }
  return entries;
}

export async function readFollowRecoveryFile(path: string, accountId: string): Promise<readonly FollowRecoveryDeferral[]> {
  try { return parseFollowRecovery(JSON.parse(await readFile(path, "utf8")), accountId) ?? []; }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

/** The reciprocity store owns the account lock and retains it if a durable write fails. */
export async function writeFollowRecoveryFile(path: string, accountId: string, entries: readonly FollowRecoveryDeferral[]): Promise<void> {
  await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, entries }) + "\n", { sync: "file+dir" });
}
