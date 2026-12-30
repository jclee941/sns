import type { ThreadsBrowser } from "./browser";
import { readFailureScope } from "./browser";
import { evaluateUnfollow, type ReciprocityStore } from "./reciprocity-journal";
import { nativeProviderHolds } from "./native-history";
import { relationshipProof, sameRelationship, type UnfollowEntry } from "./unfollow-state";
import { MAX_UNFOLLOW_CHECKS_PER_RUN, MAX_UNFOLLOW_PROBE_MS, UNFOLLOW_EFFECT_MARGIN_MS, UNFOLLOW_LIMITS,
  UNFOLLOW_SETTLEMENT_MARGIN_MS } from "./unfollow-planning";
import { observeBackDelete } from "./back-delete";
import { rankUnfollows, type IncomingInteraction } from "./unfollow-policy";
import type { FollowerSnapshot } from "./follower-snapshot";
import { indexUnfollowSkips, isRememberedUnfollowSkip, rememberUnfollowSkip, type UnfollowSkipReason } from "./unfollow-skips";

const UNFOLLOW_LOCK_STEP_MS = 250;
export const UNFOLLOW_LOCK_WAIT_MS = 10_000;

/** Bounded account-lock wait so short concurrent draft writes (`normal-drafts`) do not discard follower scans or unfollow passes. */
export async function lockAccountWithin(
  store: Pick<ReciprocityStore, "lock">,
  options: {
    readonly waitMs?: number;
    readonly stepMs?: number;
    readonly now: () => number;
    readonly deadlineAt?: number;
    readonly marginMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const waitMs = options.waitMs !== undefined && Number.isFinite(options.waitMs) && options.waitMs > 0 ? options.waitMs : 0;
  const stepMs = options.stepMs !== undefined && Number.isFinite(options.stepMs) && options.stepMs > 0 ? options.stepMs : UNFOLLOW_LOCK_STEP_MS;
  const sleep = options.sleep ?? (async (ms: number) => { await Bun.sleep(ms); });
  const deadlineLimit = options.deadlineAt !== undefined
    ? options.deadlineAt - (options.marginMs ?? UNFOLLOW_SETTLEMENT_MARGIN_MS)
    : Infinity;
  const startedAt = options.now();
  let waited = 0;
  for (;;) {
    if (await store.lock()) return true;
    const now = options.now();
    const remaining = Math.min(waitMs - waited, startedAt + waitMs - now, deadlineLimit - now);
    if (remaining <= 0) return false;
    const pause = Math.min(stepMs, remaining);
    await sleep(pause);
    waited += pause;
  }
}

export type UnfollowRun = {
  readonly status: "no_action" | "recorded" | "blocked" | "uncertain";
  readonly attempted: number; readonly done: number; readonly reason?: string;
  readonly skipped?: readonly { readonly targetId: string; readonly targetUsername: string;
    readonly reason: string; readonly detail: string }[];
};
/** The scheduler already holds publish flock. The store lock covers selection, reservation,
 * dispatch and readback. The journal reserves before the adapter is allowed to write. */
export async function runStaleUnfollows(input: {
  readonly persona: "eunji" | "jieun"; readonly ownerId: string; readonly ownerUsername: string;
}, ports: {
  readonly store: ReciprocityStore; readonly browser: Pick<ThreadsBrowser, "relationship" | "unfollow">;
  readonly now: () => number; readonly holdUntil: () => Promise<number>;
  readonly inbox?: readonly IncomingInteraction[];
  readonly allowBackDelete?: boolean;
  readonly snapshot?: FollowerSnapshot;
  /** Inherited followers job deadline (`SNS_FOLLOWERS_DEADLINE_AT`): stop probing or reserving before SIGTERM. */
  readonly deadlineAt?: number;
  /** Optional probe wall-clock cap (defaults to `MAX_UNFOLLOW_PROBE_MS`, tighter on fast ticks). */
  readonly probeBudgetMs?: number;
  /** Bounded wait for transient account-lock contention (e.g. concurrent `normal-drafts` write). Defaults to 0. */
  readonly lockWaitMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}): Promise<UnfollowRun> {
  let attempted = 0, done = 0;
  const skipped: NonNullable<UnfollowRun["skipped"]>[number][] = [];
  const result = (status: UnfollowRun["status"], reason?: string): UnfollowRun =>
    ({ status, attempted, done, ...(reason === undefined ? {} : { reason }),
      ...(skipped.length ? { skipped } : {}) });
  if (input.persona !== "eunji") return result("no_action");
  if (!ports.browser.relationship || !ports.browser.unfollow) return result("blocked", "unfollow_unsupported");
  if (ports.deadlineAt !== undefined && ports.now() + UNFOLLOW_SETTLEMENT_MARGIN_MS >= ports.deadlineAt)
    return result("no_action");
  if (!await lockAccountWithin(ports.store, {
    waitMs: ports.lockWaitMs, now: ports.now, deadlineAt: ports.deadlineAt,
    marginMs: UNFOLLOW_SETTLEMENT_MARGIN_MS, sleep: ports.sleep,
  })) return result("blocked", "account_busy");
  try {
    let journal = await ports.store.read();
    const hold = async () => {
      const native = nativeProviderHolds(journal, { web: 0, graph: 0 });
      return Math.max(await ports.holdUntil(), native.web, native.graph);
    };
    if (await hold() > ports.now()) return result("blocked", "provider_wait");
    if ((journal.unfollows?.filter(e => e.attemptedAt > ports.now() - UNFOLLOW_LIMITS.minimumAge).length ?? 0) >= UNFOLLOW_LIMITS.daily)
      return result("no_action", "daily_cap");
    const previous = journal.unfollows?.at(-1);
    if (previous && ports.now() < previous.attemptedAt + UNFOLLOW_LIMITS.minimumSpacing)
      return result("no_action", "minimum_spacing");
    let skipMemory = await ports.store.unfollowSkips?.read() ?? [];
    let skipIndex = indexUnfollowSkips(skipMemory);
    const rememberSkip = async (targetId: string, reason: UnfollowSkipReason, at: number) => {
      if (!ports.store.unfollowSkips) return;
      skipMemory = rememberUnfollowSkip(skipMemory, targetId, reason, at);
      skipIndex = indexUnfollowSkips(skipMemory);
      await ports.store.unfollowSkips.save(skipMemory);
    };
    const snapshot = ports.snapshot ?? await ports.store.followerSnapshot?.read();
    const candidates = rankUnfollows(journal, { ...input, now: ports.now(), holdUntil: await hold(), snapshot },
      await ports.store.accountQuality?.read() ?? [], ports.inbox ?? []);
    const probeBudgetMs = ports.probeBudgetMs !== undefined && Number.isFinite(ports.probeBudgetMs) && ports.probeBudgetMs > 0
      ? Math.min(ports.probeBudgetMs, MAX_UNFOLLOW_PROBE_MS) : MAX_UNFOLLOW_PROBE_MS;
    let checks = 0, probeElapsedMs = 0;
    for (const ranked of candidates) {
      const target = ranked.target;
      const backDelete = "origin" in target && target.origin === "back-delete";
      if (backDelete && ports.allowBackDelete === false) continue;
      if (isRememberedUnfollowSkip(skipIndex, target.id, ports.now(), backDelete ? ["profile_unavailable", "handle_changed"] : undefined)) continue;
      const firstCheck = backDelete && ranked.reasons.includes("first_relationship_confirmation_required") &&
        ranked.reasons.every(reason => ["first_relationship_confirmation_required", "disappearance_grace"].includes(reason));
      if (!ranked.ready && !firstCheck) continue;
      if (attempted >= UNFOLLOW_LIMITS.perRun) break;
      if (await hold() > ports.now()) return result("blocked", "provider_wait");
      if ((journal.unfollows?.filter(e => e.attemptedAt > ports.now() - UNFOLLOW_LIMITS.minimumAge).length ?? 0) >= UNFOLLOW_LIMITS.daily)
        return result(attempted ? "recorded" : "no_action", "daily_cap");
      const latest = journal.unfollows?.at(-1);
      if (latest && ports.now() < latest.attemptedAt + UNFOLLOW_LIMITS.minimumSpacing)
        return result(attempted ? "recorded" : "no_action", "minimum_spacing");
      if (checks >= MAX_UNFOLLOW_CHECKS_PER_RUN || (checks > 0 && probeElapsedMs >= probeBudgetMs)) break;
      if (ports.deadlineAt !== undefined && ports.now() + UNFOLLOW_SETTLEMENT_MARGIN_MS >= ports.deadlineAt) break;
      checks++;
      const since = ports.now();
      let fresh: Awaited<ReturnType<NonNullable<ThreadsBrowser["relationship"]>>>;
      try { fresh = await ports.browser.relationship(target); }
      catch { return result("blocked", "relationship_unavailable"); }
      probeElapsedMs += Math.max(0, ports.now() - since);
      if (fresh.status !== "ok") {
        // A provider refusal of this one profile (2026-11-29: 1675030 on a single target) is that target's failure,
        // as in admission; provider stops, identity and rate limits arrive instance-scoped or with their own reason.
        if (readFailureScope(fresh) === "target" && fresh.retryAt === undefined && (fresh.reason === "missing_data" ||
          fresh.reason === "browser_error" && fresh.detail === "native_read_provider_rejected")) {
          skipped.push({ targetId: target.id, targetUsername: target.username, reason: fresh.reason, detail: fresh.detail });
          await rememberSkip(target.id, "profile_unavailable", ports.now());
          continue;
        }
        return result("blocked", fresh.reason);
      }
      const proof = fresh.value, now = ports.now();
      if (!relationshipProof(proof) || proof.ownerId !== input.ownerId || proof.ownerUsername !== input.ownerUsername ||
        proof.targetId !== target.id || proof.observedAt < since || proof.observedAt > now) continue;
      if (proof.targetUsername !== target.username) {
        await rememberSkip(target.id, "handle_changed", now);
        continue;
      }
      if (await hold() > ports.now()) return result("blocked", "provider_wait");
      let firstMissing: typeof proof | undefined;
      if (backDelete) {
        const observed = observeBackDelete(journal, target, proof, now);
        if (observed.journal !== journal) { await ports.store.save(observed.journal); journal = observed.journal; }
        firstMissing = observed.firstMissing;
        if (!firstMissing) continue;
      }
      if (proof.relation.followedBy) {
        if (!backDelete) await rememberSkip(target.id, "followed_back", now);
        continue;
      }
      if (!proof.relation.following || proof.relation.outgoingRequest) {
        if (!backDelete) await rememberSkip(target.id, "not_following", now);
        continue;
      }
      if (ports.deadlineAt !== undefined && ports.now() + UNFOLLOW_EFFECT_MARGIN_MS >= ports.deadlineAt) break;
      const origin = backDelete ? undefined : journal.entries.find(e => e.targetWebId === target.id && e.targetUsername === target.username &&
        e.completedAt === target.followedAt && e.source === "discovery" && e.actions.follow === "done")!;
      const plan = backDelete && firstMissing
        ? evaluateUnfollow(journal, { ...target, firstMissing, accountId: journal.accountId, targetId: target.id,
            targetUsername: target.username, proof, now: ports.now() })
        : evaluateUnfollow(journal, { accountId: journal.accountId, targetId: target.id, targetUsername: target.username,
            originPostId: origin!.postId, originAttemptedAt: origin!.attemptedAt, followedAt: target.followedAt, proof, now: ports.now() });
      if (plan.status !== "planned") continue;
      await ports.store.save(plan.journal);
      journal = plan.journal;
      attempted++;
      let outcome: Awaited<ReturnType<NonNullable<ThreadsBrowser["unfollow"]>>>;
      try { outcome = await ports.browser.unfollow(target); }
      catch { outcome = { status: "uncertain" }; }
      const completedAt = ports.now();
      let receipt: UnfollowEntry = { ...plan.unfollow, status: "uncertain" };
      if (outcome.status === "done" && relationshipProof(outcome.proof) && sameRelationship(proof, outcome.proof) &&
        !outcome.proof.relation.following && !outcome.proof.relation.outgoingRequest &&
        outcome.proof.observedAt >= plan.unfollow.attemptedAt && outcome.proof.observedAt <= completedAt)
        receipt = { ...plan.unfollow, status: "succeeded", completedAt, confirmation: outcome.proof };
      else if (outcome.status === "blocked") receipt = { ...plan.unfollow, status: "rejected", completedAt };
      journal = { ...journal, updatedAt: completedAt,
        unfollows: journal.unfollows!.map(e => e === plan.unfollow ? receipt : e) };
      await ports.store.save(journal);
      if (receipt.status === "succeeded") done++;
      else return result(receipt.status === "uncertain" ? "uncertain" : "blocked",
        outcome.status === "blocked" ? outcome.reason : "unfollow_unconfirmed");
    }
    return result(attempted ? "recorded" : "no_action");
  } finally { await ports.store.unlock(); }
}
