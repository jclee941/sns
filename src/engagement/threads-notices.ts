import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import type { NormalDraft } from "../content/normal-posts";
import type { createThreadsHttp, ThreadsHttpFailure } from "../integrations/threads-http";
import { webhookChanges } from "../integrations/threads-webhook";
import type { ThreadsWebhookReceipt } from "../integrations/threads-webhook-inbox";
import { officialPermalink } from "./official-incoming";
import { isRecord as record } from "../config/record";

/** The account's own publication or deletion, decided by an official read after a signed notification. */
export type ThreadsNotice =
  | { readonly kind: "published"; readonly mediaId: string; readonly permalink: string; readonly publishedAt: number;
      readonly verifiedAt: number; readonly draftId?: string }
  | { readonly kind: "deleted"; readonly mediaId: string; readonly deletedAt: number; readonly verifiedAt: number;
      readonly draftId?: string };
export type NoticeChange = { readonly field: "publish" | "delete"; readonly id: string; readonly deletedAt?: number };
export type NoticeOutcome = "recorded" | "ignored" | "pending";
export type NoticeReader = Pick<ReturnType<typeof createThreadsHttp>, "post">;

const MEDIA = /^[1-9]\d{0,63}$/, WINDOW_MS = 15 * 60_000, RATE_CODES = [4, 17, 32, 613];
const instant = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
function parseTime(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
const ledgerPath = (dataDir: string, accountId: string) => join(dataDir, "threads-notices-" + accountId + ".json");

function validNotice(value: unknown): value is ThreadsNotice {
  if (!record(value) || typeof value.mediaId !== "string" || !MEDIA.test(value.mediaId) || !instant(value.verifiedAt) ||
    (value.draftId !== undefined && typeof value.draftId !== "string")) return false;
  return value.kind === "published" ? typeof value.permalink === "string" && instant(value.publishedAt)
    : value.kind === "deleted" && instant(value.deletedAt);
}

/** Read-only for the reporter; a missing ledger is empty and a malformed one fails closed. */
export async function readNotices(dataDir: string, accountId: string): Promise<readonly ThreadsNotice[]> {
  let text: string;
  try { text = await readFile(ledgerPath(dataDir, accountId), "utf8"); } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!record(value) || value.version !== 1 || !Array.isArray(value.notices) || !value.notices.every(validNotice)) {
    throw new SyntaxError("Invalid Threads notices ledger");
  }
  return value.notices;
}

/** Appends new records only; an existing (kind, media) record is never rewritten. Callers hold the publish lock. */
export async function appendNotices(dataDir: string, accountId: string, added: readonly ThreadsNotice[]): Promise<void> {
  const existing = await readNotices(dataDir, accountId);
  const fresh = added.filter(notice => !existing.some(other => other.kind === notice.kind && other.mediaId === notice.mediaId));
  if (fresh.length === 0) return;
  await writeFileAtomic(ledgerPath(dataDir, accountId), JSON.stringify({ version: 1, notices: [...existing, ...fresh] }) + "\n");
}

/** The owner's own publish/delete changes in a signed receipt; the payload only names the media to read again. */
export function ownNoticeChanges(receipt: ThreadsWebhookReceipt, owner: string): readonly NoticeChange[] {
  return (webhookChanges(receipt.payload.values) ?? []).flatMap(({ field, value }) => {
    if ((field !== "publish" && field !== "delete") || typeof value.id !== "string" || !MEDIA.test(value.id) ||
      typeof value.username !== "string" || value.username.toLowerCase() !== owner) return [];
    const deletedAt = field === "delete" ? parseTime(value.deleted_at) : null;
    return [{ field, id: value.id, ...(deletedAt === null ? {} : { deletedAt }) }];
  });
}

const transient = (failure: ThreadsHttpFailure) => failure.status === "network" || failure.status === "uncertain" ||
  failure.status === "invalid_response" || failure.status === "account_mismatch" ||
  (failure.status === "api_error" && (failure.httpStatus === 429 || failure.httpStatus >= 500 || failure.apiSubcode === 2207051 ||
    (failure.apiCode !== null && RATE_CODES.includes(failure.apiCode))));

/** Decides one change by an official read: a published native draft, a confirmed deletion, an ignorable notice or a retry. */
export async function resolveNotice(change: NoticeChange, deps: {
  readonly reader: NoticeReader; readonly owner: string; readonly drafts: readonly NormalDraft[];
  readonly notices: readonly ThreadsNotice[]; readonly now: number;
}): Promise<{ readonly outcome: NoticeOutcome; readonly notice?: ThreadsNotice }> {
  const kind = change.field === "publish" ? "published" : "deleted";
  if (deps.notices.some(notice => notice.kind === kind && notice.mediaId === change.id)) return { outcome: "ignored" };
  // A publish notice can only confirm an unconfirmed scheduled native draft; without one, no official read can record a notice.
  const unconfirmedScheduled = change.field === "publish"
    ? deps.drafts.filter(draft => draft.status === "scheduled" && draft.nativeSchedule !== undefined &&
      !deps.notices.some(notice => notice.kind === "published" && notice.draftId === draft.id))
    : [];
  if (change.field === "publish" && unconfirmedScheduled.length === 0) return { outcome: "ignored" };
  const read = await deps.reader.post(change.id);
  if (change.field === "delete") {
    // A readable media was not deleted; only a definite not-found read confirms the deletion.
    if (read.status === "ok") return { outcome: "ignored" };
    if (read.status !== "api_error" || read.httpStatus !== 400 || read.apiCode !== 100 || read.apiSubcode !== 33 ||
      (read.retryAt !== undefined && read.retryAt > deps.now)) return { outcome: "pending" };
    const draftId = deps.drafts.find(draft => draft.mainId === change.id)?.id ??
      deps.notices.find(notice => notice.kind === "published" && notice.mediaId === change.id)?.draftId;
    return { outcome: "recorded", notice: { kind: "deleted", mediaId: change.id, deletedAt: change.deletedAt ?? deps.now,
      verifiedAt: deps.now, ...(draftId === undefined ? {} : { draftId }) } };
  }
  if (read.status !== "ok") return { outcome: transient(read) ? "pending" : "ignored" };
  const post = read.value, permalink = officialPermalink(post), publishedAt = parseTime(post.timestamp);
  if (post.id !== change.id || post.username?.toLowerCase() !== deps.owner || permalink === null || publishedAt === null ||
    post.media_type !== "IMAGE") return { outcome: "ignored" };
  const matches = unconfirmedScheduled.filter(draft =>
    draft.nativeSchedule !== undefined && Math.abs(draft.nativeSchedule.publishAt - publishedAt) <= WINDOW_MS && post.text === draft.main);
  const draft = matches.length === 1 ? matches[0] : undefined;
  return draft === undefined ? { outcome: "ignored" } : { outcome: "recorded", notice: { kind: "published", mediaId: post.id,
    permalink, publishedAt, verifiedAt: deps.now, draftId: draft.id } };
}
