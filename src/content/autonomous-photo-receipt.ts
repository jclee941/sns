import { isRecord as object, threadsId } from "../config/record";
import { photoDispatchMatches } from "../engagement/photo-dispatch";
import type { PhotoReceipt } from "../engagement/photo-receipt";
import type { AutoDraft } from "./autonomous-photo-state";

export const photoPermalink = (username: string): RegExp =>
  new RegExp(`^https://www\\.threads\\.com/@${username.replaceAll(".", "\\.")}/post/[\\w-]+$`);

/**
 * The native adapter independently checks exact caption, owner and original-photo shape in the
 * configure response AND canonical page. This boundary also requires the separately persisted
 * configure binding: public DOM metadata (or an echoed expected hash) alone never proves the asset.
 */
export function matchedPhotoReceipt(draft: AutoDraft, value: unknown, now: number): PhotoReceipt | null {
  const { media, account } = draft.autonomousPhoto, attemptedAt = Date.parse(draft.mainAttemptedAt ?? "");
  const dispatch = draft["photoDispatch"];
  if (!object(value) || !Number.isFinite(attemptedAt) || !Number.isFinite(now) || now < attemptedAt ||
    !photoDispatchMatches(dispatch, { imageSha256: media.sha256, authorId: account.browserUserId, attemptedAt }) ||
    !threadsId(value["id"]) || value["id"] !== dispatch.postId || value["permalink"] !== dispatch.permalink ||
    !photoPermalink(account.username).test(dispatch.permalink) || value["authorId"] !== account.browserUserId ||
    typeof value["takenAt"] !== "number" || !Number.isSafeInteger(value["takenAt"]) ||
    value["takenAt"] < attemptedAt - 1000 || value["takenAt"] > now + 1000 ||
    typeof value["imageUrl"] !== "string" || !/^https:\/\/[^/]+\//.test(value["imageUrl"])) return null;
  return { id: value["id"], permalink: dispatch.permalink, authorId: account.browserUserId,
    takenAt: value["takenAt"], imageUrl: value["imageUrl"] };
}
