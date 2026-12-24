import { incomingPollClock, POLL_INTERVAL_MS } from "./incoming-poll";
import { createCandidateIndex, type Candidate } from "./incoming-candidates";
import { quarantinedTarget } from "./reciprocity-quarantine";
import { upsertEnv } from "../config/env";
import { createNormalPostStore, type NormalDraft } from "../content/normal-posts";
import { incomingDealEvidence } from "../review/deal-reply";
import { DAILY_LIFE_THEME } from "../content/card-news-policy";
import { createAiHideLedger } from "./ai-comment-hides";
import type { readEnv } from "../config/env";
import type { BrowserAccountBinding } from "../config/personas";
import { writeIncomingReply, type IncomingReplyContext } from "../content/incoming-reply";
import { personaRunContext } from "../content/persona-generation-context";
import { PersonaRefreshStopped, scheduledPersonaHead, type GenerationCollector } from "./persona-refresh";
import type { RecentOwnPosts } from "./recent-own-posts";
import { createThreadsHttp } from "../integrations/threads-http";
import type { ThreadsHttpResult } from "../integrations/threads-http";
import { ThreadsSessionError } from "../integrations/threads-session";
import { EngagementConfigError } from "./api";
import { runIncomingComments } from "./incoming-comments";
import type { IncomingReplyText } from "./incoming-comments";
import { createDiscoveryStore } from "./incoming-discovery";
import { createWebDiscoveryStore } from "./incoming-web-discovery";
import { createOfficialIncoming, GRAPH_RESTRICTED } from "./official-incoming";
import { followHold, followHoldUpdates, graphHoldUpdates, providerHolds, webHoldUpdates } from "./provider-holds";
import { assertNativeAvailable, nativeProviderHolds } from "./native-history";
import { unresolvedRecord } from "./reciprocity-journal";
import type { ReciprocityJournal, ReciprocityStore } from "./reciprocity-journal";
import type { ThreadsBrowser } from "./browser";
import type { IncomingWeb } from "./incoming-comment-types";
import { INCOMING_SETTLEMENT_MS, INCOMING_START_WINDOW_MS, scheduledCommentsStartBefore } from "./incoming-comment-types";
import { owedReturnCards, runOwedReturns } from "./reciprocity-browser-run";
import { graphFailure } from "./web-api-contracts";
import type { createThreadsWebApi } from "./web-api";
import type { FollowRateLimitWriter, NativeApiPort } from "./native-api-types";
import { loadWebhookComments } from "./incoming-webhooks";
import { personaRefreshReason, type OperationStage } from "./operation-diagnostic";

export interface IncomingCliPorts {
  readonly environment: typeof readEnv;
  readonly envPath?: string;
  readonly dataDir: string;
  readonly now: () => number;
  readonly webApi: typeof createThreadsWebApi;
  readonly nativeApi?: (options: {
    readonly expectedUsername: string; readonly expectedBrowserId: string;
    readonly onRateLimit?: (retryAt: number) => Promise<void>;
    readonly followRetryAt?: number; readonly onFollowRateLimit?: FollowRateLimitWriter;
  }) => Promise<NativeApiPort>;
  /** Explicit native selection. Never selected in response to an HTTP failure. */
  readonly nativeBrowser?: (options: {
    readonly expectedUsername: string; readonly expectedBrowserId: string;
    readonly onRateLimit?: (retryAt: number) => Promise<void>;
  }) => Promise<IncomingWeb>;
  readonly officialHttp?: typeof createThreadsHttp;
  readonly writeReply?: (body: string, context: IncomingReplyContext) => Promise<IncomingReplyText>;
  readonly personaContext?: Parameters<typeof personaRunContext>[0]["read"];
  readonly collectPersona?: GenerationCollector;
  readonly signal?: AbortSignal;
  readonly onDiagnosticStage?: (stage: OperationStage) => void;
  readonly beforeWeb?: () => Promise<object | null>;
}

/** Only release the first page for comment context once collection and reader cleanup have succeeded. */
export async function refreshPersonaGenerationEvidence(collect?: GenerationCollector, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let head: RecentOwnPosts | undefined;
  const onHead = (posts: RecentOwnPosts) => { head = posts; };
  let reason: unknown;
  try {
    reason = (await (collect ?? scheduledPersonaHead)(onHead, signal))?.reason;
  } catch (error) {
    const detail: unknown = error !== null && typeof error === "object" ?
      Object.getOwnPropertyDescriptor(error, "reason")?.value : undefined;
    console.error(JSON.stringify({ event: "persona_refresh_stopped", stage: "persona_refresh",
      stopKind: error instanceof PersonaRefreshStopped ? "invalid_result" : "collector_rejected", reason: personaRefreshReason(detail) }));
    throw error;
  }
  signal?.throwIfAborted();
  if (reason !== undefined && reason !== "budget") {
    console.error(JSON.stringify({ event: "persona_refresh_stopped", stage: "persona_refresh",
      stopKind: "non_budget_stop", reason: personaRefreshReason(reason) }));
    throw new PersonaRefreshStopped(reason);
  }
  return head;
}

/** A web provider wait extends the shared deadline every web consumer honors and records the web-only part. */
export const webRateLimitWriter = (ports: Pick<IncomingCliPorts, "environment" | "envPath">) =>
  (retryAt: number) => upsertEnv(env => webHoldUpdates(env, retryAt), ports.envPath);
export const graphRateLimitWriter = (ports: Pick<IncomingCliPorts, "environment" | "envPath">) =>
  (retryAt: number) => upsertEnv(env => graphHoldUpdates(env, retryAt), ports.envPath);
export const followRateLimitWriter = (ports: Pick<IncomingCliPorts, "envPath">): FollowRateLimitWriter =>
  async (_retryAt, observedAt) => {
    let retryAt = 0;
    await upsertEnv(env => {
      const updates = followHoldUpdates(env, observedAt);
      retryAt = followHold(updates);
      return updates;
    }, ports.envPath);
    return retryAt;
  };

export { POLL_INTERVAL_MS };
/** At most this many fresh debt turns are offered; a bounded turn stops on explicit whole-bundle deferral. */
const IMMEDIATE_RETURNS = 3;

const owedPaths = (journal: ReciprocityJournal, owner: string, now: number) =>
  new Set(owedReturnCards(journal, { owner, now }).map(card => card.replyPath));

/** Fresh confirmed participation debt is offered under this turn's deadline; unbounded bundles remain for exchange. */
async function returnOwedNow(browser: ThreadsBrowser, store: ReciprocityStore, before: ReadonlySet<string>, owner: string,
  now: () => number, canStart: () => boolean, deadlineAt: number) {
  const outcomes: Awaited<ReturnType<typeof runOwedReturns>>[] = [];
  for (let turn = 0; turn < IMMEDIATE_RETURNS && canStart(); turn++) {
    const journal = await store.read();
    const fresh = owedReturnCards(journal, { owner, now: now() }).filter(card => !before.has(card.replyPath));
    if (fresh.length === 0 || unresolvedRecord(journal)) break;
    const execution = { browser, store, now, owner, incomingCommentOwner: "dedicated" as const };
    const outcome = await runOwedReturns({ owner, limit: fresh.length, execute: true, deadlineAt,
      paths: new Set(fresh.map(card => card.replyPath)) },
      execution);
    outcomes.push(outcome);
    if (outcome.code === 1 || outcome.value.status === "no_action" || outcome.value.status === "deferred") break;
  }
  return outcomes;
}

/** Provider-specific deadlines replace the shared cooldown gate for this batch only. Explicit account pauses remain in the
 * outer CLI; a recorded API-access hold still prevents official writes without suppressing permitted web effects. */
export async function runIncomingCommentsCommand(input: {
  readonly env: Readonly<Record<string, string>>; readonly binding: BrowserAccountBinding;
  readonly store: ReciprocityStore; readonly limit: number; readonly execute: boolean;
}, ports: IncomingCliPorts): Promise<{ readonly code: 0 | 1; readonly value: object }> {
  const { env, binding, execute } = input, owner = binding.username, now = ports.now(), signal = ports.signal;
  const personaContext = personaRunContext({ execute,
    ...(ports.personaContext === undefined ? {} : { read: ports.personaContext }) });
  const journal = await input.store.read();
  assertNativeAvailable(journal, now);
  const holds = nativeProviderHolds(journal, providerHolds(env));
  const inherited = process.env["SNS_COMMENTS_DEADLINE_AT"];
  if (inherited !== undefined && (!/^\d+$/.test(inherited) || !Number.isSafeInteger(Number(inherited)))) {
    throw new EngagementConfigError("incoming_deadline");
  }
  // A process deadline may tighten the standalone start window, never extend it.
  const deadlineAt = Math.min(now + INCOMING_START_WINDOW_MS + INCOMING_SETTLEMENT_MS,
    inherited === undefined ? Infinity : Number(inherited));
  const startBefore = Math.min(deadlineAt - INCOMING_SETTLEMENT_MS,
    ports.nativeApi === undefined ? Infinity : scheduledCommentsStartBefore(now) ?? Infinity);
  const canStart = () => !ports.signal?.aborted && ports.now() < startBefore;
  if (!canStart()) return { code: 0, value: { status: "no_action", stopReason: "deadline" } };
  const token = env["THREADS_ACCESS_TOKEN"], userId = env["THREADS_USER_ID"], webId = env["SNS_BROWSER_ACCOUNT_ID"];
  if (!webId || !/^[1-9]\d{0,63}$/.test(webId)) throw new EngagementConfigError("web_account");
  const officialReads = binding.accountNamespace === "app" && !!token && !!userId && holds.graph <= now;
  const officialWrites = officialReads && env["SNS_WRITES_PAUSED_REASON"] !== "meta_api_access_blocked_200" &&
    process.env["SNS_WRITES_PAUSED_REASON"] !== "meta_api_access_blocked_200";
  if (holds.web > now && !officialWrites) return { code: 0, value: { status: "wait", reason: "cooldown", retryAt: holds.web } };
  const discovery = createDiscoveryStore(ports.dataDir, binding.accountId);
  const webhook = binding.persona === "eunji" && env.THREADS_APP_ID && env.SNS_THREADS_WEBHOOK_VERIFY_TOKEN
    ? await loadWebhookComments({ dataDir: ports.dataDir, appId: env.THREADS_APP_ID, owner,
      accountId: binding.accountId, discovery, store: input.store, now: ports.now }) : null;
  const http = officialReads && token && userId
    ? (ports.officialHttp ?? createThreadsHttp)({ token, expectedAppId: userId, expectedUsername: owner, now: ports.now,
      ...(signal === undefined ? {} : { fetch: (request: Request) => {
        signal.throwIfAborted();
        return fetch(new Request(request, { signal: AbortSignal.any([request.signal, signal]) }));
      } }),
    }) : null;
  let cachedDrafts: readonly NormalDraft[] | undefined;
  const loadDrafts = async () => cachedDrafts ??= (await createNormalPostStore(ports.dataDir, binding.accountId).read()).drafts;
  // Own publish/delete notices are decided before any acknowledgement, also on quiet ticks; a Graph hold leaves them pending.
  const notices = execute && webhook !== null && webhook.noticeChanges > 0 && http !== null
    ? await webhook.resolveNotices({ reader: http, drafts: await loadDrafts(), canStart })
    : undefined;
  // Settle already-decided webhook receipts before any early deadline exit so a notice backlog drains monotonically.
  const deadlineStop = async (): Promise<{ readonly code: 0; readonly value: object }> => {
    const acknowledged = execute && !ports.signal?.aborted && webhook !== null ? await webhook.settle() : 0;
    return { code: 0, value: { status: "no_action", stopReason: "deadline",
      ...(webhook === null || webhook.received === 0 ? {} : { webhook: {
        received: webhook.received, replies: webhook.rows.length, acknowledged, ...(notices === undefined ? {} : { notices }),
      } }) } };
  };
  const clock = incomingPollClock(ports.dataDir, binding.accountId, owner);
  const last = execute ? await clock.read(now) : { polledAt: 0, remaining: [] };
  const deferred = !webhook?.rows.length && !last.remaining.length ? new Set<string>()
    : new Set((await discovery.read()).deferred.filter(item => item.until > now).map(item => item.path));
  const notifications = webhook?.rows.filter(row => !deferred.has(row.path)) ?? [];
  const notified = notifications.length > 0;
  let continuation: readonly Candidate[] | undefined;
  if (execute && !notified && last.polledAt > 0) {
    if (ports.nativeApi && holds.web <= now && last.remaining.length && input.limit > 0) {
      const index = createCandidateIndex(journal);
      continuation = last.remaining.filter(row => !deferred.has(row.path) && !index.tracked(row) &&
        !quarantinedTarget(journal, { targetUsername: row.commenter }));
    }
    if (!continuation?.length) {
      const acknowledged = webhook === null ? 0 : await webhook.settle();
      return { code: 0, value: { status: "no_action", reason: "poll_interval", nextPollAt: last.polledAt + POLL_INTERVAL_MS,
        ...(webhook === null || webhook.received === 0 ? {} : { webhook: { received: webhook.received, replies: 0, acknowledged, ...(notices === undefined ? {} : { notices }) } }) } };
    }
  }
  // Same official-first repost and provider-hold handling as the exchange job.
  const officialCall = async <T>(work: Promise<ThreadsHttpResult<T>>): Promise<ThreadsHttpResult<T>> => {
    const result = await work;
    if (execute && result.status === "api_error") {
      const failure = graphFailure(result, "exchange", ports.now());
      if (failure.reason === "rate_limit" && failure.retryAt !== undefined) await graphRateLimitWriter(ports)(failure.retryAt);
      if (failure.detail === GRAPH_RESTRICTED) await upsertEnv({ SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" }, ports.envPath);
    }
    return result;
  };
  let browser: IncomingWeb | null = null;
  let recentOwn: RecentOwnPosts | undefined;
  let webUnavailable: string | undefined;
  if (!canStart()) return await deadlineStop();
  if (holds.web <= now) {
    const notReady = await ports.beforeWeb?.();
    if (notReady) return { code: 1, value: notReady };
    if (!canStart()) return await deadlineStop();
    if (execute && ports.nativeApi !== undefined) {
      ports.onDiagnosticStage?.("persona_refresh");
      recentOwn = await refreshPersonaGenerationEvidence(ports.collectPersona, ports.signal);
      ports.onDiagnosticStage?.("incoming_work");
    }
    if (!canStart()) return await deadlineStop();
    try {
      if (ports.nativeApi !== undefined) ports.onDiagnosticStage?.("native_construct");
      browser = ports.nativeApi !== undefined ? await ports.nativeApi({ expectedUsername: owner, expectedBrowserId: webId,
        followRetryAt: followHold(env),
        ...(execute ? { onRateLimit: webRateLimitWriter(ports), onFollowRateLimit: followRateLimitWriter(ports) } : {}) }) : ports.nativeBrowser === undefined ? await ports.webApi({
        sessionPath: env["SNS_WEB_SESSION_PATH"] ?? `/state/web-session-${binding.persona}.json`,
        account: { webId, username: owner }, now: ports.now,
        ...(token && userId ? { official: { token, userId } } : {}),
        ...(officialWrites && http !== null ? { officialRepost: (postId: string) => officialCall(http.repost(postId)) } : {}),
        ...(execute ? { onRateLimit: webRateLimitWriter(ports) } : {}),
      }) : await ports.nativeBrowser({ expectedUsername: owner, expectedBrowserId: webId,
        ...(execute ? { onRateLimit: webRateLimitWriter(ports) } : {}) });
      if (ports.nativeBrowser !== undefined && (!browser.incomingCommentState || !browser.incomingRepliesPage || !browser.likeComment)) {
        await browser.close();
        browser = null;
        throw new EngagementConfigError("native_incoming_capability");
      }
    } catch (error) {
      // An unusable web session leaves official replies running; a session bound to another account never does.
      if (ports.nativeBrowser !== undefined && officialWrites && error instanceof Error && !(error instanceof EngagementConfigError)) {
        webUnavailable = "native_browser_unavailable";
      } else {
        if (!(error instanceof ThreadsSessionError) || error.reason === "account" || !officialWrites) throw error;
        webUnavailable = `web_session_${error.reason}`;
      }
    }
  }
  ports.onDiagnosticStage?.("incoming_work");
  try {
    if (!canStart()) return await deadlineStop();
    const before = execute && browser !== null ? owedPaths(await input.store.read(), owner, now) : null;
    // Consume any prior hints before action. A crash cannot turn them into a retry or postpone the next full poll.
    const polledAt = notified || continuation ? last.polledAt : now;
    const preserved = notified ? last.remaining.filter(row => !notifications.some(n => n.path === row.path)) : [];
    if (execute && (!notified || preserved.length !== last.remaining.length)) await clock.mark(polledAt, preserved, now);
    const saveUnvisited = async (rows: readonly Candidate[]) => {
      if (rows.length) await clock.mark(polledAt, [...rows, ...preserved], ports.now());
    };
    // Daily-life posts of the last week are the only posts whose AI-mentioning replies are hidden.
    const drafts = await loadDrafts();
    const dailyLife = drafts.flatMap(draft =>
      draft.normalTheme === DAILY_LIFE_THEME && draft.status === "published" && draft.mainId !== undefined &&
        draft.mainPermalink !== undefined && now - Date.parse(draft.publishedAt ?? draft.mainPublishedAt ?? "") < 7 * 86_400_000
        ? [{ id: draft.mainId, permalink: draft.mainPermalink }] : []);
    const result = await runIncomingComments({ owner, limit: input.limit, execute }, {
      browser, official: http === null ? null : createOfficialIncoming(http, owner, ports.now), officialWrites,
      ...(ports.nativeApi === undefined ? {} : { replyTransport: "web" as const }),
      store: input.store, discovery, now: ports.now, deadlineAt, startBefore, recentOwn,
      ...(notified ? { notifications } : {}),
      ...(continuation ? { continuation } : {}),
      ...(execute && ports.nativeApi && polledAt > 0 ? { saveUnvisited } : {}),
      webDiscovery: createWebDiscoveryStore(ports.dataDir, binding.accountId, owner),
      ...(dailyLife.length === 0 ? {} : { aiHide: { ledger: createAiHideLedger(ports.dataDir, binding.accountId), posts: dailyLife } }),
      ...(binding.persona === "eunji" && binding.accountNamespace === "app" ? {
        dealEvidence: (permalink: string) => incomingDealEvidence(drafts, ports.dataDir, {
          permalink, accountId: binding.accountId, username: owner, now: ports.now }),
      } : {}),
      writeReply: (body, context) => (ports.writeReply ?? ((body, context) => writeIncomingReply({ body, ...context, persona: binding.persona })))(
        body, { ...context, personaContext }),
      ...(execute ? {
        onGraphHold: graphRateLimitWriter(ports),
        onRestricted: (reason: string) => upsertEnv({ SNS_WRITES_PAUSED_REASON: reason }, ports.envPath),
      } : {}),
    });
    const returns = before === null || browser === null || result.code !== 0 ? []
      : await returnOwedNow(browser, input.store, before, owner, ports.now, canStart, deadlineAt);
    const acknowledged = execute && webhook !== null ? await webhook.settle() : 0;
    return { code: result.code === 1 || returns.some(item => item.code === 1) ? 1 : 0, value: { ...result.value,
      ...(continuation ? { continuedCards: continuation.length } : {}),
      ...(!canStart() ? { stopReason: "deadline" } : {}),
      ...(webUnavailable === undefined ? {} : { webUnavailable }),
      ...(returns.length === 0 ? {} : { returns: returns.map(item => item.value) }),
      ...(webhook === null || webhook.received === 0 ? {} : { webhook: {
        received: webhook.received, replies: webhook.rows.length, acknowledged, ...(notices === undefined ? {} : { notices }),
      } }) } };
  } finally {
    if (browser !== null && ports.nativeApi !== undefined) ports.onDiagnosticStage?.("native_close");
    await browser?.close();
    if (ports.nativeApi !== undefined) ports.onDiagnosticStage?.("incoming_work");
  }
}
