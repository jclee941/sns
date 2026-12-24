import { join } from "node:path";
import { createNormalPostStore, currentPhotoGeneration, planNormalPost } from "../content/normal-posts";
import type { NormalDraft, NormalSnapshot } from "../content/normal-posts";
import { dailyPostGate } from "../content/draft-admission";
import { cardCandidateExpired, cardPublishLimit } from "../content/card-news-policy";
import { dealCardSpacing, dealDealSpacing } from "../content/deal-publication-policy";
import { sourceAlreadyUsed } from "../content/autonomous-photo-state";
import { getPersona, resolveBrowserAccount } from "../config/personas";
import type { PersonaId } from "../config/personas";
import type { BrowserIdentityFactory } from "../engagement/browser-api";
import { resolveOmowrightLoader, type RuntimePaths } from "../config/runtime-paths";
import { ownerReviewValid, reviewAccountFromBinding, validateReviewAuthorization } from "./review";
import { reviewRouteFor, sameRoute } from "./review-delivery";
import { isSlackChannelId, isSlackUserId } from "./slack-format";
import { cardAutoPublishOf, type GraphPublication } from "./card-auto-policy";
import { contentPolicyForGrant, contentPolicyForTheme } from "./content-policy";
import type { ReviewKind, ReviewMedia, ReviewPublication, ReviewRuntime } from "./review";
import { sameReviewAccount } from "./review-types";
import { cachedReceipt } from "./review-receipts";
import type { PhotoPublisherOptions, PhotoPublisherPort, ReaderFactory } from "./review-receipts";
import type { verifyPhotoAsset } from "../engagement/photo-asset";
import { graphRefusalOf } from "../engagement/graph-photo";
import type { GraphRefusal } from "../engagement/graph-photo";
import { ApprovedPublishError, graphHoldOf, holdOf } from "./publish-holds";
import type { Hold, PublishRefusal } from "./publish-holds";
export { ApprovedPublishError, graphHoldOf, holdOf } from "./publish-holds";
export type { Hold, PublishRefusal } from "./publish-holds";
export { REVIEW_RUNTIME_PATHS, type RuntimePaths } from "../config/runtime-paths";
const PERSONA_IDS: readonly PersonaId[] = ["eunji", "jieun"];

export interface PublishPorts {
  /** `graph` is served only by `executeGraphApproved` (graph-publish.ts); this state machine refuses it. */
  readonly publishTransport?: "browser" | "web-api" | "graph";
  readonly environment: (path: string) => Promise<Readonly<Record<string, string>>>;
  readonly processEnv: Readonly<Record<string, string | undefined>>;
  readonly paths: Readonly<Record<PersonaId, RuntimePaths>>;
  readonly stageRoot: string;
  /** `<stageRoot>/<sha>.<ext>` (directory 0755, file 0644) that the browser pod mounts at the same path; default: private per-draft copy. */
  readonly sharedStage?: boolean;
  readonly now: () => number;
  readonly identity: BrowserIdentityFactory;
  readonly text: (options: { readonly cdpUrl: string; readonly loaderPath: string; readonly expectedUsername: string;
    readonly browserUserId?: string; readonly sessionPath?: string }) =>
    Promise<{ publish(text: string): Promise<unknown>; close(): Promise<void> }>;
  readonly photo: (options: PhotoPublisherOptions) => Promise<PhotoPublisherPort>;
  readonly reader: ReaderFactory;
  /** Optional, trusted byte verifier. Reader-provided hashes never satisfy this port. */
  readonly asset?: typeof verifyPhotoAsset;
  /** Graph transport only: the official API and one-time media fetcher (default `fetch`) and the container poll wait. */
  readonly fetch?: (request: Request) => Promise<Response>;
  readonly wait?: (milliseconds: number) => Promise<void>;
}
export interface ResolvedRuntime {
  readonly persona: PersonaId;
  readonly paths: RuntimePaths;
  readonly review: ReviewRuntime;
  readonly env: Readonly<Record<string, string>>;
  readonly loaderPath: string;
}
export interface StageMedia { readonly sourcePath: string; readonly sha256: string; readonly mimeType: ReviewMedia["mimeType"]; readonly stagePath: string }
export type Outcome =
  | { readonly status: "planned"; readonly kind: ReviewKind; readonly draftId: string; readonly approvalHash: string; readonly deployment: string; readonly media: StageMedia | null }
  | { readonly status: "already_published" | "published"; readonly draftId: string; readonly id: string; readonly permalink: string; readonly publishedAt: string;
    readonly dealReply?: import("./deal-reply").DealReplyOutcome }
  | { readonly status: "unresolved" | "uncertain"; readonly draftId: string }
  | { readonly status: "blocked"; readonly draftId: string; readonly reason: "browser_unavailable" | "identity_unverified" | "media_unverified" | "prepare_failed" | "media_unavailable" | "deal_price_changed" | "deal_price_unverified" }
  | { readonly status: "refused"; readonly reason: PublishRefusal }
  /** A reserved Graph attempt that stopped before `threads_publish`: known no effect, never re-dispatched. */
  | { readonly status: "refused"; readonly draftId: string; readonly reason: GraphRefusal }
  | { readonly status: "busy" }
  | { readonly status: "no_action"; readonly reason: "daily_cap_reached" | "source_already_used" }
  | Hold;
export type NormalStore = ReturnType<typeof createNormalPostStore>;
export interface Session { readonly runtime: ResolvedRuntime; readonly store: NormalStore; readonly ports: PublishPorts }

/** Process paths select the persona row; the trusted runtime file must agree before any binding is believed. */
export async function resolveReviewRuntime(ports: Pick<PublishPorts, "environment" | "processEnv" | "paths" | "publishTransport">): Promise<ResolvedRuntime> {
  const proc = ports.processEnv;
  const persona = PERSONA_IDS.find(id => ports.paths[id].envPath === proc["SNS_ENV_PATH"]);
  if (persona === undefined) throw new ApprovedPublishError("runtime_mismatch");
  const paths = ports.paths[persona];
  if (proc["SNS_DATA_DIR"] !== paths.dataDir || (ports.publishTransport ?? "browser") === "browser" && proc["SNS_CDP_URL"] !== paths.cdpUrl) {
    throw new ApprovedPublishError("runtime_mismatch");
  }
  const env = await ports.environment(paths.envPath);
  if (ports.publishTransport === "web-api" && env["SNS_THREADS_TRANSPORT"] !== "web-api") throw new ApprovedPublishError("runtime_mismatch");
  if (getPersona(env["SNS_PERSONA"]).id !== persona) throw new ApprovedPublishError("runtime_mismatch");
  const browserId = env["SNS_BROWSER_ACCOUNT_ID"];
  if (!browserId || !/^[1-9]\d{0,63}$/.test(browserId)) throw new ApprovedPublishError("invalid_binding");
  const account = reviewAccountFromBinding(resolveBrowserAccount(env), browserId);
  const owners = (env["SNS_REVIEW_OWNER_ID"] ?? "").split(",").map(id => id.trim()).filter(id => id !== "");
  const chatId = env["SNS_REVIEW_CHAT_ID"], thread = env["SNS_REVIEW_THREAD_ID"] || undefined;
  const cardThread = env["SNS_CARD_REVIEW_THREAD_ID"], cardChatId = env["SNS_CARD_REVIEW_CHANNEL_ID"] || undefined;
  if (owners.length === 0 || !chatId) throw new ApprovedPublishError("invalid_route");
  if (isSlackChannelId(chatId)) {
    if (!owners.every(isSlackUserId) || thread !== undefined || cardThread !== undefined ||
      (cardChatId !== undefined && !isSlackChannelId(cardChatId))) throw new ApprovedPublishError("invalid_route");
    const review: ReviewRuntime = { ownerUserIds: owners, chatId, account,
      ...(cardChatId === undefined ? {} : { cardChatId }) };
    return { persona, paths, review, env, loaderPath: resolveOmowrightLoader(proc) };
  }
  if (cardChatId !== undefined || (thread !== undefined && !/^[1-9]\d{0,15}$/.test(thread))) throw new ApprovedPublishError("invalid_route");
  if (cardThread !== undefined && (!/^[1-9]\d{0,9}$/.test(cardThread) || Number(cardThread) === 1))
    throw new ApprovedPublishError("invalid_route");
  const review: ReviewRuntime = { ownerUserIds: owners, chatId, ...(thread === undefined ? {} : { threadId: Number(thread) }), account,
    ...(cardThread === undefined ? {} : { cardThreadId: Number(cardThread) }) };
  return { persona, paths, review, env, loaderPath: resolveOmowrightLoader(proc) };
}

export const storeOf = (runtime: ResolvedRuntime): NormalStore => createNormalPostStore(runtime.paths.dataDir, runtime.review.account.id);
/** Stored approval plus configured owner/route/account, or a typed refusal. */
export function authorize(snapshot: NormalSnapshot, id: string, runtime: ReviewRuntime): { readonly draft: NormalDraft; readonly publication: ReviewPublication } {
  const draft = snapshot.drafts.find(candidate => candidate.id === id);
  if (draft === undefined) throw new ApprovedPublishError("unknown_draft");
  const check = validateReviewAuthorization(draft, runtime);
  if (check.status === "refused") throw new ApprovedPublishError(check.reason);
  return { draft, publication: check.publication };
}
/** Graph alone accepts the distinct saved automatic grant. It never manufactures an owner message or approval hash. */
export function authorizeGraph(snapshot: NormalSnapshot, id: string, runtime: ReviewRuntime):
  { readonly draft: NormalDraft; readonly publication: GraphPublication } {
  const draft = snapshot.drafts.find(candidate => candidate.id === id);
  if (draft === undefined || !("autoPublish" in draft)) return authorize(snapshot, id, runtime);
  const autoPublish = cardAutoPublishOf(draft), review = draft.ownerReview;
  const policy = autoPublish === undefined ? undefined : contentPolicyForGrant(autoPublish.grant);
  // Only daily-life, text-story and text-arm deal trials publish without a carousel or without media.
  const noSlides = policy !== undefined && policy.noSlides(draft as Readonly<Record<string, unknown>>);
  if (autoPublish === undefined || !ownerReviewValid(draft) || review === undefined ||
    (noSlides ? review.slides !== undefined : review.slides === undefined))
    throw new ApprovedPublishError("invalid_record");
  if (review.rejection !== undefined) throw new ApprovedPublishError("rejected");
  if (runtime.account.namespace !== "app" || !sameReviewAccount(review.account, runtime.account))
    throw new ApprovedPublishError("account");
  const cardRoute = reviewRouteFor(runtime, true);
  if (cardRoute === null || review.delivery === undefined || !sameRoute(review.delivery, cardRoute)) {
    throw new ApprovedPublishError("route");
  }
  return { draft, publication: { draftId: id, persona: "eunji", kind: review.kind, main: draft.main,
    contentHash: review.contentHash, account: review.account, media: review.media,
    ...(review.slides === undefined ? {} : { slides: review.slides }), autoPublish } };
}
/** Existing publication states are answered from the store; only a pristine draft returns null. */
export function settled(draft: NormalDraft, publication: GraphPublication): Outcome | null {
  const draftId = publication.draftId;
  switch (draft.status) {
    case "published": {
      const receipt = cachedReceipt(draft, publication);
      return receipt === null ? { status: "unresolved", draftId } : { status: "already_published", draftId, ...receipt };
    }
    case "publishing": case "partial": {
      const refusal = graphRefusalOf(draft);
      return refusal === null ? { status: "unresolved", draftId } : { status: "refused", draftId, reason: refusal };
    }
    case "scheduling": return { status: "unresolved", draftId };
    case "scheduled": return { status: "refused", reason: "not_pending" };
    case "draft": return null;
    default: { const impossible: never = draft.status; throw new TypeError(`Unknown draft status: ${String(impossible)}`); }
  }
}

export const stagePathOf = (root: string, publication: ReviewPublication, shared = false): string | null =>
  publication.media === null ? null : join(root, ...(shared ? [] : [publication.draftId]),
    `${publication.media.sha256}.${publication.media.mimeType === "image/png" ? "png" : "jpg"}`);

async function viewerVerified({ runtime, ports }: Session): Promise<boolean> {
  const { account } = runtime.review;
  try {
    const api = await ports.identity({ cdpUrl: runtime.paths.cdpUrl, loaderPath: runtime.loaderPath,
      expectedUsername: account.username, expectedBrowserId: account.browserUserId, now: ports.now,
      sessionPath: runtime.env["SNS_WEB_SESSION_PATH"] ?? `/state/web-session-${runtime.persona}.json` });
    try {
      const outcome = await api.status();
      return outcome.status === "ok" && outcome.value.browserUserId === account.browserUserId && outcome.value.username === account.username;
    } finally { await api.close(); }
  } catch (error) { if (!(error instanceof Error)) throw error; return false; }
}

/** The transport's holds, binding, stored approval (still the pristine draft) and, for web transports, the live viewer;
 * run before AND after preparation. Graph proves its app account through the official API instead. */
export async function gate(session: Session, id: string, original: NormalDraft): Promise<Outcome | null> {
  const current = await resolveReviewRuntime(session.ports), graph = session.ports.publishTransport === "graph";
  if (JSON.stringify(current.review) !== JSON.stringify(session.runtime.review)) throw new ApprovedPublishError("runtime_changed");
  const cardStop = cardAdmission(current, original, session.ports.now(), session.ports.processEnv);
  if (cardStop !== null) return cardStop;
  const hold = (graph ? graphHoldOf : holdOf)(current.env, session.ports.processEnv, session.ports.now());
  if (hold !== null) return hold;
  const snapshot = await session.store.read();
  const target = snapshot.drafts.find(draft => draft.id === id) ?? original;
  const spacing = Math.max(
    dealCardSpacing(snapshot.drafts, target, session.ports.now(), current.env) ?? 0,
    dealDealSpacing(snapshot.drafts, target, session.ports.now(), current.env) ?? 0,
  );
  if (spacing > session.ports.now()) return { status: "wait", retryAt: spacing };
  const pending = planNormalPost(snapshot, current.persona);
  if (pending.status === "unresolved") return { status: "unresolved", draftId: pending.draftId };
  if (current.persona === "eunji" && sourceAlreadyUsed(snapshot, id))
    return { status: "no_action", reason: "source_already_used" };
  if (current.persona === "eunji" && dailyPostGate(snapshot, session.ports.now(),
    { draft: original, candidates: cardPublishLimit(current.env) }) !== null)
    return { status: "no_action", reason: "daily_cap_reached" };
  const fresh = (graph ? authorizeGraph : authorize)(snapshot, id, current.review).draft;
  if (!currentPhotoGeneration(fresh)) return { status: "refused", reason: "invalid_record" };
  if (JSON.stringify(fresh) !== JSON.stringify(original)) return { status: "refused", reason: "not_pending" };
  return graph || (await viewerVerified(session)) ? null : { status: "blocked", draftId: id, reason: "identity_unverified" };
}

/** This opt-in resumes only the new card-news kind. It never reopens older approved originals. */
export function cardAdmission(runtime: ResolvedRuntime, draft: NormalDraft, now: number,
  ambient: Readonly<Record<string, string | undefined>> = {}): Outcome | null {
  const policy = contentPolicyForTheme(draft.normalTheme);
  if (policy === undefined) return runtime.env["SNS_CARD_NEWS_ENABLED"] === "true" ? { status: "refused", reason: "not_pending" } : null;
  if (runtime.persona !== "eunji" || runtime.review.account.namespace !== "app" || cardCandidateExpired(draft, now))
    return { status: "refused", reason: "not_pending" };
  const marker = cardAutoPublishOf(draft);
  return policy.admissionStop(draft, runtime.env, ambient, now, marker?.grant, marker?.requestId);
}

/** Typed refusals are outcomes, never thrown past the library boundary. */
export async function refusing(work: () => Promise<Outcome>): Promise<Outcome> {
  try { return await work(); }
  catch (error) { if (error instanceof ApprovedPublishError) return { status: "refused", reason: error.reason }; throw error; }
}
