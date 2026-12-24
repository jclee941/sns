import { resolveBrowserAccount } from "../config/personas";
import { resolveOmowrightLoader } from "../config/runtime-paths";
import { holdOf } from "../review/publish-holds";
import { operationMode } from "../review/review-policy";
import { dailyPostGate, postingGate } from "./invitation-photo";
import type { NormalSnapshot } from "./normal-posts";
import { automaticDrafts, AutonomousPhotoError, pristine, sameAccount } from "./autonomous-photo-state";
import type { AutoOutcome, AutoRuntime, AutoSession, AutonomousPhotoPorts } from "./autonomous-photo-types";

/** The trusted file grants this policy. Ambient settings may reject it, never grant or rebind it. */
export async function resolveAutonomousRuntime(ports: AutonomousPhotoPorts): Promise<AutoRuntime> {
  const { paths, processEnv: proc } = ports;
  if (proc["SNS_ENV_PATH"] !== paths.envPath || proc["SNS_DATA_DIR"] !== paths.dataDir ||
    ports.transport !== "web-api" && proc["SNS_CDP_URL"] !== paths.cdpUrl) {
    throw new AutonomousPhotoError("runtime_mismatch");
  }
  const env = await ports.environment(paths.envPath);
  if (ports.transport === "web-api" && env["SNS_THREADS_TRANSPORT"] !== "web-api") {
    throw new AutonomousPhotoError("transport_mismatch");
  }
  if (env["SNS_EUNJI_AUTO_POSTS_ENABLED"] !== "true" ||
    (proc["SNS_EUNJI_AUTO_POSTS_ENABLED"] !== undefined && proc["SNS_EUNJI_AUTO_POSTS_ENABLED"] !== "true")) {
    throw new AutonomousPhotoError("automatic_policy_disabled");
  }
  if (env["SNS_PERSONA"] !== "eunji" || (proc["SNS_PERSONA"] !== undefined && proc["SNS_PERSONA"] !== "eunji")) {
    throw new AutonomousPhotoError("eunji_required");
  }
  if (operationMode(env, proc) !== "review" || env["SNS_OPERATION_MODE"] === "legacy-public" || proc["SNS_OPERATION_MODE"] === "legacy-public") {
    throw new AutonomousPhotoError("review_mode_required");
  }
  const binding = resolveBrowserAccount(env), browserUserId = env["SNS_BROWSER_ACCOUNT_ID"];
  if (binding.accountNamespace !== "app" || !browserUserId || !/^[1-9]\d{0,63}$/.test(browserUserId)) {
    throw new AutonomousPhotoError("invalid_binding");
  }
  for (const key of ["THREADS_USER_ID", "THREADS_USERNAME", "SNS_BROWSER_ACCOUNT_ID", "SNS_ACCOUNT_NAMESPACE"]) {
    if (proc[key] !== undefined && proc[key] !== env[key]) throw new AutonomousPhotoError("ambient_binding_mismatch");
  }
  return { paths, env, account: { namespace: "app", id: binding.accountId, username: binding.username, browserUserId },
    loaderPath: resolveOmowrightLoader(proc) };
}
export function admission(snapshot: NormalSnapshot, now: number): AutoOutcome | null {
  automaticDrafts(snapshot);
  const unresolved = snapshot.drafts.find(draft => {
    if ((draft.persona ?? "eunji") !== "eunji" || draft.status === "published") return false;
    // Match the existing store's quarantine: unmarked historical drafts are protected content, not resumable browser intents.
    const legacy = draft.ownerReview === undefined && draft["autonomousPhoto"] === undefined &&
      draft.publishChannel === undefined && draft.mainAttemptedAt === undefined;
    return !legacy && !pristine(draft);
  });
  if (unresolved !== undefined) return { status: "unresolved", draftId: unresolved.id };
  const reason = dailyPostGate(snapshot, now) ?? postingGate(snapshot, now, true);
  return reason === null ? null : { status: "no_action", reason };
}
export async function runtimeGate(session: AutoSession): Promise<AutoOutcome | null> {
  const current = await resolveAutonomousRuntime(session.ports);
  if (!sameAccount(current.account, session.runtime.account)) throw new AutonomousPhotoError("runtime_changed");
  return holdOf(current.env, session.ports.processEnv, session.ports.now());
}
export async function viewerVerified(session: AutoSession): Promise<boolean> {
  const { ports, runtime } = session, { username, browserUserId } = runtime.account;
  try {
    const api = await ports.identity({ cdpUrl: runtime.paths.cdpUrl, loaderPath: runtime.loaderPath,
      expectedUsername: username, expectedBrowserId: browserUserId, now: ports.now,
      sessionPath: runtime.env["SNS_WEB_SESSION_PATH"] ?? "/state/web-session-eunji.json" });
    try {
      const result = await api.status();
      switch (result.status) {
        case "ok": return result.value.username === username && result.value.browserUserId === browserUserId &&
          Number.isFinite(result.value.capturedAt) && Math.abs(result.value.capturedAt - ports.now()) <= 60_000;
        case "auth_required": case "identity_mismatch": case "unavailable": case "provider_error": case "busy": return false;
        default: { const impossible: never = result; return impossible; }
      }
    } finally { await api.close(); }
  } catch (error) { if (!(error instanceof Error)) throw error; return false; }
}
