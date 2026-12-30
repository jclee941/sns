import type { BrowserBlocked, BrowserCandidate, BrowserResult, CommenterProof, FollowBackTarget, OriginalPostReader, ReactionProof, ThreadsBrowser } from "./browser";
import { readFailureScope, scopedReadFailure } from "./browser";
import { deferReplyRecovery, replyRecoveryDeferral } from "./comment-confirmation";
import { INBOUND_RECOVERY_BACKOFF, RECOVERY_ISOLATE_AFTER, evaluateFollowReturn, evaluateReciprocity, observeActorIdentity, pendingActorIdentities,
  recoverySkipKey, updateRecoverySkips, ReciprocityStateError, unresolvedRecord, unresolvedRecords, unresolvedTarget } from "./reciprocity-journal";
import { isReciprocityInvitation, validateBrowserReciprocityTarget } from "./reciprocity-source";
import { assertNativeAvailable } from "./native-history";
import type { FollowReturnEntry, FollowReturnPlan, ReciprocityActionState, ReciprocityEntry, ReciprocityJournal,
  ReciprocityOrder, ReciprocityStore } from "./reciprocity-journal";
import type { ReciprocityAdmission, ReciprocityResult, ReciprocityTarget } from "./reciprocity";
import { isDuplicateReply, type writeReciprocityComment } from "../content/writer";
import { replyTextsForDeduplication } from "./reciprocity-comment";
import type { IncomingCommentPorts } from "./incoming-comment-types";
import { accountQuality } from "./account-quality";
import { EXCHANGE, exchangeStage, requireExchange, settlement } from "./exchange-budget";

export interface BrowserReciprocityPorts {
  readonly browser: ThreadsBrowser;
  readonly store: ReciprocityStore;
  readonly now: () => number;
  /** Optional exact-original read; legacy adapters keep the conservative latest-post route. */
  readonly originalPost?: OriginalPostReader;
  /** Verified account username; comment receipts must belong to it. */
  readonly owner?: string;
  /** Verified observer in the web namespace; never the app-scoped account ID. */
  readonly observerWebId?: string;
  /** Read the whole follower list; only unfollow evaluation needs it. Absent means newest pages only. */
  readonly followerDrain?: boolean;
  /** Inherited followers job deadline (`SNS_FOLLOWERS_DEADLINE_AT`): bounds follower scan and follow-back loops before SIGTERM. */
  readonly followersDeadlineAt?: number;
  /** The dedicated follower job reuses this exact complete scan for snapshot diffs. */
  readonly afterFollowerScan?: (scan: import("./browser").FollowerScan, observedAt: number) => Promise<import("./browser").BrowserBlocked | undefined>;
  /** The dedicated incoming worker owns comment likes and replies when selected by the shared operator. */
  readonly incomingCommentOwner?: "dedicated";
  /** Account-bound generation; both ports return text before any new effect reservation. */
  readonly writeComment?: (input: Parameters<typeof writeReciprocityComment>[0]) => Promise<string>;
  readonly writeReply?: IncomingCommentPorts["writeReply"];
  /** Run-scoped counter for discovery-follow reconciliations; isolates concurrent or consecutive runs in one process. */
  readonly reconciliationBudget?: DiscoveryReconciliationBudget;
}
/** A commenter return carries the proof that earned it, a reactor return a reaction proof; legacy targets carry none and the two never combine.
 * A comment-first target reserves its comment before any action. */
export type BrowserReturnTarget = ReciprocityTarget & { readonly order?: ReciprocityOrder;
  /** Require reply admission before reserving a new invitation bundle; never persisted as an ordering marker. */
  readonly commentPlanned?: true;
  /** Discovery may read during a provider wait even if the refusal guard forbids a new follow. */
  readonly alreadyFollowedOnly?: true;
  /** An already engaged discovery actor's new post: admitted only while the fresh plan read shows the follow already in
   * effect, and executed without any follow dispatch (so a follow provider wait cannot hold it). */
  readonly reengage?: true } & (
  | { readonly proof?: CommenterProof; readonly reaction?: undefined }
  | { readonly reaction?: ReactionProof; readonly proof?: undefined });
type Intent = Extract<ReciprocityEntry, { readonly status: "intent" }>;
type Recorded = Extract<ReciprocityResult, { readonly status: "recorded" }>;
function unreachable(value: never): never { throw new TypeError(`Unexpected browser reciprocity result: ${typeof value}`); }

/** An old pending handle cannot distinguish a renamed actor. Resolve only its exact canonical resource.
 * Execution calls this under the existing account lock and persists observations before any new reservation. */
export async function pendingIdentityJournal(journal: ReciprocityJournal,
  ports: BrowserReciprocityPorts, persist: boolean): Promise<BrowserResult<ReciprocityJournal>> {
  assertNativeAvailable(journal, ports.now(), "web");
  if (unresolvedRecords(journal).length === 0) return { status: "ok", value: journal };
  const missing = scopedReadFailure({ status: "blocked", reason: "missing_data",
    detail: "pending_actor_identity_unavailable" } as const, "target");
  for (const entry of pendingActorIdentities(journal)) {
    requireExchange(1);
    let webId: string | undefined;
    if ("postId" in entry) {
      const found = ports.originalPost === undefined ? await ports.browser.latestPost(entry.targetUsername) :
        await ports.originalPost({ username: entry.targetUsername, postId: entry.postId });
      if (found.status === "blocked") return found;
      const candidate = found.value;
      if (candidate.id !== entry.postId || candidate.username !== entry.targetUsername ||
        !candidate.permalink.startsWith(`https://www.threads.com/@${entry.targetUsername}/post/`) ||
        candidate.evidence?.quoted !== false) return missing;
      webId = candidate.webActorId;
    } else if ("proof" in entry && !("targetId" in entry)) {
      const proof = entry.proof;
      const found = await ports.browser.incomingComment({ commenter: proof.commenter,
        replyPath: new URL(proof.replyPermalink).pathname, cardAt: proof.repliedAt });
      if (found.status === "blocked") return found;
      const fresh = found.value.evidence;
      if (fresh.commenter !== proof.commenter || fresh.replyId !== proof.replyId || fresh.replyPermalink !== proof.replyPermalink ||
        fresh.parentId !== proof.parentId || fresh.parentPermalink !== proof.parentPermalink || fresh.repliedAt !== proof.repliedAt)
        return missing;
      webId = fresh.commenterWebId;
    }
    if (webId === undefined || !/^[1-9]\d{0,63}$/.test(webId)) return missing;
    const identified = observeActorIdentity(journal, entry, webId, ports.now());
    if (persist) await ports.store.save(identified);
    journal = identified;
  }
  return { status: "ok", value: journal };
}

/** Discovery must use the observed identities before applying its included-result budget. */
export async function prepareBrowserActorIdentities(ports: BrowserReciprocityPorts, execute: boolean): Promise<
  { readonly status: "ready"; readonly journal: ReciprocityJournal } |
  { readonly status: "clock_rollback"; readonly retryAt: number } |
  Extract<ReciprocityAdmission, { readonly status: "blocked" }>
> {
  const initial = await ports.store.read();
  if (ports.now() < initial.updatedAt) return { status: "clock_rollback", retryAt: initial.updatedAt };
  assertNativeAvailable(initial, ports.now(), "web");
  if (pendingActorIdentities(initial).length === 0) return { status: "ready", journal: initial };
  const held = execute ? await ports.store.lock() : false;
  if (execute && !held) return { status: "blocked", stage: "preflight",
    outcome: { status: "wait", reason: "journal_busy", retryAt: ports.now() + 1000 } };
  try {
    const journal = execute ? await ports.store.read() : initial;
    if (ports.now() < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    const found = await pendingIdentityJournal(journal, ports, execute);
    return found.status === "blocked" ? { status: "blocked", stage: "preflight", outcome: found } :
      { status: "ready", journal: found.value };
  } finally { if (held) await ports.store.unlock(); }
}

export async function planBrowserReciprocity(
  target: BrowserReturnTarget, ports: BrowserReciprocityPorts, commentText?: string, persistIdentity = false,
): Promise<ReciprocityAdmission> {
  const snapshot = await ports.store.read();
  if (ports.now() < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
  assertNativeAvailable(snapshot, ports.now(), "web");
  const pending = unresolvedTarget(snapshot, { targetUsername: target.username.toLowerCase(),
    targetWebId: target.webActorId, postId: target.id });
  if (pending) return { status: "unresolved", entry: pending };
  if (unresolvedRecords(snapshot).length > 0 && target.webActorId === undefined)
    return { status: "blocked", stage: "preflight", outcome: scopedReadFailure({
      status: "blocked", reason: "missing_data", detail: "pending_actor_identity_unavailable",
    }, "target") };
  const identified = await pendingIdentityJournal(snapshot, ports, persistIdentity);
  if (identified.status === "blocked") return { status: "blocked", stage: "preflight", outcome: identified };
  const journal = identified.value;
  const input = {
    accountId: journal.accountId, source: target.source, targetUsername: target.username, postId: target.id, now: ports.now(), cap: null,
    ...(target.webActorId === undefined ? {} : { targetWebId: target.webActorId }),
    ...(commentText === undefined ? {} : { commentText }),
    ...(target.proof === undefined ? {} : { proof: target.proof }),
    ...(target.reaction === undefined ? {} : { reaction: target.reaction }),
    ...(target.order === undefined || commentText === undefined ? {} : { order: target.order }),
    ...(target.reengage === undefined ? {} : { reengage: true as const }),
  } as const;
  const plan = evaluateReciprocity(journal, input);
  switch (plan.status) {
    case "duplicate": case "unresolved": case "author_cooldown": case "clock_rollback": case "quota": return plan;
    case "planned": break;
    default: return unreachable(plan);
  }
  if (commentText !== undefined && isDuplicateReply(commentText, replyTextsForDeduplication(journal)))
    return { status: "blocked", stage: "preflight",
      outcome: { status: "blocked", reason: "invalid_input", detail: "duplicate_comment" } };
  const controls = await ports.browser.plan(target,
    target.order === "comment-first" || target.commentPlanned === true ? { reply: "comment-first" } : undefined);
  switch (controls.status) {
    case "blocked": return { status: "blocked", stage: "preflight", outcome: controls };
    case "ok": break;
    default: return unreachable(controls);
  }
  if (target.reengage === true && controls.value.follow !== "already") return { status: "blocked", stage: "preflight",
    outcome: scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "reengage_not_following" }, "target") };
  if (target.reengage === true && controls.value.followOrigin?.followedBy === false) return { status: "blocked", stage: "preflight",
    outcome: scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "reengage_not_mutual" }, "target") };
  if (target.alreadyFollowedOnly === true && controls.value.follow !== "already") return { status: "blocked", stage: "preflight",
    outcome: scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "follow_refusal_cooldown" }, "target") };
  const quality = await accountQuality(ports, target, [target]);
  if (quality.status === "blocked") return { status: "blocked", stage: "preflight", outcome: quality };
  if (quality.value.verdict === "likely_automated") return { status: "blocked", stage: "preflight",
    outcome: scopedReadFailure({ status: "blocked", reason: "missing_data", detail: "account_quality_automated" }, "target") };
  const repost = await ports.browser.planRepost(target);
  switch (repost.status) {
    case "blocked": return { status: "blocked", stage: "preflight", outcome: repost };
    case "ok": return controls.value.followOrigin === undefined || target.webActorId === undefined ? plan :
      evaluateReciprocity(journal, { ...input, now: ports.now(), followOrigin: controls.value.followOrigin });
    default: return unreachable(repost);
  }
}

export type AdmissionGate =
  | { readonly kind: "skip"; readonly reason: string }
  | { readonly kind: "stop"; readonly result: { readonly code: 0 | 1; readonly value: Exclude<ReciprocityAdmission, { readonly status: "planned" }> } }
  | { readonly kind: "go"; readonly used: number; readonly limit: number | null };
/** Target-local pending remains distinct from run-level stops (provider hold, quota, clock). */
export function admissionGate(plan: ReciprocityAdmission): AdmissionGate {
  switch (plan.status) {
    case "duplicate": case "author_cooldown": return { kind: "skip", reason: plan.status };
    case "blocked":
      if (plan.outcome.status === "blocked" && (plan.outcome.reason === "missing_data" ||
        plan.outcome.reason === "browser_error" && plan.outcome.detail === "native_read_provider_rejected") &&
        readFailureScope(plan.outcome) === "target") return { kind: "skip", reason: plan.outcome.detail };
      return { kind: "stop", result: { code: 1, value: plan } };
    case "unresolved": return { kind: "skip", reason: "target_pending" };
    case "quota": case "clock_rollback": return { kind: "stop", result: { code: 0, value: plan } };
    case "planned": return { kind: "go", used: plan.used, limit: plan.limit };
    default: return unreachable(plan);
  }
}

/** Browser bundles have no local quota; shared history and provider holds remain intact.
 * An undefined commentText reserves and calls no reply: the complete bundle is recorded with the comment absent. */
export function executeBrowserReciprocity(
  target: BrowserReturnTarget, commentText: string | undefined, ports: BrowserReciprocityPorts,
): Promise<ReciprocityResult> {
  return execute(target, commentText, ports);
}

/** Comment-first bundle: the immutable comment intent is saved, the reply is dispatched once and its canonical child receipt
 * is persisted before follow, like and repost. An uncertain comment stops everything and is never resubmitted. */
export function executeCommentFirstReciprocity(
  target: BrowserReturnTarget, commentText: string, ports: BrowserReciprocityPorts,
): Promise<ReciprocityResult> {
  return execute({ ...target, order: "comment-first" }, commentText, ports);
}

type Open = Extract<ReciprocityEntry, { readonly status: "uncertain" }>;
type Step = typeof STEPS[number];
type Known = "pending" | "done" | "already";
const STEPS = ["follow", "like", "repost"] as const;
/** Allowance between the reservation clock and the provider's creation time of the reply. */
const RESUME_SKEW_MS = 300_000;

/** Uncertain discovery follows reconciled per run, oldest first; a CLI process is one run. */
export const DISCOVERY_FOLLOW_RECONCILIATIONS_PER_RUN = 6;
export interface DiscoveryReconciliationBudget { used: number; }
export function createDiscoveryReconciliationBudget(): DiscoveryReconciliationBudget { return { used: 0 }; }
const defaultDiscoveryReconciliationBudget: DiscoveryReconciliationBudget = { used: 0 };
/** Tests calling `resumeCommentFirst` directly without an explicit run budget share this default counter. */
export function resetDiscoveryFollowReconciliations(): void { defaultDiscoveryReconciliationBudget.used = 0; }

/** A discovery bundle whose follow was dispatched with an unknown outcome and whose like/repost never were: a fresh read of the
 * stored target can settle the follow without any new follow. Either the legacy order (a pending comment was never dispatched)
 * or comment-first with its comment receipt already present, which is never sent again. */
function discoveryFollowFrontier(record: ReturnType<typeof unresolvedRecord>): record is Open & { readonly targetWebId: string } {
  return record !== undefined && "postId" in record && record.status === "uncertain" && record.source === "discovery" &&
    record.proof === undefined && record.reaction === undefined && record.targetWebId !== undefined &&
    record.actions.follow === "uncertain" && record.actions.like === "pending" && record.actions.repost === "pending" &&
    (record.order === undefined ? record.comment === undefined || record.comment.status === "pending" :
      record.order === "comment-first" && (record.comment?.status === "done" || record.comment?.status === "already"));
}
type Schedule = {
  readonly journal: ReciprocityJournal;
  readonly now: number;
  readonly isolated?: ReadonlySet<string>;
  readonly budget?: DiscoveryReconciliationBudget;
};
const sameAttempt = (row: { readonly postId: string; readonly attemptedAt: number }, entry: { readonly postId: string; readonly attemptedAt: number }) =>
  row.postId === entry.postId && row.attemptedAt === entry.attemptedAt;
/** Open work the run can settle from one read: a comment-first bundle, or an uncertain discovery follow while this run's read
 * budget lasts and no durable recheck backoff is active. That follow shape (including comment-first with its receipt) is owned
 * by the profile-read path whenever the adapter has `relationship`; adapters without it keep the comment-first readback. */
export function resumableCommentFirst(record: ReturnType<typeof unresolvedRecord>, schedule?: Schedule): record is Open {
  if (discoveryFollowFrontier(record)) {
    const budget = schedule?.budget ?? defaultDiscoveryReconciliationBudget;
    const deferred = schedule?.journal.discoveryFollowDeferrals?.findLast(row => sameAttempt(row, record));
    return budget.used < DISCOVERY_FOLLOW_RECONCILIATIONS_PER_RUN &&
      !schedule?.isolated?.has(recoverySkipKey(record)) &&
      (deferred === undefined || schedule === undefined || schedule.now >= deferred.retryAt);
  }
  return commentFirstShape(record);
}

/** A comment-first discovery bundle whose open effects can be settled from one live read-back: either its comment has no receipt
 * while every action is still pending, or its comment is confirmed and at least one action is uncertain. Any other shape (inbound
 * bundles, follow-returns, replies) is not resumable. */
function commentFirstShape(record: ReturnType<typeof unresolvedRecord>):
  record is Open & { readonly comment: NonNullable<Open["comment"]> } {
  if (record === undefined || !("postId" in record) || record.status !== "uncertain" || record.order !== "comment-first" ||
    record.comment === undefined) return false;
  switch (record.comment.status) {
    case "uncertain": return STEPS.every(step => record.actions[step] === "pending");
    case "done": case "already": {
      const frontier = STEPS.findIndex(step => record.actions[step] === "uncertain");
      return frontier >= 0 && STEPS.every((step, index) => index < frontier ? confirmed(record.actions[step]) :
        index === frontier ? record.actions[step] === "uncertain" : record.actions[step] === "pending");
    }
    case "pending": return false;
    default: return unreachable(record.comment);
  }
}
const confirmed = (state: ReciprocityActionState): state is "done" | "already" => state === "done" || state === "already";
/** An uncertain action observed absent returns to pending: the journal's no-effect form, only valid inside a rejected entry. */
const noEffect = (state: ReciprocityActionState): Known => state === "uncertain" ? "pending" : state;

/** Evidence-based completion of such a bundle. The exact own reply read back on its canonical page settles an uncertain comment
 * without resending it (a stored receipt must be that very reply) and carries the parent's live state: an uncertain follow, like
 * or repost becomes done only when the parent positively shows it in effect. Absence keeps the attempt pending.
 * Only never-dispatched actions are then clicked, once each, under the account lock; each is reserved as uncertain
 * before its click, so a click that dies mid-flight is read back later, never repeated. A failed read, a missing flag or any
 * mismatch leaves the entry untouched and unresolved (null). */
export async function resumeCommentFirst(ports: BrowserReciprocityPorts, expected?: Open): Promise<ReciprocityResult | null> {
  const { browser, store, now } = ports;
  const snapshot = await store.read(), isolated = new Set((await store.recoverySkips.read())
    .filter(row => row.retryAt === null).map(row => row.key));
  const open = expected ?? unresolvedRecords(snapshot).find(record => resumableCommentFirst(record, {
    journal: snapshot, now: now(), isolated, ...(ports.reconciliationBudget === undefined ? {} : { budget: ports.reconciliationBudget }),
  }));
  if (open && "postId" in open && isolated.has(recoverySkipKey(open))) return null;
  if (discoveryFollowFrontier(open) && (open.order === undefined || browser.relationship !== undefined))
    return reconcileDiscoveryFollow(ports, open, snapshot);
  if (!commentFirstShape(open) || browser.persistedReply === undefined) return null;
  if (now() < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
  assertNativeAvailable(snapshot, now(), "web");
  const priorDeferral = replyRecoveryDeferral(snapshot, open);
  if (priorDeferral !== undefined && now() < priorDeferral.retryAt) return null;
  const found = await browser.persistedReply({ parentUsername: open.targetUsername, parentId: open.postId, text: open.comment.text,
    since: open.attemptedAt - RESUME_SKEW_MS, ...("permalink" in open.comment ? { permalink: open.comment.permalink } : {}) });
  if (found.status === "blocked" && readFailureScope(found) === "target" &&
    (found.reason === "missing_data" && found.detail === "native_read_navigation" && "permalink" in open.comment ||
      found.reason === "browser_error" && found.detail === "native_read_provider_rejected"))
    return deferReplyRecovery(ports, snapshot, open);
  if (found.status === "blocked") return found.reason !== "identity_mismatch" && found.reason !== "rate_limit" && readFailureScope(found) === "target"
    ? null : { status: "blocked", stage: "preflight", outcome: found };
  if ("permalink" in open.comment && open.comment.permalink !== found.value.permalink) return null;
  if (!(await store.lock())) {
    return { status: "blocked", stage: "preflight", outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
  }
  try {
    let journal = await store.read();
    if (now() < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    const index = journal.entries.findIndex(entry => entry.postId === open.postId && entry.attemptedAt === open.attemptedAt);
    const entry = journal.entries[index];
    if (!commentFirstShape(entry) || JSON.stringify(entry) !== JSON.stringify(open)) return null;
    const parent = found.value.parent;
    if (parent.id !== entry.postId || parent.username.toLowerCase() !== entry.targetUsername ||
      entry.targetWebId !== undefined && parent.webActorId !== entry.targetWebId ||
      ports.owner !== undefined && !found.value.permalink.startsWith(`https://www.threads.com/@${ports.owner.toLowerCase()}/post/`) ||
      !isReciprocityInvitation(parent.text) ||
      validateBrowserReciprocityTarget(parent, { owner: ports.owner ?? "", source: "inbound", now: now(), allowMedia: true }).status !== "eligible")
      return null;
    const identified = observeActorIdentity(journal, entry, parent.webActorId, now());
    if (identified !== journal) { await store.save(identified); journal = identified; }
    const live = found.value.parent.evidence;
    const observed: Readonly<Record<Step, boolean | undefined>> = { follow: live?.following, like: live?.liked, repost: live?.reposted };
    const actions: Record<Step, ReciprocityActionState> = { ...entry.actions };
    for (const step of STEPS) {
      if (actions[step] !== "uncertain") continue;
      const seen = observed[step];
      if (seen !== true) return null;
      actions[step] = "done";
    }
    const comment = entry.comment.status === "uncertain" ? { status: "done" as const, text: entry.comment.text, permalink: found.value.permalink }
      : entry.comment;
    return await continueActions(ports, journal, index, entry, comment, actions, found.value.parent);
  } finally { await store.unlock(); }
}

/** Under the held account lock: persist the confirmed states, then click each never-dispatched action once, reserved as uncertain
 * before its click so a click that dies mid-flight is read back later, never repeated. */
async function continueActions(ports: BrowserReciprocityPorts, start: ReciprocityJournal, index: number, entry: Open,
  comment: Open["comment"], actions: Record<Step, ReciprocityActionState>, target: BrowserCandidate): Promise<ReciprocityResult> {
  const { browser, store, now } = ports;
  let journal = start;
  const base = comment === undefined ? entry : { ...entry, comment };
  requireExchange(STEPS.filter(step => actions[step] === "pending").length * EXCHANGE.effect + EXCHANGE.local);
  const time = () => Math.max(journal.updatedAt, now());
  const save = async (next: ReciprocityEntry) => {
    const updated = { ...journal, updatedAt: time(), entries: journal.entries.map((item, i) => i === index ? next : item) };
    await store.save(updated);
    journal = updated;
  };
  await save({ ...base, actions: { ...actions } });
  for (const step of STEPS) {
    if (actions[step] !== "pending") continue;
    if (now() < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    actions[step] = "uncertain";
    await save({ ...base, actions: { ...actions } });
    if (now() < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    const result = await browser[step](target);
    switch (result.status) {
      case "requested": {
        if (step !== "follow") throw new ReciprocityStateError("invalid_input");
        if (base.source !== "discovery") return { status: "recorded", entry: { ...base, actions: { ...actions } },
          outcome: { status: "uncertain", reason: "browser_confirmation" } };
        const requested: ReciprocityEntry = { ...base, source: "discovery", status: "requested", completedAt: time(),
          actions: { follow: "requested", like: "pending", repost: "pending" } };
        await save(requested);
        return { status: "recorded", entry: requested };
      }
      case "done": case "already":
        actions[step] = result.status;
        if (step !== "repost") await save({ ...base, actions: { ...actions } });
        continue;
      case "blocked": {
        const rejected: ReciprocityEntry = { ...base, status: "rejected", completedAt: time(),
          actions: { follow: noEffect(actions.follow), like: noEffect(actions.like), repost: noEffect(actions.repost) } };
        await save(rejected);
        return { status: "recorded", entry: rejected, outcome: result };
      }
      case "uncertain":
        return { status: "recorded", entry: { ...base, actions: { ...actions } },
          outcome: { status: "uncertain", reason: "browser_confirmation" } };
      default: return unreachable(result);
    }
  }
  const { follow, like, repost } = actions;
  // A comment that was never dispatched stays as stored; the bundle then ends without it.
  const final: ReciprocityEntry = confirmed(follow) && confirmed(like) && confirmed(repost) && comment?.status !== "pending"
    ? { ...base, status: "succeeded", completedAt: time(), actions: { follow, like, repost } }
    : { ...base, status: "rejected", completedAt: time(),
      actions: { follow: noEffect(follow), like: noEffect(like), repost: noEffect(repost) } };
  await save(final);
  return { status: "recorded", entry: final };
}

/** An uncertain discovery follow is settled only by a fresh exact profile read of the stored target that shows it followed.
 * The follow is never sent again. A proven outgoing request is terminal. A proven follow does not depend on finding the
 * old post; the post is only needed to admit the never-dispatched suffix. */
async function reconcileDiscoveryFollow(ports: BrowserReciprocityPorts, open: Open & { readonly targetWebId: string },
  snapshot: ReciprocityJournal): Promise<ReciprocityResult | null> {
  const { browser, store, now } = ports;
  const budget = ports.reconciliationBudget ?? defaultDiscoveryReconciliationBudget;
  if (budget.used >= DISCOVERY_FOLLOW_RECONCILIATIONS_PER_RUN) return null;
  budget.used++;
  if (browser.relationship === undefined) return null;
  if (now() < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
  assertNativeAvailable(snapshot, now(), "web");
  const deferred = snapshot.discoveryFollowDeferrals?.findLast(row => sameAttempt(row, open));
  if (deferred !== undefined && now() < deferred.retryAt) return null;
  const stop = (found: BrowserBlocked): boolean => found.reason === "identity_mismatch" || found.reason === "rate_limit" ||
    readFailureScope(found) === "instance";
  const username = open.targetUsername.toLowerCase();
  const relation = await browser.relationship({ id: open.targetWebId, username: open.targetUsername });
  if (relation.status === "blocked") {
    if (stop(relation)) return { status: "blocked", stage: "preflight", outcome: relation };
    return readFailureScope(relation) === "target" ? deferDiscoveryFollow(ports, open) : null;
  }
  const seen = relation.value;
  if (ports.observerWebId !== undefined && seen.ownerId !== ports.observerWebId ||
    ports.owner !== undefined && seen.ownerUsername !== ports.owner.toLowerCase())
    return { status: "blocked", stage: "preflight",
      outcome: { status: "blocked", reason: "identity_mismatch", detail: "discovery_follow_owner" } };
  if (seen.targetId !== open.targetWebId || seen.targetUsername.toLowerCase() !== username ||
    seen.relation.following === seen.relation.outgoingRequest) return deferDiscoveryFollow(ports, open);
  let candidate: BrowserCandidate | undefined;
  let interrupted: BrowserBlocked | undefined;
  if (seen.relation.following) {
    const post = ports.originalPost === undefined ? await browser.latestPost(open.targetUsername) :
      await ports.originalPost({ username: open.targetUsername, postId: open.postId });
    if (post.status === "blocked") {
      if (post.reason === "identity_mismatch") return { status: "blocked", stage: "preflight", outcome: post };
      if (stop(post)) interrupted = post;
    } else {
      const p = post.value;
      if (p.id === open.postId && p.username.toLowerCase() === username && p.webActorId === open.targetWebId &&
        p.permalink.toLowerCase().startsWith(`https://www.threads.com/@${username}/post/`) &&
        p.evidence?.quoted === false) candidate = p;
    }
  }
  if (!(await store.lock())) return { status: "blocked", stage: "preflight",
    outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
  try {
    const journal = await store.read();
    if (now() < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    const index = journal.entries.findIndex(entry => entry.postId === open.postId && entry.attemptedAt === open.attemptedAt);
    const entry = journal.entries[index];
    if (!discoveryFollowFrontier(entry) || JSON.stringify(entry) !== JSON.stringify(open)) return null;
    if (candidate !== undefined)
      return await continueActions(ports, journal, index, entry, entry.comment, { ...entry.actions, follow: "done" }, candidate);
    const completedAt = now();
    const settled: ReciprocityEntry = seen.relation.outgoingRequest
      ? { ...entry, source: "discovery", status: "requested", completedAt,
        actions: { follow: "requested", like: "pending", repost: "pending" } }
      : { ...entry, status: "rejected", completedAt, actions: { follow: "done", like: "pending", repost: "pending" } };
    await store.save({ ...journal, updatedAt: completedAt, entries: journal.entries.map((row, i) => i === index ? settled : row) });
    return interrupted === undefined ? { status: "recorded", entry: settled } :
      { status: "blocked", stage: "preflight", outcome: interrupted };
  } finally { await store.unlock(); }
}

/** Record one durable recheck deferral (6 hours, doubling, 7 day cap), then isolate an unchanged uncertain discovery follow.
 * Best effort under the account lock: a busy lock or a changed entry records nothing. */
async function deferDiscoveryFollow(ports: BrowserReciprocityPorts, open: Open): Promise<null> {
  const { store, now } = ports;
  if (!(await store.lock())) return null;
  let failedSave = false;
  try {
    const journal = await store.read(), failedAt = now();
    if (failedAt < journal.updatedAt) return null;
    assertNativeAvailable(journal, failedAt, "web");
    const entry = journal.entries.find(item => sameAttempt(item, open));
    if (!discoveryFollowFrontier(entry) || JSON.stringify(entry) !== JSON.stringify(open)) return null;
    const prior = journal.discoveryFollowDeferrals?.findLast(row => sameAttempt(row, open));
    if (prior !== undefined && failedAt < prior.retryAt) return null;
    if (prior?.failures === INBOUND_RECOVERY_BACKOFF.length) {
      const skips = await store.recoverySkips.read(), key = recoverySkipKey(open);
      if (skips.some(row => row.key === key && row.retryAt === null)) return null;
      await store.recoverySkips.save(updateRecoverySkips(skips, { key, failedAt, failures: RECOVERY_ISOLATE_AFTER, retryAt: null }));
      console.error(JSON.stringify({ event: "discovery_follow_recovery_isolated", record: key }));
      return null;
    }
    const failures = Math.min((prior?.failures ?? 0) + 1, INBOUND_RECOVERY_BACKOFF.length);
    try {
      await store.save({ ...journal, updatedAt: failedAt, discoveryFollowDeferrals: [...(journal.discoveryFollowDeferrals ?? []),
        { postId: open.postId, attemptedAt: open.attemptedAt, targetUsername: open.targetUsername, failedAt, failures,
          retryAt: failedAt + INBOUND_RECOVERY_BACKOFF[failures - 1]! }] });
    } catch (error) { failedSave = true; throw error; }
    return null;
  } finally {
    if (!failedSave) await store.unlock();
  }
}

async function execute(
  target: BrowserReturnTarget, commentText: string | undefined, ports: BrowserReciprocityPorts,
): Promise<ReciprocityResult> {
  const { browser, store, now } = ports;
  const owner = ports.owner?.toLowerCase();
  if ((target.order !== undefined || target.commentPlanned === true) &&
    (owner === undefined || commentText === undefined)) throw new ReciprocityStateError("invalid_input");
  if (!(await store.lock())) {
    return { status: "blocked", stage: "preflight", outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
  }
  try {
    const effects = commentText === undefined ? 3 : 4;
    requireExchange(settlement(effects));
    const plan = await exchangeStage(EXCHANGE.plan, () => planBrowserReciprocity(target, ports, commentText, true));
    switch (plan.status) {
      case "duplicate": case "unresolved": case "author_cooldown": case "clock_rollback": case "quota": case "blocked": return plan;
      case "planned": break;
      default: return unreachable(plan);
    }
    requireExchange(effects * EXCHANGE.effect + EXCHANGE.local);
    await store.save(plan.journal, { cap: plan.limit });
    let journal = plan.journal;
    let intent: Intent | Open = plan.entry;
    const time = () => Math.max(journal.updatedAt, now());
    const save = async (entry: ReciprocityEntry) => {
      const next = { ...journal, updatedAt: time(), entries: [...journal.entries.slice(0, -1), entry] };
      await store.save(next);
      journal = next;
    };
    const step = async (action: "follow" | "like" | "repost"): Promise<
      { readonly status: "step"; readonly value: "done" | "already" } | Recorded
    > => {
      const before = intent;
      intent = { ...intent, status: "uncertain", actions: { ...intent.actions, [action]: "uncertain" } };
      await save(intent);
      const result = await browser[action](target);
      switch (result.status) {
        case "requested": {
          if (action !== "follow") throw new ReciprocityStateError("invalid_input");
          if (intent.source !== "discovery") return { status: "recorded", entry: intent,
            outcome: { status: "uncertain", reason: "browser_confirmation" } };
          const entry: ReciprocityEntry = { ...intent, source: "discovery", status: "requested", completedAt: time(),
            actions: { follow: "requested", like: "pending", repost: "pending" } };
          await save(entry);
          return { status: "recorded", entry };
        }
        case "done": case "already":
          intent = { ...intent, status: "uncertain", actions: { ...intent.actions, [action]: result.status } };
          if (action !== "repost") {
            const next = action === "follow" ? "like" : "repost";
            intent = { ...intent, status: "uncertain", actions: { ...intent.actions, [next]: "uncertain" } };
          }
          if (action !== "repost" || commentText !== undefined && target.order === undefined) await save(intent);
          return { status: "step", value: result.status };
        case "blocked": {
          const entry: ReciprocityEntry = { ...before, status: "rejected", completedAt: time(),
            actions: { follow: noEffect(before.actions.follow), like: noEffect(before.actions.like), repost: noEffect(before.actions.repost) } };
          await save(entry);
          return { status: "recorded", entry, outcome: result };
        }
        case "uncertain": {
          const entry: ReciprocityEntry = { ...intent, status: "uncertain", actions: { ...intent.actions, [action]: "uncertain" } };
          await save(entry);
          return { status: "recorded", entry, outcome: { status: "uncertain", reason: "browser_confirmation" } };
        }
        default: return unreachable(result);
      }
    };
    if (target.order !== undefined && commentText !== undefined) {
      const reply = await browser.reply(target, commentText);
      switch (reply.status) {
        case "done": case "already":
          if (reply.permalink.toLowerCase().startsWith(`https://www.threads.com/@${owner}/post/`)) {
            intent = { ...intent, comment: { status: reply.status, text: commentText, permalink: reply.permalink } };
            await save(intent);
            break;
          }
          // A receipt that is not this account's own child cannot gate the actions, and the dispatch happened.
        // falls through
        case "uncertain": {
          const entry: ReciprocityEntry = { ...intent, status: "uncertain", comment: { status: "uncertain", text: commentText } };
          await save(entry);
          return { status: "recorded", entry, outcome: { status: "uncertain", reason: "browser_confirmation" } };
        }
        case "blocked": {
          const entry: ReciprocityEntry = { ...plan.entry, status: "rejected", completedAt: time() };
          await save(entry);
          return { status: "recorded", entry, outcome: reply };
        }
        default: return unreachable(reply);
      }
    }
    // The plan above just read the live follow under this lock; these targets must never dispatch a follow.
    const alreadyFollowedOnly = target.reengage === true || target.alreadyFollowedOnly === true;
    if (alreadyFollowedOnly) intent = { ...intent, actions: { ...intent.actions, follow: "already" } };
    const follow = alreadyFollowedOnly ? { status: "step", value: "already" } as const : await step("follow");
    switch (follow.status) { case "recorded": return follow; case "step": break; default: return unreachable(follow); }
    const like = await step("like");
    switch (like.status) { case "recorded": return like; case "step": break; default: return unreachable(like); }
    const repost = await step("repost");
    switch (repost.status) { case "recorded": return repost; case "step": break; default: return unreachable(repost); }
    const actions = { follow: follow.value, like: like.value, repost: repost.value };
    if (commentText === undefined || target.order !== undefined) {
      const entry: ReciprocityEntry = { ...intent, status: "succeeded", completedAt: time(), actions };
      await save(entry);
      return { status: "recorded", entry };
    }
    const reply = await browser.reply(target, commentText);
    switch (reply.status) {
      case "done": case "already": {
        if (owner !== undefined && !reply.permalink.toLowerCase().startsWith(`https://www.threads.com/@${owner}/post/`)) {
          const entry: ReciprocityEntry = { ...intent, status: "uncertain", comment: { status: "uncertain", text: commentText } };
          await save(entry);
          return { status: "recorded", entry, outcome: { status: "uncertain", reason: "browser_confirmation" } };
        }
        const entry: ReciprocityEntry = { ...intent, status: "succeeded", completedAt: time(),
          actions,
          comment: { status: reply.status, text: commentText, permalink: reply.permalink } };
        await save(entry);
        return { status: "recorded", entry };
      }
      case "blocked": {
        const entry: ReciprocityEntry = { ...intent, status: "rejected", completedAt: time(), actions };
        await save(entry);
        return { status: "recorded", entry, outcome: reply };
      }
      case "uncertain": {
        const entry: ReciprocityEntry = { ...intent, status: "uncertain", comment: { status: "uncertain", text: commentText } };
        await save(entry);
        return { status: "recorded", entry, outcome: { status: "uncertain", reason: "browser_confirmation" } };
      }
      default: return unreachable(reply);
    }
  } finally { await store.unlock(); }
}

/** A verified incoming follower: the live list's numeric ID and handle, and when that list was read. */
export type FollowReturnTarget = FollowBackTarget & { readonly observedAt: number };
type FollowIntent = Extract<FollowReturnEntry, { readonly status: "intent" }>;
/** `skipped` is a person-level, unrecorded outcome: the profile's own control already shows a follow or request. */
export type FollowReturnAdmission =
  | FollowReturnPlan
  | { readonly status: "skipped"; readonly reason: "already_following" | "already_requested" | "account_quality_automated" }
  | { readonly status: "blocked"; readonly stage: "preflight"; readonly outcome: BrowserBlocked }
  | { readonly status: "blocked"; readonly stage: "preflight"; readonly outcome: { readonly status: "wait"; readonly reason: "journal_busy"; readonly retryAt: number } };
export type FollowReturnResult =
  | { readonly status: "recorded"; readonly followReturn: FollowReturnEntry; readonly outcome?: BrowserBlocked | { readonly status: "uncertain"; readonly reason: "browser_confirmation" } }
  | Exclude<FollowReturnAdmission, { readonly status: "planned" | "skipped" }>;

function followBackPorts(ports: BrowserReciprocityPorts) {
  const { followers, planFollowBack, followBack } = ports.browser;
  if (!followers || !planFollowBack || !followBack) throw new ReciprocityStateError("invalid_input");
  return { planFollowBack: planFollowBack.bind(ports.browser), followBack: followBack.bind(ports.browser) };
}

/** Reads the journal and the follower's own profile control; writes nothing. Admission is explicitly unlimited. */
export async function planFollowReturn(target: FollowReturnTarget, ports: BrowserReciprocityPorts, persistIdentity = false): Promise<FollowReturnAdmission> {
  const { planFollowBack } = followBackPorts(ports);
  const snapshot = await ports.store.read();
  if (ports.now() < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
  const identified = await pendingIdentityJournal(snapshot, ports, persistIdentity);
  if (identified.status === "blocked") return { status: "blocked", stage: "preflight", outcome: identified };
  const journal = identified.value;
  const plan = evaluateFollowReturn(journal, { accountId: journal.accountId, targetUsername: target.username, targetId: target.id,
    followedBy: true, observedAt: target.observedAt, now: ports.now() });
  if (plan.status !== "planned") return plan;
  const control = await planFollowBack({ id: target.id, username: target.username });
  if (control.status === "ok" && control.value === "ready") {
    const quality = await accountQuality(ports, { username: target.username, webActorId: target.id });
    if (quality.status === "blocked") return { status: "blocked", stage: "preflight", outcome: quality };
    if (quality.value.verdict === "likely_automated") return { status: "skipped", reason: "account_quality_automated" };
  }
  switch (control.status) {
    case "blocked": return { status: "blocked", stage: "preflight", outcome: control };
    case "ok":
      if (control.value === "ready") return plan;
      return { status: "skipped", reason: control.value === "already" ? "already_following" : "already_requested" };
    default: return unreachable(control);
  }
}

/** Reserve (saved before any press), press once, then settle. An unknown outcome stays `uncertain`
 * and blocks that actor across routes until reconciled with observed evidence. */
export async function executeFollowReturn(target: FollowReturnTarget, ports: BrowserReciprocityPorts): Promise<FollowReturnResult> {
  const { followBack } = followBackPorts(ports);
  const { store, now } = ports;
  if (!(await store.lock())) {
    return { status: "blocked", stage: "preflight", outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
  }
  try {
    requireExchange(settlement(1));
    const plan = await exchangeStage(EXCHANGE.plan, () => planFollowReturn(target, ports, true));
    switch (plan.status) {
      case "duplicate": case "unresolved": case "clock_rollback": case "blocked": return plan;
      case "skipped": return { status: "blocked", stage: "preflight",
        outcome: scopedReadFailure({ status: "blocked", reason: "missing_data", detail: plan.reason }, "target") };
      case "planned": break;
      default: return unreachable(plan);
    }
    requireExchange(EXCHANGE.effect + EXCHANGE.local);
    await store.save(plan.journal, { cap: plan.limit });
    let journal = plan.journal;
    const intent: FollowIntent = plan.followReturn;
    const time = () => Math.max(journal.updatedAt, now());
    const settle = async (entry: FollowReturnEntry): Promise<FollowReturnEntry> => {
      const next = { ...journal, updatedAt: time(), followReturns: [...(journal.followReturns ?? []).slice(0, -1), entry] };
      await store.save(next);
      journal = next;
      return entry;
    };
    const { source, targetUsername, targetId, followedBy, observedAt, attemptedAt } = intent;
    const base = { source, targetUsername, targetId, followedBy, observedAt, attemptedAt } as const;
    const result = await followBack({ id: target.id, username: target.username });
    switch (result.status) {
      case "done": case "already": case "requested":
        return { status: "recorded", followReturn: await settle({ ...base, status: "succeeded", action: result.status, completedAt: time() }) };
      case "blocked":
        return { status: "recorded", outcome: result, followReturn: await settle({ ...base, status: "rejected", action: "pending", completedAt: time() }) };
      case "uncertain":
        return { status: "recorded", outcome: { status: "uncertain", reason: "browser_confirmation" },
          followReturn: await settle({ ...base, status: "uncertain", action: "uncertain" }) };
      default: return unreachable(result);
    }
  } finally { await store.unlock(); }
}
