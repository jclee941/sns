import type { BrowserReciprocityPorts } from "./reciprocity-browser";
import { EXCHANGE, requireExchange } from "./exchange-budget";
import { readFailureScope } from "./browser";
import type { ReciprocityResult } from "./reciprocity";
import { INBOUND_RECOVERY_BACKOFF, observeActorIdentity, unresolvedRecord, unresolvedRecords } from "./reciprocity-journal";
import { assertNativeAvailable } from "./native-history";
import type { ReciprocityActionState, ReciprocityEntry } from "./reciprocity-journal";
import { validateBrowserReciprocityTarget, validateCommenterProof, validateReactionProof } from "./reciprocity-source";

const STEPS = ["follow", "like", "repost"] as const;
type Open = Extract<ReciprocityEntry, { readonly status: "uncertain" }>;
const confirmed = (state: ReciprocityActionState): state is "done" | "already" => state === "done" || state === "already";

function diagnose(stage: "snapshot" | "original_read" | "target_association" | "commenter_proof" |
  "reaction_proof" | "target_policy" | "confirmation", reason: string): void {
  // Only closed machine codes may leave this controller, including pure-validator rejections.
  const reasons: readonly string[] = ["snapshot_changed", "missing_data", "browser_error", "closed", "invalid_input",
    "association", "invalid_response", "age", "self", "media", "content", "invitation", "positive_confirmation_missing"];
  console.error(JSON.stringify({ event: "inbound_recovery_blocked", stage, reason: reasons.includes(reason) ? reason : "unknown" }));
}

/** Only the ordinary inbound executor's single uncertain frontier proves that its pending suffix was never dispatched.
 * This shape is not evidence approval; selection, identity, freshness and positive readback remain mandatory. */
export function resumableInbound(record: ReturnType<typeof unresolvedRecord>): record is Open {
  if (record === undefined || !("postId" in record) || record.source !== "inbound" ||
    record.status !== "uncertain" || record.comment !== undefined || record.order !== undefined) return false;
  const frontier = STEPS.findIndex(step => record.actions[step] === "uncertain");
  return frontier >= 0 && STEPS.every((step, index) => index < frontier ? confirmed(record.actions[step]) :
    index === frontier ? record.actions[step] === "uncertain" : record.actions[step] === "pending");
}

/** Read a fresh exact original under the account lock. An unknown effect can only become observed `already`;
 * only its never-dispatched suffix may run, with settlement and the next reservation saved atomically.
 * Null means no eligible inbound bundle; an unresolved result defers only its actor in the enclosing run. */
export async function resumeInbound(ports: BrowserReciprocityPorts, expected?: Open): Promise<ReciprocityResult | null> {
  const { browser, store, now } = ports;
  const snapshot = await store.read(), open = expected ?? unresolvedRecords(snapshot).find(resumableInbound);
  if (!resumableInbound(open)) return null;
  if (now() < snapshot.updatedAt) return { status: "clock_rollback", retryAt: snapshot.updatedAt };
  assertNativeAvailable(snapshot, now(), "web");
  const owner = ports.owner?.toLowerCase();
  if (owner === undefined || !/^[a-z0-9._]{1,30}$/.test(owner)) {
    return { status: "blocked", stage: "preflight",
      outcome: { status: "blocked", reason: "identity_mismatch", detail: "expected_owner_required" } };
  }
  const identity = await browser.identity();
  if (identity.status === "blocked") return { status: "blocked", stage: "preflight", outcome: identity };
  if (identity.value.toLowerCase() !== owner) {
    return { status: "blocked", stage: "preflight",
      outcome: { status: "blocked", reason: "identity_mismatch", detail: "account_changed" } };
  }
  if (!(await store.lock())) {
    return { status: "blocked", stage: "preflight", outcome: { status: "wait", reason: "journal_busy", retryAt: now() + 1000 } };
  }
  let failedSave = false;
  try {
    let journal = await store.read();
    if (now() < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    const index = journal.entries.findIndex(entry => entry.postId === open.postId && entry.attemptedAt === open.attemptedAt);
    const entry = journal.entries[index];
    if (!resumableInbound(entry) || JSON.stringify(entry) !== JSON.stringify(open) || JSON.stringify(journal) !== JSON.stringify(snapshot)) {
      diagnose("snapshot", "snapshot_changed");
      return { status: "unresolved", entry: entry ?? open };
    }
    const unresolved = { status: "unresolved", entry } as const;
    const priorDeferral = journal.inboundRecoveryDeferrals?.findLast(row =>
      row.postId === entry.postId && row.attemptedAt === entry.attemptedAt);
    if (priorDeferral !== undefined && now() < priorDeferral.retryAt) return unresolved;
    const found = ports.originalPost === undefined ? await browser.latestPost(entry.targetUsername) :
      await ports.originalPost({ username: entry.targetUsername, postId: entry.postId });
    if (found.status === "blocked") {
      if (found.reason !== "identity_mismatch" && found.reason !== "rate_limit") diagnose("original_read", found.reason);
      if ((found.reason === "missing_data" || found.reason === "browser_error" && found.detail === "native_read_provider_rejected") &&
        readFailureScope(found) === "target") {
        const failedAt = now();
        if (failedAt < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
        const failures = Math.min((priorDeferral?.failures ?? 0) + 1, INBOUND_RECOVERY_BACKOFF.length);
        try {
          await store.save({ ...journal, updatedAt: failedAt, inboundRecoveryDeferrals: [...(journal.inboundRecoveryDeferrals ?? []),
            { postId: entry.postId, attemptedAt: entry.attemptedAt, targetUsername: entry.targetUsername, failedAt, failures,
              retryAt: failedAt + INBOUND_RECOVERY_BACKOFF[failures - 1]! }] });
        } catch (error) { failedSave = true; throw error; }
        return unresolved;
      }
      return { status: "blocked", stage: "preflight", outcome: found };
    }
    const candidate = found.value, at = now();
    if (at < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
    const author = /^https:\/\/(?:www\.)?threads\.(?:com|net)\/@([\w.]+)\/post\/[\w-]+\/?$/.exec(candidate.permalink)?.[1];
    if (candidate.id !== entry.postId || candidate.username.toLowerCase() !== entry.targetUsername ||
      author?.toLowerCase() !== entry.targetUsername || candidate.evidence?.quoted !== false ||
      typeof candidate.evidence.textOnly !== "boolean" ||
      entry.targetWebId !== undefined && candidate.webActorId !== entry.targetWebId) {
      diagnose("target_association", "association"); return unresolved;
    }
    const identified = observeActorIdentity(journal, entry, candidate.webActorId, at);
    if (identified !== journal) {
      try { await store.save(identified); } catch (error) { failedSave = true; throw error; }
      journal = identified;
    }
    if (entry.proof !== undefined) {
      const admitted = entry.proof.commenter !== entry.targetUsername ? { status: "skipped", reason: "association" } as const :
        validateCommenterProof(entry.proof, { owner, now: at });
      if (admitted.status !== "eligible") {
        diagnose("commenter_proof", admitted.status === "skipped" ? admitted.reason : "invalid_response"); return unresolved;
      }
    }
    if (entry.reaction !== undefined) {
      const admitted = entry.reaction.actor !== entry.targetUsername ? { status: "skipped", reason: "association" } as const :
        validateReactionProof(entry.reaction, { owner, now: at });
      if (admitted.status !== "eligible") {
        diagnose("reaction_proof", admitted.status === "skipped" ? admitted.reason : "invalid_response"); return unresolved;
      }
    }
    // Same target policy as the verified-inbound routes, but only after the stored proof/reaction passed above.
    const verified = entry.proof !== undefined || entry.reaction !== undefined;
    const admitted = validateBrowserReciprocityTarget(candidate, { owner, source: "inbound", now: at, allowMedia: true,
      allowAnyInboundPost: verified });
    if (admitted.status !== "eligible") {
      diagnose("target_policy", admitted.status === "skipped" ? admitted.reason : "invalid_response"); return unresolved;
    }
    const flags = { follow: candidate.evidence.following, like: candidate.evidence.liked, repost: candidate.evidence.reposted };
    const actions = { ...entry.actions };
    for (const step of STEPS) {
      if (actions[step] !== "uncertain") continue;
      if (flags[step] !== true) { diagnose("confirmation", "positive_confirmation_missing"); return unresolved; }
      actions[step] = "already";
    }
    const save = async (next: ReciprocityEntry, time: number) => {
      const updated = { ...journal, updatedAt: time, entries: journal.entries.map((item, i) => i === index ? next : item) };
      try { await store.save(updated); } catch (error) { failedSave = true; throw error; }
      journal = updated;
    };
    let dispatched = false;
    requireExchange(STEPS.filter(step => actions[step] === "pending").length * EXCHANGE.effect + EXCHANGE.local);
    for (;;) {
      const observedAt = now(), rollback = observedAt < journal.updatedAt;
      if (rollback && !dispatched) return { status: "clock_rollback", retryAt: journal.updatedAt };
      // After dispatch, preserve its receipt and the next reservation even if the clock moved backward,
      // then stop before another effect. Before dispatch, rollback never writes a future receipt.
      const time = Math.max(journal.updatedAt, observedAt);
      const pending = STEPS.find(step => actions[step] === "pending");
      if (pending === undefined) {
        const { follow, like, repost } = actions;
        if (!confirmed(follow) || !confirmed(like) || !confirmed(repost)) return unresolved;
        const completed: ReciprocityEntry = { ...entry, status: "succeeded", completedAt: time, actions: { follow, like, repost } };
        await save(completed, time);
        return { status: "recorded", entry: completed };
      }
      actions[pending] = "uncertain";
      const reserved: Open = { ...entry, actions: { ...actions } };
      await save(reserved, time);
      if (rollback || now() < journal.updatedAt) return { status: "clock_rollback", retryAt: journal.updatedAt };
      let result;
      try { result = await browser[pending](candidate); }
      catch (error) {
        if (!(error instanceof Error)) throw error;
        return { status: "recorded", entry: reserved, outcome: { status: "uncertain", reason: "browser_confirmation" } };
      }
      dispatched = true;
      switch (result.status) {
        case "done": case "already": actions[pending] = result.status; break;
        case "uncertain":
          return { status: "recorded", entry: reserved, outcome: { status: "uncertain", reason: "browser_confirmation" } };
        case "blocked": {
          actions[pending] = "pending";
          const { follow, like, repost } = actions;
          if (follow === "uncertain" || like === "uncertain" || repost === "uncertain") return unresolved;
          const completedAt = Math.max(journal.updatedAt, now());
          const rejected: ReciprocityEntry = { ...entry, status: "rejected", completedAt, actions: { follow, like, repost } };
          await save(rejected, completedAt);
          return { status: "recorded", entry: rejected, outcome: result };
        }
      }
    }
  } finally {
    // A failed durable save retains account ownership for inspection; it never permits another dispatcher.
    if (!failedSave) await store.unlock();
  }
}
