import { isDeepStrictEqual } from "node:util";
import { isRecord as object } from "../config/record";
import type { NormalDraft } from "../content/normal-posts";

/** Historical provider receipt retained after retiring the reservation transport. */
export interface NativeDraftReceipt {
  readonly draftId: string;
  readonly itemId: string;
  readonly uploadId: string;
  readonly imageSha256: string;
  readonly authorId: string;
  readonly attemptedAt: number;
}

/** A provider-held future publication, never a receipt that the post is already public. */
export interface NativeScheduleState {
  readonly version: 1;
  readonly publishAt: number;
  readonly attemptedAt: number;
  readonly receipt?: NativeDraftReceipt;
  readonly scheduleAttemptedAt?: number;
  readonly verifiedAt?: number;
}

const instant = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const opaqueId = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]{1,512}$/.test(value);

/** The normal store validates this alongside the immutable owner approval. */
export function nativeScheduleValid(draft: Readonly<Record<string, unknown>>): boolean {
  const state = draft.nativeSchedule;
  if (state === undefined) return draft.status !== "scheduling" && draft.status !== "scheduled" && draft.publishChannel !== "native-schedule";
  if (!object(state) || state.version !== 1 || !instant(state.publishAt) || state.publishAt % 1000 !== 0 ||
    !instant(state.attemptedAt) || draft.publishChannel !== "native-schedule" ||
    (draft.status !== "scheduling" && draft.status !== "scheduled")) return false;
  const review = draft.ownerReview;
  if (!object(review) || !object(review.account) || !object(review.media) || !object(review.approval) ||
    draft.ownerApprovalHash !== review.approval.approvalHash ||
    ["mainId", "mainPermalink", "mainAttemptedAt", "mainPublishedAt", "replyId", "publishedAt", "photoDispatch", "graphDispatch"]
      .some(key => draft[key] !== undefined)) return false;
  const receipt = state.receipt;
  if (receipt !== undefined && (!object(receipt) || !opaqueId(receipt.draftId) || !opaqueId(receipt.itemId) ||
    typeof receipt.uploadId !== "string" || !/^[1-9]\d{0,63}$/.test(receipt.uploadId) ||
    receipt.imageSha256 !== review.media.sha256 || receipt.authorId !== review.account.browserUserId ||
    receipt.attemptedAt !== state.attemptedAt)) return false;
  if (state.scheduleAttemptedAt !== undefined && (receipt === undefined || !instant(state.scheduleAttemptedAt) ||
    state.scheduleAttemptedAt < state.attemptedAt)) return false;
  if (state.verifiedAt !== undefined && (!instant(state.verifiedAt) || !instant(state.scheduleAttemptedAt) ||
    state.verifiedAt < state.scheduleAttemptedAt)) return false;
  const from = state.scheduleAttemptedAt ?? state.attemptedAt;
  if (!instant(from) || state.publishAt - from < 300_000 || state.publishAt - from > 75 * 86_400_000) return false;
  return draft.status === "scheduled" ? state.verifiedAt !== undefined : state.verifiedAt === undefined;
}

/** Each dispatch has a durable reservation; neither a lost response nor a missing list row permits another dispatch. */
export function nativeScheduleAdvances(previous: NormalDraft | undefined, next: NormalDraft): boolean {
  const before = previous?.nativeSchedule, after = next.nativeSchedule;
  if (before === undefined) return after === undefined || previous?.status === "draft" && next.status === "scheduling" &&
    after.receipt === undefined && after.scheduleAttemptedAt === undefined && after.verifiedAt === undefined;
  if (after === undefined || before.attemptedAt !== after.attemptedAt) return false;
  // A confirmed private draft may move to a fresh slot only with its first schedule dispatch, never after an uncertain one.
  if (before.publishAt !== after.publishAt && (before.receipt === undefined || before.scheduleAttemptedAt !== undefined ||
    after.scheduleAttemptedAt === undefined)) return false;
  if (before.receipt !== undefined && !isDeepStrictEqual(before.receipt, after.receipt)) return false;
  if (before.scheduleAttemptedAt !== undefined && before.scheduleAttemptedAt !== after.scheduleAttemptedAt) return false;
  if (after.scheduleAttemptedAt !== undefined && before.receipt === undefined) return false;
  if (after.verifiedAt !== undefined && before.scheduleAttemptedAt === undefined) return false;
  return previous?.status !== "scheduled" || next.status === "scheduled" && isDeepStrictEqual(before, after);
}
