import type { CommenterProof, ReplyCard } from "./browser";
import type { DiscoveryRow } from "./incoming-discovery";
import type { ReciprocityJournal } from "./reciprocity-journal";
import { nativeConflict } from "./native-history";

/** One exact incoming comment to verify afresh. `id` is a canonical numeric ID known before any read (a saved proof or a Graph
 * row); a bare activity card has none. */
export type Candidate = { readonly path: string; readonly commenter: string; readonly id: string | null; readonly cardAt: number };
/** What the canonical journal still lacks. A known no-effect refusal leaves its effect open; an intent, uncertain or confirmed
 * record closes it permanently. */
export type Needs = { readonly like: boolean; readonly reply: boolean; readonly lastAttempt: number;
  readonly likeRetryAt: number; readonly replyRetryAt: number };
const REFUSAL_RETRY_MS = 3_600_000;

const pathOf = (permalink: string) => new URL(permalink).pathname;

type EffectSummary = { hasActive: boolean; retryAt: number; lastAttempt: number };
export interface CandidateIndex {
  needs(target: Pick<Candidate, "id" | "path">): Needs;
  tracked(target: Pick<Candidate, "id" | "path">): boolean;
}

function recordEffect(byId: Map<string, EffectSummary>, byPath: Map<string, EffectSummary>,
  id: string, path: string, status: string, attemptedAt: number, completedAt?: number): void {
  const apply = (map: Map<string, EffectSummary>, key: string) => {
    let summary = map.get(key);
    if (summary === undefined) {
      summary = { hasActive: false, retryAt: 0, lastAttempt: 0 };
      map.set(key, summary);
    }
    if (status !== "rejected") summary.hasActive = true;
    else if (completedAt !== undefined) summary.retryAt = Math.max(summary.retryAt, completedAt + REFUSAL_RETRY_MS);
    summary.lastAttempt = Math.max(summary.lastAttempt, attemptedAt);
  };
  apply(byId, id);
  apply(byPath, path);
}

/** Single linear pass over the journal so candidate ranking, backlog and discovery filtering stay O(N) instead of O(N^2). */
export function createCandidateIndex(journal: ReciprocityJournal): CandidateIndex {
  const likesById = new Map<string, EffectSummary>(), likesByPath = new Map<string, EffectSummary>();
  const repliesById = new Map<string, EffectSummary>(), repliesByPath = new Map<string, EffectSummary>();
  const trackedIds = new Set<string>(), trackedPaths = new Set<string>();
  const nativeLikeIds = new Set<string>(), nativeLikePaths = new Set<string>();
  const nativeReplyIds = new Set<string>(), nativeReplyPaths = new Set<string>();

  for (const entry of journal.entries) {
    if (entry.proof === undefined) continue;
    trackedIds.add(entry.proof.replyId);
    trackedPaths.add(pathOf(entry.proof.replyPermalink));
  }
  for (const item of journal.commentLikes ?? []) {
    const id = item.proof.replyId, path = pathOf(item.proof.replyPermalink);
    trackedIds.add(id); trackedPaths.add(path);
    recordEffect(likesById, likesByPath, id, path, item.status, item.attemptedAt, item.status === "rejected" ? item.completedAt : undefined);
  }
  for (const item of journal.acknowledgements ?? []) {
    const id = item.proof.replyId, path = pathOf(item.proof.replyPermalink);
    trackedIds.add(id); trackedPaths.add(path);
    recordEffect(repliesById, repliesByPath, id, path, item.status, item.attemptedAt, item.status === "rejected" ? item.completedAt : undefined);
  }
  const native = journal.nativeExchange;
  if (native !== undefined) {
    const eventsById = new Map<string, (typeof native.events)[number]>();
    for (const event of native.events) {
      if (!eventsById.has(event.id)) eventsById.set(event.id, event);
      if (event.incoming !== null) {
        trackedIds.add(event.incoming.resourceId);
        trackedPaths.add(pathOf(event.incoming.key));
      }
    }
    for (const row of native.replies) {
      if (row.children.length === 0) continue;
      nativeReplyIds.add(row.incoming.resourceId);
      nativeReplyPaths.add(pathOf(row.incoming.key));
    }
    for (const row of native.actions) {
      if (row.status === "no_dispatch" || row.status === "rejected") continue;
      const incoming = eventsById.get(row.eventId)?.incoming;
      if (incoming === null || incoming === undefined) continue;
      const openStatus = row.status === "intent" || row.status === "armed" || row.status === "unknown";
      const id = incoming.resourceId, path = pathOf(incoming.key);
      if (row.step === "comment_like" || row.step === "hide" || openStatus) {
        nativeLikeIds.add(id); nativeLikePaths.add(path);
      }
      if (row.step === "reply" || row.step === "hide" || openStatus) {
        nativeReplyIds.add(id); nativeReplyPaths.add(path);
      }
    }
  }

  return {
    needs(target) {
      const likeId = target.id !== null ? likesById.get(target.id) : undefined, likePath = likesByPath.get(target.path);
      const replyId = target.id !== null ? repliesById.get(target.id) : undefined, replyPath = repliesByPath.get(target.path);
      const nativeLike = (target.id !== null && nativeLikeIds.has(target.id)) || nativeLikePaths.has(target.path);
      const nativeReply = (target.id !== null && nativeReplyIds.has(target.id)) || nativeReplyPaths.has(target.path);
      return {
        like: !nativeLike && !(likeId?.hasActive ?? false) && !(likePath?.hasActive ?? false),
        reply: !nativeReply && !(replyId?.hasActive ?? false) && !(replyPath?.hasActive ?? false),
        likeRetryAt: Math.max(0, likeId?.retryAt ?? 0, likePath?.retryAt ?? 0),
        replyRetryAt: Math.max(0, replyId?.retryAt ?? 0, replyPath?.retryAt ?? 0),
        lastAttempt: Math.max(0, likeId?.lastAttempt ?? 0, likePath?.lastAttempt ?? 0,
          replyId?.lastAttempt ?? 0, replyPath?.lastAttempt ?? 0),
      };
    },
    tracked(target) {
      return (target.id !== null && trackedIds.has(target.id)) || trackedPaths.has(target.path);
    },
  };
}

/** Deduplicated paths of all saved incoming-comment proofs in the journal without ranking or effect evaluation. */
export function savedCandidatePaths(journal: ReciprocityJournal): readonly string[] {
  const paths = new Set<string>();
  for (const entry of journal.entries) if (entry.proof !== undefined) paths.add(pathOf(entry.proof.replyPermalink));
  for (const item of journal.acknowledgements ?? []) paths.add(pathOf(item.proof.replyPermalink));
  for (const item of journal.commentLikes ?? []) paths.add(pathOf(item.proof.replyPermalink));
  for (const item of journal.commentObservations ?? []) paths.add(pathOf(item.proof.replyPermalink));
  return [...paths];
}

export function needs(journal: ReciprocityJournal, target: Pick<Candidate, "id" | "path">): Needs {
  const same = (proof: CommenterProof) => (target.id !== null && proof.replyId === target.id) || pathOf(proof.replyPermalink) === target.path;
  const likes = (journal.commentLikes ?? []).filter(item => same(item.proof));
  const replies = (journal.acknowledgements ?? []).filter(item => same(item.proof));
  const native = { postId: target.id ?? undefined, path: target.path };
  return { like: !nativeConflict(journal, { kind: "comment_like", ...native }) && !likes.some(item => item.status !== "rejected"),
    reply: !nativeConflict(journal, { kind: "reply", ...native }) && !replies.some(item => item.status !== "rejected"),
    likeRetryAt: Math.max(0, ...likes.flatMap(item => item.status === "rejected" ? [item.completedAt + REFUSAL_RETRY_MS] : [])),
    replyRetryAt: Math.max(0, ...replies.flatMap(item => item.status === "rejected" ? [item.completedAt + REFUSAL_RETRY_MS] : [])),
    lastAttempt: Math.max(0, ...likes.map(item => item.attemptedAt), ...replies.map(item => item.attemptedAt)) };
}

/** Whether any journal record already carries this comment's proof, so the saved-proof backlog keeps it reachable. */
export function tracked(journal: ReciprocityJournal, target: Pick<Candidate, "id" | "path">): boolean {
  return (journal.nativeExchange?.events.some(event => event.incoming !== null &&
    (event.incoming.resourceId === target.id || pathOf(event.incoming.key) === target.path)) ?? false) ||
    [...journal.entries.flatMap(entry => entry.proof === undefined ? [] : [entry.proof]),
    ...(journal.acknowledgements ?? []).map(item => item.proof), ...(journal.commentLikes ?? []).map(item => item.proof)]
    .some(proof => (target.id !== null && proof.replyId === target.id) || pathOf(proof.replyPermalink) === target.path);
}

/** Fresh activity first, then rows the official cursor already read past, newly discovered rows and every saved proof (bundles,
 * acknowledgements, likes and observations, whatever their age). One exact comment appears once; comments without any attempt
 * precede retries of refused ones, so one persistently refused comment cannot starve the rest. Complete comments sort last. */
export function candidates(journal: ReciprocityJournal, sources: {
  readonly activity: readonly ReplyCard[]; readonly pending: readonly DiscoveryRow[]; readonly discovered: readonly DiscoveryRow[];
}, exclude: (path: string) => boolean = () => false, index: CandidateIndex = createCandidateIndex(journal)): readonly Candidate[] {
  const saved = [...journal.entries.flatMap(entry => entry.proof === undefined ? [] : [entry.proof]),
    ...(journal.acknowledgements ?? []).map(item => item.proof), ...(journal.commentLikes ?? []).map(item => item.proof),
    ...(journal.commentObservations ?? []).map(item => item.proof)];
  const merged = new Map<string, Candidate>();
  for (const item of [
    ...sources.activity.map(card => ({ path: card.replyPath, commenter: card.commenter, id: null, cardAt: card.cardAt })),
    ...[...sources.pending, ...sources.discovered].map(row => ({ path: row.path, commenter: row.commenter, id: row.id, cardAt: 0 })),
    ...saved.map(proof => ({ path: pathOf(proof.replyPermalink), commenter: proof.commenter, id: proof.replyId, cardAt: proof.repliedAt })),
  ]) {
    if (exclude(item.path)) continue;
    const prior = merged.get(item.path);
    merged.set(item.path, prior === undefined ? item : { ...prior, id: prior.id ?? item.id,
      cardAt: prior.cardAt > 0 ? prior.cardAt : item.cardAt });
  }
  const order = (open: Needs) => open.like || open.reply ? open.lastAttempt : Number.MAX_SAFE_INTEGER;
  return [...merged.values()].map(item => ({ item, rank: order(index.needs(item)) }))
    .sort((a, b) => a.rank - b.rank).map(({ item }) => item);
}
