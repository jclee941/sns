// Publishes at most one owner-approved Eunji candidate per run inside the posting window, through the exact approved execution.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultPorts } from "./approved-publish-cli";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { readEnv } from "../config/env";
import { INVITE_THEME, dailyPostGate, isInvitePhoto, postingGate } from "../content/invitation-photo";
import { cardCandidateExpired, cardCandidateLimit, DAILY_LIFE_THEME, dailyLifePublicationEnabled } from "../content/card-news-policy";
import type { PostGate } from "../content/invitation-photo";
import { sourceAlreadyUsed } from "../content/autonomous-photo-state";
import { NormalPostError, planNormalPost } from "../content/normal-posts";
import type { NormalSnapshot } from "../content/normal-posts";
import { PersonaConfigError } from "../config/personas";
import { ReviewError, validateApproval, verifyReviewMedia } from "./review";
import type { ReviewKind, ReviewPublication, ReviewRuntime } from "./review";
import { load, ReviewCliError, reviewTargetConfig } from "./review-target-config";
import { executeGraphApproved } from "./graph-publish";
import { ApprovedPublishError, executeApproved, graphHoldOf, holdOf, resolveReviewRuntime, stagePathOf, storeOf } from "./review-publish";
import type { Hold, Outcome, PublishPorts } from "./review-publish";
import { defaultReviewTelegramTransport, sendPrivateText } from "./review-telegram";
import type { ReviewSendResult, ReviewTelegramTransport } from "./review-telegram";
import { publicationKind, publicationNotice } from "./publication-notice";

export interface NextPorts {
  /** Ports of the exact approved execution; the stage is replaced by the shared browser stage under the data directory. */
  readonly publish: PublishPorts;
  /** The separately mounted review bot file used for the private receipt. */
  readonly telegramEnvironment: () => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
}
/** The private receipt's delivery outcome; sent once per dispatched attempt and never retried. */
type Receipt = ReviewSendResult["kind"];
export type NextValue =
  | Outcome
  | (Outcome & { readonly receipt: Receipt })
  | { readonly status: "next"; readonly draftId: string; readonly kind: ReviewKind; readonly invitation: boolean }
  | { readonly status: "no_action"; readonly reason: "no_approved_candidate" | PostGate }
  | { readonly status: "error"; readonly reason: string };
export interface NextResult { readonly code: 0 | 1; readonly value: NextValue }
interface Picked { readonly draftId: string; readonly publication: ReviewPublication; readonly invitation: boolean }

const defaults: NextPorts = {
  publish: defaultPorts, transport: defaultReviewTelegramTransport,
  telegramEnvironment: () => readEnv(process.env["SNS_REVIEW_SLACK_PATH"] || process.env["SNS_REVIEW_TELEGRAM_PATH"] || "/run/secrets/review-telegram/config"),
};

/** Oldest approved, unpublished Eunji candidate that may go live now; window and spacing bind every post, the cap only invitations. */
function pickNext(snapshot: NormalSnapshot, runtime: ReviewRuntime, now: number, photoInvitation: boolean,
  env: Readonly<Record<string, string>>, ambient: PublishPorts["processEnv"]): Picked | { readonly reason: "no_approved_candidate" | PostGate } {
  const approved = snapshot.drafts.filter(draft => (draft.persona ?? "eunji") === "eunji" && draft.ownerReview !== undefined &&
    (draft.normalTheme !== DAILY_LIFE_THEME || dailyLifePublicationEnabled(env, ambient)) &&
    !sourceAlreadyUsed(snapshot, draft.id) &&
    (env["SNS_CARD_NEWS_ENABLED"] === "true" ? draft.normalTheme === "card-news" : draft.normalTheme !== "card-news") &&
    (draft.normalTheme !== "card-news" || !cardCandidateExpired(draft, now)) &&
    (!photoInvitation || isInvitePhoto(draft)))
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .flatMap(draft => {
      const check = validateApproval(draft, runtime);
      return check.status === "approved" && (!photoInvitation || (check.publication.kind === "photo" && check.publication.media !== null))
        ? [{ draftId: draft.id, publication: check.publication, invitation: draft.normalTheme === INVITE_THEME }] : [];
    });
  let first: PostGate | null = null;
  for (const candidate of approved) {
    const draft = snapshot.drafts.find(draft => draft.id === candidate.draftId)!;
    const gate = dailyPostGate(snapshot, now, { draft, candidates: cardCandidateLimit(env["SNS_CARD_NEWS_CANDIDATES"]) }) ??
      (draft.normalTheme === "card-news" ? null : postingGate(snapshot, now, candidate.invitation));
    if (gate === null) return candidate;
    first ??= gate;
  }
  return { reason: first ?? "no_approved_candidate" };
}

async function next(command: "plan" | "execute", ports: NextPorts, photoInvitation: boolean): Promise<NextResult> {
  const runtime = await resolveReviewRuntime(ports.publish);
  if (runtime.persona !== "eunji") throw new ApprovedPublishError("runtime_mismatch");
  // The receipt route is parsed before anything can be dispatched; planning needs no bot.
  const graph = ports.publish.publishTransport === "graph", now = ports.publish.now();
  const hold: Hold | null = (graph ? graphHoldOf : holdOf)(runtime.env, ports.publish.processEnv, now);
  if (hold !== null) return { code: 1, value: hold };
  const snapshot = await storeOf(runtime).read(), pending = planNormalPost(snapshot, "eunji");
  if (pending.status === "unresolved") return { code: 1, value: { status: "unresolved", draftId: pending.draftId } };
  const picked = pickNext(snapshot, runtime.review, now, photoInvitation, runtime.env, ports.publish.processEnv);
  if ("reason" in picked) return { code: 0, value: { status: "no_action", reason: picked.reason } };
  if (photoInvitation && picked.publication.media !== null && !(await verifyReviewMedia(picked.publication.media)))
    return { code: 1, value: { status: "blocked", draftId: picked.draftId, reason: "media_unverified" } };
  if (command === "plan") return { code: 0, value: { status: "next", draftId: picked.draftId, kind: picked.publication.kind, invitation: picked.invitation } };
  const bot = await load(ports.telegramEnvironment, "telegram_config");
  const telegram = reviewTargetConfig(bot, runtime.env, picked.publication.slides !== undefined);
  let outcome: Outcome;
  if (graph) outcome = await executeGraphApproved(picked.draftId, ports.publish);
  else {
    const stageRoot = join(runtime.paths.dataDir, "browser-stage"), staged = stagePathOf(stageRoot, picked.publication, true);
    try { outcome = await executeApproved(picked.draftId, { ...ports.publish, stageRoot, sharedStage: true }); }
    finally { if (staged !== null) await rm(staged, { force: true }); }
  }
  if (!(outcome.status === "published" || outcome.status === "uncertain" || outcome.status === "refused" && "draftId" in outcome))
    return { code: outcome.status === "already_published" || outcome.status === "no_action" ? 0 : 1, value: outcome };
  const text = publicationNotice({ id: picked.draftId, contentHash: picked.publication.contentHash, main: picked.publication.main,
    kind: publicationKind(snapshot.drafts.find(draft => draft.id === picked.draftId)), persona: "은지", at: ports.publish.now(), outcome });
  const receipt = (await sendPrivateText(telegram, { id: `receipt-${picked.draftId}`, text }, ports.transport)).kind;
  return { code: outcome.status === "published" ? 0 : 1, value: { ...outcome, receipt } };
}

/** `plan` reads only; `execute` runs the existing exact approved execution once for the picked candidate. There is no bypass flag;
 * `--graph` (photo invitations only) selects the official Graph transport. */
export async function runApprovedNext(args: readonly string[], ports: NextPorts = defaults): Promise<NextResult> {
  try {
    const { positionals, values } = parseArgs({ args: [...args], strict: true, allowPositionals: true,
      options: { "photo-invitation": { type: "boolean", default: false }, graph: { type: "boolean", default: false } } });
    const command = positionals[0];
    if (positionals.length !== 1 || (command !== "plan" && command !== "execute") || (values.graph && !values["photo-invitation"])) {
      throw new ApprovedPublishError("invalid_arguments");
    }
    const selected = values.graph ? { ...ports, publish: { ...ports.publish, publishTransport: "graph" as const } } : ports;
    return await next(command, selected, values["photo-invitation"]);
  } catch (error) {
    if (error instanceof ApprovedPublishError) return { code: 1, value: { status: "refused", reason: error.reason } };
    const reason = error instanceof ReviewCliError || error instanceof NormalPostError || error instanceof PersonaConfigError ||
      error instanceof ReviewError || error instanceof ReciprocityStateError ? error.reason :
      error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

if (import.meta.main) {
  const result = await runApprovedNext(Bun.argv.slice(2));
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
