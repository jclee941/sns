import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { isRecord as object } from "../config/record";

const TTL = { content: 86_400_000, age: 86_400_000, invitation: 86_400_000, media: 86_400_000,
  native_read_reply_inventory_incomplete: 7_200_000, native_read_reply_shape: 7_200_000,
  generation_failed: 1_800_000, search_unavailable: 600_000, recently_checked: 900_000 } as const;
const LIMIT = 2000;
export type DiscoverySkip = { readonly postId: string; readonly reason: keyof typeof TTL; readonly skippedAt: number };
/** One search query's cooldown shares this store; the key can never collide with a numeric post ID. */
export function searchSkipKey(query: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(query)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return `search:${hash.toString(16).padStart(16, "0")}`;
}
export const discoverySkipReason = (reason: string): reason is DiscoverySkip["reason"] => Object.hasOwn(TTL, reason);

/** Strict, account-bound read exclusions. No field describes an effect or authorizes one. */
export function parseDiscoverySkips(value: unknown, accountId: string): readonly DiscoverySkip[] | null {
  if (!object(value) || Object.keys(value).length !== 3 || value.version !== 1 || value.accountId !== accountId ||
    !Array.isArray(value.entries) || value.entries.length > LIMIT) return null;
  const result: DiscoverySkip[] = [], seen = new Set<string>();
  for (const skip of value.entries) {
    if (!object(skip) || Object.keys(skip).length !== 3 || typeof skip.postId !== "string" ||
      !/^(?:[1-9]\d{0,63}|search:[0-9a-f]{16})$/.test(skip.postId) || typeof skip.reason !== "string" || !discoverySkipReason(skip.reason) ||
      typeof skip.skippedAt !== "number" || !Number.isSafeInteger(skip.skippedAt) || skip.skippedAt < 0 ||
      skip.skippedAt > Number.MAX_SAFE_INTEGER - 86_400_000 || seen.has(skip.postId)) return null;
    seen.add(skip.postId);
    result.push({ postId: skip.postId, reason: skip.reason, skippedAt: skip.skippedAt });
  }
  return result;
}
export function rememberedDiscoverySkip(entries: readonly DiscoverySkip[], postId: string, now: number): boolean {
  return entries.some(skip => skip.reason !== "recently_checked" && skip.postId === postId &&
    now >= skip.skippedAt && now - skip.skippedAt < TTL[skip.reason]);
}
export const recentlyCheckedDiscovery = (entries: readonly DiscoverySkip[], postId: string, now: number): boolean =>
  entries.some(skip => skip.reason === "recently_checked" && skip.postId === postId &&
    now >= skip.skippedAt && now - skip.skippedAt < TTL.recently_checked);
export function rememberDiscoverySkip(entries: readonly DiscoverySkip[], postId: string, reason: DiscoverySkip["reason"],
  now: number): readonly DiscoverySkip[] {
  return [...entries.filter(skip => skip.postId !== postId && now >= skip.skippedAt && now - skip.skippedAt < TTL[skip.reason]),
    { postId, reason, skippedAt: now }].sort((a, b) => a.skippedAt - b.skippedAt).slice(-LIMIT);
}
/** Missing or corrupt optional memory only causes fresh reads; journal history is never repaired here. */
export async function readDiscoverySkipFile(path: string, accountId: string): Promise<readonly DiscoverySkip[]> {
  try { return parseDiscoverySkips(JSON.parse(await readFile(path, "utf8")), accountId) ?? []; }
  catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return [];
    throw error;
  }
}
/** Called only by the existing store while its account lock is held. */
export async function writeDiscoverySkipFile(path: string, accountId: string, entries: readonly DiscoverySkip[]): Promise<void> {
  await writeFileAtomic(path, JSON.stringify({ version: 1, accountId, entries }) + "\n", { sync: "file+dir" });
}
