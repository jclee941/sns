/** Owner-follower follow-back records: post-independent, one per attempted follow of a numeric web account. */
export type FollowReturnOutcome = "done" | "already" | "requested";
/** `requested` means only a follow request was accepted or sent; it is NOT proof of a mutual follow. It is terminal for
 * deduplication (the same person is never asked again) and never resent. */
export type FollowReturnEntry = {
  readonly source: "owner-followers";
  /** Lowercase handle; never inferred from a post. */
  readonly targetUsername: string;
  /** Canonical numeric web account ID. */
  readonly targetId: string;
  readonly followedBy: true;
  readonly observedAt: number;
  readonly attemptedAt: number;
} & (
  | { readonly status: "intent"; readonly action: "pending"; readonly completedAt?: never }
  | { readonly status: "uncertain"; readonly action: "uncertain"; readonly completedAt?: never }
  | { readonly status: "succeeded"; readonly action: FollowReturnOutcome; readonly completedAt: number }
  /** A positively known non-dispatch only; an unknown result stays `uncertain`. */
  | { readonly status: "rejected"; readonly action: "pending"; readonly completedAt: number }
);

export function validFollowTarget(username: unknown, id: unknown): boolean {
  return typeof username === "string" && /^[a-z0-9._]{1,30}$/.test(username) && typeof id === "string" && /^[1-9]\d{0,63}$/.test(id);
}

/** Strict shape only (no unknown keys, no credentials/captions/permalinks); the journal checks timestamp ranges and ordering. */
export function parseFollowReturn(value: unknown): FollowReturnEntry | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const item: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  const { source, targetUsername, targetId, followedBy, observedAt, attemptedAt, status, action, completedAt } = item;
  if (source !== "owner-followers" || followedBy !== true || !validFollowTarget(targetUsername, targetId) ||
    typeof targetUsername !== "string" || typeof targetId !== "string" ||
    typeof observedAt !== "number" || typeof attemptedAt !== "number" || observedAt > attemptedAt) return null;
  const base = { source, targetUsername, targetId, followedBy, observedAt, attemptedAt } as const;
  switch (status) {
    case "intent": case "uncertain":
      if (Object.keys(item).length !== 8 || "completedAt" in item) return null;
      return status === "intent" ? (action === "pending" ? { ...base, status, action } : null)
        : (action === "uncertain" ? { ...base, status, action } : null);
    case "succeeded": case "rejected":
      if (Object.keys(item).length !== 9 || typeof completedAt !== "number" || completedAt < attemptedAt) return null;
      if (status === "rejected") return action === "pending" ? { ...base, status, action, completedAt } : null;
      return action === "done" || action === "already" || action === "requested" ? { ...base, status, action, completedAt } : null;
    default: return null;
  }
}

/** Identity and timing never change; a terminal record is immutable. Intent may become uncertain/succeeded/rejected;
 * uncertain may only become succeeded (observed evidence) and never returns to intent, pending or a safe rejection. */
export function preservesFollowReturn(before: FollowReturnEntry, after: FollowReturnEntry | undefined): boolean {
  if (after === undefined || before.source !== after.source || before.targetUsername !== after.targetUsername ||
    before.targetId !== after.targetId || before.followedBy !== after.followedBy || before.observedAt !== after.observedAt ||
    before.attemptedAt !== after.attemptedAt) return false;
  switch (before.status) {
    case "succeeded": case "rejected": return JSON.stringify(before) === JSON.stringify(after);
    case "uncertain": return after.status === "uncertain" || after.status === "succeeded";
    case "intent": return true;
    default: return false;
  }
}
