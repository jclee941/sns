import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";
import { isRecord as object } from "../config/record";
import { INVITE_PHOTO_STYLE, INVITE_THEME } from "./invitation-photo";
import type { NormalDraft, NormalSnapshot } from "./normal-posts";

export const AUTO_PHOTO_POLICY = "eunji-auto-photo-v1";
export interface AutoAccount {
  readonly namespace: "app";
  readonly id: string;
  readonly username: string;
  readonly browserUserId: string;
}
export interface AutoMedia {
  readonly path: string;
  readonly sha256: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly referenceSha256: readonly string[];
}
export type AutoSource =
  | { readonly kind: "private-review"; readonly reviewId: string; readonly contentHash: string; readonly draftSha256: string }
  | { readonly kind: "generated-flow"; readonly scene: string };
export interface AutoPhotoMetadata {
  readonly version: 1;
  readonly policy: typeof AUTO_PHOTO_POLICY;
  readonly account: AutoAccount;
  readonly media: AutoMedia;
  readonly source: AutoSource;
  readonly contentSha256: string;
}
export type AutoDraft = NormalDraft & { readonly autonomousPhoto: AutoPhotoMetadata };
export class AutonomousPhotoError extends Error {
  readonly name = "AutonomousPhotoError";
  constructor(readonly reason: string) { super(`Autonomous photo refused: ${reason}`); }
}
export const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export const fingerprint = (draft: NormalDraft): string => sha256(JSON.stringify(draft));
export const sameAccount = (a: AutoAccount, b: AutoAccount): boolean =>
  a.namespace === b.namespace && a.id === b.id && a.username === b.username && a.browserUserId === b.browserUserId;
const hex = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const numeric = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,63}$/.test(value);
export function isAutoAccount(value: unknown): value is AutoAccount {
  return object(value) && value["namespace"] === "app" && numeric(value["id"]) && numeric(value["browserUserId"]) &&
    typeof value["username"] === "string" && /^[a-z0-9._]{1,30}$/.test(value["username"]);
}
function media(value: unknown): value is AutoMedia {
  return object(value) && typeof value["path"] === "string" && isAbsolute(value["path"]) &&
    normalize(value["path"]) === value["path"] && hex(value["sha256"]) &&
    (value["mimeType"] === "image/png" || value["mimeType"] === "image/jpeg") &&
    Array.isArray(value["referenceSha256"]) && value["referenceSha256"].every(hex);
}
function source(value: unknown): value is AutoSource {
  if (!object(value)) return false;
  switch (value["kind"]) {
    case "private-review": return typeof value["reviewId"] === "string" &&
      /^review-eunji-\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/.test(value["reviewId"]) &&
      hex(value["contentHash"]) && value["reviewId"].endsWith(value["contentHash"].slice(0, 12)) && hex(value["draftSha256"]);
    case "generated-flow": return typeof value["scene"] === "string" && value["scene"] !== "";
    default: return false;
  }
}
export const contentSha256 = (input: {
  readonly main: string; readonly account: AutoAccount; readonly media: AutoMedia;
}): string => sha256(JSON.stringify([AUTO_PHOTO_POLICY, input.main, input.account.namespace, input.account.id,
  input.account.username, input.account.browserUserId, input.media.sha256]));

/** Parse only this policy's records; malformed marks stop callers rather than becoming fresh content. */
export function automaticDraft(draft: NormalDraft): AutoDraft | null {
  const value = draft["autonomousPhoto"];
  if (value === undefined) return null;
  if (!object(value) || value["version"] !== 1 || value["policy"] !== AUTO_PHOTO_POLICY ||
    !isAutoAccount(value["account"]) || !media(value["media"]) || !source(value["source"]) || !hex(value["contentSha256"])) {
    throw new AutonomousPhotoError("invalid_automatic_record");
  }
  const metadata: AutoPhotoMetadata = {
    version: 1, policy: AUTO_PHOTO_POLICY, account: value["account"], media: value["media"],
    source: value["source"], contentSha256: value["contentSha256"],
  };
  if (draft.persona !== "eunji" || draft.normalStyle !== INVITE_PHOTO_STYLE || draft.normalTheme !== INVITE_THEME ||
    !draft.id.startsWith("autonomous-photo-") || draft.ownerReview !== undefined ||
    ("approvalHash" in draft && draft.approvalHash !== undefined) || draft.ownerApprovalHash !== undefined ||
    ("ownerMessage" in draft && draft.ownerMessage !== undefined) ||
    draft.reply !== "" || draft.links.length !== 0 || metadata.contentSha256 !== contentSha256({ ...draft, ...metadata })) {
    throw new AutonomousPhotoError("invalid_automatic_record");
  }
  return { ...draft, autonomousPhoto: metadata };
}
export function automaticDrafts(snapshot: NormalSnapshot): readonly AutoDraft[] {
  return snapshot.drafts.flatMap(draft => {
    const parsed = automaticDraft(draft);
    return parsed === null ? [] : [parsed];
  });
}
export function pristine(draft: NormalDraft): boolean {
  return draft.status === "draft" && draft.images.length === 0 &&
    (["publishChannel", "mainAttemptedAt", "mainId", "mainPermalink", "mainPublishedAt", "publishedAt", "replyId", "photoDispatch", "photoReceipt"] as const)
      .every(key => draft[key] === undefined);
}

/** Shared with the approved executor: a reserved derivative consumes its source permanently, including unknown attempts. */
export function sourceAlreadyUsed(snapshot: NormalSnapshot, reviewId: string): boolean {
  return automaticDrafts(snapshot).some(draft => {
    const origin = draft.autonomousPhoto.source;
    switch (origin.kind) {
      case "private-review": return origin.reviewId === reviewId && !pristine(draft);
      case "generated-flow": return false;
      default: { const impossible: never = origin; return impossible; }
    }
  });
}
