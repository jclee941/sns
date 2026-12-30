// One scheduler owns each job. These receipts are observations, never permission to replay a job.
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { writeFileAtomic } from "../config/atomic-file";
import { join } from "node:path";
import { acquireFileLock, flockFd } from "../config/file-lock";
import { writeSync } from "node:fs";
import { isRecord as record } from "../config/record";

// Health mounts the outcomes directory but not the publish queue. A separate live
// description projects waiting/entry; a leftover file alone never proves a run.
export async function trackPublishRun(directory: string, job: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, `${job}.active`);
  const lock = await acquireFileLock(path);
  if (!lock) throw new Error("active_lock_failed");
  try {
    const stamp = (at: number) => writeSync(lock.fd, String(at).padStart(16, "0"), 0, "utf8");
    stamp(0); // no execution deadline while waiting
    return { entered: stamp, close: lock.close };
  } catch (error) { await lock.close(); throw error; }
}
/** Return 0 for waiting, the lock-entry time for running, null for no live owner. Read-only. */
export async function activePublishEntry(directory: string, job: string): Promise<number | null> {
  let file;
  try { file = await open(join(directory, `${job}.active`), "r"); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; }
  try {
    if (await flockFd(file.fd, { shared: true, wait: false })) return null;
    const stamp = await file.readFile("utf8");
    return /^\d{16}$/.test(stamp) && Number.isSafeInteger(Number(stamp)) ? Number(stamp) : null;
  } finally { await file.close(); }
}

/** Short machine tokens only: anything else (usernames, paths, URLs, text) is dropped, never stored. */
const OUTCOME_TOKEN = /^[a-z0-9_]{1,64}$/;
const token = (value: unknown): value is string => typeof value === "string" && OUTCOME_TOKEN.test(value);
const safeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const SKIP_REASON = /^[a-z_]{1,64}$/;
const MAX_SKIP_REASONS = 20;
export const MAX_DIAGNOSTICS = 5;
/** Runs kept per job, and how many of the newest keep their diagnostics; older entries keep only the run summary. */
export const MAX_HISTORY = 200, DIAGNOSTIC_HISTORY = 40;
/** Jobs finish while a check scans; an outcome a little after the captured `now` is still current evidence. */
export const OUTCOME_CLOCK_SKEW_MS = 60_000;
type DiagnosticField = "t" | "n" | "b" | readonly string[];
const NATIVE_ROUTE_KINDS = ["home", "profile", "post", "profile_replies", "activity", "search", "login", "challenge", "other"] as const;
/** Allowlisted child diagnostic fields: t = token, n = safe integer, b = boolean, array = exact values. */
const DIAGNOSTIC_FIELDS = {
  native_effect_failure: { action: "t", stage: "t", status: "t", reason: "t", detail: "t", code: "n", errorSubcode: "n", httpStatus: "n",
    errors: "n", dataPresent: "b", severity: "t", category: "t", pathHead: "t",
    mutationRelation: "t", confirmRelation: "t", confirmReads: "n", blockedDetail: "t" },
  native_read_boundary_blocked: { boundary: "t", mode: "t", reason: "t", detail: "t" },
  native_read_navigation_diagnostic: {
    mode: ["identity", "post", "upward", "profile", "followers", "menu", "replies", "posts", "search", "activity"],
    stage: ["readiness", "read"],
    readKind: ["own_identity", "followers", "feed", "owner_thread", "target_post", "profile", "activity"],
    expectedRoute: NATIVE_ROUTE_KINDS, observedRoute: NATIVE_ROUTE_KINDS,
    documentChanged: "b", navigationRetried: "b",
    freshIdentity: ["not_attempted", "ok", "navigation", "viewer_unavailable", "identity_mismatch", "rate_limit",
      "provider_rejected", "other_blocked", "error"],
  },
  native_read_provider_rejected_diagnostic: { category: "t", code: "n", errorSubcode: "n", status: "n", statusCode: "n", httpStatus: "n",
    errors: "n", dataPresent: "b", severity: "t", pathHead: "t", stop: ["provider", "field"] },
  native_read_partial_item_skipped: { mode: ["upward", "menu", "replies", "posts", "search"],
    scope: ["target"], errors: "n", dataPresent: "b", severity: "t", pathHead: "t" },
  native_original_read_blocked: { stage: "t", reason: "t", detail: "t" },
  discovery_follow_cooldown: { retryAt: "n", streak: "n", trigger: "t" },
  follower_full_scan_paced: { retryAt: "n", consecutiveIncomplete: "n", reason: ["deadline", "incomplete", "malformed", "blocked"] },
  follower_full_scan_deferred: { retryAt: "n", consecutiveIncomplete: "n", reason: ["deadline", "incomplete", "malformed", "blocked"] },
} as const satisfies Readonly<Record<string, Readonly<Record<string, DiagnosticField>>>>;
export type OutcomeDiagnostic = Readonly<Record<string, string | number | boolean>> & { readonly event: keyof typeof DIAGNOSTIC_FIELDS };
/** The event reduced to allowlisted, well-typed fields; null for any other event. */
export function sanitizeDiagnostic(value: unknown): OutcomeDiagnostic | null {
  if (!record(value) || typeof value["event"] !== "string" || !Object.hasOwn(DIAGNOSTIC_FIELDS, value["event"])) return null;
  const event = value["event"] as keyof typeof DIAGNOSTIC_FIELDS;
  const fields: Readonly<Record<string, DiagnosticField>> = DIAGNOSTIC_FIELDS[event];
  const kept: Record<string, string | number | boolean> = { event };
  for (const [key, kind] of Object.entries(fields)) {
    const field = value[key];
    if (kind === "t" ? token(field) : kind === "n" ? safeInteger(field) : kind === "b" ? typeof field === "boolean"
      : typeof field === "string" && kind.includes(field)) kept[key] = field as string | number | boolean;
  }
  return kept as OutcomeDiagnostic;
}
/** What one finished run reported: the CLI's final result line and the last allowlisted diagnostics. */
export interface RunObservation {
  readonly status?: string;
  readonly stopReason?: string;
  readonly detail?: string;
  readonly checkedPosts?: number;
  readonly skipReasons?: Readonly<Record<string, number>>;
  /** Per-reason counts of the comment writer's `comment_rejected` stderr events; never the rejected text. */
  readonly commentRejections?: Readonly<Record<string, number>>;
  readonly diagnostics?: readonly OutcomeDiagnostic[];
}
export interface JobRunOutcome extends RunObservation {
  readonly job: string;
  readonly runId: string;
  readonly finishedAt: number;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly error: string | null;
  readonly reason: "account_mismatch" | "bot_mismatch" | null;
  /** When the tick requested the run, and how long it waited for its lock; absent on older receipts. */
  readonly startedAt?: number;
  readonly waitMs?: number | null;
  /** Whether the CLI was entered after the lock wait (scheduler-observed); absent on older receipts. */
  readonly admission?: "entered" | "not_entered" | "unknown";
  /** Why a clean exit 75 was busy: queued behind the shared lock, or reported by the entered command itself. Absent on older receipts and unproven 75s. */
  readonly busyKind?: BusyKind;
}
export type BusyKind = "lock_wait" | "in_command";
const BUSY_KINDS: readonly unknown[] = ["lock_wait", "in_command"];
/** Stop reasons of deal-collect runs that never tried to collect: a batch exists, the daily cap is reached or the refill window is closed. */
export const DEAL_COLLECTION_SKIPPED: ReadonlySet<string> = new Set([
  "deal_batch_available", "daily_cap_reached", "deal_daily_generated", "deal_refill_closed",
]);
export const dealCollectionEmptyAttempt = (run: Pick<JobRunOutcome, "status" | "stopReason">): boolean =>
  run.status !== "collected" && !(run.stopReason !== undefined && DEAL_COLLECTION_SKIPPED.has(run.stopReason));
export interface DealEmptyStreak {
  readonly runId: string;
  readonly since: number;
  readonly count: number;
}
/** Reconstructs the current trailing non-busy empty deal-collect streak from retained history (for older receipts without `dealEmptyStreak`). */
export function dealEmptyStreakFromHistory(runs: readonly JobRunOutcome[]): DealEmptyStreak | null {
  const settled = runs.filter(run => run.exitCode !== 75);
  let first = settled.length;
  while (first > 0 && dealCollectionEmptyAttempt(settled[first - 1]!)) first--;
  const count = settled.length - first;
  if (count === 0) return null;
  const start = settled[first]!;
  return { runId: start.runId, since: start.startedAt ?? start.finishedAt, count };
}
export interface JobOutcome extends JobRunOutcome {
  readonly version: 1;
  readonly consecutiveFailures: number;
  readonly failureRunId: string | null;
  /** Consecutive deferred (exit 75) runs ending with this one; 0 after any other run. Absent on older receipts. */
  readonly deferredStreak?: number;
  readonly history?: readonly JobRunOutcome[];
  readonly repeatedFailure?: { readonly key: string; readonly count: number; readonly finishedAt: number } | null;
  /** For `deal-collect`, the start of the current contiguous non-busy empty-collection streak, preserved across `MAX_HISTORY` rollover. */
  readonly dealEmptyStreak?: DealEmptyStreak | null;
}
export function parseJobOutcome(value: unknown): JobOutcome {
  if (!record(value) || value["version"] !== 1 || typeof value["job"] !== "string" || !/^[a-z][a-z-]*$/.test(value["job"]) ||
    typeof value["runId"] !== "string" || !value["runId"] ||
    typeof value["finishedAt"] !== "number" || !Number.isSafeInteger(value["finishedAt"]) || value["finishedAt"] < 0 ||
    !(value["exitCode"] === null || typeof value["exitCode"] === "number" && Number.isSafeInteger(value["exitCode"])) ||
    typeof value["timedOut"] !== "boolean" || !(value["error"] === null || typeof value["error"] === "string") ||
    !(value["reason"] === null || value["reason"] === "account_mismatch" || value["reason"] === "bot_mismatch") ||
    typeof value["consecutiveFailures"] !== "number" || !Number.isSafeInteger(value["consecutiveFailures"]) || value["consecutiveFailures"] < 0 ||
    !(value["failureRunId"] === null || typeof value["failureRunId"] === "string" && value["failureRunId"] !== "") ||
    (value["consecutiveFailures"] === 0) !== (value["failureRunId"] === null) ||
    (value["exitCode"] !== 75 && (value["consecutiveFailures"] === 0) !==
      (value["exitCode"] === 0 && !value["timedOut"] && value["error"] === null && value["reason"] === null)))
    throw new Error("invalid_job_outcome");
  if (value["busyKind"] !== undefined && !BUSY_KINDS.includes(value["busyKind"]) ||
    value["admission"] !== undefined && !["entered", "not_entered", "unknown"].includes(value["admission"] as string))
    throw new Error("invalid_job_outcome");
  for (const key of ["status", "stopReason", "detail"]) if (value[key] !== undefined && !token(value[key])) throw new Error("invalid_job_outcome");
  for (const key of ["startedAt", "waitMs", "deferredStreak", "checkedPosts"]) {
    const field = value[key];
    if (field !== undefined && !(key === "waitMs" && field === null) && !(safeInteger(field) && field >= 0))
      throw new Error("invalid_job_outcome");
  }
  for (const key of ["skipReasons", "commentRejections"]) {
    const counts = value[key];
    if (counts !== undefined && (!record(counts) || Object.keys(counts).length > MAX_SKIP_REASONS ||
      Object.entries(counts).some(([reason, count]) => !SKIP_REASON.test(reason) || !safeInteger(count) || count < 1)))
      throw new Error("invalid_job_outcome");
  }
  const diagnostics = value["diagnostics"];
  if (diagnostics !== undefined && (!Array.isArray(diagnostics) || diagnostics.length > MAX_DIAGNOSTICS ||
    diagnostics.some(entry => Object.keys(entry ?? {}).length !== Object.keys(sanitizeDiagnostic(entry) ?? {}).length ||
      sanitizeDiagnostic(entry) === null))) throw new Error("invalid_job_outcome");
  if (value["history"] !== undefined) {
    if (!Array.isArray(value["history"]) || value["history"].length > MAX_HISTORY) throw new Error("invalid_job_outcome");
    for (const entry of value["history"]) {
      if (!record(entry) || entry["job"] !== value["job"]) throw new Error("invalid_job_outcome");
      const failed = jobFailureKey(entry as unknown as JobRunOutcome) !== null;
      parseJobOutcome({ ...entry, version: 1, history: undefined, repeatedFailure: undefined, deferredStreak: undefined,
        dealEmptyStreak: undefined, consecutiveFailures: failed ? 1 : 0, failureRunId: failed ? entry["runId"] : null });
    }
  }
  const repeated = value["repeatedFailure"];
  if (repeated !== undefined && repeated !== null &&
    (!record(repeated) || typeof repeated["key"] !== "string" || !repeated["key"] ||
      typeof repeated["count"] !== "number" || !Number.isSafeInteger(repeated["count"]) || repeated["count"] < 1 ||
      typeof repeated["finishedAt"] !== "number" || !Number.isSafeInteger(repeated["finishedAt"]) || repeated["finishedAt"] < 0))
    throw new Error("invalid_job_outcome");
  const dealEmpty = value["dealEmptyStreak"];
  if (dealEmpty !== undefined && dealEmpty !== null &&
    (!record(dealEmpty) || Object.keys(dealEmpty).length !== 3 ||
      typeof dealEmpty["runId"] !== "string" || !dealEmpty["runId"] ||
      !safeInteger(dealEmpty["since"]) || dealEmpty["since"] < 0 ||
      !safeInteger(dealEmpty["count"]) || dealEmpty["count"] < 1))
    throw new Error("invalid_job_outcome");
  return value as unknown as JobOutcome;
}
/** Exit 2: the run finished and durably recorded target-scoped outcomes. It is visible as a failure but never pauses the job. */
export const TARGET_SCOPED_FAILURE_KEY = "exit_2";
/** A clean lock-busy/deferred exit is neutral, including between failures. */
export function jobFailureKey(outcome: JobRunOutcome): string | null {
  if (!outcome.timedOut && outcome.error === null && outcome.reason === null &&
    (outcome.exitCode === 0 || outcome.exitCode === 75)) return null;
  return outcome.reason ?? outcome.error ?? (outcome.timedOut ? "timeout" : `exit_${outcome.exitCode}`);
}
const runOf = ({ version, consecutiveFailures, failureRunId, history, repeatedFailure, deferredStreak, dealEmptyStreak, ...run }: JobOutcome): JobRunOutcome => run;
const withoutDiagnostics = ({ diagnostics, ...run }: JobRunOutcome): JobRunOutcome => run;
function nextDealEmptyStreak(previous: JobOutcome | null, outcome: JobRunOutcome, deferred: boolean): DealEmptyStreak | null {
  const prior = previous === null ? null
    : previous.dealEmptyStreak !== undefined ? previous.dealEmptyStreak
    : dealEmptyStreakFromHistory(previous.history ?? [runOf(previous)]);
  if (deferred) return prior;
  if (!dealCollectionEmptyAttempt(outcome)) return null;
  return prior !== null
    ? { runId: prior.runId, since: prior.since, count: prior.count + 1 }
    : { runId: outcome.runId, since: outcome.startedAt ?? outcome.finishedAt, count: 1 };
}
export function nextJobOutcome(previous: JobOutcome | null, outcome: JobRunOutcome): JobOutcome {
  const key = jobFailureKey(outcome), deferred = key === null && outcome.exitCode === 75;
  const busyKind: BusyKind | undefined = !deferred ? undefined : outcome.busyKind ??
    (outcome.admission === "not_entered" ? "lock_wait" : outcome.admission === "entered" ? "in_command" : undefined);
  outcome = busyKind === undefined ? outcome : { ...outcome, busyKind };
  return parseJobOutcome({ ...outcome, version: 1,
    consecutiveFailures: deferred ? previous?.consecutiveFailures ?? 0 : key === null ? 0 : (previous?.consecutiveFailures ?? 0) + 1,
    failureRunId: deferred ? previous?.failureRunId ?? null : key === null ? null : previous?.failureRunId ?? outcome.runId,
    deferredStreak: deferred ? (previous?.deferredStreak ?? 0) + 1 : 0,
    repeatedFailure: deferred ? previous?.repeatedFailure ?? null : key === null ? null : {
      key, count: previous?.repeatedFailure?.key === key ? previous.repeatedFailure.count + 1 : 1, finishedAt: outcome.finishedAt },
    ...(outcome.job === "deal-collect" ? { dealEmptyStreak: nextDealEmptyStreak(previous, outcome, deferred) } : {}),
    history: [...(previous?.history ?? (previous === null ? [] : [runOf(previous)])), outcome].slice(-MAX_HISTORY)
      .map((run, index, runs) => index < runs.length - DIAGNOSTIC_HISTORY ? withoutDiagnostics(run) : run) });
}
/** Newest failed-run lines kept per job beside its outcome file; the history array rolls over much sooner for frequent jobs. */
export const MAX_FAILURE_LINES = 500;
/** One sanitized line per run that exited neither 0 nor 75; only fields parseJobOutcome already validated. */
function failureLine(run: JobRunOutcome): string {
  const { finishedAt, exitCode, status, stopReason, detail, checkedPosts, skipReasons, commentRejections } = run;
  return JSON.stringify({ finishedAt, exitCode, ...(status === undefined ? {} : { status }),
    ...(stopReason === undefined ? {} : { stopReason }), ...(detail === undefined ? {} : { detail }),
    ...(checkedPosts === undefined ? {} : { checkedPosts }), ...(skipReasons === undefined ? {} : { skipReasons }),
    ...(commentRejections === undefined ? {} : { commentRejections }) });
}
export async function readJobOutcome(directory: string, job: string): Promise<JobOutcome | null> {
  if (!/^[a-z][a-z-]*$/.test(job)) throw new Error("invalid_job");
  try {
    const value = parseJobOutcome(JSON.parse(await readFile(join(directory, `${job}.json`), "utf8")));
    if (value.job !== job) throw new Error("job_mismatch");
    return value;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}
/** EACCES/EROFS are named apart from other I/O failures so a read-only or foreign-owned mount is diagnosable. */
function mapOutcomeOpenError(error: unknown): unknown {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  if (code === "EACCES" || code === "EROFS") return new Error(`outcome_dir_not_writable_${code}`, { cause: error });
  return error;
}
export async function saveJobOutcome(directory: string, outcome: JobRunOutcome): Promise<void> {
  const previous = await readJobOutcome(directory, outcome.job);
  const value = nextJobOutcome(previous, outcome);
  await mkdir(directory, { recursive: true, mode: 0o700 }).catch((error: unknown) => { throw mapOutcomeOpenError(error); });
  await writeFileAtomic(join(directory, `${outcome.job}.json`), JSON.stringify(value) + "\n", {
    sync: "file+dir", syncDirectory: directory, mapOpenError: mapOutcomeOpenError,
  });
  if (outcome.exitCode === 0 || outcome.exitCode === 75) return;
  const path = join(directory, `${outcome.job}.failures.jsonl`);
  const kept = await readFile(path, "utf8").then(text => text.split("\n").filter(Boolean),
    (error: unknown) => { if (error instanceof Error && "code" in error && error.code === "ENOENT") return []; throw error; });
  await writeFileAtomic(path, [...kept, failureLine(outcome)].slice(-MAX_FAILURE_LINES).join("\n") + "\n", {
    sync: "file+dir", syncDirectory: directory, mapOpenError: mapOutcomeOpenError,
  });
}

export interface UnadmittedTurn {
  readonly version: 1;
  readonly job: string;
  readonly requestedAt: number;
  readonly abandonedAt: number;
}
export function parseUnadmittedTurn(value: unknown, expectedJob?: string): UnadmittedTurn {
  if (!record(value) || Object.keys(value).length !== 4 || value["version"] !== 1 ||
    typeof value["job"] !== "string" || !/^[a-z][a-z-]*$/.test(value["job"]) ||
    expectedJob !== undefined && value["job"] !== expectedJob ||
    !safeInteger(value["requestedAt"]) || value["requestedAt"] < 0 ||
    !safeInteger(value["abandonedAt"]) || value["abandonedAt"] < value["requestedAt"])
    throw new Error("invalid_unadmitted_turn");
  return value as unknown as UnadmittedTurn;
}
export async function saveUnadmittedTurn(directory: string, turn: Omit<UnadmittedTurn, "version">): Promise<void> {
  const value = parseUnadmittedTurn({ ...turn, version: 1 });
  await mkdir(directory, { recursive: true, mode: 0o700 }).catch((error: unknown) => { throw mapOutcomeOpenError(error); });
  await writeFileAtomic(join(directory, `${value.job}.unadmitted.json`), JSON.stringify(value) + "\n", {
    sync: "file+dir", syncDirectory: directory, mapOpenError: mapOutcomeOpenError,
  });
}
/** Consume-once read of a prior `shutdown_unadmitted` handoff: unlinks and syncs the directory before returning so
 * a crash or read-only directory can never loop a startup resume. Returns null when absent. */
export async function consumeUnadmittedTurn(directory: string, job: string): Promise<UnadmittedTurn | null> {
  if (!/^[a-z][a-z-]*$/.test(job)) throw new Error("invalid_job");
  const path = join(directory, `${job}.unadmitted.json`);
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw mapOutcomeOpenError(error);
  }
  try { await unlink(path); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw mapOutcomeOpenError(error);
  }
  const dir = await open(directory, "r");
  try { await dir.sync(); } finally { await dir.close(); }
  return parseUnadmittedTurn(JSON.parse(text), job);
}

const MAX_LINE = 262_144;
/** Splits a byte stream into lines; a line past MAX_LINE is skipped whole rather than parsed truncated. */
function lineScanner(onLine: (line: string) => void) {
  const decoder = new TextDecoder();
  let line = "", overflow = false;
  const flush = () => { if (!overflow) onLine(line); line = ""; overflow = false; };
  return {
    push(chunk: Uint8Array) {
      for (const character of decoder.decode(chunk, { stream: true })) {
        if (character === "\n") flush();
        else if (line.length < MAX_LINE) line += character;
        else overflow = true;
      }
    },
    end() { line += decoder.decode(); flush(); },
  };
}
const json = (line: string): unknown => { try { return JSON.parse(line); } catch { return undefined; } };

/** Last N allowlisted diagnostic events from a child's stderr; every other line is ignored. */
export function createDiagnosticsCollector() {
  const kept: OutcomeDiagnostic[] = [];
  const rejections = new Map<string, number>();
  const scanner = lineScanner(line => {
    const value = json(line);
    const diagnostic = sanitizeDiagnostic(value);
    if (diagnostic !== null) { kept.push(diagnostic); if (kept.length > MAX_DIAGNOSTICS) kept.shift(); return; }
    // Only the reason token of a comment_rejected event is counted; its other fields are never read.
    if (!record(value) || value["event"] !== "comment_rejected") return;
    const reason = value["reason"];
    if (typeof reason !== "string" || !SKIP_REASON.test(reason)) return;
    const count = rejections.get(reason);
    if (count !== undefined || rejections.size < MAX_SKIP_REASONS) rejections.set(reason, (count ?? 0) + 1);
  });
  return { push: scanner.push, finish(): readonly OutcomeDiagnostic[] { scanner.end(); return kept; },
    /** Call after finish(); empty when the run reported no rejection. */
    commentRejections(): Readonly<Record<string, number>> { return Object.fromEntries(rejections); } };
}

export interface RunOutput extends Omit<RunObservation, "diagnostics"> { readonly reason: JobOutcome["reason"] }
/**
 * Reads the child's stdout. The last JSON line with a string status is the CLI's final result: its status, stop reason
 * and detail are kept only as short tokens. A blocked result can wrap its cause in `outcome`; a recorded result's
 * nested outcome describes an individual effect, not the run. Only account_mismatch/bot_mismatch also become the outcome reason; no other
 * stdout, credentials, captions or provider text is persisted.
 */
export async function observeRunOutput(stream: ReadableStream<Uint8Array>, forward: (chunk: Uint8Array) => Promise<void>): Promise<RunOutput> {
  let output: RunOutput = { reason: null };
  const scanner = lineScanner(line => {
    const value = json(line);
    if (!record(value) || typeof value["status"] !== "string") return;
    const mismatch = value["status"] === "error" && (value["reason"] === "account_mismatch" || value["reason"] === "bot_mismatch")
      ? value["reason"] : null;
    const blocked = value["status"] === "blocked";
    const cause = blocked && record(value["outcome"]) ? value["outcome"] : {};
    const stopReason = [value["stopReason"], value["reason"], cause["reason"], cause["status"]].find(token) ??
      (blocked ? "unspecified_block" : undefined);
    const detail = [value["detail"], cause["detail"]].find(token);
    const checkedPosts = value["checkedPosts"];
    const skipped = value["skipped"];
    const counts = new Map<string, number>();
    if (Array.isArray(skipped)) for (const item of skipped) {
      const reason = record(item) ? item["reason"] : undefined;
      if (typeof reason !== "string" || !SKIP_REASON.test(reason)) continue;
      const count = counts.get(reason);
      if (count !== undefined || counts.size < MAX_SKIP_REASONS) counts.set(reason, (count ?? 0) + 1);
    }
    // A mismatch seen once stays the run's reason even if a later line reports another error.
    output = { reason: mismatch ?? output.reason,
      ...(token(value["status"]) ? { status: value["status"] } : {}),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(detail === undefined ? {} : { detail }),
      ...(safeInteger(checkedPosts) && checkedPosts >= 0 ? { checkedPosts } : {}),
      ...(Array.isArray(skipped) ? { skipReasons: Object.fromEntries(counts) } : {}) };
  });
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      await forward(chunk);
      scanner.push(chunk);
    }
  } finally { reader.releaseLock(); }
  scanner.end();
  return output;
}
export async function observeButtonOutput(stream: ReadableStream<Uint8Array>, forward: (chunk: Uint8Array) => Promise<void>): Promise<JobOutcome["reason"]> {
  return (await observeRunOutput(stream, forward)).reason;
}
