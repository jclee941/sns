// allow: SIZE_OK - One read-only compatibility boundary parses the retired persisted schema and its effect identities.
import { createHash } from "node:crypto";
import type { ReciprocityEntry, ReciprocityJournal } from "./reciprocity-journal";
import type { ProviderHolds } from "../config/provider-holds";
import { findInheritedLockFd } from "../config/file-lock";
import { isRecord as object } from "../config/record";

export class NativeHistoryError extends Error {
  constructor(readonly reason: "native_history_invalid" | "native_history_binding" | "native_history_active_claim" |
    "native_history_hold" | "native_history_target" | "native_history_lease", readonly retryAt?: number) {
    super(`Native history refusal: ${reason}`);
  }
}
type Incoming = { readonly key: string; readonly author: string; readonly parentKey: string; readonly resourceId: string };
type Target = { readonly actor: string; readonly actorId: string; readonly postId: string; readonly permalink: string };
type Event = { readonly id: string; readonly kind: "proactive" | "earned" | "follow" | "reply" | "comment_like" | "hide" | "discovery";
  readonly actor: string; readonly actorId: string; readonly target: Target | null; readonly incoming: Incoming | null;
  readonly createdAt: number; readonly evidence: string };
type Step = "repost" | "follow" | "like" | "comment" | "reply" | "comment_like" | "hide";
type Action = { readonly id: string; readonly eventId: string; readonly claimId: string; readonly step: Step; readonly effectKey: string;
  readonly status: "intent" | "armed" | "unknown" | "done" | "already" | "requested" | "no_dispatch" | "rejected";
  readonly createdAt: number; readonly armedAt: number | null;
  readonly proof: { readonly kind: "receipt" | "live" | "unsent" | "rejection"; readonly ref: string; readonly observedAt: number } | null;
  readonly childKey: string | null; readonly textHash: string | null; readonly grantId: string | null; readonly episode: string | null };
type Isolation = { readonly legacyRef: string; readonly actor: string; readonly postId: string; readonly attemptedAt: number;
  readonly step: "comment"; readonly status: "unknown" };
export type NativeHistory = {
  readonly version: 1;
  readonly binding: { readonly accountId: string; readonly webId: string; readonly username: string; readonly persona: "eunji"; readonly accountNamespace: "app" };
  readonly initializedAt: number;
  readonly runs: readonly { readonly id: string; readonly epoch: number; readonly startedAt: number }[];
  readonly events: readonly Event[];
  readonly claims: readonly { readonly id: string; readonly runId: string; readonly ownerId: string; readonly eventId: string;
    readonly slot: 0 | 1 | 2; readonly status: "active" | "released" | "retired"; readonly createdAt: number; readonly endedAt: number | null }[];
  readonly actions: readonly Action[];
  readonly replies: readonly { readonly incoming: Incoming; readonly children: readonly string[]; readonly observedAt: number;
    readonly complete: boolean; readonly owner: string }[];
  readonly grants: readonly { readonly id: string; readonly kind: "repair" | "follow_rearm"; readonly legacyRef: string;
    readonly actor: string; readonly actorId: string; readonly postId: string | null; readonly step: "like" | "repost" | "follow";
    readonly createdAt: number; readonly expiresAt: number; readonly provenance: { readonly source: "owner-session"; readonly reference: string } }[];
  readonly relations: readonly { readonly actorId: string; readonly observedAt: number; readonly following: boolean;
    readonly requested: boolean; readonly followedBy: boolean; readonly episode: string }[];
  readonly holds: { readonly web: number; readonly graph: number; readonly restriction: string | null; readonly epoch: number };
  readonly checkpoints: readonly { readonly id: string; readonly value: string; readonly eventIds: readonly string[];
    readonly at: number; readonly actionCount?: number }[];
  readonly legacyIsolations?: readonly Isolation[];
};
function invalid(): never { throw new NativeHistoryError("native_history_invalid"); }
const fields = (v: Record<string, unknown>, names: string) => Object.keys(v).sort().join(",") === names.split(" ").sort().join(",");
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 2048;
const id = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,63}$/.test(v);
const actor = (v: unknown): v is string => typeof v === "string" && /^[a-z0-9._]{1,30}$/.test(v);
const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const member = <T>(v: unknown, values: readonly T[]): v is T => values.some(item => item === v);
const list = <T>(v: unknown, parse: (item: unknown) => T): readonly T[] => Array.isArray(v) ? Array.from<unknown, T>(v, parse) : invalid();
const legacyRef = (entry: ReciprocityEntry) => createHash("sha256").update(JSON.stringify(entry)).digest("hex");
const canonical = (v: unknown): v is string => typeof v === "string" &&
  /^https:\/\/www\.threads\.com\/@[a-z0-9._]{1,30}\/post\/[A-Za-z0-9_-]+$/.test(v);
function incoming(v: unknown): Incoming {
  if (!object(v) || !fields(v, "key author parentKey resourceId") || !canonical(v.key) || !actor(v.author) ||
    !canonical(v.parentKey) || !id(v.resourceId) || !v.key.includes(`/@${v.author}/post/`)) return invalid();
  return { key: v.key, author: v.author, parentKey: v.parentKey, resourceId: v.resourceId };
}
function target(v: unknown): Target {
  if (!object(v) || !fields(v, "actor actorId postId permalink") || !actor(v.actor) || !id(v.actorId) ||
    !id(v.postId) || !canonical(v.permalink) || !v.permalink.includes(`/@${v.actor}/post/`)) return invalid();
  return { actor: v.actor, actorId: v.actorId, postId: v.postId, permalink: v.permalink };
}
function event(v: unknown): Event {
  if (!object(v) || !fields(v, "id kind actor actorId target incoming createdAt evidence") || !text(v.id) ||
    !member(v.kind, ["proactive", "earned", "follow", "reply", "comment_like", "hide", "discovery"] as const) ||
    !actor(v.actor) || !id(v.actorId) || !time(v.createdAt) || !text(v.evidence)) return invalid();
  const post = v.target === null ? null : target(v.target), reply = v.incoming === null ? null : incoming(v.incoming);
  if (post !== null && (post.actor !== v.actor || post.actorId !== v.actorId) ||
    reply !== null && reply.author !== v.actor || ["earned", "reply", "comment_like", "hide"].includes(v.kind) && reply === null ||
    v.kind === "proactive" && post === null) return invalid();
  return { id: v.id, kind: v.kind, actor: v.actor, actorId: v.actorId, target: post, incoming: reply, createdAt: v.createdAt, evidence: v.evidence };
}
function action(v: unknown): Action {
  if (!object(v) || !fields(v, "id eventId claimId step effectKey status createdAt armedAt proof childKey textHash grantId episode") ||
    !text(v.id) || !text(v.eventId) || !text(v.claimId) || !text(v.effectKey) || !time(v.createdAt) ||
    !member(v.step, ["repost", "follow", "like", "comment", "reply", "comment_like", "hide"] as const) ||
    !member(v.status, ["intent", "armed", "unknown", "done", "already", "requested", "no_dispatch", "rejected"] as const) ||
    !(v.armedAt === null || time(v.armedAt)) || !(v.childKey === null || canonical(v.childKey)) ||
    !(v.textHash === null || typeof v.textHash === "string" && /^[a-f0-9]{64}$/.test(v.textHash)) ||
    !(v.grantId === null || text(v.grantId)) || !(v.episode === null || text(v.episode))) return invalid();
  let proof: Action["proof"] = null;
  if (v.proof !== null) {
    const p = v.proof;
    if (!object(p) || !fields(p, "kind ref observedAt") || !member(p.kind, ["receipt", "live", "unsent", "rejection"] as const) ||
      !text(p.ref) || !time(p.observedAt)) return invalid();
    proof = { kind: p.kind, ref: p.ref, observedAt: p.observedAt };
  }
  return { id: v.id, eventId: v.eventId, claimId: v.claimId, step: v.step, effectKey: v.effectKey, status: v.status,
    createdAt: v.createdAt, armedAt: v.armedAt, proof, childKey: v.childKey, textHash: v.textHash, grantId: v.grantId, episode: v.episode };
}
/** Retired history has no setter or transition engine. Every field survives unchanged; only the replacement journal can grow. */
export function parseNativeHistory(v: unknown, journal: ReciprocityJournal): NativeHistory {
  if (!object(v) || !fields(v, "version binding initializedAt runs events claims actions replies grants relations holds checkpoints" +
    ("legacyIsolations" in v ? " legacyIsolations" : "")) || v.version !== 1 || !object(v.binding) ||
    !fields(v.binding, "accountId webId username persona accountNamespace") || !id(v.binding.accountId) ||
    !id(v.binding.webId) || !actor(v.binding.username) || v.binding.persona !== "eunji" || v.binding.accountNamespace !== "app" ||
    !time(v.initializedAt) || v.initializedAt > journal.updatedAt) return invalid();
  if (v.binding.accountId !== journal.accountId) throw new NativeHistoryError("native_history_binding");
  const binding: NativeHistory["binding"] = { accountId: v.binding.accountId, webId: v.binding.webId, username: v.binding.username,
    persona: "eunji", accountNamespace: "app" };
  const runs = list(v.runs, row => {
    if (!object(row) || !fields(row, "id epoch startedAt") || !text(row.id) || !time(row.epoch) || !time(row.startedAt)) return invalid();
    return { id: row.id, epoch: row.epoch, startedAt: row.startedAt };
  });
  const events = list(v.events, event), actions = list(v.actions, action);
  const claims = list(v.claims, row => {
    if (!object(row) || !fields(row, "id runId ownerId eventId slot status createdAt endedAt") || !text(row.id) || !text(row.runId) ||
      !text(row.ownerId) || !text(row.eventId) || !member(row.slot, [0, 1, 2] as const) ||
      !member(row.status, ["active", "released", "retired"] as const) || !time(row.createdAt) || !(row.endedAt === null || time(row.endedAt))) return invalid();
    return { id: row.id, runId: row.runId, ownerId: row.ownerId, eventId: row.eventId, slot: row.slot,
      status: row.status, createdAt: row.createdAt, endedAt: row.endedAt };
  });
  const replies = list(v.replies, row => {
    if (!object(row) || !fields(row, "incoming children observedAt complete owner") || !time(row.observedAt) ||
      typeof row.complete !== "boolean" || row.owner !== binding.username) return invalid();
    const children = list(row.children, child => canonical(child) && child.includes(`/@${binding.username}/post/`) ? child : invalid());
    return { incoming: incoming(row.incoming), children, observedAt: row.observedAt, complete: row.complete, owner: binding.username };
  });
  const grants = list(v.grants, row => {
    if (!object(row) || !fields(row, "id kind legacyRef actor actorId postId step createdAt expiresAt provenance") ||
      !text(row.id) || !member(row.kind, ["repair", "follow_rearm"] as const) || !text(row.legacyRef) || !actor(row.actor) ||
      !id(row.actorId) || !(row.postId === null || id(row.postId)) || !member(row.step, ["like", "repost", "follow"] as const) ||
      !time(row.createdAt) || !time(row.expiresAt) || row.expiresAt <= row.createdAt || !object(row.provenance) ||
      !fields(row.provenance, "source reference") || row.provenance.source !== "owner-session" || !text(row.provenance.reference)) return invalid();
    return { id: row.id, kind: row.kind, legacyRef: row.legacyRef, actor: row.actor, actorId: row.actorId, postId: row.postId,
      step: row.step, createdAt: row.createdAt, expiresAt: row.expiresAt,
      provenance: { source: "owner-session" as const, reference: row.provenance.reference } };
  });
  const relations = list(v.relations, row => {
    if (!object(row) || !fields(row, "actorId observedAt following requested followedBy episode") || !id(row.actorId) ||
      !time(row.observedAt) || typeof row.following !== "boolean" || typeof row.requested !== "boolean" ||
      typeof row.followedBy !== "boolean" || !text(row.episode) || row.following && row.requested) return invalid();
    return { actorId: row.actorId, observedAt: row.observedAt, following: row.following, requested: row.requested,
      followedBy: row.followedBy, episode: row.episode };
  });
  const checkpoints = list(v.checkpoints, row => {
    if (!object(row) || !fields(row, "id value eventIds at" + ("actionCount" in row ? " actionCount" : "")) ||
      !text(row.id) || typeof row.value !== "string" || !time(row.at) || "actionCount" in row && !time(row.actionCount)) return invalid();
    return { id: row.id, value: row.value, eventIds: list(row.eventIds, ref => text(ref) ? ref : invalid()), at: row.at,
      ...(time(row.actionCount) ? { actionCount: row.actionCount } : {}) };
  });
  const holds = v.holds;
  if (!object(holds) || !fields(holds, "web graph restriction epoch") || !time(holds.web) || !time(holds.graph) || !time(holds.epoch) ||
    !(holds.restriction === null || text(holds.restriction))) return invalid();
  const legacyIsolations = list(v.legacyIsolations ?? [], row => {
    if (!object(row) || !fields(row, "legacyRef actor postId attemptedAt step status") || !text(row.legacyRef) ||
      !actor(row.actor) || !id(row.postId) || !time(row.attemptedAt) || row.step !== "comment" || row.status !== "unknown" ||
      !journal.entries.some(entry => entry.order === "comment-first" && entry.comment?.status === "uncertain" &&
        legacyRef(entry) === row.legacyRef && entry.targetUsername === row.actor && entry.postId === row.postId && entry.attemptedAt === row.attemptedAt))
      return invalid();
    return { legacyRef: row.legacyRef, actor: row.actor, postId: row.postId, attemptedAt: row.attemptedAt,
      step: "comment" as const, status: "unknown" as const };
  });
  for (const rows of [runs, events, claims, actions, grants]) if (new Set(rows.map(row => row.id)).size !== rows.length) invalid();
  for (const row of claims) {
    const run = runs.find(run => run.id === row.runId), origin = events.find(event => event.id === row.eventId);
    if (!run || !origin || row.createdAt < Math.max(run.startedAt, origin.createdAt) || row.createdAt > journal.updatedAt ||
      (row.status === "active") !== (row.endedAt === null) ||
      row.endedAt !== null && (row.endedAt < row.createdAt || row.endedAt > journal.updatedAt)) invalid();
  }
  for (const row of actions) {
    const origin = events.find(event => event.id === row.eventId), claim = claims.find(claim => claim.id === row.claimId);
    const resource = row.step === "follow" ? origin?.actorId :
      ["reply", "comment_like", "hide"].includes(row.step) ? origin?.incoming?.key : origin?.target?.permalink;
    if (!origin || !claim || claim.eventId !== row.eventId || row.effectKey !== `${row.step}:${resource}` ||
      row.createdAt < claim.createdAt || row.createdAt > journal.updatedAt ||
      row.armedAt !== null && (row.armedAt < row.createdAt || row.armedAt > journal.updatedAt) ||
      row.proof !== null && row.proof.observedAt > journal.updatedAt ||
      row.grantId !== null && !grants.some(grant => grant.id === row.grantId && grant.actor === origin.actor &&
        grant.actorId === origin.actorId && grant.step === row.step)) invalid();
    switch (row.status) {
      case "intent": if (row.armedAt !== null || row.proof !== null || claim.status !== "active") invalid(); break;
      case "armed": if (row.armedAt === null || row.proof !== null || claim.status !== "active") invalid(); break;
      case "unknown": if (row.armedAt === null || row.proof !== null) invalid(); break;
      case "done": if (row.armedAt === null || row.proof?.kind !== "receipt") invalid(); break;
      case "already": if (row.proof?.kind !== "live") invalid(); break;
      case "requested": if (row.step !== "follow" || row.armedAt === null || row.proof?.kind !== "receipt") invalid(); break;
      case "no_dispatch": if (row.proof?.kind !== "unsent" ||
        row.proof.ref !== `${row.armedAt === null ? "unarmed" : "preinvoke"}:${row.id}`) invalid(); break;
      case "rejected": if (row.armedAt === null || row.proof?.kind !== "rejection") invalid(); break;
      default: { const exhaustive: never = row.status; return exhaustive; }
    }
  }
  const initializedAt = v.initializedAt, epoch = holds.epoch;
  if (runs.some(row => row.startedAt > journal.updatedAt || row.epoch > epoch) ||
    events.some(row => row.createdAt < initializedAt || row.createdAt > journal.updatedAt) ||
    replies.some(row => row.observedAt > journal.updatedAt) || relations.some(row => row.observedAt > journal.updatedAt) ||
    checkpoints.some(row => row.at > journal.updatedAt || row.eventIds.some(ref => !events.some(event => event.id === ref)))) invalid();
  return { version: 1, binding, initializedAt: v.initializedAt, runs, events, claims, actions, replies, grants, relations,
    holds: { web: holds.web, graph: holds.graph, restriction: holds.restriction, epoch: holds.epoch }, checkpoints,
    ...("legacyIsolations" in v ? { legacyIsolations } : {}) };
}
export function nativeIsolation(journal: ReciprocityJournal, entry: ReciprocityEntry): Isolation | undefined {
  return journal.nativeExchange?.legacyIsolations?.find(row => row.postId === entry.postId && row.actor === entry.targetUsername &&
    row.attemptedAt === entry.attemptedAt && row.legacyRef === legacyRef(entry));
}
export function nativeProviderHolds(journal: ReciprocityJournal, holds: ProviderHolds): ProviderHolds {
  return { web: Math.max(holds.web, journal.nativeExchange?.holds.web ?? 0),
    graph: Math.max(holds.graph, journal.nativeExchange?.holds.graph ?? 0) };
}
export function assertNativeAvailable(journal: ReciprocityJournal, now: number, provider?: "web" | "graph"): void {
  const native = journal.nativeExchange;
  if (native === undefined) return;
  if (native.claims.some(row => row.status === "active")) throw new NativeHistoryError("native_history_active_claim");
  const retryAt = provider === undefined ? 0 : native.holds[provider];
  if (native.holds.restriction !== null || retryAt > now) throw new NativeHistoryError("native_history_hold", retryAt);
}
/** The retired binding keeps the handle it was recorded under; handles can be renamed, so only the numeric IDs bind. */
export function assertNativeBinding(journal: ReciprocityJournal, runtime: {
  readonly accountId: string; readonly persona: string; readonly accountNamespace: string; readonly webId?: string;
}): void {
  const binding = journal.nativeExchange?.binding;
  if (binding !== undefined && (binding.accountId !== runtime.accountId ||
    binding.persona !== runtime.persona || binding.accountNamespace !== runtime.accountNamespace || binding.webId !== runtime.webId))
    throw new NativeHistoryError("native_history_binding");
}
/** The replacement scheduler already owns an exclusive publish flock. Its inherited description proves that old shared
 * discovery/effect leases have drained, even across PID namespaces. This check neither acquires nor retires a lock. */
export async function assertNativeLease(journal: ReciprocityJournal, publishPath: string): Promise<void> {
  if (journal.nativeExchange === undefined) return;
  try {
    if (await findInheritedLockFd(publishPath, false) !== null) return;
  } catch (error) {
    if (!(error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "EACCES"))) throw error;
  }
  throw new NativeHistoryError("native_history_lease");
}
/** Exact incoming comments have independent like/reply identities; bundle and follow identities exclude the actor. */
export function nativeConflict(journal: ReciprocityJournal, selection: {
  readonly kind: "bundle" | "follow" | "reply" | "comment_like"; readonly actor?: string;
  readonly actorId?: string; readonly postId?: string; readonly path?: string;
}): boolean {
  const state = journal.nativeExchange;
  if (state === undefined) return false;
  const sameIncoming = (row: Incoming) => row.resourceId === selection.postId || new URL(row.key).pathname === selection.path;
  switch (selection.kind) {
    case "bundle": case "follow":
      if (state.legacyIsolations?.some(row => row.actor === selection.actor || selection.kind === "bundle" && row.postId === selection.postId)) return true;
      if (selection.kind === "follow" && state.relations.some(row => row.actorId === selection.actorId && (row.following || row.requested))) return true;
      return state.actions.some(row => {
        if (row.status === "no_dispatch" || row.status === "rejected" || ["reply", "comment_like", "hide"].includes(row.step)) return false;
        const origin = state.events.find(event => event.id === row.eventId);
        return (selection.kind === "bundle" || row.step === "follow") &&
          (origin?.actor === selection.actor || origin?.actorId === selection.actorId ||
            selection.kind === "bundle" && selection.postId !== undefined && origin?.target?.postId === selection.postId);
      });
    case "reply": case "comment_like":
      if (selection.kind === "reply" && state.replies.some(row => sameIncoming(row.incoming) && row.children.length > 0)) return true;
      return state.actions.some(row => {
        if (row.status === "no_dispatch" || row.status === "rejected" ||
          row.step !== selection.kind && row.step !== "hide" && !["intent", "armed", "unknown"].includes(row.status)) return false;
        const origin = state.events.find(event => event.id === row.eventId);
        return origin?.incoming !== null && origin?.incoming !== undefined && sameIncoming(origin.incoming);
      });
    default: { const exhaustive: never = selection.kind; return exhaustive; }
  }
}
export function assertNativeTarget(journal: ReciprocityJournal, selection: Parameters<typeof nativeConflict>[1]): void {
  if (nativeConflict(journal, selection)) throw new NativeHistoryError("native_history_target");
}
