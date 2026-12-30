import { isAbsolute } from "node:path";
import { isRecord as object } from "../config/record";
import { isSlackChannelId, type NotifyTransport as ReviewTelegramTransport } from "../integrations/notify";
import { OUTCOME_CLOCK_SKEW_MS } from "./job-outcomes";
import { JOBS } from "./scheduler";

export { OUTCOME_CLOCK_SKEW_MS };
/** Failed card/deal requests of one KST day sharing reason and stored failure detail; one failure and its retry stay below it. */
export const REPEATED_FAILURE_THRESHOLD = 3;

export interface HealthConfig {
  readonly version: 1;
  readonly outcomesDir: string;
  readonly jobs: readonly string[];
  readonly dataDir: string;
  readonly accountId: string;
  readonly ledgerPath: string;
  readonly consecutiveFailures: number;
  /** Consecutive lock-busy (exit 75) runs that count as starvation. */
  readonly deferredRuns: number;
  readonly provider?: "telegram" | "slack";
  readonly chatId?: string;
  readonly topicId?: number;
  readonly channelId?: string;
}

interface HealthFindingBase {
  readonly id: string;
  /** Template parsed by issue sync (src/runtime/error-issues.ts): changing it would change issue fingerprints. */
  readonly detail: string;
  /** Structured facts for the owner's alert text only; never part of ids, details or fingerprints. */
  readonly job?: string;
  /** Start of the incident (first failing or deferred run, claim or last run), epoch ms. */
  readonly since?: number;
}

export type HealthFinding =
  | (HealthFindingBase & {
    readonly kind: "job_failure";
    readonly count?: number;
    readonly exitCode?: number | null;
    readonly timedOut?: boolean;
    readonly error?: string | null;
    readonly result?: string;
  })
  | (HealthFindingBase & {
    readonly kind: "review_mismatch" | "stale_card_claim" | "stale_deal_claim" | "evidence_unavailable";
    readonly result?: string;
  })
  | (HealthFindingBase & {
    readonly kind: "stale_outcome";
    readonly count?: number;
  })
  | (HealthFindingBase & {
    readonly kind: "deferred_streak" | "deal_slot_empty" | "repeated_generation_failure" | "publish_media_unavailable";
    readonly count?: number;
    readonly result?: string;
  })
  | (HealthFindingBase & {
    readonly kind: "post_slot_missed";
    readonly result?: string;
    /** A missed post slot whose reserved Graph attempt stopped before `threads_publish` (`refused`, no public effect) or after it (`unresolved`, effect unknown). */
    readonly slotState?: "refused" | "unresolved";
  })
  | (HealthFindingBase & {
    readonly kind: "reply_starvation";
  });

export interface HealthResult {
  readonly status: "healthy" | "alert" | "sent" | "uncertain" | "rejected" | "no_action" | "error";
  readonly at: number;
  readonly findings: readonly HealthFinding[];
  /** Jobs whose latest outcome is finished, fresh and clean in this observation; recovery evidence for their open issues. */
  readonly healthyJobs?: readonly string[];
  readonly reason?: string;
  /** Issue sync on `execute`: `unconfigured` without the issue env path, `disabled` when its grant is absent or ambiently off. */
  readonly issues?: "unconfigured" | "disabled" | "synced" | "busy" | "error";
  /** Signed T3 Code defect webhook sync on `execute`: `unconfigured` without its env path, `disabled` without a protected grant. */
  readonly defectWebhook?: "unconfigured" | "disabled" | "synced" | "sent" | "busy" | "error";
}

export interface HealthPorts {
  readonly now: () => number;
  readonly transport: ReviewTelegramTransport;
  readonly telegram?: { readonly token: string; readonly expectedBotUsername: string };
  readonly slack?: { readonly token: string; readonly expectedBotUser: string };
}

export function parseHealthConfig(value: unknown): HealthConfig {
  const bad = (): never => { throw new Error("invalid_health_config"); };
  if (!object(value) || value["version"] !== 1 ||
    !Object.keys(value).every(key => ["version", "outcomesDir", "jobs", "dataDir", "accountId", "ledgerPath", "consecutiveFailures", "deferredRuns", "provider", "chatId", "topicId", "channelId"].includes(key)) ||
    !["outcomesDir", "dataDir", "ledgerPath"].every(key => typeof value[key] === "string" && isAbsolute(value[key])) ||
    typeof value["accountId"] !== "string" || !/^[1-9]\d{0,63}$/.test(value["accountId"]) ||
    !Array.isArray(value["jobs"]) || value["jobs"].length === 0 ||
    !value["jobs"].every(job => typeof job === "string" && Object.hasOwn(JOBS, job)) ||
    new Set(value["jobs"]).size !== value["jobs"].length) return bad();
  const provider = value["provider"];
  if (provider !== undefined && provider !== "telegram" && provider !== "slack") return bad();
  if (provider === "slack") {
    if (value["chatId"] !== undefined || value["topicId"] !== undefined ||
      (value["channelId"] !== undefined && !isSlackChannelId(value["channelId"]))) return bad();
  } else {
    if (value["channelId"] !== undefined ||
      (value["chatId"] !== undefined && (typeof value["chatId"] !== "string" || !/^-100[1-9]\d{0,12}$/.test(value["chatId"]))) ||
      (value["topicId"] !== undefined && (typeof value["topicId"] !== "number" || !Number.isSafeInteger(value["topicId"]) || value["topicId"] <= 1))) return bad();
  }
  const consecutiveFailures = value["consecutiveFailures"] ?? 10, deferredRuns = value["deferredRuns"] ?? 6;
  if ([consecutiveFailures, deferredRuns].some(count => typeof count !== "number" || !Number.isSafeInteger(count) || count < 1)) return bad();
  return { version: 1, outcomesDir: value["outcomesDir"] as string, jobs: value["jobs"] as string[],
    dataDir: value["dataDir"] as string, accountId: value["accountId"], ledgerPath: value["ledgerPath"] as string,
    consecutiveFailures: consecutiveFailures as number, deferredRuns: deferredRuns as number,
    ...(provider === undefined ? {} : { provider }),
    ...(value["chatId"] === undefined ? {} : { chatId: value["chatId"] as string }),
    ...(value["topicId"] === undefined ? {} : { topicId: value["topicId"] as number }),
    ...(value["channelId"] === undefined ? {} : { channelId: value["channelId"] as string }) };
}
