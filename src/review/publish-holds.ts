import { EngagementConfigError } from "../config/record";
import { providerHolds } from "../config/provider-holds";
import type { ApprovalRefusal } from "./review-types";

export type PublishRefusal = ApprovalRefusal | "unknown_draft" | "runtime_mismatch" | "invalid_binding" | "invalid_route" |
  "invalid_retry" | "runtime_changed" | "invalid_arguments" | "invalid_selection" | "invalid_permalink" |
  "unsupported_transport" | "invalid_media_base" | "carousel_requires_graph";
export class ApprovedPublishError extends Error {
  constructor(readonly reason: PublishRefusal) { super("Approved publication refused: " + reason); }
}
export type Hold = { readonly status: "paused"; readonly reason: string } | { readonly status: "wait"; readonly retryAt: number };
type ProcessEnv = Readonly<Record<string, string | undefined>>;

/** Provider holds: write pause, other pause reasons and the retry deadline. The known browser-exempt API block is not one. */
export function holdOf(env: Readonly<Record<string, string>>, processEnv: ProcessEnv, now: number): Hold | null {
  const retries = [env["SNS_ENGAGEMENT_RETRY_AT"] ?? "0", processEnv["SNS_ENGAGEMENT_RETRY_AT"] ?? "0",
    env["SNS_WEB_RETRY_AT"] ?? "0", processEnv["SNS_WEB_RETRY_AT"] ?? "0"];
  if (retries.some(value => !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new ApprovedPublishError("invalid_retry");
  const retryAt = Math.max(...retries.map(Number));
  const reason = [env["SNS_WRITES_PAUSED_REASON"], processEnv["SNS_WRITES_PAUSED_REASON"]].find(value => value && value !== "meta_api_access_blocked_200");
  if ([env["SNS_WRITES_PAUSED"], processEnv["SNS_WRITES_PAUSED"]].includes("true")) return { status: "paused", reason: "SNS_WRITES_PAUSED" };
  if (reason) return { status: "paused", reason };
  return retryAt > now ? { status: "wait", retryAt } : null;
}

/** Official Graph publication: known web waits never hold it, while the Graph deadline and every recorded write pause
 * (including the API-access block, which stops official writes) do. Process values can only tighten the runtime file. */
export function graphHoldOf(env: Readonly<Record<string, string>>, processEnv: ProcessEnv, now: number): Hold | null {
  if ([env["SNS_WRITES_PAUSED"], processEnv["SNS_WRITES_PAUSED"]].includes("true")) return { status: "paused", reason: "SNS_WRITES_PAUSED" };
  const reason = [env["SNS_WRITES_PAUSED_REASON"], processEnv["SNS_WRITES_PAUSED_REASON"]].find(value => value);
  if (reason) return { status: "paused", reason };
  let retryAt: number;
  try { retryAt = Math.max(providerHolds(env).graph, providerHolds(processEnv).graph); }
  catch (error) { if (error instanceof EngagementConfigError) throw new ApprovedPublishError("invalid_retry"); throw error; }
  return retryAt > now ? { status: "wait", retryAt } : null;
}
