import type { RepostResult, ThreadsEngagement } from "./engagement";
import type { BrowserBlocked, BrowserCandidate, ThreadsBrowser } from "./browser";
import { scopedReadFailure } from "./browser";
import { pendingIdentityJournal } from "./reciprocity-browser";
import { evaluateReciprocity, ReciprocityStateError, unresolvedRecords } from "./reciprocity-journal";
import type { ReciprocityEntry, ReciprocityPlan, ReciprocitySource, ReciprocityStore } from "./reciprocity-journal";
import { accountQuality } from "./account-quality";

export type ReciprocityTarget = BrowserCandidate & { readonly source: ReciprocitySource };
type Intent = Extract<ReciprocityEntry, { readonly status: "intent" }>;
type StoredOutcome = Exclude<ReciprocityEntry, Intent>;
export type ReciprocityCause = BrowserBlocked | Exclude<RepostResult, { readonly status: "reposted" }> |
  { readonly status: "uncertain"; readonly reason: "browser_confirmation" };
type Recorded = {
  readonly status: "recorded";
  readonly entry: StoredOutcome;
  readonly outcome?: ReciprocityCause;
  readonly repostId?: string;
};
export type ReciprocityAdmission = ReciprocityPlan |
  { readonly status: "blocked"; readonly stage: "preflight"; readonly outcome: ReciprocityCause };
export type ReciprocityResult = Exclude<ReciprocityAdmission, { readonly status: "planned" }> | Recorded;
export interface ReciprocityPorts {
  readonly browser: ThreadsBrowser;
  readonly reposts: ThreadsEngagement;
  readonly store: ReciprocityStore;
  readonly now: () => number;
}
function unreachable(value: never): never { throw new TypeError(`Unexpected reciprocity state: ${typeof value}`); }

/** Read-only admission. Execution repeats it while holding the account lock. */
export async function planReciprocity(target: ReciprocityTarget, ports: ReciprocityPorts, persistIdentity = false): Promise<ReciprocityAdmission> {
  const journal = await ports.store.read();
  if (journal.accountId !== ports.reposts.accountId) throw new ReciprocityStateError("account_mismatch");
  const input = {
    accountId: ports.reposts.accountId, source: target.source, targetUsername: target.username, postId: target.id,
    ...(target.webActorId === undefined ? {} : { targetWebId: target.webActorId }),
  };
  let plan = evaluateReciprocity(journal, { ...input, now: ports.now() });
  if (plan.status === "planned" && unresolvedRecords(journal).length > 0) {
    if (target.webActorId === undefined) return { status: "blocked", stage: "preflight",
      outcome: scopedReadFailure({ status: "blocked", reason: "missing_data",
        detail: "pending_actor_identity_unavailable" }, "target") };
    const identified = await pendingIdentityJournal(journal, ports, persistIdentity);
    if (identified.status === "blocked") return { status: "blocked", stage: "preflight", outcome: identified };
    plan = evaluateReciprocity(identified.value, { ...input, now: ports.now() });
  }
  switch (plan.status) {
    case "duplicate": case "unresolved": case "author_cooldown": case "clock_rollback": case "quota": return plan;
    case "planned": break;
    default: return unreachable(plan);
  }
  const quality = await accountQuality(ports, target, [target]);
  if (quality.status === "blocked") return { status: "blocked", stage: "preflight", outcome: quality };
  if (quality.value.verdict === "likely_automated") return { status: "blocked", stage: "preflight",
    outcome: scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "account_quality_automated" }, "target") };
  const repostPlan = await ports.reposts.planRepost(target.id);
  if (repostPlan.status !== "planned") return { status: "blocked", stage: "preflight", outcome: repostPlan };
  const controls = await ports.browser.plan(target);
  return controls.status === "blocked" ? { status: "blocked", stage: "preflight", outcome: controls } : plan;
}

/** One reserved bundle only. A crash or uncertain receipt remains durably unresolved. */
export async function executeReciprocity(target: ReciprocityTarget, ports: ReciprocityPorts): Promise<ReciprocityResult> {
  const { browser, reposts, store, now } = ports;
  if (!(await store.lock())) {
    return { status: "blocked", stage: "preflight", outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
  }
  try {
    const plan = await planReciprocity(target, ports, true);
    switch (plan.status) {
      case "duplicate": case "unresolved": case "author_cooldown": case "clock_rollback": case "quota": case "blocked": return plan;
      case "planned": break;
      default: return unreachable(plan);
    }
    await store.save(plan.journal);
    let journal = plan.journal;
    let intent: Intent = plan.entry;
    const time = () => Math.max(journal.updatedAt, now());
    const save = async (entry: ReciprocityEntry): Promise<void> => {
      const next = { ...journal, updatedAt: time(), entries: [...journal.entries.slice(0, -1), entry] };
      await store.save(next);
      journal = next;
    };
    const step = async (action: "follow" | "like"): Promise<
      { readonly status: "step"; readonly value: "done" | "already" } | Recorded
    > => {
      const result = await browser[action](target);
      switch (result.status) {
        case "requested": {
          if (action !== "follow") throw new ReciprocityStateError("invalid_input");
          const entry: StoredOutcome = intent.source === "discovery"
            ? { ...intent, source: "discovery", status: "requested", completedAt: time(),
              actions: { follow: "requested", like: "pending", repost: "pending" } }
            : { ...intent, status: "uncertain", actions: { ...intent.actions, follow: "uncertain" } };
          await save(entry);
          return { status: "recorded", entry };
        }
        case "done": case "already":
          intent = { ...intent, actions: { ...intent.actions, [action]: result.status } };
          await save(intent);
          return { status: "step", value: result.status };
        case "blocked": {
          const entry: StoredOutcome = { ...intent, status: "rejected", completedAt: time() };
          await save(entry);
          return { status: "recorded", entry, outcome: result };
        }
        case "uncertain": {
          const entry: StoredOutcome = { ...intent, status: "uncertain", actions: { ...intent.actions, [action]: "uncertain" } };
          await save(entry);
          return { status: "recorded", entry, outcome: { status: "uncertain", reason: "browser_confirmation" } };
        }
        default: return unreachable(result);
      }
    };
    const follow = await step("follow");
    switch (follow.status) {
      case "recorded": return follow;
      case "step": break;
      default: return unreachable(follow);
    }
    const like = await step("like");
    switch (like.status) {
      case "recorded": return like;
      case "step": break;
      default: return unreachable(like);
    }
    const result = await reposts.executeRepost(target.id);
    switch (result.status) {
      case "reposted": {
        const entry: StoredOutcome = { ...intent, status: "succeeded", completedAt: time(),
          actions: { follow: follow.value, like: like.value, repost: "done" } };
        await save(entry);
        return { status: "recorded", entry, repostId: result.repostId };
      }
      case "already_handled":
        switch (result.entry.status) {
          case "succeeded": {
            const entry: StoredOutcome = { ...intent, status: "succeeded", completedAt: time(),
              actions: { follow: follow.value, like: like.value, repost: "already" } };
            await save(entry);
            return { status: "recorded", entry, repostId: result.entry.repostId };
          }
          case "intent": case "uncertain": {
            const entry: StoredOutcome = { ...intent, status: "uncertain",
              actions: { ...intent.actions, repost: "uncertain" } };
            await save(entry);
            return { status: "recorded", entry, outcome: result };
          }
          case "rejected": break;
          default: return unreachable(result.entry);
        }
        break;
      case "uncertain": {
        const entry: StoredOutcome = { ...intent, status: "uncertain", actions: { ...intent.actions, repost: "uncertain" } };
        await save(entry);
        return { status: "recorded", entry, outcome: result };
      }
      case "quota": case "missing_permissions": case "wait": case "api_error":
      case "invalid_response": case "account_mismatch": case "account_restricted": break;
      default: return unreachable(result);
    }
    const entry: StoredOutcome = { ...intent, status: "rejected", completedAt: time() };
    await save(entry);
    return { status: "recorded", entry, outcome: result };
  } finally {
    await store.unlock();
  }
}
