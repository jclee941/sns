import { confirmedEffect, type ReciprocityEntry } from "./reciprocity-journal";

export const FOLLOW_REFUSAL_STREAK = 3;
export const FOLLOW_REFUSAL_RATE_WINDOW = 10;
export const FOLLOW_REFUSAL_RATE_THRESHOLD = 5;
export const FOLLOW_REFUSAL_COOLDOWN_MS = 60 * 60_000;

export interface FollowRefusalCooldown { readonly retryAt: number; readonly streak: number; readonly trigger: "streak" | "rate" }

/** Owner-delegated guard (2026-11-16), derived only from the journal. Active for an hour after the newest refused
 * (uncertain) discovery follow when either the three newest discovery entries are all refused (`streak`), or at least
 * five of the ten newest dispatched follows (done, already or uncertain; pending ones are not attempts) are refused
 * (`rate`, only with ten such entries). A settled follow lowers both measures; nothing is stored or rewritten.
 * Re-engagements of an actor engaged earlier dispatch no follow, so they never count as attempts. */
export function followRefusalCooldown(entries: readonly ReciprocityEntry[], now: number): FollowRefusalCooldown | null {
  const engaged = new Set<string>(), discovery: ReciprocityEntry[] = [];
  for (const entry of [...entries].sort((a, b) => a.attemptedAt - b.attemptedAt)) {
    if (entry.source === "discovery" && !engaged.has(entry.targetUsername)) discovery.push(entry);
    if (confirmedEffect(entry)) engaged.add(entry.targetUsername);
  }
  let streak = 0;
  for (let index = discovery.length - 1; index >= 0 && discovery[index]!.actions.follow === "uncertain"; index--) streak++;
  if (streak >= FOLLOW_REFUSAL_STREAK) {
    const retryAt = discovery[discovery.length - 1]!.attemptedAt + FOLLOW_REFUSAL_COOLDOWN_MS;
    if (now < retryAt) return { retryAt, streak, trigger: "streak" };
  }
  const window = discovery.filter(entry => entry.actions.follow !== "pending").slice(-FOLLOW_REFUSAL_RATE_WINDOW);
  const refused = window.filter(entry => entry.actions.follow === "uncertain");
  if (window.length < FOLLOW_REFUSAL_RATE_WINDOW || refused.length < FOLLOW_REFUSAL_RATE_THRESHOLD) return null;
  const retryAt = refused[refused.length - 1]!.attemptedAt + FOLLOW_REFUSAL_COOLDOWN_MS;
  return now < retryAt ? { retryAt, streak, trigger: "rate" } : null;
}
