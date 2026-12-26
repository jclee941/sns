import { isRecord as object } from "../config/record";
import { FLOW_IMAGE_MODEL, NANO_BANANA_IMAGE_MODEL, readableFlowImageModel, readableNanoBananaImageModel } from "../config/models";
import { CARD_IMAGE_SIZES, cardImageModelValid } from "./card-news-image";
import { FLOW_IMAGE_SIZE, PHOTO_SCENES } from "../integrations/image-gen";
import type { NormalDraft } from "./normal-posts";

/** CPA background receipts belong to the card or daily-life scene that requested the image. */
export function provenanceValid(value: unknown, theme?: string): boolean {
  if (value === undefined) return true;
  if (object(value) && (value.provider === "cpa" || value.provider === "openai")) {
    if ((theme !== "card-news" && theme !== "daily-life") || value.mode !== "text" ||
      typeof value.scene !== "string" || !value.scene.startsWith(`${theme}:`) || value.scene.length > 512 ||
      typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt))) return false;
    if (readableNanoBananaImageModel(value.model))
      return value.provider === "cpa" && value.aspectRatio === "3:4" && value.imageSize === "2K" && value.quality === undefined;
    return cardImageModelValid(value.model) && value.aspectRatio === "4:5" && CARD_IMAGE_SIZES.some(size => size === value.imageSize) &&
      (value.quality === undefined || value.quality === "high" || value.quality === "auto");
  }
  if (!object(value) || value.provider !== "flow" || !readableFlowImageModel(value.model) ||
    typeof value.scene !== "string" || value.aspectRatio !== "3:4" || (value.imageSize !== "1K" && value.imageSize !== "2K") ||
    typeof value.generatedAt !== "string" || !Number.isFinite(Date.parse(value.generatedAt)) ||
    (value.mediaId !== undefined && typeof value.mediaId !== "string") ||
    (value.projectId !== undefined && typeof value.projectId !== "string")) return false;
  return value.mode === "text" || value.mode === "references" &&
    (typeof value.referenceSha256 === "string" || PHOTO_SCENES.some(scene => scene === value.scene));
}
/** Historical generation is readable evidence, not admission for a fresh generated post. Real photos have no claim. */
export function currentPhotoGeneration(draft: Pick<NormalDraft, "imageProvenance" | "normalTheme">): boolean {
  return draft.imageProvenance === undefined || provenanceValid(draft.imageProvenance, draft.normalTheme) &&
    (draft.imageProvenance.provider !== "flow" ||
      draft.imageProvenance.model === FLOW_IMAGE_MODEL && draft.imageProvenance.imageSize === FLOW_IMAGE_SIZE) &&
    (draft.imageProvenance.provider !== "cpa" || !readableNanoBananaImageModel(draft.imageProvenance.model) ||
      draft.imageProvenance.model === NANO_BANANA_IMAGE_MODEL);
}
