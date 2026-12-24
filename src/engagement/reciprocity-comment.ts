import { parseCommenterProof, type CommenterProof } from "./browser-comments";
import type { ReciprocityJournal } from "./reciprocity-journal";

export type ReciprocityComment =
  | { readonly status: "pending" | "uncertain"; readonly text: string }
  | { readonly status: "done" | "already"; readonly text: string; readonly permalink: string };

/** One short reply nested under one canonical incoming participation comment. It is a reply receipt, never a follow/like/repost
 * bundle: bundle entries are not rewritten to hold it, and its success never counts as a bundle success. */
export type ReciprocityAcknowledgement = {
  /** The commenter it answers; always `proof.commenter`. */
  readonly targetUsername: string;
  /** The incoming comment: commenter, own parent, exact reply ID/permalink and times. */
  readonly proof: CommenterProof;
  /** The comment's own canonical body that asked for the reply. */
  readonly incomingText: string;
  readonly attemptedAt: number;
} & (
  | { readonly status: "intent"; readonly comment: { readonly status: "pending"; readonly text: string }; readonly completedAt?: never }
  | { readonly status: "uncertain"; readonly comment: { readonly status: "uncertain"; readonly text: string }; readonly completedAt?: never }
  | { readonly status: "succeeded"; readonly comment: { readonly status: "done" | "already"; readonly text: string; readonly permalink: string };
      readonly completedAt: number }
  | { readonly status: "rejected"; readonly comment: { readonly status: "pending"; readonly text: string }; readonly completedAt: number }
);

export const ACKNOWLEDGEMENT_MAX_CHARS = 20;
/** Very short, one line, no comma. */
export function validAcknowledgementText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && [...value].length <= ACKNOWLEDGEMENT_MAX_CHARS && !/[,，\r\n]/.test(value);
}

export function validCommentText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 500;
}

/** Confirmed and still-reserved text cannot repeat; a positively unsent rejection does not consume wording. */
export function replyTextsForDeduplication(journal: Pick<ReciprocityJournal, "entries" | "acknowledgements">): readonly string[] {
  return [
    ...journal.entries.flatMap(entry => entry.comment &&
      (entry.status !== "rejected" || entry.comment.status !== "pending") ? [entry.comment.text] : []),
    ...(journal.acknowledgements ?? []).flatMap(reply => reply.status === "rejected" ? [] : [reply.comment.text]),
  ];
}

/** Writers show only the final 20 phrases to the model. Keep the complete exclusion list and reserve space in
 * that tail for this actor, this conversation and recent examples of the same kind of writing. */
export function replyHistoryForWriter(journal: Pick<ReciprocityJournal, "entries" | "acknowledgements">,
  target: { readonly username: string; readonly webId?: string; readonly parentPermalink?: string }): readonly string[] {
  const actor = target.username.toLowerCase(), incoming = target.parentPermalink !== undefined;
  const history = replyTextsForDeduplication(journal);
  const sameActor = (username: string, webId?: string) => target.webId && webId
    ? target.webId === webId : username.toLowerCase() === actor;
  const related: { text: string; at: number }[] = [], thread: string[] = [], recent: string[] = [];
  for (const row of journal.entries) {
    if (!row.comment || row.status === "rejected" && row.comment.status === "pending") continue;
    if (!incoming) recent.push(row.comment.text);
    if (sameActor(row.targetUsername, row.targetWebId)) related.push({ text: row.comment.text, at: row.attemptedAt });
  }
  for (const row of journal.acknowledgements ?? []) {
    if (row.status === "rejected") continue;
    if (incoming) recent.push(row.comment.text);
    if (row.proof.parentPermalink === target.parentPermalink) thread.push(row.comment.text);
    if (sameActor(row.targetUsername, row.proof.commenterWebId)) related.push({ text: row.comment.text, at: row.attemptedAt });
  }
  const actorTexts = related.sort((a, b) => a.at - b.at).slice(-5).map(row => row.text);
  const context = new Set([...actorTexts.reverse(), ...thread.slice(-5).reverse(), ...recent.slice(-20).reverse()]);
  const tail = [...context].slice(0, 20).reverse(), used = new Set(tail);
  return [...history.filter(text => !used.has(text)), ...tail];
}

export const incomingReplyHistory = (journal: ReciprocityJournal, proof: Omit<CommenterProof, "observedAt">) =>
  replyHistoryForWriter(journal, { username: proof.commenter, webId: proof.commenterWebId, parentPermalink: proof.parentPermalink });

/** The canonical body an acknowledgement answers. An empty body is a real captionless or media-only comment, not missing data. */
export function validIncomingText(value: unknown): value is string {
  return typeof value === "string" && value.length <= 8_388_608;
}

/** Preserve absence rather than inventing a receipt for a legacy entry. */
export function parseCommentReceipt(entry: Record<string, unknown>): { readonly comment?: ReciprocityComment } | null {
  if (!("comment" in entry)) return {};
  const value = entry["comment"];
  if (typeof value !== "object" || value === null || Array.isArray(value) ||
    !("status" in value) || !("text" in value) || !validCommentText(value.text) ||
    !Object.hasOwn(value, "status") || !Object.hasOwn(value, "text")) return null;
  switch (value.status) {
    case "pending": case "uncertain":
      if (Object.keys(value).length !== 2 || "permalink" in value || entry["status"] === "succeeded" ||
        (value.status === "uncertain" && entry["status"] !== "uncertain")) return null;
      return { comment: { status: value.status, text: value.text } };
    case "done": case "already":
      if (Object.keys(value).length !== 3 || !("permalink" in value) || !Object.hasOwn(value, "permalink") ||
        typeof value.permalink !== "string" || value.permalink !== value.permalink.trim() ||
        !/^https:\/\/www\.threads\.com\/@[a-z0-9._]{1,30}\/post\/[\w-]+$/.test(value.permalink)) return null;
      return { comment: { status: value.status, text: value.text, permalink: value.permalink } };
    default: return null;
  }
}

/** Strict shape only; the journal checks times and ordering. The receipt state is bound to the record status. */
export function parseAcknowledgement(value: unknown): ReciprocityAcknowledgement | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  const proof = parseCommenterProof(record["proof"]), receipt = parseCommentReceipt(record)?.comment;
  const { targetUsername, incomingText, attemptedAt, status, completedAt } = record;
  if (proof === null || receipt === undefined || targetUsername !== proof.commenter || !validIncomingText(incomingText) ||
    !validAcknowledgementText(receipt.text) || typeof attemptedAt !== "number" ||
    Object.keys(record).length !== (status === "intent" || status === "uncertain" ? 6 : 7)) return null;
  const base = { targetUsername: proof.commenter, proof, incomingText, attemptedAt }, text = receipt.text;
  switch (status) {
    case "intent": return receipt.status === "pending" ? { ...base, status, comment: { status: "pending", text } } : null;
    case "uncertain": return receipt.status === "uncertain" ? { ...base, status, comment: { status: "uncertain", text } } : null;
    case "succeeded":
      return (receipt.status === "done" || receipt.status === "already") && typeof completedAt === "number"
        ? { ...base, status, completedAt, comment: { status: receipt.status, text, permalink: receipt.permalink } } : null;
    case "rejected":
      return receipt.status === "pending" && typeof completedAt === "number" ? { ...base, status, completedAt, comment: { status: "pending", text } } : null;
    default: return null;
  }
}

/** Only the receipt moves forward (an unknown dispatch never becomes a safe rejection); a terminal record never changes. */
export function preservesAcknowledgement(before: ReciprocityAcknowledgement, after: ReciprocityAcknowledgement | undefined): boolean {
  if (after === undefined || before.targetUsername !== after.targetUsername || JSON.stringify(before.proof) !== JSON.stringify(after.proof) ||
    before.incomingText !== after.incomingText || before.attemptedAt !== after.attemptedAt || !preservesComment(before.comment, after.comment)) return false;
  switch (before.status) {
    case "succeeded": case "rejected": return JSON.stringify(before) === JSON.stringify(after);
    case "intent": return true;
    case "uncertain": return after.status !== "intent";
    default: {
      const impossible: never = before;
      return impossible;
    }
  }
}

export function preservesComment(before: ReciprocityComment | undefined, after: ReciprocityComment | undefined): boolean {
  if (before === undefined || after === undefined) return before === after;
  if (before.text !== after.text) return false;
  switch (before.status) {
    case "pending": return true;
    case "uncertain": return after.status !== "pending";
    case "done": case "already":
      return after.status === before.status && "permalink" in after && after.permalink === before.permalink;
    default: {
      const impossible: never = before;
      return impossible;
    }
  }
}
