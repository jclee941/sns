import { parseArgs } from "node:util";
import { ReciprocityStateError } from "../engagement/reciprocity-journal";
import { DEFAULT_DATA_DIR, readEnv } from "../config/env";
import { createNormalPostStore, duplicatesKnownText, NormalPostError } from "./normal-posts";
import type { NormalDraft, NormalSnapshot } from "./normal-posts";
import { getPersona, PersonaConfigError, resolveBrowserAccount } from "../config/personas";
import { createReviewCandidate, ReviewError, reviewAccountFromBinding } from "../review/review";
import type { ReviewMedia } from "../review/review";
import { dedicated, load, ReviewCliError, reviewTargetConfig } from "../review/review-target-config";
import { isSlackConfig } from "../review/slack";
import { isSlackChannelId } from "../review/slack-format";
import { assetPath, offerCandidate, PUBLIC_MEDIA_ROOT, writePrivateAsset } from "../review/review-generate";
import type { OfferValue, ReviewContext } from "../review/review-generate";
import { bunPhotoService, renderSceneImage } from "../integrations/image-gen";
import type { PhotoOutcome, ScenePhoto } from "../integrations/image-gen";
import { operationMode } from "../review/review-policy";
import { ApprovedPublishError, holdOf } from "../review/publish-holds";
import type { Hold } from "../review/publish-holds";
import { defaultReviewTelegramTransport, verifyPrivateReviewTarget } from "../review/review-telegram";
import type { ReviewTelegramTransport } from "../review/review-telegram";
import { ACTIVE_INVITE_SCENES, CANDIDATE_CAP, captionRulesHold, INVITE_PHOTO_STYLE, INVITE_THEME, isActiveInviteScene, isInvitePhoto, pickScene, validCaption, writeInviteCaption } from "./invitation-photo";
import type { CaptionWriter, InviteScene, WrittenCaption } from "./invitation-photo";
import { sourceAlreadyUsed } from "./autonomous-photo-state";
import { sameRoute } from "../review/review-delivery";
import type { ReviewRoute } from "../review/review-types";

type Env = Readonly<Record<string, string>>;
export interface InvitationPhotoPorts {
  readonly dataDir: string;
  /** The trusted runtime file: Eunji's binding, provider holds and model keys. */
  readonly environment: () => Promise<Record<string, string>>;
  /** The separately mounted review bot file; never merged into the runtime file. */
  readonly telegramEnvironment: () => Promise<Record<string, string>>;
  readonly transport: ReviewTelegramTransport;
  readonly now: () => number;
  readonly attemptId: () => string;
  readonly render: (scene: InviteScene, env: Env) => Promise<PhotoOutcome<ScenePhoto>>;
  readonly caption: CaptionWriter;
}
interface Backlog { readonly open: number; readonly limit: number }
type PhotoValue =
  | OfferValue
  | { readonly status: "planned"; readonly scene: string; readonly backlog: Backlog }
  | { readonly status: "generated"; readonly candidateId: string; readonly notification: OfferValue }
  | { readonly status: "no_action"; readonly reason: "backlog_full"; readonly backlog: Backlog }
  | { readonly status: "generation_failed"; readonly stage: string; readonly reason: string }
  | { readonly status: "paused" | "error"; readonly reason: string }
  | { readonly status: "wait"; readonly retryAt: number };
export type PhotoRunResult = { readonly code: 0 | 1; readonly value: PhotoValue };
type Store = ReturnType<typeof createNormalPostStore>;
type Binding = ReturnType<typeof configuration>;
interface Run { readonly ports: InvitationPhotoPorts; readonly binding: Binding; readonly store: Store; readonly sceneId?: string }
type Made = { readonly id: string; readonly fresh: boolean } | { readonly stop: PhotoRunResult };

const defaults: InvitationPhotoPorts = {
  dataDir: process.env["SNS_DATA_DIR"] ?? DEFAULT_DATA_DIR, environment: () => readEnv(),
  telegramEnvironment: () => readEnv(process.env["SNS_REVIEW_SLACK_PATH"] || process.env["SNS_REVIEW_TELEGRAM_PATH"] || "/run/secrets/review-telegram/config"),
  transport: defaultReviewTelegramTransport, now: Date.now, attemptId: () => `review-${crypto.randomUUID()}`,
  render: (scene, env) => {
    const base = env["SNS_LLM_BASE_URL"];
    return renderSceneImage({ scene: scene.id, prompt: scene.prompt },
      bunPhotoService({ apiKey: env["CLIPROXY_API_KEY"] ?? "", ...(base ? { llmBaseUrl: base } : {}) }));
  },
  caption: writeInviteCaption,
};

/** Eunji's app account with her browser viewer ID, and the provider holds, bound exactly like the approved publisher. */
function configuration(env: Env, now: number) {
  const binding = resolveBrowserAccount(env);
  if (binding.persona !== "eunji" || binding.accountNamespace !== "app") throw new PersonaConfigError("account_mismatch");
  const browserUserId = env["SNS_BROWSER_ACCOUNT_ID"];
  if (!browserUserId || !/^[1-9]\d{0,63}$/.test(browserUserId)) throw new PersonaConfigError("invalid_binding");
  return { env, account: reviewAccountFromBinding(binding, browserUserId), hold: holdOf(env, process.env, now) };
}
const stopped = (hold: Hold): PhotoRunResult => ({ code: 1, value: hold });
/** The room the publisher validates approvals against (resolveReviewRuntime); null when the runtime names no valid room. */
function reviewRoute(env: Env): ReviewRoute | null {
  const chatId = env["SNS_REVIEW_CHAT_ID"], thread = env["SNS_REVIEW_THREAD_ID"] || undefined;
  if (!chatId) return null;
  if (isSlackChannelId(chatId)) return thread === undefined ? { chatId } : null;
  if (thread !== undefined && !/^[1-9]\d{0,15}$/.test(thread)) return null;
  return thread === undefined ? { chatId } : { chatId, threadId: Number(thread) };
}
/** Photo invitation candidates still in play: undecided (offered, unknown or not yet offered) or approved but not yet published.
 * A candidate whose photo a publication already consumed, or whose preview went to a room the review runtime no longer uses,
 * can never be published, so it holds no slot. A preview from a scene that is no longer active stays decidable but holds no slot
 * either, and neither does one whose caption breaks the current text rules, so a change of photo or text style never waits on the
 * owner rejecting the old previews. */
const openCandidates = (snapshot: NormalSnapshot, route: ReviewRoute | null): readonly NormalDraft[] => snapshot.drafts.filter(draft =>
  isInvitePhoto(draft) && draft.ownerReview !== undefined && draft.status !== "published" && draft.ownerReview.rejection === undefined &&
  draft.ownerReview.delivery?.state !== "rejected" && !sourceAlreadyUsed(snapshot, draft.id) &&
  typeof draft["inviteScene"] === "string" && isActiveInviteScene(draft["inviteScene"]) && captionRulesHold(draft.main) &&
  (route === null || draft.ownerReview.delivery === undefined || sameRoute(draft.ownerReview.delivery, route)));
const backlogOf = (snapshot: NormalSnapshot, route: ReviewRoute | null): Backlog => ({ open: openCandidates(snapshot, route).length, limit: CANDIDATE_CAP });
const full = (snapshot: NormalSnapshot, route: ReviewRoute | null): PhotoRunResult =>
  ({ code: 0, value: { status: "no_action", reason: "backlog_full", backlog: backlogOf(snapshot, route) } });
const failure = (stage: string, reason: string): Made => ({ stop: { code: 1, value: { status: "generation_failed", stage, reason } } });

/** Scene first, then its image, then its invitation caption; nothing is stored unless both succeed. */
async function author({ ports, binding, store, sceneId }: Run, snapshot: NormalSnapshot): Promise<Made> {
  const scene = ACTIVE_INVITE_SCENES.find(item => item.id === sceneId) ?? pickScene(snapshot), image = await ports.render(scene, binding.env);
  if (image.status === "failed") return failure(image.stage, image.reason);
  let caption: WrittenCaption;
  try {
    caption = validCaption(await ports.caption({ scene: { id: scene.id, description: scene.description }, maxChars: getPersona("eunji").maxNormalChars,
      previousMains: [...snapshot.protectedMains, ...snapshot.drafts.map(draft => draft.main)] }, binding.env), snapshot);
  } catch (error) { if (!(error instanceof Error)) throw error; return failure("text", "invalid_caption"); }
  if (!(await store.lock())) return { stop: { code: 1, value: { status: "busy" } } };
  try {
    const current = configuration(await ports.environment(), ports.now());
    if (JSON.stringify(current.account) !== JSON.stringify(binding.account)) throw new PersonaConfigError("account_mismatch");
    if (current.hold) return { stop: stopped(current.hold) };
    const latest = await store.read();
    const route = reviewRoute(current.env);
    if (openCandidates(latest, route).length >= CANDIDATE_CAP) return { stop: full(latest, route) };
    if (duplicatesKnownText(latest, caption.main)) return failure("text", "duplicate_caption");
    const { value } = image;
    const media: ReviewMedia = { path: assetPath(ports.dataDir, value.outputSha256, value.mime), sha256: value.outputSha256, mimeType: value.mime,
      referenceSha256: [] };
    const candidate = createReviewCandidate({ persona: "eunji", main: caption.main, account: binding.account, media,
      createdAt: new Date(ports.now()).toISOString(), publicMediaRoot: PUBLIC_MEDIA_ROOT, normalTheme: INVITE_THEME });
    await writePrivateAsset(media, value);
    await store.save({ ...candidate, normalStyle: INVITE_PHOTO_STYLE, topicTag: caption.topicTag, inviteScene: scene.id,
      imageProvenance: value.provenance });
    return { id: candidate.id, fresh: true };
  } finally { await store.unlock(); }
}

/** One private candidate per run: a never-offered one is offered again before anything new is generated. Nothing is published. */
async function execute(run: Run): Promise<PhotoRunResult> {
  const { ports, binding, store } = run;
  const botFile = await load(ports.telegramEnvironment, "telegram_config"), telegram = reviewTargetConfig(botFile, binding.env, false);
  const target = await verifyPrivateReviewTarget(telegram, ports.transport);
  if (target.kind !== "verified") return { code: 1, value: { status: "telegram_unavailable", failure: target } };
  const snapshot = await store.read(), route = reviewRoute(binding.env), open = openCandidates(snapshot, route);
  const unoffered = open.filter(draft => draft.status === "draft" && draft.ownerReview?.delivery === undefined)
    .toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
  if (unoffered === undefined && open.length >= CANDIDATE_CAP) return full(snapshot, route);
  const made: Made = unoffered === undefined ? await author(run, snapshot) : { id: unoffered.id, fresh: false };
  if ("stop" in made) return made.stop;
  const buttons = isSlackConfig(telegram)
    ? (botFile["SNS_REVIEW_BOT_DEDICATED"] === "true" || telegram.appToken !== undefined) && process.env["SNS_REVIEW_BOT_DEDICATED"] !== "false"
    : dedicated(botFile, process.env);
  const ctx: ReviewContext = { persona: "eunji", account: binding.account, store, dataDir: ports.dataDir, telegram, transport: ports.transport,
    now: () => new Date(ports.now()), attemptId: ports.attemptId, buttons };
  const notification = await offerCandidate(ctx, made.id);
  if (notification.status === "offered") return { code: 0, value: notification };
  if (made.fresh && (notification.status === "telegram_unavailable" || notification.status === "refused" || notification.status === "busy")) {
    return { code: 0, value: { status: "generated", candidateId: made.id, notification } };
  }
  return { code: 1, value: notification };
}

/** `run` plans read-only; `run --execute` creates or re-offers at most one face-free photo invitation candidate for owner review. */
export async function runInvitationPhoto(args: readonly string[], ports: InvitationPhotoPorts = defaults): Promise<PhotoRunResult> {
  try {
    const { values, positionals } = parseArgs({ args: [...args], strict: true, allowPositionals: true,
      options: { execute: { type: "boolean", default: false }, scene: { type: "string" } } });
    if (positionals.length > 1 || (positionals[0] ?? "run") !== "run") throw new NormalPostError("invalid_arguments");
    // Mode, binding and holds precede the store, model, image and Telegram ports. A private candidate needs no public grant.
    const env = await load(ports.environment, "config_unreadable");
    if (operationMode(env, process.env) !== "review") return { code: 1, value: { status: "error", reason: "review_mode_required" } };
    const binding = configuration(env, ports.now()), store = createNormalPostStore(ports.dataDir, binding.account.id);
    if (binding.hold) return stopped(binding.hold);
    // An operator may pick one exact active scene; anything else is refused before the store, model or image is touched.
    const sceneId = values.scene;
    if (sceneId !== undefined && !isActiveInviteScene(sceneId)) throw new NormalPostError("invalid_arguments");
    if (values.execute) return await execute({ ports, binding, store, ...(sceneId === undefined ? {} : { sceneId }) });
    const snapshot = await store.read(), route = reviewRoute(binding.env), backlog = backlogOf(snapshot, route);
    return backlog.open >= CANDIDATE_CAP ? full(snapshot, route) : { code: 0, value: { status: "planned", scene: sceneId ?? pickScene(snapshot).id, backlog } };
  } catch (error) {
    const reason = error instanceof NormalPostError || error instanceof PersonaConfigError || error instanceof ReciprocityStateError ||
      error instanceof ApprovedPublishError || error instanceof ReviewCliError || error instanceof ReviewError ? error.reason :
      error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS") ? "invalid_arguments" : "operation_failed";
    return { code: 1, value: { status: "error", reason } };
  }
}

export async function runInvitationPhotoCli(args: readonly string[] = Bun.argv.slice(2)): Promise<number> {
  const result = await runInvitationPhoto(args);
  console.log(JSON.stringify(result.value));
  return result.code;
}
if (import.meta.main) process.exitCode = await runInvitationPhotoCli();
