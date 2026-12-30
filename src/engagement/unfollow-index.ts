import type { ReciprocityJournal } from "./reciprocity-journal-types";
import type { RelationshipProof } from "./relationship-proof";
import { recordTarget, targetKeys, unresolvedRecords } from "./reciprocity-unresolved";

const pairKey = (id: string, username: string) => `${id}\0${username}`;
const bundleKey = (postId: string, username: string, attemptedAt: number) => `${postId}\0${username}\0${attemptedAt}`;
const followKey = (targetId: string, username: string, attemptedAt: number) => `${targetId}\0${username}\0${attemptedAt}`;
const pushNumber = (map: Map<string, number[]>, key: string, value: number) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};
const setMax = (map: Map<string, number>, key: string, value: number) => {
  const prior = map.get(key);
  if (prior === undefined || value > prior) map.set(key, value);
};

/** Pre-indexed O(1) lookups over one immutable journal snapshot for unfollow planning and ranking. */
export interface UnfollowJournalIndex {
  hasUnresolvedActor(id: string | undefined, username: string): boolean;
  hasOpenEntry(id: string, username: string): boolean;
  hasInboundEntry(id: string, username: string): boolean;
  hasFollowReturn(id: string, username: string): boolean;
  hasNonDoneFollowReturn(id: string, username: string): boolean;
  hasUnfollow(id: string, username: string): boolean;
  hasNonFollowingObservationAtOrAfter(id: string, since: number): boolean;
  isQuarantined(username: string): boolean;
  isFollowQuarantined(target: { readonly targetUsername: string; readonly targetId?: string }): boolean;
  hasNativeFollowConflict(id: string, username: string): boolean;
  hasNativeLegacyIsolation(username: string): boolean;
  hasNativeOpenAction(id: string, username: string): boolean;
  maxFollowedBy(id: string, username: string, now: number): number | undefined;
  observationsFor(targetId: string): readonly RelationshipProof[] | undefined;
  incomingTime(id: string, username: string): number;
  ownTime(id: string, username: string): number;
}

export function createUnfollowJournalIndex(journal: ReciprocityJournal): UnfollowJournalIndex {
  const keys = targetKeys(journal);
  const unresolvedFollowKeys = new Set<string>();
  for (const entry of unresolvedRecords(journal)) {
    for (const key of keys(recordTarget(entry), ["follow"])) unresolvedFollowKeys.add(key);
  }

  const openEntryIds = new Set<string>();
  const openEntryNames = new Set<string>();
  const inboundEntryIds = new Set<string>();
  const inboundEntryNames = new Set<string>();
  const entryBundles = new Set<string>();
  const incomingByName = new Map<string, number>();
  const incomingById = new Map<string, number>();
  const ownByName = new Map<string, number>();
  const ownById = new Map<string, number>();
  const followedByPair = new Map<string, number[]>();

  const recordIncoming = (username: string, id: string | undefined, at: number) => {
    setMax(incomingByName, username, at);
    if (id !== undefined) setMax(incomingById, id, at);
  };
  const recordOwn = (username: string, id: string | undefined, at: number) => {
    setMax(ownByName, username, at);
    if (id !== undefined) setMax(ownById, id, at);
  };

  for (const e of journal.entries) {
    entryBundles.add(bundleKey(e.postId, e.targetUsername, e.attemptedAt));
    if (e.status === "intent" || e.status === "uncertain") {
      openEntryNames.add(e.targetUsername);
      if (e.targetWebId !== undefined) openEntryIds.add(e.targetWebId);
    }
    if (e.source === "inbound") {
      inboundEntryNames.add(e.targetUsername);
      if (e.targetWebId !== undefined) inboundEntryIds.add(e.targetWebId);
    }
    if (e.targetWebId !== undefined) {
      const pk = pairKey(e.targetWebId, e.targetUsername);
      if (e.followOrigin?.followedBy) pushNumber(followedByPair, pk, e.followOrigin.observedAt);
      if (e.reaction?.kind === "follow") pushNumber(followedByPair, pk, e.reaction.observedAt);
    }
    if (e.proof) recordIncoming(e.targetUsername, e.targetWebId, e.proof.repliedAt);
    if (e.reaction && e.reaction.kind !== "follow") recordIncoming(e.targetUsername, e.targetWebId, e.reaction.cardAt);
    if (e.completedAt !== undefined && (Object.values(e.actions).includes("done") || e.comment?.status === "done")) {
      recordOwn(e.targetUsername, e.targetWebId, e.completedAt);
    }
  }

  for (const e of journal.acknowledgements ?? []) {
    recordIncoming(e.proof.commenter, e.proof.commenterWebId, e.proof.repliedAt);
    if (e.status === "succeeded") recordOwn(e.proof.commenter, e.proof.commenterWebId, e.completedAt);
  }
  for (const e of journal.commentLikes ?? []) {
    recordIncoming(e.proof.commenter, e.proof.commenterWebId, e.proof.repliedAt);
    if (e.status === "succeeded") recordOwn(e.proof.commenter, e.proof.commenterWebId, e.completedAt);
  }
  for (const e of journal.commentObservations ?? []) {
    recordIncoming(e.proof.commenter, e.proof.commenterWebId, e.proof.repliedAt);
  }

  const followReturnIds = new Set<string>();
  const followReturnNames = new Set<string>();
  const nonDoneFollowReturnIds = new Set<string>();
  const nonDoneFollowReturnNames = new Set<string>();
  const followReturnKeys = new Set<string>();
  for (const e of journal.followReturns ?? []) {
    followReturnIds.add(e.targetId);
    followReturnNames.add(e.targetUsername);
    followReturnKeys.add(followKey(e.targetId, e.targetUsername, e.attemptedAt));
    if (e.status !== "succeeded" || e.action === "requested") {
      nonDoneFollowReturnIds.add(e.targetId);
      nonDoneFollowReturnNames.add(e.targetUsername);
    }
    if (e.status === "succeeded") {
      pushNumber(followedByPair, pairKey(e.targetId, e.targetUsername), e.observedAt);
      if (e.action === "done") recordOwn(e.targetUsername, e.targetId, e.completedAt);
    }
  }

  const unfollowIds = new Set<string>();
  const unfollowNames = new Set<string>();
  for (const e of journal.unfollows ?? []) {
    unfollowIds.add(e.targetId);
    unfollowNames.add(e.targetUsername);
  }

  const maxNonFollowingObsById = new Map<string, number>();
  const obsByTargetId = new Map<string, RelationshipProof[]>();
  for (const e of journal.unfollowObservations ?? []) {
    const list = obsByTargetId.get(e.targetId);
    if (list) list.push(e);
    else obsByTargetId.set(e.targetId, [e]);
    if (!e.relation.following || e.relation.outgoingRequest) {
      setMax(maxNonFollowingObsById, e.targetId, e.observedAt);
    }
    if (e.relation.followedBy) {
      pushNumber(followedByPair, pairKey(e.targetId, e.targetUsername), e.observedAt);
    }
  }

  const quarantinedNames = new Set<string>();
  const seenQuarantineName = new Set<string>();
  for (const receipt of journal.quarantines ?? []) {
    if (seenQuarantineName.has(receipt.targetUsername)) continue;
    seenQuarantineName.add(receipt.targetUsername);
    if (entryBundles.has(bundleKey(receipt.postId, receipt.targetUsername, receipt.attemptedAt))) {
      quarantinedNames.add(receipt.targetUsername);
    }
  }

  const followQuarantines = journal.followQuarantines ?? [];
  const validFollowQuarantines = followQuarantines.filter(receipt =>
    followReturnKeys.has(followKey(receipt.targetId, receipt.targetUsername, receipt.attemptedAt)));
  const hasAnyFollowQuarantine = followQuarantines.length > 0;
  const validFollowQuarantineIds = new Set(validFollowQuarantines.map(r => r.targetId));
  const validFollowQuarantineNames = new Set(validFollowQuarantines.map(r => r.targetUsername));

  const nativeLegacyIsolationActors = new Set<string>();
  const nativeFollowActors = new Set<string>();
  const nativeFollowActorIds = new Set<string>();
  const nativeOpenActionActors = new Set<string>();
  const nativeOpenActionActorIds = new Set<string>();
  const nativeFollowedById = new Map<string, number[]>();

  const native = journal.nativeExchange;
  if (native !== undefined) {
    for (const row of native.legacyIsolations ?? []) {
      nativeLegacyIsolationActors.add(row.actor);
      nativeFollowActors.add(row.actor);
    }
    for (const row of native.relations) {
      if (row.following || row.requested) nativeFollowActorIds.add(row.actorId);
      if (row.followedBy) pushNumber(nativeFollowedById, row.actorId, row.observedAt);
    }
    const eventsById = new Map(native.events.map(ev => [ev.id, ev]));
    for (const act of native.actions) {
      const origin = eventsById.get(act.eventId);
      if (!origin) continue;
      if (act.status === "intent" || act.status === "armed" || act.status === "unknown") {
        nativeOpenActionActors.add(origin.actor);
        nativeOpenActionActorIds.add(origin.actorId);
      }
      if (act.status !== "no_dispatch" && act.status !== "rejected" && act.step === "follow") {
        nativeFollowActors.add(origin.actor);
        nativeFollowActorIds.add(origin.actorId);
      }
      if (act.status === "done") {
        recordOwn(origin.actor, origin.actorId, act.proof?.observedAt ?? act.armedAt ?? act.createdAt);
      }
    }
  }

  return {
    hasUnresolvedActor: (id, username) =>
      unresolvedFollowKeys.has(`follow-name:${username}`) || (id !== undefined && unresolvedFollowKeys.has(`follow-web:${id}`)),
    hasOpenEntry: (id, username) => openEntryIds.has(id) || openEntryNames.has(username),
    hasInboundEntry: (id, username) => inboundEntryIds.has(id) || inboundEntryNames.has(username),
    hasFollowReturn: (id, username) => followReturnIds.has(id) || followReturnNames.has(username),
    hasNonDoneFollowReturn: (id, username) => nonDoneFollowReturnIds.has(id) || nonDoneFollowReturnNames.has(username),
    hasUnfollow: (id, username) => unfollowIds.has(id) || unfollowNames.has(username),
    hasNonFollowingObservationAtOrAfter: (id, since) => {
      const maxAt = maxNonFollowingObsById.get(id);
      return maxAt !== undefined && maxAt >= since;
    },
    isQuarantined: username => quarantinedNames.has(username),
    isFollowQuarantined: target => {
      if (!hasAnyFollowQuarantine) return false;
      if (validFollowQuarantines.length === followQuarantines.length) {
        return validFollowQuarantineNames.has(target.targetUsername) ||
          (target.targetId !== undefined && validFollowQuarantineIds.has(target.targetId));
      }
      const receipt = followQuarantines.find(item => item.targetId === target.targetId || item.targetUsername === target.targetUsername);
      return receipt !== undefined && followReturnKeys.has(followKey(receipt.targetId, receipt.targetUsername, receipt.attemptedAt));
    },
    hasNativeFollowConflict: (id, username) => nativeFollowActors.has(username) || nativeFollowActorIds.has(id),
    hasNativeLegacyIsolation: username => nativeLegacyIsolationActors.has(username),
    hasNativeOpenAction: (id, username) => nativeOpenActionActors.has(username) || nativeOpenActionActorIds.has(id),
    maxFollowedBy: (id, username, now) => {
      let max: number | undefined;
      for (const t of followedByPair.get(pairKey(id, username)) ?? []) {
        if (t <= now && (max === undefined || t > max)) max = t;
      }
      for (const t of nativeFollowedById.get(id) ?? []) {
        if (t <= now && (max === undefined || t > max)) max = t;
      }
      return max;
    },
    observationsFor: targetId => obsByTargetId.get(targetId),
    incomingTime: (id, username) => Math.max(incomingByName.get(username) ?? 0, incomingById.get(id) ?? 0),
    ownTime: (id, username) => Math.max(ownByName.get(username) ?? 0, ownById.get(id) ?? 0),
  };
}
