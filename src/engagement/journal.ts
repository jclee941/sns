import { mkdir, readFile, rmdir } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import { isRecord as object, threadsId } from "../config/record";
import type { EngagementFailure } from "./api";

const DAY_MS = 86_400_000;

export type JournalEntry =
  | { readonly status: "intent" | "uncertain" | "rejected"; readonly postId: string; readonly attemptedAt: number }
  | { readonly status: "succeeded"; readonly postId: string; readonly attemptedAt: number; readonly completedAt: number; readonly repostId: string };

export interface Journal {
  readonly version: 1;
  readonly accountId: string;
  readonly updatedAt: number;
  readonly entries: readonly JournalEntry[];
}

export type RepostPlan =
  | { readonly status: "planned"; readonly accountId: string; readonly postId: string; readonly used: number; readonly limit: number }
  | { readonly status: "already_handled"; readonly entry: JournalEntry }
  | { readonly status: "quota"; readonly used: number; readonly limit: number; readonly retryAt: number | null }
  | EngagementFailure;

export class EngagementStateError extends Error {
  constructor(readonly reason: "invalid_journal" | "io") {
    super(`Engagement state failure: ${reason}. Stop and inspect the account journal before retrying.`);
  }
}

function errno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseEntry(value: unknown): JournalEntry {
  if (object(value) && threadsId(value.postId) && timestamp(value.attemptedAt)) {
    const base = { postId: value.postId, attemptedAt: value.attemptedAt };
    switch (value.status) {
      case "intent": case "uncertain": case "rejected":
        return { ...base, status: value.status };
      case "succeeded":
        if (timestamp(value.completedAt) && value.completedAt >= value.attemptedAt && threadsId(value.repostId)) {
          return { ...base, status: "succeeded", completedAt: value.completedAt, repostId: value.repostId };
        }
    }
  }
  throw new EngagementStateError("invalid_journal");
}

export function createJournalStore(dataDir: string, accountId: string) {
  const path = join(dataDir, `engagement-${accountId}.json`);
  const lockPath = `${path}.lock`;
  return {
    async read(): Promise<Journal> {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if (errno(error, "ENOENT")) return { version: 1, accountId, updatedAt: 0, entries: [] };
        throw new EngagementStateError("io");
      }
      try {
        const value: unknown = JSON.parse(text);
        if (!object(value) || value.version !== 1 || value.accountId !== accountId || !timestamp(value.updatedAt) || !Array.isArray(value.entries)) {
          throw new EngagementStateError("invalid_journal");
        }
        const updatedAt = value.updatedAt;
        const entries = value.entries.map(parseEntry);
        if (new Set(entries.map((entry) => entry.postId)).size !== entries.length ||
          entries.some((entry) => entry.attemptedAt > updatedAt ||
            (entry.status === "succeeded" && entry.completedAt > updatedAt))) {
          throw new EngagementStateError("invalid_journal");
        }
        return { version: 1, accountId, updatedAt: value.updatedAt, entries };
      } catch (error) {
        if (error instanceof SyntaxError) throw new EngagementStateError("invalid_journal");
        throw error;
      }
    },
    async save(journal: Journal): Promise<void> {
      try {
        await writeFileAtomic(path, JSON.stringify(journal) + "\n", { sync: "file+dir", syncDirectory: dataDir });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new EngagementStateError("io");
      }
    },
    async lock(): Promise<boolean> {
      try {
        await mkdir(dataDir, { recursive: true });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new EngagementStateError("io");
      }
      try {
        await mkdir(lockPath, { mode: 0o700 });
        return true;
      } catch (error) {
        if (errno(error, "EEXIST")) return false;
        throw new EngagementStateError("io");
      }
    },
    async unlock(): Promise<void> {
      try {
        await rmdir(lockPath);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new EngagementStateError("io");
      }
    },
  };
}

export function evaluateRepost(journal: Journal, input: { readonly postId: string; readonly now: number; readonly cap: number }): RepostPlan {
  const prior = journal.entries.find((entry) => entry.postId === input.postId);
  if (prior?.status === "succeeded" || prior?.status === "rejected") return { status: "already_handled", entry: prior };
  const unresolved = journal.entries.find((entry) => entry.status === "intent" || entry.status === "uncertain");
  if (unresolved) return { status: "uncertain", reason: "unresolved_journal", postId: unresolved.postId };
  if (input.now < journal.updatedAt) return { status: "wait", reason: "clock_rollback", retryAt: journal.updatedAt };
  const recent = journal.entries.flatMap((entry) => entry.status === "succeeded" && entry.completedAt > input.now - DAY_MS ? [entry.completedAt] : []);
  if (recent.length >= input.cap) {
    // When the cap was lowered, enough old successes must expire, not just the oldest one.
    const expiry = recent.sort((a, b) => a - b)[recent.length - input.cap];
    return { status: "quota", used: recent.length, limit: input.cap, retryAt: input.cap === 0 || expiry === undefined ? null : expiry + DAY_MS };
  }
  return { status: "planned", accountId: journal.accountId, postId: input.postId, used: recent.length, limit: input.cap };
}
