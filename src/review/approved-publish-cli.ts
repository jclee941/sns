import { parseArgs } from "node:util";
import { isRecord as object } from "../config/record";
import { createThreadsBrowserApi } from "../engagement/browser-api";
import { createThreadsTextPublisher } from "../engagement/browser-publish";
import { createApiTextPublisher } from "../engagement/api-text";
import { createApiPhotoPublisher } from "../engagement/api-photo";
import { createThreadsHttpIdentity } from "../engagement/web-api-identity";
import { createApiReceiptReader } from "./api-receipts";
import { reconcileGraph } from "./graph-publish";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { readEnv } from "../config/env";
import { NormalPostError } from "../content/normal-posts";
import { PersonaConfigError } from "../config/personas";
import { approveReviewCandidate, rejectReviewCandidate, ReviewError, validateReviewAuthorization } from "./review";
import { sameReviewAccount } from "./review-types";
import { sameRoute } from "./review-delivery";
import type { OwnerMessage, OwnerSelection, ReviewAccount, ReviewRuntime } from "./review";
import {
  ApprovedPublishError, authorize, executeApproved, holdOf, planApproved, resolveReviewRuntime, REVIEW_RUNTIME_PATHS, settled, storeOf,
} from "./review-publish";
import type { Hold, Outcome, PublishPorts, Session } from "./review-publish";
import { createReceiptReader, loadPhotoAdapter } from "../engagement/browser-receipts";
import { parseReceipt, permalinkPattern, publishedDraft } from "./review-receipts";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import { verifyPhotoAsset } from "../engagement/photo-asset";
import type { PhotoAssetVerification } from "../engagement/photo-asset";

export type CliValue =
  | Outcome
  | { readonly status: "approved" | "rejected"; readonly draftId: string; readonly approvalHash?: string }
  | { readonly status: "no_action"; readonly draftId: string; readonly reason: "not_attempted" }
  | { readonly status: "context"; readonly persona: string; readonly account: ReviewAccount;
      readonly route: { readonly chatId: string; readonly threadId?: number; readonly cardChatId?: string };
      readonly transport?: "web-api";
      readonly deployment: string; readonly lockPath: string; readonly dataDir: string; readonly hold: Hold | null }
  | { readonly status: "error"; readonly reason: string };
export interface CliResult { readonly code: 0 | 1; readonly value: CliValue }
const OK_STATUSES: readonly string[] = ["context", "approved", "rejected", "planned", "already_published", "published", "no_action"];

const defaultTransport = process.env["SNS_THREADS_TRANSPORT"] === "web-api" ? "web-api" : "browser";
function apiSessionPath(path: string | undefined): string {
  if (!path) throw new ApprovedPublishError("invalid_binding");
  return path;
}
export const defaultPorts: PublishPorts = {
  publishTransport: defaultTransport,
  environment: readEnv, processEnv: process.env, paths: REVIEW_RUNTIME_PATHS, stageRoot: "/tmp/sns-approved", now: Date.now,
  identity: options => defaultTransport === "web-api"
    ? createThreadsHttpIdentity(options, { sessionPath: apiSessionPath(options.sessionPath) }) : createThreadsBrowserApi(options),
  text: options => {
    if (defaultTransport === "browser") return createThreadsTextPublisher(options);
    if (!options.browserUserId) throw new ApprovedPublishError("invalid_binding");
    return createApiTextPublisher({ expectedUsername: options.expectedUsername, browserUserId: options.browserUserId },
      { sessionPath: apiSessionPath(options.sessionPath) });
  },
  reader: options => defaultTransport === "web-api"
    ? createApiReceiptReader(options, { sessionPath: apiSessionPath(options.sessionPath) }) : createReceiptReader(options),
  photo: async options => defaultTransport === "web-api"
    ? createApiPhotoPublisher(options, { sessionPath: apiSessionPath(options.sessionPath) })
    : (await loadPhotoAdapter()).createPhotoPublisher(options),
  asset: verifyPhotoAsset,
};

/** Structural parse of the operator-relayed owner message; the review helpers validate it again. */
function parseSelection(raw: string): OwnerSelection | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  const message = object(value) ? value["ownerMessage"] : undefined;
  if (!object(value) || typeof value["contentHash"] !== "string" || !object(message)) return null;
  const { source, reference, text, at, userId, chatId, threadId } = message;
  if ((source !== "telegram-owner" && source !== "slack-owner") || typeof reference !== "string" || typeof text !== "string" || typeof at !== "string" ||
    typeof userId !== "string" || typeof chatId !== "string" || (threadId !== undefined && typeof threadId !== "number")) return null;
  return { contentHash: value["contentHash"], ownerMessage: { source, reference, text, at, userId, chatId, ...(threadId === undefined ? {} : { threadId }) } };
}
const ownerMatches = (message: OwnerMessage, route: ReviewRuntime): boolean =>
  route.ownerUserIds.includes(message.userId) &&
  (sameRoute(message, route) || (route.cardChatId !== undefined && sameRoute(message, { chatId: route.cardChatId })));

/** Owner, route and account are checked against the configured runtime BEFORE anything is saved. */
async function decide(verb: "approve" | "reject", id: string, raw: string, ports: PublishPorts): Promise<CliValue> {
  const selection = parseSelection(raw), runtime = await resolveReviewRuntime(ports);
  if (selection === null || !ownerMatches(selection.ownerMessage, runtime.review)) throw new ApprovedPublishError(selection === null ? "invalid_selection" : "owner");
  const store = storeOf(runtime);
  if (!(await store.lock())) return { status: "busy" };
  try {
    const draft = (await store.read()).drafts.find(candidate => candidate.id === id);
    if (draft === undefined) throw new ApprovedPublishError("unknown_draft");
    if (draft.ownerReview === undefined || !sameReviewAccount(draft.ownerReview.account, runtime.review.account)) throw new ApprovedPublishError("account");
    const next = verb === "approve" ? approveReviewCandidate(draft, selection) : rejectReviewCandidate(draft, selection);
    const check = verb === "approve" ? validateReviewAuthorization(next, runtime.review) : null;
    if (check?.status === "refused") throw new ApprovedPublishError(check.reason);
    if (next !== draft) await store.save(next, draft);
    const approvalHash = next.ownerReview?.approval?.approvalHash;
    return verb === "approve" ? { status: "approved", draftId: id, ...(approvalHash === undefined ? {} : { approvalHash }) } : { status: "rejected", draftId: id };
  } finally { await store.unlock(); }
}

/** Read-only observation: saves a monotonic published state only for an exact, verified receipt; never resubmits. */
async function observe({ runtime, store, ports }: Session, found: ReturnType<typeof authorize>, permalink: string | undefined): Promise<CliValue> {
  const { draft, publication } = found, draftId = publication.draftId, unresolved: CliValue = { status: "unresolved", draftId };
  const attemptedAt = Date.parse(draft.mainAttemptedAt ?? "");
  if (draft.status !== "publishing" || !["browser", "web-api"].includes(draft.publishChannel ?? "") || !Number.isFinite(attemptedAt) ||
    draft.ownerApprovalHash !== publication.approvalHash) return unresolved;
  let dispatch;
  let asset: PhotoAssetVerification | null = null;
  if (publication.kind === "photo") {
    if (publication.media === null) return unresolved;
    if (photoDispatchMatches(draft.photoDispatch, {
      imageSha256: publication.media.sha256, authorId: publication.account.browserUserId, attemptedAt,
    })) {
      if (permalink !== undefined && permalink !== draft.photoDispatch.permalink) return unresolved;
      dispatch = draft.photoDispatch;
    } else if (permalink === undefined || ports.asset === undefined) return unresolved;
  }
  const reader = await ports.reader({ cdpUrl: runtime.paths.cdpUrl, loaderPath: runtime.loaderPath, publication, attemptedAt,
    sessionPath: runtime.env["SNS_WEB_SESSION_PATH"] ?? `/state/web-session-${runtime.persona}.json`,
    ...(permalink === undefined ? {} : { permalink }), ...(dispatch === undefined ? {} : { photoDispatch: dispatch }) });
  let observed: unknown;
  try { observed = await reader.read(); }
  catch (error) { if (!(error instanceof Error)) throw error; return unresolved; }
  finally { await reader.close(); }
  if (publication.kind === "photo" && dispatch === undefined && publication.media !== null && ports.asset !== undefined &&
    object(observed) && typeof observed["id"] === "string" && typeof observed["permalink"] === "string" &&
    typeof observed["imageUrl"] === "string" && observed["authorId"] === publication.account.browserUserId &&
    observed["permalink"] === permalink && typeof observed["takenAt"] === "number" &&
    observed["takenAt"] >= attemptedAt - 1000 && observed["takenAt"] <= ports.now() + 1000) {
    try {
      asset = await ports.asset({ referencePath: publication.media.path, imageSha256: publication.media.sha256,
        postId: observed["id"], authorId: publication.account.browserUserId, attemptedAt,
        permalink: observed["permalink"], imageUrl: observed["imageUrl"] }, ports.now());
    } catch (error) { if (!(error instanceof Error)) throw error; return unresolved; }
  }
  const receipt = parseReceipt(publication, observed, attemptedAt, ports.now(), dispatch, asset);
  if (receipt === null) return unresolved;
  await store.save(publishedDraft(draft, receipt), draft);
  return { status: "published", draftId, ...receipt };
}
async function reconcile(id: string, permalink: string | undefined, ports: PublishPorts): Promise<CliValue> {
  const runtime = await resolveReviewRuntime(ports), store = storeOf(runtime);
  if (permalink !== undefined && !permalinkPattern(runtime.review.account.username).test(permalink)) throw new ApprovedPublishError("invalid_permalink");
  if (!(await store.lock())) return { status: "busy" };
  try {
    const found = authorize(await store.read(), id, runtime.review), done = settled(found.draft, found.publication);
    if (done === null) return { status: "no_action", draftId: id, reason: "not_attempted" };
    if (found.draft.status !== "publishing") return done;
    return found.draft.publishChannel === "graph" ? await reconcileGraph({ runtime, store, ports }, found, permalink)
      : await observe({ runtime, store, ports }, found, permalink);
  } finally { await store.unlock(); }
}

async function context(ports: PublishPorts): Promise<CliValue> {
  const runtime = await resolveReviewRuntime(ports), { account, chatId, threadId, cardChatId } = runtime.review;
  return { status: "context", persona: runtime.persona, account,
    route: { chatId, ...(threadId === undefined ? {} : { threadId }), ...(cardChatId === undefined ? {} : { cardChatId }) },
    deployment: ports.publishTransport === "web-api" ? "sns" : runtime.paths.deployment,
    ...(ports.publishTransport === "web-api" ? { transport: "web-api" as const } : {}),
    lockPath: runtime.paths.lockPath, dataDir: runtime.paths.dataDir,
    hold: holdOf(runtime.env, ports.processEnv, ports.now()) };
}

/** The only public launcher: every publish verb needs a stored, owner-selected approval. There is no bypass flag. */
export async function runApprovedPublish(
  args: readonly string[], ports: PublishPorts = defaultPorts, stdin: () => Promise<string> = () => Bun.stdin.text(),
): Promise<CliResult> {
  try {
    const { values, positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true, options: { permalink: { type: "string" } } });
    const [command, id] = positionals;
    const bound = command === "context" ? positionals.length === 1 : positionals.length === 2 && /^review-(eunji|jieun)-\d{4}-\d{2}-\d{2}-[0-9a-f]{12}$/.test(id ?? "");
    if (!bound || (values.permalink !== undefined && command !== "reconcile") || id === undefined && command !== "context") throw new ApprovedPublishError("invalid_arguments");
    let value: CliValue;
    switch (command) {
      case "context": value = await context(ports); break;
      case "approve": case "reject": value = await decide(command, id ?? "", await stdin(), ports); break;
      case "plan": value = await planApproved(id ?? "", ports); break;
      case "execute": value = await executeApproved(id ?? "", ports); break;
      case "reconcile": value = await reconcile(id ?? "", values.permalink, ports); break;
      default: throw new ApprovedPublishError("invalid_arguments");
    }
    return { code: OK_STATUSES.includes(value.status) ? 0 : 1, value };
  } catch (error) {
    if (error instanceof ApprovedPublishError) return { code: 1, value: { status: "refused", reason: error.reason } };
    const reason = error instanceof ReviewError || error instanceof NormalPostError || error instanceof PersonaConfigError || error instanceof ReciprocityStateError ? error.reason :
      error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

if (import.meta.main) {
  const result = await runApprovedPublish(Bun.argv.slice(2));
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
