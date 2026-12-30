import { parseArgs } from "node:util";
import { dirname, join } from "node:path";
import { DEFAULT_DATA_DIR, readEnv, upsertEnv } from "../config/env";
import { resolveOmowrightLoader } from "../config/runtime-paths";
import { getGrantedScopes, getPublishingLimits, getThreadsIdentity } from "../integrations/threads";
import { assertPersonaAccount, resolveBrowserAccount, PersonaConfigError } from "../config/personas";
import { verifyBrowserAccount, type BrowserIdentityFactory } from "./browser-api";
import type { BrowserAccountBinding } from "../config/personas";
import { createThreadsEngagement, EngagementConfigError, EngagementStateError } from "./engagement";
import { threadsId } from "../config/record";
import { createApi, integer } from "./api";
import { createThreadsBrowser, readFailureScope } from "./browser";
import type { BrowserBlocked, OriginalPostReader, ThreadsBrowser } from "./browser";
import { createThreadsWebApi } from "./web-api";
import { createThreadsNativeApi } from "./native-api";
import type { RecentOwnPosts } from "./recent-own-posts";
import { EXCHANGE, ExchangeDeadline, exchangeActive, exchangeRemaining, exchangeStage, inExchange, requireExchange } from "./exchange-budget";
import { reconcileNativeCommentLike } from "./comment-like-reconcile-cli";
import { reconcileNativeFollowReturn } from "./follow-return-reconcile";
import { reconcileGraphAcknowledgement } from "./acknowledgement-reconcile";
import { followHold, providerHolds } from "./provider-holds";
import { createThreadsHttp } from "../integrations/threads-http";
import type { ThreadsHttpResult } from "../integrations/threads-http";
import { graphFailure } from "./web-api-contracts";
import { GRAPH_RESTRICTED, officialOwnPostContext } from "./official-incoming";
import { createReciprocityStore, RECOVERY_ISOLATE_AFTER, RECOVERY_SKIP_BACKOFF, recoverySkipKey, updateRecoverySkips, ReciprocityStateError, unresolvedRecord,
  unresolvedRecords, reengageCounts } from "./reciprocity-journal";
import { executeReciprocity, planReciprocity } from "./reciprocity";
import type { ReciprocityCause } from "./reciprocity";
import { validateReciprocityTarget } from "./reciprocity-source";
import { INVITATION_SETTLEMENT_MARGIN_MS, runAllInteractions, runBrowserReciprocity, runCommenterReturns, runFollowerOnly, runInvitationFirst, runReactorReturns } from "./reciprocity-browser-run";
import { runIncomingCommentsCommand, refreshPersonaGenerationEvidence, webRateLimitWriter, graphRateLimitWriter, followRateLimitWriter } from "./incoming-cli";
import type { IncomingCliPorts } from "./incoming-cli";
import { scheduledCommentsStartBefore } from "./incoming-comment-types";
import { ReciprocityCommentError } from "../content/writer";
import { writeIncomingReply } from "../content/incoming-reply";
import { personaRunContext } from "../content/persona-generation-context";
import type { BrowserReciprocityPorts } from "./reciprocity-browser";
import { operationMode } from "../review/review-policy";
import { assertNativeAvailable, assertNativeBinding, assertNativeLease, nativeConflict, nativeProviderHolds, NativeHistoryError } from "./native-history";
import { autoLoginEnabled, browserLoginConfig, BrowserLoginConfigError } from "./browser-login-config";
import { runBrowserLogin } from "./browser-login";
import { operationErrorDiagnostic, type OperationStage } from "./operation-diagnostic";
import { lockAccountWithin, runStaleUnfollows, UNFOLLOW_LOCK_WAIT_MS } from "./unfollow";
import { unfollowEnabled } from "./native-unfollow-contract";
import { recordFollowerSnapshot } from "./follower-snapshot";
import type { FollowerSnapshot } from "./follower-snapshot";
import { followerScanPacingActive, nextFollowerScanPacing, type FollowerScanPacingReason } from "./follower-scan-pacing";
import { rankUnfollows, readUnfollowInbox } from "./unfollow-policy";
import { FAST_TICK_UNFOLLOW_PROBE_MS, FOLLOWER_SCAN_DEADLINE_MARGIN_MS, FULL_FOLLOWER_SCAN_INTERVAL_MS,
  fullFollowerScanDue, MAX_UNFOLLOW_PROBE_MS } from "./unfollow-planning";
import { runUnfollowPlanCli } from "./unfollow-cli";
import { rankQualityCandidates } from "./account-quality";

function unreachable(value: never): never { throw new TypeError(`Unexpected CLI outcome: ${typeof value}`); }
export interface ReciprocityCliPorts {
  readonly environment: typeof readEnv;
  readonly dataDir: string;
  readonly now: () => number;
  readonly browser: typeof createThreadsBrowser;
  readonly webApi?: typeof createThreadsWebApi;
  readonly nativeApi?: typeof createThreadsNativeApi;
  readonly identity?: BrowserIdentityFactory;
  readonly login?: typeof runBrowserLogin;
  readonly envPath?: string;
  readonly officialHttp?: IncomingCliPorts["officialHttp"];
  readonly writeReply?: IncomingCliPorts["writeReply"];
  readonly personaContext?: IncomingCliPorts["personaContext"];
  readonly collectPersona?: IncomingCliPorts["collectPersona"];
  readonly writeComment?: BrowserReciprocityPorts["writeComment"];
  readonly sleep?: (ms: number) => Promise<void>;
}
/** Bounded shared publish-lock hold for new exchange admission (other lock waiters give up after 300 seconds). */
export const EXCHANGE_LOCK_ADMISSION_MS = 240_000;
/** Read-only recovery reconciliations attempted per run; the rest wait for a later run, still excluded from admission. */
export const RECOVERY_VISIT_CAP = 10;
/** Missing data about this one record's resource. Instance-scoped reads, refused Graph calls and every other reason
 * (identity, rate limit, provider/account holds, session, closed, invalid input) remain run-level stops. */
function recordScopedRecovery(result: object): result is { readonly reason: string } {
  return "reason" in result && typeof result.reason === "string" && "status" in result && (
    result.status === "unresolved" ||
    result.status === "deferred" && result.reason === "target_pending" ||
    result.status === "blocked" && readFailureScope(result) !== "instance" &&
      (result.reason === "missing_data" && !("detail" in result && result.detail === "graph_acknowledgement_refused") ||
        result.reason === "browser_error" && readFailureScope(result) === "target"));
}
const defaults: ReciprocityCliPorts = {
  environment: readEnv, dataDir: process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, now: Date.now, browser: createThreadsBrowser,
};
/** An unreadable runtime file cannot opt into legacy execution or a workflow exception. Only the trusted runtime file
 * grants a review-mode workflow (exact "true"); an ambient value can only tighten. */
async function reviewRequired(read: typeof readEnv, grant: string | null): Promise<boolean> {
  let file: Readonly<Record<string, string>> = {};
  try { file = await read(); } catch (error) { if (!(error instanceof Error)) throw error; }
  const granted = grant !== null && file[grant] === "true" && (process.env[grant] === undefined || process.env[grant] === "true");
  return operationMode(file, process.env) === "review" && !granted;
}
async function retainProviderState(outcome: ReciprocityCause): Promise<void> {
  switch (outcome.status) {
    case "wait":
      await upsertEnv({ SNS_ENGAGEMENT_RETRY_AT: String(outcome.retryAt) });
      return;
    case "quota":
      if (outcome.retryAt !== null) await upsertEnv({ SNS_ENGAGEMENT_RETRY_AT: String(outcome.retryAt) });
      return;
    case "account_restricted":
      await upsertEnv({ SNS_WRITES_PAUSED_REASON: `meta_activity_restriction_${outcome.apiSubcode}` });
      return;
    case "blocked": case "already_handled": case "uncertain": case "missing_permissions":
    case "api_error": case "invalid_response": case "account_mismatch": return;
    default: return unreachable(outcome);
  }
}

const TARGET_SCOPED_STATUSES = ["recorded", "follow_back_recorded", "no_action", "deferred", "partial", "uncertain"] as const;
const RUN_LEVEL_STATUSES = ["blocked", "error", "unresolved", "invalid_response", "selection_changed"] as const;
type TargetScopedStatus = typeof TARGET_SCOPED_STATUSES[number];
type RunLevelStatus = typeof RUN_LEVEL_STATUSES[number];
const knownStatus = (status: string | undefined): status is TargetScopedStatus | RunLevelStatus =>
  (TARGET_SCOPED_STATUSES as readonly (string | undefined)[]).includes(status) ||
  (RUN_LEVEL_STATUSES as readonly (string | undefined)[]).includes(status);

/**
 * Process exit code: 0 success, 1 run-level stop (blocked, error, unknown), 2 the run finished and only
 * target-scoped outcomes were recorded or unavailable, 75 lock contention. The scheduler never backs off on 2.
 */
export function processExitCode(result: { readonly code: number; readonly status: string | undefined;
  readonly journalBusy?: boolean }): 0 | 1 | 2 | 75 {
  if (result.code === 0) return 0;
  if (result.status === "busy" || result.journalBusy === true) return 75;
  if (!knownStatus(result.status)) return 1;
  switch (result.status) {
    case "recorded": case "follow_back_recorded": case "no_action": case "deferred": case "partial": case "uncertain": return 2;
    case "blocked": case "error": case "unresolved": case "invalid_response": case "selection_changed": return 1;
    default: return unreachable(result.status);
  }
}

// allow: SIZE_OK - Existing CLI gate ordering and transport dispatch stay together; this scoped auth preflight must not reorder them.
/** Default execution is read-only. Shared workers also hold the shared publish flock. `report` receives the last printed status. */
export async function runReciprocityCli(args: readonly string[] = Bun.argv.slice(2), ports: ReciprocityCliPorts = defaults,
  report: { status?: string; journalBusy?: boolean } = {}): Promise<number> {
  // Queue wait is not lease time. Start at FIFO entry, not at CLI startup or first discovery.
  const entered = Number(process.env["SNS_PUBLISH_ENTERED_AT"]);
  if (args.includes("--all-interactions") && args.includes("--native-api") && args.includes("--execute") &&
    process.env["SNS_PUBLISH_ENTERED_AT"] !== undefined) {
    const outer = Number(process.env["SNS_EXCHANGE_DEADLINE_AT"]);
    const deadline = Number.isSafeInteger(entered) && entered > 0 && entered <= ports.now() &&
      Number.isSafeInteger(outer) && outer > entered ? Math.min(outer, entered + EXCHANGE.hold) - EXCHANGE.release : 0;
    return inExchange(ports.now, deadline, () => reciprocityCommand(args, ports, report));
  }
  return reciprocityCommand(args, ports, report);
}
async function reciprocityCommand(args: readonly string[], ports: ReciprocityCliPorts,
  report: { status?: string; journalBusy?: boolean }): Promise<number> {
  if (args[0] === "unfollow") return runUnfollowPlanCli(args.slice(1), ports);
  // Under flock the process starts at lock entry; the exchange admission budget counts from here.
  const processStartedAt = ports.now();
  const cancellation = new AbortController(), signal = cancellation.signal;
  const cancel = () => cancellation.abort();
  process.on("SIGTERM", cancel); process.on("SIGINT", cancel);
  let binding: BrowserAccountBinding | undefined;
  let webApiSelected = false;
  let nativeApiSelected = false;
  let diagnosticStage: OperationStage = "cli_setup";
  let backedOff = 0, earliestRecoveryRetry = Infinity, overRecoveryCap = 0;
  const noteRecoveryBackoff = (retryAt: number) => {
    backedOff++;
    earliestRecoveryRetry = Math.min(earliestRecoveryRetry, retryAt);
  };
  const reconciliations: object[] = [];
  const continueAfterRecovery = async (result: object, defer: () => Promise<boolean>): Promise<boolean> => {
    reconciliations.push(result);
    return await defer() || "status" in result && (result.status === "deferred" || result.status === "unresolved" ||
      result.status === "blocked" && readFailureScope(result) === "target" &&
      "reason" in result && result.reason !== "identity_mismatch" && result.reason !== "rate_limit");
  };
  const output = (value: object) => {
    report.status = "status" in value && typeof value.status === "string" ? value.status : undefined;
    const detail = "detail" in value && typeof value.detail === "string" ? value.detail : undefined;
    report.journalBusy = report.status === "blocked" && (
      detail === "unfollow_snapshot_busy" || detail === "unfollow_account_busy" ||
      "outcome" in value && value.outcome !== null &&
      typeof value.outcome === "object" && "status" in value.outcome && value.outcome.status === "wait" &&
      "reason" in value.outcome && value.outcome.reason === "journal_busy");
    const details = nativeApiSelected && args[0] === "run" && process.env["SNS_PUBLISH_ENTERED_AT"] !== undefined &&
      (args.includes("--followers-only") || args.includes("--all-interactions") || args.includes("--invitation-first")) &&
      "pending" in value && Array.isArray(value.pending)
      ? { ...value, pending: undefined, pendingCount: value.pending.length } : value;
    console.log(JSON.stringify({
    ...details, ...(nativeApiSelected ? { transport: "native-api" } : webApiSelected ? { transport: "web-api" } : {}),
    ...(reconciliations.length === 0 ? {} : { reconciliations }),
    ...(binding?.accountNamespace === "browser"
      ? { accountNamespace: binding.accountNamespace, configuredAccountId: binding.accountId } : {}),
  }, (key: string, value: unknown) => key === "dataUrl" || key === "imageSources" ? undefined : value));
  };
  try {
    const { values, positionals } = parseArgs({ args: [...args], allowPositionals: true, options: {
      execute: { type: "boolean", default: false }, limit: { type: "string", default: "5" },
      query: { type: "string", multiple: true }, expect: { type: "string" },
      "browser-only": { type: "boolean", default: false }, "commenters-only": { type: "boolean", default: false },
      "web-api": { type: "boolean", default: false },
      "native-api": { type: "boolean", default: false },
      "incoming-comments-only": { type: "boolean", default: false },
      "invitation-first": { type: "boolean", default: false }, "reactors-only": { type: "boolean", default: false },
      "discovery-only": { type: "boolean", default: false },
      "followers-only": { type: "boolean", default: false }, "all-interactions": { type: "boolean", default: false },
    } });
    const command = positionals[0] ?? "status";
    nativeApiSelected = values["native-api"] === true;
    const browserOnly = values["browser-only"], webTransport = browserOnly || values["web-api"] || nativeApiSelected;
    webApiSelected = values["web-api"] === true;
    if (Number(browserOnly) + Number(webApiSelected) + Number(nativeApiSelected) > 1) throw new EngagementConfigError("transport");
    if (positionals.length > 1 || (command !== "status" && command !== "run" && command !== "quarantine")) throw new EngagementConfigError("command");
    const commentersOnly = values["commenters-only"], invitationFirst = values["invitation-first"], reactorsOnly = values["reactors-only"];
    const followersOnly = values["followers-only"], allInteractions = values["all-interactions"];
    const incomingCommentsOnly = values["incoming-comments-only"];
    if (values["discovery-only"] && (command !== "run" || !invitationFirst)) throw new EngagementConfigError("discovery_only");
    if (incomingCommentsOnly && (command !== "run" || !webTransport || values.query !== undefined ||
      values.expect !== undefined || commentersOnly || invitationFirst || reactorsOnly || followersOnly || allInteractions)) {
      throw new EngagementConfigError("incoming_comments_only");
    }
    // Every exchange in one locked browser run: never combined with another scoped mode or an operator-pinned post.
    if (allInteractions && (command !== "run" || !webTransport || values.expect !== undefined ||
      commentersOnly || invitationFirst || reactorsOnly || followersOnly)) throw new EngagementConfigError("all_interactions");
    // Follow-back of owner followers is also its own browser-only workflow, under the same trusted reactor grant.
    if (followersOnly && (command !== "run" || !webTransport || values.query !== undefined || commentersOnly || invitationFirst || reactorsOnly)) {
      throw new EngagementConfigError("followers_only");
    }
    // Reactor returns are their own browser-only workflow: never combined with the commenter-only or invitation-first exceptions.
    if (reactorsOnly && (command !== "run" || !webTransport || values.query !== undefined || commentersOnly || invitationFirst)) {
      throw new EngagementConfigError("reactors_only");
    }
    // Commenter returns never discover, so they cannot be combined with discovery queries or the app transport.
    if (commentersOnly && (command !== "run" || !webTransport || values.query !== undefined)) throw new EngagementConfigError("commenters_only");
    // Invitation-first is its own browser-only discovery workflow; it cannot be combined with the commenter-only exception.
    if (invitationFirst && (command !== "run" || !webTransport || commentersOnly)) throw new EngagementConfigError("invitation_first");
    // Owner review precedes identity, Graph, browser, journal and lock access.
    const grant = commentersOnly ? "SNS_COMMENTER_RETURNS_ENABLED" : invitationFirst ? "SNS_INVITATION_FIRST_ENABLED" :
      reactorsOnly || followersOnly || allInteractions || incomingCommentsOnly ? "SNS_REACTOR_RETURNS_ENABLED" : null;
    if (command === "run" && values.execute && await reviewRequired(ports.environment, grant)) {
      output({ status: "paused", reason: "owner_review_required" });
      return 0;
    }
    // The proactive phase of an all-interactions run executes only under its own exact opt-in.
    const invitations = allInteractions && (!values.execute || !(await reviewRequired(ports.environment, "SNS_INVITATION_FIRST_ENABLED")));
    const limit = integer(Number(values.limit), "limit", 50);
    if (values.expect !== undefined && !threadsId(values.expect)) throw new EngagementConfigError("expect");
    const queries = values.query ?? ["스하리", "반하리"];
    if (queries.length > 3 || queries.some(q => !q.trim() || q.length > 200)) throw new EngagementConfigError("query");
    const env = await ports.environment(), accountBinding = resolveBrowserAccount(env);
    binding = accountBinding;
    if (command === "quarantine" && (accountBinding.persona !== "eunji" || values.expect === undefined ||
      values.query !== undefined || webTransport || commentersOnly || invitationFirst || reactorsOnly ||
      followersOnly || allInteractions || args.some(arg => arg === "--limit" || arg.startsWith("--limit=")))) throw new EngagementConfigError("quarantine");
    if (command === "run" && !webTransport && accountBinding.accountNamespace === "browser") {
      throw new PersonaConfigError("browser_only_required");
    }
    const dataDir = ports.dataDir;
    const store = createReciprocityStore(dataDir, accountBinding.accountId, { accountNamespace: accountBinding.accountNamespace });
    const journal = await store.read();
    assertNativeBinding(journal, { ...accountBinding, webId: env["SNS_BROWSER_ACCOUNT_ID"] });
    if (command === "quarantine") {
      // No transport or provider grant: this records an explicit local policy receipt, never a public effect.
      const held = values.execute ? await store.lock() : false;
      if (values.execute && !held) { output({ status: "busy" }); return 1; }
      try {
        const current = values.execute ? await store.read() : journal;
        const entry = current.entries.find(candidate => candidate.postId === values.expect);
        if (JSON.stringify(entry) !== JSON.stringify(journal.entries.find(candidate => candidate.postId === values.expect))) {
          throw new EngagementConfigError("quarantine_target");
        }
        if (entry?.status !== "uncertain" || (!Object.values(entry.actions).includes("uncertain") && entry.comment?.status !== "uncertain")) {
          throw new EngagementConfigError("quarantine_target");
        }
        const existing = current.quarantines?.find(receipt => receipt.postId === entry.postId);
        const recordedAt = ports.now();
        if (!existing && recordedAt < current.updatedAt) throw new ReciprocityStateError("clock_rollback");
        const quarantine = existing ?? { accountId: current.accountId, postId: entry.postId,
          targetUsername: entry.targetUsername, attemptedAt: entry.attemptedAt, recordedAt };
        if (values.execute && !existing) await store.save({ ...current, updatedAt: recordedAt,
          quarantines: [...(current.quarantines ?? []), quarantine] });
        output({ status: existing || values.execute ? "quarantine_recorded" : "quarantine_planned", quarantine, entry });
        return 0;
      } finally { if (held) await store.unlock(); }
    }
    const retryAt = Number(env["SNS_ENGAGEMENT_RETRY_AT"] ?? "0");
    if (!Number.isSafeInteger(retryAt) || retryAt < 0) throw new EngagementConfigError("retryAt");
    const unresolved = unresolvedRecord(journal);
    if (command === "status") {
      output({ status: "status", configuredAccountId: journal.accountId, persona: accountBinding.persona,
        writesPaused: Boolean(env["SNS_WRITES_PAUSED_REASON"]) || env["SNS_WRITES_PAUSED"] === "true" ||
          process.env["SNS_WRITES_PAUSED"] === "true", retryAt,
        browserRolling24hLimit: null,
        completed: journal.entries.filter(entry => entry.status === "succeeded").length,
        completedDiscovery: reengageCounts(journal),
        acknowledged: journal.acknowledgements?.filter(reply => reply.status === "succeeded").length ?? 0,
        commentLiked: journal.commentLikes?.filter(like => like.status === "succeeded").length ?? 0,
        followedBack: journal.followReturns?.filter(follow => follow.status === "succeeded").length ?? 0,
        unresolved: unresolved ?? null, ...(journal.quarantines === undefined ? {} : { quarantines: journal.quarantines.map(quarantine => ({
          ...quarantine, entry: journal.entries.find(entry => entry.postId === quarantine.postId),
        })) }), browserIdentity: "unchecked" });
      return 0;
    }
    const hold = env["SNS_WRITES_PAUSED_REASON"];
    assertNativeAvailable(journal, ports.now());
    if (!incomingCommentsOnly) assertNativeAvailable(journal, ports.now(), "web");
    if (values.execute) await assertNativeLease(journal, join(dirname(ports.envPath ?? process.env["SNS_ENV_PATH"] ?? "/state/runtime.env"), "publish.lock"));
    const providerWaits = nativeProviderHolds(journal, providerHolds(env));
    if (env["SNS_WRITES_PAUSED"] === "true" || process.env["SNS_WRITES_PAUSED"] === "true" ||
      (hold && !(webTransport && hold === "meta_api_access_blocked_200"))) { output({ status: "paused" }); return 0; }
    const commentsStartBefore = incomingCommentsOnly && nativeApiSelected ? scheduledCommentsStartBefore(ports.now()) : undefined;
    const canStartComments = () => commentsStartBefore === undefined || ports.now() < commentsStartBefore;
    // Reconcile exact old attempts without making one target own the account's next run.
    const recoverySkips = await store.recoverySkips.read();
    let recoveryVisits = 0;
    const skipLog = (record: string, detail: object) =>
      console.error(JSON.stringify({ event: "recovery_record_skipped", record, ...detail }));
    // These receipts schedule reads only; the journal still blocks duplicate admission.
    const recoveryDue = (key: string, localRetryAt = 0): boolean => {
      if (!canStartComments()) return false;
      const skip = recoverySkips.find(row => row.key === key);
      if (skip?.retryAt === null) return false;
      const retryAt = Math.max(skip?.retryAt ?? 0, localRetryAt);
      if (retryAt > 0 && ports.now() < retryAt) {
        noteRecoveryBackoff(retryAt); return false;
      }
      if (recoveryVisits >= RECOVERY_VISIT_CAP) { overRecoveryCap++; return false; }
      recoveryVisits++;
      return true;
    };
    const deferRecovery = async (key: string, result: object): Promise<boolean> => {
      if (!recordScopedRecovery(result)) return false;
      if (!await store.lock()) throw new ReciprocityStateError("busy");
      try {
        const current = await store.read(), failedAt = ports.now();
        if (!Number.isSafeInteger(failedAt) || failedAt <= 0 || failedAt < current.updatedAt) throw new ReciprocityStateError("clock_rollback");
        const live = new Set([...current.acknowledgements ?? [], ...current.commentLikes ?? [], ...current.followReturns ?? []]
          .filter(item => item.status === "uncertain").map(recoverySkipKey));
        const kept = (await store.recoverySkips.read()).filter(row => row.retryAt === null || live.has(row.key));
        const prior = kept.find(row => row.key === key);
        // A record settled concurrently has nothing left to back off.
        if (!live.has(key) || prior?.retryAt === null) return true;
        if (prior && failedAt < prior.failedAt) throw new ReciprocityStateError("clock_rollback");
        const failures = (prior?.failures ?? 0) + 1;
        const retryAt = failures === RECOVERY_ISOLATE_AFTER ? null : failedAt + RECOVERY_SKIP_BACKOFF[failures - 1]!;
        await store.recoverySkips.save(updateRecoverySkips(kept, { key, failedAt, failures, retryAt }));
        skipLog(key, { reason: result.reason, ...("detail" in result ? { detail: result.detail } : {}), failures, retryAt,
          ...(retryAt === null ? { isolated: true } : {}) });
        return true;
      } finally { await store.unlock(); }
    };
    let followDeferrals: Awaited<ReturnType<typeof store.followReturnRecovery.read>> | undefined;
    for (const unresolved of unresolvedRecords(journal)) {
      // Invitation-only runs route unrelated owed maintenance to its owning worker; discovery-only also leaves bundle recovery to exchange.
      if (invitationFirst) continue;
      const uncertainReply = journal.acknowledgements?.find(reply => reply === unresolved && reply.status === "uncertain");
      const token = env["THREADS_ACCESS_TOKEN"];
      if (nativeApiSelected && values.execute && uncertainReply?.status === "uncertain" &&
        accountBinding.accountNamespace === "app" && token) {
        diagnosticStage = "unknown";
        const webId = env["SNS_BROWSER_ACCOUNT_ID"];
        if (!webId || !/^[1-9]\d{0,63}$/.test(webId)) throw new EngagementConfigError("web_account");
        const key = recoverySkipKey(uncertainReply);
        if (!recoveryDue(key)) continue;
        requireExchange(EXCHANGE.read);
        const result = await reconcileGraphAcknowledgement({
          expected: uncertainReply, execute: true,
          account: { id: accountBinding.accountId, username: accountBinding.username },
          webAccount: { webId, username: accountBinding.username },
        }, {
          store, now: ports.now, graphRetryAt: providerWaits.graph,
          onGraphHold: graphRateLimitWriter(ports),
          http: () => (ports.officialHttp ?? createThreadsHttp)({
            token, expectedAppId: accountBinding.accountId, expectedUsername: accountBinding.username, now: ports.now,
            fetch: request => {
              signal.throwIfAborted();
              const signals = [request.signal, signal];
              if (exchangeActive()) {
                requireExchange(1);
                signals.push(AbortSignal.timeout(Math.ceil(Math.min(exchangeRemaining(), EXCHANGE.read))));
              }
              return fetch(new Request(request, { signal: AbortSignal.any(signals) }));
            },
          }),
        });
        if (await continueAfterRecovery(result, () => deferRecovery(key, result))) continue;
        output(result); return "status" in result && (result.status === "recorded" || result.status === "wait") ? 0 : 1;
      }
      const uncertainLike = journal.commentLikes?.find(like => like === unresolved && like.status === "uncertain");
      if (nativeApiSelected && values.execute && uncertainLike) {
        diagnosticStage = "unknown";
        const holds = providerWaits;
        if (holds.web > ports.now()) { output({ status: "wait", reason: "cooldown", retryAt: holds.web }); return 0; }
        const webId = env["SNS_BROWSER_ACCOUNT_ID"];
        if (!webId || !/^[1-9]\d{0,63}$/.test(webId)) throw new EngagementConfigError("web_account");
        const key = recoverySkipKey(uncertainLike);
        if (!recoveryDue(key)) continue;
        requireExchange(EXCHANGE.read);
        const result = await reconcileNativeCommentLike({
          expect: uncertainLike.proof.replyId, execute: true, account: { webId, username: accountBinding.username },
        }, { store, now: ports.now, nativeApi: ports.nativeApi ?? createThreadsNativeApi, options: {
          expectedUsername: accountBinding.username, expectedBrowserId: webId, dataDir, now: ports.now, signal,
          cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
          loaderPath: resolveOmowrightLoader(),
          onRateLimit: webRateLimitWriter(ports),
        } });
        if (await continueAfterRecovery(result, () => deferRecovery(key, result))) continue;
        output(result); return "status" in result && (result.status === "recorded" || result.status === "wait") ? 0 : 1;
      }
      const uncertainFollow = journal.followReturns?.find(follow => follow === unresolved && follow.status === "uncertain");
      if (nativeApiSelected && values.execute && uncertainFollow?.status === "uncertain") {
        diagnosticStage = "unknown";
        const holds = providerWaits;
        if (holds.web > ports.now()) { output({ status: "wait", reason: "cooldown", retryAt: holds.web }); return 0; }
        const webId = env["SNS_BROWSER_ACCOUNT_ID"];
        if (!webId || !/^[1-9]\d{0,63}$/.test(webId)) throw new EngagementConfigError("web_account");
        const key = recoverySkipKey(uncertainFollow);
        followDeferrals ??= await store.followReturnRecovery.read();
        const deferral = followDeferrals.find(row => row.targetId === uncertainFollow.targetId && row.attemptedAt === uncertainFollow.attemptedAt);
        if (!recoveryDue(key, deferral && ports.now() >= deferral.failedAt ? deferral.retryAt : 0)) continue;
        requireExchange(EXCHANGE.read);
        const result = await reconcileNativeFollowReturn({
          expected: uncertainFollow, account: { webId, username: accountBinding.username },
        }, { store, now: ports.now, nativeApi: ports.nativeApi ?? createThreadsNativeApi, options: {
          expectedUsername: accountBinding.username, expectedBrowserId: webId, dataDir, now: ports.now, signal,
          cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
          loaderPath: resolveOmowrightLoader(),
          onRateLimit: webRateLimitWriter(ports),
        } });
        if ("status" in result && result.status === "deferred" && "reason" in result) {
          if (result.reason === "recovery_backoff" && "retryAt" in result && typeof result.retryAt === "number") {
            recoveryVisits--;
            noteRecoveryBackoff(result.retryAt);
            continue;
          }
          if (result.reason === "recovery_isolated") continue;
        }
        // The dedicated comments worker still owes its incoming batch after settling an unrelated follow.
        if (await continueAfterRecovery(result, () => deferRecovery(key, result)) ||
          incomingCommentsOnly && "status" in result && result.status === "recorded") continue;
        output(result); return "status" in result && (result.status === "recorded" || result.status === "wait") ? 0 : 1;
      }
    }
    // Native workers reuse the opt-in login after every safety gate and before any native adapter exists.
    const nativeLogin = async () => {
      signal.throwIfAborted();
      // Credentials are never submitted while an open effect is being reconciled.
      if (!nativeApiSelected || !values.execute || unresolved || !autoLoginEnabled(env)) return null;
      diagnosticStage = "native_login";
      const config = browserLoginConfig(env, ports.envPath);
      const auth = await (ports.login ?? runBrowserLogin)({
        cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
        loaderPath: resolveOmowrightLoader(),
        config, dataDir, execute: true });
      diagnosticStage = "cli_setup";
      return auth.status === "ready" ? null : auth;
    };
    if (incomingCommentsOnly) {
      if (!canStartComments()) { output({ status: "no_action", stopReason: "deadline" }); return 0; }
      diagnosticStage = "incoming_work";
      const result = await runIncomingCommentsCommand({ env, binding: accountBinding, store, limit, execute: values.execute }, {
        environment: ports.environment, envPath: ports.envPath, dataDir, now: ports.now, signal, webApi: ports.webApi ?? createThreadsWebApi,
        beforeWeb: nativeLogin,
        onDiagnosticStage: stage => { diagnosticStage = stage; },
        ...(nativeApiSelected ? { nativeApi: (options: Parameters<NonNullable<IncomingCliPorts["nativeApi"]>>[0]) =>
          (ports.nativeApi ?? createThreadsNativeApi)({ ...options, dataDir, now: ports.now, signal,
            cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
            loaderPath: resolveOmowrightLoader() }) } : {}),
        ...(browserOnly ? { nativeBrowser: (options: Parameters<NonNullable<IncomingCliPorts["nativeBrowser"]>>[0]) =>
          ports.browser({ ...options, cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
            loaderPath: resolveOmowrightLoader(),
            incomingComments: { now: ports.now, onRateLimit: options.onRateLimit } }) } : {}),
        officialHttp: ports.officialHttp, writeReply: ports.writeReply,
        ...(ports.personaContext === undefined ? {} : { personaContext: ports.personaContext }),
        ...(ports.collectPersona === undefined ? {} : { collectPersona: ports.collectPersona }) });
      output(result.value);
      return result.code;
    }
    if (retryAt > ports.now()) { output({ status: "wait", reason: "cooldown", retryAt }); return 0; }
    if (webTransport) {
      const owner = accountBinding.username;
      // Only the invitation job inherits this deadline through flock. Unknown budgets retain single-bundle admission.
      const inheritedDeadline = process.env["SNS_INVITATIONS_DEADLINE_AT"];
      const invitationDeadline = inheritedDeadline !== undefined && /^[1-9]\d*$/.test(inheritedDeadline) &&
        Number.isSafeInteger(Number(inheritedDeadline)) ? Number(inheritedDeadline) : undefined;
      const replyContinuationBefore = invitationDeadline !== undefined && invitationFirst && values["discovery-only"] &&
        values.execute && values.expect === undefined && accountBinding.persona === "eunji"
        ? invitationDeadline - INVITATION_SETTLEMENT_MARGIN_MS : undefined;
      const inheritedFollowers = process.env["SNS_FOLLOWERS_DEADLINE_AT"];
      const followersDeadline = inheritedFollowers !== undefined && /^[1-9]\d*$/.test(inheritedFollowers) &&
        Number.isSafeInteger(Number(inheritedFollowers)) ? Number(inheritedFollowers) : undefined;
      const followerScanBefore = followersDeadline !== undefined && followersOnly && values.execute
        ? followersDeadline - FOLLOWER_SCAN_DEADLINE_MARGIN_MS : undefined;
      let browser: ThreadsBrowser;
      let originalPost: OriginalPostReader | undefined;
      if (nativeApiSelected) {
        const holds = providerWaits;
        if (holds.web > ports.now()) { output({ status: "wait", reason: "cooldown", retryAt: holds.web }); return 0; }
        const webId = env["SNS_BROWSER_ACCOUNT_ID"];
        if (!webId || !/^[1-9]\d{0,63}$/.test(webId)) throw new EngagementConfigError("web_account");
        requireExchange(EXCHANGE.read + EXCHANGE.release);
        const notReady = await exchangeStage(EXCHANGE.read, nativeLogin);
        if (notReady) { output(notReady); return 1; }
        let refreshed: RecentOwnPosts | undefined;
        if (values.execute && (allInteractions || invitationFirst || !commentersOnly && !followersOnly && !reactorsOnly)) {
          diagnosticStage = "persona_refresh";
          requireExchange(EXCHANGE.read + EXCHANGE.release);
          refreshed = await exchangeStage(EXCHANGE.read, () => refreshPersonaGenerationEvidence(ports.collectPersona, signal));
        }
        diagnosticStage = "native_construct";
        requireExchange(EXCHANGE.read);
        const native = await (ports.nativeApi ?? createThreadsNativeApi)({
          expectedUsername: owner, expectedBrowserId: webId, dataDir, now: ports.now, signal,
          followRetryAt: followHold(env),
          ...(replyContinuationBefore === undefined ? {} : { replyContinuationBefore }),
          ...(followerScanBefore === undefined ? {} : { followerScanBefore }),
          cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
          loaderPath: resolveOmowrightLoader(),
          ...(values.execute ? { onRateLimit: webRateLimitWriter(ports), onFollowRateLimit: followRateLimitWriter(ports) } : {}),
        });
        const token = env["THREADS_ACCESS_TOKEN"], userId = env["THREADS_USER_ID"];
        const official = accountBinding.accountNamespace === "app" && token && userId && providerWaits.graph <= ports.now()
          ? () => (ports.officialHttp ?? createThreadsHttp)({ token, expectedAppId: userId, expectedUsername: owner, now: ports.now })
          : null;
        browser = refreshed !== undefined ? { ...native, recentOwnPosts: async () => ({ status: "ok", value: refreshed }) } :
          official === null || native.recentOwnPosts === undefined ? native : { ...native, recentOwnPosts: async () => {
          const read = await official().ownPosts(25);
          if (read.status === "ok") return { status: "ok", value: officialOwnPostContext(owner, read.value.data, ports.now()) };
          // A Graph wait is recorded exactly like the exchange's official calls, so later runs honour it.
          const failure = read.status === "api_error" ? graphFailure(read, "exchange", ports.now()) : null;
          if (values.execute && failure?.reason === "rate_limit" && failure.retryAt !== undefined)
            await graphRateLimitWriter(ports)(failure.retryAt);
          return native.recentOwnPosts!();
        } };
        originalPost = native.originalPost;
      } else if (webApiSelected) {
        diagnosticStage = "unknown";
        const webId = env["SNS_BROWSER_ACCOUNT_ID"];
        if (!webId || !/^[1-9]\d{0,63}$/.test(webId)) throw new EngagementConfigError("web_account");
        const token = env["THREADS_ACCESS_TOKEN"], userId = env["THREADS_USER_ID"];
        // Official-capable effects and discovery are preferred; personal relationship proofs stay on the web.
        const officialWrites = token && userId && !hold && providerWaits.graph <= ports.now()
          ? (ports.officialHttp ?? createThreadsHttp)({ token, expectedAppId: userId, expectedUsername: owner, now: ports.now }) : null;
        const officialCall = async <T>(work: Promise<ThreadsHttpResult<T>>): Promise<ThreadsHttpResult<T>> => {
          const result = await work;
          if (values.execute && result.status === "api_error") {
            const failure = graphFailure(result, "exchange", ports.now());
            if (failure.reason === "rate_limit" && failure.retryAt !== undefined) await graphRateLimitWriter(ports)(failure.retryAt);
            if (failure.detail === GRAPH_RESTRICTED) {
              await upsertEnv({ SNS_WRITES_PAUSED_REASON: "meta_activity_restriction_2207051" }, ports.envPath);
            }
          }
          return result;
        };
        const permissions = officialWrites === null ? null : await officialCall(officialWrites.permissions());
        if (permissions?.status === "account_mismatch" ||
          permissions?.status === "api_error" && permissions.apiSubcode === 2207051) {
          output(graphFailure(permissions, "permissions", ports.now())); return 1;
        }
        const granted = permissions?.status === "ok" ? permissions.value : [];
        const graphReady = granted.includes("threads_basic");
        const canPublish = graphReady && granted.includes("threads_content_publish");
        const canSearch = graphReady && granted.includes("threads_keyword_search");
        const canReply = canPublish && (canSearch || granted.includes("threads_manage_mentions"));
        browser = await (ports.webApi ?? createThreadsWebApi)({
          sessionPath: env["SNS_WEB_SESSION_PATH"] ?? `/state/web-session-${accountBinding.persona}.json`,
          account: { webId, username: owner }, now: ports.now,
          ...(token && userId && graphReady ? { official: { token, userId } } : {}),
          ...(officialWrites === null || !canPublish ? {} :
            { officialRepost: (postId: string) => officialCall(officialWrites.repost(postId)) }),
          ...(officialWrites === null || !canReply ? {} : {
            officialReply: (input: { readonly text: string; readonly replyTo: string }) => officialCall(officialWrites.replyText(input)),
          }),
          ...(officialWrites === null || !canSearch ? {} :
            { officialSearch: (query: string, limit: number) => officialCall(officialWrites.keywordSearch(query, limit)) }),
          ...(values.execute ? { onRateLimit: webRateLimitWriter(ports) } : {}),
        });
      } else {
      diagnosticStage = "unknown";
      const connection = {
        cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
        loaderPath: resolveOmowrightLoader(),
      };
      const loginConfig = autoLoginEnabled(env) ? browserLoginConfig(env, ports.envPath) : null;
      if (loginConfig && values.execute && unresolved && !(allInteractions && journal.entries.some(entry =>
        entry === unresolved && entry.source === "discovery" && entry.order === "comment-first" &&
        entry.comment?.status === "uncertain" && Object.values(entry.actions).every(action => action === "pending")))) {
        output({ status: "unresolved", entry: unresolved }); return 1;
      }
      if (loginConfig && values.execute) {
        const auth = await (ports.login ?? runBrowserLogin)({ ...connection, config: loginConfig, dataDir, execute: true });
        if (auth.status !== "ready") { output(auth); return 1; }
      }
      switch (accountBinding.accountNamespace) {
        case "app": break;
        case "browser": {
          const identity = await verifyBrowserAccount(accountBinding, connection, ports.identity);
          switch (identity.status) {
            case "ok": break;
            case "auth_required": case "identity_mismatch": case "unavailable": case "provider_error": case "busy":
              output(identity); return 1;
            default: return unreachable(identity);
          }
          break;
        }
        default: return unreachable(accountBinding);
      }
      const browserId = loginConfig?.webId ??
        (accountBinding.accountNamespace === "browser" ? accountBinding.accountId : env["SNS_BROWSER_ACCOUNT_ID"]);
      browser = await ports.browser({ ...connection, expectedUsername: owner,
        ...(browserId === undefined ? {} : { expectedBrowserId: browserId,
          incomingComments: { now: ports.now, ...(values.execute ? { onRateLimit: webRateLimitWriter(ports) } : {}) } }) });
      }
      if (nativeApiSelected) diagnosticStage = "native_work";
      try {
        const identity = await browser.identity();
        switch (identity.status) {
          case "blocked":
            if (identity.reason === "rate_limit") { output({ status: "wait", reason: "rate_limit", retryAt: identity.retryAt }); return 0; }
            output(identity); return 1;
          case "ok": assertPersonaAccount(accountBinding.persona, env, identity.value); break;
          default: return unreachable(identity);
        }
        const selection = { owner, limit, execute: values.execute, ...(values.expect === undefined ? {} : { expect: values.expect }) };
        const observerWebId = accountBinding.accountNamespace === "browser" ? accountBinding.accountId : env["SNS_BROWSER_ACCOUNT_ID"];
        const personaContext = personaRunContext({ execute: values.execute,
          ...(ports.personaContext === undefined ? {} : { read: ports.personaContext }) });
        const browserPorts = { browser, store, now: ports.now, owner,
          ...(ports.writeComment === undefined ? {} : { writeComment: ports.writeComment }),
          writeReply: (body: string, context: Parameters<NonNullable<IncomingCliPorts["writeReply"]>>[1]) =>
            (ports.writeReply ?? ((body, context) => writeIncomingReply({ body, ...context, persona: accountBinding.persona })))(
              body, { ...context, personaContext }),
          ...(observerWebId === undefined ? {} : { observerWebId }),
          ...(originalPost === undefined ? {} : { originalPost }),
          ...(exchangeActive() || process.env["SNS_INCOMING_COMMENTS_OWNER"] === "comments" ? { incomingCommentOwner: "dedicated" as const } : {}) };
        const discovery = { ...selection, persona: accountBinding.persona, personaContext, queries,
          ...(nativeApiSelected ? { followRetryAt: followHold(env) } : {}) };
        const unfollowHoldUntil = (current: Readonly<Record<string, string | undefined>>) => {
          const holds = providerHolds(current);
          return !unfollowEnabled(current) || current["SNS_WRITES_PAUSED_REASON"] || current["SNS_WRITES_PAUSED"] === "true" ||
            process.env["SNS_WRITES_PAUSED"] === "true" ? Infinity : Math.max(holds.web, holds.graph, followHold(current));
        };
        const priorSnapshot = followersOnly && nativeApiSelected && unfollowEnabled(env)
          ? await store.followerSnapshot?.read()
          : undefined;
        const priorScanPacing = followersOnly && nativeApiSelected && unfollowEnabled(env)
          ? await store.followerScanPacing?.read()
          : undefined;
        const fullFollowerScan = followersOnly && nativeApiSelected && unfollowEnabled(env)
          ? fullFollowerScanDue(priorSnapshot, ports.now(), unfollowHoldUntil(env), priorScanPacing)
          : false;
        if (followersOnly && nativeApiSelected && unfollowEnabled(env) && !fullFollowerScan &&
          followerScanPacingActive(priorScanPacing, ports.now())) {
          console.error(JSON.stringify({
            event: "follower_full_scan_deferred",
            retryAt: priorScanPacing!.retryAt,
            consecutiveIncomplete: priorScanPacing!.consecutiveIncomplete,
            reason: priorScanPacing!.reason,
          }));
        }
        let afterFollowerScan: BrowserReciprocityPorts["afterFollowerScan"];
        let unfollowPassRan = false;
        let fullScanCompleted = false;
        let runUnfollowPass: ((snapshot: FollowerSnapshot, fastTick: boolean) => Promise<BrowserBlocked | undefined>) | undefined;
        if (followersOnly && nativeApiSelected && observerWebId !== undefined) {
          const unfollowOwner = { persona: accountBinding.persona, ownerId: observerWebId, ownerUsername: owner };
          runUnfollowPass = async (snapshot: FollowerSnapshot, fastTick: boolean): Promise<BrowserBlocked | undefined> => {
            if (!values.execute) return undefined;
            unfollowPassRan = true;
            const inbox = await readUnfollowInbox(ports.dataDir, env["THREADS_APP_ID"], owner, ports.now());
            if (unfollowEnabled(env)) {
              const unfollows = await runStaleUnfollows(unfollowOwner, { store, browser, now: ports.now, inbox, snapshot,
                holdUntil: async () => unfollowHoldUntil(await ports.environment()),
                lockWaitMs: UNFOLLOW_LOCK_WAIT_MS,
                probeBudgetMs: fastTick ? FAST_TICK_UNFOLLOW_PROBE_MS : MAX_UNFOLLOW_PROBE_MS,
                ...(ports.sleep === undefined ? {} : { sleep: ports.sleep }),
                ...(followersDeadline === undefined ? {} : { deadlineAt: followersDeadline }) });
              console.error(JSON.stringify({ event: "unfollow_execution", ...unfollows }));
              if (unfollows.status === "blocked" || unfollows.status === "uncertain")
                return { status: "blocked", reason: unfollows.reason === "provider_wait" || unfollows.reason === "rate_limit"
                  ? "rate_limit" : "missing_data", detail: `unfollow_${unfollows.reason ?? unfollows.status}` };
            } else {
              const holds = providerHolds(env);
              const unfollows = rankUnfollows(await store.read(), {
                ...unfollowOwner, now: ports.now(), snapshot,
                holdUntil: env["SNS_WRITES_PAUSED_REASON"] ? Infinity : Math.max(holds.web, holds.graph, followHold(env)),
              }, await store.accountQuality?.read() ?? [], inbox);
              if (unfollows.length) console.error(JSON.stringify({ event: "unfollow_plan", status: "dry_run", candidates: unfollows }));
            }
            return undefined;
          };
          afterFollowerScan = async (scan, observedAt) => {
            if (!values.execute || !scan.complete || scan.malformed !== 0 || scan.members.length === 0 || !store.followerSnapshot)
              return undefined;
            if (scan.ownerId !== observerWebId || scan.ownerUsername !== owner)
              return { status: "blocked", reason: "identity_mismatch", detail: "unfollow_snapshot_owner" };
            const prior = await store.followerSnapshot.read();
            const snapshot = recordFollowerSnapshot(prior, scan, { ...unfollowOwner, now: observedAt });
            if (!snapshot) return undefined;
            if (snapshot !== prior || priorScanPacing !== undefined) {
              if (!await lockAccountWithin(store, {
                waitMs: UNFOLLOW_LOCK_WAIT_MS, now: ports.now, deadlineAt: followersDeadline,
                marginMs: 30_000, sleep: ports.sleep,
              })) return { status: "blocked", reason: "missing_data", detail: "unfollow_snapshot_busy" };
              try {
                if (snapshot !== prior) await store.followerSnapshot.save(snapshot);
                if (priorScanPacing !== undefined && store.followerScanPacing) await store.followerScanPacing.save(null);
              } finally { await store.unlock(); }
            }
            fullScanCompleted = true;
            return runUnfollowPass!(snapshot, false);
          };
        }
        // Only the exchange job inherits this one. It stops new phase admission EXCHANGE_LOCK_ADMISSION_MS after lock
        // entry (never later than the job deadline); started work still settles. Unknown budgets keep unbounded admission.
        const inheritedExchange = process.env["SNS_EXCHANGE_DEADLINE_AT"];
        const exchangeDeadline = inheritedExchange !== undefined && /^[1-9]\d*$/.test(inheritedExchange) &&
          Number.isSafeInteger(Number(inheritedExchange)) ? Number(inheritedExchange) : undefined;
        let result = allInteractions
          ? await runAllInteractions({ ...discovery, invitations, ...(exchangeActive() || exchangeDeadline === undefined ? {} :
            { admissionDeadlineAt: Math.min(exchangeDeadline, processStartedAt + EXCHANGE_LOCK_ADMISSION_MS),
              jobDeadlineAt: exchangeDeadline }) }, browserPorts)
          : commentersOnly
          ? await runCommenterReturns(selection, browserPorts)
          : followersOnly
            ? await runFollowerOnly(selection, { ...browserPorts, followerDrain: fullFollowerScan,
              ...(followersDeadline === undefined ? {} : { followersDeadlineAt: followersDeadline }),
              ...(afterFollowerScan ? { afterFollowerScan } : {}) })
          : reactorsOnly
            ? await runReactorReturns(selection, browserPorts)
            : invitationFirst
            ? await runInvitationFirst({ ...discovery,
              ...(invitationDeadline === undefined ? {} : { deadlineAt: invitationDeadline }) }, browserPorts, !values["discovery-only"])
            : await runBrowserReciprocity(discovery, browserPorts);
        // Pace retries after an incomplete full scan so subsequent 15-min ticks keep doing fast 3-page follow-backs.
        const scanPacingReason: FollowerScanPacingReason | undefined = (() => {
          if (!followersOnly || !nativeApiSelected || !values.execute || !fullFollowerScan || fullScanCompleted) return undefined;
          if (result.value.stopReason === "deadline") return "deadline";
          const summary = "followers" in result.value ? result.value.followers : undefined;
          if (summary !== undefined) {
            if (summary.malformed > 0) return "malformed";
            if (!summary.complete) return "incomplete";
            return undefined;
          }
          if (result.code !== 0 && result.value.status === "blocked" && "reason" in result.value &&
            result.value.reason !== "identity_mismatch" && result.value.reason !== "rate_limit" &&
            !("detail" in result.value && typeof result.value.detail === "string" && result.value.detail.startsWith("unfollow_"))) {
            return "blocked";
          }
          return undefined;
        })();
        if (scanPacingReason !== undefined && store.followerScanPacing) {
          const nextPacing = nextFollowerScanPacing(priorScanPacing, ports.now(), scanPacingReason);
          if (await lockAccountWithin(store, {
            waitMs: Math.min(UNFOLLOW_LOCK_WAIT_MS, 5_000), now: ports.now, deadlineAt: followersDeadline,
            marginMs: 10_000, sleep: ports.sleep,
          })) {
            try { await store.followerScanPacing.save(nextPacing); } finally { await store.unlock(); }
            console.error(JSON.stringify({
              event: "follower_full_scan_paced",
              retryAt: nextPacing.retryAt,
              consecutiveIncomplete: nextPacing.consecutiveIncomplete,
              reason: nextPacing.reason,
            }));
          }
        }
        // Fast 15-min follower ticks reuse the fresh (<72 min) complete snapshot when no hold applies.
        const fastTickNow = ports.now();
        const resultStatus = result.value.status;
        if (
          followersOnly && nativeApiSelected && values.execute && runUnfollowPass &&
          !unfollowPassRan && !fullFollowerScan &&
          result.code === 0 && (
            resultStatus === "no_action" ||
            resultStatus === "follow_back_recorded" ||
            (resultStatus === "deferred" && "reason" in result.value && result.value.reason === "target_pending")
          ) &&
          result.value.stopReason !== "deadline" &&
          priorSnapshot !== undefined &&
          priorSnapshot.ownerId === observerWebId &&
          fastTickNow >= priorSnapshot.observedAt &&
          fastTickNow - priorSnapshot.observedAt < FULL_FOLLOWER_SCAN_INTERVAL_MS &&
          unfollowHoldUntil(await ports.environment()) <= fastTickNow
        ) {
          const stopped = await runUnfollowPass(priorSnapshot, true);
          if (stopped !== undefined) result = { code: 1, value: stopped };
        }
        output(result.value);
        return result.code;
      } finally {
        if (nativeApiSelected) diagnosticStage = "native_close";
        await browser.close();
        if (nativeApiSelected) diagnosticStage = "native_work";
      }
    }
    diagnosticStage = "unknown";
    const identity = await getThreadsIdentity();
    assertPersonaAccount(accountBinding.persona, env, identity.username);
    const quota = await getPublishingLimits();
    if (quota.quota_usage >= quota.config.quota_total) { output({ status: "quota", source: "threads" }); return 0; }
    const grantedScopes = await getGrantedScopes();
    const account = { id: identity.id, token: env["THREADS_ACCESS_TOKEN"] ?? "" };
    const reposts = await createThreadsEngagement({ grantedScopes, account, dataDir });
    if (reposts.capabilities.repost.status === "missing_permissions") { output(reposts.capabilities.repost); return 1; }
    const api = createApi({ token: account.token, timeoutMs: 10_000, fetch, now: ports.now });
    const browser = await ports.browser({
      cdpUrl: process.env["SNS_CDP_URL"] ?? "http://127.0.0.1:9222",
      loaderPath: resolveOmowrightLoader(),
      expectedUsername: identity.username,
    });
    try {
      const observed = await browser.identity();
      if (observed.status === "blocked") { output(observed); return 1; }
      const execution = { browser, reposts, store, now: ports.now };
      const phases = [{ source: "inbound" as const }, ...queries.map(query => ({ source: "discovery" as const, query }))];
      // These are bounded per-run accumulators, not evidence of successful interactions.
      const seen = new Set<string>(), skipped: { username: string; reason: string }[] = [];
      const unavailable: { source: string; detail: string }[] = [];
      for (const phase of phases) {
        let usernames: readonly string[];
        switch (phase.source) {
          case "inbound": {
            const found = await browser.inboundAuthors(limit);
            if (found.status === "blocked") {
              if (found.reason === "identity_mismatch") { output(found); return 1; }
              unavailable.push({ source: phase.source, detail: found.detail }); continue;
            }
            usernames = found.value; break;
          }
          case "discovery": {
            const found = await browser.discover(phase.query, limit);
            if (found.status === "blocked") {
              if (found.reason === "identity_mismatch") { output(found); return 1; }
              unavailable.push({ source: phase.source, detail: found.detail }); continue;
            }
            const ranked = await rankQualityCandidates(execution, found.value);
            if (ranked.status === "blocked") { output(ranked); return 1; }
            usernames = ranked.value.filter(({ candidate, quality }) => {
              if (quality.verdict !== "likely_automated") return true;
              skipped.push({ username: candidate.username, reason: "account_quality_automated" }); return false;
            }).map(({ candidate }) => candidate.username); break;
          }
          default: return unreachable(phase);
        }
        for (const username of usernames) {
          if (seen.has(username)) continue;
          seen.add(username);
          if (nativeConflict(journal, { kind: "bundle", actor: username.toLowerCase() })) {
            skipped.push({ username, reason: "native_history_target" }); continue;
          }
          const latest = await browser.latestPost(username);
          if (latest.status === "blocked") {
            if (latest.reason === "identity_mismatch") { output(latest); return 1; }
            skipped.push({ username, reason: latest.detail }); continue;
          }
          const post = await api("GET", latest.value.id, {
            fields: "id,username,text,permalink,media_type,timestamp,is_quote_post",
          });
          if (post.status !== "ok") { await retainProviderState(post); output(post); return post.status === "wait" ? 0 : 1; }
          const verified = validateReciprocityTarget(latest.value, post.body, {
            owner: identity.username, source: phase.source, now: ports.now(),
          });
          switch (verified.status) {
            case "invalid_response": output(verified); return 1;
            case "skipped": skipped.push({ username, reason: verified.reason }); continue;
            case "eligible": break;
            default: return unreachable(verified);
          }
          if (values.expect !== undefined && verified.target.id !== values.expect) {
            output({ status: "selection_changed", selectedPostId: verified.target.id }); return 1;
          }
          const result = values.execute
            ? await executeReciprocity(verified.target, execution)
            : await planReciprocity(verified.target, execution);
          switch (result.status) {
            case "duplicate": case "author_cooldown":
              skipped.push({ username, reason: result.status }); continue;
            case "planned":
              output({ status: "planned", candidate: verified.target, used: result.used, limit: result.limit }); return 0;
            case "blocked":
              if (result.outcome.status === "already_handled") { skipped.push({ username, reason: "already_handled" }); continue; }
              if (result.outcome.status === "blocked" && result.outcome.reason === "missing_data") {
                skipped.push({ username, reason: result.outcome.detail }); continue;
              }
              await retainProviderState(result.outcome); output(result);
              return result.outcome.status === "wait" || result.outcome.status === "quota" ? 0 : 1;
            case "recorded":
              if (result.outcome) await retainProviderState(result.outcome);
              output(result); return result.entry.status === "succeeded" ? 0 : 1;
            case "quota":
              await retainProviderState(result); output(result); return 0;
            case "clock_rollback":
              output(result); return 0;
            case "unresolved":
              skipped.push({ username, reason: "target_pending" }); continue;
            default: return unreachable(result);
          }
        }
      }
      const pending = unresolvedRecords(await store.read());
      output({ status: pending.length > 0 ? "deferred" : "no_action",
        ...(pending.length > 0 ? { reason: "target_pending", pending } : {}), checkedAuthors: seen.size, skipped, unavailable });
      return 0;
    } finally { await browser.close(); }
  } catch (error) {
    if (error instanceof ExchangeDeadline) {
      output({ status: "no_action", checkedPosts: 0, skipped: [], unavailable: [], stopReason: "deadline" }); return 0;
    }
    if (error instanceof NativeHistoryError && error.reason === "native_history_hold") {
      output({ status: "wait", reason: error.reason, retryAt: error.retryAt }); return 0;
    }
    const reason = error instanceof NativeHistoryError || error instanceof BrowserLoginConfigError || error instanceof ReciprocityStateError || error instanceof EngagementStateError || error instanceof PersonaConfigError ||
      error instanceof ReciprocityCommentError
      ? error.reason : error instanceof EngagementConfigError ? error.field : "operation_failed";
    if (reason === "operation_failed" && !(error instanceof EngagementConfigError)) {
      console.error(JSON.stringify({ event: "operation_diagnostic", stage: diagnosticStage, ...operationErrorDiagnostic(error) }));
    }
    output({ status: error instanceof ReciprocityStateError && reason === "busy" ? "busy" : "error", reason });
    return 1;
  } finally {
    if (backedOff > 0) console.error(JSON.stringify({ event: "recovery_backoff_summary", count: backedOff, retryAt: earliestRecoveryRetry }));
    if (overRecoveryCap > 0) console.error(JSON.stringify({ event: "recovery_visit_cap_summary", count: overRecoveryCap, cap: RECOVERY_VISIT_CAP }));
    process.off("SIGTERM", cancel); process.off("SIGINT", cancel);
  }
}

if (import.meta.main) {
  const report: { status?: string; journalBusy?: boolean } = {};
  const code = await runReciprocityCli(Bun.argv.slice(2), defaults, report);
  process.exitCode = processExitCode({ code, ...report, status: report.status });
  // The queue parent owns the flock until *process exit*. A timed-out SDK
  // cleanup can leave a referenced socket; no work remains after this await.
  if (process.env.SNS_PUBLISH_ENTERED_AT && Bun.argv.includes("--all-interactions") &&
    Bun.argv.includes("--native-api") && Bun.argv.includes("--execute")) setTimeout(() => process.exit(process.exitCode), 500).unref();
}
