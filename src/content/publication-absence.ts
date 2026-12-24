import { isRecord as object } from "../config/record";
import { isSlackUserId } from "../integrations/notify/slack-format";

/** An owner-decided, evidence-backed settlement that one reserved attempt never became public, so it stops blocking publication.
 * It is not a retry permit: every other field stays as reserved, the draft is never selected again and its source stays used. */
export interface PublicationAbsence {
  readonly version: 1;
  readonly decision: { readonly source: "telegram-owner" | "slack-owner"; readonly userId: string; readonly text: string; readonly at: string };
  readonly evidence: {
    readonly checkedAt: string; readonly source: "threads-graph-own-posts"; readonly windowStart: string; readonly windowEnd: string;
    readonly scanned: number; readonly exactMatches: 0; readonly permalink: string;
    readonly publicPage: { readonly status: number; readonly hasPostText: false };
    readonly dispatchedPost: { readonly id: string; readonly found: false };
  };
}

const iso = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const exactKeys = (value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean =>
  Object.keys(value).sort().join(",") === [...keys].sort().join(",");

export function publicationAbsenceValid(value: unknown): value is PublicationAbsence {
  if (!object(value) || !exactKeys(value, ["version", "decision", "evidence"]) || value["version"] !== 1) return false;
  const decision = value["decision"], evidence = value["evidence"];
  if (!object(decision) || !exactKeys(decision, ["source", "userId", "text", "at"]) ||
    (decision["source"] !== "telegram-owner" && decision["source"] !== "slack-owner") ||
    typeof decision["userId"] !== "string" ||
    (decision["source"] === "slack-owner" ? !isSlackUserId(decision["userId"]) : !/^[1-9]\d{0,19}$/.test(decision["userId"])) ||
    typeof decision["text"] !== "string" || decision["text"].trim() === "" || !iso(decision["at"])) return false;
  if (!object(evidence) || !exactKeys(evidence, ["checkedAt", "source", "windowStart", "windowEnd", "scanned", "exactMatches", "permalink", "publicPage", "dispatchedPost"])) return false;
  const page = evidence["publicPage"], scanned = evidence["scanned"], dispatched = evidence["dispatchedPost"];
  if (!object(dispatched) || !exactKeys(dispatched, ["id", "found"]) || typeof dispatched["id"] !== "string" || !/^\d{1,64}$/.test(dispatched["id"]) ||
    dispatched["found"] !== false) return false;
  return iso(evidence["checkedAt"]) && evidence["source"] === "threads-graph-own-posts" && iso(evidence["windowStart"]) && iso(evidence["windowEnd"]) &&
    Date.parse(evidence["windowStart"]) < Date.parse(evidence["windowEnd"]) && typeof scanned === "number" && Number.isSafeInteger(scanned) && scanned >= 0 &&
    evidence["exactMatches"] === 0 && typeof evidence["permalink"] === "string" &&
    /^https:\/\/www\.threads\.com\/@[\w.]+\/post\/[\w-]+$/.test(evidence["permalink"]) &&
    object(page) && exactKeys(page, ["status", "hasPostText"]) && typeof page["status"] === "number" && page["hasPostText"] === false;
}

export const settledAbsent = (draft: Readonly<Record<string, unknown>>): boolean => publicationAbsenceValid(draft["publicationAbsence"]);

/** The owner deleted a published deal from Threads and a fresh Graph read of its own media ID found nothing.
 * It only releases the one-deal daily cap: the draft stays published, keeps every receipt and is never selected again. */
export interface OwnerDeleted {
  readonly version: 1;
  readonly at: string;
  readonly ownerUserId: string;
  readonly ownerText: string;
  readonly verifiedAt: string;
  readonly mediaId: string;
}
export function ownerDeletedValid(value: unknown): value is OwnerDeleted {
  return object(value) && exactKeys(value, ["version", "at", "ownerUserId", "ownerText", "verifiedAt", "mediaId"]) && value["version"] === 1 &&
    iso(value["at"]) && iso(value["verifiedAt"]) && typeof value["ownerUserId"] === "string" &&
    (/^[1-9]\d{0,19}$/.test(value["ownerUserId"]) || isSlackUserId(value["ownerUserId"])) &&
    typeof value["ownerText"] === "string" && value["ownerText"].trim() !== "" &&
    typeof value["mediaId"] === "string" && /^\d{1,64}$/.test(value["mediaId"]);
}
export const ownerDeleted = (draft: Readonly<Record<string, unknown>>): boolean => ownerDeletedValid(draft["ownerDeleted"]);

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) =>
  object(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item);

/** Allowed once on an existing reserved, unpublished draft whose other fields stay identical; it never changes or disappears later. */
export function absenceTransitionAllowed(previous: Readonly<Record<string, unknown>> | undefined, next: Readonly<Record<string, unknown>>): boolean {
  const before = previous?.["publicationAbsence"], after = next["publicationAbsence"];
  if (before !== undefined) return canonical(before) === canonical(after);
  if (after === undefined) return true;
  if (previous === undefined || previous["status"] === "draft" || previous["status"] === "published") return false;
  const rest = Object.fromEntries(Object.entries(next).filter(([key]) => key !== "publicationAbsence"));
  return canonical(rest) === canonical(previous);
}

/** Allowed once on an existing published deal for its own Graph media ID, other fields identical; it never changes or disappears. */
export function ownerDeletedTransitionAllowed(previous: Readonly<Record<string, unknown>> | undefined, next: Readonly<Record<string, unknown>>): boolean {
  const before = previous?.["ownerDeleted"], after = next["ownerDeleted"];
  if (before !== undefined) return canonical(before) === canonical(after);
  if (after === undefined) return true;
  const dispatch = previous?.["graphDispatch"];
  if (previous === undefined || previous["status"] !== "published" || previous["normalTheme"] !== "coupang-deal" ||
    !ownerDeletedValid(after) || !object(dispatch) || dispatch["mediaId"] !== after.mediaId) return false;
  const rest = Object.fromEntries(Object.entries(next).filter(([key]) => key !== "ownerDeleted"));
  return canonical(rest) === canonical(previous);
}
