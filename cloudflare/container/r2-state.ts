// Zero-dependency R2 S3 SigV4 state synchronizer for single-container SNS cold migration & persistence.
// Commands:
//   seed    <rootDir>   Pack base tar.zst parts (with dirs & modes) + upload v2 manifest
//   upload  <rootDir>   Upload changed/new files as overlay + atomic CAS manifest.json
//   restore <rootDir>   Validate & restore base parts (if base id changed) + overlay + enforce invariants
//   watch   <rootDir>   Debounced fs.watch write-through + 60s stat-cached sweep + serialized shutdown flush
//   flush   <rootDir>   Final content-hashed sync before container exit (assets stat-cached)
//   status              Read-only check of R2 manifest reachability
import { createHash, createHmac } from "node:crypto";
import { createWriteStream, watch as fsWatch } from "node:fs";
import { chmod, chown, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";

export interface R2Config {
  readonly accountId: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly prefix: string;
  readonly endpoint: string;
  readonly statusPath: string;
}

export interface ManifestEntry {
  readonly sha256: string;
  readonly size: number;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtimeMs: number;
  /** Immutable content-addressed blob hash under `blobs/<sha256>`. Absent on legacy `files/<rel>` entries. */
  readonly blob?: string;
}

export interface BaseArchivePart {
  readonly top: (typeof SYNC_TOP_DIRS)[number];
  readonly name: string;
  readonly key: string;
  readonly sha256: string;
  readonly size: number;
}

export interface StateManifest {
  readonly version: 1 | 2;
  readonly updatedAt: number;
  readonly base?: {
    readonly id: string;
    readonly parts: readonly BaseArchivePart[];
    readonly files: Record<string, ManifestEntry>;
  };
  readonly files: Record<string, ManifestEntry>;
  readonly deleted?: readonly string[];
}

export interface ManifestReadResult {
  readonly manifest: StateManifest;
  readonly etag: string | null;
}

const SYNC_TOP_DIRS = ["config", "secrets", "seal", "runtime", "data", "session-browser"] as const;
const STREAM_HASH_THRESHOLD_BYTES = 16 * 1024 * 1024;
const CRITICAL_BASE_FILES = [
  "seal/cutover.sealed",
  "runtime/runtime.env",
  "runtime/review-generation/runtime.env",
  "secrets/activity-telegram",
] as const;
const PRIVATE_DATA_SUBDIRS = [
  "persona-private",
  ".storage",
  ".recovered-locks",
  "scheduler-outcomes",
  "approved-dispatch",
  "card-auto-receipts",
  "deal-coupang-checks",
  "deal-price-checks",
  "deal-replies",
  "operator-continuations",
  "review-assets",
  "review-batches",
  "review-generation-staging",
  "review-inputs",
  "threads-webhooks",
  "unfollow-evidence",
] as const;
const PRIVATE_RUNTIME_SUBDIRS = [
  "activity-report",
  "env-fence-quarantine-78cee79c-3b68-442b-ae52-08929009af50",
  "locks",
  "model-config",
  "owner-reminders",
  "publish.queue",
  "review-buttons",
  "review-generation",
  "review-reference",
  "scheduler-outcomes",
] as const;
const SAFE_PART_NAME = /^[a-z0-9-]+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ANY_LOCK_PATH_RE = /(^|\/)[^/]+\.lock(\/|$)/;
const RELEASED_DIR_RE = /(^|\/)\.released-[^/]+(\/|$)/;

export function normalizeStrongEtag(raw: string | null): string | null {
  if (!raw) return null;
  let tag = raw.trim();
  if (!tag) return null;
  if (tag.startsWith("W/") || tag.startsWith("w/")) tag = tag.slice(2).trim();
  if (!tag) return null;
  if (!(tag.startsWith("\"") && tag.endsWith("\""))) tag = `"${tag}"`;
  return tag;
}

export function loadR2Config(env: Readonly<Record<string, string | undefined>> = process.env): R2Config {
  const accountId = (env["R2_ACCOUNT_ID"] ?? "").trim();
  const bucket = (env["R2_BUCKET"] ?? "").trim();
  const accessKeyId = (env["R2_ACCESS_KEY_ID"] ?? "").trim();
  const secretAccessKey = (env["R2_SECRET_ACCESS_KEY"] ?? "").trim();
  const rawPrefix = (env["R2_PREFIX"] ?? "sns-k3s-v1").replace(/^\/+|\/+$/g, "");
  const endpoint = (env["R2_ENDPOINT"] ?? (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : "")).replace(/\/+$/g, "");
  const statusPath = env["SNS_R2_STATUS_PATH"] || "/run/sns-r2-status.json";
  if (!bucket || !accessKeyId || !secretAccessKey || !endpoint) {
    throw new Error("r2_config_missing");
  }
  return { accountId, bucket, accessKeyId, secretAccessKey, prefix: rawPrefix, endpoint, statusPath };
}

const sha256Hex = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

async function sha256File(filePath: string): Promise<{ readonly sha256: string; readonly size: number }> {
  const hasher = createHash("sha256");
  let size = 0;
  const reader = Bun.file(filePath).stream().getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      hasher.update(value);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { sha256: hasher.digest("hex"), size };
}

const hmac = (key: Buffer | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3Path(bucket: string, key: string): string {
  const parts = [bucket, ...key.split("/").filter(Boolean)].map(encodeRfc3986);
  return "/" + parts.join("/");
}

function amzDate(now: Date): { readonly amz: string; readonly date: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { amz: iso, date: iso.slice(0, 8) };
}

export function signS3Request(input: {
  readonly method: "GET" | "PUT" | "HEAD" | "DELETE";
  readonly endpoint: string;
  readonly bucket: string;
  readonly key: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly body?: Uint8Array;
  readonly payloadSha256?: string;
  readonly contentType?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly now?: Date;
}): { readonly url: string; readonly headers: Record<string, string> } {
  const region = "auto";
  const service = "s3";
  const parsed = new URL(input.endpoint);
  const path = encodeS3Path(input.bucket, input.key);
  const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const canonicalQuery = input.query
    ? Object.entries(input.query)
      .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
      .sort((a, b) => compareCodePoints(a[0], b[0]) || compareCodePoints(a[1], b[1]))
      .map(([k, v]) => `${k}=${v}`)
      .join("&")
    : "";
  const { amz, date } = amzDate(input.now ?? new Date());
  const payloadHash = input.payloadSha256 ?? (input.body !== undefined ? sha256Hex(input.body) : sha256Hex(""));

  const canonicalHeadersList: [string, string][] = [
    ["host", parsed.host],
    ["x-amz-content-sha256", payloadHash],
    ["x-amz-date", amz],
  ];
  if (input.contentType !== undefined) {
    canonicalHeadersList.push(["content-type", input.contentType]);
  }
  const extraOut: Record<string, string> = {};
  if (input.extraHeaders) {
    for (const [k, v] of Object.entries(input.extraHeaders)) {
      const lower = k.toLowerCase();
      canonicalHeadersList.push([lower, v.trim()]);
      extraOut[k] = v.trim();
    }
  }
  canonicalHeadersList.sort((a, b) => compareCodePoints(a[0], b[0]));

  const canonicalHeaders = canonicalHeadersList.map(([k, v]) => `${k}:${v}\n`).join("");
  const signedHeaders = canonicalHeadersList.map(([k]) => k).join(";");
  const canonicalRequest = [input.method, path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amz, scope, sha256Hex(canonicalRequest)].join("\n");

  const kDate = hmac(`AWS4${input.secretAccessKey}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const headers: Record<string, string> = {
    "x-amz-date": amz,
    "x-amz-content-sha256": payloadHash,
    ...extraOut,
    Authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (input.contentType !== undefined) {
    headers["Content-Type"] = input.contentType;
  }
  return { url: `${input.endpoint}${path}${canonicalQuery ? `?${canonicalQuery}` : ""}`, headers };
}

export function shouldSyncRelPath(relPath: string): boolean {
  const norm = relPath.replaceAll(sep, "/").replace(/^\/+/, "");
  if (!norm || norm.includes("..") || !norm.includes("/")) return false;
  if (norm.endsWith(".tmp") || norm.endsWith(".active")) return false;
  if (norm.startsWith("data/graph-stage/")) return false;
  if (norm.startsWith("runtime/publish.queue/")) {
    const file = norm.slice("runtime/publish.queue/".length);
    if (file.endsWith(".ticket") || file.endsWith(".gate") || file === "allocator" || file === "turnstile" || file === "priority") {
      return false;
    }
  }
  // Exclude all *.lock files/dirs, *.flock, and .released-* dirs outside .recovered-locks/ audit records.
  if (!norm.includes("/.recovered-locks/") && (ANY_LOCK_PATH_RE.test(norm) || RELEASED_DIR_RE.test(norm) || norm.endsWith(".flock"))) {
    return false;
  }
  if (norm.startsWith("session-browser/")) {
    const sub = norm.slice("session-browser/".length);
    if (
      sub === "SingletonLock" ||
      sub === "SingletonSocket" ||
      sub === "SingletonCookie" ||
      sub === ".owner.lock" ||
      sub === "Variations" ||
      sub.startsWith("BrowserMetrics") ||
      sub.startsWith("Safe Browsing") ||
      sub === "Default/History" ||
      sub === "Default/History-journal" ||
      sub === "Default/Favicons" ||
      sub === "Default/Favicons-journal" ||
      sub === "Default/DIPS" ||
      sub.startsWith("Default/DIPS-") ||
      sub === "Default/Reporting and NEL" ||
      sub.startsWith("Default/Reporting and NEL-") ||
      sub === "Default/Top Sites" ||
      sub.startsWith("Default/Top Sites-") ||
      sub === "Default/Network Action Predictor" ||
      sub.startsWith("Default/Network Action Predictor-") ||
      sub.startsWith("Default/shared_proto_db/") ||
      sub.startsWith("Default/Site Characteristics Database/") ||
      sub.startsWith("Default/Cache/") ||
      sub.startsWith("Default/Code Cache/") ||
      sub.startsWith("Default/GPUCache/") ||
      sub.startsWith("Default/DawnWebGPUCache/") ||
      sub.startsWith("Default/DawnGraphiteCache/") ||
      sub.startsWith("Default/Service Worker/CacheStorage/") ||
      sub.startsWith("Default/Service Worker/ScriptCache/") ||
      sub.startsWith("component_crx_cache/") ||
      sub.startsWith("CertificateRevocation/") ||
      sub.startsWith("WasmTtsEngine/") ||
      sub.startsWith("segmentation_platform/") ||
      sub.startsWith("OnDeviceHeadSuggestModel/") ||
      sub.startsWith("OptimizationHints/") ||
      sub.startsWith("ActorSafetyLists/") ||
      sub.startsWith("hyphen-data/") ||
      sub.startsWith("ZxcvbnData/") ||
      sub.startsWith("GrShaderCache/") ||
      sub.startsWith("ShaderCache/")
    ) {
      return false;
    }
  }
  const top = norm.split("/", 1)[0];
  return top === "config" || top === "secrets" || top === "seal" || top === "runtime" || top === "data" || top === "session-browser";
}

function isAssetRelPath(relPath: string): boolean {
  return relPath.startsWith("data/review-assets/") || relPath.startsWith("data/deploy-samples-");
}

function isPrivateRelPath(relPath: string): boolean {
  if (relPath.startsWith("runtime/") || relPath.startsWith("config/") || relPath.startsWith("secrets/") || relPath.startsWith("session-browser/")) {
    return true;
  }
  if (relPath.startsWith("data/")) {
    const rest = relPath.slice("data/".length);
    return PRIVATE_DATA_SUBDIRS.some(sub => rest === sub || rest.startsWith(`${sub}/`));
  }
  return false;
}

export function isRotatingRelPath(relPath: string): boolean {
  if (
    relPath.startsWith("data/threads-webhooks/") ||
    relPath.startsWith("data/persona-private/persona-evidence/")
  ) {
    return true;
  }
  if (relPath.startsWith("session-browser/")) {
    const sub = relPath.slice("session-browser/".length);
    return (
      sub.startsWith("Default/Local Storage/") ||
      sub.startsWith("Default/Session Storage/") ||
      sub.startsWith("Default/IndexedDB/") ||
      sub.startsWith("Default/Sessions/") ||
      sub.startsWith("Default/Sessions_Encrypted/") ||
      sub.startsWith("PKIMetadata/")
    );
  }
  return false;
}

function isEnoent(err: unknown): boolean {
  return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT";
}

export function isTopLevelCritical(relPath: string): boolean {
  if (!shouldSyncRelPath(relPath)) return false;
  if (relPath.startsWith("config/") || relPath.startsWith("secrets/") || relPath.startsWith("seal/")) return true;
  if (relPath.startsWith("runtime/")) return relPath !== "runtime/publish.queue/sequence";
  if (relPath.startsWith("data/")) {
    return !isAssetRelPath(relPath) &&
      (!relPath.startsWith("data/scheduler-outcomes/") || relPath.endsWith(".unadmitted.json"));
  }
  if (relPath.startsWith("session-browser/Default/")) {
    const sub = relPath.slice("session-browser/Default/".length);
    // High-churn Chromium stores (Local Storage/leveldb, Session Storage, IndexedDB, Sessions*) sync on the
    // 60s sweep and shutdown flush rather than triggering 2s write-through storms on every LevelDB compaction.
    return sub.startsWith("Cookies") || sub.startsWith("Network/Cookies") ||
      sub.startsWith("Network/Network Persistent State") || sub.startsWith("Network/TransportSecurity") ||
      sub.startsWith("Network Persistent State") || sub.startsWith("Preferences") || sub.startsWith("Web Data");
  }
  return relPath === "session-browser/Local State";
}

export function effectiveFilesOf(manifest: StateManifest | null): Record<string, ManifestEntry> {
  const out: Record<string, ManifestEntry> = {};
  if (!manifest) return out;
  if (manifest.base) Object.assign(out, manifest.base.files);
  if (manifest.deleted) {
    for (const rel of manifest.deleted) delete out[rel];
  }
  Object.assign(out, manifest.files);
  return out;
}

class PreconditionFailedError extends Error {
  constructor() {
    super("r2_manifest_precondition_failed");
    this.name = "PreconditionFailedError";
  }
}

async function fetchWithRetry(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const delays = [500, 1500];
  let lastErr: unknown;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      if ((res.status === 429 || res.status >= 500) && attempt < delays.length) {
        await res.body?.cancel().catch(() => {});
        await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt < delays.length) {
        await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("r2_fetch_failed");
}

export class R2Client {
  constructor(private readonly config: R2Config) {}

  private key(suffix: string): string {
    return this.config.prefix ? `${this.config.prefix}/${suffix}` : suffix;
  }

  manifestKey(): string {
    return this.key("manifest.json");
  }

  fileKey(relPath: string): string {
    return this.key(`files/${relPath}`);
  }

  blobKey(sha256: string): string {
    if (!SHA256_HEX.test(sha256)) {
      throw new Error(`r2_invalid_blob_hash:${sha256.slice(0, 32)}`);
    }
    return this.key(`blobs/${sha256}`);
  }

  objectKeyFor(relPath: string, entry: ManifestEntry): string {
    if (entry.blob !== undefined) {
      if (entry.blob !== entry.sha256 || !SHA256_HEX.test(entry.blob)) {
        throw new Error(`r2_manifest_blob_mismatch:${relPath}`);
      }
      return this.blobKey(entry.blob);
    }
    return this.fileKey(relPath);
  }

  blobPrefix(): string {
    return this.key("blobs/");
  }

  basePartKey(baseId: string, name: string): string {
    return this.key(`base/${baseId}/${name}.tar.zst`);
  }

  async listObjects(
    prefix: string,
    shouldStop?: () => boolean,
  ): Promise<readonly { readonly key: string; readonly lastModifiedMs: number }[]> {
    const decodeXml = (raw: string): string =>
      raw
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&quot;", '"')
        .replaceAll("&apos;", "'")
        .replaceAll("&amp;", "&");
    const items: { readonly key: string; readonly lastModifiedMs: number }[] = [];
    let continuationToken: string | undefined;
    for (;;) {
      if (shouldStop?.()) break;
      const query: Record<string, string> = {
        "list-type": "2",
        prefix,
        "max-keys": "1000",
        ...(continuationToken ? { "continuation-token": continuationToken } : {}),
      };
      const signed = signS3Request({
        method: "GET",
        endpoint: this.config.endpoint,
        bucket: this.config.bucket,
        key: "",
        query,
        accessKeyId: this.config.accessKeyId,
        secretAccessKey: this.config.secretAccessKey,
      });
      const res = await fetchWithRetry(signed.url, { method: "GET", headers: signed.headers }, 60_000);
      if (!res.ok) throw new Error(`r2_list_failed:${res.status}`);
      const xml = await res.text();
      for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const block = match[1]!;
        const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(block);
        const lmMatch = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block);
        if (!keyMatch || !lmMatch) continue;
        const lastModifiedMs = Date.parse(decodeXml(lmMatch[1]!.trim()));
        if (!Number.isFinite(lastModifiedMs)) continue;
        items.push({ key: decodeXml(keyMatch[1]!), lastModifiedMs });
      }
      const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml);
      const nextMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
      if (!truncated || !nextMatch) break;
      continuationToken = decodeXml(nextMatch[1]!.trim());
    }
    return items;
  }

  async deleteObject(key: string): Promise<void> {
    const signed = signS3Request({
      method: "DELETE",
      endpoint: this.config.endpoint,
      bucket: this.config.bucket,
      key,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
    });
    const res = await fetchWithRetry(signed.url, { method: "DELETE", headers: signed.headers }, 60_000);
    if (res.status === 404) return;
    if (!res.ok) throw new Error(`r2_delete_failed:${res.status}`);
  }

  async putObject(key: string, body: Uint8Array, contentType = "application/octet-stream", extraHeaders?: Readonly<Record<string, string>>): Promise<string | null> {
    const signed = signS3Request({
      method: "PUT",
      endpoint: this.config.endpoint,
      bucket: this.config.bucket,
      key,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      body,
      contentType,
      extraHeaders,
    });
    const res = await fetchWithRetry(signed.url, {
      method: "PUT",
      headers: signed.headers,
      body: new Blob([body]),
    }, 60_000);
    if (res.status === 412) {
      await res.body?.cancel().catch(() => {});
      throw new PreconditionFailedError();
    }
    if (!res.ok) {
      throw new Error(`r2_put_failed:${res.status}`);
    }
    return normalizeStrongEtag(res.headers.get("etag"));
  }

  async putBlobFile(filePath: string, contentType = "application/octet-stream"): Promise<{ readonly sha256: string; readonly size: number }> {
    const delays = [500, 1500];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      let res: Response;
      let sha256: string;
      let size: number;
      try {
        ({ sha256, size } = await sha256File(filePath));
        const signed = signS3Request({
          method: "PUT",
          endpoint: this.config.endpoint,
          bucket: this.config.bucket,
          key: this.blobKey(sha256),
          accessKeyId: this.config.accessKeyId,
          secretAccessKey: this.config.secretAccessKey,
          payloadSha256: sha256,
          contentType,
        });
        res = await fetch(signed.url, {
          method: "PUT",
          headers: signed.headers,
          body: Bun.file(filePath),
          signal: AbortSignal.timeout(300_000),
        });
      } catch (err) {
        if (isEnoent(err)) throw err;
        lastErr = err;
        if (attempt < delays.length) {
          await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
          continue;
        }
        break;
      }
      // Retry 400 (e.g. XAmzContentSHA256Mismatch if a large journal was atomically replaced mid-stream)
      // with a fresh hash+key, alongside transient 429/5xx errors. Fail fast on non-retryable 4xx (e.g. 401/403/404).
      if ((res.status === 400 || res.status === 429 || res.status >= 500) && attempt < delays.length) {
        await res.body?.cancel().catch(() => {});
        await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`r2_put_file_failed:${res.status}`);
      }
      await res.body?.cancel().catch(() => {});
      return { sha256, size };
    }
    throw lastErr instanceof Error ? lastErr : new Error("r2_put_file_failed");
  }

  async putFile(key: string, filePath: string, contentType = "application/zstd"): Promise<{ readonly sha256: string; readonly size: number }> {
    const { sha256, size } = await sha256File(filePath);
    const signed = signS3Request({
      method: "PUT",
      endpoint: this.config.endpoint,
      bucket: this.config.bucket,
      key,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      payloadSha256: sha256,
      contentType,
    });
    const delays = [500, 1500];
    let lastErr: unknown;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      try {
        const res = await fetch(signed.url, {
          method: "PUT",
          headers: signed.headers,
          body: Bun.file(filePath),
          signal: AbortSignal.timeout(300_000),
        });
        if ((res.status === 429 || res.status >= 500) && attempt < delays.length) {
          await res.body?.cancel().catch(() => {});
          await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
          continue;
        }
        if (!res.ok) throw new Error(`r2_put_file_failed:${res.status}`);
        return { sha256, size };
      } catch (err) {
        lastErr = err;
        if (attempt < delays.length) {
          await new Promise(resolve => setTimeout(resolve, delays[attempt]!));
          continue;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error("r2_put_file_failed");
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const signed = signS3Request({
      method: "GET",
      endpoint: this.config.endpoint,
      bucket: this.config.bucket,
      key,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
    });
    const res = await fetchWithRetry(signed.url, { method: "GET", headers: signed.headers }, 60_000);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`r2_get_failed:${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async downloadToFile(key: string, destPath: string, expectedSha256: string, expectedSize: number): Promise<void> {
    const signed = signS3Request({
      method: "GET",
      endpoint: this.config.endpoint,
      bucket: this.config.bucket,
      key,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
    });
    const res = await fetchWithRetry(signed.url, { method: "GET", headers: signed.headers }, 300_000);
    if (res.status === 404) throw new Error(`r2_object_missing:${key}`);
    if (!res.ok || !res.body) throw new Error(`r2_get_file_failed:${res.status}`);
    await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
    const hasher = createHash("sha256");
    let total = 0;
    const out = createWriteStream(destPath, { mode: 0o600 });
    let writeErr: Error | null = null;
    out.on("error", err => { writeErr = err; });
    const reader = res.body.getReader();
    try {
      for (;;) {
        if (writeErr) throw writeErr;
        const { value, done } = await reader.read();
        if (done) break;
        hasher.update(value);
        total += value.byteLength;
        if (!out.write(value)) {
          await new Promise<void>((resolve, reject) => {
            const onErr = (err: Error) => {
              out.off("drain", onDrain);
              reject(err);
            };
            const onDrain = () => {
              out.off("error", onErr);
              resolve();
            };
            out.once("drain", onDrain);
            out.once("error", onErr);
          });
        }
      }
      if (writeErr) throw writeErr;
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => err ? reject(err) : (writeErr ? reject(writeErr) : resolve())));
    } catch (err) {
      out.destroy();
      await rm(destPath, { force: true }).catch(() => {});
      throw err;
    } finally {
      reader.releaseLock();
    }
    const actualSha = hasher.digest("hex");
    if (actualSha !== expectedSha256 || total !== expectedSize) {
      await rm(destPath, { force: true }).catch(() => {});
      throw new Error(`r2_object_corrupt:${key}`);
    }
  }

  async readManifestWithEtag(): Promise<ManifestReadResult | null> {
    const signed = signS3Request({
      method: "GET",
      endpoint: this.config.endpoint,
      bucket: this.config.bucket,
      key: this.manifestKey(),
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
    });
    const res = await fetchWithRetry(signed.url, {
      method: "GET",
      headers: { ...signed.headers, "Accept-Encoding": "identity" },
    }, 60_000);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`r2_get_failed:${res.status}`);
    const parsed = JSON.parse(await res.text()) as StateManifest;
    if ((parsed.version !== 1 && parsed.version !== 2) || typeof parsed.files !== "object" || parsed.files === null) {
      throw new Error("r2_manifest_invalid");
    }
    return { manifest: parsed, etag: normalizeStrongEtag(res.headers.get("etag")) };
  }

  async readManifest(): Promise<StateManifest | null> {
    const res = await this.readManifestWithEtag();
    return res?.manifest ?? null;
  }

  async writeManifest(manifest: StateManifest, ifMatch?: string | null): Promise<string | null> {
    const bytes = Buffer.from(JSON.stringify(manifest) + "\n", "utf8");
    const strong = normalizeStrongEtag(ifMatch ?? null);
    const extra = strong ? { "If-Match": strong } : undefined;
    return await this.putObject(this.manifestKey(), bytes, "application/json", extra);
  }
}

export const CONTAINER_TOP_DIRS: Readonly<Record<string, string>> = {
  data: "/data",
  runtime: "/state",
  "session-browser": "/profile",
  seal: "/run/sns-seal",
  config: "/run/config/sns",
  secrets: "/run/secrets/sns",
};

export function topDirPath(
  rootDir: string,
  top: string,
  customMap?: Readonly<Record<string, string>>,
): string {
  const map = customMap ?? (rootDir === "@container" ? CONTAINER_TOP_DIRS : undefined);
  if (map) {
    const mapped = map[top];
    if (!mapped) throw new Error(`r2_unknown_top_dir:${top}`);
    return mapped;
  }
  return join(rootDir, top);
}

export function resolveLocalPath(
  rootDir: string,
  relPath: string,
  customMap?: Readonly<Record<string, string>>,
): string {
  const norm = relPath.replaceAll(sep, "/").replace(/^\/+/, "");
  const slash = norm.indexOf("/");
  if (slash < 0) return topDirPath(rootDir, norm, customMap);
  const top = norm.slice(0, slash);
  const rest = norm.slice(slash + 1);
  return join(topDirPath(rootDir, top, customMap), rest);
}

export function baseIdMarkerPath(rootDir: string, customMap?: Readonly<Record<string, string>>): string {
  return rootDir === "@container" && !customMap
    ? "/run/sns-r2-base-id"
    : join(topDirPath(rootDir, "seal", customMap), ".r2-base-id");
}

export function restoredMarkerPath(rootDir: string, customMap?: Readonly<Record<string, string>>): string {
  return rootDir === "@container" && !customMap
    ? "/run/sns-r2-restored"
    : join(topDirPath(rootDir, "seal", customMap), ".r2-restored");
}

function shouldSkipDir(rel: string): boolean {
  if (rel === "data/graph-stage") return true;
  if (!rel.includes("/.recovered-locks/") && (ANY_LOCK_PATH_RE.test(rel) || RELEASED_DIR_RE.test(rel))) return true;
  if (rel.startsWith("session-browser/") && !shouldSyncRelPath(`${rel}/x`)) return true;
  return false;
}

async function walkEntries(
  rootDir: string,
  relBase: string,
  filesOut: string[],
  dirsOut: string[],
  customMap?: Readonly<Record<string, string>>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(resolveLocalPath(rootDir, relBase, customMap), { withFileTypes: true });
  } catch (err) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for (const entry of entries) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (shouldSkipDir(rel)) continue;
      dirsOut.push(rel);
      await walkEntries(rootDir, rel, filesOut, dirsOut, customMap);
    } else if (entry.isFile() && shouldSyncRelPath(rel)) {
      filesOut.push(rel);
    }
  }
}

async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, items.length)) }, async () => {
    while (index < items.length) {
      const current = items[index++]!;
      await fn(current);
    }
  });
  await Promise.all(workers);
}

async function readLocalEntry(fullPath: string): Promise<{ bytes: Uint8Array; entry: ManifestEntry } | null> {
  try {
    const st = await lstat(fullPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const bytes = new Uint8Array(await readFile(fullPath));
    return {
      bytes,
      entry: {
        sha256: sha256Hex(bytes),
        size: bytes.byteLength,
        mode: st.mode & 0o777,
        uid: st.uid,
        gid: st.gid,
        mtimeMs: Math.floor(st.mtimeMs),
      },
    };
  } catch (err) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function readLocalMeta(fullPath: string): Promise<ManifestEntry | null> {
  try {
    const st = await lstat(fullPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const hashed = await sha256File(fullPath);
    return {
      sha256: hashed.sha256,
      size: hashed.size,
      mode: st.mode & 0o777,
      uid: st.uid,
      gid: st.gid,
      mtimeMs: Math.floor(st.mtimeMs),
    };
  } catch (err) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function isRootProcess(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

async function mkdirParentsForRel(fullPath: string, relPath: string): Promise<void> {
  const mode = isPrivateRelPath(relPath) ? 0o700 : 0o755;
  await mkdir(dirname(fullPath), { recursive: true, mode });
}

async function writeAtomicRestored(fullPath: string, relPath: string, bytes: Uint8Array, entry: ManifestEntry): Promise<void> {
  await mkdirParentsForRel(fullPath, relPath);
  const tmp = `${fullPath}.${crypto.randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", entry.mode || 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.chmod(entry.mode || 0o600);
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (isRootProcess() && (entry.uid === 0 || entry.uid === 1026)) {
    await chown(tmp, entry.uid, entry.gid);
  }
  await rename(tmp, fullPath);
  const ts = new Date(entry.mtimeMs);
  if (Number.isFinite(ts.getTime())) {
    await utimes(fullPath, ts, ts).catch(() => {});
  }
}

async function chmodTree(dirPath: string, mode: number, chownRoot: boolean): Promise<void> {
  let st;
  try {
    st = await lstat(dirPath);
  } catch (err) {
    if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  if (chownRoot && isRootProcess()) await chown(dirPath, 0, 0);
  await chmod(dirPath, mode);
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await chmodTree(join(dirPath, entry.name), mode, chownRoot);
    }
  }
}

async function chmodOwn(path: string, mode: number, uid: number, gid: number): Promise<void> {
  if (isRootProcess()) {
    await chown(path, uid, gid);
    await chmod(path, mode);
  } else {
    await chmod(path, mode);
  }
}

async function cleanupPreFixStaleLocks(rootDir: string, customMap?: Readonly<Record<string, string>>): Promise<void> {
  const dataDir = topDirPath(rootDir, "data", customMap);
  try {
    const entries = await readdir(dataDir, { withFileTypes: true });
    for (const entry of entries) {
      if (/^reciprocity-[^/]+\.json\.lock$/.test(entry.name) || entry.name.startsWith(".released-")) {
        await rm(join(dataDir, entry.name), { recursive: true, force: true });
      }
    }
  } catch (err) {
    if (!(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT")) throw err;
  }
}

export async function enforceInvariants(rootDir: string, customMap?: Readonly<Record<string, string>>): Promise<void> {
  const baseDirs = [
    "config",
    "secrets",
    "seal",
    "runtime",
    "runtime/locks",
    "runtime/activity-report",
    "runtime/review-buttons",
    "runtime/review-generation",
    "runtime/publish.queue",
    "data",
    "data/drafts",
    "data/media",
    "data/browser-stage",
    "data/graph-stage",
    "data/scheduler-outcomes",
    "session-browser",
  ];
  for (const rel of baseDirs) {
    await mkdir(resolveLocalPath(rootDir, rel, customMap), { recursive: true });
  }

  // Exact top-level ownership/modes required by preflight.sh, persona-collect-cli.ts, and threads-auth.ts
  await chmodOwn(topDirPath(rootDir, "runtime", customMap), 0o700, 1026, 100);
  await chmodOwn(topDirPath(rootDir, "config", customMap), 0o700, 1026, 100);
  await chmodOwn(topDirPath(rootDir, "secrets", customMap), 0o700, 1026, 100);
  await chmodOwn(topDirPath(rootDir, "session-browser", customMap), 0o700, 1026, 100);
  await chmodOwn(topDirPath(rootDir, "seal", customMap), 0o755, 0, 0);
  if (isRootProcess()) await chown(topDirPath(rootDir, "data", customMap), 0, 0);

  for (const pub of ["data/media", "data/browser-stage", "data/graph-stage"]) {
    await chmodOwn(resolveLocalPath(rootDir, pub, customMap), 0o755, 0, 0);
  }
  await chmodOwn(resolveLocalPath(rootDir, "data/drafts", customMap), 0o775, 0, 0);

  // Enforce 0700 recursively on private directories checked by core-storage.ts, persona-evidence.ts, and file-lock.ts
  for (const sub of PRIVATE_DATA_SUBDIRS) {
    await chmodTree(resolveLocalPath(rootDir, `data/${sub}`, customMap), 0o700, true);
  }
  for (const sub of PRIVATE_RUNTIME_SUBDIRS) {
    await chmodTree(resolveLocalPath(rootDir, `runtime/${sub}`, customMap), 0o700, true);
  }

  for (const envFile of [
    "runtime/runtime.env",
    "runtime/review-generation/runtime.env",
    "runtime/review-buttons/runtime.env",
    "runtime/review-telegram.env",
    "runtime/model-config/review-eunji.env",
    "runtime/model-config/review-jieun.env",
    "runtime/personas.json",
    "secrets/activity-telegram",
  ]) {
    const full = resolveLocalPath(rootDir, envFile, customMap);
    try {
      await stat(full);
      await chmodOwn(full, 0o600, 0, 0);
    } catch (err) {
      if (!(err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT")) throw err;
    }
  }
  for (const stale of ["SingletonLock", "SingletonSocket", "SingletonCookie", ".owner.lock"]) {
    await rm(resolveLocalPath(rootDir, `session-browser/${stale}`, customMap), { force: true });
  }
}

async function writeStatus(path: string, status: Record<string, unknown>): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(status) + "\n", { mode: 0o600 });
    await rename(tmp, path);
  } catch {
    // Best-effort status file
  }
}

async function runCmd(argv: readonly string[]): Promise<string> {
  const proc = Bun.spawn([...argv], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`cmd_failed:${argv[0]}:${exitCode}:${stderr.trim().slice(0, 200)}`);
  }
  return stdout;
}

async function verifyTarArchiveSafe(archivePath: string): Promise<void> {
  const [verboseListing, rawNames] = await Promise.all([
    runCmd(["tar", "--zstd", "--numeric-owner", "-tvf", archivePath]),
    runCmd(["tar", "--zstd", "-tf", archivePath]),
  ]);
  for (const line of verboseListing.split("\n")) {
    if (!line.trim()) continue;
    const modeField = line.slice(0, 10);
    const kind = modeField[0];
    if (kind !== "-" && kind !== "d") {
      throw new Error(`r2_archive_unsafe_member_type:${kind}`);
    }
    if (modeField.includes("s") || modeField.includes("S")) {
      throw new Error(`r2_archive_unsafe_mode:${modeField}`);
    }
  }
  for (const memberPath of rawNames.split("\n")) {
    if (!memberPath) continue;
    if (memberPath.startsWith("/") || memberPath.split("/").includes("..")) {
      throw new Error(`r2_archive_unsafe_path:${memberPath.slice(0, 80)}`);
    }
  }
}

async function assertContainerReadyForWrite(rootDir: string, customMap?: Readonly<Record<string, string>>, requireRestored = true): Promise<void> {
  if (!requireRestored || rootDir !== "@container" || customMap) return;
  for (const required of [
    restoredMarkerPath(rootDir, customMap),
    "/run/sns-seal/cutover.sealed",
    "/state/runtime.env",
  ]) {
    try {
      await stat(required);
    } catch {
      throw new Error(`r2_refused_not_restored:${required}`);
    }
  }
}

export async function seedBase(client: R2Client, rootDir: string, options: {
  readonly baseId?: string;
  readonly pathMap?: Readonly<Record<string, string>>;
} = {}): Promise<{
  readonly manifest: StateManifest;
  readonly parts: readonly BaseArchivePart[];
  readonly fileCount: number;
  readonly totalArchiveBytes: number;
}> {
  const baseId = options.baseId ?? `base-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const relFiles: string[] = [];
  const relDirs: string[] = [];
  for (const top of SYNC_TOP_DIRS) {
    await walkEntries(rootDir, top, relFiles, relDirs, options.pathMap);
  }
  relFiles.sort();
  relDirs.sort();

  const baseFiles: Record<string, ManifestEntry> = {};
  await runPool(relFiles, 16, async rel => {
    const entry = await readLocalMeta(resolveLocalPath(rootDir, rel, options.pathMap));
    if (entry !== null) baseFiles[rel] = entry;
  });

  const sortedBaseFiles: Record<string, ManifestEntry> = {};
  for (const key of Object.keys(baseFiles).sort()) sortedBaseFiles[key] = baseFiles[key]!;

  type PartSpec = {
    readonly top: (typeof SYNC_TOP_DIRS)[number];
    readonly name: string;
    readonly zstdLevel: number;
    readonly relPaths: string[];
  };
  const partMap = new Map<string, PartSpec>();
  const addToPart = (name: string, top: (typeof SYNC_TOP_DIRS)[number], zstdLevel: number, relInsideTop: string) => {
    let spec = partMap.get(name);
    if (!spec) {
      spec = { top, name, zstdLevel, relPaths: [] };
      partMap.set(name, spec);
    }
    spec.relPaths.push(relInsideTop);
  };

  for (const rel of relDirs) {
    const slash = rel.indexOf("/");
    if (slash < 0) continue;
    const top = rel.slice(0, slash) as (typeof SYNC_TOP_DIRS)[number];
    const inside = rel.slice(slash + 1);
    if (top === "data") {
      if (inside.startsWith("review-assets") || inside.startsWith("deploy-samples-")) {
        addToPart("data-assets", "data", 1, inside);
      } else {
        addToPart("data-core", "data", 3, inside);
      }
    } else {
      addToPart(top, top, 3, inside);
    }
  }
  for (const rel of Object.keys(sortedBaseFiles)) {
    const slash = rel.indexOf("/");
    if (slash < 0) continue;
    const top = rel.slice(0, slash) as (typeof SYNC_TOP_DIRS)[number];
    const inside = rel.slice(slash + 1);
    if (top === "data") {
      if (isAssetRelPath(rel)) {
        addToPart("data-assets", "data", 1, inside);
      } else {
        addToPart("data-core", "data", 3, inside);
      }
    } else {
      addToPart(top, top, 3, inside);
    }
  }

  const orderedNames = ["config", "secrets", "seal", "runtime", "session-browser", "data-core", "data-assets"];
  const specs = orderedNames.map(n => partMap.get(n)).filter((s): s is PartSpec => s !== undefined && s.relPaths.length > 0);
  const workDir = await mkdtemp(join(tmpdir(), "sns-r2-seed-"));
  const parts: BaseArchivePart[] = [];
  let totalArchiveBytes = 0;

  try {
    await runPool(specs, 4, async spec => {
      const listPath = join(workDir, `${spec.name}.list`);
      const archivePath = join(workDir, `${spec.name}.tar.zst`);
      await writeFile(listPath, spec.relPaths.join("\0") + "\0");
      const topDir = topDirPath(rootDir, spec.top, options.pathMap);
      await runCmd([
        "tar",
        "--no-recursion",
        "--owner=0",
        "--group=0",
        "-I", `zstd -${spec.zstdLevel}`,
        "-cpf", archivePath,
        "-C", topDir,
        "--null",
        "-T", listPath,
      ]);
      const key = client.basePartKey(baseId, spec.name);
      const uploaded = await client.putFile(key, archivePath, "application/zstd");
      totalArchiveBytes += uploaded.size;
      parts.push({
        top: spec.top,
        name: spec.name,
        key,
        sha256: uploaded.sha256,
        size: uploaded.size,
      });
      await rm(archivePath, { force: true }).catch(() => {});
      await rm(listPath, { force: true }).catch(() => {});
    });
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }

  const orderedParts = orderedNames
    .map(n => parts.find(p => p.name === n))
    .filter((p): p is BaseArchivePart => p !== undefined);

  const manifest: StateManifest = {
    version: 2,
    updatedAt: Date.now(),
    base: {
      id: baseId,
      parts: orderedParts,
      files: sortedBaseFiles,
    },
    files: {},
    deleted: [],
  };
  await client.writeManifest(manifest);
  return {
    manifest,
    parts: orderedParts,
    fileCount: Object.keys(sortedBaseFiles).length,
    totalArchiveBytes,
  };
}

function guardBaseDeletions(
  baseFiles: Record<string, ManifestEntry>,
  deleted: readonly string[],
  prevEffective?: Readonly<Record<string, ManifestEntry>>,
  nextLiveKeys?: ReadonlySet<string>,
): void {
  const deletedSet = new Set(deleted);
  for (const crit of CRITICAL_BASE_FILES) {
    if (baseFiles[crit] && deletedSet.has(crit)) {
      throw new Error(`r2_refused_critical_file_missing:${crit}`);
    }
  }
  // Enforce cumulative base-deletion limits on durable (non-rotating) files so normal retention pruning of
  // webhooks, persona evidence, and Chromium LevelDB/Sessions never deadlocks sweeps over time.
  const durableBase = Object.keys(baseFiles).filter(rel => shouldSyncRelPath(rel) && !isRotatingRelPath(rel));
  const durableDeleted = deleted.filter(rel => shouldSyncRelPath(rel) && !isRotatingRelPath(rel));
  const durableCount = durableBase.length;
  const maxDurableAllowed = durableCount < 500
    ? Math.max(10, Math.floor(durableCount * 0.5))
    : Math.max(500, Math.floor(durableCount * 0.25));
  if (durableCount > 0 && durableDeleted.length > maxDurableAllowed) {
    throw new Error(`r2_refused_mass_deletion:${durableDeleted.length}`);
  }
  // Also catch a sudden single-commit wipe across all currently-live files (including rotating directories).
  if (prevEffective && nextLiveKeys) {
    const prevLive = Object.keys(prevEffective).filter(shouldSyncRelPath);
    if (prevLive.length >= 500) {
      let newlyMissing = 0;
      for (const rel of prevLive) {
        if (!nextLiveKeys.has(rel)) newlyMissing++;
      }
      if (newlyMissing > Math.floor(prevLive.length * 0.5)) {
        throw new Error(`r2_refused_mass_deletion:${newlyMissing}`);
      }
    }
  }
}

export async function uploadAll(client: R2Client, rootDir: string, options: {
  readonly existing?: ManifestReadResult | null;
  readonly trustStatCache?: boolean;
  readonly trustStatCacheForAssetsOnly?: boolean;
  readonly requireRestored?: boolean;
  readonly pathMap?: Readonly<Record<string, string>>;
} = {}): Promise<{
  readonly manifest: StateManifest;
  readonly etag: string | null;
  readonly uploaded: number;
  readonly skipped: number;
  readonly totalBytes: number;
}> {
  await assertContainerReadyForWrite(rootDir, options.pathMap, options.requireRestored);

  const relFiles: string[] = [];
  const relDirs: string[] = [];
  for (const top of SYNC_TOP_DIRS) {
    await walkEntries(rootDir, top, relFiles, relDirs, options.pathMap);
  }
  relFiles.sort();

  let current = options.existing !== undefined ? options.existing : await client.readManifestWithEtag();
  for (let casAttempt = 0; casAttempt < 6; casAttempt++) {
    const presentSet = new Set(relFiles);
    const existing = current?.manifest ?? null;
    const base = existing?.version === 2 ? existing.base : undefined;
    const effective = effectiveFilesOf(existing);

    const nextOverlay: Record<string, ManifestEntry> = {};
    let uploaded = 0;
    let skipped = 0;
    let totalBytes = 0;

    await runPool(relFiles, 16, async rel => {
      const fullPath = resolveLocalPath(rootDir, rel, options.pathMap);
      const prev = effective[rel];
      const baseEntry = base?.files[rel];
      const inOverlay = existing && Object.prototype.hasOwnProperty.call(existing.files, rel) ? existing.files[rel] : undefined;

      const allowStat = Boolean(options.trustStatCache) || (Boolean(options.trustStatCacheForAssetsOnly) && isAssetRelPath(rel));
      if (allowStat && prev) {
        try {
          const st = await lstat(fullPath);
          if (!st.isFile() || st.isSymbolicLink()) {
            presentSet.delete(rel);
            return;
          }
          if (prev.size === st.size && prev.mtimeMs === Math.floor(st.mtimeMs) && prev.mode === (st.mode & 0o777)) {
            if (inOverlay && (!baseEntry || baseEntry.sha256 !== inOverlay.sha256 || baseEntry.mode !== inOverlay.mode)) {
              nextOverlay[rel] = inOverlay;
            } else if (!base) {
              nextOverlay[rel] = prev;
            }
            skipped++;
            return;
          }
        } catch (err) {
          if (isEnoent(err)) {
            presentSet.delete(rel);
            return;
          }
          throw err;
        }
      }

      let st;
      try {
        st = await lstat(fullPath);
      } catch (err) {
        if (isEnoent(err)) {
          presentSet.delete(rel);
          return;
        }
        throw err;
      }
      if (!st.isFile() || st.isSymbolicLink()) {
        presentSet.delete(rel);
        return;
      }

      if (st.size > STREAM_HASH_THRESHOLD_BYTES) {
        const meta = await readLocalMeta(fullPath);
        if (meta === null) {
          presentSet.delete(rel);
          return;
        }
        if (baseEntry && baseEntry.sha256 === meta.sha256 && baseEntry.size === meta.size && baseEntry.mode === meta.mode) {
          skipped++;
          return;
        }
        if (prev && prev.sha256 === meta.sha256 && prev.size === meta.size && prev.mode === meta.mode) {
          nextOverlay[rel] = prev.blob !== undefined ? { ...meta, blob: prev.blob } : meta;
          skipped++;
          return;
        }
        try {
          const putRes = await client.putBlobFile(fullPath);
          nextOverlay[rel] = { ...meta, sha256: putRes.sha256, size: putRes.size, blob: putRes.sha256 };
          uploaded++;
          totalBytes += putRes.size;
        } catch (err) {
          if (isEnoent(err)) {
            presentSet.delete(rel);
            return;
          }
          throw err;
        }
        return;
      }

      const item = await readLocalEntry(fullPath);
      if (item === null) {
        presentSet.delete(rel);
        return;
      }
      if (baseEntry && baseEntry.sha256 === item.entry.sha256 && baseEntry.size === item.entry.size && baseEntry.mode === item.entry.mode) {
        skipped++;
        return;
      }
      if (prev && prev.sha256 === item.entry.sha256 && prev.size === item.entry.size && prev.mode === item.entry.mode) {
        nextOverlay[rel] = prev.blob !== undefined ? { ...item.entry, blob: prev.blob } : item.entry;
        skipped++;
        return;
      }
      await client.putObject(client.blobKey(item.entry.sha256), item.bytes);
      nextOverlay[rel] = { ...item.entry, blob: item.entry.sha256 };
      uploaded++;
      totalBytes += item.bytes.byteLength;
    });

    const sortedOverlay: Record<string, ManifestEntry> = {};
    for (const key of Object.keys(nextOverlay).sort()) sortedOverlay[key] = nextOverlay[key]!;

    let nextManifest: StateManifest;
    if (base) {
      const deleted = Object.keys(base.files).filter(rel => shouldSyncRelPath(rel) && !presentSet.has(rel)).sort();
      guardBaseDeletions(base.files, deleted, existing ? effective : undefined, presentSet);
      nextManifest = {
        version: 2,
        updatedAt: Date.now(),
        base,
        files: sortedOverlay,
        deleted,
      };
    } else {
      nextManifest = { version: 1, updatedAt: Date.now(), files: sortedOverlay };
    }

    try {
      const nextEtag = await client.writeManifest(nextManifest, current?.etag);
      return { manifest: nextManifest, etag: nextEtag, uploaded, skipped, totalBytes };
    } catch (err) {
      if (err instanceof PreconditionFailedError && casAttempt < 5) {
        await new Promise(resolve => setTimeout(resolve, 50 + Math.floor(Math.random() * 150)));
        current = await client.readManifestWithEtag();
        continue;
      }
      throw err;
    }
  }
  throw new Error("r2_manifest_cas_exhausted");
}

export async function restoreAll(
  client: R2Client,
  rootDir: string,
  options: { readonly pathMap?: Readonly<Record<string, string>> } = {},
): Promise<{
  readonly downloaded: number;
  readonly skipped: number;
  readonly totalFiles: number;
  readonly baseRestored: boolean;
}> {
  const manifest = await client.readManifest();
  if (manifest === null) throw new Error("r2_manifest_missing");

  let baseRestored = false;
  if (manifest.base) {
    const markerPath = baseIdMarkerPath(rootDir, options.pathMap);
    const localBaseId = await readFile(markerPath, "utf8").then(s => s.trim()).catch(() => "");
    let needBase = localBaseId !== manifest.base.id;
    if (!needBase) {
      for (const crit of CRITICAL_BASE_FILES) {
        if (manifest.base.files[crit] && !(manifest.deleted ?? []).includes(crit)) {
          try {
            await stat(resolveLocalPath(rootDir, crit, options.pathMap));
          } catch {
            needBase = true;
            break;
          }
        }
      }
    }
    if (needBase) {
      const workDir = await mkdtemp(join(tmpdir(), "sns-r2-restore-"));
      try {
        await runPool(manifest.base.parts, 4, async part => {
          if (!SAFE_PART_NAME.test(part.name)) {
            throw new Error(`r2_invalid_part_name:${part.name}`);
          }
          const archivePath = join(workDir, `${part.name}.tar.zst`);
          await client.downloadToFile(part.key, archivePath, part.sha256, part.size);
          await verifyTarArchiveSafe(archivePath);
          const topDir = topDirPath(rootDir, part.top, options.pathMap);
          await mkdir(topDir, { recursive: true, mode: isPrivateRelPath(`${part.top}/x`) ? 0o700 : 0o755 });
          await runCmd(["tar", "--zstd", "--no-same-owner", "-xpf", archivePath, "-C", topDir]);
          await rm(archivePath, { force: true }).catch(() => {});
        });
      } finally {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
      await mkdir(dirname(markerPath), { recursive: true });
      const tmpMarker = `${markerPath}.${crypto.randomUUID()}.tmp`;
      await writeFile(tmpMarker, manifest.base.id + "\n", { mode: 0o600 });
      await rename(tmpMarker, markerPath);
      baseRestored = true;
    }
  }

  if (manifest.deleted && manifest.deleted.length > 0) {
    await runPool(manifest.deleted.filter(shouldSyncRelPath), 16, async rel => {
      await rm(resolveLocalPath(rootDir, rel, options.pathMap), { force: true }).catch(() => {});
    });
  }

  const keys = Object.keys(manifest.files).filter(shouldSyncRelPath).sort();
  let downloaded = 0;
  let skipped = 0;

  await runPool(keys, 16, async rel => {
    const entry = manifest.files[rel]!;
    const full = resolveLocalPath(rootDir, rel, options.pathMap);
    const local = entry.size > STREAM_HASH_THRESHOLD_BYTES
      ? await readLocalMeta(full)
      : (await readLocalEntry(full))?.entry ?? null;
    if (local !== null && local.sha256 === entry.sha256 && local.size === entry.size) {
      skipped++;
      return;
    }
    if (entry.size > STREAM_HASH_THRESHOLD_BYTES) {
      await mkdirParentsForRel(full, rel);
      const tmp = `${full}.${crypto.randomUUID()}.tmp`;
      await client.downloadToFile(client.objectKeyFor(rel, entry), tmp, entry.sha256, entry.size);
      await chmod(tmp, entry.mode || 0o600);
      if (isRootProcess() && (entry.uid === 0 || entry.uid === 1026)) {
        await chown(tmp, entry.uid, entry.gid);
      }
      await rename(tmp, full);
      const ts = new Date(entry.mtimeMs);
      if (Number.isFinite(ts.getTime())) await utimes(full, ts, ts).catch(() => {});
      downloaded++;
      return;
    }
    const bytes = await client.getObject(client.objectKeyFor(rel, entry));
    if (bytes === null) throw new Error(`r2_object_missing:${rel}`);
    const actualSha = sha256Hex(bytes);
    if (actualSha !== entry.sha256 || bytes.byteLength !== entry.size) {
      throw new Error(`r2_object_corrupt:${rel}`);
    }
    await writeAtomicRestored(full, rel, bytes, entry);
    downloaded++;
  });

  if (baseRestored) {
    await cleanupPreFixStaleLocks(rootDir, options.pathMap);
  }
  await enforceInvariants(rootDir, options.pathMap);

  const restoredPath = restoredMarkerPath(rootDir, options.pathMap);
  await mkdir(dirname(restoredPath), { recursive: true });
  const tmpRestored = `${restoredPath}.${crypto.randomUUID()}.tmp`;
  await writeFile(tmpRestored, new Date().toISOString() + "\n", { mode: 0o600 });
  await rename(tmpRestored, restoredPath);

  const totalFiles = Object.keys(effectiveFilesOf(manifest)).filter(shouldSyncRelPath).length;
  return { downloaded, skipped, totalFiles, baseRestored };
}

const DEFAULT_BLOB_GC_GRACE_MS = 24 * 3_600_000;
const BLOB_GC_INTERVAL_MS = 3_600_000;

/** Mark-and-sweep GC for unreferenced content-addressed blobs older than `graceMs`.
 * Never deletes any blob referenced by the current manifest or any unreferenced blob still within the grace window.
 * Re-verifies manifest ETag before deletion so a concurrent commit that revives a hash aborts cleanly. */
export async function gcBlobs(
  client: R2Client,
  options: {
    readonly graceMs?: number;
    readonly now?: number;
    readonly maxDeletes?: number;
    readonly shouldStop?: () => boolean;
  } = {},
): Promise<{
  readonly scanned: number;
  readonly live: number;
  readonly deleted: number;
  readonly retainedGrace: number;
  readonly aborted?: boolean;
}> {
  const initial = await client.readManifestWithEtag();
  if (initial === null) throw new Error("r2_manifest_missing");
  const { manifest, etag: initialEtag } = initial;
  const liveBlobs = new Set<string>();
  for (const entry of Object.values(manifest.files)) {
    if (entry.blob) liveBlobs.add(entry.blob);
  }
  if (manifest.base) {
    for (const entry of Object.values(manifest.base.files)) {
      if (entry.blob) liveBlobs.add(entry.blob);
    }
  }
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? DEFAULT_BLOB_GC_GRACE_MS;
  const maxDeletes = options.maxDeletes ?? 5_000;
  const prefix = client.blobPrefix();
  const objects = await client.listObjects(prefix, options.shouldStop);
  if (options.shouldStop?.()) {
    return { scanned: objects.length, live: liveBlobs.size, deleted: 0, retainedGrace: 0, aborted: true };
  }
  const toDelete: string[] = [];
  let retainedGrace = 0;
  for (const obj of objects) {
    if (!obj.key.startsWith(prefix)) continue;
    const hash = obj.key.slice(prefix.length);
    if (!SHA256_HEX.test(hash)) continue;
    if (liveBlobs.has(hash)) continue;
    if (now - obj.lastModifiedMs < graceMs) {
      retainedGrace++;
      continue;
    }
    if (toDelete.length < maxDeletes) {
      toDelete.push(obj.key);
    }
  }
  if (toDelete.length === 0) {
    return { scanned: objects.length, live: liveBlobs.size, deleted: 0, retainedGrace };
  }
  const recheck = await client.readManifestWithEtag();
  if (
    recheck === null ||
    (initialEtag !== null && recheck.etag !== initialEtag) ||
    recheck.manifest.updatedAt !== manifest.updatedAt
  ) {
    return { scanned: objects.length, live: liveBlobs.size, deleted: 0, retainedGrace, aborted: true };
  }
  let deleted = 0;
  await runPool(toDelete, 16, async key => {
    if (options.shouldStop?.()) return;
    await client.deleteObject(key);
    deleted++;
  });
  return {
    scanned: objects.length,
    live: liveBlobs.size,
    deleted,
    retainedGrace,
    ...(options.shouldStop?.() ? { aborted: true } : {}),
  };
}

async function watchLoop(client: R2Client, config: R2Config, rootDir: string): Promise<void> {
  await assertContainerReadyForWrite(rootDir);
  let current = await client.readManifestWithEtag();
  if (!current) {
    const empty: StateManifest = { version: 1, updatedAt: Date.now(), files: {} };
    current = { manifest: empty, etag: null };
  }
  const dirty = new Set<string>();
  let uploadedTotal = 0;
  let errorCount = 0;
  let sweepErrorCount = 0;
  let lastError: string | null = null;
  let lastSweepError: string | null = null;
  let lastSweepOk: boolean | null = null;
  let lastSweepAt: number | null = null;
  let lastSyncedAt = Date.now();
  let manifestDirty = false;
  let stopping = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let syncChain: Promise<void> = Promise.resolve();

  const persistStatus = () =>
    writeStatus(config.statusPath, {
      ok: lastSweepOk !== false && (errorCount === 0 || Date.now() - lastSyncedAt < 180_000),
      version: current!.manifest.version,
      baseId: current!.manifest.base?.id ?? null,
      lastSyncedAt,
      lastSweepAt,
      lastSweepOk,
      lastSweepError,
      sweepErrorCount,
      pendingCount: dirty.size,
      uploadedTotal,
      errorCount,
      lastError,
      manifestFiles: Object.keys(effectiveFilesOf(current!.manifest)).length,
      overlayFiles: Object.keys(current!.manifest.files).length,
      deletedCount: current!.manifest.deleted?.length ?? 0,
    });

  const enqueueSync = (fullSweep: boolean, forceNoStatCache = false): Promise<void> => {
    syncChain = syncChain.then(async () => {
      try {
        if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
        if (maxWaitTimer) { clearTimeout(maxWaitTimer); maxWaitTimer = null; }
        if (fullSweep) {
          const res = await uploadAll(client, rootDir, {
            existing: current,
            trustStatCache: !forceNoStatCache,
            trustStatCacheForAssetsOnly: forceNoStatCache,
          });
          current = { manifest: res.manifest, etag: res.etag };
          uploadedTotal += res.uploaded;
          lastSyncedAt = Date.now();
          lastSweepAt = lastSyncedAt;
          lastSweepOk = true;
          lastSweepError = null;
          lastError = null;
          dirty.clear();
          manifestDirty = false;
          await persistStatus();
          return;
        }
        const batch = [...dirty];
        dirty.clear();
        if (batch.length === 0 && !manifestDirty) return;

        for (let casAttempt = 0; casAttempt < 6; casAttempt++) {
          const manifest = current!.manifest;
          const prevEffective = effectiveFilesOf(manifest);
          const updatedOverlay: Record<string, ManifestEntry> = { ...manifest.files };
          const deletedSet = new Set(manifest.deleted ?? []);
          const baseFiles = manifest.base?.files;
          let changed = 0;
          const failedRels: string[] = [];
          const liveRels: string[] = [];
          const recordDeleted = (rel: string) => {
            if ((CRITICAL_BASE_FILES as readonly string[]).includes(rel)) {
              const reason = `r2_refused_critical_file_missing:${rel}`;
              errorCount++;
              lastError = reason;
              lastSweepOk = false;
              lastSweepError = reason;
              console.error(JSON.stringify({ event: "r2_sync_error", fullSweep: false, reason }));
              return;
            }
            if (Object.prototype.hasOwnProperty.call(updatedOverlay, rel)) {
              delete updatedOverlay[rel];
              changed++;
            }
            if (baseFiles?.[rel] && !deletedSet.has(rel)) {
              deletedSet.add(rel);
              changed++;
            }
          };

          await runPool(batch, 8, async rel => {
            const fullPath = resolveLocalPath(rootDir, rel);
            let st;
            try {
              st = await lstat(fullPath);
            } catch (err) {
              if (isEnoent(err)) {
                recordDeleted(rel);
                return;
              }
              failedRels.push(rel);
              lastError = err instanceof Error ? err.message.slice(0, 120) : "stat_error";
              errorCount++;
              return;
            }
            if (!st.isFile() || st.isSymbolicLink()) return;

            const baseEntry = baseFiles?.[rel];
            const prev = Object.prototype.hasOwnProperty.call(updatedOverlay, rel)
              ? updatedOverlay[rel]
              : (deletedSet.has(rel) ? undefined : baseEntry);

            try {
              if (st.size > STREAM_HASH_THRESHOLD_BYTES) {
                const meta = await readLocalMeta(fullPath);
                if (meta === null) {
                  // File vanished or stopped being a regular file after lstat; record deletion if gone.
                  const gone = await lstat(fullPath).then(() => false, err => isEnoent(err));
                  if (gone) recordDeleted(rel);
                  return;
                }
                liveRels.push(rel);
                if (baseEntry && baseEntry.sha256 === meta.sha256 && baseEntry.size === meta.size && baseEntry.mode === meta.mode) {
                  if (deletedSet.delete(rel)) changed++;
                  if (Object.prototype.hasOwnProperty.call(updatedOverlay, rel)) {
                    delete updatedOverlay[rel];
                    changed++;
                  }
                  return;
                }
                if (prev && prev.sha256 === meta.sha256 && prev.size === meta.size && prev.mode === meta.mode) return;
                const putRes = await client.putBlobFile(fullPath);
                updatedOverlay[rel] = { ...meta, sha256: putRes.sha256, size: putRes.size, blob: putRes.sha256 };
                deletedSet.delete(rel);
                uploadedTotal++;
                changed++;
                return;
              }

              const item = await readLocalEntry(fullPath);
              if (item === null) {
                const gone = await lstat(fullPath).then(() => false, err => isEnoent(err));
                if (gone) recordDeleted(rel);
                return;
              }
              liveRels.push(rel);
              if (baseEntry && baseEntry.sha256 === item.entry.sha256 && baseEntry.size === item.entry.size && baseEntry.mode === item.entry.mode) {
                if (deletedSet.delete(rel)) changed++;
                if (Object.prototype.hasOwnProperty.call(updatedOverlay, rel)) {
                  delete updatedOverlay[rel];
                  changed++;
                }
                return;
              }
              if (prev && prev.sha256 === item.entry.sha256 && prev.size === item.entry.size && prev.mode === item.entry.mode) {
                return;
              }
              await client.putObject(client.blobKey(item.entry.sha256), item.bytes);
              updatedOverlay[rel] = { ...item.entry, blob: item.entry.sha256 };
              deletedSet.delete(rel);
              uploadedTotal++;
              changed++;
            } catch (err) {
              if (isEnoent(err)) {
                recordDeleted(rel);
                return;
              }
              failedRels.push(rel);
              lastError = err instanceof Error ? err.message.slice(0, 120) : "upload_error";
              errorCount++;
            }
          });

          for (const rel of failedRels) dirty.add(rel);
          if (changed > 0 || manifestDirty) {
            const sorted: Record<string, ManifestEntry> = {};
            for (const key of Object.keys(updatedOverlay).sort()) sorted[key] = updatedOverlay[key]!;
            const nextManifest: StateManifest = manifest.version === 2 && manifest.base
              ? { version: 2, updatedAt: Date.now(), base: manifest.base, files: sorted, deleted: [...deletedSet].sort() }
              : { version: 1, updatedAt: Date.now(), files: sorted };
            if (nextManifest.base) {
              try {
                guardBaseDeletions(
                  nextManifest.base.files,
                  nextManifest.deleted ?? [],
                  prevEffective,
                  new Set(Object.keys(effectiveFilesOf(nextManifest))),
                );
              } catch (guardErr) {
                // Preserve live edits from this batch without spin-retrying the refused deletions;
                // flag sweep health degraded until a clean full sweep reconciles disk state.
                for (const rel of liveRels) dirty.add(rel);
                lastSweepOk = false;
                lastSweepError = guardErr instanceof Error ? guardErr.message.slice(0, 120) : "guard_refused";
                throw guardErr;
              }
            }
            try {
              const nextEtag = await client.writeManifest(nextManifest, current!.etag);
              current = { manifest: nextManifest, etag: nextEtag };
              manifestDirty = false;
              lastSyncedAt = Date.now();
              if (failedRels.length === 0) lastError = null;
              break;
            } catch (err) {
              manifestDirty = true;
              if (err instanceof PreconditionFailedError && casAttempt < 5) {
                await new Promise(resolve => setTimeout(resolve, 50 + Math.floor(Math.random() * 150)));
                current = (await client.readManifestWithEtag()) ?? current;
                continue;
              }
              for (const rel of batch) dirty.add(rel);
              throw err;
            }
          }
          break;
        }
        await persistStatus();
      } catch (err) {
        errorCount++;
        lastError = err instanceof Error ? err.message.slice(0, 120) : "sync_error";
        if (fullSweep) {
          sweepErrorCount++;
          lastSweepOk = false;
          lastSweepError = lastError;
        }
        console.error(JSON.stringify({ event: "r2_sync_error", fullSweep, reason: lastError }));
        await persistStatus();
      } finally {
        if (!stopping && dirty.size > 0 && debounceTimer === null) {
          debounceTimer = setTimeout(() => void enqueueSync(false), 5_000);
        }
      }
    });
    return syncChain;
  };

  const schedule = (rel: string) => {
    if (!shouldSyncRelPath(rel)) return;
    dirty.add(rel);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => void enqueueSync(false), 2_000);
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => void enqueueSync(false), 10_000);
    }
  };

  const watchers: ReturnType<typeof fsWatch>[] = [];
  for (const dir of SYNC_TOP_DIRS) {
    const full = topDirPath(rootDir, dir);
    try {
      const watcher = fsWatch(full, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = `${dir}/${filename.toString().replaceAll(sep, "/")}`;
        if (isTopLevelCritical(rel) || isAssetRelPath(rel)) {
          schedule(rel);
        }
      });
      watcher.on("error", () => {});
      watchers.push(watcher);
    } catch {
      // Directory may not exist yet
    }
  }

  const sweepTimer = setInterval(() => void enqueueSync(true, false), 60_000);
  const gcTimer = setInterval(() => {
    syncChain = syncChain.then(async () => {
      if (stopping) return;
      try {
        const res = await gcBlobs(client, { shouldStop: () => stopping });
        if (res.deleted > 0) {
          console.log(JSON.stringify({ event: "r2_blob_gc_done", ...res }));
        }
      } catch (err) {
        console.error(JSON.stringify({
          event: "r2_blob_gc_error",
          reason: err instanceof Error ? err.message.slice(0, 120) : "gc_error",
        }));
      }
    });
  }, BLOB_GC_INTERVAL_MS);
  await persistStatus();
  console.log(JSON.stringify({
    event: "r2_watch_started",
    manifestFiles: Object.keys(effectiveFilesOf(current.manifest)).length,
    overlayFiles: Object.keys(current.manifest.files).length,
  }));

  await new Promise<void>(resolve => {
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearInterval(sweepTimer);
      clearInterval(gcTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      for (const w of watchers) w.close();
      // Flush only pending dirty files here so supervisord stops Chrome cleanly without a duplicate
      // full-tree sweep; entrypoint.sh runs the single authoritative final flush after supervisord exits.
      void enqueueSync(false).finally(() => resolve());
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  });
}

if (import.meta.main) {
  const [command, rootArg] = Bun.argv.slice(2);
  const config = loadR2Config();
  const client = new R2Client(config);

  if (command === "status") {
    const manifest = await client.readManifest();
    const effectiveCount = manifest ? Object.keys(effectiveFilesOf(manifest)).length : 0;
    console.log(JSON.stringify({
      ok: manifest !== null,
      bucket: config.bucket,
      prefix: config.prefix,
      version: manifest?.version ?? null,
      updatedAt: manifest?.updatedAt ?? null,
      baseId: manifest?.base?.id ?? null,
      baseParts: manifest?.base?.parts.length ?? 0,
      baseFiles: manifest?.base ? Object.keys(manifest.base.files).length : 0,
      overlayFiles: manifest ? Object.keys(manifest.files).length : 0,
      deletedCount: manifest?.deleted?.length ?? 0,
      fileCount: effectiveCount,
    }));
    process.exitCode = manifest === null ? 1 : 0;
  } else if (command === "gc") {
    const res = await gcBlobs(client);
    console.log(JSON.stringify({ event: "r2_blob_gc_done", ...res }));
  } else if ((command === "seed" || command === "upload" || command === "restore" || command === "watch" || command === "flush") && rootArg) {
    if (command === "seed") {
      const result = await seedBase(client, rootArg);
      await writeStatus(config.statusPath, {
        ok: true,
        version: 2,
        baseId: result.manifest.base?.id ?? null,
        lastSyncedAt: Date.now(),
        pendingCount: 0,
        uploadedTotal: result.parts.length,
        errorCount: 0,
        lastError: null,
        manifestFiles: result.fileCount,
        overlayFiles: 0,
        deletedCount: 0,
      });
      console.log(JSON.stringify({
        event: "r2_seed_done",
        baseId: result.manifest.base?.id ?? null,
        baseParts: result.parts.length,
        fileCount: result.fileCount,
        totalArchiveBytes: result.totalArchiveBytes,
      }));
    } else if (command === "upload" || command === "flush") {
      const result = await uploadAll(client, rootArg, {
        trustStatCache: false,
        trustStatCacheForAssetsOnly: command === "flush",
      });
      await writeStatus(config.statusPath, {
        ok: true,
        version: result.manifest.version,
        baseId: result.manifest.base?.id ?? null,
        lastSyncedAt: Date.now(),
        pendingCount: 0,
        uploadedTotal: result.uploaded,
        errorCount: 0,
        lastError: null,
        manifestFiles: Object.keys(effectiveFilesOf(result.manifest)).length,
        overlayFiles: Object.keys(result.manifest.files).length,
        deletedCount: result.manifest.deleted?.length ?? 0,
      });
      console.log(JSON.stringify({
        event: command === "flush" ? "r2_flush_done" : "r2_upload_done",
        version: result.manifest.version,
        uploaded: result.uploaded,
        skipped: result.skipped,
        totalBytes: result.totalBytes,
        manifestFiles: Object.keys(effectiveFilesOf(result.manifest)).length,
        overlayFiles: Object.keys(result.manifest.files).length,
        deletedCount: result.manifest.deleted?.length ?? 0,
      }));
    } else if (command === "restore") {
      const result = await restoreAll(client, rootArg);
      console.log(JSON.stringify({ event: "r2_restore_done", ...result }));
    } else {
      await watchLoop(client, config, rootArg);
    }
  } else {
    console.error("Usage: r2-state.ts <seed|upload|restore|watch|flush> <rootDir> | status | gc");
    process.exitCode = 64;
  }
}
