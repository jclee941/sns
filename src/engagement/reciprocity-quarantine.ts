import type { ReciprocityEntry, ReciprocityJournal } from "./reciprocity-journal";
import type { FollowReturnEntry } from "./follow-returns-state";

/** Explicit operator receipt, not an effect outcome or a new-post approval. No expiry or removal. */
export type ReciprocityQuarantine = {
  readonly accountId: string;
  readonly postId: string;
  readonly targetUsername: string;
  readonly attemptedAt: number;
  readonly recordedAt: number;
};

/** Exact follow reservation exception. The uncertain follow remains immutable and is never retried. */
export type FollowReturnQuarantine = {
  readonly accountId: string;
  readonly targetId: string;
  readonly targetUsername: string;
  readonly attemptedAt: number;
  readonly recordedAt: number;
};

const sameBundle = (entry: ReciprocityEntry, receipt: ReciprocityQuarantine): boolean =>
  entry.postId === receipt.postId && entry.targetUsername === receipt.targetUsername && entry.attemptedAt === receipt.attemptedAt;
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) &&
  value >= 0 && value <= Number.MAX_SAFE_INTEGER - 86_400_000;
const sameFollow = (entry: FollowReturnEntry, receipt: FollowReturnQuarantine): boolean =>
  entry.targetId === receipt.targetId && entry.targetUsername === receipt.targetUsername && entry.attemptedAt === receipt.attemptedAt;

export function parseFollowQuarantines(value: unknown,
  context: Pick<ReciprocityJournal, "accountId" | "followReturns" | "updatedAt">): readonly FollowReturnQuarantine[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const receipts: FollowReturnQuarantine[] = [];
  for (const item of Array.from<unknown>(value)) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const fields: Record<string, unknown> = Object.fromEntries(Object.entries(item));
    const { accountId, targetId, targetUsername, attemptedAt, recordedAt } = fields;
    if (Object.keys(fields).length !== 5 || accountId !== context.accountId || typeof targetId !== "string" ||
      typeof targetUsername !== "string" || !time(attemptedAt) || !time(recordedAt) ||
      recordedAt < attemptedAt || recordedAt > context.updatedAt || recordedAt < (receipts.at(-1)?.recordedAt ?? 0)) return null;
    const receipt = { accountId: context.accountId, targetId, targetUsername, attemptedAt, recordedAt };
    const entries = context.followReturns?.filter(entry => sameFollow(entry, receipt)) ?? [];
    if (entries.length !== 1 || entries[0]?.status !== "uncertain" || entries[0].action !== "uncertain" ||
      receipts.some(prior => prior.targetId === targetId || prior.targetUsername === targetUsername)) return null;
    receipts.push(receipt);
  }
  return receipts;
}

/** Match only the selected reservation, never every attempt for the person. */
export function followQuarantineReceipt(journal: ReciprocityJournal, entry: FollowReturnEntry): FollowReturnQuarantine | undefined {
  return journal.followQuarantines?.find(receipt => receipt.accountId === journal.accountId && sameFollow(entry, receipt));
}

/** Both identity keys exclude new follows: an ID survives a rename, and the recorded handle cannot be reused. */
export function quarantinedFollowTarget(journal: ReciprocityJournal, target: {
  readonly targetUsername: string; readonly targetId?: string;
}): FollowReturnEntry | undefined {
  const receipt = journal.followQuarantines?.find(item => item.targetId === target.targetId || item.targetUsername === target.targetUsername);
  return receipt === undefined ? undefined : journal.followReturns?.find(entry => sameFollow(entry, receipt));
}

/** A receipt is append-only; adding it is the sole change except for the journal clock. */
export function preservesFollowQuarantines(before: ReciprocityJournal, after: ReciprocityJournal): boolean {
  const previous = before.followQuarantines ?? [], next = after.followQuarantines ?? [];
  if (next.length < previous.length || next.length > previous.length + 1 ||
    previous.some((receipt, index) => JSON.stringify(receipt) !== JSON.stringify(next[index]))) return false;
  for (const receipt of next) {
    const original = before.followReturns?.find(entry => sameFollow(entry, receipt));
    const updated = after.followReturns?.find(entry => sameFollow(entry, receipt));
    if (original === undefined || JSON.stringify(original) !== JSON.stringify(updated)) return false;
  }
  const added = next[previous.length];
  if (added === undefined) return true;
  const { updatedAt: _beforeTime, followQuarantines: _beforeReceipts, ...beforeRecords } = before;
  const { updatedAt: _afterTime, followQuarantines: _afterReceipts, ...afterRecords } = after;
  return added.recordedAt === after.updatedAt && JSON.stringify(beforeRecords) === JSON.stringify(afterRecords);
}

/** Strict boundary parser; legacy absence stays absent. Only an existing, genuinely unknown bundle can be selected. */
export function parseQuarantines(value: unknown, context: Pick<ReciprocityJournal, "accountId" | "entries" | "updatedAt">):
  readonly ReciprocityQuarantine[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const receipts: ReciprocityQuarantine[] = [];
  for (const item of Array.from<unknown>(value)) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const fields: Record<string, unknown> = Object.fromEntries(Object.entries(item));
    const { accountId, postId, targetUsername, attemptedAt, recordedAt } = fields;
    if (Object.keys(fields).length !== 5 || accountId !== context.accountId || typeof postId !== "string" ||
      typeof targetUsername !== "string" || !time(attemptedAt) || !time(recordedAt) ||
      recordedAt < attemptedAt || recordedAt > context.updatedAt || recordedAt < (receipts.at(-1)?.recordedAt ?? 0)) return null;
    const receipt = { accountId: context.accountId, postId, targetUsername, attemptedAt, recordedAt };
    const entry = context.entries.find(candidate => sameBundle(candidate, receipt));
    if (entry?.status !== "uncertain" || (!Object.values(entry.actions).includes("uncertain") && entry.comment?.status !== "uncertain") ||
      receipts.some(prior => prior.postId === postId)) return null;
    receipts.push(receipt);
  }
  return receipts;
}

/** Exact bundle match, used only after journal parsing. */
export function quarantineReceipt(journal: ReciprocityJournal, entry: ReciprocityEntry): ReciprocityQuarantine | undefined {
  return journal.quarantines?.find(receipt => sameBundle(entry, receipt));
}

/** Permanent post AND author exclusion, including bundles without any confirmed effect. */
export function quarantinedTarget(journal: ReciprocityJournal, target: {
  readonly targetUsername: string; readonly postId?: string;
}): ReciprocityEntry | undefined {
  const receipt = journal.quarantines?.find(item => item.targetUsername === target.targetUsername || item.postId === target.postId);
  return receipt === undefined ? undefined : journal.entries.find(entry => sameBundle(entry, receipt));
}

/** Append one receipt alone; existing receipts and every selected bundle's bytes are immutable. */
export function preservesQuarantines(before: ReciprocityJournal, after: ReciprocityJournal): boolean {
  const previous = before.quarantines ?? [], next = after.quarantines ?? [];
  if (next.length < previous.length || next.length > previous.length + 1 ||
    previous.some((receipt, index) => JSON.stringify(receipt) !== JSON.stringify(next[index]))) return false;
  for (const receipt of next) {
    const original = before.entries.find(entry => sameBundle(entry, receipt));
    const updated = after.entries.find(entry => sameBundle(entry, receipt));
    if (original === undefined || JSON.stringify(original) !== JSON.stringify(updated)) return false;
  }
  const added = next[previous.length];
  return added === undefined || (added.recordedAt === after.updatedAt &&
    JSON.stringify(before.entries) === JSON.stringify(after.entries) &&
    JSON.stringify(before.acknowledgements) === JSON.stringify(after.acknowledgements) &&
    JSON.stringify(before.followReturns) === JSON.stringify(after.followReturns) &&
    JSON.stringify(before.commentLikes) === JSON.stringify(after.commentLikes) &&
    JSON.stringify(before.commentObservations) === JSON.stringify(after.commentObservations) &&
    JSON.stringify(before.followQuarantines) === JSON.stringify(after.followQuarantines));
}
