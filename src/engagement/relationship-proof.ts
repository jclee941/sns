import { isRecord as object } from "../config/record";
import { validFollowTarget } from "./follow-returns-state";

export type RelationshipProof = {
  readonly ownerId: string; readonly ownerUsername: string;
  readonly targetId: string; readonly targetUsername: string; readonly observedAt: number;
  readonly relation: { readonly following: boolean; readonly followedBy: boolean; readonly outgoingRequest: boolean };
};
export const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export function relationshipProof(v: unknown): v is RelationshipProof {
  return object(v) && Object.keys(v).length === 6 && validFollowTarget(v.ownerUsername, v.ownerId) &&
    validFollowTarget(v.targetUsername, v.targetId) && v.ownerId !== v.targetId && v.ownerUsername !== v.targetUsername &&
    time(v.observedAt) && object(v.relation) && Object.keys(v.relation).length === 3 &&
    typeof v.relation.following === "boolean" && typeof v.relation.followedBy === "boolean" &&
    typeof v.relation.outgoingRequest === "boolean" && !(v.relation.following && v.relation.outgoingRequest);
}
export function sameRelationship(a: RelationshipProof, b: RelationshipProof): boolean {
  // Proofs written under an older owner handle still match; the stable web ID binds the account.
  return a.ownerId === b.ownerId &&
    a.targetId === b.targetId && a.targetUsername === b.targetUsername;
}
