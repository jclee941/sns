import { isRecord } from "../config/record";
import type { PersonaId } from "../config/personas";
import type { DealCandidate } from "../content/deal-source";

export type ReviewKind = "text" | "photo";
export type ReviewMessageId = number | string;
export interface ReviewRoute { readonly chatId: string; readonly threadId?: number }
/** Frozen public account binding; values come from the runtime environment, never from source. */
export interface ReviewAccount {
  readonly namespace: "app" | "browser";
  readonly id: string;
  readonly username: string;
  readonly browserUserId: string;
}
/** Handles are observed attributes; persisted account identity is the namespace and numeric IDs. */
export function sameReviewAccount(a: Omit<ReviewAccount, "username">, b: Omit<ReviewAccount, "username">): boolean {
  return a.namespace === b.namespace && a.id === b.id && a.browserUserId === b.browserUserId;
}
/** Validates a persisted account binding (new ID-only shape or legacy handle-bearing shape). */
export function isReviewAccountBinding(value: unknown): value is Omit<ReviewAccount, "username"> {
  if (!isRecord(value)) return false;
  const allowed = Object.hasOwn(value, "username")
    ? ["namespace", "id", "browserUserId", "username"]
    : ["namespace", "id", "browserUserId"];
  const keys = Object.keys(value);
  return keys.length === allowed.length && allowed.every(key => Object.hasOwn(value, key)) &&
    (value["namespace"] === "app" || value["namespace"] === "browser") &&
    typeof value["id"] === "string" && /^[1-9]\d{0,63}$/.test(value["id"]) &&
    typeof value["browserUserId"] === "string" && /^[1-9]\d{0,63}$/.test(value["browserUserId"]) &&
    (!Object.hasOwn(value, "username") || typeof value["username"] === "string" && /^[a-z0-9._]{1,30}$/.test(value["username"]));
}
/** Private generated output image. Reference hashes may repeat across candidates. */
export interface ReviewMedia {
  readonly path: string;
  readonly sha256: string;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly referenceSha256: readonly string[];
}
/** Inline-button evidence: the owner callback query and the exact preview message the owner pressed it on. */
export interface OwnerCallback { readonly queryId: string; readonly previewMessageId: ReviewMessageId }
/** One trusted-operator owner message from the configured Telegram or Slack room. */
export interface OwnerMessage extends ReviewRoute {
  readonly source: "telegram-owner" | "slack-owner";
  readonly reference: string;
  readonly text: string;
  readonly at: string;
  readonly userId: string;
  /** Present only for a button decision; bound into the approval hash and to the recorded preview message. */
  readonly callback?: OwnerCallback;
}
export interface ReviewDelivery extends ReviewRoute {
  readonly attemptId: string;
  readonly contentHash: string;
  readonly state: "sending" | "sent" | "uncertain" | "rejected";
  readonly startedAt: string;
  readonly settledAt?: string;
  readonly messageId?: ReviewMessageId;
}
export interface ReviewSelection {
  readonly candidateId: string;
  readonly persona: PersonaId;
  readonly kind: ReviewKind;
  readonly main: string;
  readonly contentHash: string;
  readonly mediaSha256: string | null;
  readonly account: ReviewAccount;
  readonly ownerMessage: OwnerMessage;
}
export interface ReviewApproval { readonly version: 1; readonly selection: ReviewSelection; readonly approvalHash: string }
export interface ReviewRejection { readonly contentHash: string; readonly ownerMessage: OwnerMessage }
export interface OwnerReview {
  readonly version: 1;
  readonly kind: ReviewKind;
  readonly contentHash: string;
  readonly account: ReviewAccount;
  readonly media: ReviewMedia | null;
  /** Ordered card-news slides, including the cover in media. All hashes enter contentHash. */
  readonly slides?: readonly ReviewMedia[];
  readonly delivery?: ReviewDelivery;
  /** Complete displaced sent receipts, oldest first; appended only by verified route adoption. */
  readonly deliveryHistory?: readonly ReviewDelivery[];
  readonly approval?: ReviewApproval;
  readonly rejection?: ReviewRejection;
}
/** Configured runtime the publisher validates an approval against; a press or approval from any listed owner counts. */
export interface ReviewRuntime extends ReviewRoute {
  readonly ownerUserIds: readonly string[];
  readonly account: ReviewAccount;
  /** Required for card-news only; never inherited from the ordinary review thread. */
  readonly cardThreadId?: number;
  /** Required for Slack card-news channel routing. */
  readonly cardChatId?: string;
}
export interface ReviewPublication {
  readonly draftId: string;
  readonly persona: PersonaId;
  readonly kind: ReviewKind;
  readonly main: string;
  readonly contentHash: string;
  readonly approvalHash: string;
  readonly account: ReviewAccount;
  readonly media: ReviewMedia | null;
  readonly slides?: readonly ReviewMedia[];
  readonly ownerMessage: OwnerMessage;
}
export type ApprovalRefusal = "not_review" | "invalid_record" | "not_pending" | "rejected" | "no_approval" | "no_offer" | "owner" | "route" | "account";
export type ApprovalCheck =
  | { readonly status: "approved"; readonly publication: ReviewPublication }
  | { readonly status: "refused"; readonly reason: ApprovalRefusal };
export interface ReviewCandidateInput {
  readonly persona: PersonaId;
  readonly main: string;
  readonly account: ReviewAccount;
  readonly media: ReviewMedia | null;
  readonly slides?: readonly ReviewMedia[];
  readonly createdAt: string;
  readonly publicMediaRoot: string;
  readonly normalTheme?: string;
  readonly dealCandidate?: DealCandidate;
}
export interface OwnerSelection { readonly contentHash: string; readonly ownerMessage: OwnerMessage }
export interface DeliveryAttempt extends ReviewRoute { readonly attemptId: string; readonly at: string }
export interface DeliverySettlement { readonly state: "sent" | "uncertain" | "rejected"; readonly at: string; readonly messageId?: ReviewMessageId }
export interface ReviewBacklog { readonly pending: number; readonly limit: number; readonly available: number; readonly full: boolean }
export class ReviewError extends Error {
  constructor(readonly reason: "invalid_candidate" | "invalid_delivery" | "invalid_selection") {
    super("Private review failure: " + reason);
  }
}
