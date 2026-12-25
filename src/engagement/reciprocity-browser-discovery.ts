import type { PersonaId } from "../config/personas";
import { dailyConversationTopic } from "../content/conversation";
import { readPersonaGenerationContext, type PersonaContextReader } from "../content/persona-generation-context";
import { LLM_CALL_TIMEOUT_MS, ReciprocityCommentError, writeReciprocityComment } from "../content/writer";
import { accountQuality, isLowQualityDiscoveryAccount, qualityDiscoveryFilter, rankQualityCandidates } from "./account-quality";
import type { BrowserBlocked, BrowserCandidate, BrowserResult, DiscoveryFilter, DiscoveryHint } from "./browser";
import { readFailureScope } from "./browser";
import { confirmFinalComment } from "./comment-confirmation";
import { discoverySkipReason, recentlyCheckedDiscovery, rememberedDiscoverySkip, rememberDiscoverySkip, searchSkipKey } from "./discovery-skip-memory";
import { EXCHANGE, ExchangeDeadline, exchangeActive, exchangeRead, exchangeRemaining, exchangeStage, invitationScan, invitationTarget,
  requireExchange, settlement } from "./exchange-budget";
import { followRefusalCooldown } from "./follow-refusal-guard";
import { isNativeReadResourceTimeout } from "./native-api-read";
import { assertNativeAvailable, nativeConflict } from "./native-history";
import type { RecentOwnPosts } from "./recent-own-posts";
import type { BrowserReciprocityPorts } from "./reciprocity-browser";
import {
  admissionGate as gate,
  createDiscoveryReconciliationBudget,
  executeBrowserReciprocity,
  planBrowserReciprocity,
  prepareBrowserActorIdentities,
  resumableCommentFirst,
  resumeCommentFirst,
} from "./reciprocity-browser";
import {
  DISCOVERY_QUIET_SCAN_MS,
  pendingResult,
  QUIET_SCAN_MS,
  RAW_CARD_LIMIT,
  settled,
  unreachable,
  type RunResult,
} from "./reciprocity-browser-run-shared";
import { replyHistoryForWriter } from "./reciprocity-comment";
import { engagedActor, evaluateReciprocity, unresolvedRecords, unresolvedTarget } from "./reciprocity-journal";
import type { ReciprocityEntry } from "./reciprocity-journal";
import { buyerTopicText, hasExcludedReciprocityContent, isCommercialDiscoveryHandle, isReciprocityInvitation,
  validateBrowserReciprocityTarget } from "./reciprocity-source";

type InvitationContext = { readonly owner: string; readonly persona: PersonaId; readonly personaContext?: PersonaContextReader };

/** Generation and its supporting reads precede the immutable effect intent. Failure never supplies fallback text. */
async function invitationComment(candidate: BrowserCandidate, options: InvitationContext, ports: BrowserReciprocityPorts):
  Promise<BrowserResult<string> | { readonly status: "skipped"; readonly reason: "invalid_comment" | "duplicate_comment" | "generation_failed" }> {
  const recent = await ports.browser.recentOwnPosts?.();
  if (recent?.status === "blocked" && recent.reason !== "missing_data") return recent;
  const recentOwnPosts: RecentOwnPosts = recent?.status === "ok" ? recent.value : { status: "unavailable" };
  if (recentOwnPosts.status === "observed" && recentOwnPosts.owner !== options.owner.toLowerCase())
    return { status: "blocked", reason: "identity_mismatch", detail: "recent_own_account" };
  const journal = await ports.store.read();
  requireExchange(1);
  const signal = AbortSignal.timeout(exchangeActive() ? Math.ceil(Math.min(EXCHANGE.generation, exchangeRemaining())) : LLM_CALL_TIMEOUT_MS);
  const evidence = await (options.personaContext ?? readPersonaGenerationContext)({
    persona: options.persona, question: candidate.text, recordSelection: true, signal,
  });
  try {
    const writer = ports.writeComment ?? writeReciprocityComment;
    const text = await exchangeRead(() => writer({
      postText: candidate.text, persona: options.persona, phase: "before-actions", recentOwnPosts, signal,
      postPermalink: candidate.permalink, postAuthorUsername: candidate.username, observerUsername: options.owner,
      ...(candidate.webActorId === undefined ? {} : { postAuthorWebId: candidate.webActorId }),
      ...(ports.observerWebId === undefined ? {} : { observerWebId: ports.observerWebId }),
      ...(candidate.imageContext === undefined ? {} : { imageContext: candidate.imageContext }),
      personaContext: async () => evidence,
      previousComments: replyHistoryForWriter(journal, { username: candidate.username, webId: candidate.webActorId }),
    }), EXCHANGE.generation);
    requireExchange(1);
    return { status: "ok", value: text };
  } catch (error) {
    if (error instanceof ExchangeDeadline) throw error;
    if (error instanceof ReciprocityCommentError) return { status: "skipped", reason: error.reason };
    if (!(error instanceof Error)) throw error;
    return { status: "skipped", reason: "generation_failed" };
  }
}

/** Read-only selection first; each invocation executes at most one reserved bundle. */
export async function runBrowserReciprocity(options: {
  readonly owner: string;
  readonly persona: PersonaId;
  readonly personaContext?: PersonaContextReader;
  readonly queries: readonly string[];
  readonly limit: number;
  readonly execute: boolean;
  readonly expect?: string;
}, ports: BrowserReciprocityPorts): Promise<RunResult> {
  assertNativeAvailable(await ports.store.read(), ports.now(), "web");
  const phases = [{ source: "inbound" as const }, ...options.queries.map(query => ({ source: "discovery" as const, query }))];
  // Bounded selection evidence, not successful interaction counts.
  const seen = new Set<string>();
  const skipped: { username: string; reason: string }[] = [];
  const unavailable: { source: string; detail: string }[] = [];
  for (const phase of phases) {
    const candidates: BrowserCandidate[] = [];
    switch (phase.source) {
      case "inbound": {
        const authors = await ports.browser.inboundAuthors(RAW_CARD_LIMIT);
        switch (authors.status) {
          case "blocked":
            if (authors.reason === "identity_mismatch" || authors.reason === "rate_limit" || readFailureScope(authors) !== "target")
              return { code: 1, value: authors };
            unavailable.push({ source: phase.source, detail: authors.detail }); continue;
          case "ok": break;
          default: return unreachable(authors);
        }
        for (const username of authors.value) {
          if (unresolvedTarget(await ports.store.read(), { targetUsername: username.toLowerCase() })) {
            skipped.push({ username, reason: "target_pending" }); continue;
          }
          const latest = await ports.browser.latestPost(username);
          switch (latest.status) {
            case "blocked":
              if (latest.reason === "identity_mismatch" || latest.reason === "rate_limit" || readFailureScope(latest) !== "target")
                return { code: 1, value: latest };
              skipped.push({ username, reason: latest.detail }); break;
            case "ok": candidates.push(latest.value); break;
            default: return unreachable(latest);
          }
        }
        break;
      }
      case "discovery": {
        const found = await ports.browser.discover(phase.query, options.limit, await qualityDiscoveryFilter(ports));
        switch (found.status) {
          case "blocked":
            if (found.reason === "identity_mismatch" || found.reason === "rate_limit" || readFailureScope(found) !== "target")
              return { code: 1, value: found };
            unavailable.push({ source: phase.source, detail: found.detail }); continue;
          case "ok": candidates.push(...found.value); break;
          default: return unreachable(found);
        }
        break;
      }
      default: return unreachable(phase);
    }
    const ranked = await rankQualityCandidates(ports, candidates);
    if (ranked.status === "blocked") return { code: 1, value: ranked };
    const ordered = phase.source === "discovery"
      ? [...ranked.value].sort((a, b) =>
        Number(b.quality.verdict === "human") - Number(a.quality.verdict === "human") ||
        Number(buyerTopicText(b.candidate.text)) - Number(buyerTopicText(a.candidate.text)) ||
        Number(!!dailyConversationTopic(b.candidate.text)) - Number(!!dailyConversationTopic(a.candidate.text)))
      : ranked.value;
    for (const { candidate, quality } of ordered) {
      if (quality.verdict === "likely_automated") {
        skipped.push({ username: candidate.username, reason: "account_quality_automated" }); continue;
      }
      if (phase.source === "discovery" && (isCommercialDiscoveryHandle(candidate.username) || quality.reasons.includes("commercial_promo"))) {
        skipped.push({ username: candidate.username, reason: "commercial_actor" }); continue;
      }
      if (phase.source === "discovery" && isLowQualityDiscoveryAccount(quality)) {
        skipped.push({ username: candidate.username, reason: "account_quality_low" }); continue;
      }
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      const checked = validateBrowserReciprocityTarget(candidate, { owner: options.owner, source: phase.source, now: ports.now() });
      switch (checked.status) {
        case "invalid_response": return { code: 1, value: checked };
        case "skipped": skipped.push({ username: candidate.username, reason: checked.reason }); continue;
        case "eligible": break;
        default: return unreachable(checked);
      }
      if (nativeConflict(await ports.store.read(), { kind: "bundle", actor: candidate.username.toLowerCase(),
        actorId: candidate.webActorId, postId: candidate.id })) {
        skipped.push({ username: candidate.username, reason: "native_history_target" }); continue;
      }
      const admitted = gate(await planBrowserReciprocity(checked.target, ports));
      switch (admitted.kind) {
        case "skip": skipped.push({ username: candidate.username, reason: admitted.reason }); continue;
        case "stop": return admitted.result;
        case "go": break;
        default: return unreachable(admitted);
      }
      if (options.expect !== undefined && candidate.id !== options.expect) {
        return { code: 1, value: { status: "selection_changed", selectedPostId: candidate.id } };
      }
      if (!options.execute) return { code: 0, value: {
        status: "planned", candidate, used: admitted.used, limit: admitted.limit, commentPlanned: checked.commentPlanned === true,
      } };
      // Only an explicit invitation that can still be replied to earns a comment; return actions need none.
      let commentText: string | undefined;
      if (checked.commentPlanned === true) {
        const written = await invitationComment(candidate, options, ports);
        switch (written.status) {
          case "blocked": return { code: 1, value: written };
          case "skipped": skipped.push({ username: candidate.username, reason: written.reason }); continue;
          case "ok": commentText = written.value; break;
          default: return unreachable(written);
        }
      }
      return settled(await executeBrowserReciprocity(checked.target, commentText, ports));
    }
  }
  return pendingResult({ code: seen.size === 0 && unavailable.length > 0 ? 1 : 0,
    value: { status: "no_action", checkedPosts: seen.size, skipped, unavailable } }, ports);
}

/** Leave two minutes for the last admitted bundle to settle and release the shared job lock. */
export const INVITATION_SETTLEMENT_MARGIN_MS = 2 * 60_000;
/** A comment is generated only while the writer's whole call timeout plus that settlement margin still fits. */
const INVITATION_GENERATION_RESERVE_MS = LLM_CALL_TIMEOUT_MS + INVITATION_SETTLEMENT_MARGIN_MS;

/** Explicit invitation discovery (never inbound): verify follow, like and repost before dispatching the contextual reply.
 * Generate its immutable text before reserving any effect. A known job deadline permits sequential bundles;
 * standalone, pinned and shared exchange runs keep their single reservation. No daily quota. */
export async function runInvitationFirst(options: {
  readonly owner: string;
  readonly persona: PersonaId;
  readonly personaContext?: PersonaContextReader;
  readonly queries: readonly string[];
  readonly limit: number;
  readonly execute: boolean;
  readonly expect?: string;
  /** Actual scheduler deadline, including publish-lock contention and CLI setup. Omission preserves one bundle. */
  readonly deadlineAt?: number;
  /** A shared job's hard deadline (exchange): bounds generation and effects only, keeping single-bundle admission. */
  readonly jobDeadlineAt?: number;
  /** Persisted native follow-only wait, used to allow no-follow work during an overlapping refusal cooldown. */
  readonly followRetryAt?: number;
}, ports: BrowserReciprocityPorts, reconcile = true): Promise<RunResult> {
  const reconciliationBudget = ports.reconciliationBudget ?? createDiscoveryReconciliationBudget();
  const batch = options.deadlineAt !== undefined && options.expect === undefined;
  const entries: ReciprocityEntry[] = [];
  let completed: RunResult | undefined;
  const keep = (result: RunResult): RunResult => entries.length === 0 || options.deadlineAt === undefined ? result :
    { ...result, value: { ...result.value, entries } };
  const stopRead = (failure: BrowserBlocked): RunResult => keep(isNativeReadResourceTimeout(failure)
    ? { code: 0, value: { status: "deferred", reason: "native_read_resource_timeout", detail: failure.detail } }
    : { code: 1, value: failure });
  const canStart = () => !options.execute || options.deadlineAt === undefined ||
    ports.now() < options.deadlineAt - INVITATION_SETTLEMENT_MARGIN_MS;
  // A model call or bundle started past its reserve would outlive the job and be killed mid-run, holding the account lock.
  const hardDeadline = options.deadlineAt ?? options.jobDeadlineAt;
  // Dedicated scheduled discovery does not own recovery; unrelated backlog is diagnostic only.
  const discoveryOnly = !reconcile && options.deadlineAt !== undefined && options.expect === undefined;
  const lazyDiscovery = (discoveryOnly || exchangeActive()) && ports.browser.discoverHints !== undefined;
  const finish = (result: RunResult) => pendingResult(keep(result), ports, !discoveryOnly);
  const fits = (reserveMs: number) => !options.execute || hardDeadline === undefined || ports.now() < hardDeadline - reserveMs;
  const deadline = () => finish({ code: 0, value: { ...(completed?.value ??
    { status: "no_action" as const, checkedPosts: 0, skipped: [], unavailable: [] }), stopReason: "deadline" } });
  const unavailable: { source: string; detail: string }[] = [];
  const noteFollowWait = () => {
    if (!unavailable.some(item => item.source === "discovery" && item.detail === "follow_provider_wait"))
      unavailable.push({ source: "discovery", detail: "follow_provider_wait" });
  };
  let snapshot = await ports.store.read(), checkedAt = ports.now();
  if (checkedAt < snapshot.updatedAt) return { code: 0, value: { status: "clock_rollback", retryAt: snapshot.updatedAt } };
  assertNativeAvailable(snapshot, checkedAt, "web");
  if (reconcile && options.execute && options.expect === undefined) {
    const confirmed = await confirmFinalComment({ ...ports, owner: options.owner });
    if (confirmed !== null) return pendingResult(settled(confirmed), ports);
  }
  const isolated = new Set((reconcile && options.execute ? await ports.store.recoverySkips.read() : [])
    .filter(row => row.retryAt === null).map(row => row.key));
  for (const open of unresolvedRecords(snapshot)) {
    if (reconcile && options.execute && resumableCommentFirst(open, { journal: snapshot, now: ports.now(), isolated, budget: reconciliationBudget })) {
      // Finish this workflow's own uncertain bundle (exact identity and pinned post first); never discover or start another.
      if (options.expect !== undefined && open.postId !== options.expect) {
        return { code: 1, value: { status: "selection_changed", selectedPostId: open.postId } };
      }
      const identity = await ports.browser.identity();
      if (identity.status === "blocked") return { code: 1, value: identity };
      if (identity.value.toLowerCase() !== options.owner.toLowerCase()) {
        return { code: 1, value: { status: "blocked", reason: "identity_mismatch", detail: "account_changed" } };
      }
      const resumed = await resumeCommentFirst({ ...ports, owner: options.owner, reconciliationBudget }, open);
      if (resumed !== null && resumed.status !== "unresolved") return pendingResult(settled(resumed), ports);
    }
  }
  if (!canStart()) return deadline();
  if (options.queries.length > 0) {
    const prepared = await prepareBrowserActorIdentities(ports, options.execute);
    if (prepared.status === "clock_rollback") return { code: 0, value: prepared };
    if (prepared.status === "blocked") {
      if (prepared.outcome.status === "blocked" && prepared.outcome.reason === "missing_data" &&
        readFailureScope(prepared.outcome) === "target")
        return finish({ code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [],
          unavailable: [{ source: "pending_identity", detail: prepared.outcome.detail }] } });
      return { code: 1, value: prepared };
    }
    snapshot = prepared.journal;
    checkedAt = ports.now();
    if (checkedAt < snapshot.updatedAt) return { code: 0, value: { status: "clock_rollback", retryAt: snapshot.updatedAt } };
  }
  const refusals = options.queries.length === 0 ? null : followRefusalCooldown(snapshot.entries, ports.now());
  if (refusals !== null) {
    // Preserve the refusal guard's normal no-search behavior. When the provider also holds follows,
    // discovery can still prove already-followed targets; the locked plan forbids new follows even if either clock expires mid-run.
    console.error(JSON.stringify({ event: "discovery_follow_cooldown", retryAt: refusals.retryAt, streak: refusals.streak, trigger: refusals.trigger }));
    unavailable.push({ source: "discovery", detail: "follow_refusal_cooldown" });
    if ((options.followRetryAt ?? 0) <= ports.now())
      return finish({ code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable } });
  }
  const memory = ports.store.discoverySkips;
  let skipMemory = await memory?.read() ?? [];
  const includeQuality = await qualityDiscoveryFilter(ports);
  const seen = new Set<string>();
  const decidedActors = new Set<string>();
  const actorKeys = (candidate: Pick<BrowserCandidate, "username" | "webActorId">) =>
    [candidate.username.toLowerCase(), ...(candidate.webActorId === undefined ? [] : [`id:${candidate.webActorId}`])];
  const decided = (candidate: Pick<BrowserCandidate, "username" | "webActorId">) =>
    actorKeys(candidate).some(key => decidedActors.has(key));
  const recent = (id: string) => recentlyCheckedDiscovery(skipMemory, id, ports.now());
  const excluded = (id: string) => seen.has(id) || rememberedDiscoverySkip(skipMemory, id, ports.now());
  const include: DiscoveryFilter = candidate => {
    if (excluded(candidate.id) || decided(candidate)) return false;
    if (!/^[1-9]\d{0,63}$/.test(candidate.id) || !/^[a-z0-9._]{1,30}$/i.test(candidate.username)) return true;
    if (isCommercialDiscoveryHandle(candidate.username)) return false;
    if (candidate.searchText !== undefined &&
      (hasExcludedReciprocityContent(candidate.searchText) || !isReciprocityInvitation(candidate.searchText))) return false;
    if (!includeQuality(candidate)) return false;
    if (nativeConflict(snapshot, { kind: "bundle", actor: candidate.username.toLowerCase(),
      actorId: candidate.webActorId, postId: candidate.id })) return false;
    const reengage = engagedActor(snapshot, { targetUsername: candidate.username, targetWebId: candidate.webActorId });
    const plan = evaluateReciprocity(snapshot, { accountId: snapshot.accountId, source: "discovery",
      targetUsername: candidate.username, targetWebId: candidate.webActorId, postId: candidate.id, now: checkedAt, cap: null,
      ...(reengage ? { reengage: true } : {}) });
    return plan.status !== "duplicate" && plan.status !== "author_cooldown" && plan.status !== "unresolved";
  };
  const skipped: { username: string; reason: string }[] = [];
  const remember = async (candidate: BrowserCandidate, reason: string): Promise<RunResult | undefined> => {
    if (!options.execute || memory === undefined || !discoverySkipReason(reason)) return;
    if (!await ports.store.lock()) return keep({ code: 1, value: { status: "blocked", stage: "preflight",
      outcome: { status: "wait", reason: "journal_busy", retryAt: ports.now() + 1000 } } });
    try {
      snapshot = await ports.store.read();
      checkedAt = ports.now();
      if (checkedAt < snapshot.updatedAt) return keep({ code: 0,
        value: { status: "clock_rollback", retryAt: snapshot.updatedAt } });
      assertNativeAvailable(snapshot, checkedAt, "web");
      // Skip memory never rewrites or substitutes for handled, quarantined or unresolved history.
      const plan = evaluateReciprocity(snapshot, { accountId: snapshot.accountId, source: "discovery",
        targetUsername: candidate.username, targetWebId: candidate.webActorId, postId: candidate.id, now: checkedAt, cap: null,
        ...(engagedActor(snapshot, { targetUsername: candidate.username, targetWebId: candidate.webActorId }) ? { reengage: true } : {}) });
      if (plan.status !== "planned") return;
      const prior = await memory.read();
      if (reason === "recently_checked" && rememberedDiscoverySkip(prior, candidate.id, checkedAt)) {
        skipMemory = prior;
        return;
      }
      skipMemory = rememberDiscoverySkip(prior, candidate.id, reason, checkedAt);
      await memory.save(skipMemory);
    } finally { await ports.store.unlock(); }
  };
  const skip = (candidate: BrowserCandidate, reason: string) => {
    skipped.push({ username: candidate.username, reason });
    // Only reuse actor-level decisions; a different post may have valid content or reply inventory.
    if (lazyDiscovery && (reason === "author_cooldown" || reason === "target_pending" ||
      reason === "reengage_not_following" || reason === "reengage_not_mutual" ||
      reason === "commercial_actor" || reason === "account_quality_low" || reason === "follow_provider_wait")) {
      for (const key of actorKeys(candidate)) decidedActors.add(key);
    }
    return remember(candidate, discoveryOnly && !discoverySkipReason(reason) ? "recently_checked" : reason);
  };
  const alternate = discoveryOnly && options.execute && options.persona === "eunji" && options.queries.length > 1 &&
    await ports.store.advanceDiscoveryOrder?.();
  // Swap the first two terms only; preserve any additional term's position.
  const [first, second, ...rest] = options.queries;
  const queries = alternate && first !== undefined && second !== undefined ? [second, first, ...rest] : options.queries;
  const scanUntil = options.execute && options.expect === undefined && (exchangeActive() || hardDeadline !== undefined)
    ? ports.now() + (discoveryOnly ? DISCOVERY_QUIET_SCAN_MS : QUIET_SCAN_MS) : Infinity;
  const inScan = () => completed !== undefined || ports.now() < scanUntil;
  const quiet = () => finish(completed ?? { code: 0, value: {
    status: "no_action", checkedPosts: seen.size, skipped, unavailable, stopReason: "quiet_scan_budget" } });
  for (const query of queries) {
    if (completed === undefined && ports.now() >= scanUntil) return quiet();
    if (!canStart()) return deadline();
    requireExchange(invitationScan);
    const searchKey = searchSkipKey(query);
    if (rememberedDiscoverySkip(skipMemory, searchKey, ports.now())) {
      unavailable.push({ source: "discovery", detail: "search_cooldown" }); continue;
    }
    const found = await (async (): Promise<BrowserResult<readonly DiscoveryHint[]>> => {
      if (lazyDiscovery && ports.browser.discoverHints !== undefined) {
        // Keep time for canonical verification and planning even when search refetches are slow.
        const searchUntil = ports.now() + 15_000;
        return ports.browser.discoverHints(query, options.limit, include, recent,
          () => inScan() && canStart() && ports.now() < searchUntil);
      }
      const discovered = await ports.browser.discover(query, options.limit, candidate => inScan() && include(candidate));
      if (discovered.status === "blocked") return discovered;
      const eligible = discovered.value.filter(candidate => !excluded(candidate.id));
      const ranked = await exchangeStage(EXCHANGE.select, () => rankQualityCandidates(ports, eligible));
      if (ranked.status === "blocked") return ranked;
      const ordered = [...ranked.value].sort((a, b) =>
        Number(b.quality.verdict === "human") - Number(a.quality.verdict === "human") ||
        Number(buyerTopicText(b.candidate.text)) - Number(buyerTopicText(a.candidate.text)) ||
        Number(!!dailyConversationTopic(b.candidate.text)) - Number(!!dailyConversationTopic(a.candidate.text)));
      return { status: "ok", value: ordered.flatMap(({ candidate, quality }) => {
        if (quality.verdict === "likely_automated") {
          skipped.push({ username: candidate.username, reason: "account_quality_automated" });
          return [];
        }
        if (isCommercialDiscoveryHandle(candidate.username) || quality.reasons.includes("commercial_promo")) {
          skipped.push({ username: candidate.username, reason: "commercial_actor" });
          return [];
        }
        if (isLowQualityDiscoveryAccount(quality)) {
          skipped.push({ username: candidate.username, reason: "account_quality_low" });
          return [];
        }
        return [{ ...candidate, verify: async () => ({ status: "ok" as const, value: candidate }) }];
      }) };
    })();
    switch (found.status) {
      case "blocked":
        if (found.reason === "identity_mismatch" || found.reason === "rate_limit" || readFailureScope(found) !== "target")
          return stopRead(found);
        unavailable.push({ source: "discovery", detail: found.detail });
        // The provider answered this search with errors and no data: do not ask again for ten minutes (best effort, under the account lock).
        if (found.detail === "native_read_search_unavailable" && options.execute && memory !== undefined && await ports.store.lock()) {
          try { skipMemory = rememberDiscoverySkip(await memory.read(), searchKey, "search_unavailable", ports.now()); await memory.save(skipMemory); }
          finally { await ports.store.unlock(); }
        }
        continue;
      case "ok": break;
      default: return unreachable(found);
    }
    let verifiedCount = 0;
    const firstHints: DiscoveryHint[] = [], alternateHints: DiscoveryHint[] = [], listedActors = new Set<string>();
    for (const hint of found.value) {
      const key = hint.webActorId ?? hint.username;
      (lazyDiscovery && listedActors.has(key) ? alternateHints : firstHints).push(hint);
      listedActors.add(key);
    }
    const followHeld = refusals !== null || (options.followRetryAt ?? 0) > ports.now();
    const compareHints = (a: DiscoveryHint, b: DiscoveryHint) => {
      const reA = Number(engagedActor(snapshot, { targetUsername: a.username, targetWebId: a.webActorId }));
      const reB = Number(engagedActor(snapshot, { targetUsername: b.username, targetWebId: b.webActorId }));
      // Owner 2026-12-04 ("먼저 고르기"): within a group, not-recently-checked posts still come first, then those whose
      // listed text is about living alone, housekeeping, electronics or shopping.
      return (followHeld ? reB - reA : reA - reB) || Number(recent(a.id)) - Number(recent(b.id)) ||
        Number(buyerTopicText(b.searchText)) - Number(buyerTopicText(a.searchText)) ||
        Number(!!dailyConversationTopic(b.searchText)) - Number(!!dailyConversationTopic(a.searchText));
    };
    const orderedFirstHints = lazyDiscovery ? firstHints.toSorted(compareHints) : firstHints;
    const orderedAlternateHints = lazyDiscovery ? alternateHints.toSorted(compareHints) : alternateHints;
    for (const hint of [...orderedFirstHints, ...orderedAlternateHints]) {
      if (verifiedCount >= options.limit) break;
      if (excluded(hint.id) || decided(hint)) continue;
      if (lazyDiscovery && !include(hint)) continue; // Recheck against receipts added since the search page was read.
      if (!canStart()) return deadline();
      if (!inScan() && (lazyDiscovery || seen.size > 0)) return quiet();
      requireExchange(invitationTarget);
      seen.add(hint.id);
      const verified = await exchangeStage(EXCHANGE.read, () => hint.verify());
      if (verified.status === "blocked") {
        if (verified.reason === "missing_data" && readFailureScope(verified) === "target") continue;
        return stopRead(verified);
      }
      verifiedCount++;
      const candidate = verified.value;
      const checked = validateBrowserReciprocityTarget(candidate, { owner: options.owner, source: "discovery", now: ports.now(),
        allowMedia: true, unfilteredInvitation: true });
      switch (checked.status) {
        case "invalid_response": return keep({ code: 1, value: checked });
        case "skipped": {
          const stopped = await skip(candidate, checked.reason);
          if (stopped) return stopped;
          continue;
        }
        case "eligible": break;
        default: return unreachable(checked);
      }
      if (nativeConflict(await ports.store.read(), { kind: "bundle", actor: candidate.username.toLowerCase(),
        actorId: candidate.webActorId, postId: candidate.id })) {
        skipped.push({ username: candidate.username, reason: "native_history_target" }); continue;
      }
      if (lazyDiscovery) {
        const quality = await exchangeStage(EXCHANGE.select, () => accountQuality(ports, candidate, [candidate]));
        if (quality.status === "blocked") return keep({ code: 1, value: quality });
        if (quality.value.verdict === "likely_automated") {
          skipped.push({ username: candidate.username, reason: "account_quality_automated" }); continue;
        }
        if (isCommercialDiscoveryHandle(candidate.username) || quality.value.reasons.includes("commercial_promo")) {
          const stopped = await skip(candidate, "commercial_actor");
          if (stopped) return stopped;
          continue;
        }
        if (isLowQualityDiscoveryAccount(quality.value)) {
          const stopped = await skip(candidate, "account_quality_low");
          if (stopped) return stopped;
          continue;
        }
      }
      const reengage = engagedActor(snapshot, { targetUsername: candidate.username, targetWebId: candidate.webActorId });
      const target = { ...checked.target, commentPlanned: true, ...(reengage ? { reengage: true as const } : {}),
        ...(refusals === null ? {} : { alreadyFollowedOnly: true as const }) } as const;
      const plan = await exchangeStage(EXCHANGE.plan, () => planBrowserReciprocity(target, ports));
      const admitted = gate(plan);
      switch (admitted.kind) {
        case "skip": {
          if (admitted.reason === "follow_provider_wait") noteFollowWait();
          const stopped = await skip(candidate, admitted.reason);
          if (stopped) return stopped;
          continue;
        }
        case "stop": return keep(admitted.result);
        case "go": break;
        default: return unreachable(admitted);
      }
      if (options.expect !== undefined && candidate.id !== options.expect) {
        return keep({ code: 1, value: { status: "selection_changed", selectedPostId: candidate.id } });
      }
      if (!options.execute) return { code: 0, value: {
        status: "planned", candidate, used: admitted.used, limit: admitted.limit, commentPlanned: true } };
      if (!fits(INVITATION_GENERATION_RESERVE_MS)) return deadline();
      requireExchange(EXCHANGE.minGeneration + settlement(4));
      const writerMs = Math.min(EXCHANGE.generation, exchangeRemaining() - settlement(4));
      const written = await exchangeStage(writerMs, () => invitationComment(candidate, options, ports));
      switch (written.status) {
        case "blocked": return keep({ code: 1, value: written });
        case "skipped": {
          const stopped = await skip(candidate, written.reason);
          if (stopped) return stopped;
          continue;
        }
        case "ok": break;
        default: return unreachable(written);
      }
      if (!fits(INVITATION_SETTLEMENT_MARGIN_MS)) return deadline();
      requireExchange(settlement(4));
      const executed = await executeBrowserReciprocity(target, written.value, { ...ports, owner: options.owner });
      // The locked preflight may see a changed relationship or inventory. Nothing has been reserved in these cases.
      const preflight = executed.status === "blocked" || executed.status === "unresolved" ||
        executed.status === "duplicate" || executed.status === "author_cooldown" ? gate(executed) : undefined;
      if (preflight?.kind === "skip") {
        if (preflight.reason === "follow_provider_wait") noteFollowWait();
        const stopped = await skip(candidate, preflight.reason);
        if (stopped) return stopped;
        continue;
      }
      const result = settled(executed);
      if (result.value.status !== "recorded") return finish(result);
      entries.push(result.value.entry);
      if (result.value.entry.status !== "succeeded" || !batch) return finish(result);
      completed = result;
      // Later queries filter against this batch's receipts before consuming their canonical-read budget.
      snapshot = await ports.store.read();
      checkedAt = ports.now();
    }
  }
  if (completed === undefined && ports.now() >= scanUntil) return quiet();
  return finish(completed ?? { code: seen.size === 0 && unavailable.length > 0 ? 1 : 0,
    value: { status: "no_action", checkedPosts: seen.size, skipped, unavailable } });
}
