import { mkdir, open, readFile, rm } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import type { NormalDraft } from "../content/normal-posts";
import { DAILY_LIFE_THEME, dailyLifePublicationEnabled } from "../content/card-news-policy";
import { dealCardSpacing } from "../content/deal-publication-policy";
import { isRecord as object } from "../config/record";
import { ApprovedPublishError, authorize, cardAdmission, resolveReviewRuntime, settled, stagePathOf, storeOf } from "./publish-runtime";
import type { Outcome, PublishPorts, ResolvedRuntime } from "./publish-runtime";
import { executeApproved } from "./review-publish";
import type { ReviewMessageId } from "./review-types";
export { dealReplyPinQueue } from "./deal-reply";

/** This reference is inside the hashed owner selection and is saved atomically with approval.
 * Older callback approvals deliberately retain their original scheduling policy. */
export const IMMEDIATE_CALLBACK_PREFIX = "callback-now-";
export function immediateApproval(draft: NormalDraft): string | null {
  const approval = draft.ownerReview?.approval, message = approval?.selection.ownerMessage;
  return approval !== undefined && message?.callback !== undefined &&
    message.reference === `${IMMEDIATE_CALLBACK_PREFIX}${message.callback.queryId}` ? approval.approvalHash : null;
}

const resultPath = (runtime: ResolvedRuntime, id: string) => join(runtime.paths.dataDir, "approved-dispatch", `${id}.json`);
interface MediaRetry {
  readonly reason: "media_unavailable";
  readonly firstBlockedAt: number;
  readonly attempts: number;
}
export type DispatchState = ({ readonly state: "handled" } | { readonly state: "waiting"; readonly retryAt: number;
  readonly reason?: "provider_wait" | "media_unavailable" }) &
  { readonly mediaRetry?: MediaRetry };
const MEDIA_RETRY_WINDOW = 15 * 60_000;
const MEDIA_RETRY_DELAYS = [30_000, 60_000, 120_000, 300_000] as const;
export interface DispatchWait { readonly draftId: string; readonly approvalHash: string; readonly retryAt: number }
/** Suppression/admission metadata only. It contains no provider IDs, permalinks, receipts or publication outcomes. */
export async function dispatchState(runtime: ResolvedRuntime, id: string, approvalHash: string): Promise<DispatchState | null> {
  let text: string;
  try { text = await readFile(resultPath(runtime, id), "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!object(value) || value["version"] !== 1 || value["draftId"] !== id || value["approvalHash"] !== approvalHash)
    throw new ApprovedPublishError("invalid_selection");
  const metadata = value["mediaRetry"];
  let mediaRetry: MediaRetry | undefined;
  if (metadata !== undefined) {
    if (!object(metadata) || Object.keys(metadata).length !== 3 || metadata["reason"] !== "media_unavailable" ||
      typeof metadata["firstBlockedAt"] !== "number" || !Number.isSafeInteger(metadata["firstBlockedAt"]) || metadata["firstBlockedAt"] <= 0 ||
      typeof metadata["attempts"] !== "number" || !Number.isSafeInteger(metadata["attempts"]) || metadata["attempts"] <= 0)
      throw new ApprovedPublishError("invalid_selection");
    mediaRetry = { reason: "media_unavailable", firstBlockedAt: metadata["firstBlockedAt"], attempts: metadata["attempts"] };
  }
  const extra = mediaRetry === undefined ? {} : { mediaRetry }, keys = mediaRetry === undefined ? 0 : 1;
  switch (value["state"]) {
    case "handled":
      if (Object.keys(value).length === 4 + keys) return { state: "handled", ...extra };
      break;
    case "waiting": {
      const retryAt = value["retryAt"], reason = value["reason"];
      if ((reason === undefined || reason === "provider_wait" || reason === "media_unavailable" && mediaRetry !== undefined) &&
        Object.keys(value).length === 5 + keys + (reason === undefined ? 0 : 1) &&
        typeof retryAt === "number" && Number.isSafeInteger(retryAt) && retryAt > 0 &&
        (mediaRetry === undefined || retryAt > mediaRetry.firstBlockedAt))
        return { state: "waiting", retryAt, ...extra, ...(reason === undefined ? {} : { reason }) };
      break;
    }
  }
  throw new ApprovedPublishError("invalid_selection");
}

/** Policy deadlines are always derived from today's runtime and history, never cached as provider holds. */
function policyWait(runtime: ResolvedRuntime, drafts: readonly NormalDraft[], draft: NormalDraft, now: number,
  ambient: Readonly<Record<string, string | undefined>> = {}): number | null {
  const admission = cardAdmission(runtime, draft, now, ambient);
  if (admission !== null && admission.status !== "wait") return null;
  const spacing = dealCardSpacing(drafts, draft, now, runtime.env);
  const retryAt = Math.max(admission?.retryAt ?? now, spacing ?? now);
  return retryAt > now ? retryAt : null;
}

async function saveState(runtime: ResolvedRuntime, id: string, approvalHash: string, state: DispatchState): Promise<void> {
  const directory = join(runtime.paths.dataDir, "approved-dispatch");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFileAtomic(resultPath(runtime, id), JSON.stringify({ version: 1, draftId: id, approvalHash, ...state }) + "\n", { sync: "file" });
  for (const parent of [directory, runtime.paths.dataDir]) {
    const handle = await open(parent, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  }
}

/** A wakeup is a hint, never authorization. Only fresh callback selections from this exact account are eligible.
 * Startup uses this same scan, so a crash between saving approval and waking the worker cannot lose it. */
export async function approvalQueue(runtime: ResolvedRuntime, now: number, ambient: PublishPorts["processEnv"] = {}): Promise<{
  readonly pending: readonly string[]; readonly wait: DispatchWait | null;
}> {
  const snapshot = await storeOf(runtime).read(), pending: string[] = [];
  let wait: DispatchWait | null = null;
  for (const draft of snapshot.drafts.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) {
    const hash = immediateApproval(draft);
    if (hash === null || draft.persona !== runtime.persona || draft.status === "scheduled" || draft.status === "scheduling") continue;
    if (unattempted(draft) && draft.normalTheme === DAILY_LIFE_THEME && !dailyLifePublicationEnabled(runtime.env, ambient)) continue;
    try { authorize(snapshot, draft.id, runtime.review); }
    catch (error) { if (error instanceof ApprovedPublishError) continue; throw error; }
    const state = await dispatchState(runtime, draft.id, hash);
    if (state?.state === "handled") continue;
    const policy = unattempted(draft) ? policyWait(runtime, snapshot.drafts, draft, now) : null;
    // A legacy reasonless sidecar is executed once to rediscover its cause.
    const retryAt = Math.max(policy ?? now,
      state?.state === "waiting" && state.reason !== undefined && unattempted(draft) ? state.retryAt : now);
    if (retryAt > now) {
      if (wait === null || retryAt < wait.retryAt) wait = { draftId: draft.id, approvalHash: hash, retryAt };
    } else pending.push(draft.id);
  }
  return { pending, wait };
}
export const pendingApprovals = async (runtime: ResolvedRuntime, now = Date.now()): Promise<readonly string[]> =>
  (await approvalQueue(runtime, now)).pending;

/** Only a pristine selected draft can resume a known pre-dispatch wait. Any durable intent is never replayed. */
function unattempted(draft: NormalDraft): boolean {
  return draft.status === "draft" && draft.publishChannel === undefined && draft.mainAttemptedAt === undefined &&
    draft.mainId === undefined && draft.mainPermalink === undefined && draft.mainPublishedAt === undefined &&
    draft.publishedAt === undefined && draft.ownerApprovalHash === undefined && draft.nativeSchedule === undefined &&
    draft.photoDispatch === undefined && draft.graphDispatch === undefined;
}

/** Called by the credentialed publisher under the shared publish flock, never by the review bot.
 * Existing execution owns the account lock, live identity, holds, byte verification, daily admission and durable intent.
 * A crash after that intent can only return unresolved/already_published on recovery, never submit again. */
export async function dispatchApproved(id: string, ports: PublishPorts): Promise<{
  readonly outcome: Outcome; readonly fresh: boolean; readonly messageId?: ReviewMessageId;
}> {
  const runtime = await resolveReviewRuntime(ports), snapshot = await storeOf(runtime).read();
  const found = authorize(snapshot, id, runtime.review), hash = immediateApproval(found.draft);
  if (hash === null) throw new ApprovedPublishError("invalid_selection");
  if (unattempted(found.draft) && found.draft.normalTheme === DAILY_LIFE_THEME && !dailyLifePublicationEnabled(runtime.env, ports.processEnv))
    return { outcome: { status: "refused", reason: "not_pending" }, fresh: false };
  const previous = await dispatchState(runtime, id, hash);
  if (previous?.state === "handled") return {
    // The sidecar cannot prove publication. Reconstruct any publication answer from the validated normal store only.
    outcome: settled(found.draft, found.publication) ?? { status: "refused", reason: "not_pending" }, fresh: false,
  };
  if (previous?.state === "waiting" && previous.reason !== undefined && previous.retryAt > ports.now() && unattempted(found.draft))
    return { outcome: { status: "wait", retryAt: previous.retryAt }, fresh: false };
  if (!unattempted(found.draft)) {
    const outcome = found.draft.normalTheme === "coupang-deal" && found.draft.status === "published"
      ? await executeApproved(id, ports)
      : settled(found.draft, found.publication) ?? { status: "unresolved" as const, draftId: id };
    await saveState(runtime, id, hash, { state: "handled" });
    return { outcome, fresh: true,
      messageId: found.publication.ownerMessage.callback?.previewMessageId };
  }
  if (previous?.state === "waiting" && previous.reason === undefined)
    await rm(resultPath(runtime, id), { force: true });
  const policy = policyWait(runtime, snapshot.drafts, found.draft, ports.now(), ports.processEnv);
  if (policy !== null) return { outcome: { status: "wait", retryAt: policy }, fresh: false };
  const stageRoot = join(runtime.paths.dataDir, "browser-stage"), staged = stagePathOf(stageRoot, found.publication, true);
  const startedAt = ports.now();
  let outcome: Outcome;
  try {
    outcome = previous?.mediaRetry !== undefined && unattempted(found.draft) &&
      startedAt >= previous.mediaRetry.firstBlockedAt + MEDIA_RETRY_WINDOW
      ? { status: "blocked", draftId: id, reason: "media_unavailable" }
      : await executeApproved(id, { ...ports, stageRoot, sharedStage: true });
  }
  finally { if (staged !== null) await rm(staged, { force: true }); }
  // Contention is retried only when the real account lock is released, not by a timer or callback replay.
  if (outcome.status !== "busy") {
    const current = authorize(await storeOf(runtime).read(), id, runtime.review).draft;
    if (immediateApproval(current) !== hash) throw new ApprovedPublishError("invalid_selection");
    if (outcome.status === "wait" && unattempted(current)) {
      const fresh = await resolveReviewRuntime(ports), history = await storeOf(fresh).read();
      if (policyWait(fresh, history.drafts, current, ports.now(), ports.processEnv) !== null) {
        await rm(resultPath(runtime, id), { force: true });
        return { outcome, fresh: true, messageId: found.publication.ownerMessage.callback?.previewMessageId };
      }
    }
    let state: DispatchState = { state: "handled" };
    if (unattempted(current)) {
      if (outcome.status === "blocked" && outcome.reason === "media_unavailable") {
        const mediaRetry: MediaRetry = { reason: "media_unavailable",
          firstBlockedAt: previous?.mediaRetry?.firstBlockedAt ?? startedAt,
          attempts: (previous?.mediaRetry?.attempts ?? 0) + 1 };
        const expiresAt = mediaRetry.firstBlockedAt + MEDIA_RETRY_WINDOW;
        if (ports.now() < expiresAt) {
          const delay = MEDIA_RETRY_DELAYS[Math.min(mediaRetry.attempts - 1, MEDIA_RETRY_DELAYS.length - 1)]!;
          outcome = { status: "wait", retryAt: Math.min(ports.now() + delay, expiresAt) };
          state = { state: "waiting", retryAt: outcome.retryAt, reason: "media_unavailable", mediaRetry };
        } else state = { state: "handled", mediaRetry };
      } else if (outcome.status === "wait") state = { state: "waiting", retryAt: outcome.retryAt, reason: "provider_wait",
        ...(previous?.mediaRetry === undefined ? {} : { mediaRetry: previous.mediaRetry }) };
    }
    await saveState(runtime, id, hash, state);
  }
  return { outcome, fresh: outcome.status !== "busy", messageId: found.publication.ownerMessage.callback?.previewMessageId };
}
