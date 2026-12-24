import { parseArgs } from "node:util";
import { readEnv } from "../config/env";
import { PersonaConfigError } from "../config/personas";
import { createThreadsBrowserApi } from "../engagement/browser-api";
import { createPhotoPublisher } from "../engagement/browser-photo";
import { createApiPhotoPublisher } from "../engagement/api-photo";
import { createThreadsHttpIdentity } from "../engagement/web-api-identity";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { bunPhotoService, renderReferenceSceneImage } from "../integrations/image-gen";
import type { PhotoService } from "../integrations/image-gen";
import { REVIEW_RUNTIME_PATHS } from "../config/runtime-paths";
import { ApprovedPublishError, holdOf } from "../review/publish-holds";
import { isActiveInviteScene, writeInviteCaption } from "./invitation-photo";
import type { InviteScene } from "./invitation-photo";
import { createNormalPostStore, NormalPostError } from "./normal-posts";
import { admission, resolveAutonomousRuntime } from "./autonomous-photo-policy";
import { AutonomousPhotoError } from "./autonomous-photo-state";
import { pickPrepared, sourceCurrent, sourceId } from "./autonomous-photo-source";
import { readPhotoBytes } from "./autonomous-photo-media";
import { executeAutonomous } from "./autonomous-photo-publish";
import type { AutoOutcome, AutoResult, AutoSession, AutonomousPhotoPorts } from "./autonomous-photo-types";
export type { AutonomousPhotoPorts } from "./autonomous-photo-types";

/** Load the separately mounted, persona-bound model configuration, never ambient reference keys. */
export async function renderEunjiScene(
  scene: InviteScene,
  loadModel: () => Promise<Readonly<Record<string, string>>> = () => readEnv("/state/model-config/review-eunji.env"),
  service: (config: Pick<PhotoService, "apiKey" | "llmBaseUrl">) => PhotoService = bunPhotoService,
): ReturnType<AutonomousPhotoPorts["render"]> {
  let env: Readonly<Record<string, string>>;
  try { env = await loadModel(); } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { status: "failed", stage: "reference", reason: "reference_missing" };
  }
  if (env["SNS_PERSONA"] !== "eunji") return { status: "failed", stage: "reference", reason: "reference_persona_mismatch" };
  const path = env["SNS_REVIEW_REFERENCE_IMAGE"], expectedSha256 = env["SNS_REVIEW_REFERENCE_SHA256"];
  const mime = env["SNS_REVIEW_REFERENCE_MIME_TYPE"];
  if (!path || !expectedSha256 || (mime !== "image/jpeg" && mime !== "image/png") || !isActiveInviteScene(scene.id)) {
    return { status: "failed", stage: "reference", reason: "reference_missing" };
  }
  const prompt = `Use the supplied Eunji reference for the same adult and the visible clothing and appearance. ${scene.prompt} Preserve the reference clothing wherever it appears in this crop. Never include a face, head or identifiable reflection. Keep ordinary phone-camera detail, natural fabric and casual framing rather than an editorial or advertising look.`;
  return renderReferenceSceneImage({ scene: scene.id, prompt, persona: "eunji",
    reference: { persona: "eunji", path, expectedSha256, mime } }, service({
    apiKey: env["CLIPROXY_API_KEY"] ?? "", ...(env["SNS_LLM_BASE_URL"] ? { llmBaseUrl: env["SNS_LLM_BASE_URL"] } : {}),
  }));
}

const defaultTransport = process.env["SNS_THREADS_TRANSPORT"] === "web-api" ? "web-api" : "browser";
export const defaultAutonomousPhotoPorts: AutonomousPhotoPorts = {
  transport: defaultTransport,
  environment: readEnv, processEnv: process.env, paths: REVIEW_RUNTIME_PATHS.eunji, now: Date.now,
  identity: options => defaultTransport === "web-api"
    ? createThreadsHttpIdentity(options, { sessionPath: options.sessionPath ?? "/state/web-session-eunji.json" }) : createThreadsBrowserApi(options),
  photo: options => defaultTransport === "web-api"
    ? createApiPhotoPublisher(options, { sessionPath: options.sessionPath ?? "/state/web-session-eunji.json" }) : createPhotoPublisher(options),
  caption: writeInviteCaption,
  render: scene => renderEunjiScene(scene),
};
async function plan(session: AutoSession): Promise<AutoOutcome> {
  const snapshot = await session.store.read(), stop = admission(snapshot, session.ports.now());
  if (stop !== null) return stop;
  const prepared = await pickPrepared(snapshot, session.runtime);
  if (prepared !== null && "autonomousPhoto" in prepared) {
    if (!sourceCurrent(prepared, snapshot, session.runtime)) return { status: "blocked", reason: "content_changed" };
    if (await readPhotoBytes(prepared.autonomousPhoto.media) === null) return { status: "blocked", reason: "media_unverified" };
  }
  return { status: "planned", sourceId: sourceId(prepared),
    draftId: prepared !== null && "autonomousPhoto" in prepared ? prepared.id : null, generate: prepared === null };
}
/** `run` and `status` are read-only, including browser/model/staging/lock work. Only `run --execute` admits the automatic policy. */
export async function runAutonomousPhoto(args: readonly string[], ports: AutonomousPhotoPorts = defaultAutonomousPhotoPorts): Promise<AutoResult> {
  try {
    const { values, positionals, tokens } = parseArgs({ args: [...args], strict: true, allowPositionals: true, tokens: true,
      options: { execute: { type: "boolean", default: false } } });
    const command = positionals[0] ?? "run", flags = tokens.filter(token => token.kind === "option");
    if (positionals.length > 1 || (command !== "run" && command !== "status") || flags.length > 1 ||
      (command === "status" && flags.length !== 0)) throw new AutonomousPhotoError("invalid_arguments");
    const runtime = await resolveAutonomousRuntime(ports), hold = holdOf(runtime.env, ports.processEnv, ports.now());
    if (hold !== null) return { code: 1, value: hold };
    const session: AutoSession = { ports, runtime, store: createNormalPostStore(runtime.paths.dataDir, runtime.account.id) };
    const value = values.execute ? await executeAutonomous(session) : await plan(session);
    const code = value.status === "planned" || value.status === "published" || value.status === "no_action" ? 0 : 1;
    return { code, value: command === "status" ? { status: "status", plan: value } : value };
  } catch (error) {
    if (error instanceof AutonomousPhotoError) return { code: 1, value: { status: "refused", reason: error.reason } };
    const reason = error instanceof NormalPostError || error instanceof PersonaConfigError ||
      error instanceof ReciprocityStateError || error instanceof ApprovedPublishError ? error.reason :
      error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}
if (import.meta.main) {
  const result = await runAutonomousPhoto(Bun.argv.slice(2));
  console.log(JSON.stringify(result.value));
  process.exitCode = result.code;
}
