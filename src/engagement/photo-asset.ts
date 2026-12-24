/** A read-only, exact decoded-image comparison. This is not configure-response or dispatch evidence. */
export interface PhotoAssetVerification {
  readonly version: 1;
  readonly source: "canonical-png-sha256";
  readonly imageSha256: string;
  readonly canonicalSha256: string;
  readonly publicMediaSha256: string;
  readonly postId: string;
  readonly authorId: string;
  readonly attemptedAt: number;
  readonly observedAt: number;
  readonly permalink: string;
}
type Expected = { readonly imageSha256: string; readonly authorId: string; readonly attemptedAt: number };
const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function photoAssetMatches(value: unknown, expected: Expected): value is PhotoAssetVerification {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  return Object.keys(v).length === 10 && v["version"] === 1 && v["source"] === "canonical-png-sha256" &&
    v["imageSha256"] === expected.imageSha256 && hash(v["imageSha256"]) && hash(v["canonicalSha256"]) &&
    hash(v["publicMediaSha256"]) && v["authorId"] === expected.authorId &&
    typeof v["postId"] === "string" && /^[1-9]\d{0,63}$/.test(v["postId"]) &&
    v["attemptedAt"] === expected.attemptedAt && typeof v["observedAt"] === "number" &&
    Number.isSafeInteger(v["observedAt"]) && v["observedAt"] >= expected.attemptedAt &&
    typeof v["permalink"] === "string" && /^https:\/\/www\.threads\.com\/@[a-z0-9._]{1,30}\/post\/[\w-]+$/.test(v["permalink"]);
}

/** Both buffers are real bytes, not an image hash returned by the page. PNG encoding is exact, never perceptual matching. */
async function equalPhotoPixels(reference: Uint8Array, published: Uint8Array): Promise<string | null> {
  const images = [new Bun.Image(reference), new Bun.Image(published)];
  const metadata = await Promise.all(images.map(image => image.metadata()));
  const [a, b] = metadata;
  if (!a || !b || a.width !== b.width || a.height !== b.height || a.width < 1 || a.height < 1 ||
    a.width * a.height > 25_000_000) return null;
  const normalized = await Promise.all(images.map(image => image.png().bytes()));
  const first = normalized[0], second = normalized[1];
  return first && second && digest(first) === digest(second) ? digest(first) : null;
}

/** Invoked only after canonical owner/body/ID/time observation. Fetches the actual media and checks the private selected file. */
export async function verifyPhotoAsset(input: {
  readonly referencePath: string; readonly imageSha256: string; readonly postId: string; readonly authorId: string;
  readonly attemptedAt: number; readonly permalink: string; readonly imageUrl: string;
}, now = Date.now()): Promise<PhotoAssetVerification | null> {
  const url = new URL(input.imageUrl);
  if (url.protocol !== "https:" || !/(?:^|\.)(?:cdninstagram\.com|fbcdn\.net)$/.test(url.hostname)) return null;
  const file = Bun.file(input.referencePath);
  if (file.size > 8 * 1024 * 1024) return null;
  const reference = new Uint8Array(await file.arrayBuffer());
  if (digest(reference) !== input.imageSha256) return null;
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
  if (!response.ok || !(response.headers.get("content-type") ?? "").startsWith("image/") ||
    Number(response.headers.get("content-length") ?? "0") > 8 * 1024 * 1024) return null;
  const published = new Uint8Array(await response.arrayBuffer());
  if (published.length > 8 * 1024 * 1024) return null;
  const canonicalSha256 = await equalPhotoPixels(reference, published);
  return canonicalSha256 === null ? null : {
    version: 1, source: "canonical-png-sha256", imageSha256: input.imageSha256, canonicalSha256,
    publicMediaSha256: digest(published), postId: input.postId, authorId: input.authorId,
    attemptedAt: input.attemptedAt, observedAt: now, permalink: input.permalink,
  };
}
