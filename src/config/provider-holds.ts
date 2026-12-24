import { EngagementConfigError } from "./record";
import { kstDay } from "./kst";

type Env = Readonly<Record<string, string | undefined>>;
/** The deadline every web consumer (publishing, growth, login and reciprocity) already reads. */
const SHARED = "SNS_ENGAGEMENT_RETRY_AT";
/** The part of the shared deadline that a web provider wait is known to explain. */
const WEB = "SNS_WEB_RETRY_AT";
/** Official Graph API wait, including any unexplained shared deadline carried over before a web extension. */
const GRAPH = "SNS_GRAPH_RETRY_AT";
const FOLLOW = "SNS_FOLLOW_RETRY_AT";
const FOLLOW_BACKOFF = "SNS_FOLLOW_BACKOFF";
/** Owner 2026-11-19 ("걍 5분만"): every 1675030 follow denial holds new follows for a fixed 5 minutes, no escalation. */
export const FOLLOW_HOLD_BASE_MS = 5 * 60_000;
export type ProviderHolds = {
  /** Web reads and effects wait until this time. */
  readonly web: number;
  /** Official Graph reads and writes wait until this time. */
  readonly graph: number;
};

function deadline(env: Env, key: string): number {
  const raw = env[key] ?? "0";
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new EngagementConfigError("retryAt");
  return Number(raw);
}

/** Only new follow mutations wait; reads and all other effects remain independent. */
export function followHold(env: Env): number { return deadline(env, FOLLOW); }

/** Call only on a dispatched follow-limit response, using the fresh locked runtime file. */
export function followHoldUpdates(env: Env, observedAt: number): Record<string, string> {
  const day = kstDay(observedAt);
  const [previousDay, previousStep] = (env[FOLLOW_BACKOFF] ?? "").split(":");
  const step = previousDay === day && /^[012]$/.test(previousStep ?? "")
    ? Math.min(Number(previousStep) + 1, 2) : 0;
  const retryAt = observedAt + FOLLOW_HOLD_BASE_MS;
  return { [FOLLOW]: String(Math.max(followHold(env), retryAt)), [FOLLOW_BACKOFF]: `${day}:${step}` };
}

/** A shared deadline that no recorded web wait explains has an unknown origin (legacy or Graph path): it holds both providers. */
export function providerHolds(env: Env): ProviderHolds {
  const shared = deadline(env, SHARED), web = deadline(env, WEB), graph = deadline(env, GRAPH);
  return { web: Math.max(shared, web), graph: Math.max(graph, shared > web ? shared : 0) };
}

/** A web wait extends the shared deadline (never shortening it) and the web-only deadline. An unexplained shared deadline is
 * first carried into the Graph deadline, so a later web extension cannot erase a concurrent unknown-origin hold. */
export function webHoldUpdates(env: Env, retryAt: number): Record<string, string> {
  const shared = deadline(env, SHARED), web = deadline(env, WEB), graph = deadline(env, GRAPH);
  const nextWeb = Math.max(web, retryAt), nextShared = Math.max(shared, nextWeb);
  return {
    ...(nextShared > shared ? { [SHARED]: String(nextShared) } : {}),
    ...(nextWeb > web ? { [WEB]: String(nextWeb) } : {}),
    ...(shared > web && shared > graph ? { [GRAPH]: String(shared) } : {}),
  };
}

/** An official Graph wait never moves the web or shared deadlines. */
export function graphHoldUpdates(env: Env, retryAt: number): Record<string, string> {
  return retryAt > deadline(env, GRAPH) ? { [GRAPH]: String(retryAt) } : {};
}
