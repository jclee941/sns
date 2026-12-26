import { isAbsolute } from "node:path";
import type { PersonaId } from "../config/personas";
import { FLOW_IMAGE_MODEL, NANO_BANANA_IMAGE_MODEL, type ReadableFlowImageModel } from "../config/models";
import { DEFAULT_LLM_BASE_URL } from "../config/served-models";
import { readBoundedBytes } from "./http-utils";
export { NANO_BANANA_IMAGE_MODEL } from "../config/models";

const MODEL = FLOW_IMAGE_MODEL;
export const FLOW_IMAGE_SIZE = "1K" as const;
export type ReadableFlowImageSize = "1K" | "2K";
const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_RESPONSE_CHARS = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 65_536;
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_END = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82] as const;
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const FLOW_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const API_KEY = /^[!-~]+$/;

export const PHOTO_SCENES = ["selfie", "commute", "nails", "cafe", "bookstore", "walk", "desk"] as const;
export const REVIEW_PHOTO_SCENES = ["selfie", "commute", "nails"] as const;
/** Realism guidance shared by every Flow outbound image route (standard reference photo, reference scene, reference-free scene). */
export const PHOTO_REALISM = "Photorealistic ordinary phone photograph: plausible handheld phone-camera perspective, ordinary available light with uneven shadows, slight framing imperfection, natural real materials with small signs of use, and anatomically plausible hands, fingers and limbs wherever any appear. Preserve skin texture and fabric creases; no beauty filter, glamour retouching, glossy CGI or polished stock-photo staging. No readable text, letters, numbers, labels, logos, captions or watermarks. Keep printed surfaces and screens turned away, covered or outside the crop; incidental distant signs stay naturally indistinct from distance or slight motion, never crisp invented lettering. Keep normal phone depth of field, without extreme artificial bokeh or unnaturally blank surroundings. Not a cartoon, illustration, painting or 3D render.";
export type PhotoScene = (typeof PHOTO_SCENES)[number];
export type ImageMime = "image/jpeg" | "image/png";

const LOOK = "Natural phone-photo look, candid framing, soft real-world lighting. The person is clearly the same person as in the reference image.";
const SCENE_PROMPTS = {
  selfie: `A casual front-camera selfie of the adult person in the reference image, head and shoulders, simple everyday clothing, one hand brushing hair aside, ordinary indoor background. ${LOOK}`,
  commute: `A candid phone photo of the adult person in the reference image wearing a simple jacket, trousers and sneakers with a work bag, standing at a city train platform in daylight. Show the outfit clearly. ${LOOK}`,
  nails: `A realistic close-up phone photo at a nail salon table: two neat sets of nail sample tips side by side, beige nude polish on the left and subtle silver polish on the right, with the reference person's naturally positioned hand nearby. Both choices clearly visible, anatomically natural hands. ${LOOK}`,
  cafe: `An everyday snapshot of the person sitting at a cafe table with a drink by the window. ${LOOK}`,
  bookstore: `An everyday snapshot of the person browsing a shelf in a neighborhood bookstore. ${LOOK}`,
  walk: `An everyday snapshot of the person on a relaxed walk along a quiet city street. ${LOOK}`,
  desk: `An everyday snapshot of the person at a tidy desk with a laptop and a notebook. ${LOOK}`,
} as const satisfies Record<PhotoScene, string>;

export type PhotoFailureReason =
  | "missing_credentials" | "invalid_endpoint" | "invalid_model"
  | "reference_invalid_path" | "reference_persona_mismatch" | "reference_invalid_hash" | "reference_missing"
  | "reference_invalid" | "reference_hash_mismatch" | "reference_mime_mismatch"
  | "timeout" | "network_error" | "rate_limited" | "unauthorized" | "provider_error" | "http_error"
  | "response_too_large" | "invalid_response" | "provider_logical_error" | "provider_refused" | "no_image" | "multiple_images"
  | "unsupported_mime" | "incomplete_image" | "invalid_base64" | "not_an_image" | "mime_mismatch"
  | "identical_to_reference";

export interface PhotoFailure {
  readonly status: "failed";
  readonly stage: "config" | "reference" | "provider";
  readonly reason: PhotoFailureReason;
  readonly httpStatus?: number;
  /** Provider minimum delay, not a retry instruction for ordinary photo callers. */
  readonly retryAfterMs?: number;
  readonly providerCode?: string;
  readonly providerType?: string;
  readonly message?: string;
  readonly retryable?: boolean;
  /** Explicit request-parameter rejection, not permission to retry a policy/auth/billing refusal. */
  readonly unsupportedParameter?: "size" | "quality";
}
export type PhotoOutcome<T> = { readonly status: "ok"; readonly value: T } | PhotoFailure;

export interface PhotoReference {
  readonly persona: PersonaId;
  readonly path: string;
  readonly expectedSha256: string;
  readonly mime: ImageMime;
}
export interface PhotoSpec { readonly scene: PhotoScene; readonly reference: PhotoReference }
export interface PhotoInput extends PhotoSpec { readonly persona: PersonaId }

export interface PhotoRequestInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
  readonly redirect: "error";
}
export type PhotoFetch = (url: string, init: PhotoRequestInit) => Promise<Response>;

export interface PhotoService {
  readonly apiKey: string;
  readonly llmBaseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetch: PhotoFetch;
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly now: () => Date;
}

export interface VerifiedReference { readonly bytes: Uint8Array; readonly mime: ImageMime; readonly sha256: string }
export interface PreparedPhoto { readonly endpoint: string; readonly scene: PhotoScene; readonly reference: VerifiedReference }
export interface PhotoProvenance {
  readonly provider: "flow";
  readonly model: typeof MODEL;
  readonly mode: "references";
  readonly scene: PhotoScene;
  readonly aspectRatio: "3:4";
  readonly imageSize: typeof FLOW_IMAGE_SIZE;
  readonly generatedAt: string;
  readonly mediaId?: string;
  readonly projectId?: string;
}
export interface PrivatePhoto {
  readonly bytes: Uint8Array;
  readonly mime: ImageMime;
  readonly outputSha256: string;
  readonly referenceSha256: string;
  readonly provenance: PhotoProvenance;
}

type Json = Readonly<Record<string, unknown>>;

/** Real wiring for the root glue: global fetch, Bun file reads, system clock. */
export function bunPhotoService(config: Pick<PhotoService, "apiKey" | "llmBaseUrl">): PhotoService {
  return { ...config, fetch: (url, init) => fetch(url, init), readFile: path => Bun.file(path).bytes(), now: () => new Date() };
}

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function failed(stage: PhotoFailure["stage"], reason: PhotoFailureReason, httpStatus?: number): PhotoFailure {
  return httpStatus === undefined ? { status: "failed", stage, reason } : { status: "failed", stage, reason, httpStatus };
}

function asRecord(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : null;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return bytes.length >= prefix.length && prefix.every((value, index) => bytes[index] === value);
}

function endsWith(bytes: Uint8Array, suffix: readonly number[]): boolean {
  const offset = bytes.length - suffix.length;
  return offset >= 0 && suffix.every((value, index) => bytes[offset + index] === value);
}

function inspectImage(bytes: Uint8Array): { readonly mime: ImageMime; readonly complete: boolean } | null {
  if (startsWith(bytes, PNG_MAGIC)) return { mime: "image/png", complete: endsWith(bytes, PNG_END) };
  if (startsWith(bytes, JPEG_MAGIC)) {
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0) end--;
    return { mime: "image/jpeg", complete: end >= 2 && bytes[end - 2] === 0xff && bytes[end - 1] === 0xd9 };
  }
  return null;
}

async function verifyReference(
  persona: PersonaId,
  reference: PhotoReference,
  readFile: PhotoService["readFile"],
): Promise<PhotoOutcome<VerifiedReference>> {
  const fail = (reason: PhotoFailureReason): PhotoFailure => failed("reference", reason);
  if (reference.persona !== persona) return fail("reference_persona_mismatch");
  if (!isAbsolute(reference.path) || reference.path.includes("://")) return fail("reference_invalid_path");
  if (!SHA256.test(reference.expectedSha256)) return fail("reference_invalid_hash");
  let bytes: Uint8Array;
  try {
    bytes = await readFile(reference.path);
  } catch (error) {
    if (error instanceof Error) return fail("reference_missing");
    throw error;
  }
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return fail("reference_invalid");
  const sha256 = sha256Hex(bytes);
  if (sha256 !== reference.expectedSha256) return fail("reference_hash_mismatch");
  const seen = inspectImage(bytes);
  if (seen === null || !seen.complete) return fail("reference_invalid");
  if (seen.mime !== reference.mime) return fail("reference_mime_mismatch");
  return { status: "ok", value: { bytes, mime: seen.mime, sha256 } };
}

function resolveEndpoint(base: string | undefined, model: typeof MODEL | typeof NANO_BANANA_IMAGE_MODEL = MODEL): string | null {
  try {
    const url = new URL(base || DEFAULT_LLM_BASE_URL);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") return null;
    return `${url.origin}/v1beta/models/${model}:generateContent`;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** Config and reference checks only. Makes no provider request. */
export async function preparePhoto(input: PhotoInput, service: PhotoService): Promise<PhotoOutcome<PreparedPhoto>> {
  if (!API_KEY.test(service.apiKey)) return failed("config", "missing_credentials");
  const endpoint = resolveEndpoint(service.llmBaseUrl);
  if (endpoint === null) return failed("config", "invalid_endpoint");
  const reference = await verifyReference(input.persona, input.reference, service.readFile);
  if (reference.status === "failed") return reference;
  return { status: "ok", value: { endpoint, scene: input.scene, reference: reference.value } };
}

function httpFailure(status: number): PhotoFailure {
  const reason: PhotoFailureReason = status === 429 ? "rate_limited"
    : status === 401 || status === 403 ? "unauthorized"
    : status >= 500 ? "provider_error" : "http_error";
  return failed("provider", reason, status);
}

export function photoDiagnosticText(text: string, limit: number, apiKey: string): string {
  return (apiKey ? text.replaceAll(apiKey, "[redacted]") : text)
    .replace(/https?:\/\/\S+/giu, "[url]").replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(/((?:api[_-]?key|token|password|authorization)\s*[:=]\s*)\S+/giu, "$1[redacted]")
    .replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, limit);
}
const REFUSAL_CODES = new Set(["INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "NOT_FOUND",
  "FAILED_PRECONDITION", "INVALID_REQUEST_ERROR", "AUTHENTICATION_ERROR", "INVALID_API_KEY", "MODEL_NOT_FOUND",
  "CONTENT_POLICY_VIOLATION", "PROHIBITED_CONTENT", "SAFETY", "BLOCKLIST", "BILLING_ERROR", "INSUFFICIENT_QUOTA", "CAPTCHA_REQUIRED"]);
const TRANSIENT_CODES = new Set(["NO_IMAGE", "NO_IMAGE_RETURNED", "EMPTY_IMAGE", "IMAGE_GENERATION_FAILED",
  "IMAGE_GENERATION_ERROR", "CONTENT_FILTER", "OUTPUT_FILTERED", "IMAGE_SAFETY", "INTERNAL", "UNAVAILABLE",
  "DEADLINE_EXCEEDED", "ABORTED", "SERVER_ERROR", "TIMEOUT"]);

/** Card callers may recover transient private image failures; other callers still make only one request. */
export function photoFailureDisposition(failure: PhotoFailure): "refusal" | "rate_limited" | "transient" {
  if (failure.stage !== "provider" || failure.reason === "unauthorized" || failure.reason === "provider_refused") return "refusal";
  if (failure.reason === "rate_limited") return "rate_limited";
  if (failure.retryable === true) return "transient";
  if (failure.reason === "http_error" && ![408, 409, 425].includes(failure.httpStatus ?? 0)) return "refusal";
  return "transient";
}

function providerFailure(status: number, body: unknown, service: Pick<PhotoService, "apiKey" | "now">, fallback: PhotoFailureReason,
  headerDelay?: number): PhotoFailure {
  const root = asRecord(body), error = asRecord(root?.["error"]);
  const candidates = root?.["candidates"], candidate = asRecord(Array.isArray(candidates) ? candidates[0] : undefined);
  const feedback = asRecord(root?.["promptFeedback"]), block = feedback?.["blockReason"];
  const parts = asRecord(candidate?.["content"])?.["parts"];
  const textPart = (Array.isArray(parts) ? parts : []).map(asRecord).find(part => typeof part?.["text"] === "string")?.["text"];
  const rawCode = error?.["code"] ?? error?.["status"] ?? root?.["code"];
  const rawType = error?.["type"] ?? root?.["type"] ?? error?.["status"];
  const rawMessage = error?.["message"] ?? (typeof root?.["error"] === "string" ? root["error"] : undefined) ??
    root?.["message"] ?? feedback?.["blockReasonMessage"] ?? textPart ?? (typeof body === "string" ? body : undefined);
  const text = (value: unknown, limit: number): string | undefined =>
    typeof value === "string" ? photoDiagnosticText(value, limit, service.apiKey) :
      typeof value === "number" && Number.isFinite(value) ? String(value).slice(0, limit) : undefined;
  const normalizeCode = (value: unknown) => typeof value === "string" || typeof value === "number"
    ? String(value).trim().toUpperCase().replace(/[- ]/gu, "_") : "";
  const codes = [error?.["code"], error?.["type"], error?.["status"], root?.["code"], root?.["type"]].map(normalizeCode);
  const explicitRetry = error?.["retryable"] ?? root?.["retryable"];
  const rateLimited = status === 429 || codes.some(code => code === "429" || code === "RESOURCE_EXHAUSTED");
  const knownTransient = explicitRetry === true || codes.some(code => TRANSIENT_CODES.has(code)) ||
    typeof rawMessage === "string" && /\bno image(?: was)? (?:returned|generated)\b|\bempty image\b/iu.test(rawMessage);
  const promptBlocked = typeof block === "string" && block !== "" && block !== "BLOCK_REASON_UNSPECIFIED";
  const refused = promptBlocked ||
    explicitRetry === false || codes.some(code => REFUSAL_CODES.has(code) || code === "401" || code === "403") ||
    !knownTransient && !rateLimited && codes.some(code => code === "400" || code === "404");
  const reason = status === 401 || status === 403 ? "unauthorized" : refused ? "provider_refused" :
    rateLimited ? "rate_limited" : fallback;
  const providerCode = text(promptBlocked ? block : rawCode ?? candidate?.["finishReason"], 64);
  const providerType = text(rawType ?? candidate?.["finishReason"], 64);
  const message = text(rawMessage, 160);
  const delays = [retryDelay(body), headerDelay].filter((delay): delay is number => delay !== undefined);
  const parameter = error?.["param"] ?? (typeof rawMessage === "string"
    ? /\b(size|quality)\b/iu.exec(rawMessage)?.[1]?.toLowerCase() : undefined);
  const unsupportedParameter = (status === 400 || status === 422) && explicitRetry !== false && !promptBlocked &&
    !codes.some(code => REFUSAL_CODES.has(code) && !["INVALID_ARGUMENT", "INVALID_REQUEST_ERROR"].includes(code)) &&
    codes.some(code => ["INVALID_ARGUMENT", "INVALID_REQUEST_ERROR", "UNSUPPORTED_PARAMETER", "UNSUPPORTED_VALUE",
      "INVALID_PARAMETER", "INVALID_VALUE"].includes(code)) &&
    typeof rawMessage === "string" && /unsupported|not supported|invalid|must be|supported (?:values|sizes)|out of range/iu.test(rawMessage) &&
    !/policy|moderation|safety|billing|quota|permission|authentication/iu.test(rawMessage) &&
    (parameter === "size" || parameter === "quality") ? parameter : undefined;
  return { ...failed("provider", reason, status),
    ...(providerCode ? { providerCode } : {}), ...(providerType ? { providerType } : {}), ...(message ? { message } : {}),
    ...(knownTransient && reason !== "provider_refused" && reason !== "unauthorized" ? { retryable: true } : {}),
    ...(delays.length ? { retryAfterMs: Math.max(...delays) } : {}),
    ...(unsupportedParameter === undefined ? {} : { unsupportedParameter }),
  };
}

function retryDelay(body: unknown, headers?: Headers, now = 0): number | undefined {
  const delays: number[] = [];
  const add = (value: unknown, scale: number) => {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value.trim()))) return;
    const milliseconds = Number(value) * scale;
    if (Number.isFinite(milliseconds) && milliseconds >= 0)
      delays.push(Math.min(Number.MAX_SAFE_INTEGER, Math.ceil(milliseconds)));
  };
  const after = headers?.get("retry-after")?.trim();
  if (after) {
    if (/^\d+(?:\.\d+)?$/u.test(after)) add(after, 1000);
    else if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(after)) {
      const date = Date.parse(after);
      if (Number.isFinite(date)) add(Math.max(0, date - now), 1);
    }
  }
  for (const name of ["retry-after-ms", "x-retry-after-ms"]) add(headers?.get(name), 1);
  const duration = (value: unknown) => {
    if (typeof value === "string" && /^\d+(?:\.\d+)?s$/u.test(value)) add(value.slice(0, -1), 1000);
    const record = asRecord(value);
    if (record !== null && (typeof record["seconds"] === "number" || typeof record["seconds"] === "string") &&
      /^\d+$/u.test(String(record["seconds"])) &&
      (record["nanos"] === undefined || typeof record["nanos"] === "number" &&
        Number.isInteger(record["nanos"]) && record["nanos"] >= 0 && record["nanos"] < 1_000_000_000))
      add(Number(record["seconds"]) * 1000 + Number(record["nanos"] ?? 0) / 1_000_000, 1);
  };
  const root = asRecord(body);
  for (const record of [root, asRecord(root?.["error"]), asRecord(root?.["parameters"])]) {
    if (record === null) continue;
    for (const key of ["retry_after", "retryAfter"]) add(record[key], 1000);
    for (const key of ["retry_after_ms", "retryAfterMs"]) add(record[key], 1);
    duration(record["retryDelay"]);
    const details = record["details"];
    for (const entry of Array.isArray(details) ? details.slice(0, 16) : []) {
      const detail = asRecord(entry);
      if (detail?.["@type"] === "type.googleapis.com/google.rpc.RetryInfo") duration(detail["retryDelay"]);
    }
  }
  return delays.length ? Math.max(...delays) : undefined;
}

/** Inspect a bounded body; return only sanitized, capped diagnostic fields, never the full response. */
async function httpResponseFailure(response: Response, service: Pick<PhotoService, "apiKey" | "now">): Promise<PhotoFailure> {
  let body: unknown;
  if (response.body !== null) {
    try {
      const text = Buffer.from(await readBoundedBytes(response, 65_536)).toString("utf8");
      try { body = JSON.parse(text); } catch { body = text; }
    } catch { /* An unreadable or oversized body cannot erase the observed HTTP status or retry headers. */ }
  }
  return providerFailure(response.status, body, service, httpFailure(response.status).reason,
    retryDelay(undefined, response.headers, service.now().getTime()));
}

async function post<Body extends string | FormData>(endpoint: string, body: Body,
  service: Omit<PhotoService, "fetch"> & {
    readonly fetch: (url: string, init: Omit<PhotoRequestInit, "body"> & { readonly body: Body }) => Promise<Response>;
  }): Promise<PhotoOutcome<{
  readonly text: string; readonly httpStatus: number; readonly retryAfterMs?: number;
}>> {
  try {
    const res = await service.fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${service.apiKey}`, ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}) },
      body,
      signal: AbortSignal.timeout(service.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      redirect: "error",
    });
    if (!res.ok) return await httpResponseFailure(res, service);
    const text = await res.text();
    const retryAfterMs = retryDelay(undefined, res.headers, service.now().getTime());
    return text.length > MAX_RESPONSE_CHARS ? failed("provider", "response_too_large", res.status) :
      { status: "ok", value: { text, httpStatus: res.status, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) } };
  } catch (error) {
    if (error instanceof Error) {
      return { ...failed("provider", error.name === "TimeoutError" || error.name === "AbortError" ? "timeout" : "network_error"),
        message: photoDiagnosticText(error.message, 160, service.apiKey) };
    }
    throw error;
  }
}

function collectInline(body: Json): { readonly inlines: readonly Json[]; readonly flow: Json | null } {
  const inlines: Json[] = [];
  let flow = asRecord(body["flow"]);
  const candidates = body["candidates"];
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const record = asRecord(candidate);
    if (record === null) continue;
    flow ??= asRecord(record["flow"]);
    const parts = asRecord(record["content"])?.["parts"];
    for (const part of Array.isArray(parts) ? parts : []) {
      const inline = asRecord(asRecord(part)?.["inlineData"]);
      if (inline !== null) inlines.push(inline);
    }
  }
  return { inlines, flow };
}

function decodeImage(inline: Json): PhotoOutcome<{ readonly bytes: Uint8Array; readonly mime: ImageMime }> {
  const fail = (reason: PhotoFailureReason): PhotoFailure => failed("provider", reason);
  const mimeType = inline["mimeType"];
  const data = inline["data"];
  if (mimeType !== "image/jpeg" && mimeType !== "image/png") return fail("unsupported_mime");
  if (typeof data !== "string" || data.length === 0) return fail("incomplete_image");
  if (data.length % 4 !== 0 || !BASE64.test(data)) return fail("invalid_base64");
  const bytes = new Uint8Array(Buffer.from(data, "base64"));
  if (bytes.length === 0) return fail("incomplete_image");
  if (bytes.length > MAX_IMAGE_BYTES) return fail("response_too_large");
  const seen = inspectImage(bytes);
  if (seen === null) return fail("not_an_image");
  if (seen.mime !== mimeType) return fail("mime_mismatch");
  if (!seen.complete) return fail("incomplete_image");
  return { status: "ok", value: { bytes, mime: seen.mime } };
}

/** Shared wire validation and failure policy; GPT card images use the OpenAI transport, Flow card images `renderSceneImage`; neither falls back to the other. */
export { post as postImageRequest, providerFailure as photoProviderFailure, httpResponseFailure as photoHttpFailure,
  decodeImage as decodePhotoImage, inspectImage as inspectPhotoImage };

function flowId(value: unknown): string | undefined {
  return typeof value === "string" && FLOW_ID.test(value) ? value : undefined;
}

interface Rendered { readonly bytes: Uint8Array; readonly mime: ImageMime; readonly outputSha256: string; readonly flow: Json | null }

/** Exactly one provider request: post, parse, and require one complete inline image. */
async function requestImage(endpoint: string, body: string, service: PhotoService): Promise<PhotoOutcome<Rendered>> {
  const sent = await post(endpoint, body, service);
  if (sent.status === "failed") return sent;
  let parsed: unknown;
  try {
    parsed = JSON.parse(sent.value.text);
  } catch (error) {
    if (error instanceof SyntaxError) return failed("provider", "invalid_response", sent.value.httpStatus);
    throw error;
  }
  const response = asRecord(parsed);
  if (response === null) return failed("provider", "invalid_response", sent.value.httpStatus);
  const fail = (reason: PhotoFailureReason) => providerFailure(sent.value.httpStatus, response, service, reason, sent.value.retryAfterMs);
  const blockReason = asRecord(response["promptFeedback"])?.["blockReason"];
  if (response["error"] !== undefined && response["error"] !== null ||
    typeof blockReason === "string" && blockReason !== "" && blockReason !== "BLOCK_REASON_UNSPECIFIED")
    return fail("provider_logical_error");
  const candidates = response["candidates"];
  const finishReason = asRecord(Array.isArray(candidates) ? candidates[0] : undefined)?.["finishReason"];
  if (typeof finishReason === "string" &&
    ["NO_IMAGE", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_OTHER", "CONTENT_FILTER", "SAFETY", "RECITATION"]
      .includes(finishReason.toUpperCase())) return fail("no_image");
  const { inlines, flow } = collectInline(response);
  const [inline, ...extra] = inlines;
  if (inline === undefined) return fail("no_image");
  if (extra.length > 0) return fail("multiple_images");
  const image = decodeImage(inline);
  if (image.status === "failed") return fail(image.reason);
  return { status: "ok", value: { bytes: image.value.bytes, mime: image.value.mime, outputSha256: sha256Hex(image.value.bytes), flow } };
}

function flowIds(flow: Json | null): { readonly mediaId?: string; readonly projectId?: string } {
  const mediaId = flowId(flow?.["mediaId"]);
  const projectId = flowId(flow?.["projectId"]);
  return { ...(mediaId === undefined ? {} : { mediaId }), ...(projectId === undefined ? {} : { projectId }) };
}

/** Gemini accepts a prompt alone or a verified image and prompt on the same generateContent route. */
export async function renderNanoBananaImage(input: {
  readonly prompt: string; readonly aspectRatio: "1:1" | "3:4"; readonly reference?: VerifiedReference;
}, service: PhotoService): Promise<PhotoOutcome<{ readonly bytes: Uint8Array; readonly mime: ImageMime; readonly outputSha256: string }>> {
  if (!API_KEY.test(service.apiKey)) return failed("config", "missing_credentials");
  const endpoint = resolveEndpoint(service.llmBaseUrl, NANO_BANANA_IMAGE_MODEL);
  if (endpoint === null) return failed("config", "invalid_endpoint");
  const { reference } = input;
  const rendered = await requestImage(endpoint, JSON.stringify({
    contents: [{ role: "user", parts: [{ text: input.prompt }, ...(reference ? [{
      inlineData: { mimeType: reference.mime, data: Buffer.from(reference.bytes).toString("base64") },
    }] : [])] }],
    generationConfig: { candidateCount: 1, responseModalities: ["TEXT", "IMAGE"],
      imageConfig: { aspectRatio: input.aspectRatio, imageSize: "2K" } },
  }), service);
  if (rendered.status === "failed") return rendered;
  const { bytes, mime, outputSha256 } = rendered.value;
  if (outputSha256 === reference?.sha256) return failed("provider", "identical_to_reference");
  return { status: "ok", value: { bytes, mime, outputSha256 } };
}

/** Exactly one provider request, no retry. The reference was verified by `preparePhoto`. */
export async function renderPhoto(prepared: PreparedPhoto, service: PhotoService): Promise<PhotoOutcome<PrivatePhoto>> {
  const { reference, scene } = prepared;
  const body = JSON.stringify({
    contents: [{ role: "user", parts: [
      { text: `${SCENE_PROMPTS[scene]} ${PHOTO_REALISM}` },
      { inlineData: { mimeType: reference.mime, data: Buffer.from(reference.bytes).toString("base64") } },
    ] }],
    generationConfig: { candidateCount: 1, imageConfig: { aspectRatio: "3:4", imageSize: FLOW_IMAGE_SIZE }, flow: { mode: "references" } },
  });
  const rendered = await requestImage(prepared.endpoint, body, service);
  if (rendered.status === "failed") return rendered;
  const { bytes, mime, outputSha256, flow } = rendered.value;
  if (outputSha256 === reference.sha256) return failed("provider", "identical_to_reference");
  return {
    status: "ok",
    value: {
      bytes, mime, outputSha256, referenceSha256: reference.sha256,
      provenance: {
        provider: "flow", model: MODEL, mode: "references", scene, aspectRatio: "3:4", imageSize: FLOW_IMAGE_SIZE,
        generatedAt: service.now().toISOString(), ...flowIds(flow),
      },
    },
  };
}

export interface ScenePhoto {
  readonly bytes: Uint8Array;
  readonly mime: ImageMime;
  readonly outputSha256: string;
  readonly provenance: {
    readonly provider: "flow"; readonly model: typeof MODEL; readonly scene: string;
    readonly aspectRatio: "3:4"; readonly imageSize: typeof FLOW_IMAGE_SIZE; readonly generatedAt: string;
    readonly mediaId?: string; readonly projectId?: string;
  } & ({ readonly mode: "text" } | { readonly mode: "references"; readonly referenceSha256: string });
}

/** Persisted Flow history retains its original model and imageSize; renderers still return only the current contract. */
export type StoredPhotoProvenance = (Omit<PhotoProvenance, "model" | "imageSize"> | Omit<ScenePhoto["provenance"], "model" | "imageSize">) & {
  readonly model: ReadableFlowImageModel;
  readonly imageSize: ReadableFlowImageSize;
};

/** A scene bound to a verified reference; never falls back to text generation. */
export async function renderReferenceSceneImage(input: {
  readonly scene: string; readonly prompt: string; readonly persona: PersonaId; readonly reference: PhotoReference;
}, service: PhotoService): Promise<PhotoOutcome<ScenePhoto>> {
  if (!API_KEY.test(service.apiKey)) return failed("config", "missing_credentials");
  const endpoint = resolveEndpoint(service.llmBaseUrl);
  if (endpoint === null) return failed("config", "invalid_endpoint");
  const checked = await verifyReference(input.persona, input.reference, service.readFile);
  if (checked.status === "failed") return checked;
  const reference = checked.value;
  const body = JSON.stringify({
    contents: [{ role: "user", parts: [
      { text: `${input.prompt} ${PHOTO_REALISM}` },
      { inlineData: { mimeType: reference.mime, data: Buffer.from(reference.bytes).toString("base64") } },
    ] }],
    generationConfig: { candidateCount: 1, imageConfig: { aspectRatio: "3:4", imageSize: FLOW_IMAGE_SIZE }, flow: { mode: "references" } },
  });
  const rendered = await requestImage(endpoint, body, service);
  if (rendered.status === "failed") return rendered;
  const { bytes, mime, outputSha256, flow } = rendered.value;
  if (outputSha256 === reference.sha256) return failed("provider", "identical_to_reference");
  return { status: "ok", value: { bytes, mime, outputSha256, provenance: {
    provider: "flow", model: MODEL, mode: "references", scene: input.scene, referenceSha256: reference.sha256,
    aspectRatio: "3:4", imageSize: FLOW_IMAGE_SIZE, generatedAt: service.now().toISOString(), ...flowIds(flow),
  } } };
}

/** Reference-free scene image (no person reference is sent): config check, then exactly one provider request, no retry. `realism` replaces the phone-photo guidance (card backgrounds carry their own look). */
export async function renderSceneImage(input: { readonly scene: string; readonly prompt: string; readonly realism?: string }, service: PhotoService): Promise<PhotoOutcome<ScenePhoto>> {
  if (!API_KEY.test(service.apiKey)) return failed("config", "missing_credentials");
  const endpoint = resolveEndpoint(service.llmBaseUrl);
  if (endpoint === null) return failed("config", "invalid_endpoint");
  const body = JSON.stringify({
    contents: [{ role: "user", parts: [{ text: `${input.prompt} ${input.realism ?? PHOTO_REALISM}`.trim() }] }],
    generationConfig: { candidateCount: 1, imageConfig: { aspectRatio: "3:4", imageSize: FLOW_IMAGE_SIZE } },
  });
  const rendered = await requestImage(endpoint, body, service);
  if (rendered.status === "failed") return rendered;
  const { bytes, mime, outputSha256, flow } = rendered.value;
  return {
    status: "ok",
    value: {
      bytes, mime, outputSha256,
      provenance: {
        provider: "flow", model: MODEL, mode: "text", scene: input.scene, aspectRatio: "3:4", imageSize: FLOW_IMAGE_SIZE,
        generatedAt: service.now().toISOString(), ...flowIds(flow),
      },
    },
  };
}
