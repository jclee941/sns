import { PersonaEvidenceError, type PersonaEvidenceBinding, type PersonaEvidenceSource,
  type openPersonaEvidenceStore } from "../content/persona-evidence";
import type { NativePersonaPage, NativePersonaReadPort, NativePersonaRow } from "./native-api-types";
import { postReference, WEB_ID, WEB_USERNAME } from "./web-api-contracts";
import type { NormalDraft } from "../content/normal-posts";
import type { ReciprocityJournal } from "./reciprocity-journal";
import { recentOwnPosts, type RecentOwnPosts } from "./recent-own-posts";

export type PersonaEvidenceStore = Awaited<ReturnType<typeof openPersonaEvidenceStore>>;
export type GeneratedPersonaReceipt = {
  readonly account: PersonaEvidenceBinding;
  /** Legacy reply receipts retain a canonical permalink but no numeric child ID. */
  readonly id: string | null;
  readonly permalink: string;
  readonly text: string;
  readonly publishedAt: number | null;
  readonly attemptedAt: number;
  readonly confirmedAt: number;
  readonly parentPermalink: string | null;
};
export type PersonaCollectionOptions = {
  readonly account: PersonaEvidenceBinding;
  readonly store: PersonaEvidenceStore;
  readonly reader: NativePersonaReadPort;
  /** Per-invocation work budget; it never limits the total resumable endpoint history. */
  readonly maxPages: number;
  readonly maxMillis: number;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
  readonly refresh?: boolean;
  /** Fresh first-page observation for generation; leaves archival scope cursors and fairness untouched. */
  readonly ownerProfileHeadOnly?: boolean;
  readonly onOwnerHead?: (posts: RecentOwnPosts) => void;
  readonly knownRoots?: readonly string[];
  readonly generatedReceipts?: readonly GeneratedPersonaReceipt[];
  /** Existing runtime/lease/provider checks, repeated before every provider page. */
  readonly beforeRead?: () => Promise<{ readonly reason: string; readonly retryAt?: number } | null>;
};
export type PersonaCollectionResult = {
  readonly status: "partial" | "endpoint-exhausted" | "unavailable";
  readonly pages: number;
  readonly accepted: number;
  readonly revision: number;
  readonly reason?: string;
  readonly retryAt?: number;
  readonly gaps: readonly string[];
};
const SOURCE = "threads-native-api" as const;
const nativeReadDetails = new Set([
  "native_read_navigation", "native_read_viewer_unavailable", "native_read_viewer",
  "native_read_own_post_profile_redirect", "native_read_ssr_incomplete", "native_read_ssr_viewer",
  "native_read_post_association", "native_read_post_conflict", "native_read_post_depth",
  "native_read_post_depth_conflict", "native_read_module_unavailable", "native_read_query_contract",
  "native_read_query_variables", "native_read_provider_wait", "native_read_provider_rejected",
  "native_read_query_cleanup", "native_read_query_empty", "native_read_query_timeout",
  "native_read_query_payload", "native_read_query_execution", "native_read_query_data",
  "native_read_profile_identity", "native_read_profile_owner",
  "native_read_replies_parent", "native_read_replies_connection", "native_read_reply_thread",
  "native_read_reply_inventory_incomplete", "native_read_reply_shape", "native_read_reply_linkage",
  "native_read_parent_conflict", "native_read_parent_child_association", "native_read_parent_depth",
  "native_read_parent_incomplete", "native_read_parent_membership", "native_read_parent_level",
  "native_read_persona_root_changed", "native_read_persona_reply_parent", "native_read_persona_author",
  "native_read_not_reply", "native_read_parent_child_changed", "native_read_parent_changed",
  "native_read_feed_association", "native_read_feed_thread", "native_read_feed_post",
]);
const readReasons = new Set([
  "identity_mismatch", "missing_data", "invalid_input", "browser_error", "closed", "rate_limit",
]);
export const PERSONA_COLLECTION_GAPS = [
  "global-authored-replies-unavailable",
  "historical-telegram-unavailable",
  "deleted-or-provider-invisible-content-unavailable",
] as const;
const hash = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
const time = (value: number) => Number.isSafeInteger(value) && value >= 0;
const fail = (reason: "binding" | "invalid" | "cursor" | "conflict"): never => { throw new PersonaEvidenceError(reason); };
const sameBinding = (a: PersonaEvidenceBinding, b: PersonaEvidenceBinding) =>
  a.persona === b.persona && a.accountNamespace === b.accountNamespace && a.accountId === b.accountId &&
  a.username === b.username && a.browserAccountId === b.browserAccountId;

function sourceFor(row: NativePersonaRow, account: PersonaEvidenceBinding, revisionId: string,
  observedAt: number, receipts: readonly GeneratedPersonaReceipt[]): PersonaEvidenceSource {
  const generated = receipts.some(receipt => sameBinding(receipt.account, account) &&
    (receipt.id === null || receipt.id === row.id) && receipt.permalink === row.permalink && receipt.text === row.text &&
    (receipt.publishedAt === null || receipt.publishedAt === row.publishedAt) &&
    time(receipt.attemptedAt) && time(receipt.confirmedAt) && receipt.attemptedAt <= row.publishedAt &&
    row.publishedAt <= receipt.confirmedAt && receipt.parentPermalink === row.parentPermalink &&
    (!row.isReply || row.parentPermalink !== null));
  return {
    source: SOURCE, id: row.permalink,
    revisionId: `${revisionId}:${hash({ providerId: row.providerId, mediaId: row.mediaId, id: row.id, code: row.code })}`,
    authorId: row.authorId, kind: "owned-text",
    origin: generated ? "generated" : "unknown",
    // Native quote/reply facts are proven; absence of a managed receipt never proves manual origin.
    classification: row.quoted ? "quote" : row.isReply ? "reply" : "original",
    text: row.text, authoredAt: row.publishedAt, observedAt: row.imageContext?.observedAt ?? observedAt,
    ...(row.imageContext === undefined ? {} : { imageContext: row.imageContext }),
  };
}

function validatePage(page: NativePersonaPage, account: PersonaEvidenceBinding, scope: string,
  after: string | null): readonly NativePersonaRow[] {
  const ownerId = account.browserAccountId ?? (account.accountNamespace === "browser" ? account.accountId : null);
  if (page.source !== SOURCE || ownerId === null || page.ownerId !== ownerId ||
    page.ownerUsername !== account.username) return fail("binding");
  if (page.scope !== scope || page.requestedAfter !== after || !time(page.observedAt) ||
    typeof page.more !== "boolean" || typeof page.childrenComplete !== "boolean" ||
    (page.more ? typeof page.nextAfter !== "string" || !/^[\x21-\x7e]{1,1024}$/.test(page.nextAfter) ||
      page.nextAfter === after : page.nextAfter !== null)) return fail("cursor");
  const rows = new Map<string, NativePersonaRow>(), identifiers = new Map<string, string>();
  for (const row of page.rows) {
    // Never archive foreign participants, including their body text.
    if (row.authorId !== ownerId || row.username !== account.username) continue;
    const ref = postReference(row.permalink);
    if (!ref || ref.username !== account.username || ref.mediaId !== row.mediaId || ref.code !== row.code ||
      !WEB_ID.test(row.id) || !WEB_ID.test(row.authorId) || !WEB_USERNAME.test(row.username) ||
      typeof row.providerId !== "string" || !row.providerId || row.providerId.length > 256 ||
      typeof row.text !== "string" || !time(row.publishedAt) || row.publishedAt > page.observedAt ||
      typeof row.isReply !== "boolean" || typeof row.quoted !== "boolean" ||
      (row.replyLevel !== null && (!time(row.replyLevel) || (row.isReply ? row.replyLevel === 0 : row.replyLevel !== 0))) ||
      (row.parentPermalink !== null && (!row.isReply || !postReference(row.parentPermalink))) ||
      (row.imageContext !== undefined && (!time(row.imageContext.observedAt) ||
        row.imageContext.observedAt < row.publishedAt || row.imageContext.observedAt > page.observedAt))) return fail("invalid");
    if (scope.startsWith("known-root-direct:") && (!row.isReply || row.parentPermalink === null)) return fail("invalid");
    const prior = rows.get(row.permalink);
    if (prior && JSON.stringify(prior) !== JSON.stringify(row)) return fail("conflict");
    for (const key of [`provider:${row.providerId}`, `media:${row.mediaId}`, `journal:${row.id}`]) {
      if (identifiers.has(key) && identifiers.get(key) !== row.permalink) return fail("conflict");
      identifiers.set(key, row.permalink);
    }
    rows.set(row.permalink, row);
  }
  return [...rows.values()];
}

/** Private pages and their cursor enter the existing manifest transaction together.
 * Safe to call once from an existing orchestrator; it owns no daemon, scheduler or global lock. */
export async function collectPersonaEvidence(options: PersonaCollectionOptions): Promise<PersonaCollectionResult> {
  if (!Number.isSafeInteger(options.maxPages) || options.maxPages < 1 ||
    !Number.isSafeInteger(options.maxMillis) || options.maxMillis < 1) return fail("invalid");
  const now = options.now ?? Date.now, startedAt = now(), account = options.account;
  if (!time(startedAt)) return fail("invalid");
  const ownerId = account.browserAccountId ?? (account.accountNamespace === "browser" ? account.accountId : null);
  if (ownerId === null || !WEB_ID.test(ownerId)) return fail("binding");
  let state = await options.store.read();
  if (!sameBinding(state.binding, account)) return fail("binding");
  const receipts = options.generatedReceipts ?? [], gaps = new Set<string>(PERSONA_COLLECTION_GAPS);
  const scopes = options.ownerProfileHeadOnly ? [
    { scope: `owner-profile:${ownerId}:head`, read: (after: string | null) => options.reader.ownerPostsPage(after) },
  ] : [
    { scope: `owner-profile:${ownerId}`, read: (after: string | null) => options.reader.ownerPostsPage(after) },
    ...[...new Set(options.knownRoots ?? [])].map(permalink => {
      const root = postReference(permalink);
      if (!root) return fail("invalid");
      return { scope: `known-root-direct:${root.mediaId}`,
        read: (after: string | null) => options.reader.authoredRepliesPage(permalink, after) };
    }),
    ...[...new Map(receipts.filter(receipt => sameBinding(receipt.account, account)).map(receipt =>
      [receipt.permalink, receipt])).values()].map(receipt => {
      const ref = postReference(receipt.permalink);
      if (!ref) return fail("invalid");
      return { scope: `known-receipt:${ref.mediaId}`, read: async (after: string | null) => {
        if (after !== null) return fail("cursor");
        const found = await options.reader.ownedPost(receipt.permalink);
        return found.status === "blocked" ? found : { status: "ok" as const, value: {
          source: SOURCE, ownerId, ownerUsername: account.username, observedAt: now(),
          scope: `known-receipt:${ref.mediaId}`, requestedAfter: null, nextAfter: null,
          more: false, childrenComplete: true, rows: [found.value],
        } };
      } };
    }),
  ];
  for (const checkpoint of state.checkpoints) if (checkpoint.source === SOURCE && checkpoint.scope.endsWith(":inner-unavailable")) {
    gaps.add(`unsupported-inner-reply-continuation:${checkpoint.scope.slice(0, -":inner-unavailable".length)}`);
  }
  for (const endpoint of scopes) {
    const previous = state.checkpoints.filter(page => page.source === SOURCE && page.scope === endpoint.scope).at(-1);
    if (previous?.status === "unavailable") gaps.add(`unavailable:${endpoint.scope}`);
  }
  let pages = 0, accepted = 0;
  const result = (status: PersonaCollectionResult["status"], reason?: string, retryAt?: number): PersonaCollectionResult => ({
    status, pages, accepted, revision: state.revision, ...(reason === undefined ? {} : { reason }),
    ...(retryAt === undefined ? {} : { retryAt }), gaps: [...gaps],
  });
  // Commits move checkpoints to the end. Least-recently observed scopes get the next bounded turn,
  // including timestamp ties, so a slow unavailable target cannot monopolize every invocation.
  for (const endpoint of scopes.sort((a, b) =>
    state.checkpoints.findLastIndex(page => page.source === SOURCE && page.scope === a.scope) -
    state.checkpoints.findLastIndex(page => page.source === SOURCE && page.scope === b.scope))) {
    const previous = options.ownerProfileHeadOnly ? undefined :
      state.checkpoints.filter(page => page.source === SOURCE && page.scope === endpoint.scope).at(-1);
    if (!options.refresh && previous?.status === "endpoint-exhausted") continue;
    const scanId = previous && previous.status !== "endpoint-exhausted" ? previous.scanId : crypto.randomUUID();
    let after = previous?.status !== "endpoint-exhausted" ? previous?.nextAfter ?? null : null;
    const unavailable = async (reason: string, retryAt?: number) => {
      await options.store.commit({ account, sources: [], page: {
        source: SOURCE, scope: endpoint.scope, scanId, requestedAfter: after, nextAfter: after,
        status: "unavailable", observedAt: now(),
      } });
      state = await options.store.read();
      gaps.add(`unavailable:${endpoint.scope}`);
      return result(pages > 0 ? "partial" : "unavailable", reason, retryAt);
    };
    while (true) {
      if (options.signal?.aborted) return result("partial", "cancelled");
      if (pages >= options.maxPages || now() - startedAt >= options.maxMillis) return result("partial", "budget");
      const held = await options.beforeRead?.();
      if (held) return unavailable(held.reason, held.retryAt);
      const found = await endpoint.read(after);
      if (options.signal?.aborted) return result("partial", "cancelled");
      if (found.status === "blocked") {
        const endpointKind = endpoint.scope.startsWith("owner-profile:") ? "owner-profile" :
          endpoint.scope.startsWith("known-root-direct:") ? "known-root-direct" :
          endpoint.scope.startsWith("known-receipt:") ? "known-receipt" : "unknown";
        const failureScope = found.nativeScope ?? "unknown";
        console.error(JSON.stringify({
          event: "persona_collection_read_blocked", endpoint: endpointKind,
          reason: readReasons.has(found.reason) ? found.reason : "unknown",
          detail: nativeReadDetails.has(found.detail) ? found.detail : "unknown",
          failureScope,
        }));
        const outcome = await unavailable(found.reason, found.reason === "rate_limit" ? found.retryAt : undefined);
        const targetUnavailable = found.nativeScope === "target" &&
          (endpointKind === "known-root-direct" || endpointKind === "known-receipt");
        const ownProfileRedirect = endpointKind !== "owner-profile" && found.nativeScope !== "instance" &&
          found.detail === "native_read_own_post_profile_redirect";
        if (found.reason !== "missing_data" || (!targetUnavailable && !ownProfileRedirect)) return outcome;
        break;
      }
      const page = found.value, rows = validatePage(page, account,
        options.ownerProfileHeadOnly ? `owner-profile:${ownerId}` : endpoint.scope, after);
      if (endpoint.scope.startsWith("known-root-direct:") && rows.some(row =>
        postReference(row.parentPermalink!)?.mediaId !== endpoint.scope.slice("known-root-direct:".length))) return fail("invalid");
      const current = state.checkpoints.find(value => value.source === SOURCE && value.scope === endpoint.scope && value.scanId === scanId);
      if (page.more && current?.seen.includes(page.nextAfter!)) return fail("cursor");
      const revision = hash({ scope: endpoint.scope, scanId });
      const sources = rows.map(row => sourceFor(row, account, revision, page.observedAt, receipts));
      for (const row of rows) if (row.imageContext?.status === "unavailable") {
        gaps.add(`unavailable-post-image:${row.mediaId}`);
      }
      if (sources.some(source => state.sources.some(prior => prior.source === SOURCE && prior.id === source.id &&
        prior.revisionId.startsWith(`${revision}:`) && prior.revisionId !== source.revisionId))) return fail("conflict");
      if (!page.childrenComplete) {
        gaps.add(`unsupported-inner-reply-continuation:${endpoint.scope}`);
        await options.store.commit({ account, sources: [], page: {
          source: SOURCE, scope: `${endpoint.scope}:inner-unavailable`, scanId,
          requestedAfter: null, nextAfter: null, status: "unavailable", observedAt: page.observedAt,
        } });
        state = await options.store.read();
      }
      await options.store.commit({ account,
        sources,
        page: { source: SOURCE, scope: endpoint.scope, scanId, requestedAfter: after,
          nextAfter: page.nextAfter, status: page.more ? "partial" : "endpoint-exhausted", observedAt: page.observedAt },
      });
      pages++; accepted += rows.length;
      state = await options.store.read();
      gaps.delete(`unavailable:${endpoint.scope}`);
      if (options.ownerProfileHeadOnly) {
        options.onOwnerHead?.(recentOwnPosts(account.username, SOURCE, page.observedAt,
          rows.map(row => ({ ...row, original: !row.isReply && !row.quoted }))));
        return result(page.more || gaps.size > PERSONA_COLLECTION_GAPS.length ? "partial" : "endpoint-exhausted");
      }
      if (!page.more) break;
      after = page.nextAfter;
    }
  }
  return result(gaps.size === PERSONA_COLLECTION_GAPS.length ? "endpoint-exhausted" : "partial");
}

/** Small collection callback for an existing scheduled consumer; no ports are opened until called. */
export function personaCollectionCallback(options: () => Promise<PersonaCollectionOptions>) {
  return async () => collectPersonaEvidence(await options());
}

/** Only confirmed local locators with exact text/ancestry/time associations are managed-origin candidates.
 * Missing draft/receipt or incomplete legacy bundle locators never imply human authorship. */
export function generatedPersonaReceipts(account: PersonaEvidenceBinding, drafts: readonly NormalDraft[],
  journal: ReciprocityJournal): readonly GeneratedPersonaReceipt[] {
  if (journal.accountId !== account.accountId) return fail("binding");
  const receipts: GeneratedPersonaReceipt[] = [];
  for (const draft of drafts) {
    if (draft.status !== "published" || (draft.persona ?? "eunji") !== account.persona ||
      !draft.mainId || !draft.mainPermalink || postReference(draft.mainPermalink)?.username !== account.username) continue;
    const attemptedAt = Date.parse(draft.mainAttemptedAt ?? ""), confirmedAt = Date.parse(draft.mainPublishedAt ?? draft.publishedAt ?? "");
    if (!time(attemptedAt) || !time(confirmedAt) || confirmedAt < attemptedAt) continue;
    receipts.push({ account, id: draft.mainId, permalink: draft.mainPermalink, text: draft.main,
      publishedAt: draft.photoReceipt?.takenAt ?? null, attemptedAt, confirmedAt, parentPermalink: null });
  }
  for (const reply of journal.acknowledgements ?? []) {
    if (reply.status !== "succeeded" || postReference(reply.comment.permalink)?.username !== account.username) continue;
    receipts.push({ account, id: null, permalink: reply.comment.permalink, text: reply.comment.text,
      publishedAt: null, attemptedAt: reply.attemptedAt, confirmedAt: reply.completedAt,
      parentPermalink: reply.proof.replyPermalink });
  }
  return receipts;
}
