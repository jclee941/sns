// Owner-approved Eunji photo invitations through the official Graph API, on the existing reservation state machine.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { upsertEnv } from "../config/env";
import type { NormalDraft } from "../content/normal-posts";
import { dailyPostGate, DAILY_LIFE_THEME } from "../content/draft-admission";
import { cardPublishLimit } from "../content/card-news-policy";
import { dealAutoPublishEnabled, dealCardSpacing, dealDealSpacing, dealPriceCheckGate } from "../content/deal-publication-policy";
import { dealCoupangGate, finalDealPriceDeadline } from "../content/deal-coupang-check";
import { findGraphOriginal, graphDispatchMatches, graphRefusalOf, publishGraphOriginal } from "../engagement/graph-photo";
import type { GraphAttempt, GraphBinding, GraphDispatch, GraphObservation, GraphResult } from "../engagement/graph-photo";
import { graphHoldUpdates, providerHolds, webHoldUpdates } from "../config/provider-holds";
import { openWebApiReplyPin } from "../engagement/web-api-pin";
import { clearStage, GRAPH_STAGE, stageManyOnce } from "../integrations/one-time-media";
import { createThreadsHttp, graphStop, type GraphStop } from "../integrations/threads-http";
import type { ReviewMedia } from "./review";
import { ApprovedPublishError, authorizeGraph, cardAdmission, gate, graphHoldOf, refusing, resolveReviewRuntime, settled, storeOf } from "./publish-runtime";
import type { Outcome, PublishPorts, Session } from "./publish-runtime";
import { publishedDraft } from "./review-receipts";
import { automaticThemeEligible, cardAutoPublishOf, type AutoCardDraft, type GraphPublication } from "./card-auto-policy";
import { contentPolicyForTheme } from "./content-policy";
import { dealReplyPinQueue, publishDealReply } from "./deal-reply";
import { DEAL_THEME, dealTopicTag } from "../content/deal-source";
import { recordPublishMediaBlocked, recordPublishMediaHealthy } from "./publish-media-health";

type GraphClient = ReturnType<typeof createThreadsHttp>;
type Prepared = {
  readonly draft: NormalDraft;
  readonly publication: GraphPublication;
  readonly http: GraphClient;
} & Pick<GraphAttempt, "imageUrl" | "imageUrls">;
const RESTRICTED = "meta_activity_restriction_2207051";
const MEDIA_SLIDE_BUDGET_MS = 60_000;
const MEDIA_CHECK_BUDGET_MS = 90_000;
const MEDIA_FETCH_TIMEOUT_MS = 45_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Official client of the trusted runtime's app account, which must be the account the approval names. */
function graphClient({ runtime, ports }: Session): GraphClient {
  const { env, persona, review: { account } } = runtime, token = env["THREADS_ACCESS_TOKEN"];
  if (persona !== "eunji") throw new ApprovedPublishError("runtime_mismatch");
  if (account.namespace !== "app" || env["THREADS_USER_ID"] !== account.id || !token) throw new ApprovedPublishError("invalid_binding");
  return createThreadsHttp({ token, expectedAppId: account.id, expectedUsername: account.username, now: ports.now,
    ...(ports.fetch === undefined ? {} : { fetch: ports.fetch }) });
}
/** The approved photo's public origin (`SNS_PUBLIC_MEDIA_BASE`): https with no credentials, path, query or fragment. */
function mediaBase(processEnv: PublishPorts["processEnv"]): URL {
  let base: URL | null = null;
  try { base = new URL(processEnv["SNS_PUBLIC_MEDIA_BASE"] ?? ""); }
  catch (error) { if (!(error instanceof TypeError)) throw error; }
  if (base === null || base.protocol !== "https:" || base.username !== "" || base.password !== "" || base.pathname !== "/" ||
    base.search !== "" || base.hash !== "") throw new ApprovedPublishError("invalid_media_base");
  return base;
}

function stopUpdates(stop: GraphStop, env: Readonly<Record<string, string>>): Record<string, string> {
  switch (stop.kind) {
    case "restricted": return { SNS_WRITES_PAUSED_REASON: RESTRICTED };
    case "rate_limit": return graphHoldUpdates(env, stop.retryAt);
    default: { const impossible: never = stop; return impossible; }
  }
}
/** Records Graph's restriction pause or rate-limit deadline in the trusted runtime, as the official comment worker does. */
async function retain({ runtime, ports }: Session, stop: GraphStop | null): Promise<void> {
  if (stop === null) return;
  const updates = stopUpdates(stop, await ports.environment(runtime.paths.envPath));
  if (Object.keys(updates).length > 0) await upsertEnv(updates, runtime.paths.envPath);
}
/** Graph `/me` must name the bound app account before anything is staged or reserved. */
async function identityStop(session: Session, http: GraphClient, draftId: string): Promise<Outcome | null> {
  const me = await http.identity();
  if (me.status === "ok") return null;
  const stop = graphStop(me, session.ports.now());
  await retain(session, stop);
  if (stop === null) return { status: "blocked", draftId, reason: "identity_unverified" };
  switch (stop.kind) {
    case "restricted": return { status: "paused", reason: RESTRICTED };
    case "rate_limit": return { status: "wait", retryAt: stop.retryAt };
    default: { const impossible: never = stop; return impossible; }
  }
}

/** The exact approved bytes, read again and hashed; null when the private file changed or disappeared. */
async function approvedBytes(media: ReviewMedia): Promise<Uint8Array | null> {
  let bytes: Uint8Array;
  try { bytes = await readFile(media.path); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
  return sha256(bytes) === media.sha256 ? bytes : null;
}
/** The public route must already serve exactly the approved bytes, uncached, before anything is reserved. */
async function servedExactly(fetcher: (request: Request) => Promise<Response>, url: string, media: ReviewMedia, timeout: number): Promise<boolean> {
  try {
    const response = await fetcher(new Request(url, { redirect: "error", signal: AbortSignal.timeout(timeout) }));
    const bytes = new Uint8Array(await response.arrayBuffer());
    return response.status === 200 && response.headers.get("content-type") === media.mimeType &&
      (response.headers.get("cache-control") ?? "").includes("no-store") && sha256(bytes) === media.sha256;
  } catch (error) { if (!(error instanceof Error)) throw error; return false; }
}
const receiptOf = (observation: GraphObservation, publishedAt: string) =>
  ({ id: observation.id, permalink: observation.permalink, publishedAt, photo: { ...observation } });
const graphBinding = (publication: GraphPublication, attemptedAt: number): GraphBinding => ({
  appUserId: publication.account.id, attemptedAt,
  ...(publication.media === null ? { imageSha256: null, textContentHash: publication.contentHash }
    : { imageSha256: publication.media.sha256,
      ...(publication.slides === undefined ? {} : { imageSha256s: publication.slides.map(slide => slide.sha256) }) }),
});

/** Reserves the intent, then sends the Graph writes once. A stop before `threads_publish` settles as a known no-effect
 * refusal; everything after the publish request is unresolved unless the exact post reads back. */
async function dispatch(session: Session, prepared: Prepared): Promise<Outcome> {
  const { store, ports } = session, { draft, publication } = prepared, draftId = publication.draftId;
  const attemptedAt = ports.now();
  let current: GraphDispatch = { version: 1, source: "graph-container", ...graphBinding(publication, attemptedAt) };
  let intent: NormalDraft = { ...draft, status: "publishing", publishChannel: "graph", mainAttemptedAt: iso(attemptedAt),
    ...("autoPublish" in publication ? {} : { ownerApprovalHash: publication.approvalHash }),
    images: (publication.slides ?? (publication.media === null ? [] : [publication.media])).map(slide => slide.path), graphDispatch: current };
  await store.save(intent, draft);
  const advance = async (next: GraphDispatch): Promise<void> => {
    const saved: NormalDraft = { ...intent, graphDispatch: next };
    await store.save(saved, intent);
    intent = saved;
    current = next;
  };
  const uncertain: Outcome = { status: "uncertain", draftId };
  let priceFailure: "deal_price_changed" | "deal_price_unverified" | undefined;
  let result: GraphResult;
  try {
    const topicTag = draft.normalTheme === DEAL_THEME ? { topicTag: dealTopicTag(draft.dealCandidate?.products ?? []) } : {};
    result = await publishGraphOriginal({ text: publication.main,
      ...(prepared.imageUrl === null ? { imageUrl: null, ...topicTag }
        : prepared.imageUrls === undefined ? { imageUrl: prepared.imageUrl }
        : { imageUrl: prepared.imageUrl, imageUrls: prepared.imageUrls, ...topicTag }),
      username: publication.account.username, dispatch: current },
      { http: prepared.http, record: advance, wait: ports.wait ?? (milliseconds => Bun.sleep(milliseconds)), now: ports.now,
        ...(publication.slides === undefined && prepared.imageUrl !== null && draft.normalTheme !== DAILY_LIFE_THEME &&
          draft.normalTheme !== DEAL_THEME ? {} : { beforePublish: async () => {
          const priceDeadline = draft.normalTheme === DEAL_THEME
            ? await finalDealPriceDeadline(intent, session.runtime.paths.dataDir, ports.now) : Infinity;
          if (typeof priceDeadline !== "number") {
            priceFailure = priceDeadline === "changed" ? "deal_price_changed" : "deal_price_unverified";
            return false;
          }
          const fresh = await resolveReviewRuntime(ports), now = ports.now();
          if (cardAdmission(fresh, draft, now, ports.processEnv) !== null ||
            JSON.stringify(fresh.review) !== JSON.stringify(session.runtime.review) ||
            graphHoldOf(fresh.env, ports.processEnv, now) !== null) return false;
          const snapshot = await store.read();
          const selected = authorizeGraph(snapshot, draftId, fresh.review);
          if (ports.now() > priceDeadline) { priceFailure = "deal_price_unverified"; return false; }
          return JSON.stringify(selected.draft) === JSON.stringify(intent) &&
            dealCardSpacing(snapshot.drafts, selected.draft, now, fresh.env) === null &&
            dealDealSpacing(snapshot.drafts, selected.draft, now, fresh.env) === null &&
            dailyPostGate({ ...snapshot, drafts: snapshot.drafts.filter(draft => draft.id !== draftId) }, now,
              { draft, candidates: cardPublishLimit(fresh.env) }) === null;
        } }) });
  } catch (error) { if (!(error instanceof Error)) throw error; return uncertain; }
  switch (result.kind) {
    case "refused": {
      try { await advance({ ...current, refusal: result.reason }); }
      catch (error) { if (!(error instanceof Error)) throw error; await retain(session, result.stop); return uncertain; }
      await retain(session, result.stop);
      if (priceFailure && result.reason === "graph_admission_changed") return { status: "blocked", draftId, reason: priceFailure };
      return { status: "refused", draftId, reason: result.reason };
    }
    case "uncertain":
      await retain(session, result.stop);
      return uncertain;
    case "published": {
      const receipt = receiptOf(result.observation, iso(Math.max(ports.now(), attemptedAt)));
      const published = publishedDraft(intent, receipt);
      try { await store.save(published, intent); }
      catch (error) { if (!(error instanceof Error)) throw error; return uncertain; }
      return { status: "published", draftId, id: receipt.id, permalink: receipt.permalink, publishedAt: receipt.publishedAt,
        ...(draft.normalTheme === DEAL_THEME ? { dealReply: await dealReply(session, published, prepared.http) } : {}) };
    }
    default: { const impossible: never = result; return impossible; }
  }
}

async function dealReply(session: Session, draft: NormalDraft, http: GraphClient) {
  const fresh = await resolveReviewRuntime(session.ports);
  if (fresh.env["SNS_DEAL_ENABLED"] !== "true" || session.ports.processEnv["SNS_DEAL_ENABLED"] === "false" ||
    cardAutoPublishOf(draft)?.grant === "SNS_DEAL_AUTO_PUBLISH" && !dealAutoPublishEnabled(fresh.env, session.ports.processEnv) ||
    JSON.stringify(fresh.review) !== JSON.stringify(session.runtime.review) ||
    graphHoldOf(fresh.env, session.ports.processEnv, session.ports.now()) !== null ||
    await identityStop(session, http, draft.id) !== null) return "blocked" as const;
  return publishDealReply(draft, fresh.paths.dataDir, http, session.ports.now,
    failure => retain(session, graphStop(failure, session.ports.now())), async () => {
      const current = await resolveReviewRuntime(session.ports), { ports } = session;
      if (JSON.stringify(current.review) !== JSON.stringify(fresh.review) ||
        graphHoldOf(current.env, ports.processEnv, ports.now()) !== null ||
        Math.max(providerHolds(current.env).web, providerHolds(ports.processEnv).web) > ports.now()) return null;
      return openWebApiReplyPin({
        sessionPath: current.env["SNS_WEB_SESSION_PATH"] ?? `/state/web-session-${current.persona}.json`,
        account: { webId: current.review.account.browserUserId, username: current.review.account.username },
        now: ports.now, ...(ports.fetch === undefined ? {} : { fetch: ports.fetch }),
        onRateLimit: async retryAt => {
          const updates = webHoldUpdates(await ports.environment(current.paths.envPath), retryAt);
          if (Object.keys(updates).length > 0) await upsertEnv(updates, current.paths.envPath);
        },
      });
    });
}

/** One approved Graph attempt under the account lock; the one-time stage is cleared on every path. */
async function attempt(session: Session, id: string): Promise<Outcome> {
  const { runtime, store, ports } = session;
  const { draft, publication } = authorizeGraph(await store.read(), id, runtime.review);
  const done = settled(draft, publication);
  if (done !== null) {
    if (draft.normalTheme === DEAL_THEME && (done.status === "published" || done.status === "already_published"))
      return { ...done, dealReply: await dealReply(session, draft, graphClient(session)) };
    return done;
  }
  const media = publication.media;
  if (publication.kind === "text" && media === null && contentPolicyForTheme(draft.normalTheme)?.allowsGraphText(draft) === true) {
    const http = graphClient(session);
    const stop = await gate(session, id, draft) ?? await identityStop(session, http, id);
    if (stop !== null) return stop;
    if (draft.normalTheme === DEAL_THEME) {
      const price = await dealPriceCheckGate(draft, runtime.paths.dataDir);
      if (price !== null) return price;
      const coupang = await dealCoupangGate(draft, runtime.paths.dataDir, ports.now());
      if (coupang !== null) return coupang;
    }
    return await gate(session, id, draft) ?? await dispatch(session, { draft, publication, http, imageUrl: null });
  }
  if (publication.kind !== "photo" || media === null) throw new ApprovedPublishError("unsupported_transport");
  if (draft.normalTheme === "card-news" && publication.slides === undefined)
    throw new ApprovedPublishError("carousel_requires_graph");
  const base = mediaBase({ SNS_PUBLIC_MEDIA_BASE: ports.processEnv["SNS_PUBLIC_MEDIA_BASE"] ?? runtime.env["SNS_PUBLIC_MEDIA_BASE"] }),
    http = graphClient(session), stageDir = join(runtime.paths.dataDir, GRAPH_STAGE);
  try {
    const stop = await gate(session, id, draft) ?? await identityStop(session, http, id);
    if (stop !== null) return stop;
    // A price change a stored Lowchart recheck confirmed before 2026-12-10 stays terminal.
    const price = draft.normalTheme === DEAL_THEME ? await dealPriceCheckGate(draft, runtime.paths.dataDir) : null;
    if (price !== null) return price;
    // Owner 2026-11-21 ("게시10분전에"): Coupang's own current price, confirmed at most ten minutes ago, must match too.
    const coupang = draft.normalTheme === DEAL_THEME ? await dealCoupangGate(draft, runtime.paths.dataDir, ports.now()) : null;
    if (coupang !== null) return coupang;
    const slides = publication.slides ?? [media], sources = [];
    for (const slide of slides) {
      const bytes = await approvedBytes(slide);
      if (bytes === null) return { status: "blocked", draftId: id, reason: "media_unverified" };
      sources.push({ bytes, sha256: slide.sha256, mimeType: slide.mimeType });
    }
    const staged = await stageManyOnce(stageDir, sources, ports.now());
    const imageUrls = staged.map(item => new URL(item.path, base).href);
    const overallDeadline = ports.now() + MEDIA_CHECK_BUDGET_MS;
    const served = await Promise.all(slides.map(async (slide, index) => {
      const deadline = Math.min(ports.now() + MEDIA_SLIDE_BUDGET_MS, overallDeadline);
      for (const delay of [0, 1_000, 3_000, 6_000]) {
        if (ports.now() + delay >= deadline) break;
        if (delay > 0) await (ports.wait ?? Bun.sleep)(delay);
        const remaining = deadline - ports.now();
        if (remaining <= 0) break;
        if (await servedExactly(ports.fetch ?? (request => fetch(request)), imageUrls[index]!, slide,
          Math.min(MEDIA_FETCH_TIMEOUT_MS, remaining)) && ports.now() <= deadline) return true;
      }
      return false;
    }));
    if (served.some(value => !value) || ports.now() > overallDeadline) {
      await recordPublishMediaBlocked(runtime.paths.dataDir, runtime.review.account.id, ports.now())
        .catch(() => undefined); // no-excuse-ok: catch (observation failure must never alter publish outcome)
      return { status: "blocked", draftId: id, reason: "media_unavailable" };
    }
    await recordPublishMediaHealthy(runtime.paths.dataDir, runtime.review.account.id, ports.now())
      .catch(() => undefined); // no-excuse-ok: catch (observation failure must never block verified publish)
    for (const slide of slides) {
      if (await approvedBytes(slide) === null) return { status: "blocked", draftId: id, reason: "media_unverified" };
    }
    return await gate(session, id, draft) ?? await dispatch(session, { draft, publication, http, imageUrl: imageUrls[0]!,
      ...(publication.slides === undefined ? {} : { imageUrls }) });
  } finally { await clearStage(stageDir); }
}

/** The Graph counterpart of `executeApproved`: the same lock, approval, holds and admission; only the transport differs. */
export const executeGraphApproved = (id: string, ports: PublishPorts): Promise<Outcome> => refusing(async () => {
  const graph: PublishPorts = { ...ports, publishTransport: "graph" };
  const runtime = await resolveReviewRuntime(graph), store = storeOf(runtime);
  if (!(await store.lock())) return { status: "busy" };
  try { return await attempt({ runtime, store, ports: graph }, id); } finally { await store.unlock(); }
});

/** Recovery-only child under the worker's shared flock; never admits a new carousel or reply. */
export const recoverDealReplyPin = (id: string, ports: PublishPorts): Promise<Outcome> => refusing(async () => {
  const graph: PublishPorts = { ...ports, publishTransport: "graph" };
  const runtime = await resolveReviewRuntime(graph), store = storeOf(runtime);
  if (!(await store.lock())) return { status: "busy" };
  try {
    if (!(await dealReplyPinQueue(runtime, ports.now())).includes(id))
      return { status: "refused", reason: "not_pending" };
    return await attempt({ runtime, store, ports: graph }, id);
  } finally { await store.unlock(); }
});

/** Credentialed worker only, under its shared flock. Grant and Graph reservation use the same account lock. */
export const executeGraphAutomaticCard = (id: string, ports: PublishPorts): Promise<Outcome> => refusing(async () => {
  const graph: PublishPorts = { ...ports, publishTransport: "graph" };
  const runtime = await resolveReviewRuntime(graph), store = storeOf(runtime);
  if (runtime.persona !== "eunji")
    return { status: "refused", reason: "not_pending" };
  if (!(await store.lock())) return { status: "busy" };
  try {
    const snapshot = await store.read(), draft = snapshot.drafts.find(candidate => candidate.id === id);
    if (draft === undefined) throw new ApprovedPublishError("unknown_draft");
    const policy = contentPolicyForTheme(draft.normalTheme);
    if (policy === undefined || !policy.autoEnabled(runtime.env, ports.processEnv))
      return { status: "refused", reason: "not_pending" };
    // Recovery answers only from the original reservation; it does not submit again.
    if (cardAutoPublishOf(draft) !== undefined) {
      const selected = authorizeGraph(snapshot, id, runtime.review), done = settled(draft, selected.publication);
      // The existing settled-deal path recovers the independently reserved affiliate reply, never the carousel.
      if (done !== null) return policy.theme === DEAL_THEME ? await attempt({ runtime, store, ports: graph }, id) : done;
    }
    // Operator requests bypass time and spacing only; grant, preview and daily admission still apply.
    const now = ports.now();
    const owner = policy.isOwnerImmediate(draft, runtime.env, now);
    if (!automaticThemeEligible(policy, draft, runtime.review, now) || !owner && !policy.postingWindowOpen(now))
      return { status: "refused", reason: "not_pending" };
    const notBefore = owner ? null : policy.publishWait(draft, now);
    if (notBefore !== null) return { status: "wait", retryAt: notBefore };
    const stop = cardAdmission(runtime, draft, now, ports.processEnv);
    if (stop !== null) return stop;
    if (dailyPostGate(snapshot, now, { draft, candidates: cardPublishLimit(runtime.env) }) !== null)
      return { status: "no_action", reason: "daily_cap_reached" };
    const spacing = policy.executeSpacing(snapshot.drafts, draft, now, runtime.env, owner);
    if (spacing !== null) return { status: "wait", retryAt: spacing };
    if (cardAutoPublishOf(draft) === undefined) {
      const requestId = policy.requestIdOf(draft);
      const contentHash = draft.ownerReview?.contentHash;
      if (requestId === undefined || contentHash === undefined) return { status: "refused", reason: "not_pending" };
      const granted: AutoCardDraft = { ...draft, autoPublish: { grant: policy.grant, at: iso(now), contentHash, requestId } };
      await store.save(granted, draft);
    }
    return await attempt({ runtime, store, ports: graph }, id);
  } finally { await store.unlock(); }
});

/** Read-only recovery remains available even after the runtime grant is revoked or the candidate expires. */
export const reconcileAutomaticCard = (id: string, ports: PublishPorts): Promise<Outcome> => refusing(async () => {
  const graph: PublishPorts = { ...ports, publishTransport: "graph" };
  const runtime = await resolveReviewRuntime(graph), store = storeOf(runtime);
  if (!(await store.lock())) return { status: "busy" };
  try {
    const found = authorizeGraph(await store.read(), id, runtime.review);
    if (!("autoPublish" in found.publication)) throw new ApprovedPublishError("invalid_selection");
    const done = settled(found.draft, found.publication);
    if (found.draft.status !== "publishing") return done ?? { status: "refused", reason: "not_pending" };
    return await reconcileGraph({ runtime, store, ports: graph }, found);
  } finally { await store.unlock(); }
});

/** How a stored reserved Graph attempt without a receipt reads: a stop before `threads_publish` is a confirmed no-effect refusal,
 * anything else is unresolved (its effect is unknown). Null when the draft holds no such attempt. Read-only; never a dispatch decision. */
export function graphAttemptState(draft: Readonly<Record<string, unknown>>): "refused" | "unresolved" | null {
  if (draft["publishChannel"] !== "graph" || draft["status"] !== "publishing") return null;
  return graphRefusalOf(draft) === null ? "unresolved" : "refused";
}

/** True when a reserved Graph attempt has enough recorded identity to attempt read-only reconciliation. */
export function graphReconcilable(draft: NormalDraft, publication: GraphPublication): boolean {
  if (draft.status !== "publishing" || draft.publishChannel !== "graph" || graphRefusalOf(draft) !== null) return false;
  if ("autoPublish" in publication ? draft.ownerApprovalHash !== undefined
    : draft.ownerApprovalHash !== publication.approvalHash) return false;
  if (publication.media === null && contentPolicyForTheme(draft.normalTheme)?.allowsGraphText(draft) !== true) return false;
  const attemptedAt = Date.parse(draft.mainAttemptedAt ?? ""), recorded = draft["graphDispatch"];
  if (!Number.isFinite(attemptedAt) || !graphDispatchMatches(recorded, graphBinding(publication, attemptedAt)) ||
    recorded.containerId === undefined) return false;
  // Without the exact publish receipt a carousel cannot be identified from caption/list readback alone.
  if (publication.slides !== undefined && recorded.mediaId === undefined) return false;
  return true;
}

/** Read-only reconciliation of a reserved Graph attempt: settles published only on the exact own post and never resubmits. */
export async function reconcileGraph(session: Session, found: ReturnType<typeof authorizeGraph>, permalink?: string): Promise<Outcome> {
  const { store, ports, runtime } = session, { draft, publication } = found, draftId = publication.draftId;
  const unresolved: Outcome = { status: "unresolved", draftId };
  const refusal = graphRefusalOf(draft);
  if (refusal !== null) return { status: "refused", draftId, reason: refusal };
  const attemptedAt = Date.parse(draft.mainAttemptedAt ?? ""), recorded = draft["graphDispatch"], media = publication.media;
  // Without a recorded container the attempt never reached `threads_publish`; nothing it did can be matched.
  if (!graphReconcilable(draft, publication) || !graphDispatchMatches(recorded, graphBinding(publication, attemptedAt))) return unresolved;
  const hold = graphHoldOf(runtime.env, ports.processEnv, ports.now());
  if (hold?.status === "wait") return hold;
  const providerStop: { value: GraphStop | null } = { value: null };
  const observation = await findGraphOriginal(graphClient(session), { username: publication.account.username, text: publication.main,
    attemptedAt, now: ports.now(), textOnly: media === null, ...(recorded.mediaId === undefined ? {} : { mediaId: recorded.mediaId }),
    ...(publication.slides === undefined ? {} : { imageCount: publication.slides.length }) },
    stop => { providerStop.value = stop; });
  if (observation === null) {
    await retain(session, providerStop.value);
    if (providerStop.value !== null) {
      return providerStop.value.kind === "rate_limit"
        ? { status: "wait", retryAt: providerStop.value.retryAt }
        : { status: "paused", reason: RESTRICTED };
    }
    return unresolved;
  }
  if (permalink !== undefined && observation.permalink !== permalink) return unresolved;
  // Preserve the verified provider timestamp (clamped to [attemptedAt, now]) so reconciling a prior KST day's
  // publication later never consumes today's daily quota or satisfies today's post-slot check.
  const publishedAt = Math.max(attemptedAt, Math.min(observation.takenAt, ports.now()));
  const receipt = receiptOf(observation, iso(publishedAt));
  await store.save(publishedDraft({ ...draft, graphDispatch: { ...recorded, mediaId: observation.id } }, receipt), draft);
  return { status: "published", draftId, id: receipt.id, permalink: receipt.permalink, publishedAt: receipt.publishedAt };
}
