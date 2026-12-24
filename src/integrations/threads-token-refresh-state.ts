import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { readEnv, upsertEnv } from "../config/env";
import { providerHolds } from "../config/provider-holds";
import type { ResolvedRuntime } from "../review/publish-runtime";
import { isRecord as record } from "../config/record";

export const DAY = 86_400_000;
export const STATE = "SNS_THREADS_REFRESH_STATE";
export const CANDIDATE = "SNS_THREADS_REFRESH_CANDIDATE_TOKEN";
export const CANDIDATE_EXPIRY = "SNS_THREADS_REFRESH_CANDIDATE_EXPIRES_AT";
type Env = Readonly<Record<string, string>>;
export type RenewalPhase = "observed" | "prepared" | "received" | "committed" | "unknown" | "rejected";
export interface RenewalState {
  readonly version: 1;
  readonly binding: string;
  readonly revision: string;
  readonly observedAt: number;
  readonly phase: RenewalPhase;
  readonly attempt?: string;
  readonly startedAt?: number;
  readonly receivedAt?: number;
  readonly committedAt?: number;
  readonly promotedRevision?: string;
}
export class TokenRefreshError extends Error {
  constructor(readonly reason: "configuration" | "insecure_credentials" | "credential_changed" |
    "unknown" | "rejected" | "storage" | "too_young" | "age_unknown" | "credential_expired" |
    "provider_wait" | "paused" | "invalid_response", readonly phase?: RenewalPhase) {
    super(`Threads token refresh blocked: ${reason}`);
  }
}
export const credentialRevision = (env: Env): string => createHash("sha256").update(JSON.stringify(
  ["THREADS_ACCESS_TOKEN", "THREADS_TOKEN_EXPIRES_AT", "THREADS_APP_ID", "THREADS_USER_ID",
    "THREADS_USERNAME", "SNS_PERSONA", "SNS_ACCOUNT_NAMESPACE", "SNS_BROWSER_ACCOUNT_ID"].map(key => env[key]),
)).digest("hex");
export const accountBinding = (env: Env): string => JSON.stringify(
  ["THREADS_APP_ID", "THREADS_USER_ID", "THREADS_USERNAME", "SNS_PERSONA",
    "SNS_ACCOUNT_NAMESPACE", "SNS_BROWSER_ACCOUNT_ID"].map(key => env[key]),
);
const time = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function renewalState(env: Env): RenewalState | null {
  const raw = env[STATE];
  if (!raw) {
    if (env[CANDIDATE] || env[CANDIDATE_EXPIRY]) throw new TokenRefreshError("configuration");
    return null;
  }
  if (raw.length > 4096) throw new TokenRefreshError("configuration");
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; throw new TokenRefreshError("configuration"); }
  if (!record(value) || value.version !== 1 || typeof value.binding !== "string" ||
    !hash(value.revision) || !time(value.observedAt)) throw new TokenRefreshError("configuration");
  const phase = value.phase;
  if (phase !== "observed" && phase !== "prepared" && phase !== "received" && phase !== "committed" &&
    phase !== "unknown" && phase !== "rejected") throw new TokenRefreshError("configuration");
  if (phase !== "observed" && (typeof value.attempt !== "string" ||
    !/^[a-f0-9-]{36}$/.test(value.attempt) || !time(value.startedAt))) throw new TokenRefreshError("configuration");
  if ((phase === "received" || phase === "committed") && !time(value.receivedAt)) throw new TokenRefreshError("configuration");
  if (phase === "committed" && (!time(value.committedAt) || !hash(value.promotedRevision)))
    throw new TokenRefreshError("configuration");
  return { version: 1, binding: value.binding, revision: value.revision, observedAt: value.observedAt, phase,
    ...(typeof value.attempt === "string" ? { attempt: value.attempt } : {}),
    ...(time(value.startedAt) ? { startedAt: value.startedAt } : {}),
    ...(time(value.receivedAt) ? { receivedAt: value.receivedAt } : {}),
    ...(time(value.committedAt) ? { committedAt: value.committedAt } : {}),
    ...(hash(value.promotedRevision) ? { promotedRevision: value.promotedRevision } : {}) };
}
/** Refuse unexpected targets; never repair permissions on a credential supplied by the caller. */
export async function protectedCredentials(path: string): Promise<Env> {
  const file = await lstat(path), directory = await lstat(dirname(path));
  if (!file.isFile() || file.isSymbolicLink() || (file.mode & 0o777) !== 0o600 ||
    !directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o077) !== 0 ||
    file.uid !== process.getuid?.()) throw new TokenRefreshError("insecure_credentials");
  return readEnv(path);
}
export function renewalPolicy(env: Env, now: number): void {
  if (env["SNS_WRITES_PAUSED"] === "true" || env["SNS_WRITES_PAUSED_REASON"]) throw new TokenRefreshError("paused");
  if (providerHolds(env).graph > now) throw new TokenRefreshError("provider_wait");
}
export function renewalEligibility(env: Env, now: number, force = false): "not_due" | "too_young" | "age_unknown" | "due" {
  const expiry = Date.parse(env["THREADS_TOKEN_EXPIRES_AT"] ?? "");
  if (!/^[\x21-\x7e]{1,8192}$/.test(env["THREADS_ACCESS_TOKEN"] ?? "") || !Number.isFinite(expiry))
    throw new TokenRefreshError("configuration");
  if (expiry <= now) throw new TokenRefreshError("credential_expired");
  const state = renewalState(env), revision = credentialRevision(env);
  if (state !== null) {
    if (state.binding !== accountBinding(env)) throw new TokenRefreshError("credential_changed", state.phase);
    switch (state.phase) {
      case "prepared": case "unknown": throw new TokenRefreshError("unknown", state.phase);
      case "received":
        if (state.revision !== revision) throw new TokenRefreshError("credential_changed", state.phase);
        return "due";
      case "rejected":
        if (state.revision !== revision) throw new TokenRefreshError("credential_changed", state.phase);
        throw new TokenRefreshError("rejected", state.phase);
      case "committed":
        if (state.promotedRevision !== revision) throw new TokenRefreshError("credential_changed", state.phase);
        break;
      case "observed": break;
      default: { const impossible: never = state.phase; throw impossible; }
    }
  }
  if (!force && expiry - now >= 50 * DAY) return "not_due";
  const ageAt = state?.phase === "committed" ? state.committedAt :
    state?.revision === revision ? state.observedAt : undefined;
  if (ageAt === undefined) return "age_unknown";
  return ageAt > now || now - ageAt < DAY ? "too_young" : "due";
}

/** The existing environment flock and atomic updater are the only renewal persistence authority. */
export function renewalStore(runtime: ResolvedRuntime, now: () => number) {
  const path = runtime.paths.envPath, original = credentialRevision(runtime.env), binding = accountBinding(runtime.env);
  const write = async (state: RenewalState, options: {
    readonly previous: RenewalState | null; readonly candidate?: { readonly token: string; readonly expiresAt: string };
    readonly promote?: boolean;
  }): Promise<void> => {
    try {
      await protectedCredentials(path);
      await upsertEnv(current => {
        if (credentialRevision(current) !== original || accountBinding(current) !== binding ||
          JSON.stringify(renewalState(current)) !== JSON.stringify(options.previous))
          throw new TokenRefreshError("credential_changed", options.previous?.phase);
        if (state.phase === "prepared" || options.promote) renewalPolicy(current, now());
        const candidate = options.candidate;
        if (options.promote && (!candidate || current[CANDIDATE] !== candidate.token ||
          current[CANDIDATE_EXPIRY] !== candidate.expiresAt)) throw new TokenRefreshError("credential_changed", options.previous?.phase);
        return { [STATE]: JSON.stringify(state),
          ...(candidate ? { [CANDIDATE]: options.promote ? "" : candidate.token,
            [CANDIDATE_EXPIRY]: options.promote ? "" : candidate.expiresAt } : {}),
          ...(options.promote && candidate ? { THREADS_ACCESS_TOKEN: candidate.token,
            THREADS_TOKEN_EXPIRES_AT: candidate.expiresAt } : {}) };
      }, path);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (error instanceof TokenRefreshError) throw error;
      // Visible bytes after rename do not acknowledge directory durability.
      const visible = await protectedCredentials(path);
      throw new TokenRefreshError("storage", renewalState(visible)?.phase);
    }
  };
  return { write };
}
