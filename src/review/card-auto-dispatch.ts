import { existsSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { dealPriceChangedIds } from "../content/deal-publication-policy";
import { DEAL_THEME } from "../content/deal-source";
import { dailyPostGate } from "../content/draft-admission";
import { automaticThemeEligible, cardAutoPublishOf } from "./card-auto-policy";
import { contentPolicyForTheme } from "./content-policy";
import type { DispatchPorts } from "./approved-dispatch-cli";
import { executeGraphAutomaticCard, graphReconcilable } from "./graph-publish";
import { load, reviewTargetConfig } from "./review-target-config";
import { reviewRouteFor, sameRoute } from "./review-delivery";
import { ApprovedPublishError, authorizeGraph, graphHoldOf, resolveReviewRuntime, storeOf } from "./publish-runtime";
import type { ResolvedRuntime } from "./publish-runtime";
import { sendPrivateText } from "./review-telegram";
import { publicationKind, publicationNotice } from "./publication-notice";

const receiptPath = (runtime: ResolvedRuntime, id: string): string =>
  join(runtime.paths.dataDir, "card-auto-receipts", `${id}.json`);
/** Unresolved automatic Graph attempts stay eligible for read-only reconciliation over this window. */
export const AUTO_RECONCILE_WINDOW_MS = 72 * 3_600_000;

/** Read-only recovery hint for unresolved automatic Graph attempts; never admits a new publication or receipt. */
export async function automaticReconcileQueue(runtime: ResolvedRuntime,
  ambient: Readonly<Record<string, string | undefined>>, now: number): Promise<readonly string[]> {
  if (runtime.persona !== "eunji") return [];
  if (graphHoldOf(runtime.env, ambient, now)?.status === "wait") return [];
  const snapshot = await storeOf(runtime).read(), pending: string[] = [];
  const attemptedAt = (draft: { readonly mainAttemptedAt?: string }) => Date.parse(draft.mainAttemptedAt ?? "");
  for (const draft of snapshot.drafts.toSorted((a, b) =>
    (Number.isFinite(attemptedAt(a)) ? attemptedAt(a) : Number.POSITIVE_INFINITY) -
    (Number.isFinite(attemptedAt(b)) ? attemptedAt(b) : Number.POSITIVE_INFINITY) ||
    a.id.localeCompare(b.id))) {
    if (draft.status !== "publishing" || draft.publishChannel !== "graph" || cardAutoPublishOf(draft) === undefined) continue;
    const at = attemptedAt(draft);
    if (!Number.isFinite(at) || at > now || now - at > AUTO_RECONCILE_WINDOW_MS) continue;
    let found;
    try { found = authorizeGraph(snapshot, draft.id, runtime.review); }
    catch (error) { if (error instanceof ApprovedPublishError) continue; throw error; }
    if ("autoPublish" in found.publication && graphReconcilable(found.draft, found.publication)) pending.push(draft.id);
    if (pending.length === 3) break;
  }
  return pending;
}

/** A read-only hint. The child rechecks the grant, preview, owner rejection and admission under the account lock. */
export async function automaticCardQueue(runtime: ResolvedRuntime, ambient: Readonly<Record<string, string | undefined>>,
  now: number): Promise<readonly string[]> {
  if (runtime.persona !== "eunji") return [];
  const snapshot = await storeOf(runtime).read();
  const priceChanged = await dealPriceChangedIds(runtime.paths.dataDir);
  return snapshot.drafts.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).filter(draft => {
    const policy = contentPolicyForTheme(draft.normalTheme);
    if (policy === undefined || !policy.autoEnabled(runtime.env, ambient)) return false;
    if (cardAutoPublishOf(draft) !== undefined && draft.mainAttemptedAt !== undefined)
      return !existsSync(receiptPath(runtime, draft.id));
    if (!policy.featureEnabled(runtime.env, ambient)) return false;
    if (policy.theme === DEAL_THEME && priceChanged.has(draft.id)) return false;
    const ownerImmediate = policy.isOwnerImmediate(draft, runtime.env, now);
    return automaticThemeEligible(policy, draft, runtime.review, now) &&
      dailyPostGate(snapshot, now, { draft, candidates: policy.queueDailyLimit(runtime.env) }) === null &&
      policy.queueSpacingOk(snapshot.drafts, draft, now, runtime.env, ownerImmediate) &&
      (ownerImmediate || (policy.postingWindowOpen(now) && policy.publishWait(draft, now) === null));
  }).map(draft => draft.id);
}

/** The reservation contains delivery suppression only, never evidence that Threads or Telegram succeeded. */
async function reserveReceipt(runtime: ResolvedRuntime, id: string, contentHash: string, at: number): Promise<boolean> {
  const directory = join(runtime.paths.dataDir, "card-auto-receipts");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let file;
  try { file = await open(receiptPath(runtime, id), "wx", 0o600); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "EEXIST") return false; throw error; }
  try { await file.writeFile(JSON.stringify({ draftId: id, contentHash, at: new Date(at).toISOString() }) + "\n"); await file.sync(); }
  finally { await file.close(); }
  for (const path of [directory, runtime.paths.dataDir]) {
    const parent = await open(path, "r");
    try { await parent.sync(); } finally { await parent.close(); }
  }
  return true;
}

/** Runs only in the credentialed publisher's flock child. Recovery sends at most one reserved result notification. */
export async function runAutomaticCardDispatch(id: string, ports: DispatchPorts) {
  try {
    if (!/^review-eunji-\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/.test(id))
      throw new ApprovedPublishError("invalid_arguments");
    const runtime = await resolveReviewRuntime({ ...ports.publish, publishTransport: "graph" });
    const bot = await load(ports.telegramEnvironment, "telegram_config");
    const telegram = reviewTargetConfig(bot, runtime.env, true);
    const expectedRoute = reviewRouteFor(runtime.review, true);
    if (expectedRoute === null || !sameRoute({ chatId: telegram.chatId, ...(telegram.threadId === null ? {} : { threadId: telegram.threadId }) }, expectedRoute))
      throw new ApprovedPublishError("invalid_route");
    const outcome = await executeGraphAutomaticCard(id, ports.publish);
    const draft = (await storeOf(runtime).read()).drafts.find(candidate => candidate.id === id);
    const grant = draft === undefined ? undefined : cardAutoPublishOf(draft);
    if (grant === undefined || draft?.mainAttemptedAt === undefined || outcome.status === "busy" ||
      outcome.status === "refused" && !("draftId" in outcome) ||
      !(await reserveReceipt(runtime, id, grant.contentHash, ports.publish.now())))
      return { ...outcome, receipt: "skipped" as const };
    const text = publicationNotice({ id, contentHash: grant.contentHash, main: draft.main, kind: publicationKind(draft),
      persona: "은지", automatic: true, at: ports.publish.now(), outcome });
    const receipt = await sendPrivateText(telegram, { id: `auto-${id}`, text }, ports.transport);
    return { ...outcome, receipt: receipt.kind };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "error" as const, reason: "reason" in error ? String(error.reason) : "operation_failed" };
  }
}
