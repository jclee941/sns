import { confirmFinalComment } from "./comment-confirmation";
import { EXCHANGE, ExchangeDeadline, exchangeActive, exchangeRemaining, exchangeStage, invitationScan, requireExchange, settlement } from "./exchange-budget";
import { resumableInbound, resumeInbound } from "./inbound-recovery";
import { assertNativeAvailable } from "./native-history";
import type { ReciprocityResult } from "./reciprocity";
import type { BrowserReciprocityPorts } from "./reciprocity-browser";
import { createDiscoveryReconciliationBudget, resumableCommentFirst, resumeCommentFirst } from "./reciprocity-browser";
import { INVITATION_SETTLEMENT_MARGIN_MS, runBrowserReciprocity, runInvitationFirst } from "./reciprocity-browser-discovery";
import { owedReturnCards, runCommenterReturns, runFollowerOnly, runFollowerReturns, runOwedReturns, runReactorPhase, runReactorReturns } from "./reciprocity-browser-returns";
import { pendingResult, settled, unreachable, type AllInteractionsOptions, type RunResult, type RunValue } from "./reciprocity-browser-run-shared";
import { unresolvedRecords } from "./reciprocity-journal";
import type { ReciprocityJournal } from "./reciprocity-journal";

export {
  INVITATION_SETTLEMENT_MARGIN_MS,
  owedReturnCards,
  runBrowserReciprocity,
  runCommenterReturns,
  runFollowerOnly,
  runInvitationFirst,
  runOwedReturns,
  runReactorReturns,
};

/** Starting discovery later than this into one locked run could carry the run past its Kubernetes deadline. */
const INVITATION_START_BUDGET_MS = 8 * 60_000;
/** The read-only receipt re-confirmation may spend at most 1/N of the run's remaining window, so follow-backs, inbound
 * returns and discovery still run (2026-11-27..29: 165 of 166 exchange runs ended there at the deadline). */
const CONFIRMATION_SHARE = 3;

type ExchangePhase = "followers" | "reactors" | "invitations";
const EXCHANGE_PHASES = ["followers", "reactors", "invitations"] as const;

/** The most recent terminal receipt determines the next turn. At equal timestamps, counts at that timestamp break ties,
 * then the later phase wins; this preserves round-robin progress even with a clock of millisecond precision. */
function exchangeOrder(journal: ReciprocityJournal, dedicatedComments = false): readonly ExchangePhase[] {
  const receipts: { readonly phase: ExchangePhase; readonly completedAt: number }[] = [];
  for (const entry of journal.entries) {
    if (entry.status === "succeeded" || entry.status === "rejected") {
      receipts.push({ phase: entry.source === "inbound" ? "reactors" : "invitations", completedAt: entry.completedAt });
    }
  }
  for (const entry of journal.followReturns ?? []) {
    if (entry.status === "succeeded" || entry.status === "rejected") receipts.push({ phase: "followers", completedAt: entry.completedAt });
  }
  if (!dedicatedComments) {
    for (const entry of journal.acknowledgements ?? []) {
      if (entry.status === "succeeded" || entry.status === "rejected") receipts.push({ phase: "reactors", completedAt: entry.completedAt });
    }
    for (const entry of journal.commentLikes ?? []) {
      if (entry.status === "succeeded" || entry.status === "rejected") receipts.push({ phase: "reactors", completedAt: entry.completedAt });
    }
  }
  if (receipts.length === 0) return EXCHANGE_PHASES;
  const latest = receipts.reduce((time, receipt) => Math.max(time, receipt.completedAt), 0);
  const counts: Record<ExchangePhase, number> = { followers: 0, reactors: 0, invitations: 0 };
  for (const receipt of receipts) if (receipt.completedAt === latest) counts[receipt.phase] += 1;
  const previous = EXCHANGE_PHASES.reduce<ExchangePhase>((best, phase) => counts[phase] >= counts[best] ? phase : best, "followers");
  const start = (EXCHANGE_PHASES.indexOf(previous) + 1) % EXCHANGE_PHASES.length;
  return [...EXCHANGE_PHASES.slice(start), ...EXCHANGE_PHASES.slice(0, start)];
}

/** Resume uncertain comment-first work first, then rotate terminal-receipt turns across the three independent phases.
 * Empty phases fall through; an unavailable phase is not an empty observation. At most one exchange is reserved. */
export async function runAllInteractions(options: AllInteractionsOptions, ports: BrowserReciprocityPorts): Promise<RunResult> {
  try { return await rotateInteractions(options, ports); }
  catch (error) {
    if (!(error instanceof ExchangeDeadline)) throw error;
    return pendingResult({ code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [],
      stopReason: "deadline" } }, ports);
  }
}

async function rotateInteractions(options: AllInteractionsOptions, ports: BrowserReciprocityPorts): Promise<RunResult> {
  const reconciliationBudget = ports.reconciliationBudget ?? createDiscoveryReconciliationBudget();
  const startedAt = ports.now();
  const canStart = () => !options.execute || options.admissionDeadlineAt === undefined || ports.now() < options.admissionDeadlineAt;
  const initial = await ports.store.read();
  if (ports.now() < initial.updatedAt) return { code: 0, value: { status: "clock_rollback", retryAt: initial.updatedAt } };
  assertNativeAvailable(initial, ports.now(), "web");
  if (options.execute) {
    let confirmed: ReciprocityResult | null = null;
    try {
      confirmed = await exchangeStage(exchangeRemaining() / CONFIRMATION_SHARE, () => confirmFinalComment({ ...ports, owner: options.owner }));
    } catch (error) {
      // Only the confirmation share ran out (the record in flight backed off); the run's own deadline still stops here.
      if (!(error instanceof ExchangeDeadline) || exchangeRemaining() <= 0) throw error;
    }
    if (confirmed !== null) return pendingResult(settled(confirmed), ports);
    const isolated = new Set((await ports.store.recoverySkips.read()).filter(row => row.retryAt === null).map(row => row.key));
    for (const open of unresolvedRecords(initial)) {
      const canCommentFirst = resumableCommentFirst(open, { journal: initial, now: ports.now(), isolated, budget: reconciliationBudget });
      if (resumableInbound(open) || canCommentFirst)
        requireExchange(2 * EXCHANGE.read + settlement(3));
      const resumed = resumableInbound(open) ? await resumeInbound({ ...ports, owner: options.owner }, open) :
        canCommentFirst ? await resumeCommentFirst({ ...ports, owner: options.owner, reconciliationBudget }, open) : null;
      if (resumed !== null && resumed.status !== "unresolved") return pendingResult(settled(resumed), ports);
    }
  }
  const snapshot = await ports.store.read();
  if (ports.now() < snapshot.updatedAt) return { code: 0, value: { status: "clock_rollback", retryAt: snapshot.updatedAt } };
  requireExchange(EXCHANGE.read);
  const identity = await ports.browser.identity();
  if (identity.status === "blocked") return { code: 1, value: identity };
  if (identity.value.toLowerCase() !== options.owner.toLowerCase()) {
    return { code: 1, value: { status: "blocked", reason: "identity_mismatch", detail: "account_changed" } };
  }
  if (ports.browser.followers === undefined || ports.browser.planFollowBack === undefined || ports.browser.followBack === undefined) {
    return pendingResult({ code: 1, value: { status: "no_action", checkedPosts: 0, skipped: [],
      unavailable: [{ source: "followers", detail: "follow_back_unsupported" }] } }, ports);
  }

  // A positive incoming participant with a confirmed reply is returned before every rotation turn.
  if (!canStart()) return pendingResult({ code: 0, value: { status: "no_action", checkedPosts: 0, skipped: [], unavailable: [],
    stopReason: "deadline" } }, ports);
  const owed = await runOwedReturns(options, ports);
  if (owed.value.status !== "no_action") return owed;
  let quiet: Extract<RunValue, { status: "no_action" }> = { status: "no_action", checkedPosts: owed.value.checkedPosts,
    skipped: owed.value.skipped, unavailable: owed.value.unavailable };
  for (const phase of exchangeOrder(snapshot, ports.incomingCommentOwner === "dedicated")) {
    if (!canStart()) return pendingResult({ code: 0, value: { ...quiet, stopReason: "deadline" } }, ports);
    let result: RunResult;
    switch (phase) {
      case "followers": {
        requireExchange(EXCHANGE.read + settlement(1));
        const followed = await runFollowerReturns(options, ports, true);
        if ("stop" in followed) return pendingResult(followed.stop, ports);
        quiet = { ...quiet, unavailable: [...quiet.unavailable, ...followed.unavailable],
          ...(followed.followers === undefined ? {} : { followers: followed.followers }) };
        if (followed.unavailable.length > 0) return pendingResult({ code: 1, value: quiet }, ports);
        continue;
      }
      case "invitations":
        if (!options.invitations ||
          (exchangeActive() ? exchangeRemaining() < invitationScan : ports.now() - startedAt >= INVITATION_START_BUDGET_MS)) {
          quiet = { ...quiet, unavailable: [...quiet.unavailable,
            { source: "invitation_first", detail: options.invitations ? "time_budget" : "not_enabled" }] };
          continue;
        }
        requireExchange(invitationScan);
        result = await runInvitationFirst(options, { ...ports, reconciliationBudget }, false);
        break;
      case "reactors":
        requireExchange(2 * EXCHANGE.read + EXCHANGE.select + settlement(3));
        result = await runReactorPhase(options, ports, { unavailable: [], acknowledgement: "deferred" });
        break;
      default: return unreachable(phase);
    }
    if (result.value.status === "deferred" && result.value.reason === "target_pending")
      result = { ...result, value: { ...result.value, status: "no_action" } };
    if (result.value.status !== "no_action") return pendingResult(result, ports);
    quiet = { ...quiet, ...result.value, checkedPosts: quiet.checkedPosts + result.value.checkedPosts,
      skipped: [...quiet.skipped, ...result.value.skipped], unavailable: [...quiet.unavailable, ...result.value.unavailable],
      ...(phase === "invitations" ? { invitations: { checkedPosts: result.value.checkedPosts } } : {}) };
    if (result.code === 1) return pendingResult({ code: 1, value: quiet }, ports);
  }
  return pendingResult({ code: 0, value: quiet }, ports);
}
