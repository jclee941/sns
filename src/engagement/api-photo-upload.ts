import { readFile } from "node:fs/promises";

export type ApiPhoto = {
  readonly bytes: Uint8Array;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
};
const PNG_START = [137, 80, 78, 71, 13, 10, 26, 10] as const;

/** Framing is checked independently: image decoders can tolerate a missing JPEG end marker. */
function png(bytes: Uint8Array): boolean {
  if (!PNG_START.every((byte, index) => bytes[index] === byte)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = false, data = false;
  while (at + 12 <= bytes.length) {
    const length = view.getUint32(at), end = at + 12 + length;
    if (end > bytes.length || Bun.hash.crc32(bytes.subarray(at + 4, end - 4)) !== view.getUint32(end - 4)) return false;
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (!header && (type !== "IHDR" || length !== 13)) return false;
    if (type === "IHDR") { if (header) return false; header = true; }
    if (type === "acTL") return false;
    if (type === "IDAT" && length > 0) data = true;
    if (type === "IEND") return header && data && length === 0 && end === bytes.length;
    at = end;
  }
  return false;
}

function jpeg(bytes: Uint8Array): boolean {
  if (bytes[0] !== 255 || bytes[1] !== 216) return false;
  let at = 2, frame = false, scan = false, inScan = false;
  while (at < bytes.length) {
    if (inScan) {
      while (at < bytes.length && bytes[at] !== 255) at++;
      if (at === bytes.length) return false;
    }
    if (bytes[at++] !== 255) return false;
    while (bytes[at] === 255) at++;
    const marker = bytes[at++];
    if (marker === undefined) return false;
    if (inScan && (marker === 0 || marker >= 208 && marker <= 215)) continue;
    inScan = false;
    if (marker === 217) return frame && scan && at === bytes.length;
    if (marker === 0 || marker === 216 || marker >= 208 && marker <= 215 || at + 2 > bytes.length) return false;
    const length = (bytes[at] ?? 0) * 256 + (bytes[at + 1] ?? 0);
    if (length < 2 || at + length > bytes.length) return false;
    if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) frame = true;
    if (marker === 218) { if (!frame) return false; scan = true; inScan = true; }
    at += length;
  }
  return false;
}

/** Validation decodes a disposable copy; the original private file and the uploaded buffer are never re-encoded. */
export async function readApiPhoto(path: string, expectedSha256: string): Promise<ApiPhoto | null> {
  const bytes = await readFile(path);
  if (bytes.length < 24 || bytes.length > 25 * 1024 * 1024 ||
    new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expectedSha256) return null;
  const mimeType = png(bytes) ? "image/png" : jpeg(bytes) ? "image/jpeg" : null;
  if (mimeType === null) return null;
  try {
    const image = new Bun.Image(bytes, { autoOrient: false, maxPixels: 25_000_000 });
    const metadata = await image.metadata();
    if (metadata.format !== (mimeType === "image/png" ? "png" : "jpeg") ||
      !Number.isSafeInteger(metadata.width) || !Number.isSafeInteger(metadata.height) ||
      metadata.width < 1 || metadata.height < 1 || metadata.width * metadata.height > 25_000_000) return null;
    await image.png().bytes();
    return { bytes, mimeType, width: metadata.width, height: metadata.height };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return null;
  }
}

/** Observed BarcelonaComposerAPI single-image, synchronous, standalone-original form. */
export function apiPhotoConfigure(caption: string, uploadId: string): Readonly<Record<string, string>> {
  return {
    audience: "default",
    caption,
    creator_geo_gating_info: JSON.stringify({ whitelist_country_codes: [] }),
    internal_features: "",
    is_threads: "true",
    should_include_permalink: "true",
    text_post_app_info: JSON.stringify({
      excluded_inline_media_ids: "[]",
      gif_media_id: null,
      is_genai_invocation_post: false,
      is_reply_approval_enabled: false,
      is_spoiler_media: false,
      reply_control: 0,
      snippet_attachment: null,
      tag_header: null,
      text_with_entities: { entities: [], text: caption },
    }),
    upload_id: uploadId,
  };
}
