import { ownerReviewValid } from "../review/review";
import { getPersona } from "../config/personas";
import { assetPath, writePrivateAsset } from "../review/review-generate";
import type { ScenePhoto } from "../integrations/image-gen";
import { isRecord as object } from "../config/record";
import { currentPhotoGeneration, duplicatesPublishedText } from "./normal-posts";
import type { NormalDraft, NormalSnapshot } from "./normal-posts";
import { INVITE_PHOTO_STYLE, INVITE_THEME, isInvitePhoto, pickScene, validCaption } from "./invitation-photo";
import { AUTO_PHOTO_POLICY, automaticDrafts, contentSha256, fingerprint, isAutoAccount, pristine, sameAccount } from "./autonomous-photo-state";
import type { AutoDraft, AutoMedia, AutoSource } from "./autonomous-photo-state";
import { privateMedia, readPhotoBytes, validBytes, validFlow } from "./autonomous-photo-media";
import type { AutoOutcome, AutoRuntime, AutoSession } from "./autonomous-photo-types";

interface Prepared {
  readonly main: string;
  readonly topicTag: string;
  readonly media: AutoMedia;
  readonly provenance: ScenePhoto["provenance"];
  readonly source: AutoSource;
}
export function photoAlreadyAttempted(snapshot: NormalSnapshot, sha: string): boolean {
  return snapshot.drafts.some(draft => !pristine(draft) && (draft.ownerReview?.media?.sha256 === sha ||
    object(draft["photoDispatch"]) && "imageSha256" in draft["photoDispatch"] && draft["photoDispatch"]["imageSha256"] === sha ||
    object(draft["autonomousPhoto"]) && object(draft["autonomousPhoto"]["media"]) &&
      draft["autonomousPhoto"]["media"]["sha256"] === sha));
}
function privateContent(draft: NormalDraft, runtime: AutoRuntime): Prepared | null {
  const review = draft.ownerReview, provenance = draft["imageProvenance"];
  if (draft.persona !== "eunji" || !isInvitePhoto(draft) || !pristine(draft) || !ownerReviewValid(draft) ||
    review === undefined || review.kind !== "photo" || review.media === null || !isAutoAccount(review.account) ||
    !sameAccount(review.account, runtime.account) || review.approval !== undefined || review.rejection !== undefined ||
    review.delivery?.state === "rejected" || !validFlow(provenance) ||
    !privateMedia(review.media, runtime.paths.dataDir)) return null;
  return { main: draft.main, topicTag: typeof draft["topicTag"] === "string" ? draft["topicTag"] : "", media: review.media,
    provenance, source: { kind: "private-review", reviewId: draft.id, contentHash: review.contentHash, draftSha256: fingerprint(draft) } };
}
/** Does not change or adopt the source's delivery, approval, text or media. */
export function sourceCurrent(draft: AutoDraft, snapshot: NormalSnapshot, runtime: AutoRuntime): boolean {
  const { source, media, account } = draft.autonomousPhoto;
  if (!sameAccount(account, runtime.account) || !privateMedia(media, runtime.paths.dataDir) || !validFlow(draft["imageProvenance"])) return false;
  switch (source.kind) {
    case "generated-flow": return draft["imageProvenance"].scene === source.scene;
    case "private-review": {
      const original = snapshot.drafts.find(candidate => candidate.id === source.reviewId);
      const prepared = original === undefined ? null : privateContent(original, runtime);
      return original !== undefined && prepared !== null && fingerprint(original) === source.draftSha256 &&
        original.ownerReview?.contentHash === source.contentHash && prepared.main === draft.main &&
        JSON.stringify(prepared.media) === JSON.stringify(media);
    }
    default: { const impossible: never = source; return impossible; }
  }
}
export async function pickPrepared(snapshot: NormalSnapshot, runtime: AutoRuntime): Promise<AutoDraft | Prepared | null> {
  const automatic = automaticDrafts(snapshot);
  const pending = automatic.filter(draft => pristine(draft) && currentPhotoGeneration(draft))
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
  if (pending !== undefined) return pending;
  for (const draft of snapshot.drafts.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))) {
    const prepared = privateContent(draft, runtime);
    if (prepared === null || duplicatesPublishedText(prepared.main, snapshot.protectedMains) ||
      photoAlreadyAttempted(snapshot, prepared.media.sha256) || automatic.some(candidate => {
        const source = candidate.autonomousPhoto.source;
        switch (source.kind) {
          case "private-review": return source.reviewId === draft.id;
          case "generated-flow": return false;
          default: { const impossible: never = source; return impossible; }
        }
      })) continue;
    if (await readPhotoBytes(prepared.media) !== null) return prepared;
  }
  return null;
}
export function sourceId(prepared: AutoDraft | Prepared | null): string | null {
  if (prepared === null) return null;
  const source = "autonomousPhoto" in prepared ? prepared.autonomousPhoto.source : prepared.source;
  switch (source.kind) {
    case "private-review": return source.reviewId;
    case "generated-flow": return null;
    default: { const impossible: never = source; return impossible; }
  }
}
async function generate(session: AutoSession, snapshot: NormalSnapshot): Promise<Prepared | AutoOutcome> {
  const { ports, runtime } = session, scene = pickScene(snapshot), result = await ports.render(scene, runtime.env);
  switch (result.status) {
    case "failed": return { status: "generation_failed", stage: result.stage, reason: result.reason };
    case "ok": break;
    default: { const impossible: never = result; return impossible; }
  }
  const photo = result.value;
  const media: AutoMedia = { path: assetPath(runtime.paths.dataDir, photo.outputSha256, photo.mime), sha256: photo.outputSha256,
    mimeType: photo.mime, referenceSha256: photo.provenance.mode === "references" ? [photo.provenance.referenceSha256] : [] };
  if (!validFlow(photo.provenance) || photo.provenance.scene !== scene.id || !validBytes(photo.bytes, media) ||
    photoAlreadyAttempted(snapshot, media.sha256)) return { status: "generation_failed", stage: "provider", reason: "invalid_flow_photo" };
  const caption = validCaption(await ports.caption({ scene, maxChars: getPersona("eunji").maxNormalChars,
    previousMains: [...snapshot.protectedMains, ...snapshot.drafts.map(draft => draft.main)] }, runtime.env), snapshot);
  await writePrivateAsset(media, photo);
  return { ...caption, media, provenance: photo.provenance, source: { kind: "generated-flow", scene: scene.id } };
}
/** Only a separate normal draft is saved. No review candidate, approval, owner message or ReviewPublication is manufactured. */
export async function prepareDraft(session: AutoSession, snapshot: NormalSnapshot): Promise<AutoDraft | AutoOutcome> {
  const found = await pickPrepared(snapshot, session.runtime), prepared = found ?? await generate(session, snapshot);
  if ("status" in prepared && !("autonomousPhoto" in prepared)) return prepared;
  if ("autonomousPhoto" in prepared) return prepared;
  const account = session.runtime.account;
  const draft: AutoDraft = {
    id: `autonomous-photo-${crypto.randomUUID()}`, createdAt: new Date(session.ports.now()).toISOString(),
    kind: "normal", persona: "eunji", normalStyle: INVITE_PHOTO_STYLE, normalTheme: INVITE_THEME,
    main: prepared.main, topicTag: prepared.topicTag, reply: "", links: [], images: [], status: "draft",
    imageProvenance: prepared.provenance, inviteScene: prepared.provenance.scene,
    autonomousPhoto: { version: 1, policy: AUTO_PHOTO_POLICY, account, media: prepared.media, source: prepared.source,
      contentSha256: contentSha256({ ...prepared, account }) },
  };
  await session.store.save(draft);
  return draft;
}
