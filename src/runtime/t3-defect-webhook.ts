// Signed T3 Code defect webhook dispatch for runtime watchdog findings and Cloudflare container infra status.
// Read-only alert emitter: never replays SNS effects, never clears holds, and never leaks raw secrets or private text.
import { createHash, createHmac } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { dirname } from "node:path";
import { writeFileAtomic } from "../config/atomic-file";
import { acquireFileLock } from "../config/file-lock";
import { isRecord as object } from "../config/record";
import { jobLabel } from "./alert-korean";
import { ERROR_REPOSITORY, normalizeErrorReason, publicFinding } from "./error-issues";
import type { HealthFinding, HealthResult } from "./health-types";

export const T3_DEFECT_EVENT_TYPE = "sns.defect";
export const DEFAULT_DEFECT_COOLDOWN_MS = 6 * 3_600_000;
export const MIN_DEFECT_COOLDOWN_MS = 5 * 60_000;
export const MAX_DEFECT_COOLDOWN_MS = 24 * 3_600_000;
export const ATTEMPT_BACKOFF_MS = 15 * 60_000;
export const INFRA_STREAK_THRESHOLD = 2;
export const RECOVERY_STREAK_THRESHOLD = 2;
export const LEDGER_RETENTION_MS = 7 * 86_400_000;
export const PROXY_STATUS_STALE_MS = 20 * 60_000;
export const R2_STATUS_STALE_MS = 20 * 60_000;
const CLOCK_SKEW_MS = 60_000;
const MAX_DEFECTS_PER_PAYLOAD = 12;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_WEBHOOK_URL_LENGTH = 2048;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const LINK_LOCAL_BLOCKLIST = new BlockList();
LINK_LOCAL_BLOCKLIST.addSubnet("169.254.0.0", 16, "ipv4");
LINK_LOCAL_BLOCKLIST.addSubnet("fe80::", 10, "ipv6");
LINK_LOCAL_BLOCKLIST.addSubnet("::ffff:169.254.0.0", 112, "ipv6");

/** Explicit machine-code allowlist (no spaces or dots) so raw exceptions, hostnames, or account IDs never leak externally. */
const SAFE_INFRA_REASON_RE =
  /^(?:r2_[a-z0-9_]+(?::\d{1,6})?|probe_[a-z0-9_]+|country_mismatch:[A-Z]{2}|upstream_proxy_not_configured|TimeoutError|AbortError|TypeError|Error)$/;

const HEALTH_KIND_LABELS: Readonly<Record<HealthFinding["kind"], string>> = {
  job_failure: "연속 실패",
  review_mismatch: "검토 버튼 연결 불일치",
  stale_card_claim: "카드뉴스 요청 결과 없음",
  stale_deal_claim: "특가 요청 결과 없음",
  stale_outcome: "실행 멈춤",
  deferred_streak: "계속 순서 대기",
  deal_slot_empty: "특가 수집 결과 없음",
  post_slot_missed: "예약 글 게시 안 됨",
  repeated_generation_failure: "생성 반복 실패",
  reply_starvation: "답글 끊김",
  publish_media_unavailable: "공개 이미지 경로 차단",
  evidence_unavailable: "점검 기록 없음",
};

const INFRA_LABELS: Readonly<Record<string, string>> = {
  "r2-sync": "R2 상태 동기화",
  "proxy-bridge": "상류 프록시",
};

const INFRA_KIND_LABELS: Readonly<Record<string, string>> = {
  cf_r2_sync_failure: "동기화 스윕 실패",
  cf_proxy_unhealthy: "출구 프록시 이상",
};

const isSafeTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const errorCode = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

/** Validate an HTTPS (or loopback-only HTTP) webhook destination without credentials, fragments, or link-local targets. */
export function validateT3DefectWebhookUrl(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) throw new Error("webhook_url_blank");
  if (/[\x00-\x20\x7f]/.test(cleaned)) throw new Error("webhook_url_bad_char");
  if (cleaned.length > MAX_WEBHOOK_URL_LENGTH) throw new Error("webhook_url_too_long");
  if (cleaned.endsWith("#")) throw new Error("webhook_url_fragment");
  const schemeSep = cleaned.indexOf("://");
  if (schemeSep <= 0) throw new Error("webhook_url_invalid");
  const afterScheme = cleaned.slice(schemeSep + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (authority.includes("@") || authority.includes("\\")) throw new Error("webhook_url_userinfo");
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error("webhook_url_invalid");
  }
  if (parsed.username !== "" || parsed.password !== "") throw new Error("webhook_url_userinfo");
  if (parsed.hash !== "") throw new Error("webhook_url_fragment");
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) throw new Error("webhook_url_missing_host");
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "https:" && !(protocol === "http:" && LOOPBACK_HOSTS.has(host))) {
    throw new Error("webhook_url_scheme");
  }
  if (protocol === "https:") {
    const family = isIP(host);
    if ((family === 4 && LINK_LOCAL_BLOCKLIST.check(host, "ipv4")) ||
      (family === 6 && LINK_LOCAL_BLOCKLIST.check(host, "ipv6"))) {
      throw new Error("webhook_url_link_local");
    }
  }
  if (parsed.port !== "") {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("webhook_url_port");
  }
  return parsed.href;
}

/** Compute `sha256=<hex>` HMAC-SHA256 over the exact UTF-8 JSON wire body. */
export function signT3WebhookBody(secret: string, body: string): string {
  const digest = createHmac("sha256", secret).update(body, "utf8").digest("hex");
  return `sha256=${digest}`;
}

export function parseDefectCooldownMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_DEFECT_COOLDOWN_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_DEFECT_COOLDOWN_MS;
  return Math.min(MAX_DEFECT_COOLDOWN_MS, Math.max(MIN_DEFECT_COOLDOWN_MS, Math.round(parsed)));
}

export function sanitizeInfraReason(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (SAFE_INFRA_REASON_RE.test(trimmed)) return trimmed;
  const hash = createHash("sha256").update(normalizeErrorReason(trimmed)).digest("hex").slice(0, 12);
  return `redacted_infra_error_${hash}`;
}

export interface CfInfraStatusPaths {
  readonly r2StatusPath?: string;
  readonly proxyStatusPath?: string;
}

export interface NormalizedDefect {
  readonly source: "health" | "cf_infra";
  readonly kind: string;
  readonly job: string;
  readonly labelKo: string;
  readonly kindKo: string;
  readonly reason: string;
  readonly fingerprint: string;
  readonly minStreak: number;
}

function makeInfraDefect(kind: "cf_r2_sync_failure" | "cf_proxy_unhealthy", job: "r2-sync" | "proxy-bridge", reason: string): NormalizedDefect {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([kind, job, normalizeErrorReason(reason)]))
    .digest("hex");
  return {
    source: "cf_infra",
    kind,
    job,
    labelKo: INFRA_LABELS[job] ?? job,
    kindKo: INFRA_KIND_LABELS[kind] ?? kind,
    reason,
    fingerprint,
    minStreak: INFRA_STREAK_THRESHOLD,
  };
}

async function readCfInfraStatus(paths: CfInfraStatusPaths, now: number): Promise<{
  readonly defects: readonly NormalizedDefect[];
  readonly incomplete: boolean;
}> {
  const defects: NormalizedDefect[] = [];
  let incomplete = false;

  const r2Path = paths.r2StatusPath?.trim();
  if (r2Path) {
    try {
      const raw: unknown = JSON.parse(await readFile(r2Path, "utf8"));
      if (!object(raw) || typeof raw["ok"] !== "boolean") {
        incomplete = true;
        defects.push(makeInfraDefect("cf_r2_sync_failure", "r2-sync", "r2_status_invalid"));
      } else {
        const tsRaw = raw["lastSweepAt"] ?? raw["lastSyncedAt"];
        if (tsRaw !== undefined && tsRaw !== null &&
          (typeof tsRaw !== "number" || !Number.isFinite(tsRaw) || tsRaw < 0 || tsRaw > now + CLOCK_SKEW_MS)) {
          incomplete = true;
          defects.push(makeInfraDefect("cf_r2_sync_failure", "r2-sync", "r2_status_invalid"));
        } else if (raw["lastSweepOk"] === false || raw["ok"] === false) {
          const rawErr = raw["lastSweepOk"] === false
            ? (raw["lastSweepError"] ?? raw["lastError"])
            : (raw["lastError"] ?? raw["lastSweepError"]);
          defects.push(makeInfraDefect("cf_r2_sync_failure", "r2-sync", sanitizeInfraReason(rawErr, "r2_sync_unhealthy")));
        } else if (typeof tsRaw === "number" && now - tsRaw > R2_STATUS_STALE_MS) {
          defects.push(makeInfraDefect("cf_r2_sync_failure", "r2-sync", "r2_sync_stale"));
        }
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        incomplete = true;
        defects.push(makeInfraDefect("cf_r2_sync_failure", "r2-sync", "r2_status_unreadable"));
      }
    }
  }

  const proxyPath = paths.proxyStatusPath?.trim();
  if (proxyPath) {
    try {
      const raw: unknown = JSON.parse(await readFile(proxyPath, "utf8"));
      const checkedAt = object(raw) ? raw["checkedAt"] : undefined;
      if (!object(raw) || typeof raw["ok"] !== "boolean" ||
        typeof checkedAt !== "number" || !Number.isFinite(checkedAt) || checkedAt < 0 || checkedAt > now + CLOCK_SKEW_MS) {
        incomplete = true;
        defects.push(makeInfraDefect("cf_proxy_unhealthy", "proxy-bridge", "proxy_status_invalid"));
      } else if (raw["ok"] === false) {
        defects.push(makeInfraDefect("cf_proxy_unhealthy", "proxy-bridge", sanitizeInfraReason(raw["reason"], "proxy_unhealthy")));
      } else if (now - checkedAt > PROXY_STATUS_STALE_MS) {
        defects.push(makeInfraDefect("cf_proxy_unhealthy", "proxy-bridge", "proxy_probe_stale"));
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") {
        incomplete = true;
        defects.push(makeInfraDefect("cf_proxy_unhealthy", "proxy-bridge", "proxy_status_unreadable"));
      }
    }
  }

  return { defects, incomplete };
}

/** Read optional Cloudflare container local status JSON files (zero network calls; ENOENT is ignored). */
export async function readCfInfraDefects(paths: CfInfraStatusPaths, now: number): Promise<readonly NormalizedDefect[]> {
  return (await readCfInfraStatus(paths, now)).defects;
}

export function normalizeHealthDefects(result: HealthResult): readonly NormalizedDefect[] {
  const byFingerprint = new Map<string, NormalizedDefect>();
  for (const finding of result.findings) {
    const pub = publicFinding(finding);
    if (byFingerprint.has(pub.fingerprint)) continue;
    byFingerprint.set(pub.fingerprint, {
      source: "health",
      kind: pub.kind,
      job: pub.job,
      labelKo: jobLabel(pub.job),
      kindKo: HEALTH_KIND_LABELS[pub.kind],
      reason: pub.reason,
      fingerprint: pub.fingerprint,
      minStreak: 1,
    });
  }
  return [...byFingerprint.values()];
}

export interface T3DefectWebhookItem {
  readonly source: "health" | "cf_infra";
  readonly kind: string;
  readonly job: string;
  readonly label_ko: string;
  readonly reason: string;
  readonly fingerprint: string;
  readonly streak: number;
}

export interface T3DefectWebhookPayload {
  readonly schema_version: "1";
  readonly source: "sns_health_watchdog";
  readonly repository: typeof ERROR_REPOSITORY;
  readonly actionable: "true";
  readonly event_id: string;
  readonly coalesce_key: string;
  readonly defect_count: number;
  readonly summary_ko: string;
  readonly defects: readonly T3DefectWebhookItem[];
  readonly emitted_at: string;
}

interface DefectLedgerEntry {
  streak: number;
  healthyStreak: number;
  lastSeen: number;
  lastDispatchedAt?: number;
  lastAttemptAt?: number;
  dispatchCount: number;
}

interface DefectLedger {
  version: 1;
  observedAt: number;
  entries: Record<string, DefectLedgerEntry>;
}

async function loadLedger(path: string): Promise<DefectLedger> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { version: 1, observedAt: 0, entries: {} };
    throw error;
  }
  if (!object(raw) || raw["version"] !== 1 || !isSafeTime(raw["observedAt"]) || !object(raw["entries"])) {
    throw new Error("invalid_defect_webhook_ledger");
  }
  for (const [key, entry] of Object.entries(raw["entries"])) {
    if (!/^[a-f0-9]{64}$/.test(key) || !object(entry) ||
      !isSafeTime(entry["streak"]) || !isSafeTime(entry["healthyStreak"]) ||
      !isSafeTime(entry["lastSeen"]) || !isSafeTime(entry["dispatchCount"]) ||
      (entry["lastDispatchedAt"] !== undefined && !isSafeTime(entry["lastDispatchedAt"])) ||
      (entry["lastAttemptAt"] !== undefined && !isSafeTime(entry["lastAttemptAt"]))) {
      throw new Error("invalid_defect_webhook_ledger");
    }
  }
  return raw as unknown as DefectLedger;
}

async function saveLedger(path: string, ledger: DefectLedger): Promise<void> {
  await writeFileAtomic(path, JSON.stringify(ledger) + "\n", { sync: "file+dir" });
}

export interface T3DefectWebhookOptions {
  readonly result: HealthResult;
  readonly ledgerPath: string;
  readonly webhookUrl: string;
  readonly hmacSecret: string;
  readonly cooldownMs?: number;
  readonly attemptBackoffMs?: number;
  readonly timeoutMs?: number;
  readonly infraPaths?: CfInfraStatusPaths;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
}

export type T3DefectWebhookSyncStatus = "synced" | "sent" | "busy" | "error";

/** Record sightings, enforce durable per-fingerprint cooldown & recovery reset, and emit one signed webhook batch when ready. */
export async function syncT3DefectWebhook(options: T3DefectWebhookOptions): Promise<T3DefectWebhookSyncStatus> {
  const validatedUrl = validateT3DefectWebhookUrl(options.webhookUrl);
  const secret = options.hmacSecret.trim();
  if (!secret) throw new Error("webhook_secret_missing");
  const now = options.result.at;
  if (!isSafeTime(now)) return "synced";

  const cooldownMs = options.cooldownMs ?? DEFAULT_DEFECT_COOLDOWN_MS;
  const attemptBackoffMs = options.attemptBackoffMs ?? ATTEMPT_BACKOFF_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetcher = options.fetch ?? fetch;

  await mkdir(dirname(options.ledgerPath), { recursive: true, mode: 0o700 });
  const lock = await acquireFileLock(`${options.ledgerPath}.flock`, { wait: false });
  if (!lock) return "busy";
  try {
    const ledger = await loadLedger(options.ledgerPath);
    if (now <= ledger.observedAt) return "synced";

    const healthDefects = normalizeHealthDefects(options.result);
    const infraStatus = options.infraPaths
      ? await readCfInfraStatus(options.infraPaths, now)
      : { defects: [] as readonly NormalizedDefect[], incomplete: false };
    const active = new Map<string, NormalizedDefect>();
    for (const defect of [...infraStatus.defects, ...healthDefects]) {
      if (!active.has(defect.fingerprint)) active.set(defect.fingerprint, defect);
    }

    const complete = !options.result.findings.some(f => f.kind === "evidence_unavailable") &&
      options.result.status !== "error" &&
      !infraStatus.incomplete;
    ledger.observedAt = now;

    for (const [key] of active) {
      const entry = ledger.entries[key] ??= { streak: 0, healthyStreak: 0, lastSeen: now, dispatchCount: 0 };
      entry.streak++;
      entry.healthyStreak = 0;
      entry.lastSeen = now;
    }

    for (const [key, entry] of Object.entries(ledger.entries)) {
      if (active.has(key)) continue;
      entry.streak = 0;
      if (complete) {
        entry.healthyStreak++;
        if (entry.healthyStreak >= RECOVERY_STREAK_THRESHOLD) {
          delete entry.lastDispatchedAt;
          delete entry.lastAttemptAt;
        }
      } else {
        entry.healthyStreak = 0;
      }
      if (now - entry.lastSeen > LEDGER_RETENTION_MS &&
        (entry.lastDispatchedAt === undefined || now - entry.lastDispatchedAt >= cooldownMs)) {
        delete ledger.entries[key];
      }
    }

    const ready: { readonly defect: NormalizedDefect; readonly entry: DefectLedgerEntry }[] = [];
    for (const [key, defect] of active) {
      const entry = ledger.entries[key]!;
      if (entry.streak < defect.minStreak) continue;
      if (entry.lastDispatchedAt !== undefined && now - entry.lastDispatchedAt < cooldownMs) continue;
      if (entry.lastAttemptAt !== undefined && now - entry.lastAttemptAt < attemptBackoffMs) continue;
      ready.push({ defect, entry });
    }

    if (ready.length === 0) {
      await saveLedger(options.ledgerPath, ledger);
      return "synced";
    }

    const batch = ready.slice(0, MAX_DEFECTS_PER_PAYLOAD);
    // Persist the attempt timestamp before dispatch so an ambiguous timeout or crash respects attemptBackoffMs.
    for (const item of batch) item.entry.lastAttemptAt = now;
    await saveLedger(options.ledgerPath, ledger);

    const primary = batch[0]!.defect;
    const extraCount = batch.length - 1;
    const summaryKo = extraCount > 0
      ? `${primary.labelKo} · ${primary.kindKo} 외 ${extraCount}건`
      : `${primary.labelKo} · ${primary.kindKo}`;
    const eventDigest = createHash("sha256")
      .update(JSON.stringify({ at: now, keys: batch.map(item => item.defect.fingerprint).sort() }))
      .digest("hex")
      .slice(0, 16);
    const eventId = `sns-defect-${eventDigest}`;
    const payload: T3DefectWebhookPayload = {
      schema_version: "1",
      source: "sns_health_watchdog",
      repository: ERROR_REPOSITORY,
      actionable: "true",
      event_id: eventId,
      coalesce_key: `sns-defect-${primary.kind}-${primary.job}`,
      defect_count: batch.length,
      summary_ko: summaryKo,
      defects: batch.map(({ defect, entry }) => ({
        source: defect.source,
        kind: defect.kind,
        job: defect.job,
        label_ko: defect.labelKo,
        reason: defect.reason,
        fingerprint: defect.fingerprint,
        streak: entry.streak,
      })),
      emitted_at: new Date(now).toISOString(),
    };

    const body = JSON.stringify(payload);
    const signature = signT3WebhookBody(secret, body);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

    try {
      const response = await fetcher(validatedUrl, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-t3-event": T3_DEFECT_EVENT_TYPE,
          "x-t3-event-id": eventId,
          "x-t3-signature-256": signature,
        },
        body,
        signal,
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) return "error";
    } catch {
      return "error";
    }

    for (const item of batch) {
      item.entry.lastDispatchedAt = now;
      delete item.entry.lastAttemptAt;
      item.entry.dispatchCount++;
    }
    await saveLedger(options.ledgerPath, ledger);
    return "sent";
  } finally {
    await lock.close();
  }
}
