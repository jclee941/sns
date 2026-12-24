import { isDeepStrictEqual } from "node:util";
import type { WebAccount } from "../integrations/threads-session";
import { ExchangeDeadline } from "./exchange-budget";
import type { FollowReturnEntry } from "./follow-returns-state";
import type { NativeApiOptions } from "./native-api-types";
import { RECOVERY_ISOLATE_AFTER, recoverySkipKey, updateRecoverySkips, type ReciprocityStore } from "./reciprocity-journal";
import { FOLLOW_RECOVERY_BACKOFF } from "./follow-return-recovery-state";
import { readFailureScope, scopedReadFailure, type BrowserResult, type ThreadsBrowser } from "./browser";

type UncertainFollow = Extract<FollowReturnEntry, { readonly status: "uncertain" }>;
type FollowRecoveryReader = Pick<ThreadsBrowser, "identity" | "relationship" | "close"> &
  Required<Pick<ThreadsBrowser, "planFollowBack">>;

/** Read only: use the exact profile's outgoing relationship, not current eligibility to follow a follower back.
 * Only `already` or `requested` proves the earlier outgoing follow. An exact ready read leaves the target pending,
 * without replay or reset. Failed profile reads defer only this attempt with durable backoff;
 * a target-scoped failure after the last backoff isolates the recovery read, not the journal record.
 * provider waits and account identity failures remain run-level stops. */
export async function reconcileNativeFollowReturn(input: {
  readonly expected: UncertainFollow; readonly account: WebAccount;
}, ports: {
  readonly store: ReciprocityStore; readonly now: () => number;
  readonly nativeApi: (options: NativeApiOptions) => Promise<FollowRecoveryReader>; readonly options: NativeApiOptions;
}): Promise<object> {
  const { expected, account } = input;
  const same = (journal: Awaited<ReturnType<ReciprocityStore["read"]>>) => {
    return journal.followReturns?.find(follow => follow.targetId === expected.targetId &&
      follow.attemptedAt === expected.attemptedAt && isDeepStrictEqual(follow, expected));
  };
  if (!await ports.store.lock()) return { status: "busy" };
  let native: FollowRecoveryReader | undefined;
  try {
    const journal = await ports.store.read();
    if (same(journal) === undefined) return { status: "not_found" };
    const key = recoverySkipKey(expected), skips = await ports.store.recoverySkips.read();
    if (skips.some(row => row.key === key && row.retryAt === null))
      return { status: "deferred", reason: "recovery_isolated", followReturn: expected };
    const observedAt = ports.now();
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt < journal.updatedAt)
      return { status: "clock_rollback", retryAt: journal.updatedAt };
    const deferrals = await ports.store.followReturnRecovery.read();
    const prior = deferrals.find(row => row.targetId === expected.targetId && row.attemptedAt === expected.attemptedAt);
    if (prior && observedAt < prior.failedAt) return { status: "clock_rollback", retryAt: prior.failedAt };
    if (prior && observedAt < prior.retryAt)
      return { status: "deferred", reason: "recovery_backoff", retryAt: prior.retryAt, followReturn: expected };
    native = await ports.nativeApi(ports.options);
    const identity = await native.identity();
    if (identity.status === "blocked") return identity;
    if (identity.value !== account.username)
      return { status: "blocked", reason: "identity_mismatch", detail: "follow_return_owner" };
    let found: BrowserResult<"ready" | "already" | "requested">;
    try {
      const target = { id: expected.targetId, username: expected.targetUsername };
      if (native.relationship === undefined) {
        found = await native.planFollowBack(target);
      } else {
        const read = await native.relationship(target);
        if (read.status === "blocked") found = read;
        else {
          const seen = read.value, relation = seen.relation;
          if (seen.ownerId !== account.webId || seen.ownerUsername !== account.username)
            return { status: "blocked", reason: "identity_mismatch", detail: "follow_return_owner" };
          found = seen.targetId !== target.id || seen.targetUsername !== target.username ||
            relation.following && relation.outgoingRequest
            ? scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "follow_return_target" }, "target")
            : { status: "ok", value: relation.following ? "already" : relation.outgoingRequest ? "requested" : "ready" };
        }
      }
    }
    catch (error) {
      if (error instanceof ExchangeDeadline || ports.options.signal?.aborted) throw error;
      found = { status: "blocked", reason: "browser_error", detail: "follow_return_recovery_read_failed" };
    }
    if (found.status === "blocked" && found.reason !== "missing_data" && found.reason !== "browser_error") return found;
    const completedAt = ports.now();
    if (!Number.isSafeInteger(completedAt) || completedAt <= 0 || completedAt < observedAt)
      return { status: "clock_rollback", retryAt: journal.updatedAt };
    const current = await ports.store.read();
    if (same(current) === undefined) return { status: "not_found" };
    if (completedAt < current.updatedAt) return { status: "clock_rollback", retryAt: current.updatedAt };
    const remaining = deferrals.filter(row => !(row.targetId === expected.targetId && row.attemptedAt === expected.attemptedAt) &&
      current.followReturns?.some(follow => follow.status === "uncertain" &&
        follow.targetId === row.targetId && follow.attemptedAt === row.attemptedAt));
    if (found.status === "blocked") {
      if (prior?.failures === FOLLOW_RECOVERY_BACKOFF.length && readFailureScope(found) !== "instance" &&
        (found.reason === "missing_data" || readFailureScope(found) === "target")) {
        await ports.store.recoverySkips.save(updateRecoverySkips(skips,
          { key, failedAt: completedAt, failures: RECOVERY_ISOLATE_AFTER, retryAt: null }));
        console.error(JSON.stringify({ event: "follow_return_recovery_isolated", record: key,
          reason: found.reason, detail: found.detail, failures: RECOVERY_ISOLATE_AFTER }));
        return { status: "deferred", reason: "recovery_isolated", followReturn: expected };
      }
      const failures = Math.min(FOLLOW_RECOVERY_BACKOFF.length, (prior?.failures ?? 0) + 1);
      const retryAt = completedAt + FOLLOW_RECOVERY_BACKOFF[failures - 1]!;
      await ports.store.followReturnRecovery.save([...remaining, {
        targetId: expected.targetId, attemptedAt: expected.attemptedAt, failedAt: completedAt, failures, retryAt,
      }].slice(-1000));
      console.error(JSON.stringify({ event: "follow_return_recovery_deferred",
        targetId: expected.targetId, targetUsername: expected.targetUsername, attemptedAt: expected.attemptedAt,
        reason: found.reason, detail: found.detail, failures, retryAt }));
      return { status: "deferred", reason: "recovery_read_unavailable", retryAt, followReturn: expected };
    }
    if (prior) await ports.store.followReturnRecovery.save(remaining);
    if (found.value === "ready") {
      return { status: "deferred", reason: "target_pending", followReturn: expected };
    }
    const resolved: FollowReturnEntry = { ...expected, status: "succeeded", action: found.value, completedAt };
    await ports.store.save({ ...current, updatedAt: completedAt,
      followReturns: (current.followReturns ?? []).map(follow => isDeepStrictEqual(follow, expected) ? resolved : follow) });
    return { status: "recorded", followReturn: resolved };
  } finally {
    try { await native?.close(); } finally { await ports.store.unlock(); }
  }
}
