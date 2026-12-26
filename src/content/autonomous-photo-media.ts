import { chmod, mkdir, readFile } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { dirname, join } from "node:path";
import { FLOW_IMAGE_MODEL } from "../config/models";
import { FLOW_IMAGE_SIZE, type ScenePhoto } from "../integrations/image-gen";
import { assetPath } from "../review/review-generate";
import { isRecord as object } from "../config/record";
import { INVITE_SCENES } from "./invitation-photo";
import { sha256 } from "./autonomous-photo-state";
import type { AutoMedia } from "./autonomous-photo-state";

const PNG_START = [137, 80, 78, 71, 13, 10, 26, 10] as const;
const PNG_END = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130] as const;
export function validFlow(value: unknown): value is ScenePhoto["provenance"] {
  return object(value) && value["provider"] === "flow" && value["model"] === FLOW_IMAGE_MODEL &&
    (value["mode"] === "text" || value["mode"] === "references" &&
      typeof value["referenceSha256"] === "string" && /^[0-9a-f]{64}$/.test(value["referenceSha256"])) &&
    value["aspectRatio"] === "3:4" && value["imageSize"] === FLOW_IMAGE_SIZE &&
    typeof value["scene"] === "string" && INVITE_SCENES.some(scene => scene.id === value["scene"]) &&
    typeof value["generatedAt"] === "string" && Number.isFinite(Date.parse(value["generatedAt"])) &&
    ["mediaId", "projectId"].every(key => value[key] === undefined ||
      typeof value[key] === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value[key]));
}
/** Same complete PNG/JPEG framing accepted by the existing Flow service, plus an independent hash of the actual file bytes. */
export function validBytes(bytes: Uint8Array, media: AutoMedia): boolean {
  if (bytes.length < 24 || bytes.length > 25 * 1024 * 1024 || sha256(bytes) !== media.sha256) return false;
  switch (media.mimeType) {
    case "image/png": return PNG_START.every((byte, index) => bytes[index] === byte) &&
      PNG_END.every((byte, index) => bytes[bytes.length - PNG_END.length + index] === byte);
    case "image/jpeg": {
      let end = bytes.length;
      while (end > 0 && bytes[end - 1] === 0) end--;
      return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[end - 2] === 255 && bytes[end - 1] === 217;
    }
    default: { const impossible: never = media.mimeType; return impossible; }
  }
}
export async function readPhotoBytes(media: AutoMedia): Promise<Uint8Array | null> {
  let bytes: Uint8Array;
  try { bytes = await readFile(media.path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  return validBytes(bytes, media) ? bytes : null;
}
export const privateMedia = (media: AutoMedia, dataDir: string): boolean =>
  media.path === assetPath(dataDir, media.sha256, media.mimeType);
export const browserStagePath = (dataDir: string, media: AutoMedia): string =>
  join(dataDir, "browser-stage", `${media.sha256}.${media.mimeType === "image/png" ? "png" : "jpg"}`);
/** API workers read this private copy locally; legacy browsers mount it. Never expose it through an HTTP media route. */
export async function stagePhoto(media: AutoMedia, dataDir: string): Promise<string | null> {
  const bytes = await readPhotoBytes(media);
  if (bytes === null) return null;
  const path = browserStagePath(dataDir, media), directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o755 });
  await chmod(directory, 0o755);
  await writeFileAtomic(path, bytes, { mode: 0o644, exactMode: true });
  return path;
}
