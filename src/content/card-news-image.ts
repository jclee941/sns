import { isRecord as object } from "../config/record";
import { DEFAULT_LLM_BASE_URL } from "../config/served-models";
import { FLOW_IMAGE_MODEL, GPT_IMAGE_MODEL_PATTERN, type ReadableFlowImageModel, type ReadableNanoBananaImageModel } from "../config/models";
import { FLOW_IMAGE_SIZE, NANO_BANANA_IMAGE_MODEL, renderNanoBananaImage, decodePhotoImage, inspectPhotoImage, photoDiagnosticText,
  photoHttpFailure, photoProviderFailure, postImageRequest, renderSceneImage, sha256Hex } from "../integrations/image-gen";
import type { ImageMime, PhotoFailure, PhotoFailureReason, PhotoOutcome, PhotoRequestInit, PhotoService, ReadableFlowImageSize } from "../integrations/image-gen";
import { publicArticlePorts, safeArticleUrl } from "./card-news-article";
import type { ArticlePorts } from "./card-news-article";

export const FLOW_CARD_IMAGE_MODEL = FLOW_IMAGE_MODEL;
export const DEFAULT_CARD_IMAGE_MODEL = NANO_BANANA_IMAGE_MODEL;
export const CARD_IMAGE_SIZES = ["2560x3200", "2048x2560", "1024x1280", "1024x1536"] as const;
export const CARD_IMAGE_SIZE = CARD_IMAGE_SIZES[0];
export interface CardImageSettings {
  readonly size: (typeof CARD_IMAGE_SIZES)[number];
  readonly quality?: "high";
}
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
export const cardImageModelValid = (value: unknown): value is string =>
  typeof value === "string" && GPT_IMAGE_MODEL_PATTERN.test(value);

export interface FlowCardImageProvenance {
  readonly provider: "flow";
  readonly model: typeof FLOW_CARD_IMAGE_MODEL;
  readonly mode: "text";
  readonly scene: string;
  readonly aspectRatio: "3:4";
  readonly imageSize: typeof FLOW_IMAGE_SIZE;
  readonly generatedAt: string;
  readonly mediaId?: string;
  readonly projectId?: string;
  readonly photolessSlides?: readonly number[];
}
export interface NanoBananaCardImageProvenance {
  readonly provider: "cpa";
  readonly model: typeof NANO_BANANA_IMAGE_MODEL;
  readonly mode: "text";
  readonly scene: string;
  readonly aspectRatio: "3:4";
  readonly imageSize: "2K";
  readonly generatedAt: string;
  readonly photolessSlides?: readonly number[];
}
export type CardImageProvenance = NanoBananaCardImageProvenance | GptCardImageProvenance | FlowCardImageProvenance;
export type StoredCardImageProvenance =
  | (Omit<NanoBananaCardImageProvenance, "model"> & { readonly model: ReadableNanoBananaImageModel })
  | GptCardImageProvenance
  | (Omit<FlowCardImageProvenance, "model" | "imageSize"> & { readonly model: ReadableFlowImageModel; readonly imageSize: ReadableFlowImageSize });
export interface GptCardImageProvenance {
  readonly provider: "cpa" | "openai";
  readonly model: string;
  readonly mode: "text";
  readonly scene: string;
  /** Final composition; imageSize records the requested provider dimensions before cover cropping. */
  readonly aspectRatio: "4:5";
  readonly imageSize: CardImageSettings["size"];
  readonly quality?: "high" | "auto";
  readonly generatedAt: string;
  /** 1-based slides rendered on the designed photo-less background after their photos stayed unrelated. */
  readonly photolessSlides?: readonly number[];
}
export interface CardBackground {
  readonly bytes: Uint8Array;
  readonly mime: ImageMime;
  readonly outputSha256: string;
  readonly provenance: CardImageProvenance;
}
export interface CardPhotoService extends PhotoService {
  /** Public, DNS-pinned GET without the CPA key, cookies or redirects. */
  readonly download?: ArticlePorts["fetch"];
}

/** Applies to all image providers and literal retries; scene composition belongs to the source prompt. */
const CARD_PHOTO_CONSTRAINT = `Photo-only, text-free image: return one photograph, without people, faces, silhouettes or crowds.
No collages, panels, borders, graphic layouts or color swatches.
No text in any language, including pseudo-writing, garbled glyphs, lettering, labels, numerals, logos, watermarks or interface elements.
Choose unmarked objects. Turn labels and packaging away, leave paper blank, keep screens off, and frame out signs rather than blurring or inventing writing.
Avoid wide street scenes, storefronts, apartment building exterior walls with unit/block numbers, office doorplates, banners or roadside signs where unintentional Korean or numeric lettering could appear.`;

export async function renderNanoBananaBackground(input: { readonly scene: string; readonly prompt: string },
  service: PhotoService): Promise<PhotoOutcome<CardBackground>> {
  const result = await renderNanoBananaImage({ prompt: input.prompt, aspectRatio: "3:4" }, service);
  if (result.status === "failed") return result;
  return { status: "ok", value: { ...result.value, provenance: {
    provider: "cpa", model: NANO_BANANA_IMAGE_MODEL, mode: "text", scene: input.scene,
    aspectRatio: "3:4", imageSize: "2K", generatedAt: service.now().toISOString(),
  } } };
}

/** The card orchestrator owns pacing, retry seeds and the total budget for the selected provider. */
export async function renderCardImage(input: { readonly scene: string; readonly prompt: string; readonly model?: string;
  readonly settings?: CardImageSettings },
  service: CardPhotoService): Promise<PhotoOutcome<CardBackground>> {
  const configFailure = (reason: PhotoFailureReason): PhotoFailure => ({ status: "failed", stage: "config", reason });
  if (!/^[!-~]+$/u.test(service.apiKey)) return configFailure("missing_credentials");
  const model = input.model ?? DEFAULT_CARD_IMAGE_MODEL;
  const prompt = `${input.prompt}\n\n${CARD_PHOTO_CONSTRAINT}`;
  if (model === NANO_BANANA_IMAGE_MODEL) return renderNanoBananaBackground({ scene: input.scene, prompt }, service);
  if (model === FLOW_CARD_IMAGE_MODEL) {
    // Editorial card prompts carry their own look: the phone-photo realism suffix is replaced, not appended.
    const flow = await renderSceneImage({ scene: input.scene, prompt, realism: "" }, service);
    if (flow.status === "failed") return flow;
    const { bytes, mime, outputSha256, provenance } = flow.value;
    return { status: "ok", value: { bytes, mime, outputSha256, provenance: {
      provider: "flow", model: provenance.model, mode: "text", scene: provenance.scene, aspectRatio: "3:4", imageSize: provenance.imageSize,
      generatedAt: provenance.generatedAt, ...(provenance.mediaId === undefined ? {} : { mediaId: provenance.mediaId }),
      ...(provenance.projectId === undefined ? {} : { projectId: provenance.projectId }),
    } } };
  }
  return renderGptImage({ scene: input.scene, prompt, model, ...(input.settings === undefined ? {} : { settings: input.settings }) }, service);
}

/** One CPA GPT `/images/generations` request for an explicit `gpt-image-*` model, sent as written; no other provider is tried. */
export async function renderGptImage(input: { readonly scene: string; readonly prompt: string; readonly model: string;
  readonly settings?: CardImageSettings }, service: CardPhotoService): Promise<PhotoOutcome<CardBackground>> {
  const { model, prompt } = input;
  const settings = input.settings ?? { size: CARD_IMAGE_SIZE, quality: "high" };
  const image = await requestGptImage({ model, route: "generations", body: JSON.stringify({
    model, prompt, n: 1, size: settings.size, ...(settings.quality === undefined ? {} : { quality: settings.quality }),
    output_format: "png",
  }) }, service);
  if (image.status === "failed") return image;
  const { bytes, mime } = image.value;
  return { status: "ok", value: { bytes, mime, outputSha256: sha256Hex(bytes), provenance: {
    provider: "cpa", model, mode: "text", scene: input.scene, aspectRatio: "4:5", imageSize: settings.size,
    quality: settings.quality ?? "auto", generatedAt: service.now().toISOString(),
  } } };
}

export type GptImageService<Body extends string | FormData> = Omit<CardPhotoService, "fetch"> & {
  readonly fetch: (url: string, init: Omit<PhotoRequestInit, "body"> & { readonly body: Body }) => Promise<Response>;
};
export async function requestGptImage<Body extends string | FormData>(input: {
  readonly model: string; readonly route: "generations" | "edits"; readonly body: Body;
}, service: GptImageService<Body>): Promise<PhotoOutcome<{ readonly bytes: Uint8Array; readonly mime: ImageMime }>> {
  const configFailure = (reason: PhotoFailureReason): PhotoFailure => ({ status: "failed", stage: "config", reason });
  if (!/^[!-~]+$/u.test(service.apiKey)) return configFailure("missing_credentials");
  if (!cardImageModelValid(input.model)) return configFailure("invalid_model");
  let endpoint: URL;
  try {
    endpoint = new URL(service.llmBaseUrl || DEFAULT_LLM_BASE_URL);
    if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash)
      return configFailure("invalid_endpoint");
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/u, "")}/images/${input.route}`;
  } catch (error) { if (error instanceof TypeError) return configFailure("invalid_endpoint"); throw error; }
  const started = performance.now(), timeout = service.timeoutMs ?? 300_000;
  const sent = await postImageRequest(endpoint.href, input.body, service);
  if (sent.status === "failed") return sent;
  let parsed: unknown;
  try { parsed = JSON.parse(sent.value.text); }
  catch { return photoProviderFailure(sent.value.httpStatus, undefined, service, "invalid_response", sent.value.retryAfterMs); }
  const fail = (reason: PhotoFailureReason) =>
    photoProviderFailure(sent.value.httpStatus, parsed, service, reason, sent.value.retryAfterMs);
  if (!object(parsed)) return fail("invalid_response");
  if (parsed.error !== undefined && parsed.error !== null) return fail("provider_logical_error");
  if (typeof parsed.refusal === "string" && parsed.refusal.trim()) return fail("provider_refused");
  if (!Array.isArray(parsed.data) || parsed.data.length === 0) return fail("no_image");
  if (parsed.data.length !== 1) return fail("multiple_images");
  const image = parsed.data[0];
  if (!object(image)) return fail("invalid_response");
  if (typeof image.refusal === "string" && image.refusal.trim()) return fail("provider_refused");
  const hasBase64 = image.b64_json !== undefined && image.b64_json !== null;
  const hasUrl = image.url !== undefined && image.url !== null;
  if (hasBase64 && hasUrl) return fail("multiple_images");
  let bytes: Uint8Array, mime: ImageMime;
  try {
    let data: unknown = image.b64_json, declaredMime: unknown = image.mime_type ?? parsed.mime_type ??
      (parsed.output_format === undefined ? undefined : `image/${String(parsed.output_format)}`);
    if (!hasBase64) {
      if (!hasUrl) return fail("no_image");
      if (typeof image.url !== "string" || !safeArticleUrl(image.url)) return fail("invalid_response");
      const remaining = Math.ceil(timeout - (performance.now() - started));
      if (remaining <= 0) return fail("timeout");
      const response = await (service.download ?? publicArticlePorts.fetch)(new Request(image.url, {
        method: "GET", credentials: "omit", redirect: "error", signal: AbortSignal.timeout(remaining),
        headers: { Accept: "image/png,image/jpeg" },
      }), { credentials: "omit" });
      if (!response.ok) return await photoHttpFailure(response, service);
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType !== "image/png" && contentType !== "image/jpeg") {
        await response.body?.cancel(); return fail("unsupported_mime");
      }
      if (declaredMime !== undefined && declaredMime !== contentType) {
        await response.body?.cancel(); return fail("mime_mismatch");
      }
      declaredMime = contentType;
      if (Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
        await response.body?.cancel(); return fail("response_too_large");
      }
      if (!response.body) return fail("incomplete_image");
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.length;
          if (length > MAX_IMAGE_BYTES) { await reader.cancel(); return fail("response_too_large"); }
          chunks.push(chunk.value);
        }
      } finally { reader.releaseLock(); }
      data = Buffer.concat(chunks).toString("base64");
    }
    // GPT responses commonly omit MIME. Infer it from bytes, then use the same strict framing/base64 validator as photos.
    const inferred = typeof data === "string" ? inspectPhotoImage(Buffer.from(data, "base64"))?.mime : undefined;
    const decoded = decodePhotoImage({ mimeType: declaredMime ?? inferred ?? "image/png", data });
    if (decoded.status === "failed") return fail(decoded.reason);
    ({ bytes, mime } = decoded.value);
    const pixels = new Bun.Image(bytes, { maxPixels: 16_000_000 });
    const metadata = await pixels.metadata();
    if (metadata.width < 320 || metadata.height < 320 || metadata.width > 8192 || metadata.height > 8192 ||
      metadata.width * metadata.height > 16_000_000 || `image/${metadata.format}` !== mime)
      return fail("not_an_image");
    // metadata alone does not decode pixels. Reject damaged data before admitting it to the distinct-image set.
    await pixels.png().bytes();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const reason = error.name === "TimeoutError" || error.name === "AbortError" ? "timeout" :
      "code" in error && String(error.code).startsWith("ERR_IMAGE") ? "not_an_image" : "network_error";
    return { ...fail(reason), message: photoDiagnosticText(error.message, 160, service.apiKey) };
  }
  return { status: "ok", value: { bytes, mime } };
}
