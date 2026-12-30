import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord as object } from "../config/record";

const TTL = {
  profile_unavailable: 86_400_000,
  not_following: 7 * 86_400_000,
  handle_changed: 7 * 86_400_000,
  followed_back: 7 * 86_400_000,
} as const;
const LIMIT = 2000;

export type UnfollowSkipReason = keyof typeof TTL;
export type UnfollowSkip = { readonly targetId: string; readonly reason: UnfollowSkipReason; readonly skippedAt: number };

export const unfollowSkipReason = (reason: string): reason is UnfollowSkipReason => Object.hasOwn(TTL, reason);

/** Strict, account-bound read exclusions beside the effect journal; never authorizes or records a mutation. */
export function parseUnfollowSkips(value: unknown, accountId: string): readonly UnfollowSkip[] | null {
  if (!object(value) || Object.keys(value).length !== 3 || value.version !== 1 || value.accountId !== accountId ||
    !Array.isArray(value.entries) || value.entries.length > LIMIT) return null;
  const result: UnfollowSkip[] = [], seen = new Set<string>();
  for (const skip of value.entries) {
    if (!object(skip) || Object.keys(skip).length !== 3 || typeof skip.targetId !== "string" ||
      !/^[1-9]\d{0,63}$/.test(skip.targetId) || typeof skip.reason !== "string" || !unfollowSkipReason(skip.reason) ||
      typeof skip.skippedAt !== "number" || !Number.isSafeInteger(skip.skippedAt) || skip.skippedAt < 0 ||
      skip.skippedAt > Number.MAX_SAFE_INTEGER - 7 * 86_400_000 || seen.has(skip.targetId)) return null;
    seen.add(skip.targetId);
    result.push({ targetId: skip.targetId, reason: skip.reason, skippedAt: skip.skippedAt });
  }
  return result;
}

export function indexUnfollowSkips(entries: readonly UnfollowSkip[]): ReadonlyMap<string, UnfollowSkip> {
  return new Map(entries.map(skip => [skip.targetId, skip]));
}

export function isRememberedUnfollowSkip(
  index: ReadonlyMap<string, UnfollowSkip>,
  targetId: string,
  now: number,
  reasons?: readonly UnfollowSkipReason[],
): boolean {
  const skip = index.get(targetId);
  return skip !== undefined &&
    (reasons === undefined || reasons.includes(skip.reason)) &&
    now >= skip.skippedAt && now - skip.skippedAt < TTL[skip.reason];
}

export function rememberedUnfollowSkip(entries: readonly UnfollowSkip[], targetId: string, now: number,
  reasons?: readonly UnfollowSkipReason[]): boolean {
  return entries.some(skip => skip.targetId === targetId &&
    (reasons === undefined || reasons.includes(skip.reason)) &&
    now >= skip.skippedAt && now - skip.skippedAt < TTL[skip.reason]);
}

export function rememberUnfollowSkip(entries: readonly UnfollowSkip[], targetId: string, reason: UnfollowSkipReason,
  now: number): readonly UnfollowSkip[] {
  if (!/^[1-9]\d{0,63}$/.test(targetId) || !Number.isSafeInteger(now) || now < 0 ||
    now > Number.MAX_SAFE_INTEGER - 7 * 86_400_000) return entries;
  return [...entries.filter(skip => skip.targetId !== targetId && now >= skip.skippedAt && now - skip.skippedAt < TTL[skip.reason]),
    { targetId, reason, skippedAt: now }].sort((a, b) => a.skippedAt - b.skippedAt).slice(-LIMIT);
}

/** Missing or corrupt optional skip memory only causes fresh reads; journal history is never repaired here. */
export async function readUnfollowSkipFile(path: string, accountId: string): Promise<readonly UnfollowSkip[]> {
  try { return parseUnfollowSkips(JSON.parse(await readFile(path, "utf8")), accountId) ?? []; }
  catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return [];
    throw error;
  }
}

/** Called only by the existing store while its account lock is held. */
export async function writeUnfollowSkipFile(path: string, accountId: string, entries: readonly UnfollowSkip[]): Promise<void> {
  await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, entries }) + "\n", { sync: "file+dir" });
}
