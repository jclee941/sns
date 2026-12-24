import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord as object } from "../config/record";

const TTL = {
  ineligible: 6 * 3_600_000,
  target_unavailable: 2 * 3_600_000,
} as const;
const LIMIT = 500;
const REPLY_PATH = /^\/@[a-z0-9._]{1,30}\/post\/[\w-]{1,64}$/i;
const INELIGIBLE_REASONS: ReadonlySet<string> = new Set([
  "invitation", "age", "content", "media", "association", "account_quality_automated",
  "duplicate", "duplicate_actor", "author_cooldown", "native_history_target", "quarantined",
  "incoming_comment_changed", "commenter_age", "owner_post", "self_comment", "not_participation",
  "already_handled",
]);

export type OwedSkipReason = keyof typeof TTL;
export type OwedSkip = { readonly replyPath: string; readonly reason: OwedSkipReason; readonly skippedAt: number };

export const owedSkipReason = (reason: string): reason is OwedSkipReason => Object.hasOwn(TTL, reason);
export function classifyOwedSkip(reason: string): OwedSkipReason | null {
  if (reason === "target_pending") return null;
  return INELIGIBLE_REASONS.has(reason) ? "ineligible" : "target_unavailable";
}

export function parseOwedSkips(value: unknown, accountId: string): readonly OwedSkip[] | null {
  if (!object(value) || Object.keys(value).length !== 3 || value.version !== 1 || value.accountId !== accountId ||
    !Array.isArray(value.entries) || value.entries.length > LIMIT) return null;
  const result: OwedSkip[] = [], seen = new Set<string>();
  for (const skip of value.entries) {
    if (!object(skip) || Object.keys(skip).length !== 3 || typeof skip.replyPath !== "string" ||
      !REPLY_PATH.test(skip.replyPath) || typeof skip.reason !== "string" || !owedSkipReason(skip.reason) ||
      typeof skip.skippedAt !== "number" || !Number.isSafeInteger(skip.skippedAt) || skip.skippedAt < 0 ||
      skip.skippedAt > Number.MAX_SAFE_INTEGER - TTL.ineligible || seen.has(skip.replyPath)) return null;
    seen.add(skip.replyPath);
    result.push({ replyPath: skip.replyPath, reason: skip.reason, skippedAt: skip.skippedAt });
  }
  return result;
}

export function rememberedOwedSkip(entries: readonly OwedSkip[], replyPath: string, now: number): boolean {
  return entries.some(skip => skip.replyPath === replyPath && now >= skip.skippedAt && now - skip.skippedAt < TTL[skip.reason]);
}

export function rememberOwedSkip(entries: readonly OwedSkip[], replyPath: string, reason: OwedSkipReason, now: number): readonly OwedSkip[] {
  if (!REPLY_PATH.test(replyPath) || !Number.isSafeInteger(now) || now < 0 ||
    now > Number.MAX_SAFE_INTEGER - TTL.ineligible) return entries;
  return [...entries.filter(skip => skip.replyPath !== replyPath && now >= skip.skippedAt && now - skip.skippedAt < TTL[skip.reason]),
    { replyPath, reason, skippedAt: now }].sort((a, b) => a.skippedAt - b.skippedAt).slice(-LIMIT);
}

export async function readOwedSkipFile(path: string, accountId: string): Promise<readonly OwedSkip[]> {
  try { return parseOwedSkips(JSON.parse(await readFile(path, "utf8")), accountId) ?? []; }
  catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return [];
    throw error;
  }
}

export async function writeOwedSkipFile(path: string, accountId: string, entries: readonly OwedSkip[]): Promise<void> {
  await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, entries }) + "\n", { sync: "file+dir" });
}
