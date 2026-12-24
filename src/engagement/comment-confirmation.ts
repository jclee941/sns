import type { ThreadsBrowser } from "./browser";
import { readFailureScope } from "./browser";
import { EXCHANGE, ExchangeDeadline, exchangeRemaining } from "./exchange-budget";
import { assertNativeAvailable, nativeConflict } from "./native-history";
import type { ReciprocityResult } from "./reciprocity";
import { INBOUND_RECOVERY_BACKOFF, unresolvedRecords } from "./reciprocity-journal";
import type { ReciprocityActions, ReciprocityEntry, ReciprocityJournal, ReciprocityStore } from "./reciprocity-journal";

type Confirmable = Extract<ReciprocityEntry, { readonly status: "uncertain" }> & {
  readonly targetWebId: string;
  readonly comment: { readonly status: "uncertain"; readonly text: string };
  readonly actions: ReciprocityActions<"done" | "already">;
};
type ConfirmationPorts = {
  readonly browser: Pick<ThreadsBrowser, "identity" | "persistedReply">;
  readonly store: ReciprocityStore;
  readonly now: () => number;
  readonly owner?: string;
};
const CANONICAL = /^https:\/\/www\.threads\.com\/@([a-z0-9._]{1,30})\/post\/[\w-]+$/;
const READ_DETAILS: readonly string[] = [
  "native_read_persisted_reply", "native_read_persisted_parent", "native_read_persisted_parent_changed",
  "native_read_persisted_reply_conflict", "native_read_persisted_reply_ambiguous_or_absent",
  "native_read_persisted_reply_pagination", "native_read_persisted_reply_incomplete",
  "native_read_reply_shape", "native_read_reply_inventory_incomplete",
  "native_read_own_reply_association", "native_read_own_reply_parent", "native_read_parent_child_changed", "native_read_parent_changed",
  "native_read_post_association", "native_read_posts_pagination", "native_read_posts_incomplete", "native_read_posts_wait",
  "native_read_profile", "native_read_profile_association", "native_read_profile_identity", "native_read_profile_owner",
  "native_read_navigation", "native_read_viewer_unavailable", "native_read_viewer", "native_read_ssr_viewer", "native_read_ssr_incomplete",
  "native_read_provider_wait", "native_read_provider_rejected", "native_read_private_profile", "native_read_module_unavailable",
  "native_read_query_contract", "native_read_query_variables", "native_read_query_cleanup", "native_read_query_empty",
  "native_read_query_timeout", "native_read_query_payload", "native_read_query_execution", "native_read_query_data",
];

/** Target-local failures to read the parent post or its author at all. Unlike an absent or ambiguous receipt in a readable
 * reply inventory, these repeat identically on every run (2026-11-27..29: the same three posts failed 175 times each). */
const TARGET_UNREADABLE: readonly string[] = [
  "native_read_provider_rejected", "native_read_persisted_parent", "native_read_persisted_parent_changed",
  "native_read_profile_identity", "native_read_private_profile",
];

function unreachable(value: never): never { throw new TypeError(`Unexpected comment confirmation result: ${typeof value}`); }

export function replyRecoveryDeferral(journal: ReciprocityJournal, entry: ReciprocityEntry) {
  return journal.persistedReplyDeferrals?.findLast(row => row.postId === entry.postId && row.attemptedAt === entry.attemptedAt);
}

/** Back off exact resource read failures, not the unresolved reservations themselves. */
export async function deferReplyRecovery(ports: ConfirmationPorts, snapshot: ReciprocityJournal,
  ...entries: readonly ReciprocityEntry[]): Promise<ReciprocityResult | null> {
  const { store, now } = ports;
  if (!(await store.lock())) return { status: "blocked", stage: "preflight",
    outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
  let failedSave = false;
  try {
    const journal = await store.read(), failedAt = now();
    if (failedAt < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    assertNativeAvailable(journal, failedAt, "web");
    if (JSON.stringify(journal) !== JSON.stringify(snapshot)) return null;
    const deferrals = entries.map(entry => {
      const failures = Math.min((replyRecoveryDeferral(journal, entry)?.failures ?? 0) + 1, INBOUND_RECOVERY_BACKOFF.length);
      return { postId: entry.postId, attemptedAt: entry.attemptedAt, targetUsername: entry.targetUsername, failedAt, failures,
        retryAt: failedAt + INBOUND_RECOVERY_BACKOFF[failures - 1]! };
    });
    try {
      await store.save({ ...journal, updatedAt: failedAt, persistedReplyDeferrals: [...(journal.persistedReplyDeferrals ?? []), ...deferrals] });
    } catch (error) { failedSave = true; throw error; }
    return null;
  } finally {
    if (!failedSave) await store.unlock();
  }
}

/** Read-only recovery scans newest first, deferring only target-local missing or mismatched proof.
 * Stop after one settlement; this port has no effect or generation authority. */
export async function confirmFinalComment(ports: ConfirmationPorts): Promise<ReciprocityResult | null> {
  const { browser, store, now } = ports;
  let snapshot = await store.read();
  if (now() < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
  assertNativeAvailable(snapshot, now(), "web");
  const candidates = unresolvedRecords(snapshot).toSorted((a, b) => b.attemptedAt - a.attemptedAt).filter((entry): entry is Confirmable =>
    "postId" in entry && entry.source === "discovery" && entry.status === "uncertain" &&
    entry.order === undefined && entry.comment?.status === "uncertain" && entry.targetWebId !== undefined &&
    Object.values(entry.actions).every(state => state === "done" || state === "already") &&
    now() >= (replyRecoveryDeferral(snapshot, entry)?.retryAt ?? 0) &&
    !nativeConflict(snapshot, { kind: "bundle", actor: entry.targetUsername, actorId: entry.targetWebId, postId: entry.postId }));
  if (candidates.length === 0 || browser.persistedReply === undefined) return null;
  const owner = ports.owner?.toLowerCase();
  if (owner === undefined || !/^[a-z0-9._]{1,30}$/.test(owner))
    return { status: "blocked", stage: "preflight",
      outcome: { status: "blocked", reason: "identity_mismatch", detail: "expected_owner_required" } };
  const identity = await browser.identity();
  switch (identity.status) {
    case "blocked": return { status: "blocked", stage: "preflight", outcome: identity };
    case "ok": break;
    default: return unreachable(identity);
  }
  if (identity.value.toLowerCase() !== owner)
    return { status: "blocked", stage: "preflight",
      outcome: { status: "blocked", reason: "identity_mismatch", detail: "account_changed" } };
  // The serialised unresolved records of the current snapshot, rebuilt only when `snapshot` is reassigned.
  let serialised: { readonly of: ReciprocityJournal; readonly records: ReadonlySet<string> } | undefined;
  const unresolvedNow = () => (serialised?.of === snapshot ? serialised : serialised = { of: snapshot,
    records: new Set(unresolvedRecords(snapshot).map(entry => JSON.stringify(entry))) }).records;
  for (const open of candidates) {
    if (now() < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
    if (!unresolvedNow().has(JSON.stringify(open))) continue;
    // A read that cannot get its own window is left for a later run rather than cut short and backed off unread.
    if (exchangeRemaining() < EXCHANGE.read) return null;
    let found: Awaited<ReturnType<NonNullable<typeof browser.persistedReply>>>;
    try {
      found = await browser.persistedReply({ parentUsername: open.targetUsername, parentId: open.postId,
        text: open.comment.text, since: open.attemptedAt });
    } catch (error) {
      if (!(error instanceof ExchangeDeadline)) throw error;
      // This read-only receipt check runs first in every exchange run. When it spends its whole read window the run ends
      // here, so the record backs off like a rejected read and the next runs reach their other work.
      console.error(JSON.stringify({ event: "comment_confirmation_read", postId: open.postId, attemptedAt: open.attemptedAt,
        status: "deadline", scope: "target" }));
      await deferReplyRecovery(ports, snapshot, open);
      throw error;
    }
    const readAt = now(), observation = { event: "comment_confirmation_read", postId: open.postId, attemptedAt: open.attemptedAt };
    switch (found.status) {
      case "blocked": {
        const scope = readFailureScope(found) ?? "unscoped";
        console.error(JSON.stringify({ ...observation, status: found.status, scope, reason: found.reason,
          ...(READ_DETAILS.includes(found.detail) ? { detail: found.detail } : {}) }));
        if (readAt < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
        // A target scope already carries a fresh healthy own-identity proof, so a rejected read of one target leaves that
        // entry uncertain for a later run instead of stopping unrelated work. An unreadable target backs off so later runs
        // skip its read until due instead of spending their window on it again.
        if (scope === "target" && (found.reason === "missing_data" || found.reason === "browser_error")) {
          if (TARGET_UNREADABLE.includes(found.detail) ||
            found.detail === "native_read_persisted_reply_ambiguous_or_absent" &&
              readAt - open.attemptedAt >= INBOUND_RECOVERY_BACKOFF[0]) {
            const deferred = await deferReplyRecovery(ports, snapshot, open);
            if (deferred !== null) return deferred;
            // A backoff append changed our snapshot; continue with fresh history without retrying this record.
            snapshot = await store.read();
          }
          continue;
        }
        // Owner 2026-11-25 ("스킵하기해 저런건"): Threads limits this one posts read for hours while other reads answer,
        // and every exchange run issued it first. Backing off only this record let the next run hit the same wait on the
        // next pending record (2026-11-26: seven runs in a row ended here). So every record this run would check backs off
        // together and later runs skip the limited read entirely; this run still honours the wait, and no uncertain
        // comment is replayed or settled without proof.
        if (found.reason === "rate_limit") {
          const pending = candidates.filter(entry => unresolvedNow().has(JSON.stringify(entry)));
          const deferred = await deferReplyRecovery(ports, snapshot, ...pending);
          if (deferred !== null) return deferred;
        }
        return { status: "blocked", stage: "preflight", outcome: found };
      }
      case "ok": {
        const { parent, permalink } = found.value;
        const matches = CANONICAL.exec(permalink)?.[1] === owner && parent.id === open.postId &&
          parent.username === open.targetUsername && parent.webActorId === open.targetWebId &&
          CANONICAL.exec(parent.permalink)?.[1] === open.targetUsername;
        console.error(JSON.stringify({ ...observation, status: found.status, scope: "target",
          reason: matches ? "canonical_receipt" : "association_mismatch" }));
        if (readAt < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
        if (!matches) continue;
        break;
      }
      default: return unreachable(found);
    }
    const { permalink } = found.value;
    if (!(await store.lock())) return { status: "blocked", stage: "preflight",
      outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
    let failedSave = false;
    try {
      const journal = await store.read(), at = now();
      if (at < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
      assertNativeAvailable(journal, at, "web");
      if (JSON.stringify(journal) !== JSON.stringify(snapshot)) return null;
      const completed: ReciprocityEntry = { ...open, status: "succeeded", completedAt: at,
        comment: { status: "done", text: open.comment.text, permalink } };
      try {
        await store.save({ ...journal, updatedAt: at,
          entries: journal.entries.map(entry => entry.postId === open.postId && entry.attemptedAt === open.attemptedAt ? completed : entry) });
      } catch (error) { failedSave = true; throw error; }
      return { status: "recorded", entry: completed };
    } finally {
      // As in inbound recovery, an uncertain durable write retains account ownership for inspection.
      if (!failedSave) await store.unlock();
    }
  }
  return null;
}
