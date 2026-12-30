import { accountQuality } from "./account-quality";
import type { CommenterProof, FollowerMember, FollowerScan, IncomingComment, ReactionCard, ReactionProof, ReplyCard } from "./browser";
import { readFailureScope } from "./browser";
import { MAX_FOLLOWER_PAGES } from "./browser-followers";
import { FOLLOWER_FOLLOW_BACK_MARGIN_MS, FOLLOWER_SCAN_DEADLINE_MARGIN_MS } from "./unfollow-planning";
import { reactionCardKey, reactionProofKey, sameReaction } from "./browser-reactions";
import { EXCHANGE, exchangeActive, exchangeStage, requireExchange, settlement } from "./exchange-budget";
import { validFollowTarget } from "./follow-returns-state";
import { assertNativeAvailable, nativeConflict } from "./native-history";
import { classifyOwedSkip, rememberedOwedSkip, rememberOwedSkip } from "./owed-skips";
import type { BrowserReciprocityPorts, BrowserReturnTarget, FollowReturnTarget } from "./reciprocity-browser";
import { admissionGate as gate, executeBrowserReciprocity, executeFollowReturn, planBrowserReciprocity, planFollowReturn } from "./reciprocity-browser";
import {
  pendingResult,
  QUIET_SCAN_MS,
  RAW_CARD_LIMIT,
  settled,
  unreachable,
  type Collected,
  type FollowerRunResult,
  type FollowerSummary,
  type ReturnEvidence,
  type RunResult,
} from "./reciprocity-browser-run-shared";
import { validCommentText } from "./reciprocity-comment";
import { DAY_MS, evaluateFollowReturn, handledActors, sameReturn, unresolvedTarget } from "./reciprocity-journal";
import type { FollowReturnEntry, ReciprocityJournal } from "./reciprocity-journal";
import { quarantinedTarget } from "./reciprocity-quarantine";
import { acknowledgeParticipation, likeIncomingComment } from "./reciprocity-responses";
import type { AcknowledgementResult } from "./reciprocity-responses";
import { activityCardAge, isPositiveParticipation, validateBrowserReciprocityTarget, validateCommenterProof, validateReactionProof } from "./reciprocity-source";

/** Own-post commenters only: no discovery, no writer, no outgoing reply. At most one reserved bundle per invocation. */
export async function runCommenterReturns(options: {
  readonly owner: string; readonly limit: number; readonly execute: boolean; readonly expect?: string;
}, ports: BrowserReciprocityPorts): Promise<RunResult> {
  assertNativeAvailable(await ports.store.read(), ports.now(), "web");
  const cards = await ports.browser.replyCards(RAW_CARD_LIMIT);
  switch (cards.status) {
    case "blocked":
      if (cards.reason === "identity_mismatch") return { code: 1, value: cards };
      return { code: 1, value: { status: "no_action", checkedPosts: 0, skipped: [],
        unavailable: [{ source: "commenters", detail: cards.detail }] } };
    case "ok": break;
    default: return unreachable(cards);
  }
  const snapshot = await ports.store.read(), now = ports.now();
  const handled = new Set(snapshot.entries.flatMap(entry => entry.proof ? [new URL(entry.proof.replyPermalink).pathname] : []));
  const canSkipCoolingActors = snapshot.updatedAt <= now && !snapshot.entries.some(entry => entry.status === "intent" || entry.status === "uncertain");
  const coolingActors = new Set(canSkipCoolingActors ? snapshot.entries.filter(entry =>
    (entry.status === "succeeded" || entry.status === "rejected") && entry.completedAt > now - DAY_MS).map(entry => entry.targetUsername) : []);
  const skipped: { username: string; reason: string }[] = [];
  let checked = 0, unhandledScans = 0;
  // Durable handled replies cannot consume the verification scan limit, so older eligible replies stay reachable.
  const pending = cards.value.filter(card => !handled.has(card.replyPath) && !coolingActors.has(card.commenter) &&
    !unresolvedTarget(snapshot, { targetUsername: card.commenter }));
  for (const card of cards.value) {
    if (unresolvedTarget(snapshot, { targetUsername: card.commenter })) skipped.push({ username: card.commenter, reason: "target_pending" });
    else if (handled.has(card.replyPath)) skipped.push({ username: card.commenter, reason: "duplicate" });
    else if (coolingActors.has(card.commenter)) skipped.push({ username: card.commenter, reason: "author_cooldown" });
  }
  // Raw collection still bounds I/O; already-known return pairs must not hide new targets behind the scan budget.
  for (const card of pending) {
    if (unhandledScans >= options.limit) break;
    checked += 1;
    unhandledScans += 1;
    const evidence = await ports.browser.commenterProof(card);
    switch (evidence.status) {
      case "blocked":
        if (evidence.reason === "identity_mismatch" || evidence.reason === "rate_limit" || readFailureScope(evidence) !== "target")
          return { code: 1, value: evidence };
        skipped.push({ username: card.commenter, reason: evidence.detail }); continue;
      case "ok": break;
      default: return unreachable(evidence);
    }
    const proof: CommenterProof = { ...evidence.value, observedAt: ports.now() };
    const admitted = validateCommenterProof(proof, { owner: options.owner, now: ports.now() });
    switch (admitted.status) {
      case "invalid_response": return { code: 1, value: admitted };
      case "skipped": skipped.push({ username: card.commenter, reason: admitted.reason }); continue;
      case "eligible": break;
      default: return unreachable(admitted);
    }
    if (snapshot.entries.some(entry => sameReturn(entry.proof, proof))) {
      unhandledScans -= 1;
      skipped.push({ username: card.commenter, reason: "duplicate" });
      continue;
    }
    const outcome = await returnToActor(proof.commenter, { proof }, options, ports);
    if ("stop" in outcome) return outcome.stop;
    skipped.push({ username: card.commenter, reason: outcome.skip });
  }
  return pendingResult({ code: 0, value: { status: "no_action", checkedPosts: checked, skipped, unavailable: [] } }, ports);
}

/** Positive incoming participants the account answered and has not returned yet: oldest answer first, one card per author,
 * only while the stored proof is still admissible. A confirmed bundle for the author, or one earned by that very comment,
 * settles the debt. */
export function owedReturnCards(journal: ReciprocityJournal, context: { readonly owner: string; readonly now: number }): readonly ReplyCard[] {
  const returned = handledActors(journal);
  const earned = new Set(journal.entries.flatMap(entry => entry.proof ? [new URL(entry.proof.replyPermalink).pathname] : []));
  const owed = new Map<string, ReplyCard>();
  for (const reply of [...(journal.acknowledgements ?? [])].sort((a, b) => a.attemptedAt - b.attemptedAt)) {
    if (reply.status !== "succeeded" || !isPositiveParticipation(reply.incomingText)) continue;
    const author = reply.proof.commenter.toLowerCase(), replyPath = new URL(reply.proof.replyPermalink).pathname;
    if (returned.has(author) || earned.has(replyPath) || owed.has(author) ||
      validateCommenterProof(reply.proof, context).status !== "eligible") continue;
    owed.set(author, { commenter: reply.proof.commenter, replyPath, cardAt: reply.proof.repliedAt });
  }
  return [...owed.values()];
}

/** Owed returns run before every rotation phase. Each owed comment is read again (a stored proof is never current
 * verification), the author's latest safe original gets one bundle, and at most `limit` owed authors are checked per run. */
export async function runOwedReturns(options: { readonly owner: string; readonly limit: number; readonly execute: boolean;
  /** Restricts the run to these owed reply paths (the comments worker's fresh confirmed participation replies). */
  readonly paths?: ReadonlySet<string>;
  /** The current adapters expose no whole-bundle settlement bound. A bounded comments turn must leave the debt to exchange. */
  readonly deadlineAt?: number }, ports: BrowserReciprocityPorts): Promise<RunResult> {
  const snapshot = await ports.store.read(), now = ports.now();
  const owed = owedReturnCards(snapshot, { owner: options.owner, now })
    .filter(card => options.paths === undefined || options.paths.has(card.replyPath));
  // Defer before canonical reads, preflight or reservation: a terminal partial bundle would consume its actor and earning proof.
  if (options.execute && options.deadlineAt !== undefined && owed.length > 0) {
    return { code: 0, value: { status: "deferred", reason: "deadline", detail: "bundle_settlement_unbounded", owed: owed.length } };
  }
  const useSkipMemory = options.execute && options.paths === undefined && ports.store.owedSkips !== undefined;
  let owedSkipMemory = useSkipMemory ? await ports.store.owedSkips!.read() : [];
  const skipped: { username: string; reason: string }[] = [];
  const rememberSkip = async (card: ReplyCard, reason: string) => {
    skipped.push({ username: card.commenter, reason });
    if (!useSkipMemory) return;
    const kind = classifyOwedSkip(reason);
    if (kind === null || !await ports.store.lock()) return;
    let failedSave = false;
    try {
      const current = await ports.store.read(), at = ports.now();
      if (at < current.updatedAt) return;
      assertNativeAvailable(current, at, "web");
      owedSkipMemory = rememberOwedSkip(await ports.store.owedSkips!.read(), card.replyPath, kind, at);
      try { await ports.store.owedSkips!.save(owedSkipMemory); }
      catch (error) { failedSave = true; throw error; }
    } finally { if (!failedSave) await ports.store.unlock(); }
  };
  const scanUntil = options.execute && options.paths === undefined && exchangeActive() ? ports.now() + QUIET_SCAN_MS : Infinity;
  let checked = 0;
  // Every early return keeps the causes already collected, so a later recorded bundle never erases them.
  const keep = (result: RunResult): RunResult =>
    skipped.length === 0 ? result : { code: result.code, value: { ...result.value, skipped } };
  for (const card of owed) {
    if (checked >= options.limit) break;
    if (unresolvedTarget(snapshot, { targetUsername: card.commenter.toLowerCase() })) {
      skipped.push({ username: card.commenter, reason: "target_pending" }); continue;
    }
    if (useSkipMemory && rememberedOwedSkip(owedSkipMemory, card.replyPath, ports.now())) {
      skipped.push({ username: card.commenter, reason: "owed_skip_cooldown" }); continue;
    }
    if (checked > 0 && ports.now() >= scanUntil) break;
    requireExchange(EXCHANGE.read + EXCHANGE.select + settlement(3));
    checked += 1;
    const found = await ports.browser.incomingComment(card);
    switch (found.status) {
      case "blocked":
        if (found.reason === "identity_mismatch" || found.reason === "rate_limit" || readFailureScope(found) !== "target")
          return keep({ code: 1, value: found });
        await rememberSkip(card, found.detail); continue;
      case "ok": break;
      default: return unreachable(found);
    }
    const proof: CommenterProof = { ...found.value.evidence, observedAt: ports.now() };
    if (proof.commenter !== card.commenter || new URL(proof.replyPermalink).pathname !== card.replyPath) {
      await rememberSkip(card, "incoming_comment_changed"); continue;
    }
    const admitted = validateCommenterProof(proof, { owner: options.owner, now: ports.now() });
    switch (admitted.status) {
      case "invalid_response": return keep({ code: 1, value: admitted });
      case "skipped": await rememberSkip(card, admitted.reason); continue;
      case "eligible": break;
      default: return unreachable(admitted);
    }
    const outcome = await returnToActor(proof.commenter, { proof }, { ...options, allowAnyInboundPost: true }, ports);
    if ("stop" in outcome) return keep(outcome.stop);
    await rememberSkip(card, outcome.skip);
  }
  return { code: 0, value: { status: "no_action", checkedPosts: checked, skipped, unavailable: [] } };
}

/** The shared tail of every proof-bound return: the actor's latest safe original, admission, then at most one bundle.
 * A skip is a property of that actor's latest post, so callers may reuse it for the actor's other events. */
async function returnToActor(actor: string, evidence: ReturnEvidence, options: {
  readonly owner: string; readonly execute: boolean; readonly expect?: string;
  readonly allowAnyInboundPost?: boolean;
}, ports: BrowserReciprocityPorts, collected?: Collected): Promise<{ readonly stop: RunResult } | { readonly skip: string }> {
  requireExchange(EXCHANGE.select + settlement(3));
  const selection = await exchangeStage(EXCHANGE.select, () => selectReturn(actor, evidence, options, ports, collected));
  if (!("target" in selection)) return selection;
  return { stop: settled(await executeBrowserReciprocity(selection.target, undefined, ports)) };
}

async function selectReturn(actor: string, evidence: ReturnEvidence, options: {
  readonly owner: string; readonly execute: boolean; readonly expect?: string;
  readonly allowAnyInboundPost?: boolean;
}, ports: BrowserReciprocityPorts, collected?: Collected): Promise<{ stop: RunResult } | { skip: string } | { target: BrowserReturnTarget }> {
  const snapshot = await ports.store.read();
  if (unresolvedTarget(snapshot, { targetUsername: actor })) return { skip: "target_pending" };
  if (nativeConflict(snapshot, { kind: "bundle", actor })) return { skip: "native_history_target" };
  const latest = await ports.browser.latestPost(actor);
  switch (latest.status) {
    case "blocked":
      if (latest.reason === "identity_mismatch" || latest.reason === "rate_limit" || readFailureScope(latest) !== "target")
        return { stop: { code: 1, value: latest } };
      return { skip: latest.detail };
    case "ok": break;
    default: return unreachable(latest);
  }
  const candidate = latest.value;
  const quality = await accountQuality(ports, candidate, [candidate]);
  if (quality.status === "blocked") return { stop: { code: 1, value: quality } };
  if (quality.value.verdict === "likely_automated") return { skip: "account_quality_automated" };
  const verified = candidate.username.toLowerCase() === actor
    ? validateBrowserReciprocityTarget(candidate, { owner: options.owner, source: "inbound", now: ports.now(), allowMedia: true,
      allowAnyInboundPost: options.allowAnyInboundPost === true })
    : { status: "skipped", reason: "association" } as const;
  switch (verified.status) {
    case "invalid_response": return { stop: { code: 1, value: verified } };
    case "skipped": return { skip: verified.reason };
    case "eligible": break;
    default: return unreachable(verified);
  }
  const target = { ...verified.target, ...evidence };
  if (nativeConflict(await ports.store.read(), { kind: "bundle", actor, actorId: target.webActorId, postId: target.id }))
    return { skip: "native_history_target" };
  const plan = gate(await planBrowserReciprocity(target, ports));
  switch (plan.kind) {
    case "skip": return { skip: plan.reason };
    case "stop": return { stop: plan.result };
    case "go": break;
    default: return unreachable(plan);
  }
  if (options.expect !== undefined && candidate.id !== options.expect) {
    return { stop: { code: 1, value: { status: "selection_changed", selectedPostId: candidate.id } } };
  }
  if (!options.execute) {
    return { stop: { code: 0, value: { status: "planned", candidate, used: plan.used, limit: plan.limit, commentPlanned: false, ...evidence,
      ...(collected === undefined ? {} : { collected }) } } };
  }
  return { target };
}

/** Read at most three pages without unfollow, to avoid re-reading a large list every run.
 * Shared runs can stop at a handled page; the dedicated drain checks the full bounded window because a
 * page of already-followed accounts does not prove that subsequent pages have no eligible followers. */
const FOLLOWER_PAGES = 3;
const caughtUp = (page: readonly FollowerMember[]): boolean => page.length > 0 &&
  page.every(member => member.relation?.following === true || member.relation?.outgoingRequest === true);
/** Leave time for the current effect to settle and release the shared job lock before other jobs' 300s wait. */
const FOLLOWER_START_BUDGET_MS = 4 * 60_000;

/** Post-independent follow-back of verified incoming followers. Runs before any activity-card work and never needs a public
 * post: the follower list's own relation (followed_by, not following, no outgoing request) is the eligibility evidence.
 * Independent follower runs drain the finite scan without a candidate-count cap; shared activity runs keep their single
 * follow behavior. Every effect rechecks durable admission under the journal lock. Known unsent failures are skipped so
 * one unfollowable person cannot hide the others. A port without the follower
 * capability is a silent no-op: it is not evidence of an empty list. */
export async function runFollowerReturns(options: {
  readonly owner: string; readonly limit: number; readonly execute: boolean; readonly expect?: string;
}, ports: BrowserReciprocityPorts, singleReservation = false, drain = false, fullScan = false,
  observeScan?: (scan: FollowerScan, observedAt: number) => void): Promise<{ readonly stop: FollowerRunResult } |
  { readonly unavailable: readonly { readonly source: string; readonly detail: string }[]; readonly followers?: FollowerSummary }> {
  const browser = ports.browser, collect = browser.followers?.bind(browser);
  // An operator-pinned post selects the activity path only.
  if (options.expect !== undefined || collect === undefined || browser.planFollowBack === undefined || browser.followBack === undefined) {
    return { unavailable: [] };
  }
  const startedAt = ports.now(), snapshot = await ports.store.read();
  assertNativeAvailable(snapshot, ports.now(), "web");
  if (ports.now() < snapshot.updatedAt) return { stop: { code: 0, value: { status: "clock_rollback", retryAt: snapshot.updatedAt } } };
  const deadlineAt = drain ? ports.followersDeadlineAt : undefined;
  const scanDeadlineReached = () => options.execute && deadlineAt !== undefined &&
    ports.now() + FOLLOWER_SCAN_DEADLINE_MARGIN_MS >= deadlineAt;
  if (scanDeadlineReached()) {
    return { stop: { code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [], stopReason: "deadline" } } };
  }
  let scanStoppedByDeadline = false;
  const stopPaging = (page: readonly FollowerMember[]) => {
    if (scanDeadlineReached()) { scanStoppedByDeadline = true; return true; }
    return !fullScan && !drain && caughtUp(page);
  };
  const scan = await collect(
    fullScan ? MAX_FOLLOWER_PAGES : FOLLOWER_PAGES,
    fullScan || drain ? (options.execute && deadlineAt !== undefined ? stopPaging : undefined) : stopPaging,
  );
  switch (scan.status) {
    case "blocked":
      if (scan.reason === "identity_mismatch" || scan.reason === "rate_limit" || readFailureScope(scan) !== "target") return { stop: { code: 1, value: scan } };
      return { unavailable: [{ source: "followers", detail: scan.detail }] };
    case "ok": break;
    default: return unreachable(scan);
  }
  if (scan.value.ownerUsername !== options.owner) {
    return { stop: { code: 1, value: { status: "blocked", reason: "identity_mismatch", detail: "followers_owner" } } };
  }
  const hitScanDeadline = scanStoppedByDeadline || (drain && options.execute && !scan.value.complete && scanDeadlineReached());
  const observedAt = ports.now(), skipped: Record<string, number> = {};
  observeScan?.(scan.value, observedAt);
  const followReturns: FollowReturnEntry[] = [];
  const followers = (): FollowerSummary => ({ members: scan.value.members.length, pages: scan.value.pages,
    complete: scan.value.complete, malformed: scan.value.malformed, skipped });
  const keep = (result: FollowerRunResult): { readonly stop: FollowerRunResult } => ({ stop: drain
    ? { code: result.code, value: { ...result.value, followers: followers(), followReturns } } : result });
  const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const rejections = new Map<string, number>();
  for (const follow of snapshot.followReturns ?? []) {
    if (follow.status === "rejected") rejections.set(follow.targetId, (rejections.get(follow.targetId) ?? 0) + 1);
  }
  const candidates: { readonly id: string; readonly username: string }[] = [];
  for (const member of scan.value.members) {
    const relation = member.relation;
    if (relation === null) skip("relationship_unknown");
    else if (!relation.followedBy) skip("not_a_follower");
    else if (relation.following) skip("already_following");
    else if (relation.outgoingRequest) skip("already_requested");
    else if (!validFollowTarget(member.username, member.id)) skip("invalid_target");
    else if (nativeConflict(snapshot, { kind: "follow", actor: member.username, actorId: member.id })) skip("native_history_target");
    else if (quarantinedTarget(snapshot, { targetUsername: member.username })) skip("quarantined");
    else {
      const plan = evaluateFollowReturn(snapshot, { accountId: snapshot.accountId, targetUsername: member.username, targetId: member.id,
        followedBy: true, observedAt, now: ports.now() });
      switch (plan.status) {
        case "planned": candidates.push(member); break;
        case "duplicate": skip("duplicate_follow_return"); break;
        case "unresolved": skip("target_pending"); break;
        case "clock_rollback": return { stop: { code: 0, value: plan } };
        default: return unreachable(plan);
      }
    }
  }
  // Earlier no-effect rejections go last, so a person whose profile cannot be followed never starves the rest.
  candidates.sort((a, b) => (rejections.get(a.id) ?? 0) - (rejections.get(b.id) ?? 0));
  let checks = 0;
  let succeeded: FollowReturnEntry | undefined;
  let failed: FollowReturnEntry | undefined;
  const finished = (): FollowerRunResult => {
    const followReturn = succeeded ?? failed;
    return { code: failed === undefined ? 0 : 1, value: followReturn === undefined
      ? { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [] }
      : { status: "follow_back_recorded", followReturn } };
  };
  for (const member of candidates) {
    if (!drain && checks >= options.limit) break;
    requireExchange(settlement(1));
    // The scan's evidence cannot be admitted with a future observation time after a clock rollback.
    if (drain && ports.now() < observedAt) return keep({ code: 0, value: { status: "clock_rollback", retryAt: observedAt } });
    if (drain && options.execute && deadlineAt !== undefined &&
      ports.now() + FOLLOWER_FOLLOW_BACK_MARGIN_MS >= deadlineAt) {
      const result = finished();
      return keep({ ...result, value: { ...result.value, stopReason: "deadline" } });
    }
    if (drain && options.execute && ports.now() - startedAt >= FOLLOWER_START_BUDGET_MS) {
      const result = finished();
      return keep({ ...result, value: { ...result.value, stopReason: "follow_back_start_budget" } });
    }
    checks += 1;
    const target: FollowReturnTarget = { id: member.id, username: member.username, observedAt };
    const result = options.execute ? await executeFollowReturn(target, ports) : await planFollowReturn(target, ports);
    switch (result.status) {
      case "planned": return keep({ code: 0, value: { status: "follow_back_planned", target, limit: null } });
      case "skipped": skip(result.reason); continue;
      case "duplicate": skip("duplicate_follow_return"); continue;
      case "blocked":
        if (result.outcome.status === "blocked" && result.outcome.reason === "missing_data" &&
          readFailureScope(result.outcome) === "target") { skip(result.outcome.detail); continue; }
        return keep({ code: 1, value: result });
      case "recorded":
        followReturns.push(result.followReturn);
        switch (result.followReturn.status) {
          case "succeeded":
            if (drain) { succeeded = result.followReturn; continue; }
            return keep({ code: 0, value: { status: "follow_back_recorded", followReturn: result.followReturn,
              ...(result.outcome === undefined ? {} : { outcome: result.outcome }) } });
          case "uncertain": case "intent":
            if (drain) { failed = result.followReturn; continue; }
            return keep({ code: 1, value: { status: "follow_back_recorded", followReturn: result.followReturn,
            ...(result.outcome === undefined ? {} : { outcome: result.outcome }) } });
          case "rejected":
            if (singleReservation || (drain && result.outcome?.status === "blocked" &&
              (result.outcome.reason !== "missing_data" || readFailureScope(result.outcome) !== "target"))) {
              return keep({ code: 1, value: { status: "follow_back_recorded", followReturn: result.followReturn,
                ...(result.outcome === undefined ? {} : { outcome: result.outcome }) } });
            }
            skip(result.outcome?.status === "blocked" ? result.outcome.detail : "rejected"); continue;
          default: return unreachable(result.followReturn);
        }
      case "unresolved": skip("target_pending"); continue;
      case "clock_rollback": return keep({ code: 0, value: result });
      default: return unreachable(result);
    }
  }
  if (drain && followReturns.length > 0) return keep(finished());
  if (hitScanDeadline) {
    return keep({ code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [], stopReason: "deadline" } });
  }
  return { unavailable: [], followers: followers() };
}

/** Drain verified incoming followers serially; `limit` belongs to shared activity scans and does not cap this workflow. */
export async function runFollowerOnly(options: {
  readonly owner: string; readonly limit: number; readonly execute: boolean; readonly expect?: string;
}, ports: BrowserReciprocityPorts): Promise<FollowerRunResult> {
  const observed: { scan?: FollowerScan; at?: number } = {};
  const step = await runFollowerReturns(options, ports, false, true, ports.followerDrain === true,
    (scan, at) => { observed.scan = scan; observed.at = at; });
  let result: FollowerRunResult;
  if ("stop" in step) result = { ...step.stop, ...await pendingResult(step.stop, ports,
    (step.stop.value.followers?.skipped["target_pending"] ?? 0) > 0) };
  else {
    const unavailable = step.followers === undefined && step.unavailable.length === 0
      ? [{ source: "followers", detail: "follow_back_unsupported" }] : step.unavailable;
    // Keep unrelated pending records visible without treating them as a deferral of this scan.
    result = await pendingResult({ code: unavailable.length > 0 ? 1 : 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable,
      ...(step.followers === undefined ? {} : { followers: step.followers }) } }, ports,
      (step.followers?.skipped["target_pending"] ?? 0) > 0);
  }
  // A target-local pending effect is preserved and excluded by removal admission; it cannot stop unrelated removals.
  if (options.execute && result.code === 0 && (result.value.status === "no_action" || result.value.status === "follow_back_recorded" ||
    result.value.status === "deferred" && result.value.reason === "target_pending") &&
    observed.scan?.complete && observed.scan.malformed === 0 && observed.scan.members.length > 0 &&
    observed.at !== undefined && ports.afterFollowerScan) {
    const stopped = await ports.afterFollowerScan(observed.scan, observed.at);
    if (stopped) return { code: 1, value: stopped };
  }
  return result;
}

/** Every verified incoming reactor of the owner's own content (reply, like, repost, follow): no discovery, no writer,
 * no outgoing comment. At most one reserved bundle per invocation; the commenter-only runner stays separate. */
export async function runReactorReturns(options: {
  readonly owner: string; readonly limit: number; readonly execute: boolean; readonly expect?: string;
}, ports: BrowserReciprocityPorts): Promise<RunResult> {
  const followed = await runFollowerReturns(options, ports);
  if ("stop" in followed) return followed.stop;
  return pendingResult(await runReactorPhase(options, ports, { ...followed, acknowledgement: "inline" }), ports);
}

export async function runReactorPhase(options: {
  readonly owner: string; readonly limit: number; readonly execute: boolean; readonly expect?: string;
}, ports: BrowserReciprocityPorts, followed: { readonly unavailable: readonly { readonly source: string; readonly detail: string }[];
  readonly followers?: FollowerSummary; readonly acknowledgement: "inline" | "deferred" }): Promise<RunResult> {
  assertNativeAvailable(await ports.store.read(), ports.now(), "web");
  const prior = followed.unavailable, followerView = followed.followers === undefined ? {} : { followers: followed.followers };
  const scanUntil = options.execute && options.expect === undefined && exchangeActive() ? ports.now() + QUIET_SCAN_MS : Infinity;
  const scan = await ports.browser.activityCards(RAW_CARD_LIMIT);
  switch (scan.status) {
    case "blocked":
      if (scan.reason === "identity_mismatch") return { code: 1, value: scan };
      return { code: 1, value: { status: "no_action", checkedPosts: 0, skipped: [],
        unavailable: [...prior, { source: "reactors", detail: scan.detail }], ...followerView } };
    case "ok": break;
    default: return unreachable(scan);
  }
  const { items, ignored } = scan.value;
  const count = (kind: ReactionCard["kind"]) => items.filter(card => card.kind === kind).length;
  const collected: Collected = { reply: count("reply"), like: count("like"), repost: count("repost"), follow: count("follow"), ignored: ignored.length };
  const snapshot = await ports.store.read(), now = ports.now();
  if (now < snapshot.updatedAt) return { code: 0, value: { status: "clock_rollback", retryAt: snapshot.updatedAt } };
  const people = handledActors(snapshot);
  const quarantinedActors = new Set(snapshot.quarantines?.map(entry => entry.targetUsername) ?? []);
  const answered = new Set(snapshot.acknowledgements?.map(reply => new URL(reply.proof.replyPermalink).pathname) ?? []);
  const likedComments = new Set(snapshot.commentLikes?.map(like => new URL(like.proof.replyPermalink).pathname) ?? []);
  const handled = new Set(snapshot.entries.flatMap(entry => [
    ...(entry.proof ? [`reply:${new URL(entry.proof.replyPermalink).pathname}`] : []),
    ...(entry.reaction ? [reactionProofKey(entry.reaction)] : []),
  ]));
  const canSkipCoolingActors = snapshot.updatedAt <= now && !snapshot.entries.some(entry => entry.status === "intent" || entry.status === "uncertain");
  const coolingActors = new Set(canSkipCoolingActors ? snapshot.entries.filter(entry =>
    (entry.status === "succeeded" || entry.status === "rejected") && entry.completedAt > now - DAY_MS).map(entry => entry.targetUsername) : []);
  const skipped: { username: string; reason: string }[] = [];
  const pending: ReactionCard[] = [];
  const dedicated = ports.incomingCommentOwner === "dedicated";
  // Durable, cooling and stale events are removed before the verification budget, so repeated cards cannot hide newer ones.
  for (const card of items) {
    if ((dedicated || card.kind !== "reply") && unresolvedTarget(snapshot, { targetUsername: card.actor })) {
      skipped.push({ username: card.actor, reason: "target_pending" }); continue;
    }
    const age = activityCardAge(card.cardAt, now);
    const mayAnswer = !dedicated && card.kind === "reply" &&
      (!answered.has(card.replyPath) || !likedComments.has(card.replyPath));
    if (quarantinedActors.has(card.actor) || people.has(card.actor) && !mayAnswer) skipped.push({ username: card.actor, reason: "duplicate_actor" });
    else if (handled.has(reactionCardKey(card)) && !mayAnswer) skipped.push({ username: card.actor, reason: "duplicate" });
    else if (coolingActors.has(card.actor) && !mayAnswer) skipped.push({ username: card.actor, reason: "author_cooldown" });
    else if (age !== "fresh") skipped.push({ username: card.actor, reason: age === "age" ? "age" : "card_time" });
    else pending.push(card);
  }
  // `limit` bounds actors whose proof passed and whose latest post is read. Failed proofs are bounded only by the raw
  // card list, so unqualified events at the top can never hide qualified ones deeper down.
  const actorSkips = new Map<string, string>(), parentRejected = new Map<string, string>();
  let checked = 0, scans = 0;
  for (const card of pending) {
    if (checked > 0 && ports.now() >= scanUntil) break;
    const actorBudget = scans < options.limit;
    if (!actorBudget && (dedicated || card.kind !== "reply")) continue;
    const earlier = actorSkips.get(card.actor);
    if (earlier !== undefined && (dedicated || card.kind !== "reply")) { skipped.push({ username: card.actor, reason: earlier }); continue; }
    const rejected = card.kind === "like" || card.kind === "repost" ? parentRejected.get(card.parentPath) : undefined;
    if (rejected !== undefined) { skipped.push({ username: card.actor, reason: rejected }); continue; }
    requireExchange(EXCHANGE.read + EXCHANGE.select + settlement(3));
    checked += 1;
    let evidence: ReturnEvidence;
    let incoming: IncomingComment | undefined;
    if (card.kind === "reply") {
      const found = await ports.browser.incomingComment({ commenter: card.actor, replyPath: card.replyPath, cardAt: card.cardAt });
      switch (found.status) {
        case "blocked":
          if (found.reason === "identity_mismatch" || found.reason === "rate_limit" || readFailureScope(found) !== "target")
            return { code: 1, value: found };
          skipped.push({ username: card.actor, reason: found.detail }); continue;
        case "ok": break;
        default: return unreachable(found);
      }
      incoming = found.value;
      const proof: CommenterProof = { ...found.value.evidence, observedAt: ports.now() };
      const admitted = validateCommenterProof(proof, { owner: options.owner, now: ports.now() });
      switch (admitted.status) {
        case "invalid_response": return { code: 1, value: admitted };
        case "skipped": skipped.push({ username: card.actor, reason: admitted.reason }); continue;
        case "eligible": break;
        default: return unreachable(admitted);
      }
      if (proof.commenter !== card.actor || new URL(proof.replyPermalink).pathname !== card.replyPath) {
        return { code: 1, value: { status: "invalid_response" } };
      }
      if (people.has(card.actor)) {
        if (options.expect === undefined) {
          const response = await independentComment(found.value, options, ports);
          if (response !== null) return response;
        }
        skipped.push({ username: card.actor, reason: "duplicate_actor" });
        continue;
      }
      const duplicateReturn = snapshot.entries.some(entry => sameReturn(entry.proof, proof));
      if (duplicateReturn || !actorBudget) {
        if (options.expect === undefined) {
          const response = await independentComment(found.value, options, ports);
          if (response !== null) return response;
        }
        skipped.push({ username: card.actor, reason: duplicateReturn ? "duplicate" : "verification_budget" });
        continue;
      }
      evidence = { proof };
    } else {
      const found = await ports.browser.reactionEvidence(card);
      switch (found.status) {
        case "blocked":
          if (found.reason === "identity_mismatch" || found.reason === "rate_limit" || readFailureScope(found) !== "target")
            return { code: 1, value: found };
          if (card.kind === "like" || card.kind === "repost") parentRejected.set(card.parentPath, found.detail);
          skipped.push({ username: card.actor, reason: found.detail }); continue;
        case "ok": break;
        default: return unreachable(found);
      }
      const reaction: ReactionProof = { ...found.value, observedAt: ports.now() };
      const admitted = validateReactionProof(reaction, { owner: options.owner, now: ports.now() });
      switch (admitted.status) {
        case "invalid_response": return { code: 1, value: admitted };
        case "skipped": skipped.push({ username: card.actor, reason: admitted.reason }); continue;
        case "eligible": break;
        default: return unreachable(admitted);
      }
      if (snapshot.entries.some(entry => sameReaction(entry.reaction, reaction))) {
        skipped.push({ username: card.actor, reason: "duplicate" });
        continue;
      }
      evidence = { reaction };
    }
    scans += 1;
    const outcome = await returnToActor(card.actor, evidence, { ...options, allowAnyInboundPost: true }, ports, collected);
    if ("stop" in outcome) {
      if (ports.incomingCommentOwner !== "dedicated" && incoming !== undefined && validCommentText(incoming.body) &&
        !options.execute && outcome.stop.value.status === "planned") {
        const response = await acknowledgeParticipation(incoming, options, ports);
        return { ...outcome.stop, value: { ...outcome.stop.value, response } };
      }
      if (ports.incomingCommentOwner !== "dedicated" && followed.acknowledgement === "inline" && incoming !== undefined && validCommentText(incoming.body) &&
        outcome.stop.value.status === "recorded" && outcome.stop.value.entry.status === "succeeded") {
        const response = await acknowledgeParticipation(incoming, options, ports);
        return { code: responseCode(response),
          value: { ...outcome.stop.value, response } };
      }
      return outcome.stop;
    }
    if (incoming !== undefined && options.expect === undefined) {
      const response = await independentComment(incoming, options, ports);
      if (response !== null) return response;
    }
    skipped.push({ username: card.actor, reason: outcome.skip });
    if (outcome.skip === "target_pending") scans -= 1;
    actorSkips.set(card.actor, outcome.skip);
  }
  return { code: 0, value: { status: "no_action", checkedPosts: checked, skipped, unavailable: [...prior], collected, ...followerView } };
}

/** Author-post eligibility cannot suppress independently proven effects on the incoming comment itself. */
async function independentComment(comment: IncomingComment, options: { readonly owner: string; readonly execute: boolean },
  ports: BrowserReciprocityPorts): Promise<RunResult | null> {
  if (ports.incomingCommentOwner === "dedicated") return null;
  const response = await acknowledgeParticipation(comment, options, ports);
  switch (response.status) {
    case "reply_duplicate": case "reply_already_handled": case "reply_not_requested": case "reply_duplicate_text": break;
    case "reply_planned": case "reply_recorded": case "reply_busy": case "unresolved": case "clock_rollback":
      return { code: responseCode(response), value: response };
    default: return unreachable(response);
  }
  const like = await likeIncomingComment(comment, options, ports);
  switch (like.status) {
    case "comment_like_duplicate": return null;
    case "comment_like_planned": case "clock_rollback": return { code: 0, value: like };
    case "comment_like_recorded": return { code: like.like.status === "succeeded" ? 0 : 1, value: like };
    case "comment_like_unsupported": case "comment_like_busy": case "unresolved": return { code: 1, value: like };
    default: return unreachable(like);
  }
}

function responseCode(response: AcknowledgementResult): 0 | 1 {
  switch (response.status) {
    case "reply_busy": case "unresolved": return 1;
    case "reply_recorded": return response.acknowledgement.status === "succeeded" ? 0 : 1;
    case "reply_not_requested": case "reply_planned": case "reply_duplicate": case "reply_already_handled":
    case "reply_duplicate_text": case "clock_rollback": return 0;
    default: return unreachable(response);
  }
}
