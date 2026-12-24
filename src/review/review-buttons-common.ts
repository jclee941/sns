import { writeFileAtomic } from "../config/atomic-file";
import { PersonaConfigError } from "../config/personas";
import { NormalPostError } from "../content/normal-posts";
import { PersonaEvidenceError } from "../content/persona-evidence";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { saveJobOutcome } from "../runtime/job-outcomes";
import type { JobOutcome } from "../runtime/job-outcomes";
import { CardRequestError, lockWithin, SHORT_LOCK_WAIT } from "./card-news-requests";
import { PersonaInputError } from "./persona-input";
import type { PersonaInputAuthority, PersonaInputStore } from "./persona-input";
import { ApprovedPublishError } from "./publish-runtime";
import type { NormalStore, PublishPorts, ResolvedRuntime } from "./publish-runtime";
import { ReviewError } from "./review";
import type { ButtonDecision } from "./review-buttons";
import { ReviewCliError } from "./review-target-config";
import type { ReviewTelegramConfig, ReviewTelegramFailure, ReviewTelegramTransport } from "./review-telegram";
import type { runSlackSocketWatch } from "./slack-socket";

export interface ButtonCliPorts extends Pick<PublishPorts, "environment" | "processEnv" | "paths" | "publishTransport"> {
  /** Separately mounted bot file: SNS_TELEGRAM_BOT_TOKEN, SNS_TELEGRAM_BOT_USERNAME, SNS_REVIEW_CHAT_ID, SNS_REVIEW_THREAD_ID, SNS_REVIEW_BOT_DEDICATED. */
  readonly telegramEnvironment: () => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
  readonly now: () => number;
  /** The next getUpdates offset, persisted under /state. */
  readonly offsetPath: string;
  readonly stdin: () => Promise<string>;
  /** How long one poll run keeps long-polling; omitted or zero takes one immediate batch. */
  readonly pollWindowMs?: number;
  readonly personaStore?: (authority: PersonaInputAuthority) => Promise<PersonaInputStore>;
  readonly store?: (runtime: ResolvedRuntime) => NormalStore;
  /** Waits between store-lock attempts; omitted uses a real timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly outcomesDir?: string;
  readonly socketWatch?: typeof runSlackSocketWatch;
  readonly abortSignal?: AbortSignal;
  readonly heartbeatIntervalMs?: number;
}
export type Feedback = "done" | "skipped" | ReviewTelegramFailure["kind"];
export interface Reported {
  readonly status: ButtonDecision["status"]; readonly reason?: string; readonly candidateId?: string; readonly duplicate?: boolean;
  readonly answered: Feedback; readonly marked: Feedback;
}
/** Why Telegram was unavailable as a bounded class: never a token, URL or response body. */
export type TelegramCause =
  | { readonly class: "rate_limited"; readonly retryAt: number }
  | { readonly class: "unauthorized" | "transport" | "server" | "other" };
export interface TelegramUnavailable {
  readonly status: "telegram_unavailable"; readonly stage: "getMe" | "getUpdates";
  readonly cause: TelegramCause; readonly failure: ReviewTelegramFailure;
}
export type ButtonStop = TelegramUnavailable | { readonly status: "busy" };
export type ButtonCliValue =
  | { readonly status: "polled"; readonly offset: number; readonly decisions: readonly Reported[];
    readonly inputs?: readonly { updateId: number; disposition: string; status: string; revision: number }[]; readonly stopped?: ButtonStop }
  | { readonly status: "watched"; readonly provider: "slack" | "telegram" }
  | { readonly status: "applied"; readonly decision: Reported }
  | { readonly status: "paused"; readonly reason: "review_bot_not_dedicated" }
  | TelegramUnavailable
  | { readonly status: "telegram_wait"; readonly retryAt: number }
  | { readonly status: "busy" }
  | { readonly status: "error"; readonly reason: string };
export interface ButtonCliResult { readonly code: 0 | 1 | 75; readonly value: ButtonCliValue }
export class ButtonCliError extends Error {
  constructor(readonly reason: "invalid_arguments" | "invalid_update" | "invalid_offset" | "route_mismatch" | "bot_mismatch" | "account_mismatch") { super(`Review button failure: ${reason}`); }
}

export const lockStore = (store: { lock(): Promise<boolean> }, ports: ButtonCliPorts): Promise<boolean> =>
  lockWithin(store, ports.sleep, SHORT_LOCK_WAIT);

export const routeMatches = (telegram: ReviewTelegramConfig, runtime: ResolvedRuntime): boolean =>
  telegram.chatId === runtime.review.chatId && telegram.threadId === (runtime.review.threadId ?? null);

export const retryPath = (offsetPath: string): string => offsetPath + ".retry";

const causeOf = (failure: ReviewTelegramFailure, now: number): TelegramCause =>
  failure.kind === "wait" ? { class: "rate_limited", retryAt: now + failure.retryAfterSeconds * 1000 }
    : failure.kind === "rejected" && failure.reason === "auth" ? { class: "unauthorized" }
    : failure.kind === "uncertain" && failure.reason === "transport" ? { class: "transport" }
    : failure.kind === "uncertain" && failure.reason === "server" ? { class: "server" } : { class: "other" };

/** Classifies a failed Telegram call; a 429 with retry_after is persisted so no run calls Telegram before it. */
export async function unavailable(ports: ButtonCliPorts, stage: TelegramUnavailable["stage"], failure: ReviewTelegramFailure): Promise<TelegramUnavailable> {
  const cause = causeOf(failure, ports.now());
  if (cause.class === "rate_limited")
    await writeFileAtomic(retryPath(ports.offsetPath), JSON.stringify({ retryAt: cause.retryAt }) + "\n", { sync: "file+dir" });
  return { status: "telegram_unavailable", stage, cause, failure };
}

export function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", done); resolve(); }, ms);
    const done = () => { clearTimeout(timer); resolve(); };
    signal?.addEventListener("abort", done, { once: true });
  });
}

const sanitizeToken = (value: string | null): string | null =>
  value === null ? null : /^[a-z0-9_]{1,64}$/.test(value) ? value : "watch_failed";

export function errorReasonOf(error: unknown): string {
  return error instanceof ButtonCliError || error instanceof ReviewCliError || error instanceof ApprovedPublishError ||
    error instanceof NormalPostError || error instanceof PersonaConfigError || error instanceof ReviewError ||
    error instanceof ReciprocityStateError || error instanceof PersonaInputError || error instanceof PersonaEvidenceError ||
    error instanceof CardRequestError ? error.reason :
    error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
}

export interface OutcomeRecorder {
  record(status: string, reason?: JobOutcome["reason"], exitCode?: 0 | 1 | 75, error?: string | null): Promise<void>;
  track(promise: Promise<void>): void;
  drain(): Promise<void>;
}

export function createOutcomeRecorder(ports: ButtonCliPorts): OutcomeRecorder {
  const outcomesDir = ports.outcomesDir ?? ports.processEnv["SNS_JOB_OUTCOMES_DIR"];
  const pending = new Set<Promise<void>>();
  let chain: Promise<void> = Promise.resolve();
  return {
    record(status, reason = null, exitCode = 0, error = null) {
      if (!outcomesDir) return Promise.resolve();
      const run = chain.catch(() => {}).then(async () => { // no-excuse-ok: catch
        const finishedAt = ports.now();
        await saveJobOutcome(outcomesDir, {
          job: "review-buttons",
          runId: `watch-${finishedAt}-${crypto.randomUUID().slice(0, 8)}`,
          finishedAt,
          exitCode,
          timedOut: false,
          error: sanitizeToken(error),
          reason,
          status: /^[a-z0-9_]{1,64}$/.test(status) ? status : "watched",
        });
      });
      chain = run;
      return run;
    },
    track(promise) {
      const tracked = promise.catch(() => {}).finally(() => { pending.delete(tracked); }); // no-excuse-ok: catch
      pending.add(tracked);
    },
    async drain() {
      await Promise.allSettled(pending);
    },
  };
}
