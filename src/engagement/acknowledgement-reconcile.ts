import { isDeepStrictEqual } from "node:util";
import type { createThreadsHttp, ThreadsHttpFailure, ThreadsIdentity, ThreadsPost } from "../integrations/threads-http";
import type { WebAccount } from "../integrations/threads-session";
import type { BrowserBlocked } from "./browser";
import { assertNativeAvailable, assertNativeBinding, NativeHistoryError } from "./native-history";
import { GRAPH_RATE_CODES, GRAPH_RESTRICTED, GRAPH_WAIT_MS, graphTime, officialPermalink } from "./official-incoming";
import type { ReciprocityAcknowledgement, ReciprocityJournal, ReciprocityStore } from "./reciprocity-journal";

type UncertainAcknowledgement = Extract<ReciprocityAcknowledgement, { readonly status: "uncertain" }>;
type GraphReads = Pick<ReturnType<typeof createThreadsHttp>, "identity" | "post" | "replies">;

/** Resolve only an existing unknown dispatch. The lazy port has no social write capability; hold the account lock
 * through fresh Graph identity, exact incoming ancestry, exhausted child inventory, canonical readback and receipt CAS.
 * The caller retains the inherited publish lease and supplies the production Graph hold writer. */
export async function reconcileGraphAcknowledgement(input: {
  readonly expected: UncertainAcknowledgement; readonly account: ThreadsIdentity;
  readonly webAccount: WebAccount; readonly execute: boolean;
}, ports: {
  readonly store: ReciprocityStore; readonly now: () => number; readonly http: () => GraphReads;
  readonly graphRetryAt?: number; readonly onGraphHold?: (retryAt: number) => Promise<void>;
}): Promise<object> {
  const { expected, account, webAccount } = input, owner = account.username.toLowerCase();
  const same = (journal: ReciprocityJournal) =>
    journal.acknowledgements?.filter(item => isDeepStrictEqual(item, expected)).length === 1;
  const unresolved = (reason: string) => ({ status: "unresolved" as const, reason });
  const mismatch: BrowserBlocked = { status: "blocked", reason: "identity_mismatch", detail: "acknowledgement_owner" };
  async function blocked(failure: ThreadsHttpFailure): Promise<BrowserBlocked> {
    switch (failure.status) {
      case "api_error":
        if (failure.apiSubcode === 2207051) return { status: "blocked", reason: "browser_error", detail: GRAPH_RESTRICTED };
        if (failure.httpStatus === 429 || failure.apiCode !== null && GRAPH_RATE_CODES.includes(failure.apiCode)) {
          const retryAt = Math.max(ports.graphRetryAt ?? 0, failure.retryAt ?? ports.now() + GRAPH_WAIT_MS);
          if (input.execute) await ports.onGraphHold?.(retryAt);
          return { status: "blocked", reason: "rate_limit", detail: "graph_acknowledgement_rate_limit", retryAt };
        }
        return { status: "blocked", reason: "missing_data", detail: "graph_acknowledgement_refused" };
      case "account_mismatch": return mismatch;
      case "invalid_input": return { status: "blocked", reason: "invalid_input", detail: "graph_acknowledgement_input" };
      case "invalid_response": case "missing_data":
        return { status: "blocked", reason: "missing_data", detail: `graph_acknowledgement_${failure.status}` };
      case "network": case "uncertain":
        return { status: "blocked", reason: "browser_error", detail: `graph_acknowledgement_${failure.status}` };
      default: { const impossible: never = failure; return impossible; }
    }
  }
  function available(journal: ReciprocityJournal, at: number): void {
    assertNativeBinding(journal, { accountId: account.id, webId: webAccount.webId,
      persona: "eunji", accountNamespace: "app" });
    assertNativeAvailable(journal, at, "graph");
  }
  if (!await ports.store.lock()) return { status: "busy" };
  try {
    const journal = await ports.store.read();
    if (journal.accountId !== account.id || webAccount.username !== owner) return mismatch;
    if (!same(journal)) return { status: "not_found" };
    const observedAt = ports.now();
    if (!Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt < journal.updatedAt)
      return { status: "clock_rollback", retryAt: journal.updatedAt };
    available(journal, observedAt);
    if ((ports.graphRetryAt ?? 0) > observedAt)
      return { status: "wait", reason: "cooldown", retryAt: ports.graphRetryAt };
    const http = ports.http(), identity = await http.identity();
    if (identity.status !== "ok") return blocked(identity);
    if (identity.value.id !== account.id || identity.value.username.toLowerCase() !== owner) return mismatch;
    const proof = expected.proof, incoming = await http.post(proof.replyId);
    if (incoming.status !== "ok") return blocked(incoming);
    const reply = incoming.value, rootId = reply.root_post?.id;
    if (reply.id !== proof.replyId || reply.username?.toLowerCase() !== proof.commenter ||
      officialPermalink(reply) !== proof.replyPermalink || reply.text !== expected.incomingText ||
      graphTime(reply.timestamp) !== proof.repliedAt || reply.is_reply !== true || reply.is_quote_post === true ||
      reply.replied_to?.id !== proof.parentId || rootId === undefined || rootId === reply.id)
      return unresolved("incoming_mismatch");
    const parent = await http.post(proof.parentId);
    if (parent.status !== "ok") return blocked(parent);
    const direct = parent.value, parentAt = graphTime(direct.timestamp);
    // The exact parent ID and current owner are proven above; a proof saved before the owner's handle changed keeps the
    // old handle in its permalink, so only the post shortcode must still agree.
    const code = (permalink: string | null) => permalink === null ? null : /\/post\/([A-Za-z0-9_-]+)$/u.exec(permalink)?.[1] ?? null;
    if (direct.id !== proof.parentId || direct.username?.toLowerCase() !== owner ||
      code(officialPermalink(direct)) === null || code(officialPermalink(direct)) !== code(proof.parentPermalink) || parentAt === null || parentAt > proof.repliedAt ||
      direct.is_quote_post === true || (direct.is_reply === true ? direct.root_post?.id !== rootId :
        direct.is_reply !== false || direct.id !== rootId)) return unresolved("parent_mismatch");
    const root = direct.id === rootId ? parent : await http.post(rootId);
    if (root.status !== "ok") return blocked(root);
    const rootAt = graphTime(root.value.timestamp);
    if (root.value.id !== rootId || root.value.is_reply !== false || root.value.is_quote_post === true ||
      officialPermalink(root.value) === null || rootAt === null || rootAt > parentAt) return unresolved("root_mismatch");
    const receipt = (post: ThreadsPost) => {
      const permalink = officialPermalink(post), at = graphTime(post.timestamp);
      // Graph timestamps without fractional seconds represent the entire provider second. Only the reservation's own
      // second may precede its milliseconds; fractional timestamps get no tolerance and future observations never qualify.
      const since = /:\d{2}(?:Z|[+-]\d{2}:?\d{2})$/.test(post.timestamp ?? "") ?
        Math.floor(expected.attemptedAt / 1000) * 1000 : expected.attemptedAt;
      return /^[1-9]\d{0,63}$/.test(post.id) && post.id !== proof.replyId && post.id !== proof.parentId &&
        post.id !== rootId && permalink !== null && post.username?.toLowerCase() === owner &&
        post.text === expected.comment.text && post.is_reply === true && post.is_quote_post !== true &&
        post.replied_to?.id === proof.replyId && post.root_post?.id === rootId &&
        at !== null && at >= since && at <= observedAt ? { id: post.id, permalink, at } : null;
    };
    const matches = new Map<string, NonNullable<ReturnType<typeof receipt>>>(), cursors = new Set<string>();
    let after: string | undefined, complete = false;
    for (let page = 0; page < 5; page++) {
      const found = await http.replies(proof.replyId, 100, after);
      if (found.status !== "ok") return blocked(found);
      for (const row of found.value.data) {
        const candidate = receipt(row);
        if (candidate === null) continue;
        const prior = matches.get(candidate.id);
        if (prior !== undefined && !isDeepStrictEqual(prior, candidate)) return unresolved("child_changed");
        matches.set(candidate.id, candidate);
      }
      // The HTTP helper retains real `after` cursors even without a next URL. Only an absent cursor proves exhaustion,
      // including an empty terminal page; an empty page with a cursor must still be followed.
      const next = found.value.after;
      if (next === undefined) { complete = true; break; }
      if (cursors.has(next)) return unresolved("replies_cursor_loop");
      cursors.add(next); after = next;
    }
    if (!complete) return unresolved("replies_incomplete");
    if (matches.size !== 1) return unresolved(matches.size === 0 ? "receipt_absent" : "receipt_ambiguous");
    const candidate = matches.values().next().value;
    if (candidate === undefined) return unresolved("receipt_absent");
    const canonical = await http.post(candidate.id);
    if (canonical.status !== "ok") return blocked(canonical);
    if (!isDeepStrictEqual(receipt(canonical.value), candidate)) return unresolved("canonical_child_mismatch");
    const completedAt = ports.now(), current = await ports.store.read();
    if (!same(current)) return { status: "not_found" };
    if (!Number.isSafeInteger(completedAt) || completedAt < observedAt || completedAt < current.updatedAt)
      return { status: "clock_rollback", retryAt: current.updatedAt };
    available(current, completedAt);
    const acknowledgement: ReciprocityAcknowledgement = { ...expected, status: "succeeded", completedAt,
      comment: { status: "already", text: expected.comment.text, permalink: candidate.permalink } };
    if (input.execute) await ports.store.save({ ...current, updatedAt: completedAt,
      acknowledgements: current.acknowledgements?.map(item => isDeepStrictEqual(item, expected) ? acknowledgement : item) });
    return { status: input.execute ? "recorded" : "planned", acknowledgement };
  } catch (error) {
    if (error instanceof NativeHistoryError) return { status: "blocked", reason: error.reason,
      ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }) };
    throw error;
  } finally { await ports.store.unlock(); }
}
