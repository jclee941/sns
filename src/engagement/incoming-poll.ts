import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord } from "../config/record";
import type { Candidate } from "./incoming-candidates";

export const POLL_INTERVAL_MS = 10 * 60_000;
const MAX_RECENT_AGE = 60 * 60_000;
const MAX_HINTS = 5;

/** A recent activity card or signed notification supplies a lookup hint only. No comment body or permission is cached. */
function hint(value: unknown, owner: string, now: number): value is Candidate {
  return isRecord(value) && typeof value.commenter === "string" && value.commenter !== owner &&
    typeof value.path === "string" && /^\/@([a-z0-9._]{1,30})\/post\/[a-zA-Z0-9_-]{1,64}$/u.exec(value.path)?.[1] === value.commenter &&
    (value.id === null || typeof value.id === "string" && /^[1-9]\d{0,63}$/u.test(value.id)) &&
    typeof value.cardAt === "number" && Number.isSafeInteger(value.cardAt) &&
    (value.cardAt === 0 && value.id !== null || value.cardAt > 0 && value.cardAt <= now && now - value.cardAt <= MAX_RECENT_AGE);
}

/** The existing poll clock owns only the unfinished portion of this interval. The journal still owns every effect. */
export function incomingPollClock(dataDir: string, accountId: string, owner: string) {
  const path = join(dataDir, `incoming-poll-${accountId}.json`);
  return {
    async read(now: number): Promise<{ polledAt: number; remaining: readonly Candidate[] }> {
      let value: unknown;
      try { value = JSON.parse(await readFile(path, "utf8")); }
      catch (error) {
        if (!(error instanceof SyntaxError || error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
      if (!isRecord(value) || typeof value.polledAt !== "number" || !Number.isSafeInteger(value.polledAt) ||
        value.polledAt > now || now - value.polledAt >= POLL_INTERVAL_MS) return { polledAt: 0, remaining: [] };
      const remaining = value.version === 1 && value.accountId === accountId && value.owner === owner &&
        Array.isArray(value.remaining) && value.remaining.length <= MAX_HINTS
        ? value.remaining.filter((row): row is Candidate => hint(row, owner, now)) : [];
      return { polledAt: value.polledAt, remaining };
    },
    async mark(polledAt: number, remaining: readonly Candidate[] = [], now = polledAt): Promise<void> {
      const unique = new Map(remaining.filter(row => hint(row, owner, now))
        .map(({ path, commenter, id, cardAt }) => [path, { path, commenter, id, cardAt }]));
      const next = [...unique.values()].slice(0, MAX_HINTS);
      const record = { version: 1, polledAt, ...(next.length ? { accountId, owner, remaining: next } : {}) };
      await writeFileAtomic(path, JSON.stringify(record) + "\n", { sync: "file+dir" });
    },
  };
}
